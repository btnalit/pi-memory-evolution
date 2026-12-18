import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import memoryEvolution, { createMemoryEvolution, STATE_DIR_ENV, type MemoryEvolutionDependencies } from './index.ts';
import { hostRoutingPolicy, DEFAULT_POLICY } from './memory/routing-policy.ts';
import { hostDreamPolicy, DEFAULT_DREAM_POLICY } from './memory/dream-policy.ts';
import { EvolutionError } from './memory/recovery.ts';

// A host embeds the extension with its own settings (docs/embedding.md); a plain Pi install passes
// none, and these tests also pin that nothing changes for it.
async function load(options: MemoryEvolutionDependencies, files: Record<string, string> = {}, factory = false) {
	const dir = mkdtempSync(join(tmpdir(), 'pme-host-'));
	const stateDir = options.stateDir ?? join(dir, 'state');
	mkdirSync(stateDir, { recursive: true });
	for (const [name, text] of Object.entries(files)) writeFileSync(join(stateDir, name), text);
	const hooks = new Map<string, any>(); let command: any; const notes: string[] = [];
	const pi = { on: (e: string, h: any) => hooks.set(e, h), registerTool() {}, registerCommand: (_n: string, o: any) => { command = o.handler; } } as unknown as ExtensionAPI;
	const ctx = { cwd: dir, hasUI: true, model: { provider: 'local', id: 'primary', baseUrl: 'http://127.0.0.1:1/v1' },
		modelRegistry: { getAvailable: () => [{ provider: 'local', id: 'primary', input: ['text'] }, { provider: 'cloud', id: 'other', input: ['text'], baseUrl: 'https://example.invalid/v1' }] },
		sessionManager: { getSessionId: () => 's1' }, ui: { notify: (t: string) => notes.push(t) } } as unknown as ExtensionContext;
	const deps = { env: {}, complete: async () => ({ model: 'local/primary', text: '{"memories":[]}' }), timeoutMs: 30, ...options, stateDir };
	if (factory) {
		// The factory accepts host settings only; the test-only dependencies are proven not to leak by
		// exercising it with the same state directory it was given.
		await createMemoryEvolution({ stateDir, ...(options.policy ? { policy: options.policy } : {}) })(pi);
	} else await memoryEvolution(pi, deps);
	const status = async () => { await command('status', ctx); return notes.at(-1) ?? ''; };
	return { dir, stateDir, status, close: async () => { await hooks.get('session_shutdown')?.({}, ctx); rmSync(dir, { recursive: true, force: true }); } };
}

test('without host settings the store directory policy files apply exactly as before', async () => {
	const f = await load({}, { 'recovery.json': '{"crossProviderFallback": false}', 'dream.json': '{"enabled": false}' });
	try {
		const text = await f.status();
		assert.match(text, /cross-provider fallback=false/u);
		assert.match(text, /Dreaming: disabled in dream\.json\./u);
		assert.doesNotMatch(text, /set by the host/u);
	} finally { await f.close(); }
	// An invalid recovery.json still disables memory with the same file-naming message.
	const g = await load({}, { 'recovery.json': '{"crossProviderFallback": "yes"}' });
	try { assert.match(await g.status(), /recovery\.json is invalid/u); } finally { await g.close(); }
});

test('a host policy replaces recovery.json, locality.json and dream.json; the files are never read', async () => {
	// Files an agent could write to the store directory: valid ones that reopen fallback and dreaming,
	// and an invalid one that would otherwise disable memory entirely.
	for (const files of [
		{ 'recovery.json': '{"crossProviderFallback": true}', 'dream.json': '{"enabled": true}', 'locality.json': '{"localTimeoutMs": 1000}' },
		{ 'recovery.json': 'not json', 'dream.json': 'not json', 'locality.json': 'not json' },
	]) {
		const f = await load({ policy: { routing: { crossProviderFallback: false, callsPerHour: 7 }, dream: { enabled: false } } }, files);
		try {
			const text = await f.status();
			assert.match(text, /cross-provider fallback=false/u);
			assert.match(text, /calls\/hour=\d+\/7/u);
			assert.match(text, /local-model call deadline=300000ms/u, 'locality.json is ignored too');
			assert.match(text, /Dreaming: automatic runs disabled by the host\./u);
			assert.match(text, /Policy: set by the host/u);
			assert.doesNotMatch(text, /invalid/u);
		} finally { await f.close(); }
	}
});

