import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import memoryEvolution from './index.ts';
import { evolve } from './memory/evolution.ts';
import type { Claim } from './memory/extractor.ts';
import { MemoryStore, type DurableMemory, type Learnable, type MemoryKind, type Source } from './memory/memory-store.ts';
import { fingerprint } from './memory/privacy.ts';
import { openDatabase } from './memory/sqlite.ts';

// K34: "switch to pnpm" has nothing that marks it as lasting, and a summary may not change what the person laid down. So
// such a remark is learned from by itself, where there is something only the person can change. It may change that, and
// adds nothing. `scripts/eval-orders` has its place among everything else a person does (pass, brief, once).
const NPM = 'The Atlas repository installs packages with npm', PNPM = 'The Atlas repository installs packages with pnpm', DEPLOYS = 'Releases go out on Thursday';
const at = (minute: number) => new Date(Date.parse('2026-05-01T10:00:00.000Z') + minute * 60_000).toISOString();
const using = (fn: (s: MemoryStore, dir: string) => void | Promise<void>) => async () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-passing-')), s = new MemoryStore(dir);
	try { await fn(s, dir); } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
};
const typed = (session: string, minute: number, content: string, more: Partial<Source> = {}): Source => ({ id: `user:${session}:${minute}`, scope: '/p', kind: 'user', content, createdAt: at(minute), ...more });
const summary = (session: string, minute: number, content: string, more: Partial<Source> = {}): Source => ({ id: `compact:${session}:${minute}`, scope: '/p', kind: 'summary', content: `## Notes\n- ${content}.`, createdAt: at(minute), ...more });
/** Learns from a source; `names` is the text of the record a claim replaces. */
function learn(s: MemoryStore, from: Source, claims: (Claim & { names?: string })[] = []) {
	s.capture(from);
	const run = s.beginEvolution(from.id)!;
	return { run, event: s.finishEvolution(run, claims.map(({ names, ...claim }) => ({ ...claim, ...(names ? { replaces: run.candidates.find((m) => m.content === names)!.id } : {}) })), 'model') };
}
const find = (s: MemoryStore, content: string): DurableMemory | undefined => s.readMemories().find((m) => m.content === content);
const holds = (s: MemoryStore) => s.readMemories('/p').filter((m) => ['confirmed', 'provisional'].includes(m.status)).map((m) => m.content).sort();
const preference = (content: string, names?: string) => ({ kind: 'preference' as const, content, ...(names ? { names } : {}) });

