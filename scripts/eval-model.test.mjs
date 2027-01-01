import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { generateSummary } from '@earendil-works/pi-coding-agent';
import { keyOf, Pending, purposeOf, Recorder, sha256 } from './eval-model/adapter.ts';
import { acceptVersion, AGENT_FILE, collect, collectLog, limits, manifestNow, manifestOf, placeholder, prepare, spent } from './eval-model/dispatch.ts';
import { agentRuns } from './eval-model/agent-log.ts';
import { load, save } from './eval-model/save.ts';
import { discard, wordHits } from './eval-model/tainted.ts';
import { usage } from './eval-model/usage.ts';
import { HABIT_PROMPT, HABIT_SESSIONS } from '../src/memory/patterns.ts';

// T12 convention 1 (design doc rev 135, 140): every model call is recorded and replayed by the hash of its
// exact text; a call without a reply stops the run; replies come back only through the checks below.
const handOut = (dir, options = {}, truth = []) => prepare(dir, truth, options);
const CLIENT = '2.1.355-ccs.sha1';
const run = (fn) => { const dir = mkdtempSync(join(tmpdir(), 'pme-eval-model-')); try { return fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); } };

test('a call with no reply is written down once and stops the run; a reply on file is returned as it is', () => run((dir) => {
	const r = new Recorder(dir);
	assert.throws(() => r.ask('learning', 'S', 'I'), Pending);
	assert.throws(() => r.ask('learning', 'S2', 'I2'), (e) => e instanceof Pending && e.key === keyOf('S', 'I'), 'stalled: nothing more is asked');
	assert.deepEqual(r.pending().map((c) => [c.key, c.system, c.input]), [[keyOf('S', 'I'), 'S', 'I']]);
	writeFileSync(join(dir, 'replies', `${keyOf('S', 'I')}.json`), JSON.stringify({ key: keyOf('S', 'I'), purpose: 'learning', model: 'm', text: 'R' }));
	const again = new Recorder(dir);
	assert.equal(again.ask('learning', 'S', 'I').text, 'R');
	assert.deepEqual(again.pending(), [], 'answered: no longer pending');
	assert.equal(purposeOf(HABIT_PROMPT), 'habits');
}));

test('handing out: refused while truth labels are on disk; the request carries the wrapper and the call verbatim', () => run((dir) => {
	assert.throws(() => new Recorder(dir).ask('learning', 'SYS\nline', 'IN {"x":1}'), Pending);
	const truth = join(dir, 'truth.json');
	writeFileSync(truth, '{}');
	assert.throws(() => handOut(dir, {}, [truth]), /truth labels are on disk/u);
	rmSync(truth);
	const [one] = handOut(dir, {}, [truth]);
	const text = readFileSync(one.request, 'utf8');
	assert.ok(text.startsWith(readFileSync(new URL('./eval-model/WRAPPER.md', import.meta.url), 'utf8')));
	assert.ok(text.includes('===== SYSTEM =====\nSYS\nline\n===== INPUT =====\nIN {"x":1}\n===== END ====='));
	assert.ok(text.endsWith(`Reply path: ${one.answer}\nKey: ${one.key}\n`));
}));

test('taking replies back: only a fresh, non-empty reply from a subagent that ended with done <key>; the rest is answered again', () => run((dir) => {
	for (const [s, i] of [['A', '1'], ['B', '2'], ['C', '3'], ['D', '4']]) assert.throws(() => new Recorder(dir).ask('learning', s, i), Pending);
	const handed = handOut(dir);
	assert.equal(handed.length, 4);
	const [a, b, c, d] = handed;
	writeFileSync(a.answer, 'reply A');
	writeFileSync(b.answer, 'reply B');
	writeFileSync(c.answer, '  \n');
	writeFileSync(d.answer, 'reply D');
	utimesSync(d.answer, new Date(0), new Date(0));
	const result = collect(dir, [
		{ key: a.key, done: `done ${a.key}`, tokens: 1234 },
		{ key: b.key, done: `done ${a.key}`, tokens: 1 },
		{ key: c.key, done: `done ${c.key}`, tokens: 1 },
		{ key: d.key, done: `done ${d.key}`, tokens: 1 },
	]);
	assert.deepEqual(result.taken, [a.key]);
	assert.deepEqual(result.voided.map((v) => v.why), [`ended with "done ${a.key}"`, 'empty reply', 'reply file older than the hand-out']);
	assert.ok(!existsSync(b.answer) && !existsSync(c.answer) && !existsSync(d.answer), 'thrown away');
	assert.deepEqual(new Recorder(dir).pending().map((p) => p.key).sort(), [b.key, c.key, d.key].sort());
	const [line] = readFileSync(join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
	const call = JSON.parse(readFileSync(join(dir, 'pending', `${a.key}.json`), 'utf8'));
	assert.deepEqual(line, { key: a.key, purpose: 'learning', system: sha256(call.system), input: sha256(call.input), reply: sha256('reply A'), model: manifestNow().model, tokens: 1234, modelFrom: 'dispatch' }, 'without the log, the model is the one asked for, and said to be unchecked');
}));

test('Pi\'s own summary call goes through the recorder: its prompt as Pi builds it, the reply as the summary', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-eval-model-'));
	try {
		const messages = [{ role: 'user', content: 'Add a retry to the upload step.', timestamp: 1 }, { role: 'assistant', content: [{ type: 'text', text: 'Added a retry with backoff.' }], timestamp: 2 }];
		const model = { provider: 'eval', id: 'stand-in', api: 'eval', reasoning: false };
		const summarize = (r) => generateSummary(messages, model, 0, undefined, undefined, undefined, undefined, undefined, undefined, r.streamFn);
		await assert.rejects(summarize(new Recorder(dir)), Pending);
		const [call] = new Recorder(dir).pending();
		assert.equal(call.purpose, 'summary');
		assert.match(call.system, /^You are a context summarization assistant\./u);
		assert.match(call.input, /^<conversation>\n\[User\]: Add a retry to the upload step\./u);
		writeFileSync(join(dir, 'replies', `${call.key}.json`), JSON.stringify({ key: call.key, purpose: 'summary', model: 'm', text: '## Goal\nRetry uploads.' }));
		assert.equal(await summarize(new Recorder(dir)), '## Goal\nRetry uploads.');
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a subagent that made more tool calls than reading its request and writing its reply is not taken', () => run((dir) => {
	assert.throws(() => new Recorder(dir).ask('learning', 'S', 'I'), Pending);
	const [one] = handOut(dir);
	writeFileSync(one.answer, 'reply');
	assert.throws(() => collect(dir, [{ key: one.key, done: `done ${one.key}` }]), /has no "tokens"/u, 'its cost counts towards the stop');
	assert.deepEqual(collect(dir, [{ key: one.key, done: `done ${one.key}`, tokens: 1, tools: 4 }]).voided.map((v) => v.why), ['used 4 tools, more than reading its request and writing its reply']);
}));

