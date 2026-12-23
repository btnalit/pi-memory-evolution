import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveRecallQuery, retrieveMemories, selectRelevantMemories } from "./retriever.ts";
import { queryFeatures, withoutRequests } from "./query.ts";
import { features } from "./search.ts";
import type { DurableMemory } from "./memory-store.ts";

// "帮我查一下数据库端口" found nothing where "数据库端口" found the record: 查, 告诉, 来着, 号 and `up` counted as
// a second subject that the record failed to state (subject-attribute-mismatch).
const now = Date.parse("2026-12-22T00:00:00Z");
const memory = (id: string, content: string, searchTerms?: string[]): DurableMemory => ({ id, content, kind: "fact", scope: "/project", sourceEntryId: "s1",
	createdAt: "2026-12-20T00:00:00Z", updatedAt: "2026-12-20T00:00:00Z", revision: 1, layer: "durable", status: "confirmed", ...(searchTerms ? { searchTerms } : {}) });
const STORE = [
	memory("db-port", "数据库端口是 7777。"),
	memory("redis-port", "Redis 端口是 6380。"),
	memory("db-backup", "数据库每晚 2 点全量备份，保留 7 天。"),
	memory("dedupe", "上传前先查重，重复的文件直接跳过。"),
	memory("contract", "合同审查由法务负责，三天内给意见。"),
	memory("ending", "聊电影时别告诉我结局。"),
	memory("ci", "Merge regular PRs directly after CI is green and an independent reviewer approves.", ["自动闭环", "代码审查"]),
];
const ids = (prompt: string, history: string[] = [], store = STORE) => selectRelevantMemories(store, resolveRecallQuery(prompt, history), 3, now).map((m) => m.id);
const words = (prompt: string) => [...queryFeatures(withoutRequests(prompt), true)].sort();

test("asking for a record politely finds what the bare question finds", () => {
	for (const prompt of ["数据库端口", "数据库端口是多少？", "帮我查一下数据库端口", "帮我查数据库端口", "告诉我数据库端口", "请告诉我数据库端口", "数据库端口是多少来着？",
		"看一下数据库端口", "麻烦你帮忙看下数据库端口", "请问数据库端口是多少", "我想知道数据库端口", "跟我说一下数据库端口", "数据库端口帮我查一下",
		"look up the database port for me", "can you look up the database port?", "Look it up please: the database port", "tell me the database port",
		"let me know the database port", "I want to know the database port"])
		assert.deepEqual(ids(prompt), ["db-port"], prompt);
	const english = [memory("en", "The database port is 7777."), memory("other", "The Redis port is 6380.")];
	for (const prompt of ["look up the database port for me", "帮我查一下数据库端口", "数据库的端口号是多少"]) assert.deepEqual(ids(prompt, [], english), ["en"], prompt);
});

test("端口号 and 端口 are one concept, on either side", () => {
	for (const prompt of ["数据库的端口号是多少", "数据库端口号", "帮我查一下数据库的端口号"]) assert.deepEqual(ids(prompt), ["db-port"], prompt);
	assert.deepEqual(ids("Kafka 端口是多少", [], [memory("kafka", "Kafka 的端口号是 9092。")]), ["kafka"]);
	// 号 that opens the next word stays with it.
	assert.ok(queryFeatures("端口号码", true).has("号码"));
	assert.deepEqual(ids("服务的端口号段是多少", [], [memory("range", "服务的端口号段是 8000 到 8100。")]), ["range"]);
});

test("a request leaves exactly the words of the bare question", () => {
	const subjects: [string, string][] = [["房租", "my rent"], ["张伟", "the badge office"], ["备份", "the backup schedule"], ["证书续期", "the certificate renewal"], ["下载目录", "the download directory"], ["账单", "the bill"]];
	const chinese = ["帮我查一下X", "帮我查X", "帮我查下X", "帮我查询X", "帮忙查查X", "麻烦你查一下X", "查一查X", "看一看X", "找一下X", "搜索一下X", "问一下X", "说说X", "讲一下X", "告诉我一下X", "跟我说说X", "想问一下X", "我想知道X", "你讲讲X", "X来着？"];
	const english = ["look up X", "can you look up X for me?", "tell me X", "let me know X", "I would like to know X"];
	for (const [zh, en] of subjects) {
		for (const frame of chinese) assert.deepEqual(words(frame.replace("X", zh)), words(zh), frame.replace("X", zh));
		for (const frame of english) assert.deepEqual(words(frame.replace("X", en)), words(en), frame.replace("X", en));
	}
});

test("the same characters inside a subject stay a subject", () => {
	for (const [prompt, id] of [["查重什么时候做", "dedupe"], ["帮我查重", "dedupe"], ["合同审查由谁负责", "contract"], ["审查一下合同", "contract"], ["合同审查一下", "contract"], ["我说过别告诉我什么", "ending"]])
		assert.deepEqual(ids(prompt), [id], prompt);
	for (const prompt of ["查重阈值", "帮我查账", "查账时间", "查询性能", "数据库查询超时", "审查一下合同", "检查一下证书", "排查一下网络", "调查一下用户", "访问一下网站", "演讲一下", "查下载目录", "整体看下来",
		"看来着火了", "说来着急", "别告诉我电影结局", "不要告诉用户", "用户告诉过什么", "麻烦的配置", "搬家找谁帮忙", "搜索引擎", "你跟我说过的地址",
		"DNS lookup timeout", "the find command", "find the test that fails", "backup", "Give me the helm values", "I like tea"])
		assert.deepEqual(words(prompt), [...queryFeatures(prompt, true)].sort(), prompt);
});

