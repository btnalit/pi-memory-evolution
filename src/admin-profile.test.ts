import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import memoryEvolution, { MemoryAdminError, openMemoryAdmin, type AdminProfileMember, type MemoryAdmin } from './index.ts';
import { MemoryStore, type Source } from './memory/memory-store.ts';
import { DEFAULT_DREAM_POLICY } from './memory/dream-policy.ts';
import { runDream } from './memory/dream.ts';
import { HABIT_PROMPT } from './memory/patterns.ts';
import { ENTRY_PROMPT } from './memory/entry.ts';
import { earlier } from '../scripts/eval-profile/earlier.ts';
import { passEntries } from '../scripts/eval-profile/passed.ts';
import { openDatabase } from './memory/sqlite.ts';
import { fingerprint } from './memory/privacy.ts';
import type { CompleteMemory } from './adapter/pi-api.ts';

// The person's profile and the export through the admin interface, for a host's own page
// (docs/embedding.md): the same members and the same undo as /memory profile.
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
type Group = { statement: string; match: RegExp; lasting?: true };
const CHECK: Group = { statement: 'Run the full check before opening a pull request', match: /check/iu };
const YARN: Group = { statement: 'Use yarn for installs', match: /yarn/iu };
const LINT: Group = { statement: 'Run lint before committing', match: /lint/iu };
/** Said outright, as a rule to keep. */
const PNPM: Group = { statement: 'Use pnpm for installs', match: /pnpm/iu, lasting: true };
const grouping = (groups: Group[]): CompleteMemory => async (_ctx, system, input) => {
	if (system === ENTRY_PROMPT) return { model: 'fake/model', text: passEntries(input, groups.map((g) => g.match)) };
	if (system !== HABIT_PROMPT) return { model: 'fake/model', text: JSON.stringify({ operations: [] }) };
	const sent = JSON.parse(input) as { habits?: { id: string; statement: string }[]; records: { id: string; content: string }[] };
	const patterns = groups.map((g) => ({ statement: g.statement, same: sent.habits?.find((h) => h.statement === g.statement)?.id ?? null,
		cites: sent.records.filter((r) => g.match.test(r.content)).map((r) => r.id), assistantSaid: [], replaces: null, category: 'process', ...(g.lasting ? { lasting: true } : {}) })).filter((p) => p.cites.length);
	return { model: 'fake/model', text: JSON.stringify({ patterns, single: [] }) };
};
const host = { model: { provider: 'fake', id: 'model' } } as unknown as ExtensionContext;
const say = (s: MemoryStore, scope: string, session: string, daysAgo: number, line: string) =>
	s.capture({ id: `compact:${session}:${daysAgo}`, scope, kind: 'summary', content: `## Constraints & Preferences\n- ${line} (${session}).`, createdAt: ago(daysAgo) } satisfies Source);
const work = (s: MemoryStore, scope: string, from: number, n: number) => {
	for (let i = 0; i < n; i++) s.capture({ id: `user:w${scope.replace(/\W/gu, '')}${from - i}:x`, scope, kind: 'user', content: 'go on', createdAt: ago(from - i) });
};
const dream = (s: MemoryStore, groups: Group[]) => runDream(s, host, AbortSignal.timeout(5000), { policy: { ...DEFAULT_DREAM_POLICY, habits: true }, manual: true, complete: grouping(groups) });
/** Three sessions weeks ago that say one thing: enough for it to join at the next version. */
const saidOften = (s: MemoryStore, scope: string, name: string, line: string, from = 50) =>
	[0, 8, 15].forEach((d, i) => say(s, scope, `${name}${i}`, from - d, line));

