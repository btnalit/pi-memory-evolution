import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { generateSummary } from '@earendil-works/pi-coding-agent';
import { keyOf, Pending, purposeOf, Recorder, sha256 } from './eval-model/adapter.ts';
import { collect, prepare, WRAPPER_HASH } from './eval-model/dispatch.ts';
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
		{ key: a.key, done: `done ${a.key}`, model: 'claude-x', tokens: 1234 },
		{ key: b.key, done: `done ${a.key}`, model: 'claude-x' },
		{ key: c.key, done: `done ${c.key}`, model: 'claude-x' },
		{ key: d.key, done: `done ${d.key}`, model: 'claude-x' },
	]);
	assert.deepEqual(result.taken, [a.key]);
	assert.deepEqual(result.voided.map((v) => v.why), [`ended with "done ${a.key}"`, 'empty reply', 'reply file older than the hand-out']);
	assert.ok(!existsSync(b.answer) && !existsSync(c.answer) && !existsSync(d.answer), 'thrown away');
	assert.deepEqual(new Recorder(dir).pending().map((p) => p.key).sort(), [b.key, c.key, d.key].sort());
	const [line] = readFileSync(join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
	const call = JSON.parse(readFileSync(join(dir, 'pending', `${a.key}.json`), 'utf8'));
	assert.deepEqual(line, { key: a.key, purpose: 'learning', system: sha256(call.system), input: sha256(call.input), reply: sha256('reply A'), model: 'claude-x', tokens: 1234 });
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
	assert.deepEqual(collect(dir, [{ key: one.key, done: `done ${one.key}`, model: 'm', tools: 4 }]).voided.map((v) => v.why), ['used 4 tools, more than reading its request and writing its reply']);
}));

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
