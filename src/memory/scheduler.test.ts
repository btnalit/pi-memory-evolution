import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { MemoryStore } from './memory-store.ts';
import { Database } from './sqlite.ts';
import { EvolutionError, ROUTE_CODES, type FailureCode } from './recovery.ts';
import { evolveRouted, modelKey, routeCandidates } from './scheduler.ts';
import { loadRoutingPolicy } from './routing-policy.ts';

const model = (provider: string, id = 'model') => ({ provider, id, api: 'openai-completions', input: ['text'], reasoning: false,
 contextWindow: 128000, maxTokens: 8192, cost: { input: 1, output: 2, cacheRead: 1, cacheWrite: 1 } });
const primary = model('primary'), backup = model('backup');
const context = () => ({ model: primary, modelRegistry: { getAvailable: () => [model('primary','sibling'), backup] } }) as unknown as ExtensionContext;
const source = (id: string) => ({ id, scope: '/fixture', kind: 'user' as const, content: 'Remember Atlas uses SQLite.', createdAt: new Date().toISOString() });
async function using(fn: (s: MemoryStore, db: Database, dir: string) => Promise<void>, policy?: object) {
 // Setup inside the try: a throw here would otherwise skip cleanup and orphan the directory.
 let dir = '', s: MemoryStore | undefined, db: Database | undefined;
 try {
  dir = mkdtempSync(join(tmpdir(), 'pme-routing-'));
  if (policy) writeFileSync(join(dir, 'recovery.json'), JSON.stringify(policy));
  s = new MemoryStore(dir); db = new Database(join(dir, 'memory.sqlite'));
  s.capture(source('source'));
  await fn(s, db, dir);
 } finally { db?.close(); s?.close(); if (dir) rmSync(dir, { recursive: true, force: true }); }
}
const signal = () => AbortSignal.timeout(5000);
const ok = (ctx: ExtensionContext) => ({ model: `${ctx.model!.provider}/${ctx.model!.id}`, text: '{"memories":[]}' });

// A session with no selected model — none configured yet, or an RPC client that has not picked
// one — used to claim the source, reserve a model_calls row under the literal model name
// 'unavailable' (counting against the shared 20/hour and the source's 4), throw `unavailable`
// from the adapter and pause the source for good. Configuring a model later did not un-pause it.
// `unavailable` is the right code for a failed legacy import or a host without registry.complete;
// a missing model is transient, so the source must simply wait, unclaimed, until one exists.
test('no selected model leaves the source pending and unclaimed, and it is processed once one exists', () => using(async (s) => {
 const bare = { model: undefined, modelRegistry: {} } as unknown as ExtensionContext;
 assert.equal(await evolveRouted(s, 'source', bare, signal()), false, 'the real adapter, not a test seam: nothing to call');
 const info = s.routingInfo('source');
 assert.deepEqual([info.models, info.calls, info.model, info.error], [[], 0, undefined, ''], 'no call was reserved under any model name');
 assert.equal(s.pausedJobs(), 0);
 assert.equal(s.pending(undefined, 'auto', Date.now() + 3_600_000), 'source', 'still eligible for the automatic timer an hour later');
 assert.ok(!s.status().includes('unavailable'));
 // A model appears: the same source is picked up on the next tick, with no manual retry.
 const calls: string[] = [];
 assert.equal(await evolveRouted(s, 'source', context(), signal(), async c => { calls.push(modelKey(c.model!)); return ok(c); }, 'auto'), true);
 assert.deepEqual(calls, ['primary/model']);
 assert.match(s.status(), /done=1/);
}));

