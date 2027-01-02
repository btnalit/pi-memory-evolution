import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { MemoryStore, type DurableMemory } from './memory-store.ts';
import { DEFAULT_DREAM_POLICY } from './dream-policy.ts';
import { runDream } from './dream.ts';
import { ENTRY_PROMPT } from './entry.ts';
import { emptyHabitState, HABIT_PROMPT, parseHabitState } from './patterns.ts';
import { member } from './profile.ts';
import { takenBack } from './resident.ts';
import { openDatabase } from './sqlite.ts';
import { EvolutionError } from './recovery.ts';

// F43: every statement of the person's own is asked about for itself, whatever the habit call makes of it, and two answers
// that agree settle it. Records filed from the person's messages and from summaries, a fake habit call and a fake check.
const HABITS = { ...DEFAULT_DREAM_POLICY, habits: true };
const host = { model: { provider: 'fake', id: 'model' } } as unknown as ExtensionContext;
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
interface Candidate { id: string; statement: string; records: { id: string; text: string; message?: string }[] }
interface Shown { entries: { id: string; statement: string }[]; candidates: Candidate[] }
interface Sent { habits?: { id: string; statement: string }[]; records: { id: string; content: string }[] }
interface Found { statement: string; cites: string[]; category?: string; lasting?: boolean; same?: string | null }
type Answer = { statement?: string; says?: string | null; same?: string | null; instance?: string | null };
/** `habits`: what the habit call answers. `check`: what the entry check says of a candidate in its nth call, from 1; undefined
 * leaves it out. `calls`: what each of those was shown. */
interface Model { habits: (sent: Sent) => { patterns: Found[]; single?: string[] }; check: (c: Candidate, call: number, all: Shown) => Answer | undefined; calls: Shown[]; read: Sent[] }
const NOTHING: Model['habits'] = () => ({ patterns: [] });
const model = (check: Model['check'], habits = NOTHING): Model => ({ habits, check, calls: [], read: [] });
const whole = (c: Candidate): Answer => ({ says: c.records.find((r) => r.message)?.message ?? null });
const none: Answer = { says: null };
/** The statements a call was shown, in its order. */
const lines = (m: Model) => m.calls.map((c) => c.candidates.map((x) => x.statement));

async function dream(s: MemoryStore, m: Model) {
	const complete = async (_ctx: unknown, system: string, input: string) => {
		const text = (value: unknown) => ({ model: 'fake/model', text: JSON.stringify(value) });
		if (system === HABIT_PROMPT) {
			const sent = JSON.parse(input) as Sent, answer = m.habits(sent);
			m.read.push(sent);
			return text({ single: [], ...answer, patterns: answer.patterns.map((p) => ({ same: null, assistantSaid: [], replaces: null, category: 'process', ...p })) });
		}
		if (system !== ENTRY_PROMPT) return text({ operations: [] });
		const all = JSON.parse(input) as Shown, call = m.calls.push(all);
		return text({ candidates: all.candidates.flatMap((c) => { const a = m.check(c, call, all); return a ? [{ id: c.id, statement: c.statement, states: c.records.map((r) => r.id), part: [], same: null, instance: null, replaces: [], says: null, ...a }] : []; }) });
	};
	return runDream(s, host, AbortSignal.timeout(20_000), { policy: HABITS, manual: true, complete: complete as never });
}
/** A message the person typed, learned into a record of their own words. */
function stated(s: MemoryStore, session: string, daysAgo: number, message: string, content = message, scope = '/p'): DurableMemory {
	const id = `user:${session}:${daysAgo}`;
	s.capture({ id, scope, kind: 'user', content: message, createdAt: ago(daysAgo) });
	s.finishEvolution(s.beginEvolution(id)!, [{ kind: 'preference', content }], 'model');
	return s.readMemories().find((m) => m.sourceEntryId === id)!;
}
const said = (s: MemoryStore, session: string, daysAgo: number, line: string) =>
	s.capture({ id: `compact:${session}:${daysAgo}`, scope: '/p', kind: 'summary', content: `## Constraints & Preferences\n- ${line}`, createdAt: ago(daysAgo) });
/** Days of work long before, so that the first run settles a version. */
const work = (s: MemoryStore, from = 96, n = 7) => { for (let d = from; d > from - n; d--) s.capture({ id: `user:w${d}:x`, scope: '/p', kind: 'user', content: 'go on', createdAt: ago(d) }); };
const using = (fn: (s: MemoryStore, dir: string) => Promise<void>) => async () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-stated-')), s = new MemoryStore(dir);
	try { await fn(s, dir); } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
};
const profile = (s: MemoryStore) => s.readMemories().filter(member).map((m) => [m.content, m.profile!.basis]).sort();
const patterns = (s: MemoryStore) => parseHabitState(s.habitState())!.patterns;
const waiting = (s: MemoryStore) => patterns(s).filter((p) => p.own).map((p) => { const { at: _at, ...asks } = p.check?.asks ?? {}; return p.check?.asks && asks; });
/** The calls of the hour are free again. */
const hourLater = (dir: string) => { const db = openDatabase(join(dir, 'memory.sqlite')); try { db.prepare('DELETE FROM model_calls').run(); } finally { db.close(); } };

const RULE = 'Always run the full check before a commit';
/** Any group of the habit call's, over the records that match. */
const group = (statement: string, match: RegExp, more: Partial<Found> = {}): Model['habits'] => (sent) => {
	const cites = sent.records.filter((r) => match.test(r.content)).map((r) => r.id);
	return { patterns: cites.length ? [{ statement, cites, same: sent.habits?.find((h) => h.statement === statement)?.id ?? null, ...more }] : [] };
};

test('what the habit call makes of a statement changes nothing: left out, a one-off, under another line or in no category, it comes in, as the record is worded', async () => {
	// The record in one language, the message in another, and the check words the line as the message does.
	const record = 'Vault envelopes always go into the blue drawer', message = '以后信封一律放进蓝色抽屉。', reworded = '信封一律放进蓝色抽屉';
	const shapes: [string, Model['habits']][] = [
		['left out', NOTHING],
		['a one-off', (sent) => ({ patterns: [], single: sent.records.map((r) => r.id) })],
		['a one-off by another name', group('Put the envelope into the blue drawer', /envelope/u, { lasting: false })],
		['under another line', group('Keep envelopes and spare keys out of sight', /envelope|spare key/u)],
		['in no category', group(record, /envelope/u, { category: 'other', lasting: true })],
	];
	for (const [what, habits] of shapes) await using(async (s) => {
		work(s);
		stated(s, 'u1', 5, message, record);
		said(s, 'b1', 4, 'The spare keys are kept out of sight.');
		const m = model((c) => c.records.some((r) => r.message) ? { statement: reworded, says: message } : none, habits);
		const report = await dream(s, m);
		assert.deepEqual(profile(s), [[record, 'explicit']], what);
		assert.deepEqual([m.calls.length, report.failures], [2, []], what);
		await dream(s, m);
		assert.equal(m.calls.length, 2, `${what}: settled`);
	})();
});

test('two answers that agree settle it, at most three calls a run; an answer that cannot be used is no vote', async () => {
	const answers = { yes: whole, no: () => none, off: () => ({ says: 'words that are nowhere in it' }), left: () => undefined } as const;
	type Kind = keyof typeof answers;
	const cases: [Kind[], boolean, object | undefined][] = [
		[['yes', 'yes'], true, undefined],
		[['no', 'no'], false, undefined],
		[['yes', 'no', 'yes'], true, undefined],
		[['no', 'yes', 'no'], false, undefined],
		[['yes', 'off', 'yes'], true, undefined],
		[['off', 'yes', 'yes'], true, undefined],
		[['yes', 'left', 'yes'], true, undefined],
		[['left', 'no', 'no'], false, undefined],
		// One of each, and one that is no vote: the next run has the next say.
		[['yes', 'left', 'no'], false, { votes: [1, 1] }],
		[['off', 'left', 'off'], false, { fails: 3, down: ['u1'] }],
	];
	for (const [kinds, comesIn, left] of cases) await using(async (s, dir) => {
		work(s);
		const rule = stated(s, 'u1', 5, RULE), what = kinds.join(' ');
		const m = model((c, call) => answers[kinds[call - 1]!](c));
		await dream(s, m);
		assert.deepEqual([m.calls.length, profile(s)], [kinds.length, comesIn ? [[RULE, 'explicit']] : []], what);
		assert.deepEqual(waiting(s), [left], what);
		if (!comesIn && !left) assert.deepEqual(patterns(s).map((p) => [p.statement, p.check]), [[RULE, { heard: [rule.id] }]], `${what}: only that it was read`);
		if (left && 'votes' in left) return;
		// Settled or set down: not asked about again, though their work goes on.
		hourLater(dir);
		work(s, 3, 2);
		m.check = () => assert.fail(`${what}: asked again`);
		await dream(s, m);
		assert.equal(profile(s).length, comesIn ? 1 : 0, what);
	})();
});

test('a call that brings no answer ends the run; what was answered before counts in the next one', using(async (s, dir) => {
	work(s);
	stated(s, 'u1', 5, RULE);
	const m = model((c, call) => { if (call === 2) throw new EvolutionError('timeout'); return whole(c); });
	await dream(s, m);
	assert.deepEqual([m.calls.length, waiting(s), profile(s)], [2, [{ fails: 1, votes: [1, 0] }], []]);
	hourLater(dir);
	await dream(s, m);
	assert.deepEqual([m.calls.length, profile(s)], [3, [[RULE, 'explicit']]], 'one more answer');
}));

test('only what is not settled is asked about again, the other way round', using(async (s) => {
	work(s);
	const all = ['Always run the linter first', 'Always write the tests first', 'Always keep the changelog current'];
	for (const [i, line] of all.entries()) stated(s, `u${i}`, 9 - i, line);
	const m = model((c, call) => c.statement === all[1] && call === 2 ? none : whole(c));
	await dream(s, m);
	assert.deepEqual(lines(m), [all, [...all].reverse(), [all[1]]]);
	assert.deepEqual(profile(s), all.map((line) => [line, 'explicit']).sort());
}));

