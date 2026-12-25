import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { MAX_TURN_BYTES, MemoryStore, type DurableMemory, type Source } from './memory-store.ts';
import { DEFAULT_DREAM_POLICY } from './dream-policy.ts';
import { runDream, summarize } from './dream.ts';
import { countsIn, HABIT_PROMPT, habitId, judgeHabits, parseHabitState, vouched } from './patterns.ts';
import { ENTRY_PROMPT } from './entry.ts';
import { earlier } from '../../scripts/eval-profile/earlier.ts';
import { passEntries } from '../../scripts/eval-profile/passed.ts';
import { awaiting, HELD_BACK, member, PROBE_WHY, UNVOUCHED } from './profile.ts';
import { mergeQuotes, MAX_QUOTES, quotable, quotesOf, validQuotes, verifyQuote } from './quality.ts';
import { parseMemoryOutput } from './output.ts';
import { judgeDream } from './dream-contract.ts';
import { fingerprint } from './privacy.ts';
import type { DreamContext, DreamGroup } from './dream-select.ts';
import type { CompleteMemory } from '../adapter/pi-api.ts';

// F17 (design doc "F17 实现约定" 1–11): what the resident block showed is written down when it is fixed
// (I-E1); in a session that showed a line, a summary's word for it counts only with the person's own words,
// found by the host in that session's turns (I-E2, I-E3), and so for a pattern claimed to replace that line;
// a pattern coming in on sessions that showed the block needs the person's words at least once (I-E4, rev
// 163); the turns are kept only for those sessions and only until learning is done (convention 7).
const host = { model: { provider: 'fake', id: 'model' } } as unknown as ExtensionContext;
/** Habits on and the block off; `RESIDENT`, below, has both on, as a standalone install does. */
const HABITS = { ...DEFAULT_DREAM_POLICY, resident: false };
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
function using(fn: (s: MemoryStore) => Promise<void> | void) {
	return async () => {
		const dir = mkdtempSync(join(tmpdir(), 'pme-echo-'));
		const s = new MemoryStore(dir);
		try { await fn(s); } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
	};
}
const said = (session: string, daysAgo: number, line: string): Source =>
	({ id: `compact:${session}:${daysAgo}`, scope: '/p', kind: 'summary', content: `## Constraints & Preferences\n- ${line}`, createdAt: ago(daysAgo) });
const work = (s: MemoryStore, from: number, n: number) => {
	for (let i = 0; i < n; i++) s.capture({ id: `user:w${from - i}:x`, scope: '/p', kind: 'user', content: 'go on', createdAt: ago(from - i) });
};
/** The source as stored, with what the store keeps beside it. */
const stored = (s: MemoryStore, id: string): Source & { state: string } => {
	const row = (s as unknown as { db: { prepare(q: string): { get(...a: unknown[]): Record<string, unknown> } } }).db
		.prepare('SELECT data, state FROM sources WHERE id=?').get(id);
	return { ...JSON.parse(String(row.data)), state: String(row.state) };
};
/** Learning a summary with nothing to add, giving `quote` for each of its own drafts. */
function learn(s: MemoryStore, id: string, quote?: string): string {
	const run = s.beginEvolution(id)!;
	const own = run.candidates.filter((m) => m.sourceEntryId === id);
	return s.finishEvolution(run, [], 'model', {}, undefined, [], quote ? own.map((m) => ({ id: m.id, text: quote })) : []);
}
const CHECK = { statement: 'Run the full check before opening a pull request', match: /check/iu };
/** A model that groups every record naming the check, and marks those matching `assistant` as the assistant's. */
const grouping = (assistant = /^$/u): CompleteMemory => async (_ctx, system, input) => {
	if (system === ENTRY_PROMPT) return { model: 'fake/model', text: passEntries(input) };
	if (system !== HABIT_PROMPT) return { model: 'fake/model', text: JSON.stringify({ operations: [] }) };
	const sent = JSON.parse(input) as { habits?: { id: string; statement: string }[]; records: { id: string; content: string }[] };
	const cites = sent.records.filter((r) => CHECK.match.test(r.content)).map((r) => r.id);
	const patterns = cites.length ? [{ statement: CHECK.statement, same: sent.habits?.find((h) => h.statement === CHECK.statement)?.id ?? null, cites,
		assistantSaid: sent.records.filter((r) => cites.includes(r.id) && assistant.test(r.content)).map((r) => r.id), replaces: null, category: 'process' }] : [];
	return { model: 'fake/model', text: JSON.stringify({ patterns, single: [] }) };
};
const dream = (s: MemoryStore, assistant?: RegExp) => runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete: grouping(assistant) });
const checkHabit = (s: MemoryStore) => s.readMemories().find((m) => m.habit && m.content === CHECK.statement);

