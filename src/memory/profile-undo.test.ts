import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { MemoryStore, type DurableMemory, type Source } from './memory-store.ts';
import { DEFAULT_DREAM_POLICY } from './dream-policy.ts';
import { runDream } from './dream.ts';
import { HABIT_PROMPT, parseHabitState } from './patterns.ts';
import { ENTRY_PROMPT } from './entry.ts';
import { passEntries } from '../../scripts/eval-profile/passed.ts';
import { member } from './profile.ts';
import { openDatabase } from './sqlite.ts';
import type { CompleteMemory } from '../adapter/pi-api.ts';

// Undoing a version of the profile (Phase 3 T6): by the standing of its records only, record by
// record, with the person's undo an anchor rather than a freeze (design conventions 15, T6 1-14); and
// replacement claims, judged before they are used and moving no pattern until carried out (T4 17).
const HABITS = { ...DEFAULT_DREAM_POLICY, habits: true };
const host = { model: { provider: 'fake', id: 'model' } } as unknown as ExtensionContext;
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const said = (session: string, daysAgo: number, line: string, scope = '/p'): Source =>
	({ id: `compact:${session}:${daysAgo}`, scope, kind: 'summary', content: `## Constraints & Preferences\n- ${line}`, createdAt: ago(daysAgo) });
type Group = { statement: string; match: RegExp; same?: string; replaces?: string; category?: string; lasting?: boolean };
/** A model that groups the records it is shown by keyword, and says which earlier habit each group is. */
function grouping(groups: Group[]): CompleteMemory {
	return async (_ctx, system, input) => {
		if (system === ENTRY_PROMPT) return { model: 'fake/model', text: passEntries(input, groups.map((g) => g.match)) };
		if (system !== HABIT_PROMPT) return { model: 'fake/model', text: JSON.stringify({ operations: [] }) };
		const sent = JSON.parse(input) as { habits?: { id: string; statement: string }[]; records: { id: string; content: string }[] };
		const patterns = groups.map((g) => {
			const cites = sent.records.filter((r) => g.match.test(r.content)).map((r) => r.id);
			const same = g.same && sent.habits?.find((h) => h.statement === g.same)?.id;
			const replaces = g.replaces && (sent.habits?.find((h) => h.statement === g.replaces)?.id ?? g.replaces);
			return { statement: g.statement, same: same ?? null, cites, assistantSaid: [], replaces: replaces ?? null, category: g.category ?? 'process', ...(g.lasting === undefined ? {} : { lasting: g.lasting }) };
		}).filter((p) => p.cites.length);
		return { model: 'fake/model', text: JSON.stringify({ patterns, single: [] }) };
	};
}
function work(s: MemoryStore, days: number[], scope = '/p') {
	for (const d of days) s.capture({ id: `user:w${scope.replace(/\W/gu, '')}${d}:x`, scope, kind: 'user', content: 'go on', createdAt: ago(d) });
}
const days = (from: number, n: number) => Array.from({ length: n }, (_, i) => from - i);
const dream = (s: MemoryStore, groups: Group[]) => runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete: grouping(groups) });
const get = (s: MemoryStore, id: string) => s.readMemories().find((m) => m.id === id)!;
const live = (m: DurableMemory) => m.status === 'provisional' || m.status === 'confirmed';
type Event = { id: string; actor: string; reason: string; kind?: string; undoes?: string; profile?: { version: number; added: string[]; removed: string[]; replaced?: string[] } & Record<string, unknown> };
/** Every event, newest first (`history` shows the last ten). */
function events(dir: string): Event[] {
	const db = openDatabase(join(dir, 'memory.sqlite'));
	try { return db.prepare('SELECT data FROM events ORDER BY rowid DESC').all().map((r) => JSON.parse(String(r.data)) as Event); } finally { db.close(); }
}
const CHECK: Group = { statement: 'Run the full check before opening a pull request', match: /check/iu, same: 'Run the full check before opening a pull request' };
const YARN: Group = { statement: 'Use yarn for installs', match: /yarn/iu, same: 'Use yarn for installs' };
const PNPM: Group = { statement: 'Use pnpm for installs', match: /pnpm/iu, same: 'Use pnpm for installs' };
async function using(fn: (s: MemoryStore, dir: string) => Promise<void>) {
	const dir = mkdtempSync(join(tmpdir(), 'pme-undo-'));
	const s = new MemoryStore(dir);
	try { await fn(s, dir); } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
}
/** Version 1 of /p, with the check habit in it. */
async function joined(s: MemoryStore, groups: Group[] = [CHECK]) {
	work(s, days(96, 7));
	for (const [session, d] of [['s1', 50], ['s2', 42], ['s3', 35]] as const) s.capture(said(session, d, `Run the check before a PR (${session}).`));
	await dream(s, groups);
	return s.readMemories().find((m) => m.habit && live(m))!;
}

