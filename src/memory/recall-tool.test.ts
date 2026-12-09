import { test } from "node:test";
import assert from "node:assert/strict";
import { recall, RECALL_BUDGET } from "./recall-tool.ts";
import { retrieveMemories } from "./retriever.ts";
import type { DurableMemory } from "./memory-store.ts";

const now = Date.parse("2026-12-09T00:00:00Z");
const day = (n: number) => new Date(now - n * 86_400_000).toISOString();
const memory = (id: string, content: string, patch: Partial<DurableMemory> = {}): DurableMemory => ({ id, content, kind: "fact", scope: "/home/v/project",
	sourceEntryId: "s-" + id, createdAt: day(2), updatedAt: day(2), revision: 1, layer: "durable", status: "provisional", ...patch });
const ids = (records: DurableMemory[], prompt: string) => recall(records, prompt, now).selected.map((m) => m.id);

test("a hyphenated name is one identity in any case; a path keeps its case", () => {
	const store = [
		memory("hermes", "Hermes-Memory-OS 用 PostgreSQL 存储会话摘要，端口 5433。"),
		memory("sup", "pi-claude-supervisor 的审查队列在 SQLite 里，worker 每 30 秒轮询一次。"),
		memory("atlas", "/srv/Atlas/config.toml 里的监听端口是 8080。"),
	];
	assert.deepEqual(ids(store, "hermes-memory-os 的端口"), ["hermes"]);
	assert.deepEqual(ids(store, "PI-CLAUDE-SUPERVISOR 的审查队列"), ["sup"]);
	assert.deepEqual(retrieveMemories(store, "PI-CLAUDE-SUPERVISOR 的审查队列", 3, now).selected.map((m) => m.id), ["sup"], "automatic recall folds it too");
	assert.deepEqual(ids(store, "/srv/atlas/config.toml 的监听端口"), [], "a typed path must match exactly, case included");
});

test("an explicit lookup carries up to five claims; what is pushed unasked stays at three", () => {
	const many = Array.from({ length: 7 }, (_, i) => memory(`w${i}`, `WireGuard 节点 node${i} 监听端口 5182${i}，对端是 peer${i}。`, { scope: `/home/v/net${i}` }));
	const answer = recall(many, "WireGuard 节点的监听端口", now);
	assert.equal(answer.selected.length, RECALL_BUDGET.rows);
	assert.equal(answer.text.split("\n").filter((line) => line.startsWith("{")).length, RECALL_BUDGET.rows);
	assert.ok(Buffer.byteLength(answer.text) <= RECALL_BUDGET.bytes);
	assert.equal(retrieveMemories(many, "WireGuard 节点的监听端口", 3, now).selected.length, 3);
	assert.match(recall(many, "视频剪辑用什么软件", now).text, /^No matching recallable memory/u);
});

test("aging records say how old they are, and dormant ones say they are stale", () => {
	const old = memory("s", "NextTime-AI 的 RS1 样本采集进度：已导入 12 条。", { kind: "project_state", updatedAt: day(60) });
	const text = recall([old], "NextTime-AI 的 RS1 进度", now).text;
	assert.match(text, /"aging":true,"age":"60d","stale":true/u);
	assert.equal(retrieveMemories([old], "NextTime-AI 的 RS1 进度", 3, now).selected.length, 0, "dormant records are never pushed unasked");
	assert.doesNotMatch(recall([memory("f", "NextTime-AI 的 RS1 样本存放在 /data/rs1。")], "NextTime-AI 的 RS1 样本", now).text, /"age"|"stale"/u);
});
