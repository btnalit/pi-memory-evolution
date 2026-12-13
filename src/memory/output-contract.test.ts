import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { completeMemory } from '../adapter/pi-api.ts';
import { parseClaims } from './evolution.ts';
import { parseMemoryOutput } from './output.ts';
import { MAX_CLAIM_CHARS } from './extractor.ts';
import { MAX_ALIAS_ID_CHARS, MAX_ALIAS_RECORDS, MAX_CLAIMS } from './limits.ts';

const fact = { kind: 'fact', content: 'Atlas uses SQLite.' };
const json = JSON.stringify({ memories: [fact] });
const text = (value: string, phase?: string, id = 'message') => ({ type: 'text', text: value,
 ...(phase ? { textSignature: JSON.stringify({ v: 1, id, phase }) } : {}) });
const completion = (content: unknown[], stopReason = 'stop') => completeMemory({
 model: { provider: 'fixture', id: 'model' }, modelRegistry: { complete: async () => ({ content, stopReason }) },
} as unknown as ExtensionContext, 'system', 'synthetic', AbortSignal.timeout(1000));

test('Responses commentary cannot poison or substitute for a final answer', async () => {
 const response = await completion([text('I will compare the evidence.', 'commentary', 'c'), text(json, 'final_answer', 'f')]);
 assert.deepEqual(parseClaims(response.text), [fact]);
 assert.equal(response.diagnostic?.commentaryBlocks, 1);
 await assert.rejects(completion([text(json, 'commentary')]), (e: any) => e.diagnostic.reason === 'missing_final');
 await assert.rejects(completion([text(json, 'commentary'), text('', 'final_answer')]), (e: any) => e.diagnostic.reason === 'empty_text');
 await assert.rejects(completion([text(json, 'final_answer', 'a'), text(json, 'final_answer', 'b')]), (e: any) => e.diagnostic.reason === 'ambiguous_final');
});

test('unphased providers, split text and opaque signatures remain compatible; thinking is not output', async () => {
 const result = await completion([{ type: 'thinking', thinking: 'not an answer' },
  { ...text(json.slice(0, 30)), textSignature: 'opaque-provider-signature' }, text(json.slice(30))]);
 assert.deepEqual(parseClaims(result.text), [fact]);
 await assert.rejects(completion([{ type: 'thinking', thinking: json }]), (e: any) => e.diagnostic.reason === 'empty_text');
 await assert.rejects(completion([text(json), { type: 'toolCall', name: 'bash', arguments: {} }]), (e: any) => e.diagnostic.reason === 'unexpected_tool');
});

test('bounded single JSON envelopes tolerate fences and prose without guessing among candidates', () => {
 for (const value of [json, `\uFEFF${json}`, `\`\`\`JSON\n${json}\n\`\`\``, `Here is the result:\n${json}\nEnd.`, `结果：\n\`\`\`json\n${json}\n\`\`\`\n完毕。`])
  assert.deepEqual(parseClaims(value), [fact]);
 for (const value of [`${json}\n${json}`, `first {} then ${json}`, `Result: ${json.slice(0, -1)}`, `{"broken":${json}`, '[]', '{"claims":[]}', '{"memories":[],"command":"bash"}'])
  assert.throws(() => parseClaims(value));
 assert.deepEqual(parseClaims('{"memories":[]}'), []);
 assert.deepEqual(parseClaims(JSON.stringify({ memories: [{ ...fact, content: 'Literal braces {x} and a quoted "value" stay unchanged.' }] }))[0].content,
  'Literal braces {x} and a quoted "value" stay unchanged.');
});

test('optional aliases degrade independently without accepting invalid factual fields', () => {
 const result = parseMemoryOutput(JSON.stringify({ memories: [{ ...fact, searchTerms: ['SQLite', '库', 'token=secret', null, ' database ', '数据库'] }] }));
 assert.deepEqual(result.claims, [{ ...fact, searchTerms: ['SQLite', '数据库'] }]);
 assert.equal(result.diagnostic.ignoredAliases, 4);
 for (const patch of [{ kind: 'fact|preference|decision|project_state' }, { content: 'abc' }, { replaces: null }, { verified: true }, { command: 'bash' }])
  assert.throws(() => parseClaims(JSON.stringify({ memories: [{ ...fact, ...patch }] })));
 const clean = parseMemoryOutput(JSON.stringify({ memories: [{ ...fact, searchTerms: null }] }));
 assert.deepEqual(clean.claims, [fact]);
 assert.equal(clean.diagnostic.ignoredAliases, 1);
});