test('default follows Pi; quota switches providers, never sibling models or the foreground setting', () => using(async (s, db, dir) => {
 const ctx = context(), calls: string[] = [];
 const complete = async (c: ExtensionContext) => {
  calls.push(c.model!.provider);
  if (c.model!.provider === 'primary') throw new EvolutionError('quota', { httpStatus: 429, errorClass: 'quota' });
  return ok(c);
 };
 assert.equal(await evolveRouted(s, 'source', ctx, signal(), complete), true);
 assert.deepEqual(calls, ['primary','backup']); assert.equal(ctx.model, primary);
 assert.match(s.history()[0].reason, /backup\/model/);
 assert.equal(db.prepare('SELECT calls FROM sources').get()!.calls, 1, 'the one the quota kept out is none of its own');
 const reopened = new MemoryStore(dir);
 try {
  reopened.capture(source('next'));
  await evolveRouted(reopened, 'next', ctx, signal(), complete);
  assert.deepEqual(calls, ['primary','backup','backup'], 'provider cooldown is shared across sources/reload');
 } finally { reopened.close(); }
}));

test('rate limits and authentication failures switch, safety and rejected writes do not', async () => {
 for (const code of ['rate_limit','auth','safety','write_rejected'] as const) await using(async s => {
  const calls: string[] = [];
  const run = evolveRouted(s, 'source', context(), signal(), async c => {
   calls.push(c.model!.provider);
   if (c.model!.provider === 'primary') throw new EvolutionError(code, { httpStatus: code === 'rate_limit' ? 429 : 403 });
   return ok(c);
  });
  if (['safety','write_rejected'].includes(code)) { await assert.rejects(run); assert.deepEqual(calls, ['primary']); }
  else { assert.equal(await run, true); assert.deepEqual(calls, ['primary','backup']); }
 });
});

test('one output correction, then one alternate model; no failed JSON is replayed', () => using(async (s, db) => {
 const calls: string[] = [], prompts: string[] = [];
 const complete = async (c: ExtensionContext, prompt: string) => {
  calls.push(c.model!.provider); prompts.push(prompt);
  return c.model!.provider === 'primary' ? { model: 'primary/model', text: 'private-malformed-output' } : ok(c);
 };
 await assert.rejects(evolveRouted(s, 'source', context(), signal(), complete));
 assert.deepEqual(calls, ['primary']);
 db.exec("UPDATE sources SET retry_at=0");
 assert.equal(await evolveRouted(s, 'source', context(), signal(), complete), true);
 assert.deepEqual(calls, ['primary','primary','backup']);
 assert.equal(prompts.filter(p => p.includes('OUTPUT CORRECTION')).length, 1);
 assert.ok(prompts.every(p => !p.includes('private-malformed-output')));
}));

test('one timeout is enough for a stand-in, with the source\'s time that is left; any other transport failure needs a second', async () => {
 for (const code of ['timeout','provider','interrupted'] as const) await using(async (s, db) => {
  const calls: string[] = [];
  const complete = async (c: ExtensionContext) => {
   calls.push(c.model!.provider);
   if (c.model!.provider === 'primary') throw new EvolutionError(code);
   return ok(c);
  };
  const run = () => evolveRouted(s, 'source', context(), signal(), complete, 'auto');
  if (code !== 'timeout') { await assert.rejects(run(), (e: any) => e.code === code); assert.deepEqual(calls, ['primary'], code); db.exec('UPDATE sources SET retry_at=0'); }
  assert.equal(await run(), true, code);
  assert.deepEqual(calls, code === 'timeout' ? ['primary','backup'] : ['primary','primary','backup']);
 });
 // Asked for by the person: one model, whatever fails.
 await using(async s => {
  const calls: string[] = [];
  await assert.rejects(evolveRouted(s, 'source', context(), signal(), async c => { calls.push(c.model!.provider); throw new EvolutionError('timeout'); }, true));
  assert.deepEqual(calls, ['primary']);
 });
});

