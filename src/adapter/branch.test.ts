import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import memoryEvolution from '../index.ts';
import { MemoryStore } from '../memory/memory-store.ts';
const stored = (dir: string) => { const s = new MemoryStore(dir); try { return s.readMemories().some(m => m.content.includes('old column')); } finally { s.close(); } };

// One session file with two branches off r0: A (u1, cA) and B (b1). Pi keeps both in the file.
const T = Date.now() - 60_000;
const root = { id: 'r0', type: 'message', message: { role: 'user', timestamp: 1 } };
const A = [root, { id: 'u1', type: 'message', message: { role: 'user', timestamp: T } }, { id: 'cA', type: 'compaction' }];
const B = [root, { id: 'b1', type: 'message', message: { role: 'user', timestamp: T + 1 } }];
async function host(fn: (h: { go: (b: any[]) => void; prompt: (t: string) => Promise<string>; recall: (q: string) => Promise<string>; call: (n: string, e?: any) => Promise<any>; ctx: any; stateDir: string }) => Promise<void>, manager: 'full' | 'old' = 'full', complete: any = async () => ({ model: 'test/active', text: '{"memories":[]}' })) {
	const dir = mkdtempSync(join(tmpdir(), 'pme-branch-')); const stateDir = join(dir, 'state'); const cwd = join(dir, 'project'); mkdirSync(cwd);
	const hooks = new Map<string, any>(); const tools = new Map<string, any>();
	const pi = { on: (e: string, h: any) => hooks.set(e, h), registerTool: (t: any) => tools.set(t.name, t), registerCommand: () => {} } as unknown as ExtensionAPI;
	let branch: any[] = A;
	const sessionManager: any = { getSessionId: () => 'S1', getBranch: () => branch };
	if (manager === 'full') sessionManager.getEntries = () => [...new Map([...A, ...B].map(e => [e.id, e])).values()];
	const ctx = { cwd, hasUI: false, model: { provider: 'test', id: 'active' }, sessionManager, ui: { notify: () => {} } } as unknown as ExtensionContext;
	await memoryEvolution(pi, { stateDir, complete, timeoutMs: 30, pollMs: 10 });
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
}, 'full', async () => ({ model: 'test/active', text: '{"memories":[{"kind":"decision","content":"The Atlas migration must keep the old column until step 5.","searchTerms":["Atlas","migration","old column"]}]}' })));
test('records from other session files, and hosts without the tree API, are unchanged', () => host(async ({ go, prompt, call, ctx }) => {
	await capture(call); go(B);
	ctx.sessionManager.getSessionId = () => 'S2';
	ctx.sessionManager.getEntries = () => B; // another session file: cA is not in it
	const digest = await prompt('Continue the Atlas schema migration');
	assert.match(digest, /step 2 of 5/u); assert.doesNotMatch(digest, LEFT);
}));
test('old Pi without getEntries: no label, no failure', () => host(async ({ go, prompt, call }) => {
	await capture(call); go(B);
	const digest = await prompt('Continue the Atlas schema migration');
	assert.match(digest, /step 2 of 5/u); assert.doesNotMatch(digest, LEFT);
}, 'old'));
