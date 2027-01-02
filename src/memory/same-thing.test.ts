import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Claim } from './extractor.ts';
import { MemoryStore, type DurableMemory, type Source } from './memory-store.ts';
import { parseMemoryOutput } from './output.ts';
import { fingerprint } from './privacy.ts';
import { cannotBeSame, sameWords } from './refused.ts';
import { folded, seenOf } from './seen.ts';

// K68: a summary files its lines before anything is held against them, so one thing can end up on record twice. The model says which
// draft states what another record states already, and the draft goes into that one. K43: what the person turns down is the thing,
// with every wording it had and every value it had taken the place of.
const SAID = 'The Atlas repository installs packages with npm', DRAFT = 'npm is what installs packages in the Atlas repository', OTHER = 'Packages of the Atlas repository come through npm';
const PNPM = 'The Atlas repository installs packages with pnpm', YARN = 'The Atlas repository installs packages with yarn';
const at = (minute: number) => new Date(Date.parse('2026-05-01T10:00:00.000Z') + minute * 60_000).toISOString();
/** A source is learned half a minute after it was written, and what the person does to a record comes after the last of them. */
let tick = (_source: Source): void => {};
const using = (fn: (s: MemoryStore) => void | Promise<void>) => async (t: TestContext) => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-same-'));
	t.mock.timers.enable({ apis: ['Date'], now: Date.parse(at(0)) });
	tick = (source) => t.mock.timers.setTime(Math.max(Date.now(), Date.parse(source.createdAt) + 30_000));
	const s = new MemoryStore(dir);
	try { await fn(s); } finally { s.close(); rmSync(dir, { recursive: true, force: true }); t.mock.timers.reset(); }
};
const typed = (minute: number, content: string, extra: Partial<Source> = {}): Source => ({ id: `user:u${minute}:1`, scope: '/p', kind: 'user', content, createdAt: at(minute), ...extra });
const summary = (minute: number, ...lines: string[]): Source => ({ id: `compact:c${minute}:1`, scope: '/p', kind: 'summary', content: `## Constraints & Preferences\n${lines.map((line) => `- ${line}`).join('\n')}`, createdAt: at(minute) });
const find = (s: MemoryStore, content: string): DurableMemory => { const m = s.readMemories('/p').find((one) => one.content === content); assert.ok(m, `fixture: ${content}`); return m; };
type Told = Omit<Claim, 'kind'> & { names?: string; kind?: Claim['kind'] };
/** Learns from a source. `claims`: new ones, each with the record it replaces; `same`: drafts, each with the record that says it already.
 * `began`, `ended`: the conversation it tells of, and `said`, what the person typed there. */
function learn(s: MemoryStore, from: Source, claims: Told[] = [], same: Record<string, string> = {}, began?: number, ended?: number, said?: string) {
	tick(from);
	assert.ok(s.capture(from, { earliest: () => began ?? Date.parse(from.createdAt) - 60_000, latest: () => ended, ...(said ? { said: () => [{ text: said, at: Date.parse(from.createdAt) - 30_000 }] } : {}) }));
	const run = s.beginEvolution(from.id, true);
	// Nothing was left to learn from it.
	if (!run) return {};
	return { run, event: s.finishEvolution(run, claims.map(({ names, ...claim }) => ({ kind: 'preference' as const, ...claim, ...(names ? { replaces: find(s, names).id } : {}) })), 'model', {}, undefined, [], [],
		Object.entries(same).map(([draft, whole]) => ({ id: find(s, draft).id, as: find(s, whole).id }))) };
}
const holds = (s: MemoryStore) => s.readMemories('/p').filter((m) => ['confirmed', 'provisional'].includes(m.status)).map((m) => m.content).sort();
const say = (s: MemoryStore, minute: number, now: string, was?: string) => learn(s, typed(minute, `From now on: ${now}.`), [{ content: now, ...(was ? { names: was } : {}) }]);

test('a draft that states what another record states goes into that one, and comes out again with an undo', using((s) => {
	say(s, 1, SAID);
	const { run, event } = learn(s, summary(10, DRAFT), [], { [DRAFT]: SAID });
	assert.equal(run!.same, true, 'the reply was asked for it');
	assert.deepEqual(holds(s), [SAID]);
	const draft = find(s, DRAFT), whole = find(s, SAID);
	assert.deepEqual([draft.status, draft.supersededBy, folded(draft), whole.evidence!.basis, whole.reinforcedAt], ['forgotten', whole.id, true, 'user_statement', at(10)]);
	assert.match((s.history('/p').find((e) => e.id === event))!.reason, /said already=1/u);
	s.undo(event!);
	assert.deepEqual(holds(s), [SAID, DRAFT].sort());
	assert.equal(folded(find(s, DRAFT)), false);
}));

