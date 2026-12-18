// One round of acceptance line 3: every person and arm runs from the start, as far as the recorded replies go.
//   node scripts/eval-model/line3/run.ts --dir <run dir> [--personas web,data]
// Prints where each arm stopped. Then `dispatch.ts prepare` hands out the calls it stopped on.
import { join, resolve } from "node:path";
import { Recorder } from "../adapter.ts";
import { driveArm, personas, type Arm } from "./drive.ts";

const args = process.argv.slice(2);
const arg = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const dir = resolve(arg("dir") ?? "");
if (!arg("dir")) throw new Error("--dir is required");
const recorder = () => new Recorder(join(dir, "calls"));
let done = 0, total = 0;
for (const p of personas(arg("personas")?.split(","))) for (const arm of ["on", "off"] as Arm[]) {
	total++;
	const result = await driveArm(p, arm, join(dir, "work"), recorder());
	if (result.done) done++;
	console.log(`${p.id} ${arm}: ${result.done ? "done" : `stalled in session ${result.sessionsDone + 1} on ${result.stalled}`}`);
}
console.log(`${done}/${total} arms done; pending calls: ${recorder().pending().length}`);
