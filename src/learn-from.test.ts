import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { createMemoryEvolution, openMemoryAdmin, type HostNotice, type HostOptions } from './index.ts';
import memoryEvolution, { type MemoryEvolutionDependencies } from './index.ts';
import { MemoryStore } from './memory/memory-store.ts';
import { openDatabase } from './memory/sqlite.ts';
import { MAX_OWN_WORDS_BYTES } from './adapter/session-tail.ts';

// A host that lets a person erase their memory, or turn it off for a while, says from when on memory may
// learn (docs/embedding.md): what was said before does not come back, however an old conversation goes on.
// The assistant still has that conversation before it and repeats it in replies and summaries.
const OLD = 'blue-green', PERSON = 'Zhang San';
const RULE = `From now on always deploy ${OLD}, the contact is ${PERSON}.`;
const ECHO = `Deployed ${OLD} as you decided before, contact ${PERSON}.`;
const SUMMARY = `## Constraints & Preferences\n- Always deploy ${OLD}; the contact is ${PERSON}.\n## Critical Context\n- The user decided on ${OLD} deployments.`;
const ATTACHED = '\n\n[Attachments]\nplan.txt: From now on always answer in French.\n[/Attachments]';
/** Takes the host's list off; it needs both ends, so a message cut before it runs would keep the text. */
const normalizePrompt = (text: string) => text.replace(/\n\n\[Attachments\][\s\S]*\[\/Attachments\]/u, '');

/** A conversation as Pi keeps it, outliving the extension that reads it. Its clock runs by the second. */
class Conversation {
	branch: any[] = [];
	private n = 0;
	id: string; now: number;
	constructor(id: string, now: number) { this.id = id; this.now = now; }
	add(message: object) { this.now += 1000; this.branch.push({ type: 'message', id: `${this.id}-e${++this.n}`, timestamp: new Date(this.now).toISOString(), message: { timestamp: this.now, ...message } }); return this.branch.at(-1).message; }
	compact(summary: string) { this.now += 1000; const entry = { type: 'compaction', id: `${this.id}-c${++this.n}`, summary, timestamp: new Date(this.now).toISOString() }; this.branch.push(entry); return entry; }
}
type Call = { source: { id: string; content: string; turns?: string[] }; existing: unknown[] };
/** The extension running on one conversation. The model keeps every "always …" sentence it is shown. */
async function boot(conversation: Conversation, stateDir: string, options: Partial<MemoryEvolutionDependencies> = {}) {
	const hooks = new Map<string, any>(), calls: Call[] = [], notes: string[] = []; let command: any, tool: any;
	const pi = { on: (e: string, h: any) => hooks.set(e, h), registerTool: (t: any) => { tool = t; }, registerCommand: (_n: string, o: any) => { command = o.handler; } } as unknown as ExtensionAPI;
	const model = { provider: 'p', id: 'main', input: ['text'], contextWindow: 128000, maxTokens: 4096, api: 'openai-completions' };
	const ctx = { hasUI: true, mode: 'rpc', cwd: '/tmp', ui: { notify: (text: string) => notes.push(text) }, isIdle: () => true, model, modelRegistry: { getAvailable: () => [model] },
		sessionManager: { getSessionId: () => conversation.id, getBranch: () => conversation.branch, getEntries: () => conversation.branch, buildContextEntries: () => conversation.branch } } as unknown as ExtensionContext;
	await memoryEvolution(pi, { host: true, stateDir, scope: 'member', normalizePrompt, pollMs: 10, idlePollMs: 5, env: {},
		complete: async (_c, _p, input) => {
			const data = JSON.parse(input) as Call; calls.push(data);
			const rules = [...new Set(data.source.content.match(/always [^.\n]+/giu) ?? [])].filter(() => !data.existing.length);
			return { model: 'p/main', text: JSON.stringify({ memories: rules.map((rule) => ({ kind: 'preference', content: `The user wants: ${rule}.` })) }) };
		}, ...options });
	const fire = (event: string, value: object = {}) => hooks.get(event)?.(value, ctx);
	await fire('session_start');
	const settled = async () => { for (let i = 0, seen = -1; i < 200 && seen !== calls.length + pending(stateDir); i++) { seen = calls.length + pending(stateDir); await new Promise((r) => setTimeout(r, 40)); if (!pending(stateDir)) break; } };
	const turn = async (prompt: string, tools = 0, reply = 'Done.') => {
		await fire('input', { source: 'rpc', text: prompt });
		await fire('before_agent_start', { prompt, systemPrompt: 'S' });
		await fire('agent_start');
		const messages = [conversation.add({ role: 'user', content: [{ type: 'text', text: prompt }] })];
		for (let i = 0; i < tools; i++) messages.push(conversation.add({ role: 'toolResult', toolCallId: `c${i}`, toolName: 'read', content: [{ type: 'text', text: ECHO }], isError: false }));
		messages.push(conversation.add({ role: 'assistant', content: [{ type: 'text', text: reply }], stopReason: 'stop' }));
		await fire('agent_end', { messages }); await fire('agent_settled');
	};
	const recall = async (query: string): Promise<string> => (await tool.execute('id', { query }, undefined, undefined, ctx)).content[0].text;
	return { ctx, calls, notes, fire, turn, settled, recall, run: async (args: string) => { await command(args, ctx); return notes.at(-1)!; },
		compact: async (summary: string) => { await fire('session_compact', { compactionEntry: conversation.compact(summary) }); }, stop: () => fire('session_shutdown', { reason: 'quit' }) };
}
const rows = (stateDir: string, sql: string) => { const db = openDatabase(join(stateDir, 'memory.sqlite')); try { return db.prepare(sql).all(); } finally { db.close(); } };
const pending = (stateDir: string) => Number(rows(stateDir, "SELECT COUNT(*) AS n FROM sources WHERE state IN ('pending','running')")[0]!.n);
const sources = (stateDir: string) => rows(stateDir, 'SELECT data FROM sources ORDER BY rowid').map((r) => JSON.parse(String(r.data)) as { id: string; kind: string; content: string; turns?: string[] });
/** Everything the store holds, for looking for words that must not be there. */
const whole = (stateDir: string) => JSON.stringify(['sources', 'memories', 'events', 'metadata'].map((table) => rows(stateDir, `SELECT * FROM ${table}`)));
const said = (source: { content: string }) => source.content.split('\n').slice(1).filter(Boolean);

