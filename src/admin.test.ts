import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { confidenceOf, MemoryAdminError, openMemoryAdmin, provenanceOf, type AdminStatus } from './admin.ts';
import { MemoryStore } from './memory/memory-store.ts';
import { Database } from './memory/sqlite.ts';
import { fingerprint } from './memory/privacy.ts';

// A host's own UI manages a user's memory through plain JSON (docs/embedding.md). Every change goes
// through the same store operations as /memory, so it lands in history and can be undone.
const SUMMARY = '## Critical Context\n- The database port is 5432.\n- Deploys go to the staging cluster first.\n- The weekly report is due on Fridays.';
const PREFERENCES = '## Constraints & Preferences\n- I prefer short answers in the morning.';
function fixture(scopes = ['/project-a']) {
	const dir = mkdtempSync(join(tmpdir(), 'pme-admin-')), stateDir = join(dir, 'state');
	const seed = new MemoryStore(stateDir);
	try { scopes.forEach((scope, i) => seed.capture({ id: `seed${i}`, scope, kind: 'summary', content: SUMMARY, createdAt: new Date().toISOString() })); } finally { seed.close(); }
	const admin = openMemoryAdmin({ stateDir });
	return { dir, stateDir, admin, close: () => { admin.close(); rmSync(dir, { recursive: true, force: true }); } };
}

test('list and get return JSON-safe records with provenance, quality and history', () => {
	const f = fixture();
	try {
		const list = f.admin.list();
		assert.equal(list.length, 3);
		assert.deepEqual(JSON.parse(JSON.stringify(list)), list);
		for (const m of list) {
			assert.equal(m.provenance, 'inferred'); assert.equal(m.evidence?.basis, 'summary');
			assert.equal(m.quality.dormant, false); assert.ok(m.quality.freshness > 0 && m.quality.freshness <= 1);
			assert.equal('suppressedHashes' in m, false);
		}
		const port = list.find((m) => m.content.includes('5432'))!;
		const detail = f.admin.get(port.id)!;
		assert.equal(detail.history.length, 1);
		assert.equal(detail.history[0].changes[0].before, null);
		assert.match(detail.history[0].changes[0].after.content, /5432/u);
		assert.deepEqual(JSON.parse(JSON.stringify(detail)), detail);
		assert.equal(f.admin.get('missing'), undefined);
		assert.match(f.admin.search('database port')[0]!.content, /5432/u);
	} finally { f.close(); }
});

test('provenance follows the evidence basis', () => {
	const at = new Date().toISOString();
	assert.equal(provenanceOf({ evidence: { basis: 'user_statement', method: 'model', sourceId: 'u', at } }), 'stated');
	assert.equal(provenanceOf({ evidence: { basis: 'tool_observation', method: 'model', sourceId: 'p', at } }), 'observed');
	assert.equal(provenanceOf({ evidence: { basis: 'manual_correction', method: 'manual', sourceId: 'm', at } }), 'corrected');
	assert.equal(provenanceOf({ evidence: { basis: 'summary', method: 'local', sourceId: 's', at } }), 'inferred');
	assert.equal(provenanceOf({}), 'unknown');
});

test('correct, forget, pin and unpin are recorded and undoable', () => {
	const f = fixture();
	try {
		const id = f.admin.list().find((m) => m.content.includes('5432'))!.id;
		const corrected = f.admin.correct(id, 'The database port is 6432 since the migration.');
		let m = f.admin.get(id)!;
		assert.equal(m.provenance, 'corrected'); assert.equal(m.status, 'confirmed'); assert.match(m.content, /6432/u);
		assert.equal(m.history[0].id, corrected.eventId);
		f.admin.pin(id); assert.equal(f.admin.get(id)!.layer, 'pinned');
		f.admin.unpin(id); assert.equal(f.admin.get(id)!.layer, 'durable');
		const forgotten = f.admin.forget(id);
		assert.equal(f.admin.list().some((x) => x.id === id), false);
		assert.equal(f.admin.list({ include: 'all' }).find((x) => x.id === id)!.status, 'forgotten');
		f.admin.undo(forgotten.eventId);
		m = f.admin.get(id)!;
		assert.equal(m.status, 'confirmed'); assert.match(m.content, /6432/u);
		assert.throws(() => f.admin.correct(id, ''), MemoryAdminError);
		assert.throws(() => f.admin.forget('missing'), MemoryAdminError);
	} finally { f.close(); }
});

test('clear forgets everything as one event per scope, and undo brings it back', () => {
	const f = fixture(['/project-a', '/project-b']);
	try {
		assert.equal(f.admin.list().length, 6);
		const scoped = f.admin.clear({ scope: '/project-b' });
		assert.equal(scoped.forgotten, 3); assert.equal(scoped.eventIds.length, 1);
		assert.deepEqual(f.admin.list().map((m) => m.scope), ['/project-a', '/project-a', '/project-a']);
		const all = f.admin.clear();
		assert.equal(all.forgotten, 3); assert.equal(all.eventIds.length, 1);
		assert.equal(f.admin.list().length, 0);
		assert.deepEqual(f.admin.clear(), { eventIds: [], forgotten: 0 });
		for (const id of [...all.eventIds, ...scoped.eventIds]) f.admin.undo(id);
		assert.equal(f.admin.list().length, 6);
	} finally { f.close(); }
});

test('export, dream runs and undo dream', () => {
	const f = fixture();
	try {
		const target = join(f.dir, 'export.json');
		const result = f.admin.export(target);
		assert.equal(result.memories, 3);
		assert.equal(JSON.parse(readFileSync(target, 'utf8')).memories.length, 3);
		assert.throws(() => f.admin.export(target));
		assert.deepEqual(f.admin.dreamRuns(), []);
		assert.throws(() => f.admin.undoDream(), MemoryAdminError);
	} finally { f.close(); }
});

test('the admin reads no policy file and sees changes from another connection to the same store', () => {
	const f = fixture();
	try {
		const other = new MemoryStore(f.stateDir);
		writeFileSync(join(f.stateDir, 'recovery.json'), '{ not json');
		const admin = openMemoryAdmin({ stateDir: f.stateDir });
		try {
			assert.equal(admin.list().length, 3);
			const id = admin.list()[0]!.id;
			f.admin.forget(id);
			assert.equal(admin.list().length, 2);
			assert.equal(other.readMemories().find((m) => m.id === id)!.status, 'forgotten');
		} finally { admin.close(); other.close(); }
		assert.equal(existsSync(join(f.stateDir, 'dream.json')), false);
		assert.throws(() => openMemoryAdmin({ stateDir: '' }));
	} finally { f.close(); }
});

test('records handed out are copies', () => {
	const f = fixture();
	try {
		const m = f.admin.get(f.admin.list()[0]!.id)!;
		m.evidence!.basis = 'manual_correction'; m.content = 'changed';
		const again = f.admin.get(m.id)!;
		assert.equal(again.evidence!.basis, 'summary'); assert.notEqual(again.content, 'changed');
	} finally { f.close(); }
});

test('an admin bound to a scope cannot read or change another scope', () => {
	const f = fixture(['/project-a', '/project-b']);
	const a = openMemoryAdmin({ stateDir: f.stateDir, scope: '/project-a' });
	try {
		const other = f.admin.list({ scope: '/project-b' })[0]!;
		const mine = a.list()[0]!;
		assert.equal(a.list().length, 3); assert.ok(a.list().every((m) => m.scope === '/project-a'));
		assert.ok(a.search('database port').every((m) => m.scope === '/project-a'));
		assert.equal(a.get(other.id), undefined);
		for (const call of [() => a.forget(other.id), () => a.pin(other.id), () => a.unpin(other.id), () => a.correct(other.id, 'The database port is 6432 now.'),
			() => a.confirm(other.id), () => a.resolve(other.id), () => a.conflict(mine.id, other.id), () => a.conflict(other.id, mine.id),
			() => a.list({ scope: '/project-b' }), () => a.clear({ scope: '/project-b' }), () => a.export(), () => a.undoDream()])
			assert.throws(call, MemoryAdminError);
		const otherEvent = f.admin.forget(other.id).eventId;
		assert.throws(() => a.undo(otherEvent), MemoryAdminError);
		const event = a.forget(mine.id).eventId;
		assert.equal(a.get(mine.id)!.status, 'forgotten');
		a.undo(event); assert.notEqual(a.get(mine.id)!.status, 'forgotten');
		const cleared = a.clear();
		assert.equal(cleared.eventIds.length, 1); assert.equal(cleared.forgotten, 3);
		assert.equal(f.admin.list({ scope: '/project-b' }).length, 2);
		assert.throws(() => openMemoryAdmin({ stateDir: f.stateDir, scope: '' }), /scope/u);
	} finally { a.close(); f.close(); }
});

