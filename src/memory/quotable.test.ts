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

test('nor is a clause that also says what the corrected record had taken the place of', using((h) => {
	h.say('user:a:1', 'user', 'From now on sign mail with Sam and keep the vault envelope in the blue Harbor drawer.', [{ content: 'Sign mail with Sam' }, { content: 'Keep the vault envelope in the blue Harbor drawer' }]);
	h.say('user:b:1', 'user', 'From now on Ana has it.', [{ content: 'Ana has it', replaces: h.of(/envelope/u).id }]);
	h.act(h.of(/Ana/u).id, 'correct', 'Bo has it');
	assert.deepEqual([h.held(), h.s.quotedOnly()('user:a:1', h.of(/Sam/u))], [['user:a:1', 'user:b:1'], undefined]);
}));

// K83: the last act took away only what they had typed over the record; the record had been read from the source all the same.
test('a message is not quoted once what it says is corrected, put back in the same words, and corrected again, or the second correction undone', using((h) => {
	// Recorded in other words than it was said: then only the record tells that the message has it.
	h.say('user:a:1', 'user', 'Remember that Harbor gives out the password for staging rollouts.', [{ content: LINE }]);
	const id = h.of(/vault/u).id;
	h.act(id, 'correct', OTHER);
	const back = h.act(id, 'correct', LINE);
	assert.deepEqual(h.held(), []);
	h.undo(back);
	assert.deepEqual(h.held(), ['user:a:1']);
	h.act(id, 'correct', LINE);
	assert.deepEqual(h.held(), []);
	h.act(id, 'correct', 'The key is with Ana');
	assert.deepEqual(h.held(), ['user:a:1']);
	// What was only ever typed over it is in no source, however often.
	h.act(id, 'correct', OTHER); h.act(id, 'correct', LINE);
	assert.deepEqual(h.held(), []);
}));

// Messages whose records are worded otherwise.
const ENVELOPE = 'Remember that Harbor gives out the password for staging rollouts.', VAULT = 'Remember that Ana has the key for staging rollouts.', KEY = 'Ana hands out the staging key';

// K85: the same words in another project are another rule, which the person put down, or turned down, for that one.
test('what they turned down in one project stays so whatever they do to the same words in another, and holds no message there', using((h) => {
	const q = (id: string, content: string, learned: string) => {
		assert.ok(h.s.capture({ id, scope: '/q', kind: 'user', content, createdAt: new Date().toISOString() }));
		h.s.finishEvolution(h.s.beginEvolution(id)!, [{ kind: 'fact', content: learned }], 'model');
		return h.s.readMemories('/q').find((m) => m.content === learned)!.id;
	};
	const down = () => ['/p', '/q'].map((scope) => h.s.textsTurnedDown()({ scope, content: LINE }));
	h.say('user:a:1', 'user', `Noted: ${LINE}.`, [{ content: LINE }]);
	const other = q('user:q:1', `Noted: ${LINE}.`, LINE);
	h.act(h.s.readMemories('/p')[0]!.id, 'forget');
	assert.deepEqual([h.held(), h.s.quotable()('user:q:1'), down()], [['user:a:1'], true, [true, false]]);
	// Forgotten and put back there, and another one corrected to it.
	h.undo(h.act(other, 'forget'));
	assert.deepEqual([h.held(), down()], [['user:a:1'], [true, false]]);
	h.act(q('user:q:2', 'Ana has the key for it.', KEY), 'correct', LINE);
	assert.deepEqual([h.held(), down()], [['user:a:1'], [true, false]]);
}));

// K84: a record that is in use again does not name any more what had taken its place, and which record had the text does not matter.
test('a message is not quoted again when what had taken its place, and was changed back in other words and forgotten, is said again', using((h) => {
	h.say('user:a:1', 'user', ENVELOPE, [{ content: LINE }]);
	h.say('user:b:1', 'user', VAULT, [{ content: KEY, replaces: h.of(/vault/u).id }]);
	h.say('user:c:1', 'user', 'Harbor it is again for staging.', [{ content: 'Harbor holds what staging signs in with', replaces: h.of(/^Ana/u).id }]);
	assert.deepEqual(h.held(), []);
	h.act(h.of(/^Harbor holds/u).id, 'forget');
	assert.deepEqual(h.held(), ['user:a:1', 'user:b:1', 'user:c:1']);
	h.say('user:d:1', 'user', 'On second thought Ana keeps it.', [{ content: KEY }]);
	assert.ok(h.of(/^Ana/u), 'fixture');
	assert.deepEqual(h.held(), ['user:a:1', 'user:c:1'], 'what is said again may be quoted from both messages that say it');
}));

