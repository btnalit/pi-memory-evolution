import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { MemoryStore, type DurableMemory, type Source } from './memory-store.ts';
import { DEFAULT_DREAM_POLICY } from './dream-policy.ts';

// These tests say what they need of the policy, whatever its defaults are.
const HABITS = { ...DEFAULT_DREAM_POLICY, habits: true };
import { runDream, summarize } from './dream.ts';
import { ENTRY_PROMPT } from './entry.ts';
import { earlier } from '../../scripts/eval-profile/earlier.ts';
import { passEntries } from '../../scripts/eval-profile/passed.ts';
import { emptyHabitState, HABIT_PROMPT, habitId, parseHabitState } from './patterns.ts';
import { awaiting, member, planProfile, PROBE_WHY } from './profile.ts';
import { residentRows } from './resident.ts';
import { dayBook } from './data-days.ts';
import { openDatabase } from './sqlite.ts';
import { retrieveMemories } from './retriever.ts';
import type { CompleteMemory } from '../adapter/pi-api.ts';

// End to end: records filed from session summaries, one dreaming run's habit call (a fake model that
// groups by a keyword), the host's count, and the habit record that results.
const host = { model: { provider: 'fake', id: 'model' } } as unknown as ExtensionContext;
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const said = (session: string, daysAgo: number, line: string, extra: Partial<Source> = {}): Source =>
	({ id: `compact:${session}:${daysAgo}`, scope: '/p', kind: 'summary', content: `## Constraints & Preferences\n- ${line}`, createdAt: ago(daysAgo), ...extra });
function using(fn: (s: MemoryStore) => Promise<void>) {
	return async () => {
		const dir = mkdtempSync(join(tmpdir(), 'pme-habits-'));
		const s = new MemoryStore(dir);
		try { await fn(s); } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
	};
}
type Group = { statement: string; match: RegExp; same?: string; replaces?: string; category?: string; lasting?: boolean };
/** A model that groups the records it is shown by keyword, and says which earlier habit each group is. */
function grouping(groups: Group[], assistant: RegExp = /^$/u): CompleteMemory & { inputs: { habits?: { id: string; statement: string }[]; records: { id: string; content: string }[] }[] } {
	const inputs: { habits?: { id: string; statement: string }[]; records: { id: string; content: string }[] }[] = [];
	const complete: CompleteMemory = async (_ctx, system, input) => {
		if (system === ENTRY_PROMPT) return { model: 'fake/model', text: passEntries(input, groups.map((g) => g.match)) };
		if (system !== HABIT_PROMPT) return { model: 'fake/model', text: JSON.stringify({ operations: [] }) };
		const sent = JSON.parse(input) as (typeof inputs)[number];
		inputs.push(sent);
		const patterns = groups.map((g) => {
			const cites = sent.records.filter((r) => g.match.test(r.content)).map((r) => r.id);
			const same = g.same && sent.habits?.find((h) => h.statement === g.same)?.id;
			const replaces = g.replaces && (sent.habits?.find((h) => h.statement === g.replaces)?.id ?? g.replaces);
			return { statement: g.statement, same: same ?? null, cites, assistantSaid: sent.records.filter((r) => cites.includes(r.id) && assistant.test(r.content)).map((r) => r.id), replaces: replaces ?? null, category: g.category ?? 'process', ...(g.lasting === undefined ? {} : { lasting: g.lasting }) };
		}).filter((p) => p.cites.length);
		return { model: 'fake/model', text: JSON.stringify({ patterns, single: [] }) };
	};
	return Object.assign(complete, { inputs });
}
/** The same, whose entry check finds no words that make a rule of anything. */
const noRule = <T extends CompleteMemory>(complete: T): T => Object.assign(async (...[ctx, system, input, ...rest]: Parameters<CompleteMemory>) => {
	const reply = await complete(ctx, system, input, ...rest);
	return system !== ENTRY_PROMPT ? reply : { ...reply, text: JSON.stringify({ candidates: (JSON.parse(reply.text) as { candidates: object[] }).candidates.map((c) => ({ ...c, says: null })) }) };
}, complete);
const habits = (s: MemoryStore) => s.readMemories().filter((m) => m.habit);
const live = (m: DurableMemory) => m.status === 'provisional' || m.status === 'confirmed';
const CHECK: Group = { statement: 'Run the full check before opening a pull request', match: /check|test suite/iu };
const NOISE: Group = { statement: 'Use the staging bucket for this migration', match: /staging bucket/iu };
/** Days of work in `scope`: a session with a source on each of these days ago, saying no rule. */
function work(s: MemoryStore, days: number[], scope = '/p') {
	for (const d of days) s.capture({ id: `user:w${scope.replace(/\W/gu, '')}${d}:x`, scope, kind: 'user', content: 'go on', createdAt: ago(d) });
}
/** `n` days counting down from `from` days ago. */
const days = (from: number, n: number) => Array.from({ length: n }, (_, i) => from - i);
/** Seven days of work long before anything else: the clocks settle their first version at the first run
 * (a habit joins the profile only when its clock settles a version, every 7 data days). */
const settled = (s: MemoryStore, scope = '/p') => work(s, days(96, 7), scope);

test('a habit said in four sessions over three weeks is written once, as a preference the digest can find; one call', using(async (s) => {
	settled(s);
	s.capture(said('s1', 25, 'Always run npm run check before opening a pull request.'));
	s.capture(said('s2', 18, 'Run the whole test suite before any PR goes up.'));
	s.capture(said('s3', 11, 'Before a pull request, the full check has to pass locally.'));
	s.capture(said('s4', 4, 'Never open a PR without running the check first.'));
	s.capture(said('s4', 4, 'Use the staging bucket for this migration only.', { id: 'compact:s4:noise' }));
	const complete = grouping([CHECK, NOISE]);
	const report = await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	assert.equal(complete.inputs.length, 1, 'at most one habit call a run');
	assert.equal(complete.inputs[0]!.records.length, 5, 'the first run reads every record: the backfill');
	const [habit, ...more] = habits(s);
	assert.equal(more.length, 0, 'the one-session rule stays a pattern, not a habit');
	assert.equal(habit!.id, habitId('local', parseHabitState(s.habitState())!.patterns.find((p) => p.statement === CHECK.statement)!.key));
	assert.equal(habit!.kind, 'preference'); assert.equal(habit!.content, CHECK.statement);
	assert.equal(habit!.habit!.sessions, 4); assert.equal(habit!.habit!.days, 21);
	assert.deepEqual(report.habits, { read: 5, patterns: 2, added: 1, updated: 0, retired: 0, versions: 2, checked: 1 }, 'everywhere and /p each settle a version');
	assert.deepEqual(habit!.profile, { basis: 'inferred', applies: '/p', version: 1, since: habit!.createdAt }, 'a member of the profile, in /p');
	const found = retrieveMemories(s.readMemories(), 'what do I do before opening a pull request', 5).selected.map((m) => m.id);
	assert.ok(found.includes(habit!.id), 'reaches the agent the way every record does');
	// A run with nothing new to read makes no call and changes nothing.
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	assert.equal(complete.inputs.length, 1);
	assert.equal(habits(s)[0]!.revision, habit!.revision);
}));

