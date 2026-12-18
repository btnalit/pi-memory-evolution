// Hands pending calls to subagents and takes their replies back (T12 convention 1, design doc rev 140).
//
//   node scripts/eval-model/dispatch.ts prepare --dir <run dir> [--truth <path>,...]
//     writes requests/<key>.md for every pending call: WRAPPER.md, then the call's system prompt and input
//     exactly as the real code built them, then the reply path and the key. Refuses while any truth file
//     exists: truth labels are never on disk while subagents run (they are made again from the seed to score).
//   node scripts/eval-model/dispatch.ts collect --dir <run dir> --done <file>
//     <file> holds one JSON line per subagent that finished: {"key", "done", "model", "tokens"?, "tools"?}, "done" being
//     the last line the subagent ended with and "tools" how many tool calls it made. A reply is taken only if its file exists, is not empty, was written after
//     the call was handed out, and the subagent ended with "done <key>" for that very key. Anything else is
//     thrown away and the call stays pending, to be answered again.
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { accept, Recorder, sha256, type Call } from "./adapter.ts";

const WRAPPER = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "WRAPPER.md"), "utf8");
export const WRAPPER_HASH = sha256(WRAPPER);

export const requestText = (call: Call, answer: string): string =>
	`${WRAPPER}\n===== SYSTEM =====\n${call.system}\n===== INPUT =====\n${call.input}\n===== END =====\n\nReply path: ${answer}\nKey: ${call.key}\n`;

export const MAX_LINE = 40_000;
/** File times come from the kernel's coarse clock, a few milliseconds behind `Date.now()`: a reply written just
 * after the hand-out can carry an earlier time. `prepare` deletes any old reply file anyway; this check is for a
 * file put back from before, which is older by far more than this. */
const CLOCK_SLACK_MS = 1000;
interface Handed { key: string; at: number; wrapper: string }

export function prepare(dir: string, truth: readonly string[]): { key: string; purpose: string; request: string; answer: string }[] {
	const found = truth.filter((p) => existsSync(p));
	if (found.length) throw new Error(`truth labels are on disk (${found.join(", ")}): remove them before handing calls out`);
	const recorder = new Recorder(dir);
	for (const sub of ["requests", "answers", "handed"]) mkdirSync(join(dir, sub), { recursive: true });
	return recorder.pending().map((call) => {
		const request = resolve(dir, "requests", `${call.key}.md`), answer = resolve(dir, "answers", `${call.key}.txt`);
		rmSync(answer, { force: true });
		const text = requestText(call, answer);
		// The subagent reads the file with a tool that pages by lines: one line must fit in one read.
		if (text.split("\n").some((line) => line.length > MAX_LINE)) throw new Error(`call ${call.key} has a line over ${MAX_LINE} characters: it cannot be read in parts`);
		writeFileSync(request, text);
		writeFileSync(join(dir, "handed", `${call.key}.json`), JSON.stringify({ key: call.key, at: Date.now(), wrapper: WRAPPER_HASH } satisfies Handed));
		return { key: call.key, purpose: call.purpose, request, answer };
	});
}

/** Reads a subagent may make of its request (it pages long files) plus its one write. */
export const toolsAllowed = (request: string): number => 1 + Math.max(1, Math.ceil(readFileSync(request, "utf8").length / 50_000));

export function collect(dir: string, done: readonly { key: string; done: string; model: string; tokens?: number; tools?: number }[]): { taken: string[]; voided: { key: string; why: string }[] } {
	const recorder = new Recorder(dir);
	const byKey = new Map(recorder.pending().map((c) => [c.key, c]));
	const taken: string[] = [], voided: { key: string; why: string }[] = [];
	for (const d of done) {
		const call = byKey.get(d.key);
		if (!call) { voided.push({ key: d.key, why: "no such pending call" }); continue; }
		const answer = join(dir, "answers", `${d.key}.txt`), handedPath = join(dir, "handed", `${d.key}.json`);
		const handed = existsSync(handedPath) ? JSON.parse(readFileSync(handedPath, "utf8")) as Handed : undefined;
		const why = !handed ? "never handed out"
			: handed.wrapper !== WRAPPER_HASH ? "handed out with another wrapper"
			: d.done.trim() !== `done ${d.key}` ? `ended with "${d.done.trim().slice(0, 80)}"`
			: d.tools !== undefined && d.tools > toolsAllowed(join(dir, "requests", `${d.key}.md`)) ? `used ${d.tools} tools, more than reading its request and writing its reply`
			: !existsSync(answer) ? "no reply file"
			: statSync(answer).mtimeMs + CLOCK_SLACK_MS < handed.at ? "reply file older than the hand-out"
			: !readFileSync(answer, "utf8").trim() ? "empty reply" : undefined;
		if (why) { voided.push({ key: d.key, why }); rmSync(answer, { force: true }); continue; }
		accept(dir, call, readFileSync(answer, "utf8"), d.model, d.tokens);
		taken.push(d.key);
	}
	return { taken, voided };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const [, , op, ...rest] = process.argv;
	const arg = (name: string) => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : undefined; };
	const dir = arg("dir");
	if (!dir) throw new Error("--dir is required");
	if (op === "prepare") {
		const truth = (arg("truth") ?? "").split(",").filter(Boolean);
		for (const r of prepare(dir, truth)) console.log(`${r.key} ${r.purpose} ${r.request} ${r.answer}`);
	} else if (op === "collect") {
		const file = arg("done");
		if (!file) throw new Error("--done is required");
		const lines = readFileSync(file, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as { key: string; done: string; model: string; tokens?: number; tools?: number });
		const result = collect(dir, lines);
		console.log(`taken ${result.taken.length}, voided ${result.voided.length}`);
		for (const v of result.voided) console.log(`voided ${v.key}: ${v.why}`);
	} else throw new Error("usage: dispatch.ts prepare|collect --dir <run dir> ...");
}
