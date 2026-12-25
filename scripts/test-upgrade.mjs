// A store the last release without Phase 3 wrote and dreamed over, opened here and used on for weeks (F41).
// That release kept no sessions (`seen`): what it merged was said, as far as the store knows, where the record that stayed
// was first filed, and nothing fills that in. What must hold is what comes after: each time a line is said again counts for
// the record that says it now, in whatever words, through dreaming's merges, duplicates and chains of them, and nothing
// counts for a line that was not said. And that release's own run undone here leaves each record what it was said in itself.
// And that release filed what a program typed, a brief to a subagent for one, as the person's words (F44): nothing is inferred
// from its sessions, while what the person stated in them comes in, and a habit does once they say it in enough sessions since.
// Downloads the old release from the npm registry (`npm pack`), so it needs the network; run it in CI.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock } from 'node:test';
import { pathToFileURL } from 'node:url';
import * as here from '../src/memory/dream.ts';
import { DEFAULT_DREAM_POLICY } from '../src/memory/dream-policy.ts';
import { ENTRY_PROMPT } from '../src/memory/entry.ts';
import { MemoryStore } from '../src/memory/memory-store.ts';
import { HABIT_PROMPT } from '../src/memory/patterns.ts';
import { member } from '../src/memory/profile.ts';
import { seenOf } from '../src/memory/seen.ts';

const OLD = process.env.UPGRADE_VERSION ?? '0.12.2';
assert.match(OLD, /^\d+\.\d+\.\d+$/u, 'UPGRADE_VERSION must be an exact version');
const DAY = 86_400_000;
/** Three things the person keeps saying, each time in other words. */
const TOPICS = {
	check: ['Run the full check before opening a pull request', 'The full check runs before a pull request is opened', 'Before opening the pull request, run the full check again',
		'A pull request is opened only after the full check has run', 'First the full check runs, then the pull request is opened', 'Opening a pull request needs the full check before it', 'No pull request is opened before the full check has run'],
	pnpm: ['Install dependencies with pnpm in the app workspace', 'Install app workspace dependencies with pnpm, not npm', 'The dependencies of the app workspace are installed with pnpm',
		'Dependencies in the app workspace: install with pnpm', 'Use pnpm to install the app workspace dependencies', 'App workspace dependencies always install with pnpm', 'With pnpm, install the dependencies of the app workspace'],
	chinese: ['Write every reply to the user in Chinese', 'Every reply to the user is written in Chinese', 'Replies to the user are written in Chinese, every one',
		'The user wants every reply written in Chinese', 'A reply to the user is always written in Chinese', 'Each reply to the user has to be written in Chinese', 'In Chinese is how every reply to the user is written'],
};
/** What a merge of each says. */
const MERGED = { check: 'The full check runs before any pull request is opened', pnpm: 'Dependencies of the app workspace are always installed with pnpm', chinese: 'Every reply to the user is always written in Chinese' };
const topicOf = (text) => Object.keys(TOPICS).find((t) => MERGED[t] === text || TOPICS[t].includes(text));
const [check, pnpm, chinese] = Object.values(TOPICS);

