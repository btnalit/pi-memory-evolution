import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import memoryEvolution from './index.ts';
import { MemoryStore } from './memory/memory-store.ts';
import { openDatabase } from './memory/sqlite.ts';
import { MAX_PROGRAM_MESSAGES, messageKey, parseProgramMessages, withProgramMessage, type ProgramMessages } from './memory/program-messages.ts';

// K13: whether a person typed a message depends on who sent it, never on whether Pi was started again since, or
// on the session it is read in. Pi writes to a session what was said and not by whom.
const RULE = 'Always use npm to install packages in the Atlas repository.';
const BRIEF = `Fix the footer of the Atlas site. ${RULE}`;
const SUMMARY = `## Constraints & Preferences\n- ${RULE}\n## Progress\n- The footer is fixed.`;
/** Under its real path, as the product files it: on macOS `/tmp` is a link. */
const PROJECT = realpathSync('/tmp');
const TERMINAL = { mode: 'tui', hasUI: true, tty: { stdin: true, stdout: true } }, SCRIPT = { mode: 'print', hasUI: false, tty: { stdin: false, stdout: false } };

/** A conversation as Pi keeps it in a session file; the processes that read it come and go. */
class Conversation {
	readonly branch: any[]; readonly id: string; readonly saved: boolean;
	constructor(id: string, branch: any[] = [], saved = true) { this.id = id; this.branch = branch; this.saved = saved; }
	add(entry: object) { this.branch.push({ id: `${this.id}-${this.branch.length}`, timestamp: new Date().toISOString(), ...entry }); return this.branch.at(-1); }
	/** What `/clone` and a fork make: another session with the same entries. */
	clone(id: string) { return new Conversation(id, [...this.branch]); }
}
const tick = () => new Promise((r) => setTimeout(r, 2));
/** One Pi process with the extension on this conversation. The model returns what a summary states as a preference. */
async function pi(conversation: Conversation, stateDir: string, setup: typeof TERMINAL = TERMINAL) {
	delete (globalThis as Record<symbol, unknown>)[Symbol.for('pi-memory-evolution.person')];
	const hooks = new Map<string, any>();
	const model = { provider: 'p', id: 'main', input: ['text'], contextWindow: 128000, maxTokens: 4096, api: 'openai-completions' };
	const ctx = { cwd: PROJECT, hasUI: setup.hasUI, mode: setup.mode, ui: { notify() {} }, isIdle: () => true, model, modelRegistry: { getAvailable: () => [model] },
		sessionManager: { getSessionId: () => conversation.id, getSessionFile: () => conversation.saved ? `/sessions/${conversation.id}.jsonl` : undefined, getBranch: () => conversation.branch } } as unknown as ExtensionContext;
	await memoryEvolution({ on: (e: string, h: any) => hooks.set(e, h), registerTool() {}, registerCommand() {} } as unknown as ExtensionAPI, { stateDir, env: {}, tty: setup.tty, pollMs: 10, idlePollMs: 5,
		complete: async (_c, _p, input) => ({ model: 'p/main', text: JSON.stringify({ memories: (JSON.parse(input).source.content.match(/- Always [^\n]+/gu) ?? []).map((line: string) => ({ kind: 'preference', content: line.slice(2) })) }) }) });
	const fire = async (event: string, value: object = {}) => hooks.get(event)?.(value, ctx);
	await fire('session_start');
	/** Up to the message's place in the session; `content` when Pi made it other than it was sent. */
	const message = async (text: string, source: string, content: unknown = [{ type: 'text', text }]) => {
		await tick();
		await fire('input', { type: 'input', text, source, images: Array.isArray(content) && content.length > 1 ? content.slice(1) : undefined });
		await fire('before_agent_start', { prompt: text, systemPrompt: 'S' }); await fire('agent_start');
		const made = { role: 'user', content, timestamp: Date.now() };
		await fire('message_end', { type: 'message_end', message: made });
		conversation.add({ type: 'message', message: made });
		return made;
	};
	const reply = { role: 'assistant', content: [{ type: 'text', text: 'Done.' }], stopReason: 'stop', timestamp: 0 };
	return { fire, message,
		say: async (text: string, source: 'extension' | 'interactive', content?: unknown) => {
			const made = await message(text, source, content), answer = { ...reply, timestamp: Date.now() };
			conversation.add({ type: 'message', message: answer });
			await fire('agent_end', { messages: [made, answer] }); await fire('agent_settled');
		},
		compact: async (summary = SUMMARY) => {
			await tick();
			await fire('session_compact', { compactionEntry: conversation.add({ type: 'compaction', summary }) });
			for (let i = 0; i < 200 && rows(stateDir, "SELECT 1 FROM sources WHERE state IN ('pending','running')").length; i++) await new Promise((r) => setTimeout(r, 10));
		},
		quit: () => fire('session_shutdown', { reason: 'quit' }) };
}
const rows = (stateDir: string, sql: string) => { const db = openDatabase(join(stateDir, 'memory.sqlite')); try { return db.prepare(sql).all(); } finally { db.close(); } };
const filed = (stateDir: string) => rows(stateDir, 'SELECT data FROM sources ORDER BY rowid').map((r) => JSON.parse(String(r.data)) as { id: string; kind: string; content: string; automated?: true });
const marked = (stateDir: string, session: string) => filed(stateDir).filter((s) => s.id.startsWith(`compact:${session}:`)).map((s) => s.automated === true);
const open = <T>(stateDir: string, fn: (s: MemoryStore) => T): T => { const s = new MemoryStore(stateDir); try { return fn(s); } finally { s.close(); } };
const inUse = (stateDir: string) => open(stateDir, (s) => s.readMemories().filter((m) => m.content.includes('npm') && !['forgotten', 'superseded', 'retired'].includes(m.status)).length);
function using(fn: (stateDir: string) => Promise<void>) {
	return async () => {
		const dir = mkdtempSync(join(tmpdir(), 'pme-program-')), stateDir = join(dir, 'state');
		try { await fn(stateDir); } finally { rmSync(dir, { recursive: true, force: true }); }
	};
}
/** The person laid the rule down once, and forgot it: now only they can bring it back. */
async function forgotten(stateDir: string) {
	open(stateDir, (s) => {
		s.capture({ id: 'user:before:1:x', scope: PROJECT, kind: 'user', content: RULE, createdAt: new Date(Date.now() - 60_000).toISOString() });
		s.finishEvolution(s.beginEvolution('user:before:1:x')!, [{ kind: 'preference', content: RULE }], 'p/main');
		s.act(s.readMemories()[0]!.id, 'forget');
	});
	assert.equal(inUse(stateDir), 0, 'fixture');
	await tick();
}