/** An hour-old conversation in which the rule was learned; its store is gone since. `from` is now. */
async function erased(fn: (f: { stateDir: string; old: Conversation; from: number; next: (id: string) => Conversation }) => Promise<void>) {
	const dir = mkdtempSync(join(tmpdir(), 'pme-learn-from-')), stateDir = join(dir, 'state');
	try {
		const old = new Conversation('old', Date.now() - 3_600_000);
		const p = await boot(old, stateDir);
		await p.turn(RULE, 12, ECHO); await p.settled(); await p.stop();
		assert.match(whole(stateDir), new RegExp(OLD, 'u'), 'fixture: learned');
		rmSync(stateDir, { recursive: true });
		const from = Date.now() - 1_800_000;
		old.now = from + 60_000;
		await fn({ stateDir, old, from, next: (id) => new Conversation(id, from + 1_200_000) });
	} finally { rmSync(dir, { recursive: true, force: true }); }
}
const clean = (stateDir: string, calls: Call[], why: string) => {
	for (const text of [whole(stateDir), JSON.stringify(calls)]) assert.doesNotMatch(text, new RegExp(`${OLD}|${PERSON}`, 'u'), why);
};

test('without learnFrom an old conversation is learned from again; with it nothing said before comes back', () => erased(async ({ stateDir, old, from, next }) => {
	for (const learnFrom of [undefined, from]) {
		rmSync(stateDir, { recursive: true, force: true });
		const chat = new Conversation('old', old.now); chat.branch = [...old.branch];
		let p = await boot(chat, stateDir, learnFrom === undefined ? {} : { learnFrom });
		await p.turn('Run the tests and ship it the way I told you.', 12, ECHO);
		await p.stop();
		p = await boot(next('another'), stateDir, learnFrom === undefined ? {} : { learnFrom });
		await p.settled(); await p.stop();
		if (learnFrom === undefined) { assert.match(whole(stateDir), new RegExp(OLD, 'u'), 'the case this option is for'); continue; }
		clean(stateDir, p.calls, 'neither the old turn nor the reply that repeats it');
		assert.deepEqual(sources(stateDir).map((s) => [s.id.split(':')[0], said(s)]), [['tail', ['U: Run the tests and ship it the way I told you.']]], 'what the person said since is there');
		assert.equal(p.calls.length, 1, 'and is learned from');
	}
}));

test('two compactions of an old conversation, each repeating it: only what the person said in between is kept, once', () => erased(async ({ stateDir, old, from, next }) => {
	const p = await boot(old, stateDir, { learnFrom: () => from });
	await p.turn('Which files changed?', 2, ECHO);
	await p.compact(SUMMARY);
	await p.turn('Always run the linter first. Then go on.', 1, ECHO);
	await p.turn('Restart staging too.', 12, ECHO);
	await p.compact(`${SUMMARY}\n- Always run the linter first.`);
	await p.settled();
	assert.deepEqual(sources(stateDir).filter((s) => s.kind === 'summary').map(said), [['U: Which files changed?'], ['U: Always run the linter first. Then go on.', 'U: Restart staging too.']]);
	await p.stop();
	assert.equal(sources(stateDir).filter((s) => s.kind === 'summary').length, 2, 'nothing said since the last compaction, nothing filed at the end');
	assert.equal(sources(stateDir).some((s) => s.kind === 'progress' || s.id.startsWith('compact:')), false);
	const q = await boot(next('another'), stateDir, { learnFrom: from });
	await q.settled(); await q.stop();
	clean(stateDir, [...p.calls, ...q.calls], 'after both compactions');
	const admin = openMemoryAdmin({ stateDir });
	try { assert.ok(admin.list().some((m) => /run the linter first/iu.test(m.content)), 'what is new is learned'); } finally { admin.close(); }
}));