/** An empty store in a project directory, filled by `seed`. */
async function using(seed: (s: MemoryStore, project: string) => Promise<void>, fn: (f: { stateDir: string; project: string; admin: MemoryAdmin; store: <T>(use: (s: MemoryStore) => T) => T }) => Promise<void> | void) {
	const dir = mkdtempSync(join(tmpdir(), 'pme-admin-profile-')), stateDir = join(dir, 'state'), project = realpathSync(dir);
	const store = <T>(use: (s: MemoryStore) => T): T => { const s = new MemoryStore(stateDir); try { return use(s); } finally { s.close(); } };
	try {
		const s = new MemoryStore(stateDir);
		try { await seed(s, project); } finally { s.close(); }
		const admin = openMemoryAdmin({ stateDir });
		try { await fn({ stateDir, project, admin, store }); } finally { admin.close(); }
	} finally { rmSync(dir, { recursive: true, force: true }); }
}
/** Version 1 has the check habit; version 2 adds yarn and lint, and counts the check, said again since, once more. */
async function twoVersions(s: MemoryStore, project: string) {
	work(s, project, 96, 7);
	saidOften(s, project, 'c', 'Run the check before a PR');
	await earlier(34, () => dream(s, [CHECK]));
	saidOften(s, project, 'y', 'Install packages with yarn', 30);
	saidOften(s, project, 'l', 'Run lint before each commit', 29);
	say(s, project, 'c9', 15, 'Run the check before a PR');
	work(s, project, 34, 7);
	await dream(s, [CHECK, YARN, LINT]);
}
/** The lines `/memory profile` shows in a session in `cwd`, taken apart. */
async function command(stateDir: string, cwd: string) {
	let run: any; const notes: string[] = [];
	const hooks = new Map<string, any>();
	const pi = { on: (e: string, h: any) => hooks.set(e, h), registerTool() {}, registerCommand: (_n: string, o: any) => { run = o.handler; } } as unknown as ExtensionAPI;
	const ctx = { cwd, hasUI: true, model: undefined, modelRegistry: { getAvailable: () => [] }, sessionManager: { getSessionId: () => 's-main', getBranch: () => [] }, ui: { notify: (t: string) => notes.push(t) } } as unknown as ExtensionContext;
	await memoryEvolution(pi, { env: {}, complete: async () => ({ model: 'm', text: '{"memories":[]}' }), stateDir });
	await run('profile', ctx); await hooks.get('session_shutdown')?.({}, ctx);
	return notes.at(-1)!;
}
/** As docs/embedding.md tells a host to read it. */
const awaiting = (m: AdminProfileMember) => m.basis === 'inferred' && m.lastSaidAt!.slice(0, 10) <= m.since.slice(0, 10);
const lineOf = (m: AdminProfileMember) => `- ${m.id} (${m.basis === 'explicit' ? 'stated' : 'inferred'}) ${m.content}; applies ${m.applies === 'global' ? 'everywhere' : 'in this project'}; since version ${m.version}; last said ${m.lastSaidAt?.slice(0, 10) ?? 'not known'}${awaiting(m) ? '; not in the block yet: waiting to be said again' : m.probing ? '; out on probe: not in the block until you say it again' : ''}`;
const json = <T>(value: T): T => { assert.deepStrictEqual(JSON.parse(JSON.stringify(value)), value, 'JSON-shaped'); return value; };
const names = (members: AdminProfileMember[]) => members.map((m) => m.content).sort();
const idOf = (admin: MemoryAdmin, statement: string) => admin.list({ include: 'all' }).find((m) => m.content === statement && m.habit)!.id;