test('a quote is the person\'s words found in the session\'s own turns: folded, whole words, long enough, not too long', () => {
	const turns = ['Please ALWAYS run `npm run check` before you open a PR.', '以后安装依赖都用 pnpm，不要用 npm 了'];
	assert.equal(verifyQuote('always run npm run check', turns), 'always run npm run check', 'case, quote marks and spacing are folded');
	assert.equal(verifyQuote('“Always run npm run check”', turns), '“Always run npm run check”');
	assert.equal(verifyQuote('ALWAYS RUN NPM RUN CHECK', turns), 'ALWAYS RUN NPM RUN CHECK', 'full-width folds too');
	assert.equal(verifyQuote('ways run npm run check', turns), undefined, 'a cut word is not the person\'s word');
	assert.equal(verifyQuote('always run npm test', turns), undefined, 'not said');
	assert.equal(verifyQuote('run check', turns), undefined, 'two words could be anywhere');
	assert.equal(verifyQuote('安装依赖都用 pnpm', turns), '安装依赖都用 pnpm', 'six CJK characters are enough, matched inside a run');
	assert.equal(verifyQuote('都用 pnpm', turns), undefined, 'two CJK characters and a word are not');
	// Kana is written without spaces like Han (F17 convention 4): a quote all in kana is matched inside a run too.
	assert.equal(verifyQuote('テストをかいてからコミット', ['いつもテストをかいてからコミットしてください']), 'テストをかいてからコミット', 'kana only, inside a run');
	assert.equal(verifyQuote('テストをかいてからプッシュ', ['いつもテストをかいてからコミットしてください']), undefined, 'kana not said');
	// Korean spaces its words: counted by words like Latin, never by characters, and matched between word boundaries (rev 179).
	const korean = ['커밋하기 전에 항상 테스트를 실행하세요'];
	assert.equal(quotable('항상 테스트를'), false, 'two Korean words are not enough, however many syllables');
	assert.equal(verifyQuote('항상 테스트를', korean), undefined);
	assert.equal(verifyQuote('항상 테스트를 실행하세요', korean), '항상 테스트를 실행하세요', 'three words are');
	assert.equal(verifyQuote('상 테스트를 실행하세요', korean), undefined, 'a cut word is not the person\'s word');
	assert.equal(verifyQuote(`always run npm run check ${'x '.repeat(100)}`, [`always run npm run check ${'x '.repeat(100)}`]), undefined, 'at most 200 characters');
	assert.equal(verifyQuote(42, turns), undefined);
	assert.equal(verifyQuote('always run npm run check', []), undefined, 'no turns, nothing found');
});

test('quotes on a record: one per session, the newest kept, at most as many as its sessions; read only on a summary\'s record', () => {
	const q = (session: string, text = 'use pnpm for installs') => ({ session, text });
	assert.deepEqual(mergeQuotes([q('a', 'old words said here')], [q('a', 'new words said here'), q('b')]), [q('a', 'new words said here'), q('b')]);
	assert.equal(mergeQuotes([], undefined), undefined);
	const many = Array.from({ length: MAX_QUOTES + 3 }, (_, i) => q(`s${i}`));
	assert.equal(mergeQuotes(many)!.length, MAX_QUOTES);
	assert.equal(mergeQuotes(many)![0]!.session, 's3', 'the oldest go first');
	assert.ok(validQuotes([q('a')]));
	for (const bad of [[], [q('a'), q('a')], [{ ...q('a'), extra: 1 }], [q('a', 'yes')], [q('')], many, 'x'])
		assert.equal(validQuotes(bad), false, JSON.stringify(bad));
});

test('the trace: what each session\'s block showed, written once, read by session', using((s) => {
	assert.equal(s.traced('s1'), false);
	s.traceResident('s1', []);
	assert.equal(s.traced('s1'), false, 'an empty block is no trace');
	s.traceResident('s1', [{ habit: 'h1', pattern: 'k1' }, { habit: 'h2', pattern: 'k2' }]);
	s.traceResident('s1', [{ habit: 'h1', pattern: 'k1' }], ago(-1));
	s.traceResident('s2', [{ habit: 'h2', pattern: 'k2' }]);
	assert.equal(s.traced('s1'), true);
	assert.deepEqual([...s.residentShown()].map(([k, v]) => [k, [...v].sort()]), [['s1', ['h1', 'h2', 'k1', 'k2']], ['s2', ['h2', 'k2']]]);
}));

test('what the echo rule costs a person: how often a shown line came up again in the same session, and how often with their own words', using(async (s) => {
	const none = { shown: 0, again: 0, own: 0 };
	assert.deepEqual(s.residentTally('local'), none);
	work(s, 96, 7);
	for (const [session, d] of [['s1', 50], ['s2', 42], ['s3', 35]] as const) s.capture(said(session, d, `Run the check before a PR (${session}).`));
	await dream(s);
	assert.deepEqual(s.residentTally('local'), none, 'no session has shown a block');
	const habit = checkHabit(s)!, line = [{ habit: habit.id, pattern: habit.habit!.key! }];
	for (const session of ['quoted', 'echoed', 'aside']) s.traceResident(session, line);
	s.traceResident('elsewhere', [{ habit: 'h2', pattern: 'k2' }]);
	s.traceResident('nothing-captured', line);
	s.traceResident('member', line);
	const turns = { turns: ['please run the check before a PR', 'please indent with tabs here'] };
	s.capture(said('quoted', 9, 'Run the check before a PR (quoted).'), turns);
	learn(s, 'compact:quoted:9', 'run the check before a PR');
	s.capture(said('echoed', 8, 'Run the check before a PR (echoed).'), turns);
	learn(s, 'compact:echoed:8', 'words nobody typed');
	// Words of theirs found for something else in a session that showed the line say nothing of the line.
	s.capture(said('aside', 7, 'The user indents with tabs.'), turns);
	learn(s, 'compact:aside:7', 'indent with tabs here');
	assert.equal(quotesOf(s.readMemories().find((m) => /tabs/u.test(m.content))!)?.length, 1, 'fixture: that quote is kept');
	// Its block showed another line: this one could not have been an echo there.
	s.capture(said('elsewhere', 6, 'Run the check before a PR (elsewhere).'), turns);
	learn(s, 'compact:elsewhere:6', 'run the check before a PR');
	s.capture({ ...said('member', 4, 'Run the check before a PR (member).'), scope: 'host:a' }, turns);
	assert.deepEqual(s.residentTally('local'), { shown: 4, again: 0, own: 0 }, 'a session counts once a dream has read its records');
	await dream(s);
	assert.deepEqual(s.residentTally('local'), { shown: 4, again: 2, own: 1 }, 'again: quoted and echoed; own: quoted');
	assert.deepEqual(s.residentTally('host:a'), { shown: 1, again: 0, own: 0 }, 'another owner\'s apart');
	s.disownSessions(['quoted']);
	assert.deepEqual(s.residentTally('local'), { shown: 3, again: 1, own: 0 }, 'a session marked not theirs is left out');
}));