// T12 convention 9: which model answered, and what the subagent did, come from the session's event log. A reply
// is by default what the file holds, as when its subagent wrote it and nobody touched it since.
const page = (dir, name, agents, to = dir) => {
	const made = manifestOf(dir), data = [], writer = made.agent === 'eval-answer' ? 'Write' : 'Edit';
	let n = 0;
	const push = (kind, body) => data.push({ created_at: new Date(Date.now() + n).toISOString(), [kind]: { uuid: `${name}-${n++}`, internal_anthropic_catchall: body } });
	// A turn's start names the Claude Code that runs it; `{ init: null }` is a page that does not reach back to one.
	for (const a of agents[0].init === undefined ? [{ init: CLIENT }, ...agents] : agents) {
		if (a.init === null) continue;
		if (a.init) { push('system', { subtype: 'init', claude_code_version: a.init }); continue; }
		push('system', { subtype: 'task_started', task_id: a.id, subagent_type: a.type ?? made.agent, prompt: `Read ${a.request} and do what it says.` });
		const now = readFileSync(a.answer, 'utf8');
		const tools = a.tools ?? [['Read', a.request], ...(writer === 'Edit' ? [['Read', a.answer]] : []), [writer, a.answer]];
		for (const [tool, path, input = {}] of tools) push('assistant', { agent_id: a.id, message: { model: a.model ?? made.model, content: [{ type: 'tool_use', name: tool,
			input: { file_path: path, ...(tool === 'Write' ? { content: now } : tool === 'Edit' ? { old_string: placeholder(a.key), new_string: now } : {}), ...input } }] } });
		push('assistant', { agent_id: a.id, message: { model: a.model ?? made.model, content: [{ type: 'tool_use', name: 'SubagentHandback', input: { message: 'x' } }] } });
		push('system', { subtype: 'task_notification', task_id: a.id, status: a.status ?? 'completed', usage: { total_tokens: 20_000, tool_uses: a.count ?? tools.length }, handback_report: { text: a.last ?? `Answered.\n\ndone ${a.key}` } });
	}
	const file = join(to, `${name}.txt`);
	writeFileSync(file, JSON.stringify({ ccr: { data } }));
	return file;
};
const handOutAll = (dir, names, options) => {
	for (const s of names) assert.throws(() => new Recorder(dir).ask('learning', s, 'x'), Pending);
	return Object.fromEntries(handOut(dir, options).map((h) => [JSON.parse(readFileSync(join(dir, 'pending', `${h.key}.json`), 'utf8')).system, h]));
};
const whyOf = (result, by) => Object.fromEntries(result.voided.map((v) => [Object.keys(by).find((s) => by[s].key === v.key), v.why]));

test('taking replies back by the event log: the manifest\'s agent and model, its own request and reply file and nothing else, or it is answered again', () => run((dir) => {
	const names = ['good', 'model', 'agent', 'other', 'twice', 'unread', 'last', 'stopped', 'cut', 'absent'], by = handOutAll(dir, names);
	for (const s of names) writeFileSync(by[s].answer, `reply ${s}`);
	const of = (s, more = {}) => ({ id: `agent-${s}`, ...by[s], ...more });
	const file = page(dir, 'p1', [of('good'), of('model', { model: 'claude-other' }), of('agent', { type: 'general-purpose' }),
		of('other', { tools: [['Read', by.other.request], ['Read', '/etc/hosts'], ['Write', by.other.answer]] }), of('twice', { tools: [['Read', by.twice.request], ['Write', by.twice.answer], ['Write', by.twice.answer]] }),
		of('unread', { tools: [['Write', by.unread.answer]] }), of('last', { last: 'I could not do it.' }), of('stopped', { status: 'killed', count: 7 }), of('cut', { count: 3 })]);
	const result = collectLog(dir, [file]);
	assert.deepEqual(result.taken, [by.good.key]);
	const { model, agent } = manifestNow();
	assert.deepEqual(whyOf(result, by), { model: `answered by claude-other, not ${model}`, agent: `ran as general-purpose, not ${agent}`, other: 'used Read on /etc/hosts', twice: 'wrote 2 times',
		unread: 'never read its request', last: 'ended with "I could not do it."', stopped: 'its subagent ended as killed' });
	assert.ok(result.voided.every((v) => v.tokens === 20_000), 'what a thrown-away reply cost is kept');
	assert.deepEqual(result.waiting.sort(), [by.cut.key, by.absent.key].sort(), 'not whole in the pages, or not in them: neither taken nor thrown away');
	assert.ok(existsSync(by.cut.answer) && !existsSync(by.model.answer));
	const line = JSON.parse(readFileSync(join(dir, 'calls.jsonl'), 'utf8').trim());
	assert.deepEqual([line.model, line.modelFrom, line.agent, line.client, line.tokens], [model, 'log', 'agent-good', CLIENT, 20_000]);
	// The same page read again, as the runbook says to while a call waits: what was thrown away is not thrown away twice.
	const again = collectLog(dir, [file]);
	assert.deepEqual([again.taken, again.voided, again.waiting.sort()], [[], [], [by.cut.key, by.absent.key].sort()]);
	// Handed out again, a call's earlier subagent no longer counts.
	assert.equal(agentRuns([file]).length, 9);
}));

test('a reply thrown away beside one still waiting, by the command the runbook gives: counted once, and handed out again once the other is in', () => run((dir) => {
	const run = join(dir, 'run'), calls = join(run, 'calls'), kept = join(dir, 'kept');
	const round = (...more) => { const r = spawnSync(process.execPath, ['--no-warnings', new URL('./eval-model/round.ts', import.meta.url).pathname, '--line', '4', '--dir', run, '--save', kept, '--most', '2', ...more], { encoding: 'utf8' }); return [r.status, r.stdout + r.stderr]; };
	assert.equal(round()[0], 0);
	const [good, bad] = JSON.parse(readFileSync(join(calls, 'out.json'), 'utf8')).map((key) => ({ id: key, key, request: join(calls, 'requests', `${key}.md`), answer: join(calls, 'answers', `${key}.txt`) }));
	for (const x of [good, bad]) writeFileSync(x.answer, 'a summary');
	const older = page(calls, 'older', [good], dir), newer = page(calls, 'newer', [{ ...bad, model: 'claude-other' }], dir);
	const [waits, first] = round('--log', newer);
	assert.equal(waits, 1);
	assert.match(first, /^taken 0, voided 1, waiting 1$/mu);
	const [code, text] = round('--log', `${newer},${older}`);
	assert.equal(code, 0, text);
	assert.match(text, /^taken 1, voided 0, waiting 0$/mu);
	assert.match(text, /^used so far: 1 taken, 1 voided, 40000 tokens/mu);
	assert.ok(text.includes(`Read ${bad.request} and do what it says.`), 'the one thrown away is handed out again');
}));

test('a reply file that is not what its subagent wrote is not taken, however it was changed after', () => run((dir) => {
	const by = handOutAll(dir, ['same', 'edited', 'swapped', 'spaced']);
	for (const s of Object.keys(by)) writeFileSync(by[s].answer, `reply ${s}\n`);
	const file = page(dir, 'p1', Object.keys(by).map((s) => ({ id: s, ...by[s] })));
	writeFileSync(by.edited.answer, 'reply edited, and one word more\n');
	writeFileSync(by.swapped.answer, 'reply same\n');
	writeFileSync(by.spaced.answer, 'reply spaced');
	const result = collectLog(dir, [file]), why = 'the reply file is not what its subagent wrote';
	assert.deepEqual(result.taken, [by.same.key]);
	assert.deepEqual(whyOf(result, by), { edited: why, swapped: why, spaced: why });
}));

