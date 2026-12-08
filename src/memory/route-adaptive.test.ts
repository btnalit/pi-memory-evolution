import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { MemoryStore } from './memory-store.ts';
import { Database } from './sqlite.ts';
import { evolveRouted, modelKey, routeCandidates } from './scheduler.ts';
import { recordOutcome, routeRecords, ROUTE_STATS_HALF_LIFE_MS, unreliable } from './route-stats.ts';
import { Database as Db } from './sqlite.ts';

// The live chain this replaces: the user's model (a $24/M reasoning model) had two unusable replies
// in fifteen minutes, rested, and its sources went to the cheapest other-provider model in the
// catalog - a micro model at a few hundredths of a dollar - which wrote one shallow claim. The same
// model was also reachable through a gateway at the same price. Nothing below names a real model.
type M = { provider: string; id: string; reasoning: boolean; contextWindow: number; maxTokens: number; price: number };
const model = ({ provider, id, reasoning, contextWindow, maxTokens, price }: M) => ({ provider, id, api: 'openai-completions', input: ['text'], reasoning,
	contextWindow, maxTokens, cost: { input: price / 3, output: price * 2 / 3, cacheRead: 0, cacheWrite: 0 } });
const primary = model({ provider: 'vendor', id: 'flagship', reasoning: true, contextWindow: 1_000_000, maxTokens: 128_000, price: 24 });
const catalog = [
	primary,
	model({ provider: 'vendor', id: 'small', reasoning: true, contextWindow: 200_000, maxTokens: 64_000, price: 6 }), // same provider: never automatic
	model({ provider: 'gateway', id: 'flagship', reasoning: true, contextWindow: 1_000_000, maxTokens: 128_000, price: 24 }), // the same model, another route
	model({ provider: 'reseller', id: 'flagship', reasoning: false, contextWindow: 1_000_000, maxTokens: 32_000, price: 14.4 }), // same name, lesser variant
	model({ provider: 'gateway', id: 'peer', reasoning: true, contextWindow: 1_000_000, maxTokens: 128_000, price: 24 }),
	model({ provider: 'moon', id: 'long', reasoning: true, contextWindow: 2_000_000, maxTokens: 1_000_000, price: 26 }),
	model({ provider: 'local', id: 'unpriced', reasoning: false, contextWindow: 128_000, maxTokens: 8_000, price: 0 }),
	model({ provider: 'gateway', id: 'micro', reasoning: false, contextWindow: 128_000, maxTokens: 8_000, price: 0.06 }),
	model({ provider: 'gateway', id: 'deluxe', reasoning: true, contextWindow: 1_000_000, maxTokens: 128_000, price: 210 }),
];
const ctxFor = (selected = primary, models = catalog) => ({ model: selected, modelRegistry: { getAvailable: () => models } }) as unknown as ExtensionContext;
const order = (store: MemoryStore, code?: string, ctx = ctxFor()) => routeCandidates(ctx, store, code as never).slice(1).map(modelKey);
async function using(fn: (s: MemoryStore, dir: string) => Promise<void> | void, policy?: object) {
	let dir = '', s: MemoryStore | undefined;
	try {
		dir = mkdtempSync(join(tmpdir(), 'pme-adaptive-'));
		if (policy) writeFileSync(join(dir, 'recovery.json'), JSON.stringify(policy));
		s = new MemoryStore(dir);
		await fn(s, dir);
	} finally { s?.close(); if (dir) rmSync(dir, { recursive: true, force: true }); }
}
const write = (dir: string, fn: (db: Database) => void) => {
	const db = new Database(join(dir, 'memory.sqlite'));
	try { db.exec('BEGIN IMMEDIATE'); fn(db); db.exec('COMMIT'); } finally { db.close(); }
};

test('a provider failure is covered by the same model on another route, then by the price tier', () => using((s) => {
	assert.deepEqual(order(s, 'provider'), ['gateway/flagship', 'gateway/peer', 'reseller/flagship', 'moon/long', 'local/unpriced', 'gateway/micro', 'gateway/deluxe']);
	// With no failure known, the same holds: a resting primary is replaced like for like.
	assert.deepEqual(order(s), order(s, 'provider'));
}));

test('an unusable reply goes to another model in the tier, never first to a model hundreds of times cheaper', () => using((s) => {
	assert.deepEqual(order(s, 'invalid_output'), ['gateway/peer', 'moon/long', 'local/unpriced', 'gateway/micro', 'gateway/deluxe', 'gateway/flagship', 'reseller/flagship']);
}));

test('a window or output ceiling that was too small asks for a larger one', () => using((s) => {
	assert.equal(order(s, 'context_limit')[0], 'moon/long');
	assert.equal(order(s, 'output_limit')[0], 'moon/long');
}));

test('zero catalog pricing is unknown, and with an unpriced primary priced routes go cheapest first', () => using((s) => {
	const local = model({ provider: 'local', id: 'unpriced', reasoning: false, contextWindow: 128_000, maxTokens: 8_000, price: 0 });
	assert.deepEqual(order(s, 'invalid_output', ctxFor(local)).slice(0, 3), ['gateway/micro', 'vendor/small', 'reseller/flagship']);
}));

