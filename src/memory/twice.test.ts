import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { evolve } from './evolution.ts';
import type { Claim } from './extractor.ts';
import { MemoryStore, type DurableMemory, type Learnable, type Source } from './memory-store.ts';
import { fingerprint } from './privacy.ts';

// K48, K53, K54: one thing may be on record twice, as it was said and as a summary's draft in other words. A change has to
// reach both, or the old thing stands beside the new one. What may be the same is shown to the model; only the model tells.
const SAID = 'The Atlas repository installs packages with npm', DRAFT = 'npm is what installs packages in the Atlas repository', NOW = 'The Atlas repository installs packages with pnpm';
const at = (minute: number) => new Date(Date.parse('2026-05-01T10:00:00.000Z') + minute * 60_000).toISOString();
const using = (fn: (s: MemoryStore) => void | Promise<void>, options?: ConstructorParameters<typeof MemoryStore>[1]) => async () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-twice-')), s = new MemoryStore(dir, options);
	try { await fn(s); } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
};
const typed = (session: string, minute: number, content: string): Source => ({ id: `user:${session}:${minute}`, scope: '/p', kind: 'user', content, createdAt: at(minute) });
const summary = (session: string, minute: number, heading: string, ...lines: string[]): Source => ({ id: `compact:${session}:${minute}`, scope: '/p', kind: 'summary', content: `## ${heading}\n${lines.map((line) => `- ${line}`).join('\n')}`, createdAt: at(minute) });
/** Learns from a source; `names` is the text of the record a claim replaces. */
function learn(s: MemoryStore, from: Source, claims: (Claim & { names?: string })[] = []) {
	s.capture(from);
	const run = s.beginEvolution(from.id)!;
	return { run, event: s.finishEvolution(run, claims.map(({ names, ...claim }) => ({ ...claim, ...(names ? { replaces: run.candidates.find((m) => m.content === names)!.id } : {}) })), 'model') };
}
const records = (s: MemoryStore) => s.readMemories('/p');
const find = (s: MemoryStore, content: string): DurableMemory | undefined => records(s).find((m) => m.content === content);
const holds = (s: MemoryStore) => records(s).filter((m) => ['confirmed', 'provisional'].includes(m.status)).map((m) => `${m.kind}: ${m.content}`).sort();
const names = (run: { candidates: DurableMemory[] }) => run.candidates.map((m) => m.content);
const preference = (content: string, names?: string) => ({ kind: 'preference' as const, content, ...(names ? { names } : {}) });
/** The same thing, said by the person and as a draft under `heading`. */
const twice = (s: MemoryStore, heading: string) => {
	learn(s, typed('a', 1, `Remember: ${SAID}.`), [preference(SAID)]);
	learn(s, summary('a', 2, heading, DRAFT));
};

test('a draft that may say what a record named here says is shown with it, and the reply is told to change both', using((s) => {
	twice(s, 'Constraints & Preferences');
	learn(s, summary('a', 3, 'Critical Context', 'The office has two floors'));
	assert.deepEqual(holds(s), [`fact: The office has two floors`, `preference: ${SAID}`, `preference: ${DRAFT}`].sort(), 'fixture');
	const { run, event } = learn(s, typed('b', 10, `From now on ${NOW}.`), [preference(NOW, DRAFT), preference(NOW, SAID)]);
	assert.deepEqual([names(run).sort(), run.twice], [[SAID, DRAFT].sort(), true]);
	assert.deepEqual(holds(s), ['fact: The office has two floors', `preference: ${NOW}`].sort());
	s.undo(event);
	assert.deepEqual(holds(s), ['fact: The office has two floors', `preference: ${SAID}`, `preference: ${DRAFT}`].sort());
}));