const dir = mkdtempSync(join(tmpdir(), 'pme-upgrade-')), stateDir = join(dir, 'state');
mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 5, 1, 9) });
try {
	// The old release's own source, outside node_modules (Node strips types only outside it).
	execFileSync('npm', ['pack', `pi-memory-evolution@${OLD}`, '--pack-destination', dir, '--ignore-scripts', '--silent'], { cwd: dir, stdio: 'pipe', timeout: 120_000 });
	const tarball = readdirSync(dir).find((f) => f.endsWith('.tgz'));
	assert.ok(tarball, `npm pack produced no tarball for ${OLD}`);
	mkdirSync(join(dir, 'old'));
	execFileSync('tar', ['-xzf', join(dir, tarball), '-C', join(dir, 'old')], { stdio: 'pipe' });
	const from = (file) => import(pathToFileURL(join(dir, 'old', 'package', 'src', 'memory', file)).href);
	const old = { MemoryStore: (await from('memory-store.ts')).MemoryStore, runDream: (await from('dream.ts')).runDream, policy: (await from('dream-policy.ts')).DEFAULT_DREAM_POLICY };
	const current = { MemoryStore, runDream: here.runDream, policy: { ...DEFAULT_DREAM_POLICY, habits: false } };

	/** By session, the lines said in it. */
	const said = new Map();
	const using = async (release, fn, at = stateDir) => { const s = new release.MemoryStore(at); try { return await fn(s); } finally { s.close(); } };
	const say = (release, session, lines, at) => {
		mock.timers.tick(2 * DAY);
		if (!at) said.set(session, lines);
		return using(release, (s) => s.capture({ id: `compact:${session}:1`, scope: '/p', kind: 'summary', createdAt: new Date().toISOString(), content: `## Constraints & Preferences\n${lines.map((l) => `- ${l}`).join('\n')}` }), at);
	};
	/** A run in which the model puts together what says the same: `merge`s it, or retires each as a `duplicate` of the next. */
	const dream = async (release, how) => {
		mock.timers.tick(DAY / 2);
		const complete = async (_ctx, _system, input) => ({ model: 'fake/model', text: JSON.stringify({ operations: JSON.parse(input).groups.flatMap(({ group, records }) => Object.keys(TOPICS).flatMap((topic) => {
			const same = records.filter((r) => topicOf(r.content) === topic);
			if (same.length < 2) return [];
			return how === 'merge' ? [{ op: 'merge', group, ids: same.map((r) => r.id), kind: same[0].kind, content: MERGED[topic] }]
				: same.slice(1).map((r, i) => ({ op: 'retire', group, id: same[i].id, by: r.id, reason: 'duplicate' }));
		})) }) });
		const report = await using(release, (s) => release.runDream(s, { model: { provider: 'fake', id: 'model' } }, AbortSignal.timeout(20_000), { policy: release.policy, manual: true, complete }));
		assert.deepEqual(report.failures, [], 'fixture: the answer is taken');
		return report.merged + report.retired;
	};
	const standing = (s) => s.readMemories().filter((m) => m.status !== 'forgotten' && topicOf(m.content));
	const now = () => using(current, (s) => standing(s).map((m) => m.content));

	// The old release: each line in three wordings, one of them twice, and two runs that put them together.
	await say(old, 'o1', [check[0], pnpm[0], chinese[0]]);
	await say(old, 'o2', [check[1], pnpm[1]]);
	await say(old, 'o3', [chinese[1]]);
	await say(old, 'o4', [check[0], pnpm[0]]);
	assert.ok(await dream(old, 'merge') >= 1, `fixture: ${OLD} merged`);
	await say(old, 'o5', [check[2], pnpm[2]]);
	await say(old, 'o6', [chinese[2]]);
	assert.ok(await dream(old, 'merge') >= 1, `fixture: ${OLD} merged again`);

	// On a copy, that release's last run is undone here: whatever was said to a merged record, before the upgrade and since,
	// was said of the merge, and each record is back with the one session its source is.
	const copy = join(dir, 'copy');
	cpSync(stateDir, copy, { recursive: true });
	await say(current, 'n0', await now(), copy);
	await using(current, (s) => {
		const merges = s.history().filter((e) => e.reason.startsWith(`Dream ${s.dreamRuns()[0].id} `) && / merged [2-9]/u.test(e.reason)), ids = new Set(merges.flatMap((e) => e.after.map((m) => m.id)));
		assert.ok(merges.length && s.undoDreamRun().refused === 0, 'fixture: undone');
		for (const m of standing(s).filter((m) => ids.has(m.id))) assert.deepEqual(seenOf(m).map(([session]) => session), [m.sourceEntryId.split(':')[1]], `undone: ${m.content}`);
	}, copy);

	// Here: the words that stand, letter for letter, and new ones; two of them in one session; runs that merge and that retire.
	// A known limit, so not in here: the words of a record dreaming put away, said again letter for letter, add nothing.
	await say(current, 'n1', await now());
	await say(current, 'n2', [check[3], chinese[3]]);
	await say(current, 'n3', [pnpm[3]]);
	assert.ok(await dream(current, 'duplicate') >= 1, 'fixture: duplicates');
	await say(current, 'n4', await now());
	await say(current, 'n5', [check[4], pnpm[4], chinese[4]]);
	assert.ok(await dream(current, 'merge') >= 1, 'fixture: merges');
	await say(current, 'n6', [check[5], pnpm[5], chinese[5], ...await now()]);
	await say(current, 'n7', [check[6], pnpm[6], chinese[6]]);
	assert.ok(await dream(current, 'duplicate') >= 4, 'fixture: duplicates of duplicates');
	await say(current, 'n8', await now());

	await using(current, (s) => {
		const records = standing(s);
		assert.deepEqual(records.map((m) => topicOf(m.content)).toSorted(), Object.keys(TOPICS).toSorted(), 'fixture: one record says each');
		for (const topic of Object.keys(TOPICS)) {
			const mine = records.filter((m) => topicOf(m.content) === topic);
			const sessions = new Set(seenOf(mine[0]).map(([session]) => session)), all = [...said].filter(([, lines]) => lines.some((l) => topicOf(l) === topic)).map(([session]) => session);
			assert.deepEqual([...sessions].filter((x) => x.startsWith('n')).toSorted(), all.filter((x) => x.startsWith('n')), `every time it was said since the upgrade, and no other: ${topic}`);
			assert.deepEqual([...sessions].filter((x) => !all.includes(x)), [], `nor any other before it: ${topic}`);
		}
	});

	// Six reviews whose brief a program typed, and one rule of the person's.
	const briefs = join(dir, 'briefs'), RULE = 'From now on every branch is named after its ticket', HABIT = 'Findings go into the report file';
	const typed = (session, content) => using(old, (s) => {
		const id = `user:${session}:1`;
		s.capture({ id, scope: '/p', kind: 'user', createdAt: new Date().toISOString(), content });
		s.finishEvolution(s.beginEvolution(id), [{ kind: 'preference', content }], 'fake/model');
	}, briefs);
	for (let i = 0; i < 6; i++) { mock.timers.tick(2 * DAY); await typed(`b${i}`, `Review change ${i} and put the findings into the report file`); }
	await typed('u1', RULE);
	const report = (text) => /report file/u.test(text);
	const profile = async (release = current) => {
		mock.timers.tick(DAY / 2);
		const complete = async (_ctx, system, input) => {
			const sent = JSON.parse(input), cites = sent.records?.filter((r) => report(r.content)).map((r) => r.id);
			return { model: 'fake/model', text: JSON.stringify(system === HABIT_PROMPT
				? { single: [], patterns: cites.length ? [{ statement: HABIT, same: sent.habits?.find((h) => h.statement === HABIT)?.id ?? null, cites, assistantSaid: [], replaces: null, category: 'process' }] : [] }
				: system === ENTRY_PROMPT ? { candidates: sent.candidates.map((c) => ({ id: c.id, statement: c.statement, states: c.records.map((r) => r.id), part: [], same: null, instance: null, replaces: [], says: c.statement === RULE ? RULE : null })) }
				: { operations: [] }) };
		};
		return using(release, async (s) => {
			const run = await release.runDream(s, { model: { provider: 'fake', id: 'model' } }, AbortSignal.timeout(20_000), { policy: release === old ? old.policy : { ...DEFAULT_DREAM_POLICY, habits: true }, manual: true, complete });
			assert.deepEqual(run.failures, [], 'fixture: the answer is taken');
			return s.readMemories().filter(member).map((m) => [m.content, m.profile.basis, m.habit.sessions]).toSorted();
		}, briefs);
	};
	assert.deepEqual(await profile(old), [], `fixture: ${OLD} has no profile`);
	mock.timers.tick(DAY / 2);
	assert.deepEqual(await profile(), [[RULE, 'explicit', 1]], 'nothing inferred from sessions it cannot tell the person in');
	for (const session of ['s1', 's2', 's3']) {
		assert.deepEqual((await profile()).filter(([, basis]) => basis === 'inferred'), [], `not before ${session}`);
		await using(current, (s) => s.capture({ id: `compact:${session}:1`, scope: '/p', kind: 'summary', createdAt: new Date().toISOString(), content: `## Constraints & Preferences\n- The findings go into the report file, said in ${session}` }), briefs);
		for (let i = 0; i < 4; i++) { await using(current, (s) => s.capture({ id: `user:${session}w${i}:1`, scope: '/p', kind: 'user', createdAt: new Date().toISOString(), content: 'go on' }), briefs); mock.timers.tick(DAY); }
	}
	let lines = await profile();
	for (let i = 0; i < 7 && !lines.some(([, basis]) => basis === 'inferred'); i++) { await using(current, (s) => s.capture({ id: `user:e${i}:1`, scope: '/p', kind: 'user', createdAt: new Date().toISOString(), content: 'go on' }), briefs); mock.timers.tick(DAY / 2); lines = await profile(); }
	assert.deepEqual(lines.filter(([, basis]) => basis === 'inferred'), [[HABIT, 'inferred', 3]], 'by the three sessions since, and no other');
	console.log(`PASS: a store ${OLD} wrote and dreamed over counts, once opened here, every time a line is said again and no other, that release's run undone leaves each record its own, and no habit is inferred from the sessions it kept.`);
} finally {
	mock.timers.reset();
	rmSync(dir, { recursive: true, force: true });
}
