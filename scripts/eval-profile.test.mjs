// The acceptance-line-1 harness (scripts/eval-profile) stays runnable and still agrees with the real
// code: one simulated person through MemoryStore + runDream, version by version, against reference C.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { GROUPS, GROUP_SEEDS, person } from './eval-profile/population.ts';
import { FIDELITY, observe } from './eval-profile/model.ts';
import { evaluate } from './eval-profile/reference.ts';
import { emptyTally, score, summary } from './eval-profile/metrics.ts';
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
