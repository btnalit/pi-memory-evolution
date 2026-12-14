import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { MemoryStore, type DurableMemory } from './memory-store.ts';
import { openDatabase } from './sqlite.ts';
import { fingerprint } from './privacy.ts';
import { DEFAULT_DREAM_POLICY, loadDreamPolicy } from './dream-policy.ts';
import { planHygiene, selectGroups, type DreamContext, type DreamGroup } from './dream-select.ts';
import { judgeDream } from './dream-contract.ts';
import { dreamDue, runDream } from './dream.ts';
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
		for (const bad of ['{"callsPerRun":0}', '{"surprise":1}', '{"enabled":"yes"}', 'not json', '[]']) {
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
	const drop = (op: object, records = [pending, done, user, tool]) => assert.throws(() => judge(records, [op]), /invalid_output/u, JSON.stringify(op));
	drop({ op: 'rewrite', group: 'g1', id: done.id, content: '[done] Atlas push to origin started in v4.2' }); // invented version
	drop({ op: 'merge', group: 'g1', ids: [pending.id, done.id], kind: 'project_state', content: '[done] Atlas push to origin started, waiting on CI' }); // older [done] wins
	drop({ op: 'retire', group: 'g1', id: user.id, reason: 'duplicate', by: pending.id }); // protected
	drop({ op: 'merge', group: 'g1', ids: [done.id, tool.id], kind: 'project_state', content: '[done] Atlas push to origin finished' }); // mixed evidence
	drop({ op: 'retire', group: 'g1', id: pending.id, reason: 'superseded', by: done.id }); // older cannot supersede newer
	drop({ op: 'retire', group: 'g1', id: done.id, reason: 'outdated' }); // not an earlier summary version
	drop({ op: 'rewrite', group: 'g1', id: done.id, content: '[done] Atlas push to origin did not start' }); // a negation nobody stated
	// Identity mistakes reject the whole group; one is enough to fail a one-operation reply.
	assert.throws(() => judge([pending, done], [{ op: 'retire', group: 'g1', id: 'not-in-group', reason: 'fragment' }]), /invalid_output/u);
	// A record named twice rejects its group's four operations; with an unknown group too, nothing is left.
	assert.throws(() => judge([pending, done, user, tool], [
		{ op: 'retire', group: 'g1', id: done.id, reason: 'duplicate', by: tool.id },
		{ op: 'rewrite', group: 'g1', id: done.id, content: '[done] Atlas push to origin started today' },
		{ op: 'rewrite', group: 'g1', id: pending.id, content: '[pending] Atlas push to origin is waiting on CI' },
		{ op: 'rewrite', group: 'g1', id: tool.id, content: '[done] Atlas push to origin finished' },
		{ op: 'retire', group: 'g2', id: done.id, reason: 'fragment' },
	]), (error: any) => error.code === 'invalid_output' && error.diagnostic.actual === 5);
	// Output that still redacts to a placeholder stops the call, as in learning.
	assert.throws(() => judge([done], [{ op: 'rewrite', group: 'g1', id: done.id, content: `[done] token npm_${'aB3'.repeat(12)}` }]), /write_rejected/u);
	// A tidy group is a normal answer.
	assert.equal(judge([done], []).plans.length, 0);
});

// Found judging a real backlog: "Tmux framing must validate UTF-8" refiled from preference to
// project_state, where it would go dormant in a week. A state is progress with a status tag.
test('dreaming files a requirement as a decision, never as a state without a status', () => {
	const rule = record('Tmux framing must validate generation, size and UTF-8.', { kind: 'preference' });
	assert.throws(() => judge([rule], [{ op: 'rewrite', group: 'g1', id: rule.id, kind: 'project_state', content: rule.content }]), /invalid_output/u);
	const refiled = judge([rule], [{ op: 'rewrite', group: 'g1', id: rule.id, kind: 'decision', content: rule.content }]);
	assert.equal(refiled.plans[0]!.changes[0]!.kind, 'decision');
	const step = record('[done] Atlas release notes drafted and reviewed');
	assert.throws(() => judge([step], [{ op: 'rewrite', group: 'g1', id: step.id, kind: 'fact', content: step.content }]), /invalid_output/u);
});

test('retire: a duplicate defers to an equal or stronger record, a fragment needs no successor, and a group keeps a quarter', () => {
	const records = Array.from({ length: 4 }, (_, i) => record(`[done] Atlas step ${i} finished`));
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
	assert.match(dreamDue(s, DEFAULT_DREAM_POLICY).why, /^next after /u, 'ran within the last 24 hours');
	// A backlog bigger than one run clears is worked through every 6 hours instead of every 24 (#86).
	const waiting = s.dreamState().waiting, later = Date.now() + 7 * 3_600_000;
	assert.ok(waiting > 0);
	assert.match(dreamDue(s, { ...DEFAULT_DREAM_POLICY, groupsPerRun: waiting }, later).why, /^next after /u, 'one run can clear it: daily');
	assert.equal(dreamDue(s, { ...DEFAULT_DREAM_POLICY, groupsPerRun: waiting - 1 }, later).due, true, 'a backlog: sooner');
	assert.match(dreamDue(s, { ...DEFAULT_DREAM_POLICY, groupsPerRun: waiting - 1 }, Date.now() + 5 * 3_600_000).why, /^next after /u);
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
