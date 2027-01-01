import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import memoryEvolution from './index.ts';
import { evolve } from './memory/evolution.ts';
import type { Claim } from './memory/extractor.ts';
import { changeOfMind } from './memory/learning.ts';
import { MemoryStore, type Source } from './memory/memory-store.ts';
import { fingerprint } from './memory/privacy.ts';
import { openDatabase } from './memory/sqlite.ts';

// K60: the host tells by words that a passing remark may change something, and misses about four in ten. The summary of that
// conversation may not change what the person laid down either. But it tells that something is otherwise, and then the
// host looks for what the person typed about it and has that judged by itself, as the remark it is (K34).
const NPM = 'The Atlas repository installs packages with npm', PNPM = 'The Atlas repository installs packages with pnpm', DAY = 'Releases go out on Thursday';
const MISSED = 'pnpm is the one for installing, npm had its time';
const time = (minute: number) => Date.parse('2026-05-01T10:00:00.000Z') + minute * 60_000, at = (minute: number) => new Date(time(minute)).toISOString();
const using = (fn: (s: MemoryStore, dir: string) => void | Promise<void>) => async () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-heard-')), s = new MemoryStore(dir);
	try { await fn(s, dir); } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
};
const typed = (session: string, minute: number, content: string, more: Partial<Source> = {}): Source => ({ id: `user:${session}:${time(minute)}:${fingerprint(content)}`, scope: '/p', kind: 'user', content, createdAt: at(minute), ...more });
const words = (said: [number, string][]) => said.map(([minute, text]) => ({ text, at: time(minute) }));
/** The summary of a conversation in which the person typed those messages. */
const summed = (s: MemoryStore, session: string, minute: number, content: string, said: [number, string][], more: Partial<Source> = {}): Source => {
	const source: Source = { id: `compact:${session}:${minute}`, scope: '/p', kind: 'summary', content: `## Notes\n- ${content}.`, createdAt: at(minute), ...more };
	s.capture(source, { said: () => words(said), earliest: () => time(said[0]?.[0] ?? minute) });
	return source;
};
function learn(s: MemoryStore, id: string, claims: (Claim & { names?: string })[] = []) {
	const run = s.beginEvolution(id);
	assert.ok(run, id);
	s.finishEvolution(run, claims.map(({ names, ...claim }) => ({ ...claim, ...(names ? { replaces: run.candidates.find((m) => m.content === names)!.id } : {}) })), 'model');
	return run;
}
const say = (s: MemoryStore, source: Source, claims: (Claim & { names?: string })[] = []) => { s.capture(source); return learn(s, source.id, claims); };
const preference = (content: string, names?: string) => ({ kind: 'preference' as const, content, ...(names ? { names } : {}) });
const holds = (s: MemoryStore) => s.readMemories('/p').filter((m) => ['confirmed', 'provisional'].includes(m.status)).map((m) => m.content).sort();
const rows = (dir: string) => { const db = openDatabase(join(dir, 'memory.sqlite')); try { return db.prepare('SELECT data,state FROM sources ORDER BY rowid').all().map((r) => ({ ...JSON.parse(String(r.data)) as Source, state: String(r.state) })); } finally { db.close(); } };
const filed = (dir: string) => rows(dir).filter((r) => r.about);
/** What is kept of what they typed, by the summary it waits with. */
const kept = (dir: string) => { const db = openDatabase(join(dir, 'memory.sqlite')); try { return Object.fromEntries(db.prepare("SELECT key,value FROM metadata WHERE key LIKE 'typed:%'").all().map((r) => [String(r.key).slice(6), JSON.parse(String(r.value)) as { text: string; at: number }[]])); } finally { db.close(); } };