test('later runs read only what changed, beside the habits found so far, and the count follows at the next version', using(async (s) => {
	settled(s);
	for (const [session, days] of [['s1', 30], ['s2', 22], ['s3', 15]] as const) s.capture(said(session, days, `Run the check before a PR (${session}).`));
	const complete = grouping([{ ...CHECK, same: CHECK.statement }]);
	await earlier(16, () => runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete }));
	assert.equal(habits(s)[0]!.habit!.sessions, 3);
	s.capture(said('s4', 6, 'Run the test suite before opening the pull request, always.'));
	s.capture(said('s5', 2, 'Unrelated: the staging bucket is read-only on Fridays.'));
	work(s, days(14, 5));
	await runDream(s, host, AbortSignal.timeout(5000), { policy: { ...HABITS, resident: true }, manual: true, complete });
	const second = complete.inputs[1]!;
	assert.deepEqual(second.records.map((r) => r.content).sort(), ['Run the test suite before opening the pull request, always.', 'Unrelated: the staging bucket is read-only on Fridays.']);
	assert.deepEqual(second.habits, [{ id: 'h1', statement: CHECK.statement, resident: true }], 'a habit in the resident block now is marked as one the assistant is shown (T5 convention 11)');
	assert.equal(habits(s).length, 1, 'the same habit, not a second one');
	assert.equal(habits(s)[0]!.habit!.sessions, 4);
	// The incremental state equals a full rebuild: a store that never had a run reads all of it at once.
	const full = parseHabitState(s.habitState())!.patterns.map((p) => [p.statement, [...p.cites].sort()]);
	const dir = mkdtempSync(join(tmpdir(), 'pme-habits-'));
	const fresh = new MemoryStore(dir);
	try {
		settled(fresh);
		for (const m of s.readMemories().filter((r) => !r.habit)) fresh.capture(said(m.sourceEntryId.split(':')[1]!, Math.round((Date.now() - Date.parse(m.createdAt)) / 86_400_000), m.content));
		await runDream(fresh, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete: grouping([CHECK]) });
		const rebuilt = parseHabitState(fresh.habitState())!.patterns.map((p) => [p.statement, p.cites.map((id) => fresh.readMemories().find((m) => m.id === id)!.content).sort()]);
		assert.deepEqual(rebuilt, full.map(([statement, cites]) => [statement, (cites as string[]).map((id) => s.readMemories().find((m) => m.id === id)!.content).sort()]));
		assert.equal(habits(fresh)[0]!.habit!.sessions, 4);
	} finally { fresh.close(); rmSync(dir, { recursive: true, force: true }); }
}));

test('a newer routine retires the one it replaces at once, and a forgotten or undone habit is never written again', using(async (s) => {
	const YARN: Group = { statement: 'Use yarn for installs', match: /yarn/iu };
	settled(s);
	for (const [session, days] of [['s1', 50], ['s2', 42], ['s3', 35]] as const) s.capture(said(session, days, `Install dependencies with yarn (${session}).`));
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete: grouping([YARN]) });
	const old = habits(s)[0]!;
	assert.equal(old.content, YARN.statement);
	for (const [session, days] of [['s4', 20], ['s5', 12], ['s6', 5]] as const) s.capture(said(session, days, `Install dependencies with pnpm now (${session}).`));
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true,
		complete: grouping([{ statement: 'Use pnpm for installs', match: /pnpm/iu, replaces: YARN.statement }]) });
	const now = new Map(s.readMemories().map((m) => [m.id, m]));
	const pnpm = habits(s).find((m) => m.content === 'Use pnpm for installs' && live(m))!;
	assert.ok(pnpm, 'the new routine passes on its own records');
	assert.equal(now.get(old.id)!.status, 'forgotten', 'the old one goes at once, though its records are still there');
	assert.equal(now.get(old.id)!.supersededBy, pnpm.id);
	const swap = s.history().find((e) => e.kind === 'profile_change')!;
	assert.deepEqual(swap.profile, { owner: 'local', applies: '/p', version: 1, added: [pnpm.id], removed: [old.id], moved: [], replaced: [old.id] },
		'one event, between versions: the new routine in, the old one out');
	// The person forgets the new habit: it stays gone, however often it is said.
	s.act(pnpm.id, 'forget');
	s.capture(said('s7', 1, 'Install dependencies with pnpm, as always.'));
	const complete = grouping([{ statement: 'Use pnpm for installs', match: /pnpm/iu, same: 'Use pnpm for installs' }]);
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	assert.equal(complete.inputs.length, 1, 'its records are still read, so they join it');
	assert.equal(habits(s).filter(live).length, 0);
}));

test('undoing the run that wrote a habit dismisses it; sessions nobody typed in and assistant echoes never count', using(async (s) => {
	settled(s);
	for (const [session, days] of [['s1', 30], ['s2', 22], ['s3', 15]] as const) s.capture(said(session, days, `Run the check before a PR (${session}).`));
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete: grouping([CHECK]) });
	assert.equal(habits(s).filter(live).length, 1);
	const undone = s.undoDreamRun();
	assert.ok(undone.undone >= 1);
	s.capture(said('s4', 3, 'Run the check before a PR (s4).'));
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete: grouping([{ ...CHECK, same: CHECK.statement }]) });
	assert.equal(habits(s).filter(live).length, 0, 'the person undid it');

	const dir = mkdtempSync(join(tmpdir(), 'pme-habits-'));
	const t = new MemoryStore(dir);
	try {
		settled(t);
		// Three sessions, but one only a program ran, and one record is the assistant repeating the rule.
		t.capture(said('s1', 30, 'Run the check before a PR.'));
		t.capture(said('bot', 22, 'Run the check before a PR, per the brief.', { automated: true }));
		t.capture(said('s3', 15, 'The assistant reminded me: run the check before a PR.'));
		t.capture(said('s4', 8, 'Check before every pull request, no exceptions.'));
		const complete = grouping([CHECK], /assistant reminded/u);
		await runDream(t, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
		assert.equal(complete.inputs[0]!.records.length, 3, 'a record only a program ever said is not read at all');
		assert.equal(habits(t).length, 0, 'two sessions of the person\'s own are not a habit');
	} finally { t.close(); rmSync(dir, { recursive: true, force: true }); }
}));

