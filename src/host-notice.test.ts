import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import memoryEvolution, { createMemoryEvolution, openMemoryAdmin, type HostNotice, type MemoryEvolutionDependencies } from './index.ts';
import { MemoryStore, type DurableMemory } from './memory/memory-store.ts';
import { openDatabase } from './memory/sqlite.ts';
import { EvolutionError } from './memory/recovery.ts';
import { HABIT_PROMPT } from './memory/patterns.ts';

// A host can take what memory says unprompted (`onNotice`) instead of having Pi's UI say it, and can do
// without the /memory command (`commands: false`): docs/embedding.md, "What memory tells the person". The
// profile's notice, which needs a settled profile, is tested in profile-notice-prompt.test.ts.
type Answer = (notice: HostNotice) => unknown;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, done: () => unknown): Promise<void> {
	const deadline = Date.now() + 3000;
	while (!done()) { if (Date.now() > deadline) assert.fail(`waited in vain for ${what}`); await wait(5); }
}
/** A store directory, sessions of the embedded extension on it, and the notices its host was given. */
function place(name = 'state') {
	const dir = mkdtempSync(join(tmpdir(), 'pme-host-notice-')), stateDir = join(dir, name);
	const store = <T>(fn: (s: MemoryStore) => T): T => { const s = new MemoryStore(stateDir); try { return fn(s); } finally { s.close(); } };
	const session = async (options: Partial<MemoryEvolutionDependencies> = {}, { answer, ui = true, model }: { answer?: Answer; ui?: boolean; model?: object } = {}) => {
		const hooks = new Map<string, any>(), tools = new Map<string, any>(), commands = new Map<string, any>(), said: string[] = [], given: HostNotice[] = [];
		const pi = { on: (e: string, h: any) => hooks.set(e, h), registerTool: (t: any) => tools.set(t.name, t), registerCommand: (n: string, o: any) => commands.set(n, o.handler) } as unknown as ExtensionAPI;
		let id = 's1';
		const ctx = { cwd: dir, hasUI: ui, isIdle: () => true, model, modelRegistry: { getAvailable: () => [] }, sessionManager: { getSessionId: () => id, getBranch: () => [] },
			ui: { notify: (t: string) => said.push(t) } } as unknown as ExtensionContext;
		await memoryEvolution(pi, { host: true, env: {}, complete: async () => ({ model: 'test/active', text: '{"memories":[]}' }), pollMs: 10, dreamIdleMs: 20, dreamScanMs: 0, idlePollMs: 5, onDigestTimeoutMs: 40,
			...(answer ? { onNotice: (n: HostNotice) => { given.push(n); return answer(n); } } : {}), ...options, stateDir });
		return { said, given, ctx, tools, commands, of: (kind: HostNotice['kind']) => given.filter((n) => n.kind === kind),
			start: () => hooks.get('session_start')({}, ctx), prompt: (text = 'hello') => hooks.get('before_agent_start')({ prompt: text, systemPrompt: 'Base' }, ctx),
			says: (text: string) => hooks.get('agent_end')({ messages: [{ role: 'user', timestamp: Date.now(), content: text }] }, ctx),
			settle: async () => { await hooks.get('agent_end')({ messages: [] }, ctx); await hooks.get('agent_settled')({ aborted: false }, ctx); },
			newSession: (next: string) => { id = next; }, status: async () => { await commands.get('memory')('status', ctx); return said.at(-1)!; }, close: () => hooks.get('session_shutdown')({}, ctx) };
	};
	return { dir, stateDir, store, session, close: () => rmSync(dir, { recursive: true, force: true }) };
}
/** Records of which one says another again: the next dream tidies them without a model. */
function twice(stateDir: string): void {
	const s = new MemoryStore(stateDir);
	try {
		s.capture({ id: 'compact:s1:a', scope: '/p', kind: 'summary', createdAt: '2026-11-01T09:00:00.000Z',
			content: '## Progress\n### Done\n- Atlas release notes drafted for version 2 rollout plan\n- atlas release notes drafted for version 2 rollout plan.' });
		s.finishEvolution(s.beginEvolution('compact:s1:a')!, [], 'test/active');
	} finally { s.close(); }
	// Records changed in the last few minutes are left alone as possibly in flight; these settled long ago.
	const db = openDatabase(join(stateDir, 'memory.sqlite'));
	try { db.exec("UPDATE events SET data=json_set(data,'$.at','2026-11-01T09:00:00.000Z')"); } finally { db.close(); }
}
/** A store that cannot be opened. */
const unreadable = (stateDir: string): void => { mkdirSync(stateDir, { recursive: true }); writeFileSync(join(stateDir, 'memory.sqlite'), 'not a database, and long enough to be read as one'.repeat(20)); };
/** A source that has had its first go and rests. */
const paused = (s: MemoryStore, id = 'user:p:1') => {
	s.capture({ id, kind: 'user', scope: '/other', content: `Remember SQLite (${id}).`, createdAt: new Date().toISOString() });
	for (let i = 0; i < 5; i++) s.failEvolution(s.beginEvolution(id, true)!, 'invalid_output');
};
/** The database under a store. */
const inner = (s: MemoryStore) => (s as unknown as { db: { exec(sql: string): void; prepare(sql: string): { get(...v: unknown[]): Record<string, unknown> | undefined } } }).db;
const DREAM = { policy: { dream: { enabled: true, habits: false } } } as const;

