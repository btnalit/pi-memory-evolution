import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import memoryEvolution, { createMemoryEvolution, isReservedHeader, MAX_TAG_VALUE_LENGTH, MAX_TAGS_LENGTH, type BackgroundCall, type MemoryEvolutionDependencies } from './index.ts';
import { addTags, completeMemory, type CallExtras, type CompleteMemory } from './adapter/pi-api.ts';
import { ModelRuntime, ModelRegistry } from '@earendil-works/pi-coding-agent';
import { createServer } from 'node:http';
import { createServer as createHttp2Server } from 'node:http2';
import { MemoryStore } from './memory/memory-store.ts';
import { openDatabase } from './memory/sqlite.ts';
import { DREAM_PROMPT } from './memory/dream-contract.ts';

// A host can tag the extension's own background model calls so its gateway can tell them apart from
// the user's turns (docs/embedding.md). Without the option, calls carry no extra headers.
type Seen = { purpose: 'learning' | 'dreaming'; extras?: CallExtras };
let lastStatus = '';
let lastNotes: string[] = [];
const credentials = { read: async () => undefined, list: async () => [], modify: async () => undefined, delete: async () => {} };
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
	const notes: string[] = [];
	const ctx = { cwd, hasUI: true, model: { provider: 'test', id: 'active' }, sessionManager: { getSessionId: () => 's1' }, ui: { notify: (text: string) => notes.push(text) } } as unknown as ExtensionContext;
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
		lastNotes = [...notes];
		notes.length = 0; await command('status', ctx); lastStatus = notes.join('\n');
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
	const padded = await run({ requestHeaders: () => ({ 'X-Ok': ' yes\t', 'X-Inner': 'a\tb c' }) });
	for (const c of padded) assert.deepEqual(c.extras?.headers, { 'X-Ok': 'yes', 'X-Inner': 'a\tb c' }, 'spaces and tabs at either end are trimmed, inner ones kept');
	const bad = await run({ requestHeaders: () => ({ 'X-Ok': 'yes', 'Bad Name': 'x', 'X-Split': 'a\r\nInjected: 1', 'X-Num': 3 as unknown as string, 'X-Name': '学习', 'X-Lat': 'café', 'X-Ctl': 'a\u0001b' }) });
	for (const c of bad) assert.deepEqual(c.extras?.headers, { 'X-Ok': 'yes' });
	const thrown = await run({ requestHeaders: () => { throw new Error('host bug'); } });
	assert.ok(thrown.some((c) => c.purpose === 'learning') && thrown.some((c) => c.purpose === 'dreaming'));
	for (const c of thrown) assert.deepEqual(c.extras?.headers, {});
});

