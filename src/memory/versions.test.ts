import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { MemoryStore, type DurableMemory } from './memory-store.ts';
import { evolve } from './evolution.ts';
import { openWork, statusTag } from './versions.ts';

const host = { model: { provider: 'fake', id: 'model' } } as unknown as ExtensionContext;
const at = (minutes: number) => new Date(Date.UTC(2026, 11, 1, 9, minutes)).toISOString();
function using(fn: (s: MemoryStore) => void | Promise<void>) {
	return async () => {
		const dir = mkdtempSync(join(tmpdir(), 'pme-versions-'));
		const s = new MemoryStore(dir);
		try { await fn(s); } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
	};
}
const summary = (s: MemoryStore, id: string, minutes: number, content: string, ancestors?: string[]) =>
	s.capture({ id, scope: '/p', kind: 'summary', content, createdAt: at(minutes) }, ancestors ? { ancestors } : {});
const find = (s: MemoryStore, text: string): DurableMemory => {
	const found = s.readMemories().filter((m) => m.content.includes(text));
	assert.equal(found.length, 1, `exactly one record holds "${text}": ${found.map((m) => m.content).join(' | ')}`);
	return found[0]!;
};
const A = 'compact:s1:a', B = 'compact:s1:b', C = 'compact:s1:c';
const FIRST = `## Progress
### Done
- Atlas schema migrated to v3
- Atlas CLI renamed to atlas-ctl
### In Progress
- Atlas push to origin waiting on CI
- Borealis deploy script drafted
### Blocked
- Gamma release blocked on the signing key
### Early progress
- Explored Cirrus logging options
## Critical Context
- Atlas stores data in /srv/atlas.db`;
const SECOND = `## Progress
### Done
- Atlas schema migrated to v3
- Atlas push to origin completed after CI
### In Progress
- Cirrus alerts wiring`;

test('status tags: open work is recognised, undecided headings are not', () => {
	assert.equal(statusTag('[In Progress] x'), 'in progress');
	for (const open of ['[In Progress] x', '[in_progress] x', '[Pending] x', '[Blocked] x', '[Next Steps] x', '[进行中] x']) assert.ok(openWork(open), open);
	for (const other of ['[Done] x', '[Early progress] x', '[Progress so far] x', 'no tag at all']) assert.ok(!openWork(other), other);
});

test('a later summary of the session supersedes its earlier version\'s state drafts, and only those', using((s) => {
	summary(s, A, 0, FIRST);
	const shipped = find(s, 'schema migrated');
	assert.equal(shipped.sourceEntryId, A);
	summary(s, B, 30, SECOND, [A]);

	// Restated word for word: carried forward to the current version, still active.
	const carried = find(s, 'schema migrated');
	assert.equal(carried.id, shipped.id);
	assert.equal(carried.status, 'provisional');
	assert.equal(carried.sourceEntryId, B);
	assert.equal(carried.evidence?.sourceId, B);
	assert.equal(carried.revision, shipped.revision + 1);
	// Restated with a new status: retired, pointing at the record that now holds its subject.
	const waiting = find(s, 'waiting on CI'), completed = find(s, 'completed after CI');
	assert.equal(waiting.status, 'forgotten');
	assert.equal(waiting.supersededBy, completed.id);
	// Open work the current version no longer lists: retired, with nothing to point at.
	for (const text of ['Borealis deploy', 'signing key']) {
		assert.equal(find(s, text).status, 'forgotten', text);
		assert.equal(find(s, text).supersededBy, undefined, text);
	}
	// History and undecided headings stay for dreaming; other kinds are never versioned here.
	for (const text of ['atlas-ctl', 'Cirrus logging', '/srv/atlas.db']) assert.equal(find(s, text).status, 'provisional', text);
	assert.match(s.history()[0]!.reason, /^Capture compact:s1:b; earlier versions superseded=3; carried forward=1$/u);
}));

test('one undo of the capture restores the earlier version exactly', using((s) => {
	summary(s, A, 0, FIRST);
	const before = new Map(s.readMemories().map((m) => [m.id, m]));
	summary(s, B, 30, SECOND, [A]);
	s.undo(s.history()[0]!.id);
	for (const [id, old] of before) {
		const now = s.readMemories().find((m) => m.id === id)!;
		assert.equal(now.status, old.status, old.content);
		assert.equal(now.sourceEntryId, old.sourceEntryId, old.content);
		assert.equal(now.supersededBy, undefined, old.content);
	}
	assert.equal(find(s, 'completed after CI').status, 'forgotten', 'the later version\'s own drafts go with the undo');
}));