test('a dream\'s result goes to the host once, as data, with or without a UI, and the run can be undone by its id', async () => {
	for (const ui of [true, false]) {
		const f = place();
		try {
			twice(f.stateDir);
			const e = await f.session(DREAM, { answer: () => undefined, ui });
			await e.start();
			await until('the dream', () => e.of('dream').length > 0);
			const [n] = e.of('dream');
			assert.match(n!.text, /^Memory dreaming \(run [a-f0-9]{8}\) tidied 0 group\(s\).*retired 1 duplicate.*\/memory dream undo reverts the whole run/u);
			assert.deepEqual({ ...n, text: '' }, { id: `dream:${n!.runId}`, kind: 'dream', level: 'info', text: '', ids: n!.ids, runId: n!.runId });
			assert.deepEqual(n!.ids, f.store((s) => s.readMemories().filter((m) => m.status === 'forgotten').map((m) => m.id)), 'the records it changed');
			assert.equal(e.said.length, 0, 'not in Pi\'s UI');
			await e.prompt(); e.newSession('s2'); await e.prompt(); await wait(30);
			assert.equal(e.given.length, 1, 'taken: not given again');
			await e.close();
			const admin = await openMemoryAdmin({ stateDir: f.stateDir });
			try {
				assert.equal(admin.undoDream(n!.runId).undone, 1);
			} finally { admin.close(); }
		} finally { f.close(); }
	}
});

test('a dream\'s result the host did not take is given again at each next session\'s first prompt, under the same id, until it is', async () => {
	const misses: [string, Answer][] = [['throws', () => { throw new Error('host bug'); }], ['rejects', async () => { throw new Error('host bug'); }], ['answers false', async () => false], ['never answers', () => new Promise(() => {})]];
	for (const [how, miss] of misses) {
		const f = place();
		try {
			twice(f.stateDir);
			const e = await f.session(DREAM, { answer: miss });
			await e.start();
			await until('the dream', () => e.of('dream').length > 0);
			await wait(60);
			await e.prompt(); await wait(60);
			assert.equal(e.given.length, 2, `${how}: this session's own first prompt`);
			await e.prompt('and more'); await wait(30);
			assert.equal(e.given.length, 2, `${how}: nothing more in the session`);
			assert.match(await e.status(), /\nHost notice callback: 2 notice\(s\) not taken \(it failed, answered false, or did not answer within 0\.04s\)/u);
			await e.close();
			assert.equal(f.store((s) => s.untoldDreamRuns().length), 1);
			const admin = await openMemoryAdmin({ stateDir: f.stateDir });
			try { assert.ok(!('untold' in admin.dreamRuns()[0]!.summary), 'our own mark is no part of a run\'s summary'); } finally { admin.close(); }
			const next = await f.session({}, { answer: () => true });
			await next.prompt(); await wait(20);
			assert.deepEqual(next.given.map((n) => [n.id, n.text]), [[e.given[0]!.id, e.given[0]!.text]], `${how}: the same notice in the next process`);
			next.newSession('s3'); await next.prompt(); await wait(20);
			assert.equal(next.given.length, 1, `${how}: taken`);
			assert.doesNotMatch(await next.status(), /Host notice callback/u);
			await next.close();
		} finally { f.close(); }
	}
});

test('a yes that comes too late does not count, and one after the session closed does no harm', async () => {
	const f = place();
	try {
		twice(f.stateDir);
		const late = await f.session(DREAM, { answer: async () => { await wait(90); return true; } });
		await late.start();
		await until('the dream', () => late.of('dream').length > 0);
		await wait(120);
		await late.close();
		const cut = await f.session({}, { answer: async () => { await wait(20); return true; } });
		await cut.prompt();
		assert.equal(cut.of('dream').length, 1, 'the late yes marked nothing');
		await cut.close(); await wait(40);
		const next = await f.session({}, { answer: () => true });
		await next.prompt(); await wait(20);
		assert.equal(next.of('dream').length, 1, 'nor did the one that found the store closed');
		await next.close();
	} finally { f.close(); }
});