test('the draft need not be named itself; being shown so confirms it no more than it did before', using((s) => {
	// In the other language: the message has the two names and no word more.
	learn(s, typed('a', 1, '记住：Atlas 仓库用 npm 装包。'), [{ ...preference(SAID), searchTerms: ['npm', '装包'] }]);
	learn(s, summary('a', 2, 'Constraints & Preferences', DRAFT));
	const before = find(s, DRAFT)!;
	const { run } = learn(s, typed('b', 10, '以后装包改用 pnpm，别再用 npm'));
	assert.deepEqual([names(run), run.unnamed, run.twice], [[SAID, DRAFT], [before.id], true]);
	assert.deepEqual([find(s, DRAFT)!.reinforcedAt, find(s, DRAFT)!.updatedAt], [before.reinforcedAt, before.updatedAt]);
	// Not where the host keeps it from learning, or the person pinned it.
	s.capture(typed('b', 11, '以后装包改用 yarn，别再用 npm'));
	assert.deepEqual(names(s.beginEvolution('user:b:11', false, undefined, undefined, undefined, undefined, ((m) => m.id !== before.id) as Learnable)!), [SAID]);
	s.act(before.id, 'pin');
	s.capture(typed('b', 12, '以后装包改用 bun，别再用 npm'));
	const pinned = s.beginEvolution('user:b:12')!;
	assert.deepEqual([names(pinned), pinned.twice], [[SAID], undefined]);
}));

test('the two are of different kinds: the change takes the place of both, once, as the kind the person\'s own record had', using((s) => {
	for (const [i, [heading, kind, given]] of ([['Critical Context', 'fact', 'fact'], ['Key Decisions', 'decision', 'decision'], ['Critical Context', 'fact', 'preference']] as const).entries()) {
		const said = SAID.replace('Atlas', `Atlas${i}`), draft = DRAFT.replace('Atlas', `Atlas${i}`), now = NOW.replace('Atlas', `Atlas${i}`);
		learn(s, typed('a', 1 + i * 20, `Remember: ${said}.`), [preference(said)]);
		learn(s, summary('a', 2 + i * 20, heading, draft));
		assert.equal(find(s, draft)?.kind, kind, 'fixture');
		learn(s, typed('b', 10 + i * 20, `From now on ${now}.`), [{ kind: given, content: now, names: draft }, preference(now, said)]);
		assert.deepEqual(holds(s).filter((line) => line.includes(`Atlas${i}`)), [`preference: ${now}`], `${heading}, given as ${given}`);
		assert.equal(find(s, draft)!.supersededBy, find(s, now)!.id);
	}
}));

test('a summary that changes it changes both as well, and what it says now is not rejected', using((s) => {
	learn(s, summary('a', 1, 'Constraints & Preferences', SAID), [preference(SAID)]);
	learn(s, summary('a', 2, 'Key Decisions', DRAFT));
	// Its own line stands as a draft of a third kind before the model reads it.
	learn(s, summary('b', 10, 'Critical Context', NOW), [{ kind: 'fact', content: NOW, names: DRAFT }, preference(NOW, SAID)]);
	assert.deepEqual(holds(s).map((line) => line.split(': ')[1]), [NOW]);
	const kept = find(s, NOW)!;
	learn(s, typed('c', 20, `Remember: ${NOW}.`), [{ kind: kept.kind, content: NOW }]);
	assert.equal(find(s, NOW)!.evidence!.basis, 'user_statement');
}));

test('the person may have said it twice themselves, in words nobody took for the same: what they say now may change both, and no summary is asked to (K69)', using((s) => {
	learn(s, typed('a', 1, `Remember: ${SAID}.`), [preference(SAID)]);
	learn(s, typed('a', 2, `Remember: ${DRAFT}.`), [preference(DRAFT)]);
	s.capture(summary('a', 5, 'x', NOW));
	assert.equal(s.beginEvolution('compact:a:5')!.twice, undefined);
	const { run } = learn(s, typed('b', 10, `From now on ${NOW}.`), [preference(NOW, SAID), preference(NOW, DRAFT)]);
	assert.equal(run.twice, true);
	assert.deepEqual(holds(s), [`preference: ${NOW}`]);
}));