test('the model selected now is always allowed a source, whichever models had it before; stand-ins and the calls a source gets stay bounded', async () => {
 for (const sourceModels of [1, 2]) await using(async (s, db) => {
  const calls: string[] = [], third = model('third'), fourth = model('fourth');
  const pick = (selected: object) => ({ model: selected, modelRegistry: { getAvailable: () => [primary, backup, third, fourth] } }) as unknown as ExtensionContext;
  const fail = async (c: ExtensionContext) => { calls.push(c.model!.provider); throw new EvolutionError('auth', { httpStatus: 401 }); };
  const again = () => db.exec('UPDATE sources SET retry_at=0');
  await assert.rejects(evolveRouted(s, 'source', pick(primary), signal(), fail, 'auto'));
  assert.equal(calls.length, sourceModels); // the primary, and one stand-in when there is a slot for it
  again();
  await assert.rejects(evolveRouted(s, 'source', pick(third), signal(), fail, 'auto'));
  assert.equal(calls.length, sourceModels + 1, 'the person switched in Pi: that model is asked, and no further stand-in');
  assert.equal(calls.at(-1), 'third');
  // The source's calls bound it all the same: one more after a rest, and no stand-in with it.
  db.exec('UPDATE sources SET retry_at=0, calls=4');
  await assert.rejects(evolveRouted(s, 'source', pick(fourth), signal(), fail, 'auto'));
  assert.equal(calls.length, sourceModels + 2);
  assert.equal(await evolveRouted(s, 'source', pick(fourth), signal(), fail, 'auto'), false, 'it rests');
 }, { sourceModels });
});

