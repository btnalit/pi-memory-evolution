import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import memoryEvolution, { createMemoryEvolution, type HostDigest, type MemoryEvolutionDependencies } from './index.ts';
import { MemoryStore } from './memory/memory-store.ts';

// A host can take the digest instead of having it appended to the system prompt, and can narrow what
// the agent sees (docs/embedding.md). Without either, the system prompt path is unchanged.
const SUMMARY = '## Critical Context\n- SQLite 数据库端口是 5432。\n- SQLite 数据库认证使用本地凭据。\n- The deploy target is the staging cluster.';
async function load(options: Partial<MemoryEvolutionDependencies> = {}, factory = false) {
	const dir = mkdtempSync(join(tmpdir(), 'pme-digest-')), stateDir = join(dir, 'state');
	const seed = new MemoryStore(stateDir);
	try { seed.capture({ id: 'seed', scope: '/origin', kind: 'summary', content: SUMMARY, createdAt: new Date().toISOString() }); } finally { seed.close(); }
	const hooks = new Map<string, any>(), tools = new Map<string, any>(); let command: any; const notes: string[] = [];
	const pi = { on: (e: string, h: any) => hooks.set(e, h), registerTool: (t: any) => tools.set(t.name, t), registerCommand: (_n: string, o: any) => { command = o.handler; } } as unknown as ExtensionAPI;
	const ctx = { cwd: dir, hasUI: true, model: undefined, modelRegistry: { getAvailable: () => [] }, sessionManager: { getSessionId: () => 's1', getBranch: () => [] },
		ui: { notify: (t: string) => notes.push(t) } } as unknown as ExtensionContext;
	if (factory) await createMemoryEvolution({ stateDir, ...options })(pi);
	else await memoryEvolution(pi, { env: {}, complete: async () => ({ model: 'm', text: '{"memories":[]}' }), ...options, stateDir });
	const prompt = (text: string) => hooks.get('before_agent_start')({ prompt: text, systemPrompt: 'Base' }, ctx);
	const recall = async (query: string) => (await tools.get('memory_recall').execute('t', { query }, undefined, undefined, ctx)).content[0].text as string;
	const explain = async () => { await command('explain', ctx); return notes.at(-1) ?? ''; };
	const ids = () => { const s = new MemoryStore(stateDir); try { return s.readMemories().map((m) => ({ id: m.id, content: m.content })); } finally { s.close(); } };
	return { prompt, recall, explain, ids, close: async () => { await hooks.get('session_shutdown')?.({}, ctx); rmSync(dir, { recursive: true, force: true }); } };
}

test('without host settings the digest is appended to the system prompt as before', async () => {
	const f = await load();
	try {
		const result = await f.prompt('SQLite 数据库端口是多少？');
		assert.match(result.systemPrompt, /^Base\n\n/u);
		assert.match(result.systemPrompt, /5432/u);
		assert.match(await f.recall('SQLite port'), /5432/u);
	} finally { await f.close(); }
});

test('onDigest receives the digest and the system prompt is left alone', async () => {
	const seen: HostDigest[] = [];
	for (const factory of [false, true]) {
		seen.length = 0;
		const f = await load({ onDigest: (d) => seen.push(d) }, factory);
		try {
			assert.equal(await f.prompt('SQLite 数据库端口是多少？'), undefined, 'no system prompt change');
			assert.equal(seen.length, 1);
			assert.match(seen[0].text!, /5432/u);
			assert.equal(seen[0].prompt, 'SQLite 数据库端口是多少？');
			const port = f.ids().find((m) => m.content.includes('5432'))!;
			assert.ok(seen[0].ids.includes(port.id), 'full record ids of what the text shows');
			assert.equal(seen[0].ids.length, seen[0].text!.split('\n').filter((l) => l.startsWith('{')).length);
			// A prompt with nothing to recall still reaches the host, so it can clear an earlier digest.
			assert.equal(await f.prompt('What do you know about ornithology?'), undefined);
			assert.deepEqual({ ...seen[1], prompt: undefined }, { text: undefined, ids: [], prompt: undefined });
			assert.match(await f.explain(), /"delivery": "host"/u);
		} finally { await f.close(); }
	}
});

test('a throwing onDigest does not fail the turn or fall back to the system prompt', async () => {
	const f = await load({ onDigest: () => { throw new Error('host bug'); } });
	try { assert.equal(await f.prompt('SQLite 数据库端口是多少？'), undefined); } finally { await f.close(); }
});

test('the host filter removes records from the digest and from memory_recall, never adds', async () => {
	const uses: string[] = [];
	const f = await load({ filter: (m, use) => { uses.push(use); return !m.content.includes('5432'); } });
	try {
		const digest = (await f.prompt('SQLite 数据库端口和认证？'))?.systemPrompt ?? '';
		assert.doesNotMatch(digest, /5432/u);
		assert.doesNotMatch(await f.recall('SQLite port 端口'), /5432/u);
		assert.match(await f.recall('SQLite 认证'), /本地凭据/u, 'records the filter keeps are still found');
		assert.ok(uses.includes('digest') && uses.includes('recall'));
		assert.match(await f.explain(), /"hostFiltered": 1/u);
		assert.equal(f.ids().length, 3, 'filtering changes nothing in the store');
	} finally { await f.close(); }
	// A filter that throws or returns a non-boolean hides the record: it is a permission boundary.
	for (const filter of [() => { throw new Error('host bug'); }, () => 'yes' as unknown as boolean]) {
		const g = await load({ filter });
		try {
			assert.equal(await g.prompt('SQLite 数据库端口是多少？'), undefined);
			assert.doesNotMatch(await g.recall('SQLite port'), /5432/u);
		} finally { await g.close(); }
	}
});

test('an async onDigest is awaited before the model call, and an async rejection does not end the process', async () => {
	let placed = false;
	const f = await load({ onDigest: async () => { await new Promise((r) => setTimeout(r, 20)); placed = true; } }, true);
	try { assert.equal(await f.prompt('SQLite 数据库端口是多少？'), undefined); assert.ok(placed, 'host work done before the turn goes on'); } finally { await f.close(); }
	const g = await load({ onDigest: async () => { throw new Error('host async bug'); } }, true);
	try { assert.equal(await g.prompt('SQLite 数据库端口是多少？'), undefined); } finally { await g.close(); }
	// An async filter is a mistake: its promise is not `true`, so it hides the record, and a rejection is not left unhandled.
	const h = await load({ filter: (async () => { throw new Error('host async filter'); }) as unknown as () => boolean }, true);
	try {
		assert.equal(await h.prompt('SQLite 数据库端口是多少？'), undefined);
		assert.doesNotMatch(await h.recall('SQLite port'), /5432/u);
		await new Promise((r) => setTimeout(r, 20));
	} finally { await h.close(); }
});