test('said the same as another that says the same as a third, each counts for the one that is left', using((s) => {
	say(s, 1, SAID);
	learn(s, summary(10, DRAFT));
	learn(s, summary(20, OTHER), [], { [OTHER]: DRAFT, [DRAFT]: SAID });
	assert.deepEqual(holds(s), [SAID]);
	assert.deepEqual([seenOf(find(s, SAID)).length, find(s, SAID).reinforcedAt], [3, at(20)]);
}));

test('once it is in there, a change, a forget and a correction are of both', using((s) => {
	const both = (minute: number) => { say(s, minute, SAID); learn(s, summary(minute + 1, DRAFT), [], { [DRAFT]: SAID }); };
	both(1);
	s.act(find(s, SAID).id, 'forget');
	// In other words, in the draft's own and in neither: from a conversation that began before.
	for (const [n, line] of [DRAFT, SAID, OTHER].entries()) learn(s, summary(20 + n, line), [{ content: line }], {}, 0);
	assert.deepEqual(holds(s), []);
	say(s, 30, DRAFT);
	assert.deepEqual(holds(s).length, 1, 'the person said it again, in the words of the draft');
}));

test('the host puts none into another that cannot be the same, whatever the reply says', async (t) => {
	const pairs: [string, string][] = [
		['The staging database listens on port 7443', 'Port 7444 is where the staging database listens'],
		['The Atlas repository installs packages with npm', 'The Nimbus repository gets its packages with npm'],
		['Never push to the main branch at night', 'Push to the main branch at night'],
		['Atlas 仓库用 npm 装包', 'Nimbus 仓库装包走 npm'],
		['The limits are set in src/net/client.ts', 'In src/net/server.ts the limits are set'],
	];
	for (const [whole, draft] of pairs) await using((s) => {
		say(s, 1, whole);
		learn(s, summary(10, draft), [], { [draft]: whole });
		assert.deepEqual(holds(s), [whole, draft].sort(), draft);
	})(t);
	// What both name, and a name only one has, tell nothing.
	const record = (content: string) => ({ id: content, kind: 'fact', content, scope: '/p' }) as unknown as DurableMemory;
	for (const [one, other] of [[SAID, DRAFT], ['Releases of Atlas go out on Mondays', 'We ship every Monday'], ['Atlas 仓库用 npm 装包', 'The Atlas repository installs its packages with npm']] as const) assert.equal(cannotBeSame(record(one), record(other)), false, other);
});

test('nor one the person said, pinned or held right, nor one into a record that is no longer in use', using((s) => {
	say(s, 1, SAID);
	say(s, 2, OTHER);
	learn(s, summary(10, DRAFT), [], { [OTHER]: SAID });
	assert.deepEqual(holds(s), [SAID, OTHER, DRAFT].sort(), 'of two that the person said, neither goes by itself');
	s.act(find(s, DRAFT).id, 'pin');
	learn(s, summary(11, 'Packages are installed with npm in the Lisbon office too'), [], { [DRAFT]: SAID });
	assert.ok(holds(s).includes(DRAFT));
	s.act(find(s, DRAFT).id, 'unpin');
	// The reply changes the record and says of the draft that it states the old thing: it goes along, as what the change is about.
	const { event } = learn(s, typed(20, `From now on: ${PNPM}.`), [{ content: PNPM, names: SAID }, { content: PNPM, names: OTHER }, { content: PNPM, names: DRAFT }]);
	assert.ok(![SAID, OTHER, DRAFT].some((line) => holds(s).includes(line)));
	s.undo(event!);
	assert.ok([SAID, OTHER, DRAFT].every((line) => holds(s).includes(line)));
}));

test('of two that only summaries say, the one said last stands', using((s) => {
	learn(s, summary(1, DRAFT));
	learn(s, summary(10, OTHER), [], { [DRAFT]: OTHER });
	assert.deepEqual(holds(s), [OTHER]);
	// One learned late is the earlier one, whichever way round the reply has it.
	learn(s, summary(5, SAID), [], { [OTHER]: SAID });
	assert.deepEqual(holds(s), [OTHER]);
	assert.equal(find(s, SAID).supersededBy, find(s, OTHER).id);
}));

test('nor into one that the same reply puts out of use: what stood already would be gone with it', using((s) => {
	const MIRROR = 'Packages come from the mirror in Lisbon';
	say(s, 1, MIRROR);
	s.act(find(s, MIRROR).id, 'forget');
	learn(s, summary(2, DRAFT));
	// The reply words the new draft as what the person turned down: it is not taken, nor is its draft then.
	learn(s, summary(10, OTHER), [{ content: MIRROR, names: OTHER }], { [DRAFT]: OTHER });
	assert.deepEqual(holds(s), [DRAFT]);
	assert.equal(folded(find(s, DRAFT)), false);
}));

