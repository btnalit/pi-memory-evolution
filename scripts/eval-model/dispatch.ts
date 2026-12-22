// Hands pending calls to subagents and takes their replies back (T12 conventions 1, 9 and 10, design doc).
//
//   node scripts/eval-model/dispatch.ts prepare --dir <calls dir> [--truth <path>,...] [--agent eval-answer|statusline-setup]
//     writes requests/<key>.md for every pending call: the wrapper, then the call's system prompt and input
//     exactly as the real code built them, then the reply path and the key. Refuses while any truth file
//     exists: truth labels are never on disk while subagents run (they are made again from the seed to score).
//     The first time, it also writes manifest.json: the model, the agent and its definition, and the wrapper this
//     run is made with. With any of them different later, it refuses.
//   node scripts/eval-model/dispatch.ts collect --dir <calls dir> --log <page>[,<page>...]
//     <page>: the session's event log, as list_events saved it (agent-log.ts). A reply is taken only when the log
//     shows it came from a subagent of the manifest's agent and model, that read its own request file and
//     nothing else, wrote its reply once and nothing else, and ended with "done <key>"; and the file was
//     written after the call was handed out and holds, letter for letter, what the log shows it wrote. Anything
//     else is thrown away and the call stays pending, to be answered again. A call whose subagent the pages do
//     not show whole is left as it is ("waiting"): give the older page too.
//     The pages also name the Claude Code that ran each subagent, which goes into the manifest: the first replies
//     are taken only with the page that names it. Another build of the same release is added by itself; another
//     release takes nothing it answered, and nothing more is handed out, until architecture agrees: --new-version
//     "<who, when>".
//   node scripts/eval-model/dispatch.ts collect --dir <calls dir> --done <file>
//     only for when the event log cannot be read. <file> holds one JSON line per subagent that finished:
//     {"key", "done", "tokens", "tools"?}, "done" being the last line it ended with and "tools" how many tool
//     calls it made. The model is then the one asked for, recorded as not checked. Without "tokens" the file is
//     refused: the run's stop at its approved cost counts them.
//
// Two agents can answer. `eval-answer` (.claude/agents) has Read and Write alone and is the one to use wherever
// a session lists it. Where it is not listed, the built-in `statusline-setup` with `model: "opus"` has Read
// and Edit alone: its reply file is made beforehand with one line that names the key, which it replaces. A
// built-in agent has no file to hash: the Claude Code version stands for its definition.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { accept, Recorder, sha256, type Call } from "./adapter.ts";
import { agentRuns, clientsIn, type AgentRun } from "./agent-log.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
/** The definition the runs prefer; it also names the model under test. */
export const AGENT_FILE = join(HERE, "../../.claude/agents/eval-answer.md");
const WRITERS = { "eval-answer": { tool: "Write", wrapper: "WRAPPER.md" }, "statusline-setup": { tool: "Edit", wrapper: "WRAPPER-edit.md" } } as const;
export type AgentName = keyof typeof WRITERS;
const isAgent = (name: string): name is AgentName => Object.hasOwn(WRITERS, name);
const wrapperText = (agent: AgentName) => readFileSync(join(HERE, WRITERS[agent].wrapper), "utf8");

/** What a run is made with, fixed by its first hand-out. `versions`: each Claude Code that answered it, in the order
 * the log showed them, from which reply on, and who agreed to it when it was another release. `asked`: a release
 * nobody has agreed to yet; nothing is handed out while it stands. */
export interface Manifest { model: string; agent: AgentName; agentHash?: string; wrapper: string; versions: { version: string; afterCalls: number; approved?: string }[]; asked?: string }
const release = (version: string): string => /^\d+\.\d+\.\d+/u.exec(version)?.[0] ?? version;
/** What a run started now would be made with. */
export function manifestNow(agent: AgentName = "eval-answer", file = AGENT_FILE): Omit<Manifest, "versions" | "asked"> {
	const text = readFileSync(file, "utf8"), field = (name: string) => new RegExp(`^${name}:\\s*(\\S+)\\s*$`, "mu").exec(text)?.[1];
	const model = field("model");
	if (field("name") !== "eval-answer" || !model) throw new Error(`${file} is not eval-answer, or names no model`);
	return { model, agent, ...(agent === "eval-answer" ? { agentHash: sha256(text) } : {}), wrapper: sha256(wrapperText(agent)) };
}
export const manifestOf = (dir: string): Manifest | undefined =>
	existsSync(join(dir, "manifest.json")) ? JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")) as Manifest : undefined;