test('a remark in passing is learned from only where it may change something no summary can, and a plain instruction needs a word of it', async () => {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pme-passing-'))), stateDir = join(dir, 'state'), hooks = new Map<string, any>(), inputs: string[] = [];
	const pi = { on: (e: string, h: any) => hooks.set(e, h), registerTool() {}, registerCommand() {} } as unknown as ExtensionAPI;
	const ctx = { cwd: dir, hasUI: true, mode: 'tui', model: { provider: 'test', id: 'active' }, sessionManager: { getSessionId: () => 'a' }, ui: { notify() {} } } as unknown as ExtensionContext;
	await memoryEvolution(pi, { stateDir, env: {}, tty: { stdin: true, stdout: true }, complete: async (_c, _p, input) => { inputs.push(input); return { model: 'test/active', text: '{"memories":[]}' }; } });
	let clock = Date.now() - 3_600_000;
	const kept = () => { const db = openDatabase(join(stateDir, 'memory.sqlite')); try { return db.prepare("SELECT data FROM sources WHERE id LIKE 'user:a:%' ORDER BY rowid").all().map((r) => JSON.parse(String(r.data)) as Source); } finally { db.close(); } };
	/** What was kept of one message: nothing, `change`, or `as ever`. */
	const say = async (text: string, source = 'interactive') => {
		const before = kept().length;
		await hooks.get('input')({ type: 'input', text, source }, ctx);
		await hooks.get('before_agent_start')({ prompt: text, systemPrompt: 'base' }, ctx);
		// What an extension sends is made into a message after that; the person's messages are all of an hour ago here.
		await hooks.get('agent_end')({ messages: [{ role: 'user', timestamp: source === 'extension' ? Date.now() : clock += 1000, content: text }] }, ctx);
		await hooks.get('agent_settled')({ aborted: false }, ctx);
		const now = kept().slice(before);
		assert.ok(now.length < 2, text);
		if (now[0]) assert.equal(now[0].content, text);
		return now[0] && ('change' in now[0] ? 'change' : 'as ever');
	};
	const fill = (fn: (s: MemoryStore) => void) => { const s = new MemoryStore(stateDir); try { fn(s); } finally { s.close(); } };
	try {
		await hooks.get('session_start')({}, ctx);
		const remarks = ['Switch to pnpm', '改用 pnpm', "Let's go back to npm", '还是用 npm 吧', 'We use pnpm now'];
		for (const text of remarks) assert.equal(await say(text), undefined, `nothing known: ${text}`);
		fill((s) => {
			learn(s, summary('s', 1, NPM, { scope: dir }), [preference(NPM)]);
			learn(s, typed('t', 2, `From now on: ${NPM}.`, { scope: '/elsewhere' }), [preference(NPM)]);
		});
		for (const text of remarks) assert.equal(await say(text), undefined, `a summary may change all there is: ${text}`);
		assert.equal(inputs.length, 0);
		fill((s) => learn(s, typed('t', 3, 'Remember that the staging database listens on port 7443.', { scope: dir }), [{ kind: 'fact', content: 'The staging database listens on port 7443', searchTerms: ['测试库', '文档站'] }]));
		for (const text of remarks) assert.equal(await say(text), 'change', text);
		for (const text of ['Change the staging database port to 7444', '把 staging 的端口改成 7444']) assert.equal(await say(text), 'change', text);
		// How something is now may be a change of it, or tell how the work goes (K60).
		for (const text of ['The staging database is on 7444 now', '测试库换端口了，7444', '文档站变成 7444']) assert.equal(await say(text), 'change', text);
		for (const text of ['The build is red now', '现在报错了', '按钮变成灰色了', 'Change the button to blue', '把版本号改成 1.2.0', 'Use pnpm just this once', '这次先用 pnpm', 'Should we switch to pnpm?', '同事说改用 pnpm', 'Run the tests again']) assert.equal(await say(text), undefined, text);
		assert.equal(await say('From now on use pnpm'), 'as ever', 'a cue is enough by itself');
		assert.equal(await say('Switch to yarn', 'extension'), undefined, 'not the person');
		await hooks.get('agent_settled')({ aborted: false }, ctx);
		for (let i = 0; i < 100 && !inputs.length; i++) await new Promise((r) => setTimeout(r, 10));
		assert.ok(inputs.length && inputs.every((input) => !input.includes('"change"')), 'a model is not sent the mark');
	} finally { await hooks.get('session_shutdown')?.({}, ctx); rmSync(dir, { recursive: true, force: true }); }
});

test('it changes the record it is about, as the person\'s own words, and adds nothing', using((s) => {
	learn(s, typed('a', 1, `Remember: ${NPM}.`), [preference(NPM)]);
	learn(s, typed('a', 2, `Remember: ${DEPLOYS}.`), [preference(DEPLOYS)]);
	const { run, event } = learn(s, typed('b', 10, 'Switch to pnpm', { change: true }), [preference(PNPM, NPM), preference('Use pnpm'), { kind: 'fact', content: 'pnpm is on the machine' }]);
	assert.deepEqual(run.candidates.map((m) => m.content).sort(), [NPM, DEPLOYS].sort(), 'it names neither, and is shown both');
	assert.deepEqual(holds(s), [PNPM, DEPLOYS].sort());
	assert.deepEqual([find(s, PNPM)!.evidence!.basis, find(s, PNPM)!.evidence!.sourceId], ['user_statement', 'user:b:10']);
	s.undo(event);
	assert.deepEqual(holds(s), [NPM, DEPLOYS].sort());
	// Of one that does not say which record it means nothing is kept, and the source is done with.
	learn(s, typed('b', 12, 'Switch to the other one', { change: true }), [preference('Use the other one')]);
	assert.deepEqual(holds(s), [NPM, DEPLOYS].sort());
	assert.equal(s.beginEvolution('user:b:12'), undefined);
}));

