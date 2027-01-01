import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { MemoryStore, type Source } from './memory-store.ts';
import { DEFAULT_DREAM_POLICY } from './dream-policy.ts';
import { dreamDue, runDream } from './dream.ts';
import { evolveRouted } from './scheduler.ts';
import { ENTRY_PROMPT } from './entry.ts';
import { HABIT_PROMPT } from './patterns.ts';
import { KEPT_METADATA, KEPT_TABLES, Overtaken } from './erase.ts';
import { CommandError } from './command-error.ts';
import { fingerprint } from './privacy.ts';
import { BUSY_TIMEOUT_MS } from './limits.ts';
import { featuresOf } from './search.ts';
import { openDatabase, type Database } from './sqlite.ts';
import { passEntries } from '../../scripts/eval-profile/passed.ts';
import type { CompleteMemory } from '../adapter/pi-api.ts';

// Erasing for good (design doc, U4): nothing is left to read, nothing that was under way brings it back,
// and the file does not hold the old bytes. What a running extension does about it: src/learn-from.test.ts.
const POLICY = { ...DEFAULT_DREAM_POLICY, habits: true, resident: true };
const host = { model: { provider: 'fake', id: 'model' }, modelRegistry: { getAvailable: () => [{ provider: 'fake', id: 'model' }] } } as unknown as ExtensionContext;
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
/** In every sentence of the old memory, and in no other. */
const OLD = 'zanzibar';
const summary = (session: string, daysAgo: number, line: string, id = `compact:${session}:${daysAgo}`): Source => ({ id, scope: '/p', kind: 'summary', content: `## Constraints & Preferences\n- ${line}`, createdAt: ago(daysAgo) });
const work = (s: MemoryStore) => { for (let d = 96; d > 89; d--) s.capture({ id: `user:w${d}:x`, scope: '/p', kind: 'user', content: 'go on', createdAt: ago(d) }); };
/** What a dream has to do everything for: a duplicate, two records to merge, and a habit said in four sessions. */
function lived(s: MemoryStore, word = OLD): void {
	work(s);
	for (const [session, days] of [['s1', 25], ['s2', 18], ['s3', 11], ['s4', 4]] as const) s.capture(summary(session, days, `Always run the ${word} check before a pull request (${session}).`));
	s.capture(summary('s5', 9, `The ${word} release notes are drafted for version 2 of the rollout plan`));
	s.capture(summary('s6', 8, `the ${word} release notes are drafted for version 2 of the rollout plan.`));
	s.capture(summary('s7', 7, `The ${word} release notes are drafted for the rollout plan, then reviewed by docs`));
	// A record changed a moment ago waits for a later run.
	inner(s).prepare("UPDATE events SET data=json_set(data,'$.at',?)").run(ago(1));
	s.takeResidentNotice();
}
function model(word = OLD): CompleteMemory & { calls: number } {
	const complete: CompleteMemory = async (_ctx, system, input) => {
		state.calls++;
		const text = (value: unknown) => ({ model: 'fake/model', text: typeof value === 'string' ? value : JSON.stringify(value), diagnostic: { reportedUsd: 0.01, inputTokens: 10, outputTokens: 5 } });
		if (system === ENTRY_PROMPT) return text(passEntries(input, [/check/u]));
		if (system === HABIT_PROMPT) {
			const { records } = JSON.parse(input) as { records: { id: string; content: string }[] };
			const cites = records.filter((r) => r.content.includes('check')).map((r) => r.id);
			return text({ single: [], patterns: cites.length ? [{ statement: `Run the ${word} check before a pull request`, same: null, cites, assistantSaid: [], replaces: null, category: 'process' }] : [] });
		}
		const { groups } = JSON.parse(input) as { groups: { group: string; records: { id: string; content: string }[] }[] };
		return text({ operations: groups.filter((g) => g.records.length === 2 && g.records.every((r) => r.content.includes('notes'))).map((g) => ({ op: 'merge', group: g.group, ids: g.records.map((r) => r.id), kind: 'preference',
			content: `The ${word} release notes are drafted for version 2 of the rollout plan, then reviewed by docs` })) });
	};
	const state = Object.assign(complete, { calls: 0 });
	return state;
}
const dream = (s: MemoryStore, complete: CompleteMemory) => runDream(s, host, AbortSignal.timeout(10_000), { policy: POLICY, manual: true, complete });
const inner = (s: MemoryStore) => (s as unknown as { db: Database }).db;
const all = (s: MemoryStore, sql: string) => inner(s).prepare(sql).all();
const tables = (s: MemoryStore) => all(s, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite%' ORDER BY name").map((r) => String(r.name));
const keys = (s: MemoryStore) => all(s, 'SELECT key FROM metadata ORDER BY key').map((r) => String(r.key));
const size = (s: MemoryStore, table: string) => Number(all(s, `SELECT COUNT(*) AS n FROM ${table}`)[0]!.n);
const dump = (s: MemoryStore) => JSON.stringify(tables(s).map((table) => all(s, `SELECT rowid,* FROM ${table}`)));
/** The files of a store as bytes: the database, its log, and whatever else lies there. */
const bytes = (dir: string) => readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => readFileSync(join(dir, e.name)).toString('latin1')).join('\n');
function empty(s: MemoryStore, why: string): void {
	for (const table of tables(s)) if (!KEPT_TABLES.has(table)) assert.equal(size(s, table), 0, `${why}: ${table}`);
	assert.deepEqual(keys(s), [...KEPT_METADATA].sort(), why);
	assert.doesNotMatch(dump(s), new RegExp(OLD, 'iu'), why);
}
function using(fn: (s: MemoryStore, dir: string) => void | Promise<void>) {
	return async () => {
		const dir = mkdtempSync(join(tmpdir(), 'pme-erase-')), s = new MemoryStore(dir);
		try { await fn(s, dir); } finally { try { s.close(); } catch { /* closed by the test */ } rmSync(dir, { recursive: true, force: true }); }
	};
}