test('but into one that the same reply words anew: it goes along into that', using((s) => {
	learn(s, summary(2, DRAFT));
	learn(s, summary(10, OTHER), [{ content: SAID, names: OTHER }], { [DRAFT]: OTHER });
	assert.deepEqual(holds(s), [SAID]);
	assert.equal(folded(find(s, DRAFT)), true);
}));

test('of the two, the one said last stands, also where the reply words anew the line of an older conversation', async (t) => {
	for (const [draft, whole] of [[OTHER, DRAFT], [DRAFT, OTHER]] as const) await t.test(draft, using((s) => {
		learn(s, summary(30, DRAFT));
		tick(typed(40, ''));
		learn(s, { ...summary(20, OTHER), id: 'compact:c41:1' }, [{ content: SAID, names: OTHER }], { [draft]: whole });
		assert.deepEqual(holds(s), [DRAFT]);
	}));
});

test('a claim that replaces the draft goes before what the reply says of it, and two into each other leave one', using((s) => {
	say(s, 1, SAID);
	learn(s, summary(10, DRAFT), [{ content: 'Packages come from the mirror in Lisbon', names: DRAFT }], { [DRAFT]: SAID });
	assert.deepEqual(holds(s), ['Packages come from the mirror in Lisbon', SAID].sort());
	learn(s, summary(20, OTHER, DRAFT), [], { [OTHER]: DRAFT, [DRAFT]: OTHER });
	assert.equal(holds(s).filter((line) => [OTHER, DRAFT].includes(line)).length, 1);
}));

test('what the person turns down is gone with each value it had: an old conversation brings none of them back, and they themselves any (K43)', using((s) => {
	say(s, 1, SAID); say(s, 2, PNPM, SAID); say(s, 3, YARN, PNPM);
	s.act(find(s, YARN).id, 'forget');
	for (const [n, line] of [SAID, PNPM, YARN, OTHER].entries()) learn(s, summary(10 + n, line), [{ content: line }], {}, 0);
	assert.deepEqual(holds(s), []);
	say(s, 20, PNPM);
	assert.deepEqual(holds(s), [PNPM]);
	s.undo(s.act(find(s, PNPM).id, 'forget'));
	assert.deepEqual(holds(s), [PNPM], 'taken back, it holds again and the rest is what it was');
}));

test('nor when they have said the last of them again, in its own words or in others: the one before it is no less turned down, until they say that (K133)', async (t) => {
	for (const [how, back] of [['its own words', SAID], ['others', OTHER]] as const) for (const theirs of [false, true]) await t.test(`${how}${theirs ? ', and the other again after that' : ''}`, using((s) => {
		say(s, 1, PNPM); say(s, 2, SAID, PNPM);
		s.act(find(s, SAID).id, 'forget');
		learn(s, summary(5, back), [{ content: back }], {}, undefined, undefined, `${back}.`);
		assert.deepEqual(holds(s), [back]);
		if (theirs) say(s, 8, PNPM, back); else learn(s, summary(10, PNPM), [{ content: PNPM, names: back }]);
		assert.deepEqual(holds(s), [theirs ? PNPM : back]);
	}));
});

test('the old value they typed again since is the last they said, though it is learned from only when what had taken its place is forgotten', async (t) => {
	// With a number: without one, two values of a thing share all other words, and the one may go with the other (K35).
	const A = 'The staging database listens on port 7443', A2 = 'Port 7443 is where the staging database listens', A3 = 'Connect to the staging database on port 7443', B = 'The staging database listens on port 7444', C = 'The staging database listens on port 7445';
	const last: [string, number, string, ((s: MemoryStore) => void)?, string?][] = [
		['typed since', 30, A3], ['typed before', 15, ''],
		// As it would be, learned in time: what they said after it is what they forgot.
		['and B said once more', 30, '', (s) => say(s, 35, B)], ['and C after that', 30, '', (s) => say(s, 35, C, B), C]];
	for (const how of ['typed', 'put right', 'put right, in two wordings']) for (const [when, minute, left, then, goes = B] of last) await t.test(`${how}: ${when}`, using((s) => {
		if (how.endsWith('wordings')) learn(s, summary(10, A2), [{ content: A, names: A2 }]); else say(s, 10, A);
		tick(typed(20, ''));
		if (how === 'typed') say(s, 20, B, A); else s.act(find(s, A).id, 'correct', B);
		const waits = typed(minute, `From now on: ${A3}.`);
		s.capture(waits);
		then?.(s);
		tick(typed(40, ''));
		s.act(find(s, goes).id, 'forget');
		assert.deepEqual(holds(s), []);
		const run = s.beginEvolution(waits.id, true);
		if (run) s.finishEvolution(run, [{ kind: 'preference', content: A3 }], 'model');
		assert.deepEqual(holds(s), left ? [left] : []);
	}));
});