test('a rule in the plural and one in the singular are close enough to be shown with each other', using((s) => {
	const [one, other] = ['Releases go out on Mondays', 'We ship every Monday'];
	learn(s, typed('a', 1, `Remember: ${one}.`), [preference(one)]);
	learn(s, typed('a', 2, `Remember: ${other}.`), [preference(other)]);
	const { run } = learn(s, typed('b', 10, 'From now on releases go out on Thursdays.'));
	assert.deepEqual([names(run).sort(), run.twice], [[one, other].sort(), true]);
}));

test('the draft is in the other language, where only the aliases of the record tell: either one brings the other', using((s) => {
	const draft = '仓库装包都用装包工具 npm';
	learn(s, typed('a', 1, `Remember: ${SAID}.`), [{ ...preference(SAID), searchTerms: ['装包工具', '仓库装包', 'npm'] }]);
	learn(s, summary('a', 2, 'Key Decisions', draft));
	for (const [minute, message, first] of [[10, 'From now on the Atlas repository installs packages with pnpm', SAID], [11, '以后仓库装包都用装包工具 pnpm，不用 npm', draft]] as const) {
		const { run } = learn(s, typed('b', minute, message));
		assert.deepEqual([names(run)[0], names(run).length, run.twice], [first, 2, true], message);
	}
}));

test('one that stands already as what is said now takes the place of the other, and is not rejected with it', using((s) => {
	learn(s, summary('a', 1, 'Constraints & Preferences', SAID));
	learn(s, summary('a', 2, 'Key Decisions', NOW));
	learn(s, summary('b', 10, 'Critical Context', `${NOW}, as agreed`), [{ kind: 'decision', content: NOW, names: SAID }, { kind: 'preference', content: NOW, names: NOW }]);
	assert.deepEqual(holds(s).filter((line) => line.includes('npm') && !line.includes('agreed')), [`preference: ${NOW}`]);
}));

test('where a text is rejected in every origin, the one that gave way is and the one that took its place is not', using((s) => {
	learn(s, summary('a', 1, 'Constraints & Preferences', SAID));
	learn(s, summary('a', 2, 'Key Decisions', DRAFT));
	learn(s, summary('b', 10, 'Critical Context', NOW), [{ kind: 'preference', content: NOW, names: SAID }, { kind: 'decision', content: NOW, names: DRAFT }, { kind: 'preference', content: NOW, names: NOW }]);
	assert.equal(holds(s).length, 1);
	for (const line of [SAID, DRAFT, NOW]) s.capture({ ...summary('c', 20, 'Critical Context', line), id: `compact:${line.length}:1`, scope: 'member-42' });
	assert.deepEqual(s.readMemories('member-42').map((m) => m.content), [NOW]);
}, { legacyImport: false, sharedBlocks: true }));

test('a store from before may have the same words twice: the second goes, and the words stay free to be learned', using((s) => {
	learn(s, typed('a', 1, `Remember: ${NOW}.`), [preference(NOW)]);
	learn(s, summary('a', 3, 'Constraints & Preferences', DRAFT));
	const id = 'x'.repeat(24), db = (s as unknown as { db: { prepare(q: string): { run(...a: string[]): void; get(h: string): { n: number } } } }).db;
	db.prepare('INSERT INTO memories(id,scope,hash,data) VALUES (?,?,?,?)').run(id, '/p', fingerprint(NOW), JSON.stringify({ ...find(s, DRAFT)!, id, kind: 'decision', content: NOW }));
	s.capture(typed('b', 10, `From now on ${NOW}.`));
	const run = s.beginEvolution('user:b:10')!;
	s.finishEvolution(run, [find(s, DRAFT)!.id, id].map((replaces) => ({ ...preference(NOW), replaces })), 'model');
	assert.deepEqual(holds(s), [`preference: ${NOW}`]);
	assert.equal(db.prepare('SELECT count(*) AS n FROM blocked WHERE hash=?').get(fingerprint(NOW)).n, 0);
}));

