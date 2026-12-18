import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DurableMemory } from './memory-store.ts';
import { fingerprint } from './privacy.ts';
import { emptyHabitState, habitId, habitInput, habitMaterial, judgeHabits, joinFound, countPattern, planHabits, parseHabitState, ownerOf, listOrder,
	HABIT_DATA_DAYS, HABIT_SESSIONS, HABIT_SPAN_DAYS, type HabitContext, type HabitState } from './patterns.ts';
import { mergeSeen, seenOf, withSeen, MAX_SEEN } from './seen.ts';
import { dayBook, EXIT_FLOOR_DAYS, type SourceDay } from './data-days.ts';

const DAY = 86_400_000;
const now = Date.parse('2026-12-01T12:00:00.000Z');
const ago = (days: number) => new Date(now - days * DAY).toISOString();
let n = 0;
function pref(content: string, session: string, daysAgo: number, extra: Partial<DurableMemory> = {}): DurableMemory {
	const at = ago(daysAgo), source = `compact:${session}:e${n}`;
	return { id: fingerprint(`${content}:${n++}`), kind: 'preference', content, scope: '/p', sourceEntryId: source, createdAt: at, updatedAt: at,
		revision: 1, layer: 'durable', status: 'provisional', evidence: { basis: 'summary', method: 'local', sourceId: source, at }, ...extra };
}
/** The clocks as the store would build them: a source for each session a record was said in, and any
 * other days worked (`also`). */
const bookOf = (records: DurableMemory[], also: SourceDay[] = [], notOwn: ReadonlySet<string> = new Set()) =>
	dayBook([...records.flatMap((m) => seenOf(m).map(([session, day]) => ({ session, scope: m.scope, day }))), ...also], notOwn);
/** Other sessions worked in `scope`, one a day, on these days ago. */
const worked = (scope: string, ...daysAgo: number[]): SourceDay[] => daysAgo.map((d) => ({ session: `w${scope}${d}`, scope, day: ago(d).slice(0, 10) }));
const ctx = (records: DurableMemory[], extra: Partial<HabitContext> = {}): HabitContext => ({ byId: new Map(records.map((m) => [m.id, m])),
	notOwn: new Set(), book: bookOf(records), now, runId: 'run1', blocked: () => false, reverted: () => false, ...extra });
const pattern = (state: HabitState, cites: DurableMemory[], statement = 'Run the full check before opening a PR', key = 'k1') => {
	state.patterns.push({ key, owner: 'local', statement, cites: cites.map((m) => m.id) }); return state;
};

test('seen: one pair per session and day; past the cap the first day stays with the newest', () => {
	assert.deepEqual(seenOf(pref('x', 's1', 3)), [['s1', ago(3).slice(0, 10)]]);
	assert.deepEqual(seenOf({ sourceEntryId: 'dream:r', createdAt: ago(1) }), [], 'a habit has no session of its own');
	const many = Array.from({ length: 40 }, (_, i) => [`s${i}`, new Date(now - (40 - i) * DAY).toISOString().slice(0, 10)] as [string, string]);
	const merged = mergeSeen(many, many);
	assert.equal(merged.length, MAX_SEEN);
	assert.deepEqual(merged[0], many[0], 'the first day is kept, so the span is not shortened');
	assert.deepEqual(merged.at(-1), many.at(-1));
	const m = pref('x', 's1', 3);
	assert.equal(withSeen(m, seenOf(m)).seen, undefined, 'nothing is written for a record said once');
	assert.equal(withSeen(m, [...seenOf(m), ['s2', ago(1).slice(0, 10)]]).seen?.length, 2);
});