test('a version is undone though dreaming counted the habit again since; undoing the undo puts it back', () => using(async (s, dir) => {
	const habit = await joined(s);
	// Said again, and seven more days: version 2 recounts it. Its standing is what version 1 left.
	s.capture(said('s4', 20, 'Run the check before a PR (s4).'));
	work(s, days(19, 7));
	await dream(s, [CHECK]);
	const recounted = get(s, habit.id);
	assert.equal(recounted.habit!.sessions, 4);
	assert.ok(recounted.revision > habit.revision, 'fixture: the record changed since version 1');
	const result = s.undoProfileVersion('local', '/p', 1);
	assert.deepEqual([result.undone, result.skipped], [[habit.id], []]);
	const out = get(s, habit.id);
	assert.deepEqual([out.status, out.profile, out.habit!.sessions], ['forgotten', undefined, 4], 'out of the profile; what dreaming counted since stays');
	const all = events(dir), undo = all.find((e) => e.id === result.event)!, v1 = all.find((e) => e.kind === 'profile_version' && e.profile!.version === 1 && e.profile!.applies === '/p')!;
	assert.deepEqual([undo.kind, undo.actor, undo.reason, undo.undoes, undo.profile], ['profile_undo', 'manual', `Undo ${v1.id}`, v1.id,
		{ owner: 'local', applies: '/p', version: 1, added: [], removed: [habit.id], moved: [] }]);
	// Its joining taken back is the person turning it down: never written again, however often it is said.
	s.capture(said('s5', 10, 'Run the check before a PR (s5).'));
	work(s, days(12, 7));
	await dream(s, [CHECK]);
	assert.equal(get(s, habit.id).status, 'forgotten');
	assert.equal(parseHabitState(s.habitState())!.patterns[0]!.state, 'dismissed');
	// Undoing the undo puts its standing back, and the habit is turned down no longer.
	assert.throws(() => s.undoProfileVersion('local', '/p', 1), /Nothing undone: 1 record\(s\) already undone/u);
	const redo = s.undoChanges(result.event!);
	assert.deepEqual(redo.undone, [habit.id]);
	assert.ok(member(get(s, habit.id)));
	assert.equal(get(s, habit.id).profile!.heldAt, undefined, 'the redo puts back the standing the undo replaced');
	assert.equal(events(dir).find((e) => e.id === redo.event)!.kind, 'profile_undo');
	work(s, days(5, 1));
	await dream(s, [CHECK]);
	assert.equal(parseHabitState(s.habitState())!.patterns[0]!.state, undefined);
	assert.ok(member(get(s, habit.id)));
}));

test('a record the person changed since is left as it is and reported; the rest of the version is undone', () => using(async (s, dir) => {
	work(s, days(96, 7));
	for (const [session, d] of [['s1', 50], ['s2', 42], ['s3', 35]] as const) {
		s.capture(said(session, d, `Run the check before a PR (${session}).`));
		s.capture({ ...said(`${session}y`, d, `Install packages with yarn (${session}).`), id: `compact:${session}y:${d}` });
	}
	await dream(s, [CHECK, YARN]);
	const [check, yarn] = [CHECK, YARN].map((g) => s.readMemories().find((m) => m.content === g.statement)!);
	s.act(yarn!.id, 'pin');
	const event = events(dir).find((e) => e.kind === 'profile_version')!;
	const result = s.undoChanges(event.id);
	assert.deepEqual(result.undone, [check!.id]);
	assert.deepEqual(result.skipped, [{ id: yarn!.id, why: 'changed by you since' }]);
	assert.ok(member(get(s, yarn!.id)), 'left as the person left it');
	assert.equal(get(s, check!.id).status, 'forgotten');
	// Nothing left: said, not refused silently.
	assert.throws(() => s.undo(event.id), (e: Error) => /^Nothing undone: /u.test(e.message) && e.message.includes('1 record(s) changed by you since') && e.message.includes('1 record(s) already undone'));
	// Undoing the run reports the record it left, record by record.
	const undone = s.undoDreamRun(event.reason.slice(6, 14));
	assert.deepEqual([undone.undone, undone.refused, undone.skipped], [0, 1, 2]);
}));