test('per-attempt timeout leaves time for a backup, and late primary output cannot write', () => using(async (s, db) => {
 let late: ((r: {model: string; text: string}) => void) | undefined;
 const calls: string[] = [];
 const complete = (c: ExtensionContext) => {
  calls.push(c.model!.provider);
  return c.model!.provider === 'primary' ? new Promise<{model: string; text: string}>(resolve => { late = resolve; }) : Promise.resolve(ok(c));
 };
 // A stalled provider call holds a socket. This fixture's pending promise holds nothing, and
 // AbortSignal.timeout is unref'd, so without a real handle the loop drains before the deadline.
 const stalled = setInterval(() => {}, 50);
 try {
  assert.equal(await evolveRouted(s, 'source', context(), signal(), complete, false, 15), true);
  late!({ model: 'primary/model', text: '{"memories":[{"kind":"fact","content":"Invented late result."}]}' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['primary','backup']); assert.equal(s.readMemories().length, 0);
 } finally { clearInterval(stalled); }
}));

test('model waits do not poison source backoff; cancellation does not add failures', () => using(async (s, db) => {
 const run = s.beginEvolution('source', 'auto', undefined, Date.now(), 'primary/model')!;
 s.failEvolution(run, 'rate_limit', Date.now(), { retryAfterMs: 3_600_000 });
 assert.equal(s.beginEvolution('source', 'auto', undefined, Date.now(), 'primary/model'), undefined);
 const other = s.beginEvolution('source', 'auto', undefined, Date.now(), 'backup/model');
 assert.ok(other); s.failEvolution(other, 'cancelled');
 assert.equal(db.prepare('SELECT failures FROM sources').get()!.failures, 0, 'a limit is no failure of the source');
 assert.equal(s.routeAvailable('primary/model', 'primary'), false, 'the rate-limited model itself waits');
 assert.equal(s.routeAvailable('primary/sibling', 'primary'), true, 'a sibling keeps its own tpm/rpm budget');
 // Credentials and account quota are provider-wide, so those still park every sibling.
 s.failEvolution(s.beginEvolution('source', true, undefined, Date.now(), 'primary/model')!, 'quota');
 assert.equal(s.routeAvailable('primary/sibling', 'primary'), false);
}));

test('hard shared ceiling includes fallback/manual calls, across independent connections', () => using(async (s, db, dir) => {
 s.failEvolution(s.beginEvolution('source', true, undefined, Date.now(), 'primary/model')!, 'quota');
 const other = new MemoryStore(dir);
 try {
  assert.equal(other.beginEvolution('source', true, undefined, Date.now(), 'backup/model'), undefined);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM model_calls').get()!.n, 1);
 } finally { other.close(); }
}, { callsPerHour: 1 }));

test('source call/model/time limits persist without being reset by routing or restart', () => using(async (s, db, dir) => {
 s.failEvolution(s.beginEvolution('source', true, undefined, Date.now(), 'primary/model')!, 'timeout');
 s.failEvolution(s.beginEvolution('source', true, undefined, Date.now(), 'backup/model')!, 'timeout');
 const reopened = new MemoryStore(dir);
 try {
  assert.equal(reopened.beginEvolution('source', 'fallback', undefined, Date.now(), 'third/model'), undefined);
  for (const used of ['calls=4', 'calls=2,call_ms=300000']) {
   db.exec(`UPDATE sources SET retry_at=0,${used}; DELETE FROM route_health`);
   assert.equal(reopened.beginEvolution('source', 'fallback', undefined, Date.now(), 'primary/model'), undefined, 'no stand-in after a call of its rests');
   const run = reopened.beginEvolution('source', 'auto', undefined, Date.now(), 'primary/model')!;
   assert.equal(run.timeoutMs, 120_000, 'with the whole time of a call');
   reopened.failEvolution(run, 'timeout');
   assert.equal(reopened.pending(undefined, 'auto', Date.now() + 800_000), undefined);
  }
 } finally { reopened.close(); }
}));

test('explicit allowlist/disable is honored without selecting unconfigured models', () => using(async s => {
 assert.deepEqual(routeCandidates(context(), s).map(m => m.provider), ['primary']);
}, { fallbackModels: ['unconfigured/model'] }));
test('cross-provider fallback can be disabled', () => using(async s => {
 assert.deepEqual(routeCandidates(context(), s).map(m => m.provider), ['primary']);
}, { crossProviderFallback: false }));

test('estimated USD ceiling rejects unknown pricing and is never bypassed manually', () => using(async s => {
 assert.equal(s.beginEvolution('source', true, undefined, Date.now(), 'primary/model'), undefined);
 assert.equal(s.beginEvolution('source', true, undefined, Date.now(), 'primary/model', { provider: 'primary', pricing: primary.cost }), undefined);
}, { dailyEstimatedUsd: 0.000001 }));

test('invalid policy fails closed, with no credentials in errors', () => {
 const dir = mkdtempSync(join(tmpdir(), 'pme-policy-'));
 try {
  for (const p of [{ sourceCalls: 9999 }, { callsPerHour: 0 }, { apiKey: 'private-secret' }, { crossProviderFallback: 'yes' }]) {
   writeFileSync(join(dir, 'recovery.json'), JSON.stringify(p));
   assert.throws(() => loadRoutingPolicy(dir), /^Error: Invalid recovery.json$/);
  }
 } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a same-provider sibling is never chosen automatically', () => using(async s => {
 // Siblings share the primary's credentials and account quota, so the automatic path stays cross-provider.
 assert.deepEqual(routeCandidates(context(), s).map(modelKey), ['primary/model', 'backup/model']);
}));

test('an explicit allowlist reaches a same-provider model, the only redundancy with one provider', () => using(async s => {
 // Previously this entry validated and was then silently dropped, leaving a single-provider host with no route.
 assert.deepEqual(routeCandidates(context(), s).map(modelKey), ['primary/model', 'primary/sibling']);
}, { fallbackModels: ['primary/sibling'] }));

test('a sibling absorbs model-specific limits but is skipped for shared quota and auth', async () => {
 for (const [code, routes] of [
  ['rate_limit', ['primary/model', 'primary/sibling']],
  ['quota', ['primary/model']],
  ['auth', ['primary/model']],
 ] as const) await using(async s => {
  const seen: string[] = [];
  const run = evolveRouted(s, 'source', context(), signal(), async c => {
   seen.push(modelKey(c.model!));
   if (modelKey(c.model!) === 'primary/model') throw new EvolutionError(code, { httpStatus: code === 'auth' ? 403 : 429 });
   return ok(c);
  });
  if (routes.length === 1) await assert.rejects(run); else assert.equal(await run, true);
  assert.deepEqual(seen, [...routes], `${code} routing`);
 }, { fallbackModels: ['primary/sibling'] });
});

