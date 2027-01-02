// A store this release wrote, opened and edited by the last published release, then read back here.
// Phase 3 adds record fields (`seen`, `habit`, `profile`), metadata (`dream_habits`, F20's `check` in it, `disowned_sessions`,
// `profile_state`), event fields (`kind`, `profile`, `undoes` on a `profile_undo`), F17's `quotes` on a record, `turns` on a
// source and the `resident_shown` table, F43's `own` and `votes` in `dream_habits`, F45's message ids in its `heard`,
// F46's `from`, `until`, `again` and `settled` on a source, and keeps #120's `notMine`; an older release must
// neither refuse the store nor drop what it does not know. A store that was erased (metadata `erased`, `host_counts`) opens there too.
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
import { ENTRY_PROMPT } from '../src/memory/entry.ts';
import { HABIT_PROMPT, parseHabitState } from '../src/memory/patterns.ts';
import { quotesOf } from '../src/memory/quality.ts';
import { recall } from '../src/memory/recall-tool.ts';
import { passEntries } from './eval-profile/passed.ts';

const OLD = process.env.DOWNGRADE_VERSION ?? '0.12.2';
assert.match(OLD, /^\d+\.\d+\.\d+$/u, 'DOWNGRADE_VERSION must be an exact version');
const dir = mkdtempSync(join(tmpdir(), 'pme-downgrade-'));
const stateDir = join(dir, 'state');
const RULES = { done: 'Always sign mail with the full name', open: 'Always name branches after the ticket' };
/** One they said twice in the same words, which the check finds to be no rule (F45). */
const TWICE = 'The staging branch is rebased on Mondays';
const checkOf = (s, statement) => parseHabitState(s.habitState()).patterns.find((p) => p.own && p.statement === statement)?.check;
try {
	// The old release's own source, outside node_modules (Node strips types only outside it).
	execFileSync('npm', ['pack', `pi-memory-evolution@${OLD}`, '--pack-destination', dir, '--ignore-scripts', '--silent'], { cwd: dir, stdio: 'pipe', timeout: 120_000 });
	const tarball = readdirSync(dir).find((f) => f.endsWith('.tgz'));
	assert.ok(tarball, `npm pack produced no tarball for ${OLD}`);
	mkdirSync(join(dir, 'old'));
	execFileSync('tar', ['-xzf', join(dir, tarball), '-C', join(dir, 'old')], { stdio: 'pipe' });
	const release = (file) => import(pathToFileURL(join(dir, 'old', 'package', 'src', 'memory', file)).href);
	const { MemoryStore: OldStore } = await release('memory-store.ts'), { runDream: oldDream } = await release('dream.ts'), { DEFAULT_DREAM_POLICY: OLD_POLICY } = await release('dream-policy.ts');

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
		// F17: a session that showed the resident block, its summary learned with the person's own words, and
		// one not learned yet, still holding the person's turns.
		s.traceResident('s7', [{ habit: 'h', pattern: 'k' }]);
		s.capture(said('s7', 2, 'Keep each commit to one change (s7).'), { turns: ['please keep each commit to one change'] });
		const run = s.beginEvolution('compact:s7:2');
		s.finishEvolution(run, [], 'model', {}, undefined, [], run.candidates.filter((m) => m.sourceEntryId === 'compact:s7:2').map((m) => ({ id: m.id, text: 'keep each commit to one change' })));
		// And another, with the person's words, that the old release will correct.
		s.traceResident('s9', [{ habit: 'h', pattern: 'k' }]);
		s.capture(said('s9', 2, 'Squash fixups before merging (s9).'), { turns: ['always squash the fixups before merging'] });
		const run9 = s.beginEvolution('compact:s9:2');
		s.finishEvolution(run9, [], 'model', {}, undefined, [], run9.candidates.filter((m) => m.sourceEntryId === 'compact:s9:2').map((m) => ({ id: m.id, text: 'squash the fixups before merging' })));
		s.traceResident('s8', [{ habit: 'h', pattern: 'k' }]);
		// What the host knows of the conversation it tells of (F46). The two lists take a forget first; here they are put in.
		s.capture(said('s8', 1, 'Keep each commit to one change (s8).'), { turns: ['keep each commit to one change, again'], earliest: () => Date.parse(day(2)), latest: () => Date.parse(day(1.5)) });
		s.db.prepare("UPDATE sources SET data=json_set(data,'$.again',json_array('0a'),'$.settled',json_array('0b')) WHERE id='compact:s8:1'").run();
		// F43: two rules the person laid down; the check answers about one of them, about the other only once.
		for (const [session, rule] of Object.entries(RULES)) {
			s.capture({ id: `user:${session}:5`, scope: '/p', kind: 'user', content: rule, createdAt: day(5) });
			s.finishEvolution(s.beginEvolution(`user:${session}:5`), [{ kind: 'preference', content: rule }], 'model');
		}
		for (const session of ['first', 'again']) {
			s.capture({ id: `user:${session}:${session === 'first' ? 6 : 5}`, scope: '/p', kind: 'user', content: `${TWICE}, remember.`, createdAt: day(session === 'first' ? 6 : 5) });
			s.finishEvolution(s.beginEvolution(`user:${session}:${session === 'first' ? 6 : 5}`), [{ kind: 'preference', content: TWICE }], 'model');
		}
		const twice = s.readMemories().find((m) => m.content === TWICE), heard = [twice.id, 'user:again:5'];
		assert.equal(twice.sourceEntryId, 'user:again:5', 'fixture: it goes by the later message');
		let checks = 0;
		const complete = async (_ctx, system, input) => {
			if (system === ENTRY_PROMPT) {
				const sent = JSON.parse(input).candidates, statementOf = (c) => sent.find((x) => x.id === c.id).statement;
				const candidates = JSON.parse(passEntries(input)).candidates.map((c) => statementOf(c) === TWICE ? { ...c, says: null } : c);
				return { model: 'fake/model', text: JSON.stringify({ candidates: checks++ ? candidates.filter((c) => statementOf(c) !== RULES.open) : candidates }) };
			}
			if (system !== HABIT_PROMPT) return { model: 'fake/model', text: JSON.stringify({ operations: [] }) };
			const sent = JSON.parse(input);
			const cites = sent.records.filter((r) => /check before a PR/u.test(r.content)).map((r) => r.id);
			return { model: 'fake/model', text: JSON.stringify({ patterns: [{ statement: 'Run the check before every pull request', same: null, cites, assistantSaid: [], replaces: null, category: 'process' }], single: [] }) };
		};
		const host = { model: { provider: 'fake', id: 'model' } };
		await runDream(s, host, AbortSignal.timeout(10_000), { policy: { ...DEFAULT_DREAM_POLICY, habits: true }, manual: true, complete });
		const all = s.readMemories();
		const habit = all.find((m) => m.habit && m.status !== 'forgotten' && m.profile?.basis === 'inferred');
		assert.ok(all.some((m) => m.content === RULES.done && m.profile?.basis === 'explicit'), 'fixture: a rule of theirs in the profile');
		assert.deepEqual(checkOf(s, RULES.open).asks, { fails: 2, votes: [1, 0] }, 'fixture: and one with an answer still to come');
		assert.deepEqual(checkOf(s, TWICE).heard, heard, 'fixture: and one that is settled, read by the record and by the later message');
		assert.ok(habit, 'fixture: a habit was written');
		assert.equal(habit.profile?.applies, '/p', 'fixture: in the profile');
		assert.ok(habit.habit.key, 'fixture: the habit carries its pattern\'s key');
		assert.ok(s.history().some((e) => e.kind === 'profile_version'), 'fixture: a version event');
		assert.ok(s.profileState().state.clocks.local, 'fixture: the profile state');
		const { check } = parseHabitState(s.habitState()).patterns.find((p) => p.key === habit.habit.key);
		assert.deepEqual(check?.yes?.toSorted(), ['s1', 's2', 's3', 's4', 's5'], 'fixture: what the entry check found of each session');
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
		const quoted = all.find((m) => m.quotes?.some((q) => q.session === 's7'));
		const toCorrect = all.find((m) => m.quotes?.some((q) => q.session === 's9'));
		assert.ok(toCorrect, 'fixture: another record with the person\'s words');
		assert.deepEqual(quoted?.quotes, [{ session: 's7', text: 'keep each commit to one change' }], 'fixture: a record with the person\'s words');
		ids = { habit: habit.id, repeated: repeated.id, plain: plain.id, brief: brief.id, quoted: quoted.id, corrected: toCorrect.id, count: all.length, key: habit.habit.key, check, heard };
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
		old.act(ids.quoted, 'pin');
		// It reads a source that keeps the person's turns (and would learn from it), here put back unlearned.
		const oldRun = old.beginEvolution('compact:s8:1');
		assert.deepEqual(oldRun.source.turns, ['keep each commit to one change, again'], `${OLD} reads a source that keeps the person's turns`);
		assert.ok(oldRun.source.from < oldRun.source.until && oldRun.source.until < oldRun.source.createdAt, `${OLD} reads one with the times of its conversation`);
		old.failEvolution(oldRun, 'cancelled');
		old.act(ids.plain, 'correct', 'Run the full test suite before a PR.');
		// It corrects a record that carries the person's words: it does not know them, and carries them through.
		old.act(ids.corrected, 'correct', 'Squash fixups into their commits before merging.');
		old.capture(said('s6', 0, 'Keep pull requests small.'));
		// It dreams over the list with the person's statements in it; one that checks them itself is answered.
		const report = await oldDream(old, { model: { provider: 'fake', id: 'model' } }, AbortSignal.timeout(10_000), { policy: { ...OLD_POLICY, habits: true }, manual: true,
			complete: async (_ctx, _system, input) => ({ model: 'fake/model', text: JSON.parse(input).candidates ? passEntries(input) : JSON.stringify({ operations: [], patterns: [], single: [] }) }) });
		assert.deepEqual(report.failures, [], `${OLD} dreams over it`);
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
		assert.deepEqual(byId.get(ids.quoted).quotes, [{ session: 's7', text: 'keep each commit to one change' }], 'the person\'s words survive the old release\'s edit');
		assert.equal(s.traced('s7'), true, 'and so does the trace');
		// The record the old release corrected with the person's words still on it: read, recalled and in the
		// history; the words no longer count (it rests on the correction), and the next write here drops them.
		const corrected = byId.get(ids.corrected);
		assert.equal(corrected.content, 'Squash fixups into their commits before merging.', 'the old release\'s correction of a record with the person\'s words reads');
		assert.equal(corrected.evidence?.basis, 'manual_correction');
		assert.equal(quotesOf(corrected), undefined, 'its quotes no longer count');
		assert.ok(s.history().some((e) => e.after.some((m) => m.id === ids.corrected && m.evidence?.basis === 'manual_correction')), 'its correction is in the history');
		assert.ok(recall(() => s.readMemories(), 'squash fixups before merging').selected.some((m) => m.id === ids.corrected), 'and recall finds it');
		s.act(ids.corrected, 'pin');
		assert.equal(s.readMemories().find((m) => m.id === ids.corrected).quotes, undefined, 'the next write here drops the quotes');
		const { turns, from, until, again, settled } = s.beginEvolution('compact:s8:1').source;
		assert.deepEqual(turns, ['keep each commit to one change, again'], 'and the turns of a source not learned yet');
		assert.ok(from < until, 'and its times');
		assert.deepEqual([again, settled], [['0a'], ['0b']], 'and what they said again there');
		s.act(ids.habit, 'forget');
		assert.ok(byId.get(ids.brief).notMine, 'the notmine stamp survives');
		assert.deepEqual([...s.disownedSessions().keys()], ['bot'], 'the marked sessions survive');
		assert.equal(s.knownSessions(), undefined, 'and every session still counts for a habit: the store began here');
		const state = parseHabitState(s.habitState());
		assert.ok(state?.patterns.length, 'the habit state is still readable');
		assert.deepEqual(state.patterns.find((p) => p.key === ids.key)?.check, ids.check, 'and so is what the entry check found, session by session (F20)');
		assert.deepEqual(Object.values(RULES).map((rule) => state.patterns.filter((p) => p.own && p.statement === rule).length), [1, 1], 'and the statements of the person\'s own (F43)');
		assert.ok([...byId.values()].some((m) => m.content === RULES.done && m.profile?.basis === 'explicit'), 'the one that was in is in');
		assert.deepEqual(checkOf(s, TWICE).heard, ids.heard, 'and by what the one settled as no rule was read (F45)');
		// Known limit, as for `notMine`: an older release's correction carries `seen` through (it does
		// not know the field), so the corrected record keeps the old text's sessions until edited here.
		assert.equal(byId.get(ids.plain).content, 'Run the full test suite before a PR.');
		await runDream(s, { model: { provider: 'fake', id: 'model' } }, AbortSignal.timeout(10_000), { policy: { ...DEFAULT_DREAM_POLICY, habits: true }, manual: true,
			complete: async (_ctx, system, input) => ({ model: 'fake/model', text: system === ENTRY_PROMPT ? passEntries(input) : JSON.stringify({ operations: [], patterns: [], single: [] }) }) });
		assert.deepEqual(s.readMemories().filter((m) => m.profile?.basis === 'explicit' && m.status !== 'forgotten').map((m) => m.content).sort(),
			[...Object.values(RULES), 'Run the full test suite before a PR.', 'Squash fixups into their commits before merging.'].sort(),
			'and the other one comes in here, with what the person put right under the old release (K87); the settled one is not asked about again');
		assert.equal(s.readMemories().find((m) => m.id === ids.habit).status, 'forgotten', 'the habit forgotten there is not written again');
		assert.equal(s.erase().scrubbed, true);
		s.addHostCounts({ counts: { onDigestTimeout: { n: 2, last: Date.now() } }, dropped: { reserved: ['cookie'], present: [], tooLong: [] } });
	} finally { s.close(); }

	// Erased here, the old release finds an empty store it can work on, and the time of the erase survives it.
	const emptied = new OldStore(stateDir);
	try {
		assert.deepEqual([emptied.readMemories(), emptied.history(), emptied.dreamState().watermark], [[], [], 0]);
		assert.match(emptied.status(), /^0 memories; no sources; SQLite ok/u);
		emptied.capture(said('s10', 0, 'Run the check before a PR (s1).'));
		assert.equal(emptied.readMemories().length, 1, `${OLD} learns into it, also what was once forgotten`);
	} finally { emptied.close(); }
	s = new MemoryStore(stateDir, { legacyImport: false });
	try {
		assert.equal(s.readMemories().length, 1);
		assert.equal(s.eraseMark()?.scrubbed, true, 'the time of the erase is still there');
		const { counts, droppedHeaders } = s.health().host;
		assert.deepEqual([counts.onDigestTimeout?.n, droppedHeaders.reserved], [2, ['cookie']], "and so is what went wrong with the host's callbacks");
	} finally { s.close(); }
	console.log(`PASS: a store with seen, habit, profile, notMine, quotes, turns, the times of a conversation, resident_shown, dream_habits, disowned_sessions, profile_state and profile events survives ${OLD} reading and editing it, and opens there once erased.`);
} finally {
	rmSync(dir, { recursive: true, force: true });
}
