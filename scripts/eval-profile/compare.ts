// The comparison table: the spec's numbers, the reference rules on the same simulated people, and the
// real code, side by side, against acceptance line 1.
//   node scripts/eval-profile/compare.ts --refA a.json --refC c.json --real real1.json[,real2.json] > RESULTS.md
import { readFileSync } from "node:fs";
import { join } from "node:path";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/u, ""), process.argv[i + 1] ?? "");
type Row = Record<string, unknown> & { referenceC?: Row };
type Report = { rules: string; gates?: string; users: number; results: Record<string, Record<string, Row>> };
const load = (file: string) => JSON.parse(readFileSync(file, "utf8")) as Report;
const refA = args.has("refA") ? load(args.get("refA")!) : undefined;
const refC = args.has("refC") ? load(args.get("refC")!) : undefined;
const reals = (args.get("real") ?? "").split(",").filter(Boolean).map(load);

const data = join(import.meta.dirname, "../../docs/phase3-profile/data");
const specFile = (name: string) => JSON.parse(readFileSync(join(data, name), "utf8")) as { runs: Record<string, Record<string, Record<string, Row>>> };
const gap2 = specFile("profile-gap2.json"), main = specFile("profile-main.json");
const SPEC_GROUP: Record<string, [string, string]> = {
	train: ["train", "train"], heldoutPersonas: ["heldoutPersonas", "heldoutPersonas"],
	stress: ["stress train", "stress train (+pause-then-end habit, +project habit)"],
	stressHeldout: ["stress heldout", "stress heldout (+pause-then-end habit, +project habit)"],
};
const BANDS = ["sparse", "normal", "heavy"] as const;

// `real`: what the real code can report, read the same way off the same people's reference C. The recall rows
// differ there: the spec counts a habit passing the entry rule; the real code shows only publication.
interface Measure { key: string; label: string; spec: (r: Row) => number | null; ours: (r: Row) => number | null; real?: (r: Row) => number | null; line?: (group: string, band: string) => [">=" | "<=", number] | undefined }
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const at = (r: Row, ...path: string[]) => num(path.reduce<unknown>((v, k) => (v && typeof v === "object" ? (v as Row)[k] : undefined), r));
const MEASURES: Measure[] = [
	{ key: "recall4v", label: "4 版内收进长期习惯", spec: (r) => at(r, "recall4v"), ours: (r) => at(r, "recall4v"), real: (r) => at(r, "published4v"),
		line: (g, b) => g === "train" ? [">=", { sparse: 0.85, normal: 0.87, heavy: 0.92 }[b]!] : g === "heldoutPersonas" ? [">=", { sparse: 0.75, normal: 0.85, heavy: 0.9 }[b]!] : undefined },
	{ key: "lowFreqRecall6v", label: "6 版内收进低频习惯", spec: (r) => at(r, "lowFreqRecall6v"), ours: (r) => at(r, "lowFreqRecall6v"), real: (r) => at(r, "publishedLow6v"),
		line: (g) => g === "train" ? [">=", 0.85] : undefined },
	{ key: "stalePerUserVersion", label: "停用仍挂着（条/人/版）", spec: (r) => at(r, "stalePerUserVersion"), ours: (r) => at(r, "stalePerUserVersion"), line: (g) => g === "train" ? ["<=", 0.02] : undefined },
	{ key: "breakLost", label: "长假回来被清掉", spec: (r) => at(r, "breakLost"), ours: (r) => at(r, "breakLost"), line: (g) => g === "train" ? ["<=", 0.02] : undefined },
	{ key: "pausefade", label: "异常空档，停用 4 版后仍在", spec: (r) => (at(r, "x", "pausefade", "n") ? at(r, "x", "pausefade", "stillInAfter4Versions") : null), ours: (r) => at(r, "pausefadeStillInAfter4Versions"),
		line: (g, b) => g === "stress" && b !== "sparse" ? ["<=", 0.15] : undefined },
	// Heavy ≥ .89: the settled rules' own number is .899 (victor, 2026-12-18; follow-up F7).
	// Beside the real code, reference C also counts a record moved since (where it applies) as stopping the undo, as the
	// real code does; the spec's number, and the verdict, count membership only.
	{ key: "undo1", label: "1 版后撤销整组成功", spec: (r) => at(r, "x", "undo", "after 1 version(s)", "batchOk_membershipOnly"), ours: (r) => at(r, "undo1BatchOk"),
		real: (r) => at(r, "undo1BatchOkPlaced") ?? at(r, "undo1BatchOk"),
		line: (g, b) => g === "train" ? [">=", b === "heavy" ? 0.89 : 0.9] : undefined },
];
const f = (v: number | null) => (v === null ? "–" : v.toFixed(3).replace(/^0\./u, "."));
const d = (a: number | null, b: number | null) => (a === null || b === null ? "–" : `${a - b >= 0 ? "+" : "−"}${Math.abs(a - b).toFixed(3).replace(/^0\./u, ".")}`);
const passes = (v: number | null, line?: [string, number]) => (!line || v === null ? "" : (line[0] === ">=" ? v >= line[1] - 1e-9 : v <= line[1] + 1e-9) ? "✓" : "✗");

