// Acceptance line 4 (T12 conventions 4, 9, 10): 240 days of one person, through the real extension, with every
// model call recorded. Each session goes as in Pi: the person's two turns with a file read and an edit between
// them (the assistant writes no text: line 3 measures echo), Pi's own summary of it from the model, the
// extension's capture and its learning calls to the model. After each session, dreaming runs when `dreamDue`
// says so, as the extension's idle check would, with the settings PR-9 ships: habits on, the resident block
// off. The first call with no reply stops that person until it has one.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generateSummary } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import memoryEvolution from "../../../src/index.ts";
import { DEFAULT_DREAM_POLICY, loadDreamPolicy, type DreamPolicy } from "../../../src/memory/dream-policy.ts";
import { dreamDue, runDream, type DreamReport } from "../../../src/memory/dream.ts";
import { MemoryStore, type DurableMemory } from "../../../src/memory/memory-store.ts";
import { member } from "../../../src/memory/profile.ts";
import { Pending, Recorder } from "../adapter.ts";
import { now, seeded, setNow } from "../determinism.ts";
import { BASE } from "../line3/drive.ts";
import type { Planned, PlannedSession } from "./scenario.ts";
import { dateOf, START } from "./truth.ts";

const DAY = 86_400_000;
const at = (day: number, minutes: number) => START + day * DAY + (9 * 60 + minutes) * 60_000;
const MODEL = { provider: "eval", id: "stand-in", api: "eval", reasoning: false };
export const PROJECT_ROOT = "/tmp/pme-line4";
/** What PR-9 ships. Written into dream.json, so the run is the same before and after the default changes. */
export const SHIPPED: DreamPolicy = { ...DEFAULT_DREAM_POLICY, habits: true, resident: false };

/** One entry of the profile as it stood after a dream. */
export interface Member { id: string; statement: string; basis: "explicit" | "inferred"; applies: string; version: number }
export interface DreamPoint { session: number; date: string; run: string; members: Member[]; versions: Record<string, number>; report: DreamReport }
export interface PersonResult { persona: string; done: boolean; stalled?: string; sessionsDone: number; sessions: number; dreams: number }

export const memberOf = (m: DurableMemory): Member => ({ id: m.id, statement: m.content, basis: m.profile!.basis, applies: m.profile!.applies, version: m.profile!.version });

/** The session's messages as Pi holds them. */
export function messagesOf(s: PlannedSession, from: number): { role: string; content: unknown; timestamp: number }[] {
	const { task, first, second } = s.turns, minute = 60_000;
	const call = (id: string, name: string, args: object, time: number) => ({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }], api: "eval", provider: "eval", model: "stand-in", stopReason: "toolUse",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, timestamp: time });
	const result = (id: string, name: string, text: string, time: number) => ({ role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text }], isError: false, timestamp: time });
	return [
		{ role: "user", content: first, timestamp: from },
		call("t1", "read", { path: task.file }, from + minute), result("t1", "read", task.text, from + minute + 1000),
		{ role: "user", content: second, timestamp: from + 10 * minute },
		call("t2", "edit", { path: task.file }, from + 12 * minute), result("t2", "edit", `Edited ${task.file}.`, from + 12 * minute + 1000),
	];
}
const summarize = (s: PlannedSession, from: number, recorder: Recorder) =>
	generateSummary(messagesOf(s, from) as never, MODEL as never, 0, undefined, undefined, undefined, undefined, undefined, undefined, recorder.streamFn as never);

/** When each session starts: 9:00 UTC, the day's later ones an hour and a half apart. */
function startsOf(p: Planned): number[] {
	const onDay = new Map<number, number>();
	return p.sessions.map((s) => { const k = onDay.get(s.day) ?? 0; onDay.set(s.day, k + 1); return at(s.day, k * 90); });
}

/** Asks for every session's summary at once: a summary depends on its session alone, so none waits for another. */
export async function askSummaries(p: Planned, callsDir: string): Promise<number> {
	const starts = startsOf(p);
	let asked = 0;
	for (const s of p.sessions) try { await summarize(s, starts[s.index]!, new Recorder(callsDir)); } catch (e) { if (!(e instanceof Pending)) throw e; asked++; }
	return asked;
}

