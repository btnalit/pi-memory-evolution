import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import memoryEvolution, { createMemoryEvolution, openMemoryAdmin, type HostDigest, type HostResident, type MemoryEvolutionDependencies } from './index.ts';
import { MemoryStore, type Source } from './memory/memory-store.ts';
import { DEFAULT_DREAM_POLICY } from './memory/dream-policy.ts';
import { runDream } from './memory/dream.ts';
import { HABIT_PROMPT } from './memory/patterns.ts';
import { ENTRY_PROMPT } from './memory/entry.ts';
import { earlier } from '../scripts/eval-profile/earlier.ts';
import { passEntries } from '../scripts/eval-profile/passed.ts';
import { RESIDENT_HEADER } from './memory/resident.ts';
import { residentNoticeText } from './memory/profile-notice.ts';
import { openDatabase } from './memory/sqlite.ts';
import type { CompleteMemory } from './adapter/pi-api.ts';

// T7: the resident block in the system prompt (design doc "T7 实现约定" 1–8): only with habits and
// resident on, ahead of the digest, on every prompt, fixed for the session, and never for a host
// that did not turn it on or that takes the digest itself.
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
type Group = { statement: string; match: RegExp; category?: string; lasting?: boolean };
const CHECK: Group = { statement: 'Run the full check before opening a pull request', match: /check/iu };
const PNPM: Group = { statement: 'Use pnpm for installs', match: /pnpm/iu };
const SAID_PNPM: Group = { ...PNPM, category: 'tools', lasting: true };
const RULE = 'Always use pnpm for installs.';
/** A model that groups the records it is shown by keyword, each group the same habit as before. */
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
/** Dreams with the block off, so what is seeded was settled before any block. */
const dream = (s: MemoryStore, groups: Group[]) => runDream(s, host, AbortSignal.timeout(5000), { policy: { ...DEFAULT_DREAM_POLICY, resident: false }, manual: true, complete: grouping(groups) });

/** A store whose profile holds the check habit for the project at `dir`, `joined` days ago (said again since, when
 * that is before its last session), and the extension loaded on it. */
async function load(dream: Partial<typeof DEFAULT_DREAM_POLICY> | undefined, options: Partial<MemoryEvolutionDependencies> = {}, statedToo = false, joined = 36) {
	const dir = mkdtempSync(join(tmpdir(), 'pme-resident-')), stateDir = join(dir, 'state'), project = realpathSync(dir);
	const seed = new MemoryStore(stateDir);
	let habit = '';
	const ruleAt = ago(3);
	try {
		work(seed, project, 96, 7);
		for (const [session, d] of [['s1', 50], ['s2', 42], ['s3', 35]] as const) seed.capture(said(project, session, d, `Run the check before a PR (${session}).`));
		await earlier(joined, () => dreamWith(seed, [CHECK]));
		habit = seed.readMemories().find((m) => m.habit && m.profile)!.id;
		if (statedToo) {
			// Said outright in one session, as a lasting rule: in the profile at the next dream (T5).
			const id = 'user:u1:3';
			seed.capture({ id, scope: project, kind: 'user', content: `${RULE} (said in u1)`, createdAt: ruleAt });
			seed.finishEvolution(seed.beginEvolution(id)!, [{ kind: 'preference', content: RULE }], 'model');
			await dreamWith(seed, [CHECK, SAID_PNPM]);
			assert.ok(seed.readMemories().some((m) => m.profile?.basis === 'explicit'), 'fixture: said outright, in the profile');
		}
	} finally { seed.close(); }
	if (dream) writeFileSync(join(stateDir, 'dream.json'), JSON.stringify(dream));
	const hooks = new Map<string, any>(); let command: any; const notes: string[] = [];
	const pi = { on: (e: string, h: any) => hooks.set(e, h), registerTool() {}, registerCommand: (_n: string, o: any) => { command = o.handler; } } as unknown as ExtensionAPI;
	let session = 's-main';
	const ctx = { cwd: dir, hasUI: true, model: undefined, modelRegistry: { getAvailable: () => [] }, sessionManager: { getSessionId: () => session, getBranch: () => [] },
		ui: { notify: (t: string) => notes.push(t) } } as unknown as ExtensionContext;
	await memoryEvolution(pi, { env: {}, complete: async () => ({ model: 'm', text: '{"memories":[]}' }), ...options, stateDir });
	const prompt = async (text: string): Promise<string | undefined> => (await hooks.get('before_agent_start')({ prompt: text, systemPrompt: 'Base' }, ctx))?.systemPrompt;
	const store = <T>(fn: (s: MemoryStore) => Promise<T> | T) => { const s = new MemoryStore(stateDir); return Promise.resolve(fn(s)).finally(() => s.close()); };
	const compact = (summary: string) => hooks.get('session_compact')({ compactionEntry: { id: `c${Date.now()}`, summary, timestamp: new Date().toISOString() } }, ctx);
	return { prompt, habit, /** The line of the one said outright, with the day it was said. */ rule: `- ${RULE} (this project, stated ${ruleAt.slice(0, 10)})`, project, stateDir, store, notes, ctx, compact, run: (args: string) => command(args, ctx), newSession: (id: string) => { session = id; },
		hook: (name: string, event: object) => hooks.get(name)?.(event, ctx),
		close: async () => { await hooks.get('session_shutdown')?.({}, ctx); rmSync(dir, { recursive: true, force: true }); } };
}
const dreamWith = dream;
const BLOCK_LINE = '- Run the full check before opening a pull request (this project, inferred)';

test('on by default for a standalone install, with no dream.json or one that says nothing of it', async () => {
	for (const policy of [undefined, { habits: true }]) {
		const f = await load(policy);
		try { assert.equal(await f.prompt(''), `Base\n\n${RESIDENT_HEADER}${BLOCK_LINE}`, JSON.stringify(policy)); } finally { await f.close(); }
	}
});

