import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { MemoryStore, type DurableMemory, type EvolutionRun, type Source } from './memory-store.ts';
import type { Claim } from './extractor.ts';
import { evolve } from './evolution.ts';
import { fingerprint } from './privacy.ts';

// F46: what the person said last holds, in the same words as in others, and what they turned down comes back only when they
// say it again. orders.test.ts goes through the orders of their acts; here is how it is done, and what those orders leave out.

const HOUR = 3_600_000;
const NPM = 'Install packages with npm in the Atlas repository.', PNPM = 'Install packages with pnpm in the Atlas repository.';
type Options = NonNullable<Parameters<MemoryStore['capture']>[1]>;
interface Hand {
	s: MemoryStore;
	/** A message of the person's, learned from as `claims`; `replaces` is given as a record. */
	say: (id: string, content: string, claims?: readonly string[], replaces?: DurableMemory, extra?: Partial<Source>) => EvolutionRun | undefined;
	/** A summary of a conversation that began just now, or when `options` says. */
	sum: (id: string, content: string, claims?: readonly string[], replaces?: DurableMemory, options?: Options & { extra?: Partial<Source> }) => EvolutionRun | undefined;
	later: <T>(write: () => T) => T;
	of: (content: string) => DurableMemory | undefined;
	inUse: () => string[];
	stored: (id: string) => Source & { state: string };
}
const using = (fn: (h: Hand) => void | Promise<void>) => async (t: TestContext) => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-changed-back-'));
	let clock = Date.parse('2026-06-01T08:00:00Z');
	t.mock.timers.enable({ apis: ['Date'], now: clock });
	const s = new MemoryStore(dir);
	const later = <T>(write: () => T): T => { t.mock.timers.setTime(clock += HOUR); return write(); };
	const learn = (source: Omit<Source, 'createdAt' | 'scope'> & { createdAt?: string }, options: Options, claims: readonly string[] | undefined, replaces?: DurableMemory) => later(() => {
		assert.ok(s.capture({ scope: '/p', createdAt: new Date().toISOString(), ...source }, options));
		if (!claims) return undefined;
		const run = s.beginEvolution(source.id, true);
		if (run) s.finishEvolution(run, claims.map((content): Claim => ({ kind: 'preference', content, ...(replaces ? { replaces: replaces.id } : {}) })), 'model');
		return run;
	});
	const h: Hand = { s, later,
		say: (id, content, claims, replaces, extra) => learn({ id, kind: 'user', content, ...extra }, {}, claims, replaces),
		sum: (id, content, claims, replaces, { extra, ...options } = {}) => learn({ id, kind: 'summary', content: `## Notes\n${content}`, ...extra }, { earliest: () => Date.now() - 60_000, ...options }, claims, replaces),
		of: (content) => s.readMemories().find((m) => m.content === content),
		inUse: () => s.readMemories().filter((m) => m.status === 'provisional' || m.status === 'confirmed').map((m) => m.content).sort(),
		stored: (id) => { const row = (s as unknown as { db: { prepare(q: string): { get(id: string): Record<string, unknown> } } }).db.prepare('SELECT data,state FROM sources WHERE id=?').get(id); return { ...JSON.parse(String(row.data)), state: row.state }; } };
	try { await fn(h); } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
};

test('said again in the same words the record stands again as one newly said, and an undo puts it aside again', using(({ s, say, of, inUse, later }) => {
	say('user:a:1', NPM, [NPM]);
	const first = of(NPM)!;
	say('user:b:1', `From now on: ${PNPM}`, [PNPM], first);
	assert.deepEqual([inUse(), of(NPM)!.supersededBy], [[PNPM], of(PNPM)!.id]);
	say('user:c:1', `From now on: ${NPM}`, [NPM], of(PNPM));
	const back = of(NPM)!;
	assert.deepEqual(inUse(), [NPM]);
	assert.deepEqual([back.id, back.createdAt, back.sourceEntryId, back.supersededBy, back.seen?.map(([session]) => session)], [first.id, first.createdAt, 'user:c:1', undefined, undefined], 'the same record, said in the session it is from now and no other');
	assert.equal(of(PNPM)!.supersededBy, back.id);
	const blocked = () => (s as unknown as { db: { prepare(q: string): { all(): { hash: string }[] } } }).db.prepare('SELECT hash FROM blocked').all().map((row) => row.hash);
	assert.deepEqual(blocked(), [fingerprint(PNPM)], 'its text is no longer kept out, that of the other is');
	later(() => s.undo(s.history()[0]!.id));
	assert.deepEqual(inUse(), [PNPM]);
}));

test('only the person brings back what they turned down: no program, no session that is not theirs, no summary of what they did not say', using(({ s, say, sum, of, inUse, later }) => {
	say('user:a:1', NPM, [NPM]);
	later(() => s.act(of(NPM)!.id, 'forget'));
	const OTHER = 'Packages of the Atlas repository are installed with npm.';
	for (const text of [NPM, OTHER]) {
		say(`user:bot:${text.length}`, text, [NPM], undefined, { automated: true });
		sum(`compact:bot:${text.length}`, text, [NPM], undefined, { said: () => [{ text, at: Date.now() - 1000 }], extra: { automated: true } });
		sum(`compact:new:${text.length}`, text, [NPM]);
		sum(`compact:old:${text.length}`, text, [NPM], undefined, { earliest: () => -Infinity });
	}
	say('user:guest:0', 'Order toner.', []);
	later(() => s.disownSessions(['guest']));
	say('user:guest:1', NPM, [NPM]);
	sum('compact:guest:1', NPM, [NPM], undefined, { said: () => [{ text: NPM, at: Date.now() - 1000 }] });
	sum('compact:new:9', OTHER, [OTHER]);
	assert.deepEqual(inUse(), [], 'nor did what was typed in the other session make a summary of a third one good');
	sum('compact:new:10', OTHER, [NPM], undefined, { said: () => [{ text: 'Well, install the packages of Atlas with npm after all.', at: Date.now() - 1000 }] });
	assert.deepEqual(inUse(), [NPM]);
}));