test('with habits off nothing is read or added, but a habit that no longer passes is still retired at the next version', using(async (s) => {
	settled(s);
	for (const [session, days] of [['s1', 30], ['s2', 22], ['s3', 15]] as const) s.capture(said(session, days, `Run the check before a PR (${session}).`));
	const off = grouping([CHECK]);
	await runDream(s, host, AbortSignal.timeout(5000), { policy: { ...HABITS, habits: false }, manual: true, complete: off });
	assert.equal(off.inputs.length, 0); assert.equal(habits(s).length, 0);
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete: grouping([CHECK]) });
	const habit = habits(s)[0]!;
	// Its records are forgotten, and habits are then turned off: the count no longer passes, so it goes.
	for (const m of s.readMemories().filter((r) => !r.habit && live(r))) s.act(m.id, 'forget');
	await runDream(s, host, AbortSignal.timeout(5000), { policy: { ...HABITS, habits: false }, manual: true, complete: off });
	assert.equal(s.readMemories().find((m) => m.id === habit.id)!.status, 'provisional', 'the profile stands still between versions');
	work(s, days(14, 7));
	await runDream(s, host, AbortSignal.timeout(5000), { policy: { ...HABITS, habits: false }, manual: true, complete: off });
	assert.equal(off.inputs.length, 0);
	assert.equal(s.readMemories().find((m) => m.id === habit.id)!.status, 'forgotten');
}));

test('an owner with hundreds of patterns: the call lists the newest and every dismissed one, so none starts over', using(async (s) => {
	for (let i = 0; i < 300; i++) s.capture(said(`s${i}`, 300 - i, `Rule number ${i}: keep the change small.`));
	const byContent = new Map(s.readMemories().map((m) => [m.content, m.id]));
	const state = emptyHabitState();
	for (let i = 0; i < 300; i++) {
		const id = [...byContent].find(([content]) => content.startsWith(`Rule number ${i}:`))?.[1];
		assert.ok(id, `record ${i} is filed`);
		state.patterns.push({ key: `k${i}`, owner: 'local', cites: [id], statement: `Pattern ${String(i).padStart(3, '0')} ${'x'.repeat(116)}`,
			...(i % 10 === 0 ? { state: 'dismissed' as const } : {}) });
	}
	s.setHabitState(state);
	const complete = grouping([]);
	await runDream(s, host, AbortSignal.timeout(20_000), { policy: HABITS, manual: true, complete });
	const listed = new Set((complete.inputs[0]?.habits ?? []).map((h) => Number(h.statement.slice(8, 11))));
	assert.ok(listed.size > 100 && listed.size < 300, `the list's budget still holds (${listed.size} listed)`);
	for (let i = 200; i < 300; i++) assert.ok(listed.has(i), `newest pattern ${i} is listed`);
	for (let i = 0; i < 300; i += 10) assert.ok(listed.has(i), `dismissed pattern ${i} is listed`);
}));

test('a host\'s members are read one at a time and never grouped together', using(async (s) => {
	for (const scope of ['tenant-a', 'tenant-b'])
		for (const [session, days] of [['1', 30], ['2', 22], ['3', 15]] as const)
			s.capture(said(`${scope}-s${session}`, days, `Run the check before a PR (${scope} ${session}).`, { id: `compact:${scope}-s${session}:${days}`, scope }));
	for (const scope of ['tenant-a', 'tenant-b']) settled(s, scope);
	const complete = grouping([CHECK]);
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	// tenant-b's clock settled a version with nothing in it; its habit, found next, joins at its next one.
	work(s, days(14, 7), 'tenant-b');
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	assert.equal(complete.inputs.length, 2);
	for (const input of complete.inputs) {
		const owners = new Set(input.records.map((r) => /tenant-(a|b)/u.exec(r.content)![1]));
		assert.equal(owners.size, 1, 'one member a call');
	}
	const written = habits(s);
	assert.deepEqual(written.map((m) => m.scope).sort(), ['tenant-a', 'tenant-b']);
	for (const m of written) assert.ok(m.habit!.cites.every((id) => s.readMemories().find((r) => r.id === id)!.scope === m.scope));
	for (const m of written) assert.equal(m.profile!.applies, 'global', 'a host member has no projects');
}));

/** A user turn in `session`, `days` ago, that learning filed as one preference in the person's words. */
function stated(s: MemoryStore, session: string, days: number, content: string): DurableMemory {
	const id = `user:${session}:${days}`;
	s.capture({ id, scope: '/p', kind: 'user', content: `${content} (said in ${session})`, createdAt: ago(days) });
	s.finishEvolution(s.beginEvolution(id)!, [{ kind: 'preference', content }], 'model');
	return s.readMemories().find((m) => m.content === content && live(m))!;
}