test('every table and metadata key is decided on: what an erase leaves, and what it takes', using(async (s, dir) => {
	// A table or key this list does not know is not decided: add it to erase.ts when it must stay, and here.
	const GONE = { tables: ['blocked', 'dream_runs', 'dream_seen', 'events', 'feedback_receipts', 'memories', 'recovery_notices', 'resident_shown', 'sources'],
		metadata: ['disowned_sessions', 'dream', 'dream_habits', 'dream_lease', 'host_counts', 'learning_model', 'profile_notice', 'profile_state'] };
	assert.deepEqual(tables(s), [...KEPT_TABLES, ...GONE.tables].sort());
	const code = readdirSync(import.meta.dirname).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts')).map((f) => readFileSync(join(import.meta.dirname, f), 'utf8')).join('\n');
	const named = new Set([...code.matchAll(/metadata WHERE key='(\w+)'|INTO metadata VALUES \('(\w+)'/gu)].map((m) => m[1] ?? m[2]!));
	assert.deepEqual([...named].sort(), [...KEPT_METADATA, ...GONE.metadata].sort());

	// All of them filled, the ones that stay too.
	lived(s);
	await dream(s, model());
	const record = s.readMemories().find((m) => m.status === 'provisional' && m.content.includes('notes'));
	s.feedback(record!.id, 'useful'); s.act(record!.id, 'forget');
	s.disownSessions(['s7']); s.takeNotice(`paused:${OLD}`); s.traceResident('s4', [{ habit: record!.id, pattern: OLD }]);
	s.takeProfileNotices('local', ['global']); s.dreamLease('another');
	s.addHostCounts({ counts: { onDigestTimeout: { n: 1, last: Date.now() } }, dropped: { reserved: ['cookie'], present: [], tooLong: [] } });
	s.capture({ id: `user:s8:${fingerprint(OLD)}`, scope: '/p', kind: 'user', content: `Remember the ${OLD} port.`, createdAt: ago(0) });
	for (const [id, code] of [['compact:s1:25', 'rate_limit'], ['compact:s2:18', 'invalid_output']] as const) s.failEvolution(s.beginEvolution(id, true, 1000, Date.now(), 'fake/other', { provider: 'fake', pricing: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } })!, code);
	s.finishEvolution(s.beginEvolution('compact:s3:11', true, 1000, Date.now(), 'fake/model', { provider: 'fake' })!, [], 'fake/model');
	for (let i = 0; i < 2; i++) s.failEvolution(s.beginEvolution('compact:s2:18', true, 1000, Date.now(), 'fake/other', { provider: 'fake' })!, 'invalid_output');
	s.selected('fake/model');
	s.beginEvolution(`user:s8:${fingerprint(OLD)}`, true, 1000, Date.now(), 'fake/model', { provider: 'fake' });
	for (const table of [...GONE.tables, 'model_calls', 'route_health', 'route_stats']) assert.ok(size(s, table) > 0, `fixture: ${table}`);
	assert.deepEqual(keys(s), [...KEPT_METADATA, ...GONE.metadata].filter((k) => k !== 'erased').sort(), 'fixture: metadata, but for the mark');
	const spent = "SELECT model,provider,at,reserved_usd,charged_usd,input_tokens,output_tokens FROM model_calls ORDER BY rowid", routes = ['route_health', 'route_stats', 'route_yield'];
	const before = { spent: all(s, spent), routes: routes.map((t) => all(s, `SELECT * FROM ${t}`)), counts: ['memories', 'events', 'sources'].map((t) => size(s, t)), now: Date.now() };
	const status = s.budgetStatus('fake/model');

	const erased = s.erase();
	empty(s, 'erased');
	assert.deepEqual([erased.memories, erased.events, erased.sources, erased.scrubbed, erased.files], [...before.counts, true, []]);
	assert.ok(Date.parse(erased.at) >= before.now && Date.parse(erased.at) <= Date.now());
	const mark = s.eraseMark()!;
	assert.deepEqual([mark.at, mark.scrubbed], [Date.parse(erased.at), true]);
	// What calls cost still counts toward the ceilings, under ids that say nothing of what was said.
	assert.deepEqual(all(s, spent), before.spent); assert.deepEqual(routes.map((t) => all(s, `SELECT * FROM ${t}`)), before.routes);
	assert.equal(s.budgetStatus('fake/model'), status);
	const calls = all(s, 'SELECT source_id,outcome FROM model_calls').map((r) => [String(r.source_id), r.outcome]);
	assert.ok(calls.some(([id]) => String(id).startsWith('dream:')) && calls.some(([id]) => !String(id).startsWith('dream:')), 'dreams are still told from learning');
	for (const [id, outcome] of calls) { assert.match(String(id), /^(?:dream:)?erased:[0-9a-f-]{36}$/u); assert.notEqual(outcome, 'running'); }
	assert.doesNotMatch(bytes(dir), new RegExp(`${OLD}|${fingerprint(OLD)}`, 'iu'));
	assert.equal(s.takeResidentNotice(), false, 'the person was told about the block once for the store');
	s.status(); // reads and checks every row
	assert.throws(() => s.undo('no-such-event'), /Unknown/u);
}));

