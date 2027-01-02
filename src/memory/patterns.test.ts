import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DurableMemory } from './memory-store.ts';
import { fingerprint } from './privacy.ts';
import { carryStated, splitReplaced, emptyHabitState, habitId, habitInput, habitMaterial, judgeHabits, joinFound, countPattern, parseHabitState, ownerOf, listOrder, wordedFrom,
	HABIT_DATA_DAYS, HABIT_SESSIONS, HABIT_SPAN_DAYS, HABIT_PROMPT, type HabitState } from './patterns.ts';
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
	const records = [pref('Run the tests before pushing, rule one', 's1', 9), pref('Tests before every push, rule two', 's2', 5)];
	const input = habitInput(records, pattern(emptyHabitState(), [records[0]!]).patterns);
	const judged = judgeHabits(JSON.stringify({ patterns: [
		{ statement: 'Run tests before pushing', same: 'h1', cites: ['r1', 'r2', 'r9'], assistantSaid: ['r2'] },
		{ statement: 'Use token sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789', cites: ['r1'] },
		{ statement: 'Only the assistant said this', cites: ['r2'], assistantSaid: ['r2'] },
		{ statement: 'Points at a habit about tests that was never shown', same: 'h7', cites: ['r1'], replaces: 'h1' },
	], single: [{ statement: 'A one-session rule about tests', cites: ['r2'] }] }), input);
	assert.equal(judged.found.length, 3);
	assert.deepEqual(judged.found[0], { statement: 'Run tests before pushing', same: 'k1', cites: [records[0]!.id] });
	assert.deepEqual(judged.found[1]!.replaces, [{ key: 'k1' }]);
	// Several replaced at once, as ids or statements; empty entries are dropped.
	const several = judgeHabits(JSON.stringify({ patterns: [{ statement: 'One new routine for tests', cites: ['r1'], replaces: ['h1', 'the other half', '', 7] }] }), input);
	assert.deepEqual(several.found[0]!.replaces, [{ key: 'k1' }, { statement: 'the other half' }]);
	assert.equal(judged.found[1]!.same, undefined);
	assert.deepEqual(judged.setAside, { 'unknown record': 1, 'said by the assistant': 2, statement: 1, 'no records': 1, 'unknown habit': 1 });
	assert.throws(() => judgeHabits('not json', input), /habits/u);
	assert.throws(() => judgeHabits('[]', input), /habits/u);
});

