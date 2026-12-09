import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { MemoryStore, type DurableMemory } from './memory-store.ts';
import { Database, openDatabase } from './sqlite.ts';
import { fingerprint } from './privacy.ts';
import { evolveRouted, modelKey, passOverEmpty, routeCandidates } from './scheduler.ts';
import { EMPTY_MIN_CHARS, EMPTY_STREAK, recordOutcome, recordYield, yieldsNothing } from './route-stats.ts';
import { CONFLICT_EXPIRY_MS, planHygiene, type DreamContext } from './dream-select.ts';
import { DEFAULT_DREAM_POLICY } from './dream-policy.ts';
import { runDream } from './dream.ts';
import type { CompleteMemory } from '../adapter/pi-api.ts';

// Output receipts. On a real store a route answered two long sources with no claims at all and was
// credited as fully usable both times, because a reply with nothing in it had nothing to drop. These
// pin the receipt: an empty reply to a long source is not credit, a run of them passes the route over
// for learning, and the route gets a source again later so a fixed route comes back.

const model = (provider: string, id = 'model', baseUrl?: string) => ({ provider, id, api: 'openai-completions', input: ['text'], reasoning: false,
	contextWindow: 128000, maxTokens: 8192, cost: { input: 1, output: 2, cacheRead: 1, cacheWrite: 1 }, ...(baseUrl ? { baseUrl } : {}) });
const primary = model('primary'), backup = model('backup'), spare = model('spare');
const ctxOf = (selected = primary, others = [backup, spare]) => ({ model: selected, modelRegistry: { getAvailable: () => [selected, ...others] } }) as unknown as ExtensionContext;
const long = 'Atlas keeps its release checklist in docs/release.md and runs the migration dry run before every tag. '.repeat(10);
const source = (id: string, content = long, kind: 'user' | 'progress' = 'user') => ({ id, scope: '/fixture', kind, content, createdAt: new Date().toISOString() });
const signal = () => AbortSignal.timeout(5000);
const empty: CompleteMemory = async (c) => ({ model: modelKey(c.model!), text: '{"memories":[]}' });
const claims: CompleteMemory = async (c) => ({ model: modelKey(c.model!), text: '{"memories":[{"kind":"fact","content":"Atlas runs the migration dry run before every tag."}]}' });

async function using(fn: (s: MemoryStore, dir: string) => Promise<void> | void) {
	let dir = '', s: MemoryStore | undefined;
	try {
		dir = mkdtempSync(join(tmpdir(), 'pme-receipts-'));
		s = new MemoryStore(dir);
		await fn(s, dir);
	} finally { s?.close(); if (dir) rmSync(dir, { recursive: true, force: true }); }
}
const write = (dir: string, fn: (db: Database) => void) => {
	const db = new Database(join(dir, 'memory.sqlite'));
	try { db.exec('BEGIN IMMEDIATE'); fn(db); db.exec('COMMIT'); } finally { db.close(); }
};
const routeStat = (dir: string, key: string) => {
	const db = new Database(join(dir, 'memory.sqlite'));
	try { return db.prepare('SELECT ok,invalid FROM route_stats WHERE model=?').get(key); } finally { db.close(); }
};

test('an empty reply to a long source is a receipt of nothing, not a usable reply', () => using(async (s, dir) => {
	assert.ok(long.length >= EMPTY_MIN_CHARS);
	s.capture(source('long'));
	assert.equal(await evolveRouted(s, 'long', ctxOf(), signal(), empty), true, 'the source is still done: nothing to learn is an answer');
	assert.equal(routeStat(dir, 'primary/model'), undefined, 'no usable credit for a reply with nothing in it');
	const y = s.routeYields().get('primary/model')!;
	assert.equal(Math.round(y.empty), 1); assert.equal(Math.round(y.produced), 0); assert.equal(y.streak, 1);
	s.capture(source('long2', `${long} The dry run also checks the schema version.`));
	assert.equal(await evolveRouted(s, 'long2', ctxOf(), signal(), claims), true);
	const after = s.routeYields().get('primary/model')!;
	assert.equal(after.streak, 0, 'a reply with claims ends the run of empty ones');
	assert.ok(Number(routeStat(dir, 'primary/model')!.ok) > 0.9);
}));

