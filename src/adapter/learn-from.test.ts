import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { learningTime, newestSummarized, reachesBack } from './learn-from.ts';
import { MAX_OWN_WORDS_BYTES, MAX_TAIL_BYTES, MIN_TAIL_TOOL_RESULTS, ownWordsTail, type OwnWords } from './session-tail.ts';

const T = Date.parse('2026-12-23T09:00:00Z');
const at = (minutes: number) => T + minutes * 60_000;
const ctxOf = (manager: object) => ({ sessionManager: { getSessionId: () => 's1', ...manager } }) as unknown as ExtensionContext;
let n = 0;
const entry = (type: string, minutes: number, extra: object = {}) => ({ id: `e${++n}`, type, timestamp: new Date(at(minutes)).toISOString(), ...extra });
const message = (role: string, minutes: number, content = 'x') => entry('message', minutes, { message: { role, content, timestamp: at(minutes) } });

test('a time to learn from is milliseconds or an ISO time with its offset; seconds and anything else name none', () => {
	assert.equal(learningTime(0), 0);
	assert.equal(learningTime(T), T);
	assert.equal(learningTime('2026-12-23T09:00:00Z'), T);
	assert.equal(learningTime('2026-12-23T17:00:00.000+08:00'), T);
	assert.equal(learningTime('2026-12-23'), Date.parse('2026-12-23T00:00:00Z'), 'a date alone is its midnight in UTC');
	for (const bad of [undefined, null, NaN, Infinity, -1, T / 1000, 8.7e15, '', 'now', '2026-12-23T09:00:00', '23 Dec 2026', '2026-13-40', String(T), true, {}, new Date(T), Promise.resolve(T)])
		assert.equal(learningTime(bad), undefined, String(bad));
});

test('a conversation reaches back when anything in it is older, or has no time, or cannot be read', () => {
	const since = [message('user', 1), message('assistant', 2), message('toolResult', 3), entry('compaction', 4, { summary: 'x' })];
	const back = (branch: unknown[], entries?: unknown[]) => reachesBack(ctxOf({ getBranch: () => branch, ...(entries ? { getEntries: () => entries } : {}) }), T);
	assert.equal(back(since), false);
	assert.equal(back([message('user', 0)]), false, 'at the very time');
	assert.equal(back([]), false);
	for (const type of ['model_change', 'thinking_level_change', 'custom', 'label', 'session_info', 'usage']) assert.equal(back([entry(type, -9), ...since]), false, `${type} says nothing`);
	for (const old of [message('user', -1), message('assistant', -1), message('toolResult', -1), message('bashExecution', -1), entry('compaction', -1), entry('branch_summary', -1), entry('custom_message', -1), entry('not_known_yet', -1)])
		assert.equal(back([old, ...since]), true, `${old.type} ${JSON.stringify((old as { message?: object }).message ?? '')}`);
	assert.equal(back([...since, { id: 'x', type: 'message', message: { role: 'user', content: 'x' } }]), true, 'no time');
	assert.equal(back([...since, { id: 'x', type: 'message', timestamp: 'soon', message: { role: 'user', content: 'x', timestamp: at(5) } }]), true, 'a time that does not read');
	assert.equal(back([{ ...message('user', 1), timestamp: new Date(at(-1)).toISOString() }]), true, 'the older of its two times');
	assert.equal(reachesBack(ctxOf({}), T), true);
	assert.equal(reachesBack(ctxOf({ getBranch: () => { throw new Error('x'); } }), T), true);
	// A summary right at the time, or after it, of messages that are not shown any more.
	for (const type of ['compaction', 'branch_summary']) for (const minutes of [0, 1]) assert.equal(back([entry('model_change', 0), entry(type, minutes), ...since]), true, `${type} first`);
	assert.equal(back([message('user', 0), entry('compaction', 0), ...since]), false, 'with what it tells of before it');
	assert.equal(back([entry('branch_summary', 5), message('user', 6)], [message('user', 1), entry('branch_summary', 5), message('user', 6)]), false, 'back to the start of a new session, with a summary of what was left');
	// The branch it is on is all new, but it opens with the summary of an old one left behind.
	assert.equal(back(since, [message('user', -5), ...since]), true);
});

test('a compaction tells of what came before the entries it kept; where that does not show, of no time that is known', () => {
	const old = [message('user', 1), message('assistant', 2)], kept = [message('user', 900), message('assistant', 901)], silent = entry('model_change', 800);
	const newest = (branch: { id: string }[], firstKeptEntryId?: string | null) => newestSummarized(ctxOf({ getBranch: () => branch }), { id: 'c', ...(firstKeptEntryId === undefined ? {} : { firstKeptEntryId }) });
	const compaction = { ...entry('compaction', 902), id: 'c' }, branch = [...old, silent, ...kept, compaction, message('user', 903)];
	assert.equal(newest(branch, kept[0]!.id), at(2));
	assert.equal(newest(branch.filter((e) => e !== compaction), kept[0]!.id), at(2), 'a compaction not on the branch yet');
	for (const none of [undefined, null, '', 'gone', branch.at(-1)!.id]) assert.equal(newest(branch, none), at(901), `kept nothing that is before it: ${none}`);
	assert.equal(newest([entry('compaction', 0), ...kept, compaction], kept[0]!.id), undefined, 'an earlier summary is not what was said then');
	assert.equal(newest(old, 'gone'), undefined, 'neither is there');
	assert.equal(newest([{ id: 'x', type: 'message' } as never, ...kept, compaction], kept[0]!.id), undefined, 'no time');
	assert.equal(newestSummarized(ctxOf({}), { id: 'c' }), undefined);
	assert.equal(newestSummarized(ctxOf({ getBranch: () => { throw new Error('x'); } }), { id: 'c' }), undefined);
	const sm = SessionManager.inMemory('/tmp'), say = (role: string, minutes: number) => sm.appendMessage({ role, content: [{ type: 'text', text: 'x' }], timestamp: at(minutes) } as any);
	say('user', 1); say('assistant', 2);
	const first = say('user', 900); say('assistant', 901);
	const id = sm.appendCompaction('summary', first, 1000);
	assert.equal(newestSummarized({ sessionManager: sm } as unknown as ExtensionContext, sm.getEntry(id) as never), at(2), 'as Pi keeps it');
});