test('join: the same pattern found again keeps its key and gathers the new records; a replacement is only claimed', () => {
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
	// Only claimed: the list is not touched until profile.ts judges and carries it out (convention 17).
	assert.deepEqual(state.patterns.map((p) => p.statement), ['Again', 'New routine']);
	const other = pattern(emptyHabitState(), [a!]);
	const byText = joinFound(other, 'local', [{ statement: 'Old way', cites: [b!.id] }, { statement: 'New way', cites: [c!.id], replaces: [{ statement: 'old way.' }] }]);
	assert.equal(byText.size, 1);
	// One routine the model had kept as two is replaced as a whole.
	const halves = emptyHabitState();
	joinFound(halves, 'local', [{ statement: 'Stage on main first', cites: [a!.id] }, { statement: 'Stage with a rollback check', cites: [b!.id] }]);
	const both = joinFound(halves, 'local', [{ statement: 'Deploy from release branches', cites: [c!.id], replaces: halves.patterns.map((p) => ({ key: p.key })) }]);
	assert.equal(both.size, 2);
	assert.deepEqual(halves.patterns.map((p) => p.statement), ['Stage on main first', 'Stage with a rollback check', 'Deploy from release branches']);
	assert.deepEqual(other.patterns.map((p) => p.statement).sort(), ['New way', 'Old way', 'Run the full check before opening a PR']);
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

test('state: anything malformed is read as none, so the next run reads everything again', () => {
	assert.equal(parseHabitState(undefined), undefined);
	assert.equal(parseHabitState({ version: 2, read: {}, patterns: [] }), undefined);
	assert.equal(parseHabitState({ version: 1, read: { local: { watermark: 'x', backlog: [] } }, patterns: [] }), undefined);
	assert.equal(parseHabitState({ version: 1, read: {}, patterns: [{ key: 'k', owner: 'local', statement: 'ok rule', cites: [], state: 'odd' }] }), undefined);
	assert.ok(parseHabitState({ version: 1, read: { local: { watermark: 3, backlog: ['a'] } }, patterns: [{ key: 'k', owner: 'local', statement: 'ok rule', cites: ['a'] }] }));
});

// T5: what the reply says about each pattern, and what the host checks of it (design doc "T5 实现约定" 5, 6, 7, 10, 11).
test('a reply\'s one-off is set aside; category and scope are read as given, anything else ignored, its numbers included', () => {
	const records = [pref('Use pnpm for installs', 's1', 9), pref('Installs go through pnpm', 's2', 5)];
	const input = habitInput(records, []);
	const judged = judgeHabits(JSON.stringify({ patterns: [
		{ statement: 'Use pnpm for installs', cites: ['r1', 'r2'], lasting: true, category: 'tools', scope: 'anywhere', sessions: 99, days: 40, applies: 'global' },
		{ statement: 'Use pnpm for this one install', cites: ['r1'], lasting: false, category: 'tools' },
		{ statement: 'pnpm installs, maybe', cites: ['r2'], lasting: 'yes', category: 'packages', scope: 'everywhere' },
	] }), input);
	assert.deepEqual(judged.found, [
		{ statement: 'Use pnpm for installs', cites: [records[0]!.id, records[1]!.id], category: 'tools', scope: 'anywhere' },
		{ statement: 'pnpm installs, maybe', cites: [records[1]!.id] },
	], 'that it calls one lasting lets nothing in (F43); an unknown category or scope is no answer; numbers are never read (I1)');
	assert.deepEqual(judged.setAside, { 'one-off': 1 });
	// The host counts, whatever the reply claimed: two sessions.
	const state = emptyHabitState();
	joinFound(state, 'local', judged.found);
	assert.equal(state.patterns[0]!.category, 'tools');
	assert.equal(state.patterns[0]!.scope, 'anywhere');
	assert.equal(countPattern(state.patterns[0]!, new Map(records.map((m) => [m.id, m])), new Set(), bookOf(records)).habit.sessions, 2);
	// A later reply without an answer keeps the last one; a new answer replaces it.
	joinFound(state, 'local', [{ statement: 'Use pnpm for installs', same: state.patterns[0]!.key, cites: [records[0]!.id] }]);
	assert.equal(state.patterns[0]!.category, 'tools');
	joinFound(state, 'local', [{ statement: 'Use pnpm for installs', same: state.patterns[0]!.key, cites: [records[0]!.id], category: 'process' }]);
	assert.equal(state.patterns[0]!.category, 'process');
	assert.match(HABIT_PROMPT, /"lasting":true,"category":"process","scope":"anywhere"/u);
});

test('a statement shares a word with a record it cites, or is set aside; one that a record in another language may say is kept unchecked', () => {
	assert.equal(wordedFrom('Run the full check before a PR', ['Always run npm run check first']), 'same');
	assert.equal(wordedFrom('Deploy to production on Fridays', ['Always run npm run check first']), 'other', 'adds what its records do not say');
	assert.equal(wordedFrom('The user prefers that, always', ['The user would always use it']), 'not compared', 'only common words: nothing to compare');
	assert.equal(wordedFrom('提交前先跑完整检查', ['Always run npm run check first']), 'not compared', 'Chinese over English records');
	assert.equal(wordedFrom('提交前先跑完整检查', ['用户希望提交前跑检查', 'Run the check']), 'same', 'CJK pairs');
	assert.equal(wordedFrom('周五才部署', ['提交前跑检查']), 'other', 'CJK with nothing in common');
	// F42: an English name in a Chinese sentence does not make it comparable with English, nor its missing word another statement.
	assert.equal(wordedFrom('装包一律用 pnpm，不用 npm', ['Install dependencies with corepack']), 'not compared', 'mixed over English');
	assert.equal(wordedFrom('Reply in English', ['用户希望用 PostgreSQL 存数据']), 'not compared', 'English over mixed');
	assert.equal(wordedFrom('装包一律用 pnpm', ['Always install with pnpm']), 'same', 'a word in common is one in any language');
	assert.equal(wordedFrom('装包一律用 pnpm', ['周五才部署到 staging']), 'other', 'mixed over mixed');
	assert.equal(wordedFrom('提交前先跑完整检查', ['周五才部署', 'Run the check']), 'not compared', 'one record may say it');
	assert.equal(wordedFrom('提交前先跑完整检查', ['周五才部署', '端口改成八千']), 'other', 'none does');
	assert.equal(wordedFrom('提交前先跑完整检查', []), 'not compared');
	const records = [pref('Run the check before a PR', 's1', 9), pref('Run the check before pushing', 's2', 5)];
	const judged = judgeHabits(JSON.stringify({ patterns: [
		{ statement: 'Run the check before a PR', cites: ['r1', 'r2'] },
		{ statement: 'Deploy on Fridays only', cites: ['r1'] },
		{ statement: '提交前先跑检查', cites: ['r2'] },
	] }), habitInput(records, []));
	assert.deepEqual(judged.found.map((f) => f.statement), ['Run the check before a PR', '提交前先跑检查']);
	assert.deepEqual(judged.setAside, { 'statement not in its records': 1 });
	assert.equal(judged.notCompared, 1);
});

test('habits are found in the person\'s words, not in what a tool reported; habits in the profile are marked resident in the input', () => {
	const tool = pref('Tests run with npm test', 's1', 3, { evidence: { basis: 'tool_observation', method: 'local', sourceId: 'progress:s1:1', at: ago(3) } });
	const said = pref('Run npm test before pushing', 's2', 3);
	assert.deepEqual(habitMaterial([tool, said], new Set()).map((m) => m.id), [said.id]);
	const state = pattern(pattern(emptyHabitState(), [said]), [said], 'Another habit', 'k2');
	const input = JSON.parse(habitInput([said], state.patterns, undefined, new Set(['k2'])).input) as { habits: unknown[] };
	assert.deepEqual(input.habits, [{ id: 'h1', statement: 'Run the full check before opening a PR' }, { id: 'h2', statement: 'Another habit', resident: true }]);
});

test('the list\'s new working fields are read wide: one that does not read is dropped, never the list', () => {
	const state = pattern(emptyHabitState(), [pref('x', 's1', 3)]);
	Object.assign(state.patterns[0]!, { category: 'snacks', scope: 'galaxy', dismissedOn: 'yesterday', dismissedAt: 'November 30, 2026', dismissedRev: 'two' });
	const parsed = parseHabitState(JSON.parse(JSON.stringify(state)))!;
	assert.ok(parsed, 'still read');
	assert.deepEqual(Object.keys(parsed.patterns[0]!).sort(), ['cites', 'key', 'owner', 'statement']);
	Object.assign(state.patterns[0]!, { category: 'format', scope: 'project', dismissedOn: '2026-11-30', dismissedAt: '2026-11-30T12:00:00.000Z', dismissedRev: 2 });
	assert.deepEqual(parseHabitState(JSON.parse(JSON.stringify(state)))!.patterns[0], state.patterns[0]);
});

test('every statement of theirs that stands gets a pattern of its own, but for one a line in the profile speaks for and one too long to be a line', () => {
	const own = (content: string, session: string) => { const m = pref(content, session, 5); return { ...m, evidence: { ...m.evidence!, basis: 'user_statement' as const, sourceId: `user:${session}` } }; };
	const [stated, read, unread, open, long] = ['stated before', 'read by the check', 'cited, and not read', 'on its own', 'long '.repeat(300)].map((text, i) => own(text, `s${i}`)) as [DurableMemory, DurableMemory, DurableMemory, DurableMemory, DurableMemory];
	const line = (key: string, basis: 'explicit' | 'inferred', cites: DurableMemory[]): DurableMemory => pref(`line ${key}`, 'x', 4, { id: habitId('local', key), habit: { key, cites: cites.map((m) => m.id), sessions: 1, days: 1, lastAt: ago(5) },
		profile: { basis, applies: 'global', version: 1, since: ago(4) } });
	const state = emptyHabitState(), all = [stated, read, unread, open, long, pref('from a summary', 's9', 5)], lines = [line('k1', 'explicit', [stated]), line('k2', 'inferred', [read, unread])];
	pattern(state, [stated], 'line k1', 'k1');
	pattern(state, [read, unread], 'line k2', 'k2').patterns[1]!.check = { heard: [read.id] };
	const run = () => carryStated(state, all, new Map([...all, ...lines].map((m) => [m.id, m])), new Set(), bookOf(all));
	run();
	const made = state.patterns.slice(2);
	assert.deepEqual(made.map((p) => [p.statement, p.cites, p.own]), [[unread.content, [unread.id], true], [open.content, [open.id], true]]);
	run();
	assert.deepEqual(state.patterns.slice(2), made, 'once');
});

// Up to 0.16.1 such a line ended for every project when they changed their mind in one; nobody is to say theirs again for that (K120).
test('what an older release took out everywhere with a line is asked about anew where nothing took its place', () => {
	const own = (content: string, scope: string, daysAgo: number, extra: Partial<DurableMemory> = {}) => { const m = pref(content, `${scope}${daysAgo}`, daysAgo, { scope, ...extra }); return { ...m, evidence: { ...m.evidence!, basis: 'user_statement' as const, sourceId: `user:${scope}${daysAgo}` } }; };
	const p2 = own('Use yarn', '/p', 2), q2 = own('Use yarn', '/q', 2), [p, q, r] = ['/p', '/q', '/r'].map((scope) => own('Use npm', scope, 9)) as [DurableMemory, DurableMemory, DurableMemory];
	const went = (m: DurableMemory, by: DurableMemory): DurableMemory => ({ ...m, status: 'forgotten', supersededBy: by.id });
	const line = (key: string, cites: DurableMemory[], applies: string, extra: Partial<DurableMemory> = {}, words?: Record<string, string>): DurableMemory => pref(`line ${key}`, 'x', 4, { id: habitId('local', key),
		habit: { key, cites: cites.map((m) => m.id), sessions: 1, days: 1, lastAt: ago(5), ...(words ? { words } : {}) }, profile: { basis: 'explicit', applies, version: 1, since: ago(4) }, ...extra });
	const asked = (records: DurableMemory[], newer: DurableMemory, words?: Record<string, string>, applied?: string) => {
		const state = emptyHabitState(), older = line('k1', [p, q, r], 'global', { status: 'forgotten', supersededBy: newer.id }, words);
		state.patterns.push({ key: 'k2', owner: 'local', statement: newer.content, cites: [...newer.habit?.cites ?? []] });
		const past = { broughtBackAt: () => undefined, wentWith: () => undefined, profileBefore: () => applied ? { basis: 'explicit' as const, applies: applied, version: 1, since: ago(4) } : undefined };
		carryStated(state, records.filter((m) => m.status !== 'forgotten'), new Map([...records, older, newer].map((m) => [m.id, m])), new Set(), bookOf(records), past);
		return state.patterns.slice(1).map((one) => one.cites);
	};
	const inOne = line('k2', [p2], '/p'), inTwo = line('k2', [p2, q2], 'global');
	assert.deepEqual(asked([went(p, p2), q, r, p2], inOne), [[q.id], [r.id]], 'changed in one of three');
	assert.deepEqual(asked([went(p, p2), went(q, q2), r, p2, q2], inTwo), [[r.id]], 'in two of three');
	assert.deepEqual(asked([p, q, r, p2], inOne), [[q.id], [r.id]], 'not where the newer one rests, though learning left the older record');
	const { habit: _habit, profile: _profile, ...put } = inOne, corrected: DurableMemory = { ...put, scope: '/p', evidence: { basis: 'manual_correction', method: 'manual', sourceId: 'manual:1', at: ago(1) } };
	assert.deepEqual(asked([went(p, p2), q, r], corrected, undefined, '/p'), [[q.id], [r.id]], 'the newer one put right since');
	assert.deepEqual(asked([went(p, p2), q, r], corrected, undefined, 'global'), [], 'put right where it held everywhere');
	assert.deepEqual(asked([went(p, p2), q, r, p2], inOne, { [p.id]: 'x' }), [], 'a line this release wrote: it goes on by itself where it still holds');
});

test('a statement of theirs the habit call puts under a line of the profile does not join it, nor does what it says of the two count: it is asked about for itself', () => {
	const old = pref('an old one', 's1', 20), m = pref('said since', 's2', 5), own = { ...m, evidence: { ...m.evidence!, basis: 'user_statement' as const } };
	const line = (key: string): DurableMemory => pref(`line ${key}`, 'x', 4, { id: habitId('local', key), habit: { key, cites: [old.id], sessions: 1, days: 1, lastAt: ago(5) }, profile: { basis: 'inferred', applies: 'global', version: 1, since: ago(4) } });
	const state = pattern(pattern(emptyHabitState(), [old], 'line k1', 'k1'), [old], 'line k2', 'k2'), byId = new Map([old, own, line('k1'), line('k2')].map((x) => [x.id, x]));
	const claims = joinFound(state, 'local', [{ statement: 'line k1', same: 'k1', cites: [own.id], replaces: [{ key: 'k2' }] }], byId);
	assert.deepEqual([state.patterns.map((p) => p.cites), [...claims]], [[[old.id], [old.id]], []]);
	assert.deepEqual([...joinFound(state, 'local', [{ statement: 'line k1', same: 'k1', cites: [old.id], replaces: [{ key: 'k2' }] }], byId)], [['k2', 'k1']], 'control');
});

test('a statement put aside before a run had read it is asked about too, not one from before the line, nor where a rule took its place (K111, K124)', () => {
	const said = (content: string, daysAgo: number, by?: DurableMemory) => { const m = pref(content, `s${daysAgo}`, daysAgo, by ? { status: 'forgotten', supersededBy: by.id, updatedAt: by.createdAt } : {}); return { ...m, evidence: { ...m.evidence!, basis: 'user_statement' as const } }; };
	const now = said('Use bun for this one', 2), aside = said('Use yarn', 3, now), rested = said('Use npm', 9);
	for (const [since, rule, asked] of [[8, false, true], [1, false, false], [8, true, false]] as const) {
		const state = pattern(emptyHabitState(), [rested], 'Use npm', 'k1');
		state.patterns.push({ key: 'k2', owner: 'local', own: true, statement: now.content, cites: [now.id], check: { heard: [now.id], ...(rule ? { says: { session: 's2', text: now.content } } : {}) } });
		const line = { ...pref('Use npm', 's0', 8), id: habitId('local', 'k1'), habit: { key: 'k1', cites: [rested.id], sessions: 1, days: 1, lastAt: ago(8) }, profile: { version: 1, basis: 'explicit' as const, applies: 'global', since: ago(since) } } as DurableMemory;
		carryStated(state, [now, rested], new Map([now, aside, rested, line].map((m) => [m.id, m])), new Set(), dayBook([], new Set()));
		assert.deepEqual(state.patterns.filter((p) => p.cites.includes(aside.id)).map((p) => [p.statement, p.holds]), asked ? [['Use yarn', [aside.id]]] : [], `${since} ${rule}`);
	}
});

test('an entry rests on the record its statement gave way from, over however many steps; another wording of the same is no step (K68)', () => {
	const said = (content: string, daysAgo: number, extra: Partial<DurableMemory> = {}) => { const m = pref(content, `s${daysAgo}`, daysAgo, extra); return { ...m, evidence: { ...m.evidence!, basis: 'user_statement' as const } }; };
	const now = said('Releases go out on Fridays', 1), went = (by: DurableMemory, same = false) => ({ status: 'forgotten' as const, supersededBy: by.id, ...(same ? { sameAs: by.id } : {}) });
	const later = said('Releases go out on Mondays', 5, went(now)), wording = said('Mondays are for releases', 5, went(later, true)), first = said('Releases go out on Tuesdays', 9, went(later)), twin = said('On Fridays releases go out', 2, went(now, true));
	const before = said('Releases go out on Thursdays', 7, went(twin));
	for (const [cited, rests, holds] of [[later, later, true], [first, later, true], [wording, later, true], [twin, twin, false], [before, before, true]] as const) {
		const state = pattern(emptyHabitState(), [cited], 'Release on a fixed day'), entry = { ...pref('Release on a fixed day', 's0', 3), id: habitId('local', 'k1'), habit: { cites: [], sessions: 3, days: 3, lastAt: ago(1) }, profile: { version: 1, basis: 'inferred', applies: '/p' } } as unknown as DurableMemory;
		splitReplaced(state, new Map([now, later, wording, first, twin, before, entry].map((m) => [m.id, m])));
		const [p] = state.patterns;
		assert.deepEqual([p!.cites, p!.holds], [[rests.id], holds ? [rests.id] : undefined], cited.content);
	}
});
