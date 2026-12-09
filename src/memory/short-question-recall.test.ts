import { test } from "node:test";
import assert from "node:assert/strict";
import { selectRelevantMemories } from "./retriever.ts";
import { queryFeatures } from "./query.ts";
import { features } from "./search.ts";
import type { DurableMemory } from "./memory-store.ts";

// Short everyday questions, in Chinese and in English, against a store of non-development records.
// Before this, a Chinese question failed on its single characters (房租怎么交的 → 怎, 交 made one match
// "thin") and an English one on plurals (invoice ≠ invoices).
const now = Date.parse("2026-12-09T00:00:00Z");
const memory = (id: string, content: string, kind: DurableMemory["kind"] = "fact"): DurableMemory => ({ id, content, kind, scope: "/home/v",
	sourceEntryId: "s1", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", revision: 1, layer: "durable", status: "confirmed" });
const STORE = [
	memory("rent", "房租每月 1 号通过支付宝转给房东，押一付三。"),
	memory("insurance", "车险每年 3 月续保，去年选的是人保，保费 3200 元。"),
	memory("nas", "NAS 上用 docker compose 跑 Jellyfin、Immich 和 Paperless 三个容器。"),
	memory("piano", "女儿的钢琴课每周六上午十点，学费按季度交。", "decision"),
	memory("invoices", "Invoices go out on the 25th through Stripe with net-15 terms; late fee is 2% per month.", "decision"),
	memory("backups", "Backups: nightly restic to the Synology NAS, weekly copy to Backblaze B2, keep 30 daily snapshots.", "decision"),
	memory("physical", "Annual physical is booked with Dr. Patel on March 3 at 9:30am."),
	memory("passport", "Passport expires in August 2027; renewal takes about 8 weeks by mail."),
	memory("blog", "Blog posts lead with the takeaway and use short paragraphs.", "preference"),
	memory("review", "Merge regular PRs directly after CI is green and an independent reviewer approves.", "preference"),
];
const ids = (prompt: string) => selectRelevantMemories(STORE, prompt, 3, now).map(m => m.id);

test("a short Chinese question finds the record that names its subject", () => {
	for (const [prompt, id] of [["房租怎么交的", "rent"], ["车险什么时候续", "insurance"], ["车险是哪家的", "insurance"], ["车险", "insurance"], ["NAS 上跑了哪些容器", "nas"], ["钢琴课学费怎么交", "piano"]])
		assert.ok(ids(prompt).includes(id), `${prompt} -> ${ids(prompt)}`);
});

test("a short English question finds the record that names its subject, plural or not", () => {
	for (const [prompt, id] of [["what are the invoice terms", "invoices"], ["when is my physical", "physical"], ["backups?", "backups"],
		["when does my passport expire", "passport"], ["passport renewals?", "passport"]])
		assert.ok(ids(prompt).includes(id), `${prompt} -> ${ids(prompt)}`);
});

test("everyday prompts in either language still inject nothing", () => {
	for (const prompt of ["机场怎么走", "帮我起个英文名", "我女儿发烧了怎么办", "帮我看看这段代码有什么问题", "写个周报",
		"write a haiku", "how far is the airport", "what should I cook tonight", "translate this to Spanish", "tell me a joke"])
		assert.deepEqual(ids(prompt), [], prompt);
});

test("a lone match only through a model-written alias is still thin", () => {
	// The real-store case behind the single-character rule: 代码 came from an alias, not the claim.
	const store = [{ ...STORE.at(-1)!, searchTerms: ["自动闭环", "代码审查"] }];
	assert.deepEqual(selectRelevantMemories(store, "帮我看看这段代码有什么问题", 3, now), []);
});

test("plural folding is recall-only", () => {
	assert.ok(features("Invoices and policies").has("invoices"));
	assert.ok(features("Invoices and policies", false, true).has("invoice"));
	assert.ok(features("Invoices and policies", false, true).has("policy"));
	for (const word of ["focus", "access", "analysis"]) assert.ok(features("focus access analysis", false, true).has(word), "-us, -ss and -is are not plurals");
	assert.ok(queryFeatures("discussed details", true).size === 0, "framing words are still dropped in their folded form");
	const folded = features("news about CI checks and what it uses", false, true);
	assert.ok(folded.has("news") && !folded.has("new"), "news is not the plural of new");
	assert.ok(folded.has("checks") && folded.has("uses") && !folded.has("check") && !folded.has("use"), "a plural is not folded into a stop word");
});
