import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { MemoryStore } from './memory-store.ts';
import { openDatabase } from './sqlite.ts';
import { DEFAULT_DREAM_POLICY } from './dream-policy.ts';
import { runDream, type DreamOptions, type DreamReport } from './dream.ts';
import { ENTRY_PROMPT } from './entry.ts';
import { HABIT_PROMPT, habitId, MAX_CHECK_FAILURES, parseHabitState, type HabitState, type Pattern } from './patterns.ts';
import { member } from './profile.ts';
import { noticeText } from './profile-notice.ts';
import { EvolutionError, type FailureCode } from './recovery.ts';
import { passEntries } from '../../scripts/eval-profile/passed.ts';

// F39: a model that brought no answer is not waited for first again in the same run, and what a version settled without,
// because the entry check had not read it, joins as soon as it has.
const DAY = 86_400_000;
const model = (provider: string) => ({ provider, id: 'model', api: 'openai-completions', input: ['text'], reasoning: false,
	contextWindow: 128_000, maxTokens: 8192, cost: { input: 1, output: 2, cacheRead: 1, cacheWrite: 1 } });
const pi = (...providers: string[]) => ({ model: model(providers[0]!), modelRegistry: { getAvailable: () => providers.map(model) } }) as unknown as ExtensionContext;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const TOPICS = ['parcel', 'walrus', 'ledger', 'copper', 'saffron', 'glacier'] as const;
const rule = (topic: string) => `Label every ${topic} with its owner before it leaves`;
type Kind = 'habits' | 'entry' | 'merge';
type Shown = { candidates: { statement: string; records: { id: string; text: string; message?: string }[] }[] };
const fails = (code: FailureCode) => { throw new EvolutionError(code); };

/** One store, work in `scopes` on each of the last days, `topics` said in four sessions of each, a dream whenever
 * asked for, and a clock to move. `on` answers or throws for a call, else it is answered fairly. */