test('an undone replacement keeps the older habit: the same claim again is set aside, and the habit is counted as before', () => using(async (s, dir) => {
	const yarnGroups = [YARN];
	work(s, days(96, 7));
	for (const [session, d] of [['s1', 50], ['s2', 42], ['s3', 35]] as const) s.capture(said(session, d, `Install packages with yarn (${session}).`));
	await dream(s, yarnGroups);
	const yarn = s.readMemories().find((m) => m.content === YARN.statement)!;
	for (const [session, d] of [['s4', 30], ['s5', 22], ['s6', 15]] as const) s.capture(said(session, d, `Install packages with pnpm now (${session}).`));
	await dream(s, [{ ...PNPM, replaces: YARN.statement }]);
	const pnpm = s.readMemories().find((m) => m.content === PNPM.statement)!;
	const swap = events(dir).find((e) => e.kind === 'profile_change')!;
	assert.deepEqual(swap.profile!.replaced, [yarn.id], 'fixture: pnpm replaced yarn at once');
	const result = s.undoChanges(swap.id);
	assert.deepEqual(result.undone.sort(), [yarn.id, pnpm.id].sort(), 'a replacement is undone whole');
	const back = get(s, yarn.id);
	assert.ok(member(back)); assert.equal(back.supersededBy, undefined);
	assert.deepEqual(back.habit!.kept, [pnpm.id], 'the replacement the person undid is kept on the record');
	assert.ok(back.profile!.heldAt, 'held from now');
	assert.equal(get(s, pnpm.id).status, 'forgotten');
	const undo = events(dir).find((e) => e.id === result.event)!;
	assert.deepEqual(undo.profile, { owner: 'local', applies: '/p', version: 1, added: [yarn.id], removed: [pnpm.id], moved: [], replacedBy: { [yarn.id]: pnpm.id } });
	assert.equal(parseHabitState(s.habitState())!.replaced, undefined);
	// The model says it again on the next pnpm record, in the same reply that finds yarn said again:
	// the claim is set aside, and yarn stays, counted with what that reply found (convention 17).
	s.capture(said('s7', 8, 'Install packages with pnpm now (s7).'));
	s.capture(said('s8', 8, 'Install packages with yarn (s8).'));
	work(s, days(14, 7));
	const report = await dream(s, [YARN, { ...PNPM, replaces: YARN.statement }]);
	assert.equal(report.setAside['profile: replacement the person undid'], 1);
	assert.ok(member(get(s, yarn.id)));
	assert.equal(get(s, yarn.id).habit!.sessions, 4, 'the yarn session that reply found is counted');
	assert.ok(parseHabitState(s.habitState())!.patterns.some((p) => p.statement === YARN.statement), 'its pattern is listed and counted');
	assert.equal(parseHabitState(s.habitState())!.replaced, undefined);
	// Undoing the undo carries the replacement out again, and the record no longer keeps it.
	const redo = s.undoChanges(result.event!);
	assert.equal(get(s, yarn.id).status, 'forgotten');
	assert.equal(get(s, yarn.id).habit!.kept, undefined);
	// Undoing that is the person's undo again: kept and held, as the first time.
	const again = s.undoChanges(redo.event!);
	const kept = get(s, yarn.id);
	assert.ok(member(kept));
	assert.deepEqual(kept.habit!.kept, [pnpm.id]);
	assert.ok(kept.profile!.heldAt! > back.profile!.heldAt!, 'held from this undo');
	assert.deepEqual(events(dir).find((e) => e.id === again.event)!.profile!.replacedBy, { [yarn.id]: pnpm.id });
}));