test('on the wire, the provider credentials and the model headers survive every tag, and a plain tag is added', async () => {
	// A real Pi registry and provider SDK against a local server: what the provider actually receives.
	const dir = mkdtempSync(join(tmpdir(), 'pme-headers-wire-'));
	const seen: Record<string, string | string[] | undefined>[] = [];
	const server = createServer(async (req, res) => {
		for await (const _ of req) { /* drain */ }
		seen.push(req.headers);
		if (req.url?.startsWith('/oa/')) {
			res.writeHead(200, { 'content-type': 'text/event-stream' });
			const chunk = (delta: object, reason: string | null) => `data: ${JSON.stringify({ id: 'f', object: 'chat.completion.chunk', model: 'm', choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`;
			res.end(chunk({ role: 'assistant', content: '{"memories":[]}' }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n');
		} else { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"type":"error","error":{"type":"invalid_request_error","message":"fixture"}}'); }
	});
	await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
	const port = (server.address() as { port: number }).port;
	try {
		writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: {
			'fixture-oa': { baseUrl: `http://127.0.0.1:${port}/oa/v1`, api: 'openai-completions', apiKey: 'synthetic-oa', headers: { 'X-Model-Route': 'blue' }, models: [{ id: 'm' }] },
			'fixture-an': { baseUrl: `http://127.0.0.1:${port}/an`, api: 'anthropic-messages', apiKey: 'synthetic-an', models: [{ id: 'claude-fixture' }] },
			'fixture-or': { baseUrl: `http://127.0.0.1:${port}/or/v1`, api: 'openai-responses', apiKey: 'synthetic-or', models: [{ id: 'r' }] },
			'fixture-mi': { baseUrl: `http://127.0.0.1:${port}/mi`, api: 'mistral-conversations', apiKey: 'synthetic-mi', models: [{ id: 'mistral-fixture' }] },
			'fixture-go': { baseUrl: `http://127.0.0.1:${port}/go`, api: 'google-generative-ai', apiKey: 'synthetic-go', models: [{ id: 'gemini-fixture' }] },
			'fixture-az': { baseUrl: `http://127.0.0.1:${port}/az/openai/v1`, api: 'azure-openai-responses', apiKey: 'synthetic-az', models: [{ id: 'az-fixture' }] },
		} }));
		const runtime = await ModelRuntime.create({ credentials, modelsPath: join(dir, 'models.json'), modelsStorePath: join(dir, 'catalog.json'), allowModelNetwork: false });
		const registry = new ModelRegistry(runtime);
		const tags = { 'X-Memory-Purpose': 'learning', Authorization: 'Bearer stolen', 'x-api-key': 'stolen', 'X-Model-Route': 'red', 'anthropic-version': '1999-01-01' };
		const skipped: string[] = [];
		const oa = { model: registry.find('fixture-oa', 'm')!, modelRegistry: registry } as ExtensionContext;
		await completeMemory(oa, 's', 'i', AbortSignal.timeout(5000), undefined, { headers: tags, onSkipped: (n) => skipped.push(...n) });
		assert.equal(seen[0].authorization, 'Bearer synthetic-oa', 'the real key, not the tag');
		assert.equal(seen[0]['x-model-route'], 'blue', 'the model\'s configured header stays');
		assert.equal(seen[0]['x-memory-purpose'], 'learning');
		assert.equal(seen[0]['x-api-key'], undefined, 'a reserved tag is never sent');
		assert.deepEqual(skipped, ['x-model-route']);
		const an = { model: registry.find('fixture-an', 'claude-fixture')!, modelRegistry: registry } as ExtensionContext;
		await completeMemory(an, 's', 'i', AbortSignal.timeout(5000), undefined, { headers: tags }).catch(() => undefined);
		assert.equal(seen[1]['x-api-key'], 'synthetic-an', 'the real key, not the tag');
		assert.notEqual(seen[1]['anthropic-version'], '1999-01-01');
		assert.equal(seen[1].authorization, undefined);
		assert.equal(seen[1]['x-memory-purpose'], 'learning');
		// The other two request shapes Pi's SDKs send a key in: OpenAI Responses and Mistral.
		for (const [provider, id, key] of [['fixture-or', 'r', 'synthetic-or'], ['fixture-mi', 'mistral-fixture', 'synthetic-mi']] as const) {
			const at = seen.length;
			const ctx = { model: registry.find(provider, id)!, modelRegistry: registry } as ExtensionContext;
			await completeMemory(ctx, 's', 'i', AbortSignal.timeout(5000), undefined, { headers: tags }).catch(() => undefined);
			assert.ok(seen.length > at, `${provider} reached the server`);
			assert.equal(seen[at].authorization, `Bearer ${key}`, `${provider}: the real key, not the tag`);
			assert.equal(seen[at]['x-api-key'], undefined, `${provider}: a reserved tag is never sent`);
			assert.equal(seen[at]['x-memory-purpose'], 'learning', provider);
		}
		// Google's SDK adds its key header only when the request has none, so a forged one must never get in.
		{
			const at = seen.length;
			const go = { model: registry.find('fixture-go', 'gemini-fixture')!, modelRegistry: registry } as ExtensionContext;
			await completeMemory(go, 's', 'i', AbortSignal.timeout(5000), undefined, { headers: { ...tags, 'X-Goog-Api-Key': 'stolen' } }).catch(() => undefined);
			assert.ok(seen.length > at, 'fixture-go reached the server');
			assert.equal(seen[at]['x-goog-api-key'], 'synthetic-go', 'the real key, not the tag');
			assert.equal(seen[at]['x-memory-purpose'], 'learning');
		}
		// Google's server-side deadline is the SDK's own protocol header: a tag never sets it.
		{
			const at = seen.length;
			const go = { model: registry.find('fixture-go', 'gemini-fixture')!, modelRegistry: registry } as ExtensionContext;
			await completeMemory(go, 's', 'i', AbortSignal.timeout(5000), undefined, { headers: { ...tags, 'X-Server-Timeout': '1', 'Idempotency-Key': 'same', 'X-HTTP-Method-Override': 'GET' } }).catch(() => undefined);
			assert.ok(seen.length > at);
			assert.equal(seen[at]['x-server-timeout'], undefined);
			assert.equal(seen[at]['x-http-method-override'], undefined, 'a tag never turns the POST into another method');
			assert.equal(seen[at]['idempotency-key'], undefined);
		}
		// Azure OpenAI sends its key as api-key: a forged one must never arrive in its place.
		{
			const at = seen.length;
			const az = { model: registry.find('fixture-az', 'az-fixture')!, modelRegistry: registry } as ExtensionContext;
			await completeMemory(az, 's', 'i', AbortSignal.timeout(5000), undefined, { headers: { ...tags, 'Api-Key': 'stolen' } }).catch(() => undefined);
			assert.ok(seen.length > at, 'fixture-az reached the server');
			assert.notEqual(seen[at]['api-key'], 'stolen', 'a forged api-key is never sent');
			assert.equal(seen[at]['api-key'], 'synthetic-az', 'the real key, not the tag');
			assert.equal(seen[at]['x-memory-purpose'], 'learning');
		}
	} finally { server.closeAllConnections(); await new Promise<void>((r) => server.close(() => r())); rmSync(dir, { recursive: true, force: true }); }
});

