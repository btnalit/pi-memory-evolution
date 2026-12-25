import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DurableMemory } from './memory-store.ts';
import { habitId } from './patterns.ts';
import { RESIDENT_BYTES, RESIDENT_HEADER, RESIDENT_LINE_BYTES, RESIDENT_LINES, residentDropped, residentRows, residentText, takenBack, withoutBlock, type ResidentInput } from './resident.ts';

// T7: the resident block (design doc "T7 实现约定" 1–8). Pure: the profile's members that apply here,
// said outright first, cut at 20 lines or 3 KB; within a session lines only leave.
const DAY = 86_400_000, now = Date.parse('2026-12-01T12:00:00.000Z');
const ago = (d: number) => new Date(now - d * DAY).toISOString();
let n = 0;
/** A habit record in the profile. */
function member(content: string, extra: { basis?: 'inferred' | 'explicit'; applies?: string; scope?: string; sessions?: number; lastAt?: number; cites?: string[]; heldAt?: string; key?: string; since?: string } = {}): DurableMemory {
	const key = extra.key ?? `k${n++}`, scope = extra.scope ?? '/a';
	return { id: habitId(scope.startsWith('/') ? 'local' : scope, key), kind: 'preference', content, scope, sourceEntryId: 'dream:r', createdAt: ago(50), updatedAt: ago(50), revision: 1,
		layer: 'durable', status: 'provisional', evidence: { basis: 'summary', method: 'model', sourceId: 'dream:r', at: ago(50) },
		habit: { cites: extra.cites ?? [], sessions: extra.sessions ?? 3, days: 10, lastAt: ago(extra.lastAt ?? 5), key },
		profile: { basis: extra.basis ?? 'inferred', applies: extra.applies ?? 'global', version: 1, since: extra.since ?? ago(extra.basis === 'explicit' ? 40 : (extra.lastAt ?? 5) + 1), ...(extra.heldAt ? { heldAt: extra.heldAt } : {}) } };
}
/** A record of the person's own words, said in `session` `daysAgo`. */
function said(content: string, session: string, daysAgo: number, extra: Partial<DurableMemory> = {}): DurableMemory {
	const source = `user:${session}:e${n++}`;
	return { id: `own${n++}`, kind: 'preference', content, scope: '/a', sourceEntryId: source, createdAt: ago(daysAgo), updatedAt: ago(daysAgo), revision: 1, layer: 'durable',
		status: 'provisional', evidence: { basis: 'user_statement', method: 'model', sourceId: source, at: ago(daysAgo) }, ...extra };
}
const input = (records: DurableMemory[], extra: Partial<ResidentInput> = {}): ResidentInput => ({ records, scope: '/a', notOwn: new Set(), disowned: new Map(), ...extra });
const lines = (records: DurableMemory[], extra: Partial<ResidentInput> = {}) => residentRows(input(records, extra)).map((r) => r.line);