test('the first session that shows the block says so once: what is kept meanwhile, and how to turn it off, in one notification with the profile\'s news', async () => {
	const f = await load(undefined);
	const about = () => f.notes.filter((n) => n.includes('in front of every session'));
	try {
		// No UI: nobody to tell, so nothing is marked told.
		(f.ctx as { hasUI: boolean }).hasUI = false;
		assert.ok((await f.prompt('hello'))!.includes(BLOCK_LINE), 'shown there all the same');
		assert.equal(f.notes.length, 0);
		(f.ctx as { hasUI: boolean }).hasUI = true;
		f.newSession('s-ui');
		const out = await f.prompt('hello');
		assert.equal(f.notes.length, 1, 'one notification: Pi shows a second one in a row in place of the first');
		const [first, ...news] = f.notes[0]!.split('\n');
		assert.equal(first, residentNoticeText(1, join(f.stateDir, 'dream.json')));
		assert.match(first!, /^Your habits now stand in front of every session \(1 line here; \/memory profile lists them\)\. /u);
		assert.ok(first!.endsWith(`{ "resident": false } in ${join(f.stateDir, 'dream.json')} turns this off.`), first);
		assert.match(news[0]!, /^Profile version 1 \(this project\): added /u);
		assert.ok(!out!.includes('in front of every session'), 'never to the model');
		await f.prompt('and again');
		f.newSession('s-later');
		await f.prompt('hello');
		assert.equal(about().length, 1, 'once');
	} finally { await f.close(); }
});

test('an inferred habit that has just joined is in the profile and not in the block, where one said outright is at once; nothing is said of a block with no line', async () => {
	const f = await load(undefined, {}, false, 0);
	try {
		assert.equal(await f.prompt('hello'), undefined, 'no line, no block');
		assert.deepEqual(f.notes.map((n) => n.split('\n')[0]!.replace(/: .*/u, '')), ['Profile version 1 (this project)'], 'told that it joined; not that habits stand in front of every session');
		assert.ok(await f.store((s) => s.takeResidentNotice()), 'that is still to be said');
		await f.run('profile');
		assert.match(f.notes.at(-1)!, /\n- \S+ \(inferred\) Run the full check .*; not in the block yet: waiting to be said again$/u);
	} finally { await f.close(); }
	for (const host of [undefined, taking()]) {
		const g = await load(undefined, host ? { ...ON, ...host.callbacks } : {}, true, 0);
		try {
			const out = await g.prompt('hello');
			assert.equal(host ? host.resident.at(-1)!.text : out!.split('\n\n')[1], `${RESIDENT_HEADER}${g.rule}`, 'the same for a host that turned the block on');
			await g.run('status');
			assert.match(g.notes.at(-1)!, /\nProfile in this project: version 1, 2 member\(s\) \(1 stated, 1 inferred\), 1 waiting to be said again, 0 out on probe;.*\nResident block this session: 1 line\(s\)/u);
		} finally { await g.close(); }
	}
});

test('with the block off nobody is told that a line waits to be let into it, in /memory profile or /memory status', async () => {
	for (const [policy, options] of [[{ resident: false }], [undefined, { policy: { dream: { habits: true } } }], [undefined, { ...ON, onDigest: () => {} }]] as const) {
		const f = await load(policy, options ?? {}, false, 0);
		try {
			await f.run('profile');
			assert.match(f.notes.at(-1)!, /\n- \S+ \(inferred\) Run the full check .*; last said \d{4}-\d{2}-\d{2}$/u);
			await f.run('status');
			assert.match(f.notes.at(-1)!, /resident block off.*\n(?:Profile everywhere: .*\n)?Profile in this project: version 1, 1 member\(s\) \(0 stated, 1 inferred\), 0 out on probe;/u);
			outOnProbe(f, ago(1).slice(0, 10));
			await f.run('profile');
			assert.match(f.notes.at(-1)!, /; out on probe$/u, 'nor what being out on probe means for it');
		} finally { await f.close(); }
	}
});

test('a dream.json that cannot be read shows no block: the person may have turned it off in it', async () => {
	const f = await load({ resident: false });
	try {
		writeFileSync(join(f.stateDir, 'dream.json'), '{ "resident": false, }');
		assert.equal(await f.prompt('hello'), undefined);
		writeFileSync(join(f.stateDir, 'dream.json'), '{}');
		f.newSession('s-later');
		assert.ok((await f.prompt('hello'))?.includes(RESIDENT_HEADER), 'the file repaired, by default');
		writeFileSync(join(f.stateDir, 'dream.json'), '{"nope":1}');
		assert.equal(await f.prompt('hello again'), undefined, 'and within a session');
	} finally { await f.close(); }
});

test('it is not said where no line is shown, nor by a host, and neither marks it said', async () => {
	const told = (f: { store: <T>(fn: (s: MemoryStore) => T) => Promise<T> }) => f.store((s) => !s.takeResidentNotice());
	const given: string[] = [];
	for (const [policy, options] of [[{ resident: false }], [{ habits: false }], [undefined, { policy: { dream: { habits: true, resident: true } } }], [undefined, { host: true }],
		[undefined, { policy: { dream: { habits: true, resident: true } }, onNotice: (n) => { given.push(n.text); } }]] as [Partial<typeof DEFAULT_DREAM_POLICY> | undefined, Partial<MemoryEvolutionDependencies>?][]) {
		const f = await load(policy, options);
		try {
			await f.prompt('hello');
			assert.ok(![...f.notes, ...given].some((n) => n.includes('in front of every session')), JSON.stringify([policy, options]));
			assert.equal(await told(f), false, JSON.stringify([policy, options]));
		} finally { await f.close(); }
	}
	assert.ok(given.some((text) => text.startsWith('Profile ')), 'a host that takes the notices is given the profile\'s news alone');
	// On, and nothing in the profile for this place: the block is empty.
	const f = await load(undefined);
	try {
		await f.run(`forget ${f.habit}`);
		const before = f.notes.length;
		await f.prompt('hello');
		assert.ok(!f.notes.slice(before).some((n) => n.includes('in front of every session')));
		assert.equal(await told(f), false);
	} finally { await f.close(); }
});