test('nor does it come back so from a summary or from what a program typed, nor what was forgotten itself, in any wording of it', async (t) => {
	const A = 'The staging database listens on port 7443', B = 'The staging database listens on port 7444', ZH = '预发布库的端口是 7444';
	const waiting: [string, Source, string][] = [['a summary', summary(30, A), A], ['a program', typed(30, `From now on: ${A}.`, { automated: true }), A], ['the other wording', typed(30, `以后记住：${ZH}。`), ZH]];
	for (const [what, waits, content] of waiting) await t.test(what, using((s) => {
		say(s, 10, A); say(s, 20, B, A);
		learn(s, summary(25, ZH), [], { [ZH]: B });
		assert.deepEqual(holds(s), [B]);
		tick(waits);
		s.capture(waits, { earliest: () => Date.parse(at(29)) });
		tick(typed(40, ''));
		s.act(find(s, B).id, 'forget');
		const run = s.beginEvolution(waits.id, true);
		assert.equal(run?.source.content.includes(content) ?? false, false, 'nor is it sent');
		if (run) s.finishEvolution(run, [{ kind: 'preference', content }], 'model');
		assert.deepEqual(holds(s), []);
	}));
});

test('a correction turns down what the record had been until then, not what the person says it is', using((s) => {
	say(s, 1, SAID); say(s, 2, PNPM, SAID);
	s.act(find(s, PNPM).id, 'correct', YARN);
	for (const [n, line] of [SAID, PNPM].entries()) learn(s, summary(10 + n, line), [{ content: line }], {}, 0);
	assert.deepEqual(holds(s), [YARN]);
	learn(s, summary(20, 'Packages of the Atlas repository come through yarn'), [], { 'Packages of the Atlas repository come through yarn': YARN });
	assert.deepEqual(holds(s), [YARN]);
}));

test('what has the very same words, in another order, goes with a forget, a correction and a "wrong", whoever said it; what has others does not', async (t) => {
	const shuffled = 'With npm the Atlas repository installs its packages';
	for (const theirs of [false, true]) for (const turn of ['forget', 'correct', 'wrong'] as const) await using((s) => {
		say(s, 1, SAID);
		if (theirs) say(s, 3, shuffled); else learn(s, summary(10, shuffled));
		assert.equal(holds(s).length, 2, 'fixture');
		const event = turn === 'wrong' ? s.feedback(find(s, SAID).id, 'incorrect') : s.act(find(s, SAID).id, turn, turn === 'correct' ? YARN : undefined);
		assert.deepEqual(holds(s), turn === 'correct' ? [YARN] : [], turn);
		assert.ok([SAID, shuffled].every((line) => (s as unknown as { isBlocked(scope: string, hash: string): boolean }).isBlocked('/p', fingerprint(line))), 'nor is either filed again');
		s.undo(event!);
		assert.deepEqual(holds(s), [SAID, shuffled].sort(), 'and comes back with it');
		say(s, 12, 'The Atlas repository gets its packages from npm');
		s.act(find(s, SAID).id, 'forget');
		assert.deepEqual(holds(s), ['The Atlas repository gets its packages from npm'], 'shown to the person, and left alone');
	})(t);
	const record = (content: string) => ({ id: content, kind: 'fact', content, scope: '/p' }) as unknown as DurableMemory;
	assert.equal(sameWords(record(SAID), record(shuffled)), true);
	for (const [one, other] of [['Atlas 仓库用 npm 装包', 'Atlas 仓库装包用的是 npm'], ['提交信息用中文写', '用中文写提交信息'], ['Installing packages with npm', 'npm installs the packages'], ['Releases go out on Mondays.', 'Releases go out Mondays']] as const)
		assert.equal(sameWords(record(one), record(other)), true, other);
	for (const [one, other] of [['Run the tests before the deploy', 'Run the deploy before the tests'], ['Copy the database from staging to production', 'Copy the database from production to staging'], ['Atlas 仓库先测试再部署', 'Atlas 仓库先部署再测试'], ['装包用 npm 不用 pnpm', '装包用 pnpm 不用 npm'],
		['The walrus rack stands in row A', 'The walrus rack stands in row B'], ['Fix the failing tests on Fridays', 'Describe the failing tests on Fridays'], ['The shop is served over http', 'The shop is served over https'], ['Atlas 仓库覆盖 Nimbus 的配置', 'Nimbus 仓库覆盖 Atlas 的配置'], ['The Atlas build waits on Nimbus', 'The Nimbus build waits on Atlas'], ['机柜 walrus 在 A 排', '机柜 walrus 在 B 排'],
		['文档用中文，注释用英文', '文档用英文，注释用中文'], ['Use tabs in Python and spaces in Go', 'Use spaces in Python and tabs in Go'],
		['Wrap errors in results', 'Wrap results in errors'], ['Mount the config in the secret', 'Mount the secret in the config'], ['In reviews errors are warnings', 'In reviews warnings are errors'], ['Deploy the shop by Friday', 'Deploy the shop on Friday'],
		['删除用户的订单', '删除订单的用户'], ['集成测试被部署触发', '部署被集成测试触发'], ['集成测试把部署触发', '集成测试被部署触发'], ['A 组负责发布网页', '组负责发布网页'],
		['Only the release job writes the changelog', 'The release job writes only the changelog'], ['只在周五部署', '在周五只部署'], ['装包用 npm 不用 pnpm', '装包不用 npm 用 pnpm']] as const)
		assert.equal(sameWords(record(one), record(other)), false, other);
	for (const other of [PNPM, `${SAID} and bun`, 'The Atlas repository installs packages', 'The Atlas repository never installs packages with npm']) assert.equal(sameWords(record(SAID), record(other)), false, other);
});