test('nor when what it says was replaced or forgotten, typed over another record since, and corrected away there; while that is in use, it is', using((h) => {
	h.say('user:a:1', 'user', ENVELOPE, [{ content: LINE }]);
	h.say('user:b:1', 'user', VAULT, [{ content: KEY, replaces: h.of(/vault/u).id }]);
	const id = h.of(/^Ana/u).id;
	h.act(id, 'correct', LINE);
	assert.deepEqual(h.held(), ['user:b:1'], 'what they corrected it back to is what the first message says');
	h.act(id, 'correct', KEY);
	assert.deepEqual(h.held(), ['user:a:1']);
	h.act(id, 'forget');
	assert.deepEqual(h.held(), ['user:a:1', 'user:b:1']);
	h.say('user:c:1', 'user', 'Bo is the one to ask for it now.', [{ content: 'Bo is asked for the staging key' }]);
	h.act(h.of(/^Bo/u).id, 'correct', LINE);
	h.act(h.of(/vault/u).id, 'correct', OTHER);
	assert.deepEqual(h.held(), ['user:a:1', 'user:b:1', 'user:c:1']);
	// Another project has its own.
	const other = h.s.capture({ id: 'user:q:1', scope: '/q', kind: 'user', content: ENVELOPE, createdAt: new Date().toISOString() });
	h.s.finishEvolution(h.s.beginEvolution('user:q:1')!, [{ kind: 'fact', content: LINE }], 'model');
	assert.deepEqual([other, h.s.quotable()('user:q:1')], [true, true]);
}));

test('with it goes what had given way to it where it was read, and not what was read for that record while it said something else', using((h) => {
	h.say('user:a:1', 'user', ENVELOPE, [{ content: LINE }]);
	h.say('user:b:1', 'user', VAULT, [{ content: KEY, replaces: h.of(/vault/u).id }]);
	h.say('user:c:1', 'user', 'Bo is the one to ask for it now.', [{ content: 'Bo is asked for the staging key', replaces: h.of(/^Ana/u).id }]);
	const id = h.of(/^Bo/u).id;
	h.act(id, 'correct', KEY);
	h.act(id, 'correct', 'Bo is asked for the staging key');
	assert.deepEqual(h.held(), ['user:a:1', 'user:b:1']);
	h.say('user:d:1', 'user', 'The plan is a draft still.', [{ content: 'The plan of the rollout is a draft' }]);
	const plan = h.of(/^The plan/u).id;
	h.act(plan, 'correct', OTHER);
	h.say('user:e:1', 'user', 'As I said, a first version of the plan is there.', [{ content: OTHER }]);
	assert.equal(h.of(/drafted/u).sourceEntryId, 'user:e:1', 'fixture');
	h.act(plan, 'correct', 'The plan of the rollout is a draft');
	h.act(plan, 'correct', OTHER);
	assert.deepEqual(h.held(), ['user:a:1', 'user:b:1', 'user:d:1']);
}));

test('what gave way is not turned down with a replacement that was undone, nor with what was only typed over one', using((h) => {
	h.say('user:a:1', 'user', ENVELOPE, [{ content: LINE }]);
	h.say('user:b:1', 'user', VAULT, [{ content: KEY, replaces: h.of(/vault/u).id }]);
	h.undo(h.s.memoryHistory(h.of(/^Ana/u).id)[0]!.id);
	assert.deepEqual(h.held(), ['user:b:1']);
	h.say('user:c:1', 'user', 'Bo is the one to ask for it now.', [{ content: 'Bo is asked for the staging key', replaces: h.of(/vault/u).id }]);
	assert.deepEqual(h.held(), ['user:b:1'], 'nobody turned down what the first message says');
	// Nor is what gave way to one that is in use again, when only what they had typed over that is turned down.
	h.act(h.of(/^Bo/u).id, 'correct', OTHER);
	assert.deepEqual(h.held(), ['user:a:1', 'user:b:1', 'user:c:1']);
	h.act(h.of(/drafted/u).id, 'correct', 'Bo is asked for the staging key');
	assert.deepEqual(h.held(), ['user:b:1']);
}));