test('profile() lists the members /memory profile lists, and undoProfile() takes the newest version back', () => using(twoVersions, async ({ stateDir, project, admin, store }) => {
	const check = idOf(admin, CHECK.statement), yarn = idOf(admin, YARN.statement), lint = idOf(admin, LINT.statement);
	// One is out on probe, as dreaming's own state says it.
	store((s) => (s as unknown as { writeProfileState(v: unknown): void }).writeProfileState({ version: 1, clocks: { local: { ...s.profileState().state.clocks.local,
		[project]: { ...s.profileState().state.clocks.local![project]!, probing: { [check]: ago(1).slice(0, 10) } } } } }));
	const members = json(admin.profile({ scope: project }));
	assert.deepEqual((await command(stateDir, project)).split('\n').slice(1), members.map(lineOf), 'the same members, in the same order');
	assert.deepEqual(names(members), [CHECK, LINT, YARN].map((g) => g.statement).sort());
	assert.deepEqual(members.map((m) => [m.id, m.version, m.sessions, m.probing]).sort(), [[check, 1, 4, true], [yarn, 2, 3, false], [lint, 2, 3, false]].sort());
	assert.deepEqual(members.filter(awaiting).map((m) => m.id).sort(), [yarn, lint].sort(), 'the two that joined at the last version are not in the block yet');
	assert.deepEqual(members.map((m) => m.id), [check, ...[yarn, lint].sort()], 'counted in most sessions first');
	for (const m of members) {
		assert.deepEqual([m.applies, m.scope, m.basis], [project, project, 'inferred']);
		assert.ok(Number.isFinite(Date.parse(m.lastSaidAt!)));
		assert.equal(m.since, admin.get(m.id)!.profile!.since);
	}
	assert.deepEqual(admin.profile(), members, 'without a scope: all in the store, here the same');
	assert.deepEqual(admin.profile({ scope: '/elsewhere' }), [], "another project has none of this one's");

	const undone = json(admin.undoProfile());
	assert.deepEqual([undone.version, undone.applies, undone.undone.sort(), undone.skipped, undone.eventIds.length], [2, project, [yarn, lint].sort(), [], 1]);
	assert.deepEqual(admin.profile().map((m) => m.id), [check], 'back to version 1');
	assert.equal((await command(stateDir, project)).split('\n').length, 2, 'for the command too');
	// Each event of it can be undone like any other, which puts the version back.
	assert.deepEqual(json(admin.undo(undone.eventIds[0]!)).skipped, []);
	assert.deepEqual(names(admin.profile()), names(members));
	// Newest first: with version 2 undone, the next is version 1, and then nothing is left.
	admin.undoProfile(); assert.equal(admin.undoProfile().version, 1);
	assert.deepEqual(admin.profile(), []);
	assert.throws(() => admin.undoProfile(), (e: unknown) => e instanceof MemoryAdminError && /No profile version left to undo/u.test(e.message));
}));

test('undoProfile() leaves what the person changed since, names it, and does not throw when that is all', () => using(twoVersions, ({ project, admin }) => {
	const check = idOf(admin, CHECK.statement), yarn = idOf(admin, YARN.statement), lint = idOf(admin, LINT.statement);
	admin.forget(yarn);
	const [{ version, applies }] = admin.profile().filter((m) => m.id === lint);
	const some = json(admin.undoProfile(version, { applies }));
	assert.deepEqual([some.undone, some.skipped], [[lint], [{ id: yarn, why: 'changed by you since' }]], 'the versions and places profile() gives go back as they are');
	assert.deepEqual(admin.profile().map((m) => m.id), [check]);
	const none = json(admin.undoProfile(2, { applies: project }));
	assert.deepEqual([none.version, none.applies, none.eventIds, none.undone], [2, project, [], []]);
	assert.deepEqual(none.skipped.sort((a, b) => a.why.localeCompare(b.why)), [{ id: lint, why: 'already undone' }, { id: yarn, why: 'changed by you since' }]);
	assert.deepEqual(admin.profile().map((m) => m.id), [check], 'and nothing changed');
	// undo() of the version's event says the same of what it left, and still refuses when nothing can be undone.
	const version1 = admin.get(check)!.history.find((e) => e.kind === 'profile_version' && e.profile!.version === 1)!;
	assert.deepEqual(json(admin.undo(version1.id)).skipped, []);
	assert.throws(() => admin.undo(version1.id), (e: unknown) => e instanceof MemoryAdminError && /1 record\(s\) already undone/u.test(e.message));
	for (const [bad, message] of [[() => admin.undoProfile(7), /No profile version 7$/u], [() => admin.undoProfile(0), /No profile version 0$/u], [() => admin.undoProfile(2, { applies: 'global' }), /No profile version 2 everywhere/u],
		[() => admin.undoProfile(1.5), /needs a version number/u], [() => admin.undoProfile('2' as never), /needs a version number/u], [() => admin.undoProfile(2, { scope: '' }), /scope must be/u],
		[() => admin.undoProfile(2, { applies: 3 as never }), /applies must be/u], [() => admin.profile({ scope: 3 as never }), /scope must be/u]] as const)
		assert.throws(bad, (e: unknown) => e instanceof MemoryAdminError && message.test(e.message), String(message));
}));

