import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { MemoryStore, type DurableMemory, type Source } from './memory-store.ts';
import { DEFAULT_DREAM_POLICY } from './dream-policy.ts';
import { openDatabase } from './sqlite.ts';
import { runDream, summarize } from './dream.ts';
import { aboutLine, askNow, departs, ENTRY_PROMPT, entryCall, entryInput, failed, HELD, hopeless, judgeEntries, MAX_CHECK_SESSIONS, testimony, type EntryLine, type Evidence, type Reader } from './entry.ts';
import { countPattern, habitId, HABIT_PROMPT, KEPT_WORDING, MAX_CHECK_FAILURES, parseHabitState, type Pattern } from './patterns.ts';
import { member, type Asked } from './profile.ts';
import { dayBook, GLOBAL } from './data-days.ts';
import { originalsOf } from './originals.ts';
import { passEntries } from '../../scripts/eval-profile/passed.ts';

// The entry check (F20, I17), end to end: records filed from summaries and from the person's messages, a fake model that
// groups them by keyword, and a fake check that answers from what it is shown.
const HABITS = { ...DEFAULT_DREAM_POLICY, habits: true };
const host = { model: { provider: 'fake', id: 'model' } } as unknown as ExtensionContext;
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const said = (session: string, daysAgo: number, line: string, scope = '/p'): Source =>
	({ id: `compact:${session}:${daysAgo}`, scope, kind: 'summary', content: `## Constraints & Preferences\n- ${line}`, createdAt: ago(daysAgo) });
/** A message the person typed, learned into a record of their own words. */
function stated(s: MemoryStore, session: string, daysAgo: number, message: string, content = message, replaces?: string): DurableMemory {
	const id = `user:${session}:${daysAgo}`;
	s.capture({ id, scope: '/p', kind: 'user', content: message, createdAt: ago(daysAgo) });
	s.finishEvolution(s.beginEvolution(id)!, [{ kind: 'preference', content, ...(replaces ? { replaces } : {}) }], 'model');
	return s.readMemories().find((m) => m.sourceEntryId === id)!;
}
function work(s: MemoryStore, from: number, n: number, scope = '/p') {
	for (let d = from; d > from - n; d--) s.capture({ id: `user:w${d}${scope.slice(1)}:x`, scope, kind: 'user', content: 'go on', createdAt: ago(d) });
}
interface Shown { entries: { id: string; statement: string; scope: string; last?: string }[];
	candidates: { id: string; statement: string; scope: string; fixed?: boolean; replacing?: string[]; records: { id: string; date: string; text: string; message?: string }[] }[] }
type Answer = { statement?: string; states?: string[]; part?: string[]; says?: string | null; same?: string | null; instance?: string | null; replaces?: string[] };
type Group = { statement: string; match: RegExp; same?: string; replaces?: string; category?: string; lasting?: boolean };
interface Tidied { group: string; records: { id: string; kind: string; content: string }[] }
interface Fake { groups: Group[]; check?: (c: Shown['candidates'][number], all: Shown) => Answer | undefined; raw?: () => string; tidy?: (g: Tidied) => object[]; asked: Shown[]; habitCalls: number }
const fake = (groups: Group[], check?: Fake['check']): Fake => ({ groups, ...(check ? { check } : {}), asked: [], habitCalls: 0 });
async function dream(s: MemoryStore, f: Fake, allow?: () => Promise<boolean>) {
	const complete = async (_ctx: unknown, system: string, input: string) => {
		const text = (value: unknown) => ({ model: 'fake/model', text: typeof value === 'string' ? value : JSON.stringify(value) });
		if (system === ENTRY_PROMPT) {
			const all = JSON.parse(input) as Shown;
			f.asked.push(all);
			if (f.raw) return text(f.raw());
			if (!f.check) return text(passEntries(input));
			return text({ candidates: all.candidates.flatMap((c) => { const a = f.check!(c, all); return a ? [{ id: c.id, statement: c.statement, states: c.records.map((r) => r.id), part: [], says: null, same: null, instance: null, replaces: [], ...a }] : []; }) });
		}
		if (system !== HABIT_PROMPT) return text({ operations: f.tidy ? (JSON.parse(input) as { groups: Tidied[] }).groups.flatMap(f.tidy) : [] });
		f.habitCalls++;
		const sent = JSON.parse(input) as { habits?: { id: string; statement: string }[]; records: { id: string; content: string }[] };
		const idOf = (statement?: string) => statement && (sent.habits?.find((h) => h.statement === statement)?.id ?? null);
		return text({ single: [], patterns: f.groups.map((g) => ({ statement: g.statement, same: idOf(g.same ?? g.statement) ?? null, cites: sent.records.filter((r) => g.match.test(r.content)).map((r) => r.id),
			assistantSaid: [], replaces: idOf(g.replaces) ?? g.replaces ?? null, category: g.category ?? 'process', ...(g.lasting ? { lasting: true } : {}) })).filter((p) => p.cites.length) });
	};
	return runDream(s, host, AbortSignal.timeout(5000), { policy: HABITS, manual: true, complete: complete as never, ...(allow ? { allow } : {}) });
}
const using = (fn: (s: MemoryStore, dir: string) => Promise<void>) => async () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-entry-')), s = new MemoryStore(dir);
	try { await fn(s, dir); } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
};
const entries = (s: MemoryStore) => s.readMemories().filter(member);
const patternsOf = (s: MemoryStore) => parseHabitState(s.habitState())!.patterns;
const patternOf = (s: MemoryStore, id: string): Pattern => patternsOf(s).find((p) => habitId(p.owner, p.key) === id)!;
const labels = (c: Shown['candidates'][number], match: RegExp) => c.records.filter((r) => match.test(r.text)).map((r) => r.id);

/** Runs are hours apart: a record a run just changed is offered to dreaming again only after a while. */
function hoursLater(dir: string) {
	const db = openDatabase(join(dir, 'memory.sqlite'));
	try { db.prepare("UPDATE events SET data=json_set(data,'$.at',?)").run(new Date(Date.now() - 3_600_000).toISOString()); } finally { db.close(); }
}

const REVIEW: Group = { statement: 'Review a branch with the checklist and tag the owner', match: /review/iu };
/** Three sessions that ask for the checklist; only one of them also has the owner tagged. */
function reviews(s: MemoryStore) {
	work(s, 96, 7);
	s.capture(said('s1', 40, 'Review a branch with the checklist and tag the owner.'));
	s.capture(said('s2', 32, 'Review the branch with the checklist (parser).'));
	s.capture(said('s3', 25, 'Review the branch with the checklist (lexer).'));
}

test('the prompt does not tell what makes a habit, only which wording to choose, and names no reply field the host does not read', () => {
	assert.doesNotMatch(ENTRY_PROMPT, /\b(?:three|four|seven|(?:two|\d+) (?:sessions|days|weeks)|\d+ records)\b/iu);
	for (const field of ['statement', 'states', 'part', 'says', 'same', 'instance', 'replaces']) assert.match(ENTRY_PROMPT, new RegExp(`"${field}":`, 'u'));
	assert.ok(ENTRY_PROMPT.indexOf('- instance:') < ENTRY_PROMPT.indexOf('- replaces:'));
});

test('a wording only one session said whole does not come in, whatever the records\' count; the sessions that did not say it never count again, and it is not asked twice on them', using(async (s) => {
	reviews(s);
	const f = fake([REVIEW], (c) => ({ states: labels(c, /tag/u) }));
	const report = await dream(s, f);
	assert.deepEqual(entries(s), []);
	assert.equal(f.asked.length, 1);
	assert.deepEqual(f.asked[0]!.candidates[0]!.records.map((r) => r.text), ['Review a branch with the checklist and tag the owner.', 'Review the branch with the checklist (parser).', 'Review the branch with the checklist (lexer).']);
	assert.equal(report.setAside[HELD.few], 1);
	assert.equal(report.habits.checked, 1);
	const p = patternsOf(s)[0]!;
	assert.deepEqual([p.check!.yes, [...p.check!.no!].sort()], [['s1'], ['s2', 's3']]);
	// More work, a version due, nothing new said: no second question, and still out.
	work(s, 20, 7);
	await dream(s, f);
	assert.equal(f.asked.length, 1);
	assert.deepEqual(entries(s), []);
	// Two more sessions say it whole. With the first they are enough; the two that did not are not counted.
	s.capture(said('s4', 12, 'Review with the checklist, and tag the owner (docs).'));
	s.capture(said('s5', 6, 'Review with the checklist, and tag the owner (site).'));
	work(s, 5, 5);
	await dream(s, f);
	assert.equal(f.asked.length, 2);
	assert.equal(entries(s).length, 1);
	assert.equal(entries(s)[0]!.habit!.sessions, 3);
	assert.equal(entries(s)[0]!.content, REVIEW.statement);
}));

test('two gates: the sessions that say it, whole or in part, make it a habit; the whole wording must be said on two days', using(async (s) => {
	reviews(s);
	const f = fake([REVIEW], (c) => ({ states: labels(c, /tag/u), part: labels(c, /\((?:parser|lexer|site)\)/u) }));
	const report = await dream(s, f);
	assert.deepEqual(entries(s), [], 'a habit, but one session alone says all of it');
	assert.equal(report.setAside[HELD.whole], 1);
	assert.equal(report.setAside[HELD.few], undefined);
	assert.deepEqual([patternsOf(s)[0]!.check!.yes, [...patternsOf(s)[0]!.check!.part!].sort(), patternsOf(s)[0]!.check!.no], [['s1'], ['s2', 's3'], []]);
	// Nothing new said: judged once, so not asked again.
	work(s, 20, 7);
	await dream(s, f);
	assert.equal(f.asked.length, 1);
	// A session not read yet might say all of it, so it is asked about; it does.
	s.capture(said('s4', 13, 'Review with the checklist, and tag the owner (docs).'));
	work(s, 13, 7);
	await dream(s, f);
	assert.equal(f.asked.length, 2);
	const [entry] = entries(s);
	assert.equal(entry!.content, REVIEW.statement);
	assert.equal(entry!.habit!.sessions, 4, 'the ones that say part of it are evidence of it');
}));

test('a wording more sessions say in part than whole does not come in until as many say all of it', using(async (s) => {
	reviews(s);
	s.capture(said('s4', 24, 'Review the branch with the checklist (site).'));
	s.capture(said('s5', 23, 'Review with the checklist, and tag the owner (docs).'));
	const f = fake([REVIEW], (c) => ({ states: labels(c, /tag/u), part: labels(c, /\((?:parser|lexer|site)\)/u) }));
	const report = await dream(s, f);
	assert.deepEqual([f.asked.length, entries(s).length, report.setAside[HELD.whole]], [1, 0, 1], 'two whole, three in part');
	s.capture(said('s6', 13, 'Review with the checklist, and tag the owner (lint).'));
	work(s, 20, 14);
	await dream(s, f);
	assert.deepEqual([f.asked.length, entries(s).map((m) => m.habit!.sessions)], [2, [6]]);
}));

test('a session not read yet is not counted on trust: two that say it whole and one that does not are not made three by it', using(async (s) => {
	work(s, 96, 7);
	s.capture(said('s1', 40, 'Review a branch with the checklist and tag the owner.'));
	s.capture(said('s2', 32, 'Review the branch with the checklist, and tag the owner (parser).'));
	s.capture(said('s3', 25, 'Review the branch with the checklist (lexer).'));
	const f = fake([REVIEW], (c) => ({ states: labels(c, /tag/u) }));
	await dream(s, f);
	s.capture(said('s4', 13, 'Review the branch with the checklist (docs).'));
	work(s, 13, 7);
	await dream(s, f);
	assert.deepEqual([f.asked.length, entries(s)], [2, []], 'asked about, and it does not say it');
	assert.deepEqual([patternsOf(s)[0]!.check!.yes, patternsOf(s)[0]!.check!.no!.toSorted()], [['s1', 's2'], ['s3', 's4']]);
	s.capture(said('s5', 6, 'Review with the checklist, and tag the owner (site).'));
	work(s, 6, 7);
	await dream(s, f);
	assert.deepEqual([f.asked.length, entries(s).map((m) => m.habit!.sessions)], [3, [3]]);
}));

test('nothing is asked while even a whole answer from every session not read yet would open only one of the gates', using(async (s) => {
	reviews(s);
	const f = fake([REVIEW], (c) => ({ states: [], part: labels(c, /\((?:parser|lexer)\)/u) }));
	await dream(s, f);
	assert.equal(f.asked.length, 1);
	f.check = (c) => ({ states: labels(c, /tag/u) });
	// A version is due each time.
	s.capture(said('s4', 20, 'Review with the checklist, and tag the owner (docs).'));
	work(s, 20, 7);
	await dream(s, f);
	assert.equal(f.asked.length, 1, 'said whole on one day at most');
	s.capture(said('s5', 20, 'Review with the checklist, and tag the owner (site).'));
	work(s, 13, 7);
	await dream(s, f);
	assert.equal(f.asked.length, 1, 'nor by two sessions of one day');
	s.capture(said('s6', 6, 'Review with the checklist, and tag the owner (lint).'));
	work(s, 6, 7);
	await dream(s, f);
	assert.equal(f.asked.length, 2);
	assert.equal(entries(s).length, 1);
	assert.deepEqual([patternsOf(s)[0]!.check!.yes!.toSorted(), patternsOf(s)[0]!.check!.part!.toSorted()], [['s4', 's5', 's6'], ['s2', 's3']], 'the first ones stay as they were judged, on the same words');
}));