test('what an extension says of a thing the person forgot does not bring it back, in the same process, the next one, or a clone; the person saying it does', using(async (stateDir) => {
	const E = 'extension', P = 'interactive';
	const cases: [why: string, before: [string, string][], after: [string, string][], back: boolean, clone?: boolean][] = [
		['the same process', [], [[BRIEF, E]], false],
		['started again', [[BRIEF, E]], [], false],
		['started again, and the person goes on', [[BRIEF, E]], [['Ship it.', P]], false],
		['a clone', [[BRIEF, E]], [], false, true],
		['the person says it', [[BRIEF, P]], [], true],
		['the person says it, in a clone', [[BRIEF, P]], [], true, true],
		['the person says it after the extension did', [[BRIEF, E]], [[BRIEF, P]], true],
		['the person says it before the extension does', [[BRIEF, P], [BRIEF, E]], [], true],
	];
	for (const [why, before, after, back, clone] of cases) {
		rmSync(stateDir, { recursive: true, force: true });
		await forgotten(stateDir);
		let chat = new Conversation('chat');
		if (before.length) { const first = await pi(chat, stateDir); for (const [text, source] of before) await first.say(text, source as 'extension'); await first.quit(); }
		if (clone) chat = chat.clone('copy');
		const now = await pi(chat, stateDir);
		for (const [text, source] of after) await now.say(text, source as 'extension');
		await now.compact(); await now.quit();
		assert.equal(inUse(stateDir), back ? 1 : 0, why);
	}
}));

test('a process that dies in the middle of a turn has kept who sent the message', using(async (stateDir) => {
	await forgotten(stateDir);
	const chat = new Conversation('chat');
	await (await pi(chat, stateDir)).message(BRIEF, 'extension'); // no reply, no agent_end, no session_shutdown
	const next = await pi(chat, stateDir);
	await next.compact(); await next.quit();
	assert.deepEqual([inUse(stateDir), marked(stateDir, 'chat')], [0, [true]]);
}));

test('a session nobody typed in stays one when Pi is started again; one somebody typed in does not become one', using(async (stateDir) => {
	const E = 'extension', P = 'interactive', F = 'Fix the footer.';
	for (const [id, before, after, automated] of [
		['sent', [E, E], [], true], ['sent-on', [E], [E], true], ['typed', [E, P, E], [], false], ['typed-on', [E], [P], false],
		['typed-then-sent', [P], [E], false], ['empty', [], [], false],
	] as const) {
		const chat = new Conversation(id);
		const first = await pi(chat, stateDir); for (const source of before) await first.say(F, source); await first.quit();
		const copy = chat.clone(`${id}-copy`);
		for (const c of [chat, copy]) {
			const next = await pi(c, stateDir); for (const source of after) await next.say(F, source);
			await next.compact(); await next.quit();
			assert.deepEqual(marked(stateDir, c.id), [automated], c.id);
		}
	}
}));