test('said again in a conversation that had it from before: only what was typed after they turned it down counts, and a second forget takes that back too', using(({ s, say, sum, of, inUse, later, stored }) => {
	const before = Date.now(), old = { earliest: () => before - HOUR }, SAID = 'Install the packages of the Atlas repository with npm again.', SUMMED = 'Packages in the Atlas repository are installed by npm.';
	say('user:a:1', NPM, [NPM]);
	later(() => s.act(of(NPM)!.id, 'forget'));
	const forgotten = Date.now();
	sum('compact:a:1', SUMMED, [NPM], undefined, { ...old, said: () => [{ text: SAID, at: forgotten - 1 }] });
	assert.deepEqual([inUse(), stored('compact:a:1').again], [[], undefined]);
	sum('compact:a:2', SUMMED, [NPM], undefined, { ...old, said: () => [{ text: SAID, at: forgotten + 1 }] });
	assert.deepEqual([inUse(), stored('compact:a:2').again], [[NPM], [fingerprint(NPM)]]);
	later(() => s.act(of(NPM)!.id, 'forget'));
	sum('compact:a:3', SUMMED, [NPM], undefined, { ...old, said: () => [{ text: SAID, at: forgotten + 1 }] });
	assert.deepEqual([inUse(), stored('compact:a:3').again], [[], undefined]);
	assert.equal(stored('compact:a:3').state, 'done', 'with nothing else in it');
}));

test('the record in words of another language stays away as well: what is learned is looked at, not only what it is learned from', using(({ s, say, sum, of, inUse, later }) => {
	say('user:a:1', NPM, [NPM]);
	later(() => s.act(of(NPM)!.id, 'forget'));
	const run = sum('compact:b:1', '- Atlas 仓库里一律用 npm 装包\n- 每周二发版', ['Releases go out on Tuesdays.', NPM, 'Packages in the Atlas repository are installed with npm.']);
	assert.match(run!.source.content, /npm/u, 'fixture: the line itself does not show it');
	assert.deepEqual(inUse(), ['Releases go out on Tuesdays.']);
	assert.match(s.history()[0]!.reason, /out of date=2/u);
	// Nor in the place of what stands.
	sum('compact:c:1', PNPM, [PNPM], undefined, { said: () => [{ text: PNPM, at: Date.now() - 1000 }] });
	sum('compact:d:1', `- Atlas 仓库里一律用 npm 装包\n- ${PNPM}`, ['Packages in the Atlas repository are installed with npm.'], of(PNPM));
	assert.deepEqual(inUse(), [PNPM, 'Releases go out on Tuesdays.']);
}));

test('said again in one origin it is still turned down in another, and said again in a session that is not theirs it is not said again', using(({ s, say, sum, of, inUse, later }) => {
	const q = (id: string, kind: 'user' | 'summary', content: string, claim: string) => later(() => { s.capture({ id, scope: '/q', kind, content, createdAt: new Date().toISOString() }); const run = s.beginEvolution(id, true); if (run) s.finishEvolution(run, [{ kind: 'preference', content: claim }], 'model'); });
	const inQ = () => s.readMemories().filter((m) => m.scope === '/q' && m.status === 'provisional').map((m) => m.content), OTHER = 'Packages in the Atlas repository are installed with npm.';
	say('user:a:1', NPM, [NPM]);
	q('user:q:1', 'user', NPM, NPM);
	for (const m of s.readMemories()) later(() => s.act(m.id, 'forget'));
	assert.deepEqual([inUse(), inQ()], [[], []]);
	say('user:b:1', NPM, [NPM]);
	q('compact:r:1', 'summary', `## Notes\n${OTHER}`, OTHER);
	assert.deepEqual([inUse(), inQ()], [[NPM], []]);
	later(() => s.disownSessions(['b']));
	sum('compact:c:1', OTHER, [OTHER]);
	assert.deepEqual(inUse().filter((content) => content === OTHER), []);
}));

test('what they settle on instead, in passing, is learned though it shares most words with what they forgot; not what only the summary says', using(({ s, say, sum, of, inUse, later, stored }) => {
	const SUMMED = '- Atlas 仓库改用 pnpm 装包，Node 20', NODE = 'Install packages with npm in the Atlas repository, on Node 20.';
	const passing = (text: string) => ({ said: () => [{ text, at: Date.now() - 1000 }] });
	say('user:a:1', NPM, [NPM]);
	later(() => s.act(of(NPM)!.id, 'forget'));
	sum('compact:b:1', SUMMED, [PNPM], undefined, passing('看看 Atlas 仓库的日志'));
	assert.deepEqual([inUse(), stored('compact:b:1').settled], [[], undefined]);
	// The word they chose counts, not any other the summary has.
	sum('compact:c:1', SUMMED, [NODE, PNPM], undefined, passing('改用 pnpm'));
	assert.deepEqual([inUse(), stored('compact:c:1').settled], [[PNPM], [fingerprint('pnpm')]]);
	// Turned down after that, it is turned down.
	s.capture({ id: 'compact:d:1', scope: '/p', kind: 'summary', content: `## Notes\n${SUMMED}`, createdAt: new Date().toISOString() }, { earliest: () => Date.now() - 60_000, ...passing('改用 pnpm') });
	later(() => s.act(of(PNPM)!.id, 'forget'));
	assert.equal(later(() => s.beginEvolution('compact:d:1', true)), undefined, 'nothing left in it');
	assert.deepEqual(inUse(), []);
}));

test('turned down once more while the summary in which they said it waits, it stays turned down, whatever language that is in', using(({ s, say, of, inUse, later }) => {
	say('user:a:1', NPM, [NPM]);
	later(() => s.act(of(NPM)!.id, 'forget'));
	// As if its words had shown what it speaks of.
	for (const [id, field, word, content, claim] of [['compact:b:1', 'again', NPM, NPM, 'Packages in the Atlas repository are installed with npm.'], ['compact:c:1', 'settled', 'pnpm', 'Install packages with the new tool in the Atlas repository.', 'Packages in the Atlas repository are installed with pnpm.']] as const) {
		later(() => s.capture({ id, scope: '/p', kind: 'summary', content: '## Notes\n- 装包的做法定了', createdAt: new Date().toISOString() }, { earliest: () => Date.now() - 60_000 }));
		(s as unknown as { db: { prepare(q: string): { run(...a: string[]): void } } }).db.prepare(`UPDATE sources SET data=json_set(data,'$.${field}',json_array(?)) WHERE id=?`).run(fingerprint(word), id);
		say(`user:d:${field}`, `From now on: ${content}`, [content]);
		later(() => s.act(of(content)!.id, 'forget'));
		s.finishEvolution(later(() => s.beginEvolution(id, true))!, [{ kind: 'preference', content: claim }], 'model');
		assert.deepEqual(inUse(), [], id);
	}
}));