test('parse diagnostics expose fixed rule/path and numeric bounds, never raw JSON or field names', () => {
 try { parseClaims(JSON.stringify({ memories: [{ ...fact, content: 'abc' }] })); assert.fail('must reject'); }
 catch (e: any) { assert.equal(e.code, 'invalid_output'); assert.equal(e.diagnostic.reason, 'content_length'); assert.equal(e.diagnostic.field, 'memories[0].content'); assert.equal(e.diagnostic.actual, 3); }
 for (const value of ['private-secret is not JSON', JSON.stringify({ memories: [{ ...fact, 'private-secret': 1 }] })]) {
  try { parseClaims(value); assert.fail('must reject'); }
  catch (e: any) { assert.ok(!JSON.stringify(e).includes('private-secret')); assert.ok(!e.message.includes('private-secret')); }
 }
});

test('the claim length cap leaves headroom for verbose models and still bounds one claim', () => {
 const claim = (n: number) => JSON.stringify({ memories: [{ kind: 'fact', content: 'a'.repeat(n) }] });
 // A 613-character claim from a weaker model used to reject the whole batch and burn a paid retry.
 assert.equal(parseClaims(claim(613))[0].content.length, 613);
 assert.equal(parseClaims(claim(MAX_CLAIM_CHARS))[0].content.length, MAX_CLAIM_CHARS);
 for (const n of [MAX_CLAIM_CHARS + 1, 3]) {
  try { parseClaims(claim(n)); assert.fail('must reject'); }
  catch (e: any) { assert.equal(e.diagnostic.reason, 'content_length'); assert.equal(e.diagnostic.actual, n); }
 }
});

test('an aliases map for shown records is optional, has its own room beside the claims and never breaks a reply', () => {
 const map = { a1: ['SQLite', '数据库', 'token=secret'], a2: 'SQLite', a3: [] };
 const result = parseMemoryOutput(JSON.stringify({ memories: [fact], aliases: map }));
 assert.deepEqual(result.claims, [fact]);
 assert.deepEqual(result.aliases, [{ id: 'a1', searchTerms: ['SQLite', '数据库'] }]);
 assert.equal(result.diagnostic.ignoredAliases, 2);
 assert.deepEqual(parseMemoryOutput('{"memories":[]}').aliases, []);
 // A malformed map is set aside alone: aliases are hints, not part of what the reply claims.
 for (const aliases of [null, ['a1'], 'a1']) {
  const kept = parseMemoryOutput(JSON.stringify({ memories: [fact], aliases }));
  assert.deepEqual(kept.claims, [fact]); assert.deepEqual(kept.aliases, []); assert.equal(kept.diagnostic.ignoredAliases, 1);
 }
 // Aliases never take a claim's place: a full reply keeps every claim and its own alias room;
 // entries past that room, or with an id no record could have, are set aside and counted.
 const many = Object.fromEntries(Array.from({ length: MAX_ALIAS_RECORDS + 4 }, (_, i) => [`id${i}`, ['SQLite', '数据库']]));
 const full = parseMemoryOutput(JSON.stringify({ memories: Array.from({ length: MAX_CLAIMS }, () => fact), aliases: many }));
 assert.equal(full.claims.length, MAX_CLAIMS);
 assert.equal(full.aliases.length, MAX_ALIAS_RECORDS);
 assert.equal(full.diagnostic.ignoredAliases, 4);
 const odd = parseMemoryOutput(JSON.stringify({ memories: [fact], aliases: { ['x'.repeat(MAX_ALIAS_ID_CHARS + 1)]: ['SQLite'], ' ': ['SQLite'], ok: ['SQLite'] } }));
 assert.deepEqual(odd.aliases, [{ id: 'ok', searchTerms: ['SQLite'] }]);
 assert.equal(odd.diagnostic.ignoredAliases, 2);
 assert.throws(() => parseClaims(JSON.stringify({ memories: [], aliases: {}, command: 'bash' })));
});