test('more messages than are kept: the older ones tell nothing, so the session is still nobody\'s; typed in since, it is the person\'s', using(async (stateDir) => {
	const chat = new Conversation('long'), from = Date.now() - 2_000_000, n = MAX_PROGRAM_MESSAGES + 500;
	let known: ProgramMessages = { since: from - 1, sent: new Map() };
	for (let i = 0; i < n; i++) {
		const text = `Step ${i}: go on.`, at = from + i * 1000;
		chat.add({ type: 'message', message: { role: 'user', content: text, timestamp: at } });
		if (i < 3 || i >= n - 3) known = withProgramMessage(known, messageKey(text, at), at); // the ends one by one, the rest at once
		else if (i === 3) known = { since: known.since, sent: new Map([...known.sent, ...Array.from({ length: n - 6 }, (_, j) => [messageKey(`Step ${j + 3}: go on.`, from + (j + 3) * 1000), from + (j + 3) * 1000] as const)]) };
	}
	assert.deepEqual([known.sent.size, known.since, [...known.sent.values()][0]], [MAX_PROGRAM_MESSAGES, from + 499_001, from + 500_000]);
	const twins = withProgramMessage(withProgramMessage(known, 'x', from + 500_000), 'y', from + 9_000_000);
	assert.deepEqual([twins.sent.size, twins.since], [MAX_PROGRAM_MESSAGES, from + 500_001], 'one dropped of two of the same moment: nothing is known of that moment');
	open(stateDir, (s) => (s as any).saveProgramMessages(known));
	let next = await pi(chat, stateDir);
	await next.compact(); await next.quit();
	assert.deepEqual(marked(stateDir, 'long'), [true]);
	next = await pi(chat, stateDir);
	await next.say('Thank you.', 'interactive'); await next.quit();
	next = await pi(chat, stateDir);
	await next.compact(); await next.quit();
	assert.deepEqual(marked(stateDir, 'long'), [true, false]);
}));

test('messages from before this was kept are as they were: whose they are is not known', using(async (stateDir) => {
	await forgotten(stateDir);
	const chat = new Conversation('old');
	chat.add({ type: 'message', message: { role: 'user', content: BRIEF, timestamp: Date.now() } });
	await tick();
	const db = openDatabase(join(stateDir, 'memory.sqlite'));
	try { db.prepare("DELETE FROM metadata WHERE key='program_messages'").run(); } finally { db.close(); }
	let next = await pi(chat, stateDir);
	await next.compact(); await next.quit();
	assert.deepEqual([marked(stateDir, 'old'), inUse(stateDir)], [[false], 1], 'taken for the person\'s, as by the release before');
	next = await pi(chat, stateDir);
	await next.say('Go on.', 'extension'); await next.compact(); await next.quit();
	assert.deepEqual(marked(stateDir, 'old'), [false, true], 'and where only extensions spoke since, nobody typed');
}));

test('a program\'s run that is saved and opened by the person later: its prompts stay a program\'s', using(async (stateDir) => {
	await forgotten(stateDir);
	const chat = new Conversation('script');
	const run = await pi(chat, stateDir, SCRIPT); await run.say(BRIEF, 'interactive'); await run.quit();
	let next = await pi(chat, stateDir);
	await next.compact(); await next.quit();
	assert.deepEqual([marked(stateDir, 'script'), inUse(stateDir)], [[true], 0], 'only looked at');
	next = await pi(chat, stateDir);
	await next.say('Ship it.', 'interactive'); await next.compact(); await next.quit();
	assert.deepEqual([marked(stateDir, 'script'), inUse(stateDir)], [[true, false], 0], 'the person went on in it');
	const kept = open(stateDir, (s) => s.programMessages().sent.size);
	const once = await pi(new Conversation('unsaved', [], false), stateDir, SCRIPT); await once.say(BRIEF, 'interactive'); await once.quit();
	assert.equal(open(stateDir, (s) => s.programMessages().sent.size), kept, 'nobody can open one that is not saved');
}));

