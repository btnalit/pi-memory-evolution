// Hands pending calls to subagents and takes their replies back (T12 conventions 1 and 9, design doc).
//
//   node scripts/eval-model/dispatch.ts prepare --dir <calls dir> [--truth <path>,...]
//     writes requests/<key>.md for every pending call: WRAPPER.md, then the call's system prompt and input
//     exactly as the real code built them, then the reply path and the key. Refuses while any truth file
//     exists: truth labels are never on disk while subagents run (they are made again from the seed to score).
//     The first time, it also writes manifest.json: the model, the agent definition and the wrapper this run
//     is made with. They never change within a run: with any of them different, it refuses.
//   node scripts/eval-model/dispatch.ts collect --dir <calls dir> --log <page>[,<page>...]
//     <page>: the session's event log, as list_events saved it (agent-log.ts). A reply is taken only when the log
//     shows it came from a subagent of the manifest's definition and model, that read its own request file and
//     nothing else, wrote its reply file once and nothing else, and ended with "done <key>"; and the file
//     exists, is not empty, and was written after the call was handed out. Anything else is thrown away and the
//     call stays pending, to be answered again. A call whose subagent the pages do not show whole is left as it
//     is ("waiting"): give the older page too.
//   node scripts/eval-model/dispatch.ts collect --dir <calls dir> --done <file>
//     only for when the event log cannot be read. <file> holds one JSON line per subagent that finished:
//     {"key", "done", "tokens"?, "tools"?}, "done" being the last line it ended with and "tools" how many tool
//     calls it made. The model is then the one the definition asks for, recorded as not checked.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { accept, Recorder, sha256, type Call } from "./adapter.ts";
import { agentRuns, type AgentRun } from "./agent-log.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const WRAPPER = readFileSync(join(HERE, "WRAPPER.md"), "utf8");
export const WRAPPER_HASH = sha256(WRAPPER);
/** The one definition the runs use: Read and Write only, and the model under test. */
export const AGENT_FILE = join(HERE, "../../.claude/agents/eval-answer.md");

/** What a run is made with, fixed by its first hand-out. */
export interface Manifest { model: string; agent: string; agentHash: string; wrapper: string }
export function manifestNow(file = AGENT_FILE): Manifest {
	const text = readFileSync(file, "utf8"), field = (name: string) => new RegExp(`^${name}:\\s*(\\S+)\\s*$`, "mu").exec(text)?.[1];
	const agent = field("name"), model = field("model");
	if (!agent || !model) throw new Error(`${file} names no agent or no model`);
	return { model, agent, agentHash: sha256(text), wrapper: WRAPPER_HASH };
}
export const manifestOf = (dir: string): Manifest | undefined =>
	existsSync(join(dir, "manifest.json")) ? JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Manifest : undefined;

export const requestText = (call: Call, answer: string): string =>
	`${WRAPPER}\n===== SYSTEM =====\n${call.system}\n===== INPUT =====\n${call.input}\n===== END =====\n\nReply path: ${answer}\nKey: ${call.key}\n`;

export const MAX_LINE = 40_000;
/** File times come from the kernel's coarse clock, a few milliseconds behind `Date.now()`: a reply written just
 * after the hand-out can carry an earlier time. `prepare` deletes any old reply file anyway; this check is for a
 * file put back from before, which is older by far more than this. The event log's own clock is allowed the same. */
const CLOCK_SLACK_MS = 1000;
interface Handed { key: string; at: number; wrapper: string }
const requestOf = (dir: string, key: string) => resolve(dir, "requests", `${key}.md`);
const answerOf = (dir: string, key: string) => resolve(dir, "answers", `${key}.txt`);

