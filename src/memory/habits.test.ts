import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { MemoryStore, type DurableMemory, type Source } from './memory-store.ts';
import { DEFAULT_DREAM_POLICY } from './dream-policy.ts';

// Habits are off by default (until the settled Phase 3 design lands); these tests turn them on.
const HABITS = { ...DEFAULT_DREAM_POLICY, habits: true };
import { runDream } from './dream.ts';
import { emptyHabitState, HABIT_PROMPT, habitId, parseHabitState } from './patterns.ts';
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
type Group = { statement: string; match: RegExp; same?: string; replaces?: string };
/** A model that groups the records it is shown by keyword, and says which earlier habit each group is. */
function grouping(groups: Group[], assistant: RegExp = /^$/u): CompleteMemory & { inputs: { habits?: { id: string; statement: string }[]; records: { id: string; content: string }[] }[] } {
	const inputs: { habits?: { id: string; statement: string }[]; records: { id: string; content: string }[] }[] = [];
	const complete: CompleteMemory = async (_ctx, system, input) => {
		if (system !== HABIT_PROMPT) return { model: 'fake/model', text: JSON.stringify({ operations: [] }) };
		const sent = JSON.parse(input) as (typeof inputs)[number];
		inputs.push(sent);
		const patterns = groups.map((g) => {
			const cites = sent.records.filter((r) => g.match.test(r.content)).map((r) => r.id);
			const same = g.same && sent.habits?.find((h) => h.statement === g.same)?.id;
			const replaces = g.replaces && (sent.habits?.find((h) => h.statement === g.replaces)?.id ?? g.replaces);
			return { statement: g.statement, same: same ?? null, cites, assistantSaid: sent.records.filter((r) => cites.includes(r.id) && assistant.test(r.content)).map((r) => r.id), replaces: replaces ?? null };
		}).filter((p) => p.cites.length);
		return { model: 'fake/model', text: JSON.stringify({ patterns, single: [] }) };
	};
	return Object.assign(complete, { inputs });
}
const habits = (s: MemoryStore) => s.readMemories().filter((m) => m.habit);
const live = (m: DurableMemory) => m.status === 'provisional' || m.status === 'confirmed';
const CHECK: Group = { statement: 'Run the full check before opening a pull request', match: /check|test suite/iu };
const NOISE: Group = { statement: 'Use the staging bucket for this migration', match: /staging bucket/iu };

test('a habit said in four sessions over three weeks is written once, as a preference the digest can find; one call', using(async (s) => {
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
	assert.deepEqual(report.habits, { read: 5, patterns: 2, added: 1, updated: 0, retired: 0 });
	const found = retrieveMemories(s.readMemories(), 'what do I do before opening a pull request', 5).selected.map((m) => m.id);
	assert.ok(found.includes(habit!.id), 'reaches the agent the way every record does');
	// A run with nothing new to read makes no call and changes nothing.
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	assert.equal(complete.inputs.length, 1);
	assert.equal(habits(s)[0]!.revision, habit!.revision);
}));

