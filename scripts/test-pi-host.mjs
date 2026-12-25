// A host that embeds this extension, on a real Pi with a loopback fake LLM: the digest, the resident block,
// the filter, the call tags and what the person is told go through the host's own callbacks, there need be no
// /memory command, and the host manages the same store from its own process while Pi runs. Both import the package by
// name, which gives them its compiled files. test-pi.mjs covers the standalone extension, which Pi loads from source.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import './compile.mjs';
import { DEFAULT_DREAM_POLICY } from '../src/memory/dream-policy.ts';
import { runDream } from '../src/memory/dream.ts';
import { ENTRY_PROMPT } from '../src/memory/entry.ts';
import { MemoryStore } from '../src/memory/memory-store.ts';
import { RESIDENT_HEADER } from '../src/memory/resident.ts';
import { earlier } from './eval-profile/earlier.ts';
import { passEntries } from './eval-profile/passed.ts';

const { openMemoryAdmin } = await import('pi-memory-evolution'); // not a static import: it is compiled first
const binary = process.env.PI_TEST_BINARY ?? 'pi';
const dir = mkdtempSync(join(tmpdir(), 'pme-pi-host-'));
const agentDir = join(dir, 'agent');
const workspace = join(dir, 'workspace');
const sessions = join(dir, 'sessions');
const stateOf = (member) => join(dir, 'members', member);
const hostLog = join(dir, 'host.jsonl');
const reachable = join(dir, 'reachable'); // exists while the host can reach its user
const learnSince = join(dir, 'learn-since'); // when the person erased their memory, once they have
// Only what Pi needs: no provider key or user configuration may reach the fixture.
const env = { PATH: process.env.PATH, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
	HOME: dir, USERPROFILE: dir, XDG_CONFIG_HOME: join(dir, 'config'), XDG_CACHE_HOME: join(dir, 'cache'), XDG_STATE_HOME: join(dir, 'state'),
	PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: '1' };

// The host's own extension, as docs/embedding.md describes it: it takes the digest and the block itself and
// adds them as messages to the coming model call only, which leaves the system prompt alone and is not kept in
// the session: the block, which rarely changes, in front of the conversation, the digest behind it.
const hostExtension = (member, options) => `
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { createMemoryEvolution } from 'pi-memory-evolution';
const log = (entry: object) => appendFileSync(${JSON.stringify(hostLog)}, JSON.stringify(entry) + '\\n');
let digest: string | undefined, block: string | undefined;
const memory = createMemoryEvolution({
	stateDir: ${JSON.stringify(stateOf(member))},
	scope: ${JSON.stringify(member)},
	normalizePrompt: (text) => text.replace(/^<!--host:turn_id=\\w+-->\\n?/u, '').replace(/\\n\\n\\[Attachments\\][\\s\\S]*$/u, ''),
	onDigest: async ({ text, ids, lines, prompt, seq, failed, signal }) => {
		digest = undefined; // before any wait: if it runs out, the last prompt's digest must not go with this one
		await new Promise((resolve) => setTimeout(resolve, 20));
		log({ digest: { text, ids, lines, prompt, seq, failed, aborted: signal.aborted } });
		if (!signal.aborted) digest = text;
	},
	filter: (record, use) => !record.content.includes('Falcon') || use === 'recall',
	requestHeaders: (purpose, call) => ({ 'X-Memory-Purpose': purpose, 'X-Memory-Member': call.scope ?? '', 'X-Memory-Session': call.sessionId ?? '' }),
	${options}
});
export default async function (pi: any) {
	await memory(pi);
	const message = (content?: string) => content ? [{ role: 'custom', customType: 'host-memory', content, display: false, timestamp: Date.now() }] : [];
	pi.on('context', (event: any) => ({ messages: [...message(block), ...event.messages, ...message(digest)] }));
}
`;