test('a host is not told of a run the person has undone, and gets the newest runs, oldest first, when it missed many', () => {
	const f = place();
	try {
		f.store((s) => {
			for (let i = 0; i < 25; i++) {
				const id = i.toString(16).padStart(8, '0');
				s.startDreamRun(id, { manual: false }, 1000 + i);
				const m = { id: `m${i}`, kind: 'fact', content: `Thing ${i} is so.`, scope: '/p', sourceEntryId: `user:x:${i}`, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), revision: 1, layer: 'durable', status: 'provisional' } as DurableMemory;
				assert.ok(s.applyDream([m], new Map(), 'local', `Dream ${id} test`));
				s.finishDreamRun(id, { runId: id, events: 1, untold: true }, new Date().toISOString(), 0, 0, 1000 + i);
			}
			assert.deepEqual(s.untoldDreamRuns().map((r) => [r.data.runId, r.records]), Array.from({ length: 20 }, (_, i) => [(i + 5).toString(16).padStart(8, '0'), [`m${i + 5}`]]));
			s.undoDreamRun('00000018');
			assert.ok(!s.untoldDreamRuns().some((r) => r.data.runId === '00000018'), 'undone: nothing to tell');
			assert.ok(s.dreamRuns(25).find((r) => r.id === '00000018')!.data.untold === undefined, 'and let go');
			s.dreamRunTold('00000017');
			assert.ok(!s.untoldDreamRuns().some((r) => r.data.runId === '00000017'));
			assert.deepEqual(s.dreamRunRecords('00000003'), ['m3']);
		});
	} finally { f.close(); }
});

test('a run the person asked for is answered by the command alone', async () => {
	const f = place();
	try {
		twice(f.stateDir);
		const e = await f.session(DREAM, { answer: () => undefined, model: { provider: 'test', id: 'm', cost: {} } });
		await e.commands.get('memory')('dream', e.ctx);
		assert.match(e.said.at(-1)!, /^Dream run [a-f0-9]{8}: .*hygiene retired 1/u);
		await e.prompt(); e.newSession('s2'); await e.prompt(); await wait(20);
		assert.deepEqual(e.of('dream'), []);
		await e.close();
	} finally { f.close(); }
});

test('the same fallback on another day is another notice, so a host that drops repeats by id still hears of it; while the host has one, it is not given twice', async (t) => {
	const f = place();
	try {
		const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		const model = (provider: string) => ({ provider, id: 'm', baseUrl: `https://${provider}.example/v1`, api: 'openai-completions', input: ['text'], reasoning: false, contextWindow: 128000, maxTokens: 8192, cost });
		const calls: string[] = [];
		const complete = async (c: any) => { calls.push(c.model.provider); if (c.model.provider === 'first') throw new EvolutionError('rate_limit'); return { model: 'second/m', text: '{"memories":[]}' }; };
		let open: (() => void) | undefined;
		const e = await f.session({ policy: { routing: { crossProviderFallback: true } }, complete, onDigestTimeoutMs: 2000 }, { answer: () => new Promise<void>((done) => { open = done; }), model: model('first') });
		(e.ctx as any).modelRegistry = { getAvailable: () => [model('second')] };
		t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 1, 9, 30) });
		const learnt = async (text: string, n: number) => { await e.says(text); await e.settle(); await until(text, () => calls.filter((c) => c === 'second').length === n); await wait(30); };
		await learnt('Remember, staging uses port 8443.', 1);
		await learnt('Remember, logs rotate daily.', 2);
		assert.equal(e.of('fallback').length, 1, 'the host still has the first');
		open!(); await wait(20);
		await learnt('Remember, backups run at night.', 3);
		assert.equal(e.of('fallback').length, 1, 'taken: quiet for an hour');
		t.mock.timers.setTime(Date.UTC(2026, 11, 2, 9, 30));
		await learnt('Remember, the queue is Kafka.', 4);
		assert.equal(e.of('fallback').length, 2);
		assert.equal(e.of('fallback')[0]!.text, e.of('fallback')[1]!.text);
		assert.notEqual(e.of('fallback')[0]!.id, e.of('fallback')[1]!.id);
		await e.close();
	} finally { t.mock.timers.reset(); f.close(); }
});