test('an inferred habit said to be the same as a statement that is not settled waits for it, and both are one line', using(async (s) => {
	work(s);
	for (const [i, day] of [40, 30, 20].entries()) said(s, `s${i}`, day, `The full check runs before a commit goes out (${i}).`);
	stated(s, 'u1', 5, RULE);
	const m = model((c, _call, all) => c.statement === RULE ? whole(c) : { same: all.candidates.find((x) => x.statement === RULE)?.id ?? all.entries.find((e) => e.statement === RULE)?.id ?? null }, group('Run the whole check before committing', /goes out/u));
	await dream(s, m);
	assert.deepEqual(lines(m), [[RULE, 'Run the whole check before committing'], [RULE, 'Run the whole check before committing']]);
	assert.deepEqual(profile(s), [[RULE, 'explicit']]);
	assert.equal(s.readMemories().find(member)!.habit!.sessions, 4, 'with the sessions of both');
	assert.equal(patterns(s).length, 1);
}));

test('two statements that say the same are one line, whichever is asked about first', async () => {
	const other = 'Never commit without the full check';
	for (const [first, second] of [[RULE, other], [other, RULE]] as const) await using(async (s) => {
		work(s);
		stated(s, 'u1', 6, first); stated(s, 'u2', 5, second);
		const m = model((c, _call, all) => ({ ...whole(c), same: c === all.candidates[0] ? null : all.candidates[0]!.id }));
		await dream(s, m);
		assert.deepEqual(lines(m), [[first, second], [second, first]]);
		assert.deepEqual([profile(s), patterns(s).length], [[[second, 'explicit']], 1]);
		assert.equal(s.readMemories().find(member)!.habit!.cites.length, 2, 'resting on both');
		await dream(s, m);
		assert.deepEqual([m.calls.length, profile(s).length], [2, 1], 'settled, and no second line made of the other');
	})();
});

test('a rule laid down in two projects is one line for everywhere when one run reads both, in the same words or in others; read in two runs, or called no rule or one use in one of them, each keeps its place', async () => {
	const other = 'Never commit without the full check', here = (c: Candidate) => c.records.some((r) => r.message?.startsWith('Here'));
	for (const second of [RULE, other]) for (const [how, lines] of [['one run', [['global', 2]]], ['two runs', [['/p', 1], ['/q', 1]]], ['no rule there', [['/p', 1]]], ['one use', [['/p', 1], ['/q', 1]]]] as const) await using(async (s) => {
		work(s);
		s.capture({ id: 'user:q:x', scope: '/q', kind: 'user', content: 'go on', createdAt: ago(97) });
		const m = model((c, _call, all) => {
			const ref = (c === all.candidates[0] ? all.entries[0] : all.candidates[0]!)?.id ?? null;
			return { ...(here(c) && how === 'no rule there' ? none : whole(c)), ...(how === 'one use' ? { instance: ref } : { same: ref }) };
		});
		stated(s, 'u1', 6, RULE);
		if (how === 'two runs') await dream(s, m);
		stated(s, 'u2', 5, `Here too: ${second}`, second, '/q');
		await dream(s, m);
		assert.deepEqual(s.readMemories().filter(member).map((x) => [x.profile!.applies, x.habit!.cites.length]).sort(), lines, `${how}: ${second}`);
	})();
});

test('what the person takes back while a call is out neither comes in nor stays in the list, and no further call is sent; the answers about the rest are kept', async () => {
	const acts: [string, (s: MemoryStore, id: string) => void][] = [
		['forgotten', (s, id) => { s.act(id, 'forget'); }],
		['corrected', (s, id) => { s.act(id, 'correct', 'The spare key hangs beside the door'); }],
		['not theirs', (s, id) => { s.notMine([id]); }],
	];
	const drawer = 'From now on the vault envelope always goes into the blue drawer';
	for (const [what, act] of acts) for (const at of [1, 2, 3]) for (const reworded of [false, true]) await using(async (s, dir) => {
		work(s);
		const { id } = stated(s, 'u1', 5, drawer);
		stated(s, 'u2', 4, RULE);
		const name = `${what} during call ${at}${reworded ? ', reworded' : ''}`, m = model((c, call) => {
			if (call === at && s.memory(id)!.content === drawer && !s.memory(id)!.notMine && s.memory(id)!.status !== 'forgotten') act(s, id);
			return call === 2 ? none : { ...whole(c), ...(reworded && c.statement === drawer ? { statement: 'The vault envelope always goes into the blue drawer' } : {}) };
		});
		await dream(s, m);
		assert.equal(m.calls.length, at, name);
		assert.equal(s.dreamState().cut, what === 'not theirs' && at === 3 ? undefined : 1, `${name}: what still waits is asked about an hour later`);
		assert.ok(!profile(s).some(([line]) => /drawer/u.test(line!)), name);
		assert.doesNotMatch(JSON.stringify(s.habitState()), /blue drawer/u, name);
		// The other one has its answers so far; that call's own is not used once a message it quotes holds what was turned down.
		const votes = [[], [1, 0], [1, 1], [2, 1]][what === 'not theirs' ? at : at - 1]!, other = patterns(s).find((p) => p.statement === RULE)!;
		if (votes[0] === 2) assert.deepEqual(profile(s), [[RULE, 'explicit']], name);
		else assert.deepEqual([profile(s), other.check?.asks?.votes ?? []], [[], votes], name);
		hourLater(dir);
		m.check = (c) => { assert.doesNotMatch(JSON.stringify(c), /blue drawer/u, name); return whole(c); };
		await dream(s, m);
		assert.deepEqual(profile(s).filter(([line]) => !/spare key/u.test(line!)), [[RULE, 'explicit']], name);
	})();
});

test('nor does it come in when another process takes it back between the last look and the writing', async () => {
	for (const type of ['forget', 'correct'] as const) await using(async (s, dir) => {
		work(s);
		const { id } = stated(s, 'u1', 5, RULE), m = model(whole), write = s.applyProfileChange.bind(s);
		s.applyProfileChange = (...args) => {
			const other = new MemoryStore(dir);
			try { other.act(id, type, type === 'correct' ? 'The spare key hangs beside the door' : undefined); } finally { other.close(); }
			return write(...args);
		};
		const report = await dream(s, m);
		assert.deepEqual([profile(s), report.failures], [[], ['profile: change not written, records changed meanwhile']], type);
		s.applyProfileChange = write;
		hourLater(dir);
		await dream(s, m);
		assert.deepEqual(profile(s), type === 'correct' ? [['The spare key hangs beside the door', 'explicit']] : [], type);
		assert.doesNotMatch(JSON.stringify(s.habitState()), /full check/u, type);
	})();
});

test('a statement corrected between two runs is asked about as it stands, in the next run', using(async (s, dir) => {
	work(s);
	const quick = 'Always run the quick check before a commit', { id } = stated(s, 'u1', 0, RULE), m = model(() => none);
	await dream(s, m);
	assert.deepEqual(patterns(s).map((p) => p.statement), [RULE]);
	s.act(id, 'correct', quick);
	m.check = whole;
	hourLater(dir);
	await dream(s, m);
	assert.deepEqual([patterns(s).map((p) => p.statement), m.calls.slice(2).map((c) => c.candidates[0]!.records.map((r) => r.message)), profile(s)], [[quick], [[quick], [quick]], [[quick, 'explicit']]]);
	assert.doesNotMatch(JSON.stringify(s.habitState()), /full check/u);
	s.capture({ id: 'compact:u5:0', scope: '/p', kind: 'summary', content: `## Constraints & Preferences\n- ${quick}`, createdAt: ago(0) });
	hourLater(dir);
	await dream(s, m);
	assert.deepEqual([m.calls.length, profile(s)], [4, [[quick, 'explicit']]], 'settled, whoever says it after');
}));

// K87: to put a rule right is to say it. Nobody has to say it again for the profile to follow.
const QUICK = 'Always run the quick check before a commit', SLOW = 'Always run the slow check before a commit';
const back = (s: MemoryStore, match: RegExp) => { const all = s.readMemories(); return all.filter((m) => member(m) && match.test(m.content)).map((m) => takenBack(m, (id) => all.find((x) => x.id === id), s.notOwnSessions(), s.disownedSessions())); };
test('what the person puts right is in the profile after the next run, as the line or as its record; it goes at once when they take that back, and the old one is there again', async () => {
	for (const on of ['the line', 'its record']) await using(async (s, dir) => {
		work(s);
		stated(s, 'u1', 1, RULE);
		const m = model(whole), run = async () => { hourLater(dir); assert.deepEqual((await dream(s, m)).failures, [], on); return profile(s).map(([line]) => line); };
		const of = (text: string) => s.readMemories().find((x) => x.content === text && ['provisional', 'confirmed'].includes(x.status) && (on === 'the line') === !!x.profile)!.id;
		assert.deepEqual(await run(), [RULE]);
		const event = s.act(of(RULE), 'correct', QUICK);
		assert.deepEqual([await run(), back(s, /quick/u)], [[QUICK], [false]], on);
		const calls = m.calls.length;
		assert.deepEqual([await run(), m.calls.length], [[QUICK], calls], `${on}: settled`);
		// The list of patterns is lost: the line says itself what it was made of.
		s.setHabitState(emptyHabitState());
		assert.deepEqual(await run(), [QUICK], `${on}: the list lost`);
		s.undo(event);
		assert.deepEqual(back(s, /quick/u), [true], `${on}: at once`);
		assert.deepEqual(await run(), [RULE], `${on}: taken back`);
		// Put right twice, then back to what they had turned down before.
		s.act(of(RULE), 'correct', QUICK);
		assert.deepEqual(await run(), [QUICK], on);
		s.act(of(QUICK), 'correct', SLOW);
		assert.deepEqual(await run(), [SLOW], on);
		s.act(of(SLOW), 'correct', QUICK);
		assert.deepEqual(await run(), [QUICK], `${on}: as if they had said it again`);
		s.act(of(QUICK), 'forget');
		assert.deepEqual(await run(), [], `${on}: forgotten`);
	})();
});