test('a change the host did not hear is found by the summary that tells of it, and made by what the person typed', using((s, dir) => {
	assert.equal(changeOfMind(MISSED), undefined);
	say(s, typed('a', 0, `Remember: ${NPM}.`), [preference(NPM)]); say(s, typed('a', 1, `Remember: ${DAY}.`), [preference(DAY)]);
	const sum = summed(s, 'b', 20, PNPM, [[10, 'Fix the login page.'], [11, MISSED], [12, 'Run the tests.']]);
	const run = learn(s, sum.id, [preference(PNPM, NPM)]);
	assert.equal(run.hears, true);
	assert.deepEqual(holds(s), [NPM, DAY].sort(), 'a summary still changes nothing by itself');
	const [found, ...more] = filed(dir);
	assert.deepEqual(more, []);
	assert.deepEqual([found!.id, found!.content, found!.createdAt, found!.change, found!.state], [typed('b', 11, MISSED).id, MISSED, at(11), true, 'pending']);
	assert.deepEqual(learn(s, found!.id, [preference(PNPM, NPM)]).candidates.map((m) => m.content), [NPM], 'nothing else is shown');
	assert.deepEqual(holds(s), [PNPM, DAY].sort());
	assert.deepEqual(kept(dir), {}, 'what was typed goes once it is learned');
	// The next summary of the conversation tells it again: nothing to look for.
	learn(s, summed(s, 'b', 30, PNPM, [[11, MISSED], [25, 'Commit it.']]).id);
	assert.equal(filed(dir).length, 1);
}));

test('only what the person said there themselves, since they last said the old thing, is looked at', using((s, dir) => {
	say(s, typed('a', 5, `Remember: ${NPM}.`), [preference(NPM)]);
	const none = (session: string, minute: number, said: [number, string][], more: Partial<Source> = {}) => { learn(s, summed(s, session, minute, PNPM, said, more).id, [preference(PNPM, NPM)]); assert.deepEqual(filed(dir), [], JSON.stringify(said)); };
	none('b', 20, [[10, 'Fix the login page.']]);
	none('c', 21, [[10, 'Is pnpm any good?']]);
	none('d', 22, [[10, 'pnpm 好用吗？']]);
	none('e', 23, [[10, 'Use pnpm for now.']]);
	none('e2', 23, [[10, '同事说 pnpm 更合适。']]);
	none('f', 24, [[10, '```\npnpm install\n```\nFix this.']]);
	none('g', 25, [[10, '> pnpm is what we use\n\nThey wrote that.']]);
	none('h', 26, [[1, MISSED]]);
	none('i', 27, [[10, MISSED]], { automated: true });
	s.capture(summed(s, 'j', 28, PNPM, [[10, MISSED]]));
	s.disownSessions(['j']);
	learn(s, 'compact:j:28', [preference(PNPM, NPM)]);
	assert.deepEqual(filed(dir), []);
	assert.deepEqual(holds(s), [NPM]);
}));

test('what a summary may change itself, or tells of no change, is not looked up, and the words of the old one lead nowhere while the new one has some', using((s, dir) => {
	const MIRROR = 'The Atlas repository takes its packages from the local mirror';
	say(s, typed('a', 0, `Remember: ${MIRROR}.`), [preference(MIRROR)]);
	learn(s, summed(s, 'b', 5, NPM, [[4, 'Fix the login page.']]).id, [preference(NPM)]);
	const run = learn(s, summed(s, 'c', 20, `${PNPM}, from the local mirror`, [[11, MISSED]]).id, [preference(PNPM, NPM)]);
	assert.equal(run.hears, true);
	assert.deepEqual([holds(s), filed(dir)], [[PNPM, MIRROR].sort(), []], 'from a summary, by a summary');
	learn(s, summed(s, 'd', 30, `${MIRROR}, still`, [[21, 'The local mirror takes its time today.']]).id, [preference(MIRROR, MIRROR)]);
	assert.deepEqual(filed(dir), [], 'the same again');
	// Said later elsewhere than all this summary tells of.
	s.capture({ id: 'compact:e:60', scope: '/p', kind: 'summary', content: '## Notes\n- Atlas packages come from the local mirror on Tuesdays.', createdAt: at(60) }, { said: () => words([[50, 'Tuesdays, the mirror is slow.']]), earliest: () => time(31), latest: () => time(32) });
	say(s, typed('a', 40, `Remember: ${MIRROR}.`), [preference(MIRROR)]);
	learn(s, 'compact:e:60', [preference('Atlas packages come from the local mirror on Tuesdays', MIRROR)]);
	assert.deepEqual(filed(dir), []);
	say(s, typed('a', 70, `Remember: ${NPM}.`), [preference(NPM, PNPM)]);
	learn(s, summed(s, 'f', 90, PNPM, [[80, 'The Atlas repository installs packages slowly today.'], [81, MISSED], [82, 'Atlas packages, all of the repository, were installed twice.']]).id, [preference(PNPM, NPM)]);
	assert.deepEqual(filed(dir).map((r) => r.content), [MISSED]);
}));