test('an empty host policy locks the host defaults, not the files: no fallback, no automatic dreaming', async () => {
	const f = await load({ policy: {} }, { 'recovery.json': '{"crossProviderFallback": true}', 'dream.json': '{"enabled": true}' });
	try {
		const text = await f.status();
		assert.match(text, /cross-provider fallback=false/u);
		assert.match(text, /Dreaming: automatic runs disabled by the host\./u);
	} finally { await f.close(); }
	// A host opts in explicitly.
	const g = await load({ policy: { routing: { crossProviderFallback: true }, dream: { enabled: true } } });
	try {
		const text = await g.status();
		assert.match(text, /cross-provider fallback=true/u);
		assert.doesNotMatch(text, /disabled by the host/u);
	} finally { await g.close(); }
});

test('an invalid host policy fails at load instead of being reported as a file to fix', async () => {
	for (const policy of [{ routing: { crossProviderFallback: 'no' } }, { routing: { apiKey: 'x' } }, { routing: { localTimeoutMs: 5 } }, { dream: { minHours: 0 } }, { dream: { extra: 1 } }, { dream: { probeEvery: 9 } }])
		await assert.rejects(load({ policy: policy as any }), /Invalid host (routing|dream) policy/u);
	assert.throws(() => hostRoutingPolicy({ fallbackModels: ['no-slash'] }), /Invalid host routing policy/u);
	assert.deepEqual(hostRoutingPolicy({}), { ...DEFAULT_POLICY, crossProviderFallback: false, fallbackModels: [], locality: {} });
	assert.deepEqual(hostDreamPolicy({}), { ...DEFAULT_DREAM_POLICY, enabled: false, habits: false, resident: false });
	assert.throws(() => hostDreamPolicy(null as any), /Invalid host dream policy/u);
	assert.equal(hostDreamPolicy({}).probeEvery, 4, 'a host probes as the default does');
	assert.equal(hostDreamPolicy({ probeEvery: 0 }).probeEvery, 0);
	for (const probeEvery of [2, 9, 4.5, '4']) assert.throws(() => hostDreamPolicy({ probeEvery } as any), /Invalid host dream policy/u, String(probeEvery));
});

