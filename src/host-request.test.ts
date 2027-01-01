import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import memoryEvolution, { createMemoryEvolution, openMemoryAdmin, type HostNotice, type HostOptions, type MemoryEvolutionDependencies } from './index.ts';
import { MemoryStore, type DurableMemory, type Source } from './memory/memory-store.ts';
import { HABIT_PROMPT } from './memory/patterns.ts';
import { modelKey } from './memory/scheduler.ts';
import { EvolutionError } from './memory/recovery.ts';
import { openDatabase } from './memory/sqlite.ts';
import { passEntries } from '../scripts/eval-profile/passed.ts';

// What a host decides about the extension's own model calls: which records a learning request may carry
// (`learningFilter`), and whether a call goes out at all (`beforeRequest`). docs/embedding.md, "What learning
// may send" and "Asking before a background call".
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const never = () => new Promise<never>(() => {});
const boom = () => { throw new Error('a fault of the host'); };
async function until(what: string, done: () => boolean, ms = 5000) {
	const deadline = Date.now() + ms;
	while (!done()) { if (Date.now() > deadline) assert.fail(`waited in vain for ${what}`); await wait(5); }
}
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const model = (provider: string) => ({ provider, id: 'm', api: 'openai-completions', input: ['text'], reasoning: false, contextWindow: 128_000, maxTokens: 4096, cost: { input: 1, output: 2, cacheRead: 1, cacheWrite: 1 } });
type Reply = (call: { model: string; kind: 'learning' | 'habits' | 'entry' | 'merge'; input: any }) => unknown;

/** A store of one member, sessions of the embedded extension on it, and every request that went to a model. */
function place() {
	const dir = mkdtempSync(join(tmpdir(), 'pme-host-request-')), stateDir = join(dir, 'state');
	const store = <T>(fn: (s: MemoryStore) => T): T => { const s = new MemoryStore(stateDir, { legacyImport: false }); try { return fn(s); } finally { s.close(); } };
	const sql = (text: string) => { const db = openDatabase(join(stateDir, 'memory.sqlite')); try { return db.prepare(text).all().map((r) => ({ ...r })); } finally { db.close(); } };
	/** One thing to learn from, waiting. */
	const waiting = (id: string, content: string, kind: Source['kind'] = 'user') => store((s) => { s.capture({ id, scope: 'member-1', kind, content, createdAt: new Date().toISOString() }); });
	const session = async (options: Partial<MemoryEvolutionDependencies> = {}, { reply, models = [model('main')] }: { reply?: Reply; models?: object[] } = {}) => {
		const hooks = new Map<string, any>(), said: string[] = [], notices: HostNotice[] = [], sent: Parameters<Reply>[0][] = []; let command: any;
		const pi = { on: (e: string, h: any) => hooks.set(e, h), registerTool() {}, registerCommand: (_n: string, o: any) => { command = o.handler; } } as unknown as ExtensionAPI;
		const ctx = { cwd: dir, hasUI: true, mode: 'rpc', isIdle: () => true, model: models[0], modelRegistry: { getAvailable: () => models }, ui: { notify: (t: string) => said.push(t) },
			sessionManager: { getSessionId: () => 's1', getBranch: () => [] } } as unknown as ExtensionContext;
		await memoryEvolution(pi, { host: true, env: {}, scope: 'member-1', pollMs: 5, idlePollMs: 5, dreamIdleMs: 0, dreamScanMs: 0, onDigestTimeoutMs: 40, beforeRequestTimeoutMs: 40, policy: { dream: { enabled: false } },
			onNotice: (n) => { notices.push(n); },
			complete: async (c, system, input) => {
				const kind = system === HABIT_PROMPT ? 'habits' : /^Maintain a small factual memory/u.test(system) ? 'learning' : /entry|enter/iu.test(system.slice(0, 200)) && !/merge/iu.test(system.slice(0, 200)) ? 'entry' : 'merge';
				const call = { model: modelKey(c.model!), kind, input: JSON.parse(input) } as const;
				sent.push(call);
				const own = await reply?.(call);
				return { model: call.model, text: typeof own === 'string' ? own : kind === 'entry' ? passEntries(input) : kind === 'learning' ? '{"memories":[]}' : kind === 'merge' ? '{"operations":[]}' : '{"single":[],"patterns":[]}' };
			}, ...options, stateDir });
		return { ctx, said, sent, notices, fire: (event: string, value: object = {}) => hooks.get(event)?.(value, ctx), start: () => hooks.get('session_start')({}, ctx),
			run: async (line: string) => { await command(line, ctx); return said.at(-1)!; }, close: () => hooks.get('session_shutdown')({ reason: 'quit' }, ctx) };
	};
	const counts = () => { const admin = openMemoryAdmin({ stateDir }); try { return Object.fromEntries(Object.entries(admin.status().host.counts).map(([what, { n }]) => [what, n])); } finally { admin.close(); } };
	return { dir, stateDir, store, sql, waiting, session, counts, status: () => { const admin = openMemoryAdmin({ stateDir }); try { return admin.status(); } finally { admin.close(); } },
		done: () => sql("SELECT id FROM sources WHERE state='done'").length, sources: () => sql('SELECT * FROM sources ORDER BY id'), clean: () => rmSync(dir, { recursive: true, force: true }) };
}
async function using(fn: (f: ReturnType<typeof place>) => Promise<void>) { const f = place(); try { await fn(f); } finally { f.clean(); } }

