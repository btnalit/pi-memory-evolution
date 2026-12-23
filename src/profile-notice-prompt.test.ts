import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import memoryEvolution, { type MemoryEvolutionDependencies } from './index.ts';
import { MemoryStore, type Source } from './memory/memory-store.ts';
import { NOTICE_HELP } from './memory/profile-notice.ts';
import { DEFAULT_DREAM_POLICY } from './memory/dream-policy.ts';
import { runDream } from './memory/dream.ts';
import { HABIT_PROMPT } from './memory/patterns.ts';
import { ENTRY_PROMPT } from './memory/entry.ts';
import { passEntries } from '../scripts/eval-profile/passed.ts';
import { openDatabase } from './memory/sqlite.ts';
import type { CompleteMemory } from './adapter/pi-api.ts';

// T9 (design doc "T9 实现约定" 1–9): what dreaming changed in the profile is said once, to the person, at
// the next session's first prompt that it applies to, with the command that undoes it; D and the profile
// in /memory status; /memory profile.
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
type Group = { statement: string; match: RegExp; category?: string; lasting?: boolean };
const CHECK: Group = { statement: 'Run the full check before opening a pull request', match: /check/iu };
const SAID_PNPM: Group = { statement: 'Use pnpm for installs', match: /pnpm/iu, category: 'tools', lasting: true };
const RULE = 'Always use pnpm for installs.';
const grouping = (groups: Group[]): CompleteMemory => async (_ctx, system, input) => {
	if (system === ENTRY_PROMPT) return { model: 'fake/model', text: passEntries(input, groups.map((g) => g.match)) };
	if (system !== HABIT_PROMPT) return { model: 'fake/model', text: JSON.stringify({ operations: [] }) };
	const sent = JSON.parse(input) as { habits?: { id: string; statement: string }[]; records: { id: string; content: string }[] };
	const patterns = groups.map((g) => ({ statement: g.statement, same: sent.habits?.find((h) => h.statement === g.statement)?.id ?? null,
		cites: sent.records.filter((r) => g.match.test(r.content)).map((r) => r.id), assistantSaid: [], replaces: null, category: g.category ?? 'process',
		...(g.lasting === undefined ? {} : { lasting: g.lasting }) })).filter((p) => p.cites.length);
	return { model: 'fake/model', text: JSON.stringify({ patterns, single: [] }) };
};
const host = { model: { provider: 'fake', id: 'model' } } as unknown as ExtensionContext;
const said = (scope: string, session: string, daysAgo: number, line: string): Source =>
	({ id: `compact:${session}:${daysAgo}`, scope, kind: 'summary', content: `## Constraints & Preferences\n- ${line}`, createdAt: ago(daysAgo) });
const work = (s: MemoryStore, scope: string, from: number, n: number) => {
	for (let i = 0; i < n; i++) s.capture({ id: `user:w${from - i}:x`, scope, kind: 'user', content: 'go on', createdAt: ago(from - i) });
};
const dream = (s: MemoryStore, groups: Group[]) => runDream(s, host, AbortSignal.timeout(5000), { policy: { ...DEFAULT_DREAM_POLICY, habits: true }, manual: true, complete: grouping(groups) });

/** A store whose profile in the project at `dir` got the check habit at version 1 (and, `stated`, a rule
 * said outright that joined between versions), and the extension loaded on it, with habits on. */
