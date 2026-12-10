import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MemoryAdminError, openMemoryAdmin, provenanceOf } from './admin.ts';
import { MemoryStore } from './memory/memory-store.ts';

// A host's own UI manages a user's memory through plain JSON (docs/embedding.md). Every change goes
// through the same store operations as /memory, so it lands in history and can be undone.
const SUMMARY = '## Critical Context\n- The database port is 5432.\n- Deploys go to the staging cluster first.\n- The weekly report is due on Fridays.';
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
		for (const call of [() => a.forget(other.id), () => a.pin(other.id), () => a.correct(other.id, 'The database port is 6432 now.'),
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
