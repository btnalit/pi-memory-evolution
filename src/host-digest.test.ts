import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import memoryEvolution, { createMemoryEvolution, type DurableMemory, type HostDigest, type MemoryEvolutionDependencies } from './index.ts';
import { MemoryStore } from './memory/memory-store.ts';

// A host can take the digest instead of having it appended to the system prompt, and can narrow what
// the agent sees (docs/embedding.md). Without either, the system prompt path is unchanged.
const SUMMARY = '## Critical Context\n- SQLite 数据库端口是 5432。\n- SQLite 数据库认证使用本地凭据。\n- The deploy target is the staging cluster.';
async function load(options: Partial<MemoryEvolutionDependencies> = {}, factory = false) {
	const dir = mkdtempSync(join(tmpdir(), 'pme-digest-')), stateDir = join(dir, 'state');
	const seed = new MemoryStore(stateDir);
	try { seed.capture({ id: 'seed', scope: '/origin', kind: 'summary', content: SUMMARY, createdAt: new Date().toISOString() }); } finally { seed.close(); }
	const hooks = new Map<string, any>(), tools = new Map<string, any>(); let command: any; const notes: string[] = [];
	const pi = { on: (e: string, h: any) => hooks.set(e, h), registerTool: (t: any) => tools.set(t.name, t), registerCommand: (_n: string, o: any) => { command = o.handler; } } as unknown as ExtensionAPI;
	const ctx = { cwd: dir, hasUI: true, model: undefined, modelRegistry: { getAvailable: () => [] }, sessionManager: { getSessionId: () => 's1', getBranch: () => [] },
		ui: { notify: (t: string) => notes.push(t) } } as unknown as ExtensionContext;
	if (factory) await createMemoryEvolution({ stateDir, ...options })(pi);
	else await memoryEvolution(pi, { env: {}, complete: async () => ({ model: 'm', text: '{"memories":[]}' }), ...options, stateDir });
	const prompt = (text: string) => hooks.get('before_agent_start')({ prompt: text, systemPrompt: 'Base' }, ctx);
	const recall = async (query: string) => (await tools.get('memory_recall').execute('t', { query }, undefined, undefined, ctx)).content[0].text as string;
	const explain = async () => { await command('explain', ctx); return notes.at(-1) ?? ''; };
	const ids = () => { const s = new MemoryStore(stateDir); try { return s.readMemories().map((m) => ({ id: m.id, content: m.content })); } finally { s.close(); } };
	const status = async () => { await command('status', ctx); return notes.at(-1) ?? ''; };
	const run = (args: string) => command(args, ctx);
	return { prompt, recall, explain, status, run, notes, ids, hooks, ctx, close: async () => { await hooks.get('session_shutdown')?.({}, ctx); rmSync(dir, { recursive: true, force: true }); } };
}

test('without host settings the digest is appended to the system prompt as before', async () => {
	const f = await load();
	try {
		const result = await f.prompt('SQLite 数据库端口是多少？');
		assert.match(result.systemPrompt, /^Base\n\n/u);
		assert.match(result.systemPrompt, /5432/u);
		assert.match(await f.recall('SQLite port'), /5432/u);
	} finally { await f.close(); }
});