test('the store goes on as a new one: what is said again is learned, dreamed on, and counted from 1', using(async (s) => {
	lived(s); await dream(s, model());
	const forgotten = s.readMemories().find((m) => m.status === 'provisional')!;
	s.act(forgotten.id, 'forget');
	const kept = featuresOf(forgotten.content);
	assert.equal(featuresOf(forgotten.content), kept, 'fixture: kept at hand');
	const mark = Date.parse(s.erase().at), now = new Date(mark).toISOString();
	assert.notEqual(featuresOf(forgotten.content), kept, 'no longer');
	// Forgotten before, and blocked: said after, it is learned like anything else.
	s.capture({ id: 'compact:new:1', scope: '/p', kind: 'summary', content: `## Constraints & Preferences\n- ${forgotten.content}`, createdAt: now });
	assert.deepEqual(s.readMemories().map((m) => [m.content, m.status]), [[forgotten.content, 'provisional']]);
	assert.deepEqual(all(s, 'SELECT rowid AS n FROM events').map((r) => r.n), [1]);
	assert.equal(s.dreamState().watermark, 0);
	s.finishEvolution(s.beginEvolution('compact:new:1')!, [], 'fake/model');
	assert.deepEqual(dreamDue(s, POLICY), { due: true, why: 'due' });
	assert.equal((await dream(s, model())).skipped, undefined);
	assert.equal(s.dreamState().watermark, size(s, 'events'));
}));

