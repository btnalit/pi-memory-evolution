// The acceptance-line-1 harness (scripts/eval-profile) stays runnable and still agrees with the real
// code: one simulated person through MemoryStore + runDream, version by version, against reference C.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { GROUPS, GROUP_SEEDS, person } from './eval-profile/population.ts';
import { blockEchoes, FIDELITY, observe } from './eval-profile/model.ts';
import { evaluate } from './eval-profile/reference.ts';
import { emptyTally, score, summary } from './eval-profile/metrics.ts';
import { scoreProbe, summaryProbe } from './eval-profile/metrics-probe.ts';
import { drive } from './eval-profile/drive.ts';

const RealDate = Date;
const seed = GROUP_SEEDS.train;
const one = (band, index) => observe(person(GROUPS.train, band, seed, index), FIDELITY, seed);

test('simulated people are drawn the same every time', () => {
	assert.deepEqual(JSON.stringify(person(GROUPS.train, 'normal', seed, 3)), JSON.stringify(person(GROUPS.train, 'normal', seed, 3)));
	const a = one('sparse', 1), b = one('sparse', 1);
	assert.deepEqual(a.sessions, b.sessions);
	assert.ok(a.sessions.some((s) => s.bullets.some((x) => x.pattern)), 'some records are cited');
});

test('the reference rules give the line-1 measures', () => {
	for (const rules of ['A', 'C']) {
		const tally = emptyTally();
		for (const band of ['sparse', 'normal']) for (let i = 0; i < 3; i++) { const o = one(band, i); score(o, evaluate(o, rules), tally); }
		const s = summary(tally);
		for (const key of ['recall4v', 'lowFreqRecall6v', 'stalePerUserVersion']) assert.ok(Number.isFinite(s[key]) && s[key] >= 0 && s[key] <= 1, `${rules} ${key} = ${s[key]}`);
	}
});

test('the real code holds what reference C holds, version by version', async () => {
	const o = one('sparse', 0);
	const real = await drive(o, { gates: 'daily', root: tmpdir() });
	const ref = evaluate(o, 'C').snapshots.filter((s) => s.scope === 'global');
	assert.ok(real.snapshots.length >= 4, 'several versions');
	assert.equal(real.snapshots.length, ref.length);
	for (const [i, s] of real.snapshots.entries()) {
		assert.deepEqual([...s.members].sort(), [...ref[i].members].sort(), `version ${s.version}`);
		assert.deepEqual([...s.placed].sort(), [...ref[i].placed].sort(), `version ${s.version}: where each applies`);
	}
	assert.ok(real.snapshots.some((s) => s.members.size), 'the profile is not empty');
	assert.ok(real.undo[1] > 0 && real.undo[0] === real.undo[1], `undo ${real.undo}`);
	assert.deepEqual(real.failures, []);
	assert.equal(globalThis.Date, RealDate, 'the real clock is back');
});

test('line 2: with the block on, its echo and the probe, the real code shows what reference C shows, session by session', async () => {
	const o = one('sparse', 0);
	const dynamic = { probeEvery: 4, echo: { e: 0.15, g: 0.9 }, fidelity: FIDELITY, seed };
	const real = await drive(o, { gates: 'daily', root: tmpdir(), dynamic });
	const ref = evaluate(o, 'C', dynamic);
	const keys = (b) => [[...b.keys].sort(), [...b.probing].sort()];
	assert.equal(real.blocks.length, o.sessions.length, 'one block a session');
	for (const [i, b] of real.blocks.entries()) assert.deepEqual(keys(b), keys(ref.blocks[i]), `session ${b.session}`);
	const global = ref.snapshots.filter((s) => s.scope === 'global');
	for (const [i, s] of real.snapshots.entries()) assert.deepEqual([...s.resident].sort(), [...global[i].resident].sort(), `version ${s.version}`);
	assert.deepEqual([...real.probes].sort(), [...ref.probes].sort(), 'the same members went out on probe as often');
	assert.ok(real.blocks.some((b) => b.probing.size), 'fixture: a block left a member out on probe');
	assert.ok(real.blocks.some((b) => blockEchoes(o, seed, o.sessions.find((s) => s.id === b.session), b.keys, FIDELITY, dynamic.echo).length), 'fixture: the block echoed');
	assert.deepEqual(real.failures, []);
	assert.equal(globalThis.Date, RealDate, 'the real clock is back');
	// The measures: the probe on takes members out; off, the control never does.
	const on = summaryProbe([scoreProbe(o, ref)]), off = summaryProbe([scoreProbe(o, evaluate(o, 'C', { ...dynamic, probeEvery: 0 }))]);
	assert.ok(on.probesPerItem > 0 && on.longDaysOut > 0, JSON.stringify(on));
	assert.equal(off.probesPerItem, 0);
	assert.equal(off.longDaysOut, 0);
});

test('line 2: an echo is drawn from the session and the line alone, so every arm sees the same one', () => {
	const o = one('normal', 2);
	const echo = { e: 0.5, g: 0.5 };
	const keys = [...o.statements.keys()];
	const s = o.sessions.find((x) => !x.bullets.length) ?? o.sessions[0];
	const all = blockEchoes(o, seed, s, keys, FIDELITY, echo), reversed = blockEchoes(o, seed, s, [...keys].reverse(), FIDELITY, echo);
	assert.deepEqual(all, reversed, 'the order of the block does not matter');
	const one_ = blockEchoes(o, seed, s, [all[0].pattern ?? keys.find((k) => o.itemOf.get(k) === all[0].item)], FIDELITY, echo);
	assert.deepEqual(one_, [all[0]], 'nor what else is in it');
	assert.deepEqual(blockEchoes(o, seed, s, keys, FIDELITY, { e: 0, g: 0.5 }), [], 'no echo at e = 0');
	assert.ok(all.every((b) => b.echo && !s.bullets.some((x) => x.item === b.item)), 'only lines the session did not bring up');
});