test('what they turned down is not looked up in other words either', using((s, dir) => {
	say(s, typed('a', 0, `Remember: ${NPM}.`), [preference(NPM)]); say(s, typed('a', 1, `Remember: ${PNPM}.`), [preference(PNPM)]);
	s.act(s.readMemories('/p').find((m) => m.content === PNPM)!.id, 'forget');
	learn(s, summed(s, 'b', 20, 'Atlas moved over to the faster installer, npm is gone', [[11, 'The faster installer with the content store, pnpm, for good']]).id, [preference(PNPM, NPM)]);
	assert.deepEqual(filed(dir), []);
}));

test('the line a change was read from tells where to look when the record is in another language', async () => {
	const OLD = 'MySQL for Atlas staging', NEW = 'Postgres for Atlas staging', said = '演示环境都上 PG';
	for (const [line, names] of [['Atlas 演示环境用 Postgres', false], ['演示环境换成 Postgres', true]] as const) await using((s, dir) => {
		say(s, typed('a', 0, `Remember: ${OLD}.`), [preference(OLD)]);
		// What says no to another word of that line ("leave it as it is") is not looked at, and takes nothing said before it along.
		const sum = summed(s, 'b', 20, line, [[9, 'The MySQL dump is big.'], [10, 'The Atlas login page is broken.'], [11, said], [12, '演示环境别动']], { content: `## Goal\nAtlas staging, MySQL\n\n## Key Decisions\n- ${line}` }), run = s.beginEvolution(sum.id)!;
		const draft = run.memories.find((m) => m.sourceEntryId === sum.id)!, old = run.candidates.find((m) => m.content === OLD);
		assert.ok(draft && old, line);
		s.finishEvolution(run, [{ ...preference(NEW), replaces: old.id }, ...(names ? [{ ...preference(NEW), kind: draft.kind, replaces: draft.id }] : [])], 'model');
		assert.deepEqual(filed(dir).map((r) => r.content), [said], line);
	})();
});

test('of many messages that may be meant the closest are looked up, two for a change, and the last word on it after those', async () => {
	const SPACES = `${PNPM} workspaces`, both = 'pnpm workspaces it is', old = 'Atlas packages come by pnpm';
	const closest = (said: [number, string][], expected: string[], claim = SPACES) => using((s, dir) => {
		say(s, typed('a', 0, `Remember: ${NPM}.`), [preference(NPM)]);
		learn(s, summed(s, 'b', 20, claim, said).id, [preference(claim, NPM)]);
		assert.deepEqual(filed(dir).map((r) => r.content).sort(), expected.sort());
	})();
	await closest([[10, both], [11, 'pnpm has finished'], [12, 'pnpm looks fine']], [both, 'pnpm looks fine']);
	await closest([[9, both], [10, old], [11, 'pnpm has finished'], [12, 'pnpm looks fine']], [both, old, 'pnpm looks fine']);
	await closest([[10, '刚才想好了，pnpm']], ['刚才想好了，pnpm'], PNPM);
	await closest([[10, 'npm had its time'], [11, 'Fix the login page.']], ['npm had its time'], PNPM);
	await closest([[10, 'pnpm it is, and do not tell me that pnpm is slow']], ['pnpm it is, and do not tell me that pnpm is slow'], PNPM);
	await using((s, dir) => {
		say(s, typed('a', 0, `Remember: ${NPM}.`), [preference(NPM)]);
		learn(s, summed(s, 'c', 5, `${PNPM} when the login page is built`, []).id, [preference(`${PNPM} when the login page is built`)]);
		learn(s, summed(s, 'b', 20, PNPM, [[10, 'npm had its time'], [11, 'Fix the login page.']]).id, [preference(PNPM, NPM)]);
		assert.deepEqual(filed(dir).map((r) => r.content), ['npm had its time'], 'by this summary, not by what another one left');
	})();
	await using((s, dir) => {
		const NINE = 'The standup begins at nine', TEN = 'The standup begins at ten', MONDAY = 'Releases go out on Monday';
		for (const [i, was] of [NPM, DAY, NINE].entries()) say(s, typed('a', i, `Remember: ${was}.`), [preference(was)]);
		const sum = summed(s, 'b', 30, `${PNPM}.\n- ${MONDAY}.\n- ${TEN}`, [[10, 'pnpm it is, and Monday for the releases'], [11, 'pnpm does it'], [12, 'Monday does it'], [13, 'The standup at ten'], [14, 'Ten for the standup'], [15, 'Thursday was fine'], [16, 'Nine minutes left']]);
		learn(s, sum.id, [preference(PNPM, NPM), preference(MONDAY, DAY), preference(TEN, NINE)]);
		assert.deepEqual(filed(dir).map((r) => [r.content, r.about!.length]).sort(), [['Monday does it', 1], ['pnpm does it', 1], ['pnpm it is, and Monday for the releases', 2], ['Thursday was fine', 1], ['Nine minutes left', 1], ['Ten for the standup', 1]].sort(), 'six for one summary');
	})();
});

