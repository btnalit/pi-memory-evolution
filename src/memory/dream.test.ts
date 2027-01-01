import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { MemoryStore, type DurableMemory } from './memory-store.ts';
import { openDatabase } from './sqlite.ts';
import { fingerprint } from './privacy.ts';
import { DEFAULT_DREAM_POLICY, loadDreamPolicy, PROBE_EVERY_WARNING } from './dream-policy.ts';
import { planHygiene, selectGroups, type DreamContext, type DreamGroup } from './dream-select.ts';
import { judgeDream } from './dream-contract.ts';
import { dreamDue, runDream } from './dream.ts';
import { EvolutionError } from './recovery.ts';
import type { CompleteMemory } from '../adapter/pi-api.ts';

const host = { model: { provider: 'fake', id: 'model' } } as unknown as ExtensionContext;
const day = (d: number, h = 9) => new Date(Date.UTC(2026, 10, d, h)).toISOString();
let counter = 0;
/** A record exactly as the store holds one; evidence defaults to a heuristic summary draft. */
function record(content: string, extra: Partial<DurableMemory> = {}): DurableMemory {
	const at = extra.updatedAt ?? day(1);
	const source = extra.sourceEntryId ?? 'compact:s1:a';
	return { id: fingerprint(`${content}:${counter++}`), kind: 'project_state', content, scope: '/p', sourceEntryId: source, createdAt: at, updatedAt: at,
		revision: 1, layer: 'durable', status: 'provisional', evidence: { basis: 'summary', method: 'local', sourceId: source, at }, ...extra };
}
const context = (extra: Partial<DreamContext> = {}): DreamContext => ({ now: Date.parse(day(28)), pendingTargets: new Set(), recentlyChanged: new Set(),
	seen: new Map(), latestVersion: new Map(), ...extra });
/** Writes records straight into a store, as history would have left them. */
function seed(dir: string, records: DurableMemory[]) {
	const db = openDatabase(join(dir, 'memory.sqlite'));
	try { for (const m of records) db.prepare('INSERT INTO memories VALUES (?,?,?,?)').run(m.id, m.scope, fingerprint(m.content), JSON.stringify(m)); }
	finally { db.close(); }
}
function using(fn: (s: MemoryStore, dir: string) => void | Promise<void>) {
	return async () => {
		const dir = mkdtempSync(join(tmpdir(), 'pme-dream-'));
		const s = new MemoryStore(dir);
		try { await fn(s, dir); } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
	};
}