test('nothing from before comes in again, whoever still has it in hand', using((s) => {
	s.capture(summary('s1', 1, `Use the ${OLD} port.`));
	const at = Date.parse(s.erase().at), source = (id: string, when: number): Source => ({ ...summary('s9', 0, `Use the ${OLD} port (${id}).`, id), createdAt: new Date(when).toISOString() });
	assert.equal(s.capture(source('user:s:1', at - 1)), false, 'said before');
	assert.equal(s.capture(source('user:s:2', at + 5), { earliest: () => at - 1 }), false, 'written after, of what was said before');
	assert.equal(s.capture(source('user:s:3', at + 5), { earliest: () => -Infinity }), false, 'nobody knows from when');
	assert.equal(s.capture(source('user:s:4', at + 5), { earliest: () => NaN }), false);
	assert.equal(size(s, 'sources') + size(s, 'memories') + size(s, 'events'), 0);
	assert.equal(s.capture(source('user:s:5', at), { earliest: () => at }), true, 'at the very time');
	assert.equal(s.capture(source('user:s:6', at + 5), { earliest: () => Infinity }), true);
}));

test('without an erase only a summary is asked how old it is', using((s) => {
	const at = new Date().toISOString();
	assert.equal(s.capture({ id: 'user:s1:1', scope: '/p', kind: 'user', content: 'Use port 8443.', createdAt: at }, { earliest: () => { throw new Error('asked'); } }), true);
	// Kept with it: what it tells is measured against what the person said since (F46). Unknown is the oldest there is.
	for (const [id, earliest, from] of [['s2', Date.parse(at) - 5, new Date(Date.parse(at) - 5).toISOString()], ['s3', -Infinity, new Date(0).toISOString()], ['s4', NaN, new Date(0).toISOString()], ['s5', Infinity, at]] as const) {
		assert.equal(s.capture({ ...summary(id, 0, 'Use port 8443.'), createdAt: at }, { earliest: () => earliest }), true);
		assert.equal((JSON.parse(String(all(s, "SELECT data FROM sources ORDER BY rowid DESC LIMIT 1")[0]!.data)) as Source).from, from, id);
	}
	assert.equal(s.eraseMark(), undefined);
}));

test('a file that cannot be cleaned yet is made up for later, and the sequence of events stays', using((s, dir) => {
	lived(s);
	inner(s).exec('PRAGMA busy_timeout=50');
	const reader = openDatabase(join(dir, 'memory.sqlite'));
	reader.exec('BEGIN'); reader.prepare('SELECT COUNT(*) FROM memories').get();
	const erased = s.erase();
	assert.equal(erased.scrubbed, false); assert.equal(s.eraseMark()!.scrubbed, false);
	assert.deepEqual(s.health().erased, { at: erased.at, scrubbed: false }, 'the host is told');
	empty(s, 'gone all the same');
	assert.match(bytes(dir), new RegExp(OLD, 'u'), 'fixture: the old bytes are still in the files');
	// Opening waits a moment only while the reader is there.
	const early = Date.now(), second = new MemoryStore(dir);
	assert.ok(Date.now() - early < 2000); assert.equal(second.eraseMark()!.scrubbed, false);
	for (let i = 0; i < 40; i++) second.capture({ ...summary(`n${i}`, 0, `Use port ${8000 + i}.`), createdAt: new Date(Date.now() + 1000).toISOString() });
	const events = () => all(second, 'SELECT rowid AS n,id FROM events ORDER BY rowid'), before = events();
	assert.deepEqual(before.map((r) => r.n), Array.from({ length: 40 }, (_, i) => i + 1));
	reader.exec('COMMIT'); reader.close();
	const third = new MemoryStore(dir);
	try {
		assert.deepEqual(third.eraseMark(), { ...second.eraseMark()!, scrubbed: true });
		assert.equal(third.eraseMark()!.at, Date.parse(erased.at), 'the same erase');
		assert.doesNotMatch(bytes(dir), new RegExp(OLD, 'iu'));
		assert.deepEqual(events(), before);
		assert.equal(third.readMemories().length, 40, 'what was learned since stays');
		assert.equal(third.erase().scrubbed, true);
		empty(third, 'erased again, with what was learned since');
	} finally { third.close(); second.close(); }
}));

