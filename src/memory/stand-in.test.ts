import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { MemoryStore, type Source } from './memory-store.ts';
import { openDatabase } from './sqlite.ts';
import { DEFAULT_DREAM_POLICY } from './dream-policy.ts';
import { habitsUnanswered, runDream, type DreamReport } from './dream.ts';
import { ENTRY_PROMPT } from './entry.ts';
import { HABIT_PROMPT, parseHabitState } from './patterns.ts';
import { EvolutionError, type FailureCode } from './recovery.ts';
import { evolveRouted, modelKey } from './scheduler.ts';
import { Overtaken } from './erase.ts';
import { passEntries } from '../../scripts/eval-profile/passed.ts';

// F28: the habits and the entry check take one answer a run (I15), from whichever model gives it. A model that gives
// none leaves the question to one stand-in, unless something speaks against sending the same records again.
const HABITS = { ...DEFAULT_DREAM_POLICY, habits: true };
const model = (provider: string, extra: object = {}) => ({ provider, id: 'model', api: 'openai-completions', input: ['text'], reasoning: false,
	contextWindow: 128_000, maxTokens: 8192, cost: { input: 1, output: 2, cacheRead: 1, cacheWrite: 1 }, ...extra });
const first = model('primary'), second = model('backup');
const pi = (models: object[] = [first, second]) => ({ model: models[0], modelRegistry: { getAvailable: () => models } }) as unknown as ExtensionContext;
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const said = (session: string, daysAgo: number, line: string): Source =>
	({ id: `compact:${session}:${daysAgo}`, scope: '/p', kind: 'summary', content: `## Constraints & Preferences\n- ${line}`, createdAt: ago(daysAgo) });
/** Every source learned, so that learning is not waiting for its turn. */
const learned = (s: MemoryStore) => { for (let id; (id = s.pending(undefined, true)); ) s.finishEvolution(s.beginEvolution(id, true)!, [], 'primary/model'); };
type Kind = 'habits' | 'entry' | 'merge';
const CHECK = 'Run the full check before opening a pull request', MOOD = 'Write commit messages in the imperative mood';
/** A dreaming model: what `on` returns or throws for a call, else a fair answer. `asked` is every call, in order,
 * and `inputs` what each was sent. */
function fake(on: (kind: Kind, model: string, signal: AbortSignal) => unknown) {
	const asked: string[] = [], inputs: string[] = [];
	const complete = async (c: ExtensionContext, system: string, input: string, signal: AbortSignal) => {
		const kind: Kind = system === HABIT_PROMPT ? 'habits' : system === ENTRY_PROMPT ? 'entry' : 'merge', name = modelKey(c.model!);
		asked.push(`${kind} ${c.model!.provider}`); inputs.push(input);
		const own = await on(kind, c.model!.provider, signal);
		if (typeof own === 'string') return { model: name, text: own };
		if (kind === 'entry') return { model: name, text: passEntries(input) };
		if (kind === 'merge') return { model: name, text: '{"operations":[]}' };
		const { records } = JSON.parse(input) as { records: { id: string; content: string }[] };
		const patterns = ([[CHECK, /check/u], [MOOD, /imperative/u]] as const).map(([statement, about]) =>
			({ statement, same: null, category: 'process', assistantSaid: [], replaces: null, cites: records.filter((r) => about.test(r.content)).map((r) => r.id) }));
		return { model: name, text: JSON.stringify({ single: [], patterns: patterns.filter((p) => p.cites.length) }) };
	};
	return { asked, inputs, complete };
}
const fails = (code: FailureCode) => { throw new EvolutionError(code); };
async function using(fn: (s: MemoryStore, dir: string) => Promise<void>, policy?: object) {
	const dir = mkdtempSync(join(tmpdir(), 'pme-stand-in-'));
	let s: MemoryStore | undefined;
	try {
		if (policy) writeFileSync(join(dir, 'recovery.json'), JSON.stringify(policy));
		s = new MemoryStore(dir);
		// Seven days of work long ago settle the first version; then one thing said in four sessions.
		for (let d = 96; d > 89; d--) s.capture({ id: `user:w${d}:x`, scope: '/p', kind: 'user', content: 'go on', createdAt: ago(d) });
		for (const [i, d] of [25, 18, 11, 4].entries()) s.capture(said(`s${i}`, d, `Run the full check before opening pull request number ${i}`));
		learned(s);
		await fn(s, dir);
	} finally { s?.close(); rmSync(dir, { recursive: true, force: true }); }
}
const dream = (s: MemoryStore, f: ReturnType<typeof fake>, { host = pi(), manual = true, timeoutMs = undefined as number | undefined } = {}): Promise<DreamReport> =>
	runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual, complete: f.complete as never, ...(timeoutMs ? { timeoutMs } : {}) });