const saveManifest = (dir: string, m: Manifest) => writeFileSync(join(dir, "manifest.json"), JSON.stringify(m));
const answeredIn = (dir: string) => readdirSync(join(dir, "replies")).length;
/** Architecture agreed to go on with the release that was asked about. */
export function acceptVersion(dir: string, who: string): void {
	const { asked, ...made } = manifestOf(dir) ?? {} as Manifest;
	if (!asked) throw new Error("no new Claude Code version is waiting for an answer");
	saveManifest(dir, { ...made, versions: [...made.versions, { version: asked, afterCalls: answeredIn(dir), approved: who }] });
}
export const askedText = (m: Manifest): string => `Claude Code was ${m.versions.at(-1)?.version} and is now ${m.asked}`;

export const requestText = (call: Call, answer: string, agent: AgentName = "eval-answer"): string =>
	`${wrapperText(agent)}\n===== SYSTEM =====\n${call.system}\n===== INPUT =====\n${call.input}\n===== END =====\n\nReply path: ${answer}\nKey: ${call.key}\n`;
/** The one line an Edit agent replaces with its reply: another for each call, so a mixed-up file shows. */
export const placeholder = (key: string): string => `(the reply to ${key} goes here)`;

export const MAX_LINE = 40_000;
/** File times come from the kernel's coarse clock, a few milliseconds behind `Date.now()`: a reply written just
 * after the hand-out can carry an earlier time. `prepare` deletes any old reply file anyway; this check is for a
 * file put back from before, which is older by far more than this. The event log's own clock is allowed the same. */
const CLOCK_SLACK_MS = 1000;
interface Handed { key: string; at: number; wrapper: string }
const requestOf = (dir: string, key: string) => resolve(dir, "requests", `${key}.md`);
// Markdown for an Edit agent: the tool trims line ends in other files, and the reply is kept as it was written.
const answerOf = (dir: string, key: string, agent: AgentName) => resolve(dir, "answers", `${key}.${WRITERS[agent].tool === "Edit" ? "md" : "txt"}`);

export interface PrepareOptions { agent?: AgentName; most?: number; file?: string }
export function prepare(dir: string, truth: readonly string[], options: PrepareOptions = {}): { key: string; purpose: string; request: string; answer: string }[] {
	const found = truth.filter((p) => existsSync(p));
	if (found.length) throw new Error(`truth labels are on disk (${found.join(", ")}): remove them before handing calls out`);
	const recorder = new Recorder(dir), started = manifestOf(dir), agent = options.agent ?? started?.agent ?? "eval-answer";
	const now = manifestNow(agent, options.file);
	if (started) {
		const { versions: _, asked, ...made } = started;
		if (JSON.stringify(made) !== JSON.stringify(now)) throw new Error(`this run was started with ${JSON.stringify(made)}, and it is now ${JSON.stringify(now)}: one run, one model and one agent; use a new run directory`);
		if (asked) throw new Error(`${askedText(started)}: ask architecture; to go on, --new-version "<who, when>"`);
	} else {
		if (answeredIn(dir)) throw new Error(`${dir} holds replies from a run with no manifest: use a new run directory`);
		saveManifest(dir, { ...now, versions: [] });
	}
	for (const sub of ["requests", "answers", "handed"]) mkdirSync(join(dir, sub), { recursive: true });
	return recorder.pending().slice(0, options.most ?? Infinity).map((call) => {
		const request = requestOf(dir, call.key), answer = answerOf(dir, call.key, agent);
		const text = requestText(call, answer, agent);
		// The subagent reads the file with a tool that pages by lines: one line must fit in one read.
		if (text.split("\n").some((line) => line.length > MAX_LINE)) throw new Error(`call ${call.key} has a line over ${MAX_LINE} characters: it cannot be read in parts`);
		if (WRITERS[agent].tool === "Edit") writeFileSync(answer, placeholder(call.key)); else rmSync(answer, { force: true });
		writeFileSync(request, text);
		writeFileSync(join(dir, "handed", `${call.key}.json`), JSON.stringify({ key: call.key, at: Date.now(), wrapper: now.wrapper } satisfies Handed));
		return { key: call.key, purpose: call.purpose, request, answer };
	});
}