const OPEN = 'The Atlas database port is 5432.', KEPT = 'The Atlas database password hint is Falcon.';
/** Two records of what the next source talks about, one of which the host keeps to itself. */
const two = (f: ReturnType<typeof place>) => f.store((s) => {
	s.capture({ id: 'compact:s0:1', scope: 'member-1', kind: 'summary', content: `## Critical Context\n- ${OPEN}\n- ${KEPT}`, createdAt: ago(3) });
	s.finishEvolution(s.beginEvolution('compact:s0:1')!, [], 'test/m');
	assert.equal(s.readMemories().length, 2, 'fixture');
});
const ASKS = 'The Atlas database port and the Atlas database password hint both changed.';

test('a record the host\'s learningFilter keeps back is in no learning request; what the agent sees is the filter\'s alone', () => using(async (f) => {
	two(f);
	f.store((s) => { s.capture({ id: 'compact:s0:2', scope: 'member-1', kind: 'summary', content: '## Critical Context\n- The Atlas database lives in Oslo.', createdAt: ago(3) }); s.finishEvolution(s.beginEvolution('compact:s0:2')!, [], 'test/m');
		s.act(s.readMemories().find((m) => m.content.includes('Oslo'))!.id, 'forget'); });
	const learned = f.done(), seen: { memory: Readonly<DurableMemory>; args: number }[] = [];
	f.waiting('user:s1:1', ASKS);
	const e = await f.session({ learningFilter: (...args: unknown[]) => { const memory = args[0] as DurableMemory; seen.push({ memory, args: args.length }); return !memory.content.includes('Falcon'); } });
	await e.start(); await until('learning', () => f.done() === learned + 1);
	assert.deepEqual(e.sent.map((c) => c.input.existing.map((m: DurableMemory) => m.content)), [[OPEN]]);
	assert.ok(!seen.some(({ memory }) => memory.content.includes('Oslo')), 'a forgotten text stays out of the host\'s hands');
	assert.ok(!JSON.stringify(e.sent[0]!.input.existing).includes('Falcon'));
	assert.ok(seen.length && seen.every(({ memory, args }) => Object.isFrozen(memory) && args === 1), 'read-only, and no use to look at');
	const { systemPrompt } = await e.fire('before_agent_start', { prompt: 'What is the Atlas database password hint?', systemPrompt: 'S' });
	assert.match(systemPrompt, /Falcon/u, 'the agent still sees it');
	await e.close();
	// Without the option both go, as before it existed; `filter` has no say in it.
	f.waiting('user:s1:2', ASKS);
	const without = await f.session({ filter: () => false });
	await without.start(); await until('learning', () => f.done() === learned + 2);
	assert.deepEqual(new Set(without.sent[0]!.input.existing.map((m: DurableMemory) => m.content)), new Set([OPEN, KEPT]));
	await without.close();
}));

test('a learningFilter that throws or answers with a promise keeps the record back, is counted, and never fails the learning', async () => {
	for (const [what, learningFilter] of [['learningFilterFailed', boom], ['learningFilterPromise', (async () => boom()) as never], [undefined, (() => 1) as never]] as const) await using(async (f) => {
		two(f); f.waiting('user:s1:1', ASKS);
		const e = await f.session({ learningFilter });
		await e.start(); await until('learning', () => f.done() === 2);
		assert.deepEqual(e.sent.map((c) => c.input.existing), [[]]);
		assert.deepEqual(e.notices.map((n) => n.id), what === 'learningFilterPromise' ? ['host_error:learningFilter'] : []);
		if (what === 'learningFilterPromise') assert.match(await e.run('status'), /\nHost learning filter: returned a promise at least once/u);
		await e.close();
		assert.deepEqual(f.counts(), what ? { [what]: 2 } : {}, 'once for each record');
	});
});