test('undoing the later version first reaches the earlier one, and an undo taken back puts its version back in line', () => using(async (s, dir) => {
	const habit = await joined(s);
	work(s, days(34, 21));
	await dream(s, [CHECK]);
	assert.equal(get(s, habit.id).status, 'forgotten', 'fixture: version 2 took it out');
	const places = ['/p', 'global'];
	assert.deepEqual(s.latestProfileVersion('local', places), { applies: '/p', version: 2 });
	s.undoProfileVersion('local', '/p', 2);
	assert.ok(get(s, habit.id).profile!.heldAt, 'fixture: kept by the person, held');
	assert.deepEqual(s.latestProfileVersion('local', places), { applies: '/p', version: 1 }, 'version 2 is undone: next is version 1');
	const first = s.undoProfileVersion('local', '/p', 1);
	assert.deepEqual([first.undone, first.skipped], [[habit.id], []], 'the anchor the later undo left does not stand in the way');
	assert.equal(get(s, habit.id).status, 'forgotten');
	assert.equal(s.latestProfileVersion('local', places), undefined);
	// Taking that undo back: version 1 stands again, and is the one to undo here.
	s.undoChanges(first.event!);
	assert.ok(member(get(s, habit.id)));
	assert.deepEqual(s.latestProfileVersion('local', places), { applies: '/p', version: 1 });
	assert.equal(events(dir).filter((e) => e.kind === 'profile_undo').length, 3);
}));

test('a member a version only counted again is not undone with it: no anchor, no new revision, and the version is not undone twice', () => using(async (s, dir) => {
	const habit = await joined(s, [CHECK, YARN]);
	for (const [session, d] of [['y1', 30], ['y2', 22], ['y3', 15]] as const) s.capture(said(session, d, `Install packages with yarn (${session}).`));
	s.capture(said('s4', 15, 'Run the check before a PR (s4).'));
	work(s, days(34, 7));
	await dream(s, [CHECK, YARN]);
	const yarn = s.readMemories().find((m) => m.content === YARN.statement)!;
	const counted = get(s, habit.id);
	assert.equal(counted.habit!.sessions, 4, 'fixture: version 2 counted the check again');
	assert.ok(member(yarn), 'fixture: and added yarn');
	const result = s.undoProfileVersion('local', '/p', 2);
	assert.deepEqual([result.undone, result.skipped], [[yarn.id], []], 'the member it only counted is neither undone nor reported');
	const same = get(s, habit.id);
	assert.deepEqual([same.revision, same.profile!.heldAt], [counted.revision, undefined]);
	assert.throws(() => s.undoProfileVersion('local', '/p', 2), /Nothing undone: 1 record\(s\) already undone/u);
	assert.equal(events(dir).filter((e) => e.kind === 'profile_undo').length, 1);
}));

test('a replacement filed in two scopes is one change: undoing either of its events undoes it whole', () => using(async (s, dir) => {
	work(s, days(96, 7));
	for (const [session, d] of [['s1', 50], ['s2', 42], ['s3', 35]] as const) s.capture(said(session, d, `Install packages with yarn (${session}).`));
	await dream(s, [YARN]);
	const yarn = s.readMemories().find((m) => m.content === YARN.statement)!;
	// The newer one holds everywhere, so it is filed beside the scope of the older one; said in another project alone it would replace nothing here.
	for (const [session, d, scope] of [['q1', 30, '/p'], ['q2', 22, '/q'], ['q3', 15, '/r']] as const) s.capture(said(session, d, `Install packages with pnpm now (${session}).`, scope));
	await dream(s, [YARN, { ...PNPM, replaces: YARN.statement }]);
	const pnpm = s.readMemories().find((m) => m.content === PNPM.statement)!;
	const halves = events(dir).filter((e) => e.kind === 'profile_change');
	assert.equal(halves.length, 2, 'one event per scope');
	const key = (halves[0]!.profile as { change?: string }).change;
	assert.ok(key && halves.every((e) => (e.profile as { change?: string }).change === key), 'sharing one key');
	assert.equal(get(s, yarn.id).supersededBy, pnpm.id);
	for (const half of halves) {
		const result = s.undoChanges(half.id);
		assert.deepEqual(result.undone.sort(), [yarn.id, pnpm.id].sort(), 'both records, whichever half');
		const back = get(s, yarn.id);
		assert.ok(member(back)); assert.deepEqual(back.habit!.kept, [pnpm.id]); assert.ok(back.profile!.heldAt);
		assert.equal(get(s, pnpm.id).status, 'forgotten');
		const undos = events(dir).filter((e) => result.events.includes(e.id));
		assert.equal(undos.length, 2, 'one undo event per scope');
		assert.deepEqual(undos.map((e) => e.profile!.replacedBy).filter(Boolean), [{ [yarn.id]: pnpm.id }], 'the pair named where the older one came back');
		// Taking it back, from either undo event, carries the replacement out again whole.
		const redo = s.undoChanges(undos[1]!.id);
		assert.deepEqual(redo.undone.sort(), [yarn.id, pnpm.id].sort());
		assert.equal(get(s, yarn.id).supersededBy, pnpm.id);
		assert.ok(member(get(s, pnpm.id)));
	}
}));

