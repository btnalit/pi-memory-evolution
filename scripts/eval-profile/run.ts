// Acceptance line 1, measured. Examples:
//   node scripts/eval-profile/run.ts --rules C --groups train,heldoutPersonas,stress --users 300
//   node scripts/eval-profile/run.ts --rules real --gates daily --groups train --users 40 --workers 4
// --rules A | C | Cmax: the rules as the spec writes them (reference.ts), fast; Cmax is C with the first draft's exit ruler. real: the real code (drive.ts),
// one store per person, in --workers processes; each person is also run through reference C, and the
// share of versions where the two held the same patterns, each where it applies, is reported as
// `agreement` (`agreementMembers`: the same patterns, wherever they apply).
// --gaps n (rule C): the exit ruler looks at the last n gaps, not the spec's (RECENT_GAPS); 5 gives back what was
// measured before 2026-12-21.
// --override / --bandOverride (reference rules only): JSON merged into the group's settings, for calibration.
// F17: --keep k (line 2, both rules) and --join-keep k (line 1, reference rules), see below.
// Acceptance line 2: --probe N (0: the probe off, the control) turns the resident block on, with its echo
// --echo e (default .15) and the dream's speaker discrimination --speaker g (default .9); the report then
// holds line 2's measures (metrics-probe.ts), and for the real code also reference C run the same way and
// how often the two showed the same block (`blockAgreement` per session, `residentAgreement` per version).
//   node scripts/eval-profile/run.ts --rules C --probe 4 --groups train,heldoutPersonas --users 1000
// --detail 1: the numbers PR-9 is judged on, beside the usual ones, which stay byte for byte: person-level 95%
// intervals for line 1 (`ci`), and for line 2 every lasting habit, not the everyday ones alone (F16).
// Under --rules real, line 1 then also reads the version-counted measures in data days (`inDataDays`).
// --resume <file> (real code): each person's result is added to the file as soon as it is in, and people already
// there are not run again; --minutes n stops handing people out after n minutes, so a long run goes in slices.
// The file says nothing of the code it was made with: use a new one for other code.
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { emptyTally, everySevenDataDays, intervals, score, summary, type Tally } from "./metrics.ts";
import { scoreProbe, summaryAgain, summaryProbe, type ProbePerson } from "./metrics-probe.ts";
import { observe } from "./model.ts";
import { BANDS, person } from "./population.ts";
import { evaluate, RECENT_GAPS, type Block, type Dynamic, type Rules, type Snapshot } from "./reference.ts";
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
const gaps = Number(args.get("gaps") ?? RECENT_GAPS);
if (args.has("gaps") && (rules !== "C" || !(Number.isInteger(gaps) && gaps > 0))) throw new Error("--gaps takes a whole number above 0, with --rules C");
const detail = args.get("detail") === "1", resume = args.get("resume"), minutes = Number(args.get("minutes") ?? Infinity);
if (resume && rules !== "real") throw new Error("--resume is for the real code: the reference rules take a minute or two");
const probe = args.has("probe") ? { every: Number(args.get("probe")), e: Number(args.get("echo") ?? 0.15), g: Number(args.get("speaker") ?? 0.9),
	...(args.has("keep") ? { keep: Number(args.get("keep")) } : {}) } : undefined;
