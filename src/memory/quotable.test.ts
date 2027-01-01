import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore, type DurableMemory, type Source } from './memory-store.ts';

// F30: a source that holds what the person forgot, corrected or undid is not quoted from any more, neither beside a merge
// group nor in the entry check (dream.test.ts, entry.test.ts). Here: which sources those are, as `MemoryStore.quotable` has it.
const HOUR = 3_600_000, LINE = 'The staging rollout needs the vault password from Harbor', OTHER = 'The rollout plan is drafted';
const summary = (...lines: string[]) => `## Critical Context\n${lines.map((l) => `- ${l}`).join('\n')}`;
/** What a test does with a store. Every source and act is an hour after the one before. */
interface Hand {
	s: MemoryStore;
	/** Captures a source, and learns from it: `learned` is what the model answers. */
	say: (id: string, kind: Source['kind'], content: string, learned?: { content: string; replaces?: string }[]) => void;
	act: (id: string, ...rest: [Parameters<MemoryStore['act']>[1], string?]) => string;
	undo: (event: string) => void;
	/** A change dreaming makes to these records. */
	dream: (reason: string, ...changes: DurableMemory[]) => string;
	of: (match: RegExp) => DurableMemory;
	/** The sources not quoted from. */
	held: () => string[];
}
const using = (fn: (h: Hand) => void) => (t: TestContext) => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-quote-')), ids: string[] = [];
	let clock = Date.parse('2026-06-01T08:00:00Z');
	t.mock.timers.enable({ apis: ['Date'], now: clock });
	const s = new MemoryStore(dir);
	const later = <T>(write: () => T): T => { t.mock.timers.setTime(clock += HOUR); return write(); };
	const h: Hand = { s,
		say: (id, kind, content, learned = []) => {
			ids.push(id);
			assert.ok(later(() => s.capture({ id, scope: '/p', kind, content, createdAt: new Date().toISOString() })));
			s.finishEvolution(s.beginEvolution(id)!, learned.map((c) => ({ kind: 'fact' as const, ...c })), 'model');
		},
		act: (id, type, value) => later(() => s.act(id, type, value)),
		undo: (event) => { later(() => s.undo(event)); },
		dream: (reason, ...changes) => later(() => {
			const event = s.applyDream(changes, new Map(changes.map((m) => [m.id, m.revision - 1])), 'model', `Dream 0a1b2c3d model: ${reason}`);
			assert.ok(event, 'fixture');
			return event;
		}),
		of: (match) => { const found = s.readMemories().filter((m) => m.status !== 'forgotten' && match.test(m.content)); assert.equal(found.length, 1, `fixture: ${match}`); return found[0]!; },
		held: () => { const quotable = s.quotable(); return ids.filter((id) => !quotable(id)); } };
	try { fn(h); } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
};

test('with nothing turned down every source is quoted, whatever learning and dreaming replaced', using((h) => {
	h.say('compact:a:1', 'summary', summary(LINE, OTHER));
	h.say('compact:b:1', 'summary', summary('The staging rollout signs in by itself, without the vault password'), [{ content: 'The staging rollout signs in by itself', replaces: h.of(/vault/u).id }]);
	const m = h.of(/drafted/u);
	h.dream('rewritten=1', { ...m, content: 'The rollout plan is drafted and reviewed', revision: m.revision + 1 });
	assert.deepEqual(h.held(), []);
	assert.equal(h.s.quotable()('dream:none'), true, 'one that is not there quotes nothing');
}));