test('records the person said are not their words are no habit material: never read, never counted, back after an undo', using(async (s) => {
	// Four sessions over three weeks, filed as the person's words; two were a program's brief (#120).
	settled(s);
	const own = [stated(s, 's1', 45, 'Run the check before a PR, always.'), stated(s, 's3', 31, 'Run the full check before any PR.')];
	const brief = [stated(s, 'b2', 38, 'Run the check before a PR, per the brief.'), stated(s, 'b4', 24, 'Brief: run the check before every PR.')];
	assert.ok([...own, ...brief].every((m) => m.evidence?.basis === 'user_statement'), 'fixture: filed as the person\'s words');
	const { events } = s.notMine(brief.map((m) => m.id));
	const complete = noRule(grouping([{ ...CHECK, same: CHECK.statement }]));
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	assert.deepEqual(complete.inputs[0]!.records.map((r) => r.content).sort(), own.map((m) => m.content).sort(), 'disowned records are not read');
	assert.equal(habits(s).filter(live).length, 0, 'two sessions of the person\'s own are not a habit');

	// Undone: the brief is filed as theirs again, so it is read again and the habit passes on four sessions.
	s.undo(events[0]!);
	work(s, days(23, 7));
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	const [habit] = habits(s).filter(live);
	assert.ok(habit, 'four sessions, theirs again');
	assert.equal(habit.habit!.sessions, 4);

	// Disowned after the habit was written: the next version's count drops them and the habit expires.
	s.notMine(brief.map((m) => m.id));
	work(s, days(16, 7));
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	const after = s.readMemories().find((m) => m.id === habit.id)!;
	assert.equal(after.status, 'forgotten', 'a habit resting on what was not theirs does not stand');
	assert.ok(after.habit!.cites.every((id) => own.some((m) => m.id === id)), 'it counts only their own records');
	assert.equal(after.habit!.sessions, 2);
}));

test('a record the person disowned gains no session when another session repeats it word for word', using(async (s) => {
	const brief = stated(s, 'b1', 20, 'Run the check before a PR, per the brief.');
	s.notMine([brief.id]);
	s.capture(said('s2', 10, brief.content));
	const after = s.readMemories().find((m) => m.id === brief.id)!;
	assert.equal(after.seen, undefined, 'whoever repeats it, it is not theirs');
	assert.equal(after.reinforcedAt, undefined, 'and it is not refreshed');
	// Fixture check: the same repeat of a record of theirs does add the session.
	const own = stated(s, 'u1', 20, 'Run the full check before opening any PR.');
	s.capture(said('s3', 10, own.content));
	assert.equal(s.readMemories().find((m) => m.id === own.id)!.seen?.length, 2);
}));

test('sessions the person said are not theirs do not count: not read, not counted, not restated; taken back, they are read again', using(async (s) => {
	settled(s);
	for (const [session, days] of [['s1', 45], ['s2', 38], ['s3', 31], ['s4', 24]] as const) s.capture(said(session, days, `Run the check before a PR (${session}).`));
	assert.deepEqual(s.disownSessions(['s2', 's4', 'nope']), { changed: ['s2', 's4'], skipped: [['nope', 'unknown session']] });
	assert.deepEqual(s.disownSessions(['s2']).skipped, [['s2', 'already not yours']]);
	const complete = grouping([{ ...CHECK, same: CHECK.statement }]);
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	assert.deepEqual(complete.inputs[0]!.records.map((r) => r.content).sort(), ['Run the check before a PR (s1).', 'Run the check before a PR (s3).'], 'records said only in them are not read');
	assert.equal(habits(s).filter(live).length, 0, 'two sessions of their own');

	// A summary of a marked session repeating a record word for word adds nothing.
	const s1 = s.readMemories().find((m) => m.content === 'Run the check before a PR (s1).')!;
	s.capture(said('s4', 23, s1.content, { id: 'compact:s4:late' }));
	assert.equal(s.readMemories().find((m) => m.id === s1.id)!.seen, undefined);

	// Taken back: the next run reads everything again, so the records said only there join the pattern.
	assert.deepEqual(s.reownSessions(['s2', 's4', 's9']), { changed: ['s2', 's4'], skipped: [['s9', 'not marked not yours']] });
	work(s, days(22, 7));
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	assert.equal(complete.inputs[1]!.records.length, 4, 'everything is read again');
	const [habit] = habits(s).filter(live);
	assert.ok(habit, 'four sessions of their own');
	assert.equal(habit.habit!.sessions, 4);

	// Marked again after the habit was written: the next count leaves them out and it expires.
	s.disownSessions(['s2', 's3']);
	work(s, days(15, 7));
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	const after = s.readMemories().find((m) => m.id === habit.id)!;
	assert.equal(after.status, 'forgotten');
	assert.equal(after.habit!.sessions, 2);
	assert.equal(s.notOwnSessions().size, 2);
}));

test('a habit leaves at the first version past its exit line; other projects do not age a project habit', using(async (s) => {
	settled(s);
	for (const [session, days] of [['s1', 40], ['s2', 33], ['s3', 26]] as const) s.capture(said(session, days, `Run the check before a PR (${session}).`));
	const complete = grouping([{ ...CHECK, same: CHECK.statement }]);
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	assert.equal(habits(s).filter(live).length, 1);
	work(s, days(25, 20), '/q');
	let report = await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	assert.equal(report.habits.versions, 2, 'everywhere and /q settle; /p has not worked since');
	assert.equal(report.habits.retired, 0, 'twenty days in another project are not days of this one');
	work(s, days(25, 14));
	report = await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	assert.equal(report.habits.retired, 0, 'absent 14 data days: at its line, it stays');
	work(s, days(11, 7));
	report = await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	assert.equal(report.habits.retired, 1, 'past its line, it leaves at the next version');
	assert.equal(habits(s).filter(live).length, 0);
	const out = s.history().find((e) => e.kind === 'profile_version')!;
	assert.equal(out.profile!.applies, '/p'); assert.equal(out.profile!.version, 3); assert.equal(out.profile!.removed.length, 1);
}));