class Drill {
	readonly dir = mkdtempSync(join(tmpdir(), 'pme-late-'));
	readonly s: MemoryStore;
	/** Every call, in order: what about, to whom, and for the entry check about how many. */
	asked: string[] = [];
	/** The lines each entry check was asked about. */
	checks: string[][] = [];
	on: (kind: Kind, provider: string, input: string) => unknown = () => undefined;
	/** What the habit call finds. */
	topics: readonly string[];
	private readonly says: (topic: string) => string;
	private n = 0;
	constructor(topics: readonly string[] = TOPICS, { scopes = ['/p'], policy, says = rule, days = [28, 21, 14, 7], work = 30 }: { scopes?: string[]; policy?: object; says?: (topic: string) => string; days?: number[]; work?: number } = {}) {
		this.topics = topics;
		if (policy) writeFileSync(join(this.dir, 'recovery.json'), JSON.stringify(policy));
		this.s = new MemoryStore(this.dir);
		for (const [k, scope] of scopes.entries()) {
			for (let d = work; d > 0; d--) this.s.capture({ id: `user:w${k}-${d}:x`, scope, kind: 'user', content: 'go on', createdAt: ago(d) });
			for (const [i, d] of days.entries()) for (let from = 0; from < topics.length; from += 15)
				this.s.capture({ id: `compact:q${k}-${i}-${from}:1`, scope, kind: 'summary', createdAt: ago(d), content: `## Constraints & Preferences\n${topics.slice(from, from + 15).map((t) => `- ${says(t)} (hall ${k}${i})`).join('\n')}` });
		}
		this.learned();
		this.says = says;
	}
	learned() { for (let id; (id = this.s.pending(undefined, true)); ) this.s.finishEvolution(this.s.beginEvolution(id, true)!, [], 'primary/model'); }
	/** `days` later, with work on each of them. */
	pass(days: number, scope = '/p') {
		for (let d = 0; d < days; d++) { mock.timers.setTime(Date.now() + DAY); this.s.capture({ id: `user:n${++this.n}:x`, scope, kind: 'user', content: 'go on', createdAt: ago(0.01) }); }
		this.learned();
	}
	complete = async (c: ExtensionContext, system: string, input: string) => {
		const kind: Kind = system === HABIT_PROMPT ? 'habits' : system === ENTRY_PROMPT ? 'entry' : 'merge', provider = c.model!.provider;
		const about = kind === 'entry' ? (JSON.parse(input) as Shown).candidates : [];
		this.asked.push(`${kind}${about.length ? ` ${about.length}` : ''} ${provider}`);
		if (about.length) this.checks.push(about.map((x) => x.statement));
		const own = await this.on(kind, provider, input);
		const text = typeof own === 'string' ? own : kind === 'entry' ? passEntries(input) : kind === 'merge' ? '{"operations":[]}' : this.group(input);
		return { model: `${provider}/model`, text };
	};
	/** A fair answer about the habits. */
	group(input: string): string {
		const q = JSON.parse(input) as { habits?: { id: string; statement: string }[]; records: { id: string; content: string }[] };
		return JSON.stringify({ single: [], patterns: this.topics.map((t) => ({ statement: this.says(t), same: q.habits?.find((h) => h.statement === this.says(t))?.id ?? null,
			cites: q.records.filter((r) => r.content.includes(t)).map((r) => r.id), assistantSaid: [], replaces: null, category: 'process' })).filter((p) => p.cites.length) });
	}
	/** One run, and the calls it made. */
	async dream(options: Partial<DreamOptions> = {}, host = pi('primary', 'backup')): Promise<DreamReport & { asked: string[] }> {
		this.asked = [];
		const report = await runDream(this.s, host, AbortSignal.timeout(20_000), { policy: { ...DEFAULT_DREAM_POLICY, habits: true, callsPerRun: 0 }, manual: true, complete: this.complete as never, ...options });
		return { ...report, asked: this.asked };
	}
	/** The first run, whose versions settle while no model answers the entry check. */
	async unanswered(): Promise<void> {
		this.on = (kind) => { if (kind === 'entry') fails('timeout'); };
		const report = await this.dream();
		assert.ok(report.habits.versions > 0, 'fixture: a version settled');
		assert.deepEqual(this.lines(), [], 'fixture: without them');
		this.on = () => undefined;
		this.later();
	}
	/** Two hours on: the calls of this hour are free again, and no model rests. */
	later() { mock.timers.setTime(Date.now() + DAY / 12); }
	state(): HabitState { return parseHabitState(this.s.habitState())!; }
	/** What a pattern of the list is taken for from here on. */
	mark(topic: string, change: (p: Pattern) => Partial<Pattern>) { const state = this.state(); this.s.setHabitState({ ...state, patterns: state.patterns.map((p) => (p.statement.includes(topic) ? { ...p, ...change(p) } : p)) }); }
	pattern(topic: string): Pattern { return this.state().patterns.find((p) => p.statement.includes(topic))!; }
	records(topic: string) { return this.s.readMemories().filter((m) => m.content.includes(topic) && !m.habit); }
	lines(): string[] { return this.s.readMemories().filter(member).map((m) => m.content).sort(); }
	/** The events that changed the profile: kind, version, and what they added. */
	changes(): { id: string; kind: string; version: number; added: string[] }[] {
		return this.sql("SELECT id,data FROM events WHERE json_extract(data,'$.kind') IN ('profile_version','profile_change') ORDER BY rowid")
			.map((row) => ({ id: String(row.id), event: JSON.parse(String(row.data)) as { kind: string; profile: { version: number; added: string[] } } }))
			.map(({ id, event }) => ({ id, kind: event.kind, version: event.profile.version, added: event.profile.added }));
	}
	sql(text: string, ...values: (string | number)[]): Record<string, unknown>[] {
		const db = openDatabase(join(this.dir, 'memory.sqlite'));
		try { return db.prepare(text).all(...values) as Record<string, unknown>[]; } finally { db.close(); }
	}
	close() { this.s.close(); rmSync(this.dir, { recursive: true, force: true }); }
}
/** A test on a clock of its own. */
const using = (fn: (d: Drill) => Promise<void>, ...how: ConstructorParameters<typeof Drill>) => async () => {
	mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-06-01T08:00:00Z') });
	let d: Drill | undefined;
	try { d = new Drill(...how); await fn(d); } finally { d?.close(); mock.timers.reset(); }
};

test('in one run the model that answered is asked first once the selected one brought no answer; the next run starts with the selected one again', async () => {
	for (const code of ['timeout', 'provider', 'interrupted'] as const) await using(async (d) => {
		d.on = (_kind, provider) => { if (provider === 'primary') fails(code); };
		const report = await d.dream();
		assert.deepEqual(report.asked, ['habits primary', 'habits backup', 'entry 6 backup'], code);
		assert.deepEqual(report.failures, [`primary/model: habits ${code}`]);
		assert.equal(d.lines().length, 6, `${code}: in the profile with the version they were due at`);
		assert.deepEqual(d.changes().map((c) => [c.kind, c.added.length]), [['profile_version', 6]]);
		d.on = () => undefined;
		d.later();
		d.s.capture({ id: 'compact:later:1', scope: '/p', kind: 'summary', content: `## Constraints & Preferences\n- ${rule('parcel')} (annex)`, createdAt: ago(0.01) });
		d.learned();
		assert.deepEqual((await d.dream()).asked, ['habits primary'], `${code}: a new run`);
	})();
});