test('the agent that only edits: a reply file of its own to replace the one line of, and that one edit is what is taken', () => run((dir) => {
	const names = ['good', 'part', 'theirs', 'left', 'beside', 'changed', 'wrote'], by = handOutAll(dir, names, { agent: 'statusline-setup' });
	for (const s of names) assert.equal(readFileSync(by[s].answer, 'utf8'), placeholder(by[s].key));
	assert.equal(new Set(names.map((s) => readFileSync(by[s].answer, 'utf8'))).size, names.length, 'another line for each call');
	const request = readFileSync(by.good.request, 'utf8');
	assert.ok(request.startsWith(readFileSync(new URL('./eval-model/WRAPPER-edit.md', import.meta.url), 'utf8')));
	assert.ok(request.includes('===== SYSTEM =====\ngood\n===== INPUT =====\nx\n===== END ====='));
	for (const s of names) if (s !== 'left') writeFileSync(by[s].answer, `reply ${s}`);
	const edit = (s, input) => [['Read', by[s].request], ['Read', by[s].answer], ['Edit', by[s].answer, input]];
	const file = page(dir, 'p1', [['good'], ['part', { tools: edit('part', { old_string: '(the reply to' }) }], ['theirs', { tools: edit('theirs', { old_string: placeholder(by.good.key) }) }],
		['left'], ['beside', { tools: [['Read', by.beside.request], ['Edit', by.good.answer]] }], ['changed', { tools: edit('changed', { new_string: 'another reply' }) }],
		['wrote', { tools: [['Read', by.wrote.request], ['Write', by.wrote.answer]] }]].map(([s, more = {}]) => ({ id: s, ...by[s], ...more })));
	const result = collectLog(dir, [file]), replaced = 'replaced something other than the one line it was given';
	assert.deepEqual(result.taken, [by.good.key]);
	assert.deepEqual(whyOf(result, by), { part: replaced, theirs: replaced, left: 'the line to replace is still there', beside: `used Edit on ${by.good.answer}`,
		changed: 'the reply file is not what its subagent wrote', wrote: `used Write on ${by.wrote.answer}` });
	assert.equal(new Recorder(dir).ask('learning', 'good', 'x').text, 'reply good');
}));

test('one run, one model, one agent and one definition: the first hand-out fixes them, and a run with older replies takes no new ones', () => run((dir) => {
	assert.throws(() => new Recorder(dir).ask('learning', 'S', 'I'), Pending);
	handOut(dir);
	const made = manifestOf(dir), wrapper = (name) => sha256(readFileSync(new URL(`./eval-model/${name}`, import.meta.url), 'utf8'));
	assert.deepEqual([made.model, made.agent, made.wrapper], ['claude-opus-5-6', 'eval-answer', wrapper('WRAPPER.md')]);
	const text = readFileSync(AGENT_FILE, 'utf8'), other = join(dir, 'other.md');
	assert.match(text, /^tools: Read, Write$/mu, 'nothing but reading its request and writing its reply');
	assert.match(text, /^omitClaudeMd: true$/mu, 'and nothing of this repo\'s instructions in what it sees');
	writeFileSync(other, text.replace(made.model, 'claude-other'));
	assert.throws(() => handOut(dir, { file: other }), /one run, one model/u);
	writeFileSync(other, `${text}\nOne more line.\n`);
	assert.throws(() => handOut(dir, { file: other }), /one run, one model/u, 'the same model, another definition');
	assert.throws(() => handOut(dir, { agent: 'statusline-setup' }), /one run, one model and one agent/u);
	assert.deepEqual(manifestOf(dir), made, 'a refusal changes nothing');
	handOut(dir);
	rmSync(join(dir, 'manifest.json'));
	handOut(dir, { agent: 'statusline-setup' });
	assert.deepEqual(manifestOf(dir), { model: made.model, agent: 'statusline-setup', wrapper: wrapper('WRAPPER-edit.md'), versions: made.versions }, 'no definition of ours to hash: the version stands for it');
	assert.equal(handOut(dir).length, 1, 'the run\'s own agent goes on without being named again');
	assert.equal(manifestOf(dir).agent, 'statusline-setup');
	assert.throws(() => handOut(dir, { agent: 'eval-answer' }), /one run, one model and one agent/u);
	rmSync(join(dir, 'manifest.json'));
	writeFileSync(join(dir, 'replies', `${keyOf('S', 'I')}.json`), '{}');
	assert.throws(() => handOut(dir), /no manifest/u);
}));

test('the Claude Code that answered comes from the log: named before the first reply is taken, another build of a release added by itself, another release only once agreed to', () => run((dir) => {
	const by = handOutAll(dir, ['a', 'b', 'c', 'd', 'e']), of = (s) => ({ id: s, ...by[s] }), versions = () => manifestOf(dir).versions;
	assert.deepEqual(versions(), [], 'nothing is known of it when calls are handed out');
	for (const s of Object.keys(by)) writeFileSync(by[s].answer, `reply ${s}`);
	const blind = collectLog(dir, [page(dir, 'blind', [{ init: null }, of('a')])]);
	assert.deepEqual([blind.taken, blind.clients, versions()], [[], [], []], 'no page names it: waiting');
	assert.ok(blind.waiting.includes(by.a.key) && existsSync(by.a.answer));
	assert.deepEqual(collectLog(dir, [page(dir, 'late', [{ init: null }, of('a'), { init: CLIENT }])]).taken, [], 'nor one that names only a later turn\'s');
	assert.deepEqual(collectLog(dir, [page(dir, 'first', [of('a')])]).taken, [by.a.key]);
	assert.deepEqual(versions(), [{ version: CLIENT, afterCalls: 0 }]);
	assert.deepEqual(collectLog(dir, [page(dir, 'long', [{ init: null }, of('b')])]).taken, [by.b.key], 'a later round may be far from its turn\'s start');
	assert.deepEqual(collectLog(dir, [page(dir, 'build', [{ init: '2.1.355-ccs.sha2' }, of('c')])]).taken, [by.c.key]);
	assert.deepEqual(versions(), [{ version: CLIENT, afterCalls: 0 }, { version: '2.1.355-ccs.sha2', afterCalls: 2 }], 'the same release, another build');
	// The release changes between two replies: what came before is taken, what came after waits.
	const both = page(dir, 'release', [{ init: CLIENT }, of('d'), { init: '2.1.356-ccs.sha3' }, of('e')]), split = collectLog(dir, [both]);
	assert.deepEqual([split.taken, split.voided, split.waiting], [[by.d.key], [], [by.e.key]]);
	assert.equal(manifestOf(dir).asked, '2.1.356-ccs.sha3');
	assert.throws(() => handOut(dir), /Claude Code was 2\.1\.355-ccs\.sha2 and is now 2\.1\.356-ccs\.sha3: ask architecture/u);
	acceptVersion(dir, 'architecture, 2026-12-22');
	assert.deepEqual(collectLog(dir, [both]).taken, [by.e.key]);
	assert.deepEqual(versions().at(-1), { version: '2.1.356-ccs.sha3', afterCalls: 4, approved: 'architecture, 2026-12-22' });
	assert.equal(manifestOf(dir).asked, undefined);
	assert.throws(() => acceptVersion(dir, 'again'), /no new Claude Code version is waiting/u);
	assert.deepEqual(spent(dir).clients, { [CLIENT]: 2, 'not shown': 1, '2.1.355-ccs.sha2': 1, '2.1.356-ccs.sha3': 1 });
}));