test('a correction is checked as any statement is: one that lays down no rule stays out and is asked about once; a record only summaries told of counts too, one of a session that is not theirs does not', async () => {
	await using(async (s, dir) => {
		work(s);
		const { id } = stated(s, 'u1', 1, RULE), m = model(whole);
		await dream(s, m);
		s.act(id, 'correct', 'Run the quick check this once');
		m.check = () => none;
		hourLater(dir);
		await dream(s, m);
		const calls = m.calls.length;
		hourLater(dir);
		await dream(s, m);
		assert.deepEqual([profile(s), m.calls.length], [[], calls]);
	})();
	for (const theirs of [true, false]) await using(async (s) => {
		work(s);
		said(s, 'b1', 1, RULE);
		s.act(s.readMemories().find((x) => x.content === RULE)!.id, 'correct', QUICK);
		if (!theirs) s.disownSessions(['b1']);
		await dream(s, model(whole));
		assert.deepEqual(profile(s), theirs ? [[QUICK, 'explicit']] : []);
	})();
});

test('a line that says the same already rests on the correction too', using(async (s, dir) => {
	work(s);
	stated(s, 'u1', 2, QUICK);
	const other = stated(s, 'u2', 1, 'Always start the full check by hand'), m = model(whole), brief = 'No commit without the quick check';
	await dream(s, m);
	s.act(other.id, 'correct', brief);
	m.check = (c, _call, all) => ({ ...whole(c), same: c.statement === brief ? all.entries.find((e) => e.statement === QUICK)!.id : null });
	hourLater(dir);
	await dream(s, m);
	assert.deepEqual(profile(s), [[QUICK, 'explicit']]);
	s.disownSessions(['u1']);
	hourLater(dir);
	await dream(s, m);
	assert.deepEqual(profile(s), [[QUICK, 'explicit']], 'what they typed over the other says it');
	s.act(other.id, 'forget');
	hourLater(dir);
	await dream(s, m);
	assert.deepEqual(profile(s), []);
}));

test('a statement with no message to show does not hold up one that failed once, nor count as waiting', using(async (s, dir) => {
	work(s);
	// Two rules in one clause, one of them forgotten: the message is not quoted any more, so the other cannot be shown.
	s.capture({ id: 'user:u1:6', scope: '/p', kind: 'user', content: 'Always sign mail with Sam and keep the envelope in the blue drawer.', createdAt: ago(6) });
	s.finishEvolution(s.beginEvolution('user:u1:6')!, [{ kind: 'preference', content: 'Mail is always signed with Sam' }, { kind: 'preference', content: 'The envelope always stays in the blue drawer' }], 'model');
	s.act(s.readMemories().find((m) => /envelope/u.test(m.content))!.id, 'forget');
	stated(s, 'u2', 4, RULE);
	const m = model((c, call) => { if (call === 1) return undefined; if (call === 2) throw new EvolutionError('timeout'); return whole(c); });
	await dream(s, m);
	assert.deepEqual(patterns(s).map((p) => [p.statement, p.check?.asks]), [['Mail is always signed with Sam', undefined], [RULE, { fails: 2 }]]);
	hourLater(dir);
	await dream(s, m);
	assert.deepEqual([lines(m), profile(s)], [Array(4).fill([RULE]), [[RULE, 'explicit']]]);
	assert.equal(patterns(s).find((p) => /Sam/u.test(p.statement))!.check, undefined, 'nothing noted');
	// Said again, in a message that can be shown.
	hourLater(dir);
	stated(s, 'u3', 0, 'As always: sign every mail with Sam.', 'Every mail is signed with Sam');
	await dream(s, m);
	assert.deepEqual(profile(s).map(([line]) => line), [RULE, 'Every mail is signed with Sam']);
}));

test('a habit of three sessions said to be the same as, or one use of, a statement that is no rule comes in by its count', async () => {
	for (const ref of ['same', 'instance'] as const) await using(async (s) => {
		work(s);
		for (const [i, day] of [40, 30, 20].entries()) said(s, `s${i}`, day, `The full check runs before a commit goes out (${i}).`);
		const once = 'Run the full check before this commit', habit = 'Run the whole check before committing';
		stated(s, 'u1', 5, once);
		const m = model((c, _call, all) => c.statement === once ? none : { [ref]: all.candidates.find((x) => x.statement === once)?.id ?? null }, group(habit, /goes out/u));
		await dream(s, m);
		assert.deepEqual([m.calls.length, profile(s)], [2, [[habit, 'inferred']]], ref);
	})();
});

test('a statement that is no rule, but says again what a line in the profile says, is said of that line', using(async (s, dir) => {
	work(s);
	stated(s, 'u1', 9, RULE);
	const m = model(whole);
	await dream(s, m);
	stated(s, 'u2', 2, 'Run the full check before this commit too');
	hourLater(dir);
	m.check = (_c, _call, all) => ({ says: null, same: all.entries[0]!.id });
	await dream(s, m);
	assert.deepEqual([profile(s), patterns(s).length], [[[RULE, 'explicit']], 1]);
	assert.equal(patterns(s)[0]!.cites.length, 2);
}));

test('a line forgotten before this release does not come back through an older statement no pattern rested on; said again, it does', async () => {
	for (const forgotten of [true, false]) await using(async (s, dir) => {
		work(s);
		stated(s, 'u0', 60, 'From now on every vault envelope goes into the blue Harbor drawer.', 'Every vault envelope goes into the blue Harbor drawer');
		for (const [i, day] of [40, 30, 20].entries()) said(s, `s${i}`, day, `Vault envelopes are kept in the blue Harbor drawer (${i}).`);
		const line = 'Keep the vault envelopes in the blue Harbor drawer', m = model(() => none, group(line, /are kept/u));
		await dream(s, m);
		assert.deepEqual(profile(s), [[line, 'inferred']], 'fixture');
		// As an older release left it: it had no patterns but those the habit call found.
		const state = parseHabitState(s.habitState())!;
		s.setHabitState({ ...state, patterns: state.patterns.filter((p) => !p.own) });
		if (forgotten) s.act(s.readMemories().find(member)!.id, 'forget');
		m.check = whole;
		for (let run = 0; run < 2; run++) { hourLater(dir); await dream(s, m); }
		assert.equal(profile(s).some(([, basis]) => basis === 'explicit'), !forgotten, forgotten ? 'they had said it before they turned it down' : 'control: nothing turned down');
		if (!forgotten) return;
		assert.deepEqual(profile(s), []);
		await new Promise((resolve) => setTimeout(resolve, 5));
		stated(s, 'u9', 0, 'I was wrong: from now on, put each vault envelope into the blue Harbor drawer.', 'Each vault envelope is put into the blue Harbor drawer');
		hourLater(dir);
		await dream(s, m);
		assert.deepEqual(profile(s), [['Each vault envelope is put into the blue Harbor drawer', 'explicit']]);
	})();
});

test('worded by the check as the line that was forgotten, a statement made since comes in as it was recorded, and is settled', using(async (s, dir) => {
	work(s);
	const line = 'Every vault envelope always goes into the blue Harbor drawer';
	stated(s, 'u1', 5, 'From now on, vault envelopes always go into the blue Harbor drawer.', line);
	const m = model(whole);
	await dream(s, m);
	s.act(s.readMemories().find(member)!.id, 'forget');
	await new Promise((resolve) => setTimeout(resolve, 5));
	const again = 'Every vault envelope goes into the blue Harbor drawer';
	stated(s, 'u2', 0, 'I was wrong. From now on, put every vault envelope into the blue Harbor drawer.', again);
	m.check = (c) => ({ ...whole(c), statement: line });
	for (let run = 0; run < 2; run++) { hourLater(dir); await dream(s, m); }
	assert.deepEqual([profile(s), m.calls.length], [[[again, 'explicit']], 4], 'two answers each, and none after');
}));

test('a line the person corrected and then forgot does not come back on what they typed before that, when a summary says it again', using(async (s, dir) => {
	work(s);
	const typed = 'Always keep the vault envelope in the blue drawer', line = 'The vault envelope is always kept in the blue drawer';
	s.act(stated(s, 'u1', 40, 'Always keep the vault envelope in the red drawer').id, 'correct', typed);
	const later = (session: string, days: number, content: string) => s.capture({ id: `compact:${session}:1`, scope: '/p', kind: 'summary', content: `## Constraints & Preferences\n- ${content}`, createdAt: ago(-days) });
	later('n1', 1, typed);
	const m = model((c) => ({ ...whole(c), statement: line }));
	await dream(s, m);
	assert.deepEqual(profile(s), [[line, 'explicit']], 'fixture: worded otherwise than their record, which stands when the line is forgotten');
	s.act(s.readMemories().find(member)!.id, 'forget');
	const asked = m.calls.length;
	for (let i = 2; i < 5; i++) { later(`n${i}`, i, typed); hourLater(dir); await dream(s, m); }
	assert.deepEqual([profile(s), m.calls.length], [[], asked]);
}));

/** The person goes over from npm to pnpm; both records stand, as learning did not take the one for the other's successor. */
const NPM = 'Always install packages with npm in this project', PNPM = 'From now on install packages with pnpm, never with npm';
/** The check names the older rule in either place it may be shown in. */
const change: Model['check'] = (c, _call, all) => ({ ...whole(c), ...(c.statement === PNPM ? { replaces: [...all.entries, ...all.candidates].filter((e) => /with npm in/u.test(e.statement)).map((e) => e.id) } : {}) });

test('a habit found beside a statement of theirs neither takes its place, words of theirs in it or not, nor loses its own by the check naming the other', async () => {
	const habit = 'Lock files are updated with yarn', yarn = 'From now on update the lock files with yarn';
	for (const by of [NPM, habit]) await using(async (s) => {
		work(s);
		for (const [i, day] of [40, 30, 20].entries()) said(s, `s${i}`, day, `The lock file is updated with yarn (${i}).`);
		stated(s, 'u1', 5, NPM); stated(s, 'u2', 4, yarn);
		await dream(s, model((c, _call, all) => ({ ...whole(c), ...(c.statement === by ? { replaces: all.candidates.filter((x) => x !== c && x.statement !== yarn).map((x) => x.id) } : {}) }), group(habit, /yarn/u)));
		assert.deepEqual(profile(s), [[NPM, 'explicit'], [yarn, 'explicit'], [habit, 'inferred']].sort());
	})();
});

