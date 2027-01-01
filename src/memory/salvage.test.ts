import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { MemoryStore, type DurableMemory } from './memory-store.ts';
import { evolve } from './evolution.ts';
import type { CompleteMemory } from '../adapter/pi-api.ts';

// The live failure this pins: a capable model rewrote sixteen crude local claims of one summary into
// well-scoped ones, and the whole reply was rejected because two of them filed a record the heading
// heuristic had mis-filed (a progress note under "Constraints & Preferences") under its right kind.
const host = { model: { provider: 'fake', id: 'model' } } as unknown as ExtensionContext;
const SUMMARY = '## Constraints & Preferences\n- No remote changes have been made yet.\n## Critical Context\n- Database uses SQLite.';
const at = (offset = 0) => new Date(Date.now() + offset).toISOString();
async function using(fn: (store: MemoryStore) => Promise<void>) {
	const dir = mkdtempSync(join(tmpdir(), 'pme-salvage-'));
	const store = new MemoryStore(dir);
	try { store.capture({ id: 's1', scope: '/project', kind: 'summary', content: SUMMARY, createdAt: at() }); await fn(store); }
	finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
}
const reply = (memories: readonly unknown[]): CompleteMemory => async () => ({ model: 'test', text: JSON.stringify({ memories }) });
const active = (store: MemoryStore) => store.readMemories().filter((m) => !['forgotten', 'conflicted'].includes(m.status));
const preference = (store: MemoryStore) => store.readMemories().find((m) => m.kind === 'preference')!;
const additions = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ kind: 'fact', content: `Atlas fact number ${from + i}.` }));
const lastReason = (store: MemoryStore) => store.history()[0].reason;

test('a summary pass may correct the kind the heading heuristic chose, and the old kind does not return', () => using(async (store) => {
	const old = preference(store);
	assert.deepEqual([old.evidence?.basis, old.evidence?.method], ['summary', 'local']);
	await evolve(store, 's1', host, AbortSignal.timeout(1000), reply([{ kind: 'project_state', content: '[done] Remote changes were pushed in PR #49.', replaces: old.id }]), true);
	assert.equal(store.readMemories().find((m) => m.id === old.id)!.status, 'forgotten');
	assert.deepEqual(active(store).map((m) => [m.kind, m.content]).sort(), [['fact', 'Database uses SQLite.'], ['project_state', '[done] Remote changes were pushed in PR #49.']]);
	// Pi carries summary content forward: the next compaction repeats the mis-filed bullet.
	store.capture({ id: 's2', scope: '/project', kind: 'summary', content: SUMMARY, createdAt: at(1000) });
	assert.equal(active(store).filter((m) => m.kind === 'preference').length, 0);
}));

test('a word-for-word reclassification files the same text anew without blocking or duplicating it', () => using(async (store) => {
	const old = preference(store);
	await evolve(store, 's1', host, AbortSignal.timeout(1000), reply([{ kind: 'project_state', content: old.content, replaces: old.id }]), true);
	const live = active(store).filter((m) => m.content === old.content);
	assert.deepEqual(live.map((m) => m.kind), ['project_state']);
	assert.equal(store.readMemories().find((m) => m.id === old.id)!.status, 'forgotten');
	store.capture({ id: 's2', scope: '/project', kind: 'summary', content: SUMMARY, createdAt: at(1000) });
	assert.deepEqual(active(store).filter((m) => m.content === old.content).map((m) => m.kind), ['project_state']);
}));