test('material: live preferences and decisions, not habits, not sessions nobody typed in', () => {
	const a = pref('a rule', 's1', 3), b = { ...pref('a decision', 's2', 3), kind: 'decision' as const }, c = { ...pref('a state', 's3', 3), kind: 'project_state' as const };
	const d = pref('gone', 's4', 3, { status: 'forgotten' }), e = pref('bot', 'bot', 3), f = pref('habit', 's5', 3, { habit: { cites: [], sessions: 0, days: 0, lastAt: ago(1) } });
	assert.deepEqual(habitMaterial([a, b, c, d, e, f], new Set(['bot'])).map((m) => m.content), ['a rule', 'a decision']);
	assert.equal(ownerOf('/home/x/p'), 'local'); assert.equal(ownerOf('C:\\p'), 'local'); assert.equal(ownerOf('legacy'), 'local');
	assert.equal(ownerOf('tenant-a'), 'tenant-a', 'a host member is its own owner');
});

test('input: newest first until the budget, shown oldest first, sessions renamed; the rest waits', () => {
	const records = [pref('old rule', 'sessA', 30), pref('mid rule', 'sessB', 20), pref('new rule', 'sessA', 1)];
	const all = habitInput(records, []);
	const sent = JSON.parse(all.input) as { records: { id: string; session: string; day: number; content: string }[] };
	assert.deepEqual(sent.records.map((r) => r.content), ['old rule', 'mid rule', 'new rule']);
	assert.deepEqual(sent.records.map((r) => r.session), ['S01', 'S02', 'S01'], 'a session id never reaches the model');
	assert.deepEqual(sent.records.map((r) => r.day), [0, 10, 29]);
	assert.ok(!all.input.includes('sessA'));
	const tight = habitInput(records, [], 200);
	assert.deepEqual(tight.sent, [records[1]!.id, records[2]!.id], 'the newest records go first');
	assert.deepEqual(tight.left, [records[0]!.id], 'the oldest waits for the next run');
	const state = pattern(emptyHabitState(), records);
	const withList = JSON.parse(habitInput(records, state.patterns).input) as { habits: { id: string; statement: string }[] };
	assert.deepEqual(withList.habits, [{ id: 'h1', statement: 'Run the full check before opening a PR' }]);
});

test('list: past its budget the newest patterns are listed, and every dismissed one, so none is found anew', () => {
	const records = Array.from({ length: 300 }, (_, i) => pref(`rule ${i}`, `s${i}`, 300 - i));
	const state = emptyHabitState();
	records.forEach((m, i) => state.patterns.push({ key: `k${i}`, owner: 'local', cites: [m.id],
		statement: `Pattern ${String(i).padStart(3, '0')}: ${'keep the change small and run the whole check before asking for review '.repeat(2).slice(0, 110)}`,
		...(i % 10 === 0 ? { state: 'dismissed' as const } : {}) }));
	const byId = new Map(records.map((m) => [m.id, m]));
	const listedKeys = (patterns: typeof state.patterns) => [...habitInput([], patterns).habits.values()];
	const before = listedKeys(state.patterns);
	assert.ok(before.length < 300 && !before.includes('k299'), 'in the order kept, the newest fall off the end');
	const listed = new Set(listedKeys(listOrder(state.patterns, byId)));
	assert.equal(listed.size, before.length, 'the same budget');
	for (let i = 200; i < 300; i++) assert.ok(listed.has(`k${i}`), `newest pattern k${i} is listed`);
	for (let i = 0; i < 300; i += 10) assert.ok(listed.has(`k${i}`), `dismissed pattern k${i} is listed`);
	const seenLater = { ...records[5]!, seen: [['s5', records[5]!.createdAt.slice(0, 10)], ['s9', ago(0).slice(0, 10)]] as [string, string][] };
	assert.equal(listOrder(state.patterns, new Map([...byId, [seenLater.id, seenLater]])).find((p) => !p.state)?.key, 'k5',
		'a pattern said again today counts as new, whenever its first record was');
	assert.deepEqual(listOrder([{ key: 'a', owner: 'local', statement: 'a', cites: [] }, { key: 'b', owner: 'local', statement: 'b', cites: [] }], byId).map((p) => p.key),
		['b', 'a'], 'with nothing to tell them apart, the later one first');
});