test('what one person of a host turned down stops no candidate of another\'s', using(async (s, dir) => {
	const say = (scope: string, session: string, content: string) => {
		const id = `user:${session}:1`;
		s.capture({ id, scope, kind: 'user', content, createdAt: ago(5) });
		s.finishEvolution(s.beginEvolution(id)!, [{ kind: 'preference', content }], 'model');
	};
	const m = model(whole), theirs = 'Always run the full check before each commit';
	say('anna', 'a1', RULE); say('anna', 'a2', theirs); say('ben', 'b1', theirs);
	m.check = (c, _call, all) => c.records.some((r) => r.message === RULE) ? whole(c) : undefined;
	const lines = () => s.readMemories().filter(member).map((x) => [x.scope, x.content]);
	await dream(s, m);
	assert.deepEqual(lines(), [['anna', RULE]], 'fixture');
	s.act(s.readMemories().find(member)!.id, 'forget');
	m.check = whole;
	for (let run = 0; run < 3; run++) { hourLater(dir); await dream(s, m); }
	assert.deepEqual(lines(), [['ben', theirs]]);
}));

test('what a line rested on when another took its place does not bring it back, what it was joined by since included; laid down anew, it comes in', using(async (s, dir) => {
	work(s);
	stated(s, 'u1', 40, NPM);
	const m = model(change), next = async () => { hourLater(dir); await dream(s, m); };
	await dream(s, m);
	stated(s, 'u2', 30, 'Packages here always get installed with npm in every folder');
	m.check = (c, _call, all) => ({ ...whole(c), same: all.entries[0]!.id });
	await next();
	assert.deepEqual([profile(s), s.readMemories().find(member)!.habit!.cites.length], [[[NPM, 'explicit']], 1], 'fixture: joined, and not counted before a version');
	stated(s, 'u3', 20, PNPM);
	m.check = change;
	await next();
	assert.deepEqual(profile(s), [[PNPM, 'explicit']]);
	const asked = m.calls.length;
	for (let run = 0; run < 2; run++) await next();
	assert.deepEqual([profile(s), m.calls.length], [[[PNPM, 'explicit']], asked]);
	const back = 'I changed my mind. Always install packages with npm in this repository again.';
	stated(s, 'u4', 1, back);
	m.check = (c, _call, all) => ({ ...whole(c), replaces: [all.entries[0]!.id] });
	for (let run = 0; run < 2; run++) await next();
	assert.deepEqual(profile(s), [[back, 'explicit']]);
}));

test('of two statements read together the later takes the place of the earlier, when the check says so, whichever is asked about first and settled or not; not the earlier, nor one laid down with it, nor where the other does not hold', async () => {
	const messages = (m: Model) => m.calls[0]!.candidates.map((c) => c.statement);
	for (const first of [NPM, PNPM]) for (const [what, check, lines] of [
		['both are rules', change, [PNPM]],
		['the older is not settled', (c, call, all) => c.statement === NPM && call === 2 ? none : change(c, call, all), [PNPM]],
		['the older is settled a call before', (c, call, all) => c.statement === PNPM && call === 2 ? none : change(c, call, all), [PNPM]],
		['the newer is no rule after all', (c, call, all) => c.statement === PNPM && call > 1 ? none : change(c, call, all), [NPM]],
		['the newer is no rule, though said to replace', (c, call, all) => ({ ...change(c, call, all), ...(c.statement === PNPM ? none : {}) }), [NPM]],
		['the older is said to replace the newer', (c, call, all) => ({ ...whole(c), ...(c.statement === NPM ? { replaces: all.candidates.filter((x) => x !== c).map((x) => x.id) } : {}) }), [NPM, PNPM]],
		['both were laid down at once', change, [NPM, PNPM]],
		['nothing is said of it', whole, [NPM, PNPM]],
	] as [string, Model['check'], string[]][]) await using(async (s, dir) => {
		work(s);
		// On one day, minutes apart; filed in either order.
		const at = Date.now() - 5 * 86_400_000, say = (content: string) => {
			const id = `user:${content === NPM ? 'u1' : 'u2'}:1`;
			s.capture({ id, scope: '/p', kind: 'user', content, createdAt: new Date(at + (content === NPM || what === 'both were laid down at once' ? 0 : 60_000)).toISOString() });
			s.finishEvolution(s.beginEvolution(id)!, [{ kind: 'preference', content }], 'model');
		};
		for (const content of [first, first === NPM ? PNPM : NPM]) say(content);
		const m = model(check);
		await dream(s, m);
		assert.equal(messages(m).length, 2, 'fixture: asked about together');
		assert.deepEqual(profile(s).map(([content]) => content), lines, what);
		const asked = m.calls.length;
		hourLater(dir);
		await dream(s, m);
		assert.deepEqual([profile(s).map(([content]) => content), m.calls.length], [lines, asked], `${what}, and it stays so`);
	})();
	await using(async (s) => {
		work(s);
		s.capture({ id: 'user:q:x', scope: '/q', kind: 'user', content: 'go on', createdAt: ago(97) });
		stated(s, 'u1', 6, NPM); stated(s, 'u2', 5, PNPM, PNPM, '/q');
		await dream(s, model(change));
		assert.deepEqual(profile(s).map(([content]) => content), [NPM, PNPM], 'in two projects both hold');
	})();
});

test('one answer that names another statement by mistake ends nothing: it takes both that settle the newer, a no or the end of a run between them or not', async () => {
	const other = 'From now on every branch is named after its ticket';
	// What each call says of the newer and of the older: `+` a rule, `>` a rule that takes the older's place, `-` none; `|` ends
	// the run, as the person marks something else not theirs while the call before it is out.
	for (const [newer, older, lines] of [
		['>+', '++', [RULE, other]], ['+>', '++', [RULE, other]], ['>>', '++', [other]],
		['>-+', '+-+', [RULE, other]], ['+->', '+-+', [RULE, other]], ['->+', '+-+', [RULE, other]], ['>->', '+-+', [other]], ['->>', '+-+', [other]],
		['>|+', '+|+', [RULE, other]], ['+|>', '+|+', [RULE, other]], ['>|>', '+|+', [other]], ['>-|>', '+-|+', [other]],
		// The older is a line of the profile by the last call, and of a line one answer does.
		['+->', '++', [other]],
	] as [string, string, string[]][]) await using(async (s, dir) => {
		work(s);
		stated(s, 'u1', 6, RULE); stated(s, 'u2', 5, other);
		const spare = stated(s, 'u3', 4, 'The spare keys are in the drawer'), said = [older, newer].map((x) => x.replace('|', ''));
		const m = model((c, call, all) => {
			if (c.statement === spare.content) return none;
			if (call === newer.indexOf('|') && !s.memory(spare.id)!.notMine) s.notMine([spare.id]);
			const answer = said[c.statement === RULE ? 0 : 1]![call - 1];
			return answer === '-' ? none : { ...whole(c), replaces: answer === '>' ? [...all.entries, ...all.candidates].filter((x) => x.statement === RULE).map((x) => x.id) : [] };
		});
		await dream(s, m);
		assert.equal(m.calls.length, newer.includes('|') ? newer.indexOf('|') : newer.length, 'fixture');
		for (let run = 0; run < 2; run++) { hourLater(dir); await dream(s, m); }
		assert.deepEqual([profile(s).map(([content]) => content), m.calls.length], [lines, said[1]!.length], `${newer} ${older}`);
	})();
});

test('statements take no place from the habits that are found, and one that was settled is not asked about again', using(async (s, dir) => {
	work(s);
	const topics = ['parcel', 'walrus', 'ledger', 'copper', 'saffron', 'glacier', 'lantern', 'harbor', 'thimble', 'juniper'], rule = (t: string) => `Label every ${t} with its owner`;
	for (const [i, day] of [40, 30].entries()) s.capture({ id: `compact:s${i}:${day}`, scope: '/p', kind: 'summary', createdAt: ago(day), content: `## Constraints & Preferences\n${topics.map((t) => `- ${rule(t)} (hall ${i}).`).join('\n')}` });
	for (let i = 0; i < 350; i++) stated(s, `u${i}`, 25, `Put crate ${i} on shelf ${i * 7 + 1} this time`);
	const m = model(() => none, (sent) => ({ patterns: topics.map((t) => ({ statement: rule(t), same: sent.habits?.find((h) => h.statement === rule(t))?.id ?? null, cites: sent.records.filter((r) => r.content.includes(t)).map((r) => r.id) })).filter((p) => p.cites.length) }));
	for (let run = 0; run < 8 && (!run || waiting(s).some(Boolean)); run++) { hourLater(dir); await dream(s, m); }
	assert.deepEqual(patterns(s).filter((p) => !p.own).map((p) => p.statement).sort(), topics.map(rule).sort(), 'two sessions each, not in yet, and all still there');
	const asked = new Map<string, number>();
	for (const line of lines(m).flat()) asked.set(line, (asked.get(line) ?? 0) + 1);
	assert.deepEqual([asked.size, [...new Set(asked.values())]], [350, [2]], 'each of them twice, over all the runs');
	assert.equal(patterns(s).filter((p) => p.own && p.check?.heard).length, 350);
	const calls = m.calls.length;
	hourLater(dir);
	await dream(s, m);
	assert.equal(m.calls.length, calls);
	assert.ok(m.read.every((sent) => !sent.habits?.some((h) => /crate/u.test(h.statement))), 'nor is the habit call shown any');
}));