test('with images: the note Pi puts below the text does not make a message the person\'s, nor does a message of images alone', using(async (stateDir) => {
	await forgotten(stateDir);
	const image = { type: 'image', data: 'AA==', mimeType: 'image/png' }, note = '[Image: original 4000x3000, displayed at 2000x1500. Multiply coordinates by 2.00 to map to original image.]';
	const chat = new Conversation('pictures'), first = await pi(chat, stateDir);
	await first.say(BRIEF, 'extension', [{ type: 'text', text: `${BRIEF}\n\n${note}` }, image]);
	await first.say('', 'extension', [{ type: 'text', text: '' }, image]);
	await first.say('', 'extension', [{ type: 'text', text: `\n\n${note}` }, image]);
	await first.quit();
	let next = await pi(chat, stateDir);
	await next.compact(); await next.quit();
	assert.deepEqual([marked(stateDir, 'pictures'), inUse(stateDir)], [[true], 0]);
	next = await pi(chat, stateDir);
	await next.say('', 'interactive', [{ type: 'text', text: '' }, image]); await next.quit();
	next = await pi(chat, stateDir);
	await next.compact(); await next.quit();
	assert.deepEqual(marked(stateDir, 'pictures'), [true, false], 'an image the person put there is theirs');
}));

test('the same words, typed by the person and then waiting to be sent by an extension: each message keeps its own sender', using(async (stateDir) => {
	await forgotten(stateDir);
	const chat = new Conversation('chat'), now = await pi(chat, stateDir);
	await now.say(BRIEF, 'interactive'); await tick();
	await now.fire('input', { type: 'input', text: BRIEF, source: 'extension', streamingBehavior: 'followUp' });
	await now.compact();
	assert.equal(inUse(stateDir), 1, 'the person said it');
	const late = { role: 'user', content: BRIEF, timestamp: Date.now() };
	await now.fire('message_end', { message: late }); await now.quit();
	assert.deepEqual([...open(stateDir, (s) => s.programMessages().sent)], [[messageKey(BRIEF, late.timestamp), late.timestamp]]);
}));

test('a store that cannot be written just then: this process still knows who sent the message', using(async (stateDir) => {
	await forgotten(stateDir);
	const now = await pi(new Conversation('chat'), stateDir), note = MemoryStore.prototype.noteProgramMessage;
	MemoryStore.prototype.noteProgramMessage = () => { throw new Error('database is locked'); };
	try { await now.say(BRIEF, 'extension'); await now.compact(); } finally { MemoryStore.prototype.noteProgramMessage = note; }
	await now.quit();
	assert.equal(inUse(stateDir), 0);
}));

test('a message another extension changed on its way is not known by its words; the session it is in is still nobody\'s as long as this process saw every prompt', using(async (stateDir) => {
	const now = await pi(new Conversation('changed'), stateDir);
	await now.say(BRIEF, 'extension', `[${BRIEF}]`);
	await now.compact(); await now.quit();
	assert.deepEqual(marked(stateDir, 'changed'), [true]);
}));

test('a run that fails before Pi reports its messages: the prompt that stands in for them is still the extension\'s', using(async (stateDir) => {
	const first = await pi(new Conversation('failed'), stateDir);
	for (const source of ['extension', 'interactive']) {
		await first.message(`From now on always run the linter first. (${source})`, source);
		await first.fire('agent_end', { messages: [{ role: 'assistant', content: [], stopReason: 'error', errorMessage: 'x', timestamp: Date.now() }] }); await first.fire('agent_settled');
	}
	await first.quit();
	assert.deepEqual(filed(stateDir).filter((s) => s.kind === 'user').map((s) => s.content), ['From now on always run the linter first. (interactive)']);
}));

test('only hashes and times are kept, they outlast an erase, and what cannot be read is as if nothing was known', using(async (stateDir) => {
	const chat = new Conversation('chat'), first = await pi(chat, stateDir);
	await first.say(BRIEF, 'extension'); await first.say('Ship it.', 'interactive'); await first.quit();
	const text = () => String(rows(stateDir, "SELECT value FROM metadata WHERE key='program_messages'")[0]!.value), before = text();
	const { at, key } = { at: chat.branch[0].message.timestamp, key: messageKey(BRIEF, chat.branch[0].message.timestamp) };
	assert.deepEqual(JSON.parse(before).sent, [[key, at]]);
	assert.match(key, /^[a-f0-9]{24}$/u);
	open(stateDir, (s) => s.erase());
	assert.equal(text(), before);
	for (const broken of ['', 'null', '[]', '{"since":"x","sent":[]}', '{"since":1}']) assert.equal(parseProgramMessages(broken), undefined, broken);
	assert.deepEqual([...parseProgramMessages('{"since":1,"sent":[["a",2],["b"],3,["c","4"]]}')!.sent], [['a', 2]]);
	open(stateDir, (s) => {
		(s as any).db.prepare("UPDATE metadata SET value='x' WHERE key='program_messages'").run();
		assert.ok(s.programMessages().since >= at && !s.programMessages().sent.size);
		s.noteProgramMessage('k', 5); s.noteProgramMessage('k', 5); s.noteProgramMessage('n', NaN);
	});
	assert.deepEqual(JSON.parse(text()).sent, [['k', 5]]);
}));