test('routes this store has seen reply unusably are demoted below every other stand-in, and recover with time', () => using((s, dir) => {
	const now = Date.now();
	write(dir, (db) => { recordOutcome(db, 'gateway/flagship', now, { invalid: 1 }); recordOutcome(db, 'gateway/flagship', now, { invalid: 1 }); recordOutcome(db, 'gateway/flagship', now, { ok: 1 }); });
	assert.equal(order(s, 'provider').at(-1), 'gateway/flagship');
	assert.match(s.learnedStatus(), /gateway\/flagship usable=1\.0 unusable=2\.0 refused=0\.0 \(demoted\)/u);
	// Four half-lives later the same history is no longer evidence enough to demote.
	assert.equal(unreliable(routeRecords(new Database(join(dir, 'memory.sqlite')), now + 4 * ROUTE_STATS_HALF_LIFE_MS).get('gateway/flagship')!), false);
}));

test('an explicit fallback order wins for every kind of failure', () => using((s) => {
	for (const code of ['provider', 'invalid_output', 'context_limit', undefined])
		assert.deepEqual(order(s, code), ['gateway/micro', 'gateway/flagship'], String(code));
}, { fallbackModels: ['gateway/micro', 'gateway/flagship'] }));

test('the ledger decays, survives reopening, credits salvage partially and adds up across connections', () => using((s, dir) => {
	const t0 = Date.now();
	write(dir, (db) => recordOutcome(db, 'a/m', t0, { ok: 1 }));
	const reopened = new MemoryStore(dir);
	try {
		const later = reopened.routeRecords(t0 + ROUTE_STATS_HALF_LIFE_MS).get('a/m')!;
		assert.ok(Math.abs(later.ok - 0.5) < 1e-9);
		// Two connections, interleaved: each update reads the other's committed value inside its own lock.
		const one = new Database(join(dir, 'memory.sqlite')), two = new Database(join(dir, 'memory.sqlite'));
		try {
			for (let i = 0; i < 10; i++) for (const db of [one, two]) { db.exec('BEGIN IMMEDIATE'); recordOutcome(db, 'b/m', t0, { ok: 0.75, invalid: 0.25 }); db.exec('COMMIT'); }
		} finally { one.close(); two.close(); }
		const b = reopened.routeRecords(t0).get('b/m')!;
		assert.ok(Math.abs(b.ok - 15) < 1e-9 && Math.abs(b.invalid - 5) < 1e-9, JSON.stringify(b));
		// Half a year unseen: dropped on the next update.
		write(dir, (db) => recordOutcome(db, 'c/m', t0 + 200 * 86_400_000, { ok: 1 }));
		assert.deepEqual([...reopened.routeRecords(t0 + 200 * 86_400_000).keys()], ['c/m']);
	} finally { reopened.close(); }
}));

test('end to end: when the primary rests for unusable replies its source goes to a peer, and outcomes are learned', () => using(async (s, dir) => {
	s.capture({ id: 'src', scope: '/p', kind: 'user', content: 'Remember Atlas uses SQLite.', createdAt: new Date().toISOString() });
	write(dir, (db) => db.prepare('INSERT INTO route_health VALUES (?,?,?)').run('model:vendor/flagship', Date.now() + 600_000, 'invalid_output'));
	const called: string[] = [];
	const complete = async (ctx: ExtensionContext) => { called.push(modelKey(ctx.model!)); return { model: modelKey(ctx.model!), text: '{"memories":[]}' }; };
	assert.equal(await evolveRouted(s, 'src', ctxFor(), AbortSignal.timeout(5000), complete, 'auto'), true);
	assert.deepEqual(called, ['gateway/peer']);
	assert.ok(Math.abs(s.routeRecords().get('gateway/peer')!.ok - 1) < 1e-6);
	// A provider outage instead: the same model by another route.
	s.capture({ id: 'src2', scope: '/p', kind: 'user', content: 'Remember Atlas uses port 5433.', createdAt: new Date().toISOString() });
	write(dir, (db) => db.prepare("UPDATE route_health SET code='provider'").run());
	assert.equal(await evolveRouted(s, 'src2', ctxFor(), AbortSignal.timeout(5000), complete, 'auto'), true);
	assert.deepEqual(called, ['gateway/peer', 'gateway/flagship']);
	// An unusable reply is learned against its route; a provider failure is not.
	const unusable = async (ctx: ExtensionContext) => ({ model: modelKey(ctx.model!), text: 'not JSON' });
	s.capture({ id: 'src3', scope: '/p', kind: 'user', content: 'Remember Atlas uses port 5434.', createdAt: new Date().toISOString() });
	await assert.rejects(evolveRouted(s, 'src3', ctxFor(), AbortSignal.timeout(5000), unusable, 'auto'));
	assert.ok(Math.abs(s.routeRecords().get('gateway/flagship')!.invalid - 1) < 1e-6);
	assert.equal(s.routeRecords().has('vendor/flagship'), false, 'a resting primary that was never called learns nothing');
	assert.match(s.status(), /Learned reply records/u);
}));

