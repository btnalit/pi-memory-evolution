import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DurableMemory } from './memory-store.ts';
import { fingerprint } from './privacy.ts';
import { appliesOf, dayBook, EXIT_FLOOR_DAYS, type SourceDay } from './data-days.ts';
import { countPattern, emptyHabitState, habitId, MAX_BASIS_KEPT, restorePatterns, sessionDays, type HabitState, type Pattern } from './patterns.ts';
import { checkProfilePlan, member, onProbe, planProfile, PROBE_WHY, probeAfter, probeOf, recoverClock, SETTLE_DATA_DAYS, settleProbe, turnDown, undoHeader, wentOut, type Clock, type ProfileContext, type ProfilePlan } from './profile.ts';
import { summarize, type DreamReport } from './dream.ts';
import { MAX_HABIT_CITES } from './seen.ts';
import { seenOf } from './seen.ts';

const DAY = 86_400_000;
const now = Date.parse('2026-12-01T12:00:00.000Z');
const ago = (d: number) => new Date(now - d * DAY).toISOString();
const day = (d: number) => ago(d).slice(0, 10);
let n = 0;
function pref(content: string, session: string, daysAgo: number, scope = '/a', extra: Partial<DurableMemory> = {}): DurableMemory {
	const at = ago(daysAgo), source = `compact:${session}:e${n}`;
	return { id: fingerprint(`${content}:${n++}`), kind: 'preference', content, scope, sourceEntryId: source, createdAt: at, updatedAt: at,
		revision: 1, layer: 'durable', status: 'provisional', evidence: { basis: 'summary', method: 'local', sourceId: source, at }, ...extra };
}
/** Days worked in `scope`, one session a day, saying nothing that is a rule. */
const work = (scope: string, ...daysAgo: number[]): SourceDay[] => daysAgo.map((d) => ({ session: `w${scope}${d}`, scope, day: day(d) }));
const span = (from: number, count: number) => Array.from({ length: count }, (_, i) => from - i);

/** A store in miniature: records, the days worked, the clocks and the patterns, and plans applied the
 * way `applyProfileChange` writes them. */
class World {
	byId = new Map<string, DurableMemory>();
	sources: SourceDay[] = [];
	clocks: Record<string, Record<string, Clock>> = {};
	habits: HabitState = emptyHabitState();
	notOwn = new Set<string>();
	/** Sessions the person disowned, and when. */
	disowned = new Map<string, string>();
	reverted = new Set<string>();
	/** Texts the person forgot or corrected away, wherever they would be filed. */
	blocked = new Set<string>();
	setAside: Record<string, number> = {};
	/** Patterns this run's reply called lasting (T5 convention 3), and what the run reported. */
	lasting = new Set<string>();
	warnings: string[] = [];
	/** Versions in a row that take a member out on probe (T8); 0: off. */
	probeEvery = 0;
	/** How many days ago the dream runs. */
	dreamt = 0;
	add(...records: DurableMemory[]) { for (const m of records) this.byId.set(m.id, m); return records; }
	pattern(key: string, records: DurableMemory[], statement = `Habit ${key}`, owner = 'local') {
		this.habits.patterns.push({ key, owner, statement, cites: records.map((m) => m.id), category: 'process' }); return habitId(owner, key);
	}
	ctx(join = true): ProfileContext {
		const said = [...this.byId.values()].filter((m) => !m.habit).flatMap((m) => seenOf(m).map(([session, d]) => ({ session, scope: m.scope, day: d })));
		return { byId: new Map(this.byId), notOwn: this.notOwn, disowned: this.disowned, book: dayBook([...said, ...this.sources], this.notOwn), now: now - this.dreamt * 86_400_000, runId: 'run1',
			blocked: (_scope, text) => this.blocked.has(text), reverted: (m) => this.reverted.has(m.id), join, clocks: (owner, applies) => this.clocks[owner]?.[applies],
			lasting: this.lasting, warn: (line) => this.warnings.push(line), probeEvery: this.probeEvery, entry: null };
	}
	plan(join = true, replaced = new Map<string, { owner: string; by: string }>()): ProfilePlan[] { return planProfile(this.habits, replaced, this.ctx(join), this.setAside); }
	apply(plans: ProfilePlan[]) {
		for (const p of plans) {
			checkProfilePlan(p, (id) => this.byId.get(id));
			for (const g of p.groups) for (const m of g.changes) this.byId.set(m.id, m);
			if (p.clock) {
				const clocks = (this.clocks[p.header.owner] ??= {}), current = clocks[p.header.applies];
				clocks[p.header.applies] = { ...p.clock, ...probeAfter(p, current) };
			}
			// As findHabits does once a plan is written.
			if (p.retire) this.habits.patterns = this.habits.patterns.filter((q) => !p.retire!.includes(habitId(q.owner, q.key)));
		}
		return plans;
	}
	run(join = true, replaced?: Map<string, { owner: string; by: string }>) { return this.apply(this.plan(join, replaced)); }
	get(id: string) { return this.byId.get(id)!; }
}
const versions = (plans: ProfilePlan[]) => plans.filter((p) => p.kind === 'profile_version');
/** Three of the person's sessions on three days, 7 or more apart: a habit that qualifies. */
const three = (w: World, word: string, scope = '/a', at = [30, 22, 15]) => w.add(...at.map((d, i) => pref(`${word} ${i}`, `${word}${i}`, d, scope)));

test('a clock settles a version once it has run 7 data days since the last one, and only then does a habit join', () => {
	const w = new World();
	const id = w.pattern('k1', three(w, 'check'));
	w.sources.push(...work('/a', 29, 28, 27));
	assert.equal(w.ctx().book.byScope.get('/a')!.length, SETTLE_DATA_DAYS - 1, 'fixture: six data days');
	assert.ok(countPattern(w.habits.patterns[0]!, w.byId, w.notOwn, w.ctx().book).pass, 'fixture: it qualifies');
	assert.deepEqual(w.run(), [], 'six days: no version, and qualifying is not membership');
	assert.equal(w.byId.get(id), undefined);
	w.sources.push(...work('/a', 14));
	const [global, a] = versions(w.run());
	assert.deepEqual(global!.header, { owner: 'local', applies: 'global', version: 1, dataDays: [day(30), day(14)], added: [], removed: [], moved: [] });
	assert.deepEqual(global!.groups, [], 'nothing changed everywhere: the clock moves on, no event');
	assert.deepEqual(a!.header, { owner: 'local', applies: '/a', version: 1, dataDays: [day(30), day(14)], added: [id], removed: [], moved: [] });
	assert.deepEqual(a!.clock, { version: 1, through: day(14) });
	const joined = w.get(id);
	assert.ok(member(joined));
	assert.deepEqual(joined.profile, { basis: 'inferred', applies: '/a', version: 1, since: ago(0) });
	assert.equal(a!.groups[0]!.expected.size, 0, 'a new record: nothing to have changed');
	// Six more days: nothing. The seventh: version 2, with no change, so no event.
	w.sources.push(...work('/a', ...span(13, 6)));
	assert.deepEqual(w.run(), []);
	w.sources.push(...work('/a', 7));
	const second = versions(w.run());
	assert.deepEqual(second.map((p) => [p.header.applies, p.header.version, p.groups.length]), [['global', 2, 0], ['/a', 2, 0]]);
});

test('counts are brought up to date only at a version, in its event, and are no membership change; an entry keeps its wording (F20)', () => {
	const w = new World();
	w.sources.push(...work('/a', ...span(60, 7)));
	const records = three(w, 'check');
	const id = w.pattern('k1', records);
	w.run();
	assert.equal(w.get(id).habit!.sessions, 3);
	const more = w.add(pref('check 3', 'check3', 10))[0]!;
	w.habits.patterns[0]!.cites.push(more.id);
	w.habits.patterns[0]!.statement = 'Run the full check first';
	assert.deepEqual(w.run(), [], 'between versions the register stands still');
	assert.equal(w.get(id).habit!.sessions, 3);
	w.sources.push(...work('/a', ...span(9, 6)));
	const [, a] = versions(w.run());
	assert.deepEqual([a!.header.added, a!.header.removed, a!.header.moved, a!.updated], [[], [], [], 1]);
	assert.equal(a!.groups[0]!.changes[0]!.habit!.sessions, 4);
	assert.equal(a!.groups[0]!.changes[0]!.content, 'Habit k1');
	assert.equal(w.habits.patterns[0]!.statement, 'Habit k1', 'the pattern is worded as its entry');
	assert.equal(a!.groups[0]!.expected.get(id), 1, 'written only if the record is as the plan saw it');
});

test('each project keeps its own clock: work elsewhere settles nothing here', () => {
	const w = new World();
	const id = w.pattern('k1', three(w, 'check', '/a'));
	w.sources.push(...work('/b', ...span(14, 10)));
	const plans = versions(w.run());
	assert.deepEqual(plans.map((p) => p.header.applies), ['global', '/b'], '/a has three days, /b ten, everywhere thirteen');
	assert.equal(w.byId.get(id), undefined, 'a /a habit waits for /a\'s clock');
});

test('only work in other projects: a global habit nears its exit line, a project habit does not move', () => {
	const w = new World();
	w.pattern('g', [...three(w, 'everywhere', '/a', [40, 33]), ...w.add(pref('everywhere b', 'eb', 26, '/b'))]);
	w.pattern('p', three(w, 'here', '/a', [40, 33, 26]));
	const standing = (key: string) => countPattern(w.habits.patterns.find((p) => p.key === key)!, w.byId, w.notOwn, w.ctx().book);
	assert.equal(standing('g').applies, 'global'); assert.equal(standing('p').applies, '/a');
	const before = [standing('g').standing.absent, standing('p').standing.absent];
	w.sources.push(...work('/c', ...span(20, 10)));
	assert.deepEqual([standing('g').standing.absent, standing('p').standing.absent], [before[0]! + 10, before[1]!]);
	assert.equal(standing('g').standing.exitLine, EXIT_FLOOR_DAYS);
});

