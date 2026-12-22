// One round of acceptance line 4: every person runs from the start, as far as the recorded replies go.
//   node scripts/eval-model/line4/run.ts --dir <run dir> [--personas dev,ops] [--stub]
// The first round asks for every session's summary at once; after that each person waits on one call at a time.
// The run directory keeps which people it was started with (scenario.json). --stub answers every call from
// stub.ts instead of a model, to walk the pipeline and count its calls: never into a run directory of a real run.
// A person who is done is not walked again, so a run directory belongs to the code that walked it (work/code.json,
// the hash of src/): with other code it refuses, and the recordings are set up in a new directory (save.ts load).
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Recorder, sha256 } from "../adapter.ts";
import { askSummaries, drivePerson, finished } from "./drive.ts";
import { PERSONAS, plan } from "./scenario.ts";
import { StubRecorder } from "./stub.ts";

const args = process.argv.slice(2);
const arg = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
if (!arg("dir")) throw new Error("--dir is required");
const dir = resolve(arg("dir")!), calls = join(dir, "calls"), stub = args.includes("--stub");
const file = join(dir, "scenario.json"), kept = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) as { from: number; stub: boolean } : undefined;
// People 4-7 are for a rerun after a code change that the maintainer approved (T12 convention 10).
const scenario = { from: arg("from") ? Number(arg("from")) : kept?.from ?? 0, stub };
if (![0, 4].includes(scenario.from)) throw new Error("--from takes 0 or 4");
if (kept && JSON.stringify(kept) !== JSON.stringify(scenario)) throw new Error(`${dir} was started with ${JSON.stringify(kept)}`);
const src = join(import.meta.dirname, "../../../src"), work = join(dir, "work"), walked = join(work, "code.json");
const code = sha256(readdirSync(src, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts")).sort().map((f) => `${f}\0${readFileSync(join(src, f), "utf8")}`).join("\0"));
const before = existsSync(walked) ? (JSON.parse(readFileSync(walked, "utf8")) as { src: string }).src : existsSync(work) && readdirSync(work).length ? "unknown" : code;
if (before !== code) throw new Error(`${dir} was walked with other code, and who is done there is not walked again: save the recordings, and load them into a new directory (save.ts)`);
mkdirSync(work, { recursive: true });
writeFileSync(walked, JSON.stringify({ src: code }));
writeFileSync(file, JSON.stringify(scenario));
const ids = PERSONAS.map((p) => p.id).filter((id) => !arg("personas") || arg("personas")!.split(",").includes(id));
let done = 0;
for (const id of ids) {
	const p = plan(id, scenario.from);
	// A finished person is not driven again: what they left is what score.ts reads.
	if (finished(work, id)) { done++; console.log(`${id}: done`); continue; }
	if (!stub) {
		const asked = await askSummaries(p, calls);
		if (asked) { console.log(`${id}: ${asked} of ${p.sessions.length} summaries still to answer`); continue; }
	}
	const result = await drivePerson(p, work, stub ? new StubRecorder(calls, p) : new Recorder(calls));
	if (result.done) done++;
	console.log(`${id}: ${result.done ? "done" : `session ${result.sessionsDone + 1} of ${result.sessions}, waits on ${result.stalled}`}; ${result.dreams} dream(s)`);
}
console.log(`${done}/${ids.length} people done; pending calls: ${new Recorder(calls).pending().length}`);