test('what is kept back takes no place from another record, and cannot be named by the reply', () => using(async (f) => {
	// 40 newer records about the same thing, all kept back, before the one that may go.
	f.store((s) => {
		s.capture({ id: 'compact:s0:0', scope: 'member-1', kind: 'summary', content: `## Critical Context\n- ${OPEN}`, createdAt: ago(9) });
		s.finishEvolution(s.beginEvolution('compact:s0:0')!, [], 'test/m');
		for (let i = 0; i < 40; i++) {
			s.capture({ id: `compact:n${i}:1`, scope: 'member-1', kind: 'summary', content: `## Critical Context\n- The Atlas database replica ${i} is secret.`, createdAt: ago(3) });
			s.finishEvolution(s.beginEvolution(`compact:n${i}:1`)!, [], 'test/m');
		}
	});
	const done = f.done(), secret = f.store((s) => s.readMemories().find((m) => m.content.includes('replica 7'))!);
	f.waiting('user:s1:1', 'The Atlas database port and each Atlas database replica changed.');
	const learningFilter = (m: Readonly<DurableMemory>) => !m.content.includes('secret');
	const e = await f.session({ learningFilter }, { reply: () => JSON.stringify({ memories: [{ kind: 'fact', content: 'The Atlas database replica 7 is public.', replaces: secret.id }] }) });
	await e.start(); await until('the answer', () => e.sent.length > 0); await wait(30); await e.close();
	assert.deepEqual(e.sent[0]!.input.existing.map((m: DurableMemory) => m.content), [OPEN]);
	assert.equal(f.done(), done, 'the reply was refused whole');
	assert.equal(f.store((s) => s.memory(secret.id))!.content, secret.content);
}));

test('a record corrected into one the host keeps back, while the host was asked about the call, is not sent', () => using(async (f) => {
	two(f); f.waiting('user:s1:2', ASKS);
	const id = f.store((s) => s.readMemories().find((m) => m.content === OPEN)!.id);
	const e = await f.session({ learningFilter: (m) => !m.content.includes('secret'), beforeRequest: () => { f.store((s) => s.act(id, 'correct', 'The Atlas database port is secret.')); } });
	await e.start(); await until('learning', () => f.done() === 2);
	assert.deepEqual(e.sent[0]!.input.existing.map((m: DurableMemory) => m.content), [KEPT]);
	await e.close();
}));

test('the learningFilter answers again once the call is let out, and that answer counts', () => using(async (f) => {
	two(f); f.waiting('user:s1:1', ASKS);
	let closed = false;
	const e = await f.session({ learningFilter: (m) => !(closed && m.content === KEPT), beforeRequest: () => { closed = true; } });
	await e.start(); await until('learning', () => f.done() === 2); await e.close();
	assert.deepEqual(e.sent[0]!.input.existing.map((m: DurableMemory) => m.content), [OPEN]);
	f.waiting('user:s1:2', ASKS);
	const faulty = await f.session({ learningFilter: boom, beforeRequest: () => true });
	await faulty.start(); await until('learning', () => f.done() === 3); await faulty.close();
	assert.deepEqual(f.counts(), { learningFilterFailed: 4 }, 'each time it was asked: two records, twice');
}));

test('a tool result is not given up because its record changed right after the host was asked about it; with every record kept back it ends, and no call is asked about', async () => {
	// [what the filter says, the record changes at its nth question, `beforeRequest` is set] and what follows.
	for (const [keep, at, both, asked] of [[true, 0, true, 1], [true, 1, false, 0], [true, 1, true, 1], [true, 2, true, 2], [false, 0, false, 0], [false, 0, true, 0]] as const) await using(async (f) => {
		const target = f.store((s) => {
			s.capture({ id: 'compact:s0:1', scope: 'member-1', kind: 'summary', content: '## Progress\n### In Progress\n- Commit the Atlas proxy fix', createdAt: ago(3) });
			s.finishEvolution(s.beginEvolution('compact:s0:1')!, [], 'test/m');
			return s.readMemories()[0]!;
		});
		f.store((s) => { s.capture({ id: 'progress:s1:1', scope: 'member-1', kind: 'progress', content: '{"tool":"bash","output":"committed"}', createdAt: new Date().toISOString(), targets: [target.id] }); });
		let filtered = 0, questions = 0;
		const e = await f.session({ learningFilter: () => {
			// Marked useful by another process: the same words and the same date, yet not the record the host is looking at.
			if (++filtered === at) assert.ok(f.store((s) => s.feedback(target.id, 'useful')), 'fixture');
			return keep;
		}, ...(both ? { beforeRequest: () => { questions++; } } : {}) });
		await e.start(); await until('the end of it', () => f.done() === 2); await wait(20); await e.close();
		assert.deepEqual([e.sent.map((c) => c.input.existing.map((m: DurableMemory) => m.id)), questions], [keep ? [[target.id]] : [], asked], `${keep} ${at} ${both}`);
		const [source] = f.sources().filter((s) => s.id === 'progress:s1:1');
		assert.deepEqual([source!.attempt, source!.calls], keep ? [1, 1] : [0, 0]);
	});
});