test('text forgotten or replaced long before goes from the free parts of the file as well', using((s, dir) => {
	// An older release, or a row that shrank: the bytes stay in the file until something is written over them.
	inner(s).exec('PRAGMA secure_delete=OFF');
	s.capture({ ...summary('s1', 5, `Always say ${OLD}.`), content: Array.from({ length: 400 }, (_, i) => `The ${OLD} notes, line ${i}.`).join('\n') });
	inner(s).exec('DELETE FROM sources; PRAGMA wal_checkpoint(TRUNCATE)');
	assert.doesNotMatch(dump(s), new RegExp(OLD, 'u')); assert.match(bytes(dir), new RegExp(OLD, 'u'), 'fixture: only in free pages');
	assert.equal(s.erase().scrubbed, true);
	assert.doesNotMatch(bytes(dir), new RegExp(OLD, 'iu'));
}));

test('with the clock set back since, the time of the erase does not go back; what a file kept busy costs an open is not kept', using((s, dir) => {
	const at = s.erase().at, ahead = Date.parse(at) + 60_000;
	inner(s).prepare("UPDATE metadata SET value=json_set(value,'$.at',?,'$.scrubbed',json('false')) WHERE key='erased'").run(ahead);
	const second = new MemoryStore(dir);
	try {
		assert.deepEqual([second.eraseMark()!.at, second.eraseMark()!.scrubbed], [ahead, true]);
		assert.equal(inner(second).prepare('PRAGMA busy_timeout').get()!.timeout, BUSY_TIMEOUT_MS, 'other work waits as long as ever');
		assert.equal(Date.parse(second.erase().at), ahead);
	} finally { second.close(); }
}));

test('when it cannot be written nothing is deleted', using((s, dir) => {
	lived(s);
	const before = dump(s), secure = () => Number(inner(s).prepare('PRAGMA secure_delete').get()!.secure_delete), was = secure();
	inner(s).exec("CREATE TRIGGER broken BEFORE DELETE ON sources BEGIN SELECT RAISE(ABORT,'disk'); END");
	assert.throws(() => s.erase(), (error) => error instanceof CommandError && /nothing was deleted/u.test(error.message));
	inner(s).exec('DROP TRIGGER broken');
	assert.equal(dump(s), before);
	inner(s).exec('PRAGMA busy_timeout=50');
	const writer = openDatabase(join(dir, 'memory.sqlite'));
	writer.exec('BEGIN IMMEDIATE');
	try { assert.throws(() => s.erase(), /nothing was deleted/u); } finally { writer.exec('ROLLBACK'); writer.close(); }
	assert.equal(dump(s), before); assert.equal(s.eraseMark(), undefined);
	assert.equal(secure(), was, 'the setting is put back');
	assert.equal(s.erase().scrubbed, true);
}));

test('copies of the content beside the store are named, not deleted; old ledgers are not imported again', using((s, dir) => {
	lived(s);
	const made = [s.backup(), s.export().file];
	mkdirSync(join(dir, 'legacy-archives', 'archive-1'), { recursive: true });
	const planted = ['memories.jsonl', 'memory-actions.jsonl', 'signals.jsonl', join('legacy-archives', 'archive-1', 'signals.jsonl')].map((name) => join(dir, name));
	for (const file of planted) writeFileSync(file, '');
	writeFileSync(join(dir, 'recovery.json'), '{}');
	const { files } = s.erase();
	assert.deepEqual(files, [...made, ...planted].sort());
	for (const file of files) assert.ok(readFileSync(file));
	for (const state of ['pending', 'failed', 'completed']) {
		inner(s).prepare("UPDATE metadata SET value=? WHERE key='legacy_import'").run(JSON.stringify({ state }));
		s.erase();
		assert.deepEqual(JSON.parse(String(all(s, "SELECT value FROM metadata WHERE key='legacy_import'")[0]!.value)), { state: 'not_found' });
	}
}));