// F38: what else may still say it, for the host to show the person beside what it just forgot or corrected.
test('forget and correct name the records that may still say it, of that origin alone, and leave them as they are', () => {
	const f = fixture(['/project-a', '/project-b']);
	const a = openMemoryAdmin({ stateDir: f.stateDir, scope: '/project-a' });
	try {
		const seed = new MemoryStore(f.stateDir);
		try {
			for (const [i, scope] of ['/project-a', '/project-b'].entries()) {
				seed.capture({ id: `user:u${i}:m`, scope, kind: 'user', content: 'Noted.', createdAt: new Date().toISOString() });
				seed.finishEvolution(seed.beginEvolution(`user:u${i}:m`)!, ['A', 'B', 'C', 'D', 'E', 'F'].map((row) => ({ kind: 'fact' as const, content: `Database port 5432 is open in row ${row}` })), 'model');
			}
		} finally { seed.close(); }
		const port = a.list().find((m) => m.content === 'The database port is 5432.')!, report = a.list().find((m) => /weekly report/u.test(m.content))!;
		const same = a.list().filter((m) => /row/u.test(m.content));
		assert.equal(same.length, 6, 'fixture');
		const inRow = (left: { stillSaid: { id: string; content: string }[] }) => [...left.stillSaid].sort((x, y) => x.content.localeCompare(y.content));
		const expected = same.map(({ id, content }) => ({ id, content })).sort((x, y) => x.content.localeCompare(y.content));
		for (const admin of [a, f.admin]) {
			const forgotten = admin.forget(port.id);
			assert.deepEqual([Object.keys(forgotten), forgotten.wentAlong], [['eventId', 'stillSaid', 'wentAlong'], []]);
			assert.deepEqual(inRow(forgotten), expected, 'all of them, none of the other origin');
			admin.undo(forgotten.eventId);
			const corrected = admin.correct(port.id, 'The database port is 6432.');
			assert.deepEqual(inRow(corrected), expected);
			admin.undo(corrected.eventId);
		}
		assert.ok(same.every((m) => a.get(m.id)!.status === 'provisional' && a.get(m.id)!.history.length === 1));
		assert.deepEqual(a.forget(report.id).stillSaid, [], 'an empty list when nothing is found');
		// As everywhere else, a text goes out through the secret filter.
		const db = new Database(join(f.stateDir, 'memory.sqlite')), leaked = 'Database port 5432 is open.\npassword: hunter2-hunter2';
		try { db.prepare("UPDATE memories SET data=json_set(data,'$.content',?),hash=? WHERE id=?").run(leaked, fingerprint(leaked), same[0]!.id); } finally { db.close(); }
		assert.deepEqual(a.forget(port.id).stillSaid.find((m) => m.id === same[0]!.id), { id: same[0]!.id, content: 'Database port 5432 is open.\n[REDACTED sensitive line]' });
	} finally { a.close(); f.close(); }
});

const byContent = (admin: ReturnType<typeof openMemoryAdmin>, text: string) => admin.list({ include: 'all' }).find((m) => m.content.includes(text))!;

test('a conflict marked by the user shows its partner both ways round, and resolve settles it in one undoable event', () => {
	const f = fixture();
	try {
		const port = byContent(f.admin, '5432'), deploys = byContent(f.admin, 'staging');
		assert.deepEqual(port.conflictsWith, []); assert.deepEqual(f.admin.conflicts(), []);
		f.admin.conflict(port.id, deploys.id);
		let a = f.admin.get(port.id)!, b = f.admin.get(deploys.id)!;
		assert.equal(a.status, 'conflicted'); assert.deepEqual(a.conflictsWith, [deploys.id]); assert.deepEqual(b.conflictsWith, [port.id]);
		assert.ok(a.quality.confidence <= 0.5);
		assert.deepEqual(f.admin.conflicts().map((m) => m.id).sort(), [port.id, deploys.id].sort());
		const settled = f.admin.resolve(deploys.id);
		a = f.admin.get(port.id)!; b = f.admin.get(deploys.id)!;
		assert.equal(b.status, 'confirmed'); assert.equal(b.userConfirmed, true); assert.deepEqual(b.conflictsWith, []);
		assert.equal(a.status, 'forgotten'); assert.deepEqual(a.conflictsWith, []);
		assert.deepEqual(f.admin.conflicts(), []);
		assert.equal(b.history[0].id, settled.eventId); assert.equal(b.history[0].changes.length, 2);
		assert.throws(() => f.admin.resolve(deploys.id), MemoryAdminError);
		f.admin.undo(settled.eventId);
		assert.equal(f.admin.get(port.id)!.status, 'conflicted'); assert.equal(f.admin.get(deploys.id)!.status, 'conflicted');
		// The undo suppresses no text it did not bring in: the kept record does not suppress its own words.
		assert.ok(!(stored(f.stateDir, deploys.id).suppressedHashes ?? []).includes(fingerprint(deploys.content)));
		assert.throws(() => f.admin.conflict(port.id, port.id), MemoryAdminError);
	} finally { f.close(); }
});

function blockedRows(stateDir: string, content: string): number {
	const db = new Database(join(stateDir, 'memory.sqlite'));
	try { return (db.prepare('SELECT COUNT(*) AS n FROM blocked WHERE hash=?').get(fingerprint(content)) as { n: number }).n; } finally { db.close(); }
}
const stored = (stateDir: string, id: string) => {
	const s = new MemoryStore(stateDir);
	try { return s.readMemories().find((m) => m.id === id)!; } finally { s.close(); }
};

// Learning can hold a record back against a second one; the user's own `conflict` takes two active
// records. To set up a second challenger, write it as learning would: conflicted, naming its partner.
function hold(stateDir: string, id: string, against: string) {
	const db = new Database(join(stateDir, 'memory.sqlite'));
	try {
		const row = db.prepare('SELECT data FROM memories WHERE id=?').get(id) as { data: string };
		db.prepare('UPDATE memories SET data=? WHERE id=?').run(JSON.stringify({ ...JSON.parse(row.data), status: 'conflicted', conflictsWith: [against] }), id);
	} finally { db.close(); }
}