test('a reply is checked: unknown ids, assistant restatements and redacted statements never count', () => {
	const records = [pref('rule one', 's1', 9), pref('rule two', 's2', 5)];
	const input = habitInput(records, pattern(emptyHabitState(), [records[0]!]).patterns);
	const judged = judgeHabits(JSON.stringify({ patterns: [
		{ statement: 'Run tests before pushing', same: 'h1', cites: ['r1', 'r2', 'r9'], assistantSaid: ['r2'] },
		{ statement: 'Use token sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789', cites: ['r1'] },
		{ statement: 'Only the assistant said this', cites: ['r2'], assistantSaid: ['r2'] },
		{ statement: 'Points at a habit that was never shown', same: 'h7', cites: ['r1'], replaces: 'h1' },
	], single: [{ statement: 'A one-session rule', cites: ['r2'] }] }), input);
	assert.equal(judged.found.length, 3);
	assert.deepEqual(judged.found[0], { statement: 'Run tests before pushing', same: 'k1', cites: [records[0]!.id] });
	assert.deepEqual(judged.found[1]!.replaces, [{ key: 'k1' }]);
	// Several replaced at once, as ids or statements; empty entries are dropped.
	const several = judgeHabits(JSON.stringify({ patterns: [{ statement: 'One new routine', cites: ['r1'], replaces: ['h1', 'the other half', '', 7] }] }), input);
	assert.deepEqual(several.found[0]!.replaces, [{ key: 'k1' }, { statement: 'the other half' }]);
	assert.equal(judged.found[1]!.same, undefined);
	assert.deepEqual(judged.setAside, { 'unknown record': 1, 'said by the assistant': 2, statement: 1, 'no records': 1, 'unknown habit': 1 });
	assert.throws(() => judgeHabits('not json', input), /habits/u);
	assert.throws(() => judgeHabits('[]', input), /habits/u);
});

test('join: the same pattern found again keeps its key and gathers the new records; a replaced one leaves the list', () => {
	const [a, b, c, d, e] = ['r a', 'r b', 'r c', 'r d', 'r e'].map((t, i) => pref(t, `s${i}`, 10 - i));
	const state = pattern(emptyHabitState(), [a!, b!]);
	// By id, and without it when most of its records are cited again (a full read).
	joinFound(state, 'local', [{ statement: 'Reworded', same: 'k1', cites: [c!.id] }]);
	assert.deepEqual(state.patterns[0]!.cites, [a!.id, b!.id, c!.id]);
	assert.equal(state.patterns[0]!.statement, 'Reworded');
	joinFound(state, 'local', [{ statement: 'Again', cites: [a!.id, b!.id, d!.id] }]);
	assert.equal(state.patterns.length, 1, 'two of three cites belong to it');
	joinFound(state, 'local', [{ statement: 'Something else entirely', cites: [e!.id] }]);
	assert.equal(state.patterns.length, 2);
	// A newer routine replaces the older, by habit id or by its statement in the same reply.
	const replaced = joinFound(state, 'local', [{ statement: 'New routine', cites: [e!.id], replaces: [{ key: 'k1' }] }]);
	assert.deepEqual([...replaced.keys()], ['k1']);
	assert.deepEqual(state.patterns.map((p) => p.statement), ['New routine']);
	const other = pattern(emptyHabitState(), [a!]);
	const byText = joinFound(other, 'local', [{ statement: 'Old way', cites: [b!.id] }, { statement: 'New way', cites: [c!.id], replaces: [{ statement: 'old way.' }] }]);
	assert.equal(byText.size, 1);
	// One routine the model had kept as two is replaced as a whole.
	const halves = emptyHabitState();
	joinFound(halves, 'local', [{ statement: 'Stage on main first', cites: [a!.id] }, { statement: 'Stage with a rollback check', cites: [b!.id] }]);
	const both = joinFound(halves, 'local', [{ statement: 'Deploy from release branches', cites: [c!.id], replaces: halves.patterns.map((p) => ({ key: p.key })) }]);
	assert.equal(both.size, 2);
	assert.deepEqual(halves.patterns.map((p) => p.statement), ['Deploy from release branches']);
	assert.deepEqual(other.patterns.map((p) => p.statement).sort(), ['New way', 'Run the full check before opening a PR']);
	// Two patterns of one reply that share records stay two, and an earlier pattern joins only one of them.
	const shared = joinFound(emptyHabitState(), 'local', [{ statement: 'Pair review on Tuesdays', cites: [a!.id, b!.id, c!.id, d!.id] }, { statement: 'Separate commits', cites: [b!.id, c!.id, e!.id] }]);
	assert.equal(shared.size, 0);
	const two = emptyHabitState();
	joinFound(two, 'local', [{ statement: 'Pair review on Tuesdays', cites: [a!.id, b!.id, c!.id, d!.id] }, { statement: 'Separate commits', cites: [b!.id, c!.id, e!.id] }]);
	assert.deepEqual(two.patterns.map((p) => p.statement), ['Pair review on Tuesdays', 'Separate commits']);
	joinFound(two, 'local', [{ statement: 'Pair review, again', cites: [a!.id, b!.id, c!.id] }, { statement: 'Pair review, once more', cites: [a!.id, b!.id] }]);
	assert.equal(two.patterns.length, 3, 'the earlier pattern is joined once; the second match is new');
	// Another owner's pattern is never joined.
	const tenant = { version: 1 as const, read: {}, patterns: [{ key: 'k9', owner: 'tenant-a', statement: 'x y z', cites: [a!.id] }] };
	joinFound(tenant, 'local', [{ statement: 'Mine', cites: [a!.id] }]);
	assert.equal(tenant.patterns.length, 2);
});