/** Two records alike enough to be tidied, and not of the last few minutes. */
const tidy = (d: Drill) => {
	d.s.capture({ id: 'compact:m1:1', scope: '/p', kind: 'summary', createdAt: ago(3), content: '## Progress\n### Done\n- Atlas release notes drafted for version 2 rollout plan\n- Atlas release notes drafted for the rollout plan, then reviewed by docs' });
	d.learned();
	d.sql("UPDATE events SET data=json_set(data,'$.at',?) RETURNING id", ago(1));
};

test('only silence counts: after a reply that could not be used the selected model is still asked first, about merges, habits and the check alike', async () => {
	for (const [code, merges, then] of [['invalid_output', ['merge primary', 'merge backup'], 'primary'], ['output_limit', ['merge primary', 'merge backup'], 'primary'], ['timeout', ['merge backup'], 'backup']] as const) await using(async (d) => {
		tidy(d);
		d.on = (kind, provider) => { if (kind === 'merge' && provider === 'primary') fails(code); };
		assert.deepEqual((await d.dream({ policy: { ...DEFAULT_DREAM_POLICY, habits: true } })).asked, ['merge primary', 'merge backup', ...merges, `habits ${then}`, `entry 6 ${then}`], code);
	})();
});

test('the stand-in asked first has no more rights than another: it rests, the host says no, or no call is left, and it is not asked', async () => {
	const silent = (kind: Kind, provider: string) => { if (kind === 'habits' && provider === 'primary') fails('timeout'); };
	// It rests by the time the entry check comes: the selected model is asked, as before.
	await using(async (d) => {
		d.on = (kind, provider) => { silent(kind, provider); if (kind === 'habits' && provider === 'backup') d.sql("INSERT INTO route_health VALUES ('model:backup/model',?,'provider') RETURNING id", Date.now() + 600_000); };
		assert.deepEqual((await d.dream()).asked, ['habits primary', 'habits backup', 'entry 6 primary']);
	})();
	// The host lets nothing more go to it: that is no failure, nothing is held against the lines, and no other is asked.
	await using(async (d) => {
		d.on = silent;
		let to: string[] = [];
		const allow = async (m: { provider: string }) => { to.push(m.provider); return to.length < 3; };
		assert.deepEqual((await d.dream({ allow: allow as never })).asked, ['habits primary', 'habits backup']);
		assert.deepEqual(to, ['primary', 'backup', 'backup']);
		assert.equal(d.state().atMost, undefined);
		assert.deepEqual(d.pattern('parcel').check?.asks, { due: true });
	})();
	// Dreaming may use half the hour's calls: three here, and the third is the check's.
	await using(async (d) => {
		d.on = silent;
		assert.deepEqual((await d.dream()).asked, ['habits primary', 'habits backup', 'entry 6 backup']);
		assert.equal(d.lines().length, 6);
	}, TOPICS, { policy: { callsPerHour: 6 } })();
	await using(async (d) => {
		d.on = silent;
		assert.deepEqual((await d.dream()).asked, ['habits primary', 'habits backup']);
		assert.equal(d.state().atMost, undefined, 'nobody was asked, so nothing was too much');
	}, TOPICS, { policy: { callsPerHour: 4 } })();
	// It goes silent itself: the selected model is asked after it, as any second one is.
	await using(async (d) => {
		d.on = (kind, provider) => { silent(kind, provider); if (kind === 'entry' && provider === 'backup') fails('timeout'); };
		assert.deepEqual((await d.dream()).asked, ['habits primary', 'habits backup', 'entry 6 backup', 'entry 6 primary']);
		assert.equal(d.lines().length, 6);
	})();
	// And from then on first again. Here nobody is asked after it: what the question holds was forgotten meanwhile.
	await using(async (d) => {
		tidy(d);
		let merges = 0;
		d.on = (kind, provider, input) => {
			if (kind !== 'merge') return;
			if (provider === 'primary') fails('timeout');
			if (++merges < 2) return;
			const { content } = (JSON.parse(input) as { groups: { records: { content: string }[] }[] }).groups[0]!.records[0]!;
			d.s.act(d.s.readMemories().find((m) => m.content === content)!.id, 'forget');
			fails('timeout');
		};
		const { asked } = await d.dream({ policy: { ...DEFAULT_DREAM_POLICY, habits: true } });
		assert.deepEqual(asked, ['merge primary', 'merge backup', 'merge backup', 'habits primary', 'entry 6 primary']);
	})();
});