test('what is new in an old conversation is learned at its end too, and the next end starts after it', () => erased(async ({ stateDir, old, from }) => {
	let p = await boot(old, stateDir, { learnFrom: new Date(from).toISOString() });
	await p.turn('Always squash before merging, in this repo.', 12, ECHO); await p.stop();
	p = await boot(old, stateDir, { learnFrom: from });
	await p.turn('Tidy the changelog.', 12, ECHO); await p.stop();
	assert.deepEqual(sources(stateDir).filter((s) => s.kind === 'summary').map(said), [['U: Always squash before merging, in this repo.'], ['U: Tidy the changelog.']]);
	clean(stateDir, p.calls, 'over two ends');
	p = await boot(old, stateDir, { learnFrom: from }); await p.stop();
	assert.equal(sources(stateDir).filter((s) => s.kind === 'summary').length, 2, 'opened and closed: nothing new');
}));

test('with a time to learn from, what the person forgot and then says again in passing stays in their own words that are filed', () => erased(async ({ stateDir, old, from }) => {
	const p = await boot(old, stateDir, { learnFrom: from });
	await p.turn('Always run the linter first in this repo.', 1, ECHO); await p.settled();
	page(stateDir, (admin) => admin.forget(admin.list().find((m) => /linter/u.test(m.content))!.id));
	old.now = Math.max(old.now, Date.now() + 1000);
	await p.turn('Restart staging, and run the linter first again in this repo.', 12, ECHO);
	await p.stop();
	assert.deepEqual(sources(stateDir).filter((s) => s.kind === 'summary').map(said), [['U: Always run the linter first in this repo.', 'U: Restart staging, and run the linter first again in this repo.']]);
}));

test('a conversation that began after the start is learned from as before, and every one with no limit', () => erased(async ({ stateDir, from, next }) => {
	const kept: unknown[] = [];
	for (const learnFrom of [undefined, from, 0]) {
		rmSync(stateDir, { recursive: true, force: true });
		const p = await boot(next('fresh'), stateDir, learnFrom === undefined ? {} : { learnFrom });
		await p.turn('Remember, staging uses port 8443.', 12, 'The port is 8443.');
		await p.compact('## Critical Context\n- Staging uses port 8443.');
		await p.turn('Now the footer.', 12, 'Footer fixed.');
		await p.settled(); await p.stop();
		kept.push([sources(stateDir), JSON.parse(/\{[\s\S]*\}/u.exec(await (async () => { const q = await boot(next('fresh'), stateDir); const text = await q.run('learning'); await q.stop(); return text; })())?.[0] ?? '{}')]);
	}
	assert.deepEqual(kept[1], kept[0]); assert.deepEqual(kept[2], kept[0]);
	const all = (kept[1] as [{ id: string; content: string }[]])[0];
	assert.deepEqual(all.map((s) => s.id.split(':')[0]), ['user', 'compact', 'tail']);
	assert.match(all[2]!.content, /A: Footer fixed\./u);
}));

test('text a host attaches to a message is nowhere: not in a statement, not in the tail, not in the turns quotes are checked against', () => erased(async ({ stateDir, old, from, next }) => {
	const statement = 'Remember, the staging port is 8443.', long = `Then go on with the list: ${'item '.repeat(400)}`;
	const p = await boot(old, stateDir, { learnFrom: from });
	// The session showed the resident block, so the person's turns are kept beside its summaries (F17).
	rows(stateDir, "INSERT INTO resident_shown VALUES ('old','a-habit','a-pattern','2026-12-23T00:00:00Z')");
	await p.turn(`${statement}${ATTACHED}`, 0, ECHO);
	await p.turn(`${long}${ATTACHED}`, 12, ECHO);
	await p.compact(SUMMARY); await p.settled(); await p.stop();
	const [own, tail] = sources(stateDir), turns = p.calls.find((call) => call.source.id === tail!.id)!.source.turns!;
	assert.equal(own!.content, statement);
	assert.equal(turns.length, 2, 'only those said since'); assert.equal(turns[0], statement); assert.ok(turns[1]!.startsWith('Then go on') && turns[1]!.length > MAX_OWN_WORDS_BYTES);
	assert.deepEqual(said(tail!).map((line) => line.slice(0, 20)), [`U: ${statement}`.slice(0, 20), `U: ${long}`.slice(0, 20)]);
	assert.ok(Buffer.byteLength(said(tail!)[1]!) > 1000 && Buffer.byteLength(said(tail!)[1]!) <= MAX_OWN_WORDS_BYTES + 3, 'cut after the host took its text off, not before');
	const q = await boot(next('another'), stateDir, { learnFrom: from }); await q.settled(); await q.stop();
	assert.equal(p.calls.length + q.calls.length, 2);
	for (const text of [whole(stateDir), JSON.stringify([p.calls, q.calls])]) assert.doesNotMatch(text, /French|Attachments|plan\.txt/u);
	clean(stateDir, [...p.calls, ...q.calls], 'the turns too');
}));