async function load(stated = false, options: Partial<MemoryEvolutionDependencies> = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'pme-notice-')), stateDir = join(dir, 'state'), project = realpathSync(dir);
	const seed = new MemoryStore(stateDir);
	try {
		work(seed, project, 96, 7);
		for (const [session, d] of [['s1', 50], ['s2', 42], ['s3', 35]] as const) seed.capture(said(project, session, d, `Run the check before a PR (${session}).`));
		await dream(seed, [CHECK]);
		// Said once for a store (its own test below); told already, so what is under test here stands alone.
		seed.takeResidentNotice();
		if (stated) {
			const id = 'user:u1:3';
			seed.capture({ id, scope: project, kind: 'user', content: `${RULE} (said in u1)`, createdAt: ago(3) });
			seed.finishEvolution(seed.beginEvolution(id)!, [{ kind: 'preference', content: RULE }], 'model');
			await dream(seed, [CHECK, SAID_PNPM]);
			assert.ok(seed.readMemories().some((m) => m.profile?.basis === 'explicit'), 'fixture: said outright, in the profile');
		}
	} finally { seed.close(); }
	writeFileSync(join(stateDir, 'dream.json'), JSON.stringify({ habits: true }));
	const extension = async (ui = true) => {
		const hooks = new Map<string, any>(); let command: any; const notes: string[] = [];
		const pi = { on: (e: string, h: any) => hooks.set(e, h), registerTool() {}, registerCommand: (_n: string, o: any) => { command = o.handler; } } as unknown as ExtensionAPI;
		let session = 's-main';
		const ctx = { cwd: dir, hasUI: ui, model: undefined, modelRegistry: { getAvailable: () => [] }, sessionManager: { getSessionId: () => session, getBranch: () => [] },
			ui: { notify: (t: string) => notes.push(t) } } as unknown as ExtensionContext;
		await memoryEvolution(pi, { env: {}, complete: async () => ({ model: 'm', text: '{"memories":[]}' }), ...options, stateDir });
		return { notes, ctx, prompt: (text: string) => hooks.get('before_agent_start')({ prompt: text, systemPrompt: 'Base' }, ctx), run: (args: string) => command(args, ctx),
			newSession: (id: string) => { session = id; }, shutdown: () => hooks.get('session_shutdown')?.({}, ctx) };
	};
	const store = <T>(fn: (s: MemoryStore) => Promise<T> | T) => { const s = new MemoryStore(stateDir); return Promise.resolve(fn(s)).finally(() => s.close()); };
	return { dir, project, stateDir, extension, store, close: () => rmSync(dir, { recursive: true, force: true }) };
}
const said_ = (notes: string[], pattern: RegExp) => notes.filter((n) => pattern.test(n));
const VERSION_LINE = 'Profile version 1 (this project): added "Run the full check before opening a pull request". Undo: /memory profile undo 1';
/** The whole notice when that version is all there is to say: every notice ends with the same help line. */
const NOTICE = `${VERSION_LINE}\n${NOTICE_HELP}`;

test('a version dreaming settled is said once, at the next session\'s first prompt, to the person, with the command that undoes it', async () => {
	const f = await load();
	const e = await f.extension();
	try {
		const out = await e.prompt('hello');
		assert.deepEqual(said_(e.notes, /^Profile/u), [NOTICE]);
		assert.ok(!(out?.systemPrompt ?? '').includes('Profile version'), 'never to the model');
		await e.prompt('hello again');
		e.newSession('s-next');
		await e.prompt('hello');
		assert.equal(said_(e.notes, /Profile version/u).length, 1, 'once');
		await e.run('profile undo 1');
		assert.match(e.notes.at(-1)!, /^Profile version 1 \(.+\): undid 1 change/u, 'the command in the line undoes it');
		const before = e.notes.length;
		e.newSession('s-after');
		await e.prompt('hello');
		assert.deepEqual(e.notes.slice(before), [], 'the person\'s own undo is not said back to them');
	} finally { await e.shutdown(); f.close(); }
});

test('said at a session\'s first prompt only: what dreaming settles mid-session waits for the next session, another project\'s for that project', async () => {
	const f = await load();
	const other = realpathSync(mkdtempSync(join(tmpdir(), 'pme-notice-q-')));
	const LINT: Group = { statement: 'Run lint before committing', match: /lint/iu };
	const DOCS: Group = { statement: 'Update the changelog with each change', match: /changelog/iu };
	const e = await f.extension();
	try {
		await f.store(async (s) => {
			work(s, other, 33, 7);
			for (const [session, d] of [['q1', 25], ['q2', 20], ['q3', 15]] as const) s.capture(said(other, session, d, `Run lint before a commit (${session}).`));
			await dream(s, [CHECK, LINT]);
		});
		await e.prompt('hello');
		assert.deepEqual(said_(e.notes, /^Profile/u), [NOTICE], 'this project\'s only');
		await f.store(async (s) => {
			work(s, f.project, 24, 7);
			for (const [session, d] of [['p4', 16], ['p5', 11], ['p6', 6]] as const) s.capture(said(f.project, session, d, `Update the changelog (${session}).`));
			await dream(s, [CHECK, LINT, DOCS]);
			assert.ok(s.readMemories().some((m) => m.profile?.applies === f.project && m.profile.version === 2 && m.content === DOCS.statement), 'fixture: version 2 here added it');
		});
		await e.prompt('and again');
		assert.equal(said_(e.notes, /^Profile/u).length, 1, 'not mid-session');
		e.newSession('s-next');
		await e.prompt('hello');
		const second = (said_(e.notes, /^Profile/u)[1] ?? '').split('\n');
		assert.match(second[0]!, /^Profile version 2 \(this project\): added "Update the changelog with each change"[^\n]*Undo: \/memory profile undo 2$/u);
		assert.deepEqual(second.slice(1), [NOTICE_HELP]);
		(e.ctx as { cwd: string }).cwd = other;
		e.newSession('s-q');
		await e.prompt('hello');
		assert.deepEqual(said_(e.notes, /^Profile/u).slice(2), [`Profile version 1 (this project): added "Run lint before committing". Undo: /memory profile undo 1\n${NOTICE_HELP}`]);
	} finally { await e.shutdown(); f.close(); rmSync(other, { recursive: true, force: true }); }
});

