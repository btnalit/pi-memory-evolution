// Acceptance line 2's table: the spec's probe numbers (docs/phase3-profile/data/dyn-probe.json), reference C
// on the same simulated people with the probe on and off, and the real code, side by side.
//   node scripts/eval-profile/compare-probe.ts --on ref-C-probe4.json --off ref-C-probe0.json --real real-probe4-daily.json >> RESULTS-probe.md
import { readFileSync } from "node:fs";
import { join } from "node:path";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/u, ""), process.argv[i + 1] ?? "");
type Row = Record<string, unknown> & { referenceC?: Row };
type Report = { users: number; probe?: { every: number; e: number; g: number }; results: Record<string, Record<string, Row>> };
const load = (file: string | undefined) => (file ? JSON.parse(readFileSync(file, "utf8")) as Report : undefined);
const on = load(args.get("on")), off = load(args.get("off")), real = load(args.get("real"));
const spec = JSON.parse(readFileSync(join(import.meta.dirname, "../../docs/phase3-profile/data/dyn-probe.json"), "utf8")) as { runs: Record<string, Record<string, Row>> };
const SPEC_GROUP: Record<string, string> = { train: "train", heldoutPersonas: "heldout" };
const BANDS = ["sparse", "normal", "heavy"] as const;

interface Measure { key: string; label: string; line?: number; spec?: string }
const MEASURES: Measure[] = [
	{ key: "endedStillInAfter4Versions", label: "停用 4 版后仍挂着（在常驻块里）", line: 0.05 },
	{ key: "longDaysOut", label: "真习惯不在常驻块的有数据日（约定 9：当天第一个会话的块里没有）", line: 0.1 },
	{ key: "longDaysOutSameDay", label: "同上，规格的读法：再说起的那天算在块里", spec: "longDaysOut" },
	{ key: "endedExitLagMedDataDays", label: "停用到离开常驻块的中位有数据日" },
	{ key: "probesPerItem", label: "每条真习惯被撤出的次数（240 天）" },
	{ key: "longExitsPerHabit", label: "每条真习惯离开常驻块的次数" },
	{ key: "longOutAfterFirstIn", label: "真习惯首次进块后，版本结算时不在块里的比例" },
	{ key: "longEverResident", label: "真习惯进过常驻块" },
	{ key: "endedResident", label: "停用时在常驻块里的停用习惯（条，分母）" },
];
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const fmt = (v: unknown) => { const n = num(v); return n === null ? "–" : Number.isInteger(n) && Math.abs(n) >= 2 ? String(n) : n.toFixed(3).replace(/^0\./u, ".").replace(/^-0\./u, "-."); };
const ci = (v: unknown) => (Array.isArray(v) ? ` [${fmt(v[0])}, ${fmt(v[1])}]` : "");
const cell = (r: Row | undefined, key: string) => (r ? `${fmt(r[key])}${key === "endedStillInAfter4Versions" ? ci(r.endedStillInCI) : key === "longDaysOut" ? ci(r.longDaysOutCI) : ""}` : "–");

const groups = [...new Set([...Object.keys(on?.results ?? {}), ...Object.keys(real?.results ?? {})])];
const e = on?.probe?.e ?? 0.15, g = on?.probe?.g ?? 0.9, every = on?.probe?.every ?? 4;
for (const group of groups) {
	const specGroup = SPEC_GROUP[group];
	console.log(`### ${group}\n`);
	console.log(`探测每 ${every} 版，回声 ${e}，说话人区分 ${g}。每格三个数是稀疏 / 普通 / 重度；方括号是按人 bootstrap 的 95% 区间。`);
	console.log(`「规格」出自 dyn-probe.json 的 \`${specGroup ?? "（无）"} / probe ${every} early / e=${e} g=${g}\` 和 \`probe off\`；参考 C 每档 ${on?.users ?? "–"} 人；真实代码每档 ${real?.users ?? "–"} 人，旁边是同一批人的参考 C。\n`);
	console.log("| 量 | 线 | 规格 探测开 | 规格 探测关 | 参考 C 探测开 | 参考 C 探测关 | 真实代码 探测开 | 同一批人的参考 C | 过线（参考 C 探测开） |");
	console.log("|---|---|---|---|---|---|---|---|---|");
	for (const m of MEASURES) {
		const per = (pick: (band: string) => string) => BANDS.map(pick).join(" / ");
		const specOn = specGroup ? per((b) => fmt(spec.runs[`${specGroup} / probe ${every} early / e=${e} g=${g}`]?.[b]?.[m.spec ?? m.key])) : "–";
		const specOff = specGroup ? per((b) => fmt(spec.runs[`${specGroup} / probe off / e=${e} g=${g}`]?.[b]?.[m.spec ?? m.key])) : "–";
		const pass = m.line === undefined ? "" : BANDS.every((b) => { const v = num(on?.results[group]?.[b]?.[m.key]); return v !== null && v <= m.line!; }) ? "过" : "**不过**";
		console.log(`| ${m.label} | ${m.line === undefined ? "" : `≤ ${fmt(m.line)}`} | ${specOn} | ${specOff} | ${per((b) => cell(on?.results[group]?.[b], m.key))} | ${per((b) => cell(off?.results[group]?.[b], m.key))} | ${per((b) => cell(real?.results[group]?.[b], m.key))} | ${per((b) => cell(real?.results[group]?.[b]?.referenceC, m.key))} | ${pass} |`);
	}
	if (real?.results[group]) console.log(`| 真实代码和参考 C 逐会话常驻块相同 | | | | | | ${BANDS.map((b) => fmt(real.results[group]![b]?.blockAgreement)).join(" / ")} | | |`);
	if (real?.results[group]) console.log(`| 真实代码和参考 C 逐版本常驻集合相同 | | | | | | ${BANDS.map((b) => fmt(real.results[group]![b]?.residentAgreement)).join(" / ")} | | |`);
	console.log("");
}