test('a version is one event per scope with the records before and after; a version with no change moves its clock and writes none', using(async (s) => {
	settled(s);
	for (const [session, days] of [['s1', 30], ['s2', 22], ['s3', 15]] as const) s.capture(said(session, days, `Run the check before a PR (${session}).`));
	const complete = grouping([{ ...CHECK, same: CHECK.statement }]);
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	const [habit] = habits(s);
	const event = s.history().find((e) => e.kind === 'profile_version')!;
	assert.deepEqual(event.profile, { owner: 'local', applies: '/p', version: 1, dataDays: [ago(96).slice(0, 10), ago(15).slice(0, 10)], added: [habit!.id], removed: [], moved: [] });
	assert.deepEqual(event.before, [null]); assert.equal(event.after[0]!.id, habit!.id);
	assert.match(event.reason, /^Dream [a-f0-9]{8} profile version 1 \(\/p/u);
	assert.equal(s.history().filter((e) => e.kind).length, 1, 'everywhere settled too, with nothing in it: no event');
	assert.deepEqual(s.profileState().state.clocks.local, { global: { version: 1, through: ago(15).slice(0, 10) }, '/p': { version: 1, through: ago(15).slice(0, 10) } }, 'with the probe on, nothing is counted yet: the member waits to be said again');
	// Seven more days and nothing changed: both clocks move on, and nothing is written.
	work(s, days(14, 7));
	const before = s.history().length;
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	assert.equal(s.history().length, before);
	assert.equal(s.profileState().state.clocks.local!['/p']!.version, 2);
	// Undoing the run that added it takes it out again, like any dreaming change.
	assert.equal(s.undoDreamRun(event.reason.slice(6, 14)).undone, 1);
	assert.equal(habits(s).filter(live).length, 0);
}));

test('the person turns a member down at once; taking that back brings it back with no event from dreaming', using(async (s) => {
	settled(s);
	for (const [session, days] of [['s1', 30], ['s2', 22], ['s3', 15]] as const) s.capture(said(session, days, `Run the check before a PR (${session}).`));
	const complete = grouping([{ ...CHECK, same: CHECK.statement }]);
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	const [habit] = habits(s);
	const forget = s.act(habit!.id, 'forget');
	let count = s.history().length;
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	assert.equal(s.history().length, count, 'the forget was the whole change');
	assert.equal(parseHabitState(s.habitState())!.patterns[0]!.state, 'dismissed');
	s.undo(forget);
	count = s.history().length;
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	assert.equal(s.history().length, count, 'no event of dreaming\'s own');
	assert.equal(parseHabitState(s.habitState())!.patterns[0]!.state, undefined);
	assert.ok(s.readMemories().find((m) => m.id === habit!.id)!.profile, 'still in the register');
	// A correction makes it the person's own statement, in their one event.
	const corrected = s.act(habit!.id, 'correct', 'Run the full check before every pull request, no exceptions.');
	const after = s.readMemories().find((m) => m.id === habit!.id)!;
	assert.equal(after.habit, undefined); assert.equal(after.profile, undefined);
	assert.equal(s.history()[0]!.id, corrected);
	count = s.history().length;
	work(s, days(14, 7));
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	assert.equal(s.history().length, count, 'dreaming only turns its pattern down');
	assert.equal(parseHabitState(s.habitState())!.patterns[0]!.state, 'dismissed');
	assert.equal(s.readMemories().find((m) => m.id === habit!.id)!.content, 'Run the full check before every pull request, no exceptions.');
}));

test('a version whose records changed meanwhile is not written at all, and its clock waits', using(async (s) => {
	settled(s);
	for (const [session, days] of [['s1', 30], ['s2', 22], ['s3', 15]] as const) s.capture(said(session, days, `Run the check before a PR (${session}).`));
	const complete = grouping([{ ...CHECK, same: CHECK.statement }]);
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	const [habit] = habits(s);
	s.capture(said('s4', 10, 'Run the check before a PR (s4).'));
	work(s, days(14, 7));
	// The plan the next run would make: version 2 of /p, recounting the habit.
	const state = parseHabitState(s.habitState())!;
	state.patterns[0]!.cites.push(s.readMemories().find((m) => m.content === 'Run the check before a PR (s4).')!.id);
	const notOwn = s.notOwnSessions(), memories = s.readMemories();
	const plans = planProfile(state, new Map(), { byId: new Map(memories.map((m) => [m.id, m])), notOwn, book: dayBook(s.sourceDays(), notOwn), now: Date.now(),
		runId: 'abcdef12', blocked: () => false, reverted: () => false, join: true, clocks: (o, a) => s.profileState().state.clocks[o]?.[a], entry: null });
	const version = plans.find((p) => p.header.applies === '/p')!;
	assert.equal(version.header.version, 2);
	// The person pins it before the plan is written: nothing of the version is written, and the clock waits.
	s.act(habit!.id, 'pin');
	const count = s.history().length;
	assert.equal(s.applyProfileChange(version, 'Dream abcdef12 test'), undefined);
	assert.equal(s.history().length, count);
	assert.equal(s.profileState().state.clocks.local!['/p']!.version, 1);
	// The next run plans again from the records as they are, and writes it.
	const report = await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	assert.equal(report.failures.length, 0);
	assert.equal(s.profileState().state.clocks.local!['/p']!.version, 2);
	assert.equal(s.readMemories().find((m) => m.id === habit!.id)!.habit!.sessions, 4);
	assert.equal(s.readMemories().find((m) => m.id === habit!.id)!.layer, 'pinned');
}));

test('a profile state that cannot be read: clocks go on from history, and the run says so', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-habits-'));
	const s = new MemoryStore(dir);
	try {
		settled(s);
		for (const [session, days] of [['s1', 30], ['s2', 22], ['s3', 15]] as const) s.capture(said(session, days, `Run the check before a PR (${session}).`));
		const complete = grouping([{ ...CHECK, same: CHECK.statement }]);
		await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
		const db = openDatabase(join(dir, 'memory.sqlite'));
		try { db.prepare("UPDATE metadata SET value='{not json' WHERE key='profile_state'").run(); } finally { db.close(); }
		assert.equal(s.profileState().lost, true);
		work(s, days(14, 7));
		s.capture(said('s4', 8, 'Run the check before a PR (s4).'));
		const report = await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
		assert.ok(report.failures.includes('profile: state unreadable, clocks recovered from history'));
		const event = s.history().find((e) => e.kind === 'profile_version')!;
		assert.equal(event.profile!.applies, '/p');
		assert.equal(event.profile!.version, 2, 'numbered after the newest version event, not from 1 again');
	} finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
});

const YARN: Group = { statement: 'Use yarn for installs', match: /yarn/iu };
const PNPM: Group = { statement: 'Use pnpm for installs', match: /pnpm/iu };

