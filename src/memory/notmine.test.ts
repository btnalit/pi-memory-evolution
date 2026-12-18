import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { MemoryStore, type DurableMemory } from './memory-store.ts';
import { DEFAULT_DREAM_POLICY } from './dream-policy.ts';
import { runDream } from './dream.ts';
import { isProtected, planHygiene, selectGroups } from './dream-select.ts';
import { provenanceOf } from './provenance.ts';
import type { CompleteMemory } from '../adapter/pi-api.ts';

// `/memory notmine`: the person says records filed as their words are not theirs (a brief another
// program typed into their session). They then rest on a summary and dreaming leaves them alone.
// Nothing is deleted, and one undo puts them back.
const host = { model: { provider: 'fake', id: 'model' } } as unknown as ExtensionContext;
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
function using(fn: (s: MemoryStore) => Promise<void> | void) {
	return async () => {
		const dir = mkdtempSync(join(tmpdir(), 'pme-notmine-'));
		const s = new MemoryStore(dir);
		try { await fn(s); } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
	};
}
/** A user turn in `session`, `days` ago, that learning filed as one preference in the person's words. */
function stated(s: MemoryStore, session: string, days: number, content: string, scope = '/p'): DurableMemory {
	const id = `user:${session}:${days}`;
	s.capture({ id, scope, kind: 'user', content: `${content} (said in ${session})`, createdAt: ago(days) });
	s.finishEvolution(s.beginEvolution(id)!, [{ kind: 'preference', content }], 'model');
	return s.readMemories().find((m) => m.content === content && m.status !== 'forgotten')!;
}
const byId = (s: MemoryStore, id: string) => s.readMemories().find((m) => m.id === id)!;
/** A model that proposes nothing: only the free hygiene rules act. */
const quiet: CompleteMemory = async () => ({ model: 'fake/model', text: JSON.stringify({ operations: [] }) });
const dream = (s: MemoryStore) => runDream(s, host, AbortSignal.timeout(5000), { policy: DEFAULT_DREAM_POLICY, manual: true, complete: quiet });

test('a record filed as the person\'s words becomes inferred, keeps its age, and one undo puts it back', using((s) => {
	const before = stated(s, 'sA', 40, 'Always answer in Chinese.');
	assert.equal(before.evidence?.basis, 'user_statement');
	assert.equal(provenanceOf(before), 'stated');
	assert.ok(isProtected(before), 'fixture: dreaming never touches the person\'s own words');
	const { events, changed, skipped } = s.notMine([before.id]);
	assert.equal(changed, 1); assert.deepEqual(skipped, []); assert.equal(events.length, 1);
	const after = byId(s, before.id);
	assert.equal(after.evidence?.basis, 'summary');
	assert.equal(after.evidence?.method, before.evidence?.method);
	assert.equal(after.evidence?.sourceId, before.evidence?.sourceId, 'what it was read from is unchanged');
	assert.ok(after.notMine && Number.isFinite(Date.parse(after.notMine)));
	assert.equal(after.content, before.content); assert.equal(after.status, before.status);
	assert.equal(after.updatedAt, before.updatedAt, 'an old record is not made fresh again');
	assert.equal(after.revision, before.revision + 1);
	assert.equal(provenanceOf(after), 'inferred');
	assert.equal(isProtected(after), false);
	assert.equal(s.history()[0]!.reason, 'Not mine');
	s.undo(events[0]!);
	const back = byId(s, before.id);
	assert.equal(back.evidence?.basis, 'user_statement');
	assert.equal(back.notMine, undefined);
	assert.equal(back.updatedAt, before.updatedAt);
}));

test('only live records filed as the person\'s words change; the rest are skipped with the reason, one event a scope', using((s) => {
	const a = stated(s, 'sA', 30, 'Prefer tabs over spaces.');
	const b = stated(s, 'sB', 20, 'Keep commit messages short.', '/q');
	const gone = stated(s, 'sC', 10, 'Use the staging bucket.');
	s.act(gone.id, 'forget');
	s.capture({ id: 'compact:sD:1', scope: '/p', kind: 'summary', content: '## Constraints & Preferences\n- Always run the linter before committing.', createdAt: ago(5) });
	const inferred = s.readMemories().find((m) => m.content.includes('linter'))!;
	assert.equal(inferred.evidence?.basis, 'summary', 'fixture');
	const { events, changed, skipped } = s.notMine([a.id, b.id, gone.id, inferred.id, 'nope', a.id]);
	assert.equal(changed, 2, 'a repeated id counts once');
	assert.equal(events.length, 2, 'one event for each scope, each undoable on its own');
	assert.deepEqual(skipped.map(([id]) => id), [gone.id, inferred.id, 'nope']);
	assert.match(skipped[0]![1], /forgotten/); assert.match(skipped[1]![1], /summary/); assert.match(skipped[2]![1], /unknown/);
	assert.equal(byId(s, inferred.id).revision, inferred.revision, 'a skipped record is untouched');
	const again = s.notMine([a.id]);
	assert.equal(again.changed, 0, 'a second time changes nothing');
	assert.match(again.skipped[0]![1], /summary/);
}));