test('short sources and session tails are not counted: either can rightly hold nothing worth keeping', () => using(async (s) => {
	s.capture(source('short', 'Remember Atlas uses SQLite.'));
	assert.equal(await evolveRouted(s, 'short', ctxOf(), signal(), empty), true);
	s.capture({ ...source('tail:session:entry'), kind: 'summary' });
	assert.equal(await evolveRouted(s, 'tail:session:entry', ctxOf(), signal(), empty), true);
	assert.equal(s.routeYields().size, 0);
}));

test('a run of empty replies passes the primary over for a stand-in on its own side, then probes it again', () => using((s, dir) => {
	const now = Date.now();
	write(dir, (db) => { for (let i = 0; i < EMPTY_STREAK; i++) recordYield(db, 'primary/model', now - 1000, false); });
	assert.ok(yieldsNothing(s.routeYields(now).get('primary/model'), now));
	const ranked = routeCandidates(ctxOf(), s);
	assert.equal(modelKey(ranked[0]!), 'primary/model', 'the primary is still the primary everywhere else');
	assert.deepEqual(passOverEmpty(s, ranked, now).map(modelKey).slice(0, 2), ['backup/model', 'primary/model']);
	// A day later the primary takes one source again; another empty reply doubles the wait.
	assert.equal(modelKey(passOverEmpty(s, ranked, now + 86_400_000 + 1000)[0]!), 'primary/model');
	write(dir, (db) => recordYield(db, 'primary/model', now + 86_400_000, false));
	assert.equal(modelKey(passOverEmpty(s, ranked, now + 2 * 86_400_000)[0]!), 'backup/model');
	assert.equal(modelKey(passOverEmpty(s, ranked, now + 3 * 86_400_000 + 1000)[0]!), 'primary/model');
}));

test('the pass-over never crosses the locality line or lands on a route that is no better', () => using((s, dir) => {
	const now = Date.now();
	const local = model('ollama', 'qwen', 'http://localhost:11434'), localTwo = model('lmstudio', 'llama', 'http://127.0.0.1:1234');
	write(dir, (db) => { for (let i = 0; i < EMPTY_STREAK; i++) recordYield(db, 'ollama/qwen', now - 1000, false); });
	// Only hosted stand-ins: a local user's work is not sent out because the local model came back empty.
	assert.equal(modelKey(passOverEmpty(s, routeCandidates(ctxOf(local, [backup, spare]), s), now)[0]!), 'ollama/qwen');
	assert.equal(modelKey(passOverEmpty(s, routeCandidates(ctxOf(local, [backup, localTwo]), s), now)[0]!), 'lmstudio/llama');
	// A stand-in that also answers with nothing, or gives unusable replies, is no better.
	write(dir, (db) => { for (let i = 0; i < EMPTY_STREAK; i++) recordYield(db, 'backup/model', now - 1000, false); });
	write(dir, (db) => { for (let i = 0; i < 3; i++) recordOutcome(db, 'spare/model', now - 1000, { invalid: 1 }); });
	write(dir, (db) => { for (let i = 0; i < EMPTY_STREAK; i++) recordYield(db, 'primary/model', now - 1000, false); });
	assert.equal(modelKey(passOverEmpty(s, routeCandidates(ctxOf(), s), now)[0]!), 'primary/model');
}));