test('a sibling branch, a missing branch and non-draft records are never versioned', using(async (s) => {
	summary(s, A, 0, FIRST);
	// A model reply to the first summary writes its own open state: not a heuristic draft.
	await evolve(s, A, host, AbortSignal.timeout(1000), async () => ({ model: 'fake/model',
		text: JSON.stringify({ memories: [{ kind: 'project_state', content: '[in progress] Delta rollout is halfway done.' }] }) }));
	const pinned = find(s, 'Borealis deploy');
	s.act(pinned.id, 'pin');
	// Another branch of the same session: its summary does not descend from A.
	summary(s, 'compact:s1:sibling', 20, SECOND, ['compact:s1:root']);
	// A host that cannot show the branch.
	summary(s, 'compact:s1:nobranch', 25, SECOND);
	for (const text of ['waiting on CI', 'signing key', 'Delta rollout']) assert.equal(find(s, text).status, 'provisional', text);
	summary(s, B, 30, SECOND, [A]);
	assert.equal(find(s, 'Delta rollout').status, 'provisional', 'model-written state is never versioned');
	assert.equal(find(s, 'Borealis deploy').status, 'provisional', 'a pinned draft is never versioned');
	assert.equal(find(s, 'signing key').status, 'forgotten');
}));

test('a dropped open item a later version restates again is revived, unless the user forgot it', using((s) => {
	summary(s, A, 0, FIRST);
	s.act(find(s, 'signing key').id, 'forget');
	summary(s, B, 30, SECOND, [A]);
	assert.equal(find(s, 'Borealis deploy').status, 'forgotten');
	summary(s, C, 60, `## Progress\n### In Progress\n- Borealis deploy script drafted\n### Blocked\n- Gamma release blocked on the signing key`, [A, B]);
	const revived = find(s, 'Borealis deploy');
	assert.equal(revived.status, 'provisional');
	assert.equal(revived.sourceEntryId, C);
	assert.equal(find(s, 'signing key').status, 'forgotten', 'what the user forgot stays forgotten');
}));

test('a progress update nominated for a retired state follows it to its successor', using(async (s) => {
	summary(s, A, 0, FIRST);
	const target = find(s, 'waiting on CI'), gone = find(s, 'Borealis deploy');
	summary(s, B, 5, SECOND, [A]);
	// Nominated from a snapshot taken before the later summary landed. (A successor newer than the
	// progress source would stay out of reach, as any newer record does: older evidence never replaces it.)
	s.capture({ id: 'progress:s1:1', scope: '/p', kind: 'progress', targets: [target.id, gone.id], content: '{"observations":[]}', createdAt: at(10) });
	const successor = find(s, 'completed after CI');
	let shown: string[] = [];
	await evolve(s, 'progress:s1:1', host, AbortSignal.timeout(1000), async (_ctx, _system, input) => {
		shown = JSON.parse(input).existing.map((m: { id: string }) => m.id);
		return { model: 'fake/model', text: JSON.stringify({ memories: [{ kind: 'project_state', content: '[done] Atlas push to origin completed; CI green.', replaces: successor.id }] }) };
	});
	assert.deepEqual(shown, [successor.id], 'the successor is shown; a target retired with no successor is dropped');
	const replaced = s.readMemories().find((m) => m.id === successor.id)!;
	assert.equal(replaced.status, 'forgotten');
	// A learning replacement records its successor too.
	assert.equal(replaced.supersededBy, find(s, 'CI green').id);
}));

// Found replaying a real store: local extraction keeps 16 drafts, so an open item listed 17th in the new
// version has no draft of its own and looked dropped. The whole summary decides what it still lists.
test('an item the new version still lists past the extraction cap is never retired', using((s) => {
	const done = Array.from({ length: 16 }, (_, i) => `- Finished step ${i + 1} of the Atlas rollout`).join('\n');
	summary(s, A, 0, `## Progress\n### In Progress\n- Correlate every Atlas defect with exact line numbers\n- Borealis deploy script drafted`);
	summary(s, B, 30, `## Progress\n### Done\n${done}\n### In Progress\n- Correlate every Atlas defect with exact line numbers\n- Borealis deploy script drafted for staging`, [A]);
	const listed = find(s, 'Correlate every Atlas defect');
	assert.equal(listed.status, 'provisional', 'restated word for word past the cap: carried forward');
	assert.equal(listed.sourceEntryId, B);
	assert.equal(find(s, 'Borealis deploy script drafted').status, 'provisional', 'restated with changes past the cap: kept, nothing to point at');
}));