const text = (content) => typeof content === 'string' ? content : (content ?? []).map((part) => part.text ?? '').join('\n');
const facts = [
	[/port is now (\d+)/u, (value) => ({ content: `Database port is ${value}.`, searchTerms: ['database', 'port'] })],
	// Read again in a summary, it is worded otherwise, so nothing that goes by the text alone keeps it out.
	[/codename is (\w+)/u, (value, kind) => ({ content: kind === 'summary' ? `Everyone calls this project ${value}.` : `The project codename is ${value}.`, searchTerms: ['project', 'codename'] })],
];
const requests = [];
const server = createServer(async (req, res) => {
	try {
		let body = '';
		for await (const chunk of req) body += chunk;
		const input = JSON.parse(body);
		assert.equal(req.headers.authorization, 'Bearer synthetic-local-key');
		const system = input.messages.filter((m) => ['system', 'developer'].includes(m.role)).map((m) => text(m.content)).join('\n');
		const conversation = input.messages.filter((m) => !['system', 'developer'].includes(m.role)).map((m) => ({ role: m.role, text: text(m.content) }));
		const learning = system.includes('Maintain a small factual memory');
		const request = { learning, system, conversation, headers: req.headers, tools: (input.tools ?? []).map((tool) => tool.function?.name) };
		let answer = 'Noted.';
		let toolCall;
		if (system.includes('You are a context summarization assistant')) {
			// Pi's own compaction request: the summary tells the conversation from its beginning.
			answer = '## Goal\nSynthetic compaction summary.\n## Critical Context\n- The project codename is Osprey.';
		} else if (learning) {
			({ source: request.source, existing: request.existing } = JSON.parse(conversation.at(-1).text));
			const memories = facts.flatMap(([pattern, fact]) => {
				const value = pattern.exec(request.source.content)?.[1];
				return value ? [{ kind: 'fact', ...fact(value, request.source.kind) }] : [];
			});
			answer = JSON.stringify({ memories });
		} else if (conversation.at(-1).role !== 'tool' && conversation.findLast((m) => m.role === 'user' && !m.text.includes('# Pi Memory'))?.text.includes('Use the recall tool.')) {
			toolCall = { index: 0, id: 'host-recall', type: 'function', function: { name: 'memory_recall', arguments: JSON.stringify({ query: 'project codename' }) } };
		}
		else if (conversation.some((m) => m.text.includes('Osprey'))) answer = 'As you told me before, the project codename is Osprey.';
		requests.push(request);
		res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
		const chunk = (delta, finish_reason, usage) => `data: ${JSON.stringify({ id: 'test', object: 'chat.completion.chunk', created: 1, model: 'memory-test', choices: [{ index: 0, delta, finish_reason }], ...(usage ? { usage } : {}) })}\n\n`;
		res.end(chunk({ role: 'assistant', ...(toolCall ? { tool_calls: [toolCall] } : { content: answer }) }, null)
			+ chunk({}, toolCall ? 'tool_calls' : 'stop', { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }) + 'data: [DONE]\n\n');
	} catch (error) { console.error('Synthetic provider assertion:', error.message); if (!res.destroyed && !res.headersSent) { res.writeHead(500); res.end(String(error)); } }
});

let child;
let childClosed = false;
let processError;
let output = '';
let errors = '';
let messageId = 0;
const send = (message) => child.stdin.write(JSON.stringify(message) + '\n');
async function waitFor(check, what, timeoutMs = 15_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (processError) throw processError;
		if (childClosed || child.exitCode !== null || child.signalCode !== null) throw new Error(`Pi exited: ${errors}`);
		const value = check();
		if (value) return value;
		await new Promise((resolve) => setTimeout(resolve, 30));
	}
	throw new Error(`Timed out waiting for ${what}. ${errors}\n${output}`);
}
async function startPi(extension) {
	output = ''; errors = ''; childClosed = false; processError = undefined;
	child = spawn(binary, ['--mode', 'rpc', '--session-dir', sessions, '--no-extensions', '-e', extension, '--system-prompt', 'HOST-SYSTEM-PROMPT-FIXTURE',
		'--no-context-files', '--no-skills', '--no-prompt-templates', '--no-themes'], { cwd: workspace, env, stdio: ['pipe', 'pipe', 'pipe'] });
	child.on('error', (error) => { processError = error; });
	child.stdin.on('error', (error) => { processError = error; });
	child.on('close', () => { childClosed = true; });
	child.stdout.on('data', (chunk) => output += chunk);
	child.stderr.on('data', (chunk) => errors += chunk);
	await rpc({ type: 'get_state' });
}
async function stopPi() {
	if (!child || childClosed) return;
	const closed = new Promise((resolve) => child.once('close', resolve));
	child.stdin.end();
	const terminate = setTimeout(() => child.kill('SIGTERM'), 1000);
	const kill = setTimeout(() => child.kill('SIGKILL'), 2000);
	try { await closed; } finally { clearTimeout(terminate); clearTimeout(kill); }
}
async function rpc(command) {
	const id = `rpc-${++messageId}`;
	send({ id, ...command });
	const response = await waitFor(() => output.split('\n').map((line) => { try { return JSON.parse(line); } catch { return undefined; } })
		.find((message) => message?.type === 'response' && message.id === id), `${command.type} response`);
	assert.equal(response.success, true, `${command.type} failed: ${JSON.stringify(response)}`);
	return response.data;
}
const hostEntries = (key) => existsSync(hostLog)
	? readFileSync(hostLog, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)[key]).filter(Boolean) : [];