test('a version undone, taken back, then changed by a later one is reported as changed since, not as undone', () => using(async (s) => {
	const habit = await joined(s);
	const first = s.undoProfileVersion('local', '/p', 1);
	s.undoChanges(first.event!);
	assert.ok(member(get(s, habit.id)), 'fixture: back');
	work(s, days(34, 21));
	await dream(s, [CHECK]);
	assert.equal(get(s, habit.id).status, 'forgotten', 'fixture: a later version took it out');
	assert.throws(() => s.undoProfileVersion('local', '/p', 1), /1 record\(s\) changed since by a later change/u);
}));

test('a replacement that could not be written leaves the older pattern listed with what the reply found (review F6)', () => using(async (s) => {
	work(s, days(96, 7));
	for (const [session, d] of [['s1', 60], ['s2', 52], ['s3', 45]] as const) s.capture(said(session, d, `Install packages with yarn (${session}).`));
	for (const [session, d] of [['s4', 58], ['s5', 50], ['s6', 43]] as const) s.capture(said(session, d, `Install packages with pnpm now (${session}).`));
	await dream(s, [YARN, PNPM]);
	const [yarn, pnpm] = [YARN, PNPM].map((g) => s.readMemories().find((m) => m.content === g.statement)!);
	assert.ok(member(yarn!) && member(pnpm!), 'fixture: both in the profile');
	// One reply finds yarn said again and claims pnpm replaces it; the write is refused this time.
	s.capture(said('s7', 30, 'Install packages with yarn (s7).'));
	s.capture(said('s8', 29, 'Install packages with pnpm now (s8).'));
	const write = s.applyProfileChange.bind(s);
	s.applyProfileChange = (plan, reason) => { if (plan.kind === 'profile_change') throw new Error('refused'); return write(plan, reason); };
	const report = await dream(s, [YARN, { ...PNPM, replaces: YARN.statement }]);
	assert.ok(report.failures.some((f) => /profile: change not written/u.test(f)), 'fixture: the replacement was not written');
	const s7 = s.readMemories().find((m) => m.content.includes('(s7)'))!;
	const listed = parseHabitState(s.habitState())!.patterns.find((p) => p.statement === YARN.statement);
	assert.ok(listed?.cites.includes(s7.id), 'still listed, with the record that reply found');
	assert.ok(member(get(s, yarn!.id)));
	// Written on the next run: the older pattern goes then.
	s.applyProfileChange = write;
	await dream(s, [YARN]);
	assert.equal(get(s, yarn!.id).supersededBy, pnpm!.id);
	assert.ok(!parseHabitState(s.habitState())!.patterns.some((p) => p.statement === YARN.statement));
}));

test('a replacement waiting to be carried out moves no pattern: what the older habit gathers meanwhile counts when the claim falls', () => using(async (s) => {
	work(s, days(96, 7));
	for (const [session, d] of [['s1', 50], ['s2', 42], ['s3', 35]] as const) s.capture(said(session, d, `Install packages with yarn (${session}).`));
	await dream(s, [YARN]);
	const yarn = s.readMemories().find((m) => m.content === YARN.statement)!;
	const claims = [YARN, { ...PNPM, replaces: YARN.statement }];
	s.capture(said('s4', 30, 'Install packages with pnpm now (s4).'));
	await dream(s, claims);
	assert.deepEqual(Object.keys(parseHabitState(s.habitState())!.replaced ?? {}), [yarn.id], 'fixture: pnpm, said once, claims yarn');
	assert.ok(parseHabitState(s.habitState())!.patterns.some((p) => p.statement === YARN.statement), 'yarn stays listed while the claim waits');
	for (const [session, d] of [['s5', 25], ['s6', 20]] as const) s.capture(said(session, d, `Install packages with yarn (${session}).`));
	await dream(s, claims);
	// pnpm is taken back: the person forgets the only record it rests on, and the claim falls.
	s.act(s.readMemories().find((m) => m.content.includes('pnpm now (s4)'))!.id, 'forget');
	await dream(s, [YARN]);
	work(s, days(19, 7));
	await dream(s, [YARN]);
	assert.equal(parseHabitState(s.habitState())!.replaced, undefined);
	const now = get(s, yarn.id);
	assert.ok(member(now), 'never carried out');
	assert.equal(now.habit!.sessions, 5, 'the yarn sessions said while the claim waited are counted');
	assert.equal(parseHabitState(s.habitState())!.patterns.filter((p) => p.statement === YARN.statement).length, 1, 'one pattern, not a second one started over');
}));