test('learning skips a primary that answers with nothing and the stand-in learns the source', () => using(async (s, dir) => {
	const now = Date.now();
	write(dir, (db) => { for (let i = 0; i < EMPTY_STREAK; i++) recordYield(db, 'primary/model', now - 1000, false); });
	s.capture(source('long'));
	const calls: string[] = [];
	assert.equal(await evolveRouted(s, 'long', ctxOf(), signal(), async (c, ...rest) => { calls.push(modelKey(c.model!)); return claims(c, ...rest); }), true);
	assert.deepEqual(calls, ['backup/model']);
	assert.equal(s.readMemories().length, 1);
}));

test('status shows the loop: learning yield, routes passed over and conflicts', () => using((s, dir) => {
	const now = Date.now();
	write(dir, (db) => {
		for (let i = 0; i < EMPTY_STREAK; i++) recordYield(db, 'primary/model', now - 1000, false);
		for (let i = 0; i < 5; i++) recordYield(db, 'backup/model', now - 1000, true);
	});
	const line = s.routingStatus(now).split('\n').find((l) => l.startsWith('Loop health:'))!;
	assert.match(line, /learning yield 50% of 10\.0 long sources/);
	assert.match(line, /passed over for empty replies: primary\/model \(retry after \d{4}-/);
	assert.match(line, /conflicts held=0, closed by dreaming in 30d=0/);
	assert.match(s.status(), /Loop health:/);
}));

// Conflicts. On a real store 15 project-state records learning set aside as conflicting sat for 70-80
// days with nobody resolving them. They were already out of recall; dreaming now closes them.

const DAY = 86_400_000;
let counter = 0;
function conflicted(content: string, ageDays: number, extra: Partial<DurableMemory> = {}): DurableMemory {
	const at = new Date(Date.now() - ageDays * DAY).toISOString(), sourceId = `compact:s${counter}:a`;
	return { id: fingerprint(`${content}:${counter++}`), kind: 'project_state', content, scope: '/p', sourceEntryId: sourceId, createdAt: at, updatedAt: at,
		revision: 2, layer: 'durable', status: 'conflicted', evidence: { basis: 'summary', method: 'model', sourceId, at }, ...extra };
}
const context = (extra: Partial<DreamContext> = {}): DreamContext => ({ now: Date.now(), pendingTargets: new Set(), recentlyChanged: new Set(),
	seen: new Map(), latestVersion: new Map(), ...extra });

test('hygiene closes conflicts unresolved for 30 days and leaves protected, recent, nominated and user-marked ones', () => {
	const stale = conflicted('Atlas release branch is frozen for the 2.0 cut.', 45);
	const recent = conflicted('Atlas release branch is open again after the cut.', 10);
	const assessed = conflicted('Atlas uses Postgres for the job queue.', 60, { feedback: { accuracy: { verdict: 'incorrect', at: new Date().toISOString(), sourceId: 'manual:x' } } });
	const user = conflicted('Atlas CI runs on Node 22 only.', 60, { evidence: { basis: 'user_statement', method: 'manual', sourceId: 'u', at: new Date().toISOString() } });
	const marked = conflicted('Atlas deploys on Fridays.', 60), nominated = conflicted('Atlas deploys on Mondays.', 60);
	const plans = planHygiene([stale, recent, assessed, user, marked, nominated], context({ userConflicts: new Set([marked.id]), pendingTargets: new Set([nominated.id]) }));
	assert.deepEqual(plans.map((p) => [p.rule, p.retire.map((r) => r.id)]), [['conflicts', [stale.id]]]);
	assert.ok(CONFLICT_EXPIRY_MS === 30 * DAY);
});

test('a dream run closes stale conflicts as one undoable event, and an undo is left alone afterwards', () => using(async (s, dir) => {
	const stale = [conflicted('Atlas release branch is frozen for the 2.0 cut.', 45), conflicted('Atlas staging runs the 1.9 build.', 75)];
	const db = openDatabase(join(dir, 'memory.sqlite'));
	try { for (const m of stale) db.prepare('INSERT INTO memories VALUES (?,?,?,?)').run(m.id, m.scope, fingerprint(m.content), JSON.stringify(m)); } finally { db.close(); }
	const host = { model: { provider: 'fake', id: 'model' } } as unknown as ExtensionContext;
	let calls = 0;
	const complete: CompleteMemory = async () => { calls++; return { model: 'fake/model', text: '{"operations":[]}' }; };
	const report = await runDream(s, host, signal(), { policy: DEFAULT_DREAM_POLICY, manual: true, complete });
	assert.equal(report.hygiene.conflicts, 2); assert.equal(calls, 0, 'closing a conflict costs no model call');
	for (const m of stale) assert.equal(s.readMemories().find((r) => r.id === m.id)!.status, 'forgotten');
	assert.match(s.routingStatus().split('\n').find((l) => l.startsWith('Loop health:'))!, /conflicts held=0, closed by dreaming in 30d=2/);
	assert.equal(s.undoDreamRun().undone, 1);
	for (const m of stale) assert.equal(s.readMemories().find((r) => r.id === m.id)!.status, 'conflicted');
	assert.match(s.routingStatus().split('\n').find((l) => l.startsWith('Loop health:'))!, /conflicts held=2, closed by dreaming in 30d=0/, 'an undone close is not counted');
	const again = await runDream(s, host, signal(), { policy: DEFAULT_DREAM_POLICY, manual: true, complete });
	assert.equal(again.hygiene.conflicts, 0, 'the user said no; the next run does not redo it');
}));

test('a conflict the user marked is theirs to resolve and is never closed by dreaming', () => using(async (s, dir) => {
	s.capture(source('a', 'Remember Atlas deploys on Fridays after the release review.'));
	s.capture(source('b', 'Remember Atlas deploys on Mondays after the release review.'));
	await evolveRouted(s, 'a', ctxOf(), signal(), async (c) => ({ model: modelKey(c.model!), text: '{"memories":[{"kind":"fact","content":"Atlas deploys on Fridays after the release review."}]}' }));
	await evolveRouted(s, 'b', ctxOf(), signal(), async (c) => ({ model: modelKey(c.model!), text: '{"memories":[{"kind":"fact","content":"Atlas deploys on Mondays after the review."}]}' }));
	const [one, two] = s.readMemories();
	s.act(one!.id, 'conflict', two!.id);
	const later = Date.now() + 40 * DAY;
	const marked = s.dreamContext(later);
	assert.ok(marked.userConflicts!.has(one!.id) && marked.userConflicts!.has(two!.id));
	assert.deepEqual(planHygiene(s.readMemories(), marked).filter((p) => p.rule === 'conflicts'), []);
	void dir;
}));

test('the 30 days count from when learning set a conflict aside, not from the claim\'s own date', () => using((s, dir) => {
	// A source captured 45 days ago and learned only now (a backlog after an outage) files its weaker claim
	// with the capture date as updatedAt. It has been an open conflict for minutes, not 45 days.
	const late = conflicted('Atlas release branch is frozen for the 2.0 cut.', 45);
	const db = openDatabase(join(dir, 'memory.sqlite'));
	try {
		db.prepare('INSERT INTO memories VALUES (?,?,?,?)').run(late.id, late.scope, fingerprint(late.content), JSON.stringify(late));
		db.prepare('INSERT INTO events VALUES (?,?,?)').run('e-late', late.scope, JSON.stringify({ id: 'e-late', at: new Date().toISOString(), actor: 'model', reason: 'fake/model: compact:s:a', scope: late.scope, before: [null], after: [late] }));
	} finally { db.close(); }
	const plan = (at: number) => planHygiene(s.readMemories(), s.dreamContext(at)).filter((p) => p.rule === 'conflicts').flatMap((p) => p.retire.map((r) => r.id));
	assert.deepEqual(plan(Date.now() + 2 * DAY), []);
	assert.deepEqual(plan(Date.now() + 31 * DAY), [late.id]);
}));