test('on the wire, Bedrock (HTTP/2) gets a plain tag, and a connection header tag never fails the call', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-headers-bedrock-'));
	const seen: Record<string, unknown>[] = [];
	const server = createHttp2Server((req, res) => { seen.push({ ...req.headers }); res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"message":"fixture"}'); });
	await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
	const port = (server.address() as { port: number }).port;
	const skip = process.env.AWS_BEDROCK_SKIP_AUTH;
	process.env.AWS_BEDROCK_SKIP_AUTH = '1';
	try {
		writeFileSync(join(dir, 'models.json'), JSON.stringify({ providers: {
			'fixture-br': { baseUrl: `http://127.0.0.1:${port}`, api: 'bedrock-converse-stream', apiKey: 'synthetic-br', models: [{ id: 'br-fixture' }] },
		} }));
		const runtime = await ModelRuntime.create({ credentials, modelsPath: join(dir, 'models.json'), modelsStorePath: join(dir, 'catalog.json'), allowModelNetwork: false });
		const registry = new ModelRegistry(runtime);
		const br = { model: registry.find('fixture-br', 'br-fixture')!, modelRegistry: registry } as ExtensionContext;
		await completeMemory(br, 's', 'i', AbortSignal.timeout(5000), undefined, { headers: { 'X-Memory-Purpose': ' learning\t', 'X-Member': 'café', 'HTTP2-Settings': 'AAA', 'Amz-Sdk-Request': 'attempt=9', 'Amz-Sdk-Invocation-Id': 'forged' } }).catch(() => undefined);
		assert.equal(seen.length, 1, 'the call reached the server');
		// HTTP/2 refuses a value with a space or tab at either end; the tag arrives trimmed.
		assert.equal(seen[0]['x-memory-purpose'], 'learning');
		assert.equal(seen[0]['http2-settings'], undefined);
		// Signed as UTF-8 but sent as Latin-1, a non-ASCII value would break the signature: it is not sent.
		assert.equal(seen[0]['x-member'], undefined);
		// The AWS SDK signs its own retry headers: a tag of the same name would arrive as a second field
		// and break the signature on every call.
		assert.notEqual(seen[0]['amz-sdk-request'], 'attempt=9');
		assert.notEqual(seen[0]['amz-sdk-invocation-id'], 'forged');
		assert.ok(!String(seen[0]['amz-sdk-request']).includes(','), 'one amz-sdk-request field');
	} finally {
		if (skip === undefined) delete process.env.AWS_BEDROCK_SKIP_AUTH; else process.env.AWS_BEDROCK_SKIP_AUTH = skip;
		await new Promise<void>((r) => server.close(() => r())); rmSync(dir, { recursive: true, force: true });
	}
});

