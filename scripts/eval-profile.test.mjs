// The acceptance-line-1 harness (scripts/eval-profile) stays runnable and still agrees with the real
// code: one simulated person through MemoryStore + runDream, version by version, against reference C.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GROUPS, GROUP_SEEDS, person } from './eval-profile/population.ts';
import { blockEchoes, FIDELITY, observe } from './eval-profile/model.ts';
import { evaluate, RECENT_GAPS } from './eval-profile/reference.ts';
import { emptyTally, everySevenDataDays, intervals, lastingOut, score, summary } from './eval-profile/metrics.ts';
import { scoreProbe, summaryProbe } from './eval-profile/metrics-probe.ts';
import { interval } from './eval-profile/bootstrap.ts';
import { drive } from './eval-profile/drive.ts';
import { EXIT_RECENT_GAPS } from '../src/memory/data-days.ts';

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

test('with an entry check that misjudges sessions, the real code lets in what the two gates of the reference rules let in', async () => {
	const check = { part: 0.4, none: 0.1, seed }, versions = (snapshots) => snapshots.filter((s) => (s.scope ?? 'global') === 'global').map((s) => [...s.members].sort());
	for (const index of [0, 3]) {
		const o = one('sparse', index), ref = evaluate(o, 'C', undefined, RECENT_GAPS, check);
		const real = await drive(o, { gates: 'daily', root: tmpdir(), check });
		assert.deepEqual(versions(real.snapshots), versions(ref.snapshots), `person ${index}`);
		assert.notDeepEqual(versions(ref.snapshots), versions(evaluate(o, 'C').snapshots), `fixture: the check keeps person ${index} waiting for some`);
		assert.ok(ref.checked.refused > 0 && ref.checked.refused < ref.checked.asked, JSON.stringify(ref.checked));
	}
});

test('the exit ruler looks at as many gaps in the code as in the reference rules, on a person it makes a difference to', async () => {
	assert.equal(EXIT_RECENT_GAPS, RECENT_GAPS);
	const o = one('sparse', 36), versions = (snapshots) => snapshots.filter((s) => (s.scope ?? 'global') === 'global').map((s) => [...s.members].sort());
	const real = await drive(o, { gates: 'daily', root: tmpdir() });
	assert.deepEqual(versions(real.snapshots), versions(evaluate(o, 'C').snapshots));
	assert.notDeepEqual(versions(real.snapshots), versions(evaluate(o, 'C', undefined, RECENT_GAPS === 6 ? 5 : 6).snapshots), 'fixture: 5 and 6 gaps differ on this person');
});