test('put right in the words of its twin there is one record with them, and said once more it is in use', using((s) => {
	const shuffled = 'With npm the Atlas repository installs its packages';
	say(s, 1, SAID); say(s, 3, shuffled);
	s.act(find(s, SAID).id, 'correct', shuffled);
	assert.deepEqual(holds(s), [shuffled]);
	learn(s, summary(10, shuffled, OTHER), [], { [OTHER]: shuffled });
	say(s, 11, shuffled);
	assert.deepEqual(holds(s), [shuffled]);
}));

test('turned down was the thing, until they say it again, as another kind of record too: it is evidence again', using((s) => {
	say(s, 1, SAID); say(s, 2, PNPM, SAID);
	s.act(find(s, PNPM).id, 'forget');
	assert.deepEqual(gone(s), [SAID, PNPM]);
	learn(s, typed(20, `From now on: ${SAID}.`), [{ content: SAID, kind: 'decision' }]);
	assert.deepEqual(holds(s), [SAID]);
	assert.deepEqual(gone(s), [PNPM]);
}));

// Two wordings with next to nothing in common: no rule that goes by words finds one from the other.
const MONDAYS = 'Releases go out on Mondays', SHIP = 'We ship every Monday', THURSDAYS = 'Releases go out on Thursdays';
const gone = (s: MemoryStore) => [SAID, PNPM, MONDAYS, SHIP, THURSDAYS, 'Every Thursday is for shipping'].filter((content) => s.textsTurnedDown()({ scope: '/p', content }));

test('put right, each wording it had by then is turned down: of a draft that went into it, and of the line learning took it from; one that goes into it later is not', using((s) => {
	say(s, 1, MONDAYS); learn(s, summary(2, SHIP), [], { [SHIP]: MONDAYS });
	const event = s.act(find(s, MONDAYS).id, 'correct', THURSDAYS);
	assert.deepEqual(gone(s), [MONDAYS, SHIP]);
	learn(s, summary(10, 'Every Thursday is for shipping'), [], { 'Every Thursday is for shipping': THURSDAYS });
	assert.deepEqual([holds(s), gone(s)], [[THURSDAYS], [MONDAYS, SHIP]]);
	s.undo(event);
	assert.deepEqual(gone(s), [THURSDAYS, 'Every Thursday is for shipping'], 'taken back, it is the other way round');
}));

test('the same of the line a record was worded from', using((s) => {
	learn(s, summary(2, SHIP), [{ content: MONDAYS, names: SHIP }]);
	s.act(find(s, MONDAYS).id, 'correct', THURSDAYS);
	assert.deepEqual([holds(s), gone(s)], [[THURSDAYS], [MONDAYS, SHIP]]);
}));