for (const asking of [1, 3]) test(`a plan refiled as a fact, then merged into a preference, does not testify: what counts is what each session was filed as before dreaming (${asking} said it)`, using(async (s, dir) => {
	work(s, 96, 7);
	const PLAN = 'Atlas release: add a changelog entry before tagging';
	for (const [session, daysAgo, of] of [['s1', 40, 'parser'], ['s2', 32, 'lexer'], ['s3', 25, 'printer']] as const) s.capture({ ...said(session, daysAgo, ''), content: `## Next Steps\n1. ${PLAN} the ${of}` });
	s.capture(said('s4', 18, `${PLAN} the linter.`));
	const f = fake([{ statement: PLAN, match: /changelog/u }]);
	const live = () => s.readMemories().filter((m) => m.status !== 'forgotten' && !m.supersededBy && !m.habit).map((m) => [m.kind, new Set(m.seen?.map(([session]) => session)).size]);
	const merge = (kind: string, from: string[]) => (g: Tidied) => {
		const of = g.records.filter((r) => from.includes(r.kind));
		const named = ['parser', 'lexer', 'printer', 'linter'].filter((x) => of.some((r) => r.content.includes(x)));
		return of.length > 1 ? [{ op: 'merge', group: g.group, ids: of.map((r) => r.id), kind, content: `${PLAN} the ${named.join(', the ')}`, searchTerms: ['changelog', '变更记录'] }] : [];
	};
	f.tidy = merge('fact', ['project_state']);
	hoursLater(dir);
	await dream(s, f);
	assert.deepEqual(live(), [['fact', 3], ['preference', 0]]);
	hoursLater(dir);
	f.tidy = merge('preference', ['fact', 'preference']);
	await dream(s, f);
	assert.deepEqual(live(), [['preference', 4]], 'dreaming may do both, so the plans\' sessions are in it');
	if (asking === 3) for (const [session, daysAgo, of] of [['s5', 10, 'docs'], ['s6', 3, 'site']] as const) s.capture(said(session, daysAgo, `${PLAN} the ${of}.`));
	work(s, 17, 7);
	const report = await dream(s, f);
	if (asking === 1) {
		assert.deepEqual(entries(s), []);
		assert.deepEqual([report.setAside[HELD.few], f.asked], [1, []], 'one session is all there is to show');
	} else {
		assert.deepEqual(f.asked.map((a) => a.candidates[0]!.records.length), [3]);
		assert.deepEqual(entries(s).map((m) => m.habit!.sessions), [3]);
	}
	assert.deepEqual([...patternsOf(s)[0]!.check!.no!].sort(), ['s1', 's2', 's3']);
}));

test('the check may narrow the wording; the entry is worded so, and no later reply of the habit call rewords it', using(async (s) => {
	reviews(s);
	const f = fake([REVIEW], () => ({ statement: 'Review a branch with the checklist' }));
	await dream(s, f);
	const [entry] = entries(s);
	assert.equal(entry!.content, 'Review a branch with the checklist');
	assert.equal(entry!.habit!.sessions, 3);
	s.capture(said('s4', 12, 'Review the branch with the checklist, twice.'));
	work(s, 11, 8);
	f.groups = [{ statement: 'Review every branch twice with the checklist', match: /review/iu, same: 'Review a branch with the checklist' }];
	const report = await dream(s, f);
	assert.equal(entries(s)[0]!.content, 'Review a branch with the checklist');
	assert.equal(entries(s)[0]!.habit!.sessions, 4, 'the record is counted');
	assert.equal(patternsOf(s)[0]!.statement, 'Review a branch with the checklist');
	assert.equal(report.setAside[KEPT_WORDING], 1);
	assert.equal(f.asked.length, 1, 'what an entry gathers later is not asked about');
}));

test('a wording the records do not support is no answer: nothing comes in, and it is asked again', using(async (s) => {
	reviews(s);
	const f = fake([REVIEW], () => ({ statement: 'Review a branch with the checklist within 48 hours' }));
	const report = await dream(s, f);
	assert.deepEqual(entries(s), []);
	assert.equal(report.setAside['entry check: statement: number, version, id or path not in its group'], 1);
	assert.equal(patternsOf(s)[0]!.check!.asks!.fails, 1);
	assert.equal(patternsOf(s)[0]!.check!.yes, undefined, 'not judged');
	// A wording that never passes is a failure like any other: three in a row, then it waits for another session.
	for (let i = 0; i < 4; i++) await dream(s, f);
	assert.equal(f.asked.length, MAX_CHECK_FAILURES);
}));

const PNPM: Group = { statement: 'Use pnpm for installs', match: /pnpm/iu, category: 'tools', lasting: true };
test('a wording that is another line than the one asked about is not taken, nor anything said of it; nobody said the one asked about', using(async (s) => {
	const yarn = await yarnIn(s);
	stated(s, 'u1', 12, 'They told me to tag every release by hand. I will not, so not on our releases.', 'Tag every release by hand.');
	const f = fake([{ statement: 'Tag every release by hand', match: /tag/iu, lasting: true }],
		(_c, all) => ({ statement: 'Releases are not tagged by hand', says: 'so not on our releases', replaces: [all.entries[0]!.id] }));
	const report = await dream(s, f);
	assert.equal(report.setAside[HELD.turned], 1);
	const tag = patternsOf(s).find((p) => p.own)!;
	assert.deepEqual(report.refused, [{ id: habitId(tag.owner, tag.key), given: 'Tag every release by hand.', worded: 'Releases are not tagged by hand' }]);
	assert.match(summarize(report), /; said outright, not taken as worded: \S+ "Tag every release by hand." => "Releases are not tagged by hand"$/u);
	assert.deepEqual(entries(s).map((m) => m.id), [yarn.id]);
	assert.deepEqual([tag.statement, tag.check], ['Tag every release by hand.', { heard: tag.cites }], 'its words stay the record\'s, and it takes no line\'s place');
	await dream(s, f);
	assert.equal(f.asked.length, 2, 'twice, and not again on the same words');
	// Said once more by the person, it is.
	stated(s, 'u2', 1, 'From now on tag every release by hand.', 'Tag every release by hand, always.');
	f.check = (c) => ({ states: labels(c, /always/u), says: 'From now on tag every release by hand' });
	assert.equal((await dream(s, f)).refused, undefined);
	assert.deepEqual([f.asked.length, entries(s).length], [4, 2]);
}));

test('an inferred line worded as another one is only counted in the report', using(async (s) => {
	reviews(s);
	s.capture(said('s4', 24, 'Review the branch with the checklist; do not tag the owner (docs).'));
	const report = await dream(s, fake([REVIEW], () => ({ statement: 'Do not tag the owner of a branch' })));
	assert.deepEqual([report.setAside[HELD.turned], report.refused, entries(s)], [1, undefined, []]);
}));

test('a rule the person laid down with a "no" of its own half beside it comes in with that half', using(async (s) => {
	work(s, 96, 7);
	stated(s, 'u1', 6, 'From now on quotes go out as a PDF, not as a spreadsheet.', 'Quotes go out as a PDF.');
	const report = await dream(s, fake([{ statement: 'Quotes go out as a PDF', match: /quotes/iu, lasting: true }],
		() => ({ statement: 'Quotes go out as a PDF, not as a spreadsheet', says: 'From now on quotes go out as a PDF, not as a spreadsheet' })));
	assert.deepEqual([report.refused, entries(s).map((m) => [m.content, m.profile!.basis])], [undefined, [['Quotes go out as a PDF, not as a spreadsheet', 'explicit']]]);
}));

test('which wordings are another line: turned round, or about something else; narrowed is not', () => {
	for (const [given, worded, is] of [
		['Every photo is delivered with a watermark', 'Client photos are delivered without a watermark', true],
		['提交前先跑测试', '提交前不跑测试', true],
		['Never push to main', 'Push to main', true],
		['不要直接推送到主分支', '直接推送到主分支', true],
		['Tell the user when both checks pass and leave the commit to them', 'Titles follow type(scope), in English', true],
		['两项检查都通过后，由用户自己提交', '标题用英文写', true],
		['Run the tests first; the assistant does not push', 'Run the tests first', false],
		['先给提示，不要直接给完整解答', '先给提示', false],
		["Don't push to main", 'Never push to main', false],
		['Bun instead of yarn', 'Use bun, not yarn', false],
		['Review a branch with the checklist and tag the owner', 'Review a branch with the checklist', false],
		['Deploy on Mondays', 'Deploy on Mondays, except in a freeze', false],
		// A "no" about something else, put back, with a mark before it or without; one about what was asked for.
		['Quotes go out as a PDF', 'Quotes go out as a PDF, not as a spreadsheet', false],
		['Quotes go out as a PDF', 'Quotes go out as a PDF and not as a spreadsheet', false],
		['Quotes go out as a PDF', 'Quotes go out as a PDF without a cover page', false],
		['Quotes go out as a PDF', 'Quotes go out as a PDF not as a spreadsheet', false],
		['Quotes go out as a PDF', 'Quotes go out as a spreadsheet and not as a PDF', true],
		['Quotes go out as a PDF', 'Quotes are not sent out as a PDF', true],
		['Quotes go out as a PDF', 'Quotes as a PDF: never', true],
		['Notes go in the wiki', 'Notes go in the wiki, never in the tracker', false],
		['Notes go in the wiki', 'Notes go in the wiki and are never put in the tracker', false],
		['Notes go in the wiki', 'Notes go in the tracker, never in the wiki', true],
		['会议记录写在表格里', '会议记录写在表格里，没写完不发出去', false],
		['会议记录写在表格里', '会议记录写在表格里而不写在邮件里', false],
		['会议记录写在表格里', '会议记录写在邮件里，不写在表格里', true],
		['会议记录写在表格里', '会议记录写在表格里，用户不允许', true],
		// The other way: what was ruled out is asked for, also with another "no" beside it; or it stays ruled out.
		['周末不接急单', '周末急单照接，不另外加价', true],
		['急单周末不接', '周末急单照接', true],
		['周末不接急单', '急单周末不接，平时照接', false],
		['单词不用 Anki 背', '单词用纸质卡片背，不用 Anki', false],
		['先开合并请求,不直接推送', '先开合并请求', false],
		['周末不接急单', '周末急单照接，周末不加价', true],
		['会议记录写在表格里，不写在邮件里', '会议记录写在邮件里，不写在表格里', true],
		['急单照接', '周末不接单，急单不接', true],
		['Never push to main', 'Push to main, not to a release branch', true],
		['周末接单，夜里不接单', '不接单', true],
		['周末接单，夜里不接单', '夜里不接单', false],
		['Never push to main', 'Push through a pull request, not to main', false],
		['Notes go in the wiki, not in the tracker', 'Notes go in the tracker, not in the wiki', true],
		['Notes go in the wiki, not in the tracker', 'Notes go in the wiki', false],
		['Lessons stop at seven; no lessons after', 'No lessons after seven', false],
		['用不同颜色标出两种题', '两种题用两种颜色标出', false],
		// A "no" with one character left is about that verb; with none, or only 行, 许 and the like, about the half before.
		['花每周浇一次', '花每周浇一次，不挪', false],
		['花每周浇一次', '花每周看一次，不浇', true],
		['合同每年都签', '合同每年都看，不签了', true],
		['周报每周都写', '周报每周都看，不再写', true],
		['库存不每天盘', '库存每天盘，不拖', true],
		['客服周末接电话', '客服周末接电话，不许', true],
		// Two that make a yes, a choice left open, "whichever", "not only".
		['Orders ship with a packing list', 'Orders ship, and never without a packing list', false],
		['发货必须附装箱单', '发货不能没有装箱单', false],
		['接单前先问清预算', '接单前先问清预算和要不要发票', false],
		['改动都要先跑测试', '不管改动多小，都要先跑测试', false],
		['周末回客户邮件', '周末不管客户邮件', true],
		['Reports carry the numbers', 'Reports carry not only the numbers but also the source', false],
		// A bound is no "no" to what it bounds; it is one to going past it.
		['Summaries are three lines', 'Summaries are no longer than three lines', false],
		['Summaries are three lines', "Summaries don't exceed three lines", false],
		['Send the report on Friday', 'No longer send the report on Friday', true],
		['标题写短一点', '标题写短一点，不能超过二十个字', false],
		['标题可以超过二十个字', '标题不能超过二十个字', true],
		// Words that come to a "no", and what is only ruled out beside them.
		['Use emoji in titles', 'Avoid emoji in titles', true],
		['Do not use emoji in titles', 'Avoid emoji in titles', false],
		['Use a dark theme for slides', 'Use a dark theme for slides and avoid pure black', false],
		['Run the tests before a merge', 'Run the tests before a merge to avoid breaking main', false],
		['Use yarn for installs', 'Use bun instead of yarn for installs', true],
		['Use bun for installs', 'Use bun instead of yarn for installs', false],
		['Close a ticket without asking for a reason', 'Ask for a reason before closing a ticket', true],
		['Keep notes in chat', 'Keep notes in the wiki rather than in chat', true],
		['标题里用表情', '标题里避免用表情', true],
		['提交前先备份', '提交前先备份避免丢数据', false],
		['标题里用表情', '标题里禁止用表情', true],
		['标题里不用表情', '标题里禁用表情', false],
		['Keep notes in the wiki', 'Keep notes in the wiki rather than in chat', false],
		['用文档记账', '用表格而非文档记账', true],
		['用 pnpm 安装依赖', '用 pnpm 而非 npm 安装依赖', false],
		['用 pnpm 安装依赖', '用 pnpm 而不是 npm 安装依赖', false],
		['用 npm 安装依赖', '用 pnpm 而不是 npm 安装依赖', true],
		// What is asked for after the "no", with no mark between; the verb said again starts a half.
		['Open a pull request', 'Do not push to main but open a pull request', false],
		['用数据库存订单', '不用 Excel 而是用数据库存订单', false],
		['审核走电话', '审核走电话不走邮件', false],
		['审核走邮件', '审核走电话不走邮件', true],
		// What takes something out may ask for it or say no to it; 删除 takes nothing out.
		['Deploy on Mondays, except in a freeze', 'Deploy on Mondays, not in a freeze', false],
		['Deploy on Mondays, except in a freeze', 'Do not deploy in a freeze', false],
		['周日不营业', '除周日外每天营业', false],
		['每天营业', '除周日外每天营业，节假日不营业', false],
		['Do not print anything except invoices', 'Print the invoices', false],
		['除发票外不打印', '发票要打印', false],
		['每天营业', '除周日外每天营业', false],
		['定期删除旧日志', '不删除旧日志', true],
		// Words of one character are compared too.
		['先发货后收款', '先发货，再收款', false],
		['Weekly notes go out in English', '每周的记录用英文发出', 'unlike'],
	] as const) assert.equal(departs(given, worded), is, `${given} => ${worded}`);
});