test('a source a forgotten or corrected record came from is held, however the record was worded, and quoted again once it is put back', using((h) => {
	h.say('compact:a:1', 'summary', summary('Harbor has the password for staging', OTHER), [{ content: 'Staging signs in with a password kept in Harbor' }]);
	h.say('compact:b:1', 'summary', summary('The parser is done'));
	const m = h.of(/Staging signs in/u);
	const forgotten = h.act(m.id, 'forget');
	assert.deepEqual(h.held(), ['compact:a:1']);
	h.undo(forgotten);
	assert.deepEqual(h.held(), []);
	const corrected = h.act(m.id, 'correct', 'Staging signs in with workload identity');
	assert.deepEqual(h.held(), ['compact:a:1'], 'it still says what was corrected');
	h.undo(corrected);
	assert.deepEqual(h.held(), [], 'what is undone then is only what the person typed, which it never said');
	h.act(m.id, 'correct', 'Staging signs in with workload identity');
	h.act(m.id, 'correct', m.content);
	assert.deepEqual(h.held(), [], 'nor when they type the old text again');
	const back = h.act(m.id, 'forget');
	assert.deepEqual(h.held(), ['compact:a:1'], 'forgotten, it goes with what was read there, whoever typed the last words');
	h.undo(back);
	assert.deepEqual(h.held(), []);
	h.act(h.of(/drafted/u).id, 'forget');
	assert.deepEqual(h.held(), ['compact:a:1'], 'another record of it');
}));

test('a source that says the same text is held, whatever record it was filed as', using((h) => {
	h.say('compact:a:1', 'summary', summary(LINE));
	h.say('compact:b:1', 'summary', summary(OTHER, LINE));
	h.say('compact:c:1', 'summary', summary(`**Rollout** plan`, 'The `staging` rollout needs the vault password from Harbor'));
	h.say('user:d:1', 'user', `Mind you: ${LINE}, so ask first.`);
	h.act(h.s.readMemories().find((m) => m.content === LINE)!.id, 'forget');
	assert.deepEqual(h.held(), ['compact:a:1', 'compact:b:1', 'compact:c:1', 'user:d:1'], 'as it stands there, or as learning reads the line');
}));

test('so are the sources of what a forgotten record took the place of, by learning or by a merge, and not of what it stood for later', using((h) => {
	h.say('compact:a:1', 'summary', summary('Harbor has the password', OTHER), [{ content: 'Staging uses a password' }]);
	h.say('compact:b:1', 'summary', summary('Staging reads the password from the vault now'), [{ content: 'Staging uses the vault password', replaces: h.of(/^Staging/u).id }]);
	const retire = (old: DurableMemory, by: DurableMemory) => h.dream('retired=1', { ...old, status: 'forgotten', revision: old.revision + 1, supersededBy: by.id });
	// Two steps back: one it took the place of had taken the place of another.
	h.say('compact:b:2', 'summary', summary('The vault again'), [{ content: 'The vault holds what staging signs in with' }]);
	h.say('compact:b:3', 'summary', summary('Harbor again'), [{ content: 'Harbor holds what staging signs in with' }]);
	retire(h.of(/^Harbor holds/u), h.of(/^The vault holds/u));
	const m = h.of(/^Staging uses the vault/u);
	retire(h.of(/^The vault holds/u), m);
	const said = ['compact:a:1', 'compact:b:1', 'compact:b:2', 'compact:b:3'];
	h.act(m.id, 'correct', 'Staging signs in with workload identity');
	assert.deepEqual(h.held(), said);
	// Said again since, in other words, and tidied into the correction: that source says nothing the person turned down.
	h.say('compact:c:1', 'summary', summary('Workload identity works', 'The lexer is done'), [{ content: 'Workload identity is how staging signs in' }]);
	retire(h.of(/^Workload identity is/u), m);
	assert.deepEqual(h.held(), said);
}));

test('a message that lays down the corrected text is quoted, whatever happens to the record after it; so is what a summary said before the correction', using((h) => {
	const OLD = 'Mail to customers is signed with the team name', NEW = 'Mail to customers is signed with my own name';
	h.say('user:a:1', 'user', `From now on: ${OLD}.`, [{ content: OLD }]);
	h.say('compact:a:2', 'summary', summary('Own signature on letters', OTHER), [{ content: 'Letters to customers carry my own signature' }]);
	const m = h.of(/^Mail/u);
	h.act(h.of(/^Letters/u).id, 'pin');
	h.act(h.of(/^Letters/u).id, 'unpin');
	h.act(m.id, 'correct', NEW);
	h.say('user:b:1', 'user', `From now on, always: ${NEW}.`, [{ content: NEW, replaces: m.id }]);
	assert.equal(h.of(/^Mail/u).sourceEntryId, 'user:b:1', 'fixture: filed under the message');
	assert.deepEqual(h.held(), ['user:a:1']);
	h.act(m.id, 'pin');
	assert.deepEqual(h.held(), ['user:a:1'], 'pinned');
	h.act(m.id, 'unpin');
	h.say('user:c:1', 'user', `As I said: ${NEW}.`, [{ content: NEW, replaces: m.id }]);
	assert.equal(h.of(/^Mail/u).sourceEntryId, 'user:c:1', 'fixture');
	assert.deepEqual(h.held(), ['user:a:1'], 'said once more');
	const letters = h.of(/^Letters/u);
	h.dream('retired=1', { ...letters, status: 'forgotten', revision: letters.revision + 1, supersededBy: m.id });
	assert.deepEqual(h.held(), ['user:a:1'], 'another record tidied into it');
	h.act(m.id, 'forget');
	assert.deepEqual(h.held(), ['user:a:1', 'compact:a:2', 'user:b:1', 'user:c:1'], 'all of them once that is forgotten too');
}));

