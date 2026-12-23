import { test } from "node:test";
import assert from "node:assert/strict";
import { recall, RECALL_BUDGET } from "./recall-tool.ts";
import { retrieveMemories } from "./retriever.ts";
import { buildRuntimeDigest } from "../injector/digest.ts";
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

test("a dormant project state is offered when the user asks about it directly, marked stale", () => {
	const done = memory("car", "[done] 车子3万公里保养已完成，下次4万公里。", { kind: "project_state", updatedAt: day(8) });
	const trip = memory("trip", "[pending] 春节回家的高铁票还没抢到。", { kind: "project_state", updatedAt: day(8) });
	const invoice = memory("inv", "[done] 处理了第154张待报销的发票", { kind: "project_state", updatedAt: day(1) });
	const store = [done, trip, invoice];
	const injected = (prompt: string) => retrieveMemories(store, prompt, 3, now).selected.map((m) => m.id);
	// Done or not: the question is owed the latest the store knows.
	assert.deepEqual(injected("车保养做了吗？"), ["car"]);
	assert.deepEqual(injected("春节回家票买了吗"), ["trip"]);
	assert.match(buildRuntimeDigest([done], "车保养做了吗？", now)!, /"stale":true/u, "and the model is told it is stale");
	// Not a question of its own: a task prompt, a statement, or a word of a longer ask stays out.
	assert.deepEqual(injected("车保养"), []);
	const long = injected("帮我把这周要处理的发票和车保养的事情都列一下，顺便看看春节怎么安排？");
	assert.ok(!long.includes("car") && !long.includes("trip"), long.join());
	// Other kinds keep their horizon: a dormant fact is only returned when looked up.
	const fact = memory("port", "Atlas 服务监听 9999 端口。", { updatedAt: day(200) });
	assert.deepEqual(retrieveMemories([fact], "Atlas 服务端口是多少？", 3, now).selected, []);
});

test("the second pass only adds dormant states, and revives one for its subject, not for a status word", () => {
	const ps = (id: string, content: string, age: number) => memory(id, content, { kind: "project_state", updatedAt: day(age) });
	const live = [ps("set1", "[done] Problem set progress: finished problems 154 and 156.", 1), ps("set2", "[done] Problem set progress: finished problems 119 and 120.", 2)];
	const review = ps("review", "[pending] Exam review: chapters 1-4 reviewed, chapter 5 left.", 9);
	const car = ps("car", "[done] 车子3万公里保养已完成，下次4万公里。", 8);
	const migration = ps("mig", "[blocked] Database migration to Postgres 16 blocked on the staging snapshot.", 10);
	const injected = (store: DurableMemory[], prompt: string) => retrieveMemories(store, prompt, 3, now).selected.map((m) => m.id);
	// The live records were rejected on the first pass; a dormant record's words must not let them in.
	assert.deepEqual(injected([...live, review], "Review progress?"), ["review"]);
	// A name that only a live record states is known to the store, though no dormant one says it; one that no
	// record states is not, and then a dormant record with the rest of the question is no answer.
	const moved = ps("moved", "[done] 迁移已完成，回滚脚本还留着。", 9), account = memory("vpn", "VPN 的账号由小林保管。");
	assert.deepEqual(injected([moved, account], "VPN 迁移做了吗？"), ["moved"]);
	assert.deepEqual(injected([moved], "VPN 迁移做了吗？"), []);
	// A [done] tag is not what "is the migration done?" is about.
	assert.deepEqual(injected([car, migration], "Is the migration done?"), ["mig"]);
	// Chinese questions that end without 吗 or a question mark.
	for (const q of ["车保养做了没", "车保养做了没有", "车保养怎么样了", "车保养进度如何"]) assert.deepEqual(injected([car], q), ["car"], q);
	// An instruction that opens with "do" or "have" is not a question.
	assert.deepEqual(injected([migration], "Do the database migration"), []);
	assert.deepEqual(injected([migration], "Have a look at the database migration"), []);
	// A question with no subject of its own ("any progress?") has nothing to revive a state for.
	const release = ps("rel", "[pending] Release v2.3 notes drafted, waiting on QA sign-off; progress 80%.", 9);
	for (const q of ["Any progress?", "进度如何", "Status?"]) assert.deepEqual(injected([release], q), [], q);
});