test('the store directory: host option, then the environment variable, then Pi\'s agent directory', async () => {
	const root = mkdtempSync(join(tmpdir(), 'pme-host-dir-'));
	try {
		const fromEnv = join(root, 'env-dir'), fromOption = join(root, 'option-dir');
		const hooks = new Map<string, any>();
		const pi = { on: (e: string, h: any) => hooks.set(e, h), registerTool() {}, registerCommand() {} } as unknown as ExtensionAPI;
		const ctx = { cwd: root, hasUI: false, sessionManager: { getSessionId: () => 's1' }, ui: { notify() {} } } as unknown as ExtensionContext;
		const shutdown = async () => { await hooks.get('session_shutdown')?.({}, ctx); };
		// The store opens lazily; the first event that touches it creates the database.
		const touch = async () => { await hooks.get('session_compact')?.({ compactionEntry: { id: 'c1', timestamp: new Date().toISOString(), summary: '## Progress\n### Done\n- Atlas rollout finished' } }, ctx); };
		await memoryEvolution(pi, { env: { [STATE_DIR_ENV]: fromEnv }, complete: async () => ({ model: 'x/y', text: '{"memories":[]}' }) });
		await touch(); await shutdown();
		assert.ok(existsSync(join(fromEnv, 'memory.sqlite')), 'the environment variable moves the store');
		await memoryEvolution(pi, { stateDir: fromOption, env: { [STATE_DIR_ENV]: fromEnv }, complete: async () => ({ model: 'x/y', text: '{"memories":[]}' }) });
		await touch(); await shutdown();
		assert.ok(existsSync(join(fromOption, 'memory.sqlite')), 'the host option wins over the environment');
		// A relative option resolves once, at load, as the environment variable does: changing the
		// working directory afterwards does not move the store.
		const before = process.cwd(), elsewhere = join(root, 'elsewhere'); mkdirSync(elsewhere);
		try {
			process.chdir(root);
			await memoryEvolution(pi, { stateDir: 'relative-dir', env: {}, complete: async () => ({ model: 'x/y', text: '{"memories":[]}' }) });
			process.chdir(elsewhere);
			await touch(); await shutdown();
		} finally { process.chdir(before); }
		assert.ok(existsSync(join(root, 'relative-dir', 'memory.sqlite')), 'a relative option resolves at load');
		assert.ok(!existsSync(join(elsewhere, 'relative-dir')), 'not against a later working directory');
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test('createMemoryEvolution passes host settings through to the extension', async () => {
	const f = await load({ policy: { routing: { callsPerHour: 3 } } }, { 'recovery.json': 'not json' }, true);
	try { assert.match(await f.status(), /calls\/hour=\d+\/3/u); } finally { await f.close(); }
});

test('an empty stateDir is refused at load instead of opening the store in the working directory', async () => {
	const pi = { on() {}, registerTool() {}, registerCommand() {} } as unknown as ExtensionAPI;
	for (const bad of ['', '   ', ' /srv/x', '/srv/x ', '\t/srv/x', 5 as never])
		await assert.rejects(memoryEvolution(pi, { stateDir: bad, env: {}, complete: async () => ({ model: 'x/y', text: '{}' }) }), /Invalid stateDir/u);
	await assert.rejects(async () => createMemoryEvolution({ stateDir: '' })(pi), /Invalid stateDir/u);
	await assert.rejects(async () => createMemoryEvolution({ stateDir: ' /srv/x' })(pi), /Invalid stateDir/u);
});

test('createMemoryEvolution refuses an option it does not know, so a typo cannot fall back to the shared store', async () => {
	const pi = { on() {}, registerTool() {}, registerCommand() {} } as unknown as ExtensionAPI;
	assert.throws(() => createMemoryEvolution({ statedir: '/srv/u1', scope: 'u1' } as never), /Unknown createMemoryEvolution option: statedir/u);
	assert.throws(() => createMemoryEvolution({ stateDir: '/srv/u1', scopes: 'u1' } as never), /Unknown createMemoryEvolution option: scopes/u);
	assert.throws(() => createMemoryEvolution({ complete: async () => ({}) } as never), /Unknown createMemoryEvolution option: complete/u, 'test-only dependencies are not options');
	const dir = mkdtempSync(join(tmpdir(), 'pme-known-'));
	try { await createMemoryEvolution({ stateDir: dir, scope: 'u1', policy: {}, normalizePrompt: (p) => p })(pi); }
	finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an empty PI_MEMORY_EVOLUTION_DIR counts as unset: the store opens under the agent directory', async () => {
	const root = mkdtempSync(join(tmpdir(), 'pme-empty-env-')), before = process.env.PI_CODING_AGENT_DIR;
	const hooks = new Map<string, any>();
	const pi = { on: (e: string, h: any) => hooks.set(e, h), registerTool() {}, registerCommand() {} } as unknown as ExtensionAPI;
	const ctx = { cwd: root, hasUI: false, sessionManager: { getSessionId: () => 's1' }, ui: { notify() {} } } as unknown as ExtensionContext;
	process.env.PI_CODING_AGENT_DIR = join(root, 'agent');
	try {
		await memoryEvolution(pi, { env: { [STATE_DIR_ENV]: '' }, complete: async () => ({ model: 'x/y', text: '{"memories":[]}' }) });
		await hooks.get('session_compact')?.({ compactionEntry: { id: 'c1', timestamp: new Date().toISOString(), summary: '## Progress\n### Done\n- Atlas rollout finished' } }, ctx);
		await hooks.get('session_shutdown')?.({}, ctx);
		assert.ok(existsSync(join(root, 'agent', 'agent-suite', 'memory-evolution', 'memory.sqlite')));
	} finally {
		if (before === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = before;
		rmSync(root, { recursive: true, force: true });
	}
});

test('a blank or space-padded PI_MEMORY_EVOLUTION_DIR is refused at load instead of landing under the working directory', async () => {
	const pi = { on() {}, registerTool() {}, registerCommand() {} } as unknown as ExtensionAPI;
	for (const bad of ['   ', ' /srv/x', '/srv/x\n'])
		await assert.rejects(memoryEvolution(pi, { env: { [STATE_DIR_ENV]: bad }, complete: async () => ({ model: 'x/y', text: '{}' }) }), /Invalid PI_MEMORY_EVOLUTION_DIR/u);
	// A host's stateDir wins, so a bad variable it overrides does not stop it.
	const dir = mkdtempSync(join(tmpdir(), 'pme-env-override-'));
	try {
		await memoryEvolution(pi, { stateDir: dir, env: { [STATE_DIR_ENV]: ' /srv/x' }, complete: async () => ({ model: 'x/y', text: '{}' }) });
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a host that turns fallback on gets the host wording in the fallback warning, not recovery.json', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-host-fallback-'));
	const hooks = new Map<string, any>(); const notes: string[] = []; const calls: string[] = [];
	const pi = { on: (e: string, h: any) => hooks.set(e, h), registerTool() {}, registerCommand() {} } as unknown as ExtensionAPI;
	const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
	const local = { provider: 'ollama', id: 'qwen3', baseUrl: 'http://localhost:11434/v1', api: 'openai-completions', input: ['text'], reasoning: false, contextWindow: 128000, maxTokens: 8192, cost };
	const hosted = { ...local, provider: 'openrouter', id: 'cheap', baseUrl: 'https://openrouter.ai/api/v1', cost: { input: 0.5, output: 0.5, cacheRead: 0.5, cacheWrite: 0.5 } };
	const ctx = { cwd: dir, hasUI: true, model: local, modelRegistry: { getAvailable: () => [hosted] }, sessionManager: { getSessionId: () => 's1' },
		ui: { notify: (t: string) => notes.push(t) } } as unknown as ExtensionContext;
	try {
		await memoryEvolution(pi, { host: true, stateDir: join(dir, 'state'), env: {}, timeoutMs: 30, policy: { routing: { crossProviderFallback: true } },
			complete: async (c: any) => { calls.push(`${c.model.provider}/${c.model.id}`); if (c.model.provider === 'ollama') throw new EvolutionError('rate_limit'); return { model: 'openrouter/cheap', text: '{"memories":[]}' }; } });
		await hooks.get('agent_end')({ messages: [{ role: 'user', timestamp: Date.now(), content: 'Remember, staging uses port 8443.' }] }, ctx);
		await hooks.get('agent_settled')?.({ aborted: false }, ctx);
		const deadline = Date.now() + 3000;
		while (calls.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
		await new Promise((r) => setTimeout(r, 20));
		const fallback = notes.filter((n) => /falling back/u.test(n));
		assert.equal(fallback.length, 1, JSON.stringify({ notes, calls }));
		assert.match(fallback[0]!, /Memory routing is set by the host application\./u);
		assert.doesNotMatch(fallback[0]!, /recovery\.json|locality\.json/u);
	} finally { await hooks.get('session_shutdown')?.({}, ctx); rmSync(dir, { recursive: true, force: true }); }
});