test('a merge files its record under the newer source: undoing it holds neither, forgetting the record holds the older one too', using((h) => {
	h.say('compact:a:1', 'summary', summary('Harbor has the password', OTHER), [{ content: 'Staging signs in with a password' }]);
	h.say('compact:b:1', 'summary', summary('The vault is in Harbor', 'The lexer is done'), [{ content: 'The password is kept in the Harbor vault' }]);
	const a = h.of(/signs in/u), b = h.of(/is kept/u);
	const merged = h.dream('merged 2→1', { ...a, content: 'Staging signs in with a password kept in the Harbor vault', sourceEntryId: b.sourceEntryId, updatedAt: b.updatedAt, revision: a.revision + 1 },
		{ ...b, status: 'forgotten', revision: b.revision + 1, supersededBy: a.id });
	assert.deepEqual(h.held(), []);
	h.undo(merged);
	assert.deepEqual(h.held(), [], 'only dreaming\'s wording was turned down');
	h.undo(h.s.memoryHistory(a.id)[0]!.id);
	assert.equal(h.of(/kept in the/u).sourceEntryId, 'compact:b:1', 'fixture');
	h.act(a.id, 'forget');
	assert.deepEqual(h.held(), ['compact:a:1', 'compact:b:1']);
}));

test('what learning added and the person undid is held; what learning set aside in a conflict is, once they forget it', using((h) => {
	h.say('user:a:1', 'user', 'Staging uses the vault password.', [{ content: 'Staging uses the vault password' }]);
	h.say('compact:b:1', 'summary', summary(OTHER, 'Staging has no password'), [{ content: 'Staging uses no vault password', replaces: h.of(/^Staging uses the/u).id }]);
	const conflicted = h.s.readMemories().filter((m) => m.status === 'conflicted'), aside = conflicted.find((m) => /no vault/u.test(m.content))!;
	assert.deepEqual(conflicted.map((m) => m.content).sort(), ['Staging has no password', 'Staging uses no vault password'], 'fixture: the line as it was filed, and as learning worded it');
	assert.deepEqual(h.held(), []);
	h.act(aside.id, 'forget');
	assert.deepEqual(h.held(), ['compact:b:1']);
	h.say('compact:c:1', 'summary', summary('The lexer is done'), [{ content: 'The lexer reads numbers first' }]);
	h.undo(h.s.memoryHistory(h.of(/numbers first/u).id)[0]!.id);
	assert.deepEqual(h.held(), ['compact:b:1', 'compact:c:1']);
}));

test('what the person says again after they forgot it is theirs to say: their message is quoted, a summary of it is not; forgotten again, neither', using((h) => {
	h.say('user:a:1', 'user', `${LINE}. ${OTHER}.`, [{ content: LINE }, { content: OTHER }]);
	h.act(h.of(/vault/u).id, 'forget');
	h.say('user:b:1', 'user', `I was wrong. ${LINE}, from now on.`, [{ content: 'Staging needs the Harbor password from now on' }]);
	h.say('compact:b:2', 'summary', summary(LINE));
	assert.deepEqual(h.held(), ['user:a:1', 'compact:b:2']);
	h.act(h.of(/from now on/u).id, 'forget');
	assert.deepEqual(h.held(), ['user:a:1', 'user:b:1', 'compact:b:2']);
}));