test('a member that no longer qualifies leaves at its clock\'s next version, as expired, and comes back on the same record', () => {
	const w = new World();
	w.sources.push(...work('/a', ...span(60, 7)));
	const records = three(w, 'check');
	const id = w.pattern('k1', records);
	w.run();
	for (const m of records) w.byId.set(m.id, { ...m, status: 'forgotten' });
	assert.deepEqual(w.run(), []);
	assert.ok(member(w.get(id)), 'still in the register until its clock settles');
	w.sources.push(...work('/a', ...span(14, 7)));
	const [, a] = versions(w.run());
	assert.deepEqual(a!.header.removed, [id]); assert.equal(a!.header.replaced, undefined);
	assert.equal(w.get(id).status, 'forgotten');
	assert.equal(w.habits.patterns[0]!.state, 'expired');
	// Its records return and it is said again: the same record is revived at the next version.
	for (const m of records) w.byId.set(m.id, m);
	w.habits.patterns[0]!.cites = [...records, ...w.add(pref('check 3', 'check3', 5))].map((m) => m.id);
	w.sources.push(...work('/a', ...span(7, 7)));
	const [, back] = versions(w.run());
	assert.deepEqual(back!.header.added, [id]);
	assert.equal(w.get(id).status, 'provisional'); assert.equal(w.get(id).profile!.version, 3);
});

test('the person turns a habit down: forgetting takes it out at once with their own event; dreaming never writes it again', () => {
	const w = new World();
	w.sources.push(...work('/a', ...span(60, 7)));
	const id = w.pattern('k1', three(w, 'check'));
	w.run();
	w.byId.set(id, { ...w.get(id), status: 'forgotten', revision: 9 });
	assert.ok(!member(w.get(id)), 'out of the register with the forget itself');
	assert.deepEqual(w.run(), [], 'dreaming writes nothing for it');
	assert.equal(w.habits.patterns[0]!.state, 'dismissed');
	w.sources.push(...work('/a', ...span(14, 7)));
	const [, a] = versions(w.run());
	assert.deepEqual(a!.groups, [], 'though its records still qualify, the next version leaves it out');
	// Taken back: an undo brings it back live, and the pattern with it, with no event.
	w.byId.set(id, { ...w.get(id), status: 'provisional', revision: 10 });
	assert.deepEqual(w.run(), []);
	assert.equal(w.habits.patterns[0]!.state, undefined);
	assert.ok(member(w.get(id)));
});

test('a corrected habit is the person\'s own statement: its pattern is dismissed and never written again, and nothing else is', () => {
	const w = new World();
	w.sources.push(...work('/a', ...span(60, 7)));
	const corrected = w.pattern('k1', three(w, 'check'));
	w.run();
	// `act('correct')` drops habit and profile in the person's own event.
	const { habit: _h, profile: _p, ...own } = w.get(corrected);
	w.byId.set(corrected, { ...own, content: 'My own words', evidence: { basis: 'manual_correction', method: 'manual', sourceId: 'manual:x', at: ago(0) }, revision: 2 });
	assert.deepEqual(w.run(), []);
	assert.equal(w.habits.patterns[0]!.state, 'dismissed');
	assert.equal(w.get(corrected).content, 'My own words', 'the correction is left as the person wrote it');
	w.sources.push(...work('/a', ...span(13, 7)));
	assert.deepEqual(versions(w.run()).flatMap((p) => p.groups), [], 'and it is not written again');
});

test('a replacement waits for the newer pattern to qualify; until then the older one stays, and leaves at its next version as replaced', () => {
	const w = new World();
	w.sources.push(...work('/a', ...span(60, 7)));
	const oldId = w.pattern('old', three(w, 'yarn'));
	w.run();
	const young = w.add(pref('pnpm 0', 'pnpm0', 10))[0]!;
	w.habits.patterns = [{ key: 'new', owner: 'local', statement: 'Use pnpm', cites: [young.id], category: 'tools' }];
	assert.deepEqual(w.run(true, new Map([['old', { owner: 'local', by: 'new' }]])), [], 'the newer one does not qualify yet: nothing at once');
	assert.ok(member(w.get(oldId)));
	assert.deepEqual(w.habits.replaced, { [oldId]: habitId('local', 'new') }, 'remembered: its pattern has left the list');
	w.sources.push(...work('/a', ...span(9, 7)));
	const [, a] = versions(w.run());
	assert.deepEqual([a!.header.removed, a!.header.replaced], [[oldId], [oldId]], 'its pattern was replaced: it leaves as replaced, not as absent');
	assert.equal(w.get(oldId).supersededBy, undefined, 'the newer habit has no record yet: nothing to point at');
	w.run();
	assert.equal(w.habits.replaced, undefined, 'gone, so no longer remembered');
	// An explicit entry is never replaced by an inferred habit (I6).
	const v = new World();
	v.sources.push(...work('/a', ...span(60, 7)));
	const said = v.pattern('said', three(v, 'tabs'));
	v.run();
	v.byId.set(said, { ...v.get(said), profile: { ...v.get(said).profile!, basis: 'explicit' } });
	v.pattern('inferred', three(v, 'spaces', '/a', [29, 21, 14]));
	assert.deepEqual(v.run(true, new Map([['said', { owner: 'local', by: 'inferred' }]])).filter((p) => p.kind === 'profile_change'), []);
	assert.deepEqual(v.setAside, { 'profile: inferred cannot replace explicit': 1 });
	assert.equal(v.habits.replaced, undefined, 'and the claim is not kept');
});

test('a replacement whose newer habit is already a member only takes the older one out, at once', () => {
	const w = new World();
	w.sources.push(...work('/a', ...span(60, 7)));
	const yarn = w.pattern('yarn', three(w, 'yarn'), 'Use yarn');
	const pnpm = w.pattern('pnpm', three(w, 'pnpm', '/a', [29, 21, 14]), 'Use pnpm');
	w.run();
	assert.ok(member(w.get(yarn)) && member(w.get(pnpm)), 'fixture: both members');
	const before = w.get(pnpm);
	// The model now says pnpm replaces yarn; its pattern leaves the list (joinFound).
	w.habits.patterns = w.habits.patterns.filter((p) => p.key !== 'yarn');
	const plans = w.run(true, new Map([['yarn', { owner: 'local', by: 'pnpm' }]]));
	assert.deepEqual(plans.map((p) => [p.kind, p.header]), [['profile_change', { owner: 'local', applies: '/a', version: 1, added: [], removed: [yarn], moved: [], replaced: [yarn] }]]);
	assert.deepEqual(plans[0]!.groups[0]!.changes.map((m) => m.id), [yarn], 'the newer member is not written');
	assert.equal(w.get(yarn).status, 'forgotten'); assert.equal(w.get(yarn).supersededBy, pnpm);
	assert.deepEqual(w.get(pnpm), before);
	w.run();
	assert.equal(w.habits.replaced, undefined);
});

test('a replacement waiting for its newer habit happens at once when that one qualifies, without the model saying it again', () => {
	const w = new World();
	w.sources.push(...work('/a', ...span(60, 7)));
	const oldId = w.pattern('old', three(w, 'yarn'));
	w.run();
	const young = w.add(pref('pnpm 0', 'pnpm0', 10))[0]!;
	w.habits.patterns = [{ key: 'new', owner: 'local', statement: 'Use pnpm', cites: [young.id], category: 'tools' }];
	assert.deepEqual(w.run(true, new Map([['old', { owner: 'local', by: 'new' }]])), []);
	w.habits.patterns[0]!.cites.push(...w.add(pref('pnpm 1', 'pnpm1', 6), pref('pnpm 2', 'pnpm2', 2)).map((m) => m.id));
	const [swap] = w.run();
	const newId = habitId('local', 'new');
	assert.deepEqual([swap!.kind, swap!.header.added, swap!.header.removed, swap!.header.replaced], ['profile_change', [newId], [oldId], [oldId]]);
	assert.ok(member(w.get(newId)));
	assert.equal(w.get(oldId).supersededBy, newId);
});

test('the newest replacement claim wins: a flip back drops the older claim, and the habit stays', () => {
	const w = new World();
	w.sources.push(...work('/a', ...span(60, 7)));
	const yarn = w.pattern('yarn', three(w, 'yarn'), 'Use yarn');
	w.run();
	w.pattern('pnpm', w.add(pref('pnpm 0', 'pnpm0', 10)), 'Use pnpm');
	const pnpm = habitId('local', 'pnpm');
	// pnpm replaces yarn: yarn waits for pnpm to qualify, its pattern still listed and counted.
	assert.deepEqual(w.run(true, new Map([['yarn', { owner: 'local', by: 'pnpm' }]])), []);
	assert.deepEqual(w.habits.replaced, { [yarn]: pnpm });
	assert.ok(w.habits.patterns.some((p) => p.key === 'yarn'), 'a claim moves no pattern until it is carried out');
	// Then the other way round: yarn replaces pnpm. pnpm has no record to replace, so it is replaced at
	// once and leaves the list, and yarn's claim against it goes with it: yarn is counted as before.
	assert.deepEqual(w.run(true, new Map([['pnpm', { owner: 'local', by: 'yarn' }]])), []);
	assert.equal(w.habits.replaced, undefined);
	assert.ok(w.habits.patterns.some((p) => p.key === 'yarn'), 'its pattern stays');
	assert.ok(!w.habits.patterns.some((p) => p.key === 'pnpm'), 'the candidate replaced at once');
	w.sources.push(...work('/a', ...span(9, 7)));
	const [, a] = versions(w.run());
	assert.deepEqual([a!.header.removed, member(w.get(yarn))], [[], true], 'not taken out as replaced');
	// Longer cycles too: a claim that closes one drops the claim it runs into.
	const v = new World();
	const [ka, kb, kc] = ['a', 'b', 'c'].map((k, i) => {
		v.add({ ...pref(`habit ${k}`, k, 30 - i), id: habitId('local', k), habit: { cites: [], sessions: 1, days: 0, lastAt: ago(30 - i), key: k } });
		v.habits.patterns.push({ key: k, owner: 'local', statement: `habit ${k}`, cites: [] });
		return habitId('local', k);
	});
	v.habits.replaced = { [ka!]: kb!, [kb!]: kc! };
	assert.deepEqual(v.plan(true, new Map([['c', { owner: 'local', by: 'a' }]])), []);
	assert.deepEqual(v.habits.replaced, { [ka!]: kb!, [kc!]: ka! }, 'c by a is the newest claim; b by c, which closed the cycle, goes');
});

