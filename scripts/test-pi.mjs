// Real Pi/Bun hosts and modelRegistry.complete, using only a loopback fake LLM.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemoryStore } from '../src/memory/memory-store.ts';
import { openDatabase } from '../src/memory/sqlite.ts';
import { SCHEMA_VERSION } from '../src/memory/limits.ts';
import { fingerprint } from '../src/memory/privacy.ts';
import { DEFAULT_DREAM_POLICY } from '../src/memory/dream-policy.ts';
import { runDream } from '../src/memory/dream.ts';
import { ENTRY_PROMPT } from '../src/memory/entry.ts';
import { HABIT_PROMPT } from '../src/memory/patterns.ts';
import { RESIDENT_HEADER } from '../src/memory/resident.ts';
import { earlier } from './eval-profile/earlier.ts';
import { passEntries } from './eval-profile/passed.ts';

const dir = mkdtempSync(join(tmpdir(), 'pme-real-pi-'));
const agentDir = join(dir, 'agent');
const stateDir = join(agentDir, 'agent-suite', 'memory-evolution');
const requests = [];
let recoveryCalls = 0;
let summaries = 0;
let dreamCalls = 0;
let longWorkCwd = '';
// Set for the last section, the resident block: what the model was sent there.
let block;
// Set for the section on what another extension sends: the line every summary there states, and how many there were.
// Pi finds the entry of a compaction by its text, so no two may read the same.
let relayed, compactions = 0;
// Never inherit provider keys: automatic fallback must not discover a live provider in a fixture.
// Git work also must not inherit hooks, repo paths, signing or user configuration.
const fixtureEnv = { PATH: process.env.PATH, ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
	HOME: dir, USERPROFILE: dir, XDG_CONFIG_HOME: join(dir, 'config'), XDG_CACHE_HOME: join(dir, 'cache'), XDG_STATE_HOME: join(dir, 'state'),
	GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_GLOBAL: '/dev/null' };