test("a request is cut out only as whole words", () => {
	const store = [memory("room", "申请教室要提前三天填表。"), memory("visa", "签证申请要带护照原件和两张照片。"), memory("coach", "教练每小时收费 300 元，周三下午有空。"),
		memory("survey", "邀请问卷每周五发给新用户。"), memory("manual", "说明书放在书房第二层抽屉。"), memory("handout", "讲义存在共享盘 course 目录。"), memory("query", "报销申请查询在 OA 首页。")];
	for (const [prompt, id] of [["申请教室要提前多久", "room"], ["签证的申请问题怎么解决", "visa"], ["请教练多少钱", "coach"], ["邀请问卷什么时候发", "survey"], ["说说明书在哪", "manual"], ["讲讲义放在哪", "handout"], ["申请查询在哪里", "query"]])
		assert.ok(ids(prompt, [], store).includes(id), `${prompt} -> ${ids(prompt, [], store)}`);
	assert.deepEqual(ids("讲讲义放在哪", [], store), ["handout"]);
	assert.deepEqual(words("告诉我国庆安排"), [...queryFeatures("告诉我国庆安排", true)].filter((w) => w !== "告诉").sort());
});

test("other words around a request cost nothing that was found with it", () => {
	// Without 查, 顺便 is the only name left in a short question, which the record would have to state.
	for (const prompt of ["顺便帮我查一下数据库端口", "帮我查一下数据库端口，多谢", "你帮我查一下数据库端口呗", "帮我查一下数据库端口, 然后改成 8888"]) assert.deepEqual(ids(prompt), ["db-port"], prompt);
	for (const prompt of ["顺便帮我查一下 MySQL 的端口", "帮我查一下明天的天气，多谢"]) assert.deepEqual(ids(prompt), [], prompt);
	// A live record found by the question as typed comes before a dormant state found without the request.
	const old = { ...memory("old", "[pending] 顺便核对数据库端口"), kind: "project_state" as const, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" };
	assert.deepEqual(ids("顺便帮我查一下数据库端口？", [], [...STORE, old]), ["db-port"]);
	assert.deepEqual(ids("顺便帮我查一下数据库端口？", [], [old]), ["old"]);
	// And a dormant state that only the question as typed finds is still offered when nothing live is.
	assert.deepEqual(ids("顺便帮我查一下数据库端口？", [], [{ ...old, id: "move", content: "[pending] 迁移数据库端口" }]), ["move"]);
});

test("a request with nothing else in it, or about something unknown, recalls nothing", () => {
	for (const prompt of ["帮我查一下", "帮我看一下", "告诉我", "麻烦你查一下", "请问", "叫什么来着", "look it up", "can you look this up for me?", "let me know"])
		assert.deepEqual(ids(prompt), [], prompt);
	for (const prompt of ["帮我查一下明天的天气", "告诉我机票价格", "帮我查一下 MySQL 的端口", "数据库密码是多少来着", "look up the train times for me", "tell me the MySQL port"])
		assert.deepEqual(ids(prompt), [], prompt);
});

test("a request with one word left is held to what it was before", () => {
	// 代码 is only an alias here, 端口 only an attribute: a request to work on the thing must not bring them in.
	for (const prompt of ["帮我看一下代码", "看一下端口", "帮我查一下端口", "帮我看一下这个数据库", "find the port"]) assert.deepEqual(ids(prompt), [], prompt);
	// A rare word the record itself states was enough before, and still is.
	assert.deepEqual(ids("帮我查一下房租", [], [...STORE, memory("rent", "房租每月 1 号转给房东。")]), ["rent"]);
	assert.equal(retrieveMemories(STORE, "帮我查一下端口", 3, now).diagnostics.candidates[0].reason, "subject-attribute-mismatch");
});

test("a request inside a conversation keeps the subject it refers to", () => {
	const services = [memory("sqlite-port", "SQLite 数据库端口是 5432。"), memory("postgres-port", "PostgreSQL 数据库端口是 5433。"), memory("sqlite-timeout", "SQLite 超时是 10 秒。")];
	for (const [history, prompt, expected] of [
		[["SQLite 数据库"], "帮我查一下它的端口", ["sqlite-port"]],
		[["SQLite 数据库"], "端口号呢？", ["sqlite-port"]],
		[["帮我查一下 SQLite 数据库"], "端口呢？", ["sqlite-port"]],
		[["SQLite 数据库", "帮我查一下"], "端口呢？", ["sqlite-port"]],
		[["look up the SQLite database"], "What about its timeout?", ["sqlite-timeout"]],
		[["PostgreSQL 数据库"], "帮我查一下它的超时", []],
		[["SQLite 数据库"], "换个话题，帮我查一下", []],
		[["SQLite 数据库", "咖啡"], "帮我查一下", []],
	] as [string[], string, string[]][]) assert.deepEqual(ids(prompt, history, services), expected, `${history.join(" → ")} → ${prompt}`);
});

test("only recall drops request words: records and the default word sets keep theirs", () => {
	// containment, versions, dream contracts and progress nomination compare these sets by size.
	assert.deepEqual([...queryFeatures("帮我查一下数据库端口")].sort(), ["concept:database", "concept:port", "查"]);
	assert.ok(queryFeatures("look up the database port").has("up"));
	assert.ok(features("告诉我数据库端口").has("告诉"));
	assert.ok(features("告诉我数据库端口", false, true).has("告诉"));
	assert.ok(queryFeatures("告诉我数据库端口", true).has("告诉"));
	assert.deepEqual([...features("端口号是 7777")], [...features("端口是 7777")]);
});