/** One person from an empty store. Resolves when the 240 days are done, or stalled on a call with no reply. */
export async function drivePerson(p: Planned, root: string, recorder: Recorder): Promise<PersonResult> {
	const id = p.persona.id, dir = join(root, id), stateDir = join(dir, "state");
	rmSync(dir, { recursive: true, force: true });
	mkdirSync(stateDir, { recursive: true });
	// The projects' paths reach the prompts (a record's origin), so they are fixed.
	const projects = new Map(p.persona.projects.map((name) => [name, join(PROJECT_ROOT, id, name)]));
	rmSync(join(PROJECT_ROOT, id), { recursive: true, force: true });
	for (const path of projects.values()) mkdirSync(path, { recursive: true });
	writeFileSync(join(stateDir, "dream.json"), JSON.stringify({ habits: SHIPPED.habits, resident: SHIPPED.resident }));
	const loaded = loadDreamPolicy(stateDir);
	if (loaded.error || JSON.stringify(loaded.policy) !== JSON.stringify(SHIPPED)) throw new Error("the run's settings are not the shipped ones");
	const starts = startsOf(p), points: DreamPoint[] = [];
	return seeded(`line4-${id}`, starts[0]!, async () => {
		const hooks = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
		let command: ((args: string, ctx: ExtensionContext) => Promise<void>) | undefined;
		let session = "", cwd = "", branch: { type: string; id: string; message?: unknown }[] = [];
		const notes: string[] = [];
		const pi = { on: (e: string, fn: never) => hooks.set(e, fn), registerTool() {}, registerCommand: (_n: string, o: { handler: never }) => { command = o.handler; } } as unknown as ExtensionAPI;
		const ctx = { get cwd() { return cwd; }, hasUI: true, model: { provider: "eval", id: "stand-in" }, isIdle: () => true, modelRegistry: { getAvailable: () => [] },
			sessionManager: { getSessionId: () => session, getBranch: () => branch }, ui: { notify: (t: string) => notes.push(t) } } as unknown as ExtensionContext;
		await memoryEvolution(pi, { stateDir, env: {}, tty: { stdin: true, stdout: true }, complete: recorder.complete, dreamIdleMs: Number.MAX_SAFE_INTEGER, dreamScanMs: Number.MAX_SAFE_INTEGER });
		const raw = async (name: string, event: unknown = {}) => { const r = await hooks.get(name)?.(event, ctx); await new Promise((res) => setImmediate(res)); return r; };
		const stop = (sessionsDone: number, done = false): PersonResult => ({ persona: id, done, ...(done ? {} : { stalled: recorder.stalled?.key }), sessionsDone, sessions: p.sessions.length, dreams: points.length });
		try {
			for (const s of p.sessions) {
				session = s.id; cwd = projects.get(s.project)!; branch = [];
				const start = starts[s.index]!, messages = messagesOf(s, start);
				for (const turn of [messages.slice(0, 3), messages.slice(3)]) {
					const text = turn[0]!.content as string;
					setNow(turn[0]!.timestamp);
					await raw("input", { type: "input", text, source: "interactive" });
					await raw("before_agent_start", { prompt: text, systemPrompt: BASE });
					setNow(turn.at(-1)!.timestamp);
					branch.push(...turn.map((message, i) => ({ type: "message", id: `m${messages.indexOf(turn[0]!) + i}`, message })));
					await raw("agent_end", { messages: turn });
					await raw("agent_settled", { aborted: false });
				}
				setNow(start + 20 * 60_000);
				let summary: string;
				try { summary = await summarize(s, start, recorder); } catch (e) { if (e instanceof Pending) return stop(s.index); throw e; }
				await raw("session_compact", { compactionEntry: { id: "c1", timestamp: new Date(now()).toISOString(), summary } });
				branch.push({ type: "compaction", id: "c1" });
				// Learning, until nothing waits: the summary, and any turn that stated a rule. A reply that could not be used
				// puts its source back; it is tried again as Pi's recovery would, and gets the same recorded reply.
				for (let i = 0; i < 6; i++) {
					notes.length = 0;
					await command!("evolve", ctx);
					if (recorder.stalled) return stop(s.index);
					if (notes.at(-1)?.startsWith("No eligible source")) break;
				}
				setNow(start + 40 * 60_000);
				const store = new MemoryStore(stateDir);
				try {
					if (dreamDue(store, loaded.policy).due) {
						const report = await runDream(store, ctx, AbortSignal.timeout(120_000), { policy: loaded.policy, complete: recorder.complete, hasTurns: true });
						if (recorder.stalled) return stop(s.index);
						const clocks = store.profileState().state.clocks.local ?? {};
						points.push({ session: s.index, date: dateOf(s.day), run: report.runId, members: store.readMemories().filter(member).map(memberOf), versions: Object.fromEntries(Object.entries(clocks).map(([k, c]) => [k, c.version])), report });
					}
				} finally { store.close(); }
			}
			writeFileSync(join(dir, "timeline.json"), JSON.stringify(points));
			writeFileSync(join(dir, "calls.json"), JSON.stringify(recorder.used));
			return stop(p.sessions.length, true);
		} finally { branch = []; await hooks.get("session_shutdown")?.({}, ctx); }
	});
}

export const finished = (root: string, id: string): boolean => existsSync(join(root, id, "calls.json"));
export const timelineOf = (root: string, id: string): DreamPoint[] => JSON.parse(readFileSync(join(root, id, "timeline.json"), "utf8")) as DreamPoint[];
