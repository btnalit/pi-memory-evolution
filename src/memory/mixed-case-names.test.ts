import { test } from "node:test";
import assert from "node:assert/strict";
import { excerpt, rankMemories, resolveRecallQuery, retrieveMemories, selectRelevantMemories } from "./retriever.ts";
import { queryFeatures } from "./query.ts";
import { features, recordFeatures } from "./search.ts";
import type { DurableMemory } from "./memory-store.ts";

// Words are split where the case changes: "WireGuard" was `wire` + `guard` and shared no word with "wireguard",
// while MySQL and PostgreSQL were both `sql` and one was taken for the other.
const now = Date.parse("2026-12-22T00:00:00Z");
const memory = (id: string, content: string, extra: Partial<DurableMemory> = {}): DurableMemory => ({ id, content, kind: "fact", scope: "/project", sourceEntryId: "s1",
	createdAt: "2026-12-20T00:00:00Z", updatedAt: "2026-12-20T00:00:00Z", revision: 1, layer: "durable", status: "confirmed", ...extra });
const ids = (prompt: string, store: DurableMemory[], history: string[] = []) => selectRelevantMemories(store, resolveRecallQuery(prompt, history), 3, now).map((m) => m.id);
const NAMES = ["MySQL", "PostgreSQL", "WireGuard", "RouterOS", "GitHub", "GitLab", "OpenWrt", "MongoDB", "InfluxDB", "iPhone", "getUserName"];
const as = { typed: (name: string) => name, lower: (name: string) => name.toLowerCase(), capitalized: (name: string) => name[0].toUpperCase() + name.slice(1).toLowerCase() };

test("a name in mixed case is found in any case, on either side, and only that name", () => {
	for (const [stored, record] of Object.entries(as)) for (const [asked, question] of Object.entries(as)) {
		const store = [...NAMES.map((name) => memory(name, `${record(name)} 的端口是 7001。`)), ...NAMES.map((name) => memory(`${name}-room`, `${record(name)} is deployed in room A.`))];
		for (const name of NAMES) {
			for (const prompt of [`${question(name)} 端口`, `${question(name)}端口是多少？`, `帮我查一下 ${question(name)} 的端口`])
				assert.deepEqual(ids(prompt, store), [name], `${stored}/${asked}: ${prompt}`);
			assert.deepEqual(ids(`where is ${question(name)} deployed?`, store), [`${name}-room`], `${stored}/${asked}: ${name}`);
		}
	}
});

test("a name is not taken for another one with a word in common", () => {
	for (const [asked, other, word] of [["MySQL", "PostgreSQL", "SQL"], ["MySQL", "NoSQL", "SQL"], ["GitHub", "GitLab", "Git"], ["JavaScript", "TypeScript", "script"], ["InfluxDB", "MongoDB", "DB"]]) {
		const store = [memory("other", `${other} 的端口是 7001。`), memory("version", `${other} 的版本是 16.2。`), memory("room", `${other} 部署在 A 机房。`),
			// The common word on its own, so the store knows it.
			memory("word", `${word} 规范每季度修订一次。`)];
		for (const name of [asked, asked.toLowerCase()]) {
			for (const prompt of [`${name} 端口`, `${name} 端口在哪`, `${name} 版本是多少`, `帮我查一下 ${name} 的端口`]) assert.deepEqual(ids(prompt, store), [], prompt);
			assert.deepEqual(ids(`${name} 部署在哪`, store.slice(0, 3)), [], name);
		}
	}
	// Both are asked for: both are found.
	assert.deepEqual(ids("GitHub 和 GitLab 的令牌在哪", [memory("hub", "GitHub 的令牌在保险柜。"), memory("lab", "GitLab 的令牌在 1Password。")]).sort(), ["hub", "lab"]);
	// The word was typed on its own as well.
	assert.deepEqual(ids("is the git repo on GitHub?", [memory("lab", "The repo moved to GitLab in May.")]), ["lab"]);
	assert.deepEqual(ids("is the repo on GitHub?", [memory("lab", "The repo moved to GitLab in May.")]), []);
	// The record has the word on its own, in its text or in an alias; an alias can state the other name too.
	for (const lab of [memory("lab", "The git repo moved to GitLab in May."), memory("lab", "The repo moved to GitLab in May.", { searchTerms: ["git hosting"] })])
		assert.deepEqual(ids("is the repo on GitHub?", [lab]), ["lab"]);
	assert.deepEqual(ids("MySQL 端口", [memory("pg", "主库的端口是 5432。", { searchTerms: ["PostgreSQL"] })]), []);
	assert.deepEqual(ids("MySQL 端口", [memory("both", "mysql 的端口和 PostgreSQL 的不一样，是 3306。")]), ["both"]);
});