test('what a version settled without joins as soon as the check has read it, as inferred, in a change of its own, said and undone as one', using(async (d) => {
	await d.unanswered();
	assert.deepEqual(d.changes(), [], 'a version that changed nothing writes no event');
	assert.deepEqual(d.pattern('parcel').check?.asks, { fails: 1, due: true }, 'and what it settled without is remembered');
	const report = await d.dream();
	assert.deepEqual([report.asked, report.habits.versions, report.habits.added], [['entry 1 primary'], 0, 1]);
	const [change] = d.changes(), [line] = d.s.profileMembers();
	assert.deepEqual([change!.kind, change!.version, change!.added], ['profile_change', 1, [line!.memory.id]]);
	assert.deepEqual([line!.memory.content, line!.memory.profile!.basis, line!.memory.profile!.version, line!.memory.profile!.applies], [rule('parcel'), 'inferred', 1, '/p']);
	assert.equal(d.pattern('parcel').check?.asks, undefined, 'nothing is left waiting');
	// Said once, as any change between versions, and not as one the person said outright.
	const { clocks } = d.s.takeProfileNotices('local', ['global', '/p']);
	assert.equal(noticeText(clocks, { help: false }), `Profile (this project): added "${rule('parcel')}". Undo: /memory undo ${change!.id}`);
	assert.deepEqual(d.s.takeProfileNotices('local', ['global', '/p']).clocks.flatMap((c) => c.events), []);
	// Marked once more by whatever chance, it does not join again.
	d.mark('parcel', (p) => ({ check: { ...p.check, asks: { due: true } } }));
	assert.deepEqual([(await d.dream()).failures, d.changes().length, d.pattern('parcel').check?.asks], [[], 1, undefined]);
	// Taken back by the person, it stays out, whatever the count says, at the next versions too; and it counts as turned down.
	d.s.undo(change!.id);
	assert.deepEqual(d.lines(), []);
	assert.equal(d.s.profileSummary('local', ['/p'])[0]!.turnedDown, 1);
	d.mark('parcel', () => ({ statement: 'Put the name of its owner on every parcel before it leaves', check: { yes: [0, 1, 2, 3].map((i) => `q0-${i}-0`), asks: { due: true } } }));
	assert.deepEqual([(await d.dream()).asked, d.lines()], [[], []], 'not even were it marked as waiting, in other words');
	d.mark('parcel', () => ({ statement: rule('parcel') }));
	for (let week = 0; week < 3; week++) {
		d.pass(7);
		d.s.capture({ id: `compact:again${week}:1`, scope: '/p', kind: 'summary', content: `## Constraints & Preferences\n- ${rule('parcel')} (annex ${week})`, createdAt: ago(0.01) });
		d.learned();
		const next = await d.dream();
		assert.ok(next.habits.versions > 0);
		assert.deepEqual([next.asked, d.lines()], [['habits primary'], []], 'nor is it asked about again');
	}
}, TOPICS.slice(0, 1)));

test('a line waiting for the check joins only if it still stands when it comes: not once the person took away what it rests on, nor on too few sessions', async () => {
	const acts: [string, (d: Drill) => void, joins: boolean][] = [
		['nothing', () => {}, true],
		['forgot what it rests on', (d) => { for (const m of d.records('parcel')) d.s.act(m.id, 'forget'); }, false],
		['forgot one, three are left', (d) => { d.s.act(d.records('parcel')[0]!.id, 'forget'); }, true],
		['forgot two, two are too few', (d) => { for (const m of d.records('parcel').slice(0, 2)) d.s.act(m.id, 'forget'); }, false],
		['corrected them', (d) => { for (const m of d.records('parcel')) d.s.act(m.id, 'correct', `Leave the parcel in hall ${m.content.at(-2)} unlabelled`); }, false],
		['undid what brought them', (d) => { for (const m of d.records('parcel')) d.s.undo(String(d.sql("SELECT id FROM events WHERE EXISTS (SELECT 1 FROM json_each(json_extract(data,'$.after')) WHERE json_extract(value,'$.id')=?)", m.id)[0]!.id)); }, false],
		['marked the sessions not theirs', (d) => { d.s.disownSessions(['q0-0-0', 'q0-1-0']); }, false],
	];
	for (const [what, act, joins] of acts) for (const when of ['before the check', 'while it is answered'] as const) await using(async (d) => {
		await d.unanswered();
		if (when === 'before the check') act(d);
		else d.on = (kind) => { if (kind === 'entry') act(d); };
		await d.dream();
		assert.deepEqual(d.lines(), joins && (when === 'before the check' || what === 'nothing') ? [rule('parcel')] : [], `${what}, ${when}`);
		// Counted anew in the next run: in then, if it still stands, and without a second call when it was read.
		d.on = () => undefined;
		d.later();
		const next = await d.dream();
		assert.deepEqual(d.lines(), joins ? [rule('parcel')] : [], `${what}, ${when}: the run after`);
		assert.deepEqual(next.asked.filter((x) => x.startsWith('entry')), [], `${what}, ${when}`);
		assert.equal(d.pattern('parcel')?.check?.asks, undefined, `${what}, ${when}: it waits no more`);
	}, TOPICS.slice(0, 1))();
	// One of their own statements that they mark not theirs: no evidence of an inferred habit less, yet it is counted anew first.
	await using(async (d) => {
		d.s.capture({ id: 'user:own:1', scope: '/p', kind: 'user', content: 'From now on, always label every parcel with its owner before it leaves', createdAt: ago(1) });
		d.s.finishEvolution(d.s.beginEvolution('user:own:1')!, [{ kind: 'preference', content: 'Every parcel is labelled with its owner before it leaves' }], 'primary/model');
		await d.unanswered();
		const own = d.records('parcel').find((m) => m.evidence?.basis === 'user_statement')!;
		d.on = (kind, _provider, input) => {
			if (kind !== 'entry') return undefined;
			assert.equal(d.s.notMine([own.id]).changed, 1);
			const answer = JSON.parse(passEntries(input)) as { candidates: object[] };
			return JSON.stringify({ candidates: answer.candidates.map((c) => ({ ...c, says: null })) }); // not laid down for good
		};
		await d.dream();
		assert.deepEqual(d.lines(), []);
		d.on = () => undefined;
		d.later();
		await d.dream();
		assert.deepEqual(d.lines(), [rule('parcel')]);
	}, TOPICS.slice(0, 1))();
	// What dreaming merged stands or falls with the record it became.
	await using(async (d) => {
		await d.unanswered();
		const [first, second] = d.records('parcel');
		d.sql("UPDATE memories SET data=json_set(data,'$.status','forgotten','$.supersededBy',?) WHERE id=? RETURNING id", second!.id, first!.id);
		d.mark('parcel', (p) => ({ cites: p.cites.filter((id) => id !== second!.id) }));
		d.on = (kind) => { if (kind === 'entry') d.s.act(second!.id, 'forget'); };
		await d.dream();
		assert.deepEqual(d.lines(), []);
	}, TOPICS.slice(0, 1))();
	// Nor with a version that settles in that very run.
	await using(async (d) => {
		await d.unanswered();
		d.pass(7);
		d.on = (kind) => { if (kind === 'entry') acts[1]![1](d); };
		assert.ok((await d.dream()).habits.versions > 0);
		assert.deepEqual(d.lines(), []);
	}, TOPICS.slice(0, 1))();
});