test('the learningFilter is asked while the store is free, about the very text that would go', () => using(async (f) => {
	two(f);
	const event = f.store((s) => s.act(s.readMemories().find((m) => m.content === OPEN)!.id, 'correct', 'The Atlas database port is public.'));
	await wait(5); f.waiting('user:s1:1', ASKS);
	// What it is shown is what it decides on: a record that changes right then is not in this request, not even
	// one put back as it was, which no date tells.
	let undone = false;
	const e = await f.session({ learningFilter: (m) => { if (m.content.includes('public') && !undone) { undone = true; f.store((s) => s.undo(event)); } return true; } });
	const from = Date.now();
	await e.start(); await until('learning', () => f.done() === 2);
	assert.ok(Date.now() - from < 2000, 'the host could write to the same store meanwhile');
	assert.deepEqual(e.sent[0]!.input.existing.map((m: DurableMemory) => m.content), [KEPT]);
	assert.ok(f.store((s) => s.readMemories()).some((m) => m.content === OPEN), 'fixture');
	await e.close();
}));

/** The state a host page and the scheduler go by; nothing in it may move while calls are not let out. */
const books = (f: ReturnType<typeof place>) => ({ sources: f.sources(), calls: f.sql('SELECT * FROM model_calls'), routes: f.sql('SELECT * FROM route_health'), learning: f.status().learning });

test('50 calls not let out in a row: nothing sent, nothing in the store moves, and with a yes the source is learned from', () => using(async (f) => {
	f.waiting('user:s1:1', 'From now on always answer in English.');
	const before = books(f);
	assert.deepEqual(before.learning, { blocked: null, waiting: 1, running: 0, failed: 0, paused: 0, oldestWaitingAt: JSON.parse(String(before.sources[0]!.data)).createdAt, lastLearnedAt: null, lastFailure: null }, 'and so it is while the calls are held back');
	let asked = 0, open = false;
	const e = await f.session({ refusedPauseMs: 0, beforeRequest: () => { asked++; return open; } });
	await e.start(); await until('50 questions', () => asked >= 50);
	assert.equal(e.sent.length, 0);
	assert.deepEqual(books(f), before);
	assert.equal(Number(before.sources[0]!.calls) + Number(before.sources[0]!.attempt), 0, 'fixture: nothing was counted to begin with');
	assert.ok((await e.fire('before_agent_start', { prompt: 'hello', systemPrompt: 'S' }))?.systemPrompt !== '', 'the person\'s own turn goes on');
	assert.deepEqual([e.notices, e.said], [[], []], 'no failure, and nothing to tell the person');
	open = true;
	await until('learning', () => f.done() === 1);
	assert.equal(e.sent.length, 1);
	await e.close();
	assert.ok(f.counts().beforeRequestRefused! >= 50); assert.deepEqual(Object.keys(f.counts()), ['beforeRequestRefused']);
}));

test('only false, a throw and silence hold a call back; the host is told what goes where, for whom', () => using(async (f) => {
	let n = 0;
	const goes: [string, NonNullable<HostOptions['beforeRequest']>][] = [['nothing', () => {}], ['true', () => true], ['a promise of nothing', async () => {}]];
	for (const [what, answer] of goes) {
		f.waiting(`user:s0:${++n}`, `From now on always answer in language ${n}.`);
		const seen: unknown[][] = [];
		const e = await f.session({ beforeRequest: (...args) => { seen.push(args); return answer(...args); } });
		await e.start(); await until(what, () => f.done() === n); await e.close();
		assert.equal(seen.length, 1);
		assert.equal(seen[0]![0], e.ctx.model); assert.equal(seen[0]![1], e.ctx);
		assert.deepEqual(seen[0]!.slice(2), [{ purpose: 'learning', sessionId: 's1', scope: 'member-1', sourceId: `user:s0:${n}` }]);
	}
	const stays: [string, NonNullable<HostOptions['beforeRequest']>][] = [['beforeRequestRefused', () => false], ['beforeRequestRefused', async () => false], ['beforeRequestFailed', boom], ['beforeRequestFailed', async () => boom()],
		['beforeRequestTimeout', never], ['beforeRequestTimeout', async () => { await wait(70); return true; }]];
	f.waiting('user:s0:last', 'From now on always answer in Latin.');
	const total: Record<string, number> = {};
	for (const [what, beforeRequest] of stays) {
		let asked = 0;
		const e = await f.session({ beforeRequest: (...args) => { asked++; return beforeRequest(...args); } });
		await e.start(); await until('the question', () => asked > 0); await wait(100);
		assert.equal(asked, 1, 'and not again in the pause'); assert.equal(e.sent.length, 0, what);
		assert.match(await e.run('status'), /\nHost request check: 1 background call\(s\) not let out \(refused \d, failed \d, no answer in time \d\); none is tried again before 20/u);
		await e.close();
		total[what] = (total[what] ?? 0) + 1;
		assert.deepEqual(f.counts(), total);
	}
	assert.equal(f.done(), n);
}));