test('the person correcting a disowned record makes it theirs again', using((s) => {
	const m = stated(s, 'sA', 15, 'Deploy only on Tuesdays.');
	s.notMine([m.id]);
	s.act(m.id, 'correct', 'Deploy only on Tuesdays and Thursdays.');
	const corrected = byId(s, m.id);
	assert.equal(corrected.evidence?.basis, 'manual_correction');
	assert.equal(corrected.notMine, undefined);
}));

test('the person saying it again themselves makes it theirs again; a summary saying it again does not', using((s) => {
	const m = stated(s, 'sA', 30, 'Write tests in TypeScript.');
	s.notMine([m.id]);
	s.capture({ id: 'compact:sB:1', scope: '/p', kind: 'summary', content: '## Constraints & Preferences\n- Write tests in TypeScript.', createdAt: ago(20) });
	assert.ok(byId(s, m.id).notMine, 'a summary repeating it is not the person');
	s.capture({ id: 'user:sC:1', scope: '/p', kind: 'user', content: 'Again: tests are written in TypeScript.', createdAt: ago(10) });
	s.finishEvolution(s.beginEvolution('user:sC:1')!, [{ kind: 'preference', content: 'Write tests in TypeScript.', replaces: m.id }], 'model');
	const theirs = byId(s, m.id);
	assert.equal(theirs.evidence?.basis, 'user_statement');
	assert.equal(theirs.notMine, undefined);
}));

test('dreaming neither retires a disowned record into another nor another into it', using(async (s) => {
	const brief = stated(s, 'sA', 30, 'Run the full check before a pull request.');
	s.capture({ id: 'compact:sB:1', scope: '/p', kind: 'summary', content: '## Constraints & Preferences\n- run the full check before a pull request', createdAt: ago(20) });
	s.capture({ id: 'compact:sC:1', scope: '/p', kind: 'summary', content: '## Constraints & Preferences\n- Run the full check before a pull request, then push the branch and open it as a draft.', createdAt: ago(10) });
	const twin = s.readMemories().find((m) => m.content === 'run the full check before a pull request')!;
	// A week on, so nothing is too recent for dreaming to touch.
	const later = Date.now() + 7 * 86_400_000;
	const ctx0 = s.dreamContext(later);
	assert.ok(planHygiene(s.readMemories(), ctx0).some((p) => p.retire.some((r) => r.id === twin.id && r.by === brief.id)), 'fixture: the twin goes into the person\'s own words');
	s.notMine([brief.id]);
	const ctx = s.dreamContext(later);
	const touches = (id: string) => planHygiene(s.readMemories(), ctx).some((p) => p.retire.some((r) => r.id === id || r.by === id));
	assert.equal(touches(brief.id), false);
	assert.equal(selectGroups(s.readMemories(), ctx, 50).groups.some((g) => g.ids.includes(brief.id)), false);
	await dream(s);
	assert.equal(byId(s, brief.id).status, 'provisional');
	assert.equal(byId(s, brief.id).supersededBy, undefined);
	assert.notEqual(byId(s, twin.id).supersededBy, brief.id, 'its twin went nowhere into it');
}));

test('a stamp an older release kept through its own correction neither stops the store nor keeps the record out of dreaming', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-notmine-old-'));
	try {
		let s = new MemoryStore(dir);
		const brief = stated(s, 'sA', 30, 'Run the full check before a pull request.');
		s.capture({ id: 'compact:sB:1', scope: '/p', kind: 'summary', content: '## Constraints & Preferences\n- run the full check before a pull request', createdAt: ago(20) });
		const twin = s.readMemories().find((m) => m.content === 'run the full check before a pull request')!;
		s.notMine([brief.id]);
		s.close();
		// An older release ignores the stamp: the person corrects the record there and the stamp stays.
		const db = new DatabaseSync(join(dir, 'memory.sqlite'));
		db.prepare("UPDATE memories SET data=json_set(data,'$.evidence.basis','manual_correction','$.evidence.method','manual') WHERE id=?").run(brief.id);
		db.close();
		s = new MemoryStore(dir);
		try {
			const back = byId(s, brief.id);
			assert.equal(back.evidence?.basis, 'manual_correction');
			assert.ok(back.notMine, 'the stale stamp is still stored');
			const ctx = s.dreamContext(Date.now() + 7 * 86_400_000);
			assert.ok(planHygiene(s.readMemories(), ctx).some((p) => p.retire.some((r) => r.id === twin.id && r.by === brief.id)), 'theirs again: the twin goes into it');
		} finally { s.close(); }
	} finally { rmSync(dir, { recursive: true, force: true }); }
});