test('being shown with a message that does not name it confirms no record; what a remark leaves alone is not confirmed either', using((s) => {
	learn(s, typed('a', 1, `Remember: ${NPM}.`), [preference(NPM)]);
	learn(s, typed('a', 2, `Remember: ${DEPLOYS}.`), [preference(DEPLOYS)]);
	const since = () => [NPM, DEPLOYS].map((content) => { const m = find(s, content)!; return m.reinforcedAt ?? m.updatedAt; });
	const before = since();
	const plain = learn(s, typed('b', 10, 'From now on write shorter answers'));
	assert.deepEqual([plain.run.candidates.length, plain.run.unnamed?.length], [2, 2]);
	learn(s, typed('b', 11, 'Switch to shorter answers', { change: true }));
	const named = learn(s, typed('b', 12, 'Switch the Atlas repository packages to something else', { change: true }));
	assert.deepEqual(named.run.unnamed, [find(s, DEPLOYS)!.id], 'it names the other');
	assert.deepEqual(since(), before);
	// One that is named in an ordinary message, and that the reply leaves alone, still holds: as ever.
	const ever = learn(s, typed('b', 13, 'Remember that the Atlas repository installs packages with npm and a lock file'));
	assert.deepEqual(ever.run.unnamed, [find(s, DEPLOYS)!.id], 'the other is shown with it, and not confirmed');
	assert.deepEqual(since(), [at(13), before[1]]);
}));

// K82: that a message names one record does not tell that it is about no other.
test('a message is shown what else is known, though it names a record: what it changes may be on record in other words', async () => {
	for (const [changed, named, message, now] of [
		['用户偏好 npm 作为包管理器', '日志放在 logs 目录', '以后依赖都走 yarn，日志还是放在 logs 目录。', '依赖用 yarn 安装'],
		['Releases go out on Mondays', 'Write commit messages in English', 'From now on ship every Thursday. Write commit messages in English.', 'Ship every Thursday'],
		// One thing said, and it has words in common with another record.
		['npm is the package manager', 'Dependencies are upgraded once a month', 'From now on dependencies come from yarn, not once from elsewhere.', 'Dependencies come from yarn'],
	] as const) await using((s) => {
		for (const [i, content] of [changed, named].entries()) learn(s, typed('a', 1 + i, `Remember: ${content}.`), [preference(content)]);
		const before = find(s, changed)!, { run } = learn(s, typed('b', 10, message), [preference(now, changed)]);
		assert.deepEqual([run.unnamed, holds(s)], [[before.id], [named, now].sort()], message);
	})();
	// In a large project what has a word of the message goes before what has none, and what was said twice before either.
	await using((s) => {
		const twin = 'Atlas packages are all installed by npm', logs = 'Logs are kept in the blue bucket';
		for (const [i, content] of [NPM, logs, ...Array.from({ length: 36 }, (_, i) => `Lamp${i} hangs on hook${i}`)].entries()) learn(s, typed('a', 1 + i, `Remember: ${content}.`), [preference(content)]);
		learn(s, { ...typed('a', 50, ''), id: 'compact:a:50', kind: 'summary', content: `## Constraints & Preferences\n- ${twin}` });
		const { run } = learn(s, typed('b', 60, 'From now on the Atlas repository installs packages with pnpm, and logs expire after a week.'));
		// Then others up to 24, and the three closest to one of those.
		assert.deepEqual([run.candidates.length, run.candidates.slice(0, 3).map((m) => m.content)], [29, [NPM, twin, logs]]);
	})();
});

