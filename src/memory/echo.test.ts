import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { MAX_TURN_BYTES, MemoryStore, type DurableMemory, type Source } from './memory-store.ts';
import { DEFAULT_DREAM_POLICY } from './dream-policy.ts';
import { runDream } from './dream.ts';
import { countsIn, HABIT_PROMPT, habitId, judgeHabits, parseHabitState } from './patterns.ts';
import { HELD_BACK } from './profile.ts';
import { mergeQuotes, MAX_QUOTES, validQuotes, verifyQuote } from './quality.ts';
import { parseMemoryOutput } from './output.ts';
import { judgeDream } from './dream-contract.ts';
import { fingerprint } from './privacy.ts';
import type { DreamContext, DreamGroup } from './dream-select.ts';
import type { CompleteMemory } from '../adapter/pi-api.ts';

// F17 (design doc "F17 实现约定" 1–11): what the resident block showed is written down when it is fixed
// (I-E1); in a session that showed a line, a summary's word for it counts only with the person's own words,
// found by the host in that session's turns (I-E2, I-E3); a pattern joining needs them from every such
// session (I-E4); the turns are kept only for those sessions and only until learning is done (convention 7).
const host = { model: { provider: 'fake', id: 'model' } } as unknown as ExtensionContext;
const HABITS = { ...DEFAULT_DREAM_POLICY, habits: true };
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

test('counting in a session with the block: who said it, and whether that session showed the line', () => {
	const shown = new Map([['b1', new Set(['k1', habitId('local', 'k1')])], ['b2', new Set(['k2', habitId('local', 'k2')])]]);
	const summary = { evidence: { basis: 'summary', method: 'local', sourceId: 'x', at: ago(1) } } as DurableMemory;
	const stated = { evidence: { basis: 'user_statement', method: 'model', sourceId: 'x', at: ago(1) } } as DurableMemory;
	const quoted = { ...summary, quotes: [{ session: 'b1', text: 'run the check first please' }] } as DurableMemory;
	const rule = (member: boolean) => ({ shown, key: 'k1', owner: 'local', member });
	assert.equal(countsIn(summary, 'none', rule(true)), true, 'no block in that session: counted as ever');
	assert.equal(countsIn(summary, 'none', rule(false)), true);
	assert.equal(countsIn(stated, 'b1', rule(true)), true, 'the person\'s own statement counts');
	assert.equal(countsIn(quoted, 'b1', rule(true)), true, 'their words found in that session count');
	assert.equal(countsIn(quoted, 'b2', rule(false)), false, 'a quote counts only in its own session');
	assert.equal(countsIn(summary, 'b1', rule(true)), false, 'the line was shown there: the summary may be its echo');
	assert.equal(countsIn(summary, 'b2', rule(true)), true, 'a member whose line that block did not show');
	assert.equal(countsIn(summary, 'b2', rule(false)), false, 'joining: any session with the block needs the person\'s words');
});

test('a verified quote outweighs the habit call\'s "the assistant said it"', () => {
	const input = { labels: new Map([['r1', 'id1'], ['r2', 'id2']]), habits: new Map<string, string>() };
	const reply = JSON.stringify({ patterns: [{ statement: 'Use pnpm for every install', cites: ['r1', 'r2'], assistantSaid: ['r1', 'r2'] }] });
	assert.equal(judgeHabits(reply, input).found.length, 0);
	assert.deepEqual(judgeHabits(reply, { ...input, quoted: new Set(['id1']) }).found[0]!.cites, ['id1']);
});

test('joining: sessions with the block count only with the person\'s own words; the rest are reported as held back', using(async (s) => {
	work(s, 96, 7);
	const sessions = [['s1', 25], ['s2', 18], ['s3', 11], ['s4', 4]] as const;
	// Each session showed a block (another habit's line), so a summary there may be the block's echo.
	for (const [session] of sessions) s.traceResident(session, [{ habit: 'other', pattern: 'other' }]);
	for (const [session, d] of sessions) {
		s.capture(said(session, d, `Run npm run check before a pull request (${session}).`), { turns: [`run npm run check before a pull request (${session})`] });
		learn(s, `compact:${session}:${d}`);
	}
	const report = await dream(s);
	assert.equal(checkHabit(s), undefined, 'no quotes: it does not join');
	assert.equal(report.setAside[HELD_BACK], 4);
	assert.equal(parseHabitState(s.habitState())!.patterns.length, 1, 'still a pattern, its records kept');
}));

test('joining with the person\'s own words found in each session, and a member that the block showed renewed only with them', using(async (s) => {
	work(s, 140, 7);
	const sessions = [['s1', 60], ['s2', 53], ['s3', 46], ['s4', 39]] as const;
	for (const [session] of sessions) s.traceResident(session, [{ habit: 'other', pattern: 'other' }]);
	for (const [session, d] of sessions) {
		s.capture(said(session, d, `Run npm run check before a pull request (${session}).`), { turns: [`always run npm run check before a pull request (${session})`] });
		learn(s, `compact:${session}:${d}`, 'run npm run check before a pull request');
	}
	const report = await dream(s);
	const habit = checkHabit(s)!;
	assert.ok(habit?.profile, 'joins');
	assert.equal(habit.habit!.sessions, 4);
	assert.equal(report.setAside[HELD_BACK], undefined);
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