test('said outright: in at once only on words of the person\'s own message that make it a rule', using(async (s, dir) => {
	work(s, 96, 7);
	stated(s, 'u1', 6, 'Install the date library with pnpm please, then run the tests.', 'Use pnpm for installs.');
	const f = fake([PNPM], () => ({}));
	const once = await dream(s, f);
	assert.equal(f.asked[0]!.candidates[0]!.records[0]!.message, 'Install the date library with pnpm please, then run the tests.');
	assert.deepEqual(entries(s), [], 'a request for the work at hand is no rule');
	assert.equal(once.setAside[HELD.rule], 1);
	await dream(s, f);
	assert.equal(f.asked.length, 2, 'judged once on that statement, on two answers that agree');
	// Words that are not in the message do not count, however the reply gives them.
	stated(s, 'u2', 4, 'pnpm again for this one.', 'Use pnpm for installs again.');
	f.check = () => ({ says: 'always use pnpm' });
	const made = await dream(s, f);
	assert.deepEqual(entries(s), []);
	assert.equal(made.setAside[HELD.unfound], 3, 'neither yes nor no: asked again, and set down after three');
	// Nor do words that are there letter for letter, in a sentence about something else.
	stated(s, 'u4', 3, 'Always lint first. The date library goes in with pnpm.', 'Use pnpm for installs of the date library.');
	f.check = (c) => ({ states: labels(c, /date library/u), says: 'Always lint first' });
	const beside = await dream(s, f);
	assert.deepEqual(entries(s), []);
	assert.deepEqual([beside.setAside[HELD.beside], beside.setAside[HELD.unfound]], [2, undefined], 'as often as the calls of this hour allow');
	const db = openDatabase(join(dir, 'memory.sqlite'));
	try { db.prepare('DELETE FROM model_calls').run(); } finally { db.close(); }
	// Laid down as a rule: in at once, from one session.
	stated(s, 'u3', 2, 'From now on, use pnpm for every install.', 'Use pnpm for every install.');
	f.check = (c) => ({ states: labels(c, /every/u), says: 'from now on, use pnpm' });
	await dream(s, f);
	const [entry] = entries(s);
	assert.equal(entry!.profile!.basis, 'explicit');
	assert.deepEqual(patternOf(s, entry!.id).check!.says, { session: 'u3', text: 'from now on, use pnpm' });
}));

/** pnpm in the profile, inferred from three sessions, version 1 settled. */
async function pnpmIn(s: MemoryStore): Promise<DurableMemory> {
	work(s, 96, 7);
	for (const [session, d] of [['s1', 50], ['s2', 42], ['s3', 35]] as const) s.capture(said(session, d, `Use pnpm for installs (${session}).`));
	await dream(s, fake([PNPM].map(({ lasting: _l, ...g }) => g)));
	const [entry] = entries(s);
	assert.equal(entry!.profile!.basis, 'inferred', 'fixture');
	return entry!;
}
test('what the person says since, found under an entry, is asked about by itself: the same, one use, or something else', using(async (s) => {
	const entry = await pnpmIn(s);
	// Against it for once: the entry stays, and is not renewed by it.
	stated(s, 'u1', 6, 'Use npm, not pnpm, for the demo repo today.', 'Use npm, not pnpm, for the demo repo.');
	const f = fake([PNPM], (_c, all) => ({ instance: all.entries[0]!.id }));
	const report = await dream(s, f);
	assert.equal(f.asked[0]!.candidates[0]!.statement, 'Use npm, not pnpm, for the demo repo.', 'worded as the person\'s own record');
	assert.equal(report.setAside[HELD.instance], 1);
	assert.deepEqual(entries(s).map((m) => m.id), [entry.id]);
	assert.equal(patternOf(s, entry.id).cites.length, 3, 'its record did not join the entry');
	const aside = patternsOf(s).find((p) => p.check?.under)!;
	assert.equal(aside.check!.under, patternOf(s, entry.id).key);
	await dream(s, f);
	assert.equal(f.asked.length, 2, 'not asked again');
	// The same, laid down as a rule: the entry is theirs now, worded as it was.
	stated(s, 'u2', 2, 'Always pnpm for installs, I mean it.', 'Always use pnpm for installs, really.');
	f.check = (_c, all) => ({ says: 'Always pnpm for installs', same: all.entries[0]!.id });
	const same = await dream(s, f);
	assert.equal(same.setAside[HELD.same], 1);
	const now = s.readMemories().find((m) => m.id === entry.id)!;
	assert.deepEqual([now.profile!.basis, now.content], ['explicit', 'Use pnpm for installs']);
	assert.equal(now.habit!.sessions, 4);
	assert.equal(patternsOf(s).length, 2, 'its own pattern has gone into the entry\'s');
}));

for (const how of ['states', 'part'] as const) test(`the same in words no rule rests on renews the entry and leaves it inferred (${how})`, using(async (s) => {
	const entry = await pnpmIn(s);
	stated(s, 'u1', 4, 'pnpm for the installs here too.', 'Use pnpm for installs here too.');
	await dream(s, fake([PNPM], (c, all) => ({ states: [], [how]: c.records.map((r) => r.id), same: all.entries[0]!.id })));
	work(s, 3, 7);
	await dream(s, fake([PNPM]));
	const now = s.readMemories().find((m) => m.id === entry.id)!;
	assert.equal(now.profile!.basis, 'inferred');
	assert.equal(now.habit!.sessions, 4);
	assert.ok(patternOf(s, entry.id).check![how === 'part' ? 'part' : 'yes']!.includes('u1'));
}));

const LOCK: Group = { statement: 'Commit the lockfile with every install', match: /lockfile/iu };
for (const how of ['same', 'instance'] as const) test(`a line that holds in one project does not stand for one said everywhere, whatever the reply calls it (${how})`, using(async (s) => {
	const entry = await pnpmIn(s);
	assert.equal(entry.profile!.applies, '/p', 'fixture');
	for (const [session, d, scope] of [['q1', 20, '/q'], ['q2', 13, '/p'], ['q3', 6, '/q']] as const) s.capture(said(session, d, `Commit the lockfile with every install (${session}).`, scope));
	work(s, 5, 5);
	const f = fake([LOCK], () => ({ [how]: 'e1' }));
	await dream(s, f);
	assert.deepEqual(f.asked[0]!.entries.map((e) => [e.id, e.statement]), [['e1', PNPM.statement]]);
	assert.deepEqual(entries(s).map((m) => [m.content, m.profile!.applies, m.habit!.sessions]).sort(), [[LOCK.statement, 'global', 3], [PNPM.statement, '/p', 3]]);
}));

for (const how of ['same', 'instance'] as const) test(`nor does a candidate in one project for a later one everywhere (${how})`, using(async (s) => {
	work(s, 96, 7);
	stated(s, 'u1', 30, 'Always use pnpm for installs here.', 'Use pnpm for installs.');
	for (const [session, d, scope] of [['q1', 48, '/q'], ['q2', 40, '/p'], ['q3', 33, '/q']] as const) s.capture(said(session, d, `Commit the lockfile with every install (${session}).`, scope));
	const f = fake([PNPM, LOCK], (c) => (c.id === 'c2' ? { [how]: 'c1' } : { says: 'Always use pnpm for installs' }));
	await dream(s, f);
	assert.deepEqual(f.asked.map((a) => a.candidates.map((c) => c.statement)), Array(2).fill(['Use pnpm for installs.', LOCK.statement]), 'and it waited for what the other is');
	assert.deepEqual(entries(s).map((m) => [m.content, m.profile!.applies]).sort(), [[LOCK.statement, 'global'], ['Use pnpm for installs.', '/p']]);
}));

test('a line that holds everywhere stands for one said in a single project', using(async (s) => {
	work(s, 96, 7);
	for (const [session, d, scope] of [['s1', 50, '/p'], ['s2', 42, '/q'], ['s3', 35, '/p']] as const) s.capture(said(session, d, `Use pnpm for installs (${session}).`, scope));
	await dream(s, fake([PNPM].map(({ lasting: _l, ...g }) => g)));
	const [entry] = entries(s);
	assert.equal(entry!.profile!.applies, 'global', 'fixture');
	for (const [session, d] of [['q1', 20], ['q2', 13], ['q3', 6]] as const) s.capture(said(session, d, `Commit the lockfile with every install (${session}).`));
	work(s, 5, 5);
	const report = await dream(s, fake([LOCK], () => ({ same: 'e1' })));
	assert.equal(report.setAside[HELD.same], 1);
	assert.deepEqual([entries(s).map((m) => m.id), patternsOf(s).length], [[entry!.id], 1]);
}));

test('one use of a line stays out while that line is in; once it has left, it is asked about for what it is by itself', using(async (s) => {
	const entry = await pnpmIn(s);
	for (const [session, d] of [['q1', 30], ['q2', 23], ['q3', 16]] as const) s.capture(said(session, d, `Commit the lockfile with every install (${session}).`));
	work(s, 15, 5);
	const f = fake([LOCK], (_c, all) => (all.entries.length ? { instance: 'e1' } : {}));
	await dream(s, f);
	assert.equal(patternsOf(s).find((p) => p.check?.under)!.check!.under, patternOf(s, entry.id).key);
	s.act(entry.id, 'forget');
	work(s, 8, 8);
	await dream(s, f);
	assert.deepEqual(f.asked.map((a) => a.entries.length), [1, 0]);
	assert.deepEqual(entries(s).map((m) => m.content), [LOCK.statement]);
}));