test('an undone exit is held from the undo: the next version keeps it, and it is counted again, not frozen', () => using(async (s, dir) => {
	const habit = await joined(s);
	work(s, days(34, 21));
	await dream(s, [CHECK]);
	assert.equal(get(s, habit.id).status, 'forgotten', 'fixture: absent 21 data days, past its line of 14');
	const exit = events(dir).find((e) => e.kind === 'profile_version' && e.profile!.removed.includes(habit.id))!;
	const result = s.undoChanges(exit.id);
	assert.deepEqual(result.undone, [habit.id]);
	const back = get(s, habit.id);
	assert.ok(member(back));
	assert.ok(back.profile!.heldAt);
	assert.deepEqual(events(dir).find((e) => e.id === result.event)!.profile!.added, [habit.id]);
	// Seven more data days with no word of it: absent 28 days since it was last said, but none since the
	// person kept it. It stays.
	work(s, days(13, 7));
	await dream(s, [CHECK]);
	assert.ok(member(get(s, habit.id)), 'the next version does not take it out again at once');
	// Said again: counted with the new session at the next version.
	s.capture(said('s4', 5, 'Run the check before a PR (s4).'));
	work(s, days(6, 7));
	await dream(s, [CHECK]);
	const now = get(s, habit.id);
	assert.ok(member(now));
	assert.equal(now.habit!.sessions, 4, 'counted again: not frozen');
	assert.ok(now.profile!.heldAt, 'still anchored');
}));

test('undoing the version that judged an older release\'s record again leaves it a plain record, turned down for good', () => using(async (s, dir) => {
	const habit = await joined(s);
	// An older release's habit record: no profile.
	const db = openDatabase(join(dir, 'memory.sqlite'));
	try { db.prepare("UPDATE memories SET data=json_remove(data,'$.profile') WHERE id=?").run(habit.id); } finally { db.close(); }
	work(s, days(34, 7));
	await dream(s, [CHECK]);
	const v2 = events(dir).find((e) => e.kind === 'profile_version' && e.profile!.version === 2 && e.profile!.applies === '/p')!;
	assert.deepEqual(v2.profile!.added, [habit.id], 'fixture: judged again and added');
	s.undoChanges(v2.id);
	const plain = get(s, habit.id);
	assert.deepEqual([live(plain), plain.profile], [true, undefined]);
	const turnedDown = parseHabitState(s.habitState())!.patterns[0]!;
	assert.equal(turnedDown.state, 'dismissed');
	assert.ok(Date.now() - Date.parse(turnedDown.dismissedAt!) < 60_000, 'from now on, not from the version undone');
	assert.equal(turnedDown.dismissedOn, turnedDown.dismissedAt!.slice(0, 10), 'and the day, for an older release');
	work(s, days(27, 7));
	await dream(s, [CHECK]);
	assert.equal(get(s, habit.id).profile, undefined, 'not judged again');
	// The turning down survives losing the habit list: it is rebuilt turned down.
	const db2 = openDatabase(join(dir, 'memory.sqlite'));
	try { db2.prepare("DELETE FROM metadata WHERE key='dream_habits'").run(); } finally { db2.close(); }
	work(s, days(20, 7));
	await dream(s, [CHECK]);
	assert.equal(get(s, habit.id).profile, undefined);
	assert.equal(parseHabitState(s.habitState())!.patterns.find((p) => p.statement === CHECK.statement)?.state, 'dismissed');
}));