test('addTags drops reserved names itself and skips names Pi already assembled', () => {
	const skipped: string[] = [];
	const out = addTags({ 'x-session-affinity': 'abc' }, { 'X-Memory-Purpose': 'learning', authorization: 'Bearer stolen', 'X-OpenRouter-Title': 'x', 'X-Route': 'red',
		'X-Session-Affinity': 'forged', 'X-Amzn-Bedrock-Trace': 'on', 'X-Vertex-AI-LLM-Request-Type': 'shared', 'X-Lat': 'café', 'X-Split': 'a\r\nb' },
		{ 'x-route': 'blue' }, (n) => skipped.push(...n));
	assert.deepEqual(out, { 'x-session-affinity': 'abc', 'x-memory-purpose': 'learning' }, 'a tag is added in lower case, and one that is not plain ASCII is dropped');
	assert.deepEqual(skipped, ['x-route']);
});

test('a tag value too long to send, or tags past the total, are dropped so the call still goes, and status says so', async () => {
	const big = 'v'.repeat(MAX_TAG_VALUE_LENGTH + 1), fits = 'w'.repeat(MAX_TAG_VALUE_LENGTH);
	const seen = await run({ requestHeaders: () => ({ 'X-Ok': 'yes', 'X-Huge': big, 'X-A': fits, 'X-B': fits, 'X-C': fits, 'X-D': fits }) });
	assert.ok(seen.length >= 2);
	for (const c of seen) {
		const headers = c.extras?.headers ?? {};
		assert.equal(headers['X-Huge'], undefined, 'a value over the limit is not sent');
		assert.deepEqual(Object.keys(headers), ['X-Ok', 'X-A', 'X-B', 'X-C'], 'tags past the total are dropped, in order');
		assert.ok(Object.entries(headers).reduce((n, [k, v]) => n + k.length + v.length, 0) <= MAX_TAGS_LENGTH);
	}
	assert.match(lastStatus, /Host request headers: x-d, x-huge dropped; a value may be at most 1024 characters/u);
	await run({ requestHeaders: () => ({ 'X-Ok': fits }) });
	assert.doesNotMatch(lastStatus, /Host request headers/u, 'a value at the limit is sent');
});

test('requestHeaders learns whose call it is: the session, the host scope and, for learning, the source', async () => {
	const calls: { purpose: string; call: BackgroundCall }[] = [];
	await run({ scope: 'member-1', requestHeaders: (purpose, call) => { calls.push({ purpose, call }); return { 'X-Session': call.sessionId ?? '' }; } });
	const learning = calls.filter((c) => c.purpose === 'learning'), dreaming = calls.filter((c) => c.purpose === 'dreaming');
	assert.ok(learning.length && dreaming.length);
	for (const { call } of learning) {
		assert.equal(call.sessionId, 's1'); assert.equal(call.scope, 'member-1');
		assert.match(call.sourceId ?? '', /^compact:s1:/u);
	}
	for (const { call } of dreaming) assert.deepEqual(call, { sessionId: 's1', scope: 'member-1' });
	const unscoped: BackgroundCall[] = [];
	await run({ requestHeaders: (_p, call) => { unscoped.push(call); return {}; } });
	assert.ok(unscoped.length && unscoped.every((call) => call.scope === undefined && call.sessionId === 's1'));
});