export function prepare(dir: string, truth: readonly string[], file = AGENT_FILE, most = Infinity): { key: string; purpose: string; request: string; answer: string }[] {
	const found = truth.filter((p) => existsSync(p));
	if (found.length) throw new Error(`truth labels are on disk (${found.join(", ")}): remove them before handing calls out`);
	const recorder = new Recorder(dir), now = manifestNow(file), started = manifestOf(dir);
	if (started && JSON.stringify(started) !== JSON.stringify(now)) throw new Error(`this run was started with ${JSON.stringify(started)}, and it is now ${JSON.stringify(now)}: one run, one model and one definition; use a new run directory`);
	if (!started) {
		if (readdirSync(join(dir, "replies")).length) throw new Error(`${dir} holds replies from a run with no manifest: use a new run directory`);
		writeFileSync(join(dir, "manifest.json"), JSON.stringify(now));
	}
	for (const sub of ["requests", "answers", "handed"]) mkdirSync(join(dir, sub), { recursive: true });
	return recorder.pending().slice(0, most).map((call) => {
		const request = requestOf(dir, call.key), answer = answerOf(dir, call.key);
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

export interface Collected { taken: string[]; voided: { key: string; why: string; tokens?: number }[]; waiting: string[] }
const lastLine = (text: string): string => text.trim().split("\n").at(-1)?.trim() ?? "";

/** The checks both ways share: the hand-out, the last line and the reply file. */
function wrongFile(dir: string, key: string, last: string): string | undefined {
	const answer = answerOf(dir, key), path = join(dir, "handed", `${key}.json`);
	const handed = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as Handed : undefined;
	return !handed ? "never handed out"
		: handed.wrapper !== WRAPPER_HASH ? "handed out with another wrapper"
		: last !== `done ${key}` ? `ended with "${last.slice(0, 80)}"`
		: !existsSync(answer) ? "no reply file"
		: statSync(answer).mtimeMs + CLOCK_SLACK_MS < handed.at ? "reply file older than the hand-out"
		: !readFileSync(answer, "utf8").trim() ? "empty reply" : undefined;
}
/** What the log says a subagent did that it must not have. */
function wrongRun(run: AgentRun, made: Manifest, request: string, answer: string): string | undefined {
	const other = run.tools.find((t) => !(t.name === "Read" && t.path === request) && !(t.name === "Write" && t.path === answer));
	const writes = run.tools.filter((t) => t.name === "Write").length;
	return run.ended!.status !== "completed" ? `its subagent ended as ${run.ended!.status || "unknown"}`
		: run.type !== made.agent ? `ran as ${run.type}, not ${made.agent}`
		: run.models.length !== 1 || run.models[0] !== made.model ? `answered by ${run.models.join(" and ")}, not ${made.model}`
		: other ? `used ${other.name}${other.path ? ` on ${other.path}` : ""}`
		: !run.tools.some((t) => t.name === "Read") ? "never read its request"
		: writes !== 1 ? `wrote ${writes} times` : undefined;
}

/** Takes in what the event log shows finished. */
export function collectLog(dir: string, pages: readonly string[]): Collected {
	const made = manifestOf(dir);
	if (!made) throw new Error(`${dir} has no manifest: nothing was handed out here`);
	const runs = agentRuns(pages), out: Collected = { taken: [], voided: [], waiting: [] };
	for (const call of new Recorder(dir).pending()) {
		const request = requestOf(dir, call.key), answer = answerOf(dir, call.key), path = join(dir, "handed", `${call.key}.json`);
		if (!existsSync(path)) continue;
		const { at } = JSON.parse(readFileSync(path, "utf8")) as Handed;
		// A call thrown away and handed out again has an older subagent too: only those since the last hand-out count.
		const its = runs.filter((r) => r.prompt.includes(request) && r.startedAt + CLOCK_SLACK_MS >= at);
		if (!its.length || its.some((r) => !r.ended || !r.complete)) { out.waiting.push(call.key); continue; }
		const run = its[0]!, why = its.length > 1 ? `${its.length} subagents answered it` : wrongRun(run, made, request, answer) ?? wrongFile(dir, call.key, lastLine(run.ended!.last));
		if (why) { out.voided.push({ key: call.key, why, tokens: its.reduce((n, r) => n + (r.ended!.tokens ?? 0), 0) }); rmSync(answer, { force: true }); continue; }
		accept(dir, call, readFileSync(answer, "utf8"), run.models[0]!, run.ended!.tokens, { modelFrom: "log", agent: run.id });
		out.taken.push(call.key);
	}
	return out;
}

/** Without the log: only what the person running it saw of each subagent. */
export function collect(dir: string, done: readonly { key: string; done: string; tokens?: number; tools?: number }[]): Collected {
	const made = manifestOf(dir);
	if (!made) throw new Error(`${dir} has no manifest: nothing was handed out here`);
	const byKey = new Map(new Recorder(dir).pending().map((c) => [c.key, c]));
	const out: Collected = { taken: [], voided: [], waiting: [] };
	for (const d of done) {
		const call = byKey.get(d.key);
		if (!call) { out.voided.push({ key: d.key, why: "no such pending call" }); continue; }
		const answer = answerOf(dir, d.key), request = requestOf(dir, d.key);
		const why = d.tools !== undefined && existsSync(request) && d.tools > toolsAllowed(request) ? `used ${d.tools} tools, more than reading its request and writing its reply`
			: wrongFile(dir, d.key, d.done.trim());
		if (why) { out.voided.push({ key: d.key, why }); rmSync(answer, { force: true }); continue; }
		accept(dir, call, readFileSync(answer, "utf8"), made.model, d.tokens, { modelFrom: "dispatch" });
		out.taken.push(d.key);
	}
	return out;
}

export function printCollected(result: Collected): void {
	console.log(`taken ${result.taken.length}, voided ${result.voided.length}, waiting ${result.waiting.length}`);
	for (const v of result.voided) console.log(`voided ${v.key}: ${v.why}`);
	for (const key of result.waiting) console.log(`waiting ${key}: its subagent is not whole in the pages given`);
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
		const log = arg("log"), file = arg("done");
		if (!log === !file) throw new Error("collect takes --log <pages> or --done <file>");
		printCollected(log ? collectLog(dir, log.split(",").filter(Boolean))
			: collect(dir, readFileSync(file!, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as { key: string; done: string; tokens?: number; tools?: number })));
	} else throw new Error("usage: dispatch.ts prepare|collect --dir <calls dir> ...");
}
