import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MemoryStore, type DurableMemory } from './memory-store.ts';
import { mergeNotice, NOTICE_HELP, noticeChanges, noticeLine, noticeText, parseNoticeMarks, turnedDownText, type NoticeEvent } from './profile-notice.ts';
import type { ProfileHeader } from './profile.ts';
import { openDatabase } from './sqlite.ts';

// T9 (design doc "T9 实现约定" 1–9): the line each profile change is said in, and D.
const record = (id: string, content: string, basis: 'inferred' | 'explicit' = 'inferred', applies = '/p'): DurableMemory => ({
	id, scope: '/p', kind: 'preference', content, status: 'confirmed', revision: 2, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
	habit: { key: id, statement: content, cites: [], sessions: 3, days: 9, lastAt: '2026-01-09T00:00:00.000Z' }, profile: { basis, applies, version: 1, since: '2026-01-01T00:00:00.000Z' },
}) as unknown as DurableMemory;
const header = (applies: string, version: number, lists: Partial<ProfileHeader> = {}): ProfileHeader =>
	({ owner: 'local', applies, version, dataDays: ['2026-01-01', '2026-01-07'], added: [], removed: [], moved: [], ...lists });

test('a version is said with what it added and removed, and the command that undoes that very version', () => {
	const a = record('a', 'Run the full check before opening a pull request'), b = record('b', 'Use pnpm for installs'), c = record('c', 'Squash before merging');
	const e: NoticeEvent = { id: 'e1', kind: 'profile_version', header: header('/p', 3, { added: ['a', 'b'], removed: ['c'], moved: ['x'] }), after: [a, b, c] };
	assert.equal(noticeLine(e), 'Profile version 3 (this project): added "Run the full check before opening a pull request", "Use pnpm for installs"; removed "Squash before merging"; 1 moved. Undo: /memory profile undo 3');
	const g: NoticeEvent = { ...e, header: header('global', 5, { removed: ['c'] }) };
	assert.equal(noticeLine(g), 'Profile version 5 (everywhere): removed "Squash before merging". Undo: /memory profile undo 5 global', 'everywhere\'s clock is named in the command');
});

test('a change between versions is said with its event id; one said outright is tagged, one made stated says so', () => {
	const said = record('s', 'Always use pnpm for installs', 'explicit');
	assert.equal(noticeLine({ id: 'ev9', kind: 'profile_change', header: header('/p', 2, { added: ['s'] }), after: [said] }),
		'Profile (this project): added "Always use pnpm for installs" (stated). Undo: /memory undo ev9');
	assert.equal(noticeLine({ id: 'ev10', kind: 'profile_change', header: header('global', 2, { rebased: ['s'] }), after: [said] }),
		'Profile (everywhere): "Always use pnpm for installs" now stated. Undo: /memory undo ev10');
	const old = record('o', 'Use npm for installs'), now = record('n', 'Use pnpm for installs');
	assert.equal(noticeLine({ id: 'ev11', kind: 'profile_change', header: header('/p', 2, { added: ['n'], removed: ['o'], replaced: ['o'] }), after: [now, old] }),
		'Profile (this project): added "Use pnpm for installs"; removed "Use npm for installs". Undo: /memory undo ev11', 'a replacement carried out');
});

test('long lists and long texts are cut, and secrets in a habit never reach the line', () => {
	const many = ['1', '2', '3', '4', '5'].map((n) => record(`r${n}`, `Habit number ${n}`));
	const long = record('l', `Always ${'very '.repeat(30)}carefully`), secret = record('k', 'Deploy with token ghp_123456789012345678901234567890123456');
	const line = noticeLine({ id: 'e', kind: 'profile_version', header: header('/p', 1, { added: many.map((m) => m.id) }), after: many });
	assert.match(line, /"Habit number 3" \+2 more\. Undo/u);
	const cut = noticeLine({ id: 'e', kind: 'profile_version', header: header('/p', 1, { added: ['l', 'k'] }), after: [long, secret] });
	assert.ok(cut.includes('…"') && !cut.includes('carefully'), cut);
	assert.ok(!cut.includes('ghp_1234'), cut);
	// Cut by characters as a person counts them: never half of a surrogate pair (#130 review r1, N3).
	const wide = record('w', `${'a'.repeat(78)}😀😀 and more`);
	const half = noticeLine({ id: 'e', kind: 'profile_version', header: header('/p', 1, { added: ['w'] }), after: [wide] });
	assert.ok(half.includes(`"${'a'.repeat(78)}😀…"`), half);
	assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(half), 'no lone surrogate');
});