test('later runs read only what changed, beside the habits found so far, and the count follows', using(async (s) => {
	for (const [session, days] of [['s1', 30], ['s2', 22], ['s3', 15]] as const) s.capture(said(session, days, `Run the check before a PR (${session}).`));
	const complete = grouping([{ ...CHECK, same: CHECK.statement }]);
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	assert.equal(habits(s)[0]!.habit!.sessions, 3);
	s.capture(said('s4', 6, 'Run the test suite before opening the pull request, always.'));
	s.capture(said('s5', 2, 'Unrelated: the staging bucket is read-only on Fridays.'));
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	const second = complete.inputs[1]!;
	assert.deepEqual(second.records.map((r) => r.content).sort(), ['Run the test suite before opening the pull request, always.', 'Unrelated: the staging bucket is read-only on Fridays.']);
	assert.deepEqual(second.habits, [{ id: 'h1', statement: CHECK.statement }]);
	assert.equal(habits(s).length, 1, 'the same habit, not a second one');
	assert.equal(habits(s)[0]!.habit!.sessions, 4);
	// The incremental state equals a full rebuild: a store that never had a run reads all of it at once.
	const full = parseHabitState(s.habitState())!.patterns.map((p) => [p.statement, [...p.cites].sort()]);
	const dir = mkdtempSync(join(tmpdir(), 'pme-habits-'));
	const fresh = new MemoryStore(dir);
	try {
		for (const m of s.readMemories().filter((r) => !r.habit)) fresh.capture(said(m.sourceEntryId.split(':')[1]!, Math.round((Date.now() - Date.parse(m.createdAt)) / 86_400_000), m.content));
		await runDream(fresh, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete: grouping([CHECK]) });
		const rebuilt = parseHabitState(fresh.habitState())!.patterns.map((p) => [p.statement, p.cites.map((id) => fresh.readMemories().find((m) => m.id === id)!.content).sort()]);
		assert.deepEqual(rebuilt, full.map(([statement, cites]) => [statement, (cites as string[]).map((id) => s.readMemories().find((m) => m.id === id)!.content).sort()]));
		assert.equal(habits(fresh)[0]!.habit!.sessions, 4);
	} finally { fresh.close(); rmSync(dir, { recursive: true, force: true }); }
}));

test('a newer routine retires the one it replaces at once, and a forgotten or undone habit is never written again', using(async (s) => {
	const YARN: Group = { statement: 'Use yarn for installs', match: /yarn/iu };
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
	// The person forgets the new habit: it stays gone, however often it is said.
	s.act(pnpm.id, 'forget');
	s.capture(said('s7', 1, 'Install dependencies with pnpm, as always.'));
	const complete = grouping([{ statement: 'Use pnpm for installs', match: /pnpm/iu, same: 'Use pnpm for installs' }]);
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	assert.equal(complete.inputs.length, 1, 'its records are still read, so they join it');
	assert.equal(habits(s).filter(live).length, 0);
}));