test('undo() of a version says which of its records it left', () => using(twoVersions, ({ admin }) => {
	const yarn = idOf(admin, YARN.statement), lint = idOf(admin, LINT.statement);
	const version2 = admin.get(lint)!.history.find((e) => e.kind === 'profile_version')!;
	const { eventId } = admin.forget(yarn);
	const result = json(admin.undo(version2.id));
	assert.deepEqual(result.skipped, [{ id: yarn, why: 'changed by you since' }]);
	assert.deepEqual(json(admin.undo(eventId)).skipped, [], 'an ordinary event is undone whole');
}));

test('records and history show the habit behind a member, and which events changed the profile', () => using(twoVersions, ({ stateDir, project, admin }) => {
	const check = idOf(admin, CHECK.statement);
	const { eventId } = admin.pin(check);
	assert.deepEqual(admin.undoProfile(1).skipped, [{ id: check, why: 'changed by you since' }], 'fixture: still in the profile');
	const one = json(admin.get(check)!);
	assert.equal(one.habit!.sessions, 4); assert.equal(one.habit!.cites.length, 4);
	assert.ok(one.habit!.cites.every((id) => admin.get(id)), 'cites name records');
	assert.deepEqual([one.profile!.basis, one.profile!.applies, one.profile!.version], ['inferred', project, 1]);
	assert.deepEqual(one.history.map((e) => [e.kind, e.profile?.version]), [[undefined, undefined], ['profile_version', 2], ['profile_version', 1]]);
	assert.equal('kind' in one.history[0]! || 'profile' in one.history[0]!, false, 'an ordinary event says nothing of the profile');
	assert.equal(one.history[0]!.id, eventId);
	assert.deepEqual([one.history[2]!.profile!.owner, one.history[2]!.profile!.applies, one.history[2]!.profile!.added], ['local', project, [check]]);
	const plain = admin.list().find((m) => !m.habit)!;
	assert.equal('profile' in plain || 'habit' in plain, false);
	const lint = idOf(admin, LINT.statement);
	admin.undoProfile(2);
	assert.deepEqual(admin.get(lint)!.history.map((e) => e.kind), ['profile_undo', 'profile_version']);
	const db = openDatabase(join(stateDir, 'memory.sqlite'));
	try { db.prepare("UPDATE memories SET data=json_set(data,'$.updatedAt',?) WHERE id=?").run(ago(-1), check); } finally { db.close(); }
	assert.deepEqual(admin.profile().map((m) => [m.id, m.since]), [[check, one.profile!.since]], 'when it joined, not when the record last changed');
}));

