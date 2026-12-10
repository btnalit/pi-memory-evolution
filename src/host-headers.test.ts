import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import memoryEvolution, { type MemoryEvolutionDependencies } from './index.ts';
import { completeMemory, type CallExtras, type CompleteMemory } from './adapter/pi-api.ts';
import { MemoryStore } from './memory/memory-store.ts';
import { openDatabase } from './memory/sqlite.ts';
import { DREAM_PROMPT } from './memory/dream-contract.ts';

// A host can tag the extension's own background model calls so its gateway can tell them apart from
// the user's turns (docs/embedding.md). Without the option, calls carry no extra headers.
type Seen = { purpose: 'learning' | 'dreaming'; extras?: CallExtras };
async function run(options: Partial<MemoryEvolutionDependencies>) {
	const dir = mkdtempSync(join(tmpdir(), 'pme-headers-')), stateDir = join(dir, 'state'), cwd = join(dir, 'p'); mkdirSync(cwd);
	const seen: Seen[] = [];
	const complete: CompleteMemory = async (_c, prompt, _i, _s, _u, extras) => {
		const dreaming = prompt === DREAM_PROMPT;
		seen.push({ purpose: dreaming ? 'dreaming' : 'learning', extras });
		return { model: 'test/active', text: dreaming ? '{"operations":[]}' : '{"memories":[]}' };
	};
	const hooks = new Map<string, any>(); let command: any;
	const pi = { on: (e: string, h: any) => hooks.set(e, h), registerTool: () => {}, registerCommand: (_n: string, o: any) => { command = o.handler; } } as unknown as ExtensionAPI;
	const ctx = { cwd, hasUI: true, model: { provider: 'test', id: 'active' }, sessionManager: { getSessionId: () => 's1' }, ui: { notify: () => {} } } as unknown as ExtensionContext;
	await memoryEvolution(pi, { stateDir, env: {}, complete, timeoutMs: 30, ...options });
	try {
		// Learning: a compaction summary is captured and evolved with the model.
		await hooks.get('session_compact')({ compactionEntry: { id: 'c0', timestamp: new Date().toISOString(), summary: '## Critical Context\n- The deploy target is the staging cluster.\n- Releases go out on Fridays after review.' } }, ctx);
		await command('evolve', ctx);
		// Dreaming: a settled duplicate gives a manual run something to send to the model.
		const s = new MemoryStore(stateDir);
		try {
			s.capture({ id: 'compact:s1:a', scope: '/p', kind: 'summary', content: '## Progress\n### Done\n- Atlas release notes drafted for version 2 rollout plan\n- Atlas release notes drafted for the rollout plan, then reviewed by docs\n- atlas release notes drafted for version 2 rollout plan.', createdAt: '2026-11-01T09:00:00.000Z' });
			s.finishEvolution(s.beginEvolution('compact:s1:a')!, [], 'test/active');
		} finally { s.close(); }
		const db = openDatabase(join(stateDir, 'memory.sqlite')); try { db.exec("UPDATE events SET data=json_set(data,'$.at','2026-11-01T09:00:00.000Z')"); } finally { db.close(); }
		await command('dream', ctx);
	} finally { await hooks.get('session_shutdown')?.({}, ctx); rmSync(dir, { recursive: true, force: true }); }
	return seen;
}

test('without requestHeaders, background calls carry no extra headers', async () => {
	const seen = await run({});
	assert.ok(seen.some((c) => c.purpose === 'learning') && seen.some((c) => c.purpose === 'dreaming'));
	for (const c of seen) assert.equal(c.extras, undefined);
});

test('requestHeaders tags learning and dreaming calls with their purpose', async () => {
	const purposes: string[] = [];
	const seen = await run({ requestHeaders: (purpose) => { purposes.push(purpose); return { 'X-Memory-Purpose': purpose, 'X-Tenant': 'u1' }; } });
	assert.ok(seen.length >= 2);
	for (const c of seen) assert.deepEqual(c.extras?.headers, { 'X-Memory-Purpose': c.purpose, 'X-Tenant': 'u1' });
	assert.deepEqual(purposes, seen.map((c) => c.purpose));
});

test('bad header entries are dropped and a throwing host never stops the call', async () => {
	const bad = await run({ requestHeaders: () => ({ 'X-Ok': 'yes', 'Bad Name': 'x', 'X-Split': 'a\r\nInjected: 1', 'X-Num': 3 as unknown as string, 'X-Name': '学习', 'X-Ctl': 'a\u0001b' }) });
	for (const c of bad) assert.deepEqual(c.extras?.headers, { 'X-Ok': 'yes' });
	const thrown = await run({ requestHeaders: () => { throw new Error('host bug'); } });
	assert.ok(thrown.some((c) => c.purpose === 'learning') && thrown.some((c) => c.purpose === 'dreaming'));
	for (const c of thrown) assert.deepEqual(c.extras?.headers, {});
});

test('completeMemory passes the headers to Pi and sends none by default', async () => {
	const sent: unknown[] = [];
	const registry = { async complete(_m: unknown, _c: unknown, options: any) { sent.push(options.headers); return { stopReason: 'stop', content: [{ type: 'text', text: '{"memories":[]}' }] }; } };
	const ctx = { model: { id: 'm', provider: 'p' }, modelRegistry: registry } as unknown as ExtensionContext;
	await completeMemory(ctx, 's', 'i', AbortSignal.timeout(1000));
	await completeMemory(ctx, 's', 'i', AbortSignal.timeout(1000), undefined, { headers: { 'X-Memory-Purpose': 'learning' } });
	assert.deepEqual(sent, [undefined, { 'X-Memory-Purpose': 'learning' }]);
});
