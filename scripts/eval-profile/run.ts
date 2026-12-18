// Acceptance line 1, measured. Examples:
//   node scripts/eval-profile/run.ts --rules C --groups train,heldoutPersonas,stress --users 300
//   node scripts/eval-profile/run.ts --rules real --gates daily --groups train --users 40 --workers 4
// --rules A | C | Cmax: the rules as the spec writes them (reference.ts), fast; Cmax is C with the first draft's exit ruler. real: the real code (drive.ts),
// one store per person, in --workers processes; each person is also run through reference C, and the
// share of versions where the two held the same patterns, each where it applies, is reported as
// `agreement` (`agreementMembers`: the same patterns, wherever they apply).
// --override / --bandOverride (reference rules only): JSON merged into the group's settings, for calibration.
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { emptyTally, score, summary, type Tally } from "./metrics.ts";
import { observe } from "./model.ts";
import { BANDS, person } from "./population.ts";
import { evaluate, type Rules, type Snapshot } from "./reference.ts";
import { groupSetup } from "./run-setup.ts";
import type { Done, Task } from "./worker.ts";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/u, ""), process.argv[i + 1] ?? "");
const rules = (args.get("rules") ?? "C") as Rules | "real";
const gates = (args.get("gates") ?? "daily") as Task["gates"];
const groups = (args.get("groups") ?? "train").split(",");
const users = Number(args.get("users") ?? 300);
const bands = (args.get("bands") ?? BANDS.join(",")).split(",");
const workers = Number(args.get("workers") ?? 4);
const root = args.get("root") ?? (process.platform === "linux" ? "/dev/shm" : tmpdir());
const out = args.get("out");

type Row = Record<string, unknown>;
const results: Record<string, Record<string, Row>> = {};
const started = performance.now();

if (rules === "A" || rules === "C" || rules === "Cmax") {
	for (const name of groups) {
		const setup = groupSetup(name);
		const group = { ...setup.group, ...(args.has("override") ? JSON.parse(args.get("override")!) : {}) };
		if (args.has("bandOverride")) group.bands = { ...group.bands, ...JSON.parse(args.get("bandOverride")!) };
		results[name] = {};
		for (const band of bands) {
			const tally = emptyTally();
			for (let i = 0; i < users; i++) {
				const o = observe(person(group, band as never, setup.seed, i), setup.fidelity, setup.seed);
				score(o, evaluate(o, rules), tally);
			}
			results[name]![band] = summary(tally);
		}
	}
} else {
	const dir = join(root, `pme-eval-${process.pid}`);
	mkdirSync(dir, { recursive: true });
	const queue: Task[] = [];
	// Heaviest first, so the pool ends together.
	for (const band of [...bands].reverse()) for (const name of groups) for (let i = 0; i < users; i++) queue.push({ group: name, band, index: i, gates, root: dir });
	const total = queue.length;
	const done: Done[] = [];
	try {
		await Promise.all(Array.from({ length: Math.min(workers, queue.length) }, () => new Promise<void>((resolve, reject) => {
			const child = spawn(process.execPath, ["--no-warnings", join(import.meta.dirname, "worker.ts")], { stdio: ["pipe", "pipe", "inherit"] });
			const next = () => { const task = queue.shift(); if (task) child.stdin.write(`${JSON.stringify(task)}\n`); else child.stdin.end(); };
			createInterface({ input: child.stdout }).on("line", (line) => {
				const d = JSON.parse(line) as Done;
				done.push(d);
				process.stderr.write(`${done.length}/${total} ${d.task.group}/${d.task.band}/${d.task.index} ${d.ms} ms\n`);
				next();
			});
			child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`worker exited with ${code}`))));
			next();
		})));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	for (const name of groups) {
		const { group, fidelity, seed } = groupSetup(name);
		results[name] = {};
		for (const band of bands) {
			const tally: Tally = emptyTally(), reference: Tally = emptyTally();
			let same = 0, sameMembers = 0, compared = 0, runs = 0;
			const failures = new Map<string, number>();
			for (const d of done.filter((d) => d.task.group === name && d.task.band === band).sort((a, b) => a.task.index - b.task.index)) {
				const o = observe(person(group, band as never, seed, d.task.index), fidelity, seed);
				const snapshots: Snapshot[] = d.snapshots.map((s) => ({ scope: "global", version: s.version, day: s.day, members: new Set(s.members), placed: new Set(s.placed) }));
				score(o, { snapshots, versionEvents: [], undo: d.undo }, tally);
				const ref = evaluate(o, "C");
				score(o, ref, reference);
				const theirs = ref.snapshots.filter((s) => s.scope === "global");
				const key = (s: Set<string> | undefined) => [...(s ?? [])].sort().join("\n");
				for (let v = 0; v < Math.min(theirs.length, snapshots.length); v++) {
					compared++;
					if (key(theirs[v]!.placed) === key(snapshots[v]!.placed)) same++;
					if (key(theirs[v]!.members) === key(snapshots[v]!.members)) sameMembers++;
				}
				runs += d.dreamRuns;
				for (const f of d.failures) { const kind = f.replace(/\d+/gu, "N"); failures.set(kind, (failures.get(kind) ?? 0) + 1); }
			}
			results[name]![band] = {
				...summary(tally), agreement: compared ? Math.round((same / compared) * 1000) / 1000 : null,
				agreementMembers: compared ? Math.round((sameMembers / compared) * 1000) / 1000 : null,
				dreamRunsPerUser: Math.round((runs / Math.max(1, tally.users)) * 10) / 10,
				failures: Object.fromEntries(failures), referenceC: summary(reference),
			};
		}
	}
}

const report = { rules, ...(rules === "real" ? { gates } : {}), users, seconds: Math.round((performance.now() - started) / 1000), results };
if (out) writeFileSync(out, `${JSON.stringify(report, null, 1)}\n`);
else console.log(JSON.stringify(report, null, 1));