test('taken back in words no list knows, which the summary missed: what they said last holds, whichever is learned from first', async () => {
	const back = 'Scratch that, npm stays', errand = 'Delete the npm lockfile';
	for (const order of ['newest first', 'oldest first', 'an errand']) await using((s, dir) => {
		say(s, typed('a', 0, `Remember: ${NPM}.`), [preference(NPM)]);
		const last = order === 'an errand' ? errand : back;
		learn(s, summed(s, 'b', 20, PNPM, [[9, 'npm is slow today'], [10, MISSED], [11, 'The npm cache is full'], [12, last], [13, 'Run the tests.']]).id, [preference(PNPM, NPM)]);
		assert.deepEqual(filed(dir).map((r) => r.content), [last, MISSED]);
		assert.equal(s.pending('/p', 'auto'), typed('b', 12, last).id, 'the last one first');
		if (order === 'newest first') {
			learn(s, typed('b', 12, last).id, [preference(NPM, NPM)]);
			assert.equal(s.beginEvolution(typed('b', 10, MISSED).id), undefined, 'said again since: nothing left to ask');
			assert.deepEqual(holds(s), [NPM]);
		} else if (order === 'oldest first') {
			learn(s, typed('b', 10, MISSED).id, [preference(PNPM, NPM)]); learn(s, typed('b', 12, last).id, [preference(NPM, PNPM)]);
			assert.deepEqual(holds(s), [NPM]);
		} else {
			learn(s, typed('b', 12, last).id); learn(s, typed('b', 10, MISSED).id, [preference(PNPM, NPM)]);
			assert.deepEqual(holds(s), [PNPM], 'it only touched on the old one');
		}
	})();
});

test('a message that taught nothing is asked about once more, one that did is not', using((s, dir) => {
	say(s, typed('a', 0, `Remember: ${NPM}.`), [preference(NPM)]); say(s, typed('a', 1, `Remember: ${DAY}.`), [preference(DAY)]);
	const mute = typed('b', 10, 'We use pnpm now.', { change: true });
	say(s, mute);
	learn(s, summed(s, 'b', 20, PNPM, [[10, mute.content]]).id, [preference(PNPM, NPM)]);
	assert.deepEqual(filed(dir).map((r) => [r.id, r.state]), [[mute.id, 'pending']]);
	learn(s, mute.id);
	learn(s, summed(s, 'b', 30, `${PNPM} now`, [[10, mute.content]]).id, [preference(`${PNPM} now`, NPM)]);
	assert.deepEqual(filed(dir).map((r) => r.state), ['done'], 'once');
	const taught = typed('c', 40, 'We ship at noon on Mondays now.', { change: true });
	s.capture(taught);
	const run = s.beginEvolution(taught.id)!;
	s.undo(s.finishEvolution(run, [{ kind: 'preference', content: 'Shipping happens at noon on Mondays', replaces: run.candidates.find((m) => m.content === DAY)!.id }], 'model'));
	assert.deepEqual(holds(s), [NPM, DAY].sort());
	learn(s, summed(s, 'c', 50, 'Releases go out on another day, the Monday train', [[40, taught.content]]).id, [preference('Releases go out on another day, the Monday train', DAY)]);
	assert.deepEqual(filed(dir).map((r) => r.id), [mute.id], 'the person undid it');
}));