test('that habits now stand in front of every session is to be said once for the store, whichever process asks first', using((s) => {
	const other = new MemoryStore(s.stateDir);
	try {
		assert.equal(s.takeResidentNotice(), true);
		assert.equal(s.takeResidentNotice(), false);
		assert.equal(other.takeResidentNotice(), false);
	} finally { other.close(); }
}));

test('the person\'s turns are kept only with a summary of a session that showed the block, redacted, bounded, and only until learning is done', using((s) => {
	const turns = ['Run npm run check before every pull request.', 'my token is sk-ant-abcdefghijklmnopqrstuvwx1234567890'];
	s.capture(said('s0', 3, 'Run the check first.'), { turns });
	assert.equal(stored(s, 'compact:s0:3').turns, undefined, 'no block in s0: nothing kept');
	s.traceResident('s1', [{ habit: 'h1', pattern: 'k1' }]);
	s.capture(said('s1', 2, 'Run the check first.'), { turns });
	s.capture({ id: 'user:s1:1:x', scope: '/p', kind: 'user', content: 'Run the check first.', createdAt: ago(2) }, { turns });
	s.capture({ ...said('s1', 1, 'Run the check first.'), automated: true }, { turns });
	const kept = stored(s, 'compact:s1:2').turns!;
	assert.equal(kept[0], turns[0]);
	assert.ok(!kept[1]!.includes('sk-ant-abc'), 'redacted');
	assert.equal(stored(s, 'user:s1:1:x').turns, undefined, 'never with the person\'s own statement');
	assert.equal(stored(s, 'compact:s1:1').turns, undefined, 'never with a session nobody typed in');
	// The newest that fit.
	s.capture(said('s1', 0, 'Run the check first.'), { turns: Array.from({ length: 40 }, (_, i) => `turn ${i} ${'w'.repeat(400)}`) });
	const long = stored(s, 'compact:s1:0').turns!;
	assert.ok(Buffer.byteLength(long.join('\n')) <= MAX_TURN_BYTES);
	assert.match(long.at(-1)!, /^turn 39 /u, 'the newest kept');
	assert.ok(long.length < 40);
	// An export has no source text, and what the person typed is no less that than the summary (usage.md).
	const exported = readFileSync(s.export().file, 'utf8');
	assert.ok(!exported.includes('before every pull request') && !exported.includes('turn 39'), 'the turns stay out of an export');
	assert.equal((JSON.parse(exported) as { sources: Record<string, unknown>[] }).sources.some((x) => 'turns' in x || 'content' in x), false);
	learn(s, 'compact:s1:2');
	assert.equal(stored(s, 'compact:s1:2').state, 'done');
	assert.equal(stored(s, 'compact:s1:2').turns, undefined, 'dropped once learned');
}));

test('learning keeps a quote only where the session\'s turns hold it, only on a summary\'s record, and says how many it kept', using((s) => {
	s.traceResident('s1', [{ habit: 'h1', pattern: 'k1' }]);
	s.capture(said('s1', 1, 'Always run npm run check before opening a pull request.'), { turns: ['please run npm run check before every pull request', 'ok'] });
	const run = s.beginEvolution('compact:s1:1')!;
	const draft = run.candidates.find((m) => m.sourceEntryId === 'compact:s1:1')!;
	s.finishEvolution(run, [
		{ kind: 'preference', content: 'The user wants npm run check run before pull requests.', quote: 'Run npm run check before every pull request!' },
		{ kind: 'preference', content: 'The user prefers yarn over npm for installs.', quote: 'always use yarn for installs' },
	], 'model', {}, undefined, [], [{ id: draft.id, text: 'run npm run check before every' }, { id: 'not-shown', text: 'please run npm run check' }]);
	const byContent = new Map(s.readMemories().map((m) => [m.content, m]));
	assert.deepEqual(byContent.get('The user wants npm run check run before pull requests.')!.quotes, [{ session: 's1', text: 'Run npm run check before every pull request!' }]);
	assert.equal(byContent.get('The user prefers yarn over npm for installs.')!.quotes, undefined, 'not in the turns: not kept');
	assert.deepEqual(byContent.get(draft.content)!.quotes, [{ session: 's1', text: 'run npm run check before every' }], 'the summary\'s own draft, by id');
	assert.match(s.history()[0]!.reason, /quotes kept=2, not found=1/u);
	// No turns (no block in the session): a quote is never kept, and the call is the one it always was.
	s.capture(said('s2', 1, 'Always run npm run check before opening a pull request, in s2.'), { turns: ['please run npm run check before every pull request'] });
	const plain = s.beginEvolution('compact:s2:1')!;
	assert.equal(plain.source.turns, undefined);
	s.finishEvolution(plain, [{ kind: 'preference', content: 'The user wants the check run in s2 sessions.', quote: 'please run npm run check' }], 'model');
	assert.equal(s.readMemories().find((m) => m.content === 'The user wants the check run in s2 sessions.')!.quotes, undefined);
}));