// Read by the check, yet left out of that run, as the person forgot one of four records meanwhile: what then keeps it out is not the check.
test('one the check has read still joins only as any habit does: with habits on, about what a profile holds, on words of the person, and where a version has settled', async () => {
	const read = async (d: Drill) => {
		await d.unanswered();
		d.on = (kind) => { if (kind === 'entry') d.s.act(d.records('parcel')[0]!.id, 'forget'); };
		await d.dream();
		assert.deepEqual([d.lines(), d.pattern('parcel').check?.asks?.due], [[], true]);
		d.on = () => undefined;
		d.later();
	};
	await using(async (d) => {
		await read(d);
		await d.dream({ policy: { ...DEFAULT_DREAM_POLICY, habits: false } });
		assert.deepEqual(d.lines(), [], 'habits are off');
		await d.dream();
		assert.deepEqual(d.lines(), [], 'and on again: nothing waited meanwhile');
		d.pass(7);
		await d.dream();
		assert.deepEqual(d.changes().map((c) => [c.kind, c.version, c.added.length]), [['profile_version', 2, 1]]);
	}, TOPICS.slice(0, 1))();
	await using(async (d) => {
		await read(d);
		d.mark('parcel', () => ({ category: 'other' }));
		await d.dream();
		assert.deepEqual(d.lines(), [], 'nothing a profile holds');
	}, TOPICS.slice(0, 1))();
	await using(async (d) => {
		await read(d);
		for (const i of [1, 2, 3]) d.sql("INSERT INTO resident_shown(session,habit,pattern,shown_at) VALUES (?,'habit:x','x',?) RETURNING session", `q0-${i}-0`, ago(1));
		await d.dream();
		assert.deepEqual(d.lines(), [], 'only sessions that were shown the profile, and no word of the person');
	}, TOPICS.slice(0, 1))();
	await using(async (d) => {
		await read(d);
		d.pass(40);
		assert.ok((await d.dream()).habits.versions > 0);
		assert.deepEqual([d.lines(), d.changes()], [[], []], 'not heard of for too long meanwhile');
	}, TOPICS.slice(0, 1))();
	// One the check has read that no version settled without waits for the next version.
	await using(async (d) => {
		await d.unanswered();
		d.mark('walrus', () => ({ check: { yes: [0, 1, 2, 3].map((i) => `q0-${i}-0`) } }));
		await d.dream();
		assert.deepEqual(d.lines(), [rule('parcel')]);
	}, TOPICS.slice(0, 2))();
	// Said in one project three times and once in another, it applies everywhere, and everywhere has settled a version. Without
	// the one it applies in the first alone, which has worked three days: it waits for the first version there.
	await using(async (d) => {
		for (const [i, day] of [21, 14, 7].entries()) d.s.capture({ id: `compact:own${i}:1`, scope: '/q', kind: 'summary', createdAt: ago(day), content: `## Constraints & Preferences\n- ${rule('parcel')} (yard ${i})` });
		d.learned();
		await d.unanswered();
		assert.equal(d.pattern('parcel').check?.asks?.due, true);
		d.s.act(d.records('parcel').find((m) => m.scope === '/p')!.id, 'forget');
		assert.deepEqual([(await d.dream()).habits.versions, d.lines()], [0, []]);
		d.later();
		d.pass(4, '/q');
		assert.ok((await d.dream()).habits.versions > 0);
		assert.deepEqual(d.changes().map((c) => [c.kind, c.version, c.added.length]), [['profile_version', 1, 1]]);
	}, TOPICS.slice(0, 1), { days: [28] })();
});