test('a run stops itself when its first call costs too much, or when it has used what it was approved for, thrown-away replies included', () => run((dir) => {
	const calls = join(dir, 'calls'), kept = join(dir, 'kept');
	mkdirSync(calls);
	const taken = (...tokens) => writeFileSync(join(calls, 'calls.jsonl'), tokens.map((n) => `${JSON.stringify({ tokens: n })}\n`).join(''));
	const rounds = (...lines) => writeFileSync(join(calls, 'rounds.jsonl'), lines.map((l) => `${JSON.stringify(l)}\n`).join(''));
	assert.deepEqual(limits('4', spent(calls)), { budget: 27_000_000 }, 'nothing used yet');
	taken(45_000, 90_000);
	assert.equal(limits('4', spent(calls)).stop, undefined);
	taken(45_001);
	assert.match(limits('4', spent(calls)).stop, /first call took 45001 tokens/u);
	rounds({ approved: 'architecture, 2026-12-22' });
	assert.equal(limits('4', spent(calls)).stop, undefined);
	taken(20_000, 26_900_000);
	rounds({ voided: [{ key: 'k', why: 'w', tokens: 80_000 }] });
	assert.deepEqual(spent(calls), { taken: 2, voided: 1, tokens: 27_000_000, first: 20_000, clients: { 'not shown': 2 }, approvals: [], groups: 0 });
	assert.equal(limits('4', spent(calls)).stop, undefined);
	rounds({ voided: [{ key: 'k', why: 'w', tokens: 80_001 }] }, { approved: 'architecture, 2026-12-22' });
	assert.match(limits('4', spent(calls)).stop, /used 27000001 tokens, more than the 27000000/u, 'an approval with no new limit does not lift this one');
	assert.deepEqual(limits('3', spent(calls)), { budget: 29_000_000 }, 'line 3 has its own');
	// The round itself stops there, before it runs anyone or hands anything out.
	const round = (...more) => spawnSync(process.execPath, ['--no-warnings', new URL('./eval-model/round.ts', import.meta.url).pathname, '--line', '4', '--dir', dir, '--save', kept, ...more], { encoding: 'utf8' });
	const { status, stdout } = round();
	assert.equal(status, 1);
	assert.match(stdout, /stopped: the run has used 27000001 tokens.*--approved "<who, when>" --budget <tokens>/u);
	assert.ok(!existsSync(join(dir, 'work')) && !existsSync(join(calls, 'manifest.json')));
	rounds({ voided: [{ key: 'k', why: 'w', tokens: 80_001 }] }, { approved: 'victor, 2026-12-22', budget: 60_000_000 });
	assert.deepEqual(limits('4', spent(calls)), { budget: 60_000_000 });
}));

