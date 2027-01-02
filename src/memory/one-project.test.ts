import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { openMemoryAdmin } from '../index.ts';
import { MemoryStore, type DurableMemory } from './memory-store.ts';
import { DEFAULT_DREAM_POLICY } from './dream-policy.ts';
import { runDream } from './dream.ts';
import { ENTRY_PROMPT } from './entry.ts';
import { habitId, HABIT_PROMPT, turnedDownWith, type HabitState } from './patterns.ts';
import { member } from './profile.ts';
import { residentRows } from './resident.ts';

// K86 to K89: what a session is shown of the profile is what the person said last in that project. A line for everywhere goes on in the
// others; a correction and an undo count as saying it then; and what only learning put in another's place is for the check to settle.
const host = { model: { provider: 'fake', id: 'model' } } as unknown as ExtensionContext;
const VALUES = ['npm', 'yarn', 'bun'];
/** Two wordings of each value; a quote after the value asks for the second. */
const text = (value: string) => value.endsWith("'") ? `Packages get installed with ${value.slice(0, -1)} here` : `Use ${value} to install packages`;
const valueOf = (content: string) => VALUES.find((v) => content.includes(v))!;
interface Shown { entries: { id: string; statement: string }[]; candidates: { id: string; statement: string; records: { id: string; message?: string; corrected?: true }[] }[] }

/** Plays acts such as "p say npm", "p note npm" (a summary says so), "p reword npm'" (learning puts it in the place of what is there), "q once yarn", "p turn bun" (a change said in passing), "p fix npm'", "p forget", the same of the line that is shown there ("p mend npm",
 * "p drop", "p wrong"), "undo" (the last of these, and "p undo" the last in that project), "wait" (a day), "upgrade" (what the store has is as 0.16.1 wrote it: no line says how its records read then), "dream" (answered by a model that reads rightly) and "dream unheard" (the check is not answered), "dream rules only" (only on what says "from now on"), and gives what the profile tells in each of the projects: the values, or "-". */