test('the judged table reads a cell from the run with the most people, and says which cells do not hold their line', () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-final-'));
	try {
		const file = (name, users, heavy, sparse) => { writeFileSync(join(dir, name), JSON.stringify({ users, results: { train: { heavy: { undo1BatchOk: heavy, ci: { undo1BatchOk: [heavy - 0.003, heavy + 0.003] } }, ...(sparse ? { sparse: { undo1BatchOk: sparse } } : {}) } } })); return join(dir, name); };
		const row = (...files) => spawnSync(process.execPath, ['--no-warnings', new URL('./eval-profile/final.ts', import.meta.url).pathname, '--line1', files.join(',')], { encoding: 'utf8' }).stdout.split('\n').find((l) => l.includes('1 版后撤销整组成功'));
		const few = file('few.json', 1000, 0.891, 0.95), many = file('many.json', 3000, 0.886), better = file('better.json', 3000, 0.894);
		assert.match(row(few), /\| \.950 \| – \| \.891 \[\.888, \.894\] \| 过，区间跨线 \|$/u);
		for (const files of [[few, many], [many, few]]) assert.match(row(...files), /\| \.950 \| – \| \*\*\.886\*\* \[\.883, \.889\]（3000 人） \| \*\*不过\*\* \|$/u);
		assert.match(row(few, better), /\| \.950 \| – \| \.894 \[\.891, \.897\]（3000 人） \| 过 \|$/u);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test('line 2: with the block on, its echo and the probe, the real code shows what reference C shows, session by session', async () => {
	const o = one('sparse', 0);
	const dynamic = { probeEvery: 4, echo: { e: 0.15, g: 0.9 }, fidelity: FIDELITY, seed, again: true };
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

test('line 2: every lasting habit is counted, and the weekly and occasional ones are those whose absences reach the exit line (F16)', () => {
	const people = [0, 1, 2, 3, 4, 5].map((i) => { const o = one('normal', i); return scoreProbe(o, evaluate(o, 'C', { probeEvery: 0, echo: { e: 0.15, g: 0.9 }, fidelity: FIDELITY, seed })); });
	const plain = summaryProbe(people), s = summaryProbe(people, true);
	assert.deepEqual(Object.fromEntries(Object.entries(s).filter(([k]) => k in plain)), plain, 'the numbers there were stay as they are');
	assert.ok(!('lastingDaysOut' in plain));
	assert.deepEqual(people.map((p) => [p.long, p.low.habits]), people.map(() => [3, 2]));
	assert.ok(s.lowExitsPerHabit > 0 && s.longExitsPerHabit === 0, JSON.stringify(s));
	assert.ok(s.lastingDaysOut > s.longDaysOut && s.lastingDaysOut < s.lowDaysOut);
	assert.ok(s.lastingDaysOutCI[0] <= s.lastingDaysOut && s.lastingDaysOut <= s.lastingDaysOutCI[1]);
});

test('line 1: intervals are drawn over people, and the version-counted measures read in data days are the same when dreaming runs daily', () => {
	const each = [], total = emptyTally(), days = emptyTally();
	for (let i = 0; i < 12; i++) {
		const o = one('normal', i), timeline = evaluate(o, 'C'), own = emptyTally();
		score(o, timeline, own);
		score(o, timeline, total);
		score(o, everySevenDataDays(o, timeline), days);
		each.push(own);
	}
	const s = summary(total), ci = intervals(each), d = summary(days);
	for (const key of ['recall4v', 'stalePerUserVersion', 'undo1BatchOk']) assert.ok(ci[key][0] <= s[key] && s[key] <= ci[key][1], `${key} ${s[key]} in ${ci[key]}`);
	for (const key of ['published4v', 'publishedLow6v', 'stalePerUserVersion', 'breakLost', 'versionsPerUser']) assert.equal(d[key], s[key], key);
	// Dreaming late: one version takes 14 data days in, so by the 28th there have been 2 of them, not 4.
	const o = one('normal', 0), all = evaluate(o, 'C').snapshots.filter((x) => x.scope === 'global'), late = { snapshots: all.filter((_, i) => i % 2 === 1).map((x, i) => ({ ...x, version: i + 1 })), versionEvents: [] };
	const read = everySevenDataDays(o, late).snapshots;
	assert.equal(read.length, all.length);
	assert.deepEqual([...read[2].members].sort(), [...all[1].members].sort(), 'on the 21st data day, what the 14th left');
	assert.deepEqual(interval([1, 1, 1], (x) => x, () => 2), [0.5, 0.5], 'people who agree leave no doubt');
	assert.equal(interval([], () => 0, () => 0), null);
});

test('a lasting habit is missing in the versions it is out of after it had been in, however it comes back', () => {
	const o = one('normal', 0), key = (kind) => { const item = o.person.items.find((x) => x.kind === kind); return [...o.itemOf].find(([, id]) => id === item.id)[0]; };
	const [daily, weekly, stopped] = ['long', 'weekly', 'stopping'].map(key), of = (...versions) => lastingOut(o, { snapshots: versions.map((members, i) => ({ scope: 'global', version: i + 1, day: i, members: new Set(members) })), versionEvents: [] });
	assert.deepEqual(of([], [daily], [daily]), { out: 0, exits: 0 }, 'not in yet is not missing');
	assert.deepEqual(of([daily, weekly], [weekly], [], [daily], []), { out: 6, exits: 3 }, 'the first is out of versions 2, 3 and 5, the second of 3 to 5');
	assert.deepEqual(of([stopped], []), { out: 0, exits: 0 }, 'a habit that stopped is meant to go');
});

test('the real code\'s run goes on from the people already done', () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-eval-resume-')), done = join(dir, 'done.jsonl');
	const run = (users, ...more) => spawnSync(process.execPath, ['--no-warnings', new URL('./eval-profile/run.ts', import.meta.url).pathname, '--rules', 'real', '--gates', 'real', '--groups', 'train', '--bands', 'sparse',
		'--users', String(users), '--workers', '1', '--root', dir, '--detail', '1', '--resume', done, ...more], { encoding: 'utf8' });
	try {
		assert.match(run(2, '--minutes', '0').stdout, /^0 of 2 people done/u);
		const first = JSON.parse(run(1).stdout).results.train.sparse, lines = () => readFileSync(done, 'utf8').trim().split('\n');
		assert.equal(lines().length, 1);
		assert.deepEqual([first.users, first.inDataDays.users], [1, 1]);
		const again = run(1);
		assert.deepEqual(JSON.parse(again.stdout).results.train.sparse, first, 'the same person, from the file');
		assert.equal(again.stderr, '', 'nobody was run again');
		assert.equal(lines().length, 1);
	} finally { rmSync(dir, { recursive: true, force: true }); }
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