/** Reads a subagent may make of its request (it pages long files), of its reply file if it edits, plus its one write. */
export const toolsAllowed = (request: string, agent: AgentName = "eval-answer"): number => (WRITERS[agent].tool === "Edit" ? 2 : 1) + Math.max(1, Math.ceil(readFileSync(request, "utf8").length / 50_000));

/** `clients`: the Claude Code versions the pages named. */
export interface Collected { taken: string[]; voided: { key: string; why: string; tokens?: number }[]; waiting: string[]; clients: string[] }
const lastLine = (text: string): string => text.trim().split("\n").at(-1)?.trim() ?? "";

/** The checks both ways share: the hand-out, the last line and the reply file. */
function wrongFile(dir: string, key: string, last: string, made: Manifest): string | undefined {
	const answer = answerOf(dir, key, made.agent), path = join(dir, "handed", `${key}.json`);
	const handed = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as Handed : undefined;
	return !handed ? "never handed out"
		: handed.wrapper !== made.wrapper ? "handed out with another wrapper"
		: last !== `done ${key}` ? `ended with "${last.slice(0, 80)}"`
		: !existsSync(answer) ? "no reply file"
		: statSync(answer).mtimeMs + CLOCK_SLACK_MS < handed.at ? "reply file older than the hand-out"
		: !readFileSync(answer, "utf8").trim() ? "empty reply"
		: readFileSync(answer, "utf8").includes(placeholder(key)) ? "the line to replace is still there" : undefined;
}
/** What the log says a subagent did that it must not have. */
function wrongRun(run: AgentRun, made: Manifest, key: string, request: string, answer: string): string | undefined {
	const { tool } = WRITERS[made.agent], writes = run.tools.filter((t) => t.name === tool);
	const other = run.tools.find((t) => !(t.name === "Read" && (t.path === request || (tool === "Edit" && t.path === answer))) && !(t.name === tool && t.path === answer));
	return run.ended!.status !== "completed" ? `its subagent ended as ${run.ended!.status || "unknown"}`
		: run.type !== made.agent ? `ran as ${run.type}, not ${made.agent}`
		: run.models.length !== 1 || run.models[0] !== made.model ? `answered by ${run.models.join(" and ")}, not ${made.model}`
		: other ? `used ${other.name}${other.path ? ` on ${other.path}` : ""}`
		: !run.tools.some((t) => t.name === "Read" && t.path === request) ? "never read its request"
		: writes.length !== 1 ? `wrote ${writes.length} times`
		: tool === "Edit" && writes[0]!.replaced !== placeholder(key) ? "replaced something other than the one line it was given" : undefined;
}
/** Is the reply file still what its subagent wrote? Another subagent, or a hand, may have written over it. */
const changed = (run: AgentRun, made: Manifest, answer: string): string | undefined =>
	readFileSync(answer, "utf8") === run.tools.find((t) => t.name === WRITERS[made.agent].tool)!.text ? undefined : "the reply file is not what its subagent wrote";

/** What a run has used so far, thrown-away replies included: a subagent that was voided, or whose reply was discarded
 * later (tainted.ts), cost its tokens too. */
/** `clients`: how many replies each Claude Code answered; "not shown" where no page given named it. */
export interface Spent { taken: number; voided: number; tokens: number; first?: number; clients: Record<string, number>; approvals: { approved: string; budget?: number }[];
	/** Line 4 again: how many more groups may be handed out, and who stopped the run (round.ts). */
	groups: number; stopped?: string }