test("the person's own words, given with the second of the two claims, count for the one record; the first has its own", async () => {
	const first = 'we are on pnpm now', second = 'pnpm it is from here';
	for (const quote of [undefined, first]) await using((s) => {
		learn(s, summary('a', 1, 'Constraints & Preferences', SAID));
		learn(s, summary('a', 2, 'Key Decisions', DRAFT));
		const from = summary('b', 10, 'Critical Context', NOW);
		s.traceResident('b', [{ habit: 'h', pattern: 'k' }]);
		s.capture(from, { turns: [first, second] });
		learn(s, from, [{ kind: 'decision', content: NOW, names: DRAFT, ...(quote ? { quote } : {}) }, { ...preference(NOW, SAID), quote: second }]);
		assert.deepEqual(s.readMemories('/p').find((m) => m.content === NOW && m.status !== 'forgotten')!.quotes?.map(({ text }) => text), [quote ?? second]);
	})();
});

test('another repository is another thing: left alone unless the reply names it', using((s) => {
	const other = 'npm is what installs packages in the Nimbus repository';
	twice(s, 'Constraints & Preferences');
	learn(s, summary('a', 3, 'Constraints & Preferences', other));
	learn(s, typed('b', 10, `From now on ${NOW}.`), [preference(NOW, SAID), preference(NOW, DRAFT)]);
	assert.deepEqual(holds(s), [`preference: ${NOW}`, `preference: ${other}`].sort());
}));

test('in words of its own or in the other language it shares a name or an alias with the record at most, and goes along all the same (K58)', async () => {
	for (const [kind, said, searchTerms, draft, message, change] of [
		['fact', 'Backups of the Juniper server run at 02:30', ['备份', 'backup time'], 'Juniper is backed up every night at 02:30', 'From now on the Juniper backups run at 03:15.', undefined],
		['decision', 'Releases go out on Mondays', ['发版日', '周一发版'], '每周一发版', '以后周四发版。', undefined],
		['preference', 'Write commit messages in English', ['提交信息', '英文提交'], 'Commits are written in English', '提交信息改用中文', true],
	] as const) for (const both of [true, false]) await using((s) => {
		learn(s, typed('a', 1, `Remember: ${said}.`), [{ kind, content: said, searchTerms: [...searchTerms] }]);
		if (both) learn(s, summary('a', 2, 'Key Decisions', draft));
		learn(s, typed('a', 3, 'Remember: The office has two floors.'), [{ kind: 'fact', content: 'The office has two floors' }]);
		s.capture({ ...typed('b', 10, message), ...(change ? { change } : {}) });
		const run = s.beginEvolution('user:b:10')!;
		assert.deepEqual([said, draft].filter((text) => !names(run).includes(text)), both ? [] : [draft], message);
		assert.equal(run.twice, both || change, 'the paragraph is there when one of them was filed by a heading, or the message names none and two of theirs are shown');
	})();
});

test('either one brings the other where no more than an alias tells', using((s) => {
	const said = 'The Juniper machine is copied at 02:30', draft = '机房每晚两点半做异地备份';
	learn(s, typed('a', 1, `Remember: ${said}.`), [{ kind: 'fact', content: said, searchTerms: ['异地备份', 'nightly copy'] }]);
	learn(s, summary('a', 2, 'Critical Context', draft));
	for (const [minute, message, named, other] of [[10, 'From now on the Juniper machine is copied at 04:00.', said, draft], [11, '以后机房每晚三点做备份。', draft, said]] as const) {
		const { run } = learn(s, typed('b', minute, message));
		assert.deepEqual([names(run).includes(named), run.unnamed, run.twice], [true, [find(s, other)!.id], true], message);
	}
}));