test("dormant states revived for one question are listed newest first", () => {
	const ps = (id: string, content: string, age: number, searchTerms: string[] = []) => memory(id, content, { kind: "project_state", updatedAt: day(age), searchTerms });
	const injected = (store: DurableMemory[], prompt: string) => retrieveMemories(store, prompt, 3, now).selected.map((m) => m.id);
	// The older state names more of the question's words, so it scores higher; the newer one is the answer.
	const tested = ps("tested", "[pending] INC-482 traced to the CoreDNS cache limit; DNS incident fix being tested.", 11, ["incident", "DNS", "CoreDNS"]);
	const fixed = ps("fixed", "[done] INC-482 fixed; postmortem published.", 8, ["incident", "DNS", "postmortem"]);
	assert.deepEqual(injected([tested, fixed], "Status of the DNS incident?"), ["fixed", "tested"]);
	assert.deepEqual(injected([fixed, tested], "Status of the DNS incident?"), ["fixed", "tested"], "whatever order the store holds them in");
	const booked = ps("booked", "[pending] 车子3万公里保养已预约，周六上午去4S店保养。", 12);
	const serviced = ps("serviced", "[done] 车保养做完了。", 9);
	assert.deepEqual(injected([booked, serviced], "车保养做了吗？"), ["serviced", "booked"]);
});

test("revived states are chosen by score and only then listed newest first", () => {
	const ps = (id: string, content: string, age: number) => memory(id, content, { kind: "project_state", updatedAt: day(age) });
	const injected = (store: DurableMemory[], prompt: string) => retrieveMemories(store, prompt, 3, now).selected.map((m) => m.id);
	// Four dormant states answer "Stripe migration": three are about it, and the newest is about a ledger
	// migration that only mentions Stripe, so it scores lowest. It must not take a slot from the others.
	const store = [
		ps("plan", "[pending] Stripe migration: plan approved.", 14),
		ps("dry", "[pending] Stripe migration: dry run passed.", 12),
		ps("cut", "[done] Stripe migration finished.", 10),
		ps("ledger", "[pending] Ledger service migration for Stripe payouts started. Finance asked for a summary of the payout fees by region, currency and merchant tier before the quarterly review next month, with a note on refunds.", 9),
	];
	assert.deepEqual(injected(store, "Stripe migration status?"), ["cut", "dry", "plan"]);
});

test("restatements of an older state never hide the newest state of what a specific question names", () => {
	const ps = (id: string, content: string, age: number, scope = "/home/v/project") => memory(id, content, { kind: "project_state", updatedAt: day(age), scope });
	const injected = (store: DurableMemory[], prompt: string, limit = 3) => retrieveMemories(store, prompt, limit, now).selected.map((m) => m.id);
	const question = "Postgres staging migration cutover window status?";
	// The older state names every word of the question; the newer one repeats four of them, so the
	// redundancy rule counted it as a repeat and left it out. It is where the migration stands now.
	const booked = ps("booked", "[pending] Postgres staging migration: cutover window booked for Friday night, runbook drafted, owners named.", 12);
	const done = ps("done", "[done] Postgres staging migration cutover finished.", 9);
	assert.deepEqual(injected([booked, done], question), ["done", "booked"]);
	// With every place taken, it takes the place of the lowest-ranked record, never the top one's.
	const brief = ps("booked", "[pending] Postgres staging migration: cutover window booked for Friday.", 12);
	const dns = ps("dns", "[pending] Postgres staging migration cutover window: DNS change waits on the network team.", 13, "/home/v/infra");
	const backup = ps("backup", "[done] Postgres staging migration cutover window backup taken.", 14, "/home/v/ops");
	assert.deepEqual(injected([brief, dns, backup, done], question), ["done", "booked", "dns"]);
	assert.deepEqual(injected([brief, dns, backup, done], question, 1), ["booked"], "with room for one record, the top one keeps it");
	// A newer state from another origin is not this one's newest state.
	assert.deepEqual(injected([brief, dns, backup, { ...done, scope: "/home/v/other" }], question), ["booked", "dns", "backup"]);
});