test('one that was asked about between two versions, as said outright, and found no rule of theirs waits for its version, though the check was once unanswered', using(async (d) => {
	// Said in two sessions, so no habit yet when the version settles.
	for (const [i, day] of [24, 12].entries()) d.s.capture({ id: `compact:o${i}:1`, scope: '/p', kind: 'summary', createdAt: ago(day), content: `## Constraints & Preferences\n- ${rule('walrus')} (yard ${i})` });
	d.learned();
	d.topics = ['parcel', 'walrus'];
	assert.ok((await d.dream()).habits.versions > 0);
	assert.deepEqual(d.lines(), [rule('parcel')]);
	d.pass(1);
	d.s.capture({ id: 'user:own:1', scope: '/p', kind: 'user', content: 'From now on, always label every walrus with its owner before it leaves', createdAt: ago(0.02) });
	d.s.finishEvolution(d.s.beginEvolution('user:own:1')!, [{ kind: 'preference', content: 'Every walrus is labelled with its owner before it leaves' }], 'primary/model');
	let dead = true;
	d.on = (kind, _provider, input) => {
		if (kind === 'habits') {
			const answer = JSON.parse(d.group(input)) as { patterns: object[] };
			return JSON.stringify({ ...answer, patterns: answer.patterns.map((x) => ({ ...x, lasting: true })) });
		}
		if (kind !== 'entry') return undefined;
		if (dead) fails('timeout');
		const answer = JSON.parse(passEntries(input)) as { candidates: object[] };
		return JSON.stringify({ candidates: answer.candidates.map((c) => ({ ...c, says: null })) });
	};
	await d.dream();
	assert.deepEqual(d.pattern('walrus').check?.asks, { lasting: true, fails: 1 }, 'no version settled without it');
	dead = false;
	d.pass(1);
	assert.deepEqual([(await d.dream()).asked, d.lines()], [['entry 1 primary'], [rule('parcel')]]);
	d.pass(5);
	assert.ok((await d.dream()).habits.versions > 0);
	assert.deepEqual(d.changes().map((c) => [c.kind, c.version, c.added.length]), [['profile_version', 1, 1], ['profile_version', 2, 1]]);
}, TOPICS.slice(0, 1)));

test('a version that settles in the run in which the check comes back does not take the line in twice', using(async (d) => {
	await d.unanswered();
	d.pass(7);
	const report = await d.dream();
	assert.ok(report.habits.versions > 0, 'fixture: the next version settles');
	const [line] = d.s.profileMembers();
	assert.deepEqual(d.changes().map((c) => [c.kind, c.version, c.added]), [['profile_change', 1, [line!.memory.id]]]);
	assert.deepEqual([d.lines().length, line!.memory.revision], [1, 1]);
	d.pass(7);
	d.s.capture({ id: 'compact:again:1', scope: '/p', kind: 'summary', content: `## Constraints & Preferences\n- ${rule('parcel')} (annex)`, createdAt: ago(0.01) });
	d.learned();
	assert.ok((await d.dream()).habits.versions > 0);
	assert.deepEqual([d.lines().length, d.changes().flatMap((c) => c.added).length], [1, 1], 'nor at the version after');
}, TOPICS.slice(0, 1)));

test('one that no longer qualified when the check came waits for a version like any other', using(async (d) => {
	await d.unanswered();
	const [first, second] = d.records('parcel');
	const forgets = [first!, second!].map((m) => d.s.act(m.id, 'forget'));
	await d.dream();
	assert.equal(d.pattern('parcel').check?.asks, undefined);
	for (const event of forgets) d.s.undo(event);
	d.pass(1);
	assert.deepEqual((await d.dream()).asked, ['habits primary'], 'it qualifies again, and nothing is due');
	assert.deepEqual(d.lines(), []);
	d.pass(6);
	assert.deepEqual((await d.dream()).asked, ['entry 1 primary']);
	assert.deepEqual(d.changes().map((c) => [c.kind, c.version, c.added.length]), [['profile_version', 2, 1]]);
}, TOPICS.slice(0, 1)));

