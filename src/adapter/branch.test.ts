import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import memoryEvolution from '../index.ts';
import { MemoryStore, type DurableMemory } from '../memory/memory-store.ts';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { inactiveBranch } from './branch.ts';
const stored = (dir: string) => { const s = new MemoryStore(dir); try { return s.readMemories().some(m => m.content.includes('old column')); } finally { s.close(); } };

// One session file with two branches off r0: A (u1, cA) and B (b1). Pi keeps both in the file.
const T = Date.now() - 60_000;
const root = { id: 'r0', type: 'message', message: { role: 'user', timestamp: 1 } };
const A = [root, { id: 'u1', type: 'message', message: { role: 'user', timestamp: T } }, { id: 'cA', type: 'compaction' }];
const B = [root, { id: 'b1', type: 'message', message: { role: 'user', timestamp: T + 1 } }];
async function host(fn: (h: { go: (b: any[]) => void; prompt: (t: string) => Promise<string>; recall: (q: string) => Promise<string>; call: (n: string, e?: any) => Promise<any>; ctx: any; stateDir: string }) => Promise<void>, manager: 'tree' | 'old' = 'tree', complete: any = async () => ({ model: 'test/active', text: '{"memories":[]}' })) {
	const dir = mkdtempSync(join(tmpdir(), 'pme-branch-')); const stateDir = join(dir, 'state'); const cwd = join(dir, 'project'); mkdirSync(cwd);
	const hooks = new Map<string, any>(); const tools = new Map<string, any>();
	const pi = { on: (e: string, h: any) => hooks.set(e, h), registerTool: (t: any) => tools.set(t.name, t), registerCommand: () => {} } as unknown as ExtensionAPI;
	let branch: any[] = A;
	const sessionManager: any = { getSessionId: () => 'S1' };
	if (manager === 'tree') sessionManager.getBranch = () => branch;
	const ctx = { cwd, hasUI: false, model: { provider: 'test', id: 'active' }, sessionManager, ui: { notify: () => {} } } as unknown as ExtensionContext;
	await memoryEvolution(pi, { stateDir, complete, timeoutMs: 30, pollMs: 10, tty: { stdin: true, stdout: true } });
	const call = async (n: string, e: any = {}) => { const r = await hooks.get(n)?.(e, ctx); await new Promise(r => setImmediate(r)); return r; };
	const prompt = async (t: string) => ((await call('before_agent_start', { prompt: t, systemPrompt: 'base' }))?.systemPrompt ?? '') as string;
	const recall = async (q: string) => (await tools.get('memory_recall').execute('x', { query: q }, undefined, undefined, ctx)).content[0].text as string;
	try { await fn({ go: (b) => { branch = b; }, prompt, recall, call, ctx, stateDir }); }
	finally { await hooks.get('session_shutdown')?.({}, ctx); rmSync(dir, { recursive: true, force: true }); }
}
const LEFT = /"branch":"inactive \(left via \/tree\)"/u;
const capture = (call: any) => call('session_compact', { compactionEntry: { id: 'cA', timestamp: new Date().toISOString(),
	summary: '## Progress\n### In Progress\n- Atlas schema migration halfway: step 2 of 5 applied' } });

test('state from the active branch is injected unlabeled', () => host(async ({ prompt, call }) => {
	await capture(call);
	const digest = await prompt('Continue the Atlas schema migration');
	assert.match(digest, /step 2 of 5/u); assert.doesNotMatch(digest, LEFT);
}));
test('after /tree to another branch it is still injected, labeled as from the inactive branch; going back clears it', () => host(async ({ go, prompt, call }) => {
	await capture(call);
	go(B);
	const away = await prompt('Continue the Atlas schema migration');
	assert.match(away, /step 2 of 5/u, 'a label, never a filter: the files may still hold that state');
	assert.match(away, LEFT);
	go(A);
	assert.doesNotMatch(await prompt('Continue the Atlas schema migration'), LEFT);
}));
test('memory_recall carries the same label', () => host(async ({ go, recall, call }) => {
	await capture(call); go(B);
	assert.match(await recall('Atlas schema migration'), LEFT);
}));
test('a user statement is anchored by its message timestamp', () => host(async ({ go, prompt, call, stateDir }) => {
	await call('before_agent_start', { prompt: 'Remember: the Atlas migration must keep the old column until step 5.', systemPrompt: 'base' });
	await call('agent_end', { messages: [{ role: 'user', content: 'Remember: the Atlas migration must keep the old column until step 5.', timestamp: T }] });
	await call('agent_settled', {});
	const deadline = Date.now() + 3000;
	while (!stored(stateDir) && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
	const digest = await prompt('Atlas migration old column');
	assert.match(digest, /old column/u); assert.doesNotMatch(digest, LEFT);
	go(B);
	assert.match(await prompt('Atlas migration old column'), LEFT);
}, 'tree', async () => ({ model: 'test/active', text: '{"memories":[{"kind":"decision","content":"The Atlas migration must keep the old column until step 5.","searchTerms":["Atlas","migration","old column"]}]}' })));
test('records from another session are unchanged, even when that session left their branch', () => host(async ({ go, prompt, call, ctx }) => {
	await capture(call); go(B);
	ctx.sessionManager.getSessionId = () => 'S2'; // read on every prompt: a resumed or forked session is another one
	const digest = await prompt('Continue the Atlas schema migration');
	assert.match(digest, /step 2 of 5/u); assert.doesNotMatch(digest, LEFT);
}));
test('a host without getBranch: no label, no failure', () => host(async ({ go, prompt, call }) => {
	await capture(call); go(B);
	const digest = await prompt('Continue the Atlas schema migration');
	assert.match(digest, /step 2 of 5/u); assert.doesNotMatch(digest, LEFT);
}, 'old'));

// The same rule against Pi's own session tree: compaction keeps earlier entries on the path, and
// moving the leaf back leaves what was ahead of it on an inactive branch.
test('real SessionManager: compaction keeps anchors active; /tree back labels what was ahead; returning clears it', () => {
	const sm = SessionManager.inMemory('/tmp');
	const user = (text: string, timestamp: number) => { sm.appendMessage({ role: 'user', content: text, timestamp } as any); return timestamp; };
	const t1 = user('first ask', 1_000), fork = sm.getLeafId()!;
	sm.appendMessage({ role: 'assistant', content: [{ type: 'text', text: 'ok' }], timestamp: 1_001 } as any);
	const t2 = user('second ask', 2_000);
	const compaction = sm.appendCompaction('summary', fork, 100);
	const t3 = user('after compaction', 3_000), tip = sm.getLeafId()!;
	const session = sm.getSessionId();
	const record = (id: string, sourceId: string) => ({ id, sourceEntryId: sourceId }) as unknown as DurableMemory;
	const records = [record('r1', `user:${session}:${t1}:x`), record('r2', `progress:${session}:${t2}:y`),
		record('c', `compact:${session}:${compaction}`), record('r3', `user:${session}:${t3}:z`), record('other', `user:another:${t2}:w`)];
	const ctx = { sessionManager: sm } as unknown as ExtensionContext;
	assert.deepEqual([...inactiveBranch(ctx, records)], [], 'everything before and after the compaction is on the active path');
	sm.branch(fork);
	user('a different second ask', 4_000);
	assert.deepEqual([...inactiveBranch(ctx, records)].sort(), ['c', 'r2', 'r3'], 'what was ahead of the fork point is on the branch left behind');
	sm.branch(tip);
	assert.deepEqual([...inactiveBranch(ctx, records)], []);
});
