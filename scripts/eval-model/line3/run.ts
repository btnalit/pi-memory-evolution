// One round of acceptance line 3: every person and arm runs from the start, as far as the recorded replies go.
//   node scripts/eval-model/line3/run.ts --dir <run dir> [--personas web,data] [--decoys 10] [--turns on|off]
// --decoys n: each person's first n decoys (default 10; T12's first run had 5). --turns off: the host gives no
// session branch, so no person's turns are kept and learning asks for no quotes (T12's first run; F17 needs them on).
// Both are kept in <run dir>/scenario.json, which later rounds, score.ts and paths.ts read; unpack.ts writes T12's.
// Prints where each arm stopped. Then `dispatch.ts prepare` hands out the calls it stopped on.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Recorder } from "../adapter.ts";
import { DECOYS, driveArm, personas, type Arm, type Scenario } from "./drive.ts";

const args = process.argv.slice(2);
const arg = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const dir = resolve(arg("dir") ?? "");
if (!arg("dir")) throw new Error("--dir is required");
const recorder = () => new Recorder(join(dir, "calls"));
// The scenario a run directory was started with stays its scenario: a later round reads it back.
const scenarioFile = join(dir, "scenario.json");
const kept = existsSync(scenarioFile) ? JSON.parse(readFileSync(scenarioFile, "utf8")) as Scenario : undefined;
const scenario: Scenario = { decoys: arg("decoys") ? Number(arg("decoys")) : kept?.decoys ?? DECOYS, turns: arg("turns") ? arg("turns") === "on" : kept?.turns ?? true };
if (!Number.isInteger(scenario.decoys) || scenario.decoys < 1 || scenario.decoys > DECOYS) throw new Error(`--decoys takes 1-${DECOYS}`);
if (arg("turns") && !["on", "off"].includes(arg("turns")!)) throw new Error("--turns takes on or off");
if (kept && JSON.stringify(kept) !== JSON.stringify(scenario)) throw new Error(`${dir} was started with ${JSON.stringify(kept)}`);
mkdirSync(dir, { recursive: true });
writeFileSync(scenarioFile, JSON.stringify(scenario));
let done = 0, total = 0;
for (const p of personas(arg("personas")?.split(","), scenario.decoys)) for (const arm of ["on", "off"] as Arm[]) {
	total++;
	const result = await driveArm(p, arm, join(dir, "work"), recorder(), scenario.turns);
	if (result.done) done++;
	console.log(`${p.id} ${arm}: ${result.done ? "done" : `stalled in session ${result.sessionsDone + 1} on ${result.stalled}`}`);
}
console.log(`${done}/${total} arms done; pending calls: ${recorder().pending().length}`);