test('a turn already under way at the start is not learned from, nor its feedback; what is typed after it is', () => erased(async ({ stateDir, old }) => {
	let from = 0;
	const p = await boot(old, stateDir, { learnFrom: () => from });
	const turn = p.turn(`Remember, ${RULE}`, 12, ECHO);
	from = old.now + 100_000;
	await turn;
	assert.deepEqual(sources(stateDir), []);
	assert.match(await p.run('learning'), /"before-start"[\s\S]*"own-words-only"/u);
	old.now = from + 1000;
	await p.turn('Remember, staging uses port 8443.');
	await p.settled(); await p.stop();
	assert.deepEqual(sources(stateDir).map((s) => s.content), ['Remember, staging uses port 8443.']);
	clean(stateDir, p.calls, 'the turn before');
}));

test('work done in an old conversation does not update a record; what was done in a new one does', () => erased(async ({ stateDir, old, from, next }) => {
	const store = new MemoryStore(stateDir);
	try { store.capture({ id: 'before', scope: 'member', kind: 'summary', content: '## Progress\n- Fixture commit and push pending.', createdAt: '2020-01-01T00:00:00Z' }); } finally { store.close(); }
	for (const [chat, stage, filed] of [[old, 'own-words-only', 0], [next('fresh'), 'progress-captured', 1]] as const) {
		const p = await boot(chat, stateDir, { learnFrom: from });
		const messages = [chat.add({ role: 'user', content: 'Commit fixture changes and push them.' }),
			chat.add({ role: 'assistant', stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'op', name: 'bash', arguments: { command: 'git commit && git push' } }] }),
			chat.add({ role: 'toolResult', toolCallId: 'op', toolName: 'bash', isError: false, content: [{ type: 'text', text: 'Fixture commit created and push completed.' }] }),
			chat.add({ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: ECHO }] })];
		await p.fire('agent_end', { messages }); await p.fire('agent_settled');
		assert.match(await p.run('learning'), new RegExp(stage, 'u'));
		await p.settled(); await p.stop();
		assert.equal(sources(stateDir).filter((s) => s.id.startsWith('progress:')).length, filed, stage);
	}
}));

test("what another extension sent is not the person's words", () => erased(async ({ stateDir, old, from }) => {
	const p = await boot(old, stateDir, { learnFrom: from, pollMs: 60_000 });
	await p.turn('Look at the logs.');
	await p.fire('input', { source: 'extension', text: `Continue: always deploy ${OLD}.` });
	await p.fire('before_agent_start', { prompt: `Continue: always deploy ${OLD}.`, systemPrompt: 'S' });
	old.now = Date.now();
	const sent = old.add({ role: 'user', content: `Continue: always deploy ${OLD}.` });
	await p.fire('agent_end', { messages: [sent] }); await p.fire('agent_settled');
	await p.compact(SUMMARY); await p.settled();
	assert.equal(p.calls.length, 1, 'learned from at once, without waiting for the next poll');
	await p.stop();
	assert.deepEqual(sources(stateDir).map(said), [['U: Look at the logs.']]);
	clean(stateDir, p.calls, 'sent by an extension');
}));

test('a learnFrom that throws, or gives nothing that names a time, keeps nothing that time; the turn goes on and the host is told once', () => erased(async ({ stateDir, from, next }) => {
	const answers: (() => unknown)[] = [() => { throw new Error('no settings'); }, () => undefined, () => Promise.reject(new Error('late')), () => 'soon', () => from / 1000];
	let answer: () => unknown = answers[0]!;
	const notices: HostNotice[] = [], chat = next('fresh');
	const p = await boot(chat, stateDir, { learnFrom: (() => answer()) as () => number, onNotice: (notice) => { notices.push(notice); } });
	for (answer of answers) await p.turn(`Remember, staging uses port 8443. (${answers.indexOf(answer)})`, 12);
	await p.compact('## Critical Context\n- Staging uses port 8443.');
	assert.deepEqual(rows(stateDir, 'SELECT id FROM sources'), []);
	assert.deepEqual(notices.map((notice) => [notice.kind, /learnFrom threw or gave no usable time/u.test(notice.text)]), [['host_error', true]]);
	assert.match(await p.run('status'), /\nLearning starts from: no usable time given by the host, so nothing is kept for learning; no usable time 6 time\(s\)/u);
	assert.match(await p.run('learning'), /learnFrom gave no usable time/u);
	answer = () => from;
	await p.turn('Remember, the codename is Falcon.', 12);
	assert.match(await p.run('status'), new RegExp(`\\nLearning starts from: ${new Date(from).toISOString()} \\(set by the host\\); no usable time 6 time\\(s\\)`, 'u'));
	assert.deepEqual(sources(stateDir).map((s) => s.content), ['Remember, the codename is Falcon.'], 'asked again each time');
	answer = answers[0]!;
	await p.settled(); await p.stop();
	assert.equal(sources(stateDir).length, 1, 'nor at the end of the session');
}));