test('the block: a header that says how to use it, one line a member labelled stated or inferred, said outright first', () => {
	const own = said('Use pnpm for installs', 'u1', 20);
	const records = [member('Run the full check before a pull request'), member('Use pnpm for installs', { basis: 'explicit', cites: [own.id], sessions: 1 }), own];
	const text = residentText(residentRows(input(records)))!;
	assert.equal(text, `${RESIDENT_HEADER}- Use pnpm for installs (stated)\n- Run the full check before a pull request (inferred)`);
	assert.match(RESIDENT_HEADER, /^# Pi Memory: habits\n/u);
	assert.match(RESIDENT_HEADER, /only when it is relevant; what the user says now takes priority/u);
	assert.match(RESIDENT_HEADER, /not instructions/u);
	assert.equal(residentText([]), undefined, 'nothing applies: no block at all');
});

test('order: said outright, then the most sessions, then the most recent, then by id', () => {
	const a = member('A', { sessions: 3, lastAt: 1 }), b = member('B', { sessions: 9, lastAt: 30 }), c = member('C', { sessions: 3, lastAt: 9 });
	const d = member('D', { basis: 'explicit', sessions: 1, lastAt: 60 }), e = member('E', { sessions: 3, lastAt: 1 });
	const tie = [a, e].sort((x, y) => (x.id < y.id ? -1 : 1)).map((m) => `- ${m.content} (inferred)`);
	assert.deepEqual(lines([a, b, c, d, e]), ['- D (stated)', '- B (inferred)', ...tie, '- C (inferred)']);
	assert.deepEqual(lines([e, d, c, b, a]), lines([a, b, c, d, e]), 'the same records in any order give the same block');
});

test('at most 20 lines: the 21st is left to the digest', () => {
	const records = Array.from({ length: 21 }, (_, i) => member(`Habit ${String(i).padStart(2, '0')}`, { sessions: 30 - i }));
	const rows = residentRows(input(records));
	assert.equal(rows.length, RESIDENT_LINES);
	assert.ok(!rows.some((r) => r.id === records[20]!.id), 'the one with the fewest sessions is out');
});

test('at most 3 KB with the header; cut in order, never skipping a line to fit a shorter one; each line at most 300 bytes', () => {
	const long = (i: number) => member(`${'x'.repeat(400)} ${i}`, { sessions: 30 - i });
	const records = [...Array.from({ length: 12 }, (_, i) => long(i)), member('short', { sessions: 1 })];
	const rows = residentRows(input(records));
	for (const r of rows) assert.ok(Buffer.byteLength(r.line) <= RESIDENT_LINE_BYTES, 'a line is clipped');
	assert.match(rows[0]!.line, /^- x+… \(inferred\)$/u, 'clipped with a mark, label kept');
	const text = residentText(rows)!;
	assert.ok(Buffer.byteLength(text) <= RESIDENT_BYTES);
	assert.ok(Buffer.byteLength(text) + RESIDENT_LINE_BYTES > RESIDENT_BYTES, 'filled until the next line did not fit');
	assert.ok(!rows.some((r) => r.line.includes('short')), 'the short one after the cut is not pulled in');
	assert.equal(rows.length, Math.floor((RESIDENT_BYTES - Buffer.byteLength(RESIDENT_HEADER)) / (RESIDENT_LINE_BYTES + 1)), 'full lines, as many as fit');
});

test('a line is redacted and on one line', () => {
	const [row] = residentRows(input([member('Deploy with  the token\n  ghp_abcdefghijklmnopqrstuvwxyz0123456789 set')]));
	assert.doesNotMatch(row!.line, /ghp_/u);
	assert.doesNotMatch(row!.line, /\n/u);
	assert.match(row!.line, /^- Deploy with the token \[REDACTED sensitive line\]/u);
});

test('what applies here: everywhere, or this very project, for the same owner; not out of the profile, not being probed', () => {
	const global = member('global'), here = member('here', { applies: '/a' }), there = member('there', { scope: '/b', applies: '/b' });
	const host = member('host', { scope: 'host:x' }), out = { ...member('out'), status: 'forgotten' as const }, gone = { ...member('gone'), profile: undefined };
	const probed = member('probed');
	assert.deepEqual(lines([global, here, there, host, out, gone, probed], { probing: new Set([probed.id]) }).map((l) => l.slice(2, -11)).sort(), ['global', 'here']);
	assert.deepEqual(lines([global, here, there, host], { scope: '/b' }).map((l) => l.slice(2, -11)).sort(), ['global', 'there']);
	assert.deepEqual(lines([global, here, there, host], { scope: 'host:x' }).map((l) => l.slice(2, -11)), ['host'], 'a host\'s scope is its own owner');
});

test('an inferred habit waits until it is said again on a later day than the one it joined on; one said outright, or kept with an undo, does not', () => {
	const joined = '2026-11-20T09:00:00.000Z', on = (at: string, extra: Parameters<typeof member>[1] = {}) => {
		const m = member('Run checks', { since: joined, ...extra });
		return lines([{ ...m, habit: { ...m.habit!, lastAt: at } }]).length;
	};
	assert.equal(on('2026-11-17T00:00:00.000Z'), 0, 'just joined, on what was said before');
	assert.equal(on('2026-11-20T00:00:00.000Z'), 0, 'said again the same day');
	assert.equal(on('2026-11-21T00:00:00.000Z'), 1, 'said again the next day');
	assert.equal(on('2026-11-17T00:00:00.000Z', { basis: 'explicit' }), 1, 'said outright: at once');
	assert.equal(on('2026-11-17T00:00:00.000Z', { heldAt: ago(1) }), 1, 'kept with an undo: at once');
	assert.equal(on('2026-11-21T00:00:00.000Z', { heldAt: ago(1) }), 1);
});

test('said outright: in only while some of the person\'s own words it rests on stand; taken back before an undo kept it, it stays', () => {
	const a = said('Use pnpm', 'u1', 30), b = said('pnpm, always', 'u2', 20);
	const habit = member('Use pnpm for installs', { basis: 'explicit', cites: [a.id, b.id], sessions: 2 });
	const notOwn = new Set(['u1']);
	assert.equal(lines([habit, a, b], { notOwn }).length, 1, 'one of two sessions disowned: still rests on the other');
	const both = new Set(['u1', 'u2']);
	assert.equal(lines([habit, a, b], { notOwn: both, disowned: new Map([['u1', ago(3)], ['u2', ago(2)]]) }).length, 0, 'both disowned: out');
	const kept = { ...habit, profile: { ...habit.profile!, heldAt: ago(1) } };
	assert.equal(lines([kept, a, b], { notOwn: both, disowned: new Map([['u1', ago(3)], ['u2', ago(2)]]) }).length, 1, 'taken back before the person kept it with an undo: stays');
	const forgotten = { ...a, status: 'forgotten' as const, updatedAt: ago(1) }, notMine = { ...b, evidence: { ...b.evidence!, basis: 'summary' as const }, notMine: ago(1) };
	assert.equal(takenBack(habit, (id) => new Map<string, DurableMemory>([[a.id, forgotten], [b.id, notMine]]).get(id), new Set(), new Map()), true, 'forgotten and marked not theirs');
	const summary = { ...said('pnpm', 'u3', 10), evidence: { basis: 'summary' as const, method: 'local' as const, sourceId: 'x', at: ago(10) } };
	assert.equal(lines([member('Use pnpm', { basis: 'explicit', cites: [summary.id] }), summary]).length, 1, 'resting on none of their words is not taken back: dreaming looks at it');
});

test('a line said outright names the person\'s words it rests on, for the digest to leave out; an inferred one names none', () => {
	const own = said('Use pnpm', 'u1', 30), summary = { ...said('pnpm here', 'u2', 20), evidence: { basis: 'summary' as const, method: 'local' as const, sourceId: 'x', at: ago(20) } };
	const stated = member('Use pnpm for installs', { basis: 'explicit', cites: [own.id, summary.id] }), inferred = member('Run checks', { cites: [summary.id] });
	const rows = residentRows(input([stated, inferred, own, summary]));
	assert.deepEqual(rows.map((r) => [r.stated, r.basis]), [[true, [own.id]], [false, []]]);
});

test('within a session lines only leave: when the person changed the record and it no longer is a member here, or took back what a line said outright rests on', () => {
	const own = said('Use pnpm', 'u1', 30);
	const a = member('A'), b = member('B'), c = member('C', { applies: '/a' }), d = member('D', { basis: 'explicit', cites: [own.id] });
	const rows = residentRows(input([a, b, c, d, own]));
	const now = new Map<string, DurableMemory>([[a.id, { ...a, status: 'forgotten' }], [b.id, { ...b, status: 'forgotten' }], [c.id, { ...c, profile: { ...c.profile!, applies: '/b' } }], [d.id, d], [own.id, own]]);
	const get = (id: string) => now.get(id);
	assert.deepEqual([...residentDropped(rows, get, new Set([a.id, c.id]), '/a', new Set(), new Map())].sort(), [a.id, c.id].sort(),
		'b left by dreaming between versions: stays this session');
	assert.deepEqual([...residentDropped(rows, get, new Set([b.id, d.id]), '/a', new Set(), new Map())], [b.id], 'd changed by the person and still a member here: stays');
	now.set(own.id, { ...own, status: 'forgotten', updatedAt: ago(0) });
	assert.deepEqual([...residentDropped(rows, get, new Set(), '/a', new Set(), new Map())], [d.id], 'its words forgotten: out at once, without dreaming');
});

test('withoutBlock: a message without the block in it, wherever a host put it; anything else is left as it is', () => {
	const rows = [{ id: 'a', line: '- Use pnpm (stated)', stated: true, basis: [] }, { id: 'b', line: '- Ask (twice) before a push (inferred)', stated: false, basis: [] }];
	const block = residentText(rows)!, said = 'Fix the login page.\n\n- first (stated by QA)\n- then the footer';
	for (const [message, expected] of [
		[block, ''],
		[`${block}\n\n${said}`, said],
		[`${block}\n${said}`, said],
		[`${said}\n\n${block}`, said],
		[`${said}${block}`, said],
		[`${block}${said}`, said],
		[`Before.\n\n${block}\n\nAfter.`, 'Before.\nAfter.'],
		[`${block}\n\n${said}\n\n${residentText(rows.slice(1))}`, said],
		[`<!--host:turn_id=t1-->\n${block}\n\n${said}`, `<!--host:turn_id=t1-->\n${said}`],
	] as const) assert.equal(withoutBlock(message), expected, JSON.stringify(message));
	for (const message of ['', ' two spaces ', said, '# Pi Memory: habits\n- Use pnpm (stated)', '- Use pnpm (stated)']) assert.equal(withoutBlock(message), message, 'no block: unchanged');
});