test('the newest version with a change here is the one to undo; versions of other places are not', () => using(async (s) => {
	const habit = await joined(s);
	work(s, days(34, 21), '/q');
	await dream(s, [CHECK]);
	assert.deepEqual(s.latestProfileVersion('local', ['/p', 'global']), { applies: '/p', version: 1 }, 'everywhere and /q settled with nothing in them');
	assert.equal(s.latestProfileVersion('local', ['/q', 'global']), undefined);
	s.undoProfileVersion('local', '/p', 1);
	assert.equal(s.latestProfileVersion('local', ['/p', 'global']), undefined, 'undone: nothing left here');
	assert.throws(() => s.undoProfileVersion('local', '/p', 7), /No profile version 7 in \/p/u);
	assert.equal(get(s, habit.id).status, 'forgotten');
}));

test('a member the person then says outright becomes theirs in one change; undoing that change makes it inferred again, as an undo listing it rebased (T5 convention 8)', () => using(async (s, dir) => {
	const habit = await joined(s);
	assert.equal(habit.profile!.basis, 'inferred', 'fixture: joined at version 1');
	const id = 'user:u9:12';
	s.capture({ id, scope: '/p', kind: 'user', content: 'From now on always run the check before a PR.', createdAt: ago(12) });
	s.finishEvolution(s.beginEvolution(id)!, [{ kind: 'preference', content: 'Always run the check before a PR.' }], 'model');
	await dream(s, [{ ...CHECK, lasting: true }]);
	const rebased = get(s, habit.id);
	assert.deepEqual(rebased.profile, { ...habit.profile!, basis: 'explicit' }, 'only the basis changes');
	const change = events(dir).find((e) => e.kind === 'profile_change')!;
	assert.deepEqual([change.profile!.added, change.profile!.removed, change.profile!.rebased], [[], [], [habit.id]]);
	const undone = s.undo(change.id);
	assert.equal(get(s, habit.id).profile!.basis, 'inferred');
	const undo = events(dir).find((e) => e.id === undone)!;
	assert.equal(undo.kind, 'profile_undo');
	assert.deepEqual(undo.profile!.rebased, [habit.id]);
	// The undo holds (#126 review B1): said again after it only by a summary, and called lasting, it stays
	// inferred, as its words are still the ones from before the undo. Said by the person in a later session: theirs.
	s.capture(said('s9', 0, 'Run the check before a PR (s9).'));
	await dream(s, [{ ...CHECK, lasting: true }]);
	assert.equal(get(s, habit.id).profile!.basis, 'inferred', 'not on what was said before the undo');
	const again = 'user:u10:1';
	s.capture({ id: again, scope: '/p', kind: 'user', content: 'Really, always run the check before a PR.', createdAt: ago(-1) });
	s.finishEvolution(s.beginEvolution(again)!, [{ kind: 'preference', content: 'Always run the check before a PR, every time.' }], 'model');
	await dream(s, [{ ...CHECK, lasting: true }]);
	assert.equal(get(s, habit.id).profile!.basis, 'explicit', 'on what they said after it');
}));

test('a member that became theirs names what it now rests on, and leaves at the next dream once the person takes that away (#126 review B3, R14)', () => using(async (s) => {
	const habit = await joined(s);
	const id = 'user:u9:12';
	s.capture({ id, scope: '/p', kind: 'user', content: 'From now on always run the check before a PR.', createdAt: ago(12) });
	s.finishEvolution(s.beginEvolution(id)!, [{ kind: 'preference', content: 'Always run the check before a PR.' }], 'model');
	const rule = s.readMemories().find((m) => m.content === 'Always run the check before a PR.' && !m.habit)!;
	await dream(s, [{ ...CHECK, lasting: true }]);
	const theirs = get(s, habit.id);
	assert.equal(theirs.profile!.basis, 'explicit');
	assert.ok(theirs.habit!.cites.includes(rule.id), 'its habit names what it rests on');
	s.act(rule.id, 'forget');
	const report = await dream(s, [CHECK]);
	assert.equal(get(s, habit.id).status, 'forgotten', 'taken out at the next dream');
	const pattern = parseHabitState(s.habitState())!.patterns.find((p) => p.statement === CHECK.statement)!;
	assert.equal(pattern.state, 'dismissed');
	assert.deepEqual(report.failures, []);
}));
