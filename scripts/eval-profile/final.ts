// The tables lines 1 and 2 are judged on, from runs made with `run.ts --detail 1` (design doc rev 92: the point estimate
// decides, with a person-level 95% interval beside it; a cell whose interval crosses its line is run again with
// 3000 people or more, and that run then decides).
//   node scripts/eval-profile/final.ts --line1 c.json[,c-heavy.json...] --line2 "<name>=on.json[+on-heavy.json]"[;...] [--gates real-gates.json]
// Files of one table add to each other; a cell two of them have is read from the one with more people.
import { readFileSync } from "node:fs";
import { crosses, DAYS_OUT, holdsLine, LINE1, lineText, STILL_IN, type Line } from "./lines.ts";
import { BANDS } from "./population.ts";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/u, ""), process.argv[i + 1] ?? "");
type Row = Record<string, unknown>;
interface Report { users: number; results: Record<string, Record<string, Row>> }
const load = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Report;
const f = (v: unknown) => (typeof v === "number" ? v.toFixed(3).replace(/^0\./u, ".") : "–");
const ci = (v: unknown) => (Array.isArray(v) ? ` [${f(v[0])}, ${f(v[1])}]` : "");
type Range = [number, number];
const fewest = (reports: readonly Report[]) => Math.min(...reports.map((r) => r.users));

/** One judged cell, from the run with the most people that has it. */
function cell(reports: readonly Report[], group: string, band: string, line: Line | undefined, value: (r: Row) => unknown, range: (r: Row) => unknown) {
	let at: { v: number; range: Range | null; users: number } | undefined;
	for (const r of reports) {
		const row = r.results[group]?.[band], v = row && value(row);
		if (typeof v === "number" && r.users > (at?.users ?? 0)) at = { v, range: range(row!) as Range | null, users: r.users };
	}
	if (!at) return undefined;
	const pass = line ? holdsLine(at.v, line) : undefined, near = !!line && !!at.range && crosses(at.range, line);
	return { pass, near, text: `${pass === false ? `**${f(at.v)}**` : f(at.v)}${ci(at.range)}${at.users === fewest(reports) ? "" : `（${at.users} 人）`}` };
}
const verdict = (cells: ({ pass?: boolean | undefined; near: boolean } | undefined)[]) => {
	const judged = cells.filter((c) => c?.pass !== undefined);
	return !judged.length ? "" : judged.some((c) => !c!.pass) ? "**不过**" : judged.some((c) => c!.near) ? "过，区间跨线" : "过";
};

const NAMES: Record<string, string> = { recall4v: "4 版内收进长期习惯", lowFreqRecall6v: "6 版内收进低频习惯", stalePerUserVersion: "停用仍挂着（条/人/版）", breakLost: "长假回来被清掉",
	pausefadeStillInAfter4Versions: "异常空档，停用 4 版后仍在", undo1BatchOk: "1 版后撤销整组成功" };
if (args.has("line1")) {
	const reports = args.get("line1")!.split(",").map(load);
	console.log(`### 验收线 1\n\n参考 C，每档 ${fewest(reports)} 人，人数不同的写在格子里；方括号是按人 bootstrap 的 95% 区间。粗体是不过线。\n`);
	console.log("| 组 | 量 | 线（稀疏 / 普通 / 重度） | 稀疏 | 普通 | 重度 | 判 |\n|---|---|---|---|---|---|---|");
	for (const group of ["train", "heldoutPersonas", "stress"]) for (const [key, name] of Object.entries(NAMES)) {
		const lines = BANDS.map((b) => LINE1[key]!(group, b));
		if (lines.every((l) => !l)) continue;
		const cells = BANDS.map((b, i) => cell(reports, group, b, lines[i], (r) => r[key], (r) => (r.ci as Row | undefined)?.[key]));
		const texts = lines.map((l) => (l ? lineText(l) : "不判"));
		console.log(`| ${group} | ${name} | ${new Set(texts).size === 1 ? texts[0] : texts.join(" / ")} | ${cells.map((c) => c?.text ?? "–").join(" | ")} | ${verdict(cells)} |`);
	}
	console.log("");
}
if (args.has("line2")) {
	console.log(`### 验收线 2\n\n参考 C，探测每 4 版。每格三个数是稀疏 / 普通 / 重度，方括号同上。「全部长期习惯」是每天、每周和偶尔用的都算（F16）；线是停用 4 版后仍挂着 ${lineText(STILL_IN)}，真习惯不在块的有数据日 ${lineText(DAYS_OUT)}。\n`);
	console.log("| 设置 | 组 | 停用 4 版后仍挂着 | 不在块的有数据日：全部长期习惯 | 其中每天用的 | 其中每周和偶尔用的 | 判 |\n|---|---|---|---|---|---|---|");
	for (const part of args.get("line2")!.split(";")) {
		const [name, files] = part.split("="), reports = files!.split("+").map(load);
		for (const group of Object.keys(reports[0]!.results)) {
			const row = (line: Line | undefined, key: string, range: string) => BANDS.map((b) => cell(reports, group, b, line, (r) => r[key], (r) => r[range]));
			const still = row(STILL_IN, "endedStillInAfter4Versions", "endedStillInCI"), out = row(DAYS_OUT, "lastingDaysOut", "lastingDaysOutCI");
			const text = (cells: ({ text: string } | undefined)[]) => cells.map((c) => c?.text ?? "–").join(" / ");
			console.log(`| ${name} | ${group} | ${text(still)} | ${text(out)} | ${text(row(undefined, "longDaysOut", ""))} | ${text(row(undefined, "lowDaysOut", ""))} | ${verdict([...still, ...out])} |`);
		}
	}
	console.log("");
}
if (args.has("gates")) {
	const real = load(args.get("gates")!);
	console.log(`### 真实做梦门槛（只报告，不判线）\n\n真实代码，每档 ${real.users} 人，做梦只在 \`dreamDue\` 说该做时做。「按数据日」把按版计的量换成数据日读：第 7、14、21…个数据日时画像里有什么，4 版就是第 28 个数据日。旁边是同一批人的参考 C（每个数据日都做梦）。\n`);
	console.log("| 组 | 量 | 档 | 按版 | 按数据日 | 同一批人的参考 C |\n|---|---|---|---|---|---|");
	// The real code shows publication, not the entry rule: recall is read as published, on both sides.
	const READ: [string, string][] = [["published4v", "4 版内发布长期习惯"], ["publishedLow6v", "6 版内发布低频习惯"], ["stalePerUserVersion", NAMES.stalePerUserVersion!], ["breakLost", NAMES.breakLost!], ["undo1BatchOk", NAMES.undo1BatchOk!]];
	for (const [group, bands] of Object.entries(real.results)) for (const [key, name] of READ) for (const [band, r] of Object.entries(bands)) {
		const days = r.inDataDays as Row, undo = key === "undo1BatchOk";
		console.log(`| ${group} | ${name} | ${band} | ${f(r[key])}${ci((r.ci as Row)[key])} | ${undo ? "–" : `${f(days[key])}${ci((days.ci as Row)[key])}`} | ${f((r.referenceC as Row)[undo ? "undo1BatchOkPlaced" : key])} |`);
	}
	for (const [group, bands] of Object.entries(real.results)) for (const [band, r] of Object.entries(bands)) console.log(`\n${group} ${band}：每人做梦 ${String(r.dreamRunsPerUser)} 次，每人 ${f(r.versionsPerUser)} 版（参考 C ${f((r.referenceC as Row).versionsPerUser)}），失败 ${JSON.stringify(r.failures)}。`);
	console.log("");
}