test('what says it in the words of any of its wordings is shown to the person; said again in one of them, by them, it is said in all, and by a summary it counts for the one record', using((s) => {
	const theirs = 'We ship the shop every Monday', again = (minute: number, line: string, said: string) => {
		const from = summary(minute, line); tick(from);
		s.capture(from, { earliest: () => Date.parse(at(minute - 1)), said: () => [{ text: said, at: Date.parse(at(minute)) - 20_000 }] });
		const run = s.beginEvolution(from.id, true);
		if (run) s.finishEvolution(run, [{ kind: 'preference', content: line }], 'model');
	};
	say(s, 1, MONDAYS); learn(s, summary(2, SHIP), [], { [SHIP]: MONDAYS }); say(s, 3, theirs);
	learn(s, summary(5, SHIP));
	assert.deepEqual([holds(s), seenOf(find(s, MONDAYS)).length], [[MONDAYS, theirs].sort(), 3]);
	assert.deepEqual(s.stillSaid(s.act(find(s, MONDAYS).id, 'forget')).map((m) => m.content), [theirs]);
	s.act(find(s, theirs).id, 'forget');
	again(10, MONDAYS, 'look at the release notes');
	assert.deepEqual(holds(s), []);
	again(20, MONDAYS, 'we ship every Monday');
	assert.deepEqual(holds(s), [MONDAYS]);
}));

test('an undo of the learning that put a wording into a record takes back where it was said too', using((s) => {
	say(s, 1, MONDAYS);
	const { event } = learn(s, summary(2, SHIP), [], { [SHIP]: MONDAYS });
	// It counts as said again there, though by its own words nothing in that summary spoke of it.
	assert.deepEqual([seenOf(find(s, MONDAYS)).length, find(s, MONDAYS).reinforcedAt], [2, at(2)]);
	s.undo(event!);
	assert.deepEqual([holds(s), seenOf(find(s, MONDAYS)).length], [[MONDAYS, SHIP], 1]);
}));

test('a reply that was not asked for it puts nothing together, and two that each name the other leave one', using((s) => {
	say(s, 1, MONDAYS); learn(s, summary(2, SHIP));
	const { run } = learn(s, typed(3, `From now on: ${SAID}, and releases still go out on Mondays.`), [{ content: SAID }], { [SHIP]: MONDAYS });
	assert.ok(run!.candidates.some((m) => m.content === SHIP), 'fixture: it was shown');
	assert.deepEqual([run!.same, holds(s)], [undefined, [MONDAYS, SHIP, SAID].sort()]);
	learn(s, summary(10, DRAFT, OTHER), [], { [DRAFT]: OTHER, [OTHER]: DRAFT });
	assert.deepEqual(holds(s), [MONDAYS, SHIP, SAID, OTHER].sort());
}));

test('a twin in other order that is pinned, or that the person said is not theirs, does not go along', using((s) => {
	const shuffled = 'With npm the Atlas repository installs its packages';
	say(s, 1, SAID); learn(s, summary(2, shuffled));
	s.act(find(s, shuffled).id, 'pin');
	assert.deepEqual(s.stillSaid(s.act(find(s, SAID).id, 'forget')).map((m) => m.content), [shuffled]);
	assert.deepEqual(holds(s), [shuffled]);
	say(s, 3, MONDAYS); say(s, 4, 'On Mondays releases go out');
	assert.ok(sameWords(find(s, MONDAYS), find(s, 'On Mondays releases go out')), 'fixture');
	s.notMine([find(s, 'On Mondays releases go out').id]);
	s.act(find(s, MONDAYS).id, 'forget');
	assert.deepEqual(holds(s), ['On Mondays releases go out', shuffled]);
	// Nor does learning put that one into another, or another into it: what was said there is not theirs to count.
	say(s, 5, THURSDAYS); say(s, 6, 'Every Thursday is for shipping');
	s.notMine([find(s, 'Every Thursday is for shipping').id]);
	const { run } = learn(s, summary(7, 'Shipping is on Thursdays, releases too'), [], { 'Every Thursday is for shipping': THURSDAYS });
	assert.ok(run!.candidates.some((m) => m.content === 'Every Thursday is for shipping'), 'fixture: it was shown');
	assert.ok(holds(s).includes('Every Thursday is for shipping'));
}));

test('turned down while a summary waited: the line that says it is not learned, and its draft goes with it; its other lines stay', using((s) => {
	say(s, 1, SAID);
	const other = 'Releases go out on Fridays', again = 'Packages of the Atlas repository: npm installs those';
	const from = summary(10, again, other);
	tick(from);
	s.capture(from, { earliest: () => Date.parse(at(9)) });
	s.act(find(s, SAID).id, 'forget');
	assert.deepEqual(holds(s), [other, again].sort(), 'what says it in other words is shown to the person and left alone');
	const run = s.beginEvolution(from.id, true)!;
	assert.ok(!run.source.content.includes(again) && run.source.content.includes(other));
	assert.ok(!run.candidates.some((m) => m.content === again), 'nor is it sent with the records');
	assert.deepEqual(holds(s), [other]);
}));

