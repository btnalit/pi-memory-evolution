import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { generateSummary } from '@earendil-works/pi-coding-agent';
import { keyOf, Pending, purposeOf, Recorder, sha256 } from './eval-model/adapter.ts';
import { AGENT_FILE, collect, collectLog, manifestNow, manifestOf, prepare, WRAPPER_HASH } from './eval-model/dispatch.ts';
import { agentRuns } from './eval-model/agent-log.ts';
import { load, save } from './eval-model/save.ts';
import { HABIT_PROMPT } from '../src/memory/patterns.ts';

// T12 convention 1 (design doc rev 135, 140): every model call is recorded and replayed by the hash of its
// exact text; a call without a reply stops the run; replies come back only through the checks below.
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
	assert.throws(() => prepare(dir, [truth]), /truth labels are on disk/u);
	rmSync(truth);
	const [one] = prepare(dir, [truth]);
	const text = readFileSync(one.request, 'utf8');
	assert.ok(text.startsWith(readFileSync(new URL('./eval-model/WRAPPER.md', import.meta.url), 'utf8')));
	assert.ok(text.includes('===== SYSTEM =====\nSYS\nline\n===== INPUT =====\nIN {"x":1}\n===== END ====='));
	assert.ok(text.endsWith(`Reply path: ${one.answer}\nKey: ${one.key}\n`));
}));