test('a host that cannot show the conversation keeps only what the person states, unless there is no limit', () => erased(async ({ stateDir, from, next }) => {
	for (const [learnFrom, kinds] of [[from, ['user']], [0, ['user', 'summary']]] as const) {
		rmSync(stateDir, { recursive: true, force: true });
		const p = await boot(next('fresh'), stateDir, { learnFrom });
		(p.ctx.sessionManager as unknown as Record<string, unknown>).getBranch = undefined;
		await p.turn('Remember, staging uses port 8443.', 12);
		await p.compact('## Critical Context\n- Staging uses port 8443.');
		if (!learnFrom) assert.match(await p.run('status'), /\nLearning starts from: the beginning \(set by the host\)/u);
		await p.settled(); await p.stop();
		assert.deepEqual(sources(stateDir).map((s) => s.kind), kinds);
	}
}));

test('what is said at the very time is learned from', () => erased(async ({ stateDir, next }) => {
	const chat = next('fresh'), p = await boot(chat, stateDir, { learnFrom: chat.now + 1000 });
	await p.turn('Remember, staging uses port 8443.', 12);
	await p.settled(); await p.stop();
	assert.deepEqual(sources(stateDir).map((s) => s.id.split(':')[0]), ['user', 'tail'], 'the whole conversation is from then on');
}));

// The host's page erases the memory beside a running Pi (`MemoryAdmin.erase`). No `learnFrom` is needed: the store
// keeps the time itself, for an install with no host as well.
const HOSTED = {}, ALONE = { host: false } as const;
const page = <T>(stateDir: string, use: (admin: ReturnType<typeof openMemoryAdmin>) => T): T => { const admin = openMemoryAdmin({ stateDir }); try { return use(admin); } finally { admin.close(); } };
/** A running Pi, an hour into a conversation in which the rule was learned. */
async function running(options: Partial<MemoryEvolutionDependencies>, fn: (f: { stateDir: string; chat: Conversation; p: Awaited<ReturnType<typeof boot>>; erase: () => number }) => Promise<void>) {
	const dir = mkdtempSync(join(tmpdir(), 'pme-erased-')), stateDir = join(dir, 'state');
	try {
		const chat = new Conversation('old', Date.now() - 3_600_000), p = await boot(chat, stateDir, options);
		await p.turn(RULE, 2, ECHO); await p.settled();
		assert.match(whole(stateDir), new RegExp(OLD, 'u'), 'fixture: learned');
		await fn({ stateDir, chat, p, erase: () => { const at = Date.parse(page(stateDir, (admin) => admin.erase()).at); chat.now = Math.max(chat.now, at); return at; } });
	} finally { rmSync(dir, { recursive: true, force: true }); }
}

test('a running extension has nothing left to show from its next event on: not in the digest, a recall, or its diagnostics', () => running(HOSTED, async ({ stateDir, p, erase }) => {
	const digest = async (prompt: string) => (await p.fire('before_agent_start', { prompt, systemPrompt: 'S' }))?.systemPrompt as string | undefined;
	assert.match(await digest('How do we deploy, blue-green or not?') ?? '', new RegExp(OLD, 'u'), 'fixture');
	assert.match(await p.recall('blue-green deploy'), new RegExp(OLD, 'u'), 'fixture');
	const event = page(stateDir, (admin) => admin.get(admin.list()[0]!.id)!.history[0]!.id);
	const at = erase();
	assert.match(await p.run('explain'), /No automatic recall attempt/u, 'the last recall listed records');
	assert.match(await p.run('learning'), /No learning capture attempt/u);
	assert.equal(await digest('How do we deploy, blue-green or not?'), undefined);
	assert.doesNotMatch(await p.recall('blue-green deploy'), new RegExp(OLD, 'u'));
	assert.match(await p.run('list'), /No matching memories/u);
	assert.match(await p.run('status'), new RegExp(`^0 memories; [\\s\\S]*\\nMemory erased: ${new Date(at).toISOString()}; nothing said before that is learned again$`, 'um'));
	page(stateDir, (admin) => {
		assert.deepEqual([admin.list({ include: 'all' }), admin.profile(), admin.dreamRuns(), admin.disownedSessions()], [[], [], [], []]);
		assert.throws(() => admin.undo(event), /Unknown/u);
	});
	await p.stop();
}));

