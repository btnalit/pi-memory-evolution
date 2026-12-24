import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import memoryEvolution, { openMemoryAdmin, type AdminStatus, type MemoryEvolutionDependencies } from './index.ts';
import type { HostCount } from './memory/host-counts.ts';
import { MemoryStore } from './memory/memory-store.ts';
import { openDatabase } from './memory/sqlite.ts';

// What only a running extension knows, how the host's own callbacks did, reaches the host's page through the
// store (docs/embedding.md, "How the memory is doing"). The other fields are in admin.test.ts.
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const never = () => new Promise<never>(() => {});
const boom = () => { throw new Error('a fault of the host'); };
/** The embedded extension on one store that knows about Atlas's port, and that store seen from outside. */
async function using(options: Partial<MemoryEvolutionDependencies>, fn: (f: Awaited<ReturnType<typeof open>>) => Promise<void>) {
	const f = await open(options);
	try { await fn(f); } finally { await f.close(); rmSync(f.dir, { recursive: true, force: true }); }
}
async function open(options: Partial<MemoryEvolutionDependencies>) {
	const dir = mkdtempSync(join(tmpdir(), 'pme-host-status-')), stateDir = join(dir, 'state');
	const seed = new MemoryStore(stateDir, { legacyImport: false });
	try {
		seed.capture({ id: 'compact:s0:1', scope: '/p', kind: 'summary', content: '## Critical Context\n- The Atlas port is 5432.', createdAt: new Date().toISOString() });
		seed.finishEvolution(seed.beginEvolution('compact:s0:1')!, [], 'test/active');
	} finally { seed.close(); }
	const hooks = new Map<string, any>(), notes: string[] = []; let command: any, sent = 0;
	const pi = { on: (e: string, h: any) => hooks.set(e, h), registerTool() {}, registerCommand: (_n: string, o: any) => { command = o.handler; } } as unknown as ExtensionAPI;
	const model = { provider: 'p', id: 'main', input: ['text'], contextWindow: 128000, maxTokens: 4096, api: 'openai-completions' };
	const ctx = { cwd: dir, hasUI: true, mode: 'rpc', isIdle: () => true, model, modelRegistry: { getAvailable: () => [model] }, ui: { notify: (t: string) => notes.push(t) },
		sessionManager: { getSessionId: () => 's1', getBranch: () => [] } } as unknown as ExtensionContext;
	await memoryEvolution(pi, { host: true, env: {}, pollMs: 60_000, idlePollMs: 5, onDigestTimeoutMs: 30, policy: { dream: { enabled: false } },
		complete: async (_c, _p, _i, _s, _u, extras) => { sent++; extras?.onSkipped?.(['x-session-id']); return { model: 'p/main', text: '{"memories":[]}' }; }, ...options, stateDir });
	const fire = (event: string, value: object = {}) => hooks.get(event)?.(value, ctx);
	const status = (): AdminStatus => { const admin = openMemoryAdmin({ stateDir }); try { return admin.status(); } finally { admin.close(); } };
	const sql = (text: string) => { const db = openDatabase(join(stateDir, 'memory.sqlite')); try { return db.prepare(text).all(); } finally { db.close(); } };
	const erase = () => { const admin = openMemoryAdmin({ stateDir }); try { admin.erase(); } finally { admin.close(); } };
	return { dir, fire, status, sql, notes, erase, sent: () => sent, text: async () => { await command('status', ctx); return notes.at(-1)!; },
		counts: () => Object.fromEntries(Object.entries(status().host.counts).map(([what, { n }]) => [what, n])),
		stored: () => sql("SELECT value FROM metadata WHERE key='host_counts'").length === 1,
		prompt: (prompt = 'What is the Atlas port?') => fire('before_agent_start', { prompt, systemPrompt: 'S' }),
		settle: async (said = 'What is the Atlas port?') => { await fire('agent_end', { messages: [{ role: 'user', timestamp: Date.now(), content: said }] }); await fire('agent_settled'); },
		learned: async (n: number) => { for (let i = 0; i < 400 && sent < n; i++) await wait(5); assert.equal(sent, n, 'the model was asked'); },
		close: () => fire('session_shutdown', { reason: 'quit' }) };
}