test('a secret in a notice is taken out before the host has it, as before Pi\'s UI shows it', async () => {
	// What a notice is made of is filtered where it is read; the path of a policy file is not, and shows that
	// the whole text is filtered once more on its way out. A host's own policy reads no file: `host: false`.
	for (const hosted of [true, false]) {
		const f = place(`sk-ant-api03-${'a1B2'.repeat(12)}`);
		try {
			mkdirSync(f.stateDir, { recursive: true }); writeFileSync(join(f.stateDir, 'recovery.json'), '{');
			const e = await f.session({ host: false }, hosted ? { answer: () => true } : {});
			await e.prompt(); await wait(20);
			const [text] = hosted ? e.given.map((n) => n.text) : e.said;
			assert.match(text!, /REDACTED/u);
			assert.doesNotMatch(JSON.stringify([e.given, e.said]), /sk-ant-api03/u);
			await e.close();
		} finally { f.close(); }
	}
});

test('a yes that comes after the memory was erased marks nothing: the same trouble with a new source is told', async () => {
	const f = place();
	try {
		f.store((s) => paused(s));
		let answers: (() => void)[] = [];
		const e = await f.session({ onDigestTimeoutMs: 3000, complete: async () => { throw new EvolutionError('auth'); } },
			{ answer: () => new Promise<void>((done) => { answers.push(done); }), model: { provider: 'openrouter', id: 'main' }, ui: false });
		await e.prompt();
		await e.says('Remember, the cache is Redis.'); await e.settle();
		await until('both notices', () => e.of('learning_paused').length === 1 && e.of('learning_failed').length === 1);
		f.store((s) => { s.erase(); });
		for (const yes of answers) yes();
		await wait(20);
		answers = [];
		const db = openDatabase(join(f.stateDir, 'memory.sqlite'));
		try { assert.deepEqual(db.prepare('SELECT * FROM recovery_notices').all(), []); } finally { db.close(); }
		f.store((s) => paused(s));
		e.newSession('s2'); await e.prompt();
		await until('the notice about the new source', () => e.of('learning_paused').length === 2);
		assert.deepEqual(e.of('learning_paused')[1], e.of('learning_paused')[0], 'the same words under the same id: only the mark tells them apart');
		await e.close();
	} finally { f.close(); }
});

test('learning that stands paused is given at the first prompt, not before and not on every poll; again in the next session unless taken', async () => {
	const f = place();
	try {
		f.store((s) => paused(s));
		const answers: unknown[] = [false, false, true];
		const e = await f.session({}, { answer: () => answers.shift() });
		await e.start(); await wait(40);
		assert.equal(e.given.length, 0, 'the host may not be ready for it before the first prompt');
		await e.prompt(); await wait(60);
		assert.equal(e.given.length, 1, 'once, however often it is looked at');
		const [n] = e.given;
		assert.deepEqual(n, { id: n!.id, kind: 'learning_paused', level: 'warning', text: 'Memory could not learn from 1 message(s) yet; they are kept, and tried again by themselves after a longer rest each time. /memory status shows why and when.', ids: [] });
		f.store((s) => paused(s, 'user:p:2'));
		await until('the second source', () => e.given.length === 2);
		assert.match(e.given[1]!.text, /from 2 message/u);
		assert.notEqual(e.given[1]!.id, n!.id, 'other sources: another notice');
		e.newSession('s2'); await e.prompt(); await wait(30);
		assert.deepEqual(e.given.slice(2).map((x) => x.id), [e.given[1]!.id], 'not taken: again, as it stands now');
		e.newSession('s3'); await e.prompt(); await wait(30);
		assert.equal(e.given.length, 3, 'taken');
		assert.equal(e.said.length, 0);
		await e.close();
		assert.ok(f.store((s) => s.pausedKeys().every((key) => s.noticeTaken(key, Date.now() + 30 * 86_400_000))), 'and not again next month for the same sources');
	} finally { f.close(); }
});