test('a habit said outright joins between versions: said at the next session as stated, and its event id undoes it', async () => {
	const f = await load(true);
	const e = await f.extension();
	try {
		await e.prompt('hello');
		const lines = said_(e.notes, /^Profile/u)[0]!.split('\n');
		assert.equal(lines[0], VERSION_LINE);
		const m = /^Profile \(this project\): added "Use pnpm for installs" \(stated\)\. Undo: \/memory undo (\S+)$/u.exec(lines[1]!);
		assert.ok(m, lines.join('\n'));
		await e.run(`undo ${m![1]}`);
		assert.ok(!(await f.store((s) => s.readMemories().some((r) => r.profile?.basis === 'explicit'))), 'undone: no longer in the profile');
	} finally { await e.shutdown(); f.close(); }
});

test('nothing is said, and nothing marked said, without a UI; nor a version that stands undone; and two processes say it once', async () => {
	const f = await load();
	try {
		const quiet = await f.extension(false);
		await quiet.prompt('hello');
		await quiet.shutdown();
		const a = await f.extension(), b = await f.extension();
		await a.prompt('hello');
		await b.prompt('hello');
		assert.deepEqual([said_(a.notes, /^Profile/u), said_(b.notes, /^Profile/u)], [[NOTICE], []], 'said by the first, once');
		await a.shutdown(); await b.shutdown();
	} finally { f.close(); }
	const g = await load();
	try {
		await g.store((s) => s.undoProfileVersion('local', g.project, 1));
		const e = await g.extension();
		await e.prompt('hello');
		assert.deepEqual(said_(e.notes, /^Profile/u), [], 'undone before it was said: not said');
		await e.shutdown();
	} finally { g.close(); }
});

test('with habits off nothing is said and nothing marked said; turned on again, the next session says what changed meanwhile, once', async () => {
	const f = await load();
	try {
		// Version 1 settled, then the person turns habits off before any session saw it (#130 review r1, N4; T9 convention 3).
		writeFileSync(join(f.stateDir, 'dream.json'), JSON.stringify({ habits: false }));
		const e = await f.extension();
		await e.prompt('hello');
		e.newSession('s-off-2');
		await e.prompt('hello');
		assert.deepEqual(said_(e.notes, /^Profile/u), [], 'habits off: not said');
		writeFileSync(join(f.stateDir, 'dream.json'), JSON.stringify({ habits: true }));
		await e.prompt('hello again');
		assert.deepEqual(said_(e.notes, /^Profile/u), [], 'turned on mid-session: waits for the next session');
		e.newSession('s-on');
		await e.prompt('hello');
		assert.deepEqual(said_(e.notes, /^Profile/u), [NOTICE], 'not marked said while off: said now');
		e.newSession('s-on-2');
		await e.prompt('hello');
		assert.equal(said_(e.notes, /^Profile/u).length, 1, 'once');
		await e.shutdown();
	} finally { f.close(); }
});

