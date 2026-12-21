import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DurableMemory } from './memory-store.ts';
import { fingerprint } from './privacy.ts';
import { appliesOf, clockOf, dayBook, EXIT_FLOOR_DAYS, EXIT_RECENT_GAPS, GLOBAL, ownSession, standing, type SourceDay } from './data-days.ts';
import { countPattern } from './patterns.ts';

const day = (d: number) => new Date(Date.UTC(2026, 10, d)).toISOString().slice(0, 10);
const src = (session: string, scope: string, d: number): SourceDay => ({ session, scope, day: day(d) });
/** Days 1..n as a clock. */
const days = (n: number, from = 1) => Array.from({ length: n }, (_, i) => day(from + i));

test('data days: a session counts once, on its first day; sessions that are not the person\'s are not counted', () => {
	const book = dayBook([src('s1', '/a', 3), src('s1', '/a', 1), src('s1', '/a', 2), src('s2', '/a', 2), src('bot', '/a', 5), src('gone', '/a', 6)],
		new Set(['bot', 'gone']));
	assert.equal(book.firstDay.get('s1'), day(1), 'a session summarized on three days started on the first');
	assert.equal(book.firstDay.get('s2'), day(2));
	assert.ok(!book.firstDay.has('bot') && !book.firstDay.has('gone'), 'an automated or disowned session has no day');
	assert.deepEqual(book.byScope.get('/a'), [day(1), day(2), day(3)], 'every day an own session worked is a data day; theirs are not');
	assert.ok(ownSession('s1', new Set(['bot'])) && !ownSession('bot', new Set(['bot'])));
});

test('data days: each project keeps its own clock; the global clock is the union of the owner\'s', () => {
	const book = dayBook([src('a1', '/a', 1), src('a2', '/a', 4), src('b1', '/b', 2), src('b2', '/b', 4), src('t1', 'tenant-a', 3)], new Set());
	assert.deepEqual(clockOf(book, '/a', ['/a', '/b']), [day(1), day(4)]);
	assert.deepEqual(clockOf(book, '/b', ['/a', '/b']), [day(2), day(4)]);
	assert.deepEqual(clockOf(book, GLOBAL, ['/a', '/b']), [day(1), day(2), day(4)], 'the same day in two projects is one data day');
	assert.deepEqual(clockOf(book, GLOBAL, ['tenant-a']), [day(3)], 'a host member is timed by its own days only');
	assert.deepEqual(clockOf(book, '/c', ['/a']), [], 'a project nobody worked in has no days');
});

test('applies: one project gives that project; several, a host member or legacy imports give global', () => {
	assert.equal(appliesOf(['/a', '/a']), '/a');
	assert.equal(appliesOf(['/a', '/b']), GLOBAL);
	assert.equal(appliesOf(['C:\\work\\a']), 'C:\\work\\a');
	assert.equal(appliesOf(['tenant-a']), GLOBAL, 'a host member scope has no projects');
	assert.equal(appliesOf(['legacy']), GLOBAL);
	assert.equal(appliesOf([]), GLOBAL);
});

test('exit line: max(14, 2 × the longest of the last 6 gaps), in data days', () => {
	const clock = days(200);
	assert.deepEqual(standing([day(1)], clock.slice(0, 15)), { absent: 14, exitLine: EXIT_FLOOR_DAYS, gone: false }, 'one evidence day: no gap, the floor');
	assert.deepEqual(standing([day(1)], clock.slice(0, 16)), { absent: 15, exitLine: EXIT_FLOOR_DAYS, gone: true });
	assert.equal(standing([], clock.slice(0, 3)).exitLine, EXIT_FLOOR_DAYS, 'no evidence day: the floor');
	// One unusually long break (30 data days), then short gaps of 2.
	const long = [day(1), day(31), day(33), day(35), day(37), day(39), day(41)];
	assert.equal(long.length - 1, EXIT_RECENT_GAPS);
	assert.equal(standing(long, clock.slice(0, 42)).exitLine, 60, `the long gap is among the last ${EXIT_RECENT_GAPS}`);
	const pushed = [...long, day(43)];
	assert.equal(standing(pushed, clock.slice(0, 44)).exitLine, EXIT_FLOOR_DAYS, `${EXIT_RECENT_GAPS} later gaps push it out`);
	// Gaps and absence skip days nobody worked.
	const sparse = [day(1), day(5), day(30), day(31), day(60)];
	assert.deepEqual(standing([day(1), day(30)], sparse), { absent: 2, exitLine: EXIT_FLOOR_DAYS, gone: false }, '29 calendar days, 2 data days');
	const busy = days(100);
	assert.equal(standing([day(1), day(21)], busy).exitLine, 40, 'a gap of 20 worked days sets a line of 40');
});