const CALLBACKS: [what: HostCount, options: Partial<MemoryEvolutionDependencies>, n?: number][] = [
	['filterPromise', { filter: (async () => true) as never }],
	['filterFailed', { filter: boom }],
	['onResidentTimeout', { onResident: never }],
	['onResidentFailed', { onResident: boom }],
	['onDigestTimeout', { onDigest: never }],
	['onDigestFailed', { onDigest: async () => boom() }],
	['learnFromFailed', { learnFrom: boom }],
	['learnFromFailed', { learnFrom: () => 'yesterday' }],
];
for (const [what, options] of CALLBACKS) test(`status counts ${what}, from the end of the turn on`, () => using(options, async (f) => {
	const from = Date.now();
	await f.fire('session_start');
	await f.prompt();
	assert.deepEqual(f.counts(), {}, 'the turn is not over');
	await f.settle('hello');
	assert.deepEqual(f.counts(), { [what]: 1 });
	const { last } = f.status().host.counts[what]!;
	assert.ok(Date.parse(last) >= from && Date.parse(last) <= Date.now());
	await f.prompt(); await f.settle('hello');
	assert.deepEqual(f.counts(), { [what]: 2 }, 'added up, each counted once');
}));

test('status counts each reading of a message the host\'s normalizePrompt fails on', () => using({ normalizePrompt: boom }, async (f) => {
	await f.prompt(); await f.settle();
	const { normalizePromptFailed: n, ...rest } = f.counts();
	assert.ok(n! >= 2, 'the prompt and the message it became'); assert.deepEqual(rest, {});
}));

test('status counts a prompt whose resident block could not be put together, for a host that takes it', async () => {
	const { historyWatermark } = MemoryStore.prototype, dream = { enabled: true, habits: true, resident: true };
	try {
		MemoryStore.prototype.historyWatermark = boom;
		await using({ policy: { dream }, onResident: () => {} }, async (f) => {
			await f.prompt(); await f.settle('hello');
			assert.deepEqual(f.counts(), { blockUnread: 1 });
			assert.match(await f.text(), /\nResident block: could not be read on 1 prompt\(s\)/u);
		});
		await using({ policy: { dream } }, async (f) => {
			await f.prompt(); await f.settle('hello');
			assert.equal(f.stored(), false, 'without onResident the host has no block to miss');
		});
	} finally { MemoryStore.prototype.historyWatermark = historyWatermark; }
});

test('a callback that fails after its time is up is counted as late, once', () => using({ onDigest: async () => { await wait(60); boom(); } }, async (f) => {
	await f.prompt(); await wait(60); await f.settle('hello');
	assert.deepEqual(f.counts(), { onDigestTimeout: 1 });
}));

test('a notice the host did not take is counted once its time is up, and saved with the next turn or at the close', () => using({ onNotice: () => false, learnFrom: () => 'yesterday' }, async (f) => {
	await f.prompt(); await f.settle('hello');
	assert.deepEqual(f.counts(), { learnFromFailed: 1 }, 'the notice about it goes out as the turn ends');
	await wait(5);
	assert.deepEqual(f.counts(), { learnFromFailed: 1 });
	await f.close();
	assert.deepEqual(f.counts(), { learnFromFailed: 2, onNoticeMissed: 1 }, 'the close asks learnFrom once more');
}));

test('what background calls had to do without is saved with the next turn', async () => {
	for (const [what, requestHeaders] of [['requestHeadersPromise', async () => ({})], ['requestHeadersFailed', boom]] as const) await using({ requestHeaders: requestHeaders as never }, async (f) => {
		await f.fire('session_start');
		await f.prompt(); await f.settle('From now on always answer in English.');
		await f.learned(1);
		assert.deepEqual(f.counts(), {}, 'learning went on after the turn');
		await f.prompt(); await f.settle('hello');
		assert.deepEqual(f.counts(), { [what]: 1 });
	});
});

test('status names the request headers that were not sent, each once', () => using({ requestHeaders: () => ({ Cookie: 'a', 'X-Long': 'y'.repeat(5000), 'X-Fine': 'z' }) }, async (f) => {
	await f.fire('session_start');
	await f.prompt(); await f.settle('From now on always answer in English.');
	await f.learned(1);
	await f.close();
	assert.deepEqual(f.status().host, { counts: {}, droppedHeaders: { reserved: ['cookie'], present: ['x-session-id'], tooLong: ['x-long'] } });
}));