test('one change filed in several scopes is one line: lists together, records together, the first event\'s id', () => {
	const a = record('a', 'Run the full check before opening a pull request', 'inferred', 'global'), b = record('b', 'Indent with tabs', 'inferred', 'global');
	const version = mergeNotice([
		{ id: 'e1', kind: 'profile_version', header: header('global', 1, { added: ['a'] }), after: [a] },
		{ id: 'e2', kind: 'profile_version', header: header('global', 1, { added: ['b'], moved: ['m'] }), after: [b] },
	]);
	assert.equal(noticeLine(version), 'Profile version 1 (everywhere): added "Run the full check before opening a pull request", "Indent with tabs"; 1 moved. Undo: /memory profile undo 1 global');
	const old = record('o', 'Use npm for installs'), now = record('n', 'Use pnpm for installs');
	const change = mergeNotice([
		{ id: 'ev3', kind: 'profile_change', header: header('/p', 2, { removed: ['o'], replaced: ['o'], change: 'abc' }), after: [old] },
		{ id: 'ev4', kind: 'profile_change', header: header('/p', 2, { added: ['n'], change: 'abc' }), after: [now] },
	]);
	assert.equal(noticeLine(change), 'Profile (this project): added "Use pnpm for installs"; removed "Use npm for installs". Undo: /memory undo ev3');
	assert.deepEqual(change.header.replaced, ['o']);
	const one: NoticeEvent = { id: 'x', kind: 'profile_version', header: header('/p', 1, { added: ['a'] }), after: [a] };
	assert.equal(mergeNotice([one]), one, 'one event is itself');
});

test('the notice: older changes counted before the newest ones, and D after a clock\'s newest line only when above 0', () => {
	const a = record('a', 'A habit');
	const e = (n: number): NoticeEvent => ({ id: `e${n}`, kind: 'profile_version', header: header('/p', n, { added: ['a'] }), after: [a] });
	const text = noticeText([{ applies: 'global', events: [], more: 0, turnedDown: 4 }, { applies: '/p', events: [e(3), e(4)], more: 2, turnedDown: 2 }])!;
	const lines = text.split('\n');
	assert.equal(lines.length, 4, 'a clock with nothing new says nothing, its D neither');
	assert.equal(lines[3], NOTICE_HELP, 'how to take out one wrong habit and where to say so: last, once, whatever the changes');
	const { bugs } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { bugs: { url: string } };
	assert.ok(NOTICE_HELP.endsWith(` ${bugs.url}`), 'the same place as package.json names');
	assert.equal(lines[0], 'Profile (this project): 2 earlier changes, see /memory history.');
	assert.ok(!lines[1]!.includes('turned down') && lines[2]!.endsWith(` ${turnedDownText(2)}`));
	assert.equal(turnedDownText(1), '1 inferred habit turned down in the last 8 versions (/memory status).');
	assert.ok(!noticeText([{ applies: '/p', events: [e(1)], more: 0, turnedDown: 0 }])!.includes('turned down'));
	assert.equal(noticeText([{ applies: '/p', events: [], more: 0, turnedDown: 0 }]), undefined);
});

test('what was said is read wide: entries out of shape are dropped, anything else unreadable reads as nothing', () => {
	assert.deepEqual(parseNoticeMarks({ version: 1, floor: 3, seen: { local: { '/p': 7, global: -1, bad: 'x' }, odd: 5 } }), { version: 1, floor: 3, seen: { local: { '/p': 7 } } });
	for (const bad of [undefined, null, [], { version: 2, floor: 0, seen: {} }, { version: 1, floor: -1, seen: {} }, { version: 1, floor: 0, seen: [] }]) assert.equal(parseNoticeMarks(bad), undefined);
});