test('what is in use in the same words is not turned down with another record of it; nor is a message held for what dreaming made of its record', using((h) => {
	h.say('user:a:1', 'user', ENVELOPE, [{ content: LINE }]);
	h.say('user:b:1', 'user', VAULT, [{ content: KEY }]);
	const typed = h.act(h.of(/^Ana/u).id, 'correct', LINE);
	h.undo(typed);
	assert.deepEqual(h.held(), []);
	const key = h.of(/^Ana/u);
	const worded = h.dream('rewritten=1', { ...key, content: 'The staging key is with Ana', revision: key.revision + 1 });
	h.say('user:c:1', 'user', 'Bo is the one to ask for it now.', [{ content: 'Bo is asked for the staging key', replaces: key.id }]);
	h.undo(h.s.memoryHistory(h.of(/^Bo/u).id)[0]!.id);
	h.undo(worded);
	assert.ok(h.of(/^Ana hands/u), 'fixture');
	assert.deepEqual(h.held(), ['user:c:1']);
}));

test('what had given way to what they corrected goes wherever it was read, also from a record that says something else now', using((h) => {
	const AGAIN = 'Harbor holds what staging signs in with';
	h.say('user:a:1', 'user', ENVELOPE, [{ content: LINE }]);
	h.act(h.of(/vault/u).id, 'correct', KEY);
	h.say('user:b:1', 'user', 'The envelope of Harbor after all.', [{ content: LINE, replaces: h.of(/^Ana/u).id }]);
	h.say('user:c:1', 'user', 'Harbor it is for staging, as I said.', [{ content: AGAIN, replaces: h.of(/vault/u).id }]);
	assert.deepEqual(h.held(), [], 'fixture');
	h.act(h.of(/^Harbor holds/u).id, 'correct', KEY);
	assert.deepEqual(h.held(), ['user:a:1', 'user:b:1', 'user:c:1']);
}));

test('so when the record it gave way from has had both wordings', using((h) => {
	const AGAIN = 'Harbor holds what staging signs in with';
	h.say('user:a:1', 'user', ENVELOPE, [{ content: LINE }]);
	h.act(h.of(/vault/u).id, 'correct', KEY);
	h.act(h.of(/^Ana/u).id, 'correct', AGAIN);
	h.act(h.of(/^Harbor holds/u).id, 'forget');
	h.say('user:b:1', 'user', 'Harbor it is again for staging.', [{ content: AGAIN }]);
	h.say('user:c:1', 'user', 'Remember that Harbor has the password in the envelope.', [{ content: LINE, replaces: h.of(/^Harbor holds/u).id }]);
	assert.deepEqual(h.held(), [], 'fixture');
	h.act(h.of(/vault/u).id, 'correct', 'The key for staging comes from Ana');
	assert.deepEqual(h.held(), ['user:a:1', 'user:b:1', 'user:c:1']);
}));

test('and when dreaming had worded it otherwise since; what is read after they acted is not held for that', using((h) => {
	const AGAIN = 'Harbor holds what staging signs in with', PLAN = 'The plan of the rollout is a draft';
	h.say('user:a:1', 'user', ENVELOPE, [{ content: LINE }]);
	h.say('user:a:2', 'user', 'Harbor has it for staging.', [{ content: 'Staging signs in with a password kept there' }]);
	const m = h.of(/vault/u), n = h.of(/^Staging signs/u);
	h.dream('merged 2→1', { ...m, content: AGAIN, sourceEntryId: n.sourceEntryId, updatedAt: n.updatedAt, revision: m.revision + 1 }, { ...n, status: 'forgotten', revision: n.revision + 1, supersededBy: m.id });
	h.say('user:b:1', 'user', VAULT, [{ content: KEY, replaces: m.id }]);
	assert.deepEqual(h.held(), []);
	h.act(h.of(/^Ana/u).id, 'forget');
	assert.deepEqual(h.held(), ['user:a:1', 'user:a:2', 'user:b:1']);
	h.say('user:c:1', 'user', 'Harbor it is again for staging.', [{ content: AGAIN }]);
	assert.deepEqual(['user:a:1', 'user:b:1', 'user:c:1'].map(h.s.quotable()), [true, false, true], 'in use again');
	h.say('user:d:1', 'user', 'Bo is the one to ask for it now.', [{ content: 'Bo is asked for the staging key', replaces: h.of(/^Harbor holds/u).id }]);
	assert.deepEqual(h.held(), ['user:a:1', 'user:a:2', 'user:b:1']);
	h.say('user:e:1', 'user', 'The plan is a draft still.', [{ content: PLAN }]);
	const plan = h.of(/^The plan/u);
	h.dream('rewritten=1', { ...plan, content: OTHER, revision: plan.revision + 1 });
	h.act(plan.id, 'forget');
	assert.deepEqual(h.held(), ['user:a:1', 'user:a:2', 'user:b:1', 'user:e:1']);
}));