test("an alias states the name in any case", () => {
	for (const alias of ["WireGuard", "wireguard"]) for (const name of ["WireGuard", "wireguard"])
		assert.deepEqual(ids(`${name} 端口`, [memory("wg", "隧道的端口是 51820。", { searchTerms: [alias] })]), ["wg"], `${alias}/${name}`);
});

test("a record that writes the name apart, in part or longer is still found", () => {
	for (const [prompt, content] of [["ClaudeCode 的配置在哪", "Claude Code 的配置在 home 目录。"], ["maxRetryCount 是多少", "The max retry count is 5."],
		["PostgreSQL 部署在哪", "Postgres 部署在 A 机房。"], ["getUser 在哪定义", "getUserName 在账号模块里定义。"], ["getUserName 在哪定义", "getUser 在账号模块里定义。"],
		["TailwindCSS 怎么升级", "Tailwind 每月升级一次。"], ["claude code 的配置在哪", "ClaudeCode 的配置在 home 目录。"], ["the needle", "Set camelNeedleCase in the settings."]])
		assert.deepEqual(ids(prompt, [memory("it", content), memory("tea", "茶在柜子里。")]), ["it"], prompt);
	// Another record that writes it whole does not hide that one.
	const store = [memory("account", "PostgreSQL 的账号由小林保管。"), memory("room", "Postgres 部署在 A 机房。")];
	assert.ok(ids("PostgreSQL 部署在哪", store).includes("room"));
});

test("a number at the end belongs to the name, and the name is found without it", () => {
	const store = [memory("pg", "PostgreSQL16 部署在 A 机房。"), memory("tea", "茶在柜子里。")];
	for (const name of ["PostgreSQL16", "postgresql16", "PostgreSQL", "postgresql"]) assert.deepEqual(ids(`${name} 部署在哪`, store), ["pg"], name);
	assert.deepEqual(ids("iPhone15 的价格是多少", [memory("old", "iPhone14 的价格是 5999。")]), []);
});

test("a short question about one name still needs the record to state what is asked", () => {
	const store = [memory("version", "MySQL 的版本是 8.4。"), memory("other", "PostgreSQL 的端口是 5432。")];
	for (const prompt of ["MySQL 端口", "mysql 端口", "MySQL 端口在哪"]) assert.deepEqual(ids(prompt, store), [], prompt);
});