test('a value that went with the one that took its place is turned down by what says that itself, not by all that is near it', using((s) => {
	const near = 'The docs site is built from npm packages';
	say(s, 1, SAID); say(s, 2, PNPM, SAID);
	s.act(find(s, PNPM).id, 'forget');
	const { run } = learn(s, summary(10, near, SAID), [], {}, 0);
	assert.deepEqual([run!.source.content.includes(near), run!.source.content.includes(SAID)], [true, false]);
}));

test('a draft that waited stays where it names something of its own, says the opposite, or was held right', using((s) => {
	const was = 'The staging database listens on its own port', own = 'The staging cache listens on the port of the staging database', never = 'Never push to the main branch at night', no = 'Push to the main branch at night';
	say(s, 1, was); say(s, 2, never);
	const from = summary(10, own, no);
	tick(from);
	s.capture(from, { earliest: () => Date.parse(at(9)) });
	s.act(find(s, was).id, 'forget'); s.act(find(s, never).id, 'forget');
	assert.equal(s.beginEvolution(from.id, true), undefined, 'fixture: their lines go, and it has no other');
	assert.deepEqual(holds(s), [own, no].sort());
	const right = 'Packages of the Atlas repository: npm installs those', later = summary(30, right);
	say(s, 20, SAID); tick(later); s.capture(later, { earliest: () => Date.parse(at(29)) });
	s.feedback(find(s, right).id, 'accurate');
	s.act(find(s, SAID).id, 'forget');
	assert.equal(s.beginEvolution(later.id, true), undefined, 'fixture: its line goes');
	assert.ok(holds(s).includes(right));
}));

test('a twin that the model wrote from a summary is shown and asked for like a draft, to what the person types and to a later summary', async (t) => {
	// "Atlas" is all the two have in common: in a store of an older release nothing ever told that they are the same.
	const WROTE = 'Dependencies of Atlas are fetched by npm';
	const anew = (s: MemoryStore, minute: number, line: string) => learn(s, summary(minute, line), [{ content: `${line}.`, names: line }]);
	for (const theirs of [true, false]) for (const by of [typed, summary]) await using((s) => {
		if (theirs) say(s, 1, SAID); else anew(s, 1, SAID);
		anew(s, 2, WROTE);
		const first = theirs ? SAID : `${SAID}.`, source = by(10, by === typed ? `From now on: ${PNPM}.` : PNPM);
		s.capture(source);
		const run = s.beginEvolution(source.id)!;
		assert.ok([first, `${WROTE}.`].every((c) => run.candidates.some((m) => m.content === c)), 'both shown');
		assert.equal(run.twice, true);
	})(t);
	// A summary that names only the twin is shown what the person said, which holds against the change.
	await using((s) => {
		say(s, 1, SAID); anew(s, 2, WROTE);
		const source = summary(10, 'Dependencies are fetched by pnpm');
		s.capture(source);
		const run = s.beginEvolution(source.id)!;
		assert.deepEqual([run.candidates.some((m) => m.content === SAID), run.twice], [true, true]);
	})(t);
	// Of two that the person said a summary can change neither: no word on it, and the one it does not name is left out.
	await using((s) => {
		say(s, 1, SAID); say(s, 2, MONDAYS); say(s, 3, 'Planning is for Mondays');
		const run = learn(s, summary(10, 'Releases go out from the Atlas repository, which installs packages with npm')).run!;
		assert.deepEqual(run.candidates.filter((m) => m.sourceEntryId !== 'compact:c10:1').map((m) => m.content).sort(), [SAID, MONDAYS].sort());
		assert.equal(run.twice, undefined);
	})(t);
});

test('what a program typed is no statement of the person\'s: a summary may change it (K33)', using((s) => {
	learn(s, typed(1, `From now on: ${SAID}.`, { automated: true }), [{ content: SAID }]);
	assert.equal(find(s, SAID).evidence!.basis, 'summary');
	learn(s, summary(10, PNPM), [{ content: PNPM, names: SAID }, { content: PNPM, names: PNPM }]);
	assert.deepEqual(holds(s), [PNPM]);
}));

test('the reply: pairs of ids, and anything else under that key is set aside without a word on the claims', () => {
	const reply = (same: unknown) => parseMemoryOutput(JSON.stringify({ memories: [{ kind: 'fact', content: 'The office has two floors.' }], same }));
	assert.deepEqual(reply({ a: 'b', c: 'd' }).same, [{ id: 'a', as: 'b' }, { id: 'c', as: 'd' }]);
	for (const bad of [undefined, null, [], 'a', 3, { a: 1, ' ': 'b', c: ' ', d: null, e: 'x'.repeat(1000) }]) { const parsed = reply(bad); assert.deepEqual([parsed.same, parsed.claims.length], [[], 1], JSON.stringify(bad)); }
});