test('one that never gets an answer holds up none of the others: all of them are settled in the first run', using(async (s) => {
	work(s);
	const things = ['anvil', 'basket', 'candle', 'drill', 'easel', 'funnel', 'gasket', 'hammer', 'inkwell', 'jigsaw', 'kettle', 'ladder', 'mallet', 'needle', 'oven', 'pulley', 'quill', 'ribbon', 'sickle', 'trowel', 'urn', 'vise', 'whisk', 'yoke'];
	for (const [i, thing] of things.entries()) stated(s, `u${i}`, 9, `Always wipe the ${thing} after use`);
	const m = model((c) => /quill/u.test(c.statement) ? undefined : whole(c));
	await dream(s, m);
	assert.deepEqual(profile(s).map(([line]) => line), things.filter((t) => t !== 'quill').map((t) => `Always wipe the ${t} after use`).sort());
	assert.deepEqual([lines(m).map((l) => l.length), waiting(s).filter(Boolean)], [[24, 23, 1], [{ fails: 2 }]]);
}));

test('an inferred line typed again by the person in its very words is what they said, and still one line; a summary or a program that has it word for word is not them saying it', async () => {
	const message = `From now on: ${RULE}.`;
	const cases: [string, 'user' | 'summary', boolean, boolean, boolean][] = [
		['typed, and the check names the line', 'user', false, true, true], ['typed, and it does not', 'user', false, false, true],
		['typed by a program', 'user', true, false, false], ['a summary', 'summary', false, false, false],
	];
	for (const [what, kind, automated, named, theirs] of cases) for (const learned of [true, false]) {
		// What a program typed is learned by a model only.
		if (kind === 'user' && !learned) continue;
		await using(async (s) => {
			work(s);
			for (const [session, day] of [['b1', 20], ['b2', 12], ['b3', 5]] as const) said(s, session, day, `The full check is run before a commit (${session}).`);
			const m = model((c, _n, all) => ({ ...whole(c), same: named ? all.entries.find((e) => e.statement === RULE)?.id ?? null : null }), group(RULE, /full check/iu));
			await dream(s, m);
			assert.deepEqual(profile(s), [[RULE, 'inferred']]);
			const id = `${kind === 'user' ? 'user' : 'compact'}:n1:1`, line = s.readMemories().find(member)!;
			s.capture({ id, scope: '/p', kind, content: kind === 'user' ? message : `## Constraints & Preferences\n- ${RULE}`, createdAt: ago(1), ...(automated ? { automated: true } : {}) });
			if (learned) s.finishEvolution(s.beginEvolution(id)!, [{ kind: 'preference', content: RULE }], 'model');
			await dream(s, m);
			const now = s.readMemories().filter(member), where = `${what}${learned ? '' : ', learned here'}`;
			assert.deepEqual(now.map((x) => [x.id, x.content, x.profile!.basis, x.habit!.sessions]), [[line.id, RULE, theirs ? 'explicit' : 'inferred', theirs ? 4 : 3]], where);
			assert.equal(s.readMemories().filter((x) => x.sourceEntryId === id && !x.habit).length, theirs ? 1 : 0, where);
		})();
	}
});

test('a line the person forgot does not come back through a statement it rested on, whatever words that one is in; nor is either listed once it is back', using(async (s, dir) => {
	work(s);
	const line = 'Keep the vault envelopes in the blue drawer', record = 'Contracts under seal belong beside the harbour map';
	const old = stated(s, 'u1', 30, `${record}, from now on.`, record);
	for (const [i, day] of [28, 20, 12].entries()) said(s, `b${i}`, day, `Vault envelopes are kept in the blue drawer (${i}).`);
	const m = model((c) => c.statement === line ? {} : none, group(line, /envelope|harbour map/u));
	await dream(s, m);
	const entry = s.readMemories().find(member)!;
	assert.deepEqual([profile(s), entry.habit!.cites.includes(old.id)], [[[line, 'inferred']], true], 'fixture: the line rests on it too');
	s.act(entry.id, 'forget');
	m.check = whole;
	hourLater(dir);
	await dream(s, m);
	assert.deepEqual(profile(s), []);
	assert.deepEqual(patterns(s).filter((p) => p.own), [], 'and it is not asked about');
	await new Promise((resolve) => setTimeout(resolve, 5));
	stated(s, 'u2', 0, 'I was wrong: from now on every vault envelope goes into the blue drawer.', 'Every vault envelope goes into the blue drawer');
	m.habits = group(line, /vault envelope/iu);
	hourLater(dir);
	await dream(s, m);
	assert.deepEqual(profile(s), [['Every vault envelope goes into the blue drawer', 'explicit']]);
	said(s, 'b9', 0, 'The vault envelopes went into the blue drawer again.');
	hourLater(dir);
	await dream(s, m);
	assert.deepEqual(m.read.at(-1)!.habits?.map((h) => h.statement), ['Every vault envelope goes into the blue drawer'], 'what says it again is said of the line that is in');
}));

test('the habit call is not shown a statement that is not settled', using(async (s, dir) => {
	work(s);
	stated(s, 'u1', 5, RULE);
	const m = model((c, call) => [whole(c), undefined, none][call - 1]);
	await dream(s, m);
	assert.deepEqual(waiting(s), [{ votes: [1, 1] }], 'fixture');
	said(s, 'b1', 1, 'The blog is written in plain words.');
	m.check = whole;
	hourLater(dir);
	await dream(s, m);
	assert.deepEqual([m.read.length, m.read[1]!.habits ?? []], [2, []]);
	assert.deepEqual(profile(s), [[RULE, 'explicit']]);
}));

test('a line forgotten, and that taken back once a run has seen it, rests on what it did: nothing is asked again', using(async (s, dir) => {
	work(s);
	stated(s, 'u1', 5, RULE);
	const m = model(whole);
	await dream(s, m);
	const line = s.readMemories().find(member)!, event = s.act(line.id, 'forget');
	await dream(s, m);
	assert.deepEqual(profile(s), []);
	s.undo(event);
	hourLater(dir);
	const report = await dream(s, m);
	assert.deepEqual([profile(s), m.calls.length, report.failures], [[[RULE, 'explicit']], 2, []]);
	assert.deepEqual(patterns(s).map((p) => p.cites), [line.habit!.cites]);
}));

test('a statement said to be a line that is in, and taken back while a call is out, leaves that line as it was', async () => {
	for (const act of ['forget', 'not theirs']) await using(async (s) => {
		work(s);
		for (const [session, day] of [['b1', 20], ['b2', 12], ['b3', 5]] as const) said(s, session, day, `The full check is run before a commit (${session}).`);
		const m = model(() => ({}), group(RULE, /full check is run/iu));
		await dream(s, m);
		const { id } = stated(s, 'u1', 1, 'From now on nothing is committed unchecked.', 'Nothing is committed without the full check');
		const from = m.calls.length;
		m.check = (c, call, all) => { if (call === from + 2) { if (act === 'forget') s.act(id, 'forget'); else s.notMine([id]); } return { ...whole(c), same: all.entries[0]!.id }; };
		const report = await dream(s, m);
		assert.deepEqual([m.calls.length, profile(s), report.failures], [from + 2, [[RULE, 'inferred']], []], act);
		assert.equal(s.readMemories().find(member)!.habit!.sessions, 3, act);
	})();
});

test('a session that repeats a statement is shown with the record, not with the message of another session', using(async (s) => {
	work(s);
	stated(s, 'u1', 5, `From now on: ${RULE}.`, RULE);
	said(s, 'b1', 3, RULE);
	const m = model(whole);
	await dream(s, m);
	assert.deepEqual(m.calls[0]!.candidates[0]!.records.map((r) => [r.text, !!r.message]), [[RULE, true], [RULE, false]]);
}));

test('one that an earlier call of the run settled is a line for the next call: what says the same joins it', using(async (s) => {
	work(s);
	stated(s, 'u1', 6, RULE);
	stated(s, 'u2', 5, 'Never commit without the full check');
	const m = model((c, call, all) => c.statement === RULE ? whole(c) : [whole(c), none, { ...whole(c), same: all.entries.find((e) => e.statement === RULE)?.id ?? null }][call - 1]);
	await dream(s, m);
	assert.deepEqual([m.calls[2]!.candidates.length, m.calls[2]!.entries.map((e) => e.statement)], [1, [RULE]]);
	assert.deepEqual([profile(s), patterns(s).length], [[[RULE, 'explicit']], 1]);
}));

test('an answer that finds no rule changes nothing else: not the wording, not the line it names, and what the habit call found of it stays inferred', async () => {
	const once = 'Commits of this week go out without the full check', found = 'Commits may go out without the full check';
	for (const more of [false, true]) await using(async (s, dir) => {
		work(s);
		for (const [session, day] of [['b1', 40], ['b2', 32], ['b3', 25]] as const) said(s, session, day, `The full check is run before a commit (${session}).`);
		const m = model(() => ({}), group(RULE, /full check is run/iu));
		await dream(s, m);
		stated(s, 'u1', 20, `${once}.`, once);
		if (more) work(s, 19, 7);
		for (const day of more ? [12, 11] : []) said(s, `c${day}`, day, `Commits go out without the full check today (${day}).`);
		m.habits = more ? group(found, /go out without/u) : NOTHING;
		m.check = (c, _n, all) => {
			const line = all.entries.find((e) => e.statement === RULE)!.id;
			return c.statement === once ? { ...none, statement: 'Commits of the week go out without the full check', replaces: [line] } as Answer : { ...whole(c), same: line };
		};
		await dream(s, m);
		assert.deepEqual(m.calls[1]!.candidates.map((c) => c.statement).sort(), more ? [found, once] : [once], 'fixture: what is asked about');
		assert.deepEqual(patterns(s).filter((p) => p.own).map((p) => [p.statement, Object.keys(p.check!)]), [[once, ['heard']]]);
		const asked = m.calls.length;
		// Through the next version too, which would carry out what it was said to replace.
		work(s, 9, 7);
		hourLater(dir);
		await dream(s, m);
		assert.deepEqual([profile(s), m.calls.length], [[[RULE, 'inferred']], asked]);
	})();
});

test('set down after three calls without a usable answer in a row, also when the last of them is the first of a run', using(async (s, dir) => {
	work(s);
	stated(s, 'u1', 5, RULE);
	const off: Answer = { says: 'words that are nowhere in it' }, m = model((c, call) => call === 1 ? whole(c) : off);
	await dream(s, m);
	assert.deepEqual(waiting(s), [{ fails: 2, votes: [1, 0] }]);
	hourLater(dir);
	await dream(s, m);
	assert.deepEqual([m.calls.length, waiting(s)], [4, [{ fails: 3, down: ['u1'], votes: [1, 0] }]]);
}));