async function play(acts: string, projects = ['p', 'q', 'r'], look: (stateDir: string) => void = () => {}): Promise<Record<string, string>> {
	const dir = mkdtempSync(join(tmpdir(), 'one-project-')), s = new MemoryStore(dir);
	let clock = Date.parse('2026-05-01T08:00:00Z'), n = 0, last = '';
	const lasts = new Map<string, string>();
	mock.timers.enable({ apis: ['Date'], now: clock });
	const pass = (hours: number) => mock.timers.setTime(clock += hours * 3_600_000);
	const live = (scope: string) => s.readMemories(scope).filter((m) => !m.habit && ['provisional', 'confirmed'].includes(m.status));
	const type = (scope: string, content: string, claims: (shown: DurableMemory[]) => object[]) => {
		const id = `user:${scope[1]}${n++}:m`;
		s.capture({ id, scope, kind: 'user', content, createdAt: new Date(clock).toISOString() });
		const source = s.beginEvolution(id, true);
		if (source) s.finishEvolution(source, claims(source.candidates) as never, 'model');
	};
	const work = () => { for (const p of projects) type(`/${p}`, 'go on', () => []); };
	const complete = (heard: boolean, all = true) => async (_ctx: unknown, system: string, input: string) => {
		const reply = (value: unknown) => ({ model: 'fake/model', text: JSON.stringify(value) });
		if (system === HABIT_PROMPT) return reply({ patterns: [], single: [] });
		if (system !== ENTRY_PROMPT) return reply({ operations: [] });
		if (!heard) throw new Error('no answer');
		const { entries, candidates } = JSON.parse(input) as Shown;
		return reply({ candidates: candidates.filter((c) => all || c.records.some((r) => /from now on/iu.test(r.message ?? ''))).map((c, i) => {
			// A rule only where the words say so, or where they reword one.
			const rule = c.records.find((r) => r.message && (r.corrected || /from now on/iu.test(r.message)))?.message ?? null, turned = c.records.some((r) => r.message?.startsWith('Switching'));
			// What they asked for once, as a line says it, is that line and no more.
			const line = entries.find((e) => valueOf(e.statement) === valueOf(c.statement)), ids = c.records.map((r) => r.id), once = !!line && c.records.every((r) => r.message?.endsWith('for this one.'));
			return { id: c.id, statement: c.statement, states: once ? [] : ids, part: once ? ids : [], instance: null, says: rule,
				same: once ? line!.id : (rule || turned) && ([...entries, ...candidates.slice(0, i)].find((e) => valueOf(e.statement) === valueOf(c.statement))?.id ?? null) || null,
				replaces: rule || turned ? [...entries, ...(turned ? candidates : [])].filter((e) => valueOf(e.statement) !== valueOf(c.statement)).map((e) => e.id) : [] };
		}) });
	};
	const dream = async (heard = true, all = true) => { pass(2); await runDream(s, host, AbortSignal.timeout(20_000), { policy: { ...DEFAULT_DREAM_POLICY, habits: true }, manual: true, complete: complete(heard, all) as never }); pass(70); work(); };
	try {
		for (let day = 0; day < 8; day++) { work(); pass(24); }
		for (const act of acts.split(',').map((a) => a.trim())) {
			pass(5);
			if (act.startsWith('dream')) { await dream(act !== 'dream unheard', act !== 'dream rules only'); continue; }
			if (act === 'wait') { pass(24); continue; }
			if (act === 'undo') { s.undo(last); continue; }
			if (act === 'upgrade') {
				const { db } = s as unknown as { db: { exec(sql: string): void } };
				db.exec("UPDATE memories SET data=json_remove(data,'$.habit.words','$.habit.holds','$.profile.except')");
				db.exec("UPDATE metadata SET value=(SELECT json_set(metadata.value,'$.patterns',json_group_array(json_remove(value,'$.words','$.holds'))) FROM json_each(metadata.value,'$.patterns')) WHERE key='dream_habits'");
				continue;
			}
			const [p, what, value = ''] = act.split(' ') as [string, string, string?], scope = `/${p}`, [m] = live(scope), line = s.profileMembers(scope)[0]?.memory ?? s.readMemories().find(member), before = last;
			if (what === 'drop') last = s.act(line!.id, 'forget');
			else if (what === 'mend') last = s.act(line!.id, 'correct', text(value));
			else if (what === 'wrong') last = s.feedback(line!.id, 'incorrect')!;
			else if (what === 'forget') last = s.act(m!.id, 'forget');
			else if (what === 'fix') last = s.act(m!.id, 'correct', text(value));
			else if (what === 'undo') s.undo(lasts.get(p)!);
			else if (what === 'note') s.capture({ id: `compact:${p}${n++}:1`, scope, kind: 'summary', content: `## Constraints & Preferences\n- ${text(value)}`, createdAt: new Date(clock).toISOString() });
			else type(scope, what === 'once' ? `${text(value)} for this one.` : what === 'turn' ? `Switching now: ${text(value)}.` : `From now on: ${text(value)}.`, (shown) => {
				const was = shown.filter((o) => !o.habit), other = what === 'reword' ? was[0] : was.find((o) => valueOf(o.content) !== valueOf(text(value))) ?? was.find((o) => o.content === text(value));
				return [{ kind: 'preference', content: text(value), ...(other ? { replaces: other.id } : {}) }];
			});
			if (last !== before) lasts.set(p, last);
		}
		const told = (scope: string) => [...new Set(s.profileMembers(scope).map(({ memory }) => valueOf(memory.content)))].sort().join('+') || '-';
		const records = s.readMemories(), block = (scope: string) => [...new Set(residentRows({ records, scope, notOwn: s.notOwnSessions(), disowned: s.disownedSessions(), putRight: (id) => s.putRight(id) }).map((row) => valueOf(row.line)))].sort().join('+') || '-';
		const shown = Object.fromEntries(projects.map((p) => [p, told(`/${p}`)]));
		assert.deepEqual(Object.fromEntries(projects.map((p) => [p, block(`/${p}`)])), shown, `${acts}: the block and the list of the profile tell the same`);
		// Nor is a line left in the register that no project is shown, once dreaming has gone over it.
		if (acts.endsWith(' dream')) assert.deepEqual(records.filter((m) => member(m) && !projects.some((p) => s.profileMembers(`/${p}`).some(({ memory }) => memory.id === m.id))).map((m) => m.content), [], `${acts}: nothing left behind`);
		look(dir);
		return shown;
	} finally { mock.timers.reset(); s.close(); rmSync(dir, { recursive: true, force: true }); }
}
/** Each order twice: the values said in the same words, and every other time in others. */
const check = (orders: [string, Record<string, string>][]) => async () => {
	for (const [acts, want] of orders) for (const again of [false, true]) {
		let i = 0;
		const order = again ? acts.replace(/(say|fix|mend|once|note) (\w+)\b(?!')/gu, (all) => i++ % 2 ? `${all}'` : all) : acts;
		assert.deepEqual(await play(order, Object.keys(want)), want, order);
	}
};

test('a line for everywhere goes on in the other projects when the person changes, corrects or forgets it in one (K86)', check([
	['p say npm, q say npm, dream', { p: 'npm', q: 'npm', r: 'npm' }],
	// Said twice in a third one, in two ways (K117).
	["p say npm, q say npm, dream, r say npm, r reword npm', dream", { p: 'npm', q: 'npm', r: 'npm' }],
	["p say npm', q say npm', dream, r say npm', r reword npm, dream", { p: 'npm', q: 'npm', r: 'npm' }],
	['p say npm, q say npm, dream, q say yarn', { p: 'npm', q: '-' }],
	['p say npm, q say npm, dream, q say yarn, dream', { p: 'npm', q: 'yarn' }],
	['p say npm, q say npm, dream, q forget', { p: 'npm', q: '-' }],
	['p say npm, q say npm, dream, q forget, dream, dream', { p: 'npm', q: '-' }],
	['p say npm, q say npm, dream, q forget, dream, q say npm, dream', { p: 'npm', q: 'npm' }],
	['p say npm, q say npm, dream, q forget, dream, undo, dream', { p: 'npm', q: 'npm' }],
	['p say npm, q say npm, r say npm, dream, q forget, dream', { p: 'npm', q: '-', r: 'npm' }],
	['p say npm, q say npm, r say npm, dream, q fix yarn, dream', { p: 'npm', q: 'yarn', r: 'npm' }],
	// In the one left out nothing was on record when dreaming drew the line up, or it was taken back before that.
	['p say npm, q say npm, dream, r say npm, r forget', { p: 'npm', q: 'npm', r: '-' }],
	['p say npm, q say npm, dream, r say npm, r forget, dream', { p: 'npm', q: 'npm', r: '-' }],
	['r say npm, r forget, p say npm, q say npm, dream', { p: 'npm', q: 'npm', r: '-' }],
	['r say npm, r fix yarn, p say npm, q say npm, dream', { p: 'npm', q: 'npm', r: 'yarn' }],
	['p say npm, q say npm, dream, r say npm, r forget, r say npm', { p: 'npm', q: 'npm', r: 'npm' }],
	['r say npm, r fix yarn, r forget, p say npm, q say npm, dream', { p: 'npm', q: 'npm', r: '-' }],
	['r say npm, r fix yarn, r say yarn, p say npm, q say npm, dream', { p: 'npm', q: 'npm', r: 'yarn' }],
	['p say npm, q say npm, dream, r say npm, r fix yarn, r say yarn, dream', { p: 'npm', q: 'npm', r: 'yarn' }],
	// Said again in another project, a line is none the newer in this one (K102).
	['p say yarn, q say yarn, dream, q say npm, wait, p say yarn, dream', { p: 'yarn', q: 'npm' }],
	["p say yarn', q say yarn, dream, q say npm', wait, p say yarn, p say yarn', dream", { p: 'yarn', q: 'npm' }],
	// Nor what they went back to in this one the older, once both had left it (K128).
	['q say npm, dream, q say yarn, p say yarn, dream, q say npm, p say yarn, dream', { p: 'yarn', q: 'npm' }],
	['p say npm, q say npm, dream, q say yarn, p say yarn, dream, q say npm, wait, p say yarn, dream, dream', { p: 'yarn', q: 'npm' }],
	// Two projects that leave it before one run, each for something else (K105).
	['p say npm, q say npm, r say npm, dream, p say yarn, q say bun, dream', { p: 'yarn', q: 'bun', r: 'npm' }],
	['p say npm, q say npm, dream, p say yarn, q say bun, dream', { p: 'yarn', q: 'bun' }],
	['p say npm, q say npm, dream, r say bun, p say yarn, dream, dream', { p: 'yarn', q: 'npm', r: 'bun' }],
	// Another value given up there is not this one.
	['r say yarn, p say npm, q say npm, dream, r say npm, dream', { p: 'npm', q: 'npm', r: 'npm' }],
	['r say yarn, r forget, p say npm, q say npm, dream', { p: 'npm', q: 'npm', r: 'npm' }],
	// What is turned down in one project says nothing of the same words in another.
	['p say npm, dream, q say npm, p forget, dream', { p: '-', q: 'npm' }],
]));

test('a line it never rested on goes at once where what it says is put right, in its very words or in others (K98)', async () => {
	for (const [acts, r] of [["r say npm, r fix yarn", '-'], ["r say npm, r fix yarn, r say yarn", '-'], ["r say npm, r fix yarn'", '-'], ["r say npm', r fix yarn", '-'], ["r say npm', r fix yarn, r say yarn", '-'], ["r say npm', r fix yarn, dream", 'yarn'],
		["r say npm', r fix yarn, undo", 'npm'], ["r say npm', r fix yarn, r fix npm'", 'npm'],
		// What they forgot is also what it had said before they put it right (K129).
		["r say npm', r fix yarn, r forget", '-'], ["r say npm', r fix yarn, r forget, dream", '-'], ["r say npm, r fix yarn, r forget", '-'], ["r say npm', r fix yarn, r forget, undo", '-']] as const)
		assert.deepEqual(await play(`p say npm, q say npm, dream, ${acts}`), { p: 'npm', q: 'npm', r }, acts);
});

test('a correction counts as said then, and so does what an undo brings back (K87, K89)', check([
	['p say npm, dream, p fix yarn', { p: '-' }],
	['p say npm, dream, p fix yarn, dream', { p: 'yarn' }],
	['p say npm, p fix yarn, dream', { p: 'yarn' }],
	['p say npm, dream, p fix yarn, dream, p fix npm, dream', { p: 'npm' }],
	['p say npm, dream, p fix yarn, dream, undo', { p: 'npm' }],
	['p say npm, dream, p fix yarn, dream, undo, dream', { p: 'npm' }],
	['p say npm, dream, p fix yarn, dream, p forget, dream', { p: '-' }],
	['p say npm, dream, p say yarn, p forget, dream, undo, dream', { p: 'yarn' }],
	// The line of a correction they took back went then, not when dreaming saw it: what they said since is later.
	['p say npm, p fix yarn, dream, undo, p say yarn, dream', { p: 'yarn' }],
	// Said once more in the words of the correction, which the record goes by from then on.
	['p say npm, dream, p fix yarn, dream, p say yarn', { p: 'yarn' }],
	['p say npm, dream, p fix yarn, dream, p say yarn, dream', { p: 'yarn' }],
	['p say npm, q say npm, dream, p fix yarn, p say yarn, dream', { p: 'yarn', q: 'npm' }],
	// The line goes by what was done last in any project; the correction in the other is not from before that.
	['p say npm, q say npm, dream, p fix yarn, q forget, dream', { p: 'yarn', q: '-' }],
	['p say npm, q say npm, dream, p fix yarn, q fix yarn, dream', { p: 'yarn', q: 'yarn' }],
	// Put back to what the line says: that is what it rests on now, so it goes with that (K95).
	['p say npm, dream, p say yarn, p fix npm, dream', { p: 'npm' }],
	['p say npm, dream, p say yarn, p fix npm, dream, p forget', { p: '-' }],
	['p say npm, dream, p say yarn, p fix npm, dream, p forget, dream', { p: '-' }],
	["p say npm, dream, p say yarn, p fix npm', dream, p forget", { p: '-' }],
	["p say npm, dream, p say yarn, p fix npm', dream, p forget, dream", { p: '-' }],
	// Nor only a forget: a correction taken back says again what was there before it (K101).
	['p say npm, q say npm, dream, p fix yarn, q forget, p undo, dream', { p: 'npm', q: '-' }],
	// Brought back after a run made a line of what one of them had said instead: it holds in the others (K110).
	['p say npm, q say npm, dream, p say yarn, q drop, dream, undo, dream', { p: 'yarn', q: 'npm' }],
	// What only a summary told of may have been about one piece of work, and so may what was put in its place: the check goes by its words.
	['p note npm, p fix yarn, dream', { p: '-' }],
]));

test('what the person does to a line they do where it holds, and nowhere else (K91, K93, K94)', check([
	['p say npm, q say npm, dream, q mend yarn, dream', { p: 'yarn', q: 'yarn' }],
	['p say npm, q say npm, dream, q drop, dream', { p: '-', q: '-' }],
	// Said in another project since, and not read by a run yet.
	['p say npm, dream, q say npm, p mend yarn, dream', { p: 'yarn', q: 'npm' }],
	['p say npm, dream, q say npm, p drop, dream', { p: '-', q: 'npm' }],
	['p say npm, dream, q say npm, p wrong, dream', { p: '-', q: 'npm' }],
	['p say npm, q say npm, dream, q forget, dream, q say npm, p mend yarn, dream', { p: 'yarn', q: 'npm' }],
	// Not read by a run yet that it does not hold there any more.
	['p say npm, q say npm, dream, q say yarn, p mend bun, dream', { p: 'bun', q: 'yarn' }],
	['p say npm, q say npm, dream, q forget, p drop, dream, undo', { p: 'npm', q: '-' }],
	['p say npm, q say npm, dream, q say yarn, p drop, dream', { p: '-', q: 'yarn' }],
	['p say npm, q say npm, dream, q say yarn, p wrong, dream', { p: '-', q: 'yarn' }],
	['p say npm, q say npm, dream, q fix yarn, p drop, dream', { p: '-', q: 'yarn' }],
	['p say npm, q say npm, dream, q fix yarn, p mend bun, dream', { p: 'bun', q: 'yarn' }],
	['p say npm, q say npm, dream, q fix yarn, p wrong, dream', { p: '-', q: 'yarn' }],
	// What a third said since is another rule when it says something else, and the same one in whatever words (K100).
	['p say npm, q say npm, dream, r say yarn, p drop, dream', { p: '-', q: '-', r: 'yarn' }],
	["p say npm, q say npm, dream, r say yarn', p drop, dream", { p: '-', q: '-', r: 'yarn' }],
	['p say npm, q say npm, dream, r say yarn, r drop, dream', { p: '-', q: '-', r: 'yarn' }],
	["p say npm, q say npm, dream, r say npm', p drop, dream", { p: '-', q: '-', r: '-' }],
	["p say npm, q say npm, dream, r say npm', r mend yarn, dream", { p: 'yarn', q: 'yarn', r: 'yarn' }],
	['p say npm, q say npm, r say npm, dream, r forget, dream, r say npm, p drop, dream', { p: '-', q: '-', r: 'npm' }],
	// The line was filed where it was said last, and holds in the other project alone by now.
	...(['say yarn', 'fix yarn'].flatMap((other) => [
		[`p say npm, q say npm, dream, q ${other}, dream, p mend bun`, { p: '-', q: 'yarn' }],
		[`p say npm, q say npm, dream, q ${other}, dream, p mend bun, dream`, { p: 'bun', q: 'yarn' }],
		[`p say npm, q say npm, dream, q ${other}, dream, p mend bun, dream, undo`, { p: 'npm', q: 'yarn' }],
		[`p say npm, q say npm, dream, q ${other}, dream, p drop, dream`, { p: '-', q: 'yarn' }],
		[`p say npm, q say npm, dream, q ${other}, dream, p wrong, dream`, { p: '-', q: 'yarn' }],
		[`p say npm, q say npm, dream, q ${other}, dream, p drop, dream, undo`, { p: 'npm', q: 'yarn' }],
	]) as [string, Record<string, string>][]),
	['p say npm, q say npm, dream, q forget, dream, q say npm, p drop, dream', { p: '-', q: 'npm' }],
]));

test('what the person had said there instead stays when they then turn the line down elsewhere (K106); what it had taken the place of does not come back (K107)', async () => {
	for (const [acts, want] of [
		["p say npm, q say npm, dream, q say yarn', p drop, dream", { p: '-', q: 'yarn' }],
		// Also the line of one project, which is shown no more since they said the other.
		["p say npm, dream, p say yarn, p drop, dream", { p: 'yarn' }],
		["p say npm, dream, p say yarn', p drop, dream, dream", { p: 'yarn' }],
		["p say npm, dream, p say yarn', p drop, dream unheard, dream", { p: 'yarn' }],
		["p say npm, dream, p say npm', p drop, dream, dream", { p: '-' }],
		["p say npm, dream, p reword npm', p drop, dream, dream", { p: '-' }],
		["p say npm, q say npm, dream, q say yarn', p wrong, dream, dream", { p: '-', q: 'yarn' }],
		["p say npm, q say npm, dream, q say yarn', p mend bun, dream", { p: 'bun', q: 'yarn' }],
		["p say npm, q say npm, dream, r say npm', r fix yarn', p drop, dream", { p: '-', q: '-', r: 'yarn' }],
		// Said there in other words and not read by a run yet: it is on record still, and no line till they say it again.
		["p say npm, q say npm, dream, q say npm', p drop, dream", { p: '-', q: '-' }],
		["p say npm, q say npm, dream, q say npm', p drop, dream, q say npm', dream", { p: '-', q: 'npm' }],
		// p had yarn, and then said what the others say.
		["p say yarn, q say npm, r say npm, dream, p say npm', p drop, dream", { p: '-', q: '-', r: '-' }],
		["p say yarn, q say npm', r say npm, dream, p say npm', p drop, dream, dream", { p: '-', q: '-', r: '-' }],
		["p say yarn, q say npm, r say npm, dream, p say npm', p drop, dream, p say yarn, dream", { p: 'yarn', q: '-', r: '-' }],
		// Forgotten there before, in other words, and something else said since.
		["p say yarn', q say yarn, dream, p reword yarn, p forget, p say npm', q drop, dream", { p: 'npm', q: '-' }],
		// Put right to something else and back again is the same as never touched, in whatever words (K118).
		["p say npm, q say npm, dream, p fix yarn', p fix npm', q drop, dream", { p: '-', q: '-' }],
		["p say npm, q say npm, dream, p fix yarn', p fix npm', q mend bun, dream", { p: 'bun', q: 'bun' }],
		["p say npm, q say npm, dream, p reword npm', q mend bun, dream", { p: 'bun', q: 'bun' }],
		["p say npm, q say npm, dream, p reword yarn', q mend bun, dream", { p: 'yarn', q: 'bun' }],
		// The last record it rests on, and so the line: that is no word on what was said in another since (K115).
		['p say npm, q say npm, dream, p forget, r say npm, q forget, dream', { p: '-', q: '-', r: 'npm' }],
		['p say npm, q say npm, dream, p forget, r say npm, q fix yarn, dream', { p: '-', q: 'yarn', r: 'npm' }],
		['p say npm, q say npm, dream, p forget, r say npm, q drop, dream', { p: '-', q: '-', r: '-' }],
		// Said the same there in other words first, or the other first and put right to it (K113).
		["p say yarn', q say yarn, dream, p say npm', p fix yarn', q fix npm, dream", { p: 'yarn', q: 'npm' }],
		["p say yarn, q say yarn, dream, p reword yarn', p say npm, q drop, dream", { p: 'npm', q: '-' }],
		["p say yarn, q say yarn, dream, p say npm', p fix yarn', q forget, dream", { p: 'yarn', q: '-' }],
	] as [string, Record<string, string>][]) assert.deepEqual(await play(acts, Object.keys(want)), want, acts);
});

test('a line takes along what the check found to say it since it was last written, however that puts it (K103)', async () => {
	for (const [act, value] of [['drop', '-'], ['mend yarn', 'yarn']] as const) for (const more of ["r say npm'", "r say npm, dream, p say npm'"]) await play(`p say npm, q say npm, dream, ${more}, dream, p ${act}`, undefined, (stateDir) => {
		const s = new MemoryStore(stateDir);
		try { assert.deepEqual(['/p', '/q', '/r'].map((scope) => s.readMemories(scope).filter((m) => !m.habit && ['provisional', 'confirmed'].includes(m.status)).map((m) => valueOf(m.content)).join('+') || '-'), [value, value, value], act); } finally { s.close(); }
	});
});

test('a statement made by the correction that took a line away is not one from before that, though the event is stamped a moment later', () => {
	const at = '2026-05-01T08:00:00.000Z', base = { kind: 'preference', scope: '/p', sourceEntryId: 'user:a:1', createdAt: at, updatedAt: at, revision: 2, layer: 'durable' } as const;
	const record = { ...base, id: 'm1', content: text("npm'"), status: 'confirmed', evidence: { basis: 'manual_correction', method: 'manual', sourceId: 'manual:1', at } } as DurableMemory;
	const line = { ...base, id: habitId('local', 'k1'), content: text('npm'), status: 'forgotten' } as DurableMemory, older = { ...line, updatedAt: '2026-04-01T08:00:00.000Z' };
	const state = { patterns: [{ key: 'k1', owner: 'local', statement: text('npm'), cites: ['m1'], state: 'dismissed', dismissedAt: '2026-05-01T08:00:00.002Z' }] } as unknown as HabitState;
	const from = (row: DurableMemory) => turnedDownWith(state, [record], new Map([record, row].map((m) => [m.id, m])))[0]![1];
	assert.deepEqual([from(line), from(older)], [at, '2026-05-01T08:00:00.002Z']);
});

test('a rule put right in the first days after an upgrade, and said again, is what holds there, though the line does not say how the record read (K121)', check([
	['p say yarn, q say yarn, dream, upgrade, q fix npm, dream', { p: 'yarn', q: 'npm' }],
	['p say yarn, q say yarn, dream, upgrade, q fix npm, q say npm, dream', { p: 'yarn', q: 'npm' }],
	['p say yarn, q say yarn, dream, q fix npm, q say npm, upgrade, dream', { p: 'yarn', q: 'npm' }],
	['p say yarn, q say yarn, dream, upgrade, q fix npm, q say npm, p drop, dream', { p: '-', q: 'npm' }],
	['p say yarn, dream, upgrade, p fix npm, p say npm, dream', { p: 'npm' }],
	["p say yarn, q say yarn', dream, upgrade, q fix npm, p mend npm', dream", { p: 'npm', q: 'npm' }],
	// What a line says since they put it right, and what they turned down and took back, is in it at once, before the next dream.
	["q say yarn, q fix npm', p say npm, dream, q say npm', p forget, upgrade", { p: '-', q: 'npm' }],
	["q say yarn, q fix npm', p say npm, dream, q say npm', upgrade, p forget", { p: '-', q: 'npm' }],
	["p say npm, q say npm', dream, q forget, undo, upgrade", { p: 'npm', q: 'npm' }],
]));

test('what learning put in the place of what a line rests on changes it only once the check has read it and says so (K88, K89)', check([
	['p say npm, dream, p once yarn', { p: '-' }],
	['p say npm, dream, p once yarn, dream unheard', { p: '-' }],
	// Nor when a version is settled meanwhile.
	[`p say npm, dream, p once yarn${', dream unheard'.repeat(8)}`, { p: '-' }],
	['p say npm, dream, p once yarn, dream', { p: 'npm' }],
	['p say npm, dream, p once yarn, dream, dream', { p: 'npm' }],
	['p say npm, dream, p once yarn, dream, p say yarn, dream', { p: 'yarn' }],
	// What they say after that has not been read yet.
	['p say npm, dream, p once yarn, dream, p say bun', { p: '-' }],
	['p say npm, dream, p once yarn, dream, p say bun, dream unheard', { p: '-' }],
	['p say npm, dream, p once yarn, dream, p say bun, dream', { p: 'bun' }],
	['p say npm, dream, p once yarn, dream, p once bun, dream', { p: 'npm' }],
	['p say npm, dream, p once yarn, dream, p fix bun', { p: '-' }],
	['p say npm, dream, p once yarn, dream, p forget', { p: 'npm' }],
	['p say npm, dream, p once yarn, dream, p forget, dream', { p: 'npm' }],
	// Said again in other words after that, and then forgotten: that was the line itself (K116).
	["p say npm, dream, p once yarn, dream, p reword npm', dream, p forget", { p: '-' }],
	["p say npm, dream, p once yarn, dream, p reword npm', dream, p forget, dream", { p: '-' }],
	["p say npm, q say npm, dream, p once yarn, dream, p reword npm', dream, p forget, dream", { p: '-', q: 'npm' }],
	// What they changed it to after that, and forgot before a run had read it, takes along what it took the place of (K43, K114).
	['p say npm, dream, p once yarn, dream, p reword yarn, p forget', { p: '-' }],
	['p say npm, dream, p once yarn, dream, p reword yarn, p forget, dream, dream', { p: '-' }],
	['p say npm, q say npm, dream, p once yarn, dream, p reword yarn, p forget, dream', { p: '-', q: 'npm' }],
	['p say npm, dream, p say yarn, dream unheard', { p: '-' }],
	['p say npm, dream, p say npm\', dream', { p: 'npm' }],
	['p say npm, q say npm, dream, q once yarn, dream', { p: 'npm', q: 'npm' }],
	// Of one they had just brought back too (K119).
	['p say npm, dream, p drop, dream, undo, p once yarn, dream', { p: 'npm' }],
	['p say npm, dream, p mend yarn, dream, undo, p once yarn, dream', { p: 'npm' }],
	// Also where a line turned down before that rested on the same record (K109).
	['p say yarn, dream, p mend npm, p say yarn, dream, p once npm, dream, dream', { p: 'yarn' }],
	// Nor does a correction they took back come in with it (K134).
	['p say npm, dream, p fix yarn, dream, undo, p once yarn, dream, dream', { p: 'npm' }],
	["p say npm, dream, p mend yarn, dream, undo, p once yarn', dream, dream", { p: 'npm' }],
	['p say npm, q say npm, dream, q fix yarn, dream, undo, q once yarn, dream, dream', { p: 'npm', q: 'npm' }],
	['p say npm, dream, p fix yarn, dream, undo, p say yarn, dream, dream', { p: 'yarn' }],
	['p say npm, dream, p fix yarn, dream, undo, p turn yarn, dream', { p: 'yarn' }],
	// It is still what a change in passing takes the place of.
	['p say yarn, p fix bun, dream, undo, p turn npm, dream', { p: 'npm' }],
	['p say yarn, p fix bun, dream, undo, p turn npm, dream, dream', { p: 'npm' }],
	['p say yarn, q say yarn, p fix bun, dream, undo, p turn npm, dream', { p: 'npm', q: 'yarn' }],
]));

test('what learning put aside before a run had read it is asked about beside what took its place, which may be for once (K111, K124)', check([
	['p say npm, dream, p say yarn, p once bun', { p: '-' }],
	['p say npm, dream, p say yarn, p once bun, dream unheard', { p: '-' }],
	['p say npm, dream, p say yarn, p once bun, dream unheard, dream, dream', { p: 'yarn' }],
	// Only the later of the two read yet, or only the earlier one: neither says what holds.
	['p say npm, dream, p say yarn, p once bun, dream unheard, dream, dream unheard', { p: '-' }],
	['p say npm, dream, p say yarn, p turn bun, dream rules only', { p: '-' }],
	['p say npm, dream, p say yarn, p turn bun, dream rules only, dream, dream', { p: 'bun' }],
	['p say npm, dream, p say yarn, p once bun, dream', { p: 'yarn' }],
	['p say npm, dream, p say yarn, p once bun, dream, p say yarn, dream', { p: 'yarn' }],
	["p say npm, dream, p reword npm', p once bun, dream", { p: 'npm' }],
	['p say npm, dream, p once yarn, p once bun, dream', { p: 'npm' }],
	['p say npm, dream, p once yarn, dream, p say bun, p once yarn, dream, dream', { p: 'bun' }],
	['p say npm, q say npm, r say npm, dream, r fix yarn, r once bun, dream', { p: 'npm', q: 'npm', r: 'yarn' }],
	// As with one line for two projects, where the line went with the correction.
	['p say npm, dream, p fix yarn, p once bun', { p: '-' }],
	['p say npm, dream, p fix yarn, p once bun, dream', { p: 'yarn' }],
	['p say npm, dream, p fix yarn, p once bun, p forget, dream', { p: '-' }],
	['p say npm, dream, p forget, p say yarn, p once bun, dream', { p: 'yarn' }],
	['p say npm, dream, p drop, p say yarn, p once bun, dream', { p: 'yarn' }],
	// A rule itself, it took their place.
	['p say npm, dream, p say yarn, p say bun, dream', { p: 'bun' }],
	['p say npm, dream, p say yarn, p say bun, dream, dream', { p: 'bun' }],
	['p say npm, dream, p say yarn, p once bun, dream, p say bun, dream, dream', { p: 'bun' }],
	// Nor does it come back once they have taken back what took its place, or the line.
	['p say npm, dream, p say yarn, p once bun, p forget, dream', { p: '-' }],
	['p say npm, dream, p say yarn, p once bun, dream, p drop, dream', { p: '-' }],
	['p say npm, q say npm, dream, p once yarn, p drop, dream, dream', { p: '-', q: '-' }],
	['p say npm, q say npm, dream, p once yarn, q drop, dream, dream', { p: '-', q: '-' }],
	// Said again, and then for once otherwise, in a project the line rested on nothing in yet.
	['p say npm, q say npm, dream, r say npm, r once yarn', { p: 'npm', q: 'npm', r: '-' }],
	['p say npm, q say npm, dream, r say npm, r once yarn, dream', { p: 'npm', q: 'npm', r: 'npm' }],
	['p say npm, q say npm, dream, r say npm, r once yarn, r once bun, dream', { p: 'npm', q: 'npm', r: 'npm' }],
	['p say npm, q say npm, dream, r say npm, r once yarn, dream, r say yarn, dream', { p: 'npm', q: 'npm', r: 'yarn' }],
	['p say npm, q say npm, dream, r say npm, r once yarn, r forget, dream', { p: 'npm', q: 'npm', r: '-' }],
	['p say npm, q say npm, dream, r say npm, r say yarn, r once bun, dream', { p: 'npm', q: 'npm', r: 'yarn' }],
	// A change said in passing is a rule too, there as where the line rests on something, and also if the line was said again elsewhere since (K125).
	['p say npm, q say npm, dream, r say npm, r turn bun, dream', { p: 'npm', q: 'npm', r: 'bun' }],
	['p say npm, q say npm, dream, r say npm, r turn bun, p say npm, dream', { p: 'npm', q: 'npm', r: 'bun' }],
	['p say npm, q say npm, r say npm, dream, r turn bun, wait, p say npm, dream', { p: 'npm', q: 'npm', r: 'bun' }],
	['p say npm, dream, p turn bun, p once yarn, dream', { p: 'bun' }],
	// So is going back in passing to what the line says (K130).
	['p say yarn, q say yarn, dream, q say npm, q turn yarn, dream', { p: 'yarn', q: 'yarn' }],
	['p say yarn, q say yarn, dream, q turn npm, q turn yarn, dream', { p: 'yarn', q: 'yarn' }],
	['p say yarn, q say yarn, dream, q turn npm, q turn yarn, q forget, dream', { p: 'yarn', q: '-' }],
	["p say yarn, q say yarn, dream, q say npm, q turn yarn', dream, dream", { p: 'yarn', q: 'yarn' }],
	// Or on to something else, where the line both took the place of has been turned down in another project (K136).
	['p say npm, q say npm, dream, p say yarn, p turn bun, q drop, dream, dream', { p: '-', q: '-' }],
	['p say npm, q say npm, dream, p say yarn, p turn bun, dream, dream', { p: 'bun', q: 'npm' }],
	['p say npm, q say npm, dream, p say yarn, p once bun, q drop, dream, dream', { p: 'yarn', q: '-' }],
	// But not where that is for once.
	["p say npm, dream, p say yarn, p once npm', dream", { p: 'yarn' }],
]));

test('a host is told where a line for everywhere does not hold, but not by an admin bound to one scope', async () => {
	const members = (stateDir: string, scope?: string) => { const admin = openMemoryAdmin({ stateDir, ...(scope ? { scope } : {}) }); try { return admin.profile().map((m) => [m.applies, m.except]); } finally { admin.close(); } };
	await play('p say npm, q say npm, r say npm, dream, q forget, dream', ['p', 'q', 'r'], (dir) => {
		assert.deepEqual(members(dir), [['global', ['/q']]]);
		assert.deepEqual([members(dir, '/p'), members(dir, '/r')].flat(), [['global', undefined]]);
	});
});

test('what a record said before it was put right is read from the history once, and anew when another process erased it', () => {
	const dir = mkdtempSync(join(tmpdir(), 'put-right-')), s = new MemoryStore(dir), other = new MemoryStore(dir);
	let n = 0;
	const say = (content: string): string => {
		const id = `user:a${n++}:m`;
		s.capture({ id, scope: '/p', kind: 'user', content, createdAt: new Date().toISOString() });
		s.finishEvolution(s.beginEvolution(id, true)!, [{ kind: 'preference', content }], 'model');
		return s.readMemories().find((m) => m.content === content)!.id;
	};
	try {
		const a = say(text('npm'));
		assert.deepEqual(other.putRight(a), []);
		s.act(a, 'correct', text('yarn'));
		assert.deepEqual(other.putRight(a), [text('npm')]);
		s.act(a, 'correct', text('bun'));
		assert.deepEqual(other.putRight(a), [text('npm'), text('yarn')]);
		s.erase();
		const b = say('Commit messages are in English');
		s.act(b, 'correct', 'Commit messages are in German');
		for (let i = 0; i < 4; i++) { s.act(b, 'pin'); s.act(b, 'unpin'); }
		assert.deepEqual([other.putRight(a), other.putRight(b)], [[], ['Commit messages are in English']], 'more has happened since than it had read before');
	} finally { s.close(); other.close(); rmSync(dir, { recursive: true, force: true }); }
});
