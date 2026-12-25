import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { MemoryStore } from './memory-store.ts';
import { DEFAULT_DREAM_POLICY } from './dream-policy.ts';
import { runDream } from './dream.ts';
import { ENTRY_PROMPT } from './entry.ts';
import { HABIT_PROMPT, parseHabitState } from './patterns.ts';
import { member } from './profile.ts';
import { EvolutionError } from './recovery.ts';
import { openDatabase } from './sqlite.ts';

// F44: what an older release captured does not say who was talking, so a newly inferred habit counts the sessions since the
// upgrade only. The store of an older release is one with sources and no `speakers_since`; the clock is the test's own.
const host = { model: { provider: 'fake', id: 'model' } } as unknown as ExtensionContext;
const DAY = 86_400_000, START = Date.UTC(2026, 2, 2, 9);
const HABIT = 'Findings go into the report file', FIRST = '1970-01-01T00:00:00.000Z';
interface Sent { habits?: { id: string; statement: string }[]; records: { id: string; content: string }[] }
interface Shown { entries: { id: string; statement: string }[]; candidates: { id: string; statement: string; records: { id: string; message?: string }[] }[] }

class World {
	private readonly dir = mkdtempSync(join(tmpdir(), 'pme-known-'));
	s = new MemoryStore(this.dir);
	/** The groups the habit call makes, by their words; `takes`: the line the entry check says each takes the place of. */
	groups: { statement: string; match: RegExp; replaces?: string }[] = [{ statement: HABIT, match: /report file/u }];
	takes: Record<string, string> = {};
	/** No model answers the entry check. */
	silent = false;
	private readonly shown: { statement: string; sessions: number }[] = [];
	/** How many sessions each entry check was shown for a line. */
	asked(statement = HABIT): number[] { return this.shown.filter((x) => x.statement === statement).map((x) => x.sessions); }
	private n = 0;
	private db<T>(fn: (db: ReturnType<typeof openDatabase>) => T): T { const db = openDatabase(join(this.dir, 'memory.sqlite')); try { return fn(db); } finally { db.close(); } }
	since(): string | undefined { return this.db((db) => db.prepare("SELECT value FROM metadata WHERE key='speakers_since'").get()?.value as string | undefined); }
	reopen(): void { this.s.close(); this.s = new MemoryStore(this.dir); }
	/** As a release that did not know the line left it: opened here for the first time now. */
	upgrade(): void { this.pass(1); this.db((db) => db.prepare("DELETE FROM metadata WHERE key='speakers_since'").run()); this.reopen(); }
	pass(days: number): void { mock.timers.tick(days * DAY); }
	/** A message in a session of today's, learned into a record of its words: the person's, or a brief filed as theirs. */
	typed(session: string, content: string): void {
		const id = `user:${session}:${++this.n}`;
		this.s.capture({ id, scope: '/p', kind: 'user', content, createdAt: new Date().toISOString() });
		this.s.finishEvolution(this.s.beginEvolution(id)!, [{ kind: 'preference', content }], 'model');
	}
	/** `HABIT` in other words each time, or another line, in a summary. */
	says(session: string, line = 'The findings are put in the report file', scope = '/p'): void {
		this.s.capture({ id: `compact:${session}:${++this.n}`, scope, kind: 'summary', content: `## Constraints & Preferences\n- ${line} (${this.n}).`, createdAt: new Date().toISOString() });
	}
	/** Work on each of the next days, saying no rule. */
	work(days: number): void { for (let i = 0; i < days; i++) { this.s.capture({ id: `user:w${++this.n}:1`, scope: '/p', kind: 'user', content: 'go on', createdAt: new Date().toISOString() }); this.pass(1); } }
	async dream(): Promise<void> {
		this.db((db) => db.prepare('DELETE FROM model_calls').run());
		const complete = async (_ctx: unknown, system: string, input: string) => {
			const text = (value: unknown) => ({ model: 'fake/model', text: JSON.stringify(value) });
			if (system === HABIT_PROMPT) {
				const sent = JSON.parse(input) as Sent, idOf = (statement?: string) => sent.habits?.find((h) => h.statement === statement)?.id ?? null;
				return text({ single: [], patterns: this.groups.map((g) => ({ statement: g.statement, same: idOf(g.statement), cites: sent.records.filter((r) => g.match.test(r.content)).map((r) => r.id),
					assistantSaid: [], replaces: idOf(g.replaces), category: 'process' })).filter((p) => p.cites.length) });
			}
			if (system !== ENTRY_PROMPT) return text({ operations: [] });
			if (this.silent) throw new EvolutionError('timeout');
			const { candidates, entries } = JSON.parse(input) as Shown;
			this.shown.push(...candidates.map((c) => ({ statement: c.statement, sessions: c.records.length })));
			return text({ candidates: candidates.map((c) => ({ id: c.id, statement: c.statement, states: c.records.map((r) => r.id), part: [], same: null, instance: null,
				replaces: entries.filter((e) => e.statement === this.takes[c.statement]).map((e) => e.id), says: c.records.find((r) => /^From now on/u.test(r.message ?? ''))?.message ?? null })) });
		};
		const report = await runDream(this.s, host, AbortSignal.timeout(20_000), { policy: { ...DEFAULT_DREAM_POLICY, habits: true }, manual: true, complete: complete as never });
		if (!this.silent) assert.deepEqual(report.failures, []);
	}
	profile() { return this.s.readMemories().filter(member).map((m) => [m.content, m.profile!.basis, m.habit!.sessions]).sort(); }
	close(): void { this.s.close(); rmSync(this.dir, { recursive: true, force: true }); }
}
const world = (fn: (w: World) => Promise<void>) => async () => {
	mock.timers.enable({ apis: ['Date'], now: START });
	const w = new World();
	try { await fn(w); } finally { w.close(); mock.timers.reset(); }
};
const RULE = 'From now on every branch is named after its ticket';
/** Briefs to a subagent in four sessions over nine days, filed as the person's words as releases before 0.13.0 did. */
const briefs = (w: World) => { for (let i = 0; i < 4; i++) { w.typed(`b${i}`, `Review change ${i} and put the findings into the report file`); w.pass(3); } };

