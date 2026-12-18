// A store this release wrote, opened and edited by the last published release, then read back here.
// Phase 3 adds record fields (`seen`, `habit`, `profile`), metadata (`dream_habits`, `disowned_sessions`,
// `profile_state`), event fields (`kind`, `profile`, `undoes` on a `profile_undo`) and keeps #120's `notMine`; an older release must
// neither refuse the store nor drop what it does not know.
// Downloads the old release from the npm registry (`npm pack`), so it needs the network; run it in CI.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { MemoryStore } from '../src/memory/memory-store.ts';
import { DEFAULT_DREAM_POLICY } from '../src/memory/dream-policy.ts';
import { runDream } from '../src/memory/dream.ts';
import { HABIT_PROMPT, parseHabitState } from '../src/memory/patterns.ts';

const OLD = process.env.DOWNGRADE_VERSION ?? '0.12.2';
assert.match(OLD, /^\d+\.\d+\.\d+$/u, 'DOWNGRADE_VERSION must be an exact version');
const dir = mkdtempSync(join(tmpdir(), 'pme-downgrade-'));
const stateDir = join(dir, 'state');
try {
	// The old release's own source, outside node_modules (Node strips types only outside it).
	execFileSync('npm', ['pack', `pi-memory-evolution@${OLD}`, '--pack-destination', dir, '--ignore-scripts', '--silent'], { cwd: dir, stdio: 'pipe', timeout: 120_000 });
	const tarball = readdirSync(dir).find((f) => f.endsWith('.tgz'));
	assert.ok(tarball, `npm pack produced no tarball for ${OLD}`);
	mkdirSync(join(dir, 'old'));
	execFileSync('tar', ['-xzf', join(dir, tarball), '-C', join(dir, 'old')], { stdio: 'pipe' });
	const { MemoryStore: OldStore } = await import(pathToFileURL(join(dir, 'old', 'package', 'src', 'memory', 'memory-store.ts')).href);

	// This release: four sessions of one habit (each record with its sessions), the habit record in the
	// profile (settled in a version event), a record disowned with `/memory notmine`, a session marked
	// with `--session`, the habit and profile state, and an undone version taken back.
	const day = (n) => new Date(Date.now() - n * 86_400_000).toISOString();
	const said = (session, n, line) => ({ id: `compact:${session}:${n}`, scope: '/p', kind: 'summary', content: `## Constraints & Preferences\n- ${line}`, createdAt: day(n) });
	let s = new MemoryStore(stateDir, { legacyImport: false });
	let ids;
	try {
		// Seven days of work long before: the clocks settle a first version at the first run.
		for (let n = 96; n > 89; n--) s.capture({ id: `user:w${n}:x`, scope: '/p', kind: 'user', content: 'go on', createdAt: day(n) });
		for (const [session, n] of [['s1', 25], ['s2', 18], ['s3', 11], ['s4', 4]]) s.capture(said(session, n, `Run the check before a PR (${session}).`));
		s.capture(said('s5', 3, 'Run the check before a PR (s1).'));
		s.capture({ id: 'user:b1:1', scope: '/p', kind: 'user', content: 'Answer in French, per the brief.', createdAt: day(2) });
		s.finishEvolution(s.beginEvolution('user:b1:1'), [{ kind: 'preference', content: 'Answer in French, per the brief.' }], 'model');
		const brief = s.readMemories().find((m) => m.content === 'Answer in French, per the brief.');
		s.notMine([brief.id]);
		s.capture({ id: 'user:bot:1', scope: '/p', kind: 'user', content: 'A brief another program typed.', createdAt: day(1) });
		assert.deepEqual(s.disownSessions(['bot']).changed, ['bot']);
		const complete = async (_ctx, system, input) => {
			if (system !== HABIT_PROMPT) return { model: 'fake/model', text: JSON.stringify({ operations: [] }) };
			const sent = JSON.parse(input);
			const cites = sent.records.filter((r) => /check before a PR/u.test(r.content)).map((r) => r.id);
			return { model: 'fake/model', text: JSON.stringify({ patterns: [{ statement: 'Run the check before every pull request', same: null, cites, assistantSaid: [], replaces: null, category: 'process' }], single: [] }) };
		};
		const host = { model: { provider: 'fake', id: 'model' } };
		await runDream(s, host, AbortSignal.timeout(10_000), { policy: { ...DEFAULT_DREAM_POLICY, habits: true }, manual: true, complete });
		const all = s.readMemories();
		const habit = all.find((m) => m.habit && m.status !== 'forgotten');
		assert.ok(habit, 'fixture: a habit was written');
		assert.equal(habit.profile?.applies, '/p', 'fixture: in the profile');
		assert.ok(habit.habit.key, 'fixture: the habit carries its pattern\'s key');
		assert.ok(s.history().some((e) => e.kind === 'profile_version'), 'fixture: a version event');
		assert.ok(s.profileState().state.clocks.local, 'fixture: the profile state');
		// The person undoes that version and then takes the undo back: two `profile_undo` events, and the
		// habit in the profile again as it was.
		const latest = s.latestProfileVersion('local', ['/p', 'global']);
		assert.deepEqual(latest, { applies: '/p', version: 1 }, 'fixture: the version to undo');
		const undone = s.undoProfileVersion('local', latest.applies, latest.version);
		assert.deepEqual(undone.undone, [habit.id], 'fixture: the version undone');
		assert.ok(s.undoChanges(undone.event).event, 'fixture: the undo taken back');
		assert.equal(s.readMemories().find((m) => m.id === habit.id).profile?.applies, '/p', 'fixture: back in the profile');
		const repeated = all.find((m) => m.content === 'Run the check before a PR (s1).');
		assert.equal(repeated.seen?.length, 2, 'fixture: a record said in two sessions');
		const plain = all.find((m) => m.content === 'Run the check before a PR (s2).');
		ids = { habit: habit.id, repeated: repeated.id, plain: plain.id, brief: brief.id, count: all.length };
	} finally { s.close(); }

	// The old release opens it, reads it and its history, and edits it: a pin on a record with sessions,
	// a pin of the habit in the profile, a correction, and a new capture.
	const old = new OldStore(stateDir);
	try {
		const records = old.readMemories();
		assert.equal(records.length, ids.count, `${OLD} reads every record`);
		assert.ok(old.history().length, `${OLD} reads the history, version events included`);
		old.act(ids.repeated, 'pin');
		old.act(ids.habit, 'pin');
		old.act(ids.plain, 'correct', 'Run the full test suite before a PR.');
		old.capture(said('s6', 0, 'Keep pull requests small.'));
	} finally { old.close(); }

	// Back on this release: nothing it wrote is lost, and dreaming still runs on the store.
	s = new MemoryStore(stateDir, { legacyImport: false });
	try {
		const byId = new Map(s.readMemories().map((m) => [m.id, m]));
		const repeated = byId.get(ids.repeated);
		assert.equal(repeated.layer, 'pinned', 'the old release\'s edit stands');
		assert.equal(repeated.seen?.length, 2, 'the sessions it was said in survive the old release\'s edit');
		const habit = byId.get(ids.habit);
		assert.equal(habit.layer, 'pinned');
		assert.ok(habit.habit?.cites.length, 'the habit keeps what it rests on');
		assert.ok(habit.habit.key, 'and its pattern\'s key');
		assert.equal(habit.profile?.applies, '/p', 'and its place in the profile');
		assert.equal(s.profileState().lost, false, 'the profile state is still readable');
		assert.ok(s.history().some((e) => e.kind === 'profile_version' && e.profile?.added.includes(ids.habit)), 'the version event still says what it did');
		assert.equal(s.history().filter((e) => e.kind === 'profile_undo' && e.undoes).length, 2, 'and so do the undo and its taking back');
		s.act(ids.habit, 'forget');
		assert.ok(byId.get(ids.brief).notMine, 'the notmine stamp survives');
		assert.deepEqual([...s.disownedSessions().keys()], ['bot'], 'the marked sessions survive');
		const state = parseHabitState(s.habitState());
		assert.ok(state?.patterns.length, 'the habit state is still readable');
		// Known limit, as for `notMine`: an older release's correction carries `seen` through (it does
		// not know the field), so the corrected record keeps the old text's sessions until edited here.
		assert.equal(byId.get(ids.plain).content, 'Run the full test suite before a PR.');
		await runDream(s, { model: { provider: 'fake', id: 'model' } }, AbortSignal.timeout(10_000), { policy: { ...DEFAULT_DREAM_POLICY, habits: true }, manual: true,
			complete: async () => ({ model: 'fake/model', text: JSON.stringify({ operations: [], patterns: [], single: [] }) }) });
		assert.equal(s.readMemories().find((m) => m.id === ids.habit).status, 'forgotten', 'the habit forgotten there is not written again');
	} finally { s.close(); }
	console.log(`PASS: a store with seen, habit, profile, notMine, dream_habits, disowned_sessions, profile_state and profile events survives ${OLD} reading and editing it.`);
} finally {
	rmSync(dir, { recursive: true, force: true });
}