test('a clause of its own that says what the corrected record had taken the place of, or what was forgotten elsewhere, takes the rest along only when it was turned down with it', using((h) => {
	const SAM = 'Sign mail with Sam', DRAWER = 'Keep the vault envelope in the blue Harbor drawer', GERMAN = 'Reply in German';
	h.say('user:a:1', 'user', `From now on:\n- ${SAM}.\n- ${DRAWER}.`, [{ content: SAM }, { content: DRAWER }]);
	h.say('user:b:1', 'user', 'From now on Ana has it.', [{ content: 'Ana has it', replaces: h.of(/envelope/u).id }]);
	h.act(h.of(/Ana/u).id, 'correct', 'Bo has it');
	assert.equal(h.s.quotedOnly()('user:a:1', h.of(/Sam/u)), `From now on … ${SAM}.`);
	// Of another project, the same words say nothing of what is meant here.
	h.s.capture({ id: 'user:q:1', scope: '/q', kind: 'user', content: `${GERMAN}.`, createdAt: new Date().toISOString() });
	h.s.finishEvolution(h.s.beginEvolution('user:q:1')!, [{ kind: 'fact', content: GERMAN }], 'model');
	h.say('user:c:1', 'user', `From now on:\n- ${LINE}.\n- ${OTHER}.\n- ${GERMAN}.`, [{ content: LINE }, { content: OTHER }]);
	h.act(h.of(/vault password/u).id, 'forget');
	assert.equal(h.s.quotedOnly()('user:c:1', h.of(/drafted/u)), undefined);
}));

test('of a message that is held, what it says of one record alone is quoted: not of a summary, nor of a program\'s, nor what was turned down with it', using((h) => {
	const SAM = 'Mail is signed with Sam', KEY = 'The spare key hangs by the door', only = (id: string, of: RegExp) => h.s.quotedOnly()(id, h.of(of));
	h.say('user:a:1', 'user', `From now on:\n- ${LINE}.\n- ${SAM}.\n- ${KEY}.`, [{ content: LINE }, { content: SAM }, { content: KEY }]);
	h.say('compact:b:1', 'summary', summary(LINE, OTHER));
	h.say('compact:b:2', 'summary', `${LINE}. ${OTHER}.`, [{ content: OTHER }]);
	const line = h.of(/vault/u).id, gone = h.act(line, 'forget');
	assert.deepEqual([h.held(), only('user:a:1', /Sam/u), only('compact:b:2', /drafted/u), only('dream:none', /Sam/u)], [['user:a:1', 'compact:b:1', 'compact:b:2'], `From now on … ${SAM}.`, undefined, undefined]);
	h.act(h.of(/spare key/u).id, 'correct', 'The spare key is with Ana');
	assert.equal(only('user:a:1', /Sam/u), `From now on … ${SAM}.`);
	h.undo(gone);
	assert.equal(only('user:a:1', /Sam/u), `From now on … ${SAM}.`);
	h.act(h.of(/Sam/u).id, 'forget');
	assert.equal(only('user:a:1', /vault/u), `From now on … ${LINE}.`);
	h.s.capture({ id: 'user:c:1', scope: '/p', kind: 'user', automated: true, content: `${LINE}. ${OTHER}.`, createdAt: new Date().toISOString() });
	h.act(h.of(/vault/u).id, 'forget');
	assert.equal(only('user:c:1', /drafted/u), undefined);
	// What limits it is no other thing for sharing words with it; another rule of the message is one, wherever it was said again since.
	const PLAIN = 'Mail to customers is plain text', DRAWER = 'The blue drawer holds the envelope', DESK = 'The desk faces the window', LAMP = 'The lamp is off at night';
	h.say('user:d:1', 'user', `From now on:\n- ${DRAWER}.\n- ${DESK}.\n- ${LAMP}.`, [{ content: DRAWER }, { content: DESK }, { content: LAMP }]);
	h.say('user:d:2', 'user', `From now on:\n- ${DRAWER}.\n- ${PLAIN}, but mail to customers abroad has a logo.`, [{ content: DRAWER }, { content: PLAIN }]);
	h.say('user:d:3', 'user', `From now on:\n- ${DRAWER}.\n- ${LAMP}.\n- The lamp is not off at night.`);
	h.say('user:e:1', 'user', `From now on:\n- ${DESK}.\n- ${OTHER}.\n- ${DRAWER}.`, [{ content: DESK }, { content: DRAWER }]);
	h.act(h.of(/envelope/u).id, 'forget');
	assert.deepEqual([h.of(/faces/u).sourceEntryId, only('user:d:2', /plain/u), only('user:d:1', /lamp/u), only('user:d:3', /lamp/u), only('user:e:1', /drafted/u)], ['user:e:1', undefined, `From now on … ${LAMP}.`, undefined, `From now on … ${OTHER}.`]);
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