test('settling on something else in the same place does not bring it back, though the summary names the place with it', using(({ s, say, sum, of, inUse, later }) => {
	const SHORT = 'Install packages with npm.', LINE = 'Packages of the Atlas repository are installed with npm.', LOGS = 'Logs of Atlas go to /var/log.';
	say('user:a:1', SHORT, [SHORT]);
	later(() => s.act(of(SHORT)!.id, 'forget'));
	for (const [n, text] of ['以后 Atlas 的日志放到 /var/log', 'from now on Atlas logs go to /var/log'].entries())
		for (const [id, options] of [['new', {}], ['a', { earliest: () => -Infinity }]] as const)
			sum(`compact:${id}:${n}`, `- ${LINE}\n- ${LOGS}`, [LINE, LOGS], undefined, { ...options, said: () => [{ text, at: Date.now() - 1000 }] });
	assert.deepEqual(inUse(), [LOGS]);
	sum('compact:c:1', `- ${LINE}`, [LINE], undefined, { said: () => [{ text: 'Atlas 还是用 npm', at: Date.now() - 1000 }] });
	assert.deepEqual(inUse(), [LOGS, LINE]);
}));

test('what they forgot and then said otherwise is left out of a summary that still has the old value', using(({ s, say, sum, of, later, stored }) => {
	const WALRUS = 'The Lisbon rack is called walrus.', NARWHAL = 'The Lisbon rack is called narwhal.';
	say('user:a:1', WALRUS, [WALRUS]);
	later(() => s.act(of(WALRUS)!.id, 'forget'));
	say('user:b:1', `Remember: ${NARWHAL}`, [NARWHAL]);
	for (const [id, earliest] of [['a', -Infinity], ['c', undefined]] as const) {
		sum(`compact:${id}:9`, `- ${WALRUS}\n- Toner is out.`, undefined, undefined, earliest ? { earliest: () => earliest } : {});
		assert.equal(stored(`compact:${id}:9`).content, '## Notes\n- Toner is out.', id);
	}
}));

test('of two conversations the one that tells of the later time holds, however late either was summarized', using(({ s, sum, of, inUse }) => {
	const start = Date.now(), at = (hours: number) => () => start + hours * HOUR;
	sum('compact:a:1', PNPM, [PNPM], undefined, { earliest: at(-9), latest: at(-1) });
	const run = sum('compact:b:1', NPM, [NPM], of(PNPM), { earliest: at(-9), latest: at(-2) })!;
	assert.deepEqual([inUse(), run.newer, run.source.until], [[PNPM], [of(PNPM)!.id], new Date(at(-2)()).toISOString()]);
	sum('compact:c:1', NPM, [NPM], of(PNPM), { earliest: at(-1), latest: at(0) });
	assert.deepEqual(inUse(), [NPM]);
	// A later summary of the same conversation tells of what came after its earlier one, whatever the times say.
	sum('compact:c:2', PNPM, [PNPM], of(NPM), { earliest: at(-1), latest: at(-0.5) });
	assert.deepEqual(inUse(), [PNPM]);
	assert.equal(s.readMemories().length, 2);
}));

test('dreaming closed it with nothing in its place: a later conversation may have it again, an older one does not bring it back each time', using(({ s, say, sum, of, inUse, later }) => {
	const before = Date.now() - HOUR, close = () => later(() => { const m = of(NPM)!; assert.ok(s.applyDream([{ ...m, status: 'forgotten', revision: m.revision + 1 }], new Map([[m.id, m.revision]]), 'local', 'Dream 0a1b2c3d hygiene: fragments=1')); });
	say('user:a:1', NPM, [NPM]);
	close();
	for (const n of [1, 2]) sum(`compact:old:${n}`, NPM, [NPM], undefined, { earliest: () => before });
	assert.deepEqual(inUse(), []);
	sum('compact:new:1', NPM, [NPM]);
	assert.deepEqual(inUse(), [NPM]);
	close();
	say('user:b:1', NPM, [NPM]);
	assert.deepEqual(inUse(), [NPM]);
}));

test('what took its place was turned down: what it had replaced does not come back for that, in the same words or in others, until the person says it again', using(({ s, say, sum, of, inUse, later }) => {
	const before = Date.now() - HOUR, P1 = 'The staging database listens on port 7443.', P2 = 'The staging database listens on port 7444.', P1_OTHER = 'Port 7443 is where the staging database listens.';
	for (const [n, text] of [P1, P1_OTHER, P1].entries()) {
		const taught = `${text.slice(0, -1)} (${n}).`;
		say(`user:a:${n}`, taught, [taught]);
		say(`user:b:${n}`, P2, [P2], of(taught));
		assert.deepEqual(inUse(), [P2]);
		if (n < 2) later(() => s.act(of(P2)!.id, 'forget')); else later(() => s.forgetAll());
		sum(`compact:old:${n}`, taught, [taught], undefined, { earliest: () => before });
		assert.deepEqual(inUse(), [], `${n}`);
	}
	say('user:c:1', P1, [P1]);
	assert.deepEqual(inUse(), [P1]);
}));

test('a message learned late leaves what was said after it, also when the reply does not say that both are about the same thing', using(({ s, say, sum, of, inUse }) => {
	const start = Date.now(), late = { createdAt: new Date(start + 1.5 * HOUR).toISOString() }, YARN = 'Install packages with yarn in the Atlas repository.';
	say('user:a:1', NPM, [NPM]);
	say('user:b:1', PNPM, [PNPM], of(NPM));
	say('user:c:1', YARN, [YARN], of(PNPM));
	say('user:d:1', NPM, [NPM], undefined, late);
	assert.deepEqual(inUse(), [YARN], 'two changes later');
	// What a summary said against it was held back; they had said so themselves before they said what stands.
	say('user:e:1', 'Releases go out on Fridays.', ['Releases go out on Fridays.']);
	sum('compact:f:1', 'Releases go out on Mondays.', ['Releases go out on Mondays.'], of('Releases go out on Fridays.'));
	say('user:g:1', 'Releases go out on Mondays.', ['Releases go out on Mondays.'], undefined, late);
	assert.deepEqual([inUse(), of('Releases go out on Mondays.')?.status], [[YARN, 'Releases go out on Fridays.'].sort(), 'conflicted']);
}));

test('what the person marked accurate holds against a message of theirs from before they did', using(({ s, say, sum, of, inUse, later }) => {
	sum('compact:a:1', NPM, [NPM]);
	const between = { createdAt: new Date(Date.now() + 60_000).toISOString() };
	later(() => s.feedback(of(NPM)!.id, 'accurate'));
	assert.deepEqual(say('user:b:1', PNPM, [PNPM], of(NPM), between)!.newer, [of(NPM)!.id]);
	assert.deepEqual(inUse(), [NPM]);
	// Nor does the record go by such a message that has its very words.
	const was = of(NPM)!;
	say('user:b:2', NPM, [NPM], undefined, between);
	assert.deepEqual(of(NPM)!.evidence, was.evidence);
}));

test('a summary that may not change what they typed leaves the record it had before as it was', using(({ s, say, sum, of }) => {
	say('user:a:1', NPM, [NPM]);
	say('user:b:1', PNPM, [PNPM], of(NPM));
	const was = of(NPM);
	sum('compact:c:1', NPM, [NPM], of(PNPM));
	assert.deepEqual(of(NPM), was);
}));