test('a version number found in two places, or a store with two owners, is refused rather than guessed', () => using(async (s, project) => {
	work(s, project, 96, 7);
	saidOften(s, project, 'c', 'Run the check before a PR');
	// Said in two projects, so it applies everywhere; and a host's member with a profile of their own.
	say(s, project, 'g0', 50, 'Install packages with yarn'); say(s, '/other', 'g1', 42, 'Install packages with yarn'); say(s, '/other', 'g2', 35, 'Install packages with yarn');
	await dream(s, [CHECK, YARN]);
}, async ({ stateDir, project, admin }) => {
	const members = admin.profile();
	assert.deepEqual(members.map((m) => [m.content, m.applies, m.version]).sort(), [[CHECK.statement, project, 1], [YARN.statement, 'global', 1]].sort(), 'fixture');
	assert.deepEqual(admin.profile({ scope: project }).map((m) => m.id).sort(), members.map((m) => m.id).sort());
	assert.deepEqual(admin.profile({ scope: '/other' }).map((m) => m.content), [YARN.statement], 'what a session there has');
	const two = (e: unknown) => e instanceof MemoryAdminError && /Profile version 1 is found in 2 places \(.*\); give applies/u.test(e.message);
	assert.throws(() => admin.undoProfile(1), two);
	assert.throws(() => admin.undoProfile(1, { scope: project }), two);
	assert.equal(admin.profile().length, 2, 'nothing was undone');
	assert.equal(admin.undoProfile(1, { scope: '/other' }).applies, 'global', 'one place there');
	assert.deepEqual(admin.profile().map((m) => m.content), [CHECK.statement]);
	const second = new MemoryStore(stateDir);
	try {
		work(second, 'member-1', 96, 7);
		saidOften(second, 'member-1', 'm', 'Run lint before each commit');
		await dream(second, [CHECK, YARN, LINT]);
	} finally { second.close(); }
	assert.deepEqual(admin.profile({ scope: 'member-1' }).map((m) => [m.content, m.applies, m.scope]), [[LINT.statement, 'global', 'member-1']]);
	assert.deepEqual(names(admin.profile()), [CHECK.statement, LINT.statement].sort(), 'without a scope: every owner');
	const owners = (e: unknown) => e instanceof MemoryAdminError && /profiles of 2 owners; give a scope/u.test(e.message);
	assert.throws(() => admin.undoProfile(), owners);
	assert.throws(() => admin.undoProfile(1, { applies: 'global' }), owners);
	const [member] = admin.profile({ scope: 'member-1' });
	assert.deepEqual(admin.undoProfile(member!.version, { scope: member!.scope, applies: member!.applies }).undone, [member!.id]);
	assert.throws(() => admin.undoProfile(1, { scope: 'nobody' }), /No profile version 1$/u);
	assert.throws(() => admin.undoProfile(undefined, { scope: 'nobody' }), /No profile version left to undo/u);
}));

test("a member's version is not a handle to the one habit: one said outright between two versions is taken back by its own event", () => using(async (s, project) => {
	work(s, project, 96, 7);
	saidOften(s, project, 'c', 'Run the check before a PR'); saidOften(s, project, 'l', 'Run lint before each commit');
	await dream(s, [CHECK, LINT]);
	s.capture({ id: 'user:u1:3', scope: project, kind: 'user', content: 'Always use pnpm for installs. (said in u1)', createdAt: ago(3) });
	assert.ok(s.finishEvolution(s.beginEvolution('user:u1:3')!, [{ kind: 'preference', content: 'Always use pnpm for installs.' }], 'model'));
	await dream(s, [CHECK, LINT, PNPM]);
}, ({ project, admin }) => {
	const [stated, ...others] = admin.profile({ scope: project });
	assert.deepEqual([stated!.content, stated!.basis, stated!.version, others.map((m) => m.version)], ['Always use pnpm for installs.', 'explicit', 1, [1, 1]], 'fixture: the same number, and listed first');
	const { undone, eventIds } = admin.undoProfile(stated!.version, { scope: project, applies: stated!.applies });
	assert.deepEqual(undone.sort(), others.map((m) => m.id).sort(), 'version 1 is what it brought');
	assert.deepEqual(admin.profile().map((m) => m.id), [stated!.id], 'and not the one that joined after it');
	admin.undo(eventIds[0]!);
	const brought = admin.get(stated!.id)!.history.find((e) => e.profile?.added.includes(stated!.id))!;
	assert.equal(brought.kind, 'profile_change');
	assert.deepEqual(json(admin.undo(brought.id)).skipped, []);
	assert.deepEqual(names(admin.profile()), [CHECK.statement, LINT.statement].sort(), 'its own event takes it back, and only it');
}));