test('taking replies back: only a fresh, non-empty reply from a subagent that ended with done <key>; the rest is answered again', () => run((dir) => {
	for (const [s, i] of [['A', '1'], ['B', '2'], ['C', '3'], ['D', '4']]) assert.throws(() => new Recorder(dir).ask('learning', s, i), Pending);
	const handed = prepare(dir, []);
	assert.equal(handed.length, 4);
	const [a, b, c, d] = handed;
	writeFileSync(a.answer, 'reply A');
	writeFileSync(b.answer, 'reply B');
	writeFileSync(c.answer, '  \n');
	writeFileSync(d.answer, 'reply D');
	utimesSync(d.answer, new Date(0), new Date(0));
	const result = collect(dir, [
		{ key: a.key, done: `done ${a.key}`, tokens: 1234 },
		{ key: b.key, done: `done ${a.key}` },
		{ key: c.key, done: `done ${c.key}` },
		{ key: d.key, done: `done ${d.key}` },
	]);
	assert.deepEqual(result.taken, [a.key]);
	assert.deepEqual(result.voided.map((v) => v.why), [`ended with "done ${a.key}"`, 'empty reply', 'reply file older than the hand-out']);
	assert.ok(!existsSync(b.answer) && !existsSync(c.answer) && !existsSync(d.answer), 'thrown away');
	assert.deepEqual(new Recorder(dir).pending().map((p) => p.key).sort(), [b.key, c.key, d.key].sort());
	const [line] = readFileSync(join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
	const call = JSON.parse(readFileSync(join(dir, 'pending', `${a.key}.json`), 'utf8'));
	assert.deepEqual(line, { key: a.key, purpose: 'learning', system: sha256(call.system), input: sha256(call.input), reply: sha256('reply A'), model: manifestNow().model, tokens: 1234, modelFrom: 'dispatch' }, 'without the log, the model is the one asked for, and said to be unchecked');
	assert.equal(typeof WRAPPER_HASH, 'string');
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
	const [one] = prepare(dir, []);
	writeFileSync(one.answer, 'reply');
	assert.deepEqual(collect(dir, [{ key: one.key, done: `done ${one.key}`, tools: 4 }]).voided.map((v) => v.why), ['used 4 tools, more than reading its request and writing its reply']);
}));

// T12 convention 9: which model answered, and what the subagent did, come from the session's event log.
const page = (dir, name, agents) => {
	const made = manifestNow(), data = [];
	let n = 0;
	const push = (kind, body) => data.push({ created_at: new Date(Date.now() + n).toISOString(), [kind]: { uuid: `${name}-${n++}`, internal_anthropic_catchall: body } });
	for (const a of agents) {
		if (!a.noStart) push('system', { subtype: 'task_started', task_id: a.id, subagent_type: a.type ?? made.agent, prompt: `Read ${a.request} and do what it says.` });
		const tools = a.tools ?? [['Read', a.request], ['Write', a.answer]];
		for (const [tool, path] of tools) push('assistant', { agent_id: a.id, message: { model: a.model ?? made.model, content: [{ type: 'tool_use', name: tool, input: { file_path: path } }] } });
		push('assistant', { agent_id: a.id, message: { model: a.model ?? made.model, content: [{ type: 'tool_use', name: 'SubagentHandback', input: { message: 'x' } }] } });
		if (!a.noEnd) push('system', { subtype: 'task_notification', task_id: a.id, status: a.status ?? 'completed', usage: { total_tokens: 20_000, tool_uses: a.count ?? tools.length }, handback_report: { text: a.last ?? `Answered.\n\ndone ${a.key}` } });
	}
	const file = join(dir, `${name}.txt`);
	writeFileSync(file, JSON.stringify({ ccr: { data } }));
	return file;
};

test('taking replies back by the event log: the manifest\'s agent and model, its own request and reply file and nothing else, or it is answered again', () => run((dir) => {
	const names = ['good', 'model', 'agent', 'other', 'twice', 'unread', 'last', 'stopped', 'cut', 'absent'];
	for (const s of names) assert.throws(() => new Recorder(dir).ask('learning', s, 'x'), Pending);
	const by = Object.fromEntries(prepare(dir, []).map((h) => [JSON.parse(readFileSync(join(dir, 'pending', `${h.key}.json`), 'utf8')).system, h]));
	for (const s of names) writeFileSync(by[s].answer, `reply ${s}`);
	const of = (s, more = {}) => ({ id: `agent-${s}`, ...by[s], ...more });
	const file = page(dir, 'p1', [of('good'), of('model', { model: 'claude-other' }), of('agent', { type: 'general-purpose' }),
		of('other', { tools: [['Read', by.other.request], ['Read', '/etc/hosts'], ['Write', by.other.answer]] }), of('twice', { tools: [['Read', by.twice.request], ['Write', by.twice.answer], ['Write', by.twice.answer]] }),
		of('unread', { tools: [['Write', by.unread.answer]] }), of('last', { last: 'I could not do it.' }), of('stopped', { status: 'killed', count: undefined }), of('cut', { count: 3 })]);
	const result = collectLog(dir, [file]);
	assert.deepEqual(result.taken, [by.good.key]);
	const why = Object.fromEntries(result.voided.map((v) => [names.find((s) => by[s].key === v.key), v.why])), { model, agent } = manifestNow();
	assert.deepEqual(why, { model: `answered by claude-other, not ${model}`, agent: `ran as general-purpose, not ${agent}`, other: 'used Read on /etc/hosts', twice: 'wrote 2 times',
		unread: 'never read its request', last: 'ended with "I could not do it."', stopped: 'its subagent ended as killed' });
	assert.deepEqual(result.waiting.sort(), [by.cut.key, by.absent.key].sort(), 'not whole in the pages, or not in them: neither taken nor thrown away');
	assert.ok(existsSync(by.cut.answer) && !existsSync(by.model.answer));
	const line = JSON.parse(readFileSync(join(dir, 'calls.jsonl'), 'utf8').trim());
	assert.deepEqual([line.model, line.modelFrom, line.agent, line.tokens], [model, 'log', 'agent-good', 20_000]);
	// Handed out again, a call's earlier subagent no longer counts.
	assert.equal(agentRuns([file]).length, 9);
}));

test('one run, one model and one definition: the first hand-out fixes them, and a run with older replies takes no new ones', () => run((dir) => {
	assert.throws(() => new Recorder(dir).ask('learning', 'S', 'I'), Pending);
	prepare(dir, []);
	const made = manifestOf(dir);
	assert.deepEqual([made.model, made.agent, made.wrapper], ['claude-opus-5-6', 'eval-answer', WRAPPER_HASH]);
	const text = readFileSync(AGENT_FILE, 'utf8'), other = join(dir, 'other.md');
	assert.match(text, /^tools: Read, Write$/mu, 'nothing but reading its request and writing its reply');
	writeFileSync(other, text.replace(made.model, 'claude-other'));
	assert.throws(() => prepare(dir, [], other), /one run, one model/u);
	rmSync(join(dir, 'manifest.json'));
	writeFileSync(join(dir, 'replies', `${keyOf('S', 'I')}.json`), '{}');
	assert.throws(() => prepare(dir, []), /no manifest/u);
}));

test('a run is saved and set up again elsewhere, each reply checked against its logged hash', () => run((dir) => {
	const from = join(dir, 'a'), kept = join(dir, 'kept'), to = join(dir, 'b');
	assert.throws(() => new Recorder(join(from, 'calls')).ask('learning', 'S', 'I'), Pending);
	const [one] = prepare(join(from, 'calls'), []);
	writeFileSync(one.answer, 'reply');
	collect(join(from, 'calls'), [{ key: one.key, done: `done ${one.key}` }]);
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
	}
});

test('line 4 end to end with a stand-in that groups by the truth: the shipped settings, every habit due is in, and nothing wrong', async () => {
	const { drivePerson, SHIPPED, timelineOf } = await import('./eval-model/line4/drive.ts');
	const { draftOf, entriesText, score } = await import('./eval-model/line4/score.ts');
	const { plan } = await import('./eval-model/line4/scenario.ts');
	const { truthOf } = await import('./eval-model/line4/truth.ts');
	const { StubRecorder } = await import('./eval-model/line4/stub.ts');
	assert.deepEqual([SHIPPED.enabled, SHIPPED.habits, SHIPPED.resident], [true, true, false]);
	const dir = mkdtempSync(join(tmpdir(), 'pme-eval-line4-'));
	try {
		const p = plan('dev'), result = await drivePerson(p, join(dir, 'work'), new StubRecorder(join(dir, 'calls'), p));
		assert.deepEqual([result.done, result.sessionsDone], [true, p.sessions.length]);
		const points = timelineOf(join(dir, 'work'), 'dev');
		assert.ok(points.length > 10 && points.length < p.sessions.length, 'dreaming runs by its own gate, not every day');
		const s = score(dir);
		assert.match(s.status, /^未完成：1\/4 人跑完；/u, 'one person, no manifest: no result');
		assert.deepEqual(s.people[0].inferred.missing, []);
		assert.deepEqual(s.draft.list.filter((d) => d.class !== 'right'), []);
		assert.ok(s.blocks.fits);
		// What the reviewer reads first carries no truth and no verdict.
		assert.ok(!/right|wrong|噪声|真值/u.test(entriesText(s.entries)));
		const truths = truthOf(p), late = '2026-09-01', draft = (statement, applies = 'everywhere', versions = []) => draftOf({ statement, applies }, [], truths, versions, late).class;
		assert.equal(draft('临时依赖常用 yarn 安装'), 'wrong: noise');
		assert.equal(draft('装依赖用 pnpm'), 'wrong: applies too widely');
		assert.equal(draft('装依赖用 pnpm', 'atlas'), 'right');
		assert.equal(draft('喜欢深色主题'), 'no match');
		const gone = truths.find((t) => t.goneOn);
		assert.equal(draft(gone.truth, 'everywhere', [late]), 'wrong: past its exit line');
		assert.equal(draft(gone.truth, 'everywhere', []), 'stopped, not past its exit line', 'no version has settled since');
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