test('a damaged table of claims is set right when read: no habit replaces itself, and a saved cycle is broken', () => {
	const w = new World();
	w.sources.push(...work('/a', ...span(60, 7)));
	const yarn = w.pattern('yarn', three(w, 'yarn'), 'Use yarn');
	const pnpm = w.pattern('pnpm', three(w, 'pnpm', '/a', [29, 21, 14]), 'Use pnpm');
	w.run();
	w.habits.replaced = { [yarn]: yarn };
	assert.deepEqual(w.run(), [], 'nothing is written, and nothing fails');
	assert.equal(w.habits.replaced, undefined);
	assert.ok(member(w.get(yarn)));
	// A saved cycle: the later entry, as the newer claim, breaks it; the one left is carried out.
	w.habits.patterns = w.habits.patterns.filter((p) => p.key !== 'yarn');
	w.habits.replaced = { [pnpm]: yarn, [yarn]: pnpm };
	const [swap] = w.run();
	assert.deepEqual([swap!.kind, swap!.header.removed], ['profile_change', [yarn]]);
	assert.ok(member(w.get(pnpm)));
});

test('a replacement claim whose newer habit the person turned down, or that left the list, no longer holds', () => {
	const w = new World();
	w.sources.push(...work('/a', ...span(60, 7)));
	const yarn = w.pattern('yarn', three(w, 'yarn'), 'Use yarn');
	w.run();
	w.habits.patterns.push({ key: 'pnpm', owner: 'local', statement: 'Use pnpm', cites: [], state: 'dismissed' });
	assert.deepEqual(w.run(true, new Map([['yarn', { owner: 'local', by: 'pnpm' }], ['gone', { owner: 'local', by: 'nowhere' }]])), []);
	assert.equal(w.habits.replaced, undefined);
	assert.ok(w.habits.patterns.some((p) => p.key === 'yarn'), 'yarn is counted as before');
	w.sources.push(...work('/a', ...span(9, 7)));
	const [, a] = versions(w.run());
	assert.deepEqual([a!.header.removed, member(w.get(yarn))], [[], true]);
});

test('a member the person kept by undoing its exit is absent from then on: it leaves only after a whole window past the anchor', () => {
	const w = new World();
	w.sources.push(...work('/a', ...span(60, 7)));
	const id = w.pattern('k1', three(w, 'check'));
	w.run();
	// The person undid its exit 10 days ago (restoreStanding with heldAt): held from then.
	w.byId.set(id, { ...w.get(id), profile: { ...w.get(id).profile!, heldAt: ago(10) } });
	const later = [...span(14, 4), ...span(9, 14)];
	w.sources.push(...work('/a', ...later));
	const [, a] = versions(w.run());
	assert.deepEqual(a!.header.removed, [], '14 data days since the anchor: at its line, it stays (18 since it was last said)');
	assert.ok(member(w.get(id)));
	w.sources.push(...work('/a', ...span(-5, 7)));
	const [, b] = versions(w.run());
	assert.deepEqual(b!.header.removed, [id], 'past a whole window since the anchor, it leaves as any habit does');
	// Without the anchor the same days take it out at the first of those versions.
	const v = new World();
	v.sources.push(...work('/a', ...span(60, 7)));
	const vid = v.pattern('k1', three(v, 'check'));
	v.run();
	v.sources.push(...work('/a', ...later));
	assert.deepEqual(versions(v.run())[1]!.header.removed, [vid]);
});

test('a member the person moved back by undoing a move moves again only on evidence said after that', () => {
	const w = new World();
	w.sources.push(...work('/a', ...span(80, 7)), ...work('/b', ...span(70, 7)));
	const id = w.pattern('k1', three(w, 'check', '/a', [60, 52, 45]));
	w.run();
	w.habits.patterns[0]!.cites.push(...w.add(pref('check b', 'cb', 40, '/b')).map((m) => m.id));
	w.sources.push(...work('/a', ...span(39, 7)));
	w.run();
	assert.equal(w.get(id).profile!.applies, 'global', 'fixture: said in /b too, it moved everywhere');
	// The person undid the move 30 days ago: back in /a, held from then.
	w.byId.set(id, { ...w.get(id), profile: { ...w.get(id).profile!, applies: '/a', heldAt: ago(30) } });
	w.sources.push(...work('/a', ...span(29, 7)));
	assert.deepEqual(w.run().flatMap((p) => p.header.moved), [], 'nothing said since: it stays where the person put it');
	assert.equal(w.get(id).profile!.applies, '/a');
	// Said again in /b and /a after the undo: that evidence moves it.
	w.habits.patterns[0]!.cites.push(...w.add(pref('check b2', 'cb2', 20, '/b'), pref('check a2', 'ca2', 19, '/a')).map((m) => m.id));
	w.sources.push(...work('/a', ...span(18, 7)));
	assert.deepEqual(w.run().flatMap((p) => p.header.moved), [id]);
	assert.equal(w.get(id).profile!.applies, 'global');
});

test('a claim the person undid is not carried out again, and the older habit is counted as before', () => {
	const w = new World();
	w.sources.push(...work('/a', ...span(60, 7)));
	const yarn = w.pattern('yarn', three(w, 'yarn'), 'Use yarn');
	const pnpm = w.pattern('pnpm', three(w, 'pnpm', '/a', [29, 21, 14]), 'Use pnpm');
	w.run();
	w.byId.set(yarn, { ...w.get(yarn), habit: { ...w.get(yarn).habit!, kept: [pnpm] } });
	assert.deepEqual(w.run(true, new Map([['yarn', { owner: 'local', by: 'pnpm' }]])), []);
	assert.deepEqual(w.setAside, { 'profile: replacement the person undid': 1 });
	assert.equal(w.habits.replaced, undefined);
	assert.ok(w.habits.patterns.some((p) => p.key === 'yarn'));
	w.sources.push(...work('/a', ...span(13, 7)));
	const [, a] = versions(w.run());
	assert.deepEqual(a!.header.removed, []);
	assert.deepEqual(w.get(yarn).habit!.kept, [pnpm], 'kept through the recount');
});

test('a record an older release edited out of shape keeps its profile field but is no member, and is judged again at its next version', () => {
	const w = new World();
	w.sources.push(...work('/a', ...span(60, 7)));
	const id = w.pattern('k1', three(w, 'check'));
	w.run();
	const m = w.get(id);
	assert.ok(member(m));
	assert.equal(member({ ...m, kind: 'decision' }), false, 'a decision is no member');
	assert.equal(member({ ...m, habit: undefined }), false, 'an inferred member is counted');
	assert.equal(member({ ...m, scope: 'host-a' }), false, 'a project entry is filed in a project');
	assert.ok(member({ ...m, scope: 'host-a', profile: { ...m.profile!, applies: 'global' } }));
	w.byId.set(id, { ...m, kind: 'decision', revision: m.revision + 1 });
	w.sources.push(...work('/a', ...span(14, 7)));
	const [, a] = versions(w.run());
	assert.deepEqual(a!.header.added, [id], 'it joins again, as a record an older release wrote');
	assert.equal(w.get(id).kind, 'preference');
	assert.ok(member(w.get(id)));
	// A member can only be written as one.
	const plan = { ...a!, header: { ...a!.header, added: [] }, groups: [{ ...a!.groups[0]!, changes: [{ ...w.get(id), kind: 'decision' as const }] }] };
	assert.throws(() => checkProfilePlan(plan, () => undefined), /member/u);
});

test('a lost list of patterns is rebuilt from the members that carry their key, so they keep their ids', () => {
	const w = new World();
	w.sources.push(...work('/a', ...span(60, 7)));
	const records = three(w, 'check');
	const id = w.pattern('k1', records, 'Run the check');
	const gone = w.pattern('k2', three(w, 'lint', '/a', [29, 21, 14]), 'Run the linter');
	w.run();
	assert.equal(w.get(id).habit!.key, 'k1', 'a member carries its pattern\'s key');
	w.byId.set(gone, { ...w.get(gone), status: 'forgotten' });
	const legacy = { ...pref('Old habit', 'y', 15), id: habitId('local', 'k3'), habit: { cites: [], sessions: 3, days: 15, lastAt: ago(15) } };
	const swapped = { ...pref('Use yarn', 'z', 15), id: habitId('local', 'k4'), habit: { cites: [], sessions: 3, days: 15, lastAt: ago(15), key: 'k4' },
		profile: { basis: 'inferred' as const, applies: '/a', version: 1, since: ago(15) } };
	w.add(legacy, swapped);
	w.habits = emptyHabitState();
	w.habits.replaced = { [swapped.id]: id };
	// One a claim stands against is rebuilt too: a claim moves no pattern until it is carried out.
	assert.equal(restorePatterns(w.habits, [...w.byId.values()]), 2, 'not a forgotten one, or one without a key');
	assert.deepEqual(w.habits.patterns, [{ key: 'k1', owner: 'local', statement: 'Run the check', cites: records.map((m) => m.id) },
		{ key: 'k4', owner: 'local', statement: 'Use yarn', cites: [] }]);
	w.add(pref('check 3', 'check3', 10));
	w.habits.patterns[0]!.cites.push([...w.byId.values()].find((m) => m.content === 'check 3')!.id);
	w.sources.push(...work('/a', ...span(13, 7)));
	const [, a] = versions(w.run());
	assert.deepEqual([a!.header.added, a!.header.removed.includes(id)], [[], false], 'the same member, counted again');
	assert.equal(w.get(swapped.id).supersededBy, id, 'the claim against the other is carried out, its pattern with it');
	assert.ok(!w.habits.patterns.some((p) => p.key === 'k4'));
	assert.ok(member(w.get(id)));
	assert.equal(w.get(id).habit!.sessions, 4);
});