test('count: distinct sessions and days the host can see, through merges, minus sessions nobody typed in', () => {
	const a = pref('one', 's1', 20), b = pref('two', 's1', 18), c = pref('three', 's2', 12);
	const d = pref('four', 's3', 5, { status: 'forgotten', supersededBy: undefined });
	const merged = pref('merged away', 's4', 4, { status: 'forgotten' });
	const survivor = pref('survivor', 's5', 3, { seen: [['s4', ago(4).slice(0, 10)], ['s5', ago(3).slice(0, 10)]] });
	merged.supersededBy = survivor.id;
	const state = pattern(emptyHabitState(), [a, b, c, d, merged]);
	const byId = new Map([a, b, c, d, merged, survivor].map((m) => [m.id, m]));
	const book = bookOf([...byId.values()]);
	const count = countPattern(state.patterns[0]!, byId, new Set(), book);
	assert.equal(count.habit.sessions, 4, 's1 twice counts once; the forgotten record counts nothing; the merge counts its survivor\'s sessions');
	assert.equal(count.habit.days, 17);
	assert.ok(count.pass);
	assert.deepEqual(state.patterns[0]!.cites, [a.id, b.id, c.id, survivor.id], 'cites follow the merge');
	assert.equal(countPattern(state.patterns[0]!, byId, new Set(['s4', 's5']), book).habit.sessions, 2, 'a session nobody typed in is not the person');
	// The bars, each on its own.
	const bar = (records: DurableMemory[], also: SourceDay[] = []) =>
		countPattern(pattern(emptyHabitState(), records).patterns[0]!, new Map(records.map((m) => [m.id, m])), new Set(), bookOf(records, also));
	assert.ok(bar([pref('x', 's1', 20), pref('x', 's2', 15), pref('x', 's3', 20 - HABIT_SPAN_DAYS)]).pass, `exactly ${HABIT_SPAN_DAYS} days from first to last`);
	assert.ok(!bar([pref('x', 's1', 20), pref('x', 's2', 15)]).pass, `fewer than ${HABIT_SESSIONS} sessions`);
	assert.ok(!bar([pref('x', 's1', 10), pref('x', 's2', 8), pref('x', 's3', 10 - HABIT_SPAN_DAYS + 1)]).pass, `under ${HABIT_SPAN_DAYS} days`);
	const twoDays = bar([pref('x', 's1', 20), pref('x', 's2', 20), pref('x', 's3', 10), pref('x', 's4', 10)]);
	assert.equal(twoDays.habit.sessions, 4);
	assert.deepEqual(twoDays.evidence, [ago(20).slice(0, 10), ago(10).slice(0, 10)], 'two sessions on one day are one day');
	assert.ok(!twoDays.pass, `four sessions on fewer than ${HABIT_DATA_DAYS} days`);
	// Absence is counted in days the person worked, not calendar days.
	const said = [pref('x', 's1', 60), pref('x', 's2', 50), pref('x', 's3', 40)];
	assert.ok(bar(said).pass, 'forty calendar days nobody worked do not age it');
	const workedSince = (n: number) => worked('/p', ...Array.from({ length: n }, (_, i) => 39 - i));
	assert.deepEqual(bar(said, workedSince(EXIT_FLOOR_DAYS)).standing, { absent: EXIT_FLOOR_DAYS, exitLine: EXIT_FLOOR_DAYS, gone: false },
		'ten calendar days apart but nothing worked between: each gap is one data day, so the line is the floor');
	assert.ok(bar(said, workedSince(EXIT_FLOOR_DAYS)).pass, 'absent for exactly its line: it stays');
	assert.deepEqual(bar(said, workedSince(EXIT_FLOOR_DAYS + 1)).standing, { absent: EXIT_FLOOR_DAYS + 1, exitLine: EXIT_FLOOR_DAYS, gone: true });
	assert.ok(!bar(said, workedSince(EXIT_FLOOR_DAYS + 1)).pass, 'absent past its line: it leaves');
	// Days worked between its sessions widen its gaps, and its line with them.
	const between = worked('/p', ...Array.from({ length: 9 }, (_, i) => 59 - i), ...Array.from({ length: 9 }, (_, i) => 49 - i));
	assert.deepEqual(bar(said, [...between, ...workedSince(20)]).standing, { absent: 20, exitLine: 20, gone: false }, 'two gaps of 10 data days: the line is 20');
	assert.ok(!bar(said, [...between, ...workedSince(21)]).pass);
	const tenantRecord = pref('x', 's9', 3, { scope: 'tenant-a' });
	assert.equal(countPattern({ key: 'k', owner: 'local', statement: 'x', cites: [tenantRecord.id] }, new Map([[tenantRecord.id, tenantRecord]]), new Set(), bookOf([tenantRecord])).habit.sessions, 0,
		'another owner\'s record never counts');
});