test('a learning reply\'s quotes are hints: a bad one is left out, never held against the claim or the reply', () => {
	const ok = parseMemoryOutput(JSON.stringify({ memories: [{ kind: 'preference', content: 'The user wants pnpm for installs.', quote: ' use pnpm for installs ' }], quotes: { a1: 'use pnpm here please' } }));
	assert.equal(ok.claims[0]!.quote, 'use pnpm for installs');
	assert.deepEqual(ok.quotes, [{ id: 'a1', text: 'use pnpm here please' }]);
	for (const quote of [42, '', 'x'.repeat(201), null]) {
		const out = parseMemoryOutput(JSON.stringify({ memories: [{ kind: 'preference', content: 'The user wants pnpm for installs.', quote }] }));
		assert.equal(out.dropped.length, 0, JSON.stringify(quote));
		assert.equal(out.claims[0]!.quote, undefined);
	}
	for (const quotes of [['a'], 'x', { a1: 3 }, { '': 'use pnpm here please' }]) {
		const out = parseMemoryOutput(JSON.stringify({ memories: [], quotes }));
		assert.deepEqual(out.quotes, [], JSON.stringify(quotes));
	}
});

test('counting in a session with the block: who said it, and whether that session showed the line or the one it would replace', () => {
	const shown = new Map([['b1', new Set(['k1', habitId('local', 'k1')])], ['b2', new Set(['k2', habitId('local', 'k2')])]]);
	const summary = { evidence: { basis: 'summary', method: 'local', sourceId: 'x', at: ago(1) } } as DurableMemory;
	const stated = { evidence: { basis: 'user_statement', method: 'model', sourceId: 'x', at: ago(1) } } as DurableMemory;
	const quoted = { ...summary, quotes: [{ session: 'b1', text: 'run the check first please' }] } as DurableMemory;
	const k1 = { shown, key: 'k1', owner: 'local' };
	assert.equal(countsIn(summary, 'none', k1), true, 'no block in that session: counted as ever');
	assert.equal(countsIn(stated, 'b1', k1), true, 'the person\'s own statement counts');
	assert.equal(countsIn(quoted, 'b1', k1), true, 'their words found in that session count');
	assert.equal(countsIn(summary, 'b1', k1), false, 'the line was shown there (a member, or one coming back after it left): the summary may be its echo');
	assert.equal(countsIn(summary, 'b2', k1), true, 'that block showed another line: counted, member or not');
	const k9 = { shown, key: 'k9', owner: 'local', replaces: [habitId('local', 'k2')] };
	assert.equal(countsIn(summary, 'b2', k9), false, 'claimed to replace the line b2 showed: held to that line\'s rule');
	assert.equal(countsIn(quoted, 'b2', k9), false, 'a quote counts only in its own session');
	assert.equal(countsIn(summary, 'b1', k9), true);
});

test('coming in on sessions that showed the block takes the person\'s words at least once, whichever session', () => {
	const shown = new Map([['b1', new Set(['k1'])], ['b2', new Set(['k1'])]]);
	const summary = { evidence: { basis: 'summary', method: 'local', sourceId: 'x', at: ago(1) } } as DurableMemory;
	const stated = { evidence: { basis: 'user_statement', method: 'model', sourceId: 'x', at: ago(1) } } as DurableMemory;
	const quoted = (session: string) => ({ ...summary, quotes: [{ session, text: 'run the check first please' }] }) as DurableMemory;
	assert.equal(vouched([[summary, [['n1', '2026-01-01'], ['n2', '2026-01-02']]]], shown), true, 'no session with the block: as before');
	assert.equal(vouched([[summary, [['b1', '2026-01-01'], ['n2', '2026-01-02']]]], shown), false, 'a summary alone, one session with the block');
	assert.equal(vouched([[summary, [['b1', '2026-01-01']]], [stated, [['n2', '2026-01-02']]]], shown), true, 'one record of the person\'s own words');
	assert.equal(vouched([[summary, [['b1', '2026-01-01']]], [quoted('b2'), [['b2', '2026-01-02']]]], shown), true, 'one quote of theirs, in a session it counts');
	assert.equal(vouched([[summary, [['b1', '2026-01-01']]], [quoted('b9'), [['b2', '2026-01-02']]]], shown), false, 'a quote from a session it does not count is no word of theirs here');
	assert.equal(vouched([[summary, [['b1', '2026-01-01']]], [stated, []]], shown), false, 'a statement that counts nowhere');
});

test('a verified quote outweighs the habit call\'s "the assistant said it"', () => {
	const input = { labels: new Map([['r1', 'id1'], ['r2', 'id2']]), habits: new Map<string, string>() };
	const reply = JSON.stringify({ patterns: [{ statement: 'Use pnpm for every install', cites: ['r1', 'r2'], assistantSaid: ['r1', 'r2'] }] });
	assert.equal(judgeHabits(reply, input).found.length, 0);
	assert.deepEqual(judgeHabits(reply, { ...input, quoted: new Set(['id1']) }).found[0]!.cites, ['id1']);
});