// --keep k (F17, line 2): in a session that showed the block, the person's own words for a pattern are found with
// chance k, and the block's echo passes the check as often as the speaker check misses it (1 - --speaker). Reference
// C counts what was not found only for a member whose line that block did not show, as the code does; the real code
// writes the block down, keeps the person's turns and learns the quotes (drive.ts).
if (probe?.keep !== undefined && !(probe.keep >= 0 && probe.keep <= 1)) throw new Error("--keep takes a number in [0, 1]");
// --join-keep k (F17, line 1, reference rules only): line 1's measures with the block on as it would ship, the
// probe every 4 versions and no echo, the person's words found with chance k in each session that showed the
// block: what F17 costs joining, replacements and returns (at least one found to come in; the replaced line's
// and a returning line's sessions each need theirs), and members' renewals with the probe.
const joinKeep = args.has("join-keep") ? Number(args.get("join-keep")) : undefined;
if (joinKeep !== undefined && (probe || rules === "real" || !(joinKeep >= 0 && joinKeep <= 1))) throw new Error("--join-keep takes a number in [0, 1], for line 1 with reference rules");
// --f18 s (F18, with --keep or --join-keep below 1): reference C with F18, a member the block showed that would
// leave only because F17 set its evidence aside goes out on probe instead; s is the share of the echo F17 caught
// that the habit call itself marks as the assistant's (line 3 measured .59), the rest is what F17 set aside. The
// real code always does F18 when the probe is on; its driver's habit call marks every caught echo (s = 1), so
// compare it with `--f18 1`.
const f18 = args.has("f18") ? { speaker: Number(args.get("f18")) } : undefined;
if (f18 && !(f18.speaker >= 0 && f18.speaker <= 1)) throw new Error("--f18 takes a number in [0, 1]");
// --again 1 (with --probe or --join-keep): reference C lets a member into the block only once it is said again
// after it joined, as the code does since 0.16.0 (`awaiting` in src/memory/profile.ts); the report then has `again`,
// how many of the lasting habits in the profile the block came to show, and how long after they joined. The real
// code always does so: compare it with --again 1. What was measured before that rule ran without.
const again = args.get("again") === "1";
if (again && !probe && joinKeep === undefined) throw new Error("--again takes the block on: --probe or --join-keep");
// --check part,none (F20, reference C and the real code): the entry check finds each session it reads to say only part of a true habit,
// or not to say it, with these chances, see `Check` in reference.ts. Reference C's report also has `checked`, the share
// kept out as first asked about.
const [part = 0, none = 0] = args.has("check") ? args.get("check")!.split(",").map(Number) : [];
const check = args.has("check") ? { part, none } : undefined;
if (check && (!["C", "real"].includes(rules) || !(part >= 0 && none >= 0 && part + none <= 1))) throw new Error("--check takes two shares, part,none, that add up to at most 1, with --rules C or real");
const dynamicFor = (fidelity: Dynamic["fidelity"], seed: number): Dynamic | undefined =>
	probe ? { probeEvery: probe.every, echo: { e: probe.e, g: probe.g, ...(probe.keep === undefined ? {} : { keep: probe.keep }) }, fidelity, seed, ...(f18 ? { f18 } : {}), ...(again ? { again } : {}) }
	: joinKeep !== undefined ? { probeEvery: 4, echo: { e: 0, g: 1, keep: joinKeep }, fidelity, seed, ...(f18 ? { f18 } : {}), ...(again ? { again } : {}) } : undefined;

type Row = Record<string, unknown>;
const results: Record<string, Record<string, Row>> = {};
const started = performance.now();