test('a message with a cue that taught nothing is asked about once more as a remark in passing, with calls of its own', using((s, dir) => {
	say(s, typed('a', 0, `Remember: ${NPM}.`), [preference(NPM)]);
	const cued = typed('b', 10, 'From now on pnpm does the installing.'), calls = () => { const db = openDatabase(join(dir, 'memory.sqlite')); try { return { ...db.prepare('SELECT calls,call_models FROM sources WHERE id=?').get(cued.id) }; } finally { db.close(); } };
	s.capture(cued);
	s.finishEvolution(s.beginEvolution(cued.id, 'auto', undefined, Date.now(), 'test/m')!, [], 'test/m');
	assert.deepEqual(calls(), { calls: 1, call_models: '["test/m"]' });
	learn(s, summed(s, 'b', 20, `${PNPM} now`, [[10, cued.content]]).id, [preference(`${PNPM} now`, NPM)]);
	assert.deepEqual(filed(dir).map((r) => [r.id, r.change, r.state]), [[cued.id, true, 'pending']]);
	assert.deepEqual(calls(), { calls: 0, call_models: '[]' });
	// What was typed for another project is that one's, and no host says what a message was looked up for.
	const there = typed('c', 30, MISSED, { scope: '/q' });
	s.capture({ ...there, about: ['x'] });
	assert.throws(() => s.capture({ ...typed('c', 31, MISSED), about: [] }), /Invalid memory source/u);
	learn(s, summed(s, 'c', 40, `${PNPM} for good`, [[30, MISSED]]).id, [preference(`${PNPM} for good`, NPM)]);
	assert.deepEqual(filed(dir).map((r) => r.id), [cued.id]);
	// Nor is one that is being learned from right now changed under that call.
	const now = typed('d', 50, 'pnpm from today on.');
	s.capture(now);
	assert.ok(s.beginEvolution(now.id));
	learn(s, summed(s, 'd', 60, `${PNPM} always`, [[50, now.content]]).id, [preference(`${PNPM} always`, NPM)]);
	assert.deepEqual(filed(dir).map((r) => r.id), [cued.id]);
}));

test('a message still waiting is shown the record, and one whose record is gone needs no call', using((s, dir) => {
	say(s, typed('a', 0, `Remember: ${NPM}.`), [preference(NPM)]);
	const waiting = typed('b', 10, 'pnpm from today on. And keep answers short.');
	s.capture(waiting);
	learn(s, summed(s, 'b', 20, PNPM, [[10, waiting.content]]).id, [preference(PNPM, NPM)]);
	const [row] = filed(dir);
	assert.deepEqual([row!.id, row!.change, row!.about?.length], [waiting.id, undefined, 1], 'it goes on as what it is');
	learn(s, waiting.id, [preference(PNPM, NPM), preference('Answers are kept short')]);
	assert.deepEqual(holds(s), ['Answers are kept short', PNPM].sort());
	say(s, typed('c', 30, `Remember: ${DAY}.`), [preference(DAY)]);
	learn(s, summed(s, 'd', 50, 'Releases go out on Monday', [[40, 'Monday is release day, all agreed']]).id, [preference('Releases go out on Monday', DAY)]);
	const last = filed(dir).at(-1)!;
	assert.equal(last.content, 'Monday is release day, all agreed');
	s.act(s.readMemories('/p').find((m) => m.content === DAY)!.id, 'forget');
	assert.equal(s.beginEvolution(last.id), undefined);
	assert.equal(rows(dir).find((r) => r.id === last.id)!.state, 'done');
	// One with something of its own to say is learned from all the same.
	const NINE = 'The standup begins at nine', TEN = 'The standup begins at ten', more = typed('f', 70, 'From now on ten is when the standup begins. And keep commit titles short.');
	say(s, typed('e', 60, `Remember: ${NINE}.`), [preference(NINE)]);
	s.capture(more);
	learn(s, summed(s, 'f', 80, TEN, [[70, more.content]]).id, [preference(TEN, NINE)]);
	s.act(s.readMemories('/p').find((m) => m.content === NINE)!.id, 'forget');
	learn(s, more.id, [preference('Commit titles are kept short')]);
	assert.ok(holds(s).includes('Commit titles are kept short'));
}));