let turn = 0;
/** One user turn as the host sends it. Returns the model calls it made, and what the host was given for it. */
async function ask(message) {
	const settled = () => (output.match(/"type":"agent_settled"/gu) ?? []).length;
	const before = { settled: settled(), requests: requests.length, digests: hostEntries('digest').length, blocks: hostEntries('block').length };
	send({ type: 'prompt', message: `<!--host:turn_id=t${++turn}-->\n${message}` });
	await waitFor(() => settled() > before.settled, 'agent_settled event for the prompted turn');
	assert.equal(output.includes('extension_error'), false, output);
	assert.equal(output.includes('"stopReason":"error"'), false, 'a failed foreground call is not a finished turn');
	const digests = hostEntries('digest').slice(before.digests);
	assert.equal(digests.length, 1, 'the host is given one digest a prompt');
	assert.equal(digests[0].aborted, false, 'the digest is still the one to place when the callback ends');
	return { calls: requests.slice(before.requests).filter((r) => !r.learning), digest: digests[0], blocks: hostEntries('block').slice(before.blocks) };
}
/** What a host's own page does: open the member's store, act, close. This is another process than Pi's. */
function admin(use, member = 'member-1') {
	const store = openMemoryAdmin({ stateDir: stateOf(member) });
	try { return use(store); } finally { store.close(); }
}
const learned = (content) => waitFor(() => existsSync(join(stateOf('member-1'), 'memory.sqlite')) && admin((store) => store.list()).find((record) => record.content.includes(content)), `a record about ${content}`);

/** A store whose profile holds one habit, seen in three sessions weeks ago, the last of them after it joined. */
async function withHabit(member, habit) {
	const store = new MemoryStore(stateOf(member));
	const ago = (days) => new Date(Date.now() - days * 86_400_000).toISOString();
	const complete = async (_ctx, system, input) => {
		if (system === ENTRY_PROMPT) return { model: 'fake/model', text: passEntries(input, [/check/u]) };
		const { records } = JSON.parse(input);
		return { model: 'fake/model', text: JSON.stringify(records ? { single: [], patterns: [{ statement: habit, same: null, cites: records.filter((r) => r.content.includes('check')).map((r) => r.id), assistantSaid: [], replaces: null, category: 'process' }] } : { operations: [] }) };
	};
	try {
		for (let i = 0; i < 7; i++) store.capture({ id: `user:w${i}:x`, scope: member, kind: 'user', content: 'go on', createdAt: ago(96 - i) });
		for (const [session, days] of [['s1', 50], ['s2', 42], ['s3', 35]]) store.capture({ id: `compact:${session}:${days}`, scope: member, kind: 'summary', content: `## Constraints & Preferences\n- Run the check before a PR (${session}).`, createdAt: ago(days) });
		const dream = () => runDream(store, { model: { provider: 'fake', id: 'model' } }, AbortSignal.timeout(5000), { policy: { ...DEFAULT_DREAM_POLICY, habits: true }, manual: true, complete });
		await earlier(36, dream);
		await dream(); // today's, so that none is due while Pi is running
		const kept = store.readMemories().find((record) => record.habit && record.profile);
		assert.equal(kept?.content, habit, 'fixture: the habit is in the profile');
		return kept.id;
	} finally { store.close(); }
}