test('without host settings the digest and memory_recall keep the 0.12.x evidence words', async () => {
	const f = await load();
	try {
		const { systemPrompt } = await f.prompt('SQLite 数据库端口是多少？');
		assert.match(systemPrompt, /"evidence":"summary\/local"/u);
		assert.doesNotMatch(systemPrompt, /"evidence":"(stated|inferred|observed|corrected)\//u);
		const lookup = await f.recall('SQLite port');
		assert.match(lookup, /"evidence":"summary\/local"/u);
		assert.doesNotMatch(lookup, /"evidence":"(stated|inferred|observed|corrected)\//u);
	} finally { await f.close(); }
});

test('an embedded host gets provenance evidence words in the digest and memory_recall', async () => {
	const seen: HostDigest[] = [];
	const cases: [Partial<MemoryEvolutionDependencies>, boolean][] = [[{ onDigest: (d) => seen.push(d) }, false], [{ onDigest: (d) => seen.push(d) }, true], [{ filter: () => true }, false], [{}, true]];
	for (const [options, factory] of cases) {
		seen.length = 0;
		const f = await load(options, factory);
		try {
			const result = await f.prompt('SQLite 数据库端口是多少？');
			const text = options.onDigest ? seen[0].text! : result.systemPrompt;
			assert.match(text, /"evidence":"inferred\/local"/u);
			assert.doesNotMatch(text, /"evidence":"(summary|user_statement|tool_observation|manual_correction)\//u);
			const lookup = await f.recall('SQLite port');
			assert.match(lookup, /"evidence":"inferred\/local"/u);
			assert.doesNotMatch(lookup, /"evidence":"(summary|user_statement|tool_observation|manual_correction)\//u);
		} finally { await f.close(); }
	}
});

test('onDigest receives the digest and the system prompt is left alone', async () => {
	const seen: HostDigest[] = [];
	for (const factory of [false, true]) {
		seen.length = 0;
		const f = await load({ onDigest: (d) => seen.push(d) }, factory);
		try {
			assert.equal(await f.prompt('SQLite 数据库端口是多少？'), undefined, 'no system prompt change');
			assert.equal(seen.length, 1);
			assert.match(seen[0].text!, /5432/u);
			assert.equal(seen[0].prompt, 'SQLite 数据库端口是多少？');
			const port = f.ids().find((m) => m.content.includes('5432'))!;
			assert.ok(seen[0].ids.includes(port.id), 'full record ids of what the text shows');
			const lines = seen[0].text!.split('\n').filter((l) => l.startsWith('{'));
			assert.deepEqual(seen[0].lines, seen[0].ids.map((id, i) => ({ id, line: lines[i] })), 'each id with its line of the text');
			assert.ok(lines.length > 0 && seen[0].text!.endsWith(`\n${lines.join('\n')}\n`));
			// A prompt with nothing to recall still reaches the host, so it can clear an earlier digest.
			assert.equal(await f.prompt('What do you know about ornithology?'), undefined);
			const { signal: _s, ...rest } = seen[1];
			assert.deepEqual(rest, { text: undefined, ids: [], lines: [], prompt: 'What do you know about ornithology?', seq: 2 });
			assert.equal(seen[0].seq, 1);
			assert.ok(seen[0].signal.aborted, 'the next prompt aborts the earlier digest');
			assert.ok(!seen[1].signal.aborted, 'the current digest stays live');
			// An empty prompt aborts the earlier digest too, and the host gets an empty one for it.
			assert.equal(await f.prompt('   '), undefined);
			assert.ok(seen[1].signal.aborted, 'an empty prompt supersedes the earlier digest');
			const { signal: _e, ...blank } = seen[2];
			assert.deepEqual(blank, { text: undefined, ids: [], lines: [], prompt: '   ', seq: 3 });
			assert.match(await f.explain(), /"delivery": "host"/u);
		} finally { await f.close(); }
	}
});

test('a callback still placing a digest when it is superseded can tell: its signal is aborted and a newer seq exists', async () => {
	const seen: HostDigest[] = [];
	let release!: () => void;
	const hold = new Promise<void>((r) => { release = r; });
	const placed: { seq: number; text: string | undefined }[] = [];
	// The host's own discipline: keep the highest seq, place nothing whose signal is aborted.
	let highest = 0;
	const onDigest = async (d: HostDigest) => {
		seen.push(d);
		if (d.seq === 1) await hold;
		if (d.signal.aborted || d.seq < highest) return;
		highest = d.seq; placed.push({ seq: d.seq, text: d.text });
	};
	const f = await load({ onDigest, onDigestTimeoutMs: 30 });
	try {
		await f.prompt('SQLite 数据库端口是多少？');
		assert.ok(seen[0].signal.aborted, 'the wait ran out, so the first digest is no longer to be placed');
		await f.prompt('What do you know about ornithology?');
		release(); await new Promise((r) => setTimeout(r, 10));
		assert.deepEqual(placed, [{ seq: 2, text: undefined }], 'the late first digest did not overwrite the second');
		assert.match(await f.status(), /did not finish within 0\.03s on 1 prompt/u);
	} finally { await f.close(); }
});

test('shutdown ends the wait for a callback and aborts the digest it holds', async () => {
	let seen: HostDigest | undefined;
	const f = await load({ onDigest: (d) => { seen = d; return new Promise(() => {}); } });
	const turn = f.prompt('SQLite 数据库端口是多少？');
	await new Promise((r) => setTimeout(r, 10));
	const started = Date.now();
	await f.close();
	assert.equal(await turn, undefined);
	assert.ok(Date.now() - started < 2000, 'the prompt did not wait out the full timeout');
	assert.ok(seen!.signal.aborted);
});

test('when recall fails the host still hears about the prompt, with no text', async () => {
	const seen: HostDigest[] = [];
	const f = await load({ onDigest: (d) => seen.push(d), filter: () => true });
	try {
		await f.prompt('SQLite 数据库端口是多少？');
		assert.match(seen[0].text!, /5432/u);
		// Break recall for the next prompt: the store's read throws.
		const proto = MemoryStore.prototype as any; const read = proto.cached;
		proto.cached = () => { throw new Error('disk gone'); };
		try { assert.equal(await f.prompt('SQLite 认证用什么？'), undefined); } finally { proto.cached = read; }
		assert.equal(seen.length, 2);
		assert.equal(seen[1].text, undefined);
		assert.deepEqual([seen[1].ids, seen[1].lines], [[], []]);
		assert.equal(seen[1].failed, true);
		assert.equal(seen[1].prompt, 'SQLite 认证用什么？');
		assert.ok(f.notes.some((t) => /Memory operation failed/u.test(t)), 'the failure is still reported');
	} finally { await f.close(); }
});

test('the prompt a host receives is the normalized one', async () => {
	const seen: HostDigest[] = [];
	const f = await load({ onDigest: (d) => seen.push(d) }, true);
	try {
		await f.prompt('<!-- route: a1 -->\nSQLite 数据库端口是多少？');
		assert.equal(seen[0].prompt, 'SQLite 数据库端口是多少？');
		assert.match(seen[0].text!, /5432/u);
	} finally { await f.close(); }
});

test('a record the filter hides does not take a digest slot, and the filter cannot change what is shown', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-slot-')), stateDir = join(dir, 'state');
	const at = new Date().toISOString();
	const seed = new MemoryStore(stateDir);
	try {
		seed.capture({ id: 'slots', scope: '/origin', kind: 'summary', createdAt: at,
			content: '## Critical Context\n- SQLite 数据库端口是 5432。\n- SQLite 数据库认证使用本地凭据。\n- SQLite 数据库每天凌晨两点备份。\n- SQLite 数据库文件放在 /var/db 目录。\n- SQLite 数据库日志保留七天。' });
	} finally { seed.close(); }
	const seen: HostDigest[] = [];
	const hooks = new Map<string, any>();
	const pi = { on: (e: string, h: any) => hooks.set(e, h), registerTool() {}, registerCommand() {} } as unknown as ExtensionAPI;
	const ctx = { cwd: dir, hasUI: false, model: undefined, modelRegistry: { getAvailable: () => [] }, sessionManager: { getSessionId: () => 's1', getBranch: () => [] } } as unknown as ExtensionContext;
	let mutated = 0;
	const views = new Map<string, unknown[]>();
	await createMemoryEvolution({ stateDir, onDigest: (d) => { seen.push(d); },
		filter: (m) => { views.set(m.id, [...(views.get(m.id) ?? []), m]); try { (m as any).content = 'changed'; } catch { mutated++; } return !m.content.includes('/var/db'); } })(pi);
	try {
		await hooks.get('before_agent_start')({ prompt: 'SQLite 数据库的配置有哪些？', systemPrompt: 'Base' }, ctx);
		await hooks.get('before_agent_start')({ prompt: 'SQLite 数据库的配置有哪些？', systemPrompt: 'Base' }, ctx);
		// Nothing changed in between, so the filter saw the same frozen copy both times, not a new one.
		assert.ok([...views.values()].every((v) => v.length === 2 && v[0] === v[1]), 'one frozen copy per record until the store changes');
		const lines = seen[0].text!.split('\n').filter((l) => l.startsWith('{'));
		// Unfiltered, the hidden record is one of the three shown; filtered, the next record takes its place.
		assert.equal(lines.length, 3, 'three slots, all filled by records the filter kept');
		assert.doesNotMatch(seen[0].text!, /\/var\/db|changed/u);
		assert.match(seen[0].text!, /5432/u);
		assert.ok(mutated > 0, 'the record the filter sees is frozen');
		// A change to the store gives the filter the record as it is now.
		const id = [...views.keys()][0]!;
		const s = new MemoryStore(stateDir);
		try { s.act(id, 'pin'); } finally { s.close(); }
		await hooks.get('before_agent_start')({ prompt: 'SQLite 数据库的配置有哪些？', systemPrompt: 'Base' }, ctx);
		assert.equal((views.get(id)!.at(-1) as { layer: string }).layer, 'pinned');
	} finally { await hooks.get('session_shutdown')?.({}, ctx); rmSync(dir, { recursive: true, force: true }); }
});

test('a throwing onDigest does not fail the turn or fall back to the system prompt', async () => {
	const f = await load({ onDigest: () => { throw new Error('host bug'); } });
	try { assert.equal(await f.prompt('SQLite 数据库端口是多少？'), undefined); } finally { await f.close(); }
});

test('the host filter removes records from the digest and from memory_recall, never adds', async () => {
	const uses: string[] = [];
	const f = await load({ filter: (m, use) => { uses.push(use); return !m.content.includes('5432'); } });
	try {
		const digest = (await f.prompt('SQLite 数据库端口和认证？'))?.systemPrompt ?? '';
		assert.doesNotMatch(digest, /端口是 5432/u);
		assert.doesNotMatch(await f.recall('SQLite port 端口'), /端口是 5432/u);
		assert.match(await f.recall('SQLite 认证'), /本地凭据/u, 'records the filter keeps are still found');
		assert.ok(uses.includes('digest') && uses.includes('recall'));
		assert.match(await f.explain(), /"hostHiddenRecords": 1/u);
		assert.equal(f.ids().length, 3, 'filtering changes nothing in the store');
		assert.doesNotMatch(await f.status(), /Host filter/u, 'a synchronous filter raises no warning');
	} finally { await f.close(); }
	// A filter that throws or returns a non-boolean hides the record: it is a permission boundary.
	for (const filter of [() => { throw new Error('host bug'); }, () => 'yes' as unknown as boolean]) {
		const g = await load({ filter });
		try {
			assert.equal(await g.prompt('SQLite 数据库端口是多少？'), undefined);
			assert.doesNotMatch(await g.recall('SQLite port'), /端口是 5432/u);
		} finally { await g.close(); }
	}
});

test('an async onDigest is awaited before the model call, and an async rejection does not end the process', async () => {
	let placed = false;
	const f = await load({ onDigest: async () => { await new Promise((r) => setTimeout(r, 20)); placed = true; } }, true);
	try { assert.equal(await f.prompt('SQLite 数据库端口是多少？'), undefined); assert.ok(placed, 'host work done before the turn goes on'); } finally { await f.close(); }
	const g = await load({ onDigest: async () => { throw new Error('host async bug'); } }, true);
	try { assert.equal(await g.prompt('SQLite 数据库端口是多少？'), undefined); } finally { await g.close(); }
	// An async filter is a mistake: its promise is not `true`, so it hides the record, and a rejection is not left unhandled.
	const h = await load({ filter: (async () => { throw new Error('host async filter'); }) as unknown as () => boolean }, true);
	try {
		assert.equal(await h.prompt('SQLite 数据库端口是多少？'), undefined);
		assert.doesNotMatch(await h.recall('SQLite port'), /端口是 5432/u);
		await new Promise((r) => setTimeout(r, 20));
		// The host is told once, not on every record or prompt, and status keeps saying it.
		assert.equal(h.notes.filter((t) => /filter returned a promise/u.test(t)).length, 1);
		assert.match(await h.status(), /Host filter: returned a promise at least once; the records it did so for were hidden/u);
	} finally { await h.close(); }
	// A promise for one record hides that record only: the others the filter returned `true` for stay.
	const k = await load({ filter: ((m: DurableMemory) => m.content.includes('5432') ? Promise.resolve(true) : true) as unknown as () => boolean }, true);
	try {
		assert.doesNotMatch(await k.recall('SQLite port'), /端口是 5432/u);
		assert.match(await k.recall('SQLite 数据库认证'), /本地凭据/u);
		assert.deepEqual(k.notes.filter((t) => /filter returned a promise/u.test(t)), ["The host's memory filter returned a promise; each record it did so for is hidden. A filter must return true or false synchronously."]);
		assert.match(await k.status(), /Host filter: returned a promise at least once; the records it did so for were hidden/u);
	} finally { await k.close(); }
});

test('the filter is not asked about any record for a recall query with nothing to search for', async () => {
	let calls = 0;
	const f = await load({ filter: () => { calls++; return true; } });
	try {
		assert.match(await f.recall('?'), /No matching/u);
		assert.equal(calls, 0);
		await f.recall('SQLite port');
		assert.ok(calls > 0);
	} finally { await f.close(); }
});

test('a prompt with no words of its own asks the filter only when it follows up an earlier topic', async () => {
	let calls = 0;
	const f = await load({ onDigest: () => {}, filter: () => { calls++; return true; } });
	try {
		await f.prompt('继续');
		assert.equal(calls, 0, 'nothing to search for: no earlier topic in the session');
		assert.doesNotMatch(await f.explain(), /hostHiddenRecords/u);
		const earlier = { type: 'message', id: 'u1', message: { role: 'user', timestamp: Date.now(), content: 'SQLite 数据库端口和认证？' } };
		(f.ctx.sessionManager as any).buildContextEntries = () => [earlier];
		await f.prompt('继续');
		assert.ok(calls > 0, 'a follow-up searches the earlier topic, so the filter is asked');
		assert.match(await f.explain(), /"hostHiddenRecords": 0/u);
		calls = 0;
		await f.prompt('new topic');
		assert.equal(calls, 0, 'a prompt that only switches topic drops the earlier one: nothing to search for');
		assert.doesNotMatch(await f.explain(), /hostHiddenRecords/u);
	} finally { await f.close(); }
});

test('the filter sees only active records, and a change made through the running extension reaches it on the next prompt', async () => {
	const seen: { id: string; status: string; layer: string }[] = [];
	const f = await load({ onDigest: () => {}, filter: (m) => { seen.push({ id: m.id, status: m.status, layer: m.layer }); return true; } });
	try {
		const [port, auth] = [f.ids().find((m) => m.content.includes('5432'))!, f.ids().find((m) => m.content.includes('凭据'))!];
		await f.prompt('SQLite 数据库端口和认证？');
		assert.ok(seen.some((s) => s.id === port.id));
		// Written on the extension's own connection, not another one: its cache is cleared, not re-read by version.
		await f.run(`forget ${port.id}`);
		await f.run(`pin ${auth.id}`);
		seen.length = 0;
		await f.prompt('SQLite 数据库端口和认证？');
		assert.ok(!seen.some((s) => s.id === port.id), 'a forgotten record is never handed to the host');
		assert.ok(seen.every((s) => s.status !== 'forgotten' && s.status !== 'conflicted'));
		assert.equal(seen.find((s) => s.id === auth.id)?.layer, 'pinned', 'the filter sees the record as it is now');
		assert.match(await f.explain(), /"hostHiddenRecords": 0/u, 'a forgotten record is not counted as hidden');
	} finally { await f.close(); }
});

test('a conflicted record is never handed to the filter, for the digest or for memory_recall', async () => {
	const seen: { id: string; status: string; use: string }[] = [];
	const f = await load({ onDigest: () => {}, filter: (m, use) => { seen.push({ id: m.id, status: m.status, use }); return true; } });
	try {
		const [port, auth] = [f.ids().find((m) => m.content.includes('5432'))!, f.ids().find((m) => m.content.includes('凭据'))!];
		await f.run(`conflict ${port.id} ${auth.id}`);
		await f.prompt('SQLite 数据库端口和认证？');
		await f.recall('SQLite port and auth');
		assert.ok(seen.some((s) => s.use === 'digest') && seen.some((s) => s.use === 'recall'), 'the filter was asked for both uses');
		assert.ok(!seen.some((s) => s.id === port.id || s.id === auth.id), 'neither side of the conflict reaches the host');
		assert.ok(seen.every((s) => s.status !== 'conflicted'));
		assert.match(await f.explain(), /"hostHiddenRecords": 0/u, 'a conflicted record is not counted as hidden');
	} finally { await f.close(); }
});

test('/memory explain leaves hostHiddenRecords out when the prompt had nothing to search for', async () => {
	const f = await load({ onDigest: () => {}, filter: () => false });
	try {
		await f.prompt('SQLite 数据库端口和认证？');
		assert.match(await f.explain(), /"hostHiddenRecords": [1-9]/u);
		await f.prompt('?? !!');
		const text = await f.explain();
		assert.doesNotMatch(text, /hostHiddenRecords/u);
		assert.match(text, /"delivery": "host"/u);
	} finally { await f.close(); }
});

test('with a filter set, a forgotten best answer still keeps recall from offering a substitute', async () => {
	const digests: (string | undefined)[][] = [[], []];
	for (const [i, filter] of [[0, undefined], [1, () => true]] as const) {
		const f = await load({ onDigest: (d) => { digests[i].push(d.text); }, ...(filter ? { filter } : {}) });
		try {
			await f.run(`forget ${f.ids().find((m) => m.content.includes('5432'))!.id}`);
			await f.prompt('SQLite 数据库端口是多少？');
		} finally { await f.close(); }
	}
	assert.deepEqual(digests[1], digests[0], 'the filter changes nothing a forgotten record decides');
});

test('a failure reading the previous turn still leaves this prompt its digest, and aborts the earlier one', async () => {
	const seen: HostDigest[] = [];
	const f = await load({ onDigest: (d) => { seen.push(d); } });
	const capture = MemoryStore.prototype.capture;
	try {
		await f.prompt('SQLite 数据库端口是多少？');
		// No agent_settled on this host: the turn is read at the next prompt, and that write fails.
		await f.hooks.get('agent_end')({ messages: [{ role: 'user', timestamp: Date.now(), content: 'Remember, staging uses port 8443.' }] }, f.ctx);
		MemoryStore.prototype.capture = () => { throw new Error('database is locked'); };
		await f.prompt('SQLite 数据库认证？');
		assert.equal(seen.length, 2, 'the host hears about this prompt');
		assert.ok(seen[0].signal.aborted, 'the earlier digest is no longer the one to place');
		assert.equal(seen[1].prompt, 'SQLite 数据库认证？');
		assert.match(seen[1].text ?? '', /凭据/u);
		assert.ok(f.notes.some((n) => /Memory operation failed/u.test(n)), 'the failed read is still reported');
	} finally { MemoryStore.prototype.capture = capture; await f.close(); }
});

test('the host fields lead /memory explain, so the clipped text never cuts them', async () => {
	const f = await load({ onDigest: () => {}, filter: () => true });
	try {
		await f.prompt('SQLite 数据库端口和认证？');
		assert.match(await f.explain(), /\n\{\s*"hostHiddenRecords": 0,\s*"delivery": "host"/u);
	} finally { await f.close(); }
});

test('createMemoryEvolution refuses an onDigest or filter that is not a function', () => {
	assert.throws(() => createMemoryEvolution({ onDigest: 'yes' as never }), /onDigest must be a function/u);
	assert.throws(() => createMemoryEvolution({ filter: true as never }), /filter must be a function/u);
});

test('a record the filter hides from the digest alone still comes back from memory_recall', async () => {
	const seen: HostDigest[] = [];
	// The record type is exported, so a host can type its filter without a deep import.
	const filter = (m: Readonly<DurableMemory>, use: 'digest' | 'recall') => !(use === 'digest' && m.content.includes('5432'));
	const f = await load({ filter, onDigest: (d) => seen.push(d) });
	try {
		await f.prompt('SQLite 数据库端口是多少？');
		assert.doesNotMatch(seen[0]!.text ?? '', /端口是 5432/u, 'hidden from the digest');
		assert.match(await f.recall('SQLite port'), /5432/u, 'returned by recall');
	} finally { await f.close(); }
});

test('after an empty prompt, /memory explain no longer shows the previous prompt\'s recall', async () => {
	const f = await load();
	try {
		await f.prompt('SQLite 数据库端口是多少？');
		assert.match(await f.explain(), /"injected": [1-9]/u);
		await f.prompt('   ');
		const after = await f.explain();
		assert.match(after, /"prompt": "empty: nothing recalled"/u);
		assert.match(after, /"injected": 0/u);
	} finally { await f.close(); }
});