test('after an upgrade nothing is inferred from the sessions before it, whatever they are filed as; what the person stated comes in, and the habit once it is said in sessions since', world(async (w) => {
	briefs(w);
	w.says('q0', undefined, '/q');
	w.work(4);
	w.typed('u1', RULE);
	w.upgrade();
	assert.equal(w.since(), new Date().toISOString());
	await w.dream();
	assert.deepEqual([w.profile(), w.asked()], [[[RULE, 'explicit', 1]], []], 'nor is it asked about');
	const habits = () => w.profile().filter(([, basis]) => basis === 'inferred');
	w.says('n0');
	w.work(1);
	w.says('n1');
	w.work(7);
	await w.dream();
	assert.deepEqual([w.profile(), w.asked()], [[[RULE, 'explicit', 1]], []], 'two sessions since, seven in all; and what they stated stays, counted by the one before');
	w.says('n2');
	w.work(7);
	await w.dream();
	assert.deepEqual(habits(), [[HABIT, 'inferred', 3]], 'counted by those three');
	assert.deepEqual(w.asked(), [3], 'and judged on them');
	assert.equal(w.s.readMemories().find((m) => member(m) && m.content === HABIT)!.profile!.applies, '/p', 'and it holds where those say it');
	const records = new Map(w.s.readMemories().map((m) => [m.id, m])), cites = parseHabitState(w.s.habitState())!.patterns.find((p) => p.statement === HABIT)!.cites;
	assert.deepEqual([cites.length, cites], [8, cites.toSorted((a, b) => Date.parse(records.get(a)!.createdAt) - Date.parse(records.get(b)!.createdAt))], 'the older records stay with the pattern: they are not found anew');
	w.says('n9');
	w.work(7);
	await w.dream();
	assert.deepEqual(habits(), [[HABIT, 'inferred', 4]], 'and so it is counted from then on');
	// Two of the four were not theirs.
	w.s.disownSessions(['n0', 'n1']);
	w.work(7);
	await w.dream();
	assert.deepEqual(habits(), [], 'nor does it stay on the older ones');
}));

const MAIL = 'Findings go out by mail', mail = (w: World) => { for (let i = 0; i < 4; i++) { w.says(`m${i}`, 'Findings are sent by mail'); w.pass(3); } w.work(4); w.groups = [{ statement: MAIL, match: /by mail/u }]; };

test('a habit said only before the upgrade does not take a line\'s place, nor is that asked about; said since, it does once those sessions make it one', world(async (w) => {
	mail(w);
	await w.dream();
	assert.deepEqual(w.profile(), [[MAIL, 'inferred', 4]], 'fixture');
	briefs(w);
	w.says('m4', 'Findings are sent by mail');
	w.upgrade();
	w.groups.push({ statement: HABIT, match: /report file/u, replaces: MAIL });
	w.takes = { [HABIT]: MAIL };
	await w.dream();
	assert.deepEqual([w.profile(), w.asked()], [[[MAIL, 'inferred', 4]], []]);
	w.says('n0');
	await w.dream();
	assert.deepEqual([w.profile(), w.asked()], [[[MAIL, 'inferred', 4]], [1]], 'asked about at once, on that session; one is no habit');
	w.work(2);
	w.says('n1');
	await w.dream();
	w.work(6);
	w.says('n2');
	w.work(7);
	await w.dream();
	assert.deepEqual(w.profile(), [[HABIT, 'inferred', 3]]);
}));