test('no answer from the selected model: one stand-in is asked, for the habits and for the entry check, and the habit joins', async () => {
	for (const code of ['timeout', 'provider', 'auth', 'quota', 'rate_limit', 'request', 'interrupted'] as const) await using(async (s) => {
		const f = fake((kind, provider) => { if (kind !== 'merge' && provider === 'primary') fails(code); });
		const report = await dream(s, f, { manual: false });
		const of = (kind: Kind) => f.asked.filter((x) => x.startsWith(kind));
		assert.deepEqual(of('habits'), ['habits primary', 'habits backup'], code);
		assert.equal(of('entry').at(-1), 'entry backup', code);
		assert.ok(of('entry').length <= 2);
		assert.equal(s.profileMembers().length, 1, `${code}: the habit is in the profile`);
		assert.ok(report.failures.includes(`primary/model: habits ${code}`), 'which call failed is said');
		assert.equal(report.habits.unanswered, undefined, 'it was answered');
		assert.equal(s.dreamState().down, undefined, `${code}: the run reached a model`);
	});
});

test('one answer a run: what a second model says is never joined to the first, and a healthy model is asked once', () => using(async (s) => {
	const f = fake(() => undefined);
	const report = await dream(s, f);
	assert.deepEqual(f.asked.filter((x) => !x.startsWith('merge')), ['habits primary', 'entry primary']);
	assert.deepEqual(report.failures, []);
	assert.equal(parseHabitState(s.habitState())!.patterns.length, 1);
}));

test('an answer that cannot be used, and a refusal, are not taken to another model', async () => {
	const bad: [string, (kind: Kind) => unknown][] = [['not JSON', (k) => (k === 'habits' ? 'sorry' : undefined)],
		...(['invalid_output', 'output_limit', 'safety'] as const).map((c): [string, (kind: Kind) => unknown] => [c, (k) => (k === 'habits' ? fails(c) : undefined)])];
	for (const [what, on] of bad) await using(async (s) => {
		const f = fake(on), report = await dream(s, f);
		assert.deepEqual(f.asked.filter((x) => x.startsWith('habits')), ['habits primary'], what);
		assert.equal(report.habits.unanswered?.length, 1, `${what}: no usable answer`);
		assert.deepEqual(parseHabitState(s.habitState())?.read ?? {}, {}, `${what}: read again next time`);
	});
});

test('a refusal ends a merge call too; another failure of one still goes to a stand-in', async () => {
	for (const [code, expected] of [['safety', ['merge primary']], ['provider', ['merge primary', 'merge backup']]] as const) await using(async (s, dir) => {
		// Two records alike enough to be a group, and not of the last few minutes.
		s.capture({ ...said('m1', 3, ''), content: '## Progress\n### Done\n- Atlas release notes drafted for version 2 rollout plan\n- Atlas release notes drafted for the rollout plan, then reviewed by docs' });
		learned(s);
		const db = openDatabase(join(dir, 'memory.sqlite'));
		try { db.prepare("UPDATE events SET data=json_set(data,'$.at',?)").run(ago(1)); } finally { db.close(); }
		const f = fake((kind, provider) => { if (kind === 'merge' && provider === 'primary') fails(code); });
		await dream(s, f);
		const merges = f.asked.filter((x) => x.startsWith('merge'));
		assert.ok(merges.length >= expected.length, 'there is something to merge');
		assert.equal(merges.includes('merge backup'), code === 'provider', code);
	});
});

test('a time limit is called a timeout, a provider deaf to the signal does not hold the run, and its late answer changes nothing', () => using(async (s, dir) => {
	let late: ((text: string) => void) | undefined;
	const alive = setInterval(() => {}, 50); // a stalled call holds a socket; this fixture's promise holds nothing
	try {
		const f = fake((kind, provider) => (kind === 'habits' && provider === 'primary' ? new Promise<string>((done) => { late = done; }) : undefined));
		const report = await dream(s, f, { timeoutMs: 40 });
		assert.ok(report.failures.includes('primary/model: habits timeout'), report.failures.join());
		assert.deepEqual(report.models, ['backup/model'], 'the entry check asks the one that answered, not the silent one again');
		const calls = () => { const db = openDatabase(join(dir, 'memory.sqlite')); try { return db.prepare('SELECT * FROM model_calls ORDER BY rowid').all().map((c) => ({ ...c })) as Record<string, unknown>[]; } finally { db.close(); } };
		const all = () => JSON.stringify([s.habitState(), s.readMemories(), s.dreamRuns(5), calls()]), before = all();
		assert.deepEqual(calls().filter((c) => c.outcome === 'failed').map((c) => [c.model, c.code]), [['primary/model', 'timeout']]);
		late!('{"patterns":[],"single":[]}');
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(all(), before, 'nothing written, the call not settled again');
	} finally { clearInterval(alive); }
}));