test("one member's habits are not in another's profile, in the same store and applying everywhere both", () => using(async (s) => {
	for (const [member, line] of [['member-1', 'Run the check before a PR'], ['member-2', 'Run lint before each commit']] as const) { work(s, member, 96, 7); saidOften(s, member, member, line); }
	for (let i = 0; i < 3; i++) await dream(s, [CHECK, LINT]);
}, ({ stateDir, admin }) => {
	assert.deepEqual(admin.profile().map((m) => [m.scope, m.applies]).sort(), [['member-1', 'global'], ['member-2', 'global']], 'fixture');
	for (const [scope, own] of [['member-1', [CHECK.statement]], ['member-2', [LINT.statement]], ['member-3', []], ['/some/project', []]] as const) {
		assert.deepEqual(names(admin.profile({ scope })), own, scope);
		const bound = openMemoryAdmin({ stateDir, scope });
		try { assert.deepEqual(names(bound.profile()), own, `bound to ${scope}`); } finally { bound.close(); }
	}
	admin.undoProfile(undefined, { scope: 'member-1' });
	assert.deepEqual(names(admin.profile()), [LINT.statement], "the other member's stays");
}));

test('an admin bound to one scope sees and undoes only what is filed in it', () => using(async (s, project) => {
	work(s, project, 96, 7);
	saidOften(s, project, 'c', 'Run the check before a PR');
	say(s, project, 'g0', 50, 'Install packages with yarn'); say(s, '/other', 'g1', 42, 'Install packages with yarn'); say(s, '/other', 'g2', 35, 'Install packages with yarn');
	await dream(s, [CHECK, YARN]);
}, ({ stateDir, project, admin }) => {
	const filed = admin.profile().find((m) => m.applies === 'global')!.scope;
	for (const scope of [project, '/other']) {
		const bound = openMemoryAdmin({ stateDir, scope });
		try {
			const here = admin.profile({ scope }).filter((m) => m.scope === scope);
			assert.deepEqual(bound.profile(), here); assert.ok(here.every((m) => bound.get(m.id)));
			assert.throws(() => bound.profile({ scope: '/third' }), /outside this admin/u);
			assert.throws(() => bound.undoProfile(1, { scope: '/third' }), /outside this admin/u);
			assert.throws(() => bound.exportData(), /Not available to an admin bound to one scope/u);
			if (scope !== filed) assert.throws(() => bound.undoProfile(1, { applies: 'global' }), /also changed records outside this admin/u);
		} finally { bound.close(); }
	}
	const bound = openMemoryAdmin({ stateDir, scope: project });
	try { assert.equal(bound.undoProfile(1, { applies: project }).undone.length, 1); } finally { bound.close(); }
}));

test('exportData() is what export() writes', () => using(twoVersions, ({ stateDir, admin }) => {
	// A habit as a release whose secret filter did not know this shape would have kept it.
	const secret = `ghp_${'a1B2'.repeat(9)}`, content = `Push with ${secret}`, check = idOf(admin, CHECK.statement);
	const db = openDatabase(join(stateDir, 'memory.sqlite'));
	try { db.prepare("UPDATE memories SET data=json_set(data,'$.content',?), hash=? WHERE id=?").run(content, fingerprint(content), check); } finally { db.close(); }
	assert.match(admin.profile().find((m) => m.id === check)!.content, /REDACTED/u, 'fixture: still a member');
	assert.equal(JSON.stringify([admin.profile(), admin.get(check), admin.exportData()]).includes(secret), false, 'filtered wherever it is shown');
	const data = json(admin.exportData());
	const file = admin.export();
	const written = JSON.parse(readFileSync(file.file, 'utf8')) as typeof data;
	assert.deepStrictEqual({ ...data, exportedAt: '' }, { ...written, exportedAt: '' });
	assert.deepEqual([file.memories, file.events, file.sources], [data.memories.length, data.events.length, data.sources.length]);
	assert.ok(data.memories.some((m) => m.profile) && data.events.some((e) => e.kind === 'profile_version') && data.sources.length > 3);
	assert.equal(data.sources.some((s) => 'content' in s || 'turns' in s), false, 'no text of a source');
	assert.equal(data.memories.some((m) => 'suppressedHashes' in m), false);
	assert.equal(data.format, 'pi-memory-evolution/export');
}));