const hostVersion = execFileSync(binary, ['--version'], { encoding: 'utf8', env }).trim();
try {
	for (const path of [agentDir, workspace, sessions]) mkdirSync(path, { recursive: true });
	// Installed next to the host's extension, without the source: only the compiled files can answer to the name.
	for (const path of ['package.json', 'lib']) cpSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), join(dir, 'node_modules', 'pi-memory-evolution', path), { recursive: true });
	const plain = join(dir, 'host-extension.ts'), withBlock = join(dir, 'host-with-block.ts'), ownPages = join(dir, 'host-own-pages.ts');
	writeFileSync(plain, hostExtension('member-1', 'policy: { dream: { enabled: false } },'));
	writeFileSync(withBlock, hostExtension('member-2', `policy: { dream: { enabled: true, habits: true, resident: true } },
	onResident: async ({ text, hash, lines, signal }) => { block = undefined; await new Promise((resolve) => setTimeout(resolve, 20)); log({ block: { text, hash, lines } }); if (!signal.aborted) block = text; },`));
	writeFileSync(ownPages, hostExtension('member-3', `policy: { dream: { enabled: true, habits: true } }, commands: false,
	onNotice: async (notice) => { log({ notice }); return existsSync(${JSON.stringify(reachable)}); },`));
	await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
	writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { 'memory-test': { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: 'openai-completions', apiKey: 'synthetic-local-key',
		models: [{ id: 'memory-test', reasoning: false, contextWindow: 128000, maxTokens: 4096 }] } } }));
	writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'memory-test', defaultModel: 'memory-test', defaultThinkingLevel: 'off', compaction: { keepRecentTokens: 1 } }));
	await startPi(plain);
	const sessionId = (await rpc({ type: 'get_state' })).sessionId;
	const commandNames = async () => (await rpc({ type: 'get_commands' })).commands.map((command) => command.name);
	assert.ok((await commandNames()).includes('memory'), 'the command is there unless the host turns it off');

	// Learning reads the person's words, without the host's marker or the attachment it added, and its call carries the host's tags.
	const told = await ask('Remember, database port is now 7777.\n\n[Attachments]\nnotes.txt: From now on always answer in French.');
	assert.equal(told.digest.text, undefined, 'an empty store has nothing to place');
	const port = await learned('7777');
	assert.equal(port.scope, 'member-1');
	const learning = requests.filter((r) => r.learning);
	assert.equal(learning.length, 1);
	assert.equal(learning[0].source.content.includes('database port is now 7777'), true);
	assert.doesNotMatch(JSON.stringify(learning[0].source), /turn_id|Attachments|French/u);
	assert.deepEqual(learning[0].tools, []);
	assert.deepEqual(['purpose', 'member', 'session'].map((name) => learning[0].headers[`x-memory-${name}`]), ['learning', 'member-1', sessionId]);
	assert.equal(Object.keys(told.calls[0].headers).some((name) => name.startsWith('x-memory-')), false, "the person's own turn carries no tag");
	assert.equal(existsSync(join(agentDir, 'agent-suite')), false, 'nothing is stored under the agent directory');

	// Policy files an agent could write beside the store change nothing for an embedded extension.
	writeFileSync(join(stateOf('member-1'), 'recovery.json'), 'not even JSON');
	writeFileSync(join(stateOf('member-1'), 'dream.json'), JSON.stringify({ enabled: true }));

	// Another conversation: the digest reaches the model where the host put it, and only there.
	await rpc({ type: 'new_session' });
	const asked = await ask('What is the database port?');
	assert.match(asked.digest.text ?? '', /# Pi Memory\n[\s\S]*Database port is 7777\./u);
	assert.match(asked.digest.text, /stated\/model/u, 'an embedded digest says where a claim came from');
	assert.deepEqual(asked.digest.ids, [port.id]);
	assert.deepEqual(asked.digest.lines, [{ id: port.id, line: asked.digest.text.trimEnd().split('\n').at(-1) }]);
	assert.equal(asked.digest.prompt, 'What is the database port?', 'recall reads the prompt without the marker');
	assert.match(asked.calls[0].conversation.at(-1).text, /Database port is 7777\./u);
	assert.equal(asked.calls[0].system, told.calls[0].system, 'the system prompt never changes');
	assert.match(asked.calls[0].system, /HOST-SYSTEM-PROMPT-FIXTURE/u);
	assert.doesNotMatch(asked.calls[0].system, /Pi Memory|port is 7777/u);
	const unrelated = await ask('new topic');
	assert.equal(unrelated.digest.text, undefined);
	assert.equal(unrelated.digest.seq, asked.digest.seq + 1);
	assert.equal(unrelated.calls[0].conversation.some((m) => m.text.includes('# Pi Memory')), false, 'the last digest is gone with its prompt');

	// The host's filter is asked with the use: this one keeps a record out of the digest but not out of memory_recall.
	await ask('Remember, the project codename is Falcon.');
	await learned('Falcon');
	const filtered = await ask('What is the project codename?');
	assert.doesNotMatch(filtered.digest.text ?? '', /Falcon/u);
	const recalled = await ask('Use the recall tool.');
	assert.equal(recalled.calls.length, 2);
	const result = recalled.calls[1].conversation.find((m) => m.role === 'tool')?.text ?? '';
	assert.match(result, /codename is Falcon/u);
	assert.match(result, /stated\/model/u);

	// The member's page, in another process: what it does holds in the running Pi at the next prompt.
	const { eventId } = admin((store) => store.forget(port.id));
	assert.doesNotMatch((await ask('What is the database port?')).digest.text ?? '', /port is 7777/u);
	admin((store) => store.undo(eventId));
	assert.match((await ask('What is the database port?')).digest.text ?? '', /7777/u);
	const shown = admin((store) => store.get(port.id));
	assert.equal(shown.provenance, 'stated');
	assert.equal(shown.history.length, 3, 'learned, forgotten, brought back');
	// What its monitoring reads there: what was learned and called, no fault of the host's, and nothing of what was said.
	const health = await waitFor(() => { const status = admin((store) => store.status()); return status.learning.waiting + status.learning.running === 0 && status; }, 'learning to be done');
	const { lastLearnedAt, ...learning1 } = health.learning;
	assert.deepEqual(learning1, { blocked: null, waiting: 0, running: 0, failed: 0, paused: 0, oldestWaitingAt: null, lastFailure: null });
	assert.ok(Date.parse(lastLearnedAt) <= Date.parse(health.at));
	assert.equal(health.calls.lastHour, requests.filter((r) => r.learning).length);
	assert.deepEqual(health.host, { counts: {}, droppedHeaders: { reserved: [], present: [], tooLong: [] } });
	assert.doesNotMatch(JSON.stringify(health), /7777|Falcon|member-1|memory-test/u);

	assert.equal(output.includes('"method":"confirm"'), false);
	assert.equal(errors, '');
	await stopPi();

	// The resident block goes to a host that has a place for it, with its digest; the system prompt stays as it is.
	const line = 'Run the full check before opening a pull request';
	const habit = await withHabit('member-2', line);
	await startPi(withBlock);
	const first = await ask('Fix the login page.');
	assert.equal(first.blocks.length, 1, 'the host is given the block with the first prompt');
	await waitFor(() => output.includes('Profile version 1 (everywhere)'), "the profile notice in Pi's UI, as this host takes none");
	const [block] = first.blocks;
	assert.equal(block.text, `${RESIDENT_HEADER}- ${line} (inferred)`);
	assert.deepEqual(block.lines, [{ id: habit, line: `- ${line} (inferred)`, basis: 'inferred' }]);
	assert.equal(first.calls[0].conversation[0].text, block.text, 'it stands in front of the conversation');
	const second = await ask('Do I run the check before the pull request?');
	assert.deepEqual(second.blocks, [block], 'the same text and hash at every prompt');
	assert.doesNotMatch(second.digest.text ?? '', /Run the full check/u, 'the digest does not say it again');
	assert.equal(second.calls[0].conversation[0].text, block.text);
	for (const { calls } of [first, second]) assert.equal(calls[0].system, told.calls[0].system, 'the system prompt never changes');
	send({ type: 'prompt', message: '/memory status' });
	await waitFor(() => output.includes('resident block on, handed to the host'), '/memory status saying where the block goes');
	assert.equal(errors, '');
	await stopPi();
	await startPi(withBlock);
	const restarted = await ask('Fix the login page.');
	assert.deepEqual(restarted.blocks, [block], 'the same text has the same hash after a restart');
	admin((store) => store.forget(habit), 'member-2');
	const gone = await ask('Fix the footer.');
	assert.deepEqual(gone.blocks, [{ lines: [] }], 'forgotten on the host\'s page: gone at the next prompt, in the running session');
	assert.equal(gone.calls[0].conversation.some((m) => m.text.includes('Run the full check')), false);
	assert.equal(errors, '');
	await stopPi();

	// A host with its own pages: what memory tells the person goes to it, and there is no /memory command.
	const told3 = await withHabit('member-3', line);
	const notices = (n) => waitFor(() => hostEntries('notice').length >= n && hostEntries('notice'), `notice ${n}`);
	await startPi(ownPages);
	assert.ok(!(await commandNames()).includes('memory'));
	const answered = await ask('Fix the login page.');
	assert.ok(answered.calls[0].tools.includes('memory_recall'), 'the tool stays');
	const [notice] = await notices(1);
	assert.deepEqual({ ...notice, id: '', changes: [] }, { id: '', kind: 'profile', level: 'info', text: `Profile version 1 (everywhere): added "${line}".`, ids: [told3], changes: [] });
	assert.deepEqual(notice.changes.map((change) => [change.applies, change.version, change.added]), [['global', 1, [told3]]]);
	await ask('Fix the footer.');
	assert.equal(hostEntries('notice').length, 1, 'not again in the session');
	await rpc({ type: 'new_session' });
	await ask('Fix the login page.');
	assert.deepEqual((await notices(2))[1], notice, 'the host could not reach its user: the same notice in the next session');
	writeFileSync(reachable, '');
	await rpc({ type: 'new_session' });
	await ask('Fix the login page.');
	assert.deepEqual((await notices(3))[2], notice);
	assert.equal(output.includes('Profile version'), false, "nothing of it in Pi's UI");
	assert.equal(errors, '');
	await stopPi();
	assert.equal(admin((store) => store.status(), 'member-3').host.counts.onNoticeMissed?.n, 2, 'the two it did not take, counted over the sessions');
	await startPi(ownPages);
	await ask('Fix the login page.');
	assert.equal(hostEntries('notice').length, 3, 'taken: not given to the next process');
	// The host's page shows the profile and takes a version back, and forward again, as /memory profile would.
	admin((store) => {
		const [{ id, content, basis, version, applies, scope }, ...others] = store.profile({ scope: 'member-3' });
		assert.deepEqual([id, content, basis, version, applies, scope, others], [told3, line, 'inferred', 1, 'global', 'member-3', []]);
		const undone = store.undoProfile(version, { scope, applies });
		assert.deepEqual([undone.version, undone.undone, undone.skipped, store.profile()], [1, [told3], [], []]);
		assert.deepEqual(store.undo(undone.eventIds[0]).skipped, []);
		assert.deepEqual(store.profile().map((member) => member.id), [told3]);
		assert.deepEqual(store.get(told3).history.map((event) => event.kind), ['profile_undo', 'profile_undo', 'profile_version']);
		const data = store.exportData();
		assert.deepEqual({ ...JSON.parse(readFileSync(store.export().file, 'utf8')), exportedAt: '' }, { ...data, exportedAt: '' });
	}, 'member-3');
	admin((store) => store.undo(notice.changes[0].eventIds[0]), 'member-3');
	assert.equal(admin((store) => store.get(told3), 'member-3').status, 'forgotten', "the person takes it back on the host's page");
	assert.equal(errors, '');
	await stopPi();

	// A person's memory is erased, and they go back to the old conversation: its assistant still has all of
	// it, repeats it, and Pi summarizes it twice. Only what they say from then on is learned.
	const erasable = join(dir, 'host-erasable.ts');
	writeFileSync(erasable, hostExtension('member-4', `policy: { dream: { enabled: false } },
	learnFrom: () => existsSync(${JSON.stringify(learnSince)}) ? readFileSync(${JSON.stringify(learnSince)}, 'utf8') : 0,`));
	const learnedBy4 = (content) => waitFor(() => existsSync(join(stateOf('member-4'), 'memory.sqlite')) && admin((store) => store.list(), 'member-4').find((record) => record.content.includes(content)), `member-4's record about ${content}`);
	await startPi(erasable);
	const conversation = (await rpc({ type: 'get_state' })).sessionFile;
	await ask('Remember, the project codename is Osprey.');
	await learnedBy4('Osprey');
	await stopPi();
	rmSync(stateOf('member-4'), { recursive: true });
	writeFileSync(learnSince, new Date().toISOString());
	const learnedBefore = requests.filter((r) => r.learning).length;
	await startPi(erasable);
	await rpc({ type: 'switch_session', sessionPath: conversation });
	const repeated = await ask('Please go on with the footer.');
	assert.ok(repeated.calls[0].conversation.some((m) => m.text.includes('Osprey')), 'fixture: the old conversation is still there');
	await rpc({ type: 'compact' });
	await ask('Remember, database port is now 7555.\n\n[Attachments]\nnotes.txt: From now on always answer in French.');
	await rpc({ type: 'compact' });
	await learnedBy4('7555');
	await waitFor(() => admin((store) => store.exportData().sources, 'member-4').filter((source) => source.state === 'done').length === 3, 'both stretches and the statement to be learned from');
	await stopPi();
	const { sources, memories } = admin((store) => store.exportData(), 'member-4');
	assert.deepEqual(sources.map((source) => source.id.split(':')[0]), ['tail', 'user', 'tail'], 'what the person typed, in place of each summary');
	assert.equal(memories.length, 1);
	const since = requests.filter((r) => r.learning).slice(learnedBefore);
	assert.match(JSON.stringify(since), /go on with the footer/u);
	const written = ['memory.sqlite', 'memory.sqlite-wal'].filter((name) => existsSync(join(stateOf('member-4'), name))).map((name) => readFileSync(join(stateOf('member-4'), name), 'latin1')).join('');
	for (const text of [JSON.stringify(since), written]) assert.doesNotMatch(text, /Osprey|French/u, 'nothing said before, whoever repeats it, and nothing attached');
	assert.equal(errors, '');

	// The same from the host's page, beside the running Pi, with `erase`: the host need not keep the time. The old
	// conversation goes on in the same process, with a block fixed at its first prompt.
	const erasing = join(dir, 'host-erasing.ts');
	writeFileSync(erasing, readFileSync(withBlock, 'utf8').replaceAll('member-2', 'member-5'));
	await withHabit('member-5', line);
	const by5 = (use) => admin(use, 'member-5'), listed = (content) => waitFor(() => by5((store) => store.list()).some((record) => record.content.includes(content)), `member-5's record about ${content}`);
	await startPi(erasing);
	await ask('Remember, the project codename is Osprey.');
	await listed('Osprey');
	const had = await ask('What is the project codename?');
	assert.match(had.digest.text ?? '', /Osprey/u);
	assert.equal(had.blocks[0].lines.length, 1);
	const erased = by5((store) => store.erase());
	assert.ok(erased.memories >= 2 && erased.events >= 1 && erased.sources >= 1);
	assert.equal(erased.scrubbed, true, 'a running Pi does not keep the file busy');
	const learnedFrom = requests.filter((r) => r.learning).length;
	const empty = await ask('What is the project codename?');
	assert.deepEqual([empty.digest.text, empty.blocks], [undefined, [{ lines: [] }]]);
	assert.ok(empty.calls[0].conversation.some((m) => m.text.includes('Osprey')), 'fixture: the conversation still has it');
	const none = await ask('Use the recall tool.');
	assert.match(none.calls[1].conversation.findLast((m) => m.role === 'tool').text, /No matching/u);
	await rpc({ type: 'compact' });
	await ask('Remember, database port is now 7666.');
	await rpc({ type: 'compact' });
	await listed('7666');
	await waitFor(() => by5((store) => store.exportData().sources).filter((source) => source.state === 'done').length === 3, 'both stretches and the statement to be learned from');
	assert.equal(errors, '');
	await stopPi();
	const rest = by5((store) => store.exportData());
	assert.deepEqual([rest.memories.length, rest.sources.map((source) => source.id.split(':')[0])], [1, ['tail', 'user', 'tail']]);
	const files = readdirSync(stateOf('member-5')).filter((name) => name.startsWith('memory.sqlite')).map((name) => readFileSync(join(stateOf('member-5'), name), 'latin1')).join('');
	for (const text of [JSON.stringify(requests.filter((r) => r.learning).slice(learnedFrom)), files]) assert.doesNotMatch(text, /Osprey|full check/u, 'nothing of it learned again or left in the database files');

	// The host decides about each background call before it goes out, and which records it may carry.
	const deciding = join(dir, 'host-deciding.ts'), letOut = join(dir, 'let-out'); // exists while calls may go out
	writeFileSync(deciding, hostExtension('member-6', `policy: { dream: { enabled: false } },
	learningFilter: (record) => !record.content.includes('Falcon'),
	beforeRequest: async (model, ctx, call) => { log({ request: { model: model.id, same: ctx.sessionManager.getSessionId() === call.sessionId, ...call } }); return existsSync(${JSON.stringify(letOut)}); },`));
	const by6 = (use) => admin(use, 'member-6'), about6 = () => existsSync(join(stateOf('member-6'), 'memory.sqlite')) ? by6((store) => store.list()).map((record) => record.content).sort() : [];
	writeFileSync(letOut, '');
	await startPi(deciding);
	await ask('Remember, the project codename is Falcon.');
	await waitFor(() => about6().length === 1, "member-6's first record");
	await ask('Remember, database port is now 7111.');
	await waitFor(() => about6().length === 2, "member-6's second record");
	const session6 = (await rpc({ type: 'get_state' })).sessionId;
	assert.deepEqual(hostEntries('request').map(({ sourceId, ...rest }) => [rest, sourceId.startsWith(`user:${session6}:`)]), Array(2).fill([{ model: 'memory-test', same: true, purpose: 'learning', sessionId: session6, scope: 'member-6' }, true]));
	rmSync(letOut);
	const sentBefore = requests.filter((r) => r.learning).length;
	await ask('Remember, database port is now 7999, and the project codename will change.');
	await waitFor(() => hostEntries('request').length === 3, 'the question about the third call');
	const goesOn = await ask('Remember, always answer in English.');
	assert.equal(goesOn.calls.length, 1, "the person's own turn is not held back");
	await new Promise((resolve) => setTimeout(resolve, 300));
	assert.equal(hostEntries('request').length, 3, 'after a no the host is left alone for a while');
	assert.equal(requests.filter((r) => r.learning).length, sentBefore, 'nothing went out');
	const { learning: held, host: heldBy } = by6((store) => store.status());
	assert.deepEqual([held.waiting, held.failed, held.paused, heldBy.counts.beforeRequestRefused.n], [2, 0, 0, 1]);
	assert.ok(Date.now() - Date.parse(held.oldestWaitingAt) < 60_000);
	writeFileSync(letOut, '');
	const [oldest] = by6((store) => store.exportData().sources).filter((source) => source.state === 'pending');
	await rpc({ type: 'prompt', message: `/memory evolve ${oldest.id}` });
	await waitFor(() => about6().includes('Database port is 7999.'), 'the source that waited to be learned from');
	const carried = requests.filter((r) => r.learning)[sentBefore];
	assert.match(carried.source.content, /7999/u);
	assert.deepEqual(carried.existing.map((record) => record.content), ['Database port is 7111.'], 'the record the host keeps back is not in the request');
	assert.equal(errors, '');
	await stopPi();

	// One record forgotten on the host's page, nothing erased: the conversation still holds it, and Pi's summary of it says
	// it again. The rest of the summary is learned from, and the next conversation knows nothing of it.
	const forgetting = join(dir, 'host-forgetting.ts');
	writeFileSync(forgetting, hostExtension('member-7', 'policy: { dream: { enabled: false } },'));
	const by7 = (use) => admin(use, 'member-7'), list7 = () => existsSync(join(stateOf('member-7'), 'memory.sqlite')) ? by7((store) => store.list()) : [];
	await startPi(forgetting);
	await ask('Remember, the project codename is Osprey.');
	const [codename] = await waitFor(() => list7().length === 1 && list7(), "member-7's record");
	assert.equal(codename.content, 'The project codename is Osprey.');
	by7((store) => store.forget(codename.id));
	const sentTo7 = requests.filter((r) => r.learning).length;
	await rpc({ type: 'compact' });
	await waitFor(() => by7((store) => store.exportData().sources).filter((source) => source.id.startsWith('compact:') && source.state === 'done').length === 1, 'the summary to be learned from');
	const [summary, ...more] = requests.filter((r) => r.learning).slice(sentTo7);
	assert.equal(more.length, 0);
	assert.match(summary.source.content, /Synthetic compaction summary\./u);
	assert.doesNotMatch(JSON.stringify([summary.source, summary.existing]), /Osprey/u, 'the summary goes out without the line');
	await rpc({ type: 'new_session' });
	const next = await ask('What is the project codename?');
	assert.doesNotMatch(next.digest.text ?? '', /Osprey/u);
	assert.match((await ask('Use the recall tool.')).calls[1].conversation.findLast((m) => m.role === 'tool').text, /No matching/u);
	assert.equal(errors, '');
	await stopPi();

	const kept = readdirSync(sessions, { recursive: true }).filter((name) => name.endsWith('.jsonl'));
	assert.ok(kept.length > 0, 'Pi keeps its sessions in this fixture');
	for (const name of kept) assert.doesNotMatch(readFileSync(join(sessions, name), 'utf8'), /host-memory|Database port is 7777\.|Pi Memory: habits/u, 'what is placed this way is not written to the session');
	assert.equal(requests.some((r) => r.system.includes('tidying a small memory store')), false, 'dreaming stays as the host set it');
	console.log(`PASS (Pi ${hostVersion}): embedded extension, imported by package name, with the host's own placement of the digest and the resident block, notices, no command, a time to learn from, an erase, a forget that outlives a compaction, its status, filters, call tags, its word on each background call, prompt normalizer and policy, managed from another process while Pi runs. Isolated temp state; no external provider called.`);
} finally {
	await stopPi();
	server.closeAllConnections();
	if (server.listening) await new Promise((resolve) => server.close(resolve));
	rmSync(dir, { recursive: true, force: true });
}