test('a move is one change: anything to or from everywhere is settled by the global clock, between projects by where it goes', () => {
	const w = new World();
	w.sources.push(...work('/a', ...span(80, 7)), ...work('/b', ...span(70, 7)));
	const a = three(w, 'check', '/a', [60, 52, 45]);
	const id = w.pattern('k1', a);
	w.run();
	assert.equal(w.get(id).profile!.applies, '/a');
	// Said in /b too: it now applies everywhere. /a's clock settles first and leaves it be.
	w.habits.patterns[0]!.cites.push(...w.add(pref('check b', 'cb', 40, '/b')).map((m) => m.id));
	w.sources.push(...work('/a', ...span(39, 7)));
	const first = w.plan();
	const aVersion = first.find((p) => p.header.applies === '/a')!;
	assert.deepEqual([aVersion.header.removed, aVersion.header.moved], [[], []], '/a does not remove what moves elsewhere');
	const global = first.find((p) => p.header.applies === 'global')!;
	assert.deepEqual(global.header.moved, [id], 'everywhere settles the move');
	w.apply(first);
	assert.deepEqual(w.get(id).profile, { basis: 'inferred', applies: 'global', version: 2, since: ago(0) }, 'its version is the global clock\'s, where it now applies');
	// Its /b records go: it narrows back to /a, again at the global clock, though /a has not run.
	for (const m of [...w.byId.values()].filter((r) => r.scope === '/b' && !r.habit)) w.byId.set(m.id, { ...m, status: 'forgotten' });
	w.sources.push(...work('/b', ...span(30, 7)));
	const back = w.run();
	assert.deepEqual(back.map((p) => [p.header.applies, p.header.moved]), [['global', [id]], ['/b', []]]);
	assert.equal(w.get(id).profile!.applies, '/a');
	assert.equal(w.get(id).profile!.version, w.clocks.local!['/a']!.version, 'its run of versions starts afresh where it now applies');
});

test('records an older release wrote are judged again at their clock\'s first version; one with no pattern simply leaves', () => {
	const w = new World();
	w.sources.push(...work('/a', ...span(60, 7)));
	const records = three(w, 'check');
	const id = w.pattern('k1', records);
	const legacy = { ...pref('Run the check', 'x', 15), id, sourceEntryId: 'dream:old', habit: { cites: [], sessions: 3, days: 15, lastAt: ago(15) } };
	const orphan = { ...pref('Old habit', 'y', 15), id: habitId('local', 'gone'), sourceEntryId: 'dream:old', habit: { cites: [], sessions: 3, days: 15, lastAt: ago(15) } };
	w.add(legacy, orphan);
	const [, a] = versions(w.run());
	assert.deepEqual([a!.header.added, a!.header.removed, a!.header.replaced], [[id], [orphan.id], undefined], 'an orphan is not a replacement');
	assert.equal(w.get(id).profile!.applies, '/a');
	assert.equal(w.get(orphan.id).status, 'forgotten');
	assert.equal(w.get(orphan.id).supersededBy, undefined);
});

test('with habits off nothing joins, and an owner holding no habit record settles nothing at all', () => {
	const w = new World();
	w.sources.push(...work('/a', ...span(60, 7)));
	w.pattern('k1', three(w, 'check'));
	assert.deepEqual(w.run(false), [], 'no habit record: no clock moves, nothing is written');
	const v = new World();
	v.sources.push(...work('/a', ...span(60, 7)));
	const records = three(v, 'check');
	const id = v.pattern('k1', records);
	v.run();
	v.pattern('k2', three(v, 'other', '/a', [29, 21, 14]));
	for (const m of records) v.byId.set(m.id, { ...m, status: 'forgotten' });
	v.sources.push(...work('/a', ...span(13, 7)));
	const [, a] = versions(v.run(false));
	assert.deepEqual([a!.header.added, a!.header.removed], [[], [id]], 'what no longer qualifies still leaves; nothing new joins');
});

test('the register\'s rules are enforced where it is written', () => {
	const w = new World();
	w.sources.push(...work('/a', ...span(60, 7)));
	const id = w.pattern('k1', three(w, 'check'));
	const [, a] = versions(w.plan());
	const plain = pref('not a habit', 's', 3);
	const bad = (mutate: (p: ProfilePlan) => void, why: RegExp) => {
		const p = structuredClone(a!) as ProfilePlan;
		mutate(p);
		assert.throws(() => checkProfilePlan(p, (x) => w.byId.get(x)), why);
	};
	bad((p) => { p.groups[0]!.changes.push(plain); }, /not a habit record/u);
	bad((p) => { p.header.added = []; p.header.moved = [id]; }, /added|moved/u);
	// Said outright or inferred, a member is written only as a habit record (T5 convention 1).
	bad((p) => { const m = p.groups[0]!.changes[0]!; m.profile!.basis = 'explicit'; delete m.habit; }, /not a habit record|member/u);
	bad((p) => { p.header.rebased = [id]; }, /header|rebased/u);
	bad((p) => { p.clock = { version: 2, through: p.clock!.through }; }, /clock/u);
	bad((p) => { p.header.removed = [id]; }, /header|removed/u);
	bad((p) => { p.header.added = []; }, /added/u);
	assert.doesNotThrow(() => checkProfilePlan(a!, (x) => w.byId.get(x)));
});

test('a lost state: each clock goes on from its newest version event', () => {
	const headers = [{ owner: 'local', applies: '/a', version: 3, dataDays: [day(30), day(20)] as [string, string], added: [], removed: [], moved: [] },
		{ owner: 'local', applies: '/a', version: 4, dataDays: [day(19), day(10)] as [string, string], added: [], removed: [], moved: [] },
		{ owner: 'tenant-a', applies: 'global', version: 9, dataDays: [day(9), day(1)] as [string, string], added: [], removed: [], moved: [] }];
	assert.deepEqual(recoverClock(headers, 'local', '/a'), { version: 4, through: day(10) });
	assert.equal(recoverClock(headers, 'local', 'global'), undefined);
});

// T5: what the person says outright (design doc "T5 实现约定" 1-12). It is carried by a habit record
// like any member, rests on records filed as their own words (I5), joins at the next dream when the
// reply calls it lasting, and leaves by the same exit line, or at once when what it rests on is taken back.
/** A record filed as the person's own words, said in `session`. */
function own(content: string, session: string, daysAgo: number, scope = '/a', extra: Partial<DurableMemory> = {}): DurableMemory {
	const at = ago(daysAgo), source = `user:${session}:e${n}`;
	return { ...pref(content, session, daysAgo, scope), sourceEntryId: source, evidence: { basis: 'user_statement', method: 'model', sourceId: source, at }, ...extra };
}
/** Clocks that settled version 2 the day after `through` days ago: no version is due for a while. */
function between(through = 41): World {
	const w = new World();
	w.clocks = { local: { global: { version: 2, through: day(through) }, '/a': { version: 2, through: day(through) } } };
	return w;
}
/** A pattern about tools resting on `records`, called lasting in this run. */
function outright(w: World, key: string, records: DurableMemory[], statement = 'Use pnpm for installs') {
	const id = w.pattern(key, records, statement);
	w.habits.patterns.find((p) => p.key === key)!.category = 'tools';
	w.lasting.add(key);
	return id;
}

test('said outright in one session, it joins at the next dream between versions, at its clock\'s version; whatever it is about; not unless it is one of those, in the person\'s own words', () => {
	const w = between();
	const id = outright(w, 'k1', w.add(own('Always use pnpm for installs', 'u1', 40)));
	w.lasting.clear();
	assert.deepEqual(w.run(), [], 'not one of the statements asked about for itself');
	w.lasting.add('k1');
	// The four things a profile holds are what an inferred habit is about; what they said outright has no category (F43).
	delete w.habits.patterns[0]!.category;
	const [plan, ...more] = w.run();
	assert.equal(more.length, 0);
	assert.equal(plan!.kind, 'profile_change', 'an instant change, no version');
	assert.deepEqual(plan!.header, { owner: 'local', applies: '/a', version: 2, added: [id], removed: [], moved: [] });
	const joined = w.get(id);
	assert.deepEqual(joined.profile, { basis: 'explicit', applies: '/a', version: 2, since: ago(0) }, 'said once, in one project: it applies there');
	assert.equal(joined.habit!.sessions, 1, 'one session is enough');
	assert.ok(joined.habit, 'carried by a habit record, like an inferred member (convention 1)');
	assert.equal(w.get(w.byId.get(joined.habit!.cites[0]!)!.id).profile, undefined, 'the person\'s own record is left as it is');

	// The same words from a summary are not said outright. What they put right they say by that, and no session has to say it again (K87).
	const v = between();
	outright(v, 'k1', v.add(pref('Always use pnpm for installs', 's1', 40)));
	assert.deepEqual(v.run(), [], 'filed from a summary');
	const u = between();
	const fixed = u.add(own('Use pnpm for installs', 'u1', 40, '/a', { evidence: { basis: 'manual_correction', method: 'manual', sourceId: 'manual:x', at: ago(39) } }))[0]!;
	const put = outright(u, 'k1', [fixed]);
	assert.deepEqual(u.run().map((p) => p.header.added), [[put]]);
	assert.deepEqual([u.get(put).profile!.basis, u.get(put).habit!.words], ['explicit', { [fixed.id]: fingerprint(fixed.content).slice(0, 16) }], 'the line keeps what the record said then');
});

test('said outright, it leaves by the same exit line as any member, at a version, as expired', () => {
	const w = between();
	const id = outright(w, 'k1', w.add(own('Always use pnpm for installs', 'u1', 40)));
	w.run();
	w.lasting.clear();
	w.sources.push(...work('/a', ...span(39, 14)));
	const [, held] = versions(w.run());
	assert.equal(held!.header.removed.length, 0, 'absent 14 data days: not past the line, though one session would never pass the count');
	assert.equal(w.get(id).profile!.basis, 'explicit');
	w.sources.push(...work('/a', ...span(25, 7)));
	const [, gone] = versions(w.run());
	assert.deepEqual(gone!.header.removed, [id]);
	assert.equal(w.get(id).status, 'forgotten');
	assert.equal(w.habits.patterns[0]!.state, 'expired', 'it can come back, on the same record');
});