test('once the person has forgotten all that a habit was found in, it is in no prompt, before the next dream as well, with the block or without (K11)', async () => {
	for (const policy of [undefined, { resident: false }]) {
		const f = await load(policy);
		try {
			const text = 'Should I run the full check before opening a pull request?', has = async () => (await f.prompt(text))?.includes(CHECK.statement) ?? false;
			assert.equal(await has(), true, `fixture ${JSON.stringify(policy)}`);
			const cites = await f.store((s) => s.readMemories().find((m) => m.id === f.habit)!.habit!.cites);
			for (const [n, id] of cites.entries()) {
				assert.equal(await has(), true, `${n} of ${cites.length} forgotten`);
				await f.run(`forget ${id}`);
			}
			assert.equal(await has(), false);
			f.newSession('s-next');
			assert.equal(await has(), false, 'nor in a new session');
			const last = await f.store((s) => s.history()[0]!.id);
			await f.run(`undo ${last}`);
			assert.equal(await has(), true, 'taken back, it may be recalled again');
		} finally { await f.close(); }
	}
});

test('turned off, with habits off, or by a host\'s own default: the system prompt gains nothing', async () => {
	for (const [policy, options] of [[{ resident: false }], [{ habits: false }], [{ habits: false, resident: true }], [undefined, { policy: { dream: { habits: true } } }]] as [Partial<typeof DEFAULT_DREAM_POLICY> | undefined, Partial<MemoryEvolutionDependencies>?][]) {
		const f = await load(policy, options);
		try {
			const out = await f.prompt('How do I open a pull request?');
			assert.ok(!out?.includes(RESIDENT_HEADER.split('\n')[0]!), JSON.stringify([policy, options]));
			assert.equal(await f.prompt(''), undefined, 'an empty prompt is left alone');
		} finally { await f.close(); }
	}
});

test('on: the block follows the original prompt and comes before the digest, on every prompt; the digest does not say it again', async () => {
	const f = await load({ habits: true, resident: true });
	try {
		const out = (await f.prompt('Should I run the check before I open the pull request?'))!;
		assert.ok(out.startsWith(`Base\n\n${RESIDENT_HEADER}${BLOCK_LINE}`), out);
		assert.equal(out.split('Run the full check before opening a pull request').length, 2, 'said once, in the block');
		const digestAt = out.indexOf('# Pi Memory\n');
		assert.ok(digestAt === -1 || digestAt > out.indexOf(BLOCK_LINE), 'the digest, if any, comes after');
		await f.run('explain');
		assert.match(f.notes.at(-1)!, /"residentLines": 1/u);
		assert.equal(await f.prompt(''), `Base\n\n${RESIDENT_HEADER}${BLOCK_LINE}`, 'an empty prompt gets the block too, so the front stays the same');
	} finally { await f.close(); }
});

test('fixed for the session: a version settled since shows from the next session on', async () => {
	const f = await load({ habits: true, resident: true });
	try {
		const first = await f.prompt('hello');
		await f.store(async (s) => {
			for (const [session, d] of [['p1', 30], ['p2', 26], ['p3', 22]] as const) s.capture(said(f.project, session, d, `Install with pnpm (${session}).`));
			work(s, f.project, 19, 7);
			await earlier(23, () => dreamWith(s, [CHECK, PNPM]));
			assert.ok(s.readMemories().some((m) => m.profile && m.content === PNPM.statement), 'fixture: version 2 added pnpm');
		});
		assert.equal(await f.prompt('hello again'), first, 'same session: the same block');
		f.newSession('s-next');
		assert.match((await f.prompt('hello'))!, /Use pnpm for installs \(this project, inferred\)/u, 'a new session reads the profile again');
	} finally { await f.close(); }
});

test('a session in use keeps its block however many sessions start beside it in the same process (F12)', async () => {
	const f = await load({ habits: true, resident: true });
	try {
		const first = await f.prompt('hello');
		await f.store(async (s) => {
			for (const [session, d] of [['p1', 30], ['p2', 26], ['p3', 22]] as const) s.capture(said(f.project, session, d, `Install with pnpm (${session}).`));
			work(s, f.project, 19, 7);
			await earlier(23, () => dreamWith(s, [CHECK, PNPM]));
		});
		for (let i = 0; i < 20; i++) {
			f.newSession(`s-x${i}`);
			assert.match((await f.prompt('hello'))!, /Use pnpm for installs/u, 'fixture: a new session has the new version');
			f.newSession('s-main');
			assert.equal(await f.prompt('still here'), first, `after ${i + 1} other session(s): the version settled since waits for the next session`);
		}
	} finally { await f.close(); }
});

test('turned off mid-session, the block is gone from the next prompt; turned on again, it waits for the next session (F11)', async () => {
	for (const off of [{ habits: true, resident: false }, { habits: false, resident: true }]) {
		const f = await load({ habits: true, resident: true });
		const file = join(f.project, 'state', 'dream.json');
		try {
			const first = await f.prompt('hello');
			assert.match(first!, /Run the full check/u);
			writeFileSync(file, JSON.stringify(off));
			assert.equal(await f.prompt('hello again'), undefined, JSON.stringify(off));
			writeFileSync(file, JSON.stringify({ habits: true, resident: true }));
			assert.equal(await f.prompt('and again'), undefined, 'not back in this session');
			f.newSession('s-next');
			assert.equal(await f.prompt('hello'), first, 'back from the next session');
		} finally { await f.close(); }
	}
});

test('within the session a line leaves at once when the person forgets it; nothing else changes it', async () => {
	const f = await load({ habits: true, resident: true });
	try {
		assert.match((await f.prompt('hello'))!, /Run the full check/u);
		await f.run(`forget ${f.habit}`);
		assert.equal(await f.prompt('hello again'), undefined, 'its only line gone: no block, nothing else to add');
		await f.run(`undo ${f.habit}`);
		assert.equal(await f.prompt('and again'), undefined, 'lines only leave within a session');
	} finally { await f.close(); }
});