test('three drafts for a record shown, twelve in all, and first those of what the message is about', using((s) => {
	for (let i = 0; i < 30; i++) learn(s, typed('a', 1 + i, `Remember: Room${i} is painted colour${i}.`), [preference(`Room${i} is painted colour${i}`)]);
	for (const [n, rooms] of [[0, [3, 4, 5, 6, 7]], [1, [8, 9]]] as const) learn(s, summary('a', 40 + n, 'Key Decisions', ...rooms.flatMap((room) => ['oak', 'pine', 'elm', 'ash'].map((wood) => `Room${room}: ${wood} floor`))));
	const along = (run: { unnamed?: string[] }) => run.unnamed!.map((id) => records(s).find((m) => m.id === id)!).filter((m) => m.evidence!.method === 'local').map((m) => m.content.slice(0, 5));
	// It names one: three go along. It names five: twelve, of the first four.
	assert.deepEqual(along(learn(s, typed('b', 50, 'From now on Room3 is painted blue.')).run), ['Room3', 'Room3', 'Room3']);
	assert.equal(along(learn(s, typed('b', 51, 'From now on Room3, Room4, Room5, Room6 and Room8 are painted blue.')).run).length, 12);
	// It names none: what fits beside the twenty-four, of those closest to the message.
	const none = learn(s, { ...typed('b', 52, 'switch Room9 to blue'), change: true }).run;
	assert.deepEqual([none.candidates.length, names(none)[0]], [32, 'Room9 is painted colour9']);
	assert.ok(along(none).includes('Room9'));
}));

test('with each line a summary filed goes what is closest to it, three to a line and twelve in all, and nothing is confirmed by that', using((s) => {
	const old = 'Releases go out on Mondays after the tests have passed';
	learn(s, typed('a', 1, `Remember: ${old}.`), [{ kind: 'decision', content: old }]);
	for (let i = 0; i < 6; i++) learn(s, typed('a', 2 + i, `Remember: Place${i} keeps a paper copy of all releases on shelf ${i} beside the window.`), [{ kind: 'fact', content: `Place${i} keeps a paper copy of all releases on shelf ${i} beside the window` }]);
	const before = find(s, old)!;
	const { run } = learn(s, summary('b', 20, 'Key Decisions', 'Releases were moved to Thursdays'));
	assert.deepEqual([names(run).length, names(run)[0], names(run)[1], run.unnamed!.length], [4, 'Releases were moved to Thursdays', old, 3]);
	assert.equal(find(s, old)!.reinforcedAt ?? find(s, old)!.updatedAt, before.reinforcedAt ?? before.updatedAt);
	// Prose files no draft, and a typed message shows what it names, or what there is (in-passing.test.ts).
	s.capture({ ...summary('c', 21, 'x'), content: 'The lamps of the house were all paid for by the group, as they had talked about for a long while.' });
	assert.equal(s.beginEvolution('compact:c:21')!.unnamed, undefined);
	const lines = Array.from({ length: 6 }, (_, i) => [`Area${i} of the house gets new lamps`, ...['oak', 'pine', 'elm'].map((wood) => `Area${i} ${wood} boards came from a mill nearby`)]);
	for (const [i, [, ...near]] of lines.entries()) for (const [j, content] of near.entries()) learn(s, typed('d', 30 + i * 4 + j, `Remember: ${content}.`), [{ kind: 'fact', content }]);
	const many = learn(s, summary('e', 90, 'Critical Context', ...lines.map(([line]) => line!)));
	assert.equal(many.run.unnamed!.length, 12);
}));