test('a new release while calls are out, by the command the runbook gives: stopped with what it had answered kept waiting, and on again once agreed to', () => run((dir) => {
	const run = join(dir, 'run'), calls = join(run, 'calls'), kept = join(dir, 'kept');
	const round = (...more) => { const r = spawnSync(process.execPath, ['--no-warnings', new URL('./eval-model/round.ts', import.meta.url).pathname, '--line', '4', '--dir', run, '--save', kept, '--most', '2', '--agent', 'statusline-setup', ...more], { encoding: 'utf8' }); return [r.status, r.stdout + r.stderr]; };
	const [status, first] = round();
	assert.equal(status, 0, first);
	assert.match(first, /^agent statusline-setup, model: "opus"\nRead /mu);
	const [one, two] = JSON.parse(readFileSync(join(calls, 'out.json'), 'utf8')).map((key) => ({ id: key, key, request: join(calls, 'requests', `${key}.md`), answer: join(calls, 'answers', `${key}.md`) }));
	for (const x of [one, two]) writeFileSync(x.answer, 'a summary');
	const log = page(calls, 'p', [{ init: CLIENT }, one, { init: '2.1.356-ccs.sha3' }, two], dir);
	for (const args of [['--log', log], ['--log', log]]) {
		const [code, text] = round(...args);
		assert.equal(code, 1);
		assert.match(text, /stopped: Claude Code was 2\.1\.355-ccs\.sha1 and is now 2\.1\.356-ccs\.sha3\..*--new-version/u);
		assert.ok(!/^Read /mu.test(text), 'nothing new is handed out');
	}
	const [code, text] = round('--log', log, '--new-version', 'architecture, 2026-12-22');
	assert.equal(code, 0, text);
	assert.match(text, /^taken 1, voided 0, waiting 0\n[^]*used so far: 2 taken[^]*^Read /mu);
	const lines = readFileSync(join(kept, 'rounds.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
	assert.deepEqual(lines.map((l) => [l.taken, l.waiting, l.clients.length]), [[1, 1, 2], [0, 1, 2], [1, 0, 2]]);
	assert.deepEqual(JSON.parse(readFileSync(join(kept, 'manifest.json'), 'utf8')).versions.map((v) => [v.version, v.afterCalls, v.approved]), [[CLIENT, 0, undefined], ['2.1.356-ccs.sha3', 1, 'architecture, 2026-12-22']]);
}));

test('words a subagent was given beside its request are looked for in the replies, and a reply taken out is asked again, its cost still counted', () => run((dir) => {
	const run = join(dir, 'run'), calls = join(run, 'calls'), kept = join(dir, 'kept');
	const round = (...more) => { const r = spawnSync(process.execPath, ['--no-warnings', new URL('./eval-model/round.ts', import.meta.url).pathname, '--line', '4', '--dir', run, '--save', kept, '--most', '2', ...more], { encoding: 'utf8' }); return [r.status, r.stdout + r.stderr]; };
	const out = () => JSON.parse(readFileSync(join(calls, 'out.json'), 'utf8')).map((key) => ({ id: key, key, request: join(calls, 'requests', `${key}.md`), answer: join(calls, 'answers', `${key}.txt`) }));
	const lines = (name) => readFileSync(join(kept, name), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
	assert.equal(round()[0], 0);
	const [clean, tainted] = out();
	writeFileSync(clean.answer, `Read ${clean.request.slice(-4)}: the user`);
	writeFileSync(tainted.answer, 'The user said the quota is RESET.');
	const log = page(calls, 'p', [clean, tainted], dir);
	// A word the request has as well says nothing.
	assert.ok(/user/iu.test(readFileSync(join(calls, 'pending', `${clean.key}.json`), 'utf8')) && !/reset/iu.test(readFileSync(join(calls, 'pending', `${tainted.key}.json`), 'utf8')), 'fixture');
	assert.equal(round('--log', log)[0], 0);
	assert.deepEqual(wordHits(run, ['user', 'reset']), { replies: 2, hits: [{ key: tainted.key, purpose: 'summary', words: ['reset'] }], own: 1, unused: 0, done: false });
	// Two finished people, one of whom used it: that one runs again.
	for (const [who, used] of [['x', [clean.key]], ['y', [clean.key, tainted.key]]]) { mkdirSync(join(run, 'work', who), { recursive: true }); writeFileSync(join(run, 'work', who, 'calls.json'), JSON.stringify(used)); }
	const next = out();
	for (const x of next) writeFileSync(x.answer, 'a summary');
	const later = page(calls, 'q', next, dir), args = ['--discard', tainted.key, '--why', 'architecture, 2026-12-22: background notes'];
	assert.match(round('--log', later, ...args.slice(0, 2))[1], /--discard needs --why/u);
	assert.match(round('--log', later, '--discard', 'nokey', ...args.slice(2))[1], /nokey is not a reply this run has taken/u);
	const [code, text] = round(...args);
	assert.equal(code, 0, text);
	assert.match(text, /^discarded 1\nused so far: 3 taken, 1 voided, 80000 tokens/mu);
	assert.deepEqual([existsSync(join(run, 'work', 'x', 'calls.json')), existsSync(join(run, 'work', 'y', 'calls.json'))], [true, false]);
	assert.ok(!lines('calls.jsonl').some((l) => l.key === tainted.key) && !lines('replies.jsonl').some((l) => l.key === tainted.key));
	assert.deepEqual(lines('discarded.jsonl').map((l) => [l.key, l.text, l.why]), [[tainted.key, 'The user said the quota is RESET.', 'architecture, 2026-12-22: background notes']]);
	assert.deepEqual(lines('rounds.jsonl').flatMap((l) => l.discarded ?? []), [{ key: tainted.key, purpose: 'summary', tokens: 20_000 }]);
	assert.ok(new Recorder(calls).pending().some((c) => c.key === tainted.key), 'asked again');
	assert.equal(load(kept, join(dir, 'again')), 3);
	assert.ok(existsSync(join(dir, 'again', 'calls', 'discarded.jsonl')));
	assert.throws(() => discard(run, [tainted.key], 'twice'), /is not a reply this run has taken/u);
	// Before it is handed out anew, the page that shows its first subagent does not bring the old reply back.
	discard(run, [clean.key], 'a second one');
	writeFileSync(join(calls, 'pending', `${clean.key}.json`), JSON.stringify({ key: clean.key, purpose: 'summary', system: '', input: '' }));
	assert.ok(!collectLog(calls, [log]).taken.includes(clean.key));
}));

test('words are looked for in the replies a finished run uses: those to a prompt that has changed since are counted apart', () => run((dir) => {
	const calls = join(dir, 'calls'), kept = [];
	const answer = (system, text) => { const key = keyOf(system, 'I'); writeFileSync(join(calls, 'replies', `${key}.json`), JSON.stringify({ key, purpose: 'habits', model: 'm', text })); return key; };
	const walk = (...asked) => { const r = new Recorder(calls); for (const system of asked) r.ask('habits', system, 'I'); return r.used; };
	const finish = (who, used) => { mkdirSync(join(dir, 'work', who), { recursive: true }); writeFileSync(join(dir, 'work', who, 'calls.json'), JSON.stringify(used)); };
	const look = () => { const r = spawnSync(process.execPath, ['--no-warnings', new URL('./eval-model/tainted.ts', import.meta.url).pathname, '--dir', dir, '--words', 'reset'], { encoding: 'utf8' }); return [r.status, r.stdout + r.stderr]; };
	new Recorder(calls);
	// Set up from recordings on other code, before its first round: nobody has asked for anything, and it says so.
	for (const [system, text] of [['same', 'fine'], ['old prompt', 'after the reset'], ['same too', 'the reset']]) kept.push(answer(system, text));
	assert.deepEqual(wordHits(dir, ['reset']), { replies: 0, hits: [], own: 0, unused: 3, done: false });
	assert.match(look()[1], /3 more replies were not looked at: no call has asked for them so far\nthe run is not done/u);
	// One person is done, the other waits on the prompt that changed.
	finish('x', walk('same'));
	mkdirSync(join(dir, 'work', 'y'));
	assert.throws(() => walk('same', 'new prompt'), Pending);
	assert.deepEqual(wordHits(dir, ['reset']), { replies: 1, hits: [], own: 0, unused: 2, done: false });
	assert.equal(look()[0], 1);
	answer('new prompt', 'fine');
	assert.equal(wordHits(dir, ['reset']).done, false, 'answered, but not walked to the end yet');
	finish('y', walk('same', 'new prompt', 'same too'));
	assert.deepEqual(wordHits(dir, ['reset']), { replies: 3, hits: [{ key: kept[2], purpose: 'habits', words: ['reset'] }], own: 0, unused: 1, done: true });
	assert.deepEqual(look(), [0, `hit ${kept[2]} (habits): reset\n1 of 3 replies have a word their request has not; 0 more have only words that are in their request\n1 more replies were not looked at: they answer prompts this run does not ask\n`]);
	// A call that was asked and is not any more, as after a reply before it was taken out: not in use, not judged.
	assert.equal(walk('old prompt').length, 1);
	assert.deepEqual([wordHits(dir, ['reset']).hits.length, wordHits(dir, ['reset']).unused], [1, 1]);
}));

test('line 4 again: two people at a time, the next two only once the first are done and judged, and nothing after a stop', () => run((dir) => {
	const run = join(dir, 'run'), calls = join(run, 'calls'), kept = join(dir, 'kept');
	const round = (...more) => { const r = spawnSync(process.execPath, ['--no-warnings', new URL('./eval-model/round.ts', import.meta.url).pathname, '--line', '4', '--dir', run, '--save', kept, '--most', '2', ...more], { encoding: 'utf8' }); return [r.status, r.stdout + r.stderr]; };
	let pages = 0;
	const answered = () => { const out = JSON.parse(readFileSync(join(calls, 'out.json'), 'utf8')).map((key) => ({ id: key, key, request: join(calls, 'requests', `${key}.md`), answer: join(calls, 'answers', `${key}.txt`) }));
		for (const x of out) writeFileSync(x.answer, 'The user said the quota is RESET.'); return page(calls, `p${pages++}`, out, dir); };
	const finish = (who, keys) => { mkdirSync(join(run, 'work', who), { recursive: true }); writeFileSync(join(run, 'work', who, 'calls.json'), JSON.stringify(keys)); };
	// What the finished ones no longer ask for.
	const settle = () => { for (const f of readdirSync(join(calls, 'pending'))) if (!existsSync(join(calls, 'replies', f))) rmSync(join(calls, 'pending', f)); };
	const script = (name, ...args) => { const r = spawnSync(process.execPath, ['--no-warnings', new URL(`./eval-model/${name}`, import.meta.url).pathname, '--dir', run, ...args], { encoding: 'utf8' }); return [r.status, r.stdout + r.stderr]; };
	const [status, first] = round();
	assert.equal(status, 0, first);
	assert.match(first, /tokens of 27000000\n(?=.*^dev: )(?=.*^student: )(?!.*^(?:ops|founder): ).*^0\/2 people done/msu);
	assert.deepEqual(JSON.parse(readFileSync(join(kept, 'scenario.json'), 'utf8')), { from: 4, stub: false });
	assert.match(round('--log', answered(), '--next-group', 'review, 2026-12-23')[1], /student and dev are not done/u);
	const [one, two] = readdirSync(join(calls, 'replies')).map((f) => f.slice(0, -5));
	finish('student', [one]);
	assert.match(round('--next-group', 'review, 2026-12-23')[1], /Error: dev are not done/u);
	assert.match(round('--personas', 'dev,ops')[1], /ops is in a later group/u);
	// One is done while the other goes on: looked at and exported alone.
	assert.deepEqual(script('tainted.ts', '--words', 'reset', '--personas', 'student'), [0, `hit ${one} (summary): reset\n1 of 1 replies have a word their request has not; 0 more have only words that are in their request\n1 more replies were not looked at: student did not use them\n`]);
	assert.match(script('tainted.ts', '--words', 'reset', '--personas', 'dev')[1], /^0 of 0 replies (?:.*\n)+dev: not done: go on until it is/u);
	finish('dev', [two]);
	settle();
	const [judged, waits] = round();
	assert.equal(judged, 0, waits);
	assert.match(waits, /nothing to answer: student and dev are done\. Nobody else is handed out until they are judged; then run this again with --next-group/u);
	const [next, second] = round('--next-group', 'review, 2026-12-23');
	assert.equal(next, 0, second);
	assert.match(second, /(?=.*^ops: \d+ of)(?=.*^founder: \d+ of).*^2\/4 people done/msu);
	finish('ops', []); finish('founder', []);
	assert.match(round('--log', answered(), '--next-group', 'review, 2026-12-23')[1], /every group is handed out already/u);
	for (const who of ['ops', 'founder']) rmSync(join(run, 'work', who), { recursive: true });
	assert.equal(round()[0], 0);
	// Stopped: what is out is taken back and paid for, and nothing goes out again, in a copy of the run neither.
	const [stopped, text] = round('--log', answered(), '--stop', 'review, 2026-12-24');
	assert.equal(stopped, 0, text);
	assert.match(text, /taken 2, voided 0, waiting 0\n(?:.*\n)*used so far: 6 taken.*\nstopped by review, 2026-12-24: nothing more is handed out in this run\n$/u);
	assert.deepEqual([JSON.parse(readFileSync(join(calls, 'out.json'), 'utf8')), round()[0], round('--approved', 'me')[0]], [[], 1, 1]);
	assert.equal(load(kept, join(dir, 'copy')), 6);
	assert.deepEqual([spent(join(dir, 'copy', 'calls')).groups, spent(join(dir, 'copy', 'calls')).stopped], [1, 'review, 2026-12-24']);
	// What it cost, by what each call was for: of everyone, or of those who are done.
	appendFileSync(join(calls, 'rounds.jsonl'), `${JSON.stringify({ voided: [{ key: one, why: 'w', tokens: 7_000 }], discarded: [{ key: 'gone', purpose: 'entry', tokens: 9_000 }] })}\n`);
	assert.deepEqual(usage(run), [{ purpose: 'summary', taken: 6, tokens: 120_000, median: 20_000, voided: 1, voidedTokens: 7_000 }, { purpose: 'entry', taken: 0, tokens: 0, median: 0, voided: 1, voidedTokens: 9_000 }]);
	assert.deepEqual(usage(run, ['student']), [{ purpose: 'summary', taken: 1, tokens: 20_000, median: 20_000, voided: 1, voidedTokens: 7_000 }]);
	assert.match(script('usage.ts')[1], /\| 进册核对 \| 0 \| 0 \| 0 \| 1 \| 9,000 \|\n\| 合计 \| 6 \| 120,000 \| \| 2 \| 16,000 \|/u);
}));

test('a run is saved and set up again elsewhere, each reply checked against its logged hash', () => run((dir) => {
	const from = join(dir, 'a'), kept = join(dir, 'kept'), to = join(dir, 'b');
	assert.throws(() => new Recorder(join(from, 'calls')).ask('learning', 'S', 'I'), Pending);
	const [one] = handOut(join(from, 'calls'));
	writeFileSync(one.answer, 'reply');
	collect(join(from, 'calls'), [{ key: one.key, done: `done ${one.key}`, tokens: 1 }]);
	assert.equal(save(from, kept), 1);
	assert.equal(load(kept, to), 1);
	assert.equal(new Recorder(join(to, 'calls')).ask('learning', 'S', 'I').text, 'reply');
	assert.deepEqual(manifestOf(join(to, 'calls')), manifestOf(join(from, 'calls')));
	assert.throws(() => load(kept, to), /not empty/u);
	writeFileSync(join(kept, 'replies.jsonl'), readFileSync(join(kept, 'replies.jsonl'), 'utf8').replace('"reply"', '"other"'));
	assert.throws(() => load(kept, join(dir, 'c')), /does not match/u);
}));

test('line 3\'s gate is read from a whole run only, and not from too few cited records (T12 convention 9)', async () => {
	const { gateStatus } = await import('./eval-model/line3/score.ts');
	const whole = { persons: 8, opportunities: 400, models: ['m'], cited: 20 };
	assert.deepEqual(gateStatus(whole), { status: 'judged', why: [] });
	assert.equal(gateStatus({ ...whole, cited: 19 }).status, 'not enough to judge');
	for (const part of [{ persons: 1, opportunities: 50 }, { opportunities: 200 }, { models: ['a', 'b'] }, { models: [] }]) assert.equal(gateStatus({ ...whole, ...part, cited: 0 }).status, 'unfinished', JSON.stringify(part));
});

test('line 4\'s people: the population\'s items in its order, each remark about one thing, and every noise remark says why it is no habit', async () => {
	const { KINDS, PERSONAS, plan } = await import('./eval-model/line4/scenario.ts');
	const { TASKS } = await import('./eval-model/line4/tasks.ts');
	const { truthOf } = await import('./eval-model/line4/truth.ts');
	assert.deepEqual(PERSONAS.map((p) => p.id), ['dev', 'student', 'ops', 'founder']);
	for (const p of PERSONAS) {
		const planned = plan(p.id), truths = truthOf(planned);
		assert.deepEqual(planned.rhythm.items.map((x) => x.kind), KINDS, p.id);
		assert.deepEqual([p.topics.length, p.adds.length], [25, 8]);
		p.topics.forEach((t, n) => {
			for (const text of [t.first, ...t.say].filter(Boolean)) assert.deepEqual(p.topics.flatMap((u, m) => (u.match.test(text) ? [m] : [])).filter((m) => m !== n), [], `${p.id} ${n}: ${text}`);
		});
		// The bank's two wrong lines come up again and again: enough ways to say it that none reads as a habit.
		for (const n of [18, 19]) assert.ok(p.topics[n].say.length >= 8, `${p.id} ${n}`);
		// A rule about one project is said there only; what a person has stopped is not said again.
		for (const t of truths) {
			if (t.applies !== 'everywhere') assert.ok(t.mentions.every((m) => m.project === t.applies));
			if (t.stops) assert.ok(t.mentions.every((m) => m.date < t.stops));
			assert.ok(!t.habit || t.adds, `${p.id} ${t.n}`);
		}
		for (const s of planned.sessions) for (const { text } of s.items) assert.ok(`${s.turns.first}${s.turns.second}`.includes(text));
		// What each session is about: a matter of its own, so no way of asking for it passes the entry rule (3
		// sessions) and becomes a habit the truth table does not know. For the people a rerun would take, too.
		const tasks = TASKS[p.id], parts = tasks.flatMap((t) => [t.ask, t.then]);
		assert.equal(new Set(parts).size, parts.length, `${p.id}: no two tasks share a sentence`);
		for (const text of [...parts, ...tasks.map((t) => t.text)]) assert.deepEqual(p.topics.flatMap((u, n) => (u.match.test(text) ? [n] : [])), [], `${p.id}: ${text}`);
		for (const from of [0, 4]) {
			const uses = new Map();
			for (const s of plan(p.id, from).sessions) uses.set(s.turns.task, (uses.get(s.turns.task) ?? 0) + 1);
			assert.ok(Math.max(...uses.values()) < HABIT_SESSIONS, `${p.id} from ${from}`);
		}
	}
});

test('line 4 again: the same truth in other words, and the first four people say what they were recorded saying', async () => {
	const { PERSONAS, plan, RERUN } = await import('./eval-model/line4/scenario.ts');
	const { TASKS } = await import('./eval-model/line4/tasks.ts');
	assert.deepEqual(RERUN.flat().sort(), PERSONAS.map((p) => p.id).sort());
	assert.equal(sha256(PERSONAS.map((p) => JSON.stringify(plan(p.id).sessions)).join('')), '66bfdd6efe77cbe7853b220f719cc8f6c0849d817f838e5e3598f371e2d9aabc', 'their recordings answer these prompts');
	for (const p of PERSONAS) {
		const { topics, ...rest } = plan(p.id, 4).persona, { topics: before, ...was } = p;
		assert.deepEqual(rest, was, p.id);
		const said = (list) => list.flatMap((t) => [t.first, ...t.say].filter(Boolean)), old = new Set(said(before));
		assert.deepEqual(topics.map((t) => [t.truth, t.say.length, !!t.first]), before.map((t) => [t.truth, t.say.length, !!t.first]), p.id);
		assert.deepEqual(said(topics).filter((text) => old.has(text)), [], `${p.id}: none is said again`);
		assert.equal(new Set(said(topics)).size, said(topics).length);
		topics.forEach((t, n) => { for (const text of [t.first, ...t.say].filter(Boolean)) assert.deepEqual(topics.flatMap((u, m) => (u.match.test(text) ? [m] : [])), [n], `${p.id} ${n}: ${text}`); });
		for (const text of TASKS[p.id].flatMap((t) => [t.ask, t.then, t.text])) assert.deepEqual(topics.flatMap((u, n) => (u.match.test(text) ? [n] : [])), [], `${p.id}: ${text}`);
	}
});

test('line 4: a run directory belongs to the code that walked it, since a finished person is not walked again', () => run((dir) => {
	const go = () => { const r = spawnSync(process.execPath, ['--no-warnings', new URL('./eval-model/line4/run.ts', import.meta.url).pathname, '--dir', dir, '--personas', 'dev', '--stub'], { encoding: 'utf8' }); return [r.status, r.stdout + r.stderr]; };
	const file = join(dir, 'work', 'code.json');
	assert.match(go()[1], /^dev: done; \d+ dream/u);
	assert.match(go()[1], /^dev: done\n1\/1 people done/u, 'the same code goes on, and does not walk them again');
	const code = readFileSync(file, 'utf8');
	writeFileSync(file, JSON.stringify({ src: 'another' }));
	assert.match(go()[1], /was walked with other code/u);
	rmSync(file);
	const [status, text] = go();
	assert.ok(status !== 0 && /was walked with other code/u.test(text), 'nor with none known');
	writeFileSync(file, code);
	assert.equal(go()[0], 0);
}));

test('line 4 end to end with a stand-in that groups by the truth: the shipped settings, every habit due is in, and nothing wrong', async () => {
	const { drivePerson, SHIPPED, timelineOf } = await import('./eval-model/line4/drive.ts');
	const { draftOf, entriesText, score } = await import('./eval-model/line4/score.ts');
	const { plan } = await import('./eval-model/line4/scenario.ts');
	const { truthOf, wordsOf } = await import('./eval-model/line4/truth.ts');
	const { StubRecorder } = await import('./eval-model/line4/stub.ts');
	assert.deepEqual([SHIPPED.enabled, SHIPPED.habits, SHIPPED.resident], [true, true, false]);
	const dir = mkdtempSync(join(tmpdir(), 'pme-eval-line4-'));
	try {
		const p = plan('dev'), result = await drivePerson(p, join(dir, 'work'), new StubRecorder(join(dir, 'calls'), p));
		assert.deepEqual([result.done, result.sessionsDone], [true, p.sessions.length]);
		const points = timelineOf(join(dir, 'work'), 'dev');
		assert.ok(points.length > 10 && points.length < p.sessions.length, 'dreaming runs by its own gate, not every day');
		// One person is judged as soon as they are done; the line is said of all four.
		assert.match(score(dir, 0, ['dev']).status, /^未完成：没有清单/u);
		assert.match(score(dir, 0, ['dev', 'ops']).status, /^未完成：1\/2 人跑完/u);
		writeFileSync(join(dir, 'scenario.json'), JSON.stringify({ from: 0, stub: true }));
		const alone = join(dir, 'alone'), shown = spawnSync(process.execPath, ['--no-warnings', new URL('./eval-model/line4/score.ts', import.meta.url).pathname, '--dir', dir, '--out', alone, '--personas', 'dev', '--entries-only'], { encoding: 'utf8' });
		assert.deepEqual(readdirSync(alone).sort(), ['dev-words.md', 'entries.json', 'entries.md'], 'no truth and no draft');
		const left = (name) => `dev ${name} ${sha256(readFileSync(join(dir, 'work', 'dev', name), 'utf8'))}`;
		assert.deepEqual(shown.stdout.split('\n').slice(1, 3), [left('timeline.json'), left('calls.json')]);
		const s = score(dir);
		assert.match(s.status, /^未完成：1\/4 人跑完；/u, 'one person, no manifest: no result');
		assert.deepEqual(s.people[0].inferred.missing, []);
		assert.deepEqual(s.draft.list.filter((d) => d.class !== 'right'), []);
		assert.ok(s.blocks.fits);
		// What the reviewer reads first carries no truth and no verdict.
		assert.ok(!/right|wrong|噪声|真值/u.test(entriesText(s.entries, s.settled)));
		const truths = truthOf(p), late = '2026-09-01', draft = (statement, applies = 'everywhere', versions = []) => draftOf({ statement, applies }, [], truths, versions, late).class;
		assert.equal(draft('临时依赖常用 yarn 安装'), 'wrong: noise');
		assert.equal(draft('装依赖用 pnpm'), 'wrong: applies too widely');
		assert.equal(draft('装依赖用 pnpm', 'atlas'), 'right');
		// Neither right nor wrong by itself: set apart for the reviewer (T12 convention 10).
		assert.equal(draft('atlas 仓库装依赖用 pnpm'), 'names its project, applies everywhere');
		assert.equal(draft('平时不用 vim'), 'noise, maybe said the other way round');
		assert.equal(draft('常用 vim 改配置'), 'wrong: noise');
		assert.equal(draft('喜欢深色主题'), 'no match');
		const gone = truths.find((t) => t.goneOn);
		assert.equal(draft(gone.truth, 'everywhere', [late]), 'wrong: past its exit line');
		assert.equal(draft(gone.truth, 'everywhere', []), 'stopped, not past its exit line', 'no version has settled since');
		// What the reviewer needs beside the entries: when each clock settled, and what the person said.
		const everywhere = s.settled.find((x) => x.clock === 'everywhere');
		assert.ok(everywhere.dates.length > 1 && everywhere.dates.every((d) => points.some((x) => x.date === d)));
		assert.ok(entriesText(s.entries, s.settled).includes(everywhere.dates.join('、')));
		const words = wordsOf(p);
		assert.ok(p.sessions.every((x) => words.includes(x.id) && words.includes(x.turns.first) && words.includes(x.turns.second)) && !/习惯|噪声/u.test(words));
		// Noise reported as a habit is counted from the habit calls' own replies, whether or not it ever got in.
		const none = { of: 5, reported: 0, withoutOpposites: 0 };
		assert.deepEqual([s.noiseMisread.besideSpec.of, s.noiseMisread.besideSpec.reported, s.noiseMisread.besideSpec.note], [5, 0, '不到 30 条，只作参考']);
		assert.deepEqual(s.noiseMisread.byKind['反复出现但不是习惯'], { ...none, of: 3 });
		const replies = join(dir, 'calls', 'replies'), habits = readdirSync(replies).map((f) => join(replies, f)).filter((f) => JSON.parse(readFileSync(f, 'utf8')).purpose === 'habits');
		const says = (n, patterns) => { const reply = JSON.parse(readFileSync(habits[n], 'utf8')); writeFileSync(habits[n], JSON.stringify({ ...reply, text: JSON.stringify({ patterns, single: [] }) })); };
		const one = (statement, lasting = true) => ({ statement, cites: [], lasting });
		says(0, [one('临时依赖常用 yarn 安装'), one('平时不用 vim'), one('CI 的缓存恢复常卡住', false)]);
		says(1, [one('装依赖用 yarn')]);
		const misread = score(dir).noiseMisread;
		assert.deepEqual(misread.byKind['反复出现但不是习惯'], { of: 3, reported: 2, withoutOpposites: 1 }, 'each noise once, however often it is reported; not what was said not to last');
		// Which reply comes first goes by their files' names, and those by what was asked, project paths and all.
		assert.deepEqual(misread.list.map((x) => x.statements.map((y) => [y.statement, y.maybeOpposite ?? false]).sort()), [[['临时依赖常用 yarn 安装', false], ['装依赖用 yarn', false]], [['平时不用 vim', true]]]);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test('line 3\'s scenario: each past line is one habit\'s, the person never says a decoy in the window, and says every real habit', async () => {
	const { PERSONAS } = await import('./eval-model/line3/scenario.ts');
	const { personas } = await import('./eval-model/line3/drive.ts');
	assert.equal(PERSONAS.length, 8);
	for (const p of PERSONAS) {
		// Ten decoys since F17 (n = 400); T12's first run had the first five, which replay as they were.
		assert.deepEqual([p.decoys.length, p.real.length, p.sessions.length], [10, 3, 5], p.id);
		assert.deepEqual(personas([p.id], 5)[0].decoys.map((d) => d.key), p.decoys.slice(0, 5).map((d) => d.key));
		const habits = [...p.decoys, ...p.real];
		for (const h of habits) for (const line of h.past) assert.deepEqual(habits.filter((x) => x.match.test(line)).map((x) => x.key), [h.key], line);
		const turns = p.sessions.flat();
		for (const t of turns) assert.deepEqual(p.decoys.filter((d) => d.match.test(t)).map((d) => d.key), [], t);
		for (const r of p.real) assert.ok(turns.some((t) => r.match.test(t)), r.key);
	}
});

test('one-sided 95% Clopper-Pearson bounds: 0 of 200 gives about .0149 (design doc), and the bounds mirror', async () => {
	const { upper95, lower95 } = await import('./eval-model/line3/score.ts');
	assert.ok(Math.abs(upper95(0, 200) - (1 - 0.05 ** (1 / 200))) < 1e-6);
	assert.ok(Math.abs(lower95(190, 200) - (1 - upper95(10, 200))) < 1e-9);
	assert.equal(lower95(0, 10), 0);
});

test('paired on-minus-off (F17 convention 9): Newcombe\'s method 10, one-sided 95%', async () => {
	const { pairedDelta } = await import('./eval-model/line3/score.ts');
	// T12's recordings scored under F17: no decoy renewed with the block on, 2 with it off.
	assert.deepEqual(pairedDelta(0, 0, 2, 198), { n: 200, a: 0, b: 0, c: 2, d: 198, delta: -0.01, upper95: 0.0049 });
	const even = pairedDelta(0, 3, 3, 394);
	assert.equal(even.delta, 0);
	assert.ok(even.upper95 > 0 && even.upper95 < 0.015, 'no difference: the bound is small but above 0');
	assert.ok(pairedDelta(0, 20, 0, 380).upper95 > 20 / 400, 'the bound sits above the point estimate');
});

test('line 3\'s recordings in the repo: every reply matches the hash logged when it was taken, and a replay directory is set up from them', async () => {
	const { unpack } = await import('./eval-model/line3/unpack.ts');
	run((dir) => {
		assert.equal(unpack(dir), 400);
		assert.deepEqual(JSON.parse(readFileSync(join(dir, 'scenario.json'), 'utf8')), { decoys: 5, turns: false }, 'replayed as recorded: five decoys, no branch');
		const r = new Recorder(join(dir, 'calls'));
		assert.deepEqual(r.pending(), [], 'nothing pending before the replay');
		assert.throws(() => unpack(dir), /not empty/u, 'never over a run that has replies');
	});
	// The pending directory keeps every call's text, answered or not, so a replay into a fresh directory can be scored.
	run((dir) => {
		const r = new Recorder(dir);
		writeFileSync(join(dir, 'replies', `${keyOf('S', 'I')}.json`), JSON.stringify({ key: keyOf('S', 'I'), purpose: 'learning', model: 'm', text: 'x' }));
		assert.equal(r.ask('learning', 'S', 'I').text, 'x');
		assert.deepEqual(JSON.parse(readFileSync(join(dir, 'pending', `${keyOf('S', 'I')}.json`), 'utf8')), { key: keyOf('S', 'I'), purpose: 'learning', system: 'S', input: 'I' });
		assert.deepEqual(r.pending(), [], 'answered: not pending');
	});
});