test('a failure or a fallback is given as it happens, with its source, and again only when it happens again', async () => {
	const f = place();
	try {
		const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
		const local = { provider: 'ollama', id: 'qwen3', baseUrl: 'http://localhost:11434/v1', api: 'openai-completions', input: ['text'], reasoning: false, contextWindow: 128000, maxTokens: 8192, cost };
		const hosted = { ...local, provider: 'openrouter', id: 'cheap', baseUrl: 'https://openrouter.ai/api/v1', cost: { ...cost, input: 0.5, output: 0.5 } };
		let answer: unknown = false;
		const complete = async (c: any) => {
			if (c.model.provider === 'ollama') throw new EvolutionError('rate_limit');
			return { model: 'openrouter/cheap', text: '{"memories":[]}' };
		};
		const e = await f.session({ policy: { routing: { crossProviderFallback: true } }, complete }, { answer: () => answer, model: local, ui: false });
		(e.ctx as any).modelRegistry = { getAvailable: () => [hosted] };
		await e.says('Remember, staging uses port 8443.'); await e.settle();
		await until('the warning', () => e.of('fallback_remote').length === 1);
		await wait(20);
		const [n] = e.of('fallback_remote');
		assert.match(n!.text, /^Memory learning is falling back from your local model ollama\/qwen3 to the hosted model openrouter\/cheap.*\/memory status shows routing\.$/u);
		assert.match(n!.sourceId!, /^user:s1:/u);
		assert.deepEqual([n!.level, n!.ids], ['warning', []]);
		assert.equal(e.of('fallback').length, 0, 'said once, by the stronger notice');
		answer = undefined;
		await e.says('Remember, logs rotate daily.'); await e.settle();
		await until('the second one', () => e.of('fallback_remote').length === 2);
		await wait(20);
		await e.says('Remember, backups run at night.'); await e.settle();
		await wait(100);
		assert.equal(e.of('fallback_remote').length, 2, 'taken: quiet for the hour, as in Pi\'s UI');
		await e.close();
		// A stand-in the host listed, and a source no route can do.
		const g = await f.session({ policy: { routing: { crossProviderFallback: true, fallbackModels: ['openrouter/cheap'] } }, complete }, { answer: () => undefined, model: { ...local, id: 'other' }, ui: false });
		(g.ctx as any).modelRegistry = { getAvailable: () => [hosted] };
		await g.says('Remember, the queue is Kafka.'); await g.settle();
		await until('the fallback', () => g.of('fallback').length === 1);
		assert.match(g.of('fallback')[0]!.text, /^Memory fallback used openrouter\/cheap; default ollama\/other/u);
		assert.match(g.of('fallback')[0]!.sourceId!, /^user:s1:/u);
		assert.equal(g.of('fallback')[0]!.level, 'info');
		await g.close();
		const h = await f.session({ complete: async () => { throw new EvolutionError('auth'); } }, { answer: () => undefined, model: { ...hosted, id: 'third' }, ui: false });
		await h.says('Remember, the cache is Redis.'); await h.settle();
		await until('the failure', () => h.of('learning_failed').length === 1);
		assert.match(h.of('learning_failed')[0]!.text, /^Memory operation failed \(auth\); local records retained, and learning goes on by itself once calls to that model go through again\. \/memory status shows/u);
		assert.match(h.of('learning_failed')[0]!.sourceId!, /^user:s1:/u);
		assert.deepEqual([...e.said, ...g.said, ...h.said], []);
		await h.close();
	} finally { f.close(); }
});