test('what was said before they forgot everything is not learned afterwards, whether or not there was a record, unless they take that back', using(({ s, say, of, inUse, later }) => {
	const begin = (id: string) => later(() => s.beginEvolution(id, true));
	say('user:a:1', NPM, [NPM]);
	const LOGS = 'Logs of the billing worker go to syslog.';
	for (const n of [2, 3]) say(`user:a:${n}`, LOGS);
	const [cleared] = later(() => s.forgetAll());
	say('user:a:4', 'Releases go out on Fridays.', ['Releases go out on Fridays.']);
	assert.equal(begin('user:a:2'), undefined);
	later(() => s.undo(cleared!));
	s.finishEvolution(begin('user:a:3')!, [{ kind: 'preference', content: LOGS }], 'model');
	assert.deepEqual(inUse(), [NPM, LOGS, 'Releases go out on Fridays.']);
	// Another origin, where nothing was learned yet.
	s.capture({ id: 'user:z:1', scope: '/q', kind: 'user', content: NPM, createdAt: new Date().toISOString() });
	later(() => s.forgetAll('/q'));
	assert.equal(begin('user:z:1'), undefined);
}));

test('said plainly in a new conversation, another value is learned in the words of the model too, though they are close to what was forgotten', using(({ s, say, sum, of, inUse, later }) => {
	const PLAIN = 'Atlas packages come with pnpm.';
	say('user:a:1', NPM, [NPM]);
	later(() => s.act(of(NPM)!.id, 'forget'));
	sum('compact:b:1', PLAIN, [PNPM]);
	assert.deepEqual(inUse(), [], 'the agent alone said it');
	sum('compact:c:1', PLAIN, [PNPM], undefined, { said: () => [{ text: PLAIN, at: Date.now() - 1000 }] });
	assert.deepEqual(inUse(), [PNPM]);
}));

test('forget everything: an old conversation does not bring back what had been replaced by then, in that directory and no other', using(({ s, say, sum, of, inUse, later }) => {
	const [A, B, AGAIN] = ['The staging database listens on port 7443.', 'The staging database listens on port 7444.', 'Port 7443 is where the staging database listens.'], DAY = 'Releases go out on Tuesdays.';
	const old = (id: string) => sum(id, AGAIN, [AGAIN], undefined, { earliest: () => -Infinity });
	say('user:a:1', A, [A]);
	say('user:a:2', B, [B], of(A));
	later(() => s.act(of(B)!.id, 'forget'));
	say('user:q:1', NPM, [NPM], undefined, { scope: '/q' });
	assert.equal(later(() => s.forgetAll('/q')).length, 1);
	old('compact:o:1');
	assert.deepEqual(inUse(), [], 'what the person put in its place is turned down, and it does not hold for that (K43)');
	sum('compact:o:4', DAY, [DAY], undefined, { earliest: () => -Infinity });
	assert.deepEqual(inUse(), [DAY], 'nothing was turned down with everything here');
	const [cleared] = later(() => s.forgetAll('/p'));
	for (const id of ['compact:o:2', 'compact:o:3']) old(id);
	assert.deepEqual(inUse(), []);
	later(() => s.undo(cleared!));
	assert.deepEqual(inUse(), [DAY]);
}));

test('held back for two records, it takes the place of both or stays where it is', using(({ s, inUse, later }) => {
	const [one, two, now] = ['Staging runs branch main', 'The staging server follows branch main', 'Staging runs branch release'].map((state) => `[in_progress] ${state}`) as [string, string, string];
	const reply = (source: Partial<Source> & { id: string }, ...claims: (string | undefined)[][]) => later(() => {
		s.capture({ scope: '/p', kind: 'user', content: `Remember: ${one}. ${two}. ${now}.`, createdAt: new Date().toISOString(), ...source });
		s.finishEvolution(s.beginEvolution(source.id, true)!, claims.map(([content, old]): Claim => ({ kind: 'project_state', content: content!, ...(old ? { replaces: s.readMemories().find((m) => m.content === old)!.id } : {}) })), 'model');
	});
	reply({ id: 'user:a:1' }, [one], [two]);
	reply({ id: 'compact:b:1', kind: 'summary' }, [now, one], [now, two]);
	const ids = s.readMemories().filter((m) => m.status !== 'conflicted').map((m) => m.id), tool = { kind: 'progress' as const, targets: ids };
	// Learning notes only the first of them: with both, as a store may have it from what dreaming moved.
	const held = s.readMemories().find((m) => m.content === now)!, own = s as unknown as { db: { prepare(q: string): { run(...a: string[]): void } }; cache: Map<unknown, unknown> };
	own.db.prepare('UPDATE memories SET data=? WHERE id=?').run(JSON.stringify({ ...held, conflictsWith: ids }), held.id); own.cache.clear();
	assert.deepEqual([inUse(), held.status, ids.length], [[one, two].sort(), 'conflicted', 2], 'fixture');
	reply({ id: 'progress:c:1', ...tool }, [now, one]);
	assert.deepEqual(inUse(), [one, two].sort());
	reply({ id: 'progress:c:2', ...tool }, [now, one], [now, two]);
	assert.deepEqual(inUse(), [now]);
}));

test('what they said after they forgot everything is not what they forgot: a conversation from before may name it', using(({ say, sum, inUse, later, s, stored }) => {
	const began = Date.now();
	say('user:a:1', NPM, [NPM]);
	later(() => s.forgetAll('/p'));
	const day = 'Releases go out on Tuesdays.', text = `${day} The office has two floors.`;
	say('user:b:1', day, [day]);
	sum('compact:a:1', text, [], undefined, { earliest: () => began });
	assert.equal(stored('compact:a:1').content, `## Notes\n${text}`);
	assert.deepEqual(inUse(), [day]);
	// Nor when that came from a session that is not theirs: it was not there to be forgotten.
	later(() => s.disownSessions(['b']));
	sum('compact:a:2', text, [], undefined, { earliest: () => began });
	assert.equal(stored('compact:a:2').content, `## Notes\n${text}`);
}));

test('said once for the record it is out of date beside, and once by itself: neither is filed', using(({ s, say, inUse, of }) => {
	const old = 'The Atlas repository gets its packages by npm.';
	say('user:b:1', PNPM, [PNPM]);
	const from: Source = { id: 'user:a:1', scope: '/p', kind: 'user', content: `Remember: ${NPM}`, createdAt: new Date(Date.parse('2026-06-01T07:00:00Z')).toISOString() };
	for (const named of [0, 1]) {
		s.capture({ ...from, id: `user:a:${named}` });
		const run = s.beginEvolution(`user:a:${named}`, true)!, claims: Claim[] = [{ kind: 'preference', content: old, replaces: of(PNPM)!.id }, { kind: 'preference', content: old }];
		assert.deepEqual(run.newer, [of(PNPM)!.id]);
		s.finishEvolution(run, named ? claims : claims.reverse(), 'model');
		assert.deepEqual(inUse(), [PNPM]);
	}
}));

