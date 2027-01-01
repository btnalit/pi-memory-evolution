import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import memoryEvolution, { PARENT_PI_ENV, type MemoryEvolutionDependencies } from './index.ts';
import { MemoryStore } from './memory/memory-store.ts';
import { Database } from './memory/sqlite.ts';

// Phase 3, part 1: only a person's own words become user statements, and a session nobody typed in
// is marked `automated` so it never counts toward a habit. Programs are other extensions' prompts,
// a Pi started by another Pi, and a print/JSON run with no terminal at either end; an embedded host
// is exempt from the last two (its SDK sessions report print mode, and a server has no terminal).
type Speaker = { mode?: string; hasUI?: boolean; tty?: { stdin: boolean; stdout: boolean }; env?: NodeJS.ProcessEnv; host?: Partial<MemoryEvolutionDependencies>;
	/** `load`: the extension as another session of the process has it. `beside`: in the process of the one before, else in one of its own. */
	load?: typeof memoryEvolution; beside?: boolean };
async function speaker(setup: Speaker, fn: (f: any) => Promise<void>) {
	if (!setup.beside) delete (globalThis as Record<symbol, unknown>)[Symbol.for('pi-memory-evolution.person')];
	const dir = mkdtempSync(join(tmpdir(), 'pme-speaker-')); const stateDir = join(dir, 'state');
	const hooks = new Map<string, any>(); const inputs: string[] = []; let session = 'session-a';
	const pi = { on: (e: string, h: any) => hooks.set(e, h), registerTool() {}, registerCommand() {} } as unknown as ExtensionAPI;
	const ctx = { cwd: dir, hasUI: setup.hasUI ?? true, ...(setup.mode ? { mode: setup.mode } : {}), model: { provider: 'test', id: 'active' },
		sessionManager: { getSessionId: () => session }, ui: { notify() {} } } as unknown as ExtensionContext;
	const env = setup.env ?? {};
	await (setup.load ?? memoryEvolution)(pi, { stateDir, env, tty: setup.tty ?? { stdin: true, stdout: true }, timeoutMs: 30,
		complete: async (_c, _p, input) => { inputs.push(input); return { model: 'test/active', text: '{"memories":[]}' }; }, ...setup.host });
	const raw = async (name: string, event: any = {}) => { const r = await hooks.get(name)?.(event, ctx); await new Promise((res) => setImmediate(res)); return r; };
	const say = async (text: string, source: 'interactive' | 'rpc' | 'extension' | undefined, when?: number) => {
		if (source) await raw('input', { type: 'input', text, source });
		await raw('before_agent_start', { prompt: text, systemPrompt: 'base' });
		const message = { role: 'user', timestamp: when ?? Date.now(), content: text };
		await raw('message_end', { message });
		await raw('agent_end', { messages: [message] });
		await raw('agent_settled', { aborted: false });
	};
	const compact = (id: string) => raw('session_compact', { compactionEntry: { id, timestamp: new Date().toISOString(), summary: '## Critical Context\n- Atlas database: Postgres 16 on port 5432.' } });
	const sources = () => { if (!existsSync(join(stateDir, 'memory.sqlite'))) return []; const db = new Database(join(stateDir, 'memory.sqlite')); try { return db.prepare('SELECT id, data FROM sources ORDER BY rowid').all().map((r) => ({ id: String(r.id), ...JSON.parse(String(r.data)) })); } finally { db.close(); } };
	try { await fn({ hooks, ctx, env, say, compact, sources, inputs, setSession: (s: string) => { session = s; }, stateDir, raw }); }
	finally { await hooks.get('session_shutdown')?.({}, ctx); rmSync(dir, { recursive: true, force: true }); }
}
const PREF = 'From now on always use pnpm instead of npm in this repo.';

test('a prompt another extension sent is never a user statement; the user\'s own in the same session is, as before', () => speaker({ mode: 'tui' }, async ({ say, sources, compact }) => {
	await say('From now on always run the linter before every commit.', 'extension');
	await say(PREF, 'interactive');
	const users = sources().filter((s: any) => s.kind === 'user');
	assert.equal(users.length, 1);
	assert.equal(users[0].content, PREF);
	assert.equal('automated' in users[0], false, 'the user\'s own statement carries no new field: byte-for-byte what it was');
	await compact('c1');
	assert.equal(sources().find((s: any) => s.id === 'compact:session-a:c1').automated, undefined, 'someone typed in this session');
}));