test('no answer from any model is no failure of any line: half as many are asked about next, what the person said outright first, and one alone counts', using(async (d) => {
	const theirs = d.s.readMemories().find((m) => m.content.includes('glacier'))!;
	d.s.capture({ id: 'user:own:1', scope: '/p', kind: 'user', content: `From now on, always label every glacier with its owner before it leaves`, createdAt: ago(1) });
	d.s.finishEvolution(d.s.beginEvolution('user:own:1')!, [{ kind: 'preference', content: 'Every glacier is labelled with its owner before it leaves' }], 'primary/model');
	assert.ok(theirs);
	let dead = true;
	d.on = (kind, _provider, input) => {
		if (kind === 'entry' && dead) fails('timeout');
		if (kind !== 'habits') return undefined;
		// The habit call finds it last, and says that it was laid down for good.
		const answer = JSON.parse(d.group(input)) as { patterns: { statement: string; lasting?: true }[] };
		for (const p of answer.patterns) if (p.statement.includes('glacier')) p.lasting = true;
		return JSON.stringify(answer);
	};
	const sizes: number[] = [];
	for (let run = 0; run < 4; run++) {
		d.checks = [];
		await d.dream();
		assert.ok(d.checks.every((c) => c.join() === d.checks[0]!.join()), 'the second model is asked the same');
		sizes.push(d.checks[0]!.length);
		assert.ok(d.checks[0]!.includes(rule('glacier')), `run ${run}: the one they said outright is among them`);
		assert.equal(d.state().patterns.filter((p) => p.check?.asks?.fails).length, run < 3 ? 0 : 1);
		d.later();
	}
	assert.deepEqual(sizes, [6, 3, 2, 1]);
	// The models answer again: the others are not held up by the one that failed alone, and all of them come in.
	dead = false;
	const joined: number[] = [];
	for (let run = 0; run < 8 && d.lines().length < 6; run++) { assert.deepEqual((await d.dream()).failures, []); joined.push(d.lines().length); d.later(); }
	assert.deepEqual(d.lines(), TOPICS.map(rule).sort());
	assert.equal(d.state().atMost, undefined, 'and nothing is left of it');
	assert.equal(d.s.profileMembers().filter((m) => m.memory.profile!.basis === 'explicit').length, 1);
	assert.deepEqual(joined, [1, 2, 3, 4, 5, 6]);
	assert.deepEqual(d.changes().map((c) => [c.kind, c.added.length]), Array(6).fill(['profile_change', 1]), 'the one said outright once as well');
}));

test('once a model answers, twice as many are asked about, until none is left out', using(async (d) => {
	let dead = true;
	d.on = (kind) => { if (kind === 'entry' && dead) fails('provider'); };
	const seen: [number, number | undefined, number][] = [];
	for (let run = 0; run < 5; run++) {
		if (run === 2) dead = false;
		d.checks = [];
		await d.dream();
		seen.push([d.checks[0]?.length ?? 0, d.state().atMost?.local, d.lines().length]);
		d.later();
	}
	assert.deepEqual(seen, [[6, 3, 0], [3, 2, 0], [2, 4, 2], [4, undefined, 6], [0, undefined, 6]]);
}));

test('a model that did answer the check, by a refusal or with nothing to read, counts for every line it was asked about, as before', async () => {
	for (const [what, on] of [['safety', () => fails('safety')], ['invalid_output', () => fails('invalid_output')], ['no JSON', () => 'sorry']] as const) await using(async (d) => {
		d.on = (kind) => (kind === 'entry' ? on() : undefined);
		await d.dream();
		assert.equal(d.state().atMost, undefined, what);
		assert.deepEqual(d.state().patterns.map((p) => p.check?.asks), Array(6).fill({ fails: 1, due: true }), what);
		d.later();
		assert.deepEqual((await d.dream()).asked, ['entry 1 primary'], `${what}: one at a time after it`);
	})();
	// Cut off while it was answered: that may well be because there were too many.
	await using(async (d) => {
		d.on = (kind) => { if (kind === 'entry') fails('output_limit'); };
		await d.dream();
		assert.deepEqual(d.state().atMost, { local: 3 });
		assert.ok(d.state().patterns.every((p) => !p.check?.asks?.fails));
	})();
	assert.equal(MAX_CHECK_FAILURES, 3);
});

