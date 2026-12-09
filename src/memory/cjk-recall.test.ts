import { test } from "node:test";
import assert from "node:assert/strict";
import { selectRelevantMemories } from "./retriever.ts";
import { queryFeatures } from "./query.ts";
import { features } from "./search.ts";
import type { DurableMemory } from "./memory-store.ts";

// Synthetic Chinese regression fixture. Every record names its subject with a word the ICU
// segmenter has no dictionary entry for (路由器, 网关, 线程池, 张伟, 小红书, 续期), so it comes out as single
// characters: before Han bigrams, half of these prompts recalled nothing.
const now = Date.parse("2026-09-05T00:00:00Z");
const memory = (id: string, content: string): DurableMemory => ({ id, content, kind: "fact", scope: "/project", sourceEntryId: "s1",
	createdAt: "2026-09-01T00:00:00Z", updatedAt: "2026-09-01T00:00:00Z", revision: 1, layer: "durable", status: "confirmed" });
const STORE = [
	memory("router", "办公室路由器的管理口是 ether2，固件只在周末升级。"),
	memory("gateway", "测试环境的网关地址是 10.0.0.1，MTU 设为 1400。"),
	memory("pool", "后端服务的线程池最大 16 个线程，超过就排队。"),
	memory("owner", "支付模块的负责人是张伟，改动前先找他评审。"),
	memory("notes", "产品更新日志同步发到小红书和公众号，每月一次。"),
	memory("queue", "订单服务用消息队列解耦，消费失败最多重试 3 次。"),
	memory("backup", "数据库每晚 2 点全量备份，保留 7 天。"),
	memory("cert", "证书由运维统一续期，到期前 15 天提醒。"),
];
const POSITIVE: [string, string][] = [
	["路由器的管理口是哪个", "router"], ["路由器固件什么时候升级", "router"],
	["网关地址是多少", "gateway"], ["测试环境网关的 MTU", "gateway"],
	["线程池开多大", "pool"],
	["张伟负责哪个模块", "owner"], ["支付模块找谁评审", "owner"],
	["小红书多久发一次更新", "notes"], ["更新日志发到哪里", "notes"],
	["消费失败重试几次", "queue"], ["数据库备份保留几天", "backup"], ["证书多久续期", "cert"],
];
// Prompts that share single characters, or a pair across a word boundary, with the store.
const NEGATIVE = ["今天天气怎么样", "帮我写一个快速排序", "红书和白书有什么区别", "名字里有个由字", "鱼怎么做才不腥",
	"下午三点提醒我开会", "这个字怎么读", "关一下网页的弹窗", "给我推荐几本书", "张三的生日是哪天", "线上会议用哪个软件", "路上注意安全"];

test("Chinese subjects the segmenter splits into single characters are recalled, and only them", () => {
	for (const [prompt, id] of POSITIVE) assert.deepEqual(selectRelevantMemories(STORE, prompt, 3, now).map(m => m.id), [id], prompt);
	for (const prompt of NEGATIVE) assert.deepEqual(selectRelevantMemories(STORE, prompt, 3, now), [], prompt);
});

test("Han bigrams are recall-only: features() and queryFeatures() keep their default sets", () => {
	// containment, versions, dream contracts and progress nomination compare these sets by size.
	assert.ok(!features("办公室路由器的管理口").has("路由"));
	assert.ok(!queryFeatures("路由器的管理口").has("路由"));
	assert.ok(features("办公室路由器的管理口", false, true).has("路由"));
	assert.ok(queryFeatures("路由器的管理口", true).has("由器"));
});

test("a bigram never spans a single-character stop word or punctuation", () => {
	const pairs = features("路由器的网关。线程池", false, true);
	for (const pair of ["器的", "的网", "关线"]) assert.ok(!pairs.has(pair), pair);
	for (const pair of ["路由", "由器", "线程", "程池"]) assert.ok(pairs.has(pair), pair);
});

// Found on a real store (764 active records, mostly English, with model-written Chinese aliases):
// a generic prompt that shares one alias word with a record must not inject it. An unknown single
// character in the prompt (段, 怎) is what marks such a lone match as thin.
test("a generic prompt sharing one alias word with an unrelated record injects nothing", () => {
	const store = [
		{ ...memory("workflow", "Merge regular PRs directly after CI is green and an independent reviewer approves."), searchTerms: ["自动闭环", "代码审查"] },
		{ ...memory("roadmap", "The supervisor roadmap stops unfinished sessions on shutdown and requires write roots at startup."), searchTerms: ["路线图决策", "权限策略"] },
		memory("quota", "用户要求取消额度限制；配置修改后由用户手动重载一次。"),
	];
	for (const prompt of ["帮我看看这段代码有什么问题", "sudo 权限怎么处理？", "这段代码哪里写错了"])
		assert.deepEqual(selectRelevantMemories(store, prompt, 3, now).map(m => m.id), [], prompt);
	// A subject the segmenter splits is still found by its pairs.
	assert.deepEqual(selectRelevantMemories(store, "额度限制怎么配置？", 3, now).map(m => m.id), ["quota"]);
});