test('habits that no model answers in two automatic runs in a row: said once, in Pi\'s UI or to the host, and again only after an answer', async () => {
	const HABITS = { policy: { dream: { enabled: true, habits: true } } } as const;
	const day = 86_400_000, ago = (days: number) => new Date(Date.now() - days * day).toISOString();
	/** A finished run as the store keeps one, and the next one due. */
	const ran = (s: MemoryStore, id: string, daysAgo: number, data: object) => {
		s.startDreamRun(id, { manual: false }, Date.parse(ago(daysAgo)));
		s.finishDreamRun(id, { runId: id, manual: false, ...data }, ago(daysAgo), 0, 1);
	};
	const failed = { habits: { read: 0, unanswered: ['test/m: timeout'] } }, read = { habits: { read: 4 } };
	const seeded = (stateDir: string, runs: [string, number, object][]) => {
		const s = new MemoryStore(stateDir);
		try {
			for (const [i, d] of [25, 18, 11, 9].entries()) s.capture({ id: `compact:s${i}:a`, scope: '/p', kind: 'summary', createdAt: ago(d), content: `## Constraints & Preferences\n- Run the full check before opening pull request number ${i}` });
			for (let id; (id = s.pending(undefined, true)); ) s.finishEvolution(s.beginEvolution(id, true)!, [], 'test/m');
			for (const [id, d, data] of runs) ran(s, id, d, data);
		} finally { s.close(); }
	};
	const complete = async (_c: unknown, system: string) => { if (system === HABIT_PROMPT) throw new EvolutionError('timeout'); return { model: 'test/m', text: '{"operations":[]}' }; };
	const runs = (f: ReturnType<typeof place>) => f.store((s) => s.dreamRuns(20)).filter((r) => r.finishedAt).length;
	/** As if the runs so far were `n` days older: the next one is due, and a model that timed out no longer rests. */
	const later = (f: ReturnType<typeof place>, n: number) => {
		const db = openDatabase(join(f.stateDir, 'memory.sqlite'));
		try {
			db.exec(`UPDATE dream_runs SET started_at=started_at-${n * day}; DELETE FROM route_health; DELETE FROM model_calls`);
			db.prepare("UPDATE metadata SET value=json_set(value,'$.lastRunAt',?,'$.waiting',1) WHERE key='dream'").run(ago(n));
		} finally { db.close(); }
	};
	const model = { provider: 'test', id: 'm' }, TEXT = /^Memory dreaming got no usable answer about your habits in its last 2 automatic runs, so your profile is not being updated \(test\/m: timeout\)\. Records are kept, and the next run asks again\. If this model keeps failing, choose another one in Pi with \/model and run \/memory dream\.$/u;

	// One such run says nothing; nor does one after an answer.
	for (const [what, before] of [['the first', []], ['after an answer', [['old', 16, failed], ['answered', 8, read]]]] as [string, [string, number, object][]][]) {
		const f = place();
		try {
			seeded(f.stateDir, before);
			const e = await f.session({ ...HABITS, complete }, { model });
			await e.start(); await until('the run', () => runs(f) > before.length); await wait(40);
			assert.deepEqual(e.said, [], what);
			await e.close();
		} finally { f.close(); }
	}
	// The second in a row is said in Pi's UI, once; without a UI it is left for a run that has one.
	const f = place();
	try {
		seeded(f.stateDir, [['first', 9, failed]]);
		const quiet = await f.session({ ...HABITS, complete }, { model, ui: false });
		await quiet.start(); await until('the run', () => runs(f) > 1); await wait(40); await quiet.close();
		later(f, 7);
		const e = await f.session({ ...HABITS, complete }, { model });
		await e.start(); await until('the notice', () => e.said.length > 0);
		assert.match(e.said[0]!.replace('last 3', 'last 2'), TEXT);
		await e.close();
		later(f, 1);
		const next = await f.session({ ...HABITS, complete }, { model });
		await next.start(); await until('the run', () => runs(f) > 3); await wait(40);
		assert.deepEqual(next.said, [], 'said once');
		assert.ok(f.store((s) => s.dreamRuns(20)).filter((r) => (r.data.habits as { unanswered?: string[] }).unanswered).length === 4, 'though that run got none either');
		await next.close();
		const admin = await openMemoryAdmin({ stateDir: f.stateDir });
		try { assert.ok(admin.dreamRuns(20).every((r) => !('unansweredTold' in r.summary)), 'our own mark is no part of a run\'s summary'); } finally { admin.close(); }
	} finally { f.close(); }
	// A host is given it as learning_failed, about no source, after each such run until it takes it; the id is the row's.
	const g = place();
	try {
		seeded(g.stateDir, [['first', 9, failed]]);
		let taken = false;
		const given: HostNotice[] = [];
		for (let run = 1; run <= 3; run++) {
			const e = await g.session({ ...HABITS, complete, commands: run > 1 }, { model, answer: () => taken });
			await e.start(); await until('the run', () => runs(g) > run); await wait(60);
			assert.deepEqual(e.said, []);
			given.push(...e.of('learning_failed'));
			await e.close(); later(g, 1); taken = true;
		}
		assert.equal(given.length, 2, 'refused, then taken, then quiet');
		assert.equal(given[0]!.id, given[1]!.id);
		assert.deepEqual({ ...given[0]!, id: '', text: '' }, { id: '', kind: 'learning_failed', level: 'warning', text: '', ids: [] });
		assert.doesNotMatch(given[0]!.text, /\/model|\/memory/u, 'no commands, no advice that needs them');
	} finally { g.close(); }
});

test('the host\'s own mistakes go to onNotice as host_error, once per load', async () => {
	const f = place();
	try {
		f.store((s) => { s.capture({ id: 'seed', scope: '/origin', kind: 'summary', content: '## Critical Context\n- The database port is 5432.', createdAt: new Date().toISOString() }); });
		const e = await f.session({ filter: (async () => true) as any, requestHeaders: (async () => ({})) as any }, { answer: () => false, model: { provider: 'test', id: 'm', cost: {} } });
		await e.prompt('What is the database port?'); await e.prompt('The database port, again?');
		await e.says('Remember, staging uses port 8443.'); await e.settle();
		await until('both', () => e.of('host_error').length === 2);
		await wait(30);
		assert.deepEqual(e.of('host_error').map((n) => n.id).sort(), ['host_error:filter', 'host_error:requestHeaders']);
		assert.ok(e.of('host_error').every((n) => n.level === 'warning' && !n.ids.length));
		assert.deepEqual(e.said, []);
		await e.close();
	} finally { f.close(); }
});