test('what the person stated before the upgrade takes a line\'s place, by the check\'s word or the habit call\'s', world(async (w) => {
	const stated = 'From now on findings go into the report file', ALOUD = 'Findings are read aloud';
	for (let i = 0; i < 4; i++) { w.says(`a${i}`, 'Each finding is read aloud'); w.pass(1); }
	mail(w);
	for (let i = 4; i < 6; i++) w.says(`a${i}`, 'Each finding is read aloud');
	w.groups.push({ statement: ALOUD, match: /read aloud/u });
	await w.dream();
	assert.deepEqual(w.profile(), [[ALOUD, 'inferred', 6], [MAIL, 'inferred', 4]], 'fixture');
	w.typed('u1', stated);
	w.takes = { [stated]: MAIL };
	w.upgrade();
	await w.dream();
	assert.deepEqual(w.profile(), [[ALOUD, 'inferred', 6], [stated, 'explicit', 1]]);
	// The session it was typed in goes on; the habit call takes what it says now for the line, and the line for another's successor.
	w.says('u1');
	w.groups = [{ statement: stated, match: /report file/u, replaces: ALOUD }];
	w.takes = { [stated]: ALOUD };
	await w.dream();
	assert.deepEqual(w.profile(), [[stated, 'explicit', 1]]);
}));

test('no model answered: what waits comes in, or is asked about again, by the sessions since', world(async (w) => {
	briefs(w);
	w.work(4);
	w.silent = true;
	await w.dream();
	w.silent = false;
	assert.ok(parseHabitState(w.s.habitState())!.patterns.some((p) => p.statement === HABIT && p.check?.asks), 'fixture: it waits');
	w.upgrade();
	// One that got no answer is asked about by itself, so what waits takes some runs.
	const runs = async () => { for (let i = 0; i < 4; i++) { w.pass(1); await w.dream(); } };
	w.says('n0');
	await runs();
	assert.deepEqual([w.profile(), w.asked()], [[], []], 'not on one session');
	w.work(1);
	w.says('n1');
	w.work(6);
	w.says('n2');
	w.work(1);
	w.silent = true;
	await w.dream();
	w.silent = false;
	assert.deepEqual(w.profile(), []);
	await runs();
	assert.deepEqual([w.profile(), w.asked()], [[[HABIT, 'inferred', 3]], [3]]);
}));

test('without the upgrade the same sessions count: a store that began here is as before', world(async (w) => {
	w.typed('u1', RULE);
	briefs(w);
	w.work(4);
	w.reopen();
	assert.equal(w.since(), FIRST);
	assert.equal(w.s.knownSessions(), undefined);
	await w.dream();
	assert.deepEqual(w.profile(), [[HABIT, 'inferred', 4], [RULE, 'explicit', 1]]);
}));

test('a line inferred before the upgrade stays, is counted as before, and leaves as any other', world(async (w) => {
	briefs(w);
	w.work(4);
	await w.dream();
	assert.deepEqual(w.profile(), [[HABIT, 'inferred', 4]], 'fixture');
	w.upgrade();
	w.says('n1');
	w.work(8);
	await w.dream();
	assert.deepEqual(w.profile(), [[HABIT, 'inferred', 5]]);
	w.work(30);
	await w.dream();
	assert.deepEqual(w.profile(), [], 'not said for longer than its exit line');
	// Coming back it is a newly inferred one.
	w.says('n2');
	w.work(8);
	await w.dream();
	assert.deepEqual(w.profile(), [], 'two sessions since');
	w.says('n3');
	w.work(8);
	await w.dream();
	assert.deepEqual(w.profile(), [[HABIT, 'inferred', 3]], 'n1 to n3, none of the briefs');
}));

test('a session is known by its first source: one that began before the upgrade is not, however long it goes on', world(async (w) => {
	w.says('long');
	w.pass(1);
	w.upgrade();
	const since = w.since()!;
	w.says('long');
	w.says('new');
	assert.deepEqual([...w.s.knownSessions()!.sessions], ['new']);
	assert.equal(w.s.knownSessions()!.since, since);
}));

test('the line is written once: opening again, an erase and a release that does not know it leave it as it is', world(async (w) => {
	w.says('old');
	w.upgrade();
	const since = w.since();
	w.pass(3);
	w.says('later');
	w.reopen();
	assert.equal(w.since(), since);
	w.s.erase();
	w.pass(3);
	w.reopen();
	assert.equal(w.since(), since);
}));