test('an inferred habit never replaces one said outright, whatever record carries it; one said outright does (T5 convention 9)', () => {
	const w = between();
	const old = outright(w, 'k1', w.add(own('Always use pnpm for installs', 'u1', 40)));
	w.run();
	w.lasting.clear();
	const yarn = w.pattern('k2', three(w, 'yarn', '/a', [39, 31, 24]), 'Use yarn for installs');
	w.habits.patterns.find((p) => p.key === 'k2')!.category = 'tools';
	assert.ok(countPattern(w.habits.patterns.find((p) => p.key === 'k2')!, w.byId, w.notOwn, w.ctx().book).pass, 'fixture: the newer one qualifies');
	const claim = new Map([['k1', { owner: 'local', by: 'k2' }]]);
	assert.deepEqual(w.run(true, claim), []);
	assert.deepEqual(w.setAside, { 'profile: inferred cannot replace explicit': 1 });
	assert.equal(w.habits.replaced, undefined, 'not kept waiting either');
	assert.ok(member(w.get(old)));

	// The newer one said outright too: it replaces at once and joins as said outright.
	w.habits.patterns.find((p) => p.key === 'k2')!.cites.push(w.add(own('Use yarn for installs from now on', 'u5', 20))[0]!.id);
	w.lasting.add('k2');
	const [plan] = w.run(true, claim);
	assert.deepEqual(plan!.header, { owner: 'local', applies: '/a', version: 2, added: [yarn], removed: [old], moved: [], replaced: [old] });
	assert.equal(w.get(old).supersededBy, yarn);
	assert.equal(w.get(yarn).profile!.basis, 'explicit');

	// An older release's member said outright without a habit record: still never replaced by an inferred one.
	const v = between();
	const legacy = habitId('local', 'k9');
	v.add({ ...own('Always use pnpm for installs', 'u1', 40), id: legacy, profile: { basis: 'explicit', applies: '/a', version: 1, since: ago(40) } });
	v.pattern('k9', []);
	v.pattern('k2', three(v, 'yarn', '/a', [39, 31, 24]), 'Use yarn for installs');
	v.run(true, new Map([['k9', { owner: 'local', by: 'k2' }]]));
	assert.deepEqual(v.setAside, { 'profile: inferred cannot replace explicit': 1 });
	assert.equal(v.get(legacy).status, 'provisional');

	// A claim waiting on an inferred member the person now says outright: dropped, and the member becomes
	// theirs in this run; the newer habit qualifying later does not take it out (#126 review B2).
	const x = new World();
	x.sources.push(...work('/a', ...span(60, 7)));
	const pnpm = x.pattern('k1', three(x, 'pnpm'), 'Use pnpm for installs');
	x.habits.patterns[0]!.category = 'tools';
	x.run();
	assert.equal(x.get(pnpm).profile!.basis, 'inferred', 'fixture: joined at a version');
	const later = x.pattern('k2', x.add(pref('yarn 0', 'yarn0', 5)), 'Use yarn for installs');
	x.habits.patterns[1]!.category = 'tools';
	x.habits.replaced = { [pnpm]: later };
	x.habits.patterns[0]!.cites.push(x.add(own('Always use pnpm for installs', 'u9', 3))[0]!.id);
	x.lasting.add('k1');
	const [rebase, ...rest] = x.run();
	assert.equal(rest.length, 0);
	assert.deepEqual(rebase!.header.rebased, [pnpm]);
	assert.equal(x.get(pnpm).profile!.basis, 'explicit');
	assert.equal(x.habits.replaced, undefined, 'the claim is dropped, not kept waiting');
	assert.deepEqual(x.setAside, { 'profile: inferred cannot replace explicit': 1 });
	x.lasting.clear();
	x.habits.patterns[1]!.cites.push(...three(x, 'yarn', '/a', [30, 22, 15]).map((m) => m.id));
	x.run(true, new Map([['k1', { owner: 'local', by: 'k2' }]]));
	assert.ok(member(x.get(pnpm)), 'still theirs once the newer one qualifies');
	assert.equal(x.setAside['profile: inferred cannot replace explicit'], 2);
});

test('what it rests on taken back by the person: the next dream archives it in one change and turns it down; only what they say outright after they took it back brings it back', () => {
	const w = between();
	const [rule] = w.add(own('Always use pnpm for installs', 'u1', 40));
	const id = outright(w, 'k1', [rule!]);
	w.run();
	w.lasting.clear();
	// `/memory notmine`: filed back as summary, stamped.
	w.byId.set(rule!.id, { ...rule!, notMine: ago(10), evidence: { ...rule!.evidence!, basis: 'summary' }, revision: 2 });
	const [plan, ...more] = w.run();
	assert.equal(more.length, 0);
	assert.equal(plan!.kind, 'profile_change');
	assert.deepEqual(plan!.header, { owner: 'local', applies: '/a', version: 2, added: [], removed: [id], moved: [] });
	assert.equal(w.get(id).status, 'forgotten');
	assert.ok(w.get(id).habit!.cites.includes(rule!.id), 'its habit is left as it was: the event shows what it rested on');
	assert.equal(w.habits.patterns[0]!.state, 'dismissed');
	assert.deepEqual([w.habits.patterns[0]!.dismissedAt, w.habits.patterns[0]!.dismissedOn], [ago(10), day(10)], 'turned down when they took it back, not when the run saw it (F32)');
	assert.deepEqual(w.run(), [], 'one event for one leaving');

	// Said an hour before that: not back. An hour after, on the same day: back, on the same record.
	const hour = 1 / 24;
	w.habits.patterns[0]!.cites.push(w.add(own('pnpm for installs, really', 'u2', 10 + hour))[0]!.id);
	w.lasting.add('k1');
	assert.deepEqual(w.run(), [], 'not on what was said before');
	const [since] = w.add(own('Installs go through pnpm', 'u3', 10 - hour));
	w.habits.patterns[0]!.cites.push(since!.id);
	const [back] = w.run();
	assert.deepEqual(back!.header.added, [id]);
	assert.equal(w.get(id).profile!.basis, 'explicit');
	assert.equal(w.habits.patterns[0]!.state, undefined);
	assert.deepEqual([w.habits.patterns[0]!.dismissedOn, w.habits.patterns[0]!.dismissedAt], [undefined, ago(10)], 'when they took it back stays: it rests on what they said since');
	assert.deepEqual(w.run(), []);
	// Gone for a reason that is no act of theirs: it stays, and as they did say it before, nothing is reported.
	w.byId.delete(since!.id);
	assert.deepEqual([w.run(), w.warnings], [[], []]);
	// That one forgotten too: what they said before does not hold it up.
	w.byId.set(since!.id, { ...since!, status: 'forgotten', updatedAt: ago(4), revision: 2 });
	assert.deepEqual(w.run()[0]!.header.removed, [id]);
	assert.equal(w.habits.patterns[0]!.dismissedAt, ago(4));

	// Forgotten by the person: the same. Gone for a reason that is no act of theirs: reported, kept as it is.
	const v = between();
	const [said] = v.add(own('Always use pnpm for installs', 'u1', 40));
	const vid = outright(v, 'k1', [said!]);
	v.run();
	v.lasting.clear();
	v.byId.delete(said!.id);
	assert.deepEqual(v.run(), []);
	assert.match(v.warnings.join('\n'), /said outright and rests on nothing the person said/u);
	assert.ok(member(v.get(vid)));
	v.byId.set(said!.id, { ...said!, status: 'forgotten', updatedAt: ago(5), revision: 2 });
	assert.deepEqual(v.run()[0]!.header.removed, [vid]);
	assert.equal(v.habits.patterns[0]!.dismissedAt, ago(5));
});

test('a line an older release turned down has the day only: it comes back on what the person said after that day, never on a summary', () => {
	const setup = (extra: Partial<Pattern>, record: DurableMemory, notOwn: string[] = []) => {
		const w = between(), [rule] = w.add(own('Always use pnpm for installs', 'u1', 40)), id = outright(w, 'k1', [rule!]);
		w.run();
		w.byId.set(id, { ...w.get(id), status: 'forgotten', updatedAt: ago(20), revision: 2 });
		Object.assign(w.habits.patterns[0]!, { state: 'dismissed', ...extra });
		w.habits.patterns[0]!.cites.push(w.add(record)[0]!.id);
		for (const session of notOwn) w.notOwn.add(session);
		return { p: w.habits.patterns[0]!, back: w.run().length > 0 };
	};
	const hour = 1 / 24, started = now - Date.parse(`${day(0)}T00:00:00.000Z`), into = started / DAY;
	/** `h` hours into the day `d` days ago. */
	const on = (d: number, h: number) => d + into - h * hour;
	assert.equal(setup({ dismissedOn: day(12) }, own('Installs go through pnpm', 'u2', on(12, 23))).back, false, 'that same day');
	const next = setup({ dismissedOn: day(12) }, own('Installs go through pnpm', 'u2', on(11, 1)));
	assert.ok(next.back, 'the day after');
	assert.equal(next.p.dismissedAt, `${day(12)}T23:59:59.999Z`, 'and that day stays with it');
	// Turned down again by an older release, which leaves the time of the first in place: the day is the later one.
	assert.equal(setup({ dismissedOn: day(12), dismissedAt: ago(30) }, own('Installs go through pnpm', 'u2', on(20, 1))).back, false);
	assert.ok(setup({ dismissedOn: day(12), dismissedAt: ago(30) }, own('Installs go through pnpm', 'u2', on(11, 1))).back);
	// A summary of a later session that says their old statement again, word for word: they did not.
	const repeated = own('Installs go through pnpm', 'u2', 40, '/a', { seen: [['u2', day(40)], ['u3', day(3)]] });
	assert.equal(setup({ dismissedOn: day(12), dismissedAt: ago(12) }, repeated).back, false);
	// What they typed as a correction is theirs, once a session since says it.
	const corrected = (d: number): DurableMemory => ({ ...repeated, seen: [['u2', day(40)], ['u3', day(d)]], evidence: { basis: 'manual_correction', method: 'manual', sourceId: 'manual:x', at: ago(30) } });
	assert.equal(setup({ dismissedOn: day(12), dismissedAt: ago(12) }, corrected(12)).back, false);
	assert.ok(setup({ dismissedOn: day(12), dismissedAt: ago(12) }, corrected(11)).back);
	// No day at all, on a list put back from the records: the day the record last changed.
	assert.equal(setup({}, own('Installs go through pnpm', 'u2', on(20, 23))).back, false);
	assert.ok(setup({}, own('Installs go through pnpm', 'u2', on(19, 1))).back);
	// Said since in a session that is not theirs after all: only the earlier one counts.
	const elsewhere = own('Installs go through pnpm', 'x2', 5, '/a', { seen: [['u2', day(40)], ['x2', day(5)]] });
	assert.ok(setup({ dismissedOn: day(12), dismissedAt: ago(12) }, elsewhere).back, 'fixture');
	assert.equal(setup({ dismissedOn: day(12), dismissedAt: ago(12) }, elsewhere, ['x2']).back, false);
	// A summary that says it, however late, is not the person laying it down.
	assert.equal(setup({ dismissedOn: day(12), dismissedAt: ago(12) }, pref('Installs go through pnpm', 'u2', 3)).back, false);
});