test('what only the person can change: what they said or settled and what a tool saw, not what is forgotten, a habit or what stands elsewhere', using((s, dir) => {
	learn(s, summary('s', 1, NPM), [preference(NPM)]);
	assert.equal(s.hasFirm('/p'), false);
	learn(s, typed('a', 2, `Remember: ${DEPLOYS}.`), [preference(DEPLOYS)]);
	assert.deepEqual([s.hasFirm('/p'), s.hasFirm('/q'), s.hasFirm('/p', 'Move releases to Monday'), s.hasFirm('/p', 'Change the button to blue')], [true, false, true, false]);
	s.act(find(s, DEPLOYS)!.id, 'forget');
	assert.equal(s.hasFirm('/p'), false);
	// A line of the profile they called right: learning changes the records it was counted from, never the line.
	const line = { ...find(s, NPM)!, id: 'habit', content: 'Keeps commits small', habit: { key: 'small', cites: [], sessions: 3, days: 9, lastAt: at(1) }, feedback: { accuracy: { verdict: 'accurate', at: at(3), sourceId: 'x' } } };
	const db = openDatabase(join(dir, 'memory.sqlite'));
	try { db.prepare('INSERT INTO memories(id,scope,hash,data) VALUES (?,?,?,?)').run(line.id, '/p', fingerprint(line.content), JSON.stringify(line)); } finally { db.close(); }
	assert.ok(find(s, line.content), 'fixture');
	assert.equal(s.hasFirm('/p'), false);
	s.act(find(s, NPM)!.id, 'correct', PNPM);
	assert.equal(s.hasFirm('/p'), true);
}));

test('what is shown beside it: at most 24, what the person laid down first, and what is closest to those, nothing pinned or kept from learning; a summary and a program are shown what they name', using((s) => {
	for (let i = 0; i < 26; i++) learn(s, summary('s', i + 1, `Topic${i} uses widget${i}`), [preference(`Topic${i} uses widget${i}`)]);
	learn(s, typed('a', 1, `Remember: ${NPM}.`), [preference(NPM)]);
	learn(s, typed('a', 2, `Remember: ${DEPLOYS}.`), [preference(DEPLOYS)]);
	const shown = (from: Source, learnable?: Learnable) => { s.capture(from); return s.beginEvolution(from.id, false, undefined, undefined, undefined, undefined, learnable)?.candidates.map((m) => m.content); };
	const all = shown(typed('b', 30, 'Switch to pnpm', { change: true }))!;
	assert.ok(all.length <= 24 + 12, 'and what is closest to these, which may be the same thing once more');
	assert.deepEqual(all.slice(0, 2).sort(), [NPM, DEPLOYS].sort());
	s.act(find(s, DEPLOYS)!.id, 'pin');
	assert.ok(!shown(typed('b', 31, 'Switch to yarn', { change: true }))!.includes(DEPLOYS));
	assert.ok(!shown(typed('b', 34, 'Switch to bun', { change: true }), (m) => m.content !== NPM)!.includes(NPM));
	learn(s, summary('s', 40, 'Ship the exporter'), [{ kind: 'project_state', content: 'Ship the exporter' }]);
	assert.ok(!shown(typed('b', 41, 'Switch to deno', { change: true }))!.includes('Ship the exporter'), 'work under way comes last, new as it is');
	assert.deepEqual(shown(summary('c', 32, 'Switch to yarn')), []);
	assert.deepEqual(shown(typed('d', 33, 'From now on use yarn', { automated: true })), []);
}));

test('a rule said outright that hardly names the one it changes is shown it among many others: the words they share first, then what the person laid down, rules before facts', using((s) => {
	learn(s, typed('a', 1, `Remember: ${NPM}.`), [preference(NPM)]);
	learn(s, typed('a', 2, `Remember: ${DEPLOYS}.`), [preference(DEPLOYS)]);
	const box = (i: number): [string, MemoryKind] => [`Topic${i} uses widget${i}`, i % 2 ? 'fact' : 'preference'];
	for (let i = 0; i < 40; i++) learn(s, typed('a', i + 3, `Remember: ${box(i)[0]}.`), [{ kind: box(i)[1], content: box(i)[0] }]);
	const shown = (from: Source) => { s.capture(from); return s.beginEvolution(from.id)!.candidates.map((m) => m.content); };
	// The oldest of 42, and the only one with a word of it.
	const all = shown(typed('b', 60, 'From now on use pnpm for packages'));
	assert.equal(all[0], NPM);
	const first = all.slice(0, 24);
	assert.equal(first.filter((c) => /^Topic\d*[02468] /u.test(c)).length, 20, 'the rules, and only then facts');
	assert.ok(first.includes(DEPLOYS));
	assert.deepEqual(first.slice(-2), [box(39)[0], box(37)[0]], 'the newest of them');
	assert.ok(all.length <= 24 + 12, 'and what is closest to these, which may be the same thing said twice');
	learn(s, typed('b', 61, 'From now on use pnpm for packages'), [preference(PNPM, NPM)]);
	assert.deepEqual([NPM, PNPM].map((content) => holds(s).includes(content)), [false, true]);
}));