test('a session only other extensions prompted: no statements, and its summaries are marked automated', () => speaker({ mode: 'tui' }, async ({ say, sources, compact, setSession }) => {
	await say(PREF, 'extension');
	await compact('c1');
	setSession('session-b');
	await say(PREF, 'interactive', Date.now() + 1);
	await compact('c2');
	const all = sources();
	assert.deepEqual(all.filter((s: any) => s.kind === 'user').map((s: any) => s.id.split(':')[1]), ['session-b']);
	assert.equal(all.find((s: any) => s.id === 'compact:session-a:c1').automated, true);
	assert.equal(all.find((s: any) => s.id === 'compact:session-b:c2').automated, undefined);
}));

test('the automated mark stays out of what the learning model is sent', () => speaker({ mode: 'tui' }, async ({ say, compact, inputs }) => {
	await say(PREF, 'extension');
	await compact('c1');
	for (let i = 0; i < 50 && !inputs.length; i++) await new Promise((r) => setTimeout(r, 10));
	assert.equal(inputs.length, 1);
	assert.doesNotMatch(inputs[0], /automated/u);
}));

for (const [label, setup, program] of [
	['print mode with neither end a terminal (a script)', { mode: 'print', hasUI: false, tty: { stdin: false, stdout: false } }, true],
	['JSON mode with neither end a terminal', { mode: 'json', hasUI: false, tty: { stdin: false, stdout: false } }, true],
	['print mode writing to a terminal (a person piping input)', { mode: 'print', hasUI: false, tty: { stdin: false, stdout: true } }, false],
	['print mode reading a terminal (output redirected)', { mode: 'print', hasUI: false, tty: { stdin: true, stdout: false } }, false],
	['RPC mode without terminals (a client app is a person)', { mode: 'rpc', hasUI: true, tty: { stdin: false, stdout: false } }, false],
	['an older Pi without `mode`, no UI and no terminal', { hasUI: false, tty: { stdin: false, stdout: false } }, true],
	['an older Pi without `mode`, with a UI', { hasUI: true, tty: { stdin: false, stdout: false } }, false],
] as const) test(`${label}: ${program ? 'a program, so no statements and automated summaries' : 'a person, as before'}`, () => speaker(setup as Speaker, async ({ say, sources, compact }) => {
	await say(PREF, undefined);
	await say('Actually that was wrong, it is port 5433.', setup.mode ? 'interactive' : undefined, Date.now() + 1);
	await compact('c1');
	const all = sources();
	assert.equal(all.filter((s: any) => s.kind === 'user').length, program ? 0 : 1);
	assert.equal(all.find((s: any) => s.kind === 'summary').automated, program ? true : undefined);
}));

test('a session another extension opens inside the person\'s own Pi is a program, terminal or not; opened by a host, or where nobody has a UI, it is as before', async () => {
	// Pi loads the extension anew for a session opened through its SDK, which reports print mode and no UI, and the terminal is the process's.
	const { default: load } = await import(new URL('./index.ts?anew', import.meta.url).href) as { default: typeof memoryEvolution };
	const child = (setup: Speaker, statements: number, why: string) => speaker({ mode: 'print', hasUI: false, load, beside: true, ...setup }, async ({ say, sources, compact }) => {
		await say(PREF, 'interactive');
		await compact('c1');
		assert.equal(sources().filter((s: any) => s.kind === 'user').length, statements, why);
		assert.equal(sources().find((s: any) => s.kind === 'summary').automated, statements ? undefined : true, why);
	});
	for (const mode of ['tui', 'rpc']) await speaker({ mode }, async ({ raw, say, sources }) => {
		await child({}, 1, 'no session has started');
		await raw('session_start');
		await child({}, 0, mode);
		await child({ mode: undefined }, 0, 'an older Pi without `mode`');
		await child({ host: { host: true } }, 1, 'a host says who speaks');
		await say(PREF, 'interactive');
		assert.equal(sources().filter((s: any) => s.kind === 'user').length, 1, 'the person beside it is still the person');
	});
	await speaker({ mode: 'print', hasUI: false }, async ({ raw }) => { await raw('session_start'); await child({}, 1, 'no UI in this process'); });
	await speaker({ host: { host: true } }, async ({ raw }) => { await raw('session_start'); await child({}, 1, 'a host\'s UI is no terminal'); });
});