test('set aside because a summary may not change what they typed, it stands once they say it', using(({ s, say, sum, of, inUse }) => {
	say('user:a:1', NPM, [NPM]);
	sum('compact:b:1', PNPM, [PNPM], of(NPM));
	assert.deepEqual([inUse(), of(PNPM)?.status], [[NPM], 'conflicted']);
	sum('compact:c:1', PNPM, [PNPM], of(NPM));
	assert.deepEqual(inUse(), [NPM]);
	say('user:d:1', PNPM, [PNPM], of(NPM));
	assert.deepEqual(inUse(), [PNPM]);
	assert.equal(s.readMemories().length, 2);
}));

test('set aside by what is gone now, a conversation from before may have it again', using(({ s, say, sum, of, inUse, later }) => {
	const before = Date.now() - HOUR;
	say('user:a:1', NPM, [NPM]);
	sum('compact:b:1', PNPM, [PNPM], of(NPM));
	later(() => { const m = of(NPM)!; assert.ok(s.applyDream([{ ...m, status: 'forgotten', revision: m.revision + 1 }], new Map([[m.id, m.revision]]), 'local', 'retire')); });
	assert.deepEqual([inUse(), of(PNPM)?.status], [[], 'conflicted']);
	sum('compact:c:1', PNPM, [PNPM], undefined, { earliest: () => before });
	assert.deepEqual(inUse(), [PNPM]);
}));

/** A summary with the headings Pi writes: each line under one is filed as a draft before a model reads it. */
const under = (...lines: string[]): { extra: Partial<Source> } => ({ extra: { content: `## Goal\nThe shop.\n${lines.map((line) => line.startsWith('#') ? line : `- ${line}`).join('\n')}` } });
const PREFERENCES = '## Constraints & Preferences', FACTS = '## Critical Context', TESTS = 'Run the tests before each commit';
const bare = (content: string) => content.replace(/\.$/u, '');

test('a line the conversation may not change what stands with: its draft is put aside with the claim, its neighbour stays, and the next summary does not file it again', using(({ s, say, sum, of, inUse, later }) => {
	const until = Date.now() - 2 * HOUR, old = { earliest: () => until - HOUR, latest: () => until }, DRAFT = 'Packages of the Atlas repository come through pnpm';
	say('user:a:1', `From now on: ${NPM}`, [NPM]);
	const run = sum('compact:b:1', '', undefined, undefined, { ...old, ...under(PREFERENCES, DRAFT, TESTS) });
	assert.equal(run, undefined);
	assert.deepEqual(inUse(), [NPM, DRAFT, TESTS].sort(), 'fixture: filed before a model reads it');
	const before = later(() => s.beginEvolution('compact:b:1', true))!;
	// The model words it anew, and names the record that holds.
	assert.deepEqual(before.newer, [of(NPM)!.id], 'fixture');
	s.finishEvolution(before, [{ kind: 'preference', content: PNPM, replaces: of(NPM)!.id }], 'model');
	assert.deepEqual(inUse(), [NPM, TESTS].sort());
	assert.deepEqual([of(DRAFT)!.status, of(DRAFT)!.conflictsWith, of(PNPM)], ['conflicted', [of(NPM)!.id], undefined]);
	sum('compact:b:2', '', undefined, undefined, { ...old, ...under(PREFERENCES, DRAFT, TESTS) });
	assert.deepEqual(inUse(), [NPM, TESTS].sort(), 'not filed again');
	// Once they say it, it is theirs.
	say('user:c:1', `From now on: ${DRAFT}`, [DRAFT], of(NPM));
	assert.deepEqual(inUse(), [DRAFT, TESTS].sort());
}));

test('the draft of a claim too weak to change what they typed is put aside too, named or in other words; undone, both stand as before', using(({ s, say, sum, of, inUse, later }) => {
	say('user:a:1', `From now on: ${NPM}`, [NPM]);
	const DRAFT = 'Packages of the Atlas repository come through pnpm';
	sum('compact:b:1', '', [PNPM], of(NPM), under(PREFERENCES, DRAFT, TESTS));
	assert.deepEqual([inUse(), of(DRAFT)!.conflictsWith], [[NPM, TESTS].sort(), [of(NPM)!.id]]);
	const event = s.history().find((e) => e.after.some((m) => m.content === DRAFT && m.status === 'conflicted'))!;
	later(() => s.undo(event.id));
	assert.deepEqual(inUse(), [NPM, DRAFT, TESTS].sort());
}));

test('what they forgot, in a summary in another language: the draft goes with the claim, named by it or not', using(({ s, say, sum, of, inUse, later }) => {
	const OTHER = '提交前先跑测试';
	say('user:a:1', `From now on: ${NPM}`, [NPM]);
	later(() => s.act(of(NPM)!.id, 'forget'));
	// The second has too little in common with the record to be known by itself.
	for (const [id, line, named] of [['compact:b:1', 'Atlas 仓库用 npm 装包', false], ['compact:c:1', '依赖一律从内网镜像走 npm', true]] as const) {
		sum(id, '', undefined, undefined, under(PREFERENCES, line, OTHER));
		assert.ok(inUse().includes(line), 'fixture: nothing in its words tells');
		const run = later(() => s.beginEvolution(id, true))!;
		s.finishEvolution(run, [{ kind: 'preference', content: NPM, ...(named ? { replaces: of(line)!.id } : {}) }], 'model');
		assert.deepEqual([inUse(), of(line)!.status, of(line)!.conflictsWith], [[OTHER], 'forgotten', undefined]);
	}
}));

test('a draft its heading made another kind of thing goes into the record that takes the place of the old one', using(({ s, say, sum, of, inUse }) => {
	sum('compact:a:1', '', [NPM], undefined, { extra: { content: `## Notes\n${NPM}` } });
	// Word for word the line, under a heading for facts, in the place of a preference.
	sum('compact:b:1', '', [bare(PNPM)], of(NPM), under(FACTS, bare(PNPM)));
	assert.deepEqual(inUse(), [bare(PNPM)]);
	const [fact, next] = ['fact', 'preference'].map((kind) => s.readMemories().find((m) => m.content === bare(PNPM) && m.kind === kind)!);
	assert.deepEqual([of(NPM)!.supersededBy, fact!.supersededBy, next!.supersededBy], [next!.id, next!.id, undefined]);
	say('user:c:1', `From now on: ${NPM}`, [NPM], next);
	assert.deepEqual(inUse(), [NPM]);
}));