test('the second send waits for the next run when learning has work, the lease is gone, or a record sent was forgotten or corrected', async () => {
	const meanwhile: [string, (s: MemoryStore) => void][] = [
		['learning has work', (s) => { s.capture({ id: 'user:new:1', scope: '/p', kind: 'user', content: 'Remember Atlas uses SQLite.', createdAt: ago(0) }); }],
		['another process dreams', (s) => { s.dreamLease('other-owner', Date.now() + 3_600_000); }],
		['forgotten', (s) => { s.act(s.readMemories().find((m) => /number 2/u.test(m.content))!.id, 'forget'); }],
		['corrected', (s) => { s.act(s.readMemories().find((m) => /number 2/u.test(m.content))!.id, 'correct', 'Run nothing before opening a pull request'); }],
	];
	for (const [what, act] of meanwhile) await using(async (s) => {
		const f = fake((kind, provider) => { if (kind === 'habits' && provider === 'primary') { act(s); fails('timeout'); } });
		const report = await dream(s, f, { manual: false });
		assert.deepEqual(f.asked.filter((x) => x.startsWith('habits')), ['habits primary'], what);
		assert.equal(report.habits.unanswered, undefined, `${what}: the stand-in was not asked, so nothing is held against the models`);
		assert.equal(s.dreamState().cut, what === 'another process dreams' ? undefined : 1, `${what}: it goes on an hour later`);
	});
	// The same while the host thinks about the call: it is not sent, and the run goes on an hour later.
	await using(async (s) => {
		const f = fake(() => undefined);
		const allow = async () => { const m = s.readMemories().find((m) => /number 2/u.test(m.content)); if (m?.status !== 'forgotten') s.act(m!.id, 'forget'); return true; };
		await runDream(s, pi(), AbortSignal.timeout(5000), { policy: HABITS, manual: false, complete: f.complete as never, allow });
		assert.ok(!f.asked.some((x) => x.startsWith('habits')), f.asked.join());
		assert.equal(s.dreamState().cut, 1);
	});
	// A run the person asked for does not give way to learning.
	await using(async (s) => {
		const f = fake((kind, provider) => { if (kind === 'habits' && provider === 'primary') { meanwhile[0]![1](s); fails('timeout'); } });
		await dream(s, f);
		assert.deepEqual(f.asked.filter((x) => x.startsWith('habits')), ['habits primary', 'habits backup']);
	});
});

test('a line of the profile forgotten or corrected while the first model is asked is not sent to a second, about habits or at the entry check', async () => {
	const start = Date.now(), acts: Record<string, (s: MemoryStore, id: string) => void> = {
		forgotten: (s, id) => { s.act(id, 'forget'); }, corrected: (s, id) => { s.act(id, 'correct', 'Open pull requests as drafts'); }, untouched: () => {},
	};
	mock.timers.enable({ apis: ['Date'], now: start });
	try {
		for (const kind of ['habits', 'entry'] as const) for (const [what, act] of Object.entries(acts)) await using(async (s) => {
			await dream(s, fake(() => undefined));
			const line = s.profileMembers()[0]!.memory;
			assert.equal(line.content, CHECK);
			// A month on, something else was said in four sessions: none of its records is the line, which goes along.
			mock.timers.setTime(start + 30 * 86_400_000);
			for (let d = 20; d > 5; d--) s.capture({ id: `user:v${d}:x`, scope: '/p', kind: 'user', content: 'go on', createdAt: ago(d) });
			for (const [i, d] of [24, 17, 10, 3].entries()) s.capture(said(`t${i}`, d, `Write commit messages in the imperative mood for change ${i}`));
			learned(s);
			const f = fake((k, provider) => { if (k === kind && provider === 'primary') { act(s, line.id); fails('timeout'); } });
			await dream(s, f);
			const sent = f.asked.flatMap((x, i) => (x.startsWith(kind) ? [[x, f.inputs[i]!.includes(CHECK)]] : []));
			assert.deepEqual(sent, [[`${kind} primary`, true], ...(what === 'untouched' ? [[`${kind} backup`, true]] : [])], `${kind}: ${what}`);
			assert.ok(parseHabitState(s.habitState())!.patterns.every((p) => !p.check?.asks?.fails), `${kind}: ${what}: a question held back is no failed check`);
			mock.timers.setTime(start);
		});
	} finally { mock.timers.reset(); }
});