test('after a no this process neither asks nor sends for a while, whatever comes in; the person\'s own command asks at once, and a yes ends the pause', () => using(async (f) => {
	f.waiting('user:s0:1', 'From now on always answer in English.');
	let asked = 0, open = false, filtered = 0;
	f.store((s) => { s.capture({ id: 'compact:s0:1', scope: 'member-1', kind: 'summary', content: `## Critical Context\n- ${OPEN}`, createdAt: ago(3) }); s.finishEvolution(s.beginEvolution('compact:s0:1')!, [], 'test/m'); });
	const e = await f.session({ learningFilter: () => { filtered++; return true; }, beforeRequest: () => { asked++; return open; } });
	await e.start(); await until('the question', () => asked === 1);
	const looked = filtered;
	await wait(60);
	assert.equal(filtered, looked, 'nothing is prepared in the pause either');
	await e.fire('agent_end', { messages: [{ role: 'user', timestamp: Date.now(), content: 'From now on always use tabs.' }] }); await e.fire('agent_settled', {});
	await wait(60);
	assert.equal(f.sources().length, 3, 'captured as ever'); assert.equal(asked, 1);
	assert.equal(await e.run('evolve'), 'The host application did not let this model call go out, so nothing was learned now. The source keeps waiting.');
	assert.equal(asked, 2);
	assert.match(await e.run('evolve user:s0:1'), /did not let this model call go out/u);
	assert.equal(asked, 3); assert.equal(e.sent.length, 0);
	// A new process does not know of the pause.
	let other = 0;
	const next = await f.session({ beforeRequest: () => { other++; return false; } });
	await next.start(); await until('its own question', () => other === 1); await next.close();
	open = true;
	assert.equal(await e.run('evolve'), 'Memory evolution completed.');
	await until('the rest', () => f.done() === 3);
	assert.equal(e.sent.length, 2);
	await e.close();
}));

test('/memory evolve while the host still thinks about that very source: a no to the one is not the answer to the other', () => using(async (f) => {
	f.waiting('user:s0:1', 'From now on always answer in English.');
	let asked = 0;
	const e = await f.session({ beforeRequestTimeoutMs: 1000, beforeRequest: async () => { if (++asked > 1) return true; await wait(40); return false; } });
	await e.start(); await until('the question', () => asked === 1);
	assert.equal(await e.run('evolve user:s0:1'), 'Memory evolution completed.');
	assert.equal(asked, 2);
	await e.close();
}));

test('/memory evolve cancelled while the host thinks: nothing is held against the source or the host', () => using(async (f) => {
	f.waiting('user:s0:1', 'From now on always answer in English.');
	const before = books(f), stop = new AbortController();
	let asked = 0;
	const e = await f.session({ beforeRequestTimeoutMs: 60_000, beforeRequest: () => { asked++; return stop.signal.aborted ? true : never(); } });
	(e.ctx as { signal?: AbortSignal }).signal = stop.signal;
	const command = e.run('evolve user:s0:1');
	await until('the question', () => asked === 1); stop.abort();
	assert.doesNotMatch(await command, /did not let/u, 'the host said nothing');
	assert.deepEqual(books(f), before); assert.equal(e.sent.length, 0);
	// Nor does it start the pause.
	(e.ctx as { signal?: AbortSignal }).signal = undefined;
	await e.start(); await until('learning', () => f.done() === 1);
	assert.deepEqual([asked, e.sent.length], [2, 1]);
	await e.close();
	assert.deepEqual(f.counts(), {});
}));

test('a no to the person\'s own command starts the pause as well', () => using(async (f) => {
	f.waiting('user:s0:1', 'From now on always answer in English.');
	let asked = 0;
	const e = await f.session({ beforeRequest: () => { asked++; return false; } });
	await e.run('evolve'); await e.start(); await wait(60);
	assert.equal(asked, 1);
	await e.close();
}));

test('each model is asked about by itself, and a no is not taken to another', () => using(async (f) => {
	const models = [model('main'), model('backup')];
	f.waiting('user:s0:1', 'From now on always answer in English.');
	for (const no of ['main', 'backup']) {
		const asked: string[] = [];
		const e = await f.session({ policy: { routing: { crossProviderFallback: true }, dream: { enabled: false } }, beforeRequest: (m) => { asked.push(m.provider); return m.provider !== no; } }, { models, reply: () => { throw new EvolutionError('auth'); } });
		await e.start(); await until('the question', () => asked.includes(no)); await wait(40);
		assert.deepEqual(asked, no === 'main' ? ['main'] : ['main', 'backup']);
		assert.deepEqual(e.sent.map((c) => c.model), no === 'main' ? [] : ['main/m']);
		// The first model's failure is one, and is told; the no is none.
		assert.deepEqual(e.notices.map((n) => [n.kind, /\(auth\)/u.test(n.text)]), no === 'main' ? [] : [['learning_failed', true]]);
		await e.close();
	}
	const [source] = f.sources();
	assert.deepEqual([source!.calls, source!.attempt, source!.call_models], [0, 1, '["main/m"]'], 'only the call that was made is an attempt, and a refused key takes none of the source\'s own calls');
}));