type Fields = { scope?: string; [field: string]: unknown };
/** A store with clock /p's versions 1..9 written as version events, and the person's own events in between. */
function withVersions(fn: (s: MemoryStore, put: (event: Fields) => void, version: (n: number, applies?: string) => void) => void) {
	const dir = mkdtempSync(join(tmpdir(), 'pme-notice-'));
	const s = new MemoryStore(dir);
	const db = openDatabase(join(dir, 'memory.sqlite'));
	let n = 0;
	const put = (event: Fields) => { n++; const scope = event.scope ?? '/p'; db.prepare('INSERT INTO events VALUES (?,?,?)').run(`ev${n}`, scope, JSON.stringify({ id: `ev${n}`, at: '2026-01-01T00:00:00.000Z', scope, reason: 'test', ...event })); };
	const version = (v: number, applies = '/p') => put({ actor: 'model', before: [], after: [], kind: 'profile_version', profile: header(applies, v) });
	try { fn(s, put, version); } finally { db.close(); s.close(); rmSync(dir, { recursive: true, force: true }); }
}
const gone = (m: DurableMemory) => ({ ...m, status: 'forgotten', revision: m.revision + 1 });

test('D: inferred members the person took out within the clock\'s last 8 versions, each once; not before the window, not a move, not one said outright, not dreaming\'s own', () => {
	withVersions((s, put, version) => {
		const [a, b, c, d, m, x] = ['a', 'b', 'c', 'd', 'm', 'x'].map((id) => record(id, `Habit ${id}`));
		const said = record('s', 'Said outright', 'explicit');
		version(1);
		version(1, 'global');
		put({ actor: 'manual', before: [a], after: [gone(a)] }); // before version 2: outside the window at version 9
		assert.equal(s.turnedDown('local', '/p'), 1, 'within the first versions everything counts');
		for (let v = 2; v <= 9; v++) version(v);
		assert.equal(s.turnedDown('local', '/p'), 0, 'version 9: the window starts at version 2');
		put({ actor: 'manual', before: [b], after: [gone(b)] }); // forget
		put({ actor: 'manual', before: [b], after: [gone(b)] }); // the same habit again: once
		put({ actor: 'manual', before: [c], after: [{ ...c, profile: undefined, revision: 3 }] }); // correct strips the profile
		put({ actor: 'manual', kind: 'profile_undo', before: [d], after: [gone(d)] }); // undoing the version that put it in
		put({ actor: 'manual', before: [m], after: [{ ...m, profile: { ...m.profile!, applies: 'global' } }] }); // moved: still a member
		put({ actor: 'manual', before: [said], after: [gone(said)] }); // said outright
		put({ actor: 'model', before: [x], after: [gone(x)] }); // dreaming took it out
		put({ actor: 'manual', before: [record('g', 'Elsewhere', 'inferred', 'global')], after: [gone(record('g', 'Elsewhere', 'inferred', 'global'))] }); // another clock
		assert.equal(s.turnedDown('local', '/p'), 3);
		assert.equal(s.turnedDown('local', 'global'), 1, 'everywhere\'s clock counts its own');
		assert.equal(s.turnedDown('other', '/p'), 0, 'another owner\'s clock');
	});
});

test('taking what to say: per clock that applies, newest 3 with the rest counted, only dreaming\'s events that change something, and each said once', () => {
	withVersions((s, put) => {
		// Whole records, as the store writes them: an event is read through the history's own check here.
		const whole = (m: DurableMemory) => ({ ...m, sourceEntryId: m.id, layer: 'durable' }) as DurableMemory;
		const a = whole(record('a', 'A habit')), b = whole(record('b', 'B habit', 'inferred', '/q'));
		const says = (v: number, applies = '/p', habit = a) => put({ actor: 'model', before: [null], after: [habit], kind: 'profile_version', profile: header(applies, v, { added: [habit.id] }) });
		for (let v = 1; v <= 5; v++) says(v);
		put({ actor: 'manual', before: [null], after: [a], kind: 'profile_change', profile: { ...header('/p', 5, { added: ['a'] }), dataDays: undefined } }); // the person's own
		put({ actor: 'model', before: [null], after: [a], kind: 'profile_version', profile: header('/p', 6) }); // changes nothing
		says(1, '/q', b);
		const first = s.takeProfileNotices('local', ['global', '/p']);
		assert.equal(first.reset, false);
		assert.deepEqual(first.clocks.map((c) => [c.applies, c.events.map((e) => e.header.version), c.more]), [['global', [], 0], ['/p', [3, 4, 5], 2]]);
		assert.deepEqual(s.takeProfileNotices('local', ['global', '/p']).clocks.map((c) => c.events.length), [0, 0], 'said once');
		const there = s.takeProfileNotices('local', ['global', '/q']).clocks[1]!;
		assert.deepEqual([there.applies, there.events.map((e) => e.header.applies)], ['/q', ['/q']], 'another project\'s waits for that project');
	});
});