test('coming in after the block: what it rests on counts, but it waits for the person\'s words, and the wait is reported', using(async (s) => {
	work(s, 140, 7);
	const sessions = [['s1', 60], ['s2', 53], ['s3', 46], ['s4', 39]] as const;
	// Each session showed a block (another habit's line), so a summary there may be the block's echo.
	for (const [session] of sessions) s.traceResident(session, [{ habit: 'other', pattern: 'other' }]);
	for (const [session, d] of sessions) {
		s.capture(said(session, d, `Run npm run check before a pull request (${session}).`), { turns: [`run npm run check before a pull request (${session})`] });
		learn(s, `compact:${session}:${d}`);
	}
	const report = await dream(s);
	assert.equal(checkHabit(s), undefined, 'no quote of theirs anywhere: it does not come in');
	assert.equal(report.setAside[HELD_BACK], undefined, 'the block showed another line: every session counts');
	assert.equal(report.setAside[UNVOUCHED], 1);
	assert.equal(parseHabitState(s.habitState())!.patterns.length, 1, 'still a pattern, its records kept');
	// Said once in the person's own words, in a new session: it comes in, on all of them.
	s.traceResident('s5', [{ habit: 'other', pattern: 'other' }]);
	s.capture(said('s5', 12, 'Run npm run check before a pull request (s5).'), { turns: ['run npm run check before a pull request please'] });
	learn(s, 'compact:s5:12', 'run npm run check before a pull request');
	work(s, 20, 7); // the clock settles its next version
	const again = await dream(s);
	assert.equal(checkHabit(s)?.habit?.sessions, 5);
	assert.ok(checkHabit(s)?.profile);
	assert.equal(again.setAside[UNVOUCHED], undefined);
}));

test('coming in on the person\'s words found once, and a member that the block showed renewed only with them', using(async (s) => {
	work(s, 140, 7);
	const sessions = [['s1', 60], ['s2', 53], ['s3', 46], ['s4', 39]] as const;
	for (const [session] of sessions) s.traceResident(session, [{ habit: 'other', pattern: 'other' }]);
	for (const [session, d] of sessions) {
		s.capture(said(session, d, `Run npm run check before a pull request (${session}).`), { turns: [`always run npm run check before a pull request (${session})`] });
		learn(s, `compact:${session}:${d}`, session === 's2' ? 'run npm run check before a pull request' : undefined);
	}
	const report = await dream(s);
	const habit = checkHabit(s)!;
	assert.ok(habit?.profile, 'joins');
	assert.equal(habit.habit!.sessions, 4);
	assert.equal(report.setAside[HELD_BACK], undefined);
	assert.equal(report.setAside[UNVOUCHED], undefined);
	// Now a member: two later sessions show its line. A summary there says it again without the person's words,
	// one more says it with them, and one session whose block did not show it says it too.
	const key = parseHabitState(s.habitState())!.patterns[0]!.key;
	for (const session of ['e1', 'e2']) s.traceResident(session, [{ habit: habit.id, pattern: key }]);
	s.traceResident('e3', [{ habit: 'other', pattern: 'other' }]);
	s.capture(said('e1', 12, 'Run npm run check before a pull request (e1).'), { turns: ['thanks'] });
	learn(s, 'compact:e1:12');
	s.capture(said('e2', 10, 'Run npm run check before a pull request (e2).'), { turns: ['and run npm run check before a pull request'] });
	learn(s, 'compact:e2:10', 'run npm run check before a pull request');
	s.capture(said('e3', 8, 'Run npm run check before a pull request (e3).'));
	learn(s, 'compact:e3:8');
	work(s, 20, 7); // the clock settles its next version
	const again = await dream(s);
	assert.equal(checkHabit(s)!.habit!.sessions, 6, 'e2 (quoted) and e3 (line not shown) count; e1 does not');
	assert.equal(again.setAside[HELD_BACK], 1);
}));

/** A member (the check) with no block anywhere, then four sessions whose block showed `shows` saying the lint
 * is what is wanted now, `quoted` of them with the person's words; the habit call claims the lint replaces it. */
async function replacing(s: MemoryStore, shows: 'check' | 'other', quoted: readonly string[]) {
	work(s, 140, 7);
	for (const [session, d] of [['s1', 60], ['s2', 53], ['s3', 46], ['s4', 39]] as const) {
		s.capture(said(session, d, `Run npm run check before a pull request (${session}).`));
		learn(s, `compact:${session}:${d}`);
	}
	await dream(s);
	const check = checkHabit(s)!;
	assert.ok(check.profile, 'joined with no block anywhere');
	const key = parseHabitState(s.habitState())!.patterns[0]!.key;
	for (const [session, d] of [['e1', 18], ['e2', 15], ['e3', 12], ['e4', 9]] as const) {
		s.traceResident(session, shows === 'check' ? [{ habit: check.id, pattern: key }] : [{ habit: 'other', pattern: 'other' }]);
		s.capture(said(session, d, `Run the lint before a pull request now (${session}).`), { turns: ['from now on run the lint before a pull request'] });
		learn(s, `compact:${session}:${d}`, quoted.includes(session) ? 'run the lint before a pull request' : undefined);
	}
	work(s, 20, 7);
	const model: CompleteMemory = async (_ctx, system, input) => {
		if (system === ENTRY_PROMPT) return { model: 'fake/model', text: passEntries(input) };
	if (system !== HABIT_PROMPT) return { model: 'fake/model', text: JSON.stringify({ operations: [] }) };
		const sent = JSON.parse(input) as { habits?: { id: string; statement: string }[]; records: { id: string; content: string }[] };
		const cites = sent.records.filter((r) => /lint/iu.test(r.content)).map((r) => r.id);
		const old = sent.habits?.find((h) => h.statement === CHECK.statement)?.id ?? null;
		return { model: 'fake/model', text: JSON.stringify({ single: [], patterns: cites.length
			? [{ statement: 'Run the lint before opening a pull request', same: null, cites, assistantSaid: [], replaces: old, category: 'process' }] : [] }) };
	};
	return runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete: model });
}
const lintHabit = (s: MemoryStore) => s.readMemories().find((m) => m.habit && /lint/u.test(m.content) && m.status !== 'forgotten');

