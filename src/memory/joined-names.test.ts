import { test } from "node:test";
import assert from "node:assert/strict";
import { documentCacheSize, rankMemories, resolveRecallQuery, retrieveMemories, selectRelevantMemories } from "./retriever.ts";
import { features } from "./search.ts";
import type { DurableMemory } from "./memory-store.ts";

// "claudecode 端口" did not find "Claude Code 端口是…", nor "open webui" a record that says "openwebui".
const now = Date.parse("2026-12-22T00:00:00Z");
const memory = (id: string, content: string, extra: Partial<DurableMemory> = {}): DurableMemory => ({ id, content, kind: "fact", scope: "/project", sourceEntryId: "s1",
	createdAt: "2026-12-20T00:00:00Z", updatedAt: "2026-12-20T00:00:00Z", revision: 1, layer: "durable", status: "confirmed", ...extra });
const ids = (prompt: string, store: DurableMemory[], history: string[] = []) => selectRelevantMemories(store, resolveRecallQuery(prompt, history), 3, now).map((m) => m.id);
const NAMES = ["Claude Code", "Open WebUI", "Home Assistant", "Uptime Kuma", "VS Code", "Docker Compose", "Router OS", "Node Red", "Next Cloud", "Click House"];
const as = { apart: (n: string) => n, lower: (n: string) => n.toLowerCase(), hyphen: (n: string) => n.replace(" ", "-").toLowerCase(), joined: (n: string) => n.replace(" ", "").toLowerCase(), Joined: (n: string) => n.replace(" ", "") };

test("a name of two words is found however it is written on either side, and only that name", () => {
	const FACTS = [(n: string) => `${n} 端口是 3001`, (n: string) => `${n} logs are kept for 90 days`];
	const ASKS = [(n: string) => [`${n} 端口`, `帮我查一下 ${n} 的端口是多少`], (n: string) => [`how long do we keep ${n} logs?`]];
	for (const [stored, record] of Object.entries(as)) for (const [asked, question] of Object.entries(as)) for (const [k, fact] of FACTS.entries()) {
		const store = NAMES.map((name) => memory(name, fact(record(name))));
		for (const name of NAMES) for (const prompt of ASKS[k]!(question(name))) assert.deepEqual(ids(prompt, store), [name], `${stored}/${asked}: ${prompt}`);
	}
});

test("only two whole neighbouring words with the same letters are one name", () => {
	const tea = memory("tea", "茶在柜子里。");
	const kept = (prompt: string, content: string, extra: Partial<DurableMemory> = {}) => assert.deepEqual(ids(prompt, [memory("it", content, extra), tea]), [], `${prompt} | ${content}`);
	kept("claudecode 端口", "Claude Desktop 端口是 3001。");
	kept("claudecode 端口", "Claude 的 Code 端口是 3001。");
	kept("claudecode 端口", "Claude, Code 端口是 3001。");
	kept("claudecode 端口", "Claude Codex 端口是 3001。");
	kept("openwebui 端口", "Open Web UI 端口是 3001。");
	kept("open webuis2 端口", "openwebui 端口是 3001。");
	// Too short to be more than chance.
	kept("todo 端口", "To Do 端口是 3001。");
	// What a path is called says nothing of what the record is about.
	kept("openwebui 端口", "配置放在 /srv/open-webui/app.json，端口是 3001。");
	// A question quoted in a record is not its answer.
	kept("claudecode 部署", "测试问句是“Claude Code 部署在哪？”，已修好。");
	assert.deepEqual(ids("claudecode 部署在哪", [memory("it", "Claude Code 部署在 A 机房。"), tea]), ["it"]);
});

test("an alias states the name written either way, and a plural is the same name", () => {
	for (const [alias, asked] of [["Claude Code", "claudecode"], ["claudecode", "claude code"]] as const)
		assert.deepEqual(ids(`${asked} 端口`, [memory("it", "助手的端口是 3001。", { searchTerms: [alias] })]), ["it"], alias);
	assert.deepEqual(ids("where are the healthchecks deployed?", [memory("it", "The health check is deployed in room A.")]), ["it"]);
	assert.deepEqual(ids("where are the health checks deployed?", [memory("it", "The healthcheck is deployed in room A.")]), ["it"]);
});

test("both ways of writing one name are found side by side, and count as one word", () => {
	const store = [memory("apart", "Claude Code 端口是 3001。"), memory("joined", "claudecode 端口改过一次。"), memory("other", "Redis 端口是 6379。")];
	for (const prompt of ["claudecode 端口", "claude code 端口", "ClaudeCode 端口"]) {
		const ranked = rankMemories(store, resolveRecallQuery(prompt), now);
		assert.deepEqual(ranked.map((r) => r.memory.id).sort(), ["apart", "joined"], prompt);
		// Neither way of writing it covers more of the question than the other.
		assert.deepEqual(ranked.map((r) => r.coverage), [1, 1], prompt);
	}
});

test("a record that writes the name another way weighs as one that writes it as asked", () => {
	const answer = (written: string, prompt: string) => {
		const store = [memory("it", `${written} 部署在 A 机房。`), memory("nas", "备份在 NAS 上。"), memory("tea", "茶在柜子里。")];
		return retrieveMemories(store, resolveRecallQuery(prompt), 3, now).diagnostics.candidates;
	};
	// The store knows the name, so a record about the rest of the question is no thin match either.
	for (const [written, asked] of [["Claude Code", "claudecode"], ["claudecode", "claude code"]] as const) for (const prompt of [`${asked} 备份`, `${asked} 备份在哪`])
		assert.deepEqual(answer(written, prompt), answer(asked, prompt), `${written}: ${prompt}`);
	assert.deepEqual(answer("Claude Code", "claudecode 备份").map((c) => c.id).sort(), ["it", "nas"]);
});

test("a follow-up keeps the name, a dormant state is revived by it, and pasted code asks for it too", () => {
	assert.deepEqual(ids("版本呢？", [memory("it", "Claude Code 版本是 2.1。"), memory("other", "Redis 版本是 7.4。")], ["claudecode 端口"]), ["it"]);
	const old = "2026-12-01T00:00:00Z", state = memory("old", "[done] Claude Code 迁移已完成。", { kind: "project_state", status: "provisional", createdAt: old, updatedAt: old });
	// Read for the first time by the second pass: nothing of it was known when the live records were read.
	documentCacheSize(true);
	assert.deepEqual(retrieveMemories([memory("other", "Redis 端口是 6379。"), state], resolveRecallQuery("claudecode 迁移做了吗？"), 3, now).selected.map((m) => m.id), ["old"]);
	assert.deepEqual(ids("为什么 openwebui 起不来？\n```ts\nconst port = 3001;\nstart(port);\n```", [memory("it", "Open WebUI 起不来时先看磁盘。"), memory("tea", "茶在柜子里。")]), ["it"]);
});

test("a record edited or read again gives the same answer, and the default word sets do not change", () => {
	const was = memory("it", "Claude Code 端口是 3001。"), is = { ...was, content: "Codex 端口是 3001。" };
	assert.deepEqual(ids("claudecode 端口", [was]), ["it"]);
	assert.deepEqual(ids("claudecode 端口", [is]), []);
	assert.deepEqual(ids("claudecode 端口", [was]), ["it"]);
	assert.deepEqual([...features("Claude Code 端口")].sort(), ["claude", "code", "concept:port"]);
	assert.deepEqual([...features("claudecode 端口", false, "both")].sort(), ["claudecode", "concept:port"]);
});