test('nothing waits for the host: a prompt goes on at once, and a store that cannot be opened is told once', async () => {
	const f = place();
	try {
		twice(f.stateDir);
		const first = await f.session(DREAM, { answer: () => false });
		await first.start(); await until('the dream', () => first.of('dream').length > 0); await first.close();
		const e = await f.session({ onDigestTimeoutMs: 5000 }, { answer: () => new Promise(() => {}) });
		const at = Date.now();
		await e.prompt();
		assert.ok(Date.now() - at < 1000, 'the model call is not held up');
		assert.equal(e.given.length, 1);
		await e.close();
	} finally { f.close(); }
	const g = place();
	try {
		unreadable(g.stateDir);
		const e = await g.session({}, { answer: () => undefined });
		await e.prompt(); await e.prompt('again'); await wait(20);
		assert.equal(e.of('learning_failed').length, 1, JSON.stringify(e.given));
		assert.equal(e.of('learning_failed')[0]!.sourceId, undefined, 'not learning: no source');
		await e.close();
	} finally { g.close(); }
});

test('without onNotice everything is said in Pi\'s UI as before, marked first, once', async () => {
	const f = place();
	try {
		twice(f.stateDir); f.store((s) => paused(s));
		const e = await f.session(DREAM);
		await e.start();
		await until('both', () => e.said.length === 2);
		assert.match(e.said[0]!, /^Memory dreaming \(run|^Memory could not learn/u);
		await e.prompt(); await wait(40);
		assert.equal(e.said.length, 2);
		await e.close();
		assert.equal(f.store((s) => s.dreamRuns(1)[0]!.data.untold), undefined, 'nothing is kept for a host');
	} finally { f.close(); }
	const g = place();
	try {
		twice(g.stateDir); g.store((s) => paused(s));
		const quiet = await g.session(DREAM, { ui: false });
		await quiet.start();
		await until('the dream', () => g.store((s) => s.dreamRuns(1)[0]?.finishedAt));
		await wait(30);
		assert.deepEqual(quiet.said, [], 'no UI: nothing is said');
		assert.ok(g.store((s) => !s.noticeTaken(`dream:${s.dreamRuns(1)[0]!.id}`) && !s.noticeTaken(s.pausedKeys()[0]!)), 'nor marked said');
		await quiet.close();
	} finally { g.close(); }
});

test('with commands: false there is no /memory, no text names it, and memory_recall stays', async () => {
	const texts: string[] = [];
	for (const host of [true, false]) {
		const f = place();
		try {
			twice(f.stateDir); f.store((s) => paused(s));
			const e = await f.session({ ...DREAM, commands: false, complete: async () => { throw new EvolutionError('auth'); } },
				{ ...(host ? { answer: () => undefined } : {}), model: { provider: 'test', id: 'm', cost: {} } });
			assert.deepEqual([...e.commands.keys()], []);
			assert.deepEqual([...e.tools.keys()], ['memory_recall']);
			const all = () => [...e.said, ...e.given.map((n) => n.text)];
			await e.prompt(); await e.settle(); await e.start();
			await until('the first two', () => [/dreaming/u, /could not learn/u].every((p) => all().some((t) => p.test(t))));
			await e.says('Remember, staging uses port 8443.'); await e.settle();
			await until('the failure', () => all().some((t) => /operation failed/u.test(t)));
			texts.push(...all());
			await e.close();
		} finally { f.close(); }
	}
	for (const t of texts) { assert.doesNotMatch(t, /\/memory/u); assert.match(t, /[.)]$/u, 'still a whole sentence'); }
	const broken = place();
	try {
		for (const [commands, expected] of [[false, 'Memory recall failed. No memory update was performed.'], [true, 'Memory recall failed; inspect /memory status. No memory update was performed.']] as const) {
			const e = await broken.session({ commands });
			unreadable(broken.stateDir);
			await assert.rejects(e.tools.get('memory_recall').execute('t', { query: 'database port' }, undefined, undefined, e.ctx), { message: expected });
			await e.close();
			rmSync(broken.stateDir, { recursive: true, force: true });
		}
	} finally { broken.close(); }
});

test('onNotice and commands are checked at load', () => {
	assert.throws(() => createMemoryEvolution({ onNotice: 'yes' } as never), /createMemoryEvolution: onNotice must be a function/u);
	for (const bad of ['false', 0, null]) assert.throws(() => createMemoryEvolution({ commands: bad } as never), /createMemoryEvolution: commands must be true or false/u);
	assert.throws(() => createMemoryEvolution({ command: false } as never), /Unknown createMemoryEvolution option: command \(expected .*onNotice, commands, learnFrom\)/u);
	assert.throws(() => createMemoryEvolution({ onNotices: () => {} } as never), /Unknown createMemoryEvolution option: onNotices/u);
});