test('a pattern claimed to replace a line counts the sessions that showed that line only with the person\'s words', using(async (s) => {
	const report = await replacing(s, 'check', ['e3', 'e4']);
	assert.equal(report.setAside[HELD_BACK], 2, 'e1 and e2 showed the line it would replace, with no words of the person\'s');
	assert.ok(checkHabit(s)?.profile, 'two sessions are not enough: the older one stays');
	assert.equal(lintHabit(s), undefined);
}));

test('a replacement on sessions that showed other lines comes in on the person\'s words once, and waits without them', using(async (s) => {
	const waits = await replacing(s, 'other', []);
	assert.equal(waits.setAside[HELD_BACK], undefined, 'the block did not show the line it replaces: every session counts');
	assert.equal(waits.setAside[UNVOUCHED], 1);
	assert.ok(checkHabit(s)?.profile, 'the older one stays');
	assert.equal(lintHabit(s), undefined);
}));

test('a replacement with the person\'s words once takes the older line\'s place', using(async (s) => {
	const done = await replacing(s, 'other', ['e2']);
	assert.equal(done.setAside[UNVOUCHED], undefined);
	assert.ok(lintHabit(s)?.profile, 'joined');
	assert.equal(lintHabit(s)!.habit!.sessions, 4);
	assert.equal(checkHabit(s)?.status, 'forgotten', 'replaced');
	assert.equal(checkHabit(s)?.supersededBy, lintHabit(s)!.id);
}));

test('without a trace nothing changes: sessions from before blocks were traced, or with the block off, count as before', using(async (s) => {
	work(s, 96, 7);
	for (const [session, d] of [['s1', 25], ['s2', 18], ['s3', 11], ['s4', 4]] as const) {
		s.capture(said(session, d, `Run npm run check before a pull request (${session}).`), { turns: ['anything'] });
		assert.equal(stored(s, `compact:${session}:${d}`).turns, undefined);
		learn(s, `compact:${session}:${d}`);
	}
	await dream(s);
	assert.ok(checkHabit(s)?.profile);
}));

test('a dream merge keeps the person\'s words of every record it merges', () => {
	const at = ago(3);
	const rec = (content: string, quotes: DurableMemory['quotes'], updatedAt: string): DurableMemory => ({ id: fingerprint(content), kind: 'preference', content, scope: '/p',
		sourceEntryId: 'compact:s1:a', createdAt: updatedAt, updatedAt, revision: 1, layer: 'durable', status: 'provisional',
		evidence: { basis: 'summary', method: 'local', sourceId: 'compact:s1:a', at: updatedAt }, ...(quotes ? { quotes } : {}) });
	const a = rec('Run npm run check before a pull request.', [{ session: 's1', text: 'run npm run check first' }], ago(4));
	const b = rec('Run npm run check before opening pull requests.', [{ session: 's2', text: 'npm run check before the PR' }], at);
	const group: DreamGroup = { type: 'similar', scope: '/p', ids: [a.id, b.id], debt: 10, reasons: [] };
	const ctx: DreamContext = { now: Date.now(), pendingTargets: new Set(), recentlyChanged: new Set(), seen: new Map(), latestVersion: new Map() };
	const { plans } = judgeDream(JSON.stringify({ operations: [{ op: 'merge', group: 'g1', ids: [a.id, b.id], kind: 'preference',
		content: 'Run npm run check before opening a pull request.', searchTerms: ['check', '检查'] }] }), new Map([['g1', group]]), new Map([[a.id, a], [b.id, b]]), ctx);
	const survivor = plans[0]!.changes.find((m) => m.status === 'provisional')!;
	assert.deepEqual(survivor.quotes, [{ session: 's1', text: 'run npm run check first' }, { session: 's2', text: 'npm run check before the PR' }]);
});

/** A summary's record in a session that showed the block, carrying the person's words found in its turns. */
const QUOTED = 'The user wants npm run check run before pull requests.';
function quotedRecord(s: MemoryStore): DurableMemory {
	s.traceResident('s1', [{ habit: 'h1', pattern: 'k1' }]);
	s.capture(said('s1', 3, 'Always run npm run check before opening a pull request.'), { turns: ['please run npm run check before every pull request'] });
	s.finishEvolution(s.beginEvolution('compact:s1:3')!, [{ kind: 'preference', content: QUOTED, quote: 'run npm run check before every pull request' }], 'model');
	const m = s.readMemories().find((r) => r.content === QUOTED)!;
	assert.deepEqual(m.quotes, [{ session: 's1', text: 'run npm run check before every pull request' }]);
	return m;
}