test('the lease is renewed before the second send: a long wait for the first model does not let another process in', () => using(async (s, dir) => {
	const metadata = (sql: string, ...values: string[]) => { const db = openDatabase(join(dir, 'memory.sqlite')); try { return db.prepare(sql).get(...values); } finally { db.close(); } };
	const lease = () => JSON.parse(String(metadata("SELECT value FROM metadata WHERE key='dream_lease'")!.value)) as { owner: string; until: number };
	const left: number[] = [];
	const f = fake((kind, provider) => {
		if (kind !== 'habits') return;
		left.push(lease().until - Date.now());
		if (provider !== 'primary') return;
		metadata("UPDATE metadata SET value=? WHERE key='dream_lease' RETURNING key", JSON.stringify({ ...lease(), until: Date.now() + 1000 }));
		fails('timeout');
	});
	await dream(s, f);
	assert.equal(left.length, 2);
	assert.ok(left[1]! > 60_000, `renewed, ${left[1]} ms left`);
}));

test('the memory erased while the first model is asked: nothing is sent to a second, and nothing is said of the models', async () => {
	await using(async (s) => {
		const f = fake((kind) => { if (kind === 'habits') { s.erase(); fails('timeout'); } });
		const report = await dream(s, f, { manual: false });
		assert.deepEqual(f.asked.filter((x) => !x.startsWith('merge')), ['habits primary']);
		assert.equal(report.skipped, 'the memory was erased meanwhile');
		assert.equal(report.habits.unanswered, undefined);
		assert.deepEqual([s.dreamRuns(5).length, s.readMemories().length, s.habitState()], [0, 0, undefined]);
	});
	// Another process has the dream: that is no failure of the models either.
	await using(async (s) => {
		const f = fake((kind) => { if (kind === 'habits') { s.dreamLease('other-owner', Date.now() + 3_600_000); fails('timeout'); } });
		const report = await dream(s, f, { manual: false });
		assert.deepEqual(f.asked.filter((x) => !x.startsWith('merge')), ['habits primary']);
		assert.equal(report.habits.unanswered, undefined);
	});
	await using(async (s) => {
		s.capture({ id: 'user:new:1', scope: '/p', kind: 'user', content: 'Remember Atlas uses SQLite.', createdAt: ago(0) });
		const asked: string[] = [];
		await assert.rejects(evolveRouted(s.sinceNow(), 'user:new:1', pi(), AbortSignal.timeout(5000),
			async (c) => { asked.push(c.model!.provider); s.erase(); throw new EvolutionError('timeout'); }, 'auto'), Overtaken);
		assert.deepEqual(asked, ['primary'], 'learning neither');
	});
});

test('no call left for the stand-in is no failure of the models; crossProviderFallback off, or one model alone, asks once and counts', async () => {
	await using(async (s) => {
		// Dreaming may use half the hour's calls: one is left.
		const f = fake((kind, provider) => { if (kind === 'habits' && provider === 'primary') fails('timeout'); });
		const report = await dream(s, f);
		assert.deepEqual(f.asked.filter((x) => x.startsWith('habits')), ['habits primary']);
		assert.equal(report.habits.unanswered, undefined);
	}, { callsPerHour: 2 });
	for (const [host, policy] of [[pi(), { crossProviderFallback: false }], [pi([first]), undefined]] as const) await using(async (s) => {
		const f = fake((kind) => { if (kind === 'habits') fails('timeout'); });
		const report = await dream(s, f, { host });
		assert.deepEqual(f.asked.filter((x) => x.startsWith('habits')), ['habits primary']);
		assert.deepEqual(report.habits.unanswered, ['primary/model: timeout']);
	}, policy);
});

test('a model that rests after failing at other work gives no answer about habits either; a stand-in is asked while it rests', async () => {
	for (const models of [[first], [first, second]]) await using(async (s, dir) => {
		const db = openDatabase(join(dir, 'memory.sqlite'));
		// Two timeouts in 15 minutes, at the merges or in learning.
		try { db.prepare("INSERT INTO route_health VALUES ('model:primary/model',?,'timeout')").run(Date.now() + 600_000); } finally { db.close(); }
		const f = fake((_kind, provider) => { if (provider === 'primary') fails('timeout'); });
		const report = await dream(s, f, { host: pi(models) });
		assert.ok(!f.asked.some((x) => x.endsWith('primary')), 'a resting model is not asked');
		assert.deepEqual(report.habits.unanswered, models.length === 1 ? ['primary/model: timeout'] : undefined);
		assert.equal(s.profileMembers().length, models.length - 1);
	});
});