test('a Pi started by another Pi is a program in any mode; a standalone Pi marks itself for the Pis it starts', async () => {
	const env: NodeJS.ProcessEnv = { [PARENT_PI_ENV]: '1' };
	await speaker({ mode: 'tui', env }, async ({ say, sources, compact }) => {
		await say(PREF, 'interactive');
		await compact('c1');
		assert.equal(sources().filter((s: any) => s.kind === 'user').length, 0);
		assert.equal(sources()[0].automated, true);
	});
	assert.equal(env[PARENT_PI_ENV], '1', 'the parent\'s marker is left as it was');
	const fresh: NodeJS.ProcessEnv = {};
	await speaker({ mode: 'tui', env: fresh }, async ({ say, sources }) => {
		assert.equal(fresh[PARENT_PI_ENV], String(process.pid));
		await say(PREF, 'interactive');
		assert.equal(sources().filter((s: any) => s.kind === 'user').length, 1, 'its own marker does not make it a child after a reload');
	});
});

test('an embedded host: Pi\'s SDK print mode without terminals is still its user, and the marker is neither read nor written', async () => {
	const env: NodeJS.ProcessEnv = { [PARENT_PI_ENV]: '1' };
	await speaker({ mode: 'print', hasUI: false, tty: { stdin: false, stdout: false }, env, host: { host: true, scope: 'user-42' } }, async ({ say, sources, compact }) => {
		await say(PREF, 'interactive');
		await compact('c1');
		assert.equal(sources().filter((s: any) => s.kind === 'user').length, 1);
		assert.equal(sources().find((s: any) => s.kind === 'summary').automated, undefined);
	});
	const fresh: NodeJS.ProcessEnv = {};
	await speaker({ env: fresh, host: { host: true } }, async () => { assert.equal(fresh[PARENT_PI_ENV], undefined); });
	// Another extension's prompt is not the host's user either.
	await speaker({ mode: 'print', hasUI: false, host: { host: true } }, async ({ say, sources }) => {
		await say(PREF, 'extension');
		assert.equal(sources().filter((s: any) => s.kind === 'user').length, 0);
	});
});

test('a feedback verdict in another extension\'s prompt is not the user\'s verdict', () => speaker({ mode: 'tui' }, async ({ say, stateDir }) => {
	const s = new MemoryStore(stateDir);
	try {
		s.capture({ id: 'user:old:1:x', scope: '/p', kind: 'user', content: PREF, createdAt: '2026-12-01T00:00:00.000Z' });
		s.finishEvolution(s.beginEvolution('user:old:1:x')!, [{ kind: 'preference', content: 'Use pnpm instead of npm.' }], 'test/active');
	} finally { s.close(); }
	const s2 = new MemoryStore(stateDir); const id = s2.readMemories()[0]!.id; s2.close();
	await say(`memory ${id} is useful`, 'extension');
	const s3 = new MemoryStore(stateDir);
	try { assert.equal(s3.readMemories()[0]!.feedback, undefined); } finally { s3.close(); }
	await say(`memory ${id} is useful`, 'interactive', Date.now() + 60_000);
	const s4 = new MemoryStore(stateDir);
	try { assert.equal(s4.readMemories()[0]!.feedback?.utility?.verdict, 'useful', 'the same words typed by the user are a verdict'); } finally { s4.close(); }
}));

test('each text another extension sent matches one message: a replay stays theirs, the user typing it later is the user', () => speaker({ mode: 'tui' }, async ({ raw, sources }) => {
	await raw('input', { type: 'input', text: PREF, source: 'extension' });
	const at = Date.now();
	const run = { messages: [{ role: 'user', timestamp: at, content: PREF }] };
	await raw('agent_end', run); await raw('agent_settled', { aborted: false });
	await raw('agent_end', run); await raw('agent_settled', { aborted: false });
	assert.equal(sources().filter((s: any) => s.kind === 'user').length, 0);
	await raw('input', { type: 'input', text: PREF, source: 'interactive' });
	await raw('agent_end', { messages: [{ role: 'user', timestamp: at + 1000, content: PREF }] }); await raw('agent_settled', { aborted: false });
	assert.equal(sources().filter((s: any) => s.kind === 'user').length, 1);
}));

test('a session switch keeps each session\'s own voice', () => speaker({ mode: 'tui' }, async ({ say, setSession, sources }) => {
	await say(PREF, 'interactive');
	setSession('session-b');
	await say(PREF, 'extension', Date.now() + 5);
	setSession('session-a');
	await say('Remember the staging host is atlas-stage.', 'interactive', Date.now() + 9);
	assert.deepEqual(sources().filter((s: any) => s.kind === 'user').map((s: any) => s.id.split(':')[1]), ['session-a', 'session-a']);
}));