test('an unenforceable cost ceiling is reported as blocked, never as available or as a deadline', () => using(async s => {
 const unpriced = { provider: 'local' };
 // Fail closed: an unknown price is not proof a call is free.
 assert.equal(s.beginEvolution('source', 'auto', undefined, Date.now(), 'local/model', unpriced), undefined);
 // The defect was the reporting, not the block: status claimed the budget was available while every
 // claim was refused, and the refusal renewed a 24h deadline that could never arrive.
 const text = s.budgetStatus('local/model', Date.now(), unpriced);
 assert.match(text, /blocked/); assert.match(text, /no catalog pricing/); assert.match(text, /recovery\.json/);
 assert.ok(!text.includes('available'), text);
 assert.ok(!text.includes('waiting until'), text);
 assert.equal(s.beginEvolution('source', 'auto', undefined, Date.now() + 3 * 86_400_000, 'local/model', unpriced), undefined,
  'waiting cannot make an unpriced model enforceable');
}, { dailyEstimatedUsd: 5 }));

const priced = { provider: 'primary', pricing: primary.cost };
const spend = (db: Database, at: number, usd: number, model = 'primary/model') =>
 db.prepare("INSERT INTO model_calls(source_id,attempt,model,provider,at,outcome,charged_usd) VALUES (?,1,?,?,?,'done',?)")
  .run(`c${at}${usd}`, model, model.split('/')[0], at, usd);

test('a call larger than the whole ceiling stays blocked even while other spend sits in the window', () => using(async (s, db) => {
 const now = Date.now();
 // Unrelated spend must not turn "never fits" into a deadline that only flips back to blocked once
 // that spend ages out. Nothing leaving the window makes this one call fit.
 spend(db, now - 23 * 3_600_000, 0.01, 'backup/model');
 const text = s.budgetStatus('primary/model', now, priced);
 assert.match(text, /blocked/);
 assert.ok(!text.includes('waiting until'), text);
}, { dailyEstimatedUsd: 0.001 }));

test('accumulated spend under the ceiling is a real wait the window can actually clear', () => using(async (s, db) => {
 const now = Date.now();
 assert.match(s.budgetStatus('primary/model', now, priced), /available/, 'one call alone fits this ceiling');
 spend(db, now, 0.99);
 const waiting = s.budgetStatus('primary/model', now, priced);
 assert.match(waiting, /waiting until/);
 assert.ok(!waiting.includes('blocked'), waiting);
}, { dailyEstimatedUsd: 1 }));

test('status without an active model reports what a claim would find, not an empty budget', () => using(async s => {
 // ctx.model can be absent, and beginEvolution then prices that call as unknown. Status asking a
 // different question — treating "no model" as free — is how it came to print the opposite before.
 const text = s.budgetStatus('primary/model', Date.now());
 assert.match(text, /blocked/);
 assert.ok(!/budget: available/.test(text), text);
}, { dailyEstimatedUsd: 5 }));