test("real SessionManager: the summary of an old branch left behind counts, however new its entry", () => {
	const sm = SessionManager.inMemory('/tmp');
	const say = (role: string, minutes: number) => sm.appendMessage({ role, content: [{ type: 'text', text: 'x' }], timestamp: at(minutes) } as any);
	say('user', -20); say('assistant', -19);
	const now = Date.now();
	assert.equal(reachesBack({ sessionManager: sm } as unknown as ExtensionContext, T), true);
	sm.branchWithSummary(null, 'what was said there');
	say('user', 1);
	assert.ok(sm.getBranch().every((e) => Date.parse(e.timestamp) >= now - 1000), 'fixture: nothing on this branch is old by its own time');
	assert.equal(reachesBack({ sessionManager: sm } as unknown as ExtensionContext, T), true);
	// A fork copies what was said, with the times it was said at.
	const forked = SessionManager.inMemory('/tmp'), old = forked.appendMessage({ role: 'user', content: 'x', timestamp: at(-20) } as any);
	const before = forked.getSessionId();
	forked.createBranchedSession(old);
	assert.notEqual(forked.getSessionId(), before, 'fixture: another session');
	assert.equal(reachesBack({ sessionManager: forked } as unknown as ExtensionContext, T), true);
	const fresh = SessionManager.inMemory('/tmp');
	fresh.appendMessage({ role: 'user', content: 'x', timestamp: Date.now() } as any);
	assert.equal(reachesBack({ sessionManager: fresh } as unknown as ExtensionContext, now - 60_000), false);
});

const words = (branch: { id: string; message?: { role?: string; content?: string; timestamp?: number } }[]): OwnWords[] =>
	branch.filter((e) => e.message?.role === 'user').map((e) => ({ entry: e.id, text: e.message!.content!, at: e.message!.timestamp! }));

test('only what the person typed since is filed: at a compaction always, at the end after as much work as a tail takes', () => {
	const work = (minutes: number, count: number) => Array.from({ length: count }, () => message('toolResult', minutes));
	const old = [message('user', -9, 'old words'), ...work(-8, MIN_TAIL_TOOL_RESULTS), message('assistant', -7, 'old reply')];
	const since = [message('user', 1, 'Use port 8443'), message('assistant', 2, 'As you said before: old words'), message('user', 3, 'and restart it')];
	const branch = [...old, ...since], ctx = ctxOf({ getBranch: () => branch });
	assert.equal(ownWordsTail(ctx, () => new Set(), words(branch), T), undefined, 'no work since, however much before');
	const compaction = entry('compaction', 4);
	branch.push(compaction, message('user', 5, 'a later one'));
	const filed = ownWordsTail(ctx, () => new Set(), words(branch), T, compaction.id)!;
	assert.equal(filed.id, `tail:s1:${since.at(-1)!.id}`);
	assert.equal(filed.createdAt, new Date(at(3)).toISOString());
	assert.deepEqual(filed.content.split('\n').slice(1), ['U: Use port 8443', 'U: and restart it', '']);
	assert.doesNotMatch(filed.content, /old|later/u);
	assert.equal(ownWordsTail(ctx, () => new Set([since.at(-1)!.id]), words(branch), T, compaction.id), undefined, 'filed once');
	assert.equal(ownWordsTail(ctx, () => new Set(), words(branch), T, 'not on the branch')!.content.split('\n')[1], 'U: a later one', 'a host that fires before it appends');
	assert.equal(ownWordsTail(ctx, () => new Set(), words(branch), T), undefined, 'after the compaction: a word, no work');
	branch.push(...work(6, MIN_TAIL_TOOL_RESULTS));
	assert.deepEqual(ownWordsTail(ctx, () => new Set(), words(branch), T)!.content.split('\n').slice(1), ['U: a later one', '']);
	// Pi finds the compaction it tells of by its summary: with the same summary twice, it names the first.
	branch.push(entry('compaction', 7));
	assert.deepEqual(ownWordsTail(ctx, () => new Set([since.at(-1)!.id]), words(branch), T, compaction.id)!.content.split('\n').slice(1), ['U: a later one', '']);
	assert.equal(ownWordsTail(ctxOf({}), () => new Set(), words(branch), T), undefined);
});

test('each message is cut at its own limit and the newest fit the whole', () => {
	const branch = Array.from({ length: 30 }, (_, i) => message('user', i + 1, `${i} ${'word '.repeat(600)}`));
	const { content } = ownWordsTail(ctxOf({ getBranch: () => branch }), () => new Set(), words(branch), T, 'c')!;
	const lines = content.split('\n').slice(1, -1);
	assert.ok(Buffer.byteLength(content) <= MAX_TAIL_BYTES);
	assert.ok(lines.every((line) => Buffer.byteLength(line) <= MAX_OWN_WORDS_BYTES + 3 && Buffer.byteLength(line) > MAX_OWN_WORDS_BYTES - 10));
	assert.match(lines.at(-1)!, /^U: 29 /u); assert.ok(lines.length >= 7 && lines.length < 30);
});
