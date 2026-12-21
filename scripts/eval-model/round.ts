// One round of a run, in one command: takes back the replies of the last round, saves the recordings, runs
// everyone as far as the replies go, and hands out what they now wait for.
//   node scripts/eval-model/round.ts --line 3|4 --dir <run dir> --save <dir> [--log <page>[,<page>...]] [--personas a,b] [--most 16] [--truth <path>[,<path>...]] [--approved "<who, when>" [--budget <tokens>]] [--agent eval-answer|statusline-setup] [--new-version "<who, when>"]
// --redo <key>[,<key>]: hand these out again although no subagent of theirs is in the log (it was never started).
// --log: the event log pages for the last round (RUNBOOK.md); left out on the first round. While a reply handed out
// before is not taken in yet, nothing new is handed out: give the missing page, or what was voided is
// handed out again. --most: how many calls to hand out at most (the first round of line 4 has hundreds).
// --agent, --new-version: which agent answers, and going on after Claude Code changed (dispatch.ts).
// --truth: refuses to hand out while any of these is on disk (what a reviewer read before the run).
// Each round leaves a line in calls/rounds.jsonl: what was taken, what was thrown away and why, with its tokens.
// Two lines stop it, checked here and not left to whoever runs it (T12 convention 10): the first call taking more
// than 45,000 tokens, and a run using more than the maintainer approved it for. Nothing is handed out past
// either until architecture says so: --approved "<who, when>", and --budget with a new limit, kept in rounds.jsonl.
// It ends with one line per call to answer: the prompt for its subagent.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { collectLog, handOutOptions, limits, manifestOf, prepare, printCollected, spent } from "./dispatch.ts";
import { save } from "./save.ts";

const args = process.argv.slice(2), arg = (n: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
const line = arg("line"), dir = arg("dir") && resolve(arg("dir")!), to = arg("save") && resolve(arg("save")!);
if ((line !== "3" && line !== "4") || !dir || !to) throw new Error("--line 3|4, --dir and --save are required");
const calls = join(dir, "calls"), outFile = join(calls, "out.json"), most = Number(arg("most") ?? 16);
// What was handed out and not taken in yet.
const out = existsSync(outFile) ? JSON.parse(readFileSync(outFile, "utf8")) as string[] : [];
if (out.length) {
	const redo = (arg("redo") ?? "").split(",").filter(Boolean), unknown = redo.find((key) => !out.includes(key));
	if (unknown) throw new Error(`${unknown} is not out`);
	if (!arg("log")) throw new Error(`${out.length} calls are out: give --log with the event log pages that show their subagents`);
	const result = collectLog(calls, arg("log")!.split(",").filter(Boolean));
	result.waiting = result.waiting.filter((key) => out.includes(key) && !redo.includes(key));
	printCollected(result);
	appendFileSync(join(calls, "rounds.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), handed: out.length, taken: result.taken.length, voided: result.voided, waiting: result.waiting.length, ...(redo.length ? { redo } : {}) })}\n`);
	const waiting = result.waiting;
	writeFileSync(outFile, JSON.stringify(waiting));
	console.log(`saved ${save(dir, to)} replies to ${to}`);
	if (waiting.length) { console.log("nothing new is handed out until these are in: read the page before the oldest one given, and run this again with it"); process.exit(1); }
}
if (arg("approved")) {
	mkdirSync(calls, { recursive: true });
	appendFileSync(join(calls, "rounds.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), approved: arg("approved"), ...(arg("budget") ? { budget: Number(arg("budget")) } : {}) })}\n`);
}
const used = spent(calls), { budget, stop, needs } = limits(line, used);
console.log(`used so far: ${used.taken} taken, ${used.voided} voided, ${used.tokens} tokens of ${budget}`);
if (stop) { save(dir, to); console.log(`stopped: ${stop}. Ask architecture; to go on, run this again with ${needs}`); process.exit(1); }
const run = execFileSync(process.execPath, ["--no-warnings", join(import.meta.dirname, `line${line}`, "run.ts"), "--dir", dir, ...(arg("personas") ? ["--personas", arg("personas")!] : [])], { encoding: "utf8" });
console.log(run.trim());
const handed = prepare(calls, (arg("truth") ?? "").split(",").filter(Boolean), { ...handOutOptions(arg), most });
writeFileSync(outFile, JSON.stringify(handed.map((h) => h.key)));
save(dir, to);
if (!handed.length) console.log("nothing to answer: the run is done");
else { const { agent, versions } = manifestOf(calls)!; console.log(`agent ${agent}${agent === "eval-answer" ? "" : ", model: \"opus\""}; Claude Code ${versions.at(-1)!.version}`); }
for (const h of handed) console.log(`Read ${h.request} and do what it says.`);
