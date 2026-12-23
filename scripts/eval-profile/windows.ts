// What the exit line's window costs a person on each side, two windows over the same people (reference rule C, line 1's
// timelines): lasting habits that had been in the profile and are out of it, and stopped habits still in it. In
// habit-versions a person (one habit, one version), over the simulated 240 days.
//   node scripts/eval-profile/windows.ts --gaps 5,6 --groups train --users 3000 [--bands normal,heavy] --out windows-train.json
// Reported, not judged: line 1 asks how a version undoes and how long a stopped habit stays, not how often a habit still
// in use is missing.
import { writeFileSync } from "node:fs";
import { interval } from "./bootstrap.ts";
import { emptyTally, lastingOut, score } from "./metrics.ts";
import { observe } from "./model.ts";
import { BANDS, person } from "./population.ts";
import { evaluate } from "./reference.ts";
import { groupSetup } from "./run-setup.ts";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/u, ""), process.argv[i + 1] ?? "");
const gaps = (args.get("gaps") ?? "5,6").split(",").map(Number), users = Number(args.get("users") ?? 1000);
if (gaps.length !== 2 || !gaps.every((n) => Number.isInteger(n) && n > 0)) throw new Error("--gaps takes two whole numbers above 0");

const MEASURES = { lastingOut: "还在用的习惯缺席", lastingExits: "还在用的习惯被退出（次）", stoppedIn: "停用的仍挂着" } as const;
type Own = Record<keyof typeof MEASURES, number>;
const f = (v: number) => v.toFixed(3).replace(/^(-?)0\./u, "$1.");
const results: Record<string, Record<string, unknown>> = {};
console.log(`| 组 | 档 | ${Object.values(MEASURES).map((name) => `${name}，看 ${gaps.join(" 次 → ")} 次 | 差`).join(" | ")} |\n|${"---|".repeat(8)}`);
for (const name of (args.get("groups") ?? "train").split(",")) {
	const { group, seed, fidelity } = groupSetup(name);
	results[name] = {};
	for (const band of (args.get("bands") ?? BANDS.join(",")).split(",")) {
		const people: [Own, Own][] = [];
		for (let i = 0; i < users; i++) {
			const o = observe(person(group, band as never, seed, i), fidelity, seed);
			people.push(gaps.map((n) => {
				const timeline = evaluate(o, "C", undefined, n), tally = emptyTally(), { out, exits } = lastingOut(o, timeline);
				score(o, timeline, tally);
				return { lastingOut: out, lastingExits: exits, stoppedIn: tally.stale };
			}) as [Own, Own]);
		}
		const each = Object.fromEntries((Object.keys(MEASURES) as (keyof Own)[]).map((key) => {
			const mean = (of: (p: [Own, Own]) => number) => people.reduce((sum, p) => sum + of(p), 0) / people.length;
			// The same people under both: the interval is of each person's own difference.
			const by = (p: [Own, Own]) => p[1][key] - p[0][key];
			return [key, { values: gaps.map((_, i) => Number(mean((p) => p[i]![key]).toFixed(3))), difference: Number(mean(by).toFixed(3)), ci: interval(people, by, () => 1) }];
		}));
		results[name]![band] = each;
		console.log(`| ${name} | ${band} | ${Object.values(each).map(({ values, difference, ci }) => `${values.map(f).join(" → ")} | ${f(difference)}${ci ? ` [${f(ci[0])}, ${f(ci[1])}]` : ""}`).join(" | ")} |`);
	}
}
if (args.has("out")) writeFileSync(args.get("out")!, `${JSON.stringify({ rules: "C", gaps, users, results }, null, "\t")}\n`);