test('no more is shown than in any request; a tool is shown what it was nominated for and is told nothing of this', using((s) => {
	for (let i = 0; i < 34; i++) learn(s, typed('a', 1 + i, `Remember: lamp${i} hangs here.`), [{ kind: 'fact', content: `lamp${i} hangs here` }]);
	learn(s, typed('a', 40, 'Remember: Releases go out on Mondays after the tests have passed.'), [{ kind: 'decision', content: 'Releases go out on Mondays after the tests have passed' }]);
	s.capture({ ...summary('b', 60, 'x'), content: `## Key Decisions\n- Releases were moved to Thursdays\n\n${Array.from({ length: 34 }, (_, i) => `lamp${i} hangs here`).join(', ')}` });
	assert.equal(s.beginEvolution('compact:b:60')!.candidates.length, 32);
	const states = ['[in_progress] The release of Atlas waits for the tests', '[in_progress] The release of Atlas is waiting for the tests to pass'];
	learn(s, summary('c', 70, 'Progress\n### In Progress', ...states.map((state) => state.slice(14))));
	const ids = s.readMemories('/p').filter((m) => m.kind === 'project_state').map((m) => m.id);
	assert.equal(ids.length, 2, 'fixture');
	s.capture({ id: 'progress:c:1', scope: '/p', kind: 'progress', content: 'The release of Atlas went out.', createdAt: at(80), targets: ids });
	const seen = s.beginEvolution('progress:c:1')!;
	assert.deepEqual([seen.candidates.length, seen.twice, seen.unnamed], [2, undefined, undefined]);
}));

test('the request has the paragraph only then, and the call is taken to cost that much more', using(async (s) => {
	const host = { model: { provider: 'fake', id: 'model' } } as unknown as ExtensionContext;
	const ask = async (from: Source) => {
		let sent = '';
		s.capture(from);
		assert.equal(await evolve(s, from.id, host, AbortSignal.timeout(1000), async (_ctx, system) => { sent = system; return { model: 'fake/model', text: '{"memories":[]}' }; }), true);
		return sent;
	};
	const spent = (from: Source) => { s.capture(from); assert.ok(s.beginEvolution(from.id, false, undefined, undefined, 'p/m', { provider: 'p', pricing: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } }));
		return (s as unknown as { db: { prepare(q: string): { get(id: string): { usd: number } } } }).db.prepare('SELECT reserved_usd AS usd FROM model_calls WHERE source_id=?').get(from.id).usd; };
	learn(s, typed('a', 1, `Remember: ${SAID}.`), [preference(SAID)]);
	const once = await ask(typed('b', 10, `From now on ${NOW}.`)), cost = spent(typed('c', 11, `From now on ${NOW}.`));
	assert.equal(Math.round((spent(typed('c', -1, `From now on ${NOW}.`)) - cost) * 1e6), 300, 'learned late, it has the paragraph on what is newer');
	learn(s, summary('a', 2, 'Constraints & Preferences', DRAFT));
	const both = await ask(typed('b', 12, `From now on ${NOW}.`)), costs = spent(typed('c', 13, `From now on ${NOW}.`));
	assert.ok(both.startsWith(once));
	const more = both.slice(once.length), draft = Buffer.byteLength(JSON.stringify(s.readMemories('/p').find((m) => m.content.startsWith(DRAFT))));
	assert.match(more, /^\nTWICE: [^\n]+$/u);
	assert.ok(Buffer.byteLength(more) <= 500);
	assert.equal(Math.round((costs - cost) * 1e6), draft + 500);
	// Said in passing it asks for both just as well.
	assert.match(await ask({ ...typed('b', 14, 'Switch the Atlas repository to pnpm'), change: true }), /\nTWICE: [^\n]+\nIN PASSING: /u);
}));