const text = (content) => typeof content === 'string' ? content : content.map((c) => c.text ?? '').join('\n');
const server = createServer(async (req, res) => {
	try {
		let body = '';
		for await (const chunk of req) body += chunk;
		const input = JSON.parse(body);
		const system = input.messages.filter((m) => ['system', 'developer'].includes(m.role)).map((m) => text(m.content)).join('\n');
		const semantic = system.includes('Maintain a small factual memory');
		// Pi's own compaction request quotes the conversation; it must never be mistaken for a turn.
		const summarizing = system.includes('You are a context summarization assistant');
		const dreaming = system.includes('You are tidying a small memory store offline');
		assert.equal(input.model, 'memory-test');
		assert.equal(req.headers.authorization, 'Bearer synthetic-local-key');
		let answer = 'Noted.';
		let toolCall;
		let toolCalls;
		if (dreaming) {
			assert.ok(!input.tools?.length, 'a dream call must not receive tools');
			dreamCalls++;
			// Merge the seeded Zephyr pair when a group carries both; leave everything else alone.
			const groups = JSON.parse(text(input.messages.at(-1).content)).groups;
			const pair = groups.find((g) => g.records.filter((r) => r.content.includes('Zephyr release notes')).length === 2);
			answer = JSON.stringify({ operations: pair ? [{ op: 'merge', group: pair.group, ids: pair.records.filter((r) => r.content.includes('Zephyr release notes')).map((r) => r.id),
				kind: 'project_state', content: '[done] Zephyr release notes for the version 2 rollout plan drafted, then reviewed by docs.' }] : [] });
		} else if (summarizing && relayed) {
			answer = `## Constraints & Preferences\n- ${relayed}\n## Progress\n### Done\n- The footer is fixed, part ${++compactions}`;
		} else if (semantic && relayed) {
			// Says all it reads in a summary, and nothing of a message by itself: what comes back came from the summary.
			const { source } = JSON.parse(text(input.messages.at(-1).content));
			answer = JSON.stringify({ memories: source.kind === 'summary' && source.content.includes(relayed) ? [{ kind: 'preference', content: relayed }] : [] });
		} else if (summarizing && block) {
			answer = '## Goal\nA synthetic fix.\n## Constraints & Preferences\n- The user wants the full check run before every pull request\n- The user wants pnpm used for installs\n## Progress\n### Done\n- Synthetic fix written';
		} else if (summarizing) {
			// The second summary is a later version of the first: the open rollout it resolves must be versioned.
			answer = ++summaries === 1 ? '## Goal\nSynthetic compaction summary.\n## Progress\n### In Progress\n- Synthetic rollout waiting on review'
				: '## Goal\nSynthetic compaction summary.\n## Progress\n### Done\n- Synthetic rollout approved after review';
		} else if (semantic) {
			assert.ok(!input.tools?.length, 'memory model must not receive tools');
			const data = JSON.parse(text(input.messages.at(-1).content));
			if (block) {
				// A quote for both lines the summary states: the person said the first in this session, never the second.
				block.learned.push({ kind: data.source.kind, turns: data.source.turns, asksForQuotes: system.includes('QUOTES:') });
				const quote = (r) => /full check/.test(r.content) ? 'run the full check before opening the pull request' : /pnpm/.test(r.content) ? 'use pnpm for installs' : undefined;
				answer = JSON.stringify({ memories: [], quotes: Object.fromEntries(data.existing.filter(quote).map((r) => [r.id, quote(r)])) });
			} else if (data.source.kind === 'summary') {
				answer = '{"memories":[]}'; // The compaction below summarizes nothing worth learning.
			} else if (data.source.id === 'recovery-fixture') {
				assert.equal(input.max_tokens ?? input.max_completion_tokens, 4096, 'cap must respect the model limit');
				answer = ++recoveryCalls === 1 ? 'deliberately invalid JSON' : '{"memories":[]}';
			} else if (data.source.kind === 'user' && data.source.content.startsWith('Our priorities are')) {
				answer = JSON.stringify({ memories: [{ kind: 'preference', content: 'The user prioritizes automatic evolution, relevant injection and automatic recall.' }] });
			} else if (data.source.kind === 'progress' && JSON.parse(data.source.content).request.includes('long-work-fixture')) {
				const evidence = JSON.parse(data.source.content);
				assert.equal(evidence.completion, 'completed');
				assert.equal(evidence.observations.length, 8);
				assert.ok(evidence.observations.some(o => o.tool === 'bash' && o.arguments.includes('git') && o.isError && /No configured push destination/i.test(o.output)), 'early commit/push evidence must survive late diagnostics');
				const target = data.existing.find(m => m.content.includes('project-b long-work-fixture'));
				assert.ok(target, 'bare project-level pending state must be nominated from actual checkout operations');
				answer = JSON.stringify({ memories: [{ kind: 'project_state', content: 'project-b long-work-fixture commit created; push pending; full acceptance remains open.', replaces: target.id }] });
			} else if (data.source.kind === 'progress') {
				const evidence = JSON.parse(data.source.content);
				assert.equal(evidence.observations.at(-1).isError, true);
				assert.match(evidence.observations.at(-1).output, /No configured push destination/i);
				answer = JSON.stringify({ memories: [{ kind: 'project_state', content: 'Fixture commit created; push pending because no remote is configured.', replaces: data.existing[0].id, searchTerms: ['commit', 'push', '提交', '推送'] }] });
			} else {
				const port = data.source.content.includes('7777') ? '7777' : '9999';
				answer = JSON.stringify({ memories: [{ kind: 'fact', content: `Database port is ${port}.`, ...(data.existing[0] ? { replaces: data.existing[0].id } : {}), searchTerms: ['database', 'port', '数据库', '端口', 'service endpoint'] }] });
			}
		} else if (input.messages.at(-1).role === 'user' && text(input.messages.at(-1).content).includes('Continue long-work-fixture.')) {
			const git = 'git -c core.hooksPath=/dev/null -c commit.gpgsign=false -c user.name=Fixture -c user.email=fixture@example.invalid';
			toolCalls = [{ index: 0, id: 'long-commit', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: `cd ${JSON.stringify(longWorkCwd)} && ${git} add long-fixture.txt && ${git} commit -m long-fixture && ${git} push`, timeout: 15 }) } },
				...Array.from({ length: 12 }, (_,i) => ({ index: i+1, id: `diagnostic-${i}`, type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: `printf 'Read-only diagnostic ${i}\\n'` }) } }))];
		} else if (input.messages.at(-1).role === 'user' && text(input.messages.at(-1).content).includes('Use the recall tool fixture.')) {
			assert.ok(input.tools.some(t => t.function?.name === 'memory_recall'), 'read-only recall tool must load in the real host');
			toolCall = { index: 0, id: 'fixture-recall', type: 'function', function: { name: 'memory_recall', arguments: JSON.stringify({ query: 'SQLite 数据库认证' }) } };
		} else if (input.messages.at(-1).role === 'user' && text(input.messages.at(-1).content).includes('Commit fixture changes and push them.')) {
			const git = 'git -c core.hooksPath=/dev/null -c commit.gpgsign=false -c user.name=Fixture -c user.email=fixture@example.invalid';
			toolCall = { index: 0, id: 'fixture-commit', type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: `${git} add fixture.txt && ${git} commit -m fixture-checkpoint && ${git} push`, timeout: 15 }) } };
		} else if (input.messages.at(-1).role === 'tool') answer = 'A local commit was created, but push failed; it is still pending.';
		const digest = system.includes('# Pi Memory\n') ? system.slice(system.lastIndexOf('# Pi Memory\n')) : '';
		if (block && !summarizing && !semantic && !dreaming) block.systems.push(system);
		if (!summarizing) requests.push({ semantic, digest, toolResult: input.messages.at(-1).role === 'tool' ? text(input.messages.at(-1).content) : undefined });
		res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
		const chunk = (delta, finish_reason, usage) => `data: ${JSON.stringify({ id: 'test', object: 'chat.completion.chunk', created: 1, model: 'memory-test', choices: [{ index: 0, delta, finish_reason }], ...(usage ? { usage } : {}) })}\n\n`;
		const outgoingTools = toolCalls ?? (toolCall ? [toolCall] : undefined);
		res.end(chunk(outgoingTools ? { role: 'assistant', tool_calls: outgoingTools } : { role: 'assistant', content: answer }, null) + chunk({}, outgoingTools ? 'tool_calls' : 'stop', { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }) + 'data: [DONE]\n\n');
	} catch (error) { console.error('Synthetic provider assertion:', error.message); if (!res.destroyed && !res.headersSent) { res.writeHead(500); res.end(String(error)); } }
});
let child;
let store;
let childClosed = false;
let processError;
let output = '';
let errors = '';
const send = (message) => child.stdin.write(JSON.stringify(message) + '\n');
async function waitFor(check, what = 'condition', timeoutMs = 15_000) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (processError) throw processError;
		if (childClosed || child.exitCode !== null || child.signalCode !== null) throw new Error(`Pi exited: ${errors}`);
		if (check()) return;
		await new Promise((resolve) => setTimeout(resolve, 30));
	}
	throw new Error(`Timed out waiting for ${what}. ${errors}\n${output}`);
}
async function stopChild() {
	if (!child || childClosed) return;
	const closed = new Promise((resolve) => child.once('close', resolve));
	child.stdin.end();
	const terminate = setTimeout(() => child.kill('SIGTERM'), 1000);
	const kill = setTimeout(() => child.kill('SIGKILL'), 2000);
	try { await closed; } finally { clearTimeout(terminate); clearTimeout(kill); }
}
async function startChild(cwd, agent = agentDir, more = ['--no-session']) {
	output = ''; errors = ''; childClosed = false; processError = undefined;
	child = spawn(process.env.PI_TEST_BINARY ?? 'pi', ['--mode', 'rpc', ...more, '--no-extensions', '--tools', 'bash,memory_recall', '-e', fileURLToPath(new URL('../src/index.ts', import.meta.url))], {
		cwd, env: { ...fixtureEnv, HOME: dir, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: '1', PI_SUBAGENT_AGENT_ID: '' }, stdio: ['pipe', 'pipe', 'pipe'],
	});
	child.on('error', (error) => { processError = error; });
	child.stdin.on('error', (error) => { processError = error; });
	child.on('close', () => { childClosed = true; });
	child.stdout.on('data', (chunk) => output += chunk);
	child.stderr.on('data', (chunk) => errors += chunk);
	send({ id: 'commands', type: 'get_commands' });
	await waitFor(() => output.includes('"name":"memory"'), 'memory command to register in get_commands response');
}
let rpcCount = 0;
async function rpc(command) {
	const id = `rpc-${++rpcCount}`;
	send({ id, ...command });
	let response;
	await waitFor(() => (response = output.split('\n').map((line) => { try { return JSON.parse(line); } catch { return undefined; } })
		.find((message) => message?.type === 'response' && message.id === id)), `${command.type} response`);
	assert.equal(response.success, true, `${command.type} failed: ${JSON.stringify(response)}`);
	return response.data;
}
const hostVersion = execFileSync(process.env.PI_TEST_BINARY ?? 'pi', ['--version'], { encoding: 'utf8', env: { ...fixtureEnv, PI_OFFLINE: '1' } }).trim();
const atLeast = (version, minimum) => {
	const [a, b] = [version, minimum].map((v) => v.split(/[.-]/u).slice(0, 3).map(Number));
	const i = a.findIndex((n, k) => n !== b[k]);
	return i < 0 || a[i] > b[i];
};
async function ask(message) {
	const offset = output.length;
	const count = (output.match(/"type":"agent_settled"/g) ?? []).length;
	send({ type: 'prompt', message });
	await waitFor(() => (output.match(/"type":"agent_settled"/g) ?? []).length > count, 'agent_settled event for the prompted turn');
	assert.ok(!output.slice(offset).includes('"stopReason":"error"'), 'foreground model errors are not successful fixture turns');
	assert.ok(output.slice(offset).includes('"stopReason":"stop"'), 'fixture must finish with a normal assistant response');
	assert.equal(output.includes('extension_error'), false);
	assert.equal(output.includes('"method":"confirm"'), false);
	assert.equal(errors, '');
	return requests.filter((r) => !r.semantic).at(-1).digest;
}
try {
	const projectA = join(dir, 'project-a');
	const projectB = join(dir, 'project-b');
	longWorkCwd = projectB;
	for (const path of [agentDir, projectA, projectB]) mkdirSync(path, { recursive: true });
	await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
	const port = server.address().port;
	writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { 'memory-test': { baseUrl: `http://127.0.0.1:${port}/v1`, api: 'openai-completions', apiKey: 'synthetic-local-key', models: [{ id: 'memory-test', reasoning: false, contextWindow: 128000, maxTokens: 4096 }] } } }));
	// A one-token kept tail makes a manual compaction summarize every turn but the latest.
	writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'memory-test', defaultModel: 'memory-test', defaultThinkingLevel: 'off', compaction: { keepRecentTokens: 1 } }));
	await startChild(projectA);
	store = new MemoryStore(stateDir);
	for (const value of ['9999', '7777']) {
		const digest = await ask(`Remember, database port is now ${value}.`);
		if (value === '7777') assert.match(digest, /9999/);
		await waitFor(() => store.readMemories().some((m) => m.content.includes(value) && m.status !== 'forgotten'), `active memory containing port ${value}`);
	}
	const active = store.readMemories().filter((m) => m.status !== 'forgotten');
	assert.equal(active.length, 1);
	assert.match(active[0].content, /7777/);
	// Background learning is billed to this session: on hosts with usage entries (Pi 1.8+), each of the
	// two learning calls is one entry carrying the provider's own numbers, and the session totals count
	// it. The synthetic provider reports 10 input + 10 output tokens for every response.
	const usageEntries = (await rpc({ type: 'get_entries' })).entries.filter((e) => e.type === 'usage' && e.kind === 'memory-evolution');
	if (atLeast(hostVersion, '1.8.0')) {
		assert.equal(usageEntries.length, 2, 'each background learning call must be one session usage entry');
		for (const entry of usageEntries) {
			assert.equal(entry.provider, 'memory-test'); assert.equal(entry.model, 'memory-test'); assert.equal(entry.note, 'background learning');
			assert.equal(entry.usage.input, 10); assert.equal(entry.usage.output, 10);
		}
		const stats = await rpc({ type: 'get_session_stats' });
		assert.equal(stats.tokens.total, 20 * (stats.assistantMessages + usageEntries.length), 'session totals must include background learning');
	} else assert.equal(usageEntries.length, 0, `Pi ${hostVersion} has no usage entries to write`);
	await stopChild();

	// Fresh Pi process + different cwd, sharing only the memory DB (no session history).
	await startChild(projectB);
	assert.equal(await ask('继续'), '', 'no topic must not recall arbitrary newest memories');
	const recalled = await ask('What is the database port?');
	assert.match(recalled, /7777/);
	assert.ok(recalled.includes(realpathSync(projectA)), 'origin must follow the claim, not the current cwd');
	assert.ok(recalled.includes(active[0].sourceEntryId));
	assert.ok(Buffer.byteLength(recalled) <= 2048);
	assert.match(await ask('数据库端口是多少？'), /7777/, 'Chinese query must retrieve the English fact');
	assert.match(await ask('service endpoint'), /7777/, 'model search aliases must work in the real Bun host');
	assert.match(await ask('继续'), /7777/, 'actual active user context must resolve a followup');
	assert.match(await ask('数据库相关记忆你还能记得吗？'), /7777/, 'conversational framing must not dilute the subject');
	assert.match(await ask('Do you still remember our database discussion?'), /7777/);
	assert.match(await ask('端口呢？'), /7777/, 'a new facet must inherit the database topic');
	assert.match(await ask('继续'), /7777/, 'chained followups must retain the subject and focus');
	assert.equal(await ask('What do you remember about narwhals?'), '');
	assert.equal(await ask('继续'), '', 'an unknown subject must not fall back to the previous matched topic');
	// The way work is actually asked for: a task, not a question aimed at the memory. Relevance used to
	// be the share of the prompt one record explained, so describing the task at all sank every record
	// below the floor and a real session never saw an injection.
	assert.match(await ask('Please wire up the new reporting job: it opens a database connection to the staging service, retries on failure, and logs which port it used.'),
		/7777/, 'an ordinary task prompt must recall the record it engages, not only a short question');
	send({ type: 'prompt', message: '/memory explain' });
	await waitFor(() => output.includes('Last automatic recall snapshot'), "/memory explain output containing 'Last automatic recall snapshot'");
	assert.equal(await ask('Kubernetes networking'), '');
	assert.equal(await ask('继续'), '', 'topic switch must not revive the old database topic');
	send({ type: 'prompt', message: '/memory status' });
	await waitFor(() => output.includes('Recall: all origins') && output.includes('SQLite ok'), "/memory status output containing 'Recall: all origins' and 'SQLite ok'");
	send({ type: 'prompt', message: `/memory forget ${active[0].id}` });
	await waitFor(() => store.readMemories().every((m) => m.status === 'forgotten'), '/memory forget to retire all memories');
	assert.equal(await ask('What is the database port?'), '');
	assert.equal(requests.filter((r) => r.semantic).length, 2);
	assert.equal(requests.filter((r) => !r.semantic).length, 17);

	// Real local Git commit + intentionally failed push, not an assistant-only success claim.
	execFileSync('git', ['-c', 'core.hooksPath=/dev/null', 'init', '-b', 'main'], { cwd: projectB, env: { ...fixtureEnv, HOME: dir }, stdio: 'pipe' });
	writeFileSync(join(projectB, 'fixture.txt'), 'Synthetic test data only.\n');
	store.capture({ id: 'fixture-state', scope: realpathSync(projectB), kind: 'summary', content: '## Progress\n- Fixture changes are not committed or pushed.', createdAt: new Date().toISOString() });
	store.finishEvolution(store.beginEvolution('fixture-state'), [], 'fixture-seed');
	const oldProgress = store.readMemories().find((m) => m.kind === 'project_state' && m.status !== 'forgotten');
	await ask('Commit fixture changes and push them.');
	await waitFor(() => store.readMemories().some((m) => m.sourceEntryId.startsWith('progress:') && m.status !== 'forgotten'), 'progress-sourced memory recording commit/push status');
	assert.equal(store.readMemories().find((m) => m.id === oldProgress.id).status, 'forgotten');
	const progressDigest = await ask('Fixture commit push status?');
	assert.match(progressDigest, /commit created; push pending/);
	assert.ok(!progressDigest.includes('are not committed'));
	assert.equal(requests.filter((r) => r.semantic).length, 3);
	assert.equal(requests.filter((r) => !r.semantic).length, 20);
	store.capture({ id: 'facet-fixture', scope: '/synthetic-other-origin', kind: 'summary', content: '## Critical Context\n- SQLite 数据库认证使用本地凭据。\n- SQLite 数据库超时是 10 秒。\n- PostgreSQL 数据库认证使用独立账户。', createdAt: new Date().toISOString() });
	store.finishEvolution(store.beginEvolution('facet-fixture'), [], 'fixture-seed');
	await ask('SQLite 数据库');
	const authDigest = await ask('认证呢？');
	assert.match(authDigest, /本地凭据/); assert.ok(!authDigest.includes('独立账户')); assert.ok(!authDigest.includes('10 秒'));
	const timeoutDigest = await ask('超时呢？');
	assert.match(timeoutDigest, /10 秒/); assert.ok(!timeoutDigest.includes('凭据'));
	assert.match(await ask('继续'), /10 秒/);
	assert.equal(requests.filter((r) => r.semantic).length, 3, 'ordinary recall questions must not spend a learning call');
	// New evidence labels, explicit feedback, and a real mid-task recall tool round trip.
	assert.match(progressDigest, /tool_observation\/model/);
	const beforeLookup = store.readMemories(); const beforeHistory = store.history();
	await ask('Use the recall tool fixture.');
	const lookup = requests.at(-1).toolResult;
	assert.equal(typeof lookup, 'string', `Recall tool round trip missing: ${output.slice(-6000)}`);
	assert.match(lookup, /本地凭据/); assert.match(lookup, /summary\/local/); assert.ok(Buffer.byteLength(lookup) <= 2048);
	assert.deepEqual(store.readMemories(), beforeLookup); assert.deepEqual(store.history(), beforeHistory);
	assert.equal(requests.filter(r => r.semantic).length, 3, 'read-only tool must not trigger paid evolution');
	const authMemory = store.readMemories().find(m => m.content.includes('SQLite 数据库认证'));
	send({ type: 'prompt', message: `/memory feedback ${authMemory.id} useful` });
	await waitFor(() => store.readMemories().find(m => m.id === authMemory.id).feedback?.utility?.verdict === 'useful', `/memory feedback recording 'useful' on ${authMemory.id}`);
	assert.equal(store.readMemories().find(m => m.id === authMemory.id).updatedAt, authMemory.updatedAt);
	await ask(`记忆 ${authMemory.id} 错误。`);
	await waitFor(() => store.readMemories().find(m => m.id === authMemory.id).status === 'conflicted', `memory ${authMemory.id} to become conflicted after error feedback`);
	assert.equal(await ask('SQLite 数据库认证'), '');
	assert.equal(requests.filter(r => r.semantic).length, 3, 'exact-ID feedback is local, not another model call');
	assert.match(store.status(), new RegExp(`schema ${SCHEMA_VERSION}`));

	const callsBeforePipeline = requests.filter(r => r.semantic).length;
	await ask('Our priorities are automatic evolution, relevant injection and automatic recall.');
	await waitFor(() => store.readMemories().some(m => m.kind === 'preference' && m.content.includes('prioritizes automatic evolution')), "preference memory containing 'prioritizes automatic evolution'");
	assert.equal(requests.filter(r => r.semantic).length, callsBeforePipeline+1, 'natural requirements learn without a remember cue');
	writeFileSync(join(projectB, 'long-fixture.txt'), 'Synthetic long work fixture.\n');
	store.capture({ id: 'long-state', scope: realpathSync(projectB), kind: 'summary', content: '## Progress\n- project-b long-work-fixture commit and push pending; full acceptance remains open.', createdAt: '2020-01-01T00:00:00Z' });
	store.finishEvolution(store.beginEvolution('long-state'), [], 'fixture-seed');
	const longOld = store.readMemories().find(m => m.sourceEntryId === 'long-state');
	await ask('Continue long-work-fixture.');
	await waitFor(() => store.readMemories().find(m => m.id === longOld.id).status === 'forgotten', `long-work memory ${longOld.id} to be retired`);
	const longDigest = await ask('project-b long-work-fixture');
	assert.match(longDigest, /commit created; push pending/); assert.match(longDigest, /acceptance remains open/);
	assert.equal(requests.filter(r => r.semantic).length, callsBeforePipeline+2);
	send({ type: 'prompt', message: '/memory learning' });
	await waitFor(() => output.includes('Last learning capture') && output.includes('changedRecords='), "/memory learning output containing 'Last learning capture' and 'changedRecords='");
	// Export and backup from the running host: a readable snapshot and an exact database copy.
	send({ type: 'prompt', message: '/memory export' });
	await waitFor(() => output.includes('Exported '), "/memory export confirmation");
	const exported = JSON.parse(readFileSync(join(stateDir, 'exports', readdirSync(join(stateDir, 'exports'))[0]), 'utf8'));
	assert.equal(exported.memories.length, store.readMemories().length); assert.ok(exported.events.length >= store.history().length);
	send({ type: 'prompt', message: '/memory backup' });
	await waitFor(() => output.includes('Backed up the whole database'), "/memory backup confirmation");
	const backup = openDatabase(join(stateDir, 'backups', readdirSync(join(stateDir, 'backups'))[0]));
	try { assert.equal(Number(backup.prepare('SELECT COUNT(*) AS n FROM memories').get().n), store.readMemories().length); } finally { backup.close(); }

	// After a real compaction the turn that named the topic is no longer a context entry; a vague
	// follow-up must still inherit it from the active branch, not fall back to every port on record.
	store.capture({ id: 'compaction-fixture', scope: '/synthetic-compaction-origin', kind: 'summary', content: '## Critical Context\n- SQLite 数据库端口是 5433。\n- PostgreSQL 数据库端口是 5434。', createdAt: new Date().toISOString() });
	store.finishEvolution(store.beginEvolution('compaction-fixture'), [], 'fixture-seed');
	assert.match(await ask('SQLite 数据库'), /5433/);
	assert.match(await ask('继续'), /5433/);
	const compaction = await rpc({ type: 'compact' });
	const branch = (await rpc({ type: 'get_entries' })).entries;
	const redisTurn = branch.findLast((e) => e.type === 'message' && e.message.role === 'user' && text(e.message.content) === 'SQLite 数据库');
	assert.ok(branch.findIndex((e) => e.id === compaction.firstKeptEntryId) > branch.indexOf(redisTurn), 'the topic turn must actually be summarized away');
	const afterCompaction = await ask('端口呢？');
	assert.match(afterCompaction, /5433/, 'a follow-up after compaction must inherit the summarized topic');
	assert.doesNotMatch(afterCompaction, /5434/, 'the summarized topic must still exclude the other port');
	// A second compaction on the same branch is a later version of the first (Pi compaction is
	// iterative): the open state it resolves is retired, pointing at its successor, from the branch
	// the real host reports.
	await ask('Continue the synthetic rollout.');
	await rpc({ type: 'compact' });
	await waitFor(() => store.readMemories().some((m) => m.content.includes('approved after review')), 'second compaction to be captured');
	const waitingState = store.readMemories().find((m) => m.content.includes('waiting on review'));
	const approvedState = store.readMemories().find((m) => m.content.includes('approved after review'));
	assert.equal(waitingState?.status, 'forgotten', 'the earlier version\'s open state is superseded');
	assert.equal(waitingState.supersededBy, approvedState.id);
	assert.match(store.history().find((e) => e.reason.includes('earlier versions superseded=1'))?.reason ?? '', /^Capture compact:/);

	// A persisted failure is picked up on startup, then a malformed response retries
	// on the real recurring timer with no user prompt or /memory evolve command.
	// Background learning waits for Pi to report itself idle, so the second compaction's source may
	// still be in flight here. Stopping Pi now would cancel it and replay it first on the next start,
	// one source per tick, ahead of the fixture this step times; let the queue drain first.
	await waitFor(() => {
		const db = openDatabase(join(stateDir, 'memory.sqlite'));
		try { return Number(db.prepare("SELECT COUNT(*) AS n FROM sources WHERE state IN ('pending','running')").get().n) === 0; } finally { db.close(); }
	}, 'background learning to finish before the restart');
	await stopChild();
	store.capture({ id: 'recovery-fixture', kind: 'user', scope: '/other-origin', content: 'Remember SQLite storage.', createdAt: new Date().toISOString() });
	store.failEvolution(store.beginEvolution('recovery-fixture'), 'timeout', Date.now() - 120_000);
	await startChild(projectA);
	await waitFor(() => store.status().includes('invalid_output'), "recovered store status to include 'invalid_output' after startup replay");
	assert.equal(recoveryCalls, 1);
	// The extension is running and may hold the write lock; openDatabase applies the store's own wait.
	const db = openDatabase(join(stateDir, 'memory.sqlite'));
	try { db.exec("UPDATE sources SET retry_at=0 WHERE id='recovery-fixture'"); } finally { db.close(); }
	await waitFor(() => recoveryCalls === 2 && !store.status().includes('failed='), 'second recovery attempt to succeed on the recurring timer', 25_000);
	assert.match(store.status(), /retrying=0, paused=0/);
	// Dreaming through the real host: preview spends nothing; a run merges a settled related pair, its
	// undo restores both, and the next run does not redo what the user undid.
	const settled = new Date(Date.now() - 86_400_000).toISOString();
	const zephyr = ['[done] Zephyr release notes drafted for version 2 rollout plan', '[done] Zephyr release notes drafted for the rollout plan, then reviewed by docs'].map((content, i) => ({
		id: fingerprint(`zephyr:${i}`), kind: 'project_state', content, scope: '/dream-origin', sourceEntryId: 'compact:dream-fixture:a', createdAt: settled, updatedAt: settled,
		revision: 1, layer: 'durable', status: 'provisional', evidence: { basis: 'summary', method: 'local', sourceId: 'compact:dream-fixture:a', at: settled } }));
	const seedDb = openDatabase(join(stateDir, 'memory.sqlite'));
	try { for (const m of zephyr) seedDb.prepare('INSERT INTO memories VALUES (?,?,?,?)').run(m.id, m.scope, fingerprint(m.content), JSON.stringify(m)); } finally { seedDb.close(); }
	const zephyrStatus = () => zephyr.map((m) => store.readMemories().find((r) => r.id === m.id)?.status).join(',');
	const dreamsBefore = dreamCalls;
	send({ type: 'prompt', message: '/memory dream preview' });
	await waitFor(() => output.includes('Dream preview (no model call, nothing changed)'), '/memory dream preview');
	assert.equal(dreamCalls, dreamsBefore, 'preview makes no model call');
	send({ type: 'prompt', message: '/memory dream' });
	await waitFor(() => /Dream run [a-f0-9]{8}: 1 group\(s\): merged 2→1/u.test(output), '/memory dream report with the merge');
	assert.equal(store.dreamRuns(1).length, 1);
	assert.match(zephyrStatus(), /^(forgotten,provisional|provisional,forgotten)$/u);
	send({ type: 'prompt', message: '/memory dream undo' });
	await waitFor(() => /undid 1 change group\(s\)\./u.test(output), '/memory dream undo');
	assert.equal(zephyrStatus(), 'provisional,provisional');
	const callsAfterUndo = dreamCalls;
	send({ type: 'prompt', message: '/memory dream' });
	await waitFor(() => store.dreamRuns(5).length === 2, 'second dream run');
	assert.equal(zephyrStatus(), 'provisional,provisional', 'an undone merge is not redone');
	assert.equal(dreamCalls, callsAfterUndo, 'nothing left to send');
	send({ type: 'prompt', message: '/memory status' });
	await waitFor(() => output.includes('Dreaming: last run'), 'dreaming status line');
	assert.equal(output.includes('extension_error'), false);
	await stopChild();

	// The resident block through the real host, on a store of its own with two habits in the profile, both said
	// again since they joined it, and no dream.json: it is on by default, stands in every prompt of the session, and after a compaction the
	// person's own turns go to learning, which keeps a quote for what they said and none for what they did not.
	const blockAgent = join(dir, 'agent-block'), blockState = join(blockAgent, 'agent-suite', 'memory-evolution'), projectC = join(dir, 'project-c');
	for (const path of [blockAgent, projectC]) mkdirSync(path, { recursive: true });
	for (const file of ['models.json', 'settings.json']) writeFileSync(join(blockAgent, file), readFileSync(join(agentDir, file)));
	const habits = [{ statement: 'Run the full check before opening a pull request', match: /check/iu }, { statement: 'Use pnpm for installs', match: /pnpm/iu }];
	const dreamBlock = (into) => runDream(into, { model: { provider: 'fake', id: 'model' } }, AbortSignal.timeout(5000), { policy: DEFAULT_DREAM_POLICY, manual: true, complete: async (_ctx, prompt, input) => {
		if (prompt === ENTRY_PROMPT) return { model: 'fake/model', text: passEntries(input, habits.map((h) => h.match)) };
		if (prompt !== HABIT_PROMPT) return { model: 'fake/model', text: '{"operations":[]}' };
		const { records, habits: known = [] } = JSON.parse(input);
		return { model: 'fake/model', text: JSON.stringify({ single: [], patterns: habits.map((h) => ({ statement: h.statement, same: known.find((k) => k.statement === h.statement)?.id ?? null,
			cites: records.filter((r) => h.match.test(r.content)).map((r) => r.id), assistantSaid: [], replaces: null, category: 'process' })).filter((p) => p.cites.length) }) };
	} });
	const seedBlock = new MemoryStore(blockState);
	try {
		const scope = realpathSync(projectC), ago = (days) => new Date(Date.now() - days * 86_400_000).toISOString();
		for (let d = 96; d > 89; d--) seedBlock.capture({ id: `user:w${d}:x`, scope, kind: 'user', content: 'go on', createdAt: ago(d) });
		for (const [session, d] of [['s1', 50], ['s2', 42], ['s3', 35]]) seedBlock.capture({ id: `compact:${session}:${d}`, scope, kind: 'summary', content: `## Constraints & Preferences\n- Run the check before a PR (${session}).\n- Install with pnpm (${session}).`, createdAt: ago(d) });
		// They joined before the last session; today's run leaves none due while Pi is running.
		await earlier(36, () => dreamBlock(seedBlock));
		await dreamBlock(seedBlock);
		assert.equal(seedBlock.readMemories().filter((m) => m.profile).length, 2, 'fixture: two habits in the profile');
	} finally { seedBlock.close(); }
	const blockDb = (fn) => { const db = openDatabase(join(blockState, 'memory.sqlite')); try { return fn(db); } finally { db.close(); } };
	blockDb((db) => db.exec("UPDATE sources SET state='done'"));
	block = { systems: [], learned: [] };
	await startChild(projectC, blockAgent);
	const firstTurn = 'Fix the login bug, and run the full check before opening the pull request please.';
	await ask(firstTurn);
	await ask('Looks fine, go on.');
	await rpc({ type: 'compact' });
	await ask('What is left?');
	assert.equal(block.systems.length, 3);
	for (const system of block.systems) {
		const at = system.indexOf(RESIDENT_HEADER);
		assert.ok(at > 0 && at === block.systems[0].indexOf(RESIDENT_HEADER), 'the block stands after the host\'s own prompt, at the same place on every prompt, after the compaction too');
		assert.deepEqual(system.slice(at + RESIDENT_HEADER.length).split('\n').slice(0, 2).sort(), ['- Run the full check before opening a pull request (this project, inferred)', '- Use pnpm for installs (this project, inferred)']);
	}
	await waitFor(() => block.learned.some((l) => l.kind === 'summary'), 'the summary to be learned from');
	const learned = block.learned.find((l) => l.kind === 'summary');
	assert.ok(learned.turns?.includes(firstTurn), `the person's own turns go with the summary: ${JSON.stringify(learned.turns)}`);
	assert.ok(learned.asksForQuotes, 'and only then is a quote asked for');
	await waitFor(() => blockDb((db) => Number(db.prepare("SELECT COUNT(*) AS n FROM sources WHERE state IN ('pending','running')").get().n)) === 0, 'learning to finish');
	const blockStore = new MemoryStore(blockState);
	try {
		const quoted = (word) => blockStore.readMemories().find((m) => m.kind === 'preference' && !m.habit && m.content.startsWith('The user wants') && word.test(m.content))?.quotes?.map((q) => q.text);
		assert.deepEqual(quoted(/full check/u), ['run the full check before opening the pull request'], 'said in this session: kept');
		assert.equal(quoted(/pnpm/u), undefined, 'never said there: the model\'s quote is dropped');
		await dreamBlock(blockStore);
	} finally { blockStore.close(); }
	assert.equal(blockDb((db) => Number(db.prepare("SELECT COUNT(*) AS n FROM sources WHERE json_extract(data,'$.turns') IS NOT NULL").get().n)), 0, 'the turns are gone once learned from');
	send({ type: 'prompt', message: '/memory status' });
	await waitFor(() => output.includes('Resident block so far: shown in 1 session(s); a line it showed came up again in the same session 2 time(s), your own words found in 1 of them'), '/memory status line about the block');
	assert.equal(output.split('Your habits now stand in front of every session (2 lines here').length, 2, 'said once, over three prompts');
	assert.equal(output.includes('extension_error'), false);
	await stopChild();

	// K13: what another extension sends, in a session that is saved. Who sent a message is not in the session, so the
	// next Pi process must know it from the store: after a restart, and in a fork, which is another session.
	relayed = 'Always use npm to install packages in the Atlas repository';
	const relayAgent = join(dir, 'agent-relay'), relayState = join(relayAgent, 'agent-suite', 'memory-evolution'), projectD = join(dir, 'project-d'), sessions = join(dir, 'sessions'), extension = join(dir, 'relay.ts');
	for (const path of [relayAgent, projectD]) mkdirSync(path, { recursive: true });
	for (const file of ['models.json', 'settings.json']) writeFileSync(join(relayAgent, file), readFileSync(join(agentDir, file)));
	writeFileSync(extension, "export default (pi) => { pi.registerCommand('relay', { description: 'Sends the text as a user message', handler: async (args) => { pi.sendUserMessage(args); } }); };\n");
	const relayStore = (fn) => { const into = new MemoryStore(relayState); try { return fn(into); } finally { into.close(); } };
	relayStore((into) => {
		into.capture({ id: 'user:before:1:x', scope: realpathSync(projectD), kind: 'user', content: `${relayed}.`, createdAt: new Date(Date.now() - 60_000).toISOString() });
		into.finishEvolution(into.beginEvolution('user:before:1:x'), [{ kind: 'preference', content: relayed }], 'memory-test/memory-test');
		into.act(into.readMemories()[0].id, 'forget');
	});
	const relay = (...more) => startChild(projectD, relayAgent, ['--session-dir', sessions, '-e', extension, ...more]);
	/** Compacts, and tells whether the forgotten line is back and whether the summary is of a session nobody typed in. */
	const compacted = async () => {
		const { sessionId } = await rpc({ type: 'get_state' });
		const db = openDatabase(join(relayState, 'memory.sqlite'));
		try {
			const filed = () => db.prepare('SELECT id, state, data FROM sources WHERE id LIKE ? ORDER BY rowid DESC').all(`compact:${sessionId}:%`);
			const last = filed()[0]?.id;
			await rpc({ type: 'compact' });
			await waitFor(() => filed()[0]?.id !== last && filed()[0]?.state === 'done', 'the summary to be learned from');
			return [relayStore((into) => into.readMemories().some((m) => m.content.includes('npm') && m.status !== 'forgotten')), JSON.parse(filed()[0].data).automated === true];
		} finally { db.close(); }
	};
	await relay();
	await ask(`/relay Fix the footer. ${relayed}.`);
	await ask('/relay Go on.');
	const { sessionFile } = await rpc({ type: 'get_state' });
	await stopChild();
	await relay('--fork', sessionFile);
	assert.deepEqual(await compacted(), [false, true], 'a fork: what the extension sent is not the person saying it again, and nobody typed there');
	await stopChild();
	await relay('--session', sessionFile);
	assert.deepEqual(await compacted(), [false, true], 'the same session, Pi started again');
	await ask(`${relayed}, as before.`);
	await ask('/relay Go on.');
	await stopChild();
	await relay('--session', sessionFile);
	assert.deepEqual(await compacted(), [true, false], 'the person typed it there, before another restart');
	assert.equal(output.includes('extension_error'), false);
	console.log('PASS: the resident block on by default, in every prompt, with the person\'s own turns learned from after a compaction, background learning usage in session totals (Pi 1.8+), post-compaction follow-ups, summary versioning across real compactions, dreaming merge/undo/no-redo on a real host, export and backup from a running host, natural requirement capture, early commit/push evidence after 12 diagnostics, project-name update nomination, partial acceptance preserved, learning diagnostics, evidence labels, feedback/quarantine without paid learning, read-only memory_recall round trip, real Pi model/auth, cross-session recall, natural-language questions, multi-hop focus/subject matching, unknown-topic barriers, what another extension sent known after a restart and in a fork, explain diagnostics, no recall-time learning calls, topic switch, provenance, forget, tool-backed progress update, failed push not called success, automatic startup/timer recovery, no approval.');
} finally {
	store?.close();
	await stopChild();
	server.closeAllConnections();
	if (server.listening) await new Promise((resolve) => server.close(resolve));
	rmSync(dir, { recursive: true, force: true });
}