test('the host is not asked about a call that could not go out, and not twice about one that could', () => using(async (f) => {
	f.waiting('user:s0:1', 'From now on always answer in English.');
	let asked = 0;
	const full = await f.session({ policy: { routing: { callsPerHour: 1 }, dream: { enabled: false } }, beforeRequest: () => { asked++; } });
	await full.start(); await until('learning', () => f.done() === 1);
	assert.equal(asked, 1);
	f.waiting('user:s0:2', 'From now on always use tabs.');
	await wait(60);
	assert.equal(asked, 1, 'this hour\'s calls are used up');
	// Nothing it nominated is left to update: it ends without a call, as it does without a host.
	f.store((s) => { s.capture({ id: 'progress:s0:3', scope: 'member-1', kind: 'progress', content: '{"tool":"bash"}', createdAt: new Date().toISOString(), targets: ['0'.repeat(16)] }); });
	await full.close();
	const e = await f.session({ beforeRequest: () => { asked++; return false; } });
	await e.run('evolve progress:s0:3');
	assert.equal(asked, 1); assert.equal(f.sql("SELECT state FROM sources WHERE id='progress:s0:3'")[0]!.state, 'done');
	await e.close();
}));

test('the session can close, and the memory be erased, while the host thinks: nothing is sent', () => using(async (f) => {
	f.waiting('user:s0:1', 'From now on always answer in English.');
	const before = f.sources();
	let asked = 0;
	const shut = await f.session({ beforeRequestTimeoutMs: 60_000, beforeRequest: () => { asked++; return never(); } });
	await shut.start(); await until('the question', () => asked === 1);
	const from = Date.now();
	await shut.close();
	assert.ok(Date.now() - from < 1000, 'the close does not wait for the host');
	assert.deepEqual(f.sources(), before); assert.deepEqual(f.counts(), {}, 'no answer was due');
	let let_out!: () => void;
	const e = await f.session({ beforeRequestTimeoutMs: 60_000, beforeRequest: () => { asked++; return new Promise<void>((done) => { let_out = done; }); } });
	await e.start(); await until('the question', () => asked === 2);
	f.store((s) => s.erase());
	let_out(); await wait(40);
	assert.equal(e.sent.length, 0); assert.deepEqual(f.sources(), []); assert.deepEqual(e.notices, []);
	await e.close();
}));

/** A member whose sessions say one thing again and again: a dream asks one model call for the habit, and one to check it. */
const habitual = (f: ReturnType<typeof place>) => f.store((s) => {
	for (let d = 96; d > 89; d--) s.capture({ id: `user:w${d}:x`, scope: 'member-1', kind: 'user', content: 'go on', createdAt: ago(d) });
	for (const [i, d] of [25, 18, 11, 4].entries()) s.capture({ id: `compact:s${i}:${d}`, scope: 'member-1', kind: 'summary', content: `## Constraints & Preferences\n- Run the full check before opening pull request number ${i}`, createdAt: ago(d) });
	for (let id; (id = s.pending(undefined, true)); ) s.finishEvolution(s.beginEvolution(id, true)!, [], 'main/m');
});
const DREAM = { policy: { dream: { enabled: true, habits: true } } } as const;
const pattern: Reply = ({ kind, input }) => kind !== 'habits' ? undefined
	: JSON.stringify({ single: [], patterns: [{ statement: 'Run the full check before opening a pull request', same: null, category: 'process', assistantSaid: [], replaces: null, cites: input.records.filter((r: DurableMemory) => /check/u.test(r.content)).map((r: DurableMemory) => r.id) }] });
const runs = (f: ReturnType<typeof place>) => f.store((s) => s.dreamRuns(20)).filter((r) => r.finishedAt);

test('an automatic dream does not begin without a yes and stays due; its first call is not asked about twice', () => using(async (f) => {
	habitual(f);
	const before = books(f), tables = () => ['dream_runs', 'events', 'memories', 'metadata'].map((t) => f.sql(`SELECT * FROM ${t}`));
	const store = tables();
	let asked: string[] = [];
	const no = await f.session({ ...DREAM, refusedPauseMs: 0, beforeRequest: (_m, _c, call) => { asked.push(call.purpose); assert.deepEqual(call, { purpose: 'dreaming', sessionId: 's1', scope: 'member-1' }); return false; } }, { reply: pattern });
	await no.start(); await until('questions', () => asked.length >= 3);
	assert.deepEqual(books(f), before); assert.deepEqual(tables(), store, 'not even begun');
	assert.match(await no.run('status'), /due once Pi is idle/u);
	await no.close();
	asked = [];
	const yes = await f.session({ ...DREAM, beforeRequest: (_m, _c, call) => { asked.push(call.purpose); } }, { reply: pattern });
	await yes.start(); await until('the dream', () => runs(f).length === 1);
	assert.deepEqual(yes.sent.map((c) => c.kind), ['habits', 'entry']);
	assert.equal(asked.length, 2, 'one question a call');
	await yes.close();
	assert.equal(f.store((s) => s.readMemories().filter((m) => m.habit && m.profile).length), 1);
}));

