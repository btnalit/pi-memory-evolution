import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { MemoryStore, type DurableMemory, type Source } from './memory-store.ts';
import type { Claim } from './extractor.ts';
import { evolve } from './evolution.ts';

// F45 (issue 177), what learning does: a record the person types again goes by that message from then on, whether the
// reply names the record or gives it back as a new one. What comes of it in the profile is in stated.test.ts.
const RULE = 'Run the linter before every commit', TYPED = 'From now on, run the linter before every commit.';
const at = (minute: number) => new Date(Date.parse('2026-05-01T10:00:00.000Z') + minute * 60_000).toISOString();
const using = (fn: (s: MemoryStore) => void | Promise<void>) => async () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-again-')), s = new MemoryStore(dir);
	try { await fn(s); } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
};
const source = (id: string, minute: number, more: Partial<Source> = {}): Source =>
	({ id, scope: '/p', kind: id.startsWith('user:') ? 'user' : 'summary', content: id.startsWith('user:') ? TYPED : `## Notes\n${TYPED}`, createdAt: at(minute), ...more });
/** Learns from a source; `claims` may name a record by its text. Returns the event. */
function learn(s: MemoryStore, from: Source, claims: (Claim & { names?: string })[]): string {
	s.capture(from);
	const run = s.beginEvolution(from.id)!;
	return s.finishEvolution(run, claims.map(({ names, ...claim }) => ({ ...claim, ...(names ? { replaces: run.candidates.find((m) => m.content === names)!.id } : {}) })), 'model');
}
const find = (s: MemoryStore, content = RULE): DurableMemory => s.readMemories().find((m) => m.content === content)!;
const preference = { kind: 'preference', content: RULE } as const, decision = { kind: 'decision', content: RULE } as const;

test('a record the person types again goes by that message, named in the reply or not, and keeps its kind; a summary, a program and a session that is not theirs leave it as it was', async () => {
	const cases: [string, Source, (s: MemoryStore) => void, boolean][] = [
		['typed', source('user:b:1', 9), () => {}, true],
		['a summary', source('compact:b:1', 9), () => {}, false],
		['a program', source('user:b:1', 9, { automated: true }), () => {}, false],
		['a session that is not theirs', source('user:b:1', 9), (s) => { s.capture(source('user:b:0', 8)); s.disownSessions(['b']); }, false],
	];
	for (const [what, from, before, moves] of cases) for (const claim of [preference, decision, { ...preference, names: RULE }, { ...decision, names: RULE }]) await using((s) => {
		learn(s, source('user:a:1', 1), [preference]);
		before(s);
		const was = find(s), where = `${what}, ${claim.kind}${'names' in claim ? ', named' : ''}`;
		assert.equal(was.evidence!.basis, 'user_statement');
		// Under another kind a claim that names the record is dropped, and with nothing else in the reply that fails it.
		if (!moves && 'names' in claim && claim.kind === 'decision') { assert.throws(() => learn(s, from, [claim]), /invalid_output/, where); return; }
		const event = learn(s, from, [claim]), now = find(s);
		assert.equal(s.readMemories().length, 1, where);
		assert.deepEqual([now.sourceEntryId, now.evidence!.sourceId, now.evidence!.at, now.kind, now.createdAt],
			moves ? [from.id, from.id, from.createdAt, 'preference', was.createdAt] : [was.sourceEntryId, was.sourceEntryId, was.createdAt, 'preference', was.createdAt], where);
		// Said or only repeated, it still holds.
		assert.equal(now.reinforcedAt ?? now.updatedAt, from.createdAt, where);
		if (!moves) return;
		s.undo(event);
		assert.equal(find(s).evidence!.sourceId, 'user:a:1', `${where}, undone`);
	})();
});

test('only a record the reply gives back word for word is said again: not one another claim of it replaces, not a pinned one; of whatever kind it is, it keeps it', async () => {
	const tabs = 'Indent the code with tabs';
	const newer = { kind: 'preference', content: 'Run the linter and the tests before every commit', names: RULE } as const;
	for (const claims of [[preference, newer], [newer, preference]]) await using((s) => {
		learn(s, source('user:a:1', 1), [preference]);
		learn(s, source('user:b:1', 9), claims);
		assert.deepEqual([find(s).status, find(s).sourceEntryId], ['forgotten', 'user:a:1'], 'replaced in the same reply');
	})();
	await using((s) => {
		learn(s, source('user:a:1', 1), [{ kind: 'fact', content: RULE }]);
		learn(s, source('user:b:1', 9), [preference]);
		assert.deepEqual([find(s).kind, find(s).sourceEntryId, s.readMemories().length], ['fact', 'user:b:1', 1]);
	})();
	await using((s) => {
		learn(s, source('user:a:1', 1), [preference]);
		learn(s, source('user:b:1', 9), [{ kind: 'fact', content: RULE }]);
		assert.deepEqual([find(s).kind, find(s).sourceEntryId], ['preference', 'user:b:1']);
	})();
	await using((s) => {
		learn(s, source('user:a:1', 1), [preference, { kind: 'preference', content: tabs }]);
		s.act(find(s).id, 'pin');
		const was = find(s);
		learn(s, source('user:b:1', 9, { content: `${TYPED} And indent the code with tabs.` }), [preference, { kind: 'preference', content: tabs }]);
		assert.deepEqual(find(s), was, 'pinned');
		assert.equal(find(s, tabs).sourceEntryId, 'user:b:1');
	})();
});