test('with one model, a source it twice gave nothing readable for rests, and holds up neither the others nor dreaming', () => using(async (s, db) => {
 const calls: string[] = [], alone = { model: primary, modelRegistry: { getAvailable: () => [primary] } } as unknown as ExtensionContext;
 const poem = async (c: ExtensionContext) => { calls.push(c.model!.provider); return { model: 'primary/model', text: 'Here is a poem.' }; };
 const go = (answer = poem) => evolveRouted(s, 'source', alone, signal(), answer as any, 'auto');
 const due = () => db.exec('UPDATE sources SET retry_at=0; DELETE FROM route_health');
 for (let i = 0; i < 2; i++) { await assert.rejects(go()); due(); }
 assert.equal(s.learningBusy(), true);
 assert.equal(await go(), false); assert.equal(calls.length, 2, 'the same model is not asked a third time at once');
 assert.equal(s.learningBusy(), false); assert.equal(s.pending(undefined, 'auto', Date.now() + 7 * 3_600_000), 'source');
 const { restedAt } = s.routingInfo('source'), failed = Number(db.prepare('SELECT failed_at FROM sources').get()!.failed_at);
 assert.equal(restedAt! - failed, 6 * 3_600_000);
 db.exec(`UPDATE sources SET retry_at=0,failed_at=failed_at-${7 * 3_600_000}`);
 assert.equal(await go(async (c) => ok(c) as any), true, 'after its rest it is, and learned');
}));

test('what could not be learned before leaves half the calls of the hour to what is said now', () => using(async (s, db) => {
 for (let i = 0; i < 4; i++) s.capture({ id: `old${i}`, scope: '/p', kind: 'user', content: `Remember that host ${i} runs Linux.`, createdAt: new Date().toISOString() });
 db.exec("UPDATE sources SET state='failed',calls=4,failures=4,last_error='provider' WHERE id LIKE 'old%'");
 const claim = (id: string) => s.beginEvolution(id, 'auto', undefined, Date.now(), 'primary/model');
 assert.deepEqual(['old0', 'old1', 'old2', 'source'].map((id) => !!claim(id)), [true, true, false, true]);
}, { callsPerHour: 4 }));

test('a source at rest counts as such while it is tried again, and one in the last call of its first go does not', () => using(async (s, db) => {
 s.capture(source('last'));
 db.exec("UPDATE sources SET state='failed',calls=4,failures=4,last_error='timeout' WHERE id='source'; UPDATE sources SET calls=3 WHERE id='last'");
 const begin = (id: string) => s.beginEvolution(id, 'auto', undefined, Date.now(), 'primary/model');
 assert.ok(begin('source')); const run = begin('last')!;
 assert.deepEqual(s.pausedKeys(), ['paused:source']);
 s.failEvolution(run, 'timeout'); assert.deepEqual(s.pausedKeys(), ['paused:last', 'paused:source']);
}));

test('with one call an hour, what could not be learned before still gets it when nothing else needs it', () => using(async (s, db) => {
 db.exec("UPDATE sources SET state='failed',calls=4,failures=4,last_error='timeout'");
 assert.ok(s.beginEvolution('source', 'auto', undefined, Date.now(), 'primary/model'));
}, { callsPerHour: 1 }));

test('what has not had its first go is learned before what rests, whichever was looked at longer ago', () => using(async (s, db) => {
 const say = (id: string) => s.capture(source(id));
 db.exec("UPDATE sources SET state='failed',failures=5,last_error='timeout'");
 say('new'); s.checked('new');
 assert.equal(s.pending(undefined, 'auto'), 'new');
 s.finishEvolution(s.beginEvolution('new', 'auto')!, [], 'primary/model');
 assert.equal(s.pending(undefined, 'auto'), 'source');
}));