test('only a remark in passing has the paragraph about it, and the room the host keeps for the paragraphs is enough', using(async (s) => {
	const host = { model: { provider: 'fake', id: 'model' } } as unknown as ExtensionContext;
	const ask = async (from: Source) => {
		let sent = '';
		s.capture(from);
		assert.equal(await evolve(s, from.id, host, AbortSignal.timeout(1000), async (_ctx, system) => { sent = system; return { model: 'fake/model', text: '{"memories":[]}' }; }), true);
		return sent;
	};
	learn(s, typed('a', 20, `Remember: ${NPM}.`), [preference(NPM)]);
	const plain = await ask(summary('c', 21, 'The Atlas repository installs packages')), usual = await ask(typed('b', 22, 'From now on use pnpm')), passing = await ask(typed('b', 23, 'Switch to pnpm', { change: true }));
	assert.ok(usual.startsWith(plain) && !usual.includes('IN PASSING'));
	assert.ok(passing.startsWith(usual));
	assert.match(passing.slice(usual.length), /^\nIN PASSING: [^\n]+ Never add a record\.$/u);
	// Learned late it has every paragraph a message can have: 1,200 bytes for any call (evolution.ts), 900 more for this one.
	const late = await ask(typed('b', 5, 'Switch to pnpm', { change: true }));
	assert.match(late, /\nSAID AGAIN: [^\n]+\nNEWER: [^\n]+\nIN PASSING: /u);
	const extra = Buffer.byteLength(late) - Buffer.byteLength(plain);
	assert.ok(extra <= 1200 + 900 && Buffer.byteLength(usual) - Buffer.byteLength(plain) <= 1200, String(extra));
}));

test('no more is shown than in any request, and the paragraph is counted in what the call is taken to cost', using((s) => {
	const host = { provider: 'p', pricing: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } };
	const spent = (from: Source) => { s.capture(from); const run = s.beginEvolution(from.id, false, undefined, undefined, 'p/m', host)!; assert.ok(run);
		return [run.candidates.length, (s as unknown as { db: { prepare(q: string): { get(id: string): { usd: number } } } }).db.prepare('SELECT reserved_usd AS usd FROM model_calls WHERE source_id=?').get(from.id).usd] as const; };
	learn(s, typed('a', 1, `Remember: ${NPM}.`), [preference(NPM)]);
	const [usual, passing] = [spent(typed('b', 2, 'The Atlas repository installs packages with pnpm')), spent(typed('c', 2, 'The Atlas repository installs packages with pnpm', { change: true }))];
	assert.deepEqual([usual[0], passing[0]], [1, 1]);
	assert.equal(Math.round((passing[1] - usual[1]) * 1e6), 900);
	for (let i = 0; i < 40; i++) learn(s, summary('s', i + 3, `The ${i < 26 ? 'Atlas repository' : 'kitchen'} has part${i} in box${i}`), [{ kind: 'fact', content: `The ${i < 26 ? 'Atlas repository' : 'kitchen'} has part${i} in box${i}` }]);
	assert.equal(spent(typed('b', 60, 'Switch the Atlas repository has parts to boxes', { change: true }))[0], 32);
}));

test('the mark is for a message of the person\'s alone', using((s) => {
	assert.throws(() => s.capture(summary('c', 1, 'Switch to pnpm', { change: true })));
	assert.throws(() => s.capture(typed('b', 1, 'Switch to pnpm', { change: false as never })));
}));
