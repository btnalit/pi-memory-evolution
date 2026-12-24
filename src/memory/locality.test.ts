import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { callTimeoutMs, inferLocality, localityOf } from './locality.ts';
import { DEFAULT_POLICY, INVALID_LOCALITY_MESSAGE, INVALID_POLICY_MESSAGE, loadRoutingPolicy } from './routing-policy.ts';
import { MemoryStore } from './memory-store.ts';
import { evolveRouted, modelKey, routeCandidates } from './scheduler.ts';
import { EvolutionError } from './recovery.ts';

// Review: cross-provider fallback stays on by default and is never a hard block, but where a model
// runs (the user's machine or network vs a hosted provider) shapes the order, the timeout and the
// notice. The endpoint decides by default; `locality` in locality.json overrides it.
test('locality is inferred from the endpoint, without DNS', () => {
 const local = ['http://localhost:11434/v1', 'http://127.0.0.1:1234', 'http://[::1]:8080', 'http://10.0.0.5/v1', 'http://172.20.1.1',
  'http://192.168.1.20:8000/v1', 'http://100.101.102.103:11434', 'http://[fd12:3456::1]/v1', 'http://[fe80::1]', 'http://gpu-box:8000',
  'http://ollama.local:11434', 'https://llm.home.arpa', 'http://vllm.lan/v1', 'http://[::ffff:192.168.0.9]'];
 const remote = ['https://api.openai.com/v1', 'https://api.anthropic.com', 'http://172.32.0.1', 'http://8.8.8.8', 'https://[2606:4700::1111]',
  'https://localhost.example.com', 'not a url', '', undefined];
 for (const url of local) assert.equal(inferLocality(url), 'local', String(url));
 for (const url of remote) assert.equal(inferLocality(url), 'remote', String(url));
});
test('locality.json overrides the endpoint: provider/model first, then provider', () => {
 const policy = { locality: { lab: 'local' as const, 'ollama/remote-proxy': 'remote' as const } };
 assert.equal(localityOf({ provider: 'lab', id: 'x', baseUrl: 'https://lab.example.com/v1' }, policy), 'local');
 assert.equal(localityOf({ provider: 'ollama', id: 'remote-proxy', baseUrl: 'http://localhost:11434' }, policy), 'remote');
 assert.equal(localityOf({ provider: 'ollama', id: 'qwen', baseUrl: 'http://localhost:11434' }, policy), 'local');
 assert.equal(callTimeoutMs({ provider: 'lab', id: 'x' }, { ...DEFAULT_POLICY, ...policy }), DEFAULT_POLICY.localTimeoutMs);
 assert.equal(callTimeoutMs({ provider: 'openai', id: 'x', baseUrl: 'https://api.openai.com' }, DEFAULT_POLICY), DEFAULT_POLICY.timeoutMs);
});
// Its own file, like dream.json: older releases reject unknown keys in recovery.json, so a setting
// kept there would disable memory entirely on a downgrade. A bad locality.json costs only itself.
test('locality.json is validated on its own; an invalid one falls back to the defaults and never disables memory', () => {
 const dir = mkdtempSync(join(tmpdir(), 'pme-locality-'));
 try {
  const load = (value: object | string) => { writeFileSync(join(dir, 'locality.json'), typeof value === 'string' ? value : JSON.stringify(value)); return loadRoutingPolicy(dir); };
  const good = load({ locality: { lab: 'local', 'x/y': 'remote' }, localTimeoutMs: 600_000 });
  assert.deepEqual(good.locality, { lab: 'local', 'x/y': 'remote' });
  assert.equal(good.localTimeoutMs, 600_000);
  assert.equal(good.localityError, undefined);
  for (const bad of [{ locality: { lab: 'lan' } }, { locality: ['lab'] }, { locality: { 'has space': 'local' } }, { locality: null },
   { locality: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`p${i}`, 'local'])) }, { localTimeoutMs: 600_001 }, { localTimeoutMs: 999 },
   { localTimeoutMs: 300_000, unknown: true }, [], '{not json']) {
   const policy = load(bad);
   assert.equal(policy.localityError, INVALID_LOCALITY_MESSAGE, JSON.stringify(bad));
   assert.deepEqual([policy.localTimeoutMs, policy.locality], [DEFAULT_POLICY.localTimeoutMs, {}], JSON.stringify(bad));
  }
  // The store still opens, and status names the file.
  const s = new MemoryStore(dir);
  try { assert.match(s.routingStatus(), /locality\.json is invalid \(fix or remove it\)/); } finally { s.close(); }
  // recovery.json keeps the keys every release accepts: these two are refused there, as an older release would.
  rmSync(join(dir, 'locality.json'));
  for (const key of [{ locality: { lab: 'local' } }, { localTimeoutMs: 300_000 }]) {
   writeFileSync(join(dir, 'recovery.json'), JSON.stringify(key));
   assert.throws(() => loadRoutingPolicy(dir), new RegExp(INVALID_POLICY_MESSAGE), JSON.stringify(key));
  }
 } finally { rmSync(dir, { recursive: true, force: true }); }
});