test("the name is carried by a conversation, a dormant state and an excerpt", () => {
	const store = [memory("wg", "WireGuard 的端口是 51820。"), memory("vpn", "OpenVPN 的端口是 1194。")];
	assert.deepEqual(ids("端口呢？", store, ["wireguard 的配置"]), ["wg"]);
	assert.deepEqual(ids("端口呢？", [memory("wg", "wireguard 的端口是 51820。"), store[1]], ["WireGuard 的配置"]), ["wg"]);
	const old = { kind: "project_state", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" } as const;
	for (const [prompt, content] of [["wireguard 迁移做了吗？", "WireGuard 迁移已完成。"], ["WireGuard 迁移做了吗？", "wireguard 迁移已完成。"], ["WireGuard 升级了吗？", "wireguard 已换成新版。"]])
		assert.deepEqual(ids(prompt, [memory("done", content, old)]), ["done"], prompt);
	const long = `${"茶在柜子里，咖啡在抽屉里。".repeat(20)}WireGuard 的端口是 51820。${"杯子在架子上，水壶在桌上。".repeat(20)}`;
	for (const [stored, asked] of [["WireGuard", "wireguard"], ["wireguard", "WireGuard"], ["WireGuard", "WireGuard"]])
		assert.match(excerpt(long.replace("WireGuard", stored), `${asked} 是什么`, 200), /51820/u, `${stored}/${asked}`);
	// The question itself names nothing in it: the conversation does.
	for (const [stored, said] of [["wireguard", "WireGuard"], ["WireGuard", "wireguard"]])
		assert.match(excerpt(long.replace("WireGuard", stored), { query: "谁负责？", context: `${said} 是什么`, mode: "followup" }, 200), /51820/u, `${stored}/${said}`);
});

test("scores move only for the names", () => {
	const score = (prompt: string, store: DurableMemory[], id: string) => rankMemories(store, prompt, now).find((r) => r.memory.id === id)?.score;
	// A name beside its pieces does not make a record longer: both spellings weigh the same to other questions.
	const record = (name: string) => [memory("it", `${name} 隧道每周日凌晨重启，日志保留九十天，负责人是运维组的小林，备用线路在 B 机房，告警发到值班群。`)];
	assert.ok(score("备用线路在哪", record("WireGuard"), "it"));
	assert.equal(score("备用线路在哪", record("WireGuard"), "it"), score("备用线路在哪", record("Wire Guard"), "it"));
	// A piece left out of other names still counts for how common the word is, as it did before.
	const store = (other: string) => [memory("it", "Get the docker compose file from the wiki."), ...[1, 2, 3, 4].map((n) => memory(`o${n}`, `${other} 在第 ${n} 个模块里。`))];
	assert.ok(score("getDockerCompose", store("getUser"), "it"));
	assert.equal(score("getDockerCompose", store("getUser"), "it"), score("getDockerCompose", store("get user"), "it"));
});

test("whole names are words for recall only", () => {
	const text = "WireGuard 和 MySQL8 在 src/fooBar.ts，getUserName、VSCode、IPv6 也在";
	const pieces = ["wire", "guard", "sql8", "get", "name"], wholes = ["wireguard", "mysql8", "getusername"];
	for (const recall of [false, true]) for (const words of [features(text, false, recall), queryFeatures(text, recall)]) {
		assert.ok(pieces.every((word) => words.has(word)), String(recall));
		assert.ok(!wholes.some((word) => words.has(word)), String(recall));
	}
	const whole = features(text, false, "whole"), both = features(text, false, "both");
	assert.ok(wholes.every((word) => whole.has(word) && both.has(word)));
	assert.ok(pieces.every((word) => !whole.has(word) && both.has(word)));
	assert.ok(both.has("mysql") && !whole.has("mysql"));
	// A name that spells a word with no meaning of its own is not one (`usEr`, `woRk2`).
	for (const recall of ["whole", "both"] as const) assert.ok(!["user", "work"].some((word) => features("usEr 和 woRk2", false, recall).has(word)), recall);
	// A path keeps its case and is no name; a name without a lower-to-upper change was one word already.
	for (const words of [whole, both]) assert.ok(words.has("literal:src/fooBar.ts") && !words.has("foobar") && words.has("vscode") && words.has("ipv6"));
});

test("a record read once holds what three readings of it hold", () => {
	const parts = ["WireGuard", "PostgreSQL16", "MySQL", "getUserName", "iPhone", "usEr", "sql", "端口号", "重启", "王磊", "database", "checks", "src/fooBar.ts", "的", "，", ".", "'s", "_", "é", "İ", "3.5", " "];
	const texts = ["", "没有名字的一句话", "The iPhone's cable and MySQL.port, Zoë's", "İİ 重启WireIt", ...parts.flatMap((a) => parts.flatMap((b) => [`${a}${b}`, `${a} ${b} WireGuard${a}`, `重启${a}${b}iPhone，${a}`]))];
	for (const text of texts) {
		const once = recordFeatures(text);
		assert.deepEqual([...once.words], [...features(text, false, "both")], text);
		assert.deepEqual([...once.outside].sort(), [...features(text, false, "whole")].sort(), text);
		assert.equal(once.said, features(text, false, true).size, text);
	}
});

test("a pasted run of letters or digits costs no time", () => {
	for (const run of ["a".repeat(60_000), "1".repeat(60_000), `aB${"1".repeat(60_000)}x`, "aB".repeat(30_000), `${"a_".repeat(30_000)}B`]) {
		const start = performance.now();
		retrieveMemories([memory("it", "WireGuard 的端口是 51820。")], `${run} 端口`, 3, now);
		excerpt("茶在柜子里，咖啡在抽屉里。".repeat(20), `${run} 端口`, 200);
		assert.ok(performance.now() - start < 2_000, run.slice(0, 6));
	}
});