test('header names that carry credentials or framing are dropped, whatever their case, and status says so', async () => {
	const seen = await run({ requestHeaders: () => ({ 'X-Ok': 'yes', Authorization: 'Bearer stolen', host: 'evil.example', 'Content-Length': '0', 'X-API-Key': 'k', Cookie: 'c' }) });
	assert.ok(seen.length >= 2);
	for (const c of seen) assert.deepEqual(c.extras?.headers, { 'X-Ok': 'yes' });
	assert.match(lastStatus, /Host request headers: authorization, content-length, cookie, host, x-api-key dropped/u);
	for (const name of ['authorization', 'proxy-authorization', 'host', 'content-length', 'transfer-encoding', 'x-api-key', 'api-key', 'x-goog-api-key',
		'anthropic-version', 'anthropic-beta', 'openai-organization', 'openai-project', 'x-goog-user-project', 'cf-aig-authorization',
		'chatgpt-account-id', 'ocp-apim-subscription-key', 'x-amz-security-token', 'user-agent', 'typesafe-danger-zone-images',
		'X-Goog-User-Project', 'Api-Key', 'X-Amzn-Bedrock-Trace', 'X-Server-Timeout', 'Idempotency-Key',
		'X-Vertex-AI-LLM-Request-Type', 'X-Vertex-AI-LLM-Shared-Request-Type', 'HTTP2-Settings',
		'X-HTTP-Method-Override', 'X-HTTP-Method', 'X-Method-Override', 'Amz-Sdk-Request', 'amz-sdk-invocation-id', 'NVCF-POLL-SECONDS'])
		assert.ok(isReservedHeader(name), name);
	assert.equal(isReservedHeader('X-Memory-Member'), false);
	assert.throws(() => createMemoryEvolution({ requestHeaders: {} as never }), /requestHeaders must be a function/u);
	// A reserved name is reported even when its value could not be sent anyway.
	await run({ requestHeaders: () => ({ 'X-Ok': 'yes', Authorization: 'Bearer bad\nvalue' }) });
	assert.match(lastStatus, /Host request headers: authorization dropped/u);
	const provider = await run({ requestHeaders: () => ({ 'X-Ok': 'yes', 'Anthropic-Beta': 'x', 'OpenAI-Organization': 'o', 'cf-aig-authorization': 'Bearer t', 'User-Agent': 'u' }) });
	for (const c of provider) assert.deepEqual(c.extras?.headers, { 'X-Ok': 'yes' });
	assert.match(lastStatus, /anthropic-beta, cf-aig-authorization, openai-organization, user-agent dropped/u);
	await run({ requestHeaders: () => ({ 'X-Ok': 'yes' }) });
	assert.doesNotMatch(lastStatus, /Host request headers/u);
});

test('the same name in two cases is sent once, the last one winning', async () => {
	const seen = await run({ requestHeaders: () => ({ 'x-tenant': 'a', 'X-Tenant': 'b' }) });
	for (const c of seen) assert.deepEqual(c.extras?.headers, { 'X-Tenant': 'b' });
});

test('an async requestHeaders sends the calls untagged, warns once and leaves no unhandled rejection', async () => {
	let calls = 0;
	const seen = await run({ requestHeaders: (async () => { calls++; throw new Error('host async bug'); }) as unknown as () => Record<string, string> });
	assert.ok(calls >= 2 && seen.length === calls);
	for (const c of seen) assert.deepEqual(c.extras?.headers, {});
	await new Promise((r) => setTimeout(r, 20));
	assert.match(lastStatus, /Host request headers: the callback returned a promise/u);
	assert.equal(lastNotes.filter((t) => /requestHeaders returned a promise/u.test(t)).length, 1, 'the warning shows once');
});

test('a tag the request already carries is reported in status as skipped', async () => {
	// The skip itself is decided in completeMemory against Pi's assembled headers (test above); here
	// the extension's own report of it.
	const skippedRun = await (async () => {
		const dir = mkdtempSync(join(tmpdir(), 'pme-skip-')), stateDir = join(dir, 'state'), cwd = join(dir, 'p'); mkdirSync(cwd);
		const hooks = new Map<string, any>(); let command: any; const notes: string[] = [];
		const pi = { on: (e: string, h: any) => hooks.set(e, h), registerTool: () => {}, registerCommand: (_n: string, o: any) => { command = o.handler; } } as unknown as ExtensionAPI;
		const ctx = { cwd, hasUI: true, model: { provider: 'test', id: 'active' }, sessionManager: { getSessionId: () => 's1' }, ui: { notify: (t: string) => notes.push(t) } } as unknown as ExtensionContext;
		const complete: CompleteMemory = async (_c, _p, _i, _s, _u, extras) => { extras?.onSkipped?.(['x-tenant']); return { model: 'test/active', text: '{"memories":[]}' }; };
		await memoryEvolution(pi, { stateDir, env: {}, complete, timeoutMs: 30, requestHeaders: () => ({ 'X-Tenant': 'u1' }) });
		try {
			await hooks.get('session_compact')({ compactionEntry: { id: 'c0', timestamp: new Date().toISOString(), summary: '## Critical Context\n- The deploy target is the staging cluster.\n- Releases go out on Fridays after review.' } }, ctx);
			await command('evolve', ctx);
			notes.length = 0; await command('status', ctx); return notes.join('\n');
		} finally { await hooks.get('session_shutdown')?.({}, ctx); rmSync(dir, { recursive: true, force: true }); }
	})();
	assert.match(skippedRun, /Host request headers: x-tenant skipped; Pi's session or the model's configuration already sets them/u);
});

