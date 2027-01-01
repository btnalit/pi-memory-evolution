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

test('of two conversations the one that tells of the later time holds, however late either was summarized', using(({ s, sum, of, inUse }) => {
	const start = Date.now(), at = (hours: number) => () => start + hours * HOUR;
	sum('compact:a:1', PNPM, [PNPM], undefined, { earliest: at(-9), latest: at(-1) });
	const run = sum('compact:b:1', NPM, [NPM], of(PNPM), { earliest: at(-9), latest: at(-2) })!;
	assert.deepEqual([inUse(), run.newer, run.source.until], [[PNPM], [of(PNPM)!.id], new Date(at(-2)()).toISOString()]);
	sum('compact:c:1', NPM, [NPM], of(PNPM), { earliest: at(-1), latest: at(0) });
	assert.deepEqual(inUse(), [NPM]);
	// A later summary of the same conversation tells of what came after its earlier one, whatever the times say.
	sum('compact:c:2', PNPM, [PNPM], of(NPM), { earliest: at(-1), latest: at(0) });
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

test('what took its place was turned down, not it: a conversation from before has it again, in the same words as in others; not after they forgot everything', using(({ s, say, sum, of, inUse, later }) => {
	const before = Date.now() - HOUR, P1 = 'The staging database listens on port 7443.', P2 = 'The staging database listens on port 7444.', P1_OTHER = 'Port 7443 is where the staging database listens.';
	for (const [n, text] of [P1, P1_OTHER, P1].entries()) {
		const taught = `${text.slice(0, -1)} (${n}).`;
		say(`user:a:${n}`, taught, [taught]);
		say(`user:b:${n}`, P2, [P2], of(taught));
		assert.deepEqual(inUse(), [P2]);
		if (n < 2) later(() => s.act(of(P2)!.id, 'forget')); else later(() => s.forgetAll());
		sum(`compact:old:${n}`, taught, [taught], undefined, { earliest: () => before });
		assert.deepEqual(inUse(), n < 2 ? [taught] : [], `${n}`);
		if (n < 2) later(() => s.act(of(taught)!.id, 'forget'));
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

	// Nor are they counted in what a call is taken to cost.
	(host.model as unknown as { cost: object }).cost = { input: 1, output: 2, cacheRead: 1, cacheWrite: 1 };
	for (const id of ['compact:d:1', 'compact:d:2']) { sum(id, PNPM, undefined, undefined, id.endsWith('1') ? { latest: () => Date.now() - 30_000 } : { earliest: undefined }); await ask(id); }
	const spent = (id: string) => (s as unknown as { db: { prepare(q: string): { get(id: string): { usd: number } } } }).db.prepare('SELECT reserved_usd AS usd FROM model_calls WHERE source_id=?').get(id).usd;
	assert.deepEqual([stored('compact:d:1').until === undefined, stored('compact:d:2').from], [false, undefined], 'fixture');
	assert.ok(spent('compact:d:1') > 0);
	assert.equal(spent('compact:d:1'), spent('compact:d:2'));
}));