test('so does one the reply files anew as well', using(({ s, sum, of, inUse, later }) => {
	sum('compact:a:1', NPM, [NPM]);
	sum('compact:b:1', '', undefined, undefined, under(FACTS, bare(PNPM)));
	s.finishEvolution(later(() => s.beginEvolution('compact:b:1', true))!, [NPM, bare(PNPM)].map((old) => ({ kind: 'preference', content: bare(PNPM), replaces: of(old)!.id })), 'model');
	assert.deepEqual(inUse(), [bare(PNPM)]);
	assert.equal(s.readMemories().find((m) => m.content === bare(PNPM) && m.status !== 'forgotten')!.kind, 'preference');
}));

test('only a draft of that line goes: not one the person holds right or keeps on top, not one the reply took, not what learning made of another', using(({ s, say, sum, of, inUse, later }) => {
	const DRAFT = 'Packages of the Atlas repository come through pnpm', SECOND = 'The Atlas repository gets its packages with pnpm', NIMBUS = 'Install packages with pnpm in the Nimbus repository';
	say('user:a:1', `From now on: ${NPM}`, [NPM]);
	sum('compact:b:1', '', undefined, undefined, under(PREFERENCES, DRAFT));
	later(() => s.act(of(DRAFT)!.id, 'pin'));
	sum('compact:b:2', '', undefined, undefined, under(PREFERENCES, SECOND));
	later(() => s.feedback(of(SECOND)!.id, 'accurate'));
	const weaker = (id: string, ...claims: string[]) => s.finishEvolution(later(() => s.beginEvolution(id, true))!, [{ kind: 'preference', content: PNPM, replaces: of(NPM)!.id }, ...claims.map((content) => ({ kind: 'preference' as const, content }))], 'model');
	for (const id of ['compact:b:1', 'compact:b:2']) weaker(id);
	assert.deepEqual(inUse(), [NPM, DRAFT, SECOND].sort());
	// The line itself stands under no heading here, so the closest draft is another one, which the reply has as it is.
	sum('compact:c:1', '', undefined, undefined, { extra: { content: `## Notes\n${PNPM}\n${PREFERENCES}\n- ${NIMBUS}` } });
	weaker('compact:c:1', NIMBUS);
	assert.deepEqual(inUse(), [NPM, DRAFT, SECOND, NIMBUS].sort());
	// One the reply words anew has gone into the new record.
	sum('compact:e:1', '', undefined, undefined, { extra: { content: `## Notes\n${PNPM}\n${PREFERENCES}\n- ${NIMBUS}, also in CI` } });
	s.finishEvolution(later(() => s.beginEvolution('compact:e:1', true))!, [{ kind: 'preference', content: 'The Nimbus repository installs with pnpm, in CI too', replaces: of(`${NIMBUS}, also in CI`)!.id }, { kind: 'preference', content: PNPM, replaces: of(NPM)!.id }], 'model');
	const worded = of('The Nimbus repository installs with pnpm, in CI too')!;
	assert.deepEqual([worded.status, of(`${NIMBUS}, also in CI`)!.status, of(`${NIMBUS}, also in CI`)!.supersededBy], ['provisional', 'forgotten', worded.id]);
	// Nor one that learning made, be it from the same conversation.
	const HARBOR = 'Install packages with pnpm in the Harbor repository';
	sum('compact:d:1', HARBOR, [HARBOR]);
	sum('compact:d:2', PNPM);
	weaker('compact:d:2');
	assert.deepEqual(inUse(), [NPM, DRAFT, SECOND, NIMBUS, worded.content, HARBOR].sort());
}));

test('a claim the store does not bring back takes its draft along', using(({ s, sum, of, inUse }) => {
	const TWICE = 'Packages of the Atlas repository come through npm', DRAFT = 'The Atlas repository gets its packages with pnpm';
	sum('compact:a:1', PNPM, [PNPM]);
	sum('compact:b:1', NPM, [NPM], of(PNPM));
	sum('compact:c:1', '', undefined, undefined, under(PREFERENCES, TWICE));
	// It names one of the two that say npm, and not the one that took the place of these very words.
	sum('compact:d:1', '', [PNPM], of(TWICE), under(PREFERENCES, DRAFT));
	assert.deepEqual([inUse(), of(DRAFT)!.status, s.readMemories().length], [[NPM, TWICE].sort(), 'conflicted', 4]);
}));

test('a thing on record twice: a claim for each, one of them out of date, leaves neither the claim nor its draft; both changed, one record takes their place', using(({ s, say, sum, of, inUse, later }) => {
	const TWICE = 'Packages of the Atlas repository come through npm', DRAFT = 'The Atlas repository gets its packages with pnpm';
	const reply = (id: string, content: string, options: Options = {}) => {
		sum(id, '', undefined, undefined, { ...options, ...under(PREFERENCES, content) });
		const run = later(() => s.beginEvolution(id, true))!, twice = [of(NPM)!, of(TWICE)!].filter((m) => run.candidates.some(({ id }) => id === m.id));
		assert.equal(twice.length, 2, 'fixture');
		return [run.newer, s.finishEvolution(run, twice.map((m) => ({ kind: 'preference', content: PNPM, replaces: m.id })), 'model')] as const;
	};
	const before = Date.now() + 90 * 60_000;
	sum('compact:a:1', NPM, [NPM]);
	sum('compact:b:1', '', undefined, undefined, under(PREFERENCES, TWICE));
	assert.deepEqual(inUse(), [NPM, TWICE].sort(), 'fixture');
	// Of a time between the two: older than the second only.
	const [newer] = reply('compact:c:1', DRAFT, { earliest: () => before - 1, latest: () => before });
	assert.deepEqual(newer, [of(TWICE)!.id], 'fixture');
	assert.deepEqual([inUse(), of(DRAFT)!.conflictsWith], [[NPM, TWICE].sort(), [of(TWICE)!.id]], 'put aside by the one that holds');
	reply('compact:d:1', bare(PNPM));
	assert.deepEqual(inUse().filter((m) => m !== bare(PNPM)), [PNPM], 'the draft says the same');
	assert.deepEqual([of(NPM)!.supersededBy, of(TWICE)!.supersededBy], [of(PNPM)!.id, of(PNPM)!.id]);
}));