// F45 (issue 177): one settled as no rule is asked about again once the person says it again, in the same words too.

const DRAWER = 'Keep the vault envelope in the blue Harbor drawer', CLEAR = 'From now on, keep the vault envelope in the blue Harbor drawer.', VAGUE = 'The vault envelope, blue Harbor drawer, as I said';
/** How learning files what it reads: as a record of its own, as the one it was shown, or not at all. */
type How = 'new' | 'replaces' | 'nothing';
interface Again { how?: How; message?: string; content?: string; scope?: string; kind?: 'user' | 'summary'; automated?: boolean }
/** The person types (or a program, or a summary, holds) `message`, and learning files `content`. */
function again(s: MemoryStore, session: string, daysAgo: number, { how = 'new', message = CLEAR, content = DRAWER, scope = '/p', kind = 'user', automated }: Again = {}): void {
	const id = `${kind === 'user' ? 'user' : 'compact'}:${session}:${daysAgo}`;
	s.capture({ id, scope, kind, content: kind === 'user' ? message : `## Notes\n${message}`, createdAt: ago(daysAgo), ...(automated ? { automated: true } : {}) });
	const run = s.beginEvolution(id)!, old = run.candidates.find((m) => m.content === content);
	if (how === 'replaces') assert.ok(old, 'fixture: the model was shown the record');
	s.finishEvolution(run, how === 'nothing' ? [] : [{ kind: 'preference', content, ...(how === 'replaces' ? { replaces: old!.id } : {}) }], 'model');
}
/** How many calls of the check one more run makes. */
const more = async (s: MemoryStore, dir: string, m: Model) => { const before = m.calls.length; hourLater(dir); await dream(s, m); return m.calls.length - before; };
/** What the check was shown of each session in the last call: their message, or the record. */
const shown = (m: Model) => m.calls.at(-1)!.candidates.map((c) => c.records.map((r) => r.message ?? `(${r.text})`));

test('a statement settled as no rule is asked about again once the person says it again, in the same words or others, and only then', async () => {
	const other = { message: 'Remember: vault envelopes never leave the blue drawer.', content: 'Vault envelopes never leave the blue drawer' };
	const cases: [string, Again, boolean][] = [
		['filed as new, in the very words of the record', { how: 'new' }, true],
		['filed as the record it is', { how: 'replaces' }, true],
		['in other words', other, true],
		// Learning did not say so: nobody knows that they said it again.
		['learning files nothing', { how: 'nothing' }, false],
		['a summary that has it word for word', { kind: 'summary' }, false],
		['a summary, filed as the record it is', { kind: 'summary', how: 'replaces' }, false],
		['a program', { automated: true }, false],
		['a program, filed as the record it is', { automated: true, how: 'replaces' }, false],
	];
	for (const [what, how, asks] of cases) for (const verdict of ['yes', 'no']) await using(async (s, dir) => {
		work(s);
		again(s, 'u1', 6);
		const m = model(() => none), record = s.readMemories().find((x) => x.content === DRAWER)!;
		assert.deepEqual([await more(s, dir, m), await more(s, dir, m)], [2, 0], 'settled as none');
		again(s, 'u2', 3, how);
		if (verdict === 'yes') m.check = whole;
		const line = [[how.content ?? DRAWER, 'explicit']];
		assert.deepEqual([await more(s, dir, m), profile(s)], [asks ? 2 : 0, asks && verdict === 'yes' ? line : []], `${what}, ${verdict}`);
		assert.deepEqual([await more(s, dir, m), profile(s)], [0, asks && verdict === 'yes' ? line : []], `${what}, ${verdict}: settled`);
		if (!asks) assert.equal(s.readMemories().find((x) => x.id === record.id)!.sourceEntryId, record.sourceEntryId, `${what}: the record is still what they typed`);
	})();
});

test('each time the person says it again costs one round of calls, however often that was; so does saying it twice in one session', async () => {
	for (const how of ['new', 'replaces'] as const) await using(async (s, dir) => {
		work(s);
		const m = model(() => none), calls: number[] = [];
		for (const [session, day] of [['u1', 9], ['u2', 7], ['u3', 5], ['u3', 3]] as const) {
			again(s, session, day, { how: day === 9 ? 'new' : how });
			calls.push(await more(s, dir, m), await more(s, dir, m));
		}
		assert.deepEqual(calls, [2, 0, 2, 0, 2, 0, 2, 0], how);
		assert.equal(patterns(s).filter((p) => p.own).length, 1, 'still the one statement');
	})();
});

test('a session that is not theirs has not said it again; given back to them, it has', using(async (s, dir) => {
	work(s);
	const m = model(() => none);
	again(s, 'u1', 6);
	assert.equal(await more(s, dir, m), 2);
	again(s, 'u2', 3, { how: 'replaces' });
	s.disownSessions(['u2']);
	assert.equal(await more(s, dir, m), 0);
	// What is typed there from now on is not taken for theirs either.
	again(s, 'u2', 2, { message: VAGUE });
	assert.equal(s.readMemories().find((x) => x.content === DRAWER)!.sourceEntryId, 'user:u2:3');
	s.reownSessions(['u2']);
	assert.deepEqual([await more(s, dir, m), shown(m), await more(s, dir, m)], [2, [[CLEAR, `${CLEAR}\n${VAGUE}`]], 0]);
	s.disownSessions(['u2']);
	assert.equal(await more(s, dir, m), 0, 'the record was read before that');
}));

test('one said again while a call about it is out is asked about in the next run', using(async (s, dir) => {
	work(s);
	again(s, 'u1', 6);
	const m = model((_c, call) => { if (call === 2) again(s, 'u2', 3, { how: 'replaces' }); return none; });
	assert.deepEqual([await more(s, dir, m), await more(s, dir, m), await more(s, dir, m)], [2, 2, 0]);
}));

test('the check is shown what the person typed each time, also once the record goes by a later message', async () => {
	// The record is in one language and the message in another: the search terms of the record find it.
	const chinese = '以后信封一律放进蓝色抽屉。';
	for (const first of [CLEAR, chinese]) await using(async (s, dir) => {
		work(s);
		const id = 'user:u1:6';
		s.capture({ id, scope: '/p', kind: 'user', content: first, createdAt: ago(6) });
		s.finishEvolution(s.beginEvolution(id)!, [{ kind: 'preference', content: DRAWER, searchTerms: ['信封', '蓝色', '抽屉', 'vault envelope', 'blue drawer'] }], 'model');
		// Theirs too, of the same session: further from the record, and about something else; and a program's in that session.
		again(s, 'u1', 5.5, { how: 'nothing', message: 'Remember to look for the vault envelope in every drawer today' });
		again(s, 'u1', 5, { message: 'Remember that the meeting is on Mondays.', content: 'The meeting is on Mondays' });
		s.capture({ id: 'user:u1:4', scope: '/p', kind: 'user', content: `${CLEAR} (program)`, createdAt: ago(4), automated: true });
		again(s, 'u2', 3, { how: 'replaces', message: VAGUE });
		// A session whose summary says it, and where they typed of something else.
		again(s, 'u3', 2, { how: 'nothing', message: 'Always greet the harbour master by name' });
		said(s, 'u3', 2, DRAWER);
		const m = model((c) => ({ says: c.records.find((r) => r.message === first)?.message ?? null }));
		await more(s, dir, m);
		const rows = m.calls[0]!.candidates.find((c) => c.statement === DRAWER)!.records;
		assert.deepEqual(rows.map((r) => r.message), [first, VAGUE, undefined]);
		assert.deepEqual(profile(s), [[DRAWER, 'explicit']], 'the clear one makes it a rule');
		assert.equal(await more(s, dir, m), 0);
	})();
});

test('said clearly and then in passing in one session, both are shown; a statement said once is shown as it was, whatever else they typed', async () => {
	for (const twice of [true, false]) await using(async (s, dir) => {
		work(s);
		again(s, 'u1', 6);
		const m = model(() => none);
		if (twice) for (const [day, message] of [[5.5, CLEAR], [5, VAGUE]] as const) again(s, 'u1', day, { how: 'replaces', message });
		else {
			// Of the same subject, and no rule: learning files nothing of the one, and a summary has the record again beside the other.
			again(s, 'u1', 5, { how: 'nothing', message: 'Remember to look into the blue Harbor drawer for the vault envelope today' });
			again(s, 'u2', 4, { how: 'nothing', message: 'Always look for the vault envelope in the blue Harbor drawer first' });
			said(s, 'u2', 3, DRAWER);
		}
		await more(s, dir, m);
		assert.deepEqual(shown(m), [twice ? [`${CLEAR}\n${VAGUE}`] : [CLEAR, `(${DRAWER})`]]);
		if (!twice) return;
		// In the same words both times it is there once.
		again(s, 'u1', 4, { how: 'replaces' });
		await more(s, dir, m);
		assert.deepEqual(shown(m), [[CLEAR]]);
	})();
});

test('a session several people of a host share shows each only what they typed', using(async (s, dir) => {
	for (const scope of ['host:a', 'host:b']) for (let d = 96; d > 89; d--) s.capture({ id: `user:w${d}${scope}:x`, scope, kind: 'user', content: 'go on', createdAt: ago(d) });
	const typed = { 'host:a': [CLEAR, VAGUE], 'host:b': ['From now on I keep the vault envelope in the blue Harbor drawer, my code is under it.', 'Vault envelope: blue Harbor drawer for me as well'] } as const;
	for (const [i, scope] of (['host:a', 'host:b'] as const).entries()) {
		again(s, 'g1', 6 - i / 10, { scope, message: typed[scope][0] });
		again(s, 'g2', 3 - i / 10, { scope, message: typed[scope][1], how: 'replaces' });
	}
	const seen = new Map<string, Set<string>>();
	const m = model((c) => { const all = c.records.map((r) => r.message!); (seen.get(all[1]!) ?? seen.set(all[1]!, new Set()).get(all[1]!)!).add(all[0]!); return none; });
	for (let run = 0; run < 2; run++) await more(s, dir, m);
	assert.deepEqual([...seen].map(([last, first]) => [[...first], last]).sort(), Object.values(typed).map(([first, last]) => [[first], last]).sort());
}));