test('the person\'s words go with the summary: correcting the record drops them, and undoing the correction gives them back', using((s) => {
	const m = quotedRecord(s);
	const event = s.act(m.id, 'correct', 'The user wants npm test run before pull requests.');
	const corrected = s.readMemories().find((r) => r.id === m.id)!;
	assert.equal(corrected.evidence?.basis, 'manual_correction');
	assert.equal(corrected.quotes, undefined);
	s.undo(event);
	assert.deepEqual(s.readMemories().find((r) => r.id === m.id)!.quotes, m.quotes);
}));

test('the person saying it themselves takes the record over without its quotes: restated as it is, or another record replaced with its words', using((s) => {
	const m = quotedRecord(s);
	s.capture({ id: 'user:s2:1:x', scope: '/p', kind: 'user', content: 'Yes, always run npm run check before a PR.', createdAt: ago(1) });
	s.finishEvolution(s.beginEvolution('user:s2:1:x')!, [{ kind: 'preference', content: QUOTED, replaces: m.id }], 'model');
	const restated = s.readMemories().find((r) => r.content === QUOTED && r.status !== 'forgotten')!;
	assert.equal(restated.evidence?.basis, 'user_statement');
	assert.equal(restated.quotes, undefined);
}));

test('another record replaced with the quoted record\'s words, by the person: one write, the quotes dropped', using((s) => {
	const m = quotedRecord(s);
	s.capture({ id: 'user:s0:9:x', scope: '/p', kind: 'user', content: 'run the tests before PRs', createdAt: ago(9) });
	s.finishEvolution(s.beginEvolution('user:s0:9:x')!, [{ kind: 'preference', content: 'The user wants tests run before pull requests.' }], 'model');
	const other = s.readMemories().find((r) => r.content === 'The user wants tests run before pull requests.')!;
	s.capture({ id: 'user:s2:1:x', scope: '/p', kind: 'user', content: 'no: npm run check before pull requests', createdAt: ago(1) });
	s.finishEvolution(s.beginEvolution('user:s2:1:x')!, [{ kind: 'preference', content: QUOTED, replaces: other.id }], 'model');
	const now = s.readMemories().find((r) => r.id === m.id)!;
	assert.equal(now.evidence?.basis, 'user_statement');
	assert.equal(now.quotes, undefined);
}));

test('quotes left on a record that no longer rests on a summary (an older release corrected it) are read, never used, and dropped at the next write', using((s) => {
	const m = quotedRecord(s);
	const db = (s as unknown as { db: { prepare(q: string): { run(...a: unknown[]): unknown; get(...a: unknown[]): Record<string, unknown> } } }).db;
	const data = JSON.parse(String(db.prepare('SELECT data FROM memories WHERE id=?').get(m.id).data)) as DurableMemory;
	const older: DurableMemory = { ...data, content: 'The user wants npm test run before pull requests.', status: 'confirmed', revision: data.revision + 1,
		evidence: { basis: 'manual_correction', method: 'manual', sourceId: 'manual:x', at: new Date().toISOString() } };
	db.prepare('UPDATE memories SET data=?, hash=? WHERE id=?').run(JSON.stringify(older), fingerprint(older.content), m.id);
	(s as unknown as { cache: Map<string, unknown> }).cache.clear();
	const read = s.readMemories().find((r) => r.id === m.id)!;
	assert.deepEqual(read.quotes, m.quotes);
	assert.equal(quotesOf(read), undefined);
	assert.equal(quotesOf(m), m.quotes);
	assert.ok(s.history().length);
	s.act(m.id, 'pin');
	assert.equal(s.readMemories().find((r) => r.id === m.id)!.quotes, undefined);
}));

// F18 (architecture rev 166): a member that would leave only because F17 did not count the sessions that
// showed it goes out on probe instead; said again while out, it is back; silent, it leaves at the next version.
const RESIDENT = { ...HABITS, resident: true };
/** A member (the check) since `joined` days ago, said again since unless that is today, with no block anywhere; then sessions on `shownOn` days whose block showed it, each
 * summary saying it again with no words of the person's, and `then` more days of work before the next dream. */
async function shownUnquoted(s: MemoryStore, policy: typeof HABITS, shownOn: readonly number[], then: [number, number], joined = 40) {
	work(s, 140, 7);
	for (const [session, d] of [['s1', 60], ['s2', 53], ['s3', 46], ['s4', 39]] as const) {
		s.capture(said(session, d, `Run npm run check before a pull request (${session}).`));
		learn(s, `compact:${session}:${d}`);
	}
	const run = (p: typeof HABITS) => runDream(s, host, AbortSignal.timeout(5000), { policy: p, manual: true, complete: grouping() });
	await earlier(joined, () => run(policy));
	const habit = checkHabit(s)!;
	assert.deepEqual([member(habit), awaiting(habit)], [true, !joined], 'fixture: a member, joined with no block anywhere');
	const key = parseHabitState(s.habitState())!.patterns[0]!.key;
	for (const [i, d] of shownOn.entries()) {
		const session = `e${i + 1}`;
		s.traceResident(session, [{ habit: habit.id, pattern: key }]);
		s.capture(said(session, d, `Run npm run check before a pull request (${session}).`), { turns: ['thanks'] });
		learn(s, `compact:${session}:${d}`);
	}
	work(s, ...then);
	return { habit, run, report: await run(policy) };
}
const probeOf = (s: MemoryStore) => s.profileState().state.clocks.local?.['/p'];
const left = (s: MemoryStore, id: string) => s.history().some((e) => e.profile?.removed.includes(id));