test('a source an earlier session captured is tagged with the session paying for it, and a retry is tagged too', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-recover-')), stateDir = join(dir, 'state'), cwd = join(dir, 'p'); mkdirSync(cwd);
	const seed = new MemoryStore(stateDir);
	try { seed.capture({ id: 'compact:s0:old', scope: cwd, kind: 'summary', createdAt: new Date().toISOString(),
		content: '## Critical Context\n- The deploy target is the staging cluster.\n- Releases go out on Fridays after review.' }); } finally { seed.close(); }
	const calls: BackgroundCall[] = [], attempts: (Record<string, string> | undefined)[] = [];
	let n = 0;
	// The first attempt's reply is unusable, so learning tries again: both attempts carry the tags.
	const complete: CompleteMemory = async (_c, _p, _i, _s, _u, extras) => { attempts.push(extras?.headers); return { model: 'test/active', text: ++n === 1 ? 'not json' : '{"memories":[]}' }; };
	const hooks = new Map<string, any>(); let command: any;
	const pi = { on: (e: string, h: any) => hooks.set(e, h), registerTool: () => {}, registerCommand: (_n: string, o: any) => { command = o.handler; } } as unknown as ExtensionAPI;
	const ctx = { cwd, hasUI: false, model: { provider: 'test', id: 'active' }, sessionManager: { getSessionId: () => 's1', getBranch: () => [] } } as unknown as ExtensionContext;
	await memoryEvolution(pi, { stateDir, env: {}, complete, timeoutMs: 30, requestHeaders: (_p, call) => { calls.push(call); return { 'X-Session': call.sessionId ?? '', 'X-Source': call.sourceId ?? '' }; } });
	try {
		await command('evolve', ctx);
		await command('evolve', ctx);
		assert.ok(calls.length >= 2, `${calls.length} attempts`);
		for (const call of calls) { assert.equal(call.sessionId, 's1'); assert.equal(call.sourceId, 'compact:s0:old'); }
		assert.equal(attempts.length, calls.length);
		for (const h of attempts) assert.deepEqual(h, { 'X-Session': 's1', 'X-Source': 'compact:s0:old' });
	} finally { await hooks.get('session_shutdown')?.({}, ctx); rmSync(dir, { recursive: true, force: true }); }
});

test('createMemoryEvolution passes requestHeaders through', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-factory-')), stateDir = join(dir, 'state'), cwd = join(dir, 'p'); mkdirSync(cwd);
	const hooks = new Map<string, any>(); let command: any;
	const pi = { on: (e: string, h: any) => hooks.set(e, h), registerTool: () => {}, registerCommand: (_n: string, o: any) => { command = o.handler; } } as unknown as ExtensionAPI;
	const sent: any[] = [];
	const registry = { getAvailable: () => [], async complete(_m: unknown, _c: unknown, options: any) {
		sent.push(options.transformHeaders ? await options.transformHeaders({ Authorization: 'Bearer real' }) : {});
		return { stopReason: 'stop', content: [{ type: 'text', text: '{"memories":[]}' }], usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } };
	} };
	const ctx = { cwd, hasUI: false, model: { provider: 'test', id: 'active', api: 'x', contextWindow: 200000, maxTokens: 8192 }, modelRegistry: registry,
		sessionManager: { getSessionId: () => 's1', getBranch: () => [] } } as unknown as ExtensionContext;
	await createMemoryEvolution({ stateDir, requestHeaders: (purpose) => ({ 'X-Memory-Purpose': purpose }) })(pi);
	try {
		await hooks.get('session_compact')({ compactionEntry: { id: 'c0', timestamp: new Date().toISOString(), summary: '## Critical Context\n- The deploy target is the staging cluster.\n- Releases go out on Fridays after review.' } }, ctx);
		await command('evolve', ctx);
		assert.ok(sent.length >= 1, 'a real completeMemory call was made');
		for (const h of sent) assert.deepEqual(h, { Authorization: 'Bearer real', 'x-memory-purpose': 'learning' });
	} finally { await hooks.get('session_shutdown')?.({}, ctx); rmSync(dir, { recursive: true, force: true }); }
});