test('learning that is waiting for the model writes nothing, also when a source of the same name came since', using(async (s, dir) => {
	const page = new MemoryStore(dir);
	try {
		for (const reply of [() => ({ model: 'fake/model', text: JSON.stringify({ memories: [{ kind: 'fact', content: `The ${OLD} port is 8443.` }] }) }), () => { throw new Error('503'); }]) {
			page.erase();
			const now = () => new Date(Date.now() + 1000).toISOString();
			s.capture({ id: 'user:s:1', scope: '/p', kind: 'user', content: `The ${OLD} port is 8443.`, createdAt: now() });
			let calls = 0;
			await assert.rejects(evolveRouted(s.sinceNow(), 'user:s:1', host, AbortSignal.timeout(5000), async () => {
				calls++;
				page.erase();
				page.capture({ id: 'user:s:1', scope: '/p', kind: 'user', content: 'The new port is 9000.', createdAt: now() });
				assert.ok(page.beginEvolution('user:s:1', true), 'and is being learned from: the same name, the same attempt');
				return reply();
			}), Overtaken);
			assert.equal(calls, 1, 'no other model is tried');
			assert.deepEqual(all(s, 'SELECT state,attempt,failures FROM sources').map((r) => [r.state, r.attempt, r.failures]), [['running', 1, 0]], 'the new one goes on');
			assert.equal(size(s, 'memories'), 0); assert.doesNotMatch(dump(s), new RegExp(OLD, 'u'));
		}
	} finally { page.close(); }
}));

/** Counts the transactions of `s` from now on, and runs `at(n)` before the n-th begins. */
function onWrite(s: MemoryStore, at: (n: number) => void): () => number {
	const db = inner(s), exec = db.exec.bind(db);
	let n = 0;
	db.exec = (sql: string) => { if (sql === 'BEGIN IMMEDIATE') at(++n); exec(sql); };
	return () => n;
}

test('a dream leaves nothing behind wherever it stands when the memory is erased, and the next one is due as ever', async () => {
	let writes = Infinity;
	const seen = new Set<string>();
	for (let stop = 0; stop <= writes; stop++) {
		await using(async (s, dir) => {
			const page = new MemoryStore(dir);
			try {
				lived(s);
				const complete = model();
				let callsThen = -1;
				const count = onWrite(s, (n) => { if (n === stop) { callsThen = complete.calls; seen.add(`${complete.calls} call(s)`); page.erase(); } });
				const report = await dream(s, complete);
				if (!stop) {
					// The whole run, to know its writes, and that it does everything there is to stop in.
					writes = count();
					assert.deepEqual([report.hygiene.duplicates, report.merged, report.habits.added, report.habits.checked, complete.calls], [1, 1, 1, 1, 3], 'fixture');
					return;
				}
				// Before the lease: the run is a new one, on an empty store. At the last write, letting the lease go, it was over.
				if (stop === 1) { assert.equal(size(s, 'memories') + size(s, 'events') + size(s, 'sources'), 0); assert.doesNotMatch(dump(s), new RegExp(OLD, 'u')); }
				else empty(s, `write ${stop} of ${writes}`);
				if (stop > 1 && stop < writes) assert.deepEqual([report.skipped, report.events, report.failures], ['the memory was erased meanwhile', 0, []], `write ${stop}`);
				assert.equal(complete.calls, callsThen, `write ${stop}: what the run had read goes to no model after it`);
				const cost = all(s, "SELECT COUNT(*) AS n FROM model_calls WHERE source_id LIKE 'dream:%' AND outcome!='running'")[0]!.n;
				assert.equal(cost, complete.calls, 'the calls it made are still counted');
				if (stop === 1) return;
				// Learned since: dreaming goes on from it.
				page.capture({ ...summary('later', 0, 'Use tabs in Go code.'), createdAt: new Date(Date.now() + 1000).toISOString() });
				page.finishEvolution(page.beginEvolution('compact:later:0')!, [], 'fake/model');
				assert.deepEqual(dreamDue(page, POLICY), { due: true, why: 'due' }, `write ${stop}`);
				const events = size(page, 'events'), next = await dream(page, model());
				assert.deepEqual([next.skipped, page.dreamState().watermark, page.readMemories().length], [undefined, events, 1]);
			} finally { page.close(); }
		})();
	}
	assert.deepEqual([...seen].sort(), ['0 call(s)', '1 call(s)', '2 call(s)', '3 call(s)'], 'stopped before, between and after its model calls');
});

