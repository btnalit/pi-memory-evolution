import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { evolve } from './evolution.ts';
import type { Claim } from './extractor.ts';
import { MemoryStore, type DurableMemory, type Learnable, type Source } from './memory-store.ts';

// K48, K53, K54: one thing may be on record twice, as it was said and as a summary's draft in other words. A change has to
// reach both, or the old thing stands beside the new one. What may be the same is shown to the model; only the model tells.
const SAID = 'The Atlas repository installs packages with npm', DRAFT = 'npm is what installs packages in the Atlas repository', NOW = 'The Atlas repository installs packages with pnpm';
const at = (minute: number) => new Date(Date.parse('2026-05-01T10:00:00.000Z') + minute * 60_000).toISOString();
const using = (fn: (s: MemoryStore) => void | Promise<void>) => async () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-twice-')), s = new MemoryStore(dir);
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

test('another repository is another thing: left alone unless the reply names it', using((s) => {
	const other = 'npm is what installs packages in the Nimbus repository';
	twice(s, 'Constraints & Preferences');
	learn(s, summary('a', 3, 'Constraints & Preferences', other));
	learn(s, typed('b', 10, `From now on ${NOW}.`), [preference(NOW, SAID), preference(NOW, DRAFT)]);
	assert.deepEqual(holds(s), [`preference: ${NOW}`, `preference: ${other}`].sort());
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
	s.capture({ ...summary('c', 21, 'x'), content: 'The releases were moved to Thursdays by the group, as they had talked about for a long while.' });
	assert.equal(s.beginEvolution('compact:c:21')!.unnamed, undefined);
	const lines = Array.from({ length: 6 }, (_, i) => [`Area${i} of the house gets new lamps`, ...['oak', 'pine', 'elm'].map((wood) => `Area${i} ${wood} boards came from a mill nearby`)]);
	for (const [i, [, ...near]] of lines.entries()) for (const [j, content] of near.entries()) learn(s, typed('d', 30 + i * 4 + j, `Remember: ${content}.`), [{ kind: 'fact', content }]);
	const many = learn(s, summary('e', 90, 'Critical Context', ...lines.map(([line]) => line!)));
	assert.equal(many.run.unnamed!.length, 12);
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
	learn(s, summary('a', 2, 'Constraints & Preferences', DRAFT));
	const both = await ask(typed('b', 12, `From now on ${NOW}.`)), costs = spent(typed('c', 13, `From now on ${NOW}.`));
	assert.ok(both.startsWith(once));
	const more = both.slice(once.length), draft = Buffer.byteLength(JSON.stringify(s.readMemories('/p').find((m) => m.content.startsWith(DRAFT))));
	assert.match(more, /^\nTWICE: [^\n]+$/u);
	assert.ok(Buffer.byteLength(more) <= 500);
	assert.equal(Math.round((costs - cost) * 1e6), draft + 500);
}));