test('a replacement whose newer habit is already a member takes only the older one out, and the run goes on', using(async (s) => {
	settled(s);
	for (const [session, days] of [['s1', 50], ['s2', 42], ['s3', 35]] as const) s.capture(said(session, days, `Install dependencies with yarn (${session}).`));
	for (const [session, days] of [['s4', 49], ['s5', 41], ['s6', 34]] as const) s.capture(said(session, days, `Add packages with pnpm (${session}).`));
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete: grouping([YARN, PNPM]) });
	const [yarn, pnpm] = [YARN, PNPM].map((g) => habits(s).find((m) => m.content === g.statement && live(m))!);
	assert.ok(yarn && pnpm, 'fixture: both members');
	s.capture(said('s7', 3, 'Add packages with pnpm only, never the old tool again (s7).'));
	const report = await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true,
		complete: grouping([{ ...PNPM, same: PNPM.statement, replaces: YARN.statement }]) });
	assert.deepEqual(report.failures, []);
	const now = new Map(s.readMemories().map((m) => [m.id, m]));
	assert.equal(now.get(yarn.id)!.status, 'forgotten'); assert.equal(now.get(yarn.id)!.supersededBy, pnpm.id);
	assert.equal(now.get(pnpm.id)!.revision, pnpm.revision, 'the newer member is left as it is');
	const swap = s.history().find((e) => e.kind === 'profile_change')!;
	assert.deepEqual(swap.profile, { owner: 'local', applies: '/p', version: 1, added: [], removed: [yarn.id], moved: [], replaced: [yarn.id] });
	assert.deepEqual(swap.after.map((m) => m.id), [yarn.id]);
}));

test('a change that cannot be written is reported, and the other changes and the habit list are still saved', using(async (s) => {
	settled(s);
	for (const [session, days] of [['s1', 30], ['s2', 22], ['s3', 15]] as const) s.capture(said(session, days, `Run the check before a PR (${session}).`));
	const write = s.applyProfileChange.bind(s);
	let first = true;
	s.applyProfileChange = (plan, reason) => {
		if (first) { first = false; throw new Error('Invalid profile change: test'); }
		return write(plan, reason);
	};
	const report = await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete: grouping([CHECK]) });
	assert.deepEqual(report.failures, ['profile: version 1 of global not written (Invalid profile change: test)']);
	assert.equal(habits(s).filter(live).length, 1, '/p\'s version is written all the same');
	assert.equal(parseHabitState(s.habitState())!.patterns.length, 1, 'and the list is saved');
	assert.equal(s.profileState().state.clocks.local!.global, undefined, 'the clock that was not written waits');
}));

test('a habit record an older release made a decision is still read, and is no member until its next version', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-habits-'));
	const s = new MemoryStore(dir);
	try {
		settled(s);
		for (const [session, days] of [['s1', 30], ['s2', 22], ['s3', 15]] as const) s.capture(said(session, days, `Run the check before a PR (${session}).`));
		const complete = grouping([{ ...CHECK, same: CHECK.statement }]);
		await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
		const id = habits(s)[0]!.id;
		const db = openDatabase(join(dir, 'memory.sqlite'));
		try { db.prepare("UPDATE memories SET data=json_set(data,'$.kind','decision','$.revision',json_extract(data,'$.revision')+1) WHERE id=?").run(id); } finally { db.close(); }
		const edited = s.readMemories().find((m) => m.id === id)!;
		assert.deepEqual([edited.kind, edited.profile?.basis, member(edited)], ['decision', 'inferred', false], 'read as it is, and not a member');
		assert.ok(retrieveMemories(s.readMemories(), 'what do I do before opening a pull request', 5).selected.some((m) => m.id === id), 'recall goes on');
		work(s, days(14, 7));
		const report = await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
		assert.deepEqual(report.failures, []);
		const back = s.readMemories().find((m) => m.id === id)!;
		assert.deepEqual([back.kind, member(back)], ['preference', true]);
		assert.deepEqual(s.history().find((e) => e.kind === 'profile_version')!.profile!.added, [id]);
	} finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a habit list that cannot be read is rebuilt from the members: the same record stays, and the run says so', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-habits-'));
	const s = new MemoryStore(dir);
	try {
		settled(s);
		for (const [session, days] of [['s1', 30], ['s2', 22], ['s3', 15]] as const) s.capture(said(session, days, `Install dependencies with yarn (${session}).`));
		await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete: grouping([YARN]) });
		const [yarn] = habits(s);
		assert.ok(yarn && member(yarn));
		const db = openDatabase(join(dir, 'memory.sqlite'));
		try { db.prepare("UPDATE metadata SET value='{not json' WHERE key='dream_habits'").run(); } finally { db.close(); }
		work(s, days(14, 7));
		s.capture(said('s4', 8, 'Install dependencies with yarn (s4).'));
		s.capture(said('s5', 4, 'Install dependencies with yarn (s5).'));
		const report = await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete: grouping([{ ...YARN, same: YARN.statement }]) });
		assert.deepEqual(report.failures, ['habits: state unreadable, 1 pattern(s) rebuilt from the profile, the rest are found again']);
		const now = habits(s).filter(live);
		assert.deepEqual(now.map((m) => m.id), [yarn.id], 'the same record, not a new one');
		assert.equal(now[0]!.habit!.sessions, 5);
		const version = s.history().find((e) => e.kind === 'profile_version' && e.profile!.applies === '/p')!;
		assert.deepEqual([version.profile!.version, version.profile!.added, version.profile!.removed], [2, [], []]);
	} finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
});