test('a dream whose lease another process took ends at its next write; what it cost is counted, where the next goes on from is not its to say, whether that one goes on or has ended', async () => { for (const ended of [false, true]) await using(async (s, dir) => {
	const other = new MemoryStore(dir);
	try {
		lived(s);
		const complete = model();
		let first = true, theirs: object | undefined;
		const report = await dream(s, async (...args) => {
			if (first) {
				first = false; inner(other).prepare("UPDATE metadata SET value=json_set(value,'$.until',0) WHERE key='dream_lease'").run(); assert.ok(other.dreamLease('other-run')); other.startDreamRun('other-run', {}, Date.now() + 1000);
				if (ended) { other.finishDreamRun('other-run', {}, new Date().toISOString(), 1, 2); other.dreamLease('other-run', Date.now(), true); }
				theirs = other.dreamState();
			}
			return complete(...args);
		});
		assert.equal(complete.calls, 1);
		assert.deepEqual([report.skipped, report.merged, report.hygiene.duplicates, report.failures], [undefined, 0, 1, ['ended early, another Pi process took over']]);
		assert.deepEqual(s.dreamState(), theirs);
		const run = s.dreamRuns(2)[1];
		assert.deepEqual([run!.id, run!.finishedAt > 0, run!.data.events], [report.runId, true, 1], 'its own row is closed, with what it did');
		assert.equal(all(s, "SELECT outcome,charged_usd FROM model_calls")[0]!.outcome, 'done');
		assert.equal(other.dreamLease('a-third'), ended, 'the other run still has the lease');
	} finally { other.close(); }
})(); });

test('wherever a dream loses its lease it ends there, and says that and nothing else', async () => {
	let writes = Infinity;
	// The first two take the lease, which is then good for minutes, and open the run's row; the last two close it and let the lease go.
	for (let stop = 0; stop < writes - 1; stop = stop ? stop + 1 : 3) {
		await using(async (s, dir) => {
			const other = new MemoryStore(dir);
			try {
				lived(s);
				const count = onWrite(s, (n) => { if (n === stop) { inner(other).prepare("UPDATE metadata SET value=json_set(value,'$.until',0) WHERE key='dream_lease'").run(); assert.ok(other.dreamLease('other-run')); } });
				const report = await dream(s, model());
				if (!stop) writes = count();
				else assert.deepEqual([report.skipped, report.failures], [undefined, ['ended early, another Pi process took over']], `write ${stop} of ${writes}`);
			} finally { other.close(); }
		})();
	}
});

test('a write that really fails in a dream is an error, not another process at work', using(async (s) => {
	lived(s);
	inner(s).exec("CREATE TRIGGER full BEFORE INSERT ON dream_seen BEGIN SELECT RAISE(ABORT,'the disk is full'); END");
	await assert.rejects(dream(s, model()), /the disk is full/u);
	assert.doesNotMatch(JSON.stringify(s.dreamRuns(1)[0]!.data), /another Pi process/u);
	assert.equal(s.dreamLease('the next'), true, 'and the lease is let go');
}));

test('a view for one run cannot take the lease back, and other work on the store is not held up by it', using((s) => {
	s.dreamLease('run'); const run = s.dreaming('run');
	run.renewDream('run'); run.setHabitState({ a: 1 });
	s.dreamLease('run', Date.now(), true);
	for (const write of [() => run.renewDream('run'), () => run.setHabitState({ a: 2 }), () => run.startDreamRun('run', {}), () => run.addSeen('x', []), () => run.markDreamSeen([])]) assert.throws(write, Overtaken);
	assert.throws(() => s.renewDream('run'), Overtaken, 'whoever asks');
	assert.deepEqual(s.habitState(), { a: 1 });
	assert.equal(s.capture(summary('s1', 1, 'Use port 8443.')), true);
	assert.equal(run.readMemories().length, 1, 'reading is as ever');
	s.dreamLease('next'); assert.throws(() => run.setHabitState({}), Overtaken);
}));

test('a notice about what was there is not marked once it is gone', using(async (s) => {
	lived(s); await dream(s, model());
	const then = s.sinceNow(), { top, clocks } = then.takeProfileNotices('local', ['global', '/p'], true);
	assert.ok(top > 5 && clocks.length, 'fixture');
	s.erase();
	assert.throws(() => then.profileNoticesTaken('local', ['global', '/p'], top), Overtaken);
	assert.throws(() => then.takeNotice('paused'), Overtaken);
	lived(s.sinceNow()); // refused as old, all of it
	assert.equal(size(s, 'sources'), 0);
	assert.deepEqual(keys(s), [...KEPT_METADATA].sort(), 'events count from 1 again: a mark at the old number would keep the new ones quiet');
	const now = s.sinceNow(); now.takeNotice('paused'); assert.equal(s.noticeTaken('paused'), true);
}));