test('a no in the middle of a dream ends its calls as a used-up budget does: what is done stays, the rest waits', () => using(async (f) => {
	habitual(f);
	let asked = 0;
	const e = await f.session({ ...DREAM, beforeRequest: () => ++asked === 1 }, { reply: pattern });
	await e.start(); await until('the dream', () => runs(f).length === 1); await wait(40);
	assert.deepEqual(e.sent.map((c) => c.kind), ['habits']); assert.equal(asked, 2);
	const [run] = runs(f);
	assert.deepEqual([run!.data.failures, (run!.data.habits as { unanswered?: unknown }).unanswered], [[], undefined], 'no model failed');
	assert.ok(!('notLetOut' in run!.data));
	assert.equal(f.store((s) => s.readMemories().filter((m) => m.profile).length), 0, 'unchecked, so not in the profile yet');
	await e.close();
	// The next run goes on where this one stopped.
	const next = await f.session(DREAM);
	assert.match(await next.run('dream'), /^Dream run /u);
	assert.deepEqual(next.sent.map((c) => c.kind), ['entry'], 'only the question left open');
	assert.equal((runs(f)[0]!.data.habits as { checked?: number }).checked, 1);
	await next.close();
}));

test('the host is not asked about a dream\'s call this hour has no room for', () => using(async (f) => {
	habitual(f);
	let asked = 0;
	const e = await f.session({ policy: { ...DREAM.policy, routing: { callsPerHour: 2 } }, beforeRequest: () => { asked++; } }, { reply: pattern });
	await e.run('dream');
	assert.deepEqual(e.sent.map((c) => c.kind), ['habits'], 'fixture: dreaming may use half of them');
	assert.equal(asked, 1);
	await e.close();
}));

test('a stand-in for the habits is asked about too; one not let out, or not sent as a record was forgotten meanwhile, is not taken for a model that failed', async () => {
	for (const why of ['a no', 'forgotten'] as const) await using(async (f) => {
		habitual(f);
		const asked: string[] = [], models = [model('main'), model('backup')];
		const e = await f.session({ policy: { ...DREAM.policy, routing: { crossProviderFallback: true } }, beforeRequest: (m) => {
			asked.push(m.provider);
			if (m.provider === 'main') return true;
			if (why === 'forgotten') f.store((s) => s.act(s.readMemories()[0]!.id, 'forget'));
			return why !== 'a no';
		} }, { models, reply: () => { throw new EvolutionError('timeout'); } });
		await e.start(); await until('the dream', () => runs(f).length === 1); await wait(20);
		assert.deepEqual(asked, ['main', 'backup']); assert.deepEqual(e.sent.map((c) => c.model), ['main/m']);
		assert.equal((runs(f)[0]!.data.habits as { unanswered?: unknown }).unanswered, undefined);
		await e.close();
	});
});

test('a stand-in for the entry check that is not let out does not count against the entry, which is asked about again', () => using(async (f) => {
	habitual(f);
	let open = false;
	const e = await f.session({ policy: { ...DREAM.policy, routing: { crossProviderFallback: true } }, beforeRequest: (m) => m.provider === 'main' || open },
		{ models: [model('main'), model('backup')], reply: (call) => { if (call.kind === 'entry' && call.model === 'main/m') throw new EvolutionError('timeout'); return pattern(call); } });
	const fails = () => JSON.parse(String(f.sql("SELECT value FROM metadata WHERE key='dream_habits'")[0]!.value)).patterns.map((p: { check?: { asks?: { fails?: number } } }) => p.check?.asks?.fails ?? 0);
	assert.match(await e.run('dream'), /The host application did not let its model calls go out/u);
	assert.deepEqual(e.sent.map((c) => `${c.kind} ${c.model}`), ['habits main/m', 'entry main/m']);
	assert.deepEqual(fails(), [0]);
	open = true;
	await e.run('dream');
	assert.equal((runs(f)[0]!.data.habits as { checked?: number }).checked, 1);
	assert.equal(e.sent.at(-1)!.model, 'backup/m');
	await e.close();
}));