if (rules === "A" || rules === "C" || rules === "Cmax") {
	for (const name of groups) {
		const setup = groupSetup(name);
		const group = { ...setup.group, ...(args.has("override") ? JSON.parse(args.get("override")!) : {}) };
		if (args.has("bandOverride")) group.bands = { ...group.bands, ...JSON.parse(args.get("bandOverride")!) };
		results[name] = {};
		const dynamic = dynamicFor(setup.fidelity, setup.seed);
		for (const band of bands) {
			const tally = emptyTally(), people: ProbePerson[] = [], each: Tally[] = [], withdrawals = { out: 0, putBack: 0, leftNext: 0 }, checked = { asked: 0, refused: 0 };
			for (let i = 0; i < users; i++) {
				const o = observe(person(group, band as never, setup.seed, i), setup.fidelity, setup.seed);
				const timeline = evaluate(o, rules, dynamic, gaps, check && { ...check, seed: setup.seed });
				if (probe) people.push(scoreProbe(o, timeline)); else score(o, timeline, tally);
				if (detail && !probe) { const own = emptyTally(); score(o, timeline, own); each.push(own); }
				for (const k of ["out", "putBack", "leftNext"] as const) withdrawals[k] += timeline.withdrawals?.[k] ?? 0;
				for (const k of ["asked", "refused"] as const) checked[k] += timeline.checked?.[k] ?? 0;
			}
			// F18 (convention 12): members taken out on probe instead of leaving, put back before their clock's next
			// version, and left at it.
			results[name]![band] = { ...(probe ? { ...summaryProbe(people, detail), ...(again ? { again: summaryAgain(people) } : {}) } : summary(tally)), ...(detail && !probe ? { undoMissed: tally.undoMissed, ci: intervals(each) } : {}), ...(f18 ? { f18: withdrawals } : {}), ...(!check ? {} : { checked: { ...checked, share: Math.round((checked.refused / Math.max(1, checked.asked)) * 1000) / 1000 } }) };
		}
	}
} else {
	const dir = join(root, `pme-eval-${process.pid}`);
	mkdirSync(dir, { recursive: true });
	const queue: Task[] = [];
	// Heaviest first, so the pool ends together.
	for (const band of [...bands].reverse()) for (const name of groups) for (let i = 0; i < users; i++) queue.push({ group: name, band, index: i, gates, root: dir, ...(probe ? { probe } : {}), ...(check ? { check } : {}) });
	const total = queue.length;
	const nameOf = (t: Task) => JSON.stringify([t.group, t.band, t.index, t.gates, t.probe ?? null, ...(t.check ? [t.check] : [])]);
	const wanted = new Set(queue.map(nameOf)), before = new Map((resume && existsSync(resume) ? readFileSync(resume, "utf8").split("\n").filter(Boolean) : []).map((line) => { const d = JSON.parse(line) as Done; return [nameOf(d.task), d]; }));
	const done: Done[] = [...before].filter(([name]) => wanted.has(name)).map(([, d]) => d);
	queue.splice(0, queue.length, ...queue.filter((t) => !before.has(nameOf(t))));
	try {
		await Promise.all(Array.from({ length: Math.min(workers, queue.length) }, () => new Promise<void>((resolve, reject) => {
			const child = spawn(process.execPath, ["--no-warnings", join(import.meta.dirname, "worker.ts")], { stdio: ["pipe", "pipe", "inherit"] });
			const next = () => { const task = performance.now() - started < minutes * 60_000 ? queue.shift() : undefined; if (task) child.stdin.write(`${JSON.stringify(task)}\n`); else child.stdin.end(); };
			createInterface({ input: child.stdout }).on("line", (line) => {
				const d = JSON.parse(line) as Done;
				done.push(d);
				if (resume) appendFileSync(resume, `${line}\n`);
				process.stderr.write(`${done.length}/${total} ${d.task.group}/${d.task.band}/${d.task.index} ${d.ms} ms\n`);
				next();
			});
			child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`worker exited with ${code}`))));
			next();
		})));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	if (done.length < total) { console.log(`${done.length} of ${total} people done; run it again to go on`); process.exit(0); }
	for (const name of groups) {
		const { group, fidelity, seed } = groupSetup(name);
		results[name] = {};
		const dynamic = dynamicFor(fidelity, seed);
		if (dynamic) for (const band of bands) {
			// Line 2: the real code's blocks against reference C's, run with the same block, echo and probe.
			const real: ProbePerson[] = [], reference: ProbePerson[] = [];
			let sameBlock = 0, sessions = 0, sameResident = 0, sameMembers = 0, versions = 0, runs = 0;
			const failures = new Map<string, number>();
			for (const d of done.filter((d) => d.task.group === name && d.task.band === band).sort((a, b) => a.task.index - b.task.index)) {
				const o = observe(person(group, band as never, seed, d.task.index), fidelity, seed);
				const snapshots: Snapshot[] = d.snapshots.map((s) => ({ scope: "global", version: s.version, day: s.day, members: new Set(s.members), placed: new Set(s.placed), resident: new Set(s.resident) }));
				const blocks: Block[] = (d.blocks ?? []).map((b) => ({ ...b, keys: new Set(b.keys), probing: new Set(b.probing) }));
				real.push(scoreProbe(o, { snapshots, versionEvents: [], blocks, probes: new Map(d.probes ?? []) }));
				const ref = evaluate(o, "C", dynamic, RECENT_GAPS, check && { ...check, seed });
				reference.push(scoreProbe(o, ref));
				const key = (s: Set<string> | undefined) => [...(s ?? [])].sort().join("\n");
				for (const [i, b] of blocks.entries()) { sessions++; if (ref.blocks?.[i]?.session === b.session && key(ref.blocks[i]!.keys) === key(b.keys)) sameBlock++; }
				const theirs = ref.snapshots.filter((s) => s.scope === "global");
				for (let v = 0; v < Math.min(theirs.length, snapshots.length); v++) { versions++; if (key(theirs[v]!.resident) === key(snapshots[v]!.resident)) sameResident++; if (key(theirs[v]!.members) === key(snapshots[v]!.members)) sameMembers++; }
				runs += d.dreamRuns;
				for (const f of d.failures) { const kind = f.replace(/\d+/gu, "N"); failures.set(kind, (failures.get(kind) ?? 0) + 1); }
			}
			results[name]![band] = {
				...summaryProbe(real, detail), ...(again ? { again: summaryAgain(real) } : {}), blockAgreement: sessions ? Math.round((sameBlock / sessions) * 1000) / 1000 : null,
				residentAgreement: versions ? Math.round((sameResident / versions) * 1000) / 1000 : null,
				memberAgreement: versions ? Math.round((sameMembers / versions) * 1000) / 1000 : null,
				dreamRunsPerUser: Math.round((runs / Math.max(1, real.length)) * 10) / 10, failures: Object.fromEntries(failures), referenceC: { ...summaryProbe(reference, detail), ...(again ? { again: summaryAgain(reference) } : {}) },
			};
		}
		if (!dynamic) for (const band of bands) {
			const tally: Tally = emptyTally(), reference: Tally = emptyTally(), days: Tally = emptyTally(), each: Tally[] = [], eachDays: Tally[] = [];
			let same = 0, sameMembers = 0, compared = 0, runs = 0;
			const failures = new Map<string, number>();
			for (const d of done.filter((d) => d.task.group === name && d.task.band === band).sort((a, b) => a.task.index - b.task.index)) {
				const o = observe(person(group, band as never, seed, d.task.index), fidelity, seed);
				const snapshots: Snapshot[] = d.snapshots.map((s) => ({ scope: "global", version: s.version, day: s.day, members: new Set(s.members), placed: new Set(s.placed) }));
				score(o, { snapshots, versionEvents: [], undo: d.undo }, tally);
				if (detail) {
					const own = emptyTally(), ownDays = emptyTally(), inDays = everySevenDataDays(o, { snapshots, versionEvents: [] });
					score(o, { snapshots, versionEvents: [], undo: d.undo }, own);
					score(o, inDays, ownDays);
					score(o, inDays, days);
					each.push(own);
					eachDays.push(ownDays);
				}
				const ref = evaluate(o, "C", undefined, RECENT_GAPS, check && { ...check, seed });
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
				failures: Object.fromEntries(failures), ...(detail ? { ci: intervals(each), inDataDays: { ...summary(days), ci: intervals(eachDays) } } : {}), referenceC: summary(reference),
			};
		}
	}
}

const report = { rules, ...(rules === "real" ? { gates } : {}), ...(args.has("gaps") ? { gaps } : {}), ...(probe ? { probe } : {}), ...(f18 ? { f18 } : {}), ...(again ? { again } : {}), ...(check ? { check } : {}), users, seconds: Math.round((performance.now() - started) / 1000), results };
if (out) writeFileSync(out, `${JSON.stringify(report, null, 1)}\n`);
else console.log(JSON.stringify(report, null, 1));