test('a run stopped by the person, or with no call left at all, says nothing of the models', async () => {
	await using(async (s) => {
		const stop = new AbortController();
		const f = fake((kind, provider) => { if (kind !== 'habits') return; if (provider === 'primary') fails('timeout'); stop.abort(); fails('cancelled'); });
		const report = await runDream(s, pi(), stop.signal, { policy: HABITS, manual: false, complete: f.complete as never });
		assert.deepEqual(f.asked.filter((x) => x.startsWith('habits')), ['habits primary', 'habits backup']);
		assert.equal(report.habits.unanswered, undefined);
	});
	await using(async (s, dir) => {
		const db = openDatabase(join(dir, 'memory.sqlite'));
		try { for (let i = 0; i < 12; i++) db.prepare("INSERT INTO model_calls(source_id,attempt,model,at) VALUES ('x',?,'primary/model',?)").run(i, Date.now()); } finally { db.close(); }
		const f = fake(() => undefined), report = await dream(s, f);
		assert.deepEqual(f.asked, []);
		assert.equal(report.habits.unanswered, undefined);
	});
});

test('a model whose window the habits do not fit is passed over unasked, and counts when no other can take them', () => using(async (s) => {
	const small = model('primary', { contextWindow: 1500, maxTokens: 500 });
	const alone = fake(() => undefined), report = await dream(s, alone, { host: pi([small]) });
	assert.deepEqual(alone.asked.filter((x) => x.startsWith('habits')), []);
	assert.deepEqual(report.habits.unanswered, ['primary/model: context_limit']);
	const f = fake(() => undefined);
	await dream(s, f, { host: pi([small, second]) });
	assert.deepEqual(f.asked.filter((x) => x.startsWith('habits')), ['habits backup']);
}));

test('the entry check that no model answers counts as one failure a run, however many were asked', () => using(async (s) => {
	const f = fake((kind) => { if (kind === 'entry') fails('provider'); });
	await dream(s, f);
	assert.deepEqual(f.asked.filter((x) => x.startsWith('entry')), ['entry primary', 'entry backup']);
	const [pattern] = parseHabitState(s.habitState())!.patterns;
	assert.equal(pattern!.check?.asks?.fails, 1);
	assert.equal(s.profileMembers().length, 0);
}));

test('a closed way to the model is no failed check of the lines it was asked about', () => using(async (s) => {
	const f = fake((kind) => { if (kind === 'entry') fails('auth'); });
	await dream(s, f);
	assert.deepEqual(f.asked.filter((x) => x.startsWith('entry')), ['entry primary', 'entry backup']);
	assert.deepEqual(parseHabitState(s.habitState())!.patterns.map((p) => p.check?.asks?.fails), [undefined]);
	assert.equal(s.dreamState().down, 1, 'and the run is made up for');
}));

test('habitsUnanswered: two automatic runs in a row; an answer ends the row, the person\'s own runs and runs that asked nothing do not count', () => {
	const run = (id: string, data: object) => ({ id, data: data as Record<string, unknown> });
	const no = (id: string, extra: object = {}) => run(id, { manual: false, habits: { read: 0, unanswered: [`m/${id}: timeout`] }, ...extra });
	const yes = (id: string, manual = false) => run(id, { manual, habits: { read: 4 } }), idle = (id: string) => run(id, { manual: false, habits: { read: 0 } });
	assert.equal(habitsUnanswered([no('b')]), undefined, 'one is not a row');
	assert.deepEqual(habitsUnanswered([no('b'), no('a')]), { first: 'a', newest: 'b', runs: 2, tried: ['m/b: timeout', 'm/a: timeout'] }, 'each model that failed in the row, newest first');
	assert.deepEqual(habitsUnanswered([no('d'), idle('c'), run('x', { manual: true, habits: { read: 0, unanswered: ['m/x: timeout'] } }), run('cut short', { manual: false }), no('a'), yes('0'), no('old')])?.runs, 2);
	assert.equal(habitsUnanswered([no('c'), yes('b', true), no('a')]), undefined, 'an answer to the person\'s own run ends it too');
	assert.equal(habitsUnanswered([no('c'), no('b', { unansweredTold: true }), no('a')]), undefined, 'said once in a row');
	assert.equal(habitsUnanswered([no('d'), no('c'), yes('b'), no('a', { unansweredTold: true }), no('0')])?.runs, 2, 'a new row is said again');
});