test('an automatic dream is asked about with the model its first call would go to', () => using(async (f) => {
	habitual(f);
	const db = openDatabase(join(f.stateDir, 'memory.sqlite')); try { db.prepare("INSERT INTO route_health(id,until,code) VALUES ('model:main/m',?,'timeout')").run(Date.now() + 600_000); } finally { db.close(); }
	const asked: string[] = [];
	const e = await f.session({ policy: { ...DREAM.policy, routing: { crossProviderFallback: true } }, beforeRequest: (m) => { asked.push(m.provider); return false; } }, { models: [model('main'), model('backup')] });
	await e.start(); await until('the question', () => asked.length > 0);
	assert.deepEqual(asked, ['backup'], 'the session\'s own model rests');
	await e.close();
}));

test('the yes to begin a dream is for the model it was given for: when the input fits only another, that one is asked about', () => using(async (f) => {
	habitual(f);
	const asked: string[] = [];
	const e = await f.session({ policy: { ...DREAM.policy, routing: { crossProviderFallback: true } }, beforeRequest: (m) => { asked.push(m.provider); } },
		{ models: [{ ...model('main'), contextWindow: 1500, maxTokens: 500 }, model('backup')] });
	await e.start(); await until('the dream', () => runs(f).length === 1); await e.close();
	assert.deepEqual([asked, e.sent.map((c) => c.model)], [['main', 'backup'], ['backup/m']]);
}));

test('/memory dream asks there and then, once, also in the pause, and says when nothing was let out', () => using(async (f) => {
	habitual(f);
	f.store((s) => s.capture({ id: 'compact:t:1', scope: 'member-1', kind: 'summary', createdAt: ago(30), content: '## Progress\n### Done\n- Atlas release notes drafted for version 2 rollout plan\n- atlas release notes drafted for version 2 rollout plan.' }));
	f.store((s) => { s.finishEvolution(s.beginEvolution('compact:t:1')!, [], 'main/m'); });
	const db = openDatabase(join(f.stateDir, 'memory.sqlite')); try { db.exec("UPDATE events SET data=json_set(data,'$.at','2026-11-01T09:00:00.000Z')"); } finally { db.close(); }
	let asked = 0;
	const e = await f.session({ ...DREAM, beforeRequest: () => { asked++; return false; } }, { reply: pattern });
	await e.start(); await until('the question', () => asked === 1);
	const said = await e.run('dream');
	assert.match(said, /^Dream run [a-f0-9]{8}: .* The host application did not let its model calls go out\. \/memory dream undo reverts it\.$/u);
	assert.equal(asked, 2, 'one question for the whole command'); assert.equal(e.sent.length, 0);
	assert.equal(f.store((s) => s.readMemories().filter((m) => m.status === 'forgotten').length), 1, 'the tidying that needs no model is done');
	await e.close();
}));

test('erased, or a record forgotten, while the host thinks about a dream\'s call: it is not sent', async () => {
	for (const [what, merging] of [['erase', true], ['forget', true], ['forget', false]] as const) await using(async (f) => {
		habitual(f);
		// Records changed just now are left alone: once they are old, a call to merge them goes before the one for habits.
		if (merging) { const db = openDatabase(join(f.stateDir, 'memory.sqlite')); try { db.exec("UPDATE events SET data=json_set(data,'$.at','2026-11-01T09:00:00.000Z')"); } finally { db.close(); } }
		const plain = await f.session(DREAM);
		assert.match(await plain.run('dream preview'), merging ? /; 1 group\(s\) worth/u : /; 0 group\(s\) worth/u, 'fixture');
		await plain.close();
		const e = await f.session({ ...DREAM, beforeRequest: (_m, _c, call) => {
			if (call.purpose === 'dreaming') f.store((s) => { if (what === 'erase') s.erase(); else { const m = s.readMemories().find((x) => /number 2/u.test(x.content) && x.status !== 'forgotten'); if (m) s.act(m.id, 'forget'); } });
		} }, { reply: pattern });
		await e.run('dream');
		assert.ok(!JSON.stringify(e.sent).includes('number 2'));
		// After a merge call that was held back the run still looks for habits, in the records as they now are.
		assert.deepEqual(e.sent.map((c) => c.kind), what === 'forget' && merging ? ['habits', 'entry'] : []);
		assert.equal(f.sql('SELECT * FROM dream_seen').length, 0, 'the others still wait to be merged, and are not taken for a call that failed');
		if (what === 'erase') assert.deepEqual([f.sources(), f.store((s) => s.readMemories())], [[], []]);
		await e.close();
	});
});

test('both options must be functions, and are known at load', () => {
	for (const name of ['learningFilter', 'beforeRequest'] as const) {
		assert.throws(() => createMemoryEvolution({ [name]: true as never }), new RegExp(`${name} must be a function`, 'u'));
		assert.doesNotThrow(() => createMemoryEvolution({ [name]: () => true }));
	}
});