test('what a message was looked up for is shown first, whatever else it names, and is all that it waits for', using((s, dir) => {
	const other = 'Use pnpm for installing';
	say(s, typed('a', 0, `Remember: ${NPM}.`), [preference(NPM)]);
	for (let i = 0; i < 33; i++) say(s, typed('a', 1 + i / 100, `Remember: ${other} ${i}.`), [preference(`${other} ${i}`)]);
	const look = (session: string, minute: number, said = MISSED) => { learn(s, summed(s, session, minute, PNPM, [[minute - 1, said]]).id, [preference(PNPM, NPM)]); return filed(dir).at(-1)!.id; };
	const shown = s.beginEvolution(look('b', 20))!;
	assert.equal(shown.candidates[0]!.content, NPM);
	s.finishEvolution(shown, [], 'model');
	const named = s.beginEvolution(look('d', 25, 'The Atlas repository installs packages by pnpm, npm had its time'))!;
	assert.equal(named.candidates.filter((m) => m.content === NPM).length, 1, 'once, though it is named as well');
	s.finishEvolution(named, [], 'model');
	const last = look('c', 30), ask = (answer: true | undefined) => s.beginEvolution(last, 'auto', undefined, Date.now(), undefined, undefined, () => answer);
	assert.equal(ask(undefined), undefined, 'the host has not said yet whether that one may be sent');
	assert.equal(rows(dir).find((r) => r.id === last)!.state, 'pending');
	s.act(s.readMemories('/p').find((m) => m.content === NPM)!.id, 'forget');
	// For a host that filters, too: the others are no reason to wait.
	assert.equal(ask(true), undefined);
	assert.equal(rows(dir).find((r) => r.id === last)!.state, 'done');
}));

test('a message that waits with more to say is still shown what it does not name', using((s) => {
	const ENGLISH = 'Replies are written in English', both = typed('b', 10, 'From now on pnpm, and answer me in Chinese.');
	say(s, typed('a', 0, `Remember: ${NPM}.`), [preference(NPM)]); say(s, typed('a', 1, `Remember: ${ENGLISH}.`), [preference(ENGLISH)]);
	s.capture(both);
	learn(s, summed(s, 'b', 20, PNPM, [[10, both.content]]).id, [preference(PNPM, NPM)]);
	assert.deepEqual(learn(s, both.id).candidates.map((m) => m.content).sort(), [ENGLISH, NPM].sort());
}));

test('of two things they said there the last one holds, whichever is learned from first', async () => {
	const YARN = 'The Atlas repository installs packages with yarn', LAST = 'yarn is the one for installing, that is final';
	for (const late of [false, true]) await using((s, dir) => {
		say(s, typed('a', 0, `Remember: ${NPM}.`), [preference(NPM)]);
		learn(s, summed(s, 'b', 20, `${YARN}, not pnpm`, [[11, MISSED], [13, LAST]]).id, [preference(`${YARN}, not pnpm`, NPM)]);
		const [last, first] = filed(dir);
		assert.deepEqual([last!.content, first!.content], [LAST, MISSED]);
		if (late) { learn(s, first!.id, [preference(PNPM, NPM)]); learn(s, last!.id, [preference(YARN, PNPM)]); }
		else { learn(s, last!.id, [preference(YARN, NPM)]); assert.equal(s.beginEvolution(first!.id), undefined, 'nothing left to ask'); }
		assert.deepEqual(holds(s), [YARN]);
	})();
});

test('who says no to the new one means the old one, whatever they said of it before that', async () => {
	for (const no of ['Do not use pnpm for installing here.', 'No pnpm please, npm stays for Atlas.', '别用 pnpm 装包，npm 不变。', 'Run pnpm install in the Atlas repository.']) await using((s, dir) => {
		say(s, typed('a', 0, `Remember: ${NPM}.`), [preference(NPM)]);
		learn(s, summed(s, 'b', 20, PNPM, [[10, 'Fix the login page.'], [12, no]]).id, [preference(PNPM, NPM)]);
		assert.deepEqual(filed(dir), [], no);
	})();
	await using((s, dir) => {
		say(s, typed('a', 0, `Remember: ${NPM}.`), [preference(NPM)]);
		learn(s, summed(s, 'b', 20, PNPM, [[10, MISSED], [12, 'No pnpm please, npm stays for Atlas.']]).id, [preference(PNPM, NPM)]);
		assert.deepEqual(filed(dir), []);
		learn(s, summed(s, 'c', 40, PNPM, [[30, 'No pnpm please, npm stays for Atlas.'], [32, MISSED]]).id, [preference(PNPM, NPM)]);
		assert.deepEqual(filed(dir).map((r) => r.content), [MISSED], 'and the other way round');
	})();
});