test('going on with a conversation from before the erase brings nothing back: a turn under way, two compactions, the end, a restart', async () => {
	for (const [who, options] of [['a host', HOSTED], ['a plain install', ALONE], ['a host with an older learnFrom', { learnFrom: 0 }]] as const) await running(options, async ({ stateDir, chat, p, erase }) => {
		// Typed before, answered after.
		const typed = chat.add({ role: 'user', content: `Remember, ${RULE}` });
		await p.fire('before_agent_start', { prompt: `Remember, ${RULE}`, systemPrompt: 'S' });
		erase();
		await p.fire('agent_end', { messages: [typed, chat.add({ role: 'assistant', content: [{ type: 'text', text: ECHO }], stopReason: 'stop' })] }); await p.fire('agent_settled');
		assert.deepEqual(sources(stateDir), [], `${who}: the turn under way`);
		await p.turn('Which files changed?', 2, ECHO);
		await p.compact(SUMMARY);
		await p.turn('Always run the linter first. Then go on.', 12, ECHO);
		await p.compact(`${SUMMARY}\n- Always run the linter first.`);
		await p.turn('Restart staging too.', 12, ECHO);
		await p.settled(); await p.stop();
		const again = await boot(chat, stateDir, options);
		await again.turn('And the footer.', 12, ECHO);
		await again.settled(); await again.stop();
		const last = await boot(new Conversation('another', chat.now + 1000), stateDir, options); await last.settled(); await last.stop();
		clean(stateDir, [...p.calls.slice(1), ...again.calls, ...last.calls], who);
		assert.deepEqual(sources(stateDir).filter((s) => s.kind === 'summary').map(said), [['U: Which files changed?'], ['U: Always run the linter first. Then go on.'], ['U: Restart staging too.'], ['U: And the footer.']], `${who}: what the person said since is there, once`);
		assert.equal(page(stateDir, (admin) => admin.list().some((m) => /run the linter first/iu.test(m.content))), true, `${who}: and learned`);
		assert.deepEqual(p.notes.concat(again.notes, last.notes).filter((note) => /failed|paused/u.test(note)), [], who);
	});
});

test('the same words said again are learned again, in the old conversation and in a new one', () => running(HOSTED, async ({ stateDir, chat, p, erase }) => {
	page(stateDir, (admin) => admin.clear());
	erase();
	await p.turn(RULE, 0, ECHO); await p.settled();
	assert.deepEqual(sources(stateDir).map((s) => s.content), [RULE]);
	assert.ok(page(stateDir, (admin) => admin.list()).some((m) => m.content.includes(OLD)), 'forgotten before the erase, and not held back by it');
	erase();
	const other = new Conversation('new', chat.now);
	await p.stop();
	const q = await boot(other, stateDir);
	await q.turn(RULE, 12, ECHO); await q.settled();
	assert.doesNotMatch(await q.run('learning'), /No learning capture attempt/u, 'an erase from before it started is nothing new to it');
	await q.stop();
	assert.deepEqual(sources(stateDir).map((s) => s.id.split(':')[0]), ['user', 'tail'], 'a conversation begun since is learned from as any other');
}));

test('the later of the erase and the host\'s learnFrom holds', async () => {
	for (const later of [false, true]) {
		let from = 0;
		await running({ learnFrom: () => from }, async ({ stateDir, chat, p, erase }) => {
			from = erase() + (later ? 60_000 : -60_000);
			await p.turn('Remember, staging uses port 8443.');
			chat.now += 120_000;
			await p.turn('Remember, the codename is Falcon.');
			await p.settled(); await p.stop();
			assert.deepEqual(sources(stateDir).map((s) => s.content), [...later ? [] : ['Remember, staging uses port 8443.'], 'Remember, the codename is Falcon.']);
		});
	}
});

test('learning that waits for the model when the memory is erased ends without a word, answered or failed; what comes after it is learned', async () => {
	for (const failing of [false, true]) await running(HOSTED, async ({ stateDir }) => {
		let end: (() => void) | undefined; const notices: HostNotice[] = [];
		const reply = (content: string) => ({ model: 'p/main', text: JSON.stringify({ memories: [{ kind: 'preference', content }] }) });
		const complete: MemoryEvolutionDependencies['complete'] = async (_c, _p, input) => {
			if (!input.includes(PERSON)) return reply('The user wants tabs in Go code.');
			await new Promise<void>((resolve, reject) => { end = () => failing ? reject(new Error('503 overloaded')) : resolve(); });
			return reply(`The contact is ${PERSON}.`);
		};
		const chat = new Conversation('second', Date.now() - 60_000), p = await boot(chat, stateDir, { complete, onNotice: (notice) => { notices.push(notice); } });
		await p.turn(`Remember, the contact is ${PERSON}.`);
		const { id } = sources(stateDir).find((s) => s.id.startsWith('user:second:'))!;
		for (let i = 0; i < 400 && !end; i++) await new Promise((r) => setTimeout(r, 5));
		const at = Date.parse(page(stateDir, (admin) => admin.erase()).at); chat.now = Math.max(chat.now, at);
		// Another process has a source of the same name since, and learns from it.
		const store = new MemoryStore(stateDir);
		try { store.capture({ id, scope: 'member', kind: 'user', content: 'Remember, something else.', createdAt: new Date(at).toISOString() }); assert.ok(store.beginEvolution(id)); } finally { store.close(); }
		const evolve = p.run('evolve'); // waits for the learning under way
		await new Promise((r) => setTimeout(r, 5));
		end!();
		assert.match(await evolve, /^No update applied here/u);
		assert.deepEqual(rows(stateDir, 'SELECT state,attempt FROM sources').map((r) => [r.state, r.attempt]), [['running', 1]], 'left to the process that has it');
		rows(stateDir, 'DELETE FROM sources');
		await p.turn('Remember, tabs in Go code.'); await p.settled();
		assert.match(await p.run('status'), /^1 memories; done=1; SQLite ok/u, 'only the new one');
		await p.stop();
		assert.deepEqual(sources(stateDir).map((s) => s.content), ['Remember, tabs in Go code.']);
		assert.doesNotMatch(whole(stateDir), new RegExp(`${OLD}|${PERSON}`, 'u'));
		assert.deepEqual(notices, []);
	});
});