test('one reply that says the same of two records: what holds against one of them holds against both, in whatever order; where one says it already, only the other goes', using(({ s, say, sum, of, inUse, later }) => {
	const TWICE = 'Packages of the Atlas repository come through npm', DRAFT = 'The Atlas repository gets its packages with pnpm';
	say('user:a:1', `From now on: ${NPM}`, [NPM]);
	sum('compact:b:1', '', undefined, undefined, under(PREFERENCES, TWICE));
	const reply = (id: string, ...claims: [string, DurableMemory | undefined][]) => {
		sum(id, '', undefined, undefined, under(PREFERENCES, DRAFT));
		s.finishEvolution(later(() => s.beginEvolution(id, true))!, claims.map(([content, old]) => ({ kind: 'preference', content, ...(old ? { replaces: old.id } : {}) })), 'model');
	};
	// What they typed holds against a summary, and so for the draft that says the same.
	reply('compact:c:1', [PNPM, of(TWICE)], [PNPM, of(NPM)], [PNPM, undefined]);
	assert.deepEqual([inUse(), of(DRAFT)!.conflictsWith], [[NPM, TWICE].sort(), [of(NPM)!.id]]);
	reply('compact:d:1', [PNPM, of(NPM)], [PNPM, of(TWICE)]);
	assert.deepEqual(inUse(), [NPM, TWICE].sort());
	// They say it: the record says it now. Later a summary from before finds the draft, which is older than it is.
	say('user:e:1', `From now on: ${PNPM}`, [PNPM], of(NPM));
	assert.deepEqual(inUse(), [PNPM, TWICE].sort(), 'fixture: on record twice, one still the old one');
	const until = Date.now() - 90 * 60_000;
	sum('compact:f:1', PNPM, undefined, undefined, { earliest: () => until - HOUR, latest: () => until });
	const run = later(() => s.beginEvolution('compact:f:1', true))!;
	assert.deepEqual(run.newer, [of(PNPM)!.id], 'fixture');
	s.finishEvolution(run, [PNPM, PNPM].map((content, i) => ({ kind: 'preference', content, replaces: of([PNPM, TWICE][i]!)!.id })), 'model');
	assert.deepEqual(inUse(), [PNPM]);
}));

test('two compactions of one conversation, the first not learned from yet: the drafts of both go with the claim of the second', using(({ say, sum, of, inUse }) => {
	const one = 'Packages of the Atlas repository come through pnpm', two = 'The Atlas repository gets its packages with pnpm';
	say('user:a:1', `From now on: ${NPM}`, [NPM]);
	sum('compact:b:1', '', undefined, undefined, under(PREFERENCES, one));
	sum('compact:c:1', '', undefined, undefined, under(PREFERENCES, 'Use pnpm to install the packages of the Atlas repository'));
	sum('compact:b:2', '', [PNPM], of(NPM), under(PREFERENCES, two));
	assert.deepEqual(inUse(), [NPM, 'Use pnpm to install the packages of the Atlas repository'].sort(), 'that of another conversation is its own matter');
}));

test('a message that waits is learned from, though a summary that came first says the same and may not change what they typed before', using(({ s, say, sum, of, inUse, later }) => {
	say('user:a:1', `From now on: ${NPM}`, [NPM]);
	say('user:b:1', `From now on: ${PNPM}`);
	sum('compact:b:1', PNPM, [PNPM], of(NPM), { said: () => [{ text: `From now on: ${PNPM}`, at: Date.now() - HOUR }] });
	assert.deepEqual(inUse(), [NPM]);
	const run = later(() => s.beginEvolution('user:b:1', true))!;
	s.finishEvolution(run, [{ kind: 'preference', content: PNPM, replaces: of(NPM)!.id }], 'model');
	assert.deepEqual(inUse(), [PNPM]);
}));

test('three messages wait, there and back again: each is learned from in its turn', using(({ s, say, of, inUse, later }) => {
	say('user:a:1', `From now on: ${NPM}`); say('user:a:2', `From now on: ${PNPM}`); say('user:a:3', `From now on: ${NPM}`);
	for (const [id, content, old] of [['user:a:1', NPM], ['user:a:2', PNPM, NPM], ['user:a:3', NPM, PNPM]] as const)
		s.finishEvolution(later(() => s.beginEvolution(id, true))!, [{ kind: 'preference', content, ...(old ? { replaces: of(old)!.id } : {}) }], 'model');
	assert.deepEqual(inUse(), [NPM]);
}));

test('said again after it was corrected once and then forgotten, it still keeps out what it was corrected from', using(({ s, say, sum, of, inUse, later }) => {
	say('user:a:1', `From now on: ${NPM}`, [NPM]);
	later(() => s.act(of(NPM)!.id, 'correct', PNPM));
	later(() => s.act(of(PNPM)!.id, 'forget'));
	say('user:b:1', `From now on: ${PNPM}`, [PNPM]);
	assert.deepEqual([inUse(), of(PNPM)!.suppressedHashes], [[PNPM], [fingerprint(NPM)]]);
	sum('compact:c:1', NPM, [NPM]);
	assert.deepEqual(inUse(), [PNPM]);
}));

test('a host with one origin clears an old one: what waits in its own is learned all the same', (t) => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-cleared-old-')), s = new MemoryStore(dir, { sharedBlocks: true });
	t.after(() => { s.close(); rmSync(dir, { recursive: true, force: true }); });
	const at = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString();
	const learn = (id: string, content: string) => { const run = s.beginEvolution(id, true); if (run) s.finishEvolution(run, [{ kind: 'preference', content }], 'model'); return !!run; };
	s.capture({ id: 'user:a:1', scope: '/old', kind: 'user', content: NPM, createdAt: at(-9) });
	assert.ok(learn('user:a:1', NPM));
	for (const scope of ['/old', '/u']) s.capture({ id: `user:b:${scope}`, scope, kind: 'user', content: 'Releases go out on Tuesdays.', createdAt: at(-8) });
	assert.equal(s.forgetAll('/old').length, 1);
	assert.equal(learn('user:b:/old', 'Releases go out on Tuesdays.'), false);
	assert.equal(learn('user:b:/u', 'Releases go out on Tuesdays.'), true);
	assert.deepEqual(s.readMemories('/u').map((m) => m.content), ['Releases go out on Tuesdays.']);
});

test('a tool that sees a state has come back updates it, also against a correction, but brings back none that was forgotten', using(({ s, say, of, inUse, later }) => {
	const MAIN = 'The staging server runs on branch main.', RELEASE = 'The staging server runs on branch release.';
	const see = (id: string, content: string, target: DurableMemory) => later(() => {
		s.capture({ id, scope: '/p', kind: 'progress', content, targets: [target.id], createdAt: new Date().toISOString() });
		const run = s.beginEvolution(id, true);
		if (run) s.finishEvolution(run, [{ kind: 'project_state', content, replaces: run.candidates[0]!.id }], 'model');
		return !!run;
	});
	say('user:a:1', MAIN);
	s.finishEvolution(s.beginEvolution('user:a:1', true)!, [{ kind: 'project_state', content: MAIN }], 'model');
	later(() => s.act(of(MAIN)!.id, 'correct', RELEASE));
	assert.ok(see('progress:b:1', MAIN, of(RELEASE)!));
	assert.deepEqual(inUse(), [MAIN]);
	later(() => s.act(of(MAIN)!.id, 'forget'));
	assert.equal(see('progress:b:2', MAIN, of(MAIN)!), false);
	assert.deepEqual(inUse(), []);
}));

