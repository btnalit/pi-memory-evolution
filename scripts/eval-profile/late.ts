// How much later the profile moves when dreams run only when `dreamDue` says so: the people of a real-gates run
// beside reference C, which dreams on every data day. All in data days, the unit a version is counted in.
//   node scripts/eval-profile/late.ts --people people.jsonl [--group train]
// people.jsonl is the --resume file of `run.ts --rules real --gates real`. Reported, not judged.
import { readFileSync } from "node:fs";
import { holds, LASTING, LOW, STOPS } from "./metrics.ts";
import { observe } from "./model.ts";
import { BANDS, person } from "./population.ts";
import { evaluate } from "./reference.ts";
import { groupSetup } from "./run-setup.ts";
import type { Done } from "./worker.ts";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/u, ""), process.argv[i + 1] ?? "");
const name = args.get("group") ?? "train", { group, fidelity, seed } = groupSetup(name);
const people = readFileSync(args.get("people")!, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Done).filter((d) => d.task.group === name);

interface Settled { n: number; items: Set<string> }
const at = (values: number[], share: number) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(share * values.length))] ?? NaN;
const both = (values: number[]) => `${at(values, 0.5)} / ${at(values, 0.9)}`;
console.log("| 档 | 人 | 一版平均几个数据日 | 第 4 版在第几个数据日 | 每天用的习惯晚进 | 每周、偶尔用的晚进 | 停用的晚退 | 到第几个数据日，收进的长期习惯和参考 C 第 28 个数据日一样多 |\n|---|---|---|---|---|---|---|---|");
for (const band of BANDS) {
	const lengths: number[] = [], fourth: number[] = [], daily: number[] = [], low: number[] = [], out: number[] = [], came: number[] = [], theirs: number[] = [];
	const own = people.filter((d) => d.task.band === band);
	for (const d of own) {
		const o = observe(person(group, band, seed, d.task.index), fidelity, seed), days = [...new Set(o.person.sessions.map((s) => s.day))];
		// n: the data day, counted from the person's first. The furthest clock, the global one, as in `score`.
		const settled = (snapshots: { day: number; members: Iterable<string> }[]): Settled[] => snapshots.map((s) => ({ n: days.filter((day) => day <= s.day).length, items: holds(o, new Set(s.members)) }));
		const real = settled(d.snapshots), reference = settled(evaluate(o, "C").snapshots.filter((s) => s.scope === "global"));
		real.forEach((s, i) => lengths.push(s.n - (real[i - 1]?.n ?? 0)));
		if (real[3]) fourth.push(real[3].n);
		for (const item of o.person.items) {
			const first = (timeline: Settled[]) => timeline.find((s) => s.items.has(item.id))?.n;
			// The first version after it stopped that no longer has it, for one still in when it stopped.
			const left = (timeline: Settled[]) => {
				const stopped = days.filter((day) => day < item.to).length, after = timeline.findIndex((s) => s.n > stopped);
				return after > 0 && timeline[after - 1]!.items.has(item.id) ? timeline.slice(after).find((s) => !s.items.has(item.id))?.n : undefined;
			};
			if (LASTING.has(item.kind)) {
				const mine = first(real), ref = first(reference);
				if (mine !== undefined) came.push(mine);
				if (ref !== undefined) theirs.push(ref);
				if (mine !== undefined && ref !== undefined) (LOW.has(item.kind) ? low : daily).push(mine - ref);
			}
			if (STOPS.has(item.kind)) {
				const mine = left(real), ref = left(reference);
				if (mine !== undefined && ref !== undefined) out.push(mine - ref);
			}
		}
	}
	if (!own.length) continue;
	const by = (values: number[], n: number) => values.filter((v) => v <= n).length;
	let same = 28;
	while (by(came, same) < by(theirs, 28) && same < 240) same++;
	console.log(`| ${band} | ${own.length} | ${(lengths.reduce((sum, v) => sum + v, 0) / lengths.length).toFixed(1)} | ${both(fourth)} | ${both(daily)} | ${both(low)} | ${both(out)} | ${same} |`);
}
console.log("\n「a / b」是中位数和 90 分位；晚几天都是和同一个人的参考 C 比，单位是数据日，负数是更早。");