// Found live: the first tier stand-ins had no credit on that machine (quota, refused request), and
// the two of them used up the source's two model slots, so the user's own model could never take
// the source back once it had rested.
test('a stand-in never takes the slot reserved for the primary; refusals are learned and demote the route', () => using(async (s, dir) => {
	s.capture({ id: 'src', scope: '/p', kind: 'user', content: 'Remember Atlas uses SQLite.', createdAt: new Date().toISOString() });
	write(dir, (db) => db.prepare('INSERT INTO route_health VALUES (?,?,?)').run('model:vendor/flagship', Date.now() + 600_000, 'invalid_output'));
	const called: string[] = [];
	const { EvolutionError } = await import('./recovery.ts');
	const refuse = async (ctx: ExtensionContext) => { called.push(modelKey(ctx.model!)); throw new EvolutionError('quota'); };
	await assert.rejects(evolveRouted(s, 'src', ctxFor(), AbortSignal.timeout(5000), refuse, 'auto'));
	assert.deepEqual(called, ['gateway/peer'], 'one stand-in, then the source waits for its own model');
	write(dir, (db) => db.prepare('DELETE FROM route_health').run());
	const ok = async (ctx: ExtensionContext) => { called.push(modelKey(ctx.model!)); return { model: modelKey(ctx.model!), text: '{"memories":[]}' }; };
	write(dir, (db) => db.prepare("UPDATE sources SET retry_at=0").run());
	assert.equal(await evolveRouted(s, 'src', ctxFor(), AbortSignal.timeout(5000), ok, 'auto'), true);
	assert.deepEqual(called, ['gateway/peer', 'vendor/flagship']);
	// Its fresh refusal outweighs its (absent) usable replies: the route is demoted below the rest.
	assert.equal(order(s, 'invalid_output').at(-1), 'gateway/peer');
}));

test('within a tier, a route that has worked here comes before one never tried', () => using((s, dir) => {
	write(dir, (db) => recordOutcome(db, 'reseller/flagship', Date.now(), { ok: 3 }));
	assert.deepEqual(order(s, 'provider').slice(0, 3), ['gateway/flagship', 'reseller/flagship', 'gateway/peer']);
}));

test('an upgraded store seeds the ledger once from the replies its history shows were applied', () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-seed-'));
	try {
		const first = new MemoryStore(dir); first.close();
		const db = new Db(join(dir, 'memory.sqlite'));
		const event = (model: string, daysAgo: number) => db.prepare('INSERT INTO events VALUES (?,?,?)').run(`e-${model}-${daysAgo}`, '/p',
			JSON.stringify({ id: `e-${model}-${daysAgo}`, at: new Date(Date.now() - daysAgo * 86_400_000).toISOString(), scope: '/p', actor: 'model', reason: `${model}: user:s:1:abc`, before: [], after: [] }));
		event('codex/workhorse', 0); event('codex/workhorse', 14); event('old/model', 400);
		db.prepare('INSERT INTO events VALUES (?,?,?)').run('e-local', '/p', JSON.stringify({ id: 'e-local', at: new Date().toISOString(), scope: '/p', actor: 'local', reason: 'Capture x', before: [], after: [] }));
		db.exec('DROP TABLE route_stats'); db.close();
		const s = new MemoryStore(dir);
		try {
			const records = s.routeRecords();
			assert.deepEqual([...records.keys()], ['codex/workhorse']);
			assert.ok(Math.abs(records.get('codex/workhorse')!.ok - 1.5) < 1e-3);
			s.close();
			// Seeding happens only when the ledger is created, never again on later opens.
			const again = new MemoryStore(dir);
			try { assert.ok(Math.abs(again.routeRecords().get('codex/workhorse')!.ok - 1.5) < 1e-3); } finally { again.close(); }
		} catch (error) { s.close(); throw error; }
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test('one fresh refusal outweighs a stale success: a route the plan no longer covers stops leading its tier', () => using((s, dir) => {
	const now = Date.now();
	// Seeded from history ten weeks ago: about 0.46 usable today, still "proven".
	write(dir, (db) => recordOutcome(db, 'gateway/peer', now - 70 * 86_400_000, { ok: 14 }));
	assert.equal(order(s, 'invalid_output')[0], 'gateway/peer');
	write(dir, (db) => recordOutcome(db, 'gateway/peer', now, { refused: 1 }));
	assert.equal(order(s, 'invalid_output').at(-1), 'gateway/peer');
	// A week later the refusal has faded below the bar and the route may be tried again.
	assert.equal(unreliable(routeRecords(new Db(join(dir, 'memory.sqlite')), now + 7 * 86_400_000).get('gateway/peer')!), false);
}));