test('the history is read again for a line turned down only once its record has changed: the time of the last turning down counts, and what the check made of it since goes', () => {
	const w = between(), [rule] = w.add(own('Always use pnpm for installs', 'u1', 40)), id = outright(w, 'k1', [rule!]);
	w.run();
	const p = w.habits.patterns[0]!, line = w.get(id);
	let read = 0, at: string | undefined;
	const see = (record: DurableMemory, dropped?: string) => {
		w.byId.set(id, record); at = dropped; read = 0;
		turnDown(w.habits, { byId: w.byId, now, reverted: () => false, droppedAt: () => { read++; return at; } });
		return [p.state, p.dismissedAt, p.dismissedOn, read];
	};
	assert.deepEqual(see(line), [undefined, undefined, undefined, 0]);
	const gone = { ...line, status: 'forgotten' as const, revision: 2 };
	assert.deepEqual(see(gone, ago(9)), ['dismissed', ago(9), day(9), 1]);
	assert.deepEqual(see(gone, ago(9)), ['dismissed', ago(9), day(9), 0]);
	// Taken back and turned down again since.
	p.check = { asks: { fails: 1 } };
	assert.deepEqual(see({ ...gone, revision: 4 }, ago(6)), ['dismissed', ago(6), day(6), 1]);
	assert.equal(p.check, undefined);
	assert.deepEqual(see({ ...gone, revision: 4 }, ago(6)), ['dismissed', ago(6), day(6), 0]);
	// Changed otherwise, or taken out by a dream: the time stays.
	assert.deepEqual(see({ ...gone, revision: 5 }, ago(6)), ['dismissed', ago(6), day(6), 1]);
	assert.deepEqual(see({ ...gone, revision: 6 }), ['dismissed', ago(6), day(6), 1]);
	// Turned down by an older release, which keeps the day only: a time before the end of it is the same turning down.
	delete p.dismissedAt; delete p.dismissedRev;
	assert.deepEqual(see(gone, ago(6)), ['dismissed', undefined, day(6), 1]);
	assert.deepEqual(see(line), [undefined, undefined, undefined, 0]);
	assert.equal('dismissedRev' in p, false);
});

test('what it rests on taken away before the person kept it with an undo stays kept, unreported; taken away after, it leaves; a disowned session counts from when it was disowned', () => {
	const setup = (heldDaysAgo: number) => {
		const w = between();
		const [rule] = w.add(own('Always use pnpm for installs', 'u1', 40));
		const id = outright(w, 'k1', [rule!]);
		w.run();
		w.lasting.clear();
		// The person kept it as it was with an undo (the anchor), then disowned the session it was said in, 3 days ago.
		w.byId.set(id, { ...w.get(id), profile: { ...w.get(id).profile!, heldAt: ago(heldDaysAgo) } });
		w.notOwn.add('u1');
		w.disowned.set('u1', ago(3));
		return { w, id, rule: rule! };
	};
	// Disowned after the anchor: it leaves, turned down when the session was disowned, though the record itself last changed 40 days ago.
	const after = setup(5);
	assert.equal(after.rule.updatedAt, ago(40), 'fixture: the record is older than the act');
	assert.deepEqual(after.w.run()[0]!.header.removed, [after.id]);
	assert.equal(after.w.habits.patterns[0]!.dismissedAt, ago(3));
	// Disowned before the anchor: what the person kept stays, and nothing is reported, run after run, even once its count no longer cites the record.
	const before = setup(1);
	assert.deepEqual(before.w.run(), []);
	before.w.byId.set(before.id, { ...before.w.get(before.id), habit: { ...before.w.get(before.id).habit!, cites: [] } });
	assert.deepEqual(before.w.run(), []);
	assert.ok(member(before.w.get(before.id)));
	assert.deepEqual(before.w.warnings, []);
});

test('an inferred member the person then says outright becomes theirs in one change, listed as rebased; its undo lists it again', () => {
	const w = new World();
	w.sources.push(...work('/a', ...span(60, 7)));
	const id = w.pattern('k1', three(w, 'pnpm'), 'Use pnpm for installs');
	w.run();
	const before = w.get(id);
	assert.equal(before.profile!.basis, 'inferred', 'fixture: joined at a version');
	w.habits.patterns[0]!.cites.push(w.add(own('Always use pnpm for installs', 'u9', 12))[0]!.id);
	w.habits.patterns[0]!.category = 'tools';
	w.lasting.add('k1');
	const [plan, ...more] = w.run();
	assert.equal(more.length, 0);
	assert.deepEqual(plan!.header, { owner: 'local', applies: '/a', version: 1, added: [], removed: [], moved: [], rebased: [id] });
	const after = w.get(id);
	assert.deepEqual(after.profile, { ...before.profile!, basis: 'explicit' }, 'version and since stay');
	assert.deepEqual(undoHeader(plan!.header, [after], [before], {}).rebased, [id], 'an undo of it is reported the same way');
	assert.deepEqual(w.run(), [], 'once');
});

test('cites are cut to 64: what it was said outright on first, then the newest', () => {
	const w = new World();
	const [old] = w.add(own('Always use pnpm for installs', 'u0', 90));
	const said = w.add(...Array.from({ length: MAX_HABIT_CITES + 6 }, (_, i) => pref(`pnpm, again ${i}`, `s${i}`, 80 - i)));
	w.pattern('k1', [old!, ...said]);
	const count = countPattern(w.habits.patterns[0]!, w.byId, w.notOwn, w.ctx().book);
	assert.equal(count.habit.cites.length, MAX_HABIT_CITES);
	assert.ok(count.habit.cites.includes(old!.id), 'the old statement is not pushed out, so it is not read as taken back');
	assert.deepEqual(count.basis, [old!.id]);
	assert.equal(count.basisLast, day(90));
	assert.ok(!count.habit.cites.includes(said[0]!.id), 'the oldest summary record is the one that goes');
});

test('a habit said in two projects stays everywhere however many of its newest records fall in one (T4 convention 20, F8)', () => {
	const w = new World();
	const q = w.add(...Array.from({ length: 5 }, (_, i) => pref(`lint q ${i}`, `q${i}`, 200 - i, '/q')));
	const p = w.add(...Array.from({ length: 70 }, (_, i) => pref(`lint p ${i}`, `p${i}`, 190 - i, '/p')));
	w.pattern('k1', [...q, ...p]);
	const pattern = w.habits.patterns[0]!;
	const count = () => countPattern(pattern, w.byId, w.notOwn, w.ctx().book);
	const first = count();
	assert.equal(first.applies, 'global');
	assert.equal(first.habit.cites.length, MAX_HABIT_CITES);
	assert.ok(first.habit.cites.includes(q[4]!.id), 'the newest record from /q is kept');
	assert.ok(!first.habit.cites.includes(q[3]!.id) && !first.habit.cites.includes(p[0]!.id), 'the rest go oldest first');
	// Each count reads only what the last one kept: before T4 convention 20 the second one read 64 records
	// from /p and narrowed to it, and the next record from /q widened it again.
	for (let round = 0; round < 3; round++) {
		pattern.cites.push(...w.add(...Array.from({ length: 30 }, (_, i) => pref(`lint p+ ${round} ${i}`, `r${round}${i}`, 110 - round * 30 - i, '/p'))).map((m) => m.id));
		assert.equal(count().applies, 'global', `round ${round}`);
		assert.ok(pattern.cites.includes(q[4]!.id));
	}
});