// T5 end to end: what the person says outright, through the real capture, learning, dreaming and notmine.
const SAID_PNPM: Group = { statement: 'Use pnpm for installs', match: /pnpm/iu, same: 'Use pnpm for installs', category: 'tools', lasting: true };
test('said outright in one session, a lasting habit joins at the next dream; a one-off does not; taken back as theirs, the next dream archives it and turns it down', using(async (s) => {
	settled(s);
	// A first run with something to count settles the clocks (version 1); nothing is due for a while after.
	s.capture(said('s0', 95, 'Run the check before a PR.'));
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete: grouping([CHECK]) });
	// Said once, as a one-off: set aside, nothing joins.
	stated(s, 'u0', 6, 'Use pnpm for this one install only.');
	const once = await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete: noRule(grouping([{ ...SAID_PNPM, lasting: false }])) });
	assert.equal(once.setAside['habits: one-off'], 1);
	assert.equal(habits(s).length, 0);
	// Said as a lasting rule: in the profile after this one dream, as said outright.
	const rule = stated(s, 'u1', 3, 'Always use pnpm for installs.');
	const complete = grouping([SAID_PNPM]);
	const report = await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	const [habit] = habits(s).filter(live);
	assert.ok(habit && member(habit), 'joined at once, without three sessions over a week');
	assert.equal(habit.profile!.basis, 'explicit');
	assert.equal(habit.profile!.applies, '/p');
	assert.equal(habit.profile!.version, 1, 'at the version its clock is on');
	assert.ok(habit.habit!.cites.includes(rule.id), 'it rests on their own record');
	assert.equal(s.readMemories().find((m) => m.id === rule.id)!.profile, undefined, 'which stays as it was');
	assert.equal(report.habits.added, 1);
	assert.equal(report.habits.versions, 0, 'no version');
	// Taken back as theirs: the next dream takes it out in one change and turns the pattern down.
	s.notMine([rule.id]);
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	assert.equal(s.readMemories().find((m) => m.id === habit.id)!.status, 'forgotten');
	const pattern = parseHabitState(s.habitState())!.patterns.find((p) => habitId(p.owner, p.key) === habit.id)!;
	assert.equal(pattern.state, 'dismissed');
	assert.equal(pattern.dismissedOn, new Date().toISOString().slice(0, 10));
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	assert.equal(s.readMemories().find((m) => m.id === habit.id)!.status, 'forgotten', 'not written again');
	assert.ok(s.readMemories().find((m) => m.id === habit.id)!.habit!.cites.includes(rule.id), 'its habit left as it was: what it rested on shows');
	// The person undoes that leaving: kept as it was, run after run, with nothing reported (#126 review N2).
	const archived = s.history().find((e) => e.kind === 'profile_change' && e.profile?.removed.includes(habit.id))!;
	s.undo(archived.id);
	for (let i = 0; i < 3; i++) {
		const again = await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
		assert.deepEqual(again.failures, [], `run ${i + 1}: nothing to report`);
		assert.ok(member(s.readMemories().find((m) => m.id === habit.id)!), `run ${i + 1}: still in the profile`);
	}
	// Said again after the undo, and that taken away too: it leaves (#126 review B3, R15).
	const more = stated(s, 'u2', 0, 'Use pnpm for every install.');
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	assert.ok(member(s.readMemories().find((m) => m.id === habit.id)!), 'fixture: still in the profile, now resting on what was said again');
	s.act(more.id, 'forget');
	const gone = await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	assert.equal(s.readMemories().find((m) => m.id === habit.id)!.status, 'forgotten', 'taken away after the undo: it leaves');
	assert.deepEqual(gone.failures, []);
}));

test('an inferred habit goes into the block at the version after the person says it again on a later day than it joined; until then no dream marks it as in it, and the probe does not count it', using(async (s) => {
	const start = Date.now();
	mock.timers.enable({ apis: ['Date'], now: start });
	try {
		const complete = grouping([{ ...CHECK, same: CHECK.statement }, { statement: 'Use pnpm for installs', match: /pnpm/iu, category: 'tools', lasting: true }]);
		const inBlock = () => residentRows({ records: s.readMemories(), scope: '/p', notOwn: s.notOwnSessions(), disowned: s.disownedSessions() }).map((r) => r.line);
		const check = () => habits(s).find((m) => m.content === CHECK.statement)!, streak = () => s.profileState().state.clocks.local?.['/p']?.streak;
		/** On the `day`th day since it joined: what is said in session `name`, then six more days of work, and a dream after the last. */
		const week = async (day: number, name: string, line: string) => {
			mock.timers.setTime(start + day * 86_400_000);
			s.capture(said(name, 0, line));
			for (let i = 1; i <= 6; i++) { mock.timers.setTime(start + (day + i) * 86_400_000); s.capture({ id: `user:d${day + i}:x`, scope: '/p', kind: 'user', content: 'go on', createdAt: ago(0) }); }
			const seen = complete.inputs.length;
			await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
			return complete.inputs.slice(seen).at(-1)?.habits?.find((h) => h.statement === CHECK.statement);
		};
		settled(s);
		for (const [session, d] of [['s1', 20], ['s2', 12], ['s3', 5]] as const) s.capture(said(session, d, `Run the check before a PR (${session}).`));
		await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
		assert.deepEqual([member(check()), awaiting(check()), inBlock(), streak()], [true, true, [], undefined], 'joined: in the profile, not in the block');
		// The same day, in another session: that is not after it joined.
		s.capture(said('s4', 0, 'Run the check before a PR (s4).'));
		assert.equal((await week(1, 'x1', 'Unrelated: the staging bucket is read-only on Fridays.') as { resident?: boolean }).resident, undefined, 'not marked as one the assistant is shown');
		assert.deepEqual([check().habit!.sessions, inBlock(), streak()], [4, [], undefined], 'version 2 counted the session, and it still waits');
		// On a later day: seen at the next version, not before it.
		mock.timers.setTime(start + 8 * 86_400_000);
		s.capture(said('s5', 0, 'Run the test suite before opening the pull request, always.'));
		await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
		assert.deepEqual([awaiting(check()), inBlock()], [true, []], 'said again, and no version since');
		assert.equal((await week(9, 'x2', 'Unrelated: the staging bucket is read-only on Mondays.') as { resident?: boolean }).resident, undefined);
		assert.deepEqual([check().habit!.sessions, inBlock(), streak()], [5, [`- ${CHECK.statement} (this project, inferred)`], { [check().id]: 0 }], 'version 3: in the block, and the probe starts counting');
		assert.equal((await week(16, 'x3', 'Unrelated: the staging bucket is read-only on Sundays.') as { resident?: boolean }).resident, true, 'marked from then on');
		assert.deepEqual(streak(), { [check().id]: 1 });
		// Said outright: in the block at once, on the day it is said.
		s.capture({ id: 'user:u1:9', scope: '/p', kind: 'user', content: 'Always use pnpm for installs. (said in u1)', createdAt: ago(0) });
		s.finishEvolution(s.beginEvolution('user:u1:9')!, [{ kind: 'preference', content: 'Always use pnpm for installs.' }], 'model');
		await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
		const pnpm = `- Always use pnpm for installs. (this project, stated ${ago(0).slice(0, 10)})`;
		assert.deepEqual(inBlock(), [pnpm, `- ${CHECK.statement} (this project, inferred)`]);
		// Forgotten: out at once.
		s.act(check().id, 'forget');
		assert.deepEqual(inBlock(), [pnpm]);
	} finally { mock.timers.reset(); }
}));