test('a version filed in two scopes is taken back whole by undoProfile(), and put back event by event', () => using(async (s, project) => {
	work(s, project, 96, 7);
	for (const [name, line, scope] of [['g', 'Install packages with yarn', '/a'], ['h', 'Run lint before each commit', '/b']] as const) {
		say(s, project, `${name}0`, 50, line); say(s, scope, `${name}1`, 42, line); say(s, scope, `${name}2`, 35, line);
	}
	await dream(s, [YARN, LINT]);
}, ({ stateDir, admin }) => {
	const members = admin.profile();
	assert.deepEqual(members.map((m) => [m.scope, m.applies, m.version]).sort(), [['/a', 'global', 1], ['/b', 'global', 1]], 'fixture');
	// An admin bound to one of the two scopes can take back neither half of it.
	const bound = openMemoryAdmin({ stateDir, scope: '/a' });
	try {
		for (const version of [undefined, 1]) assert.throws(() => bound.undoProfile(version), /also changed records outside this admin/u);
	} finally { bound.close(); }
	assert.deepEqual(admin.profile(), members, 'both as they were');
	const { eventIds, undone } = json(admin.undoProfile(1, { applies: 'global' }));
	assert.equal(eventIds.length, 2); assert.deepEqual(undone.sort(), members.map((m) => m.id).sort());
	assert.deepEqual(admin.profile(), []);
	admin.undo(eventIds[0]!); assert.equal(admin.profile().length, 1, 'one event, its own records');
	admin.undo(eventIds[1]!); assert.deepEqual(names(admin.profile()), names(members));
}));

test('forget() of a member that holds in several projects takes what says the same in each, names it, and undo() brings all of it back; an admin bound to one project changes only what is filed there', () => using(async (s, project) => {
	for (const [i, scope] of [project, '/other'].entries()) {
		work(s, scope, 96, 7);
		const id = `user:o${i}:m`;
		s.capture({ id, scope, kind: 'user', content: `From now on: ${PNPM.statement}`, createdAt: ago(3 - i) });
		s.finishEvolution(s.beginEvolution(id)!, [{ kind: 'preference', content: PNPM.statement }], 'model');
	}
	// One run reads both, and the check says that they are the same.
	const complete: CompleteMemory = async (ctx, system, input, ...rest) => {
		const out = await grouping([PNPM])(ctx, system, input, ...rest), reply = JSON.parse(out.text) as { candidates?: { id: string; same: string | null }[] };
		for (const c of reply.candidates?.slice(1) ?? []) c.same ??= reply.candidates![0]!.id;
		return { ...out, text: JSON.stringify(reply) };
	};
	await runDream(s, host, AbortSignal.timeout(5000), { policy: { ...DEFAULT_DREAM_POLICY, habits: true }, manual: true, complete });
}, ({ stateDir, project, admin }) => {
	const [member] = admin.profile(), records = () => admin.list().filter((m) => m.content === PNPM.statement && !admin.profile().some((one) => one.id === m.id)).map((m) => m.scope).sort();
	assert.deepEqual([member!.applies, member!.basis, records()], ['global', 'explicit', [project, '/other'].sort()], 'fixture');
	const { eventId, stillSaid, wentAlong } = admin.forget(member!.id);
	assert.deepEqual([records(), stillSaid, wentAlong.map((m) => m.content)], [[], [], [PNPM.statement, PNPM.statement]]);
	const bound = openMemoryAdmin({ stateDir, scope: member!.scope });
	try {
		assert.throws(() => bound.undo(eventId), /also changed records outside this admin/u);
		admin.undo(eventId);
		assert.deepEqual([records(), admin.profile().map((m) => m.id)], [[project, '/other'].sort(), [member!.id]]);
		const here = bound.forget(member!.id);
		assert.deepEqual([here.wentAlong.length, records()], [1, [project, '/other'].filter((scope) => scope !== member!.scope)]);
		bound.undo(here.eventId);
		assert.equal(records().length, 2);
	} finally { bound.close(); }
}));