test('a host member whose lines no model answers about does not hold up another: each is cut to half on its own, and among equals the one that failed less goes first', async () => {
	const two = async (d: Drill) => {
		// One member's records are read a run; by the time both have run their seven days, both have habits to check.
		await d.dream(); d.later(); await d.dream();
		d.pass(3, 'host:user:ann'); d.pass(3, 'host:user:bob');
	};
	const lines = (d: Drill, who: string) => d.s.profileMembers().filter((m) => m.memory.scope === `host:user:${who}`).length;
	const about = (input: string) => (JSON.parse(input) as Shown).candidates[0]!.records[0]!.text.includes('hall 0') ? 'ann' : 'bob';
	const how = { scopes: ['host:user:ann', 'host:user:bob'], work: 0 };
	await using(async (d) => {
		await two(d);
		d.on = (kind, _provider, input) => { if (kind === 'entry' && about(input) === 'ann') fails('timeout'); };
		assert.ok((await d.dream()).habits.versions > 0);
		assert.deepEqual([d.state().atMost, lines(d, 'bob')], [{ 'host:user:ann': 2 }, 0]);
		d.later();
		assert.deepEqual([(await d.dream()).asked, lines(d, 'bob')], [['entry 3 primary'], 3], 'all of the other one at the next run');
		for (const m of d.s.readMemories()) if (m.scope === 'host:user:ann') d.s.act(m.id, 'forget');
		d.later();
		await d.dream();
		assert.deepEqual([d.state().atMost, lines(d, 'ann')], [undefined, 0], 'nothing of theirs waits, nothing is remembered');
	}, TOPICS.slice(0, 3), how)();
	await using(async (d) => {
		await two(d);
		const who: string[] = [];
		let dead = true;
		d.on = (kind, provider, input) => {
			if (kind !== 'entry') return;
			if (provider === 'primary') who.push(about(input));
			if (dead || about(input) === 'ann') fails('timeout');
		};
		for (let run = 0; run < 5; run++) { if (run === 3) dead = false; await d.dream(); d.later(); }
		assert.deepEqual(who, ['ann', 'bob', 'ann', 'bob', 'bob']);
		assert.deepEqual([lines(d, 'ann'), lines(d, 'bob')], [0, 2]);
	}, TOPICS.slice(0, 2), how)();
	// A line set down is not asked about, so what it failed before does not put its owner last.
	await using(async (d) => {
		await two(d);
		d.on = (kind) => { if (kind === 'entry') fails('timeout'); };
		await d.dream();
		const state = d.state();
		for (const p of state.patterns) p.check = { asks: p.owner.endsWith('bob') ? { fails: 1, due: true } : p.statement.includes('parcel') ? { fails: 3, down: [0, 1, 2, 3].map((i) => `q0-${i}-0`), due: true } : { due: true } };
		d.s.setHabitState(state);
		d.on = () => undefined;
		d.later();
		assert.deepEqual([(await d.dream()).asked, lines(d, 'ann'), lines(d, 'bob')], [['entry 1 primary'], 1, 0]);
	}, TOPICS.slice(0, 2), how)();
});

// Said in the docs as the exception to "with every model well nothing is different from 0.15.0".
test('what one call had no room for at a version, or a second host member had to wait for, joins at the next run as well', async () => {
	const many = Array.from({ length: 30 }, (_, i) => `crate${String.fromCharCode(97 + (i % 26))}${i}`);
	const long = (t: string) => `Label every ${t} with its owner, the hall it came from and the day it leaves, and write the same three on the sheet that travels with the ${t} so whoever signs for it can compare them`;
	await using(async (d) => {
		const first = await d.dream(), missing = 30 - d.lines().length;
		assert.ok(first.habits.versions > 0 && missing > 0 && missing < 10, `fixture: ${missing} had no room`);
		assert.deepEqual(first.failures, []);
		d.later();
		const second = await d.dream();
		assert.deepEqual([second.asked.at(-1), second.habits.versions, d.lines().length], [`entry ${missing} primary`, 0, 30]);
	}, many, { says: long, days: [29, 26, 23, 20, 17, 14, 11, 8, 5, 3] })();
	await using(async (d) => {
		// One member's records are read a run; by the time both have run their seven days, both have habits to check.
		await d.dream(); d.later(); await d.dream();
		d.pass(3, 'host:user:ann'); d.pass(3, 'host:user:bob');
		const owners = () => [...new Set(d.s.profileMembers().map((m) => m.memory.scope))].sort();
		const first = await d.dream();
		assert.deepEqual([first.asked.filter((x) => x.startsWith('entry')), first.habits.versions, owners()], [['entry 2 primary'], 2, ['host:user:ann']]);
		d.later();
		const second = await d.dream();
		assert.deepEqual([second.asked, second.habits.versions, owners()], [['entry 2 primary'], 0, ['host:user:ann', 'host:user:bob']]);
		assert.ok(d.checks.every((c) => c.length === 2), 'and never asked about together');
	}, TOPICS.slice(0, 2), { scopes: ['host:user:ann', 'host:user:bob'], work: 0 })();
});
