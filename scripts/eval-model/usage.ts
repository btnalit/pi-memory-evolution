// What a run has used, by what each call was for (T12 convention 10):
//   node scripts/eval-model/usage.ts --dir <run dir> [--personas <id>[,<id>]]
// Replies taken and thrown away are counted apart; both cost their tokens. With --personas, only the calls those
// people's finished runs used, and what was thrown away of the same calls. No reply is shown.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Call, Purpose } from "./adapter.ts";

interface Line { key: string; purpose?: Purpose; tokens?: number }
export interface Used { purpose: Purpose | "unknown"; taken: number; tokens: number; median: number; voided: number; voidedTokens: number }
const NAMES: Record<Used["purpose"], string> = { summary: "会话摘要", learning: "学习", habits: "习惯", entry: "进册核对", dream: "整理", assistant: "助手回复", answer: "问答", unknown: "不明" };

export function usage(dir: string, only?: readonly string[]): Used[] {
	const calls = join(dir, "calls"), lines = <T>(name: string) => (existsSync(join(calls, name)) ? readFileSync(join(calls, name), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as T) : []);
	const theirs = only && new Set(only.flatMap((id) => JSON.parse(readFileSync(join(dir, "work", id, "calls.json"), "utf8")) as string[]));
	const mine = (x: Line) => !theirs || theirs.has(x.key);
	const taken = lines<Line>("calls.jsonl"), known = new Map(taken.map((x) => [x.key, x.purpose]));
	const purposeOf = (x: Line): Used["purpose"] => x.purpose ?? known.get(x.key) ?? (existsSync(join(calls, "pending", `${x.key}.json`)) ? (JSON.parse(readFileSync(join(calls, "pending", `${x.key}.json`), "utf8")) as Call).purpose : "unknown");
	const voided = lines<{ voided?: Line[]; discarded?: Line[] }>("rounds.jsonl").flatMap((r) => [...(r.voided ?? []), ...(r.discarded ?? [])]).filter(mine);
	const sum = (list: Line[]) => list.reduce((n, x) => n + (x.tokens ?? 0), 0);
	return (Object.keys(NAMES) as Used["purpose"][]).flatMap((purpose) => {
		const its = taken.filter((x) => mine(x) && purposeOf(x) === purpose), out = voided.filter((x) => purposeOf(x) === purpose), sorted = its.map((x) => x.tokens ?? 0).sort((a, b) => a - b);
		return its.length || out.length ? [{ purpose, taken: its.length, tokens: sum(its), median: sorted[Math.floor(sorted.length / 2)] ?? 0, voided: out.length, voidedTokens: sum(out) }] : [];
	});
}
export function usageText(rows: readonly Used[]): string {
	const n = (x: number) => x.toLocaleString("en-US"), sum = (f: (r: Used) => number) => rows.reduce((a, r) => a + f(r), 0);
	return ["| 用途 | 收下 | token | 每次中位数 | 作废 | 作废的 token |", "|---|---|---|---|---|---|",
		...rows.map((r) => `| ${NAMES[r.purpose]} | ${r.taken} | ${n(r.tokens)} | ${n(r.median)} | ${r.voided} | ${n(r.voidedTokens)} |`),
		`| 合计 | ${sum((r) => r.taken)} | ${n(sum((r) => r.tokens))} | | ${sum((r) => r.voided)} | ${n(sum((r) => r.voidedTokens))} |`].join("\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const args = process.argv.slice(2), arg = (n: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
	if (!arg("dir")) throw new Error("usage: usage.ts --dir <run dir> [--personas <id>[,<id>]]");
	console.log(usageText(usage(resolve(arg("dir")!), arg("personas")?.split(","))));
}
