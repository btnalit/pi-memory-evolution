// One worker process: reads people to drive from stdin (one JSON line each), drives each through the
// real code (drive.ts), and writes what the profile held back to stdout, one JSON line each.
import { createInterface } from "node:readline";
import { drive, type Gates } from "./drive.ts";
import { observe } from "./model.ts";
import { person } from "./population.ts";
import { groupSetup } from "./run-setup.ts";

/** `probe` (acceptance line 2): the block on, with this probe setting (0: off) and the block's echo. `check`: how the
 * entry check misjudges sessions. */
export interface Task { group: string; band: string; index: number; gates: Gates; root: string; probe?: { every: number; e: number; g: number; keep?: number }; check?: { part: number; none: number } }
export interface Done {
	task: Task;
	snapshots: { version: number; day: number; members: string[]; placed: string[]; resident?: string[] }[];
	blocks?: { session: string; day: number; scope: string; keys: string[]; probing: string[] }[];
	probes?: [string, number][];
	undo: [number, number];
	dreamRuns: number;
	habitCalls: number;
	failures: string[];
	ms: number;
}

const lines = createInterface({ input: process.stdin });
for await (const line of lines) {
	if (!line.trim()) continue;
	const task = JSON.parse(line) as Task;
	const { group, fidelity, seed } = groupSetup(task.group);
	const o = observe(person(group, task.band as never, seed, task.index), fidelity, seed);
	const started = performance.now();
	const dynamic = task.probe ? { probeEvery: task.probe.every, echo: { e: task.probe.e, g: task.probe.g, ...(task.probe.keep === undefined ? {} : { keep: task.probe.keep }) }, fidelity, seed } : undefined;
	const driven = await drive(o, { gates: task.gates, root: task.root, ...(dynamic ? { dynamic } : {}), ...(task.check ? { check: { ...task.check, seed } } : {}) });
	const done: Done = {
		task,
		snapshots: driven.snapshots.map((s) => ({ version: s.version, day: s.day, members: [...s.members].sort(), placed: [...(s.placed ?? [])].sort(), ...(s.resident ? { resident: [...s.resident].sort() } : {}) })),
		...(driven.blocks ? { blocks: driven.blocks.map((b) => ({ session: b.session, day: b.day, scope: b.scope, keys: [...b.keys].sort(), probing: [...b.probing].sort() })), probes: [...driven.probes ?? []] } : {}),
		undo: driven.undo, dreamRuns: driven.dreamRuns, habitCalls: driven.habitCalls,
		failures: [...new Set(driven.failures)].slice(0, 20), ms: Math.round(performance.now() - started),
	};
	process.stdout.write(`${JSON.stringify(done)}\n`);
}