test('a line that tells of other things too does not lead to what they typed about those', async () => {
	const other: [number, string][] = [[10, 'Fix the login page, the checkout tests fail there.'], [12, 'Run the checkout tests on the login page again.'], [13, 'Now fix the checkout page tests too.']];
	for (const line of [`Fixed the login page and the checkout tests; ${PNPM} now`, '修好了登录页和结账测试，Atlas 仓库改用 pnpm 装包']) await using((s, dir) => {
		say(s, typed('a', 0, `Remember: ${NPM}.`), [preference(NPM)]);
		learn(s, summed(s, 'b', 20, line, [other[0]!, [11, MISSED], ...other.slice(1)], { content: `## Progress\n- ${line}.` }).id, [preference(PNPM, NPM)]);
		assert.deepEqual(filed(dir).map((r) => r.content), [MISSED]);
	})();
});

test('what they forgot since is not asked about, though it was typed there', using((s, dir) => {
	const YARN = 'All repositories install packages with yarn', WAS = 'From the mirror, the Atlas repository installs packages with npm';
	say(s, typed('a', 0, `Remember: ${YARN}.`), [preference(YARN)]); say(s, typed('a', 1, `Remember: ${NPM}.`), [preference(NPM)]);
	s.act(s.readMemories('/p').find((m) => m.content === NPM)!.id, 'forget');
	const mirror = 'All repositories take their packages from the local mirror';
	learn(s, summed(s, 'b', 20, mirror, [[11, WAS]]).id, [preference(mirror, YARN)]);
	assert.equal(filed(dir).length, 1);
	assert.equal(s.beginEvolution(filed(dir)[0]!.id), undefined, 'done without a call');
	assert.ok(!holds(s).includes(NPM));
}));

test('what was typed is kept small, goes to no model, and is in no export', using(async (s, dir) => {
	say(s, typed('a', 0, `Remember: ${NPM}.`), [preference(NPM)]);
	const long = `${'A long report of what happened. '.repeat(30)}\n\nWe use pnpm now.`, paste = `${'x'.repeat(500)}\n\nmore of it`;
	const secret = `sk-ant-${'abcdefghij'.repeat(4)}`, pasted = `We use pnpm now, see:\n\`\`\`\n${'log line\n'.repeat(80)}\`\`\``;
	const sum = summed(s, 'b', 20, PNPM, [[8, `token ${secret} is mine`], [9, `We use pnpm now.\n\n${'A long report of what happened. '.repeat(30)}`], [10, long], [10.5, `We use pnpm now: ${'so it goes, '.repeat(40)}`], [11, paste], [11.5, pasted], [12, MISSED]]);
	const own = kept(dir)[sum.id]!;
	assert.deepEqual(own.slice(1).map((t) => t.text), ['We use pnpm now.', 'We use pnpm now.', 'We use pnpm now, see:', MISSED]);
	assert.match(own[0]!.text, /REDACTED/u); assert.doesNotMatch(own[0]!.text, /abcdefghij/u);
	assert.ok(!JSON.stringify(s.exportData()).includes(MISSED));
	assert.ok(!JSON.stringify(rows(dir)).includes(MISSED), 'not with the source either: an older release sends that as it is');
	let sent = '';
	assert.equal(await evolve(s, sum.id, { model: { provider: 'test', id: 'm' } } as unknown as ExtensionContext, new AbortController().signal, async (_c, prompt, input) => { sent = prompt + input; return { model: 'test/m', text: '{"memories":[]}' }; }), true);
	assert.ok(sent.includes('THEIR CHANGES') && !sent.includes(MISSED));
	const { id } = summed(s, 'c', 40, DAY, Array.from({ length: 200 }, (_, i): [number, string] => [21 + i / 100, `Message ${i} ${'word '.repeat(40)}`]));
	assert.ok(Buffer.byteLength(JSON.stringify(kept(dir)[id])) < 12_000);
	assert.match(kept(dir)[id]!.at(-1)!.text, /^Message 199 /);
	s.erase();
	assert.deepEqual(kept(dir), {});
}));