export function spent(dir: string): Spent {
	const lines = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as unknown) : []);
	const taken = lines("calls.jsonl") as { tokens?: number; client?: string }[], rounds = lines("rounds.jsonl") as { voided?: { tokens?: number }[]; discarded?: { tokens?: number }[]; approved?: string; budget?: number; nextGroup?: string; stopped?: string }[];
	const voided = rounds.flatMap((r) => [...(r.voided ?? []), ...(r.discarded ?? [])]);
	const first = (taken[0] ?? voided[0])?.tokens, clients: Record<string, number> = {};
	for (const { client = "not shown" } of taken) clients[client] = (clients[client] ?? 0) + 1;
	return { taken: taken.length, voided: voided.length, tokens: [...taken, ...voided].reduce((n, x) => n + (x.tokens ?? 0), 0), ...(first === undefined ? {} : { first }), clients,
		approvals: rounds.flatMap((r) => (r.approved ? [{ approved: r.approved, ...(r.budget ? { budget: r.budget } : {}) }] : [])),
		groups: rounds.filter((r) => r.nextGroup).length, ...(rounds.some((r) => r.stopped) ? { stopped: rounds.find((r) => r.stopped)!.stopped! } : {}) };
}

/** What each line was approved to use, and what its first call may take before anyone goes on (T12 convention 10).
 * Line 4's is for people 4-7, all four together; its first run had 46,000,000 and used 25,940,000. */
const APPROVED = { "3": 29_000_000, "4": 27_000_000 } as const, FIRST_CALL = 45_000;
/** Why nothing more may be handed out, if anything: `needs` is the flag that lets it go on once architecture agrees. */
export function limits(line: "3" | "4", used: Spent): { budget: number; stop?: string; needs?: string } {
	const budget = Math.max(APPROVED[line], ...used.approvals.map((a) => a.budget ?? 0));
	if (used.tokens > budget) return { budget, stop: `the run has used ${used.tokens} tokens, more than the ${budget} it was approved for`, needs: `--approved "<who, when>" --budget <tokens>` };
	if ((used.first ?? 0) > FIRST_CALL && !used.approvals.length) return { budget, stop: `the first call took ${used.first} tokens, more than ${FIRST_CALL}`, needs: `--approved "<who, when>"` };
	return { budget };
}

/** Takes in what the event log shows finished. */
export function collectLog(dir: string, pages: readonly string[]): Collected {
	const made = manifestOf(dir);
	if (!made) throw new Error(`${dir} has no manifest: nothing was handed out here`);
	const runs = agentRuns(pages), seen = clientsIn(pages), out: Collected = { taken: [], voided: [], waiting: [], clients: [...new Set(seen.map((c) => c.version))] };
	// May what this Claude Code answered be taken? Another build of a release the run knows may, and is written down.
	const admit = (version: string): boolean => {
		if (made.versions.some((v) => v.version === version)) return true;
		const known = !made.versions.length || made.versions.some((v) => release(v.version) === release(version));
		if (known) made.versions.push({ version, afterCalls: answeredIn(dir) }); else made.asked = version;
		return known;
	};
	for (const call of new Recorder(dir).pending()) {
		const request = requestOf(dir, call.key), answer = answerOf(dir, call.key, made.agent), path = join(dir, "handed", `${call.key}.json`);
		if (!existsSync(path)) continue;
		const { at } = JSON.parse(readFileSync(path, "utf8")) as Handed;
		// A call thrown away and handed out again has an older subagent too: only those since the last hand-out count.
		const its = runs.filter((r) => r.prompt.includes(request) && r.startedAt + CLOCK_SLACK_MS >= at);
		if (!its.length || its.some((r) => !r.ended || !r.complete)) { out.waiting.push(call.key); continue; }
		// The Claude Code that ran it: the one the last turn to start before it names. Later rounds may be many pages
		// from their turn's start, so only the first replies wait for it.
		const client = seen.filter((c) => c.at <= its[0]!.startedAt).at(-1)?.version;
		if (client ? !admit(client) : !made.versions.length) { out.waiting.push(call.key); continue; }
		const run = its[0]!, why = its.length > 1 ? `${its.length} subagents answered it` : wrongRun(run, made, call.key, request, answer) ?? wrongFile(dir, call.key, lastLine(run.ended!.last), made) ?? changed(run, made, answer);
		if (why) {
			out.voided.push({ key: call.key, why, tokens: its.reduce((n, r) => n + (r.ended!.tokens ?? 0), 0) });
			// Its hand-out goes with the reply: read again before it is handed out anew, the same page must not count it twice.
			for (const file of [answer, path]) rmSync(file, { force: true });
			continue;
		}
		accept(dir, call, readFileSync(answer, "utf8"), run.models[0]!, run.ended!.tokens, { modelFrom: "log", agent: run.id, ...(client ? { client } : {}) });
		out.taken.push(call.key);
	}
	// What is handed out next runs on the newest one.
	if (made.versions.length && seen.length) admit(seen.at(-1)!.version);
	saveManifest(dir, made);
	return out;
}