test('one line per change in the store too: a version or a change between versions filed in several scopes is one line, counted once toward the 3; one event of it undone is all of it undone', () => {
	withVersions((s, put) => {
		const whole = (m: DurableMemory) => ({ ...m, sourceEntryId: m.id, layer: 'durable' }) as DurableMemory;
		const a = whole({ ...record('a', 'Run the full check before opening a pull request', 'inferred', 'global'), scope: '/a' } as DurableMemory);
		const b = whole({ ...record('b', 'Indent with tabs', 'inferred', 'global'), scope: '/b' } as DurableMemory);
		// Version v of everywhere's clock, its records in two projects: two events (#130 review r1, B1).
		const twice = (v: number) => {
			put({ scope: '/a', actor: 'model', before: [null], after: [a], kind: 'profile_version', profile: header('global', v, { added: ['a'] }) });
			put({ scope: '/b', actor: 'model', before: [null], after: [b], kind: 'profile_version', profile: header('global', v, { added: ['b'] }) });
		};
		twice(1);
		let said = s.takeProfileNotices('local', ['global']).clocks[0]!;
		assert.equal(said.events.length, 1);
		assert.equal(said.more, 0);
		assert.equal(noticeLine(said.events[0]!), 'Profile version 1 (everywhere): added "Run the full check before opening a pull request", "Indent with tabs". Undo: /memory profile undo 1 global');
		for (let v = 2; v <= 5; v++) twice(v);
		said = s.takeProfileNotices('local', ['global']).clocks[0]!;
		assert.deepEqual([said.events.map((e) => e.header.version), said.more], [[3, 4, 5], 1], 'the 3 newest changes, not the 3 newest events');
		// A replacement carried out between versions, its old record in one project and its new in another.
		const o = whole({ ...record('o', 'Use npm for installs', 'inferred', 'global'), scope: '/a' } as DurableMemory);
		const n = whole({ ...record('n', 'Use pnpm for installs', 'inferred', 'global'), scope: '/b' } as DurableMemory);
		const change = (key: string) => {
			put({ scope: '/a', actor: 'model', before: [o], after: [{ ...o, status: 'forgotten', revision: o.revision + 1 }], kind: 'profile_change', profile: { ...header('global', 5, { removed: ['o'], replaced: ['o'], change: key }), dataDays: undefined } });
			put({ scope: '/b', actor: 'model', before: [null], after: [n], kind: 'profile_change', profile: { ...header('global', 5, { added: ['n'], change: key }), dataDays: undefined } });
		};
		change('c1'); // ev11, ev12
		const first = 'ev11';
		said = s.takeProfileNotices('local', ['global']).clocks[0]!;
		assert.deepEqual(said.events.map((e) => noticeLine(e)), [`Profile (everywhere): added "Use pnpm for installs"; removed "Use npm for installs". Undo: /memory undo ${first}`]);
		// The same once more, its second event undone since: the whole change stands undone and is not said.
		change('c2'); // ev13, ev14
		put({ scope: '/b', actor: 'manual', undoes: 'ev14', before: [n], after: [{ ...n, status: 'forgotten', revision: n.revision + 1 }] });
		assert.deepEqual(s.takeProfileNotices('local', ['global']).clocks[0]!.events, []);
	});
});