test('one that is back because the person undid its leaving is in the block at once, said again or not', using(async (s) => {
	settled(s);
	for (const [session, days] of [['s1', 60], ['s2', 52], ['s3', 45]] as const) s.capture(said(session, days, `Run the check before a PR (${session}).`));
	const complete = grouping([{ ...CHECK, same: CHECK.statement }]), run = () => runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	const inBlock = () => residentRows({ records: s.readMemories(), scope: '/p', notOwn: s.notOwnSessions(), disowned: s.disownedSessions() }).length;
	await run();
	assert.deepEqual([member(habits(s)[0]!), inBlock()], [true, 0], 'fixture: joined, waiting');
	work(s, days(44, 30));
	await run();
	assert.equal(live(habits(s)[0]!), false, 'fixture: past its exit line');
	s.undoProfileVersion('local', '/p', 2);
	assert.deepEqual([member(habits(s)[0]!), !!habits(s)[0]!.profile!.heldAt, inBlock()], [true, true, 1]);
}));

test('in the block four versions in a row, a habit goes out on probe; said again in a later session of the person\'s own, it is back at once (T8)', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-habits-'));
	const s = new MemoryStore(dir);
	try {
		const PROBE = { ...HABITS, resident: true };
		const complete = grouping([{ ...CHECK, same: CHECK.statement }]);
		const probe = () => s.profileState().state.clocks.local?.['/p'];
		settled(s);
		for (const [session, d] of [['s1', 88], ['s2', 81], ['s3', 74]] as const) s.capture(said(session, d, `Run the check before a PR (${session}).`));
		await earlier(75, () => runDream(s, host, AbortSignal.timeout(5000), { policy: PROBE, manual: true, complete }));
		const id = habits(s)[0]!.id;
		assert.ok(member(habits(s)[0]!), 'fixture: a member from the first version, said again since');
		assert.deepEqual(probe()?.streak, { [id]: 0 });
		let report: Awaited<ReturnType<typeof runDream>> | undefined;
		for (const [v, from] of [[2, 73], [3, 66], [4, 59], [5, 52]] as const) {
			s.capture(said(`r${v}`, from, `Run the check before a PR (r${v}).`));
			work(s, days(from - 1, 6));
			report = await runDream(s, host, AbortSignal.timeout(5000), { policy: PROBE, manual: true, complete });
			if (v < 5) assert.deepEqual([probe()?.streak, probe()?.probing, report.outOnProbe], [{ [id]: v - 1 }, undefined, undefined], `version ${v}`);
		}
		const today = new Date().toISOString().slice(0, 10);
		assert.deepEqual([probe()?.streak, probe()?.probing], [undefined, { [id]: today }], 'four full versions in the block: out on probe from today');
		// Named in the run's report, why included, kept with the run (F17 convention 12 ②, rev 179).
		assert.deepEqual(report!.outOnProbe, [{ id, owner: 'local', applies: '/p', version: 5, why: 'cadence' }]);
		assert.deepEqual(s.dreamRuns(1)[0]!.data.outOnProbe, report!.outOnProbe);
		assert.ok(summarize(report!).endsWith(`; out on probe ${PROBE_WHY.cadence}: ${id} (/p, version 5)`), summarize(report!));
		assert.ok(member(habits(s)[0]!), 'still a member');
		// The dream's model is told it is no longer shown, so a repeat of it is the person's again.
		s.capture(said('x1', 1, 'Run the full test suite before any PR goes up.'));
		await runDream(s, host, AbortSignal.timeout(5000), { policy: PROBE, manual: true, complete });
		assert.deepEqual(complete.inputs.at(-1)!.habits, [{ id: 'h1', statement: CHECK.statement }], 'not marked while out on probe');
		// Said again today, in a session that started earlier or today: not after the day it went out. In a
		// session nobody typed in, or one the person says was not theirs: not theirs.
		s.capture(said('s1', 0, 'Run the check before a PR (s1).', { id: 'compact:s1:today' }));
		s.capture(said('t0', 0, 'Run the check before a PR (s2).'));
		s.capture(said('bot', -1, 'Run the check before a PR (s2).', { automated: true }));
		s.capture(said('lent', -1, 'Run the check before a PR (s2).'));
		s.disownSessions(['lent']);
		assert.deepEqual(s.endProbe(), []);
		assert.equal(probe()?.probing?.[id], today);
		// Said again in a session of theirs that started after it went out: back at once, nothing else changed.
		const before = habits(s)[0]!;
		s.capture(said('s4', -1, 'Run the check before a PR (s3).'));
		assert.deepEqual(s.endProbe(), [id]);
		assert.equal(probe()?.probing, undefined);
		assert.deepEqual(habits(s)[0], before, 'the record is as it was');
		assert.deepEqual(s.endProbe(), [], 'once');
		s.capture(said('x2', -1, 'Run the full test suite again before the PR.'));
		await runDream(s, host, AbortSignal.timeout(5000), { policy: PROBE, manual: true, complete });
		assert.deepEqual(complete.inputs.at(-1)!.habits, [{ id: 'h1', statement: CHECK.statement, resident: true }], 'marked again');
	} finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('with a host that takes the digest itself there is no block: the dream marks nothing as in it, and no version counts or takes out (F13)', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-habits-'));
	const s = new MemoryStore(dir);
	try {
		const PROBE = { ...HABITS, resident: true };
		const complete = grouping([{ ...CHECK, same: CHECK.statement }]);
		const probe = () => s.profileState().state.clocks.local?.['/p'];
		settled(s);
		for (const [session, d] of [['s1', 88], ['s2', 81], ['s3', 74]] as const) s.capture(said(session, d, `Run the check before a PR (${session}).`));
		await runDream(s, host, AbortSignal.timeout(5000), { policy: PROBE, manual: true, complete, blockPlaced: false });
		assert.ok(member(habits(s)[0]!), 'fixture: a member from the first version');
		for (const [v, from] of [[2, 73], [3, 66], [4, 59], [5, 52], [6, 45]] as const) {
			s.capture(said(`r${v}`, from, `Run the check before a PR (r${v}).`));
			work(s, days(from - 1, 6));
			await runDream(s, host, AbortSignal.timeout(5000), { policy: PROBE, manual: true, complete, blockPlaced: false });
			assert.equal(probe()?.version, v, `fixture: version ${v}`);
			assert.deepEqual([probe()?.streak, probe()?.probing], [undefined, undefined], `version ${v}: nothing counted, nothing out`);
			assert.deepEqual(complete.inputs.at(-1)!.habits, [{ id: 'h1', statement: CHECK.statement }], `version ${v}: not marked`);
		}
		assert.ok(member(habits(s)[0]!), 'still a member, never taken out');
	} finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
});