// Four failed calls used to stop a source for good, and half an hour without a network was enough for that.
test('no way to the model costs a source nothing of its own, however long it lasts, and it is learned once there is one', () => using(async (s, db) => {
 const only = { model: primary, modelRegistry: { getAvailable: () => [primary] } } as unknown as ExtensionContext, real = Date.now;
 const start = real(), minute = 60_000; let clock = start, calls = 0, code: FailureCode | undefined;
 Date.now = () => clock;
 try {
  for (code of ['provider', 'auth', 'quota', 'rate_limit'] as const) {
   calls = 0;
   const begun = clock;
   for (; clock < begun + 1440 * minute; clock += minute) if (s.pending(undefined, 'auto')) await evolveRouted(s, 'source', only, signal(), async () => { calls++; clock += 7000; throw new EvolutionError(code!); }, 'auto').catch(() => {});
   const own = db.prepare('SELECT state,failures,output_failures,calls,call_ms FROM sources').get()!;
   assert.deepEqual({ ...own }, { state: 'failed', failures: 0, output_failures: 0, calls: 0, call_ms: 0 }, code);
   assert.equal(s.pausedJobs(), 0);
   assert.ok(calls >= 20 && calls <= 32, `${code}: ${calls} calls in a day`);
  }
  const back = clock;
  for (; clock < back + 61 * minute && s.pending(undefined, 'auto', clock + 120 * minute); clock += minute) if (s.pending(undefined, 'auto')) await evolveRouted(s, 'source', only, signal(), async (c) => ok(c), 'auto');
  assert.match(s.status(), /done=1/, 'within the hour');
 } finally { Date.now = real; }
}));

test('a way that answered somebody else since was not closed: what fails on it again is the source\'s own failure', () => using(async (s, db) => {
 const failures = () => Number(db.prepare("SELECT failures FROM sources WHERE id='source'").get()!.failures), t = Date.now();
 const fail = (id: string, at: number, code: FailureCode, model = 'primary/model') => s.failEvolution(s.beginEvolution(id, true, undefined, at, model)!, code, at + 1);
 const answer = (id: string, at: number, model: string) => { s.capture(source(id)); const real = Date.now; Date.now = () => at; try { s.finishEvolution(s.beginEvolution(id, true, undefined, at, model)!, [], model); } finally { Date.now = real; } };
 answer('a', t - 10, 'primary/model'); fail('source', t, 'provider');
 assert.equal(failures(), 0, 'its first one: nothing to compare with');
 const due = Number(db.prepare("SELECT retry_at FROM sources WHERE id='source'").get()!.retry_at) - t;
 assert.ok(due > 60_000 && due < 75_000, `a minute later, not at the next look: ${due}`);
 fail('source', t + 10, 'provider'); assert.equal(failures(), 0);
 answer('b', t + 20, 'backup/model'); fail('source', t + 30, 'provider');
 assert.equal(failures(), 0, 'another model answered: nothing known of this one');
 answer('c', t + 40, 'primary/model'); fail('source', t + 50, 'provider');
 assert.equal(failures(), 1);
 fail('source', t + 60, 'provider');
 assert.equal(failures(), 1, 'since then nobody was answered');
 // A key is the provider's, so any model of it tells.
 answer('d', t + 1_000_000, 'primary/sibling'); fail('source', t + 1_000_010, 'auth');
 assert.equal(failures(), 2);
}));

test('the rest of a closed way doubles up to an hour, and starts over once it has answered', () => using(async (s, db) => {
 const rests = (code: FailureCode, n: number, from: number) => { const out: number[] = []; let at = from;
  for (let i = 0; i < n; i++) { s.failEvolution(s.beginEvolution('source', true, undefined, at, 'primary/model')!, code, at); const until = s.routeUntil('primary/model', 'primary', at); out.push((until - at) / 60_000); at = until + 1; }
  return out; };
 const t = Date.now();
 assert.deepEqual(rests('provider', 6, t), [0, 15, 30, 60, 60, 60]);
 db.exec('DELETE FROM model_calls; DELETE FROM route_health'); assert.deepEqual(rests('auth', 4, t), [15, 30, 60, 60]);
 db.exec('DELETE FROM model_calls; DELETE FROM route_health'); assert.deepEqual(rests('rate_limit', 8, t), [1, 2, 4, 8, 16, 32, 60, 60]);
 db.prepare("UPDATE model_calls SET outcome='done' WHERE rowid=(SELECT MAX(rowid) FROM model_calls)").run(); db.exec('DELETE FROM route_health');
 assert.deepEqual(rests('rate_limit', 2, t + 10 * 3_600_000), [1, 2]);
}));

