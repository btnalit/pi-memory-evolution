import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MemoryStore, type DurableMemory } from './memory-store.ts';
import { noticeLine, noticeText, parseNoticeMarks, turnedDownText, type NoticeEvent } from './profile-notice.ts';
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
});

test('the notice: older changes counted before the newest ones, and D after a clock\'s newest line only when above 0', () => {
	const a = record('a', 'A habit');
	const e = (n: number): NoticeEvent => ({ id: `e${n}`, kind: 'profile_version', header: header('/p', n, { added: ['a'] }), after: [a] });
	const text = noticeText([{ applies: 'global', events: [], more: 0, turnedDown: 4 }, { applies: '/p', events: [e(3), e(4)], more: 2, turnedDown: 2 }])!;
	const lines = text.split('\n');
	assert.equal(lines.length, 3, 'a clock with nothing new says nothing, its D neither');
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

/** A store with clock /p's versions 1..9 written as version events, and the person's own events in between. */
function withVersions(fn: (s: MemoryStore, put: (event: object) => void, version: (n: number, applies?: string) => void) => void) {
	const dir = mkdtempSync(join(tmpdir(), 'pme-notice-'));
	const s = new MemoryStore(dir);
	const db = openDatabase(join(dir, 'memory.sqlite'));
	let n = 0;
	const put = (event: object) => { n++; db.prepare('INSERT INTO events VALUES (?,?,?)').run(`ev${n}`, '/p', JSON.stringify({ id: `ev${n}`, at: '2026-01-01T00:00:00.000Z', scope: '/p', reason: 'test', ...event })); };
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