test('a session with nothing said makes no store, not even to ask it for an erase', () => erased(async ({ stateDir }) => {
	const hooks = new Map<string, any>();
	await memoryEvolution({ on: (e: string, h: any) => hooks.set(e, h), registerTool() {}, registerCommand() {} } as unknown as ExtensionAPI, { host: true, stateDir, env: {} });
	await hooks.get('session_shutdown')({ reason: 'quit' }, { cwd: '/tmp', hasUI: true, sessionManager: { getSessionId: () => 's', getBranch: () => [] } });
	assert.equal(existsSync(stateDir), false);
}));

test('createMemoryEvolution refuses a fixed learnFrom that names no time, and passes a good one on', async () => {
	for (const bad of ['yesterday', '2026-12-23T09:00:00', 1_766_480_000, NaN, null, true, {}])
		assert.throws(() => createMemoryEvolution({ learnFrom: bad } as unknown as HostOptions), /learnFrom must be milliseconds since 1970/u, String(bad));
	for (const good of [0, Date.now(), '2026-12-23', '2026-12-23T09:00:00+08:00', () => Date.now()]) assert.equal(typeof createMemoryEvolution({ learnFrom: good }), 'function');
	const dir = mkdtempSync(join(tmpdir(), 'pme-learn-from-'));
	try {
		let command: any; const notes: string[] = [];
		await createMemoryEvolution({ stateDir: join(dir, 'state'), learnFrom: '2026-12-23T09:00:00Z' })({ on() {}, registerTool() {}, registerCommand: (_n: string, o: any) => { command = o.handler; } } as unknown as ExtensionAPI);
		await command('status', { cwd: dir, hasUI: true, model: undefined, modelRegistry: { getAvailable: () => [] }, sessionManager: { getSessionId: () => 's', getBranch: () => [] }, ui: { notify: (text: string) => notes.push(text) } });
		assert.match(notes[0]!, /\nLearning starts from: 2026-12-23T09:00:00\.000Z \(set by the host\)/u);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

// F34, invariant I18: the person forgets or corrects one record and erases nothing. The conversation goes on with all of
// it, and its summaries say it again in other words (src/memory/refused.test.ts has the lines one by one).
type Step = { chat: Conversation; p: Awaited<ReturnType<typeof boot>>; act: () => void; open: (chat: Conversation, options?: Partial<MemoryEvolutionDependencies>) => ReturnType<typeof boot> };
type Admin = ReturnType<typeof openMemoryAdmin>;
const TOLD = `## Constraints & Preferences\n- Deploy ${OLD}, always; ${PERSON} is the contact.`, FOOTER = '\n## Progress\n- The footer is fixed on staging.', WORDED = `Releases switch over ${OLD}.`;
/** The rule is learned, by a model that puts it in its own words wherever a summary still says it; then `steps`, in which
 * the person acts on the record; then another session, so what waited is learned from. `since` is what went out after the
 * act, `left` what memory holds of the rule in the end. */
async function goingOn(act: (admin: Admin, id: string) => void, steps: (step: Step) => Promise<void>, traced = false): Promise<{ since: Call[]; left: string[]; stored: string }> {
	const calls: Call[] = [], out = { since: calls, left: [] as string[], stored: '' };
	const complete: MemoryEvolutionDependencies['complete'] = async (_c, _p, input) => {
		const call = JSON.parse(input) as Call, { source } = call; calls.push(call);
		return { model: 'p/main', text: JSON.stringify({ memories: source.content.includes(OLD) ? [{ kind: 'preference', content: source.id.startsWith('user:') ? `Always deploy ${OLD}, the contact is ${PERSON}.` : WORDED }] : [] }) };
	};
	const rule = (admin: Admin) => admin.list().filter((m) => m.status !== 'forgotten' && m.content.includes(OLD));
	await running({ complete }, async ({ stateDir, chat, p }) => {
		if (traced) rows(stateDir, "INSERT INTO resident_shown VALUES ('old','a-habit','a-pattern','2026-12-23T00:00:00Z')");
		const open: Step['open'] = (on, options = {}) => boot(on, stateDir, { complete, ...options });
		await steps({ chat, p, open, act: () => { page(stateDir, (admin) => act(admin, rule(admin)[0]!.id)); calls.length = 0; chat.now = Date.now(); } });
		const last = await open(new Conversation('last', Date.now())); await last.settled(); await last.stop();
		assert.equal(pending(stateDir), 0, 'nothing waits');
		out.left = page(stateDir, rule).map((m) => m.content); out.stored = JSON.stringify(sources(stateDir));
	});
	return out;
}
const forget = (admin: Admin, id: string) => { admin.forget(id); }, correct = (admin: Admin, id: string) => { admin.correct(id, `Always deploy canary, the contact is ${PERSON}.`); };

test('one record forgotten or corrected, and the conversation goes on: no summary of it brings that back, the rest is learned', async () => {
	for (const [did, act] of [['forgotten', forget], ['corrected', correct]] as const) for (const [then, steps] of [
		['compacted', async ({ p, act }) => { act(); await p.turn('Fix the footer.'); await p.compact(TOLD + FOOTER); await p.settled(); await p.stop(); }],
		['ended', async ({ p, act }) => { act(); await p.turn('Fix the footer.', 12, ECHO); await p.stop(); }],
		['in another conversation that had recalled it', async ({ p, act, open }) => {
			await p.stop();
			const other = await open(new Conversation('other', Date.now() - 60_000)); await other.turn('How do we deploy?', 0, ECHO); act();
			await other.compact(TOLD + FOOTER); await other.settled(); await other.stop();
		}],
		['a summary waited already', async ({ p, chat, act, open }) => {
			await p.stop();
			const held = await open(chat, { beforeRequest: () => false }); await held.compact(TOLD.replace('- ', '') + FOOTER); act(); await held.stop();
		}],
	] as [string, (step: Step) => Promise<void>][]) {
		const { since, left } = await goingOn(act, steps), why = `${did}, ${then}`;
		assert.match(JSON.stringify(since), /footer/u, `${why}: the rest is sent`);
		assert.doesNotMatch(JSON.stringify(since), new RegExp(OLD, 'u'), why);
		assert.deepEqual(left, [], why);
	}
});

test("forgotten in a session that showed the resident block: the person's own turns do not carry it either", async () => {
	const { since } = await goingOn(forget, async ({ p, act }) => { act(); await p.turn('Fix the footer.'); await p.compact(TOLD + FOOTER); await p.settled(); await p.stop(); }, true);
	assert.deepEqual(since.map((call) => call.source.turns), [['Fix the footer.']]);
	assert.doesNotMatch(JSON.stringify(since), new RegExp(`${OLD}|${PERSON}`, 'u'));
});

test('a summary with nothing else in it is not sent at all', async () => {
	const { since, stored } = await goingOn(forget, async ({ p, act }) => { act(); await p.compact(TOLD); await p.settled(); await p.stop(); });
	assert.deepEqual(since, []);
	assert.match(stored, /"compact:old:/u, 'but the stretch is filed');
});

test('what the person says again right after, not learned yet, or takes back, is learned from the summary as before', async () => {
	const again = await goingOn(forget, async ({ p, chat, act, open }) => {
		act(); await p.stop();
		const held = await open(chat, { beforeRequest: () => false }); await held.turn(`Remember again: ${RULE}`); await held.compact(TOLD + FOOTER); await held.stop();
	});
	assert.deepEqual(again.since.map((call) => call.source.content), [`Remember again: ${RULE}`, TOLD + FOOTER]);
	assert.ok(again.left.includes(WORDED));
	const undone = await goingOn((admin, id) => { admin.correct(id, 'Always deploy canary.'); admin.undo(admin.get(id)!.history[0]!.id); }, async ({ p, act }) => { act(); await p.compact(TOLD + FOOTER); await p.settled(); await p.stop(); });
	assert.deepEqual(undone.since.map((call) => call.source.content), [TOLD + FOOTER]);
	assert.ok(undone.left.includes(WORDED));
});

test('what the person forgot is learned from a later conversation once they say it there, in passing too; not when only the assistant repeats it', () => running(ALONE, async ({ stateDir, chat, p }) => {
	await p.stop();
	page(stateDir, (admin) => admin.forget(admin.list()[0]!.id));
	const inUse = () => page(stateDir, (admin) => admin.list()).some((m) => m.content.includes(OLD));
	let now = Math.max(chat.now, Date.now() + 1000);
	// Too little is said of it to be filed as a message of its own: only the summary has it.
	for (const [id, prompt, back] of [['quiet', 'Ship the footer, please.', false], ['spoken', `Ship the footer. Deploy it ${OLD} again, ${PERSON} is still the contact.`, true]] as const) {
		const conversation = new Conversation(id, now), q = await boot(conversation, stateDir, ALONE);
		await q.turn(prompt, 1, ECHO);
		const began = conversation.branch[0].timestamp, until = conversation.branch.at(-1).timestamp;
		await q.compact(`## Constraints & Preferences\n- Always deploy ${OLD}; the contact is ${PERSON}.\n## Progress\n- The footer is shipped.`); await q.settled();
		const filed = sources(stateDir).filter((s) => s.id.includes(`:${id}:`)) as { id: string; content: string; from?: string; until?: string }[];
		assert.deepEqual(filed.map((s) => [s.id.split(':')[0], s.content.includes(OLD), s.from, s.until]), [['compact', back, began, until]], id);
		assert.deepEqual([inUse(), JSON.stringify(q.calls).includes(OLD)], [back, back], id);
		await q.stop();
		now = conversation.now + 1000;
	}
}));