test('what was refused never goes to a stand-in, whatever goes wrong the next time; to another model the person selects it does', async () => {
 const both = { ...context(), modelRegistry: { getAvailable: () => [primary, backup] } } as unknown as ExtensionContext;
 for (const first of ['safety', 'write_rejected'] as const) for (const then of ['rate_limit', 'auth', 'timeout', 'provider', 'invalid_output', 'context_limit'] as const) await using(async (s, db) => {
  const asked: string[] = []; let code: FailureCode = first;
  const go = (ctx = both) => evolveRouted(s, 'source', ctx, signal(), async (c) => { asked.push(modelKey(c.model!)); throw new EvolutionError(code); }, 'auto').catch(() => {});
  await go(); code = then;
  for (let i = 0; i < 4; i++) { db.exec('UPDATE sources SET retry_at=0'); if (i % 2) db.exec('DELETE FROM route_health'); await go();
   const { rest } = db.prepare('SELECT retry_at-failed_at AS rest FROM sources').get()!;
   if (!i && !ROUTE_CODES.includes(then)) assert.ok(Number(rest) >= 86_400_000, `${first}, then ${then}: it rests a day at the least, ${rest}`);
  }
  assert.ok(asked.length > 2); assert.ok(!asked.includes('backup/model'), `${first}, then ${then}: ${asked.join()}`);
  assert.equal(s.routingInfo('source').error, first, 'the reason stands');
  const mine = { ...both, model: backup } as unknown as ExtensionContext;
  db.exec('UPDATE sources SET retry_at=0; DELETE FROM route_health');
  assert.equal(await evolveRouted(s, 'source', mine, signal(), async (c) => { asked.push(modelKey(c.model!)); return ok(c); }, 'auto'), true);
  assert.equal(asked.at(-1), 'backup/model');
 });
});

test('a source nobody can be asked about holds no place in the queue, and another model takes up what the last one could not learn', () => using(async (s, db) => {
 const only = (m: object) => ({ model: m, modelRegistry: { getAvailable: () => [m] } }) as unknown as ExtensionContext;
 await evolveRouted(s, 'source', only(primary), signal(), async () => { throw new EvolutionError('quota'); }, 'auto').catch(() => {});
 assert.equal(s.learningBusy(), true, 'due, as another model may be asked at once');
 assert.equal(await evolveRouted(s, 'source', only(primary), signal(), async () => assert.fail('resting'), 'auto'), false);
 assert.equal(s.learningBusy(), false); assert.equal(s.pending(undefined, 'auto', Date.now() + 901_000), 'source', 'looked at again in a quarter of an hour at the most');
 s.capture(source('new')); assert.equal(s.learningBusy(), true);
 await evolveRouted(s, 'new', only(primary), signal(), async () => assert.fail('resting'), 'auto');
 assert.equal(s.learningBusy(), false, 'nor does one that never had a call');
 s.finishEvolution(s.beginEvolution('new', true)!, [], 'primary/model');
 const day = 86_400_000, due = () => Number(db.prepare("SELECT retry_at FROM sources WHERE id='source'").get()!.retry_at), now = Date.now();
 db.prepare("UPDATE sources SET state='failed',failures=9,last_error='invalid_output',failed_at=?,retry_at=? WHERE id='source'").run(now - 2 * day, now + 28 * day);
 s.rest('source', now + day); assert.equal(due(), now + 28 * day, 'a long rest is not cut short by it');
 s.selected('primary/model'); assert.equal(due(), now + 28 * day, 'nothing to go by yet, or the same model');
 s.selected('backup/model'); assert.ok(due() <= Date.now());
 db.prepare("UPDATE sources SET failed_at=?,retry_at=? WHERE id='source'").run(now, now + 30 * day);
 s.selected('primary/model'); s.selected('backup/model'); assert.equal(due(), now + day, 'once a day at the most');
}));