test("aging records say how old they are, and dormant ones say they are stale", () => {
	const old = memory("s", "NextTime-AI 的 RS1 样本采集进度：已导入 12 条。", { kind: "project_state", updatedAt: day(60) });
	const text = recall([old], "NextTime-AI 的 RS1 进度", now).text;
	assert.match(text, /"aging":true,"age":"60d","stale":true/u);
	assert.equal(retrieveMemories([old], "NextTime-AI 的 RS1 进度", 3, now).selected.length, 0, "dormant records are never pushed unasked");
	assert.doesNotMatch(recall([memory("f", "NextTime-AI 的 RS1 样本存放在 /data/rs1。")], "NextTime-AI 的 RS1 样本", now).text, /"age"|"stale"/u);
});

test("memory_recall keeps the stored basis in its evidence label unless a host asks for provenance", () => {
	const stated = memory("s", "Victor 的 NAS 用 RouterOS 做网关。", { evidence: { basis: "user_statement", method: "model", sourceId: "u1", at: day(2) } });
	const plain = memory("p", "NAS 网关的管理端口是 8291。", { evidence: { basis: "summary", method: "local", sourceId: "s1", at: day(2) } });
	const standalone = recall([stated, plain], "NAS 网关", now).text;
	assert.match(standalone, /"evidence":"user_statement\/model"/u);
	assert.match(standalone, /"evidence":"summary\/local"/u);
	assert.equal(recall([stated, plain], "NAS 网关", now, undefined, "basis").text, standalone);
	const hosted = recall([stated, plain], "NAS 网关", now, undefined, "provenance").text;
	assert.match(hosted, /"evidence":"stated\/model"/u);
	assert.match(hosted, /"evidence":"inferred\/local"/u);
	assert.doesNotMatch(hosted, /user_statement|summary\//u);
});

test("records a question cannot tell apart are listed newest first, unless a person settled one", () => {
	const injected = (store: DurableMemory[], prompt: string) => retrieveMemories(store, prompt, 3, now).selected.map((m) => m.id);
	const at = (age: number) => ({ updatedAt: day(age), createdAt: day(age) });
	const stated = (age: number) => ({ basis: "user_statement" as const, method: "model" as const, sourceId: "u", at: day(age) });
	const summed = (age: number) => ({ basis: "summary" as const, method: "local" as const, sourceId: "s", at: day(age) });
	// The user stated the port; a summary later recorded the change. A summary may not retire what the user
	// said, so both stand, match the same words, and the stated one scored higher on evidence alone.
	const said = memory("said", "atlas 本地 Postgres 跑在 5433 端口。", { ...at(30), evidence: stated(30), searchTerms: ["postgres", "database port", "数据库端口"] });
	const moved = memory("moved", "atlas 本地 Postgres 端口已改为 6543。", { ...at(25), evidence: summed(25), searchTerms: ["postgres", "database port", "数据库端口"] });
	assert.deepEqual(injected([said, moved], "数据库端口？"), ["moved", "said"], "both are shown, the newer first");
	assert.deepEqual(injected([moved, said], "数据库端口？"), ["moved", "said"], "whatever order the store holds them in");
	const grafana = memory("grafana", "Dashboards are in Grafana at the ops folder \"prod-overview\".", { ...at(20), evidence: stated(20), searchTerms: ["monitoring", "dashboards", "Grafana"] });
	const datadog = memory("datadog", "Dashboards moved from Grafana to Datadog.", { ...at(10), evidence: summed(10), searchTerms: ["monitoring", "dashboards", "Datadog"] });
	assert.deepEqual(injected([grafana, datadog], "Where are the dashboards?"), ["datadog", "grafana"]);

	// A person's verdict is not overruled by age: the group keeps the order its scores gave it.
	assert.deepEqual(injected([{ ...said, status: "confirmed" }, moved], "数据库端口？"), ["said", "moved"]);
	assert.deepEqual(injected([{ ...said, feedback: { accuracy: { verdict: "accurate", at: day(28), sourceId: "manual:check" } } }, moved], "数据库端口？"), ["said", "moved"]);
	// A record that names more of the question is not the same thing to it, so it keeps its place.
	const named = memory("named", "The Grafana dashboards for monitoring live in the ops folder.", { ...at(20), evidence: stated(20) });
	const vague = memory("vague", "Some dashboards were renamed.", { ...at(5), evidence: summed(5) });
	assert.deepEqual(injected([named, vague], "Where are the Grafana monitoring dashboards?")[0], "named");
});