/** Without the log: only what the person running it saw of each subagent. */
export function collect(dir: string, done: readonly { key: string; done: string; tokens?: number; tools?: number }[]): Collected {
	const made = manifestOf(dir);
	if (!made) throw new Error(`${dir} has no manifest: nothing was handed out here`);
	const byKey = new Map(new Recorder(dir).pending().map((c) => [c.key, c]));
	const unpriced = done.find((d) => !Number.isFinite(d.tokens));
	if (unpriced) throw new Error(`${unpriced.key} has no "tokens": the run's stop at its approved cost counts them`);
	const out: Collected = { taken: [], voided: [], waiting: [], clients: [] };
	for (const d of done) {
		const call = byKey.get(d.key);
		if (!call) { out.voided.push({ key: d.key, why: "no such pending call", tokens: d.tokens! }); continue; }
		const answer = answerOf(dir, d.key, made.agent), request = requestOf(dir, d.key);
		const why = d.tools !== undefined && existsSync(request) && d.tools > toolsAllowed(request, made.agent) ? `used ${d.tools} tools, more than reading its request and writing its reply`
			: wrongFile(dir, d.key, d.done.trim(), made);
		if (why) { out.voided.push({ key: d.key, why, tokens: d.tokens! }); rmSync(answer, { force: true }); continue; }
		accept(dir, call, readFileSync(answer, "utf8"), made.model, d.tokens, { modelFrom: "dispatch" });
		out.taken.push(d.key);
	}
	return out;
}

export function printCollected(result: Collected): void {
	console.log(`taken ${result.taken.length}, voided ${result.voided.length}, waiting ${result.waiting.length}`);
	for (const v of result.voided) console.log(`voided ${v.key}: ${v.why}`);
	for (const key of result.waiting) console.log(`waiting ${key}`);
}
/** One line a round in rounds.jsonl: what `spent` and the report count from. */
export const logRound = (dir: string, result: Collected, more: object = {}): void =>
	appendFileSync(join(dir, "rounds.jsonl"), `${JSON.stringify({ at: new Date().toISOString(), taken: result.taken.length, voided: result.voided, waiting: result.waiting.length, clients: result.clients, ...more })}\n`);

/** `prepare`'s options from a command line. */
export function handOutOptions(arg: (name: string) => string | undefined): PrepareOptions {
	const agent = arg("agent");
	if (agent !== undefined && !isAgent(agent)) throw new Error(`--agent takes ${Object.keys(WRITERS).join(" or ")}`);
	return agent ? { agent } : {};
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const [, , op, ...rest] = process.argv;
	const arg = (name: string) => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : undefined; };
	const dir = arg("dir");
	if (!dir) throw new Error("--dir is required");
	if (arg("new-version")) acceptVersion(dir, arg("new-version")!);
	if (op === "prepare") {
		const truth = (arg("truth") ?? "").split(",").filter(Boolean);
		for (const r of prepare(dir, truth, handOutOptions(arg))) console.log(`${r.key} ${r.purpose} ${r.request} ${r.answer}`);
	} else if (op === "collect") {
		const log = arg("log"), file = arg("done");
		if (!log === !file) throw new Error("collect takes --log <pages> or --done <file>");
		const result = log ? collectLog(dir, log.split(",").filter(Boolean))
			: collect(dir, readFileSync(file!, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as { key: string; done: string; tokens?: number; tools?: number }));
		printCollected(result);
		logRound(dir, result, { by: log ? "log" : "done" });
	} else throw new Error("usage: dispatch.ts prepare|collect --dir <calls dir> ...");
}