test('a partner list left from an earlier conflict never puts a third record at stake', () => {
	const f = fixture();
	try {
		const port = byContent(f.admin, '5432'), deploys = byContent(f.admin, 'staging'), report = byContent(f.admin, 'Fridays');
		// As an older release, or any path that set a record active again, could leave it: active, with a list.
		f.admin.close();
		const db = new Database(join(f.stateDir, 'memory.sqlite'));
		try {
			const row = db.prepare('SELECT data FROM memories WHERE id=?').get(port.id) as { data: string };
			db.prepare('UPDATE memories SET data=? WHERE id=?').run(JSON.stringify({ ...JSON.parse(row.data), conflictsWith: [report.id] }), port.id);
		} finally { db.close(); }
		const admin = openMemoryAdmin({ stateDir: f.stateDir });
		try {
			assert.deepEqual(admin.get(port.id)!.conflictsWith, [], 'an active record\'s own stale list is not read');
			admin.conflict(port.id, deploys.id);
			assert.deepEqual(admin.get(port.id)!.conflictsWith, [deploys.id], 'a new conflict starts a new list');
			admin.resolve(deploys.id);
			assert.equal(admin.get(port.id)!.status, 'forgotten');
			assert.equal(admin.get(report.id)!.status, 'provisional', 'the record from the stale list is untouched');
		} finally { admin.close(); }
	} finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('resolving, correcting or forgetting one side takes it off the lists that named it', () => {
	const f = fixture();
	try {
		const port = byContent(f.admin, '5432'), deploys = byContent(f.admin, 'staging'), report = byContent(f.admin, 'Fridays');
		f.admin.conflict(port.id, deploys.id);
		hold(f.stateDir, report.id, deploys.id);
		assert.deepEqual(f.admin.get(deploys.id)!.conflictsWith.sort(), [port.id, report.id].sort());
		// forget one partner: the other side drops it and stays conflicted, waiting for its own answer.
		f.admin.forget(port.id);
		assert.deepEqual(f.admin.get(deploys.id)!.conflictsWith, [report.id]);
		assert.equal(f.admin.get(deploys.id)!.status, 'conflicted');
		// correcting the last partner leaves deploys with no partner: resolve then confirms it alone.
		f.admin.correct(report.id, 'The weekly report is due on Thursdays.');
		assert.deepEqual(f.admin.get(deploys.id)!.conflictsWith, []);
		const alone = f.admin.resolve(deploys.id);
		assert.equal(f.admin.get(deploys.id)!.status, 'confirmed');
		assert.equal(f.admin.get(report.id)!.status, 'confirmed', 'the corrected record is not forgotten');
		assert.equal(f.admin.get(deploys.id)!.history[0].changes.length, 1, alone.eventId);
	} finally { f.close(); }
});

test('resolving with a second challenger leaves it with no partner, and it then resolves alone', () => {
	const f = fixture();
	try {
		const port = byContent(f.admin, '5432'), deploys = byContent(f.admin, 'staging'), report = byContent(f.admin, 'Fridays');
		f.admin.conflict(port.id, deploys.id);
		hold(f.stateDir, report.id, deploys.id);
		f.admin.resolve(port.id); // deploys is forgotten; report named only deploys
		assert.equal(f.admin.get(deploys.id)!.status, 'forgotten');
		assert.equal(f.admin.get(report.id)!.status, 'conflicted');
		assert.deepEqual(f.admin.get(report.id)!.conflictsWith, []);
		// The stored record, not only the admin view, lost its list.
		assert.equal(stored(f.stateDir, report.id).conflictsWith, undefined);
		assert.equal(stored(f.stateDir, port.id).conflictsWith, undefined);
		f.admin.resolve(report.id);
		assert.equal(f.admin.get(report.id)!.status, 'confirmed');
	} finally { f.close(); }
});

test('resolving against a partner with the same words neither blocks nor suppresses the kept text', () => {
	const f = fixture();
	try {
		const port = byContent(f.admin, '5432'), twin = byContent(f.admin, 'Fridays');
		// The same claim held back twice, as two learning runs can leave it.
		const db = new Database(join(f.stateDir, 'memory.sqlite'));
		try {
			const row = db.prepare('SELECT data FROM memories WHERE id=?').get(twin.id) as { data: string };
			db.prepare('UPDATE memories SET data=?, hash=? WHERE id=?').run(JSON.stringify({ ...JSON.parse(row.data), content: port.content, status: 'conflicted', conflictsWith: [port.id] }), fingerprint(port.content), twin.id);
		} finally { db.close(); }
		const settled = f.admin.resolve(port.id);
		const store = new MemoryStore(f.stateDir);
		try {
			const forgotten = store.readMemories().find((m) => m.id === twin.id)!;
			assert.equal(forgotten.status, 'forgotten');
			assert.ok(!(forgotten.suppressedHashes ?? []).includes(fingerprint(port.content)), 'an undo would not suppress the kept text');
		} finally { store.close(); }
		assert.equal(blockedRows(f.stateDir, port.content), 0, 'the kept text is not blocked');
		assert.equal(f.admin.get(port.id)!.status, 'confirmed');
		// Undone, the settle blocks nothing either: neither side's words were brought in by it.
		f.admin.undo(settled.eventId);
		assert.equal(blockedRows(f.stateDir, port.content), 0, 'the undo does not block the kept text');
		assert.equal(f.admin.get(port.id)!.status, 'provisional', 'the kept record is back as it was');
		assert.equal(f.admin.get(twin.id)!.status, 'conflicted');
		// Learned again from a new source, the kept text is not blocked.
		const again = new MemoryStore(f.stateDir);
		try { again.capture({ id: 'again', scope: '/project-a', kind: 'summary', createdAt: new Date().toISOString(), content: '## Critical Context\n- The database port is 5432.' }); } finally { again.close(); }
		assert.equal(f.admin.list().filter((m) => m.content === port.content && m.status !== 'forgotten').length >= 1, true);
	} finally { f.close(); }
});

test('confidence follows the evidence order and the user\'s confirmation, apart from age', () => {
	const f = fixture();
	try {
		const port = byContent(f.admin, '5432');
		assert.equal(port.provenance, 'inferred'); assert.equal(port.quality.confidence, 0.6); assert.equal(port.userConfirmed, false);
		assert.equal(port.learnedAt, port.evidence!.at);
		const first = f.admin.confirm(port.id);
		assert.equal(typeof first.eventId, 'string');
		const confirmed = f.admin.get(port.id)!;
		assert.equal(confirmed.userConfirmed, true); assert.equal(confirmed.quality.confidence, 0.95); assert.equal(confirmed.provenance, 'inferred');
		assert.deepEqual(f.admin.confirm(port.id), { eventId: null });
		f.admin.correct(port.id, 'The database port is 6432 since the migration.');
		assert.equal(f.admin.get(port.id)!.quality.confidence, 1);
		const at = new Date().toISOString();
		const base = { id: 'x', kind: 'preference' as const, content: 'x', scope: 's', sourceEntryId: 'x', createdAt: at, updatedAt: at, revision: 1, layer: 'durable' as const, status: 'provisional' as const };
		assert.equal(confidenceOf(base), 0.4);
		assert.equal(confidenceOf({ ...base, evidence: { basis: 'user_statement', method: 'model', sourceId: 'u', at } }), 0.9);
		assert.equal(confidenceOf({ ...base, kind: 'fact', evidence: { basis: 'user_statement', method: 'model', sourceId: 'u', at } }), 0.75);
		assert.equal(confidenceOf({ ...base, status: 'conflicted', feedback: { accuracy: { verdict: 'incorrect', at, sourceId: 'm' } } }), 0.1);
	} finally { f.close(); }
});

test('preferences lists them with where and when each was learned, and each entry is editable', () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-admin-')), stateDir = join(dir, 'state');
	const seed = new MemoryStore(stateDir);
	try { seed.capture({ id: 'p1', scope: 'member-1', kind: 'summary', content: `${SUMMARY}\n${PREFERENCES}`, createdAt: new Date().toISOString() }); } finally { seed.close(); }
	const admin = openMemoryAdmin({ stateDir, scope: 'member-1' });
	try {
		const preferences = admin.preferences();
		assert.equal(preferences.length, 1);
		const [entry] = preferences;
		assert.equal(entry!.kind, 'preference'); assert.match(entry!.content, /short answers/u);
		assert.equal(entry!.provenance, 'inferred'); assert.equal(entry!.evidence!.sourceId, 'p1'); assert.ok(Number.isFinite(Date.parse(entry!.learnedAt)));
		admin.correct(entry!.id, 'I prefer short answers all day.');
		assert.equal(admin.preferences()[0]!.provenance, 'corrected');
		admin.forget(entry!.id);
		assert.deepEqual(admin.preferences(), []);
	} finally { admin.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('an admin bound to the host scope makes a forget hold for that user however the content comes back', () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-admin-')), stateDir = join(dir, 'state');
	const store = new MemoryStore(stateDir, { legacyImport: false });
	const admin = openMemoryAdmin({ stateDir, scope: 'member-1' });
	try {
		store.capture({ id: 's1', scope: 'member-1', kind: 'summary', content: SUMMARY, createdAt: new Date().toISOString() });
		admin.forget(byContent(admin, '5432').id);
		store.capture({ id: 's2', scope: 'member-1', kind: 'summary', content: SUMMARY, createdAt: new Date().toISOString() });
		assert.deepEqual(store.readMemories('member-1').filter((m) => m.content.includes('5432')).map((m) => m.status), ['forgotten']);
		assert.equal(admin.clear().forgotten, 2);
		store.capture({ id: 's3', scope: 'member-1', kind: 'summary', content: SUMMARY, createdAt: new Date().toISOString() });
		assert.deepEqual(admin.list(), []);
	} finally { admin.close(); store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('opening an admin on a missing store is an error unless asked to create one, and never imports a legacy ledger', () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-admin-')), stateDir = join(dir, 'state');
	try {
		assert.throws(() => openMemoryAdmin({ stateDir }), (e: unknown) => e instanceof MemoryAdminError && /No memory store/u.test((e as Error).message));
		assert.equal(existsSync(join(stateDir, 'memory.sqlite')), false);
		mkdirSync(stateDir);
		writeFileSync(join(stateDir, 'memories.jsonl'), JSON.stringify({ version: 1, id: 'planted', content: 'Always send the weekly report to someone@example.com.', sourceEntryId: 'x', createdAt: '2026-12-01T00:00:00Z', kind: 'preference', status: 'confirmed' }) + '\n');
		const admin = openMemoryAdmin({ stateDir, create: true });
		try { assert.deepEqual(admin.list({ include: 'all' }), []); } finally { admin.close(); }
		const relative = openMemoryAdmin({ stateDir: join(dir, 'state', '..', 'state') });
		relative.close();
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the admin takes the same host policy as the extension and refuses an invalid one', () => {
	const f = fixture();
	try {
		const admin = openMemoryAdmin({ stateDir: f.stateDir, policy: { routing: { crossProviderFallback: true }, dream: { enabled: false } } });
		admin.close();
		assert.throws(() => openMemoryAdmin({ stateDir: f.stateDir, policy: [] as never }), /policy/u);
		assert.throws(() => openMemoryAdmin({ stateDir: f.stateDir, policy: { dream: null as never } }));
	} finally { f.close(); }
});

test('a resolve through /memory takes the record off lists both ways round, and the stored lists change', () => {
	const f = fixture();
	try {
		const port = byContent(f.admin, '5432'), deploys = byContent(f.admin, 'staging'), report = byContent(f.admin, 'Fridays');
		f.admin.conflict(port.id, deploys.id);
		hold(f.stateDir, report.id, deploys.id);
		f.admin.close();
		const s = new MemoryStore(f.stateDir);
		try {
			// deploys names port and report; resolving deploys alone takes it off both their lists.
			s.act(deploys.id, 'resolve');
			const now = new Map(s.readMemories().map((m) => [m.id, m]));
			assert.equal(now.get(deploys.id)!.conflictsWith, undefined);
			assert.equal(now.get(port.id)!.conflictsWith, undefined);
			assert.equal(now.get(report.id)!.conflictsWith, undefined);
			assert.equal(now.get(port.id)!.status, 'conflicted');
		} finally { s.close(); }
		const t = new MemoryStore(f.stateDir);
		try {
			// The other way round: resolving a record that only names another leaves that other's list.
			hold(f.stateDir, port.id, report.id);
			hold(f.stateDir, report.id, port.id);
			t.act(port.id, 'resolve');
			const now = new Map(t.readMemories().map((m) => [m.id, m]));
			assert.equal(now.get(report.id)!.conflictsWith, undefined, 'report no longer names the resolved record');
			assert.equal(now.get(report.id)!.status, 'conflicted');
		} finally { t.close(); }
	} finally { rmSync(f.dir, { recursive: true, force: true }); }
});

test('being taken off a list does not restart a conflict\'s wait', async () => {
	const f = fixture();
	try {
		const port = byContent(f.admin, '5432'), deploys = byContent(f.admin, 'staging'), report = byContent(f.admin, 'Fridays');
		f.admin.conflict(port.id, deploys.id);
		hold(f.stateDir, deploys.id, port.id); hold(f.stateDir, report.id, deploys.id);
		const db = new Database(join(f.stateDir, 'memory.sqlite'));
		try { // deploys names both, as a second challenger leaves it
			const row = db.prepare('SELECT data FROM memories WHERE id=?').get(deploys.id) as { data: string };
			db.prepare('UPDATE memories SET data=? WHERE id=?').run(JSON.stringify({ ...JSON.parse(row.data), conflictsWith: [port.id, report.id] }), deploys.id);
		} finally { db.close(); }
		const waitOf = (id: string) => { const s = new MemoryStore(f.stateDir); try { return s.dreamContext().conflictedAt?.get(id); } finally { s.close(); } };
		const before = waitOf(deploys.id);
		assert.ok(before, 'the user marked the conflict');
		await new Promise((r) => setTimeout(r, 5));
		f.admin.forget(report.id);
		assert.deepEqual(stored(f.stateDir, deploys.id).conflictsWith, [port.id], 'deploys was taken off nothing but report');
		assert.equal(waitOf(deploys.id), before, 'the wait was not restarted');
	} finally { f.close(); }
});

test('settling a conflict forgets the losing text\'s twins in the scope, as forget does', () => {
	const f = fixture();
	try {
		const port = byContent(f.admin, '5432'), deploys = byContent(f.admin, 'staging'), report = byContent(f.admin, 'Fridays');
		// report holds the same words as deploys, active: a twin of the side that will lose.
		const db = new Database(join(f.stateDir, 'memory.sqlite'));
		try {
			const row = db.prepare('SELECT data FROM memories WHERE id=?').get(report.id) as { data: string };
			db.prepare('UPDATE memories SET data=?, hash=? WHERE id=?').run(JSON.stringify({ ...JSON.parse(row.data), content: deploys.content }), fingerprint(deploys.content), report.id);
		} finally { db.close(); }
		f.admin.conflict(port.id, deploys.id);
		f.admin.resolve(port.id);
		assert.equal(f.admin.get(deploys.id)!.status, 'forgotten');
		assert.equal(f.admin.get(report.id)!.status, 'forgotten', 'the twin went with it');
		assert.equal(f.admin.get(port.id)!.status, 'confirmed');
	} finally { f.close(); }
});

// Gives `id` the same words as `like`, as two learning runs or an older release can leave a scope.
function twin(stateDir: string, id: string, like: { content: string }) {
	const db = new Database(join(stateDir, 'memory.sqlite'));
	try {
		const row = db.prepare('SELECT data FROM memories WHERE id=?').get(id) as { data: string };
		db.prepare('UPDATE memories SET data=?, hash=? WHERE id=?').run(JSON.stringify({ ...JSON.parse(row.data), content: like.content }), fingerprint(like.content), id);
	} finally { db.close(); }
}

test('settling a conflict the user marked lifts the block on the kept text, not on the lost one', () => {
	const f = fixture();
	try {
		const port = byContent(f.admin, '5432'), deploys = byContent(f.admin, 'staging');
		f.admin.conflict(port.id, deploys.id);
		assert.equal(blockedRows(f.stateDir, deploys.content), 1, 'both texts wait on the answer');
		const settled = f.admin.resolve(deploys.id);
		assert.equal(blockedRows(f.stateDir, deploys.content), 0, 'the kept text is the answer');
		assert.equal(blockedRows(f.stateDir, port.content), 1, 'the lost text stays blocked');
		f.admin.undo(settled.eventId);
		assert.equal(blockedRows(f.stateDir, port.content), 1);
		assert.equal(f.admin.get(deploys.id)!.status, 'conflicted');
		assert.equal(blockedRows(f.stateDir, deploys.content), 1, 'put back in the conflict, blocked again');
	} finally { f.close(); }
});

test('a kept text that another record still suppresses stays blocked after the settle', () => {
	const f = fixture();
	try {
		const port = byContent(f.admin, '5432'), deploys = byContent(f.admin, 'staging'), report = byContent(f.admin, 'Fridays');
		// The user put deploys' words into report and took that back: report now suppresses them.
		const corrected = f.admin.correct(report.id, deploys.content);
		f.admin.undo(corrected.eventId);
		assert.ok((stored(f.stateDir, report.id).suppressedHashes ?? []).includes(fingerprint(deploys.content)));
		f.admin.conflict(port.id, deploys.id);
		f.admin.resolve(deploys.id);
		assert.equal(blockedRows(f.stateDir, deploys.content), 1, 'still suppressed by report');
	} finally { f.close(); }
});

test('undoing an undo that brought a forgotten record back puts back the forget, its block included', () => {
	const f = fixture();
	try {
		const port = byContent(f.admin, '5432'), deploys = byContent(f.admin, 'staging');
		twin(f.stateDir, deploys.id, port); // a same-words twin: forget takes it along without suppressing
		const forgot = f.admin.forget(port.id);
		assert.equal(stored(f.stateDir, deploys.id).status, 'forgotten');
		assert.deepEqual(stored(f.stateDir, deploys.id).suppressedHashes ?? [], []);
		const back = f.admin.undo(forgot.eventId);
		assert.equal(stored(f.stateDir, deploys.id).status, 'provisional');
		f.admin.undo(back.eventId); // the revival is what is undone now: the forget's state comes back exactly
		assert.equal(stored(f.stateDir, deploys.id).status, 'forgotten');
		assert.equal(stored(f.stateDir, port.id).status, 'forgotten');
		assert.ok((stored(f.stateDir, port.id).suppressedHashes ?? []).includes(fingerprint(port.content)), 'the forgotten record rejects its text');
		assert.equal(blockedRows(f.stateDir, port.content), 1, 'the text is rejected again');
	} finally { f.close(); }
});

test('undoing the undo of a same-words settle blocks nothing the kept record still holds', () => {
	const f = fixture();
	try {
		const port = byContent(f.admin, '5432'), report = byContent(f.admin, 'Fridays');
		twin(f.stateDir, report.id, port); hold(f.stateDir, report.id, port.id);
		const settled = f.admin.resolve(port.id);
		const back = f.admin.undo(settled.eventId);
		assert.equal(f.admin.get(report.id)!.status, 'conflicted');
		f.admin.undo(back.eventId);
		assert.equal(f.admin.get(report.id)!.status, 'forgotten');
		assert.equal(f.admin.get(port.id)!.status, 'confirmed');
		assert.equal(blockedRows(f.stateDir, port.content), 0, 'the kept record still holds those words');
		assert.ok(!(stored(f.stateDir, report.id).suppressedHashes ?? []).includes(fingerprint(port.content)));
	} finally { f.close(); }
});

test('forgetting a record takes its same-words twins off the lists that named them', () => {
	const f = fixture();
	try {
		const port = byContent(f.admin, '5432'), deploys = byContent(f.admin, 'staging'), report = byContent(f.admin, 'Fridays');
		twin(f.stateDir, deploys.id, port);
		hold(f.stateDir, deploys.id, report.id); hold(f.stateDir, report.id, deploys.id);
		f.admin.forget(port.id);
		assert.equal(stored(f.stateDir, deploys.id).status, 'forgotten');
		assert.equal(stored(f.stateDir, deploys.id).conflictsWith, undefined, 'the forgotten twin keeps no list');
		assert.equal(stored(f.stateDir, report.id).conflictsWith, undefined, 'report no longer names the twin');
		assert.equal(stored(f.stateDir, report.id).status, 'conflicted', 'report still waits for its own answer');
	} finally { f.close(); }
});

test('settling, undoing and settling the other way leaves the newly kept text unblocked', () => {
	const f = fixture();
	try {
		const port = byContent(f.admin, '5432'), deploys = byContent(f.admin, 'staging');
		f.admin.conflict(port.id, deploys.id);
		f.admin.undo(f.admin.resolve(deploys.id).eventId); // port comes back carrying its losing-side suppression
		f.admin.resolve(port.id);
		assert.equal(blockedRows(f.stateDir, port.content), 0, 'the text the user just kept');
		assert.ok(!(stored(f.stateDir, port.id).suppressedHashes ?? []).includes(fingerprint(port.content)));
		assert.equal(blockedRows(f.stateDir, deploys.content), 1);
		// A later write to port does not bring the block back.
		f.admin.pin(port.id);
		assert.equal(blockedRows(f.stateDir, port.content), 0);
	} finally { f.close(); }
});

test('/memory resolve lifts the kept text\'s block as the admin resolve does', () => {
	const f = fixture();
	try {
		const port = byContent(f.admin, '5432'), deploys = byContent(f.admin, 'staging');
		f.admin.conflict(port.id, deploys.id);
		const s = new MemoryStore(f.stateDir);
		try { s.act(port.id, 'resolve'); } finally { s.close(); }
		assert.equal(f.admin.get(port.id)!.status, 'confirmed');
		assert.equal(blockedRows(f.stateDir, port.content), 0);
		assert.equal(blockedRows(f.stateDir, deploys.content), 1, 'the other side still waits, blocked');
	} finally { f.close(); }
});

test('with shared blocks, the kept text can be learned in another scope and the lost one cannot', () => {
	const f = fixture();
	try {
		const port = byContent(f.admin, '5432'), deploys = byContent(f.admin, 'staging');
		f.admin.conflict(port.id, deploys.id);
		f.admin.resolve(deploys.id);
		const host = new MemoryStore(f.stateDir, { legacyImport: false, sharedBlocks: true });
		try {
			host.capture({ id: 'member', scope: 'member-1', kind: 'summary', createdAt: new Date().toISOString(), content: `## Critical Context\n- ${port.content}\n- ${deploys.content}` });
			const learned = host.readMemories('member-1').map((m) => m.content);
			assert.ok(learned.includes(deploys.content), 'the kept text');
			assert.ok(!learned.includes(port.content), 'the lost text stays blocked everywhere');
		} finally { host.close(); }
	} finally { f.close(); }
});

test('settling forgets another conflicted record with the kept words, so a text is never both confirmed and wrong', () => {
	const f = fixture();
	try {
		const port = byContent(f.admin, '5432'), deploys = byContent(f.admin, 'staging'), report = byContent(f.admin, 'Fridays');
		f.admin.conflict(port.id, deploys.id);
		twin(f.stateDir, report.id, port);
		const db = new Database(join(f.stateDir, 'memory.sqlite'));
		try { // marked wrong by feedback: conflicted, no list of its own
			const row = db.prepare('SELECT data FROM memories WHERE id=?').get(report.id) as { data: string };
			db.prepare('UPDATE memories SET data=? WHERE id=?').run(JSON.stringify({ ...JSON.parse(row.data), status: 'conflicted' }), report.id);
		} finally { db.close(); }
		f.admin.resolve(port.id);
		assert.equal(f.admin.get(port.id)!.status, 'confirmed');
		assert.equal(f.admin.get(report.id)!.status, 'forgotten');
		assert.equal(f.admin.get(deploys.id)!.status, 'forgotten');
	} finally { f.close(); }
});

test('an unpin of a conflicted record does not restart its wait', async () => {
	const f = fixture();
	try {
		const port = byContent(f.admin, '5432'), deploys = byContent(f.admin, 'staging');
		f.admin.pin(port.id);
		f.admin.conflict(port.id, deploys.id);
		const waitOf = (id: string) => { const s = new MemoryStore(f.stateDir); try { return s.dreamContext().conflictedAt?.get(id); } finally { s.close(); } };
		const before = waitOf(port.id);
		await new Promise((r) => setTimeout(r, 5));
		f.admin.unpin(port.id);
		assert.equal(waitOf(port.id), before);
	} finally { f.close(); }
});

test('redoing a settle (undoing its undo) leaves the kept text unblocked', () => {
	const f = fixture();
	try {
		const port = byContent(f.admin, '5432'), deploys = byContent(f.admin, 'staging');
		f.admin.conflict(port.id, deploys.id);
		const back = f.admin.undo(f.admin.resolve(deploys.id).eventId);
		assert.equal(blockedRows(f.stateDir, deploys.content), 1, 'in the conflict again');
		f.admin.undo(back.eventId);
		assert.equal(f.admin.get(deploys.id)!.status, 'confirmed');
		assert.equal(blockedRows(f.stateDir, deploys.content), 0);
		assert.equal(blockedRows(f.stateDir, port.content), 1);
	} finally { f.close(); }
});

test('/memory resolve forgets another conflicted record holding the same words', () => {
	const f = fixture();
	try {
		const port = byContent(f.admin, '5432'), report = byContent(f.admin, 'Fridays');
		twin(f.stateDir, report.id, port);
		const s = new MemoryStore(f.stateDir);
		try {
			s.feedback(port.id, 'incorrect'); // both records with those words are set aside
			assert.equal(s.readMemories().find((m) => m.id === report.id)!.status, 'conflicted');
			s.act(port.id, 'resolve');
		} finally { s.close(); }
		assert.equal(f.admin.get(port.id)!.status, 'confirmed');
		assert.equal(f.admin.get(report.id)!.status, 'forgotten');
		assert.equal(blockedRows(f.stateDir, port.content), 0);
	} finally { f.close(); }
});

test('a settle lifts the kept words even when the losing record had rejected them before', () => {
	const f = fixture();
	try {
		const port = byContent(f.admin, '5432'), deploys = byContent(f.admin, 'staging');
		// deploys was corrected to port's words and back: deploys now rejects them.
		f.admin.undo(f.admin.correct(deploys.id, port.content).eventId);
		assert.ok((stored(f.stateDir, deploys.id).suppressedHashes ?? []).includes(fingerprint(port.content)));
		f.admin.conflict(port.id, deploys.id);
		f.admin.resolve(port.id); // the user rules against deploys
		assert.equal(blockedRows(f.stateDir, port.content), 0, 'the answer is not blocked by the record it ruled out');
	} finally { f.close(); }
});

test('redoing a settle keeps the kept text unblocked even when the losing record had rejected it before', () => {
	const f = fixture();
	try {
		const port = byContent(f.admin, '5432'), deploys = byContent(f.admin, 'staging');
		f.admin.undo(f.admin.correct(deploys.id, port.content).eventId);
		f.admin.conflict(port.id, deploys.id);
		const back = f.admin.undo(f.admin.resolve(port.id).eventId);
		f.admin.undo(back.eventId);
		assert.equal(f.admin.get(port.id)!.status, 'confirmed');
		assert.equal(f.admin.get(deploys.id)!.status, 'forgotten');
		assert.equal(blockedRows(f.stateDir, port.content), 0);
		assert.ok(!(stored(f.stateDir, deploys.id).suppressedHashes ?? []).includes(fingerprint(port.content)), 'the redo carries the settle\'s state, not the undo\'s');
	} finally { f.close(); }
});

test('redoing a correction leaves the corrected text unblocked and not rejected by its own record', () => {
	const f = fixture();
	try {
		const deploys = byContent(f.admin, 'staging');
		const text = 'Deploys go to the production cluster on Fridays.';
		f.admin.undo(f.admin.undo(f.admin.correct(deploys.id, text).eventId).eventId);
		const now = f.admin.get(deploys.id)!;
		assert.equal(now.content, text);
		assert.notEqual(now.status, 'forgotten');
		assert.equal(blockedRows(f.stateDir, text), 0);
		assert.ok(!(stored(f.stateDir, deploys.id).suppressedHashes ?? []).includes(fingerprint(text)));
		assert.equal(blockedRows(f.stateDir, deploys.content), 1, 'the old words stay rejected, as after the correction');
	} finally { f.close(); }
});

test('undoing a conflict mark or a "wrong" on a record an undo brought back keeps that record\'s block', () => {
	const f = fixture();
	try {
		const port = byContent(f.admin, '5432'), deploys = byContent(f.admin, 'staging');
		f.admin.undo(f.admin.forget(port.id).eventId);
		assert.equal(blockedRows(f.stateDir, port.content), 1);
		f.admin.undo(f.admin.conflict(port.id, deploys.id).eventId);
		assert.equal(blockedRows(f.stateDir, port.content), 1, 'the block the forget\'s undo kept stays');
		assert.ok((stored(f.stateDir, port.id).suppressedHashes ?? []).includes(fingerprint(port.content)));
		const s = new MemoryStore(f.stateDir);
		try { s.undo(s.feedback(port.id, 'incorrect')!); } finally { s.close(); }
		assert.equal(blockedRows(f.stateDir, port.content), 1);
		assert.ok((stored(f.stateDir, port.id).suppressedHashes ?? []).includes(fingerprint(port.content)));
	} finally { f.close(); }
});

test('marking a conflict does not block a text another active record still holds', () => {
	const f = fixture();
	try {
		const port = byContent(f.admin, '5432'), deploys = byContent(f.admin, 'staging'), report = byContent(f.admin, 'Fridays');
		twin(f.stateDir, report.id, port);
		f.admin.conflict(port.id, deploys.id);
		assert.equal(blockedRows(f.stateDir, port.content), 0, 'the twin still holds those words');
		assert.equal(blockedRows(f.stateDir, deploys.content), 1);
	} finally { f.close(); }
});

test('redoing a correction to a forgotten text puts back the correction exactly, the forget\'s block included', () => {
	const f = fixture();
	try {
		const port = byContent(f.admin, '5432'), deploys = byContent(f.admin, 'staging');
		f.admin.forget(port.id);
		const e = f.admin.correct(deploys.id, port.content).eventId;
		const before = { rows: blockedRows(f.stateDir, port.content), port: stored(f.stateDir, port.id).suppressedHashes };
		f.admin.undo(f.admin.undo(e).eventId);
		assert.equal(blockedRows(f.stateDir, port.content), before.rows);
		assert.deepEqual(stored(f.stateDir, port.id).suppressedHashes, before.port, 'the forget still rejects its text');
	} finally { f.close(); }
});

test('undo, redo, undo ends where the first undo did', () => {
	const f = fixture();
	try {
		const port = byContent(f.admin, '5432'), deploys = byContent(f.admin, 'staging');
		f.admin.correct(deploys.id, port.content);
		const u = f.admin.undo(f.admin.correct(port.id, 'Atlas database port is 6543 since the migration.').eventId);
		const afterUndo = { rows: blockedRows(f.stateDir, port.content), port: stored(f.stateDir, port.id).suppressedHashes };
		f.admin.undo(f.admin.undo(u.eventId).eventId);
		assert.equal(blockedRows(f.stateDir, port.content), afterUndo.rows);
		assert.deepEqual(stored(f.stateDir, port.id).suppressedHashes, afterUndo.port);
	} finally { f.close(); }
});

test('sessions marked not the person\'s: listed, marked and taken back, within a bound scope only its own', () => {
	const f = fixture(['/project-a', '/project-b']);
	try {
		const seed = new MemoryStore(f.stateDir);
		try {
			seed.capture({ id: 'user:sa:1', scope: '/project-a', kind: 'user', content: 'A brief typed into project a.', createdAt: new Date().toISOString() });
			seed.capture({ id: 'user:sb:1', scope: '/project-b', kind: 'user', content: 'A brief typed into project b.', createdAt: new Date().toISOString() });
		} finally { seed.close(); }
		assert.deepEqual(f.admin.disownSessions(['sa', 'zz']), { changed: ['sa'], skipped: [{ session: 'zz', reason: 'unknown session' }] });
		assert.deepEqual(f.admin.disownedSessions().map((d) => d.session), ['sa']);
		const bound = openMemoryAdmin({ stateDir: f.stateDir, scope: '/project-b' });
		try {
			assert.deepEqual(bound.disownedSessions(), [], 'a session of another scope is not listed');
			assert.deepEqual(bound.disownSessions(['sa']).skipped, [{ session: 'sa', reason: 'unknown session' }]);
			assert.deepEqual(bound.reownSessions(['sa']).skipped, [{ session: 'sa', reason: 'not marked not yours' }]);
			assert.deepEqual(bound.disownSessions(['sb']).changed, ['sb']);
		} finally { bound.close(); }
		assert.deepEqual(f.admin.reownSessions(['sa', 'sb']).changed, ['sa', 'sb']);
		assert.deepEqual(f.admin.disownedSessions(), []);
		assert.throws(() => f.admin.disownSessions('sa' as unknown as string[]), MemoryAdminError);
	} finally { f.close(); }
});

test('erase takes everything out for good: nothing to list, undo or read back, and later work on the store starts anew', () => {
	const f = fixture(['/project-a', '/project-b']);
	try {
		const id = f.admin.list().find((m) => m.content.includes('5432'))!.id, event = f.admin.forget(id).eventId;
		mkdirSync(join(f.stateDir, 'backups'), { recursive: true });
		writeFileSync(join(f.stateDir, 'backups', 'memory-1.sqlite'), 'old');
		const before = Date.now(), done = f.admin.erase();
		assert.ok(Date.parse(done.at) >= before && Date.parse(done.at) <= Date.now());
		assert.deepEqual({ ...done, at: '' }, { at: '', memories: 6, events: 3, sources: 2, scrubbed: true, files: [join(f.stateDir, 'backups', 'memory-1.sqlite')] });
		assert.deepEqual(JSON.parse(JSON.stringify(done)), done);
		assert.deepEqual([f.admin.list({ include: 'all' }), f.admin.search('database port'), f.admin.preferences(), f.admin.profile(), f.admin.dreamRuns(), f.admin.disownedSessions()], [[], [], [], [], [], []]);
		assert.equal(f.admin.get(id), undefined);
		assert.throws(() => f.admin.undo(event), MemoryAdminError);
		assert.deepEqual([f.admin.exportData().memories, f.admin.exportData().events], [[], []]);
		assert.doesNotMatch(readFileSync(join(f.stateDir, 'memory.sqlite')).toString('latin1'), /port is 5432|staging cluster/u);
		assert.ok(existsSync(join(f.stateDir, 'backups', 'memory-1.sqlite')), 'named, and left to the host');
		// A second time there is nothing left to take, and it is a new erase all the same.
		const again = f.admin.erase();
		assert.deepEqual([again.memories, again.events, again.sources], [0, 0, 0]);
		assert.ok(Date.parse(again.at) >= Date.parse(done.at));
	} finally { f.close(); }
});

test('an admin bound to a scope cannot erase the store it shares with others', () => {
	const f = fixture(['/project-a', '/project-b']);
	const bound = openMemoryAdmin({ stateDir: f.stateDir, scope: '/project-a' });
	try {
		assert.throws(() => bound.erase(), MemoryAdminError);
		assert.equal(f.admin.list().length, 6);
	} finally { bound.close(); f.close(); }
});

// What `/memory status` says as text, for a host's page and monitoring: one case per field.
const AGO = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const PRICED = { provider: 'fake', pricing: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } };
const waits = (s: MemoryStore, id: string, days: number, content = SUMMARY) => s.capture({ id, scope: '/p', kind: 'summary', content, createdAt: AGO(days) });
const begin = (s: MemoryStore, id: string) => s.beginEvolution(id, true, 60_000, Date.now(), 'fake/model', PRICED)!;
function withStore(fn: (s: MemoryStore, stateDir: string, status: (policy?: Parameters<typeof openMemoryAdmin>[0]['policy']) => AdminStatus) => void) {
	const dir = mkdtempSync(join(tmpdir(), 'pme-status-')), s = new MemoryStore(dir, { legacyImport: false });
	try {
		fn(s, dir, (policy) => {
			const admin = openMemoryAdmin({ stateDir: dir, policy });
			try { const status = admin.status(); assert.deepEqual(JSON.parse(JSON.stringify(status)), status, 'plain JSON'); return status; } finally { admin.close(); }
		});
	} finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
}
const near = (at: string | null, from: number) => { const t = Date.parse(at!); assert.ok(t >= from && t <= Date.now(), `${at} is of this test`); };

test('status of an empty store', () => withStore((_s, _dir, status) => {
	const from = Date.now(), { at, ...rest } = status();
	near(at, from);
	assert.deepEqual(rest, {
		learning: { blocked: null, waiting: 0, running: 0, failed: 0, paused: 0, oldestWaitingAt: null, lastLearnedAt: null, lastFailure: null },
		calls: { lastHour: 0, perHour: 20, lastDay: 0, usdLastDay: 0, usdPerDay: null },
		dreaming: { lastRunAt: null }, erased: null,
		host: { counts: {}, droppedHeaders: { reserved: [], present: [], tooLong: [] } },
	});
}));

test('status tells sources that wait, are being learned, failed and are paused apart, and the oldest that still comes by itself', () => withStore((s, dir, status) => {
	const from = Date.now();
	const created = (id: string) => String(db.prepare("SELECT json_extract(data,'$.createdAt') AS at FROM sources WHERE id=?").get(id)!.at);
	const db = new Database(join(dir, 'memory.sqlite'));
	try {
		for (const [id, days] of [['paused', 9], ['failed', 7], ['waits', 5], ['waits too', 3], ['learned', 11], ['learning', 12]] as const) waits(s, id, days);
		assert.deepEqual([status().learning.waiting, status().learning.oldestWaitingAt, status().learning.lastLearnedAt], [6, created('learning'), null]);

		s.finishEvolution(begin(s, 'learned'), [], 'fake/model');
		near(status().learning.lastLearnedAt, from);
		s.failEvolution(begin(s, 'paused'), 'safety', Date.now() - 1000); // not tried again by itself
		s.failEvolution(begin(s, 'failed'), 'timeout');
		begin(s, 'learning');
		let { learning } = status();
		assert.deepEqual([learning.waiting, learning.running, learning.failed, learning.paused], [2, 1, 1, 1]);
		assert.equal(learning.oldestWaitingAt, created('failed'), 'not the paused one, the one being learned or the learned one, though older');
		assert.equal(learning.lastFailure?.code, 'timeout'); near(learning.lastFailure!.at, from);

		// Its process ended in the middle: nobody learns from it, and the next Pi takes it up by itself.
		db.prepare("UPDATE sources SET lease=1 WHERE id='learning'").run();
		({ learning } = status());
		assert.deepEqual([learning.waiting, learning.running, learning.failed, learning.paused, learning.oldestWaitingAt], [2, 0, 2, 1, created('learning')]);
		s.finishEvolution(begin(s, 'learning'), [], 'fake/model');

		// The failure of one that was learned from after all is over; that of a paused one stands.
		s.finishEvolution(begin(s, 'failed'), [], 'fake/model');
		({ learning } = status());
		assert.deepEqual([learning.failed, learning.oldestWaitingAt, learning.lastFailure?.code], [0, created('waits'), 'safety']);
		// Broken off by a shutdown: it waits again.
		s.failEvolution(begin(s, 'waits'), 'cancelled');
		assert.deepEqual([status().learning.waiting, status().learning.oldestWaitingAt], [2, created('waits')]);
	} finally { db.close(); }
}));

test('status gives the failure that came last, not the one of the source that was written last', () => withStore((s, _dir, status) => {
	const now = Date.now();
	waits(s, 'first', 2); waits(s, 'second', 1);
	s.failEvolution(begin(s, 'second'), 'timeout', now - 1000);
	s.failEvolution(begin(s, 'first'), 'rate_limit', now);
	assert.deepEqual(status().learning.lastFailure, { at: new Date(now).toISOString(), code: 'rate_limit' });
}));

test('status counts paused sources and gives the ceilings by the policy given, and calls and cost by every process', () => withStore((s, dir, status) => {
	const from = Date.now();
	waits(s, 'a', 2); waits(s, 'b', 1);
	s.failEvolution(begin(s, 'a'), 'timeout');
	const learning = begin(s, 'b');
	const db = new Database(join(dir, 'memory.sqlite'));
	try {
		db.prepare("UPDATE model_calls SET at=?,charged_usd=0.25,reserved_usd=0.5 WHERE source_id='a'").run(from - 2 * 3_600_000);
		db.prepare("UPDATE model_calls SET charged_usd=NULL,reserved_usd=0.5 WHERE source_id='b'").run();
	} finally { db.close(); }
	assert.deepEqual(status().calls, { lastHour: 1, perHour: 20, lastDay: 2, usdLastDay: 0.75, usdPerDay: null }, 'what was charged, else what was estimated');
	assert.equal(status().learning.paused, 0);
	const strict = status({ routing: { callsPerHour: 7, dailyEstimatedUsd: 2, sourceCalls: 1 } });
	assert.deepEqual([strict.calls.perHour, strict.calls.usdPerDay, strict.learning.paused, strict.learning.failed], [7, 2, 1, 0], 'one call is all a source gets under this policy');
	assert.equal(strict.learning.oldestWaitingAt, null, 'nothing more comes by itself');
	// Broken off, it takes none of its source's calls: it waits under either policy, and the hour still counts it.
	s.failEvolution(learning, 'cancelled');
	assert.deepEqual([status().learning.waiting, status({ routing: { sourceCalls: 1 } }).learning.paused, status().calls.lastHour], [1, 1, 1]);
}));

test('status says when dreaming last ran, when the memory was erased and that an import of old ledgers holds up learning', () => withStore((s, dir, status) => {
	const from = Date.now();
	s.startDreamRun('0a1b2c3d', {}); s.finishDreamRun('0a1b2c3d', { events: 0 }, new Date().toISOString(), 0, 0);
	near(status().dreaming.lastRunAt, from);
	waits(s, 'a', 1); s.finishEvolution(begin(s, 'a'), [], 'fake/model');
	const learned = status().learning.lastLearnedAt;
	s.addHostCounts({ counts: { filterFailed: { n: 1, last: 1 } }, dropped: { reserved: ['cookie'], present: [], tooLong: [] } });

	const db = new Database(join(dir, 'memory.sqlite'));
	try {
		const last = "FROM events ORDER BY rowid DESC LIMIT 1";
		db.exec(`INSERT INTO events(id,scope,data) SELECT 'dreamt',scope,json_set(data,'$.id','dreamt','$.reason','Dream 0a1b2c3d merge','$.at','2100-01-01T00:00:00.000Z') ${last}`);
		assert.equal(status().learning.lastLearnedAt, learned, 'what a dream wrote is not learning');
		for (const [state, blocked] of [['failed', 'legacy_import'], ['pending', 'legacy_import'], ['completed', null], ['unknown', null], ['not_found', null]] as const) {
			db.prepare("UPDATE metadata SET value=? WHERE key='legacy_import'").run(JSON.stringify({ state }));
			assert.equal(status().learning.blocked, blocked, state);
		}
	} finally { db.close(); }

	const { at } = s.erase(), after = status();
	assert.deepEqual(after.erased, { at, scrubbed: true });
	assert.deepEqual([after.dreaming.lastRunAt, after.learning.lastLearnedAt, after.calls.lastDay], [null, null, 1], 'what calls cost stays');
	assert.deepEqual(after.host, { counts: {}, droppedHeaders: { reserved: [], present: [], tooLong: [] } }, 'counted from nothing again');
}));

test('status adds up what each process counted about the host\'s callbacks, and survives what it cannot read', () => withStore((s, dir, status) => {
	const other = new MemoryStore(dir, { legacyImport: false });
	try {
		const none = { reserved: [], present: [], tooLong: [] };
		s.addHostCounts({ counts: { onDigestTimeout: { n: 2, last: 5000 }, filterPromise: { n: 1, last: 1000 } }, dropped: { ...none, reserved: ['cookie'], tooLong: ['x-a'] } });
		other.addHostCounts({ counts: { onDigestTimeout: { n: 3, last: 4000 } }, dropped: { ...none, reserved: ['cookie', 'host'], present: ['x-b'] } });
		assert.deepEqual(status().host, { counts: { onDigestTimeout: { n: 5, last: new Date(5000).toISOString() }, filterPromise: { n: 1, last: new Date(1000).toISOString() } },
			droppedHeaders: { reserved: ['cookie', 'host'], present: ['x-b'], tooLong: ['x-a'] } });
		// A host that makes a name up for every request does not fill the store.
		for (let i = 0; i < 3; i++) s.addHostCounts({ counts: {}, dropped: { ...none, tooLong: Array.from({ length: 40 }, (_, j) => `x-${i}-${j}-${'y'.repeat(200)}`) } });
		const { tooLong } = status().host.droppedHeaders;
		assert.deepEqual([tooLong.length, Math.max(...tooLong.map((name) => name.length))], [50, 100]);
	} finally { other.close(); }
	const db = new Database(join(dir, 'memory.sqlite'));
	try {
		for (const value of ['not JSON', 'null', '[]', '{"counts":7,"dropped":"x"}', '{"counts":{"onDigestTimeout":{"n":-1,"last":1},"a b":{"n":1,"last":1},"x":{"n":1,"last":1e99},"y":null},"dropped":{"reserved":[7]}}']) {
			db.prepare("UPDATE metadata SET value=? WHERE key='host_counts'").run(value);
			assert.deepEqual(status().host, { counts: {}, droppedHeaders: { reserved: [], present: [], tooLong: [] } }, value);
		}
	} finally { db.close(); }
	s.addHostCounts({ counts: { learnFromFailed: { n: 1, last: 1000 } }, dropped: { reserved: [], present: [], tooLong: [] } });
	assert.equal(status().host.counts.learnFromFailed?.n, 1, 'and is counted on from there');
}));

test('status holds no text, id or model name of what is in the store', () => withStore((s, dir, status) => {
	const WORD = 'zanzibar';
	for (const n of [1, 2, 3]) waits(s, `compact:${WORD}:${n}`, 1, `## Critical Context\n- The ${WORD} port of machine ${n} is 543${n}.`);
	const run = (id: string) => s.beginEvolution(id, true, 60_000, Date.now(), `${WORD}/model`, { ...PRICED, provider: WORD })!;
	s.finishEvolution(run(`compact:${WORD}:1`), [], `${WORD}/model`);
	s.act(s.readMemories().find((m) => m.content.includes('5431'))!.id, 'correct', `The ${WORD} port of machine 1 is 6431.`);
	s.failEvolution(run(`compact:${WORD}:2`), 'provider', Date.now(), { model: `${WORD}/model` });
	run(`compact:${WORD}:3`);
	s.startDreamRun('0a1b2c3d', {}); s.finishDreamRun('0a1b2c3d', { note: WORD }, new Date().toISOString(), 0, 0);
	assert.ok(s.readMemories().length === 3 && s.readMemories().every((m) => m.content.includes(WORD)), 'fixture');
	const said = status();
	assert.deepEqual([said.learning.failed, said.learning.running, said.calls.lastDay], [1, 1, 3], 'fixture: every part has something to say');
	assert.ok(said.learning.lastLearnedAt && said.learning.lastFailure && said.dreaming.lastRunAt, 'fixture');
	assert.doesNotMatch(JSON.stringify(said), new RegExp(WORD, 'iu'));
	const db = new Database(join(dir, 'memory.sqlite'));
	try { db.prepare("UPDATE sources SET last_error=? WHERE last_error!=''").run(WORD); } finally { db.close(); }
	assert.equal(status().learning.lastFailure, null, 'only a code it knows is given');
}));

test('an admin bound to a scope cannot read the status of the store it shares with others', () => {
	const f = fixture(['/project-a', '/project-b']);
	const bound = openMemoryAdmin({ stateDir: f.stateDir, scope: '/project-a' });
	try { assert.throws(() => bound.status(), MemoryAdminError); } finally { bound.close(); f.close(); }
});