test('dream.json: missing means defaults; anything malformed turns dreaming off and says so', () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-dream-policy-'));
	try {
		assert.deepEqual(loadDreamPolicy(dir), { policy: DEFAULT_DREAM_POLICY });
		writeFileSync(join(dir, 'dream.json'), '{"callsPerRun":2,"enabled":true}');
		assert.equal(loadDreamPolicy(dir).policy.callsPerRun, 2);
		assert.deepEqual([DEFAULT_DREAM_POLICY.habits, DEFAULT_DREAM_POLICY.resident], [true, true], 'habits and the resident block are on by default');
		writeFileSync(join(dir, 'dream.json'), '{"resident":false}');
		assert.deepEqual([loadDreamPolicy(dir).policy.habits, loadDreamPolicy(dir).policy.resident], [true, false], 'the block alone turned off');
		writeFileSync(join(dir, 'dream.json'), '{"habits":false}');
		assert.deepEqual([loadDreamPolicy(dir).policy.habits, loadDreamPolicy(dir).policy.resident], [false, true], 'habits off takes the block with it, whatever its own setting (blockOn)');
		// The probe (T8 convention 7): on by default, every 4 versions; 0 turns it off; out of range reads as 4, said.
		assert.equal(DEFAULT_DREAM_POLICY.probeEvery, 4);
		for (const every of [0, 3, 8]) {
			writeFileSync(join(dir, 'dream.json'), JSON.stringify({ probeEvery: every }));
			assert.deepEqual(loadDreamPolicy(dir), { policy: { ...DEFAULT_DREAM_POLICY, probeEvery: every } });
		}
		for (const bad of ['{"probeEvery":2}', '{"probeEvery":9}', '{"probeEvery":4.5}', '{"probeEvery":"4"}', '{"probeEvery":null}']) {
			writeFileSync(join(dir, 'dream.json'), bad);
			assert.deepEqual(loadDreamPolicy(dir), { policy: DEFAULT_DREAM_POLICY, warning: PROBE_EVERY_WARNING }, `${bad}: dreaming stays on`);
		}
		for (const bad of ['{"callsPerRun":0}', '{"surprise":1}', '{"enabled":"yes"}', '{"resident":1}', '{"resident":1,"probeEvery":2}', 'not json', '[]']) {
			writeFileSync(join(dir, 'dream.json'), bad);
			const loaded = loadDreamPolicy(dir);
			assert.equal(loaded.policy.enabled, false, bad); assert.equal(loaded.error, 'Invalid dream.json', bad);
		}
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test('hygiene retires only what another record already says, keeping every number, negation and status', () => {
	const strong = record('Atlas pins Node 22.19.0 and 24 for CI and release builds.', { kind: 'fact', evidence: { basis: 'summary', method: 'model', sourceId: 's', at: day(2) } });
	const same = record('atlas pins node 22.19.0 and 24 for CI and release builds', { kind: 'fact' });
	const contained = record('Atlas pins Node 22.19.0 for CI builds.', { kind: 'fact' });
	const otherVersion = record('Atlas pins Node 22.18.0 for CI builds.', { kind: 'fact' });
	const negated = record('Atlas does not pin Node for CI release builds.', { kind: 'fact' });
	const fragment = record('[done] Reviewed CI mechanisms:');
	const userSaid = record('Atlas pins Node 22.19.0 for CI.', { kind: 'fact', evidence: { basis: 'user_statement', method: 'model', sourceId: 'u', at: day(1) } });
	const pending = record('[pending] Atlas CI release builds pinned to Node 22.19.0 and 24 everywhere');
	const plans = planHygiene([strong, same, contained, otherVersion, negated, fragment, userSaid, pending], context(), 1);
	const retired = new Map(plans.flatMap((p) => p.retire.map((r) => [r.id, { rule: p.rule, by: r.by }])));
	assert.deepEqual(retired.get(same.id), { rule: 'duplicates', by: strong.id }, 'the stronger record survives a duplicate');
	assert.deepEqual(retired.get(contained.id), { rule: 'contained', by: strong.id });
	assert.equal(retired.get(fragment.id)?.rule, 'fragments');
	for (const kept of [strong, otherVersion, negated, userSaid, pending]) assert.ok(!retired.has(kept.id), kept.content);
	// The cap bounds one run per origin.
	assert.equal(planHygiene([strong, same, contained, fragment], context(), 0.25).flatMap((p) => p.retire).length, 1);
});

test('hygiene retires empty-section placeholders filed as drafts, never a stated or model record', () => {
	const drafts = ['[Blocked] (none)', '[In Progress] (none)', '[Blocked] None.'].map((c) => record(c));
	const pref = record('(none)', { kind: 'preference' });
	const real = record('[Blocked] None of the CI runners have Node 24');
	const userSaid = record('[Blocked] N/A', { evidence: { basis: 'user_statement', method: 'model', sourceId: 'u', at: day(1) } });
	const modelSaid = record('[Blocked] Nothing yet.', { evidence: { basis: 'summary', method: 'model', sourceId: 's', at: day(1) } });
	const plans = planHygiene([...drafts, pref, real, userSaid, modelSaid], context(), 1);
	const retired = new Map(plans.flatMap((p) => p.retire.map((r) => [r.id, p.rule])));
	// "(none)" and "None." fold to the same text, so one may go as the other's duplicate; none survives.
	for (const m of [...drafts, pref]) assert.ok(['fragments', 'duplicates'].includes(retired.get(m.id)!), m.content);
	assert.equal(retired.get(pref.id), 'fragments');
	for (const kept of [real, userSaid, modelSaid]) assert.ok(!retired.has(kept.id), kept.content);
});

test('selection: only changed, related, untidy records reach a model, and identities in use stay out', () => {
	const a = record('[done] Atlas release notes drafted for version 2 rollout plan');
	const b = record('[done] Atlas release notes drafted for version 2 rollout plan and reviewed');
	const c = record('[pending] Atlas release notes for version 2 rollout plan awaiting review', { updatedAt: day(3) });
	const lone = record('[done] Borealis database migrated to schema v9 on the staging cluster');
	const pinned = record('[done] Atlas release notes drafted for version 2 rollout plan, pinned', { layer: 'pinned' });
	const { groups } = selectGroups([a, b, c, lone, pinned], context(), 10);
	assert.equal(groups.length, 1);
	assert.deepEqual(new Set(groups[0]!.ids), new Set([a.id, b.id, c.id]), 'a lone record and a pinned one never travel');
	assert.ok(groups[0]!.reasons.some((r) => r.includes('conflicting status')));
	// Nominated by a waiting progress source, or already looked at at this revision: not offered.
	assert.equal(selectGroups([a, b, c], context({ pendingTargets: new Set([a.id, b.id]) }), 10).groups.length, 0);
	const seen = new Map([a, b, c].map((m) => [m.id, { revision: 1, attempts: 0 }]));
	assert.equal(selectGroups([a, b, c], context({ seen }), 10).groups.length, 0, 'nothing changed since the last look');
	assert.equal(selectGroups([a, b, c], context({ seen: new Map([[a.id, { revision: 1, attempts: 1 }]]) }), 10).groups.length, 1, 'one failed look is retried');
	const gaveUp = (days: number) => selectGroups([a, b, c], context({ seen: new Map([a, b, c].map((m) => [m.id, { revision: 1, attempts: 2, at: context().now - days * 86_400_000 }])) }), 10).groups.length;
	assert.deepEqual([gaveUp(6), gaveUp(8)], [0, 1], 'after two it rests for a week, and is looked at again with nothing changed');
	// Same input, same plan.
	assert.deepEqual(selectGroups([a, b, c, lone], context(), 10), selectGroups([a, b, c, lone], context(), 10));
});

test('selection: a group already judged tidy is not sent again in full when one record joins it', () => {
	const steps = ['paged on-call', 'rotated consumer pods', 'drained dead letters', 'raised consumer limit', 'added backlog alert',
		'wrote runbook', 'reviewed dashboard', 'retried stuck messages'];
	const tidy = steps.map((t, i) => record(`[done] Payments queue backlog incident on the checkout cluster, ops team handled it: ${t}`, { updatedAt: day(2 + i) }));
	// The first look sends the whole neighbourhood, as before.
	const first = selectGroups(tidy, context(), 10).groups;
	assert.ok(first[0]!.ids.length > 5, `first look sent ${first[0]!.ids.length}`);
	// An earlier call judged all eight tidy; nothing changed, so nothing is sent.
	const seen = new Map(tidy.map((m) => [m.id, { revision: 1, attempts: 0 }]));
	assert.equal(selectGroups(tidy, context({ seen }), 10).groups.length, 0);
	// One record joins: it travels with its closest few, not with all eight again.
	const added = record('[done] Payments queue backlog incident on the checkout cluster, ops team handled it: closed postmortem', { updatedAt: day(12) });
	const { groups } = selectGroups([...tidy, added], context({ seen }), 10);
	assert.equal(groups.length, 1);
	assert.equal(groups[0]!.ids[0], added.id);
	assert.ok(groups[0]!.ids.length <= 5, `sent ${groups[0]!.ids.length} records`);
	// Only the new relations count: the new draft's own debt (2 for a draft, 9 for its neighbours) and
	// 3 for each tidy record's link to it, not their links to one another, which were already judged.
	assert.equal(groups[0]!.debt, 2 + 9 + 3 * (groups[0]!.ids.length - 1));
	// Equally similar context goes newest first: one ticket per record, a new ticket travels with the
	// four latest, not with whichever ids sort first.
	const tickets = Array.from({ length: 8 }, (_, i) => record(`[done] answered support ticket #${101 + i} for the onboarding queue`, { updatedAt: day(1 + i) }));
	const later = record('[done] answered support ticket #109 for the onboarding queue', { updatedAt: day(12) });
	const picked = selectGroups([...tickets, later], context({ seen: new Map(tickets.map((m) => [m.id, { revision: 1, attempts: 0 }])) }), 10).groups[0]!.ids;
	assert.deepEqual(new Set(picked.slice(1)), new Set(tickets.slice(-4).map((m) => m.id)));
	// A new record beside a single old one is still looked at (an update can replace a value).
	const old = record('[pending] Seed round: pitch deck v1 drafted, 0 investor meetings booked.');
	const update = record('[pending] Seed round: pitch deck v1 drafted, 6 investor meetings booked.', { updatedAt: day(9) });
	const pair = selectGroups([old, update], context({ seen: new Map([[old.id, { revision: 1, attempts: 0 }]]) }), 10).groups;
	assert.deepEqual(pair.map((g) => new Set(g.ids)), [new Set([old.id, update.id])]);
});

test('session-version groups gather an earlier summary version\'s drafts with the current version for reference', () => {
	const old = ['Explored Cirrus logging options', 'Read the Cirrus alert rules', 'Drafted the Cirrus dashboard layout'].map((t, i) =>
		record(`[done] ${t} ${i}`, { sourceEntryId: 'compact:s1:a' }));
	const current = record('[in progress] Cirrus alerts wiring and dashboard layout', { sourceEntryId: 'compact:s1:b' });
	const { groups } = selectGroups([...old, current], context({ latestVersion: new Map([['s1', 'compact:s1:b']]) }), 10);
	assert.equal(groups[0]?.type, 'session');
	assert.deepEqual(new Set(groups[0]!.ids), new Set([...old.map((m) => m.id), current.id]));
});

// What a dream reply may and may not do, judged without a model.
function judge(records: DurableMemory[], operations: unknown[], ctx = context()) {
	const group: DreamGroup = { type: 'similar', scope: '/p', ids: records.map((m) => m.id), debt: 10, reasons: [] };
	return judgeDream(JSON.stringify({ operations }), new Map([['g1', group]]), new Map(records.map((m) => [m.id, m])), ctx);
}
/** A reply whose every operation is set aside is answered with nothing to apply; it does not fail the call. */
const setAside = (outcome: ReturnType<typeof judge>, message?: string) => { assert.equal(outcome.plans.length, 0, message); assert.equal(outcome.dropped, outcome.total, message); assert.ok(outcome.dropped > 0, message); };
test('a merge keeps the strongest record\'s id, lowers nothing, and points the others at it', () => {
	const older = record('[done] Atlas schema migrated to v3', { updatedAt: day(1) });
	const newer = record('[done] Atlas CLI renamed to atlas-ctl after the v3 migration', { updatedAt: day(2), evidence: { basis: 'summary', method: 'model', sourceId: 'compact:s1:b', at: day(2) } });
	const { plans } = judge([older, newer], [{ op: 'merge', group: 'g1', ids: [older.id, newer.id], kind: 'project_state',
		content: '[done] 2026-11-02: Atlas schema migrated to v3 and the CLI renamed to atlas-ctl.', searchTerms: ['Atlas', '迁移'] }]);
	const changes = new Map(plans[0]!.changes.map((m) => [m.id, m]));
	const survivor = changes.get(newer.id)!;
	assert.equal(survivor.status, 'provisional');
	assert.deepEqual(survivor.evidence, { basis: 'summary', method: 'model', sourceId: 'compact:s1:b', at: day(2) });
	assert.deepEqual(survivor.mergedFrom, [older.id]);
	assert.equal(changes.get(older.id)!.status, 'forgotten');
	assert.equal(changes.get(older.id)!.supersededBy, newer.id);
});

test('a dream reply cannot invent, flip a state, touch a protected record or reach outside its group', () => {
	const pending = record('[pending] Atlas push to origin waiting on CI', { updatedAt: day(3) });
	const done = record('[done] Atlas push to origin started', { updatedAt: day(1) });
	const user = record('Always run the Atlas CI before pushing.', { kind: 'preference', evidence: { basis: 'user_statement', method: 'model', sourceId: 'u', at: day(1) } });
	const tool = record('[done] Atlas push to origin finished', { evidence: { basis: 'tool_observation', method: 'model', sourceId: 'p', at: day(2) } });
	const drop = (op: object, records = [pending, done, user, tool]) => setAside(judge(records, [op]), JSON.stringify(op));
	drop({ op: 'rewrite', group: 'g1', id: done.id, content: '[done] Atlas push to origin started in v4.2' }); // invented version
	drop({ op: 'merge', group: 'g1', ids: [pending.id, done.id], kind: 'project_state', content: '[done] Atlas push to origin started, waiting on CI' }); // older [done] wins
	drop({ op: 'retire', group: 'g1', id: user.id, reason: 'duplicate', by: pending.id }); // protected
	drop({ op: 'merge', group: 'g1', ids: [done.id, tool.id], kind: 'project_state', content: '[done] Atlas push to origin finished' }); // mixed evidence
	drop({ op: 'retire', group: 'g1', id: pending.id, reason: 'superseded', by: done.id }); // older cannot supersede newer
	drop({ op: 'retire', group: 'g1', id: done.id, reason: 'outdated' }); // not an earlier summary version
	drop({ op: 'rewrite', group: 'g1', id: done.id, content: '[done] Atlas push to origin did not start' }); // a negation nobody stated
	// Identity mistakes reject the whole group. When no operation could be judged at all, the reply did
	// not answer its groups: it fails, and they are asked again.
	assert.throws(() => judge([pending, done], [{ op: 'retire', group: 'g1', id: 'not-in-group', reason: 'fragment' }]), /invalid_output/u);
	// A record named twice rejects its group's four operations; with an unknown group too, nothing was
	// judged, so the call fails as before.
	assert.throws(() => judge([pending, done, user, tool], [
		{ op: 'retire', group: 'g1', id: done.id, reason: 'duplicate', by: tool.id },
		{ op: 'rewrite', group: 'g1', id: done.id, content: '[done] Atlas push to origin started today' },
		{ op: 'rewrite', group: 'g1', id: pending.id, content: '[pending] Atlas push to origin is waiting on CI' },
		{ op: 'rewrite', group: 'g1', id: tool.id, content: '[done] Atlas push to origin finished' },
		{ op: 'retire', group: 'g2', id: done.id, reason: 'fragment' },
	]), /invalid_output/u);
	// One operation judged and set aside beside a broken group is an answer: its reasons are counted.
	const judged = judge([pending, done, user, tool], [
		{ op: 'rewrite', group: 'g1', id: done.id, content: '[done] Atlas push to origin started in v4.2' },
		{ op: 'retire', group: 'g2', id: done.id, reason: 'fragment' },
	]);
	setAside(judged); assert.equal(judged.dropped, 2);
	// A reply that is not the contract still fails the call.
	assert.throws(() => judgeDream('{"operations":{}}', new Map(), new Map(), context()), /invalid_output/u);
	// Output that still redacts to a placeholder stops the call, as in learning.
	assert.throws(() => judge([done], [{ op: 'rewrite', group: 'g1', id: done.id, content: `[done] token npm_${'aB3'.repeat(12)}` }]), /write_rejected/u);
	// A tidy group is a normal answer.
	assert.equal(judge([done], []).plans.length, 0);
});

// Found judging a real backlog: "Tmux framing must validate UTF-8" refiled from preference to
// project_state, where it would go dormant in a week. A state is progress with a status tag.
test('dreaming files a requirement as a decision, never as a state without a status', () => {
	const rule = record('Tmux framing must validate generation, size and UTF-8.', { kind: 'preference' });
	setAside(judge([rule], [{ op: 'rewrite', group: 'g1', id: rule.id, kind: 'project_state', content: rule.content }]));
	const refiled = judge([rule], [{ op: 'rewrite', group: 'g1', id: rule.id, kind: 'decision', content: rule.content }]);
	assert.equal(refiled.plans[0]!.changes[0]!.kind, 'decision');
	const step = record('[done] Atlas release notes drafted and reviewed');
	setAside(judge([step], [{ op: 'rewrite', group: 'g1', id: step.id, kind: 'fact', content: step.content }]));
});

// Found judging acceptance line 4 (F20): "[Next Steps] …", the assistant's own plan, was merged or refiled into a
// preference, and habits are counted over preferences: five sessions' plans became a habit nobody had asked for.
test('dreaming never makes a preference or a decision out of a state, alone or mixed with one', () => {
	const plan = (n: number) => record(`[Next Steps] Atlas release: add a changelog entry before tagging, step ${n}`, { sourceEntryId: `compact:s${n}:a` });
	const plans = [plan(1), plan(2)];
	const asked = record('Atlas release: add a changelog entry before tagging', { kind: 'preference' });
	const content = 'Atlas release: add a changelog entry before tagging, step 1 and step 2';
	for (const kind of ['preference', 'decision']) {
		const why = (records: DurableMemory[], op: object) => {
			const outcome = judge(records, [{ group: 'g1', kind, content, ...op }]);
			setAside(outcome, JSON.stringify(op));
			return Object.keys(outcome.reasons);
		};
		assert.deepEqual(why(plans, { op: 'merge', ids: plans.map((m) => m.id) }), ['merge: a state is no preference or decision']);
		assert.deepEqual(why([{ ...asked, kind: kind as DurableMemory['kind'] }, ...plans], { op: 'merge', ids: [asked, ...plans].map((m) => m.id) }), ['merge: a state is no preference or decision'], 'nor beside one that is');
		assert.deepEqual(why(plans, { op: 'rewrite', id: plans[0]!.id }), ['rewrite: a state is no preference or decision']);
	}
	// Everything else a draft's heading got wrong is corrected as before, and states are still merged as states.
	const fact = judge(plans, [{ op: 'merge', group: 'g1', ids: plans.map((m) => m.id), kind: 'fact', content }]).plans[0]!.changes;
	assert.equal(fact.find((m) => m.status !== 'forgotten')!.kind, 'fact');
	const state = judge(plans, [{ op: 'merge', group: 'g1', ids: plans.map((m) => m.id), kind: 'project_state', content: `[Next Steps] ${content}` }]).plans[0]!.changes;
	assert.equal(state.find((m) => m.status !== 'forgotten')!.kind, 'project_state');
	const drafts = [record(content, { kind: 'fact' }), record(`${content}, always`, { kind: 'fact' })];
	const wish = judge(drafts, [{ op: 'merge', group: 'g1', ids: drafts.map((m) => m.id), kind: 'preference', content }]).plans[0]!.changes;
	assert.equal(wish.find((m) => m.status !== 'forgotten')!.kind, 'preference');
});

test('retire: a duplicate defers to an equal or stronger record, a fragment needs no successor, and a group keeps a quarter', () => {
	const records = ['finished', 'completed', 'done', 'wrapped up'].map((w) => record(`[done] Atlas release ${w}`));
	const ops = records.slice(1).map((m) => ({ op: 'retire', group: 'g1', id: m.id, reason: 'duplicate', by: records[0]!.id }));
	const outcome = judge(records, ops);
	assert.equal(outcome.plans[0]!.retired, 3, 'three of four may go');
	const five = Array.from({ length: 5 }, (_, i) => record(`[done] Borealis ${i} ok`));
	const capped = judge(five, five.slice(1).map((m) => ({ op: 'retire', group: 'g1', id: m.id, reason: 'fragment' })));
	assert.equal(capped.plans[0]!.retired, 3); assert.equal(capped.capped, 1);
});

/** A complete reply for whatever groups the request carried, built by a test. */
const replying = (build: (groups: { group: string; records: { id: string; content: string }[] }[]) => unknown[]): CompleteMemory & { calls: number } => {
	const complete: CompleteMemory = async (_ctx, _system, input) => {
		state.calls++;
		return { model: 'fake/model', text: JSON.stringify({ operations: build(JSON.parse(input).groups) }), diagnostic: { reportedUsd: 0.01 } };
	};
	const state = Object.assign(complete, { calls: 0 });
	return state;
};
// Related but neither contained in the other (version 2 is only in the first), plus a duplicate of the first.
const atlas = () => [
	record('[done] Atlas release notes drafted for version 2 rollout plan', { updatedAt: day(1) }),
	record('[done] Atlas release notes drafted for the rollout plan, then reviewed by docs', { updatedAt: day(2) }),
	record('[done] atlas release notes drafted for version 2 rollout plan', { updatedAt: day(1) }),
];

test('a run applies hygiene and model operations as undoable events, shares the budget and credits no route', using(async (s, dir) => {
	const [a, b, dup] = atlas();
	seed(dir, [a!, b!, dup!]);
	const complete = replying((groups) => groups.flatMap((g) => g.records.length === 2
		? [{ op: 'merge', group: g.group, ids: g.records.map((r) => r.id), kind: 'project_state', content: '[done] 2026-11-02: Atlas release notes for the version 2 rollout plan drafted, then reviewed by docs.' }] : []));
	const report = await runDream(s, host, AbortSignal.timeout(5000), { policy: DEFAULT_DREAM_POLICY, manual: true, complete });
	assert.equal(report.hygiene.duplicates, 1);
	assert.equal(report.merged, 1); assert.equal(report.mergedAway, 1); assert.equal(complete.calls, 1);
	const after = new Map(s.readMemories().map((m) => [m.id, m]));
	// One of the duplicates went to hygiene, pointing at its twin; the twin was merged into the newer record.
	const [gone, twin] = after.get(a!.id)!.supersededBy === dup!.id ? [a!, dup!] : [dup!, a!];
	assert.equal(after.get(gone.id)!.supersededBy, twin.id);
	assert.equal(after.get(twin.id)!.supersededBy, b!.id);
	assert.match(after.get(b!.id)!.content, /version 2 rollout plan drafted, then reviewed/u);
	assert.deepEqual(after.get(b!.id)!.mergedFrom, [twin.id]);
	const db = openDatabase(join(dir, 'memory.sqlite'));
	try {
		assert.equal(Number(db.prepare("SELECT COUNT(*) AS n FROM model_calls WHERE source_id LIKE 'dream:%' AND outcome='done'").get()!.n), 1, 'reserved under the shared ceilings');
		assert.equal(db.prepare('SELECT 1 FROM route_stats WHERE model=?').get('fake/model'), undefined, 'a dream reply is credited neither way');
	} finally { db.close(); }
	assert.match(s.dreamRuns(1)[0]!.id, /^[a-f0-9]{8}$/u);
	assert.ok(!s.processingStatus().includes('Dream '), 'learning outcomes stay about learning');
	// One command undoes the whole run.
	const undone = s.undoDreamRun();
	assert.equal(undone.undone, 2); assert.equal(undone.refused, 0);
	for (const m of [a!, b!, dup!]) assert.equal(s.readMemories().find((r) => r.id === m.id)!.status, 'provisional');
}));

test('records nothing changed since a run are not sent again; a failed call is retried once, then left', using(async (s, dir) => {
	seed(dir, atlas());
	const empty = replying(() => []);
	await runDream(s, host, AbortSignal.timeout(5000), { policy: DEFAULT_DREAM_POLICY, manual: true, complete: empty });
	await runDream(s, host, AbortSignal.timeout(5000), { policy: DEFAULT_DREAM_POLICY, manual: true, complete: empty });
	assert.equal(empty.calls, 1, 'a tidy group is looked at once');
	const dir2 = mkdtempSync(join(tmpdir(), 'pme-dream-')); const s2 = new MemoryStore(dir2);
	try {
		seed(dir2, atlas());
		let calls = 0;
		const broken: CompleteMemory = async () => { calls++; return { model: 'fake/model', text: 'not json' }; };
		for (let i = 0; i < 3; i++) await runDream(s2, host, AbortSignal.timeout(5000), { policy: DEFAULT_DREAM_POLICY, manual: true, complete: broken });
		assert.equal(calls, 2);
		assert.match(s2.dreamRuns(1)[0]!.data.failures?.toString() ?? '', /^$/u, 'the third run had nothing to send');
	} finally { s2.close(); rmSync(dir2, { recursive: true, force: true }); }
}));

// A group the reply set aside for naming a record outside it, or one twice, was not answered, even
// though the call's other groups were: it is retried once, like the groups of a failed call, while a
// group answered with nothing to do is not sent again.
test('a group set aside for an identity mistake in a mixed reply is retried once', using(async (s, dir) => {
	seed(dir, [...atlas().slice(0, 2),
		record('[done] Beacon deploy checklist written for the staging cluster migration', { updatedAt: day(1) }),
		record('[done] Beacon deploy checklist written for the cluster migration, then signed off by ops', { updatedAt: day(2) })]);
	const sent: string[][] = [];
	const mixed = replying((groups) => { sent.push(groups.map((g) => g.records[0]!.content.split(' ')[1]!)); return groups.map((g) => g.records[0]!.content.includes('Atlas')
		? { op: 'merge', group: g.group, ids: [g.records[0]!.id, g.records[0]!.id], kind: 'project_state', content: '[done] Atlas release notes drafted for version 2 rollout plan' }
		: { op: 'rewrite', group: g.group, id: g.records[0]!.id, content: '[done] Beacon deploy checklist written for the staging cluster migration in v9' }); });
	for (let i = 0; i < 3; i++) await runDream(s, host, AbortSignal.timeout(5000), { policy: DEFAULT_DREAM_POLICY, manual: true, complete: mixed });
	assert.deepEqual(sent[0]!.slice().sort(), ['Atlas', 'Beacon'], 'both groups in one call');
	assert.deepEqual(sent.slice(1), [['Atlas']], 'only the unanswered group is sent again, and only once');
}));

// F29: the records are read once, before the first merge call, and a run makes up to six, minutes apart. What the
// person forgets or corrects meanwhile is not sent any more, neither in a later call nor to a second model.
const work = { Atlas: 'release notes drafted for the rollout plan', Beacon: 'deploy checklist written for staging cluster migration', Cobalt: 'invoice export moved to nightly batch queue',
	Dynamo: 'login page redesigned with larger buttons', Ember: 'search index rebuilt after schema upgrade', Falcon: 'customer survey answers sorted by region' };
const topics = Object.keys(work) as (keyof typeof work)[];
const pairs = (names = topics) => names.flatMap((n) => [record(`[done] ${n} ${work[n]} in version 2`, { updatedAt: day(1) }),
	record(`[done] ${n} ${work[n]}, then reviewed by ${n.toLowerCase()} owners`, { updatedAt: day(2) })]);
const topicOf = (content: string) => content.split(' ')[1] as keyof typeof work;
const taking: [string, (s: MemoryStore, id: string) => void][] = [['forgotten', (s, id) => { s.act(id, 'forget'); }],
	['corrected', (s, id) => { s.act(id, 'correct', '[done] Dropped for good'); }]];

test('a record forgotten or corrected while an earlier merge call is answered is not sent in a later one; the other groups are', async () => {
	for (const [what, act] of [...taking, ['untouched', () => {}] as const]) await using(async (s, dir) => {
		const records = pairs();
		seed(dir, records);
		const inputs: string[] = [], sent: (keyof typeof work)[][] = [];
		let target: DurableMemory | undefined;
		const complete: CompleteMemory = async (_ctx, _system, input) => {
			inputs.push(input);
			sent.push((JSON.parse(input).groups as { records: { content: string }[] }[]).map((g) => topicOf(g.records[0]!.content)));
			if (sent.length === 1) { target = records.find((m) => !sent[0]!.includes(topicOf(m.content)))!; act(s, target.id); }
			return { model: 'fake/model', text: '{"operations":[]}' };
		};
		const report = await runDream(s, host, AbortSignal.timeout(5000), { policy: DEFAULT_DREAM_POLICY, manual: true, complete });
		const topic = topicOf(target!.content), left = topics.filter((t) => !sent[0]!.includes(t) && (what === 'untouched' || t !== topic));
		assert.equal(sent[0]!.length, 4, 'as many groups as a call takes');
		assert.deepEqual(sent.slice(1).map((groups) => groups.sort()), [left], `${what}: the rest of the later call goes out`);
		assert.equal(inputs[1]!.includes(target!.content), what === 'untouched', what);
		assert.deepEqual(report.failures, [], `${what}: not a failure`);
		assert.equal(report.groups, 4 + left.length);
		assert.equal(report.waiting, 2 - left.length, `${what}: the group waits`);
		const seen = s.dreamContext().seen, marked = (t: keyof typeof work) => records.filter((m) => topicOf(m.content) === t).map((m) => seen.has(m.id));
		assert.deepEqual(marked(topic), what === 'untouched' ? [true, true] : [false, false], `${what}: not looked at`);
		for (const t of topics) if (t !== topic) assert.deepEqual(marked(t), [true, true], `${what}: ${t}`);
	})();
});

test('a later merge call whose every group was touched is not made', using(async (s, dir) => {
	const records = pairs(topics.slice(0, 5));
	seed(dir, records);
	let calls = 0;
	const report = await runDream(s, host, AbortSignal.timeout(5000), { policy: DEFAULT_DREAM_POLICY, manual: true, complete: async (_ctx, _system, input) => {
		if (!calls++) s.act(records.find((m) => !input.includes(m.content))!.id, 'forget');
		return { model: 'fake/model', text: '{"operations":[]}' };
	} });
	assert.equal(calls, 1); assert.equal(report.calls, 1);
	assert.deepEqual(report.failures, []);
}));

const offered = (provider: string) => ({ provider, id: 'model', api: 'openai-completions', input: ['text'], reasoning: false, contextWindow: 128_000, maxTokens: 8192, cost: { input: 1, output: 2, cacheRead: 1, cacheWrite: 1 } });
const selected = offered('primary'), two = { model: selected, modelRegistry: { getAvailable: () => [selected, offered('backup')] } } as unknown as ExtensionContext;
test('a merge call is not taken to a second model with what the person forgot or corrected meanwhile; the run goes on', async () => {
	for (const [what, act] of [...taking, ['untouched', () => {}] as const]) await using(async (s, dir) => {
		const records = pairs();
		seed(dir, records);
		const lease = (sql: string, ...values: string[]) => { const db = openDatabase(join(dir, 'memory.sqlite')); try { return db.prepare(sql).get(...values); } finally { db.close(); } };
		const until = () => JSON.parse(String(lease("SELECT value FROM metadata WHERE key='dream_lease'")!.value)) as { owner: string; until: number };
		const asked: string[] = [];
		let target: DurableMemory | undefined, renewed = 0;
		const complete: CompleteMemory = async (c, _system, input) => {
			const provider = c.model!.provider;
			asked.push(provider);
			if (asked.length === 1) {
				target = records.find((m) => input.includes(m.content))!;
				act(s, target.id);
				lease("UPDATE metadata SET value=? WHERE key='dream_lease' RETURNING key", JSON.stringify({ ...until(), until: Date.now() + 1000 }));
				throw new EvolutionError('timeout');
			}
			if (provider === 'backup') renewed = until().until - Date.now();
			if (what !== 'untouched') assert.ok(!input.includes(target!.content), what);
			return { model: `${provider}/model`, text: '{"operations":[]}' };
		};
		const report = await runDream(s, two, AbortSignal.timeout(5000), { policy: DEFAULT_DREAM_POLICY, manual: true, complete });
		assert.deepEqual(asked, what === 'untouched' ? ['primary', 'backup', 'backup'] : ['primary', 'primary'], what);
		assert.deepEqual(report.failures, ['primary/model: timeout'], 'only the call that failed');
		const seen = s.dreamContext().seen;
		assert.equal(records.filter((m) => seen.has(m.id)).length, what === 'untouched' ? 12 : 4, `${what}: the four groups held back are not marked, the later call is`);
		if (what === 'untouched') { assert.ok(renewed > 60_000, `the lease is renewed first, ${renewed} ms left`); return; }
		// The three groups nobody touched are sent by the next run, as if never asked about.
		asked.length = 0;
		const again: string[] = [];
		await runDream(s, two, AbortSignal.timeout(5000), { policy: DEFAULT_DREAM_POLICY, manual: true, complete: async (_c, _system, input) => {
			again.push(...(JSON.parse(input).groups as { records: { content: string }[] }[]).map((g) => topicOf(g.records[0]!.content)));
			return { model: 'primary/model', text: '{"operations":[]}' };
		} });
		assert.equal(again.length, 3, what);
		assert.ok(!again.includes(topicOf(target!.content)), what);
	})();
});

test('a merge call neither model answers is asked once more by the next run, then left', using(async (s, dir) => {
	seed(dir, pairs(['Atlas']));
	const asked: string[] = [];
	for (let i = 0; i < 3; i++) await runDream(s, two, AbortSignal.timeout(5000), { policy: DEFAULT_DREAM_POLICY, manual: true, complete: async (c) => {
		asked.push(c.model!.provider); throw new EvolutionError('invalid_output');
	} });
	assert.deepEqual(asked, ['primary', 'backup', 'primary', 'backup']);
}));

test('learning that has work meanwhile does not keep a merge call from its second model, only the next call from being made', using(async (s, dir) => {
	seed(dir, pairs());
	const asked: string[] = [];
	await runDream(s, two, AbortSignal.timeout(5000), { policy: DEFAULT_DREAM_POLICY, complete: async (c) => {
		asked.push(c.model!.provider);
		if (asked.length > 1) return { model: 'backup/model', text: '{"operations":[]}' };
		s.capture({ id: 'user:new:1', scope: '/p', kind: 'user', content: 'Remember Atlas uses SQLite.', createdAt: new Date().toISOString() });
		throw new EvolutionError('timeout');
	} });
	assert.deepEqual(asked, ['primary', 'backup']);
}));

// Found by a 30-day run against 0.12.2: a reply whose every operation broke a rule was recorded as a
// failed call (invalid_output/claim_shape), its reasons went uncounted and the same groups were sent
// again. It is an answer like any other: the reasons are counted and the groups are looked at once.
test('a reply whose every operation is set aside is answered, not failed', using(async (s, dir) => {
	seed(dir, atlas());
	const invents = replying((groups) => groups.map((g) => ({ op: 'rewrite', group: g.group, id: g.records[0]!.id, content: '[done] Atlas release notes drafted for version 7 rollout plan' })));
	const report = await runDream(s, host, AbortSignal.timeout(5000), { policy: DEFAULT_DREAM_POLICY, manual: true, complete: invents });
	assert.deepEqual(report.failures, []);
	assert.deepEqual(report.setAside, { 'text: number, version, id or path not in its group': 1 });
	assert.equal(report.groups, 1);
	await runDream(s, host, AbortSignal.timeout(5000), { policy: DEFAULT_DREAM_POLICY, manual: true, complete: invents });
	assert.equal(invents.calls, 1, 'not sent again while nothing changed');
}));

test('one dreamer at a time; an automatic run yields to learning; the trigger waits for time and material', using(async (s, dir) => {
	seed(dir, atlas());
	assert.ok(s.dreamLease('other-owner'));
	const report = await runDream(s, host, AbortSignal.timeout(5000), { policy: DEFAULT_DREAM_POLICY, complete: replying(() => []) });
	assert.equal(report.skipped, 'another Pi process is dreaming');
	s.dreamLease('other-owner', Date.now(), true);
	assert.deepEqual(dreamDue(s, { ...DEFAULT_DREAM_POLICY, enabled: false }), { due: false, why: 'disabled' });
	assert.equal(dreamDue(s, DEFAULT_DREAM_POLICY).due, true, 'never run: due');
	s.capture({ id: 'user:s9:1', scope: '/p', kind: 'user', content: 'Remember that Atlas uses SQLite.', createdAt: new Date().toISOString() });
	assert.equal(dreamDue(s, DEFAULT_DREAM_POLICY).why, 'learning has work');
	const complete = replying(() => []);
	const yielded = await runDream(s, host, AbortSignal.timeout(5000), { policy: DEFAULT_DREAM_POLICY, complete });
	assert.equal(complete.calls, 0, 'learning has work, so the automatic run makes no call');
	assert.ok(yielded.waiting > 0);
	s.finishEvolution(s.beginEvolution('user:s9:1')!, [], 'fake/model');
	// It gave way, so it is no run for the day.
	assert.match(dreamDue(s, DEFAULT_DREAM_POLICY).why, /^next after /u, 'not at once');
	assert.equal(dreamDue(s, DEFAULT_DREAM_POLICY, Date.now() + 61 * 60_000).due, true, 'an hour later it goes on');
	await runDream(s, host, AbortSignal.timeout(5000), { policy: DEFAULT_DREAM_POLICY, complete: async () => { throw new Error('no answer'); } });
	assert.match(dreamDue(s, DEFAULT_DREAM_POLICY).why, /^next after /u, 'ran within the last 24 hours');
	// A backlog bigger than one run clears is worked through every 6 hours instead of every 24 (#86).
	const waiting = s.dreamState().waiting, later = Date.now() + 7 * 3_600_000;
	assert.ok(waiting > 0);
	assert.match(dreamDue(s, { ...DEFAULT_DREAM_POLICY, groupsPerRun: waiting }, later).why, /^next after /u, 'one run can clear it: daily');
	assert.equal(dreamDue(s, { ...DEFAULT_DREAM_POLICY, groupsPerRun: waiting - 1 }, later).due, true, 'a backlog: sooner');
	assert.match(dreamDue(s, { ...DEFAULT_DREAM_POLICY, groupsPerRun: waiting - 1 }, Date.now() + 5 * 3_600_000).why, /^next after /u);
}));

// A session closed or switched in the middle of a run: counted as the day's run, what it had not come to waited a day, and for
// 5 sessions, or a week and one session, after that.
test('a run cut off goes on an hour later, with nothing new since, and one that did its work does not', using(async (s) => {
	const text = 'Always run the linter before every commit';
	for (let k = 0; k < 6; k++) {
		const id = `user:said${k}:1`;
		s.capture({ id, scope: '/p', kind: 'user', content: `Remember: ${text}.`, createdAt: new Date(Date.now() - (12 - 2 * k) * 86_400_000).toISOString() });
		s.finishEvolution(s.beginEvolution(id, true)!, [{ kind: 'preference', content: text }], 'fake/model');
	}
	const stop = new AbortController(), hour = 3_600_000;
	await runDream(s, host, stop.signal, { policy: DEFAULT_DREAM_POLICY, complete: async () => { stop.abort(); throw new Error('closed'); } });
	const cut = Date.parse(s.dreamState().lastRunAt!);
	assert.deepEqual(s.dreamMaterial(), { sessions: 0, changes: 0 });
	assert.match(dreamDue(s, DEFAULT_DREAM_POLICY, cut + hour / 2).why, /^next after /u);
	assert.equal(dreamDue(s, DEFAULT_DREAM_POLICY, cut + hour).due, true);
	await runDream(s, host, AbortSignal.timeout(5000), { policy: DEFAULT_DREAM_POLICY, complete: replying(() => []) });
	const ran = Date.parse(s.dreamState().lastRunAt!);
	assert.match(dreamDue(s, DEFAULT_DREAM_POLICY, ran + hour).why, /^next after /u);
	assert.match(dreamDue(s, DEFAULT_DREAM_POLICY, ran + 25 * hour).why, /^waiting for 5 sessions/u);
}));

// Where every session ends before the call does, an hour each time would be 24 calls a day for nothing.
test('a run cut off again and again waits twice as long each time, a day at the most, until one has an answer', using(async (s, dir) => {
	seed(dir, atlas());
	for (let k = 0; k < 6; k++) { const id = `user:said${k}:1`, text = 'Always run the linter before every commit'; // so that habits are asked about too
		s.capture({ id, scope: '/p', kind: 'user', content: `Remember: ${text}.`, createdAt: new Date(Date.now() - (12 - 2 * k) * 86_400_000).toISOString() });
		s.finishEvolution(s.beginEvolution(id, true)!, [{ kind: 'preference', content: text }], 'fake/model'); }
	const hour = 3_600_000, rest = () => { const from = Date.parse(s.dreamState().lastRunAt!); for (let h = 1; h <= 24; h++) if (dreamDue(s, DEFAULT_DREAM_POLICY, from + h * hour).due) return h; return undefined; };
	const cutOff = (answers = 0) => { const stop = new AbortController(); return runDream(s, host, stop.signal, { policy: DEFAULT_DREAM_POLICY, complete: async () => { if (answers-- > 0) return { text: '{"operations":[]}', model: 'fake/model' }; stop.abort(); throw new Error('closed'); } }); };
	const rests: unknown[] = [];
	for (let k = 0; k < 7; k++) { await cutOff(); rests.push(rest()); }
	assert.deepEqual(rests, [1, 2, 4, 8, 16, 24, 24]);
	await cutOff(1);
	assert.deepEqual([rest(), s.dreamState().cut], [1, 1], 'a group had its answer: from the start');
}));

test('a run that finds no call left, in the hour or the day, goes on an hour later', async () => { for (const day of [false, true]) await using(async (s, dir) => {
	seed(dir, atlas());
	if (day) Object.assign(s, { policy: { ...s.policy, dailyEstimatedUsd: 0.000_001 } });
	const db = openDatabase(join(dir, 'memory.sqlite'));
	try { for (let k = 0; k < (day ? 1 : 10); k++) db.prepare("INSERT INTO model_calls(source_id,attempt,model,provider,at,outcome,finished_at) VALUES ('x',?,'fake/model','fake',?,'done',?)").run(k, Date.now(), Date.now()); } finally { db.close(); }
	const report = await runDream(s, host, AbortSignal.timeout(5000), { policy: DEFAULT_DREAM_POLICY, complete: async () => assert.fail('no call is left') });
	assert.deepEqual([report.calls, s.halfFree(), s.dreamState().cut, s.dreamState().down], [0, day, 1, undefined]);
	assert.equal(dreamDue(s, DEFAULT_DREAM_POLICY, Date.parse(s.dreamState().lastRunAt!) + 3_600_000).due, true);
})(); });

test('a record no model answered about is asked about once a week, however often that fails, and is never taken for one the person undid', using(async (s, dir) => {
	seed(dir, atlas());
	const [m] = s.readMemories(), day = 86_400_000, now = Date.now();
	for (let week = 0; week < 12; week++) s.markDreamSeen([m!.id], true, now + week * 7 * day);
	const { attempts, at } = s.dreamContext().seen.get(m!.id)!;
	assert.deepEqual([attempts, at], [2, now + 77 * day]);
}));

// Nothing ends a run whose process is killed. What its store holds at that moment is all the next session has to go by.
test('a run whose process is killed counts as cut off: the next goes on 1, 2, 4 hours later, not at once', using(async (s, dir) => {
	seed(dir, atlas());
	const killed = mkdtempSync(join(tmpdir(), 'pme-killed-')), hour = 3_600_000;
	try {
		let from = s, n = 0;
		for (const wait of [1, 2, 4]) {
			const at = join(killed, String(++n));
			let calls = 0;
			await runDream(from, host, AbortSignal.timeout(5000), { policy: DEFAULT_DREAM_POLICY, complete: async (...a) => { if (!calls++) cpSync(from.stateDir, at, { recursive: true }); return replying(() => [])(...a); } });
			assert.ok(calls); assert.equal(from.dreamState().cut, undefined, 'the one that ended is not');
			if (from !== s) from.close();
			from = new MemoryStore(at);
			const { lastRunAt, cut, waiting, watermark } = from.dreamState(), due = (h: number) => dreamDue(from, DEFAULT_DREAM_POLICY, Date.parse(lastRunAt!) + h * hour).due;
			assert.deepEqual([cut, waiting, watermark, due(wait - 0.1), due(wait)], [n, 0, 0, false, true]);
			const db = openDatabase(join(at, 'memory.sqlite')); try { db.exec("DELETE FROM metadata WHERE key='dream_lease'; DELETE FROM model_calls"); } finally { db.close(); }
		}
		from.close();
	} finally { rmSync(killed, { recursive: true, force: true }); }
}));

// Offline, or with a key that ran out, just when a run was due: that was the day's run too, and after it came the wait for new sessions.
test('a run that reached no model is made up for an hour later once one has answered, once, and waits for nothing new the next day', using(async (s, dir) => {
	const said = (k: number) => { const id = `user:said${k}:1`; s.capture({ id, scope: '/p', kind: 'user', content: 'Remember: Always run the linter before every commit.', createdAt: new Date(Date.now() - (12 - 2 * k) * 86_400_000).toISOString() });
		s.finishEvolution(s.beginEvolution(id, true)!, [{ kind: 'preference', content: 'Always run the linter before every commit' }], 'fake/model'); };
	for (let k = 0; k < 6; k++) said(k);
	const hour = 3_600_000, run = (complete: CompleteMemory) => runDream(s, host, AbortSignal.timeout(5000), { policy: DEFAULT_DREAM_POLICY, complete });
	const last = () => Date.parse(s.dreamState().lastRunAt!), why = (h: number) => dreamDue(s, DEFAULT_DREAM_POLICY, last() + h * hour);
	const answered = () => { const db = openDatabase(join(dir, 'memory.sqlite')); try { db.prepare("INSERT INTO model_calls(source_id,attempt,model,provider,at,outcome,finished_at) VALUES ('x',?,'fake/model','fake',?,'done',?)").run(Date.now(), last() + 1, last() + 1); db.exec('DELETE FROM route_health'); } finally { db.close(); } };
	await run(async () => { throw new EvolutionError('auth'); });
	assert.deepEqual([s.dreamState().down, s.dreamState().cut], [1, undefined]);
	assert.match(why(23).why, /^next after /u, 'nobody has been answered since'); assert.equal(why(24).due, true, 'with nothing new');
	answered(); assert.match(why(0.5).why, /^next after /u); assert.equal(why(1).due, true);
	await new Promise((r) => setTimeout(r, 5));
	await run(async () => { throw new EvolutionError('auth'); });
	assert.equal(s.dreamState().down, 2); answered();
	assert.match(why(23).why, /^next after /u, 'made up for once a day'); assert.equal(why(24).due, true);
	const db = openDatabase(join(dir, 'memory.sqlite')); try { db.exec('DELETE FROM route_health'); } finally { db.close(); }
	await run(replying(() => []));
	assert.equal(s.dreamState().down, undefined); assert.match(why(25).why, /^waiting for 5 sessions/u);
}));

test('a closed way to the model is no failed answer about the records it was asked about', using(async (s, dir) => {
	seed(dir, atlas());
	const ask = (code: 'auth' | 'provider') => runDream(s, host, AbortSignal.timeout(5000), { policy: { ...DEFAULT_DREAM_POLICY, habits: false }, manual: true, complete: async () => { throw new EvolutionError(code); } });
	assert.equal((await ask('auth')).calls, 1);
	assert.deepEqual([...s.dreamContext().seen.values()], []);
	const db = openDatabase(join(dir, 'memory.sqlite')); try { db.exec('DELETE FROM route_health'); } finally { db.close(); }
	assert.equal((await ask('provider')).calls, 1);
	assert.deepEqual([...s.dreamContext().seen.values()].map((x) => x.attempts), [1, 1], 'an outage may be what the call asks for');
}));

// With habits on, a quiet user still gets a run each week they work: without it a habit said in three
// of their sessions waited weeks for the 5-session gate (measured: 30-day habit recall 0.775 -> 0.794 on
// the sweep). With habits off nothing waits on it, so the thresholds stand.
test('the trigger waits for 5 sessions, or with habits on a week and one new session', using(async (s) => {
	const HABITS = DEFAULT_DREAM_POLICY, OFF = { ...DEFAULT_DREAM_POLICY, habits: false };
	await runDream(s, host, AbortSignal.timeout(5000), { policy: OFF, manual: true, complete: replying(() => []) });
	const ran = Date.parse(s.dreamState().lastRunAt!), day = 86_400_000;
	assert.match(dreamDue(s, HABITS, ran + 8 * day).why, /^waiting for 5 sessions/u, 'a week, but nothing new');
	const work = (n: number, at: number) => {
		const id = `user:quiet${n}:1`;
		s.capture({ id, scope: '/p', kind: 'user', content: `Remember that the quiet project uses tool number ${n}.`, createdAt: new Date(at).toISOString() });
		s.finishEvolution(s.beginEvolution(id)!, [], 'fake/model');
	};
	work(1, ran + 2 * day);
	assert.match(dreamDue(s, HABITS, ran + 3 * day).why, /^waiting for 5 sessions or 40 changes \(now 1 /u, 'one session in three days');
	assert.equal(dreamDue(s, HABITS, ran + 7 * day).due, true, 'one session in a week');
	assert.match(dreamDue(s, { ...HABITS, minHours: 24 * 8 }, ran + 7 * day).why, /^next after /u, 'never sooner than minHours');
	assert.match(dreamDue(s, OFF, ran + 7 * day).why, /^waiting for 5 sessions or 40 changes \(now 1 /u, 'habits off: no weekly run');
}));

// An undo is the user saying no. Without this the next idle run would redo the same changes.
test('after an undo, dreaming leaves the restored records alone until they change', using(async (s, dir) => {
	const [a, b, dup] = atlas();
	seed(dir, [a!, b!, dup!]);
	const merge = replying((groups) => groups.flatMap((g) => g.records.length >= 2
		? [{ op: 'merge', group: g.group, ids: g.records.slice(0, 2).map((r) => r.id), kind: 'project_state', content: '[done] 2026-11-02: Atlas release notes for the version 2 rollout plan drafted, then reviewed by docs.' }] : []));
	await runDream(s, host, AbortSignal.timeout(5000), { policy: DEFAULT_DREAM_POLICY, manual: true, complete: merge });
	s.undoDreamRun();
	const restored = s.readMemories().filter((m) => m.status === 'provisional').length;
	assert.equal(restored, 3);
	const again = await runDream(s, host, AbortSignal.timeout(5000), { policy: DEFAULT_DREAM_POLICY, manual: true, complete: merge });
	assert.equal(again.events, 0, 'neither hygiene nor a model call redoes what was undone');
	assert.equal(s.readMemories().filter((m) => m.status === 'provisional').length, 3);
}));

test('undoing a run after learning changed one of its records refuses that group and keeps the newer edit', using(async (s, dir) => {
	const [a, b] = atlas();
	seed(dir, [a!, b!]);
	await runDream(s, host, AbortSignal.timeout(5000), { policy: DEFAULT_DREAM_POLICY, manual: true, complete: replying((groups) => groups.map((g) => (
		{ op: 'merge', group: g.group, ids: g.records.map((r) => r.id), kind: 'project_state', content: '[done] 2026-11-02: Atlas release notes for the version 2 rollout plan drafted, then reviewed by docs.' }))) });
	const survivor = s.readMemories().find((m) => m.status === 'provisional')!;
	s.act(survivor.id, 'correct', '[done] Atlas release notes published on 2026-11-03.');
	const result = s.undoDreamRun();
	assert.equal(result.undone, 0); assert.equal(result.refused, 1);
	assert.ok(s.readMemories().some((m) => m.content === '[done] Atlas release notes published on 2026-11-03.' && m.status !== 'forgotten'), 'the correction stands');
}));


// Found by a 30-day run against 0.12.2: the records merged away are retired, so an id only they
// stated left the store.
test('a merge may not drop a number or id that one of its records stated', () => {
	const merge = (records: DurableMemory[], content: string) =>
		judge(records, [{ op: 'merge', group: 'g1', ids: records.map((m) => m.id), kind: 'project_state', content, searchTerms: ['invoice', '发票'] }]);
	const en = [record('[done] Merged PR #104 into main', { updatedAt: day(1) }), record('[done] Merged PR #105 into main', { updatedAt: day(2) })];
	setAside(merge(en, '[done] Merged PR #104 into main'));
	assert.equal(merge(en, '[done] Merged PR #104 and PR #105 into main').plans.length, 1);
	const zh = [record('[done] 处理了第104张待报销的发票', { updatedAt: day(1) }), record('[done] 处理了第105张待报销的发票', { updatedAt: day(2) })];
	setAside(merge(zh, '[done] 处理了第104张待报销的发票'));
	assert.equal(merge(zh, '[done] 处理了第104张待报销的发票；处理了第105张待报销的发票').plans.length, 1);
	// The rule it broke is reported, when the reply has anything else to apply.
	const third = record('[done] Merged PR #106 into main', { updatedAt: day(3) });
	const { reasons } = judge([...en, third], [
		{ op: 'merge', group: 'g1', ids: en.map((m) => m.id), kind: 'project_state', content: '[done] Merged PR #104 into main', searchTerms: ['merge'] },
		{ op: 'rewrite', group: 'g1', id: third.id, kind: 'project_state', content: third.content, searchTerms: ['merge'] }]);
	assert.deepEqual(reasons, { 'merge: drops a number, version, id or path of its records': 1 });
	// A value a newer record replaced is not merged away: the older record is retired as superseded.
	const old = record('[in progress] Atlas release v0.12.1 being prepared', { updatedAt: day(1) });
	const now = record('[done] Atlas release v0.12.2 published', { updatedAt: day(2) });
	setAside(merge([old, now], '[done] Atlas release v0.12.2 published'));
	const { plans } = judge([old, now], [{ op: 'retire', group: 'g1', id: old.id, reason: 'superseded', by: now.id }]);
	assert.equal(plans[0]!.changes.find((m) => m.id === old.id)!.supersededBy, now.id);
	// A dedupe that repeats the same number, or restates a date in another form, loses nothing.
	const twice = [record('[done] Merged PR #104 into main', { updatedAt: day(1) }), record('[done] Merged PR #104 into main, CI green', { updatedAt: day(2) })];
	assert.equal(merge(twice, '[done] Merged PR #104 into main, CI green').plans.length, 1);
	const paid = [record('[done] 2027-01-05 交了水费', { updatedAt: day(1) }), record('[done] 2027年1月5日交了水费，收据已存', { updatedAt: day(2) })];
	assert.equal(merge(paid, '[done] 2027年1月5日交了水费，收据已存').plans.length, 1);
	// The same loss through retire: "#105 merged" is not a duplicate of "#104 merged".
	setAside(judge(en, [{ op: 'retire', group: 'g1', id: en[1]!.id, reason: 'duplicate', by: en[0]!.id }]));
	assert.deepEqual(judge([...en, third], [
		{ op: 'retire', group: 'g1', id: en[1]!.id, reason: 'duplicate', by: en[0]!.id },
		{ op: 'rewrite', group: 'g1', id: third.id, kind: 'project_state', content: third.content, searchTerms: ['merge'] }]).reasons,
		{ 'retire duplicate: drops a number, version, id or path': 1 });
	const again = record('[done] Merged PR #105 into main', { updatedAt: day(3) });
	assert.equal(judge([...en, again], [{ op: 'retire', group: 'g1', id: en[1]!.id, reason: 'duplicate', by: again.id }]).plans.length, 1);
});

/** Why one operation on these records is set aside. Beside it the reply answers another group, so
 * the call is judged rather than failed and the reason is counted. */
function reasonFor(records: DurableMemory[], op: object): string[] {
	const other = record('[done] Zeta onboarding guide drafted for new hires, first pass', { updatedAt: day(12) });
	const groups = new Map<string, DreamGroup>([['g1', { type: 'similar', scope: '/p', ids: records.map((m) => m.id), debt: 10, reasons: [] }],
		['g2', { type: 'similar', scope: '/p', ids: [other.id], debt: 10, reasons: [] }]]);
	const out = judgeDream(JSON.stringify({ operations: [op, { op: 'rewrite', group: 'g2', id: other.id, content: '[done] Zeta onboarding guide drafted for new hires' }] }),
		groups, new Map([...records, other].map((m) => [m.id, m])), context());
	assert.ok(out.plans.some((p) => p.label === 'g2'), 'the other group applies');
	return Object.keys(out.reasons);
}
test('a merge or a duplicate retire cannot drop #12 because a date ends in 12', () => {
	const en = [record('[done] Merged PR #12 into main', { updatedAt: day(12) }), record('[done] Merged PR #13 into main', { updatedAt: day(12) })];
	assert.deepEqual(reasonFor(en, { op: 'merge', group: 'g1', ids: en.map((m) => m.id), kind: 'project_state', content: '[done] 2026-11-12: merged PR #13 into main', searchTerms: ['merge'] }),
		['merge: drops a number, version, id or path of its records']);
	const dated = record('[done] 2026-11-12 merged PR #13 into main', { updatedAt: day(12) });
	assert.deepEqual(reasonFor([en[0]!, dated], { op: 'retire', group: 'g1', id: en[0]!.id, reason: 'duplicate', by: dated.id }),
		['retire duplicate: drops a number, version, id or path']);
});
// A year is not a date's: "2026-11-12" does not keep PR #2026, and a clock time "10:12" does not keep #12.
test('a merge or a duplicate retire cannot drop PR #2026 because a date is in 2026, nor #12 because of a clock time', () => {
	const en = [record('[done] Merged PR #2026 into main', { updatedAt: day(12) }), record('[done] Merged PR #2027 into main', { updatedAt: day(12) })];
	const merge = (records: DurableMemory[], content: string) =>
		reasonFor(records, { op: 'merge', group: 'g1', ids: records.map((m) => m.id), kind: 'project_state', content, searchTerms: ['merge', '合并'] });
	assert.deepEqual(merge(en, '[done] 2026-11-12: merged PR #2027 into main'), ['merge: drops a number, version, id or path of its records']);
	assert.deepEqual(merge(en, '[done] 2026-11-12: merged PR #2026 and PR #2027 into main'), []);
	const dated = record('[done] 2026-11-12 merged PR #2027 into main', { updatedAt: day(12) });
	assert.deepEqual(reasonFor([en[0]!, dated], { op: 'retire', group: 'g1', id: en[0]!.id, reason: 'duplicate', by: dated.id }),
		['retire duplicate: drops a number, version, id or path']);
	const zh = [record('[done] 处理了第12张待报销的发票', { updatedAt: day(12) }), record('[done] 10:12 处理了第13张待报销的发票', { updatedAt: day(12) })];
	assert.deepEqual(merge(zh, '[done] 10:12 处理了第13张待报销的发票'), ['merge: drops a number, version, id or path of its records']);
});
// F40: neither bold type nor a slash at the end is part of a path, so such a record says nothing the other does not.
test('a record that writes the same path in bold and with a slash is a duplicate, and is merged as one', () => {
	const plain = record('maple 的备份目录是 /srv/maple-backup', { updatedAt: day(12) });
	const judged = (path: string) => {
		const m = record(`[done] 已确认 maple 的备份目录是 ${path}`, { updatedAt: day(12) });
		return [...reasonFor([plain, m], { op: 'retire', group: 'g1', id: m.id, reason: 'duplicate', by: plain.id }),
			...reasonFor([plain, m], { op: 'merge', group: 'g1', ids: [plain.id, m.id], kind: 'fact', content: '已确认：maple 的备份目录是 /srv/maple-backup', searchTerms: ['maple', 'backup'] })];
	};
	for (const path of ['**/srv/maple-backup**', '**/srv/maple-backup/**。', '/srv/maple-backup/', '/srv/maple-backup（每晚一次）', '“/srv/maple-backup”']) assert.deepEqual(judged(path), [], path);
	for (const path of ['**/srv/maple-old**', '/srv/maple-backup/old/']) assert.deepEqual(judged(path), ['retire duplicate: drops a number, version, id or path', 'merge: drops a number, version, id or path of its records'], path);
	// Two files that differ in what stands in brackets are two.
	for (const names of [['【初稿】合同.docx', '【终稿】合同.docx'], ['合同（draft）.docx', '合同（final）.docx'], ['plan（draft）', 'plan（final）']]) {
		const [first, final] = names.map((name) => record(`合同放在 /资料/${name}`, { updatedAt: day(12) }));
		assert.deepEqual(reasonFor([first!, final!], { op: 'retire', group: 'g1', id: first!.id, reason: 'duplicate', by: final!.id }), ['retire duplicate: drops a number, version, id or path'], names[0]);
		assert.deepEqual(reasonFor([first!, final!], { op: 'merge', group: 'g1', ids: [first!.id, final!.id], kind: 'fact', content: final!.content, searchTerms: ['合同', 'contract'] }), ['merge: drops a number, version, id or path of its records'], names[0]);
	}
});
// A calendar version is not a day: "certifi 2024.8.30" is neither kept nor made up by a 2024-08-30 date.
test('a merge cannot drop or invent a calendar version because a record is dated that day', () => {
	const merge = (records: DurableMemory[], content: string) =>
		reasonFor(records, { op: 'merge', group: 'g1', ids: records.map((m) => m.id), kind: 'project_state', content, searchTerms: ['merge', '合并'] });
	const versioned = [record('[done] certifi 升级到 2026.11.12 并重新打包', { updatedAt: day(12) }), record('[done] certifi 升级到 2026.11.12 并重新打包，CI 通过', { updatedAt: day(12) })];
	assert.deepEqual(merge(versioned, '[done] 2026-11-12 certifi 升级并重新打包，CI 通过'), ['merge: drops a number, version, id or path of its records']);
	const dated = [record('[done] certifi 升级并重新打包', { updatedAt: day(12) }), record('[done] certifi 升级并重新打包，CI 通过', { updatedAt: day(12) })];
	assert.deepEqual(merge(dated, '[done] certifi 升级到 2026.11.12 并重新打包，CI 通过'), ['text: number, version, id or path not in its group']);
});
// Review of #107: with only the closest few unchanged records sent beside a changed one, a merge's
// survivor that was marked as judged tidy left the rest of a long list unmerged for good once no new
// record joined it. The survivor stays changed for one more run, so the list is merged a few records
// per run until it is done or the model answers that nothing more is to merge.
test('a long list the model starts merging is merged a few records per run, then left', using(async (s, dir) => {
	const ticket = (n: number, d: number) => record(`[done] answered support ticket #${n} for the onboarding queue`, { updatedAt: day(d) });
	seed(dir, Array.from({ length: 10 }, (_, i) => ticket(101 + i, 1 + i)));
	const tidy = replying(() => []);
	await runDream(s, host, AbortSignal.timeout(5000), { policy: DEFAULT_DREAM_POLICY, manual: true, complete: tidy });
	assert.equal(tidy.calls, 1, 'the list was looked at and left');
	seed(dir, [ticket(111, 12)]);
	const numbers = (records: { content: string }[]) => records.flatMap((r) => [...r.content.matchAll(/#\d+/gu)].map((m) => m[0]));
	const sent: number[] = [];
	const merging = replying((groups) => groups.map((g) => { sent.push(g.records.length); return { op: 'merge', group: g.group, ids: g.records.map((r) => r.id), kind: 'project_state',
		content: `[done] answered support tickets ${numbers(g.records).join(', ')} for the onboarding queue`, searchTerms: ['support tickets', '工单'] }; }));
	const active = () => s.readMemories().filter((m) => !m.supersededBy && m.status !== 'forgotten');
	await runDream(s, host, AbortSignal.timeout(5000), { policy: DEFAULT_DREAM_POLICY, manual: true, complete: merging });
	assert.deepEqual(sent, [5], 'the new ticket with its closest four');
	const survivor = active().find((m) => m.mergedFrom?.length)!;
	assert.notEqual(s.dreamContext().seen.get(survivor.id)?.revision, survivor.revision, 'the survivor is not marked as judged tidy');
	// Runs are hours apart; a record a run just changed settles for ten minutes before it is offered again.
	const settle = () => { const db = openDatabase(join(dir, 'memory.sqlite')); try { db.prepare("UPDATE events SET data=json_set(data,'$.at',?)").run(new Date(Date.now() - 3_600_000).toISOString()); } finally { db.close(); } };
	for (let i = 0; i < 5 && active().length > 1; i++) { settle(); await runDream(s, host, AbortSignal.timeout(5000), { policy: DEFAULT_DREAM_POLICY, manual: true, complete: merging }); }
	assert.equal(active().length, 1, 'later runs finish the list');
	assert.equal(new Set(numbers(active())).size, 11, 'every ticket is still named');
	assert.ok(sent.every((n) => n <= 5), `never the whole list at once: ${sent.join(', ')}`);
}));
// Review of #106 + #107: both rules on what a run marks as looked at apply together. A merge's survivor
// stays changed for the next run; if that run's reply answers another group but sets the survivor's
// group aside for naming a record twice, the survivor's group is retried once like any other, then left.
test('a merge survivor in a group that a later reply leaves unanswered is retried once, then left', using(async (s, dir) => {
	seed(dir, atlas().slice(0, 2));
	const merge = replying((groups) => groups.map((g) => ({ op: 'merge', group: g.group, ids: g.records.map((r) => r.id), kind: 'project_state',
		content: '[done] Atlas release notes drafted for version 2 rollout plan, then reviewed by docs', searchTerms: ['release notes', '发布说明'] })));
	await runDream(s, host, AbortSignal.timeout(5000), { policy: DEFAULT_DREAM_POLICY, manual: true, complete: merge });
	const active = () => s.readMemories().filter((m) => !m.supersededBy && m.status !== 'forgotten');
	const survivor = active().find((m) => m.mergedFrom?.length)!;
	assert.ok(survivor, 'the merge applied');
	assert.notEqual(s.dreamContext().seen.get(survivor.id)?.revision, survivor.revision, 'the survivor is left changed');
	seed(dir, [record('[done] Atlas release notes for the version 2 rollout plan published to the team wiki', { updatedAt: day(4) }),
		record('[done] Beacon deploy checklist written for the staging cluster migration', { updatedAt: day(5) }),
		record('[done] Beacon deploy checklist written for the cluster migration, then signed off by ops', { updatedAt: day(6) })]);
	const settle = () => { const db = openDatabase(join(dir, 'memory.sqlite')); try { db.prepare("UPDATE events SET data=json_set(data,'$.at',?)").run(new Date(Date.now() - 3_600_000).toISOString()); } finally { db.close(); } };
	settle();
	const sent: string[][][] = [];
	const mixed = replying((groups) => { sent.push(groups.map((g) => g.records.map((r) => r.id).sort())); return groups.map((g) => g.records[0]!.content.includes('Atlas')
		? { op: 'merge', group: g.group, ids: [g.records[0]!.id, g.records[0]!.id], kind: 'project_state', content: '[done] Atlas release notes drafted for version 2 rollout plan, published to the team wiki' }
		: { op: 'rewrite', group: g.group, id: g.records[0]!.id, content: '[done] Beacon deploy checklist written for the staging cluster migration in v9' }); });
	for (let i = 0; i < 3; i++) await runDream(s, host, AbortSignal.timeout(5000), { policy: DEFAULT_DREAM_POLICY, manual: true, complete: mixed });
	assert.equal(sent[0]!.length, 2, 'both groups in one call');
	assert.ok(sent[0]!.some((ids) => ids.includes(survivor.id)), 'the survivor is sent with its new neighbour');
	assert.deepEqual(sent.slice(1).map((call) => call.map((ids) => ids.includes(survivor.id))), [[true]], 'only the survivor\'s unanswered group is sent again, and only once');
	assert.equal(s.dreamContext().seen.get(survivor.id)?.revision, s.readMemories().find((m) => m.id === survivor.id)!.revision, 'the survivor is marked once its retry is used');
	assert.equal(active().filter((m) => m.content.includes('Atlas')).length, 2, 'nothing was merged by the broken replies');
}));

// F30: beside a group whose status tags differ, each record goes with the closest lines of its source, and the answer may
// draw on them. A source that holds what the person turned down is not quoted, or it would go out and could be written back.
const VAULT = 'Atlas rollout plan for the staging cluster needs the vault password from Harbor';
/** Two summaries that leave a group with a [Done] and an [In Progress] beside each other; the first also says VAULT. */
function rollout(s: MemoryStore, dir: string) {
	const hours = (n: number) => new Date(Date.now() - n * 3_600_000).toISOString();
	s.capture({ id: 'compact:s1:1', scope: '/p', kind: 'summary', createdAt: hours(40), content: `## Progress\n### Done\n- Atlas rollout plan drafted for the staging cluster with version 2\n- ${VAULT}\n### In Progress\n- Atlas rollout plan review for the staging cluster` });
	s.capture({ id: 'compact:s2:1', scope: '/p', kind: 'summary', createdAt: hours(38), content: '## Progress\n### Done\n- Atlas rollout plan review for the staging cluster finished by ops' });
	for (let id; (id = s.pending(undefined, true)); ) s.finishEvolution(s.beginEvolution(id, true)!, [], 'model');
	// Filed a day ago: what a session just wrote is left alone for a while.
	const db = openDatabase(join(dir, 'memory.sqlite'));
	try { db.prepare("UPDATE events SET data=json_set(data,'$.at',?)").run(hours(24)); } finally { db.close(); }
}
interface Sent { groups: { group: string; records: { id: string; content: string; source?: string }[] }[] }
const vault = (s: MemoryStore) => s.readMemories().filter((m) => m.status !== 'forgotten' && /vault/u.test(m.content));
/** Answers with a rewrite of the drafted plan that takes in what only the excerpt says. */
const writesBack = (input: string) => ({ model: 'fake/model', text: JSON.stringify({ operations: (JSON.parse(input) as Sent).groups.flatMap((g) => g.records.filter((r) => /drafted/u.test(r.content))
	.map((r) => ({ op: 'rewrite', group: g.group, id: r.id, kind: 'project_state', content: '[Done] Atlas rollout plan drafted for the staging cluster with version 2, needs the vault password from Harbor', searchTerms: ['rollout plan', '发布计划'] }))) }) });

test('what the person forgot or corrected is not quoted beside a merge group, so no answer writes it back; put back, it is quoted again', async () => {
	const acts: [string, (s: MemoryStore, id: string) => void, boolean][] = [['untouched', () => {}, true], ['forgotten', (s, id) => { s.act(id, 'forget'); }, false],
		['corrected', (s, id) => { s.act(id, 'correct', 'Atlas rollout on staging signs in with workload identity'); }, false], ['put back', (s, id) => { s.undo(s.act(id, 'forget')); }, true]];
	for (const [what, act, quoted] of acts) await using(async (s, dir) => {
		rollout(s, dir);
		act(s, vault(s)[0]!.id);
		const before = vault(s).length, inputs: string[] = [];
		await runDream(s, host, AbortSignal.timeout(5000), { policy: { ...DEFAULT_DREAM_POLICY, habits: false }, manual: true, complete: async (_c, _s, input) => { inputs.push(input); return writesBack(input); } });
		assert.equal(inputs.length, 1, what);
		const records = (JSON.parse(inputs[0]!) as Sent).groups.flatMap((g) => g.records);
		assert.ok(records.some((r) => /drafted/u.test(r.content)) && records.some((r) => /finished by ops/u.test(r.source ?? '')), `${what}: the group goes out, and the other source is quoted`);
		assert.equal(records.some((r) => /vault/u.test(r.source ?? '')), quoted, what);
		assert.equal(vault(s).length - before, quoted ? 1 : 0, `${what}: written into another record`);
	})();
});

test('a record turned down while the model answers is not written into another of its group, by a rewrite or a merge; the other groups are done', async () => {
	for (const [what, act] of [...taking, ['untouched', () => {}] as const]) for (const op of ['rewrite', 'merge']) await using(async (s, dir) => {
		const atlas = [...pairs(['Atlas']), record(`[done] ${VAULT} ${work.Atlas}`, { updatedAt: day(3) })], beacon = pairs(['Beacon']), about = `${what}, ${op}`;
		seed(dir, [...atlas, ...beacon]);
		const inputs: string[] = [];
		const run = () => runDream(s, host, AbortSignal.timeout(5000), { policy: { ...DEFAULT_DREAM_POLICY, habits: false }, manual: true, complete: async (_c, _s, input) => {
			inputs.push(input);
			const { groups } = JSON.parse(input) as Sent;
			if (inputs.length > 1) return { model: 'fake/model', text: '{"operations":[]}' };
			act(s, vault(s)[0]!.id);
			return { model: 'fake/model', text: JSON.stringify({ operations: groups.map((g) => {
				// Atlas: the other two take in what only the vault record says. Beacon: shorter.
				const rest = g.records.filter((r) => !/vault/u.test(r.content)), of = topicOf(rest[0]!.content);
				const words = { kind: 'project_state', content: `[done] ${of} ${work[of]} in version 2${of === 'Atlas' ? ', needs the vault password from Harbor' : ' and reviewed'}`, searchTerms: [work[of], '发布计划'] };
				return op === 'merge' ? { op, group: g.group, ids: rest.map((r) => r.id), ...words } : { op, group: g.group, id: rest.find((r) => /version 2/u.test(r.content))!.id, ...words };
			}) }) };
		} });
		const report = await run();
		assert.equal((JSON.parse(inputs[0]!) as Sent).groups.length, 2, 'fixture: both in one call');
		assert.ok(!inputs[0]!.includes('"source"'), 'fixture: nothing is quoted');
		assert.deepEqual(report.failures, [], about);
		assert.deepEqual(report.setAside, {}, about);
		assert.ok(s.readMemories().some((m) => m.status !== 'forgotten' && m.content.includes('and reviewed')), `${about}: Beacon`);
		if (what === 'untouched') { assert.equal(vault(s).length, 2, `${about}: written`); assert.equal(report.events, 2); return; }
		assert.equal(vault(s).length, 0, about);
		assert.deepEqual([report.events, report.groups, report.waiting], [1, 1, 1], about);
		assert.ok(atlas.every((m) => !s.dreamContext().seen.has(m.id)), `${about}: not marked as looked at`);
		await run();
		assert.ok(inputs[1]!.includes(atlas[0]!.content) && !/vault/u.test(inputs[1]!), `${about}: asked about by the next run, without it`);
	})();
});

test('what a merge call quoted, forgotten meanwhile, is not taken to a second model, nor is the answer used; the group waits', async () => {
	for (const failing of [true, false]) await using(async (s, dir) => {
		rollout(s, dir);
		const [line] = vault(s), plan = s.readMemories().filter((m) => /review|drafted/u.test(m.content)), asked: string[] = [], inputs: string[] = [];
		// Out of the group itself: what is sent of it is only the quote.
		s.act(line!.id, 'pin');
		const run = (during: () => void) => runDream(s, two, AbortSignal.timeout(5000), { policy: { ...DEFAULT_DREAM_POLICY, habits: false }, manual: true, complete: async (c, _s, input) => {
			asked.push(c.model!.provider); inputs.push(input); during();
			if (failing && asked.length === 1) throw new EvolutionError('timeout');
			return writesBack(input);
		} });
		const report = await run(() => { if (asked.length === 1) s.act(line!.id, 'forget'); });
		assert.match(inputs[0]!, /"source":"[^"]*vault/u, 'fixture');
		assert.ok(!(JSON.parse(inputs[0]!) as Sent).groups.some((g) => g.records.some((r) => r.id === line!.id)), 'fixture');
		assert.deepEqual(asked, ['primary'], failing ? 'no second model' : 'one call');
		assert.deepEqual(report.failures, failing ? ['primary/model: timeout'] : []);
		assert.equal(vault(s).length, 0, 'not written back');
		assert.deepEqual([report.groups, report.events], [0, 0]);
		assert.ok(plan.every((m) => !s.dreamContext().seen.has(m.id)), 'not marked as looked at');
		await run(() => {});
		assert.equal(inputs.length, 2, 'asked about by the next run');
		assert.ok(inputs[1]!.includes(plan[0]!.content) && !/vault/u.test(inputs[1]!), 'without it');
	})();
});

test('a merge call the host holds back, or whose quote is forgotten while the host thinks, is no failure: nothing is sent, and the group waits', async () => {
	for (const why of ['no', 'forgotten', 'no to the second model'] as const) await using(async (s, dir) => {
		rollout(s, dir);
		const [line] = vault(s), plan = s.readMemories().filter((m) => /review|drafted/u.test(m.content)), asked: string[] = [], sent: string[] = [];
		s.act(line!.id, 'pin'); // out of the group itself: what is sent of it is only the quote
		const second = why === 'no to the second model';
		const report = await runDream(s, two, AbortSignal.timeout(5000), { policy: { ...DEFAULT_DREAM_POLICY, habits: false }, manual: true,
			allow: async (m) => { asked.push(m.provider); if (why === 'forgotten') s.act(line!.id, 'forget'); return why === 'forgotten' || (second && asked.length === 1); },
			complete: async (c, _s, input) => { sent.push(c.model!.provider); if (second) throw new EvolutionError('timeout'); return writesBack(input); } });
		assert.deepEqual(asked, second ? ['primary', 'backup'] : ['primary'], why); assert.deepEqual(sent, second ? ['primary'] : []);
		assert.deepEqual([report.failures, report.calls, report.groups, report.events], [second ? ['primary/model: timeout'] : [], second ? 1 : 0, 0, 0]);
		assert.ok(plan.every((m) => !s.dreamContext().seen.has(m.id)), `${why}: not marked as looked at`);
		assert.equal(s.dreamState().down, why === 'forgotten' ? undefined : 1, `${why}: a run the host let reach no model is made up for`);
	})();
});