test('and where the reply puts one of them out of use for another value, the other goes with it', async (t) => {
	const NOW = 'Packages are installed with pnpm now, no longer with npm';
	for (const [named, draft, whole] of [[SAID, DRAFT, SAID], [DRAFT, SAID, DRAFT], [SAID, SAID, DRAFT], [DRAFT, DRAFT, SAID]] as const) await t.test(`${named}: ${draft}`, using((s) => {
		learn(s, summary(1, SAID)); learn(s, summary(5, DRAFT));
		learn(s, summary(20, NOW), [{ content: PNPM, names: named }], { [draft]: whole });
		assert.deepEqual(holds(s), [NOW, PNPM].sort());
	}));
	// Not one said after this summary's conversation: that is the last that was said of it.
	await t.test('said since', using((s) => {
		learn(s, summary(1, SAID)); learn(s, summary(30, DRAFT));
		tick(typed(40, ''));
		learn(s, { ...summary(20, NOW), id: 'compact:c41:1' }, [{ content: PNPM, names: SAID }], { [DRAFT]: SAID });
		assert.deepEqual(holds(s), [DRAFT, NOW].sort());
	}));
	// The reply may word a line of this source anew, or take it for a change: it is asked for no more than that the line goes. So what it
	// says instead is never filed as a wording of what the line was the same as: that would lose a change, and forget it with the other.
	for (const theirs of [false, true]) for (const since of [false, true]) for (const turned of [false, true]) await t.test(`its own line; ${theirs ? 'they said' : 'a summary has'} the other ${since ? 'since' : 'before'}${turned ? ', named first' : ''}`, using((s) => {
		const minute = since ? 30 : 1;
		if (theirs) say(s, minute, SAID); else learn(s, summary(minute, SAID));
		tick(typed(40, ''));
		learn(s, { ...summary(20, DRAFT), id: 'compact:c41:1' }, [{ content: PNPM, names: DRAFT }], turned ? { [SAID]: DRAFT } : { [DRAFT]: SAID });
		const stands = holds(s);
		assert.deepEqual([stands.includes(SAID), stands.includes(PNPM), stands.includes(DRAFT)], [theirs || since, !since, false]);
		assert.equal(find(s, PNPM)?.sameAs, undefined);
	}));
	// Of two that have it since, one goes under the other first. What the reply says instead gives way to the one that is left.
	await t.test('its own line, and two since', using((s) => {
		learn(s, summary(30, SAID)); learn(s, summary(35, OTHER));
		tick(typed(40, ''));
		learn(s, { ...summary(20, DRAFT), id: 'compact:c41:1' }, [{ content: PNPM, names: DRAFT }], { [SAID]: OTHER, [DRAFT]: SAID });
		assert.deepEqual([holds(s), find(s, PNPM).supersededBy], [[OTHER], find(s, OTHER).id]);
	}));
	// What it says instead is on record already: it gives way all the same, but not where the person said it.
	for (const theirs of [false, true]) await t.test(`its own line, for what ${theirs ? 'they said' : 'a summary had'} before`, using((s) => {
		if (theirs) say(s, 1, PNPM); else learn(s, summary(1, PNPM));
		learn(s, summary(30, SAID));
		tick(typed(40, ''));
		learn(s, { ...summary(20, DRAFT), id: 'compact:c41:1' }, [{ content: PNPM, names: DRAFT }], { [DRAFT]: SAID });
		assert.deepEqual(holds(s), [...(theirs ? [PNPM] : []), SAID].sort());
	}));
	// A summary written now of a conversation that was over before: in the very words of the one it is the same as, which was said since and
	// learned before it. That one stands, and the summary is learned from (K122).
	for (const theirs of [false, true]) for (const turned of [false, true]) await t.test(`its own line, in the words of the one ${theirs ? 'they said' : 'a summary had'} since${turned ? ', named first' : ''}`, using((s) => {
		if (theirs) say(s, 30, SAID); else learn(s, summary(30, SAID));
		learn(s, summary(40, DRAFT, OTHER), [{ content: SAID, names: DRAFT }], turned ? { [SAID]: DRAFT } : { [DRAFT]: SAID }, Date.parse(at(10)), Date.parse(at(20)));
		assert.deepEqual(holds(s), [OTHER, SAID].sort());
		assert.equal(find(s, DRAFT).status, 'forgotten');
	}));
});