test('where nothing stands that a summary may not change, nothing typed is kept', using((s, dir) => {
	summed(s, 'b', 20, PNPM, [[11, MISSED]]);
	assert.deepEqual(kept(dir), {});
	s.capture(typed('a', 0, `Remember: ${NPM}.`));
	const { id } = summed(s, 'c', 30, PNPM, [[21, MISSED]]);
	assert.equal(kept(dir)[id]!.length, 1, 'one may stand once what waits is learned');
	assert.equal(s.beginEvolution(id)!.hears, undefined, 'but none does yet');
}));

test('from the conversation itself: the compaction tells of it, and the change is learned without another word from the person', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-heard-')), stateDir = join(dir, 'state'), hooks = new Map<string, (event: object, ctx: unknown) => unknown>(), inputs: { source: Source; existing: { id: string; content: string }[] }[] = [];
	const branch: object[] = []; let clock = Date.now() - 3_600_000;
	const model = { provider: 'p', id: 'main', input: ['text'], contextWindow: 128_000, maxTokens: 4096, api: 'openai-completions' };
	const ctx = { hasUI: true, mode: 'tui', cwd: dir, ui: { notify() {} }, isIdle: () => true, model, modelRegistry: { getAvailable: () => [model] }, sessionManager: { getSessionId: () => 's', getBranch: () => branch, getEntries: () => branch, buildContextEntries: () => branch } };
	await memoryEvolution({ on: (e: string, h: never) => hooks.set(e, h), registerTool() {}, registerCommand() {} } as unknown as ExtensionAPI, { stateDir, env: {}, tty: { stdin: true, stdout: true }, pollMs: 10, idlePollMs: 5, complete: async (_c, _p, input) => {
		const data = JSON.parse(input) as (typeof inputs)[number]; inputs.push(data);
		const old = data.existing.find((m) => m.content === NPM);
		return { model: 'p/main', text: JSON.stringify({ memories: data.source.content.startsWith('Remember') ? [preference(NPM)] : old && /pnpm/u.test(data.source.content) ? [{ ...preference(PNPM), replaces: old.id }] : [] }) };
	} });
	const turn = async (text: string) => {
		await hooks.get('input')!({ text, source: 'interactive' }, ctx); await hooks.get('before_agent_start')!({ prompt: text, systemPrompt: 'S' }, ctx);
		const message = { role: 'user', content: text, timestamp: clock += 1000 };
		branch.push({ type: 'message', id: `e${branch.length}`, timestamp: new Date(clock).toISOString(), message });
		await hooks.get('agent_end')!({ messages: [message] }, ctx); await hooks.get('agent_settled')!({}, ctx);
	};
	const until = async (content: string) => { for (let i = 0; i < 200; i++) { const s = new MemoryStore(stateDir); try { if (s.readMemories().some((m) => m.content === content && m.status === 'provisional' && m.evidence?.basis === 'user_statement')) return true; } finally { s.close(); } await new Promise((r) => setTimeout(r, 10)); } return false; };
	try {
		await hooks.get('session_start')!({}, ctx);
		await turn(`Remember: ${NPM}.`); assert.ok(await until(NPM));
		await turn('Fix the login page.'); await turn(MISSED); await turn('Run the tests.');
		assert.equal(inputs.length, 1, 'nothing marks it');
		const entry = { type: 'compaction', id: 'c1', summary: `## Key Decisions\n- ${PNPM}.`, timestamp: new Date(clock += 1000).toISOString() };
		branch.push(entry); await hooks.get('session_compact')!({ compactionEntry: entry }, ctx);
		assert.ok(await until(PNPM));
		assert.deepEqual(inputs.slice(1).map((i) => [i.source.kind, i.source.content.includes(MISSED), 'typed' in i.source || 'about' in i.source]), [['summary', false, false], ['user', true, false]], 'two calls, and one of them only for the change');
	} finally { await hooks.get('session_shutdown')!({ reason: 'quit' }, ctx); rmSync(dir, { recursive: true, force: true }); }
});