test('plan: a passing pattern is written once as a preference, updated as it grows, expired, revived, and dismissed for good', () => {
	const records = [pref('a', 's1', 30), pref('b', 's2', 20), pref('c', 's3', 10)];
	const state = pattern(emptyHabitState(), records);
	const id = habitId('local', 'k1');
	let plans = planHabits(state, new Map(), ctx(records));
	const created = plans.get('/p')!.changes[0]!;
	assert.equal(created.id, id); assert.equal(created.kind, 'preference'); assert.equal(created.content, 'Run the full check before opening a PR');
	assert.deepEqual(created.habit, { cites: records.map((m) => m.id), sessions: 3, days: 20, lastAt: `${ago(10).slice(0, 10)}T00:00:00.000Z` });
	assert.equal(created.evidence?.method, 'model');
	assert.equal(plans.get('/p')!.added, 1);
	// Applied; nothing changed since: nothing to do.
	assert.equal(planHabits(state, new Map(), ctx([...records, created])).size, 0);
	// A fourth session: the count is updated in place.
	const more = [...records, pref('d', 's4', 2)];
	state.patterns[0]!.cites.push(more[3]!.id);
	plans = planHabits(state, new Map(), ctx([...more, created]));
	assert.equal(plans.get('/p')!.updated, 1);
	assert.equal(plans.get('/p')!.changes[0]!.habit!.sessions, 4);
	assert.equal(plans.get('/p')!.expected.get(id), 1);
	// Its records are forgotten: it no longer passes and is retired as expired.
	const forgotten = records.map((m) => ({ ...m, status: 'forgotten' as const }));
	plans = planHabits(state, new Map(), ctx([...forgotten, more[3]!, created]));
	assert.equal(plans.get('/p')!.retired, 1);
	assert.equal(plans.get('/p')!.changes[0]!.status, 'forgotten');
	assert.equal(state.patterns[0]!.state, 'expired');
	// The records come back: the same record is revived.
	const expired = plans.get('/p')!.changes[0]!;
	state.patterns[0]!.cites = more.map((m) => m.id);
	plans = planHabits(state, new Map(), ctx([...more, expired]));
	assert.equal(plans.get('/p')!.changes[0]!.id, id);
	assert.equal(plans.get('/p')!.changes[0]!.status, 'provisional');
	assert.equal(plans.get('/p')!.changes[0]!.revision, expired.revision + 1);
	// The person forgets it: dismissed, never written again, though its records still pass.
	const byPerson = { ...plans.get('/p')!.changes[0]!, status: 'forgotten' as const, revision: 9 };
	assert.equal(planHabits(state, new Map(), ctx([...more, byPerson])).size, 0);
	assert.equal(state.patterns[0]!.state, 'dismissed');
	assert.equal(planHabits(state, new Map(), ctx([...more, byPerson])).size, 0);
	assert.equal(state.patterns.length, 1, 'kept, so its records join it rather than start it over');
});