test('what was said, unreadable, is set to now: nothing older is said, and status says so', async () => {
	const f = await load();
	try {
		await f.store(() => {});
		const db = openDatabase(join(f.stateDir, 'memory.sqlite'));
		try { db.prepare("INSERT INTO metadata VALUES ('profile_notice','not json') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(); } finally { db.close(); }
		const e = await f.extension();
		await e.prompt('hello');
		assert.deepEqual(said_(e.notes, /^Profile/u), []);
		await e.run('status');
		assert.match(e.notes.at(-1)!, /Profile notices: their record could not be read and was reset/u);
		await e.shutdown();
	} finally { f.close(); }
});

test('a change by hand answers with the command that takes it back; correcting a habit says where it went', async () => {
	const f = await load();
	const e = await f.extension();
	const reply = async (args: string) => { await e.run(args); return e.notes.at(-1)!.split('\n'); };
	const undo = (line: string) => /^Update recorded\. Undo: \/memory (undo \S+)$/u.exec(line)?.[1] ?? assert.fail(line);
	const listed = async () => (await reply('profile')).slice(1).map((line) => line.split(' ')[1]!);
	try {
		const [id] = await listed();
		const corrected = await reply(`correct ${id} Run the full check before a release`);
		assert.deepEqual(corrected.slice(1), ['That was a habit. It is now your own preference: still recalled, no longer listed in /memory profile.']);
		assert.deepEqual(await listed(), [], 'and it is not listed');
		await e.run('search full check before a release');
		assert.match(e.notes.at(-1)!, new RegExp(`^${id} .*Run the full check before a release`, 'mu'), 'still recalled');
		await reply(undo(corrected[0]!));
		assert.deepEqual(await listed(), [id], 'taken back: a habit again');
		const forgotten = await reply(`forget ${id}`);
		assert.equal(forgotten.length, 1);
		assert.deepEqual(await listed(), []);
		await reply(undo(forgotten[0]!));
		assert.deepEqual(await listed(), [id]);
		await reply(`correct ${id} Run the full check before a release`);
		assert.equal((await reply(`correct ${id} Run the full check before every release`)).length, 1, 'no habit any more: nothing to say about it');
	} finally { await e.shutdown(); f.close(); }
});

test('/memory status shows the profile that applies here, with D and the session\'s block; /memory profile lists it with when each was last said', async () => {
	const f = await load(true);
	try {
		writeFileSync(join(f.stateDir, 'dream.json'), JSON.stringify({ habits: true, resident: true }));
		const e = await f.extension();
		await e.run('status');
		let status = e.notes.at(-1)!;
		assert.match(status, /\nProfile: habits on; resident block on, probe every 4 versions\n/u);
		assert.match(status, /\nProfile everywhere: version 1, 0 member\(s\) \(0 stated, 0 inferred\), 0 out on probe; turned down in the last 8 versions: 0\n/u);
		assert.match(status, /\nProfile in this project: version 1, 2 member\(s\) \(1 stated, 1 inferred\), 0 out on probe; turned down in the last 8 versions: 0\n/u);
		assert.match(status, /\nResident block this session: not put together yet\n/u);
		assert.doesNotMatch(status, /Resident block so far/u, 'no session has shown it');
		await e.prompt('hello');
		await e.run('profile');
		const view = e.notes.at(-1)!.split('\n');
		assert.equal(view[0], 'Profile here: 2 member(s). /memory forget <id> takes one out; /memory profile undo [N] [global] undoes a version.');
		assert.match(view[1]!, /^- \S+ \(stated\) Use pnpm for installs; applies in this project; since version 1; last said \d{4}-\d{2}-\d{2}$/u);
		assert.match(view[2]!, /^- \S+ \(inferred\) Run the full check before opening a pull request; applies in this project; since version 1; last said \d{4}-\d{2}-\d{2}$/u);
		// The person forgets the inferred one: D is 1, and the block this session has one line left.
		await e.run(`forget ${view[2]!.split(' ')[1]}`);
		await e.prompt('and again');
		await f.store((s) => { s.capture({ id: 'user:s-main:1', scope: f.project, kind: 'user', content: 'and again', createdAt: ago(0) }); });
		await e.run('status');
		status = e.notes.at(-1)!;
		assert.match(status, /\nProfile in this project: version 1, 1 member\(s\) \(1 stated, 0 inferred\), 0 out on probe; turned down in the last 8 versions: 1\n/u);
		assert.match(status, /\nResident block this session: 1 line\(s\), \d+ bytes/u);
		assert.match(status, /\nResident block so far: shown in 1 session\(s\); a line it showed came up again in the same session 0 time\(s\), your own words found in 0 of them/u);
		await e.shutdown();
	} finally { f.close(); }
	const g = await load();
	try {
		writeFileSync(join(g.stateDir, 'dream.json'), JSON.stringify({ habits: false }));
		const e = await g.extension();
		await e.run('status');
		assert.match(e.notes.at(-1)!, /\nProfile: habits off; 1 member\(s\) kept here/u);
		await e.shutdown();
	} finally { g.close(); }
	const h = await load(false, { policy: { dream: { habits: true, resident: true } }, onDigest: () => {} });
	try {
		const e = await h.extension();
		await e.run('status');
		assert.match(e.notes.at(-1)!, /\nProfile: habits on; resident block off \(the host takes the digest itself\)\n/u);
		await e.shutdown();
	} finally { h.close(); }
});