test('only summary evidence filed by the heuristic may change kind; other kinds are kept by dropping the claim', () => using(async (store) => {
	const old = preference(store);
	// A user's own words are not a heading guess, and a user source cannot refile a summary record either.
	store.capture({ id: 'u1', scope: '/project', kind: 'user', content: 'Remember: no remote changes have been made yet, and Atlas uses port 5432.', createdAt: at(1000) });
	await evolve(store, 'u1', host, AbortSignal.timeout(1000), reply([{ kind: 'project_state', content: '[pending] No remote changes yet.', replaces: old.id }, ...additions(3)]), true);
	assert.equal(store.readMemories().find((m) => m.id === old.id)!.kind, 'preference');
	assert.equal(store.readMemories().find((m) => m.id === old.id)!.status, 'provisional');
	assert.equal(active(store).filter((m) => m.content.startsWith('Atlas fact number')).length, 3);
	assert.match(lastReason(store), /; invalid claims dropped=1 \(replaces_kind\)$/u);
	assert.match(store.status(), /done=1, pending=1/u); // u1 is done (salvaged), s1 untouched
}));

test('a mistake confined to a quarter of a reply costs those claims; more, or any in a short reply, rejects it whole', () => using(async (store) => {
	const bad = [{ kind: 'observation', content: 'Not a kind.' }, { kind: 'fact', content: 'abc' }, { kind: 'fact', content: 'Fine.', confidence: 1 }, 'not a claim'];
	// 16 claims, 4 broken: kept.
	await evolve(store, 's1', host, AbortSignal.timeout(1000), reply([...additions(12), ...bad]), true);
	assert.equal(active(store).filter((m) => m.content.startsWith('Atlas fact number')).length, 12);
	assert.match(lastReason(store), /invalid claims dropped=4 \(invalid_kind\)/u);
	for (const [id, memories, reason, field] of [
		['s2', [...additions(11, 20), ...bad, { kind: 'fact', content: 'x' }], 'invalid_kind', 'memories[11].kind'], // 5 of 16
		['s3', [...additions(2, 40), { kind: 'fact', content: 'abc' }], 'content_length', 'memories[2].content'], // 1 of 3
		['s4', [{ kind: 'fact', content: 'abc' }], 'content_length', 'memories[0].content'], // the only claim
	] as const) {
		store.capture({ id, scope: '/project', kind: 'summary', content: '## Critical Context\n- Atlas runs on Linux.', createdAt: at(1000) });
		const before = store.readMemories().length;
		await assert.rejects(evolve(store, id, host, AbortSignal.timeout(1000), reply(memories), true),
			(error: any) => error.code === 'invalid_output' && error.diagnostic.reason === reason && error.diagnostic.field === field, id);
		assert.equal(store.readMemories().length, before, `${id} applied nothing`);
	}
}));

test('mistakes about which record is meant stay fatal however large the reply', () => using(async (store) => {
	const old = preference(store);
	for (const [memories, reason] of [
		[[...additions(7), { kind: 'fact', content: 'Database uses PostgreSQL.', replaces: '0123456789abcdef01234567' }], 'unknown_replaces'],
		[[...additions(6), { kind: 'preference', content: 'Keep remote changes reviewed.', replaces: old.id }, { kind: 'preference', content: 'Keep remote changes small.', replaces: old.id }], 'duplicate_replaces'],
	] as const) {
		const before = JSON.stringify(store.readMemories());
		await assert.rejects(evolve(store, 's1', host, AbortSignal.timeout(1000), reply(memories), true),
			(error: any) => error.code === 'invalid_output' && error.diagnostic.reason === reason);
		assert.equal(JSON.stringify(store.readMemories()), before);
	}
}));

test('a record whose accuracy a user confirmed keeps its kind even when the heuristic filed it', () => using(async (store) => {
	const old: DurableMemory = preference(store);
	store.feedback(old.id, 'accurate');
	// A summary written after that: to one from before it the record is newer, and nothing it says of it counts (F46).
	store.capture({ id: 's2', scope: '/project', kind: 'summary', content: SUMMARY, createdAt: at(1000) });
	await evolve(store, 's2', host, AbortSignal.timeout(1000), reply([{ kind: 'project_state', content: old.content, replaces: old.id }, ...additions(3)]), true);
	assert.deepEqual(store.readMemories().filter((m) => m.content === old.content).map((m) => [m.kind, m.status]), [['preference', 'provisional']]);
	assert.match(lastReason(store), /dropped=1 \(replaces_kind\)/u);
}));
