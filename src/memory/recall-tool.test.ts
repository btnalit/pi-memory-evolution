import { test } from "node:test";
import assert from "node:assert/strict";
import { recall, RECALL_LIMIT } from "./recall-tool.ts";
import { retrieveMemories } from "./retriever.ts";
import type { DurableMemory } from "./memory-store.ts";

const now = Date.parse("2026-12-09T00:00:00Z");
const day = (n: number) => new Date(now - n * 86_400_000).toISOString();
const memory = (id: string, content: string, patch: Partial<DurableMemory> = {}): DurableMemory => ({ id, content, kind: "fact", scope: "/home/v/project",
	sourceEntryId: "s-" + id, createdAt: day(2), updatedAt: day(2), revision: 1, layer: "durable", status: "provisional", ...patch });
const ids = (records: DurableMemory[], prompt: string) => recall(records, prompt, now).selected.map((m) => m.id);

const store = [
	memory("hermes", "Hermes-Memory-OS 用 PostgreSQL 存储会话摘要，端口 5433。", { scope: "/home/v/Hermes-Memory-OS" }),
	memory("sup", "pi-claude-supervisor 的审查队列在 SQLite 里，worker 每 30 秒轮询一次。", { scope: "/home/v/pi-claude-supervisor" }),
	memory("printer", "打印机在三楼，用 Brother 驱动。", { scope: "/home/v/home" }),
];

test("a hyphenated name is one identity in any case, and its distinctive parts find it", () => {
	assert.deepEqual(ids(store, "Hermes 的端口是多少"), ["hermes"]);
	assert.deepEqual(ids(store, "hermes-memory-os 的端口"), ["hermes"]);
	assert.deepEqual(ids(store, "PI-CLAUDE-SUPERVISOR 的审查队列"), ["sup"]);
	assert.deepEqual(ids(store, "supervisor 的 worker 多久轮询"), ["sup"]);
	assert.deepEqual(ids(store, "memory 用什么数据库"), [], "a part a concept owns (`memory`) does not name the repository");
});

test("an explicit lookup that names its subject is not refused for filler words around it", () => {
	const prompt = "pi-claude-supervisor 最近什么情况";
	assert.deepEqual(ids(store, prompt), ["sup"]);
	assert.deepEqual(retrieveMemories(store, prompt, 3, now).selected.map((m) => m.id), [], "automatic injection keeps the strict gate");
	assert.deepEqual(ids(store, "Brother 驱动的情况"), ["printer"]);
	assert.deepEqual(ids(store, "pi-claude-supervisor 项目最近在做什么"), ["sup"]);
	assert.deepEqual(ids(store, "视频的 status"), [], "a lone curated concept is not a subject");
});

test("older versions of the same subject from the same origin give their slot to the newest", () => {
	// The older states say 进度 in the user's language; the newest happens to be worded in English, so
	// it matched less of the question and used to rank below, or fall out entirely.
	const state = (id: string, content: string, age: number) => memory(id, content, { kind: "project_state", scope: "/home/v/pi-claude-supervisor", updatedAt: day(age) });
	const states = [
		state("a", "进度：pi-claude-supervisor CI 的性能优化尚未完成，下一步写文档。", 24),
		state("b", "进度：pi-claude-supervisor CI 的接入尚未完成，下一步等评审。", 35),
		state("c", "进度：pi-claude-supervisor CI 的修复超时尚未完成，下一步写文档。", 55),
		state("new", "pi-claude-supervisor CI work is done; next: release.", 17),
	];
	const ranked = recall(states, "supervisor 的 CI 现在进度如何", now).diagnostics.candidates;
	assert.ok(ranked.find((c) => c.id === "a")!.rankScore > ranked.find((c) => c.id === "new")!.rankScore, "fixture: relevance alone ranks an older state higher");
	assert.equal(ids(states, "supervisor 的 CI 现在进度如何")[0], "new");
	const pinned = states.map((m) => m.id === "c" ? { ...m, layer: "pinned" as const } : m);
	assert.equal(ids(pinned, "supervisor 的 CI 现在进度如何")[0], "c", "a pin still wins");
});

test("aging records say how old they are and dormant ones say they are stale", () => {
	const text = recall([memory("s", "NextTime-AI 的 RS1 样本采集进度：已导入 12 条。", { kind: "project_state", scope: "/home/v/NextTime-AI", updatedAt: day(60) })],
		"NextTime-AI 的 RS1 进度", now).text;
	assert.match(text, /"age":"60d"/u);
	assert.match(text, /"stale":true/u);
});

test("the answer counts what did not fit, and an empty answer lists what the store holds", () => {
	const many = Array.from({ length: RECALL_LIMIT + 3 }, (_, i) => memory(`w${i}`, `WireGuard 节点 node${i} 监听端口 5182${i}，对端是 peer${i}。`, { scope: `/home/v/net${i}` }));
	const full = recall(many, "WireGuard 节点的监听端口", now);
	assert.equal(full.selected.length, RECALL_LIMIT);
	assert.match(full.text, /3 more matched/u);
	const empty = recall(store, "视频剪辑用什么软件", now).text;
	assert.match(empty, /^No matching recallable memory/u);
	assert.match(empty, /Stored origins: .*Hermes-Memory-OS \(1, latest 2026-12-07\)/u);
	assert.ok(!empty.includes("/home/v"), "origins are named by basename, not full path");
});
