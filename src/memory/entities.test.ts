import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { entityKeys, entityIndex, hubLimit, namedBy } from "./entities.ts";
import { retrieveMemories, selectRelevantMemories } from "./retriever.ts";
import { MemoryStore } from "./memory-store.ts";
import type { DurableMemory } from "./memory-store.ts";

const now = Date.parse("2026-12-09T00:00:00Z");
const memory = (id: string, content: string, patch: Partial<DurableMemory> = {}): DurableMemory => ({ id, content, kind: "fact", scope: "/project",
	sourceEntryId: "s-" + id, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", revision: 1, layer: "durable", status: "confirmed", ...patch });
const ids = (records: DurableMemory[], prompt: string, link = true) => retrieveMemories(records, prompt, 3, now, { link }).selected.map((m) => m.id);

test("keys are names a record already states: shaped Latin words, capitalized names, literals, stated aliases", () => {
	const keys = entityKeys({ content: "WireGuard 在 OpenWrt 上监听 51820，配置在 /etc/wireguard/wg0.conf。Always ask Victor first. 三奶跑在 Hermes 上。",
		searchTerms: ["三奶", "Hermes", "端口", "art"] });
	for (const key of ["wireguard", "openwrt", "victor", "hermes", "三奶", "literal:/etc/wireguard/wg0.conf"]) assert.ok(keys.has(key), key);
	assert.ok(!keys.has("always"), "sentence filler is not a name");
	assert.ok(!keys.has("art"), "an alias the content does not state as a word is not a key");
	assert.ok(![...keys].some((key) => key.startsWith("concept:") || key === "端口"), "an alias that is only a curated concept names no thing");
});

test("a key on more than hubLimit records links nothing", () => {
	const records = Array.from({ length: 12 }, (_, i) => ({ id: String(i), keys: new Set(["pi", ...(i < 2 ? ["opsevo-x"] : [])]) }));
	const index = entityIndex(records, 12);
	assert.equal(hubLimit(12), 8);
	assert.ok(!index.has("pi"));
	assert.deepEqual(index.get("opsevo-x"), ["0", "1"]);
	assert.equal(hubLimit(1000), 50);
});

// The question the plan was written for: the selected record names the project, the answer names
// the tool, and only the tool's name ties them together.
const chain = [
	memory("release", "pi-memory-evolution 通过 release-please 发布，版本号由它管理。", { searchTerms: ["release-please", "发布"] }),
	memory("token", "release-please 的 workflow 使用 RELEASE_TOKEN 这个 secret 推送 tag。", { searchTerms: ["release-please", "token"] }),
	memory("printer", "打印机在三楼，用 Brother 驱动。"),
];

test("one hop through a shared name supplies the half of the question the selected record lacks", () => {
	const prompt = "pi-memory-evolution 发布用的 token 是哪个 secret";
	assert.deepEqual(ids(chain, prompt, false), ["release"], "fixture: the gates alone stop at the project record");
	const result = retrieveMemories(chain, prompt, 3, now);
	assert.deepEqual(result.selected.map((m) => m.id), ["release", "token"]);
	assert.equal(result.diagnostics.linked?.via, "release-please");
	assert.ok(result.diagnostics.linked?.supplies.length);
});

test("no link without a selected record, without a supplied question word, or through a hub", () => {
	assert.deepEqual(ids(chain, "今天天气怎么样"), [], "nothing selected, nothing to hop from");
	assert.deepEqual(ids(chain, "pi-memory-evolution 用什么发布"), ["release"], "the neighbour adds no word the question asked");
	const hub = Array.from({ length: 10 }, (_, i) => memory("hub" + i, `Pi 的第 ${i} 条笔记，关于缓存策略 ${i}。`));
	const records = [memory("anchor", "Opsevo-X 部署在 Pi 上。"), ...hub];
	const prompt = "Opsevo-X 部署在哪，缓存策略是什么";
	assert.ok(ids(records, prompt, false).includes("anchor"), "fixture: the anchor is selected");
	assert.equal(retrieveMemories(records, prompt, 3, now).diagnostics.linked, undefined, "`pi` is on 11 records, past hubLimit, so it links nothing");
	assert.deepEqual(ids(records, prompt), ids(records, prompt, false));
});

test("a link never reaches a record the gates exclude", () => {
	const patches: Partial<DurableMemory>[] = [{ status: "forgotten" }, { status: "conflicted" },
		{ feedback: { accuracy: { verdict: "incorrect", at: "2026-12-02T00:00:00Z", sourceId: "manual:test" } } }];
	for (const patch of patches) {
		const records: DurableMemory[] = [chain[0], { ...chain[1], ...patch }, chain[2]];
		assert.deepEqual(ids(records, "pi-memory-evolution 发布用的 token 是哪个 secret"), ["release"]);
	}
});

test("at most one link, and only when the selection has room", () => {
	const records = [...chain, memory("token2", "release-please 也需要 token 权限 contents: write。", { searchTerms: ["release-please"] })];
	assert.equal(ids(records, "pi-memory-evolution 发布用的 token 是哪个 secret").length, 2);
	assert.equal(selectRelevantMemories(records, "pi-memory-evolution 发布用的 token 是哪个 secret", 1, now).length, 1, "a full selection is left alone");
});

test("namedBy finds records that share a stated name with a reworded correction", () => {
	const records = [memory("wg", "WireGuard 监听 51820，OpenWrt 防火墙放行 UDP。"), memory("other", "打印机在三楼。")];
	assert.deepEqual([...namedBy("WireGuard 换到 51821 了", records)], ["wg"]);
	assert.deepEqual([...namedBy("今天下雨", records)], []);
});

test("learning shows a record that shares a name with the source after every containment match, never instead of one", () => {
	const dir = mkdtempSync(join(tmpdir(), "pme-entities-"));
	const store = new MemoryStore(dir);
	try {
		const at = (d: number) => new Date(Date.parse("2026-12-01T00:00:00Z") + d * 86_400_000).toISOString();
		store.capture({ id: "seed", scope: "/p", kind: "summary", createdAt: at(0),
			content: "## Critical Context\n- WireGuard 监听 51820，OpenWrt 防火墙放行 UDP 端口。\n- The printer is on floor three." });
		const wg = store.readMemories().find((m) => m.content.includes("WireGuard"))!;
		const printer = store.readMemories().find((m) => m.content.includes("printer"))!;
		store.capture({ id: "fix", scope: "/p", kind: "user", content: "WireGuard 换到 51821 了", createdAt: at(2) });
		const run = store.beginEvolution("fix")!;
		assert.ok(run.candidates.some((m) => m.id === wg.id), "the reworded correction is shown the record it corrects");
		assert.ok(!run.candidates.some((m) => m.id === printer.id));
		store.capture({ id: "both", scope: "/p", kind: "user", content: "Remember: the printer is on floor three. WireGuard too.", createdAt: at(3) });
		const second = store.beginEvolution("both")!;
		assert.equal(second.candidates[0].id, printer.id, "the containment match keeps its place ahead of a name-only match");
	} finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