test('nothing new, nothing written: a turn without a fault, and every standalone install', async () => {
	const good: Partial<MemoryEvolutionDependencies> = { normalizePrompt: (text) => text, filter: () => true, onDigest: () => {}, onResident: () => {}, requestHeaders: () => ({ 'X-Fine': 'z' }), onNotice: () => {}, learnFrom: () => 0,
		complete: async () => ({ model: 'p/main', text: '{"memories":[]}' }) };
	for (const options of [good, { host: false, policy: undefined }]) await using(options, async (f) => {
		await f.fire('session_start');
		await f.prompt(); await f.settle('From now on always answer in English.');
		await f.prompt(); await f.settle('hello');
		await f.close();
		assert.equal(f.stored(), false);
		assert.ok(f.sql('SELECT id FROM sources').length > 1, 'fixture: the turn was learned from');
	});
	// A fault counted once is not written again by the turns after it.
	let broken = true;
	await using({ onDigest: () => { if (broken) boom(); }, requestHeaders: () => ({ Cookie: 'a' }) }, async (f) => {
		await f.fire('session_start');
		await f.prompt(); await f.settle('From now on always answer in English.');
		await f.learned(1);
		broken = false;
		await f.prompt(); await f.settle('hello');
		assert.deepEqual([f.counts(), f.status().host.droppedHeaders.reserved], [{ onDigestFailed: 1 }, ['cookie']]);
		f.sql("DELETE FROM metadata WHERE key='host_counts'");
		await f.prompt(); await f.settle('hello'); await f.close();
		assert.equal(f.stored(), false);
	});
});

test('counts that cannot be written now are written the next time, and the turn is learned from all the same', () => using({ onDigest: boom, requestHeaders: () => ({ Cookie: 'a' }) }, async (f) => {
	await f.fire('session_start');
	f.sql("CREATE TRIGGER busy BEFORE INSERT ON metadata WHEN NEW.key='host_counts' BEGIN SELECT RAISE(ABORT,'busy'); END");
	await f.prompt(); await f.settle('From now on always answer in English.');
	await f.learned(1);
	await f.prompt(); await f.settle('hello');
	assert.deepEqual(f.status().host, { counts: {}, droppedHeaders: { reserved: [], present: [], tooLong: [] } });
	assert.deepEqual(f.notes, [], 'and nobody is told');
	f.sql('DROP TRIGGER busy');
	await f.prompt(); await f.settle('hello');
	assert.deepEqual([f.counts(), f.status().host.droppedHeaders.reserved], [{ onDigestFailed: 3 }, ['cookie']]);
}));

test('after an erase a Pi that goes on counts from nothing: nothing from before it, and the names of the headers it still drops', () => using({ onDigest: boom, requestHeaders: () => ({ Cookie: 'a' }) }, async (f) => {
	const none = { counts: {}, droppedHeaders: { reserved: [], present: [], tooLong: [] } };
	await f.fire('session_start');
	await f.prompt(); await f.settle('From now on always answer in English.');
	await f.learned(1);
	await f.prompt(); await f.settle('hello');
	assert.deepEqual([f.counts(), f.status().host.droppedHeaders.reserved], [{ onDigestFailed: 2 }, ['cookie']], 'fixture');

	await f.prompt(); // counted, and not written yet
	f.erase(); await wait(2);
	await f.settle('hello');
	assert.deepEqual(f.status().host, none);
	assert.doesNotMatch(await f.text(), /cookie/u);

	await f.prompt(); await f.settle('From now on always answer in French.');
	await f.learned(2);
	await f.prompt(); await f.settle('hello');
	assert.deepEqual(f.status().host.droppedHeaders, { reserved: ['cookie'], present: ['x-session-id'], tooLong: [] });
	assert.deepEqual(f.counts(), { onDigestFailed: 2 });
}));

test('erased while the closing session still waits for a model: nothing from before is written after it', async () => {
	let erase = () => {}, asked = 0;
	for (const erased of [false, true]) await using({ requestHeaders: () => ({ Cookie: 'a' }), complete: (_c, _p, _i, signal) => new Promise((_, reject) => { asked++; signal.addEventListener('abort', () => { erase(); reject(new Error('cancelled')); }); }) }, async (f) => {
		asked = 0; erase = erased ? f.erase : () => {};
		await f.fire('session_start');
		await f.prompt(); await f.settle('From now on always answer in English.');
		for (let i = 0; i < 400 && !asked; i++) await wait(5);
		assert.deepEqual([asked, f.stored()], [1, false], 'fixture: the call has dropped the header, and that is not written yet');
		await f.close();
		assert.deepEqual(f.status().host.droppedHeaders.reserved, erased ? [] : ['cookie']);
		assert.equal(f.stored(), !erased);
	});
});