test('a session that says the entry, though not the candidate found to be the same, stays the entry\'s evidence', using(async (s) => {
	const entry = await pnpmIn(s);
	s.capture(said('s3', 34, 'Commit the lockfile with every install, once CI is green.'));
	for (const [session, d] of [['q1', 20], ['q2', 6]] as const) s.capture(said(session, d, `Commit the lockfile with every install (${session}).`));
	work(s, 5, 5);
	await dream(s, fake([LOCK], (c, all) => ({ states: labels(c, /\(q/u), same: all.entries[0]!.id })));
	const { check } = patternOf(s, entry.id);
	assert.deepEqual([check!.yes!.toSorted(), check!.no], [['q1', 'q2', 's1', 's2', 's3'], []]);
	work(s, 4, 4);
	await dream(s, fake([]));
	assert.deepEqual(entries(s).map((m) => [m.id, m.habit!.sessions]), [[entry.id, 5]]);
}));

test('learning put a new statement in the place of the one an entry rests on: the entry keeps resting on what it was read from until the check says', using(async (s) => {
	work(s, 96, 7);
	const rule = stated(s, 'u1', 30, 'From now on use pnpm for every install.', 'Use pnpm for every install.');
	const f = fake([{ ...PNPM, statement: 'Use pnpm for every install' }], () => ({ says: 'From now on use pnpm for every install' }));
	await dream(s, f);
	const [entry] = entries(s);
	assert.equal(entry!.profile!.basis, 'explicit', 'fixture');
	const later = stated(s, 'u2', 5, 'Use npm, not pnpm, for the install in the demo, not for every install.', 'Use npm for the install in the demo.', rule.id);
	assert.equal(s.readMemories().find((m) => m.id === rule.id)!.supersededBy, later.id, 'fixture: learning replaced it');
	// The habit call does not name it at all: it is asked about all the same.
	f.groups = []; f.check = (_c, all) => ({ instance: all.entries[0]!.id });
	const report = await dream(s, f);
	assert.equal(f.asked.at(-1)!.candidates[0]!.statement, 'Use npm for the install in the demo.');
	assert.equal(report.setAside[HELD.instance], 1);
	work(s, 4, 7);
	const after = await dream(s, f);
	assert.deepEqual(after.failures, []);
	const now = s.readMemories().find((m) => m.id === entry!.id)!;
	assert.ok(member(now), 'still in the profile');
	assert.deepEqual([now.content, now.habit!.cites, now.habit!.sessions], ['Use pnpm for every install.', [rule.id], 1]);
	assert.equal(f.asked.length, 4, 'twice for each statement');
}));

test('a draft that went into a record as another wording of it is no value it took the place of: the record speaks for its session (K68)', using(async (s) => {
	work(s, 96, 7);
	const rule = stated(s, 'u1', 30, '以后每次装依赖都用 pnpm。', 'Use pnpm for every install.');
	s.capture(said('s2', 20, 'Each install is done with pnpm, whatever it is used for'));
	const run = s.beginEvolution('compact:s2:20', true)!, draft = run.candidates.find((m) => m.id !== rule.id)!;
	s.finishEvolution(run, [], 'model', {}, undefined, [], [], [{ id: draft.id, as: rule.id }]);
	assert.equal(s.readMemories().find((m) => m.id === draft.id)!.sameAs, rule.id, 'fixture');
	const f = fake([{ ...PNPM, statement: 'Use pnpm for every install' }], () => ({ says: '以后每次装依赖都用 pnpm' }));
	await dream(s, f);
	assert.deepEqual(f.asked[0]!.candidates[0]!.records.map((r) => r.text), ['Use pnpm for every install.', 'Use pnpm for every install.'], 'two sessions, one thing');
}));

test('what the person changed in passing takes the line\'s place: a rule they laid down is a rule still, in the words they changed it with (K59)', async () => {
	for (const [name, gave, answers, held, passing = 'switch to npm, and see if the tests pass'] of [
		['the check finds no rule in it, and names the line', true, [{ states: [], replaces: ['e1'] }], 'npm'],
		['it quotes words that lay down something else', true, [{ says: 'Always lint first', replaces: ['e1'] }], 'npm', 'Always lint first. We are on npm now.'],
		['one answer says so and two do not', true, [{ states: [], replaces: ['e1'] }, { states: [] }, { states: [] }], 'pnpm'],
		['the check does not name the line', true, [{ states: [] }], 'pnpm'],
		['learning put it in the place of nothing', false, [{ states: [], replaces: ['e1'] }], 'pnpm'],
	] as [string, boolean, Answer[], string, string?][]) await using(async (s) => {
		work(s, 96, 7);
		const rule = stated(s, 'u1', 30, 'From now on use pnpm for every install.', 'Use pnpm for every install.');
		const f = fake([{ ...PNPM, statement: 'Use pnpm for every install' }], () => ({ says: 'From now on use pnpm for every install' }));
		await dream(s, f);
		assert.equal(entries(s)[0]!.profile!.basis, 'explicit', 'fixture');
		const now = stated(s, 'u2', 5, passing, 'Use npm for every install.', gave ? rule.id : undefined);
		assert.equal(s.readMemories().find((m) => m.id === rule.id)!.supersededBy, gave ? now.id : undefined, 'fixture');
		let n = 0;
		f.groups = []; f.check = (c) => c.statement.includes('npm for') && !c.statement.includes('pnpm') ? answers[n++ % answers.length] : { says: 'From now on use pnpm for every install' };
		for (let i = 0; i < 3; i++) await dream(s, f);
		assert.deepEqual(entries(s).map((m) => m.content), [`Use ${held} for every install.`], name);
		if (held !== 'npm') return;
		const [entry] = entries(s);
		assert.deepEqual([entry!.profile!.basis, patternOf(s, entry!.id).check!.says], ['explicit', { session: 'u2', text: passing }], name);
	})();
});

const YARN: Group = { statement: 'Install packages with yarn', match: /yarn/iu }, BUN: Group = { statement: 'Install packages with bun', match: /bun/iu, replaces: 'Install packages with yarn' };
async function yarnIn(s: MemoryStore): Promise<DurableMemory> {
	work(s, 96, 7);
	for (const [session, d] of [['s1', 50], ['s2', 42], ['s3', 35]] as const) s.capture(said(session, d, `Install packages with yarn (${session}).`));
	await dream(s, fake([YARN]));
	return entries(s)[0]!;
}
test('a claimed replacement is asked about at once, before the newer one qualifies; not a change of mind, the older line stays, until another session says the newer', using(async (s) => {
	const yarn = await yarnIn(s);
	s.capture(said('b1', 20, 'Install packages with bun this time.'));
	const f = fake([BUN], (c) => { assert.deepEqual(c.replacing, ['e1']); return { states: [] }; });
	const report = await dream(s, f);
	assert.deepEqual(f.asked[0]!.entries.map((e) => [e.statement, e.last]), [[YARN.statement, ago(35).slice(0, 10)]]);
	assert.equal(f.asked[0]!.candidates[0]!.records[0]!.date, ago(20).slice(0, 10));
	assert.equal(report.setAside[HELD.kept], 1);
	assert.equal(parseHabitState(s.habitState())!.replaced, undefined);
	// A version goes by: before F20 the older line left at it on the claim alone.
	work(s, 19, 8);
	await dream(s, f);
	assert.ok(member(s.readMemories().find((m) => m.id === yarn.id)!));
	assert.equal(f.asked.length, 1, 'not asked again on the same session');
	// Said again: asked again, the claim still with it though this reply does not make it. This time it is one.
	s.capture(said('b2', 9, 'Install packages with bun now, yarn is gone.'));
	f.groups = [{ statement: BUN.statement, match: BUN.match }];
	f.check = (c) => ({ states: labels(c, /now/u), replaces: c.replacing! });
	await dream(s, f);
	assert.equal(f.asked.length, 2);
	assert.deepEqual(Object.keys(parseHabitState(s.habitState())!.replaced!), [yarn.id], 'the claim holds, though bun does not qualify yet');
	assert.ok(member(s.readMemories().find((m) => m.id === yarn.id)!), 'and is carried out as ever: at its clock\'s next version');
	work(s, 8, 8);
	await dream(s, f);
	assert.ok(!member(s.readMemories().find((m) => m.id === yarn.id)!));
}));

test('a claimed replacement every session says only in part has no session behind it: it is not carried out', using(async (s) => {
	const yarn = await yarnIn(s);
	for (const [session, d] of [['b1', 30], ['b2', 22], ['b3', 15]] as const) s.capture(said(session, d, `Install packages with bun (${session}).`));
	const f = fake([BUN], (c) => ({ states: [], part: c.records.map((r) => r.id), replaces: c.replacing ?? [] }));
	await dream(s, f);
	assert.deepEqual(f.asked[0]!.candidates[0]!.replacing, ['e1']);
	assert.equal(parseHabitState(s.habitState())!.replaced, undefined);
	work(s, 14, 8);
	await dream(s, f);
	assert.deepEqual(entries(s).map((m) => m.id), [yarn.id]);
}));

test('a change of mind takes the older line out; the newer one still comes in only through both gates', using(async (s) => {
	const yarn = await yarnIn(s);
	for (const [session, d] of [['b1', 30], ['b2', 22], ['b3', 15]] as const) s.capture(said(session, d, `Install packages with bun (${session}).`));
	const f = fake([BUN], (c) => ({ states: labels(c, /b3/u), part: labels(c, /b[12]/u), replaces: c.replacing ?? [] }));
	await dream(s, f);
	assert.deepEqual(entries(s).map((m) => m.id), [yarn.id], 'not carried out at once: one session alone says all of the newer');
	assert.deepEqual(Object.keys(parseHabitState(s.habitState())!.replaced!), [yarn.id]);
	work(s, 14, 8);
	await dream(s, f);
	assert.deepEqual(entries(s), [], 'the older one leaves at its next version');
}));

test('a line the person said again after the newer one is not replaced by it, whatever the reply reads; nor on no record at all', using(async (s) => {
	const yarn = await yarnIn(s);
	for (const [session, d] of [['b1', 34], ['b2', 28], ['b3', 21]] as const) s.capture(said(session, d, `Install packages with bun now (${session}).`));
	s.capture(said('s4', 10, 'Install packages with yarn, as ever.'));
	const f = fake([YARN, BUN]);
	const report = await dream(s, f);
	assert.deepEqual(f.asked[0]!.candidates[0]!.replacing, ['e1']);
	assert.equal(report.setAside[HELD.earlier], 1);
	assert.ok(member(s.readMemories().find((m) => m.id === yarn.id)!));
	assert.equal(parseHabitState(s.habitState())!.replaced, undefined);
	s.capture(said('b4', 5, 'Install packages with bun now, or not.'));
	f.check = () => ({ states: [], replaces: ['e1'] });
	assert.equal((await dream(s, f)).setAside[HELD.earlier], 1);
	assert.equal(f.asked.length, 2);
	assert.ok(member(s.readMemories().find((m) => m.id === yarn.id)!));
}));

test('a claimed replacement nothing can be shown for is not asked about: it waits for a session that counts, and the older line stays', using(async (s) => {
	const yarn = await yarnIn(s);
	// The session's block held the older line and nothing of what the person typed was found for the newer: it does not count (F17).
	s.traceResident('b1', [{ habit: yarn.id, pattern: yarn.habit!.key! }], ago(20));
	s.capture(said('b1', 20, 'Install packages with bun now.'));
	const f = fake([BUN]);
	const report = await dream(s, f);
	work(s, 19, 8);
	await dream(s, f);
	assert.equal(f.asked.length, 0);
	assert.equal(report.setAside[HELD.kept], undefined, 'nothing was judged');
	assert.ok(member(s.readMemories().find((m) => m.id === yarn.id)!));
	s.capture(said('b2', 9, 'Install packages with bun now, yarn is gone.'));
	f.groups = [{ statement: BUN.statement, match: BUN.match }];
	await dream(s, f);
	assert.deepEqual(f.asked.map((a) => a.candidates[0]!.replacing), [['e1']], 'the claim was kept, though this reply does not make it');
	assert.deepEqual(Object.keys(parseHabitState(s.habitState())!.replaced!), [yarn.id]);
	// A session that counts but has no words of its own to show is judged with nothing said.
	const why: string[] = [], pattern = { key: 'n', owner: 'local', statement: 'x', cites: [] } as Pattern;
	const asked = { pattern, id: 'habit:n', said: false, fixed: false, claims: ['old'], count: { said: new Map([['b3', '2026-01-01']]), basis: [] } } as unknown as Asked;
	assert.equal(hopeless(asked, { rows: [], silent: ['b3'] }, (w) => why.push(w), { byId: new Map(), notOwn: new Set() }), true);
	assert.deepEqual([pattern.check!.claims, pattern.check!.no, why], [{ old: ['b3'] }, ['b3'], [HELD.kept]]);
	// Nor is a record of theirs without a message to show, said again since (F45), still to be read for it.
	const at = ago(3), again = { ...record('x', 'b3', 1), id: 'r', evidence: { basis: 'user_statement', method: 'model', sourceId: 'user:b3:9', at } } as DurableMemory, read = { key: 'n', owner: 'local', statement: 'x', cites: [] } as Pattern;
	hopeless({ ...asked, pattern: read, claims: [], count: { ...asked.count, basis: ['r'] } } as Asked, { rows: [], silent: ['b3'] }, () => {}, { byId: new Map([['r', again]]), notOwn: new Set() });
	assert.deepEqual(read.check!.heard, ['r', 'user:b3:9']);
}));

test('a session there was no room to show is not judged: it is still there to ask about', using(async (s) => {
	for (let i = 0; i < MAX_CHECK_SESSIONS + 5; i++) s.capture(said(`s${i}`, i < 8 ? 40 - 3 * i : 10, `Review a branch with the checklist and tag the owner (${i}).`));
	const f = fake([REVIEW], () => ({ states: [] }));
	await dream(s, f);
	assert.equal(f.asked[0]!.candidates[0]!.records.length, MAX_CHECK_SESSIONS);
	assert.equal(patternsOf(s)[0]!.check!.no!.length, MAX_CHECK_SESSIONS);
	f.check = () => ({});
	await dream(s, f);
	assert.equal(f.asked.length, 2);
	assert.equal(patternsOf(s)[0]!.check!.yes!.length, 5, 'the five left out');
}));

test('every statement of the person\'s own is asked about for itself, however many the habit call puts together', using(async (s) => {
	const n = MAX_CHECK_SESSIONS + 5;
	for (let i = 0; i < n; i++) stated(s, `u${i}`, 10, `Install package ${i} with pnpm please.`, `Use pnpm for installs (${i}).`);
	const f = fake([PNPM], () => ({}));
	await dream(s, f);
	assert.deepEqual(f.asked.map((a) => a.candidates.length), [n, n]);
	const own = patternsOf(s).filter((p) => p.own);
	assert.deepEqual([own.length, own.every((p) => p.check!.heard!.length === 1), patternsOf(s).length], [n, true, n + 1]);
	await dream(s, f);
	assert.equal(f.asked.length, 2);
}));

test('a reply that calls it both one use of a line and in its place keeps the line', using(async (s) => {
	const yarn = await yarnIn(s);
	for (const [session, d] of [['b1', 30], ['b2', 22], ['b3', 15]] as const) s.capture(said(session, d, `Install packages with bun now (${session}).`));
	const report = await dream(s, fake([BUN], () => ({ instance: 'e1', replaces: ['e1'] })));
	assert.deepEqual(entries(s).map((m) => m.id), [yarn.id]);
	assert.equal(parseHabitState(s.habitState())!.replaced, undefined);
	assert.equal(report.setAside[HELD.instance], 1);
}));

test('a claimed replacement that qualifies is carried out at once when the check calls it one', using(async (s) => {
	const yarn = await yarnIn(s);
	for (const [session, d] of [['b1', 30], ['b2', 22], ['b3', 15]] as const) s.capture(said(session, d, `Install packages with bun now (${session}).`));
	await dream(s, fake([BUN]));
	assert.deepEqual(entries(s).map((m) => m.content), [BUN.statement]);
	assert.equal(s.readMemories().find((m) => m.id === yarn.id)!.supersededBy, entries(s)[0]!.id);
}));

test('the check finds a change of mind the habit call did not name; an inferred line still never takes the place of one said outright (I6)', using(async (s) => {
	const yarn = await yarnIn(s);
	for (const [session, d] of [['b1', 30], ['b2', 22], ['b3', 15]] as const) s.capture(said(session, d, `Install packages with bun now, no more yarn (${session}).`));
	work(s, 14, 5);
	const { replaces: _r, ...bun } = BUN;
	await dream(s, fake([{ ...bun, match: /bun/iu }], (c, all) => ({ replaces: [all.entries[0]!.id] })));
	assert.deepEqual(entries(s).map((m) => m.content), [BUN.statement]);
	assert.equal(s.readMemories().find((m) => m.id === yarn.id)!.status, 'forgotten');
}));

test('a failed call loses nothing: what waits is asked again without being said again, one at a time, and set down after three; what it would replace stays', using(async (s) => {
	const yarn = await yarnIn(s);
	stated(s, 'u1', 12, 'We use bun from now on.', 'Install packages with bun.');
	stated(s, 'u2', 12, 'Always write tests first.', 'Write tests first.');
	const TESTS: Group = { statement: 'Write tests first', match: /tests first/iu, lasting: true };
	const f = fake([{ ...BUN, lasting: true }, TESTS]);
	f.raw = () => 'no JSON at all';
	const first = await dream(s, f);
	assert.equal(f.asked[0]!.candidates.length, 3, 'their two statements, and the claim');
	assert.ok(first.failures.some((x) => x.includes('entry check')));
	work(s, 11, 8);
	await dream(s, f);
	assert.equal(f.asked[1]!.candidates.length, 1, 'one at a time after a failure');
	assert.ok(member(s.readMemories().find((m) => m.id === yarn.id)!), 'not replaced while it waits');
	// The call works again; nothing new was said, and the claim is still asked about.
	f.raw = undefined; f.check = (c) => ({ says: c.records[0]!.message!, replaces: c.replacing ?? [] });
	const before = f.habitCalls;
	for (let i = 0; i < 3; i++) await dream(s, f);
	assert.equal(f.habitCalls, before, 'fixture: nothing to read');
	assert.deepEqual(entries(s).filter((m) => m.id !== yarn.id).map((m) => m.content).sort(), ['Install packages with bun.', 'Write tests first.']);
	assert.ok(patternsOf(s).every((p) => !p.check?.asks));
}));

test('after three calls in a row without an answer a pattern waits for another session, and the report says so', using(async (s) => {
	reviews(s);
	const f = fake([REVIEW]);
	f.raw = () => '{}';
	const reports = [];
	for (let i = 0; i < 5; i++) reports.push(await dream(s, f));
	assert.equal(f.asked.length, MAX_CHECK_FAILURES);
	assert.equal(reports.flatMap((r) => r.failures).filter((x) => x.includes('set down for a week, or until another session says it')).length, 1);
	f.raw = undefined;
	s.capture(said('s4', 12, 'Review the branch with the checklist (docs).'));
	await dream(s, f);
	assert.equal(f.asked.length, MAX_CHECK_FAILURES + 1);
	assert.ok(patternsOf(s)[0]!.check!.yes);
	work(s, 11, 8);
	await dream(s, f);
	assert.equal(entries(s).length, 1, 'judged between versions, in at the next one');
	assert.equal(f.asked.length, MAX_CHECK_FAILURES + 1, 'without asking again');
}));

test('an entry that left comes back on the answer it came in on; one the person turned down is asked about anew', using(async (s) => {
	reviews(s);
	const f = fake([REVIEW]);
	await dream(s, f);
	const [entry] = entries(s);
	work(s, 24, 16); // past its exit line
	await dream(s, f);
	assert.deepEqual(entries(s), [], 'fixture: expired');
	s.capture(said('s4', 7, 'Review with the checklist and tag the owner again.'));
	work(s, 6, 7);
	await dream(s, f);
	assert.deepEqual(entries(s).map((m) => [m.id, m.content]), [[entry!.id, REVIEW.statement]]);
	assert.equal(f.asked.length, 1);
	s.act(entry!.id, 'forget');
	await dream(s, f);
	const p = patternOf(s, entry!.id);
	assert.deepEqual([p.state, p.check, p.holds], ['dismissed', undefined, undefined]);
}));

test('with nothing to come in there is no second call, and with habits off there is none at all', using(async (s) => {
	reviews(s);
	const f = fake([{ ...REVIEW, match: /tag the owner/iu }]);
	await dream(s, f);
	assert.deepEqual([f.habitCalls, f.asked.length], [1, 0], 'one session is no habit yet');
	s.capture(said('s4', 12, 'Review and tag the owner (a).')); s.capture(said('s5', 4, 'Review and tag the owner (b).'));
	work(s, 11, 7);
	const complete = async () => { throw new Error('no call expected'); };
	await runDream(s, host, AbortSignal.timeout(5000), { policy: { ...HABITS, habits: false }, manual: true, complete: complete as never }).catch(() => undefined);
	assert.deepEqual(entries(s), []);
}));

// --- What it is shown, and how the reply is read.

const DAY = (n: number) => `2026-05-${String(n).padStart(2, '0')}`;
let n = 0;
function record(content: string, session: string, day: number, extra: Partial<DurableMemory> = {}): DurableMemory {
	const at = `${DAY(day)}T10:00:00.000Z`, id = `m${n++}`;
	return { id, kind: 'preference', content, scope: '/p', sourceEntryId: `compact:${session}:x`, createdAt: at, updatedAt: at, revision: 1, layer: 'durable', status: 'provisional',
		evidence: { basis: 'summary', method: 'local', sourceId: `compact:${session}:x`, at }, ...extra };
}
const reader = (standing: readonly DurableMemory[], of: Record<string, [string, number, DurableMemory][]> = {}, extra: Partial<Reader> = {}): Reader => ({
	originals: (id) => of[id]?.map(([session, day, r]) => ({ session, day: DAY(day), record: r })) ?? standing.filter((m) => m.id === id).map((m) => ({ session: m.sourceEntryId.split(':')[1]!, day: m.createdAt.slice(0, 10), record: m })),
	tookPlaceOf: () => [], source: () => undefined, quote: extra.source ?? (() => undefined), typedIn: () => undefined, turnedDown: () => false, rewords: () => false, ...extra });
const testify = (statement: string, sessions: [string, number][], standing: DurableMemory[], read: Reader): Evidence =>
	testimony(statement, new Map(sessions.map(([s, d]) => [s, DAY(d)])), standing, new Map(standing.map((m) => [m.id, m])), read);

test('a merged record speaks for each session with that session\'s own record; a state, a tool\'s word and what the person took back do not testify', () => {
	const merged = record('Run the tests and update the changelog', 'a', 1);
	const mine = record('Run the tests', 'a', 1), state = record('[Next Steps] update the changelog', 'b', 2, { kind: 'project_state' });
	const tool = record('Tests ran', 'c', 3, { evidence: { basis: 'tool_observation', method: 'model', sourceId: 'x', at: `${DAY(3)}T10:00:00.000Z` } });
	const back = record('Update the changelog', 'd', 4), notMine = record('Tag it', 'e', 5, { notMine: `${DAY(9)}T10:00:00.000Z` });
	const found = testify(merged.content, [['a', 1], ['b', 2], ['c', 3], ['d', 4], ['e', 5]], [merged],
		reader([merged], { [merged.id]: [['a', 1, mine], ['b', 2, state], ['c', 3, tool], ['d', 4, back], ['e', 5, notMine]] }, { turnedDown: (m) => m === back }));
	assert.deepEqual(found.rows.map((r) => [r.session, r.text]), [['a', 'Run the tests']]);
	assert.deepEqual(found.silent, ['b', 'c', 'd', 'e']);
});

test('a record the person corrected speaks with what they typed, not with the message it was first taken from', () => {
	const fixed = record('Run the tests before a merge, not before a push', 'a', 1, { sourceEntryId: 'user:a:x', evidence: { basis: 'manual_correction', method: 'manual', sourceId: 'user:a:x', at: `${DAY(2)}T10:00:00.000Z` } });
	const found = testify(fixed.content, [['a', 1]], [fixed], reader([fixed], {}, { source: () => 'Run the tests before every push.' }));
	assert.deepEqual(found.rows.map((r) => [r.text, r.message, r.own]), [[fixed.content, fixed.content, fixed.id]]);
});

test('within a session the record with the person\'s own words speaks before a summary\'s that is closer to the wording', () => {
	const line = 'Run the tests before every push', theirs = record('Tests run before a push', 'a', 1, { sourceEntryId: 'user:a:1', evidence: { basis: 'user_statement', method: 'model', sourceId: 'user:a:1', at: `${DAY(1)}T10:00:00.000Z` } }), summed = record(line, 'a', 2);
	for (const standing of [[theirs, summed], [summed, theirs]])
		assert.deepEqual(testify(line, [['a', 1]], standing, reader(standing, {}, { source: () => 'Always run the tests before a push.' })).rows.map((r) => [r.own, r.message]), [[theirs.id, 'Always run the tests before a push.']]);
});

test('a statement the person turned down with two lines is read from the later time on', () => {
	const rule = 'Ship on Tuesday', at = (day: number) => `${DAY(day)}T10:00:00.000Z`;
	const m = record(rule, 'a', 1, { createdAt: at(1), sourceEntryId: 'user:b:9', evidence: { basis: 'user_statement', method: 'model', sourceId: 'user:b:9', at: at(9) }, seen: [['a', DAY(1)], ['b', DAY(9)]] });
	const messages = [{ id: 'user:a:1', at: at(1), content: 'Ship on Tuesday, always.' }, { id: 'user:a:5', at: at(5), content: 'Ship on Tuesday as well.' }];
	const store = { dreamEdits: () => [], textsTurnedDown: () => () => false, broughtBackAt: () => undefined, profileBefore: () => undefined, wentWith: () => undefined, rewordsRule: () => false, quotable: () => () => true, sourceContent: (id: string) => ({ content: messages.find((x) => x.id === id)?.content ?? 'Ship on Tuesday, I said.' }),
		typedIn: () => (session: string) => messages.filter((x) => x.id.startsWith(`user:${session}:`)) } as unknown as Parameters<typeof entryCall>[0];
	const off = (day: number): Pattern => ({ key: `k${n++}`, owner: 'local', statement: 'Ship early in the week', cites: [m.id], state: 'dismissed', dismissedAt: at(day) });
	const shown = (...days: number[]) => { const p = asked(rule, [m], {}, { own: true }); const c = { state: { patterns: [...days.map(off), p.pattern] } as never, byId: new Map([[m.id, m]]), notOwn: new Set<string>(), book };
		return [...[...entryCall(store, [p], c, () => {})!.candidates.values()][0]!.rows.values()].map((r) => r.message); };
	const last = 'Ship on Tuesday, I said.';
	assert.deepEqual([shown(3), shown(3, 7), shown(7, 3)], [['Ship on Tuesday as well.', last], [undefined, last], [undefined, last]]);
});

test('what a record said before the person corrected it, merged by dreaming or not, is nobody\'s any more', () => {
	const a = record('Run the tests before a merge', 'a', 1), b = record('Run the tests before a push', 'b', 2, { seen: [['b', DAY(2)]] });
	const merged = { ...a, content: 'Run the tests before a merge and a push', seen: [['a', DAY(1)], ['b', DAY(2)]] as [string, string][] };
	const edit = { reason: 'Dream 0a hygiene: merged', before: [a, b], after: [merged, { ...b, status: 'forgotten' as const, supersededBy: a.id }] };
	const texts = (m: DurableMemory) => originalsOf([m], [edit]).get(a.id)!.map((o) => [o.session, o.record.content]);
	assert.deepEqual(texts(merged), [['a', a.content], ['b', b.content]]);
	const fixed = { ...merged, content: 'Run the linter before a merge' };
	assert.deepEqual(texts(fixed), [['a', fixed.content], ['b', fixed.content]]);
});

test('the check reads what each session said also where a model retired one record as a duplicate of another', using(async (s, dir) => {
	work(s, 60, 8);
	const lines = [['a', 40, 'Run the full check before opening a pull request'], ['b', 30, 'The full check runs before a pull request is opened'], ['c', 20, 'Before a pull request is opened, the full check is run']] as const;
	for (const [session, daysAgo, line] of lines) s.capture(said(session, daysAgo, line));
	const f = fake([{ statement: 'Run the full check before every pull request', match: /full check/iu }]);
	f.tidy = ({ group, records }) => [[lines[0][2], lines[1][2]], [lines[1][2], lines[2][2]]].map(([gone, by]) => ({ op: 'retire', group, id: records.find((r) => r.content === gone)!.id, by: records.find((r) => r.content === by)!.id, reason: 'duplicate' }));
	hoursLater(dir);
	await dream(s, f);
	assert.equal(s.readMemories().filter((m) => m.status !== 'forgotten' && !m.habit).length, 1, 'fixture: one is left');
	assert.deepEqual(f.asked[0]!.candidates[0]!.records.map((r) => r.text), lines.map(([, , line]) => line));
}));

test('a record none of whose sessions says the line stays with the pattern, and says nothing of where it holds', () => {
	const mine = ['a', 'b', 'c'].map((session, i) => record('Tag the owner', session, 1 + 5 * i)), other = record('Tag the owner', 'd', 20, { scope: '/q' });
	const all = [...mine, other], byId = new Map(all.map((m) => [m.id, m]));
	const pattern = (check?: Pattern['check']): Pattern => ({ key: `k${n++}`, owner: 'local', statement: 'Tag the owner', cites: all.map((m) => m.id), ...(check ? { check } : {}) });
	assert.equal(countPattern(pattern(), byId, new Set(), book).applies, GLOBAL);
	const p = pattern({ yes: ['a', 'b', 'c'], no: ['d'] }), count = countPattern(p, byId, new Set(), book);
	assert.deepEqual([count.applies, count.habit.cites, p.cites], ['/p', mine.map((m) => m.id), all.map((m) => m.id)]);
});

test('a record learning worded from the one it replaced speaks with its own session\'s line, or not at all', () => {
	const older = record('Customer mail is short, signed Sam, with no attachment ever', 'a', 1);
	const newer = record('Customer mail is short, signed Sam, with no attachment ever; asked again', 'b', 9, { evidence: { basis: 'summary', method: 'model', sourceId: 'compact:b:x', at: `${DAY(9)}T10:00:00.000Z` } });
	const summary = (line: string) => `## Constraints & Preferences\n- ${line}\n\n## Next Steps\n- attach nothing, sign Sam`;
	const read = (line: string) => reader([newer], {}, { tookPlaceOf: (id) => id === newer.id ? [older] : [], source: () => summary(line) });
	assert.equal(testify(newer.content, [['b', 9]], [newer], read('Customer mail is short again')).rows[0]!.text, 'Customer mail is short again');
	assert.deepEqual(testify(newer.content, [['b', 9]], [newer], read('Deploy on Friday')), { rows: [], silent: ['b'] });
	// Said again word for word in a later session, it is that session's own.
	assert.equal(testify(newer.content, [['c', 12]], [newer], { ...read('Deploy on Friday'), originals: () => [{ session: 'c', day: DAY(12), record: newer }] }).rows[0]!.text, newer.content);
});

const book = dayBook([], new Set());
function asked(statement: string, records: DurableMemory[], extra: Partial<Asked> = {}, pattern: Partial<Pattern> = {}): Asked {
	const p: Pattern = { key: `k${n++}`, owner: 'local', statement, cites: records.map((m) => m.id), ...pattern };
	return { pattern: p, id: habitId('local', p.key), count: countPattern(p, new Map(records.map((m) => [m.id, m])), new Set(), book), said: false, fixed: false, claims: [], ...extra };
}
const sessionsOf = (records: DurableMemory[]): [string, number][] => records.map((m) => [m.sourceEntryId.split(':')[1]!, Number(m.createdAt.slice(8, 10))]);

test('the room is shared: at most forty records each, the first three always, the person\'s own words before the newest; one left with too few waits', () => {
	const many = Array.from({ length: 60 }, (_, i) => record(`Write the plan first ${i}`, `s${i}`, 1 + (i % 28), { createdAt: new Date(Date.UTC(2026, 0, 1 + i)).toISOString() }));
	const a = asked('Write the plan first', many), rows = many.map((m, i) => ({ session: `s${i}`, day: m.createdAt.slice(0, 10), text: m.content }));
	const one = entryInput([{ asked: a, evidence: { rows, silent: [] } }], []);
	const shown = [...one.candidates.get('c1')!.rows.values()].map((r) => r.session);
	assert.equal(shown.length, MAX_CHECK_SESSIONS);
	assert.deepEqual(shown.slice(0, 4), ['s0', 's1', 's2', 's23']);
	const b = asked('Something else', many.slice(0, 20));
	const tight = entryInput([{ asked: a, evidence: { rows, silent: [] } }, { asked: b, evidence: { rows: rows.slice(0, 20), silent: [] } }], [], 2600);
	assert.ok(Buffer.byteLength(tight.input) <= 2700);
	const sizes = [...tight.candidates.values()].map((c) => c.rows.size);
	assert.ok(Math.abs(sizes[0]! - sizes[1]!) <= 1, `shared evenly: ${sizes}`);
	assert.equal(entryInput([{ asked: a, evidence: { rows, silent: [] } }, { asked: b, evidence: { rows, silent: [] } }], [], 1300).left.length, 1);
	// A long message is cut to what is nearest, with what stands beside it.
	const long = `${'We looked at the parser again today. '.repeat(20)}\nWrite the plan first.\nJust this time.\n${'The lexer can wait until Monday. '.repeat(20)}`;
	const cut = [...entryInput([{ asked: a, evidence: { rows: [{ ...rows[0]!, own: 'x', message: long }], silent: [] } }], []).input.matchAll(/"message":"([^"]*)"/gu)][0]![1]!;
	assert.ok(cut.length <= 600 && cut.includes('Write the plan first. … Just this time.'), cut);
	// Nor does a line that was cut short leave room for another (F47).
	const lines = Array.from({ length: 12 }, (_, i) => `Write the plan first for part ${i}, ${'and mind the parser, the lexer and the printer '.repeat(6)}`).join('\n');
	const filled = [...entryInput([{ asked: a, evidence: { rows: [{ ...rows[0]!, own: 'x', message: lines }], silent: [] } }], []).input.matchAll(/"message":"([^"]*)"/gu)][0]![1]!;
	assert.ok(filled.length > 500 && filled.length <= 600, `${filled.length}`);
	const own = rows.map((r, i) => i === 5 ? { ...r, own: 'x', message: 'Write the plan first, always.' } : r);
	assert.ok([...entryInput([{ asked: a, evidence: { rows: own, silent: [] } }], []).candidates.get('c1')!.rows.values()].some((r) => r.own));
	// With every session judged: theirs comes before the newest when they said it again since; what they typed another time does too (F45).
	const at = (evidence: typeof own, heard: string[]) => { const x = asked('Write the plan first', many); x.pattern.check = { ...(heard.length ? { yes: rows.map((r) => r.session), heard } : {}) };
		return [...entryInput([{ asked: x, evidence: { rows: evidence, silent: [] } }], []).candidates.get('c1')!.rows.values()].some((r) => r.session === 's5'); };
	const again = own.map((r) => 'own' in r ? { ...r, by: 'user:s5:9' } : r), typed = own.map(({ session, day, text, ...r }) => ({ session, day, text, ...('message' in r ? { message: r.message } : {}) }));
	assert.deepEqual([at(again, ['x']), at(again, ['x', 'user:s5:9']), at(typed as typeof own, []), at(rows, [])], [true, false, true, false]);
});

test('the reply is checked: a line it was not shown, a missing answer and no list are no answer; a quote must be in a message of a session that says it', () => {
	const records = [record('Ship on Tuesday', 'a', 1), record('Ship on Tuesday, always', 'b', 9)];
	const rows = [{ session: 'a', day: DAY(1), text: 'Ship on Tuesday' }, { session: 'b', day: DAY(9), text: 'Ship on Tuesday', message: 'We ship on Tuesday, always. 以后都周二发。', own: 'x' }];
	const line: EntryLine = { key: 'k', statement: 'Never ship on Friday', applies: GLOBAL };
	const call = entryInput([asked('Ship on Tuesday', records), asked('Ship on Tuesday', records)].map((a) => ({ asked: a, evidence: { rows, silent: [] } })), [line]);
	const read = (...v: object[]) => [...judgeEntries(JSON.stringify({ candidates: v }), call).values()];
	const ok = { id: 'c1', statement: 'Ship on Tuesday.', states: ['r1', 'r2', 'r99'], part: ['r2', 'r98'], says: '以后都周二发', same: null, instance: null, replaces: ['e1', 'e7'] };
	const [first, second] = read(ok);
	assert.ok(typeof first === 'object');
	assert.deepEqual([first.statement, [...first.states], first.says, first.replaces], ['Ship on Tuesday', ['a', 'b'], { session: 'b', text: '以后都周二发' }, ['e1']], 'punctuation is no new wording');
	assert.equal(second, 'not answered');
	const says = (v: object) => { const r = read({ ...ok, ...v })[0]!; return typeof r === 'object' ? r.says : r; };
	assert.equal(says({ states: ['r1'] }), undefined, 'not from a session that does not say it');
	assert.equal(says({ says: 'Ship on Tuesday, for ever' }), undefined);
	// It is the wording as it was corrected that the words must speak of.
	const dates = [{ session: 'a', day: DAY(1), text: 'Use pnpm for installs of the date library', message: 'Always sort the date library first. Install with pnpm.', own: 'x' }];
	const narrowed = entryInput([{ asked: asked('Use pnpm for installs of the date library', records), evidence: { rows: dates, silent: [] } }], []);
	const [off] = judgeEntries(JSON.stringify({ candidates: [{ ...ok, statement: 'Use pnpm for installs', states: ['r1'], part: [], says: 'Always sort', replaces: [] }] }), narrowed).values();
	assert.ok(typeof off === 'object');
	assert.deepEqual([off.statement, off.says, off.beside, off.unfound], ['Use pnpm for installs', undefined, true, undefined]);
	assert.equal(read({ ...ok, same: 'e9' })[0], 'names a line it was not shown');
	assert.equal(read({ ...ok, same: 'c2' })[0], 'names a line it was not shown', 'only an earlier candidate');
	assert.equal(read({ ...ok, states: 'r1' })[0], 'no list of records');
	assert.equal(read({ ...ok, part: undefined })[0], 'no list of records', 'a session left out of it is never counted again, so it is asked for');
	const lists = (v: object) => { const r = read({ ...ok, ...v })[0]!; return typeof r === 'object' ? [[...r.states], [...r.part]] : r; };
	assert.deepEqual([lists({}), lists({ states: ['r1'] })], [[['a', 'b'], []], [['a'], ['b']]], 'whole goes before part');
	assert.equal(read({ ...ok, statement: 3 })[0], 'no statement');
	assert.throws(() => judgeEntries('[]', call), /entry check/u);
});

test('quoted words lay a line down only when the sentence they stand in speaks of it', () => {
	const PNPM_LINE = 'Use pnpm for installs';
	for (const [quote, message, line, taken] of [
		['From now on', 'From now on, pnpm for installs.', PNPM_LINE, true],
		['From now on', 'Thanks! From now on: the header is blue. Install it with pnpm.', PNPM_LINE, false],
		// A sentence that only lays a rule down speaks of the one before it, and of that one alone.
		['Always', 'Install it with pnpm!\nAlways.', PNPM_LINE, true],
		['Do that every time', 'Run the linter before you commit. Do that every time.', 'The linter runs before every commit', true],
		['以后都这样', '标题改成蓝色。以后都这样。', '标题一律用蓝色', true],
		['以后都按这个来', '报价先发我看。以后都按这个来。', '报价发出前先给用户看', true],
		['以后都这样', '标题用蓝色。目录删掉。以后都这样。', '标题一律用蓝色', false],
		['Always', 'Always. Install it with pnpm.', PNPM_LINE, false],
		// One that says what it is about does not borrow from the one before it.
		['Always', 'Install it with pnpm. Always blue for the header.', PNPM_LINE, false],
		// Said twice, once of the line.
		['from now on', 'Blue from now on. And from now on, pnpm.', PNPM_LINE, true],
		// Words that go across two sentences are read with both.
		['Same as always. pnpm', 'Same as always. pnpm please', PNPM_LINE, true],
		['Same as always! Blue', 'Same as always! Blue for the header. Install it with pnpm.', PNPM_LINE, false],
		// What is left out of a long message lies between two sentences.
		['always', 'always the blue one … Install it with pnpm', PNPM_LINE, false],
		// A point inside a word ends no sentence.
		['From now on', 'From now on Node 22.5 runs the tests', 'Tests run on Node 22.5', true],
		// The words that lay a rule down are no word in common, nor are the small ones.
		['Always', 'Always blue for the header', 'Always use pnpm for every install', false],
		['Always', 'Always by noon', 'Invoices go out by mail', false],
		['每次都要', '每次都要蓝色的。用 pnpm 装一下', '每次都要用 pnpm 安装', false],
		['以后', '以后标题都用蓝色。', '标题一律用蓝色', true],
		['以后', '以后请假都写进表格', '日历上记请假', true],
		// However the words are cut: 每周二 holds 周二, on either side.
		['以后都周二', '以后都周二开会', '每周二例会', true],
		['以后每周二', '以后每周二例会', '周二开会', true],
		// In another script there is nothing to compare: taken, as the reply gives it.
		['以后都周二', '以后都周二发版', 'Releases go out on Tuesday', true],
		['from now on', 'from now on we release on Tuesday', '周二发版', true],
	] as const) assert.equal(aboutLine(quote, message, line), taken, `${message} / ${line}`);
	// The ways of saying no more than that it is a rule.
	for (const rule of ['Do it this way from now on', 'Always do it like this', 'Keep it that way', 'Same every time', 'Make it a rule', 'Going forward too']) assert.ok(aboutLine(rule, `The header is blue. ${rule}.`, 'Headers are blue'), rule);
	for (const rule of ['以后都这么来', '按这个来', '就这么定了', '记住这条', '以后都是这样', '以后也一样', '以后每次都这样']) assert.ok(aboutLine(rule, `标题用蓝色。${rule}。`, '标题一律用蓝色'), rule);
});

test('after a failure one is asked at a time, the least tried first; one set down waits for another session, or a week', () => {
	const records = [record('A', 'a', 1), record('B', 'b', 9), record('C', 'c', 20)];
	const [x, y] = [asked('Do A first', records), asked('Do B first', records)];
	assert.equal(askNow([x, y]).length, 2);
	assert.equal(failed(x), false);
	assert.deepEqual(askNow([x, y]), [y]);
	failed(x); assert.equal(failed(x), true);
	assert.deepEqual(askNow([x]), []);
	const week = asked('Do A first', records, {}, { check: structuredClone(x.pattern.check!) });
	assert.deepEqual(askNow([week], Infinity, Date.now() + 6 * 86_400_000), []);
	assert.deepEqual(askNow([week], Infinity, Date.now() + 8 * 86_400_000), [week], 'or for a week');
	const more = asked('Do A first', [...records, record('D', 'd', 25)], {}, { check: x.pattern.check! });
	assert.deepEqual(askNow([more]), [more]);
	assert.deepEqual(more.pattern.check!.asks, {});
});

test('after a call no model answered at most so many are asked: what the person said outright first, then what is to replace a line, else in their order (F39)', () => {
	const records = [record('A', 'a', 1), record('B', 'b', 9), record('C', 'c', 20)];
	const [a, b, c, d] = [asked('Do A first', records), asked('Do B first', records, { claims: ['k'] }), asked('Do C first', records), asked('Do D first', records, { said: true })];
	assert.deepEqual(askNow([a, b, c, d], 2), [d, b]);
	assert.deepEqual(askNow([a, b, c, d], 3), [d, b, a]);
	assert.deepEqual(askNow([a, b, c, d], 4), [a, b, c, d], 'nothing to leave out, nothing moved');
	assert.deepEqual(askNow([a, b, c, d]), [a, b, c, d]);
	failed(d);
	assert.deepEqual(askNow([a, b, c, d], 3), [a, b, c], 'one that failed waits for the others');
	assert.deepEqual(askNow([a, b, c, d], 2), [b, a]);
	for (const x of [a, b, c, a]) failed(x);
	assert.deepEqual(askNow([a, b, c, d], 3), [b], 'then one at a time');
});

test('a list written by another release: a check that does not read is dropped, never the pattern', () => {
	const p = { key: 'k', owner: 'local', statement: 'Do A first', cites: ['r'] };
	const read = (check: unknown, holds?: unknown) => parseHabitState({ version: 1, read: {}, patterns: [{ ...p, check, ...(holds ? { holds } : {}) }] })!.patterns[0]!;
	assert.deepEqual(read('no'), { ...p });
	assert.deepEqual(read({ yes: ['a'], no: 'b', says: { session: 'a' }, asks: { fails: -1, of: 4, lasting: 'yes' }, claims: { k2: 'x', k3: ['s'] } }, [1]).check, { yes: ['a'], asks: {}, claims: { k3: ['s'] } });
	assert.deepEqual(read({ yes: ['a'], part: ['c', 4], no: ['b'] }).check, { yes: ['a'], no: ['b'] }, 'the ones in part are asked about again');
	assert.deepEqual(read({ yes: ['a'], part: ['c'], no: ['b'], says: { session: 'a', text: 'always' }, heard: ['r'], under: 'k9' }).check, { yes: ['a'], part: ['c'], no: ['b'], heard: ['r'], says: { session: 'a', text: 'always' }, under: 'k9' });
	// F39: what waits for the check with its version behind it, and how many may be asked about.
	assert.deepEqual(read({ yes: ['a'], asks: { due: true } }).check!.asks, { due: true });
	assert.deepEqual(read({ yes: ['a'], asks: { due: 'yes' } }).check!.asks, {});
	const atMost = (value: unknown) => parseHabitState({ version: 1, read: {}, patterns: [], atMost: value })!.atMost;
	assert.deepEqual([{ local: 3, 'host:user:ann': 0 }, { local: -1 }, { local: 1.5 }, { local: '3' }, {}, 3, '3', null].map(atMost), [{ local: 3 }, ...Array(7).fill(undefined)]);
});

// F30: a message that also says what the person forgot or corrected since is not shown any more, whole as it is. What it says of the other
// rule alone is, where that can be told apart (K12).
const COMMITS: Group = { statement: 'Write commit messages in the imperative mood', match: /commit/iu, lasting: true };
const DRAWER: Group = { statement: 'Keep the vault envelope in the blue Harbor drawer', match: /envelope/iu, lasting: true };
const TWO_RULES = 'From now on, always write commit messages in the imperative mood.\nFrom now on, always keep the vault envelope in the blue Harbor drawer.';
const ONLY = 'From now on … always write commit messages in the imperative mood.', IN_ONE = 'From now on, always write commit messages in the imperative mood and keep the vault envelope in the blue Harbor drawer.';
/** One message with two rules, learned into a record each. */
function twoRules(s: MemoryStore, session: string, daysAgo: number, message = TWO_RULES): { commits: DurableMemory; drawer: DurableMemory } {
	const id = `user:${session}:${daysAgo}`;
	s.capture({ id, scope: '/p', kind: 'user', content: message, createdAt: ago(daysAgo) });
	s.finishEvolution(s.beginEvolution(id)!, [{ kind: 'preference', content: 'Commit messages are written in the imperative mood' }, { kind: 'preference', content: 'The vault envelope is kept in the blue Harbor drawer' }], 'model');
	const of = (match: RegExp) => s.readMemories().find((m) => m.sourceEntryId === id && match.test(m.content))!;
	return { commits: of(/^Commit/u), drawer: of(/envelope/u) };
}
const inputOf = (f: Fake) => JSON.stringify(f.asked);

test('of a message in which something else was forgotten or corrected the check is shown what it says of the record, or nothing; the record itself still testifies', async () => {
	for (const message of [TWO_RULES, IN_ONE]) for (const [what, act] of [['untouched', () => {}], ['forgotten', (s, id) => { s.act(id, 'forget'); }], ['corrected', (s, id) => { s.act(id, 'correct', 'The spare key hangs by the door'); }],
		['put back', (s, id) => { s.undo(s.act(id, 'forget')); }]] as [string, (s: MemoryStore, id: string) => void][]) await using(async (s) => {
		work(s, 96, 7);
		s.capture(said('s1', 40, 'Write commit messages in the imperative mood (parser).'));
		s.capture(said('s2', 32, 'Write commit messages in the imperative mood (lexer).'));
		const { commits, drawer } = twoRules(s, 'u1', 25, message), shown = what === 'untouched' || what === 'put back';
		act(s, drawer.id);
		const f = fake([{ ...COMMITS, lasting: false }]);
		await dream(s, f);
		// What they put right is asked about for itself.
		assert.equal(f.asked.length, shown || message === TWO_RULES || what === 'corrected' ? 2 : 1, what);
		const own = f.asked[0]!.candidates.find((c) => c.statement === COMMITS.statement)!.records.find((r) => r.text === commits.content)!;
		assert.equal(own.message, shown ? message : message === TWO_RULES ? ONLY : undefined, what);
		assert.equal(/envelope/u.test(inputOf(f)), shown, what);
		assert.deepEqual(entries(s).filter((m) => m.profile!.basis === 'inferred').map((m) => m.habit!.sessions), [3], `${what}: its session counts all the same`);
	})();
});

test('of two rules in one message, one forgotten or corrected first: the other comes in by what it says of that one, and stays', async () => {
	for (const act of ['forget', 'correct'] as const) await using(async (s) => {
		work(s, 96, 7);
		const { commits, drawer } = twoRules(s, 'u1', 6), f = fake([COMMITS, DRAWER]), inProfile = () => entries(s).filter((m) => m.content === commits.content).map((m) => m.profile!.basis);
		s.act(drawer.id, act, act === 'correct' ? 'The spare key hangs by the door' : undefined);
		await dream(s, f);
		assert.deepEqual([inProfile(), [...new Set(f.asked.flatMap((a) => a.candidates.filter((c) => c.statement === commits.content).flatMap((c) => c.records.map((r) => r.message))))]], [['explicit'], [ONLY]]);
		assert.doesNotMatch(inputOf(f), /envelope/u);
		f.asked = [];
		await dream(s, f);
		assert.deepEqual([f.asked.length, inProfile()], [0, ['explicit']]);
	})();
});

test('of two rules the message does not tell apart, one forgotten first: the other is not taken as laid down there, but comes in when it is said again', using(async (s) => {
	work(s, 96, 7);
	const { drawer } = twoRules(s, 'u1', 6, IN_ONE), f = fake([COMMITS, DRAWER]);
	s.act(drawer.id, 'forget');
	const report = await dream(s, f);
	assert.deepEqual([f.asked.length, entries(s).length], [0, 0], 'nothing to show for it as a rule');
	assert.ok(patternsOf(s).some((p) => p.own) && patternsOf(s).every((p) => !p.own || !p.check), 'and nothing noted, nor does it wait: it is asked about once there is');
	assert.equal(s.readMemories().filter((m) => m.status === 'provisional' && /Commit/u.test(m.content)).length, 1, 'the record stands');
	stated(s, 'u2', 2, 'As I said: always write commit messages in the imperative mood.', 'Commit messages always use the imperative mood');
	await dream(s, f);
	assert.deepEqual(entries(s).map((m) => [m.content, m.profile!.basis]), [['Commit messages always use the imperative mood', 'explicit']]);
	assert.doesNotMatch(inputOf(f), /envelope/u);
}));

test('what the person forgot and then lays down again comes back: the message they say it in is theirs, and is shown', using(async (s) => {
	const start = Date.now(), day = 86_400_000;
	mock.timers.enable({ apis: ['Date'], now: start });
	try {
		work(s, 96, 7);
		const { drawer } = twoRules(s, 'u1', 6), f = fake([DRAWER]), envelopes = () => entries(s).filter((m) => /envelope/u.test(m.content)).map((m) => [m.content, m.profile!.basis]);
		await dream(s, f);
		assert.deepEqual(envelopes(), [[drawer.content, 'explicit']], 'fixture');
		s.act(drawer.id, 'forget');
		mock.timers.setTime(start + day);
		await dream(s, f);
		assert.deepEqual(envelopes(), []);
		mock.timers.setTime(start + 3 * day);
		const again = `I was wrong. ${drawer.content}, always.`;
		stated(s, 'u2', 0.5, again, 'From now on the vault envelope always goes in the blue Harbor drawer');
		f.asked = [];
		await dream(s, f);
		assert.deepEqual(f.asked[0]!.candidates[0]!.records.map((r) => r.message), [again]);
		assert.deepEqual(envelopes(), [['From now on the vault envelope always goes in the blue Harbor drawer', 'explicit']]);
	} finally { mock.timers.reset(); }
}));

test('what a shown message says, forgotten while the check is answered: the answer is not used, that is no failure, and it is asked again without it', using(async (s) => {
	work(s, 96, 7);
	s.capture(said('s1', 40, 'Write commit messages in the imperative mood (parser).'));
	s.capture(said('s2', 32, 'Write commit messages in the imperative mood (lexer).'));
	const { drawer } = twoRules(s, 'u1', 25), f = fake([{ ...COMMITS, lasting: false }]);
	f.check = () => { if (f.asked.length === 1) s.act(drawer.id, 'forget'); return { statement: 'Write commit messages in the imperative mood, and keep the envelope in the blue Harbor drawer' }; };
	const report = await dream(s, f);
	assert.match(inputOf(f), /envelope/u, 'fixture');
	assert.deepEqual([entries(s).length, report.failures, report.habits.unanswered, report.habits.checked], [0, [], undefined, undefined]);
	assert.ok(patternsOf(s).every((p) => !/envelope/u.test(p.statement) && !p.check?.asks?.fails));
	f.asked = []; f.check = () => ({});
	await dream(s, f);
	assert.deepEqual([f.asked.length, f.asked[0]!.candidates[0]!.records.at(-1)!.message], [2, ONLY]);
	assert.doesNotMatch(inputOf(f), /envelope/u);
	// It comes in with the next version, as after a call without an answer.
	work(s, 20, 7);
	await dream(s, f);
	assert.deepEqual(entries(s).map((m) => m.content), [COMMITS.statement]);
}));

test('the part of a message that was shown, where more of it is forgotten while the check is answered: the answer is not used, and it is asked again', using(async (s) => {
	work(s, 96, 7);
	s.capture({ id: 'user:u1:6', scope: '/p', kind: 'user', content: `${IN_ONE}\nFrom now on, always indent with tabs.`, createdAt: ago(6) });
	s.finishEvolution(s.beginEvolution('user:u1:6')!, ['Commit messages are written in the imperative mood', 'Keep the vault envelope in the blue Harbor drawer', 'Always indent with tabs'].map((content) => ({ kind: 'preference', content })), 'model');
	const [commits, drawer, tabs] = [/^Commit/u, /envelope/u, /tabs/u].map((match) => s.readMemories().find((m) => m.sourceEntryId === 'user:u1:6' && match.test(m.content))!) as [DurableMemory, DurableMemory, DurableMemory], f = fake([COMMITS]);
	s.act(tabs.id, 'forget');
	f.check = () => { if (f.asked.length === 1) s.act(drawer.id, 'forget'); return {}; };
	const report = await dream(s, f);
	assert.deepEqual([[...new Set(f.asked[0]!.candidates.flatMap((c) => c.records.map((r) => r.message)))], entries(s).length, report.failures, report.habits.checked], [[IN_ONE.replace(', ', ' … ')], 0, [], undefined]);
	f.asked = []; f.check = () => ({});
	await dream(s, f);
	assert.doesNotMatch(inputOf(f), /envelope/u);
	assert.equal(s.readMemories().find((m) => m.id === commits.id)!.status, 'provisional');
}));

// F34: saying no to a habit says nothing against the records it was counted from, nor against a summary that says them again.
test('a line of the profile turned down takes nothing out of a later summary; a record forgotten does', using(async (s) => {
	work(s, 96, 7);
	for (const [session, days] of [['s1', 40], ['s2', 32], ['s3', 25]] as const) s.capture(said(session, days, `Write commit messages in the imperative mood (${session}).`));
	await dream(s, fake([{ ...COMMITS, lasting: false }]));
	const [line] = entries(s), next = (n: number) => ({ ...said('s4', 0, 'Write commit messages in the imperative mood, as ever.'), id: `compact:s4:${n}` });
	s.act(line!.id, 'forget');
	const filed = (n: number) => { assert.ok(s.capture(next(n), { earliest: () => 0 })); return s.sourceContent(`compact:s4:${n}`)!.content; };
	assert.equal(filed(1), next(1).content);
	s.act(s.readMemories().find((m) => /\(s1\)/u.test(m.content))!.id, 'forget');
	assert.equal(filed(2), '## Constraints & Preferences');
}));

// F35: the record of what the message says may have been replaced by a newer one before the person forgot it.
test('a replaced record the person forgets takes its message out of the check too: before the run, or while the host is asked about the call', async () => {
	for (const when of ['never', 'before', 'asked'] as const) await using(async (s) => {
		work(s, 96, 7);
		s.capture(said('s1', 40, 'Write commit messages in the imperative mood (parser).'));
		s.capture(said('s2', 32, 'Write commit messages in the imperative mood (lexer).'));
		const { drawer } = twoRules(s, 'u1', 25), f = fake([{ ...COMMITS, lasting: false }]);
		stated(s, 'u9', 20, 'From now on the vault envelope is kept in the red Harbor cabinet.', 'The vault envelope is kept in the red Harbor cabinet', drawer.id);
		assert.ok(s.memory(drawer.id)!.supersededBy, 'fixture');
		if (when === 'before') s.act(drawer.id, 'forget');
		const report = await dream(s, f, async () => { if (when === 'asked' && f.habitCalls === 1 && s.quotable()('user:u1:25')) s.act(drawer.id, 'forget'); return true; });
		assert.deepEqual([f.asked.length > 0, /blue Harbor/u.test(inputOf(f))], [when !== 'asked', when === 'never'], when);
		assert.deepEqual(report.failures, []);
		if (when !== 'asked') return;
		await dream(s, f);
		assert.deepEqual([f.asked.length > 0, /blue Harbor/u.test(inputOf(f))], [true, false], 'asked again without it');
	})();
});

test('a record learning worded from an older one has no say when its own source may not be quoted', () => {
	const older = record('Customer mail is short, signed Sam, with no attachment ever', 'a', 1);
	for (const method of ['summary', 'user_statement'] as const) {
		const newer = record('Customer mail is short, signed Sam, with no attachment ever; asked again', 'b', 9, { evidence: { basis: method, method: 'model', sourceId: 'compact:b:x', at: `${DAY(9)}T10:00:00.000Z` } });
		const read = reader([newer], {}, { tookPlaceOf: (id) => id === newer.id ? [older] : [], source: () => '## Constraints & Preferences\n- Customer mail is short again' });
		assert.equal(testify(newer.content, [['b', 9]], [newer], read).rows.length, 1, 'fixture');
		assert.deepEqual(testify(newer.content, [['b', 9]], [newer], { ...read, quote: () => undefined }), { rows: [], silent: ['b'] });
	}
});

// F31: forgetting a line of the profile blocks its text, as forgetting any record does, and the habit call mostly words the
// pattern as before. What the person lays down again brings it back all the same (I7); nothing else does.
test('a line of the profile the person forgot or corrected comes back when they lay it down again, stays, and can be forgotten again', async () => {
	const day = 86_400_000, again = 'I was wrong. From now on, put every vault envelope into the blue Harbor drawer.';
	type Step = (s: MemoryStore, h: { line: () => DurableMemory; later: (days: number) => Promise<void>; say: (content: string, message?: string, replaces?: string) => void }) => Promise<void>;
	const cases: [string, Step, boolean][] = [
		['forgotten, laid down again', async (s, h) => { s.act(h.line().id, 'forget'); await h.later(1); h.say('Every vault envelope goes into the blue Harbor drawer from now on'); await h.later(2); }, true],
		['the same, some dreams and a version later', async (s, h) => { s.act(h.line().id, 'forget'); await h.later(1); h.say('Every vault envelope goes into the blue Harbor drawer from now on'); await h.later(2); work(s, 1, 1); await h.later(2); work(s, 9, 8); await h.later(9); }, true],
		['the same, forgotten again', async (s, h) => { s.act(h.line().id, 'forget'); await h.later(1); h.say('Every vault envelope goes into the blue Harbor drawer from now on'); await h.later(2); s.act(h.line().id, 'forget'); await h.later(2); await h.later(2); }, false],
		['the same, its coming back undone', async (s, h) => { s.act(h.line().id, 'forget'); await h.later(1); h.say('Every vault envelope goes into the blue Harbor drawer from now on'); await h.later(2); s.undo(s.memoryHistory(h.line().id)[0]!.id); await h.later(2); }, false],
		['forgotten with the record it rested on, laid down again', async (s, h) => { const line = h.line(); s.act(line.id, 'forget'); for (const id of line.habit!.cites) s.act(id, 'forget'); await h.later(1); h.say('Every vault envelope goes into the blue Harbor drawer from now on'); await h.later(2); }, true],
		['corrected, the old rule laid down again', async (s, h) => { s.act(h.line().id, 'correct', 'Spare keys hang by the door'); await h.later(1); h.say('Every vault envelope goes into the blue Harbor drawer from now on'); await h.later(2); }, true],
		['forgotten, nothing said since', async (s, h) => { s.act(h.line().id, 'forget'); await h.later(1); await h.later(9); }, false],
		['forgotten, a later summary says the first record word for word', async (s, h) => { s.act(h.line().id, 'forget'); await h.later(1); s.capture(said('m', 0, 'Vault envelopes always go into the blue Harbor drawer')); await h.later(2); await h.later(2); }, false],
		['reworded by a correction, which a later session says', async (s, h) => { const typed = 'Vault envelopes always live in the blue Harbor drawer'; s.act(h.line().id, 'correct', typed); h.say('Toner comes from Lumen', 'Remember: toner comes from Lumen.'); s.capture(said('m', 0, typed)); await h.later(1); assert.ok(entries(s).some((m) => m.content === typed), 'as they typed it'); }, true],
		['forgotten, only summaries say it, in five sessions', async (s, h) => { s.act(h.line().id, 'forget'); await h.later(1);
			for (let i = 0; i < 5; i++) { s.capture(said(`m${i}`, 0, `The vault envelope is kept in the blue Harbor drawer (${i}).`)); await h.later(4); } }, false],
		// The same words count as well as others (F46).
		['forgotten, laid down again word for word', async (s, h) => { const { id, content } = h.line(); s.act(id, 'forget'); await h.later(1); h.say(content, `I was wrong. From now on: ${content}.`); await h.later(2); }, true],
	];
	for (const [what, steps, back] of cases) await using(async (s) => {
		let now = Date.now();
		mock.timers.enable({ apis: ['Date'], now });
		try {
			work(s, 96, 7);
			stated(s, 'u1', 1, 'From now on, vault envelopes always go into the blue Harbor drawer.', 'Vault envelopes always go into the blue Harbor drawer');
			const f = fake([DRAWER]);
			await dream(s, f);
			assert.deepEqual(entries(s).map((m) => [m.content, m.profile!.basis]), [['Vault envelopes always go into the blue Harbor drawer', 'explicit']], 'fixture');
			await steps(s, { line: () => entries(s)[0]!,
				later: async (days) => { mock.timers.setTime(now += days * day); await dream(s, f); },
				say: (content, message = again, replaces) => {
					mock.timers.setTime(now += 2 * day);
					s.capture({ id: 'user:u2:x', scope: '/p', kind: 'user', content: message, createdAt: ago(0) });
					s.finishEvolution(s.beginEvolution('user:u2:x')!, [{ kind: 'preference', content, ...(replaces ? { replaces } : {}) }], 'model');
				} });
			const KEYS = 'Spare keys hang by the door';
			assert.equal(entries(s).filter((m) => m.content === KEYS).length, what.startsWith('corrected') ? 1 : 0, `${what}: what they put right is a line of its own`);
			assert.deepEqual(entries(s).filter((m) => !['Toner comes from Lumen', KEYS].includes(m.content)).map((m) => [/envelopes? .*blue Harbor drawer/u.test(m.content), m.profile!.basis]), back ? [[true, 'explicit']] : [], what);
		} finally { mock.timers.reset(); }
	})();
});

// F32: what counts is when the person turned the line down, not the day of the dream that saw it, as F30 has it for messages.
test('a line of the profile comes back on what the person said after they turned it down, though no dream saw that first', async () => {
	const hour = 3_600_000, rule = 'Every vault envelope goes into the blue Harbor drawer from now on';
	interface H { line: () => DurableMemory; first: DurableMemory; pass: (hours: number) => void; dream: () => Promise<void>; say: (content?: string, session?: string, learn?: boolean) => () => DurableMemory; since: () => string | undefined }
	const drawer = (s: MemoryStore) => s.readMemories().find((m) => !m.habit && m.content === rule)!;
	const cases: [string, (s: MemoryStore, h: H) => void | Promise<void>, boolean][] = [
		['forgotten, laid down an hour later', (s, h) => { s.act(h.line().id, 'forget'); h.pass(1); h.say(); }, true],
		['the same, in the session the first rule came from', (s, h) => { s.act(h.line().id, 'forget'); h.pass(1); h.say(rule, 'u1'); }, true],
		['laid down an hour before it was forgotten', (s, h) => { h.say(); h.pass(1); s.act(h.line().id, 'forget'); }, false],
		['the same, learned only after', (s, h) => { const learn = h.say(rule, 'u2', false); h.pass(1); s.act(h.line().id, 'forget'); h.pass(1); learn(); }, false],
		['corrected, the old rule laid down an hour later', (s, h) => { s.act(h.line().id, 'correct', 'Spare keys hang by the door'); h.pass(1); h.say(); }, true],
		['the first record forgotten, seen by a dream, laid down an hour later', async (s, h) => { s.act(h.first.id, 'forget'); h.pass(1); await h.dream(); assert.deepEqual(entries(s), []); h.pass(1); h.say(); }, true],
		// Undoing puts the record back as it was, its date too: when that was is in the history only.
		['laid down again, then its joining undone', (s, h) => { h.say(); h.pass(1); s.undo(s.memoryHistory(h.line().id)[0]!.id); }, false],
		['its joining undone, laid down an hour later', (s, h) => { s.undo(s.memoryHistory(h.line().id)[0]!.id); h.pass(1); h.say(); }, true],
		['the first record undone, seen by the next dream', async (s, h) => { const learned = s.memoryHistory(h.first.id).at(-1)!; h.pass(1); s.undo(learned.id); h.pass(1); await h.dream(); assert.deepEqual(entries(s), []); assert.equal(h.since(), new Date(Date.now() - hour).toISOString()); }, false],
		// It came back on what they said since, so it goes with that; what they had said before they turned it down no longer holds it up.
		['back, then what brought it back forgotten', async (s, h) => { s.act(h.line().id, 'forget'); h.pass(1); h.say(); h.pass(1); await h.dream(); assert.equal(entries(s).length, 1); h.pass(1); s.act(drawer(s).id, 'forget'); }, false],
		['back, then the first record forgotten', async (s, h) => { s.act(h.line().id, 'forget'); h.pass(1); h.say(); h.pass(1); await h.dream(); h.pass(1); s.act(h.first.id, 'forget'); }, true],
		['forgotten, seen by a dream, and that taken back', async (s, h) => { const event = s.act(h.line().id, 'forget'); h.pass(1); await h.dream(); assert.deepEqual(entries(s), []); assert.ok(h.since()); h.pass(1); s.undo(event); h.pass(1); await h.dream(); assert.equal(h.since(), undefined, 'what they had said before counts as ever'); }, true],
		// Turned down twice, with what they said in between: the last time counts, whether or not a dream saw the first.
		['forgotten, seen by a dream, taken back, laid down again, forgotten again', async (s, h) => { const event = s.act(h.line().id, 'forget'); h.pass(1); await h.dream(); s.undo(event); h.pass(1); h.say(); h.pass(1); s.act(h.line().id, 'forget'); }, false],
		['the same, corrected the second time', async (s, h) => { const event = s.act(h.line().id, 'forget'); h.pass(1); await h.dream(); s.undo(event); h.pass(1); h.say(); h.pass(1); s.act(h.line().id, 'correct', 'Spare keys hang by the door'); }, false],
		['the same, the second time by undoing the taking back', async (s, h) => { const event = s.act(h.line().id, 'forget'); h.pass(1); await h.dream(); const taken = s.undo(event); h.pass(1); h.say(); h.pass(1); s.undo(taken); }, false],
		['the same, though no dream saw the first', (s, h) => { const event = s.act(h.line().id, 'forget'); h.pass(1); s.undo(event); h.pass(1); h.say(); h.pass(1); s.act(h.line().id, 'forget'); }, false],
		['forgotten twice, then laid down again', async (s, h) => { const event = s.act(h.line().id, 'forget'); h.pass(1); await h.dream(); s.undo(event); h.pass(1); s.act(h.line().id, 'forget'); h.pass(1); h.say(); }, true],
		// A dream took the line out here, two hours after they forgot what it rested on.
		['the first record forgotten, laid down an hour later, learned only after the dream', async (s, h) => { s.act(h.first.id, 'forget'); h.pass(1); const learn = h.say(rule, 'u2', false); h.pass(1); await h.dream(); assert.deepEqual(entries(s), []); h.pass(1); learn(); }, true],
		['forgotten, and that taken back', (s, h) => { const event = s.act(h.line().id, 'forget'); h.pass(1); s.undo(event); }, true],
	];
	for (const [what, steps, back] of cases) await using(async (s) => {
		let now = Date.parse('2026-06-10T08:00:00.000Z');
		mock.timers.enable({ apis: ['Date'], now });
		try {
			work(s, 96, 7);
			const first = stated(s, 'u1', 1, 'From now on, vault envelopes always go into the blue Harbor drawer.', 'Vault envelopes always go into the blue Harbor drawer');
			const f = fake([DRAWER]), pass = (hours: number) => { mock.timers.setTime(now += hours * hour); };
			await dream(s, f);
			const id = entries(s)[0]!.id;
			pass(1);
			await steps(s, { line: () => entries(s)[0]!, first, pass, dream: async () => { await dream(s, f); }, since: () => patternOf(s, id).dismissedAt,
				say: (content = rule, session = 'u2', learn = true) => {
					const source = `user:${session}:${now}`;
					s.capture({ id: source, scope: '/p', kind: 'user', content: 'I was wrong. From now on, put every vault envelope into the blue Harbor drawer.', createdAt: ago(0) });
					const finish = () => { s.finishEvolution(s.beginEvolution(source)!, [{ kind: 'preference', content }], 'model'); return drawer(s); };
					if (learn) finish();
					return finish;
				} });
			// One dream, on the same day.
			pass(1);
			assert.equal(new Date(now).toISOString().slice(0, 10), '2026-06-10', 'fixture');
			await dream(s, f);
			const KEYS = 'Spare keys hang by the door', typed = what.includes('corrected') ? 1 : 0;
			assert.equal(entries(s).filter((m) => m.content === KEYS).length, typed, `${what}: what they put right is a line of its own`);
			assert.deepEqual(entries(s).filter((m) => m.content !== KEYS).map((m) => [/envelopes? .*blue Harbor drawer/u.test(m.content), m.profile!.basis]), back ? [[true, 'explicit']] : [], what);
			pass(24);
			assert.deepEqual((await dream(s, f)).failures, [], what);
			assert.equal(entries(s).length, (back ? 1 : 0) + typed, `${what}: and so it stays`);
		} finally { mock.timers.reset(); }
	})();
});

test('a line turned down does not come back on a later mention: the check is shown what the person said since, not the rule they had laid down before', async () => {
	const hour = 3_600_000, first = 'From now on, vault envelopes always go into the blue Harbor drawer.';
	const cases: [string, string, string, string, boolean][] = [
		['asked for once', 'u2', 'Put this vault envelope into the blue Harbor drawer, just for today.', 'The vault envelope goes into the blue Harbor drawer today', false],
		['asked for once, in the session of the rule', 'u1', 'Put this envelope into the Harbor drawer, just for today.', 'Today this one envelope goes into the Harbor drawer', false],
		['laid down again', 'u2', 'I was wrong. From now on, every vault envelope goes into the blue Harbor drawer.', 'Every vault envelope goes into the blue Harbor drawer from now on', true],
	];
	for (const [what, session, message, content, back] of cases) await using(async (s) => {
		let now = Date.parse('2026-06-10T08:00:00.000Z');
		mock.timers.enable({ apis: ['Date'], now });
		try {
			work(s, 96, 7);
			stated(s, 'u1', 1, first, 'Vault envelopes always go into the blue Harbor drawer');
			const f = fake([DRAWER], (c) => ({ says: c.records.map((r) => r.message).find((m) => m && /from now on|always/iu.test(m)) ?? null }));
			await dream(s, f);
			mock.timers.setTime(now += hour);
			s.act(entries(s)[0]!.id, 'forget');
			mock.timers.setTime(now += hour);
			stated(s, session, 0, message, content);
			mock.timers.setTime(now += hour);
			f.asked.length = 0;
			await dream(s, f);
			assert.deepEqual(f.asked.flatMap((a) => a.candidates.flatMap((c) => c.records.flatMap((r) => r.message ?? []))), [message, message], what);
			assert.equal(entries(s).length, back ? 1 : 0, what);
			// Not asked about again on the same words.
			mock.timers.setTime(now += 24 * hour);
			await dream(s, f);
			assert.deepEqual([entries(s).length, f.asked.length], [back ? 1 : 0, 2], what);
		} finally { mock.timers.reset(); }
	})();
});