test('a line of a summary has its kind from a heading: typed by the person word for word, it is filed under the kind the reply gives', async () => {
	const draft = (s: MemoryStore) => learn(s, source('compact:a:1', 1, { content: `## Critical Context\n- ${RULE}` }), []);
	const stands = (s: MemoryStore) => s.readMemories().filter((m) => m.status !== 'forgotten').map((m) => [m.kind, m.sourceEntryId, m.evidence!.basis]);
	for (const claim of [preference, { ...preference, names: RULE }, { kind: 'fact', content: RULE } as const]) await using((s) => {
		draft(s);
		const event = learn(s, source('user:b:1', 9), [claim]);
		assert.deepEqual(stands(s), [[claim.kind, 'user:b:1', 'user_statement']], JSON.stringify(claim));
		s.undo(event);
		assert.deepEqual(stands(s), [['fact', 'compact:a:1', 'summary']]);
	})();
	// In other words it is no such thing: a change keeps the kind of the record, a draft's too, or it is not taken (salvage.test.ts).
	const other = 'Run the linter and the tests before every commit';
	for (const file of [draft, (s: MemoryStore) => learn(s, source('compact:a:1', 1), [{ kind: 'fact', content: RULE }])]) await using((s) => {
		file(s);
		assert.throws(() => learn(s, source('user:b:1', 9), [{ kind: 'preference', content: other, names: RULE }]), /invalid_output/u);
	})();
	// A program's message is no statement of theirs.
	await using((s) => {
		draft(s);
		assert.throws(() => learn(s, source('user:b:1', 9, { automated: true }), [{ ...preference, names: RULE }]), /invalid_output/u);
	})();
	// Not where the same reply has something else in its place.
	await using((s) => {
		draft(s);
		learn(s, source('user:b:1', 9), [preference, { kind: 'fact', content: other, names: RULE }]);
		assert.ok(s.readMemories().some((m) => m.status !== 'forgotten' && m.content === other));
	})();
	// However late it is learned: what they typed holds against what only a summary has.
	await using((s) => {
		learn(s, source('compact:a:1', 30, { content: `## Critical Context\n- ${RULE}` }), []);
		learn(s, source('user:b:1', 9), [preference]);
		assert.deepEqual(stands(s), [['preference', 'user:b:1', 'user_statement']]);
	})();
});

test('the new words are on record already, under another kind: the old record gives way to that one', async () => {
	const other = 'Run the linter and the tests before every commit';
	for (const from of [source('user:c:1', 20), source('compact:c:1', 20)]) await using((s) => {
		const typed = from.kind === 'user';
		learn(s, source('compact:a:1', 1), [preference]);
		learn(s, source('compact:b:1', 5, { content: `## Notes\n${other}` }), [{ kind: 'fact', content: other }]);
		learn(s, { ...from, content: typed ? `From now on, ${other}` : `## Notes\n${other}` }, [{ kind: 'preference', content: other, names: RULE }]);
		assert.deepEqual(s.readMemories().filter((m) => m.status !== 'forgotten').map((m) => [m.kind, m.content, m.sourceEntryId]), [['fact', other, from.id]], from.kind);
		assert.equal(find(s).supersededBy, find(s, other).id);
	})();
	// Unless the same reply has something else in the place of that one: then there is nothing to give way to.
	await using((s) => {
		learn(s, source('compact:a:1', 1), [preference]);
		learn(s, source('compact:b:1', 5, { content: `## Notes\n${other}` }), [{ kind: 'fact', content: other }]);
		learn(s, source('compact:c:1', 20, { content: `## Notes\n${other}, and the build` }), [{ kind: 'preference', content: other, names: RULE }, { kind: 'fact', content: `${other}, and the build`, names: other }]);
		assert.deepEqual(s.readMemories().filter((m) => m.status !== 'forgotten').map((m) => m.content).sort(), [RULE, `${other}, and the build`].sort());
	})();
});

test('what an earlier claim of the same reply gave the record stays with it', using((s) => {
	learn(s, source('user:a:1', 1), [preference]);
	learn(s, source('user:b:1', 9), [{ ...preference, searchTerms: ['linter', '提交前检查'] }, decision]);
	assert.deepEqual([find(s).searchTerms, find(s).sourceEntryId], [['linter', '提交前检查'], 'user:b:1']);
}));

test('the model is told to give a record back only for what the person typed beside records it is shown; every other request is as it was', using(async (s) => {
	const host = { model: { provider: 'fake', id: 'model' } } as unknown as ExtensionContext, sent = new Map<string, { system: string; input: string }>();
	const ask = async (from: Source) => {
		s.capture(from);
		assert.equal(await evolve(s, from.id, host, AbortSignal.timeout(1000), async (_ctx, system, input) => { sent.set(from.id, { system, input }); return { model: 'fake/model', text: '{"memories":[]}' }; }), true);
		return sent.get(from.id)!;
	};
	const plain = (await ask(source('compact:a:1', 1, { content: '## Critical Context\n- The linter runs before every commit.' }))).system;
	assert.ok(!plain.includes('SAID AGAIN'));
	assert.equal((await ask(source('user:b:1', 2, { scope: '/empty' }))).system, plain, 'nothing it could be');
	assert.equal((await ask(source('user:b:2', 3, { automated: true }))).system, plain, 'a program');
	s.disownSessions(['b']);
	assert.equal((await ask(source('user:b:3', 4))).system, plain, 'a session that is not theirs');
	assert.equal((await ask(source('compact:c:1', 5))).system, plain, 'a summary');
	const typed = await ask(source('user:d:1', 6)), added = typed.system.slice(plain.length);
	assert.ok(typed.system.startsWith(plain));
	assert.match(added, /^\nSAID AGAIN: [^\n]+$/u);
	assert.ok(JSON.parse(typed.input).existing.length > 0);
}));