test('within the session a line for everywhere leaves at once when the person turns down here what it says, though it does not rest on that (K104)', async () => {
	for (const act of ['forget', 'correct'] as const) {
		const f = await load({ habits: true, resident: true }), say = (s: MemoryStore, scope: string, content: string, daysAgo: number) => {
			const id = `user:${scope.at(-1)}${daysAgo}:1`;
			s.capture({ id, scope, kind: 'user', content: `From now on: ${content}`, createdAt: ago(daysAgo) });
			s.finishEvolution(s.beginEvolution(id)!, [{ kind: 'preference', content }], 'model');
			return s.readMemories(scope).find((m) => m.content === content && !m.habit)!.id;
		};
		try {
			// The check says of the second that it is the first again, so the two make one line for everywhere.
			const complete: CompleteMemory = async (ctx, system, input, ...rest) => {
				const reply = await grouping([CHECK, SAID_PNPM])(ctx, system, input, ...rest);
				if (system !== ENTRY_PROMPT) return reply;
				const { candidates } = JSON.parse(reply.text) as { candidates: { id: string; same: string | null }[] };
				return { ...reply, text: JSON.stringify({ candidates: candidates.map((c, i) => ({ ...c, same: i ? candidates[0]!.id : c.same })) }) };
			};
			await f.store(async (s) => {
				say(s, '/elsewhere/x', RULE, 3); say(s, '/elsewhere/y', RULE, 2);
				await runDream(s, host, AbortSignal.timeout(5000), { policy: { ...DEFAULT_DREAM_POLICY, resident: false }, manual: true, complete });
			});
			assert.match((await f.prompt('hello'))!, /^- Always use pnpm for installs\. \(stated /mu, 'fixture: said in two other projects, so it applies here');
			const id = await f.store((s) => say(s, f.project, 'Installs are always done with pnpm.', 0));
			assert.match((await f.prompt('hello again'))!, /Always use pnpm/u);
			await f.run(act === 'forget' ? `forget ${id}` : `correct ${id} Installs are always done with bun.`);
			assert.doesNotMatch((await f.prompt('and again'))!, /Always use pnpm/u, act);
			await f.store((s) => assert.ok(s.readMemories().some((m) => m.profile && m.content === RULE && m.status === 'provisional'), 'it goes on elsewhere'));
		} finally { await f.close(); }
	}
});

test('a host: off unless it turns it on; with onDigest, never in the system prompt; its filter is asked each prompt', async () => {
	const f = await load(undefined, { policy: { dream: { habits: true } } });
	try { assert.equal(await f.prompt('hello'), undefined, 'resident off by default for a host'); } finally { await f.close(); }
	const g = await load(undefined, { policy: { dream: { habits: true, resident: true } }, onDigest: () => {} });
	try { assert.equal(await g.prompt('hello'), undefined, 'onDigest: the system prompt is never changed'); } finally { await g.close(); }
	let hide = false;
	const h = await load(undefined, { policy: { dream: { habits: true, resident: true } }, filter: (m) => !(hide && m.habit) });
	try {
		assert.match((await h.prompt('hello'))!, /Run the full check/u);
		hide = true;
		assert.equal(await h.prompt('hello again'), undefined, 'the filter hides it now');
		hide = false;
		assert.match((await h.prompt('and again'))!, /Run the full check/u, 'and shows it again: hiding is not the person turning it down');
	} finally { await h.close(); }
});

test('a line said outright counts as shown with the person\'s words it rests on: a summary of the session repeating it adds no session to them', async () => {
	const sessionsOfRule = (f: Awaited<ReturnType<typeof load>>) => f.store((s) => (s.readMemories().find((m) => m.content === RULE)!.seen ?? []).map(([session]) => session));
	for (const on of [true, false]) {
		const f = await load({ habits: true, resident: on }, {}, true);
		try {
			f.newSession('s-echo');
			const out = await f.prompt('install the dependencies');
			assert.equal((out ?? '').includes(f.rule), on, 'fixture: the stated line is in the block only when on');
			assert.ok((out ?? '').split(RULE).length === 2 || !on, 'its words are not in the digest beside it');
			await f.compact(`## Constraints & Preferences\n- ${RULE}`);
			assert.equal((await sessionsOfRule(f)).includes('s-echo'), !on, on ? 'shown in the block: the repeat is the agent\'s echo' : 'control: not shown, the repeat counts');
		} finally { await f.close(); }
	}
});

test('said again in the session: the line keeps its day until the next session, which has the new one; a summary that says it moves nothing', async () => {
	const f = await load(undefined, {}, true);
	const line = async () => (await f.prompt('hello'))!.split('\n').find((l) => l.includes('pnpm')), today = `- ${RULE} (this project, stated ${new Date().toISOString().slice(0, 10)})`;
	try {
		assert.equal(await line(), f.rule);
		await f.store((s) => s.capture(said(f.project, 's-later', 0, RULE)));
		f.newSession('s-after-summary');
		assert.equal(await line(), f.rule, 'a summary of another session has it');
		await f.store((s) => {
			s.capture({ id: 'user:u2:0', scope: f.project, kind: 'user', content: `Remember: ${RULE}`, createdAt: new Date().toISOString() });
			s.finishEvolution(s.beginEvolution('user:u2:0')!, [{ kind: 'preference', content: RULE }], 'model');
		});
		assert.equal(await line(), f.rule, 'fixed for the session');
		f.newSession('s-next');
		assert.equal(await line(), today);
	} finally { await f.close(); }
});

/** Puts the check habit out on probe from `day`, as a settlement would have. */
function outOnProbe(f: Awaited<ReturnType<typeof load>>, day: string) {
	const db = openDatabase(join(f.project, 'state', 'memory.sqlite'));
	try {
		const state = JSON.parse((db.prepare("SELECT value FROM metadata WHERE key='profile_state'").get() as { value: string }).value);
		state.clocks.local[f.project].probing = { [f.habit]: day };
		db.prepare("UPDATE metadata SET value=? WHERE key='profile_state'").run(JSON.stringify(state));
	} finally { db.close(); }
}

test('a habit out on probe is left out of the block; said again in a session of the person\'s own, it is back from the next session (T8)', async () => {
	const f = await load({ habits: true, resident: true });
	try {
		outOnProbe(f, ago(1).slice(0, 10));
		f.newSession('s-probe');
		assert.equal(await f.prompt('hello'), undefined, 'out on probe: not in the block');
		await f.run('profile');
		assert.match(f.notes.at(-1)!, /\n- \S+ \(inferred\) Run the full check .*; out on probe: not in the block until you say it again$/u);
		await f.compact('## Constraints & Preferences\n- Run the check before a PR (s1).');
		assert.equal(await f.store((s) => s.profileState().state.clocks.local?.[f.project]?.probing), undefined, 'the capture ended the probe');
		assert.equal(await f.prompt('hello again'), undefined, 'not back within the session');
		f.newSession('s-after');
		assert.match((await f.prompt('hello'))!, /Run the full check/u, 'said again after it went out: back');
	} finally { await f.close(); }
	// With the probe off, nothing is out on it: the line is back at once (T8 convention 10).
	for (const policy of [{ habits: true, resident: true, probeEvery: 0 }]) {
		const g = await load(policy);
		try {
			outOnProbe(g, ago(1).slice(0, 10));
			assert.match((await g.prompt('hello'))!, /Run the full check/u);
		} finally { await g.close(); }
	}
});

test('a probe setting out of range in dream.json is read as 4 and said in the run report and in status (T8 convention 7)', async () => {
	const f = await load({ habits: true, resident: true, probeEvery: 2 });
	try {
		await f.run('status');
		assert.match(f.notes.at(-1)!, /dream\.json: probeEvery must be 0 or 3 to 8; 4 is used\./u);
		(f.ctx as { model?: unknown }).model = { provider: 'fake', id: 'model' };
		await f.run('dream');
		assert.match(f.notes.at(-1)!, /failed: dream\.json: probeEvery must be 0 or 3 to 8; 4 is used/u);
	} finally { await f.close(); }
});

test('a host that takes the digest itself and not the block has none, so the dream marks no habit as in it and the probe counts nothing (F13)', async () => {
	for (const [placed, callbacks] of [[false, { onDigest: () => {} }], [true, {}], [true, { onDigest: () => {}, onResident: () => {} }]] as [boolean, Partial<MemoryEvolutionDependencies>][]) {
		const inputs: { habits?: { id: string; resident?: boolean }[] }[] = [];
		const model = grouping([CHECK]);
		const complete: CompleteMemory = async (c, system, input, ...rest) => {
			if (system === HABIT_PROMPT) inputs.push(JSON.parse(input));
			return model(c, system, input, ...rest);
		};
		const f = await load(undefined, { policy: { dream: { habits: true, resident: true } }, complete, ...callbacks });
		try {
			// Something new to read, and seven more data days: the dream asks the model and settles a version.
			await f.store((s) => { s.capture(said(f.project, 's4', 10, 'Run the check before a PR (s4).')); work(s, f.project, 30, 7); });
			(f.ctx as { model?: unknown }).model = { provider: 'fake', id: 'model' };
			await f.run('dream');
			assert.deepEqual(inputs.at(-1)?.habits?.map((h) => !!h.resident), [placed], placed ? 'in the block, marked' : 'no block: not marked as in it');
			const clock = await f.store((s) => s.profileState().state.clocks.local?.[f.project]);
			assert.equal(clock?.version, 2, 'fixture: a version settled');
			// With a block it starts counting here: the version before was settled with the block off (T8 convention 2).
			assert.deepEqual(clock?.streak, placed ? { [f.habit]: 0 } : undefined, placed ? 'counted' : 'no block: the probe counts nothing');
		} finally { await f.close(); }
	}
});

// U1 (design doc "NextTime-AI 的第二批嵌入需求"): a host that takes the digest itself gets the block through `onResident`.
const ON = { policy: { dream: { habits: true, resident: true } } };
/** What the host was given, in order: `digest` and `resident` hold every call's argument. */
function taking() {
	const digest: HostDigest[] = [], resident: HostResident[] = [], order: string[] = [];
	return { digest, resident, order, callbacks: { onDigest: (d: HostDigest) => { digest.push(d); order.push('digest'); }, onResident: (b: HostResident) => { resident.push(b); order.push('resident'); } } };
}

test('onResident: the host is given the block on every prompt, before the digest, and the system prompt is never changed', async () => {
	const host = taking();
	const f = await load(undefined, { ...ON, ...host.callbacks }, true);
	try {
		for (const text of ['Should I run the check before I open the pull request?', '', 'Which package manager for the installs?']) assert.equal(await f.prompt(text), undefined);
		assert.deepEqual(host.order, ['resident', 'digest', 'resident', 'digest', 'resident', 'digest'], 'an empty prompt too');
		const [first] = host.resident;
		const pnpm = await f.store((s) => s.readMemories().find((m) => m.profile?.basis === 'explicit')!.id);
		assert.equal(first!.text, `${RESIDENT_HEADER}${f.rule}\n${BLOCK_LINE}`, 'exactly what a standalone install puts in the system prompt');
		assert.deepEqual(first!.lines, [{ id: pnpm, line: f.rule, basis: 'explicit' }, { id: f.habit, line: BLOCK_LINE, basis: 'inferred' }]);
		assert.match(first!.hash!, /^[0-9a-f]{24}$/u);
		for (const [i, block] of host.resident.entries()) {
			assert.deepEqual([block.text, block.hash], [first!.text, first!.hash], 'the same on every prompt of the session');
			assert.equal(block.signal, host.digest[i]!.signal, 'one signal for both');
			assert.ok(!host.digest[i]!.ids.includes(f.habit) && !host.digest[i]!.ids.includes(pnpm) && !/Run the full check|always use pnpm/iu.test(host.digest[i]!.text ?? ''), 'the digest does not say a line again, nor the words it rests on');
		}
		assert.ok(await f.store((s) => s.traced('s-main')), 'written down for its session, as in a standalone install');
		await f.run('status');
		assert.match(f.notes.at(-1)!, /\nProfile: habits on; resident block on, handed to the host, probe every 4 versions\n/u);
		assert.match(f.notes.at(-1)!, /\nResident block this session: 2 line\(s\), \d+ bytes/u);
		f.newSession('s-next');
		await f.prompt('hello');
		assert.equal(host.resident.at(-1)!.hash, first!.hash, 'the same text has the same hash in another session');
		await f.run(`forget ${f.habit}`);
		await f.prompt('hello again');
		assert.equal(host.resident.at(-1)!.text, `${RESIDENT_HEADER}${f.rule}`, 'a line the person turned down is gone at the next prompt');
		assert.notEqual(host.resident.at(-1)!.hash, first!.hash);
	} finally { await f.close(); }
});

test('onResident alone: the digest stays in the system prompt, the block does not go there', async () => {
	const host = taking();
	const f = await load(undefined, { ...ON, onResident: host.callbacks.onResident });
	try {
		await f.store((s) => { s.capture({ id: 'user:p1:1', scope: f.project, kind: 'user', content: 'Database port is 5432.', createdAt: ago(2) }); s.finishEvolution(s.beginEvolution('user:p1:1')!, [{ kind: 'fact', content: 'Database port is 5432.' }], 'model'); });
		const out = await f.prompt('What is the database port?');
		assert.match(out!, /^Base\n\n# Pi Memory\n[\s\S]*5432/u);
		assert.ok(!out!.includes(BLOCK_LINE));
		assert.equal(host.resident[0]!.text, `${RESIDENT_HEADER}${BLOCK_LINE}`);
		assert.equal(await f.prompt(''), undefined);
		assert.equal(host.resident.length, 2);
	} finally { await f.close(); }
});

test('onResident with the block off: called all the same, with nothing to place', async () => {
	for (const dream of [{ habits: true }, { habits: false, resident: true }]) {
		const host = taking();
		const f = await load(undefined, { policy: { dream }, ...host.callbacks });
		try {
			await f.prompt('hello');
			assert.deepEqual([host.resident[0]!.text, host.resident[0]!.hash, host.resident[0]!.lines], [undefined, undefined, []], JSON.stringify(dream));
		} finally { await f.close(); }
	}
});

test('onResident: the filter is asked about each line on every prompt; a line out on probe is not handed over until the person says it again', async () => {
	let hide = false;
	const host = taking();
	const f = await load(undefined, { ...ON, ...host.callbacks, filter: (m) => !(hide && m.id === f.habit) }, true);
	const lines = () => host.resident.at(-1)!.lines.map((l) => l.line);
	try {
		await f.prompt('hello');
		assert.equal(lines().length, 2);
		hide = true;
		await f.prompt('hello again');
		assert.deepEqual(lines(), [f.rule]);
		hide = false;
		await f.prompt('and again');
		assert.equal(lines().length, 2);
		outOnProbe(f, ago(1).slice(0, 10));
		await f.prompt('same session');
		assert.equal(lines().length, 2, 'fixed for the session');
		f.newSession('s-probe');
		await f.prompt('hello');
		assert.deepEqual(lines(), [f.rule], 'out from the next session on');
		await f.compact('## Constraints & Preferences\n- Run the check before a PR (s1).');
		f.newSession('s-after');
		await f.prompt('hello');
		assert.equal(lines().length, 2, 'said again: back');
	} finally { await f.close(); }
});

test('onResident and onDigest are awaited together: one that never settles costs one wait, aborts the signal and is counted; an error costs nothing', async () => {
	const seen: HostResident[] = [], digests: HostDigest[] = [];
	const f = await load(undefined, { ...ON, onDigestTimeoutMs: 300, onResident: (b) => { seen.push(b); return new Promise(() => {}); }, onDigest: (d) => { digests.push(d); return digests.length > 1 ? new Promise(() => {}) : undefined; } });
	try {
		await f.prompt('hello');
		assert.ok(seen[0]!.signal.aborted, 'too late to place');
		assert.equal(digests.length, 1, 'the digest does not wait for the block');
		const started = Date.now();
		await f.prompt('hello again');
		assert.ok(Date.now() - started < 580, 'both hang: one wait, not two');
		await f.run('status');
		assert.match(f.notes.at(-1)!, /\nHost resident callback: did not finish within 0\.3s on 2 prompt\(s\)/u);
		assert.match(f.notes.at(-1)!, /\nHost digest callback: did not finish within 0\.3s on 1 prompt\(s\)/u);
	} finally { await f.close(); }
	const host = taking();
	const g = await load(undefined, { ...ON, ...host.callbacks, onResident: async () => { throw new Error('host bug'); } });
	try {
		assert.equal(await g.prompt('hello'), undefined);
		assert.equal(host.digest.length, 1);
		assert.equal(host.digest[0]!.signal.aborted, false);
		await g.run('status');
		assert.match(g.notes.at(-1)!, /\nHost resident callback: failed on 1 prompt\(s\)/u);
		assert.doesNotMatch(g.notes.at(-1)!, /Host digest callback/u);
	} finally { await g.close(); }
});

test('onResident: a block that cannot be read is handed over as none, never as the last one; so is a prompt whose recall failed', async () => {
	const host = taking();
	const f = await load(undefined, { ...ON, onResident: host.callbacks.onResident });
	const { changedByPersonSince, snapshot, readMemories } = MemoryStore.prototype;
	try {
		await f.prompt('hello');
		assert.ok(host.resident[0]!.text);
		MemoryStore.prototype.changedByPersonSince = () => { throw new Error('database is locked'); };
		await f.prompt('hello again');
		assert.equal(host.resident[1]!.text, undefined);
		MemoryStore.prototype.changedByPersonSince = changedByPersonSince;
		await f.run('status');
		assert.match(f.notes.at(-1)!, /\nResident block: could not be read on 1 prompt\(s\); the host was given none for those/u);
		MemoryStore.prototype.readMemories = () => { throw new Error('database is locked'); };
		assert.equal(await f.prompt('What is the database port?'), undefined, 'recall failed: no digest');
		assert.equal(host.resident.length, 3, 'the host still hears about the prompt');
		assert.ok(host.resident[2]!.text);
	} finally { Object.assign(MemoryStore.prototype, { changedByPersonSince, snapshot, readMemories }); await f.close(); }
});

test('a block that cannot be read later in the session is counted for a host that takes it, and for nobody else', async () => {
	const { changedByPersonSince } = MemoryStore.prototype;
	for (const [options, counts] of [[{ ...ON, onResident: () => {} }, { blockUnread: 1 }], [ON, {}]] as const) {
		const f = await load(undefined, options);
		try {
			await f.prompt('hello');
			MemoryStore.prototype.changedByPersonSince = () => { throw new Error('database is locked'); };
			await f.prompt('hello again');
			MemoryStore.prototype.changedByPersonSince = changedByPersonSince;
			await f.hook('agent_settled', {});
			const { host } = await f.store((s) => s.health());
			assert.deepEqual(Object.fromEntries(Object.entries(host.counts).map(([what, { n }]) => [what, n])), counts);
		} finally { MemoryStore.prototype.changedByPersonSince = changedByPersonSince; await f.close(); }
	}
});

test('a host that joins the block to the person\'s message does not make its lines the person\'s words: no session is added to the habit', async () => {
	const sentence = 'run the full check before opening a pull request';
	for (const [name, message, counted] of [
		['the block in front', (block: string) => `${block}\n\nFix the login page.`, false],
		['the block behind, no line between', (block: string) => `Fix the login page.${block}`, false],
		['control: the person says it', () => `Fix the login page, and ${sentence}.`, true],
	] as [string, (block: string) => string, boolean][]) {
		const host = taking(), dreams = grouping([CHECK]);
		const complete: CompleteMemory = async (c, system, input, ...rest) => {
			const source = [HABIT_PROMPT, ENTRY_PROMPT].includes(system) ? undefined : (JSON.parse(input) as { source?: { kind: string; content: string } }).source;
			if (!source) return dreams(c, system, input, ...rest);
			return { model: 'fake/model', text: JSON.stringify({ memories: source.kind === 'summary' ? [{ kind: 'preference', content: 'Run the full check before opening a pull request, always.', quote: sentence }] : [] }) };
		};
		const f = await load(undefined, { ...ON, ...host.callbacks, complete });
		try {
			(f.ctx as { model?: unknown }).model = { provider: 'fake', id: 'model' };
			const before = await f.store((s) => s.memory(f.habit)!.habit!.sessions);
			f.newSession('s-joined');
			await f.prompt('hello');
			const content = message(host.resident[0]!.text!);
			const user = { role: 'user', content, timestamp: Date.now() };
			branchOf(f.ctx, [{ type: 'message', id: 'm1', message: user }]);
			await f.prompt(content);
			assert.equal(host.digest.at(-1)!.prompt.includes('Pi Memory'), false, `${name}: recall does not read the block either`);
			await f.hook('agent_end', { messages: [user] });
			await f.hook('agent_settled', {});
			await f.compact(`## Constraints & Preferences\n- ${sentence}`);
			await f.run('evolve');
			await f.store((s) => {
				assert.ok(s.readMemories().some((m) => m.evidence?.sourceId.includes('s-joined') && m.content.endsWith(', always.')), 'fixture: the summary was learned from');
				work(s, f.project, 30, 7);
			});
			await f.run('dream');
			assert.equal(await f.store((s) => s.memory(f.habit)!.habit!.sessions), before + (counted ? 1 : 0), name);
			assert.equal(await f.store((s) => (s as unknown as { db: { prepare(q: string): { all(): unknown[] } } }).db.prepare("SELECT id FROM sources WHERE id LIKE 'user:s-joined:%'").all().length), 0, 'the block\'s lines are no statement of theirs');
		} finally { await f.close(); }
	}
});

test('onResident: a line handed over counts as shown to the agent, with the person\'s words it rests on, whoever places it', async () => {
	for (const callbacks of [{ onResident: () => {} }, { onResident: () => {}, onDigest: () => {} }]) {
		const f = await load(undefined, { ...ON, ...callbacks }, true);
		try {
			f.newSession('s-echo');
			await f.prompt('');
			await f.compact(`## Constraints & Preferences\n- ${RULE}`);
			const seen = await f.store((s) => (s.readMemories().find((m) => m.content === RULE)!.seen ?? []).map(([session]) => session));
			assert.ok(!seen.includes('s-echo'), 'the repeat is the agent\'s echo');
		} finally { await f.close(); }
	}
});

test('onResident: the block is taken out of a message before the host\'s normalizePrompt reads it, so a marker at the front of the person\'s part is still at the front', async () => {
	const host = taking(), read: string[] = [];
	const f = await load(undefined, { ...ON, ...host.callbacks, normalizePrompt: (t) => { read.push(t); return t.replace(/^\[route:\w+\] /u, ''); } });
	try {
		await f.prompt('hello');
		await f.prompt(`${host.resident[0]!.text!}\n\n[route:fast] Fix the login page.`);
		assert.equal(host.digest.at(-1)!.prompt, 'Fix the login page.');
		assert.deepEqual(read.filter((t) => t.includes('habits')), [], 'the host\'s function never sees the block');
	} finally { await f.close(); }
});

test('createMemoryEvolution refuses an onResident that is not a function', () => {
	assert.throws(() => createMemoryEvolution({ onResident: true as never }), /onResident must be a function/u);
});

test('when the probe check fails at a session\'s first prompt, the block is fixed all the same, from the probe as stored (F14)', async () => {
	const f = await load({ habits: true, resident: true }, {}, true);
	const endProbe = MemoryStore.prototype.endProbe;
	try {
		outOnProbe(f, ago(1).slice(0, 10));
		// Said again today, after it went out: the check at the next session's start puts it back.
		await f.store((s) => s.capture(said(f.project, 's9', 0, 'Run the check before a PR (s1).')));
		MemoryStore.prototype.endProbe = function () { MemoryStore.prototype.endProbe = endProbe; throw new Error('probe check failed'); };
		f.newSession('s-fail');
		const first = (await f.prompt('hello'))!;
		assert.equal(MemoryStore.prototype.endProbe, endProbe, 'fixture: the check was tried and failed');
		assert.ok(f.notes.some((n) => /Memory operation failed/u.test(n)), 'the failure is reported');
		assert.ok(first.includes(f.rule) && !first.includes('Run the full check'), 'the block as the probe is stored: the stated line, not the one out on probe');
		assert.equal(await f.prompt('hello again'), first, 'not put together again on the next prompt: no line is added within the session');
		f.newSession('s-next');
		assert.match((await f.prompt('hello'))!, /Run the full check/u, 'the next session checks again and has it back');
	} finally { MemoryStore.prototype.endProbe = endProbe; await f.close(); }
});

// F17 (design doc "F17 实现约定" 1, 5, 7): the block is written down for its session before it is shown, and a
// summary of that session keeps the person's own turns until it is learned from.
const branchOf = (ctx: ExtensionContext, entries: object[] | undefined) => {
	(ctx.sessionManager as unknown as { getBranch?: () => object[] }).getBranch = entries ? () => entries : undefined;
};
test('F17: the block is written down for its session before it is shown; one that cannot be written is not shown', async () => {
	const f = await load({ habits: true, resident: true });
	try {
		assert.ok((await f.prompt('hello'))!.includes(BLOCK_LINE));
		await f.store((s) => {
			assert.ok(s.traced('s-main'));
			const lines = s.residentShown().get('s-main')!;
			assert.ok(lines.has(f.habit), 'the habit record');
			assert.ok([...lines].some((l) => l !== f.habit && s.memory(f.habit)!.habit!.key === l), 'and its pattern key');
			(s as unknown as { db: { exec(q: string): void } }).db.exec("CREATE TRIGGER no_trace BEFORE INSERT ON resident_shown BEGIN SELECT RAISE(ABORT, 'disk full'); END;");
		});
		f.newSession('s-fail');
		const out = await f.prompt('hello');
		assert.ok(!out?.includes(RESIDENT_HEADER.split('\n')[0]!), 'not traced, not shown');
		assert.equal(await f.prompt('and again'), out, 'and not put together again later in the session (F14)');
		await f.store((s) => assert.equal(s.traced('s-fail'), false));
	} finally { await f.close(); }
});

test('F17: a host that cannot give the session\'s own turns gets no block, and /memory status says why', async () => {
	const f = await load({ habits: true, resident: true });
	try {
		branchOf(f.ctx, undefined);
		const out = await f.prompt('hello');
		assert.ok(!out?.includes(RESIDENT_HEADER.split('\n')[0]!));
		await f.run('status');
		assert.match(f.notes.join('\n'), /resident block off \(the host does not give the session's own turns/u);
		await f.store((s) => assert.equal(s.traced('s-main'), false));
	} finally { await f.close(); }
});

test('F17: a compaction in a session that showed the block keeps what the person typed, not what another extension sent or a command', async () => {
	const f = await load({ habits: true, resident: true });
	try {
		await f.hook('input', { type: 'input', text: 'Summarize the open review threads for me.', source: 'extension' });
		await f.hook('input', { type: 'input', text: 'Please always run the check before a PR.', source: 'interactive' });
		const now = Date.now();
		branchOf(f.ctx, [
			{ type: 'message', id: 'm1', message: { role: 'user', content: 'Please always run the check before a PR.', timestamp: now } },
			{ type: 'message', id: 'm2', message: { role: 'user', content: 'Summarize the open review threads for me.', timestamp: now + 10 } },
			{ type: 'message', id: 'm3', message: { role: 'assistant', content: [{ type: 'text', text: 'I will run the check before the PR.' }], timestamp: now + 20 } },
			{ type: 'message', id: 'm4', message: { role: 'user', content: '/memory status', timestamp: now + 30 } },
		]);
		await f.prompt('Please always run the check before a PR.');
		await f.compact('## Constraints & Preferences\n- Run the check before a PR.');
		await f.store((s) => {
			const row = (s as unknown as { db: { prepare(q: string): { get(): Record<string, unknown> } } }).db
				.prepare("SELECT data FROM sources WHERE id LIKE 'compact:s-main:%'").get();
			assert.deepEqual(JSON.parse(String(row.data)).turns, ['Please always run the check before a PR.']);
		});
	} finally { await f.close(); }
});

// U4 (design doc, same section): the memory is erased beside a session that has the block (`MemoryAdmin.erase`).
test('erased: the block is empty from the next prompt on and is not put together again, in the system prompt or at the host', async () => {
	for (const placed of [true, false]) {
		const host = taking(), f = await load({ habits: true, resident: true }, placed ? { ...ON, ...host.callbacks } : {});
		try {
			const line = async (text: string) => { const out = await f.prompt(text); return placed ? host.resident.at(-1)!.text : out; };
			assert.match((await line('How do I open a pull request?'))!, /Run the full check/u, 'fixture');
			const admin = openMemoryAdmin({ stateDir: join(f.project, 'state') });
			try { admin.erase(); } finally { admin.close(); }
			// The same habit, made anew before the session's next prompt. Its fixture is dated weeks back, so the erase is dated further back.
			const db = openDatabase(join(f.project, 'state', 'memory.sqlite'));
			try { db.exec("UPDATE metadata SET value=json_set(value,'$.at',1) WHERE key='erased'"); } finally { db.close(); }
			await f.store(async (s) => {
				work(s, f.project, 96, 7);
				for (const [session, d] of [['s1', 50], ['s2', 42], ['s3', 35]] as const) s.capture(said(f.project, session, d, `Run the check before a PR (${session}).`));
				await earlier(36, () => dreamWith(s, [CHECK]));
				assert.ok(s.readMemories().some((m) => m.habit && m.profile), 'fixture: in the profile again');
			});
			assert.equal(await line('hello'), undefined);
			if (placed) assert.deepEqual([host.resident.at(-1)!.lines, host.digest.at(-1)!.text], [[], undefined]);
			await f.run('status');
			assert.match(f.notes.at(-1)!, /\nResident block this session: 0 line\(s\)/u);
			assert.equal(await line('hello again'), undefined, 'fixed for the session, empty');
			f.newSession('s-next');
			assert.match((await line('hello'))!, /Run the full check/u, 'a session begun since has the new one');
		} finally { await f.close(); }
	}
});
