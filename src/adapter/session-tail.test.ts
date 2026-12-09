import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { MAX_TAIL_BYTES, MIN_TAIL_TOOL_RESULTS, sessionTail } from './session-tail.ts';

const at = Date.parse('2026-12-01T10:00:00Z');
let n = 0;
const entry = (message: object) => ({ id: `e${++n}`, type: 'message', message: { timestamp: at + n, ...message } });
const user = (content: unknown) => entry({ role: 'user', content });
const assistant = (text: string) => entry({ role: 'assistant', content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text }] });
const tools = (count: number) => Array.from({ length: count }, () => entry({ role: 'toolResult', content: [{ type: 'text', text: 'tool output' }] }));
const ctxOf = (branch: unknown[]) => ({ sessionManager: { getSessionId: () => 's1', getBranch: () => branch } }) as unknown as ExtensionContext;

test('a session that ends without compacting files each ask with the final reply to it, once', () => {
	const branch = [user('before compaction'), { id: 'c1', type: 'compaction' },
		user('把 super+t 绑定到 ghostty'), assistant('先看看配置'), ...tools(6), assistant('已改 ~/.config/hypr/bindings.conf：super+t 打开 ghostty。'),
		user('/exit'), user('/etc/hosts 里加一条 nas 的解析'), ...tools(4), assistant('已在 /etc/hosts 加入 10.0.0.5 nas。'),
		user([{ type: 'text', text: 'sudo 命令不用问我，用 pkexec' }, { type: 'image' }])];
	const tail = sessionTail(ctxOf(branch), () => new Set())!;
	assert.equal(tail.id, `tail:s1:${branch.at(-1)!.id}`);
	assert.equal(tail.content.split('\n').slice(1).join('\n'), [
		'U: 把 super+t 绑定到 ghostty', 'A: 已改 ~/.config/hypr/bindings.conf：super+t 打开 ghostty。',
		'U: /etc/hosts 里加一条 nas 的解析', 'A: 已在 /etc/hosts 加入 10.0.0.5 nas。',
		'U: sudo 命令不用问我，用 pkexec', ''].join('\n'), 'the final reply only, no thinking, no tool output, no typed command, a leading path kept');
	assert.equal(tail.createdAt, new Date(at + n).toISOString());
	assert.equal(sessionTail(ctxOf(branch), () => new Set([branch.at(-1)!.id])), undefined, 'nothing new since it was filed');
	const more = [...branch, user('再把终端字体调大'), ...tools(MIN_TAIL_TOOL_RESULTS), assistant('字体已改为 14。')];
	const next = sessionTail(ctxOf(more), () => new Set([branch.at(-1)!.id]))!;
	assert.match(next.content, /^U: 再把终端字体调大\nA: 字体已改为 14。\n$/mu);
	assert.doesNotMatch(next.content, /ghostty|pkexec/u, 'starts after the stretch already filed');
});

test('a question answered without work, a missing branch or a broken host files nothing', () => {
	assert.equal(sessionTail(ctxOf([user('怎么查看磁盘空间'), ...tools(MIN_TAIL_TOOL_RESULTS - 1), assistant('用 df -h')]), () => new Set()), undefined);
	assert.equal(sessionTail(ctxOf([...tools(MIN_TAIL_TOOL_RESULTS)]), () => new Set()), undefined, 'no ask, nothing to name the work');
	assert.equal(sessionTail({ sessionManager: {} } as unknown as ExtensionContext, () => new Set()), undefined);
	assert.equal(sessionTail({ sessionManager: { getSessionId: () => 's1', getBranch: () => { throw new Error('x'); } } } as unknown as ExtensionContext, () => new Set()), undefined);
});

test('a long stretch keeps its newest turns within the byte budget', () => {
	const long = Array.from({ length: 40 }, (_, i) => [user(`第 ${i} 步：${'调整配置 '.repeat(40)}`), ...tools(1), assistant(`第 ${i} 步完成：${'已写入 '.repeat(120)}`)]).flat();
	const tail = sessionTail(ctxOf(long), () => new Set())!;
	assert.ok(Buffer.byteLength(tail.content) <= MAX_TAIL_BYTES);
	assert.match(tail.content, /U: 第 39 步/u);
	assert.doesNotMatch(tail.content, /U: 第 0 步/u);
	assert.ok(tail.content.split('\n').filter((line) => line.startsWith('U: ')).every((line) => Buffer.byteLength(line) <= 504), 'each ask clipped');
});

// Pi's own tree: a compaction starts the stretch over, and /clone copies entries with their ids, so a
// tail the parent filed still marks where the clone's new work begins.
test('real SessionManager: the stretch starts after the last compaction, and a clone does not refile its parent', () => {
	const sm = SessionManager.inMemory('/tmp');
	const turn = (ask: string, reply: string, toolCount: number) => {
		sm.appendMessage({ role: 'user', content: ask, timestamp: Date.now() } as any);
		for (let i = 0; i < toolCount; i++) sm.appendMessage({ role: 'toolResult', toolCallId: `t${i}`, toolName: 'bash', content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: Date.now() } as any);
		sm.appendMessage({ role: 'assistant', content: [{ type: 'text', text: reply }], timestamp: Date.now() } as any);
	};
	turn('old ask', 'old reply', MIN_TAIL_TOOL_RESULTS);
	sm.appendCompaction('summary', sm.getLeafId()!, 100);
	turn('new ask', 'new reply', MIN_TAIL_TOOL_RESULTS);
	const ctx = { sessionManager: sm } as unknown as ExtensionContext;
	const tail = sessionTail(ctx, () => new Set())!;
	assert.match(tail.content, /U: new ask\nA: new reply/u);
	assert.doesNotMatch(tail.content, /old/u);
	const anchor = tail.id.split(':').at(-1)!;
	assert.equal(anchor, sm.getLeafId());
	sm.createBranchedSession(sm.getLeafId()!);
	turn('clone ask', 'clone reply', MIN_TAIL_TOOL_RESULTS);
	const clone = sessionTail(ctx, () => new Set([anchor]))!;
	assert.match(clone.id, new RegExp(`^tail:${sm.getSessionId()}:`, 'u'));
	assert.match(clone.content, /U: clone ask/u);
	assert.doesNotMatch(clone.content, /new ask/u);
});