let n = 0;
function rec(content: string, session: string, d: number, scope = '/a', extra: Partial<DurableMemory> = {}): DurableMemory {
	const at = `${day(d)}T09:00:00.000Z`, source = `compact:${session}:e${n}`;
	return { id: fingerprint(`${content}:${n++}`), kind: 'preference', content, scope, sourceEntryId: source, createdAt: at, updatedAt: at,
		revision: 1, layer: 'durable', status: 'provisional', evidence: { basis: 'summary', method: 'local', sourceId: source, at }, ...extra };
}
const count = (records: DurableMemory[], sources: SourceDay[], notOwn: ReadonlySet<string> = new Set()) =>
	countPattern({ key: 'k', owner: 'local', statement: 'x', cites: records.map((m) => m.id) }, new Map(records.map((m) => [m.id, m])), notOwn, dayBook(sources, notOwn));

test('count: a session counts on its first day; a project habit is timed by its project only; a global one by all', () => {
	// s1 started on day 1 and was summarized again on day 9: day 1 is its day.
	const said = [rec('x', 's1', 9, '/a', { seen: [['s1', day(9)]] }), rec('x', 's2', 5), rec('x', 's3', 12)];
	const sources = [src('s1', '/a', 1), src('s1', '/a', 9), src('s2', '/a', 5), src('s3', '/a', 12)];
	const a = count(said, sources);
	assert.deepEqual(a.evidence, [day(1), day(5), day(12)]);
	assert.equal(a.habit.days, 11, 'the span runs from the day s1 started');
	assert.equal(a.applies, '/a');
	assert.ok(a.pass);
	// Twenty days of work in /b afterwards: /a's habit is not absent for them.
	const inB = Array.from({ length: 20 }, (_, i) => src(`b${i}`, '/b', 13 + i));
	assert.equal(count(said, [...sources, ...inB]).standing.absent, 0);
	assert.ok(count(said, [...sources, ...inB]).pass);
	// The same habit said in /a and /b applies everywhere, so every day worked counts toward its absence.
	const both = [...said, rec('x', 's4', 12, '/b')];
	const global = count(both, [...sources, src('s4', '/b', 12), ...inB]);
	assert.equal(global.applies, GLOBAL);
	assert.deepEqual(global.standing, { absent: 20, exitLine: EXIT_FLOOR_DAYS, gone: true });
	assert.ok(!global.pass);
	// Disowning the sessions behind the /b work takes those days off the global clock.
	const disowned = new Set(inB.map((s) => s.session));
	assert.equal(count(both, [...sources, src('s4', '/b', 12), ...inB], disowned).standing.absent, 0);
});

test('count: a corrected record counts only sessions from the day of the correction on (F2)', () => {
	const corrected = rec('x', 's1', 1, '/a', { seen: [['s1', day(1)], ['s2', day(4)], ['s3', day(10)], ['s4', day(12)]],
		evidence: { basis: 'manual_correction', method: 'manual', sourceId: 'manual:x', at: `${day(10)}T08:00:00.000Z` } });
	const sources = [src('s1', '/a', 1), src('s2', '/a', 4), src('s3', '/a', 10), src('s4', '/a', 12)];
	assert.deepEqual(count([corrected], sources).evidence, [day(10), day(12)], 'what an older release carried over from the old text is not counted');
});