test('a line of a summary that may not be learned: the reply names its draft as well, in its words or in others, and the draft goes (K56)', async () => {
	const OTHER = 'Packages of the Atlas repository come from pnpm', TUESDAY = 'Releases go out on Tuesdays';
	for (const [words, kind, heading] of [[NOW, 'preference', 'Constraints & Preferences'], [OTHER, 'preference', 'Constraints & Preferences'], [NOW, 'fact', 'Critical Context']] as const) for (const late of [false, true]) for (const first of [false, true]) await using((s) => {
		// What they typed holds against a summary; so does what came from a later conversation, against one learned late.
		learn(s, late ? summary('a', 20, 'x', SAID) : typed('a', 1, `Remember: ${SAID}.`), [preference(SAID)]);
		const both = [preference(words, SAID), { kind, content: words, names: NOW }];
		const { run } = learn(s, summary('b', 10, heading, NOW, TUESDAY), first ? both.reverse() : both);
		assert.deepEqual([run.drafts, run.twice, run.newer?.length], [true, undefined, late ? 1 : undefined]);
		assert.deepEqual(holds(s), [`${kind}: ${TUESDAY}`, `preference: ${SAID}`].sort(), 'another line of it is learned');
		const draft = records(s).find((m) => m.content === NOW && m.kind === kind)!;
		assert.deepEqual([draft.status, draft.conflictsWith], ['conflicted', [find(s, SAID)!.id]]);
	})();
});

test('named in its own words with nothing against it, a draft still holds; where the other record may be changed, one of the two is left', async () => {
	await using((s) => {
		learn(s, typed('a', 1, 'Remember: The Atlas repository has two owners.'), [preference('The Atlas repository has two owners')]);
		const { run } = learn(s, summary('b', 10, 'Constraints & Preferences', NOW), [preference(NOW, NOW)]);
		assert.equal(run.drafts, true);
		assert.deepEqual(holds(s), ['preference: The Atlas repository has two owners', `preference: ${NOW}`]);
	})();
	for (const words of [NOW, 'Packages of the Atlas repository come from pnpm']) for (const first of [false, true]) await using((s) => {
		learn(s, summary('a', 1, 'x', SAID), [preference(SAID)]);
		const both = [preference(words, SAID), preference(words, NOW)];
		learn(s, summary('b', 10, 'Constraints & Preferences', NOW), first ? both.reverse() : both);
		assert.deepEqual(holds(s), [`preference: ${words}`]);
	})();
});

test('the paragraph on drafts is in the request of a summary that has some beside other records, and in no other', using(async (s) => {
	const host = { model: { provider: 'fake', id: 'model' } } as unknown as ExtensionContext;
	const ask = async (from: Source) => {
		let sent = '';
		s.capture(from);
		assert.equal(await evolve(s, from.id, host, AbortSignal.timeout(1000), async (_ctx, system) => { sent = system; return { model: 'fake/model', text: '{"memories":[]}' }; }), true);
		return sent;
	};
	const alone = await ask(summary('a', 1, 'Key Decisions', NOW)), beside = await ask(summary('b', 2, 'Key Decisions', 'Releases go out on Tuesdays', 'The Atlas repository keeps its packages with pnpm in one place'));
	assert.ok(beside.startsWith(alone));
	const [drafts, same] = beside.slice(alone.length + 1).split('\n');
	assert.match(drafts!, /^DRAFTS: /u);
	assert.match(same!, /^SAME THING: /u);
	assert.ok(Buffer.byteLength(drafts!) <= 950 && Buffer.byteLength(same!) <= 700);
	// A conversation from before what stands now: most lines that may not be learned come from there.
	learn(s, typed('a', 9, `Remember: ${SAID}.`), [preference(SAID)]);
	assert.match(await ask(summary('b', 4, 'Key Decisions', NOW.replace('pnpm', 'yarn'))), /\nNEWER: [^\n]+\nTWICE: [^\n]+\nDRAFTS: [^\n]+\nSAME THING: [^\n]+$/u);
	// Prose files no draft, and a message none at all.
	for (const from of [{ ...summary('c', 3, 'x'), content: `The person and the agent talked. ${NOW}.` }, typed('c', 4, `Remember: ${NOW}.`)]) assert.ok(!(await ask(from)).includes('DRAFTS'));
}));