test('cutting cites never changes where a habit applies, nor drops all of what it was said outright on (T4 convention 20)', () => {
	let seed = 7;
	const rand = (n: number) => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed % n; };
	for (let k = 0; k < 150; k++) {
		const w = new World();
		const places = 1 + rand(k % 3 === 0 ? 80 : 4), size = 1 + rand(160), stated = rand(3) === 0 ? rand(size + 1) : 0;
		const scopes = Array.from({ length: places }, (_, i) => i === 0 && rand(2) ? 'legacy' : `/s${i}`);
		const records = w.add(...Array.from({ length: size }, (_, i) => {
			const scope = scopes[rand(places)]!, at = 400 - i;
			return i < stated ? own(`said ${k} ${i}`, `o${k}x${i}`, at, scope) : pref(`seen ${k} ${i}`, `s${k}x${i}`, at, scope);
		}));
		w.pattern('k', records);
		const pattern = w.habits.patterns[0]!;
		const before = appliesOf(records.map((m) => m.scope));
		const first = countPattern(pattern, w.byId, w.notOwn, w.ctx().book);
		assert.equal(first.applies, before, `case ${k}: counted on every record`);
		assert.ok(pattern.cites.length <= MAX_HABIT_CITES);
		assert.equal(appliesOf(pattern.cites.map((id) => w.get(id).scope)), before, `case ${k}: the records kept apply where all of them do`);
		assert.equal(countPattern(pattern, w.byId, w.notOwn, w.ctx().book).applies, before, `case ${k}: and the next count reads the same`);
		if (stated) assert.ok(first.basis.length >= Math.min(stated, MAX_BASIS_KEPT), `case ${k}: what it was said outright on stays`);
	}
	// Said outright 64 times in one project: what it was said on still leaves room for the other project.
	const w = new World();
	const [elsewhere] = w.add(pref('tabs elsewhere', 'e0', 300, '/q'));
	const stated = w.add(...Array.from({ length: MAX_HABIT_CITES }, (_, i) => own(`tabs ${i}`, `t${i}`, 200 - i, '/p')));
	w.pattern('k', [elsewhere!, ...stated]);
	const count = countPattern(w.habits.patterns[0]!, w.byId, w.notOwn, w.ctx().book);
	assert.equal(count.applies, 'global');
	assert.ok(count.habit.cites.includes(elsewhere!.id));
	assert.equal(count.basis.length, MAX_HABIT_CITES - 1, 'the newest of the rest fill up to 64');
	assert.ok(!count.basis.includes(stated[0]!.id), 'the oldest statement is the one that goes');
});

test('the model may narrow where a habit applies to one project, never widen it (T5 convention 7)', () => {
	const w = new World();
	w.pattern('k1', [...three(w, 'lint', '/a', [30, 22]), ...three(w, 'lint', '/b', [15])]);
	const p = w.habits.patterns[0]!;
	assert.equal(countPattern(p, w.byId, w.notOwn, w.ctx().book).applies, 'global', 'fixture: said in two projects');
	p.scope = 'project';
	assert.equal(countPattern(p, w.byId, w.notOwn, w.ctx().book).applies, '/b', 'narrowed to the project of its newest evidence');
	const v = new World();
	v.pattern('k1', three(v, 'lint'));
	v.habits.patterns[0]!.scope = 'anywhere';
	assert.equal(countPattern(v.habits.patterns[0]!, v.byId, v.notOwn, v.ctx().book).applies, '/a', 'never widened');
});

test('a line the person forgot comes back in the same wording once they say it outright again, and by no count (I7, F31)', () => {
	const statement = 'Install with pnpm';
	/** In the profile as said outright, then forgotten by the person twelve days ago: its text is blocked, as every forgotten one is. */
	const forgotten = () => {
		const w = between(), id = outright(w, 'k1', w.add(own('Always use pnpm for installs', 'u1', 40)));
		w.habits.patterns[0]!.statement = statement;
		w.run();
		assert.equal(w.get(id).content, statement, 'fixture');
		w.byId.set(id, { ...w.get(id), status: 'forgotten', revision: 2 });
		Object.assign(w.habits.patterns[0]!, { state: 'dismissed', dismissedOn: day(12) });
		w.blocked.add(statement);
		return { w, id };
	};
	const cite = (w: World, ...records: DurableMemory[]) => w.habits.patterns[0]!.cites.push(...w.add(...records).map((m) => m.id));

	const { w, id } = forgotten();
	assert.deepEqual(w.run(), [], 'not on what was said before');
	cite(w, own('From now on install with pnpm after all', 'u2', 5));
	const [back, ...more] = w.run();
	assert.deepEqual([back!.header.added, more.length], [[id], 0]);
	assert.deepEqual([w.get(id).content, w.get(id).status, w.get(id).profile!.basis], [statement, 'provisional', 'explicit']);
	assert.equal(w.habits.patterns[0]!.state, undefined);
	assert.deepEqual(w.run(), [], 'and stays');

	// Said in as many sessions as make a habit, but never outright: not back.
	const counted = forgotten();
	counted.w.lasting.clear();
	cite(counted.w, ...[11, 6, 2].map((d, i) => pref(`Install with pnpm ${i}`, `s${i}`, d)));
	counted.w.sources.push(...work('/a', ...span(11, 9)));
	assert.ok(countPattern(counted.w.habits.patterns[0]!, counted.w.byId, counted.w.notOwn, counted.w.ctx().book).pass, 'fixture: it qualifies');
	assert.ok(counted.w.run().every((p) => !p.header.added.length));
	assert.equal(counted.w.get(counted.id).status, 'forgotten');

	// The wording of a line that was never in the profile, forgotten elsewhere: the exception is not for it.
	const other = between();
	outright(other, 'k1', other.add(own('Always use pnpm for installs', 'u1', 5)));
	other.blocked.add(other.habits.patterns[0]!.statement);
	assert.deepEqual(other.run(), []);
});

test('a pattern whose record the person corrected into their own takes a new key when they say it outright again later (T5 convention 1)', () => {
	const w = between();
	const taken = habitId('local', 'k1');
	const fixed = w.add({ ...own('Use pnpm for installs', 'u1', 12), id: taken, seen: [['u1', day(12)]],
		evidence: { basis: 'manual_correction', method: 'manual', sourceId: 'manual:x', at: ago(12) } })[0]!;
	outright(w, 'k1', [fixed]);
	w.habits.patterns[0]!.state = 'dismissed';
	w.habits.patterns[0]!.dismissedOn = day(12);
	assert.deepEqual(w.run(), [], 'corrected that day: no later session yet');
	w.byId.set(taken, { ...fixed, seen: [['u1', day(12)], ['u4', day(8)]], revision: 2 });
	const [plan] = w.run();
	const key = w.habits.patterns[0]!.key, id = habitId('local', key);
	assert.notEqual(key, 'k1');
	assert.deepEqual(plan!.header.added, [id]);
	assert.equal(w.get(id).profile!.basis, 'explicit');
	assert.deepEqual(w.get(taken), { ...fixed, seen: [['u1', day(12)], ['u4', day(8)]], revision: 2 }, 'the person\'s own record is never written over');
});

test('a claim that a pattern whose key the person\'s own record holds replaces an older habit is dropped before the pattern takes a new key (F10)', () => {
	const w = new World();
	w.sources.push(...work('/a', ...span(60, 7)));
	const oldId = w.pattern('old', three(w, 'yarn'));
	w.run();
	assert.ok(member(w.get(oldId)), 'fixture: version 1 holds the older habit');
	// The newer pattern's key is taken by a record the person corrected into their own words, so the
	// pattern is turned down; said outright in a later session, it comes back under a new key.
	const taken = habitId('local', 'k1');
	const fixed = w.add({ ...own('Use pnpm for installs', 'u1', 12), id: taken, seen: [['u1', day(12)], ['u4', day(8)]],
		evidence: { basis: 'manual_correction', method: 'manual', sourceId: 'manual:x', at: ago(12) } })[0]!;
	outright(w, 'k1', [fixed]);
	Object.assign(w.habits.patterns.find((p) => p.key === 'k1')!, { state: 'dismissed', dismissedOn: day(12) });
	const [plan, ...more] = w.run(true, new Map([['old', { owner: 'local', by: 'k1' }]]));
	const key = w.habits.patterns.find((p) => p.statement === 'Use pnpm for installs')!.key, id = habitId('local', key);
	assert.notEqual(key, 'k1', 'fixture: it took a new key');
	assert.deepEqual([plan!.header.added, plan!.header.removed, more.length], [[id], [], 0], 'it joins; the older habit is not replaced in this run');
	assert.equal(w.habits.replaced, undefined, 'the claim named a turned-down pattern: dropped, so none is left on the key it left');
	assert.ok(member(w.get(oldId)), 'the older habit stays until a reply claims the replacement again');
	const [again] = w.run(true, new Map([['old', { owner: 'local', by: key }]]));
	assert.deepEqual([again!.header.removed, again!.header.replaced], [[oldId], [oldId]], 'a claim on the new key is carried out like any other');
	assert.equal(w.get(oldId).supersededBy, id);
});

test('a new pattern joins at a version only with a category the profile holds; a member without one stays', () => {
	const w = new World();
	w.sources.push(...work('/a', ...span(60, 7)));
	const id = w.pattern('k1', three(w, 'check'));
	delete w.habits.patterns[0]!.category;
	const [, a] = versions(w.run());
	assert.deepEqual(a!.header.added, [], 'no category: not in');
	w.habits.patterns[0]!.category = 'process';
	w.sources.push(...work('/a', ...span(13, 7)));
	assert.deepEqual(versions(w.run())[1]!.header.added, [id]);
	delete w.habits.patterns[0]!.category;
	w.sources.push(...work('/a', ...span(6, 7)));
	const [, later] = versions(w.run());
	assert.deepEqual(later!.header.removed, [], 'a member is not taken out for want of a category');
	assert.ok(member(w.get(id)));
});

test('the probe as stored: counted at each version with it on, kept for one out on probe, ended by a version with it off (T8 conventions 1, 2, 10)', () => {
	const probe = { every: 4, members: ['a', 'b', 'c'], on: '2026-12-01' };
	assert.deepEqual(settleProbe(undefined, probe), { streak: { a: 0, b: 0, c: 0 } }, 'none counted yet: each joined at or since the last settlement');
	assert.deepEqual(settleProbe({ version: 3, through: '2026-11-20', streak: { a: 2, b: 3, gone: 1 }, probing: { c: '2026-10-01', left: '2026-10-01' } }, probe),
		{ streak: { a: 3 }, probing: { b: '2026-12-01', c: '2026-10-01' } }, 'one more version; the fourth takes b out from today; c keeps its day; keys of non-members dropped');
	assert.deepEqual(probeOf({ version: 1, through: '2026-11-20', streak: { a: -1, b: 1.5, c: 'x' as never, d: 2 }, probing: ['a'] as never }), { streak: { d: 2 }, probing: {} }, 'read wide: anything out of shape is nothing');
	const stored: Clock = { version: 3, through: '2026-11-20', streak: { a: 1 }, probing: { b: '2026-10-01' } };
	assert.deepEqual(probeAfter({ kind: 'profile_change' }, stored), { streak: { a: 1 }, probing: { b: '2026-10-01' } }, 'a change between versions leaves it');
	assert.deepEqual(probeAfter({ kind: 'profile_version' }, stored), {}, 'a version with the probe off: no run in the block goes on, nothing is out');
	assert.deepEqual(probeAfter({ kind: 'profile_version', probe }, stored), { streak: { a: 2, c: 0 }, probing: { b: '2026-10-01' } });
});