test('no way to the model is told once a day, whichever message finds out, in Pi and to a host; the messages are not among those that rest', async () => {
	const f = place();
	try {
		for (const host of [false, true]) {
			f.store((s) => { for (const n of [1, 2, 3]) s.capture({ id: `user:${host}:${n}`, kind: 'user', scope: '/other', content: `Remember SQLite (${n}).`, createdAt: new Date().toISOString() }); });
			let calls = 0;
			const m = { provider: host ? 'theirs' : 'mine', id: 'm', input: ['text'] };
			const e = await f.session({ policy: { dream: { enabled: false } }, complete: async () => { calls++; throw new EvolutionError('auth'); } }, { model: m, ...(host ? { answer: () => undefined } : {}) });
			await e.start(); await e.prompt();
			for (let n = 1; n <= 3; n++) { await until(`call ${n}`, () => calls === n); await wait(30); f.store((s) => inner(s).exec("DELETE FROM route_health; UPDATE sources SET retry_at=0,last_checked=0 WHERE state='pending'")); }
			const told = host ? e.given.map((n) => n.text) : e.said;
			assert.deepEqual(told, ['Memory operation failed (auth); local records retained, and learning goes on by itself once calls to that model go through again. /memory status shows diagnostics, retry times and paused jobs.']);
			await e.close();
			f.store((s) => {
				assert.equal(Number(inner(s).prepare('SELECT COUNT(DISTINCT source_id) AS n FROM model_calls WHERE model=?').get(`${m.provider}/m`)!.n), 3, 'each found out');
				assert.equal(s.noticeTaken(`closed:${m.provider}/m:auth`, Date.now() + 23 * 3_600_000), true, 'for a day');
				assert.equal(s.pausedJobs(), 0); inner(s).exec("UPDATE sources SET state='done'");
			});
		}
	} finally { f.close(); }
});

test('another model selected in Pi takes up by itself what rests, without waiting for the end of the rest', async () => {
	const f = place(), day = 86_400_000;
	try {
		f.store((s) => { paused(s); s.selected('mine/m'); inner(s).exec(`UPDATE sources SET failed_at=${Date.now() - 2 * day},retry_at=${Date.now() + 28 * day}; DELETE FROM model_calls; DELETE FROM route_health`); });
		for (const provider of ['mine', 'theirs']) {
			let calls = 0;
			const e = await f.session({ policy: { dream: { enabled: false } }, complete: async () => { calls++; return { model: `${provider}/m`, text: '{"memories":[]}' }; } }, { model: { provider, id: 'm', input: ['text'] } });
			await e.start();
			if (provider === 'mine') await wait(40); else await until('the other model', () => calls);
			await e.close();
			assert.equal(calls, provider === 'mine' ? 0 : 1);
		}
	} finally { f.close(); }
});

test('that a source rests is told once: a later try of its own that fails as well says nothing more, in Pi and to a host; what is said or asked for now still does', async () => {
	const cloud = { provider: 'p', id: 'm', api: 'x', input: ['text'], cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } };
	for (const host of [false, true]) for (const code of ['timeout', 'invalid_output', 'write_rejected', 'auth'] as const) {
		const f = place();
		try {
			f.store((s) => { for (const n of [1, 2, 3]) paused(s, `user:p:${n}`); inner(s).exec('UPDATE sources SET retry_at=0,failed_at=0; DELETE FROM model_calls; DELETE FROM route_health'); });
			let calls = 0;
			const e = await f.session({ policy: { dream: { enabled: false } }, complete: async () => { calls++; throw new EvolutionError(code); } }, { model: cloud, ...(host ? { answer: () => undefined } : {}) });
			await e.start(); await e.prompt();
			const told = () => (host ? e.given.map((n) => n.text) : e.said).map((t) => /failed \((\w+)/u.exec(t)?.[1] ?? (/could not learn from 3/u.test(t) ? 'rests' : t));
			for (let n = 1; n <= 3; n++) { await until(`call ${n}`, () => calls >= n); f.store((s) => inner(s).exec('DELETE FROM route_health')); }
			await wait(40);
			assert.deepEqual(told().sort(), code === 'auth' ? ['auth', 'rests'] : ['rests'], `${code}, ${host ? 'host' : 'Pi'}`);
			if (code !== 'auth') {
				await e.commands.get('memory')('evolve user:p:1', e.ctx);
				const answers = e.said.filter((t) => t.includes(`failed (${code}`)).length;
				assert.equal(answers, 1, `${code}: what the person asked for is answered, by the command alone`);
				f.store((s) => inner(s).exec("UPDATE sources SET state='done'; DELETE FROM route_health"));
				await e.says('Remember, staging uses port 8443.'); await e.settle();
				await until('the new one', () => told().filter((t) => t === code).length === (host ? 1 : 2));
			}
			await e.close();
		} finally { f.close(); }
	}
});