test('a member the block showed, past its line only on what counts: out on probe instead of leaving, reported, nothing written', using(async (s) => {
	const { habit, report } = await shownUnquoted(s, RESIDENT, [30, 28, 26, 24, 22, 20, 18, 16], [14, 7]);
	const today = new Date().toISOString().slice(0, 10);
	assert.ok(member(s.readMemories().find((m) => m.id === habit.id)!), 'still a member');
	assert.equal(left(s, habit.id), false, 'no event takes it out');
	assert.deepEqual(probeOf(s)?.probing, { [habit.id]: today }, 'out on probe from the day of that version');
	// Named in the run's report, kept with the run and listed in its summary (F17 convention 12 ②, rev 179).
	const version = probeOf(s)!.version;
	assert.deepEqual(report.outOnProbe, [{ id: habit.id, owner: 'local', applies: '/p', version, why: 'set aside' }]);
	assert.deepEqual(s.dreamRuns(1)[0]!.data.outOnProbe, report.outOnProbe, 'kept with the run');
	assert.ok(summarize(report).endsWith(`; out on probe ${PROBE_WHY['set aside']}: ${habit.id} (/p, version ${version})`), summarize(report));
	assert.deepEqual(report.failures, [], 'not a failure');
	assert.equal(report.setAside[HELD_BACK], 8, 'the eight sessions that showed it did not count');
	// Said again in a session of the person's that started after it went out (the block no longer shows it): back.
	s.capture(said('f1', -1, 'Run npm run check before a pull request (s1).'));
	learn(s, 'compact:f1:-1');
	assert.deepEqual(s.endProbe(), [habit.id]);
	assert.equal(probeOf(s)?.probing, undefined);
}));

test('out on probe that way and silent: it leaves at its clock\'s next version, not taken out again', using(async (s) => {
	const { habit, run } = await shownUnquoted(s, RESIDENT, [30, 28, 26, 24, 22, 20, 18, 16], [14, 7]);
	assert.ok(probeOf(s)?.probing?.[habit.id], 'fixture: out on probe');
	work(s, -2, 7);
	const next = await run(RESIDENT);
	assert.equal(s.readMemories().find((m) => m.id === habit.id)!.status, 'forgotten', 'leaves');
	assert.ok(left(s, habit.id));
	assert.equal(next.outOnProbe, undefined);
}));

test('one the block showed before it had to be said again to be in it, and that was not, is not in the block: it leaves, with no probe to go out on', using(async (s) => {
	const { habit, report } = await shownUnquoted(s, RESIDENT, [30, 28, 26, 24, 22, 20, 18, 16], [14, 7], 0);
	assert.equal(s.readMemories().find((m) => m.id === habit.id)!.status, 'forgotten');
	assert.deepEqual([report.outOnProbe, probeOf(s)?.probing], [undefined, undefined]);
}));

test('with the probe off, a member the block showed leaves as before', using(async (s) => {
	const { habit, report } = await shownUnquoted(s, HABITS, [30, 28, 26, 24, 22, 20, 18, 16], [14, 7]);
	assert.equal(s.readMemories().find((m) => m.id === habit.id)!.status, 'forgotten', 'resident block off: no probe, it leaves');
	assert.equal(report.outOnProbe, undefined);
}));

test('a member the block showed that the person stopped saying long ago leaves with the probe on', using(async (s) => {
	const { habit, report } = await shownUnquoted(s, RESIDENT, [36, 35], [34, 20]);
	assert.equal(s.readMemories().find((m) => m.id === habit.id)!.status, 'forgotten', 'past its line counting the sessions that showed it too');
	assert.equal(report.outOnProbe, undefined);
	assert.equal(probeOf(s)?.probing, undefined);
}));

test('sessions the habit call marked as the assistant\'s, or that the person says were not theirs, do not keep a member the block showed: it leaves', using(async (s) => {
	work(s, 140, 7);
	for (const [session, d] of [['s1', 60], ['s2', 53], ['s3', 46], ['s4', 39]] as const) {
		s.capture(said(session, d, `Run npm run check before a pull request (${session}).`));
		learn(s, `compact:${session}:${d}`);
	}
	const run = (assistant?: RegExp) => runDream(s, host, AbortSignal.timeout(5000), { policy: RESIDENT, manual: true, complete: grouping(assistant) });
	await run();
	const habit = checkHabit(s)!;
	const key = parseHabitState(s.habitState())!.patterns[0]!.key;
	for (const [i, d] of [30, 28, 26, 24, 22, 20, 18, 16].entries()) {
		const session = `e${i + 1}`;
		s.traceResident(session, [{ habit: habit.id, pattern: key }]);
		// Half the sessions: the habit call marks the summary's record as the assistant's; half: the person says the session was not theirs.
		s.capture(said(session, d, `Run npm run check before a pull request (${i % 2 ? 'mine' : 'assistant'} ${session}).`), { turns: ['thanks'] });
		learn(s, `compact:${session}:${d}`);
	}
	assert.deepEqual(s.disownSessions(['e2', 'e4', 'e6', 'e8']).changed, ['e2', 'e4', 'e6', 'e8']);
	work(s, 14, 11); // sessions not theirs are not their data days either: past its line on the rest
	const report = await run(/assistant e\d/u);
	assert.equal(s.readMemories().find((m) => m.id === habit.id)!.status, 'forgotten', 'it leaves');
	assert.equal(report.outOnProbe, undefined);
	assert.equal(probeOf(s)?.probing, undefined);
}));