test('D leaves out what the person took back: a forget undone does not count, and counts again when that undo is undone (#130 review r1, N1)', () => {
	withVersions((s, put, version) => {
		const a = record('a', 'Habit a');
		version(1);
		put({ actor: 'manual', before: [a], after: [gone(a)] }); // ev2: forget
		assert.equal(s.turnedDown('local', '/p'), 1);
		put({ actor: 'manual', undoes: 'ev2', before: [gone(a)], after: [a] }); // ev3: undo the forget
		assert.equal(s.turnedDown('local', '/p'), 0, 'taken back');
		put({ actor: 'manual', undoes: 'ev3', before: [a], after: [gone(a)] }); // ev4: undo the undo
		assert.equal(s.turnedDown('local', '/p'), 1, 'the forget stands again; ev4 itself is the same habit, once');
	});
});

test('for a host: every change, the ones the text only counts too, each with its events; and a text that names no command when there is none', () => {
	const a = record('a', 'A habit'), b = record('b', 'B habit'), x = record('x', 'X habit');
	const e = (n: number, lists: Partial<ProfileHeader> = { added: ['a'] }): NoticeEvent => ({ id: `e${n}`, kind: 'profile_version', header: header('/p', n, lists), after: [a] });
	const change = mergeNotice([{ id: 'c1', kind: 'profile_change', header: header('/p', 4, { removed: ['a'], replaced: ['a'] }), after: [a] }, { id: 'c2', kind: 'profile_change', header: header('/p', 4, { added: ['b'], rebased: ['x'], moved: ['y'] }), after: [b, x] }]);
	const clocks = [{ applies: 'global', events: [], more: 0, turnedDown: 1 }, { applies: '/p', older: [e(1)], events: [e(3), change], more: 1, turnedDown: 2 }];
	const nothing = { added: [], removed: [], moved: [], rebased: [], replaced: [] };
	assert.deepEqual(noticeChanges(clocks), [
		{ applies: '/p', version: 1, eventIds: ['e1'], ...nothing, added: ['a'] }, { applies: '/p', version: 3, eventIds: ['e3'], ...nothing, added: ['a'] },
		{ applies: '/p', eventIds: ['c1', 'c2'], added: ['b'], removed: ['a'], moved: ['y'], rebased: ['x'], replaced: ['a'] }]);
	const lines = noticeText(clocks, { help: false })!.split('\n');
	assert.equal(lines.length, 3);
	assert.ok(lines[1]!.endsWith('Undo: /memory profile undo 3') && lines[2]!.includes('Undo: /memory undo c1'));
	assert.equal(noticeText(clocks, { commands: false }), ['Profile (this project): 1 earlier change.', 'Profile version 3 (this project): added "A habit".',
		'Profile (this project): added "B habit"; "X habit" now stated; removed "A habit"; 1 moved. 2 inferred habits turned down in the last 8 versions.'].join('\n'));
});

test('read for a host: nothing with news is marked until it has it, and then only up to what it was given, never back', () => {
	withVersions((s, put) => {
		const whole = (m: DurableMemory) => ({ ...m, sourceEntryId: m.id, layer: 'durable' }) as DurableMemory;
		const a = whole(record('a', 'A habit'));
		const says = (v: number) => put({ actor: 'model', before: [null], after: [a], kind: 'profile_version', profile: header('/p', v, { added: ['a'] }) });
		const versions = (later = true) => s.takeProfileNotices('local', ['global', '/p'], later).clocks[1]!.events.map((e) => e.header.version);
		for (let v = 1; v <= 5; v++) says(v);
		const first = s.takeProfileNotices('local', ['global', '/p'], true);
		assert.deepEqual([first.clocks[1]!.older!.map((e) => e.header.version), first.clocks[1]!.events.map((e) => e.header.version)], [[1, 2], [3, 4, 5]]);
		assert.deepEqual(versions(), [3, 4, 5], 'not marked');
		says(6);
		s.profileNoticesTaken('local', ['global', '/p'], first.top);
		assert.deepEqual(versions(), [6], 'what came while the host had it is still to say');
		const second = s.takeProfileNotices('local', ['global', '/p'], true);
		says(7);
		assert.deepEqual(versions(false), [6, 7], 'another process says it all meanwhile');
		s.profileNoticesTaken('local', ['global', '/p'], second.top);
		assert.deepEqual(versions(), [], 'a slower yes takes nothing back');
	});
});