// 规则效应之差 = (参考 C − 参考 A) − (规格 C − 规格 A): what C changes over A here, less what it changed
// there. Near 0, a gap in the C column is the simulated people's, not the rules'.
const out: string[] = [];
const groups = [...new Set([...Object.keys(refC?.results ?? {}), ...reals.flatMap((r) => Object.keys(r.results))])];
for (const group of groups) {
	const [g2, gm] = SPEC_GROUP[group] ?? [group, group];
	out.push(`### ${group}`, "");
	const realHead = reals.filter((r) => r.results[group]).map((r) => `真实代码（${r.gates === "real" ? "真实门槛" : "每天跑"}，${r.users} 人/档）`);
	out.push(`| 指标 | 档 | 规格 A | 参考 A | 规格 C | 参考 C（${refC?.users ?? "–"} 人/档） | 参考 C − 规格 C | 参考 A − 规格 A | 规则效应之差 | 超过 .02 的来源 | ${realHead.map((h) => `${h} | 与参考 C 同一批人`).join(" | ")}${realHead.length ? " | " : ""}验收线 | 过线 |`);
	out.push(`|${" --- |".repeat(12 + realHead.length * 2)}`);
	for (const m of MEASURES) for (const band of BANDS) {
		const specC = gap2.runs[g2]?.[band]?.["last5 + project clock"], specA = main.runs[gm]?.[band]?.["A #119 (3 sess / 7 cal days / 60 cal days)"];
		const sc = specC ? m.spec(specC) : null, sa = specA ? m.spec(specA) : null;
		const rc = refC?.results[group]?.[band] ? m.ours(refC.results[group]![band]!) : null;
		const ra = refA?.results[group]?.[band] ? m.ours(refA.results[group]![band]!) : null;
		const line = m.line?.(group, band);
		const realCells = reals.filter((r) => r.results[group]).map((r) => {
			const row = r.results[group]?.[band];
			const read = m.real ?? m.ours;
			return row ? `${f(read(row))} | ${row.referenceC ? f(read(row.referenceC)) : "–"}` : "– | –";
		});
		if ([sc, sa, rc, ra].every((v) => v === null) && realCells.every((c) => c === "– | –")) continue;
		// The verdict is reference C's, on the full population: the real code made the same members as reference C
		// version by version (the agreement line below), so reference C is the real code's number with less
		// sampling noise than the real-code subset beside it.
		const verdict = rc;
		const effect = rc === null || ra === null || sc === null || sa === null ? null : (rc - ra) - (sc - sa);
		// Where the reference is off the spec by more than .02: the simulated people's when A is off the same way
		// (the rules' effect agrees within .015), else to be explained in RESULTS.md.
		const source = rc === null || sc === null || Math.abs(rc - sc) <= 0.02 + 1e-9 ? "" : effect === null ? "无 A 对照，见说明" : Math.abs(effect) <= 0.015 ? "模拟人群（A 同样偏）" : "规则，见说明";
		out.push(`| ${m.label} | ${band} | ${f(sa)} | ${f(ra)} | ${f(sc)} | ${f(rc)} | ${d(rc, sc)} | ${d(ra, sa)} | ${effect === null ? "–" : d(rc! - ra!, sc! - sa!)} | ${source} | ${realCells.join(" | ")}${realCells.length ? " | " : ""}${line ? `${line[0] === ">=" ? "≥" : "≤"} ${f(line[1])}` : ""} | ${passes(verdict, line)} |`);
	}
	const agree = reals.filter((r) => r.results[group]).map((r) => {
		const cell = (b: string) => {
			const row = r.results[group]?.[b], members = num(row?.agreementMembers);
			return `${b} ${f(num(row?.agreement))}${members === null ? "" : `（只比成员 ${f(members)}）`}`;
		};
		return `${r.gates === "real" ? "真实门槛" : "每天跑"}：${BANDS.map(cell).join("，")}`;
	});
	if (agree.length) out.push("", `真实代码与参考 C 每版成员和各自适用范围都相同的比例：${agree.join("；")}。`);
	out.push("");
}
console.log(out.join("\n"));
