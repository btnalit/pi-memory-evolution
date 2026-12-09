import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { sessionTail } from './session-tail.ts';

const user = (id: string, content: unknown) => ({ id, type: 'message', message: { role: 'user', content, timestamp: Date.parse('2026-12-01T10:00:00Z') } });
const ctxOf = (branch: unknown[]) => ({ sessionManager: { getSessionId: () => 's1', getBranch: () => branch } }) as unknown as ExtensionContext;
const asks = (from: number, n: number) => Array.from({ length: n }, (_, i) => user(`u${from + i}`, `给 KDE 桌面换主题，第 ${from + i} 步`));

test('a session that ends without compacting files its user turns once, for the next session to learn', () => {
	const branch = [user('old', 'before compaction'), { id: 'c1', type: 'compaction' }, ...asks(1, 6),
		{ id: 'a1', type: 'message', message: { role: 'assistant', content: 'assistant reply' } }, user('cmd', '/memory list'),
		user('arr', [{ type: 'text', text: 'sudo 命令不用问我，直接跑' }, { type: 'image' }])];
	const tail = sessionTail(ctxOf(branch), () => false)!;
	assert.equal(tail.id, 'tail:s1:arr');
	assert.match(tail.content, /第 1 步[\s\S]*第 6 步[\s\S]*sudo 命令不用问我/u);
	assert.doesNotMatch(tail.content, /before compaction|assistant reply|\/memory/u);
	assert.equal(sessionTail(ctxOf(branch), (id) => id === 'tail:s1:arr'), undefined, 'nothing new since it was filed');
	const more = [...branch, ...asks(7, 6)];
	const next = sessionTail(ctxOf(more), (id) => id === 'tail:s1:arr')!;
	assert.match(next.content, /第 7 步/u);
	assert.doesNotMatch(next.content, /第 6 步/u, 'starts after the stretch already filed');
});

test('a short exchange, a missing branch or a broken host files nothing', () => {
	assert.equal(sessionTail(ctxOf(asks(1, 5)), () => false), undefined);
	assert.equal(sessionTail({ sessionManager: {} } as unknown as ExtensionContext, () => false), undefined);
	assert.equal(sessionTail({ sessionManager: { getSessionId: () => 's1', getBranch: () => { throw new Error('x'); } } } as unknown as ExtensionContext, () => false), undefined);
});