test('undoing the run that wrote a habit dismisses it; sessions nobody typed in and assistant echoes never count', using(async (s) => {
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

test('with habits off nothing is read or added, but a habit that no longer passes is still retired', using(async (s) => {
	for (const [session, days] of [['s1', 30], ['s2', 22], ['s3', 15]] as const) s.capture(said(session, days, `Run the check before a PR (${session}).`));
	const off = grouping([CHECK]);
	await runDream(s, host, AbortSignal.timeout(5000), { policy: { ...HABITS, habits: false }, manual: true, complete: off });
	assert.equal(off.inputs.length, 0); assert.equal(habits(s).length, 0);
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete: grouping([CHECK]) });
	const habit = habits(s)[0]!;
	// Its records are forgotten, and habits are then turned off: the count no longer passes, so it goes.
	for (const m of s.readMemories().filter((r) => !r.habit && live(r))) s.act(m.id, 'forget');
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
	const complete = grouping([CHECK]);
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	assert.equal(complete.inputs.length, 2);
	for (const input of complete.inputs) {
		const owners = new Set(input.records.map((r) => /tenant-(a|b)/u.exec(r.content)![1]));
		assert.equal(owners.size, 1, 'one member a call');
	}
	const written = habits(s);
	assert.deepEqual(written.map((m) => m.scope).sort(), ['tenant-a', 'tenant-b']);
	for (const m of written) assert.ok(m.habit!.cites.every((id) => s.readMemories().find((r) => r.id === id)!.scope === m.scope));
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
	const own = [stated(s, 's1', 25, 'Run the check before a PR, always.'), stated(s, 's3', 11, 'Run the full check before any PR.')];
	const brief = [stated(s, 'b2', 18, 'Run the check before a PR, per the brief.'), stated(s, 'b4', 4, 'Brief: run the check before every PR.')];
	assert.ok([...own, ...brief].every((m) => m.evidence?.basis === 'user_statement'), 'fixture: filed as the person\'s words');
	const { events } = s.notMine(brief.map((m) => m.id));
	const complete = grouping([{ ...CHECK, same: CHECK.statement }]);
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	assert.deepEqual(complete.inputs[0]!.records.map((r) => r.content).sort(), own.map((m) => m.content).sort(), 'disowned records are not read');
	assert.equal(habits(s).filter(live).length, 0, 'two sessions of the person\'s own are not a habit');

	// Undone: the brief is filed as theirs again, so it is read again and the habit passes on four sessions.
	s.undo(events[0]!);
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	const [habit] = habits(s).filter(live);
	assert.ok(habit, 'four sessions, theirs again');
	assert.equal(habit.habit!.sessions, 4);

	// Disowned after the habit was written: the next count drops them and the habit expires.
	s.notMine(brief.map((m) => m.id));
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
	for (const [session, days] of [['s1', 25], ['s2', 18], ['s3', 11], ['s4', 4]] as const) s.capture(said(session, days, `Run the check before a PR (${session}).`));
	assert.deepEqual(s.disownSessions(['s2', 's4', 'nope']), { changed: ['s2', 's4'], skipped: [['nope', 'unknown session']] });
	assert.deepEqual(s.disownSessions(['s2']).skipped, [['s2', 'already not yours']]);
	const complete = grouping([{ ...CHECK, same: CHECK.statement }]);
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	assert.deepEqual(complete.inputs[0]!.records.map((r) => r.content).sort(), ['Run the check before a PR (s1).', 'Run the check before a PR (s3).'], 'records said only in them are not read');
	assert.equal(habits(s).filter(live).length, 0, 'two sessions of their own');

	// A summary of a marked session repeating a record word for word adds nothing.
	const s1 = s.readMemories().find((m) => m.content === 'Run the check before a PR (s1).')!;
	s.capture(said('s4', 3, s1.content, { id: 'compact:s4:late' }));
	assert.equal(s.readMemories().find((m) => m.id === s1.id)!.seen, undefined);

	// Taken back: the next run reads everything again, so the records said only there join the pattern.
	assert.deepEqual(s.reownSessions(['s2', 's4', 's9']), { changed: ['s2', 's4'], skipped: [['s9', 'not marked not yours']] });
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	assert.equal(complete.inputs[1]!.records.length, 4, 'everything is read again');
	const [habit] = habits(s).filter(live);
	assert.ok(habit, 'four sessions of their own');
	assert.equal(habit.habit!.sessions, 4);

	// Marked again after the habit was written: the next count leaves them out and it expires.
	s.disownSessions(['s2', 's3']);
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	const after = s.readMemories().find((m) => m.id === habit.id)!;
	assert.equal(after.status, 'forgotten');
	assert.equal(after.habit!.sessions, 2);
	assert.equal(s.notOwnSessions().size, 2);
}));

test('a habit leaves once its project has worked longer than its exit line without it; other projects do not age it', using(async (s) => {
	for (const [session, days] of [['s1', 40], ['s2', 33], ['s3', 26]] as const) s.capture(said(session, days, `Run the check before a PR (${session}).`));
	const complete = grouping([{ ...CHECK, same: CHECK.statement }]);
	await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	assert.equal(habits(s).filter(live).length, 1);
	// A day of work is a session with a source that day. Nothing said there is a rule.
	const work = (scope: string, days: number[]) => { for (const d of days) s.capture({ id: `user:${scope.slice(1)}${d}:x`, scope, kind: 'user', content: 'go on', createdAt: ago(d) }); };
	work('/q', Array.from({ length: 20 }, (_, i) => 25 - i));
	let report = await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	assert.equal(report.habits.retired, 0, 'twenty days in another project are not days of this one');
	assert.equal(habits(s).filter(live).length, 1);
	work('/p', Array.from({ length: 14 }, (_, i) => 25 - i));
	report = await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	assert.equal(report.habits.retired, 0, 'absent 14 data days: at its line, it stays');
	work('/p', [11]);
	report = await runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete });
	assert.equal(report.habits.retired, 1, 'the fifteenth day of work without it: it leaves');
	assert.equal(habits(s).filter(live).length, 0);
}));