test('F18: a member taken out on probe instead of leaving is written per key against the probe as stored then: a put-back in between stands (F17 convention 12)', () => {
	const probe = { every: 4, members: ['x', 'y', 'z'], on: '2026-12-19', withdraw: ['x'] };
	assert.deepEqual(settleProbe({ version: 3, through: '2026-12-10', streak: { z: 1 } }, probe), { streak: { y: 0, z: 2 }, probing: { x: '2026-12-19' } },
		'x out from today, no run counted; y, put back by a session start after the plan was made, starts at none');
	assert.deepEqual(settleProbe({ version: 3, through: '2026-12-10', streak: { z: 1 }, probing: { y: '2026-11-01' } }, probe), { streak: { z: 2 }, probing: { x: '2026-12-19', y: '2026-11-01' } },
		'y still out at the write keeps its own day');
	assert.deepEqual(settleProbe({ version: 3, through: '2026-12-10', streak: { x: 2 } }, { ...probe, withdraw: [] }), { streak: { x: 3, y: 0, z: 0 } }, 'without it, x counts on');
});

test('the dream report names each member a version took out on probe, by id, clock and why: its run in the block, or instead of leaving (F17 convention 12 ②, rev 179)', () => {
	const probe = { every: 4, members: ['w', 'x', 'y', 'z'], on: '2026-12-19', withdraw: ['x'] };
	const plan = { header: { owner: 'local', applies: 'global', version: 7, added: [], removed: [], moved: [] }, probe };
	const before: Clock = { version: 6, through: '2026-12-10', streak: { y: 3, z: 1 }, probing: { w: '2026-11-01' } };
	const after = { version: 7, through: '2026-12-18', ...probeAfter({ kind: 'profile_version', probe }, before) };
	const out = wentOut(plan, before, after);
	assert.deepEqual(out, [
		{ id: 'x', owner: 'local', applies: 'global', version: 7, why: 'set aside' },
		{ id: 'y', owner: 'local', applies: 'global', version: 7, why: 'cadence' },
	], 'w was out already, z counts on: neither is named');
	assert.deepEqual(wentOut({ header: plan.header }, before, after), [], 'only a version with the probe on takes one out');
	const report = { runId: 'r', manual: true, hygiene: { duplicates: 0, contained: 0, fragments: 0, conflicts: 0 }, groups: 0, merged: 0, mergedAway: 0, retired: 0,
		rewritten: 0, calls: 0, usd: 0, waiting: 0, models: [], failures: [], events: 0, setAside: {}, habits: { read: 0, patterns: 0, added: 0, updated: 0, retired: 0, versions: 1 } } as DreamReport;
	const line = summarize({ ...report, outOnProbe: [...out, { ...out[1]!, id: 'v', applies: '/p', version: 2 }] });
	assert.ok(line.endsWith(`; out on probe ${PROBE_WHY.cadence}: y (everywhere, version 7), v (/p, version 2); out on probe ${PROBE_WHY['set aside']}: x (everywhere, version 7)`), line);
	assert.equal(summarize(report).includes('out on probe'), false, 'none out, nothing said; an older release\'s report has no field');
	assert.ok(summarize({ ...report, outOnProbe: [{ id: 'q', why: 'other' }, null, ...out.slice(0, 1)] as never }).endsWith(`: x (everywhere, version 7)`), 'read wide: an entry out of shape is left out');
});

test('an inferred member in the block four versions in a row goes out on probe at the fourth; one starts at none at the version that puts it in, not where it joined; one said outright is never counted (T8)', () => {
	const w = new World();
	w.probeEvery = 4;
	const check = w.pattern('check', three(w, 'check', '/a', [100, 93, 86]));
	const tabs = w.pattern('tabs', three(w, 'tabs', '/a', [100, 93, 86]));
	w.sources.push(...work('/a', ...span(85, 4)));
	const probe = () => probeOf(w.clocks.local?.['/a']);
	let next = 81;
	/** Seven more data days on /a, the habits named said again on the first; the dream runs on the last, days ago, which it returns too. */
	const version = (...again: string[]) => {
		for (const key of again) w.habits.patterns.find((p) => p.key === key)!.cites.push(w.add(pref(`${key} again ${next}`, `${key}${next}`, next))[0]!.id);
		w.sources.push(...work('/a', ...span(next - 1, 6)));
		w.dreamt = next - 6; next -= 7;
		const [, a] = versions(w.run());
		assert.ok(a, 'a version of /a');
		return { probe: a!.probe, on: day(w.dreamt) };
	};
	w.dreamt = 82;
	w.run();
	assert.ok(member(w.get(check)) && member(w.get(tabs)));
	assert.deepEqual(probe(), { streak: {}, probing: {} }, 'joined at this version: not in the block before it is said again');
	w.byId.set(tabs, { ...w.get(tabs), profile: { ...w.get(tabs).profile!, basis: 'explicit' } });
	assert.deepEqual(version('check', 'tabs').probe?.members, [check], 'only inferred members are counted');
	assert.deepEqual(probe(), { streak: { [check]: 0 }, probing: {} }, 'said again since: in the block from here, no version there yet');
	version('check', 'tabs');
	assert.deepEqual(probe(), { streak: { [check]: 1 }, probing: {} });
	const pnpm = w.pattern('pnpm', three(w, 'pnpm', '/a', [80, 76, 72]));
	version('check', 'tabs');
	assert.ok(member(w.get(pnpm)), 'fixture: pnpm joined at version 4');
	assert.deepEqual(probe(), { streak: { [check]: 2 }, probing: {} }, 'pnpm waits to be said again: not counted');
	version('check', 'tabs', 'pnpm');
	assert.deepEqual(probe(), { streak: { [check]: 3, [pnpm]: 0 }, probing: {} });
	const { on } = version('check', 'tabs', 'pnpm');
	assert.deepEqual(probe(), { streak: { [pnpm]: 1 }, probing: { [check]: on } }, 'in the block four full versions: out on probe, from the day of this settlement');
	assert.ok(member(w.get(check)), 'still a member: the register and the record are as they were');
	assert.deepEqual([...onProbe({ version: 1, clocks: w.clocks }, (id) => w.byId.get(id)).keys()], [check]);
	// Not said again: it stays out, version after version, until it leaves the profile as any member does.
	let left = false;
	for (let i = 0; i < 4 && !left; i++) {
		version('tabs', 'pnpm');
		left = !member(w.get(check));
		assert.equal(probe().probing[check], left ? undefined : on, left ? 'gone: its key is dropped' : 'still out');
	}
	assert.ok(left, 'it left by absence');
	const last = version('tabs', 'pnpm').on;
	assert.deepEqual(probe(), { streak: {}, probing: { [pnpm]: last } }, 'and pnpm, four versions in, is out too');
	// The probe turned off: the next version ends every run and every probe.
	w.probeEvery = 0;
	assert.equal(version('tabs', 'pnpm').probe, undefined);
	assert.deepEqual(probe(), { streak: {}, probing: {} });
});

test('only an inferred member of the same clock is out on probe; any other key is ignored (T8 convention 1)', () => {
	const w = new World();
	w.sources.push(...work('/a', ...span(60, 7)));
	const a = w.pattern('a', three(w, 'check'));
	const b = w.pattern('b', three(w, 'tabs'));
	w.run();
	w.byId.set(b, { ...w.get(b), profile: { ...w.get(b).profile!, basis: 'explicit' } });
	const state = { version: 1 as const, clocks: { local: { '/a': { version: 1, through: day(54), probing: { [a]: day(0), [b]: day(0), gone: day(0) } }, global: { version: 1, through: day(54), probing: { [a]: day(0) } } } } };
	assert.deepEqual([...onProbe(state, (id) => w.byId.get(id))], [[a, { owner: 'local', applies: '/a', since: day(0) }]]);
});

test('the probe reads the sessions a habit was said in as its count does (T8 convention 3)', () => {
	const w = new World();
	const records = three(w, 'check', '/a', [30, 22, 15]);
	const [merged, into] = w.add(pref('check merged', 'm1', 12), pref('check merged into', 'm2', 9));
	w.byId.set(merged!.id, { ...merged!, status: 'forgotten', supersededBy: into!.id });
	const [again] = w.add(pref('check twice', 'check1', 8));
	const [notTheirs] = w.add(pref('check bot', 'bot', 5));
	w.notOwn.add('bot');
	const [elsewhere] = w.add(pref('check host', 'h', 4, 'host:x'));
	w.pattern('k', [...records, merged!, again!, notTheirs!, elsewhere!]);
	const p = w.habits.patterns[0]!, cites = [...p.cites], book = w.ctx().book;
	const count = countPattern(p, w.byId, w.notOwn, book);
	const days = sessionDays(cites, 'local', w.byId, w.notOwn, book);
	assert.equal(days.size, count.habit.sessions);
	assert.deepEqual([...new Set(days.values())].sort(), count.evidence);
	assert.deepEqual([...days.keys()].sort(), ['check0', 'check1', 'check2', 'm2'], 'a merged record counts as the one it went into; not their own, or another owner\'s, does not');
	assert.equal(days.get('check1'), day(22), 'a session on the first day it was seen');
	// Nor one the entry check found not to say it (F20).
	const check = { yes: ['check0', 'check1', 'm2'], no: ['check2'] };
	assert.deepEqual([...sessionDays(cites, 'local', w.byId, w.notOwn, book, undefined, { check }).keys()].sort(), ['check0', 'check1', 'm2']);
	assert.equal(countPattern({ ...p, check, cites }, w.byId, w.notOwn, book).habit.sessions, 3);
});