test('plan: a replaced habit is retired at once, pointing at its successor when that stands; an undone one is left alone', () => {
	const old = [pref('a', 's1', 50), pref('b', 's2', 40), pref('c', 's3', 30)];
	const fresh = [pref('x', 's4', 20), pref('y', 's5', 10), pref('z', 's6', 3)];
	const state = pattern(emptyHabitState(), fresh, 'New routine', 'k2');
	const oldHabit = { ...pref('Old routine', 's1', 30), id: habitId('local', 'k1'), sourceEntryId: 'dream:r0', habit: { cites: [], sessions: 3, days: 20, lastAt: ago(30) } };
	const plans = planHabits(state, new Map([['k1', { owner: 'local', by: 'k2' }]]), ctx([...old, ...fresh, oldHabit]));
	const changes = plans.get('/p')!.changes;
	assert.equal(changes.find((c) => c.id === oldHabit.id)!.status, 'forgotten');
	assert.equal(changes.find((c) => c.id === oldHabit.id)!.supersededBy, habitId('local', 'k2'), 'the new routine is written in the same run');
	// A successor that does not pass yet: the old one still goes, with no successor.
	const young = pattern(emptyHabitState(), [fresh[2]!], 'New routine', 'k2');
	const alone = planHabits(young, new Map([['k1', { owner: 'local', by: 'k2' }]]), ctx([...old, ...fresh, oldHabit])).get('/p')!.changes[0]!;
	assert.equal(alone.status, 'forgotten'); assert.equal(alone.supersededBy, undefined);
	// The person undid dreaming's change to it: left as it is.
	assert.equal(planHabits(young, new Map([['k1', { owner: 'local', by: 'k2' }]]), ctx([...old, ...fresh, oldHabit], { reverted: () => true })).size, 0);
});

test('state: anything malformed is read as none, so the next run reads everything again', () => {
	assert.equal(parseHabitState(undefined), undefined);
	assert.equal(parseHabitState({ version: 2, read: {}, patterns: [] }), undefined);
	assert.equal(parseHabitState({ version: 1, read: { local: { watermark: 'x', backlog: [] } }, patterns: [] }), undefined);
	assert.equal(parseHabitState({ version: 1, read: {}, patterns: [{ key: 'k', owner: 'local', statement: 'ok rule', cites: [], state: 'odd' }] }), undefined);
	assert.ok(parseHabitState({ version: 1, read: { local: { watermark: 3, backlog: ['a'] } }, patterns: [{ key: 'k', owner: 'local', statement: 'ok rule', cites: ['a'] }] }));
});