const model = (provider: string, id: string, baseUrl: string, price?: number) => ({ provider, id, baseUrl, api: 'openai-completions', input: ['text'],
 reasoning: false, contextWindow: 128000, maxTokens: 8192, cost: price === undefined ? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } : { input: price, output: price, cacheRead: price, cacheWrite: price } });
const ollama = model('ollama', 'qwen3', 'http://localhost:11434/v1');
const lmstudio = model('lmstudio', 'llama', 'http://192.168.1.20:1234/v1');
const cloud = model('openrouter', 'cheap', 'https://openrouter.ai/api/v1', 0.5);
const cloud2 = model('openai', 'mini', 'https://api.openai.com/v1', 1);
const ctxOf = (primary: object, available: object[]) => ({ model: primary, hasUI: true, modelRegistry: { getAvailable: () => available } }) as unknown as ExtensionContext;
async function using(fn: (s: MemoryStore) => Promise<void>, policy?: object) {
 const dir = mkdtempSync(join(tmpdir(), 'pme-locality-'));
 let s: MemoryStore | undefined;
 try {
  if (policy) writeFileSync(join(dir, 'recovery.json'), JSON.stringify(policy));
  s = new MemoryStore(dir);
  s.capture({ id: 'source', scope: '/fixture', kind: 'user', content: 'Remember Atlas uses SQLite.', createdAt: new Date().toISOString() });
  await fn(s);
 } finally { s?.close(); rmSync(dir, { recursive: true, force: true }); }
}
test('a stand-in on the same side as the user\'s model is tried first; nothing is filtered out', () => using(async (s) => {
 // Before: an unpriced local model ranked behind every priced cloud model.
 assert.deepEqual(routeCandidates(ctxOf(ollama, [cloud, cloud2, lmstudio]), s).map(modelKey), ['ollama/qwen3', 'lmstudio/llama', 'openrouter/cheap', 'openai/mini']);
 // A hosted primary keeps hosted stand-ins first, local ones still available after them.
 assert.deepEqual(routeCandidates(ctxOf(cloud2, [lmstudio, cloud, ollama]), s).map(modelKey).slice(0, 2), ['openai/mini', 'openrouter/cheap']);
 assert.equal(routeCandidates(ctxOf(cloud2, [lmstudio, cloud, ollama]), s).length, 4);
}));
test('an explicit fallbackModels order is still the operator\'s, whatever the locality', () => using(async (s) => {
 assert.deepEqual(routeCandidates(ctxOf(ollama, [cloud, lmstudio]), s).map(modelKey), ['ollama/qwen3', 'openrouter/cheap', 'lmstudio/llama']);
}, { fallbackModels: ['openrouter/cheap', 'lmstudio/llama'] }));
test('a local model gets the longer per-call ceiling; a hosted one keeps the cloud limit', () => using(async (s) => {
 const ceilings: number[] = [];
 const begin = s.beginEvolution.bind(s);
 s.beginEvolution = (...args: Parameters<MemoryStore['beginEvolution']>) => { const run = begin(...args); if (run) ceilings.push(run.timeoutMs); return run; };
 await evolveRouted(s, 'source', ctxOf(ollama, []), AbortSignal.timeout(5000), async (c) => ({ model: modelKey(c.model!), text: '{"memories":[]}' }), true);
 s.capture({ id: 'source2', scope: '/fixture', kind: 'user', content: 'Remember Borealis uses Postgres.', createdAt: new Date().toISOString() });
 await evolveRouted(s, 'source2', ctxOf(cloud2, []), AbortSignal.timeout(5000), async (c) => ({ model: modelKey(c.model!), text: '{"memories":[]}' }), true);
 assert.deepEqual(ceilings, [300_000, 120_000]);
}, { sourceTimeMs: 600_000 }));
test('a local primary that fails falls back to the cloud by default, and the host hears where it went', () => using(async (s) => {
 const routed: string[] = [], called: string[] = [];
 const applied = await evolveRouted(s, 'source', ctxOf(ollama, [cloud]), AbortSignal.timeout(5000), async (c) => {
  called.push(modelKey(c.model!));
  // The local server is busy: a route failure that calls for a stand-in.
  if (c.model!.provider === 'ollama') throw new EvolutionError('rate_limit');
  return { model: modelKey(c.model!), text: '{"memories":[]}' };
 }, 'auto', undefined, { onSend: (m) => routed.push(modelKey(m)) });
 assert.equal(applied, true, 'not a hard block');
 assert.deepEqual(called, ['ollama/qwen3', 'openrouter/cheap']);
 assert.deepEqual(routed, called, 'announced once per call actually sent');
}));