test('what the person took back is not shown again beside what they say later', async () => {
	const red = 'Keep the vault envelope in the red Harbor drawer', redTyped = 'From now on, keep the vault envelope in the red Harbor drawer.';
	const cases: [string, (s: MemoryStore) => void, string[]][] = [
		// A program's brief, learned as theirs before it was told apart, is not theirs for having the same rule in it.
		['marked not theirs', (s) => { s.notMine([s.readMemories().find((x) => x.content === DRAWER)!.id]); }, [`(${DRAWER})`, VAGUE]],
		['marked not theirs, and that undone', (s) => { s.undo(s.notMine([s.readMemories().find((x) => x.content === DRAWER)!.id]).events[0]!); }, [CLEAR, VAGUE]],
		// The same message laid down something they forgot since: only what it says of this one is shown.
		['another record of that message forgotten', (s) => s.act(s.readMemories().find((x) => x.content === red)!.id, 'forget'), ['From now on … keep the vault envelope in the blue Harbor drawer.', VAGUE]],
		['nothing taken back', () => {}, [CLEAR, VAGUE]],
	];
	await using(async (s, dir) => {
		work(s);
		again(s, 'u1', 6, { message: redTyped, content: red });
		s.act(s.readMemories().find((x) => x.content === red)!.id, 'correct', DRAWER);
		again(s, 'u2', 0, { how: 'nothing', message: 'Always look into the Harbor drawer for the vault envelope first' });
		said(s, 'u2', 0, DRAWER);
		const m = model(() => none);
		await more(s, dir, m);
		assert.deepEqual(shown(m), [[DRAWER, DRAWER]], 'corrected: the correction is what they typed, for itself and in the session that says it since');
	})();
	for (const [what, act, expected] of cases) await using(async (s, dir) => {
		work(s);
		const two = what.startsWith('another'), id = 'user:u1:6', message = two ? `${CLEAR}\n${redTyped}` : CLEAR;
		s.capture({ id, scope: '/p', kind: 'user', content: message, createdAt: ago(6) });
		s.finishEvolution(s.beginEvolution(id)!, [DRAWER, ...(two ? [red] : [])].map((content) => ({ kind: 'preference', content })), 'model');
		act(s);
		again(s, 'u2', 3, { how: 'replaces', message: VAGUE });
		const m = model(() => none);
		await more(s, dir, m);
		assert.deepEqual(shown(m), [expected], what);
	})();
});

test('a line that is in stays as it is when the person says it again', async () => {
	for (const how of ['new', 'replaces', 'nothing'] as const) await using(async (s, dir) => {
		work(s);
		again(s, 'u1', 6);
		const m = model(whole);
		await more(s, dir, m);
		const line = s.readMemories().find(member)!;
		// Whatever the check would say of it now.
		m.check = () => none;
		again(s, 'u2', 3, { how, message: VAGUE });
		assert.equal(await more(s, dir, m), 0, how);
		assert.deepEqual(s.readMemories().filter(member).map((x) => [x.id, x.content, x.profile!.basis]), [[line.id, DRAWER, 'explicit']], how);
	})();
});

test('an inferred line that rests on a statement once settled as no rule is theirs when they say that again, and still one line', async () => { for (const older of [false, true]) await using(async (s, dir) => {
	work(s);
	again(s, 'u1', 30);
	for (const [session, day] of [['b1', 20], ['b2', 12], ['b3', 5]] as const) said(s, session, day, `The vault envelope is kept in the blue Harbor drawer (${session}).`);
	const line = 'Vault envelopes are kept in the blue Harbor drawer';
	const m = model((c, _n, all) => c.statement === DRAWER ? { says: null, same: all.entries.find((e) => e.statement === line)?.id ?? null } : {}, group(line, /vault envelope/iu));
	for (let run = 0; run < 2; run++) await more(s, dir, m);
	assert.deepEqual(profile(s), [[line, 'inferred']], 'fixture');
	// As 0.15.0 left it, which asked about no statement for itself: the line has read the record.
	if (older) {
		const state = parseHabitState(s.habitState())!, [found] = state.patterns.filter((p) => !p.own);
		s.setHabitState({ ...state, patterns: [{ ...found!, check: { ...found!.check, heard: [s.readMemories().find((x) => x.content === DRAWER)!.id] } }] });
	}
	assert.equal(await more(s, dir, m), 0, 'fixture: settled');
	again(s, 'u2', 1, { how: 'replaces' });
	m.check = (c, _n, all) => ({ ...whole(c), same: all.entries.find((e) => e.statement === line && c.statement === DRAWER)?.id ?? null });
	assert.ok(await more(s, dir, m) > 0);
	assert.deepEqual(profile(s), [[line, 'explicit']]);
	assert.equal(await more(s, dir, m), 0);
})(); });

test('a statement said again before a later one took its place is not asked about again', async () => {
	for (const settled of [false, true]) await using(async (s, dir) => {
		work(s);
		again(s, 'u1', 9, { message: NPM, content: NPM });
		again(s, 'u2', 7, { message: NPM, content: NPM, how: 'replaces' });
		again(s, 'u3', 5, { message: PNPM, content: PNPM });
		const m = model((c, call, all) => settled && c.statement === PNPM && call === 2 ? none : change(c, call, all));
		await more(s, dir, m);
		assert.deepEqual(profile(s), [[PNPM, 'explicit']], 'fixture: the later one took its place');
		assert.deepEqual([await more(s, dir, m), profile(s)], [0, [[PNPM, 'explicit']]], settled ? 'settled a call before' : 'read together');
	})();
});

test('a session found not to say a habit is read for it again once they said it there again', using(async (s, dir) => {
	work(s);
	const line = 'Vault envelopes are kept in the blue Harbor drawer';
	said(s, 'b1', 30, 'The vault envelope is kept in the blue Harbor drawer (b1).');
	again(s, 'u1', 20, { message: VAGUE });
	said(s, 'b2', 12, 'The vault envelope is kept in the blue Harbor drawer (b2).');
	const m = model((c) => c.statement === DRAWER ? none : { states: c.records.filter((r) => !r.message || r.message.includes(CLEAR)).map((r) => r.id) } as Answer, group(line, /vault envelope/iu));
	await more(s, dir, m);
	const check = () => patterns(s).find((p) => !p.own)!.check!;
	assert.deepEqual([check().yes!.sort(), check().no], [['b1', 'b2'], ['u1']], 'fixture');
	again(s, 'u1', 4, { how: 'replaces' });
	said(s, 'b3', 3, 'The vault envelope is kept in the blue Harbor drawer (b3).');
	work(s, 11, 7);
	await more(s, dir, m);
	assert.deepEqual([check().yes!.sort(), check().no], [['b1', 'b2', 'b3', 'u1'], []]);
}));

test('only the line forgotten, and its record still there: it comes back once they say the same again', async () => {
	for (const how of ['new', 'replaces'] as const) for (const session of ['u1', 'u2']) await using(async (s, dir) => {
		work(s);
		again(s, 'u1', 30);
		const line = 'Vault envelopes are kept in the blue Harbor drawer', m = model((c) => c.statement === DRAWER ? none : {}, group(line, /vault envelope/iu));
		for (const [session, day] of [['b1', 20], ['b2', 12], ['b3', 5]] as const) said(s, session, day, `The vault envelope is kept in the blue Harbor drawer (${session}).`);
		for (let run = 0; run < 2; run++) await more(s, dir, m);
		assert.deepEqual(profile(s), [[line, 'inferred']], 'fixture');
		s.act(s.readMemories().find(member)!.id, 'forget');
		m.check = whole;
		assert.deepEqual([await more(s, dir, m), profile(s)], [0, []], 'gone');
		await new Promise((resolve) => setTimeout(resolve, 5));
		again(s, session, 0, { how, message: VAGUE });
		await more(s, dir, m);
		assert.deepEqual(profile(s).map(([, basis]) => basis), ['explicit'], how);
		assert.deepEqual(shown(m).flat().filter((x) => !x.startsWith('(')), [VAGUE], `${how}, ${session}: on what they said since, not on what they had said before`);
	})();
});

test('a line whose record the person forgot, or changed to something else, comes back once they lay it down again, in the same words or others', async () => {
	const red = 'Keep the vault envelope in the red Harbor drawer', redTyped = 'From now on, keep the vault envelope in the red Harbor drawer.', others = 'The vault envelope lives in the blue Harbor drawer';
	for (const back of [DRAWER, others]) for (const how of ['forgotten', 'changed', 'changed, and learning did not say so'] as const) await using(async (s, dir) => {
		work(s);
		again(s, 'u1', 9);
		const m = model((c, _call, all) => ({ ...whole(c), replaces: all.entries.filter((e) => /red/u.test(e.statement) !== /red/u.test(c.statement)).map((e) => e.id) }));
		await more(s, dir, m);
		assert.deepEqual(profile(s), [[DRAWER, 'explicit']], 'fixture');
		if (how === 'forgotten') s.act(s.readMemories().find((x) => x.content === DRAWER && !x.habit)!.id, 'forget');
		else {
			s.capture({ id: 'user:u2:6', scope: '/p', kind: 'user', content: redTyped, createdAt: ago(6) });
			const run = s.beginEvolution('user:u2:6')!;
			s.finishEvolution(run, [{ kind: 'preference', content: red, ...(how === 'changed' ? { replaces: run.candidates.find((x) => x.content === DRAWER)!.id } : {}) }], 'model');
		}
		for (let n = 0; n < 2; n++) await more(s, dir, m);
		assert.deepEqual(profile(s), how === 'forgotten' ? [] : [[red, 'explicit']], `${how}: gone`);
		await new Promise((resolve) => setTimeout(resolve, 5));
		s.capture({ id: 'user:u3:0', scope: '/p', kind: 'user', content: `From now on: ${back}.`, createdAt: ago(0) });
		const run = s.beginEvolution('user:u3:0')!, standing = run.candidates.find((x) => x.content === red);
		assert.equal(!!standing, how !== 'forgotten', 'fixture: what is there now is shown');
		s.finishEvolution(run, [{ kind: 'preference', content: back, ...(how === 'changed' ? { replaces: standing!.id } : {}) }], 'model');
		if (how !== 'changed, and learning did not say so') assert.deepEqual(s.readMemories().filter((x) => !x.habit && x.status === 'provisional').map((x) => x.content), [back], `${how}: the record`);
		for (let n = 0; n < 2; n++) await more(s, dir, m);
		assert.deepEqual(profile(s), [[back, 'explicit']], `${how}, then ${back}`);
	})();
});