test('forget everything: what was said before and waits is not learned either, with a record there or not, until it is taken back', using(({ s, say, inUse, later }) => {
	const at = (hoursAgo: number) => new Date(Date.now() - hoursAgo * HOUR).toISOString();
	say('user:a:1', NPM);
	assert.deepEqual(later(() => s.forgetAll('/q')), [], 'another directory');
	assert.equal(s.pending(undefined, true), 'user:a:1');
	assert.deepEqual(later(() => s.forgetAll()), [], 'no record to forget');
	assert.equal(s.pending(undefined, true), undefined);
	say('user:a:2', PNPM, [PNPM]);
	say('user:a:3', NPM);
	const [event] = later(() => s.forgetAll());
	assert.equal(s.beginEvolution('user:a:3', true), undefined);
	// One that comes in only now, of before.
	say('user:a:4', NPM, [NPM], undefined, { createdAt: at(2) });
	assert.deepEqual(inUse(), []);
	later(() => s.undo(event!));
	say('user:a:5', NPM, [NPM], undefined, { createdAt: at(3) });
	assert.deepEqual(inUse(), [NPM, PNPM].sort());
}));

test('what the host keeps to tell old from new is its own: not taken from who files a source, and gone with an erase', using(({ s, say, sum, of, later, stored }) => {
	say('user:a:1', NPM, [NPM]);
	later(() => s.act(of(NPM)!.id, 'forget'));
	const forged = { from: '2030-01-01T00:00:00.000Z', until: '2000-01-01T00:00:00.000Z', again: [fingerprint(NPM)], settled: [fingerprint('npm')] };
	sum('compact:b:1', 'Releases go out on Tuesdays.', undefined, undefined, { extra: forged });
	const { from, until, again, settled } = stored('compact:b:1');
	assert.deepEqual([from, until, again, settled], [new Date(Date.now() - 60_000).toISOString(), undefined, undefined, undefined]);
	sum('compact:c:1', NPM, undefined, undefined, { latest: () => Date.now() - 30_000, said: () => [{ text: NPM, at: Date.now() - 40_000 }] });
	assert.deepEqual([stored('compact:c:1').until, stored('compact:c:1').again], [new Date(Date.now() - 30_000).toISOString(), [fingerprint(NPM)]]);
	later(() => s.erase());
	const db = (s as unknown as { db: { prepare(q: string): { all(): Record<string, unknown>[] } } }).db;
	for (const table of ['sources', 'memories', 'events', 'metadata', 'blocked'])
		assert.doesNotMatch(JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all()), new RegExp(fingerprint(NPM), 'u'), table);
}));

test('the request says which records are newer only when one is, and never the times and texts kept for that', using(async ({ s, say, sum, of, later, stored }) => {
	const host = { model: { provider: 'fake', id: 'model' } } as unknown as ExtensionContext, asked: { system: string; input: { source: Record<string, unknown>; existing: { id: string; newer?: boolean }[] } }[] = [];
	const ask = (id: string) => evolve(s, id, host, new AbortController().signal, async (_ctx, system, input) => { asked.push({ system, input: JSON.parse(input) }); return { model: 'fake/model', text: '{"memories":[]}' }; });
	say('user:a:1', NPM, [NPM]);
	later(() => s.act(of(NPM)!.id, 'forget'));
	say('user:a:2', PNPM, [PNPM]);
	say('user:a:3', 'Which packages does the Atlas repository install?');
	sum('compact:b:1', `${NPM} ${PNPM}`, undefined, undefined, { latest: () => Date.now() - 30_000, said: () => [{ text: `From now on ${NPM}`, at: Date.now() - 40_000 }, { text: "we're on pnpm now", at: Date.now() - 35_000 }] });
	assert.deepEqual([stored('compact:b:1').again, stored('compact:b:1').settled], [[fingerprint(NPM)], [fingerprint('pnpm')]], 'fixture');
	say('user:a:4', 'Install the packages of the Atlas repository.', undefined, undefined, { createdAt: new Date(Date.now() - 2.5 * HOUR).toISOString() });
	for (const id of ['user:a:3', 'compact:b:1', 'user:a:4']) await ask(id);
	for (const { input } of asked) for (const key of ['from', 'until', 'again', 'settled', 'automated']) assert.equal(key in input.source, false, key);
	assert.ok(asked.every(({ input }) => input.existing.some((m) => m.id === of(PNPM)!.id)), 'fixture: shown each time');
	assert.deepEqual(asked.map(({ system, input }) => [/\nNEWER: /u.test(system), input.existing.some((m) => 'newer' in m)]), [[false, false], [false, false], [true, true]]);
	assert.equal(s.readMemories().find((m) => m.content === PNPM)!.reinforcedAt !== undefined, true);
	// A claim that is broken is not made up for by those that are out of date.
	say('user:a:5', 'Install the packages of the Atlas repository with npm.', undefined, undefined, { createdAt: new Date(Date.now() - 4.5 * HOUR).toISOString() });
	const old = [1, 2, 3, 4].map((n) => ({ kind: 'preference', content: `${NPM} (${n})`, replaces: of(PNPM)!.id }));
	await assert.rejects(evolve(s, 'user:a:5', host, new AbortController().signal, async () => ({ model: 'fake/model', text: JSON.stringify({ memories: [...old, { kind: 'preference', content: '' }] }) })), (error: { code?: string }) => error.code === 'invalid_output');
	// Nor are they counted in what a call is taken to cost.
	(host.model as unknown as { cost: object }).cost = { input: 1, output: 2, cacheRead: 1, cacheWrite: 1 };
	for (const id of ['compact:d:1', 'compact:d:2']) { sum(id, PNPM, undefined, undefined, id.endsWith('1') ? { latest: () => Date.now() - 30_000 } : { earliest: undefined }); await ask(id); }
	const spent = (id: string) => (s as unknown as { db: { prepare(q: string): { get(id: string): { usd: number } } } }).db.prepare('SELECT reserved_usd AS usd FROM model_calls WHERE source_id=?').get(id).usd;
	assert.deepEqual([stored('compact:d:1').until === undefined, stored('compact:d:2').from], [false, undefined], 'fixture');
	assert.ok(spent('compact:d:1') > 0);
	assert.equal(spent('compact:d:1'), spent('compact:d:2'));
}));