test('a line that another took the place of, and that one a third, does not come back by a message from before the third', using(async (s, dir) => {
	const drawer = (colour: string) => `Keep the vault envelope in the ${colour} Harbor drawer`, colourOf = (text: string) => /blue|red|green/u.exec(text)![0];
	const m = model((c, _call, all) => ({ ...whole(c), replaces: all.entries.filter((e) => colourOf(e.statement) !== colourOf(c.statement)).map((e) => e.id) }));
	// Learning never says that they are about the same thing, so the three records stand side by side.
	const lay = async (id: string, colour: string, days: number) => {
		s.capture({ id, scope: '/p', kind: 'user', content: `From now on, keep the vault envelope in the ${colour} Harbor drawer.`, createdAt: ago(days) });
		s.finishEvolution(s.beginEvolution(id)!, [{ kind: 'preference', content: drawer(colour) }], 'model');
		for (let n = 0; n < 2; n++) await more(s, dir, m);
	};
	work(s);
	for (const [colour, days] of [['blue', 9], ['red', 6], ['green', 3]] as const) {
		await lay(`user:${colour}:1`, colour, days);
		assert.deepEqual(profile(s), [[drawer(colour), 'explicit']], 'fixture');
	}
	await lay('user:late:1', 'blue', 4.5);
	assert.deepEqual(profile(s), [[drawer('green'), 'explicit']]);
	await lay('user:now:1', 'blue', 1);
	assert.deepEqual(profile(s), [[drawer('blue'), 'explicit']]);
}));

test('what was typed in a session whose name begins with the name of another is not that one\'s', using(async (s) => {
	for (const session of ['a', 'ab', 'a-b', 'b']) s.capture({ id: `user:${session}:1`, scope: '/p', kind: 'user', content: `Typed in ${session}.`, createdAt: ago(1) });
	const typed = s.typedIn();
	assert.deepEqual(['a', 'ab', 'a-b', 'b'].map((session) => typed(session, 'local').map((x) => x.content)), [['Typed in a.'], ['Typed in ab.'], ['Typed in a-b.'], ['Typed in b.']]);
}));

// K91: a line that holds everywhere is one line. What the person does to it they do wherever it holds; what they do to a record in one project, there.
const inUse = (s: MemoryStore, scope: string) => s.readMemories(scope).filter((m) => !m.habit && ['provisional', 'confirmed'].includes(m.status)).map((m) => m.content).sort();
const shownIn = (s: MemoryStore, scope: string) => s.profileMembers(scope).map(({ memory }) => memory.content).sort();
/** Said in two projects and read by one run: one line for everywhere, and its id. */
const BRIEF = 'No commit without the full check', which = (x: { statement: string }) => /quick|slow/u.exec(x.statement)?.[0];
const sayingSame = (c: Candidate, _call: number, all: Shown): Answer => ({ ...whole(c), same: [...all.entries, ...all.candidates.slice(0, all.candidates.indexOf(c))].find((x) => which(x) === which(c))?.id ?? null });
async function everywhere(s: MemoryStore, second = BRIEF, habits = NOTHING) {
	work(s);
	s.capture({ id: 'user:q:x', scope: '/q', kind: 'user', content: 'go on', createdAt: ago(97) });
	stated(s, 'u1', 2, RULE);
	stated(s, 'u2', 1, second, second, '/q');
	const m = model(sayingSame, habits);
	await dream(s, m);
	const [line] = s.readMemories().filter(member);
	assert.deepEqual([profile(s).length, line!.profile!.applies, line!.profile!.basis], [1, 'global', 'explicit']);
	return { m, line: line! };
}
test('a line for everywhere that the person forgets, puts right or marks wrong goes with what it rests on in every project, in whatever words, and one undo of any part brings all of it back', async () => {
	for (const second of [RULE, BRIEF]) for (const act of ['forget', 'correct', 'incorrect'] as const) for (const part of [0, 1]) await using(async (s, dir) => {
		const { m, line } = await everywhere(s, second), what = `${act}, ${second}, undone by part ${part}`;
		assert.deepEqual(['/p', '/q', '/r'].map((scope) => shownIn(s, scope)), [[line.content], [line.content], [line.content]]);
		const event = act === 'incorrect' ? s.feedback(line.id, act)! : s.act(line.id, act, act === 'correct' ? QUICK : undefined), now = act === 'correct' ? [QUICK] : [];
		assert.deepEqual(['/p', '/q', '/r'].flatMap((scope) => shownIn(s, scope)), [], what);
		assert.deepEqual([inUse(s, '/p'), inUse(s, '/q')], [now, now], what);
		assert.deepEqual([s.wentAlong(event).map((x) => x.content).sort(), s.stillSaid(event)], [[RULE, second].sort(), []], `${what}: told of each`);
		hourLater(dir);
		await dream(s, m);
		assert.deepEqual([shownIn(s, '/p'), shownIn(s, '/q')], [now, now], `${what}: after the next run`);
		if (act === 'correct') {
			assert.deepEqual(s.readMemories().filter(member).map((x) => x.profile!.applies), ['global'], what);
			return;
		}
		const parts = s.history().filter((e) => e.reason === (act === 'forget' ? 'forget' : s.history().find((x) => x.id === event)!.reason));
		assert.equal(parts.length, 2, 'one event for each project');
		const undone = s.undoChanges(parts[part]!.id);
		assert.equal(undone.events.length, 2);
		assert.deepEqual([inUse(s, '/p'), inUse(s, '/q')], [[RULE], [second]], `${what}: undone`);
		s.undo(undone.events[1 - part]!);
		assert.deepEqual([inUse(s, '/p'), inUse(s, '/q')], [[], []], `${what}: and that undone`);
	})();
});
test('with a line for everywhere goes nothing that says something else or more, and nothing in a project it does not hold in; what the person does to a record of one project stays there', async () => {
	const cases: [string, (s: MemoryStore, other: DurableMemory) => void, (said: string) => string[], (said: string) => string[]][] = [
		['pinned', (s, { id }) => { s.act(id, 'pin'); }, (said) => [said], (said) => [said]],
		['a part of it, by the check', (s, { evidence }) => { const state = parseHabitState(s.habitState())!; for (const p of state.patterns) if (p.check) p.check.part = [evidence!.sourceId.split(':')[1]!]; s.setHabitState(state); }, (said) => [said], (said) => [said]],
		['not theirs', (s, { id }) => { s.notMine([id]); }, (said) => [said], (said) => [said]],
		['put right there since', (s, { id }) => { s.act(id, 'correct', QUICK); }, () => [QUICK], () => []],
		['forgotten there since', (s, { id }) => { s.act(id, 'forget'); }, () => [], () => []],
	];
	for (const [what, before, left, listed] of cases) await using(async (s) => {
		// The record that says it in the other words than the line, as the same words go in any case.
		const { line } = await everywhere(s), other = s.readMemories().find((x) => line.habit!.cites.includes(x.id) && x.content !== line.content)!;
		assert.notEqual(other.scope, line.scope);
		before(s, other);
		const event = s.act(line.id, 'forget');
		assert.deepEqual([inUse(s, line.scope), inUse(s, other.scope), s.stillSaid(event).filter((m) => m.scope === other.scope).map((m) => m.content)], [[], left(other.content), listed(other.content)], what);
	})();
	await using(async (s, dir) => {
		const { m, line } = await everywhere(s), all = s.act(line.id, 'correct', QUICK);
		hourLater(dir);
		await dream(s, m);
		const here = s.readMemories('/p').find((x) => !x.habit && x.content === QUICK)!;
		s.act(here.id, 'correct', SLOW);
		assert.deepEqual([shownIn(s, '/p'), shownIn(s, '/q'), inUse(s, '/q')], [[], [QUICK], [QUICK]], 'put right again in one project: at once');
		hourLater(dir);
		await dream(s, m);
		assert.deepEqual([shownIn(s, '/p'), shownIn(s, '/q')], [[SLOW], [QUICK]], 'and after the next run');
		assert.throws(() => s.undo(all), /changed since/u);
		assert.deepEqual([inUse(s, '/p'), inUse(s, '/q')], [[SLOW], [QUICK]], 'all of it or none');
	})();
	await using(async (s) => {
		const { line } = await everywhere(s);
		s.act(line.id, 'forget', undefined, '/q');
		assert.deepEqual([inUse(s, '/p'), inUse(s, '/q')], [[RULE], []], 'for a host that acts for one project');
	})();
});

test('one statement that the check says takes the place of two lines ends both, whichever run carries it out', using(async (s, dir) => {
	work(s);
	stated(s, 'a', 60, 'From now on install packages with npm.');
	stated(s, 'b', 59, 'Always run the scripts of a repository with npm run.');
	const m = model((c, _call, all) => ({ ...whole(c), ...(/yarn/u.test(c.statement) ? { replaces: all.entries.filter((e) => /npm/u.test(e.statement)).map((e) => e.id) } as Answer : {}) }));
	await dream(s, m);
	assert.equal(profile(s).length, 2, 'fixture');
	stated(s, 'c', 3, 'From now on it is yarn for everything, no npm any more.', 'Use yarn for everything, not npm');
	for (let run = 0; run < 3; run++) { hourLater(dir); await dream(s, m); }
	assert.deepEqual(profile(s), [['Use yarn for everything, not npm', 'explicit']]);
}));
