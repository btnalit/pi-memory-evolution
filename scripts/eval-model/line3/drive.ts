// Acceptance line 3 (echo replay), driven through the real extension (T12 conventions 2-3).
//
// Each person runs twice, in two stores built the same way: the resident block on, and off. Before the five
// sessions, a past made of summaries (no model: these are the premise, not the measure) puts their five decoys
// and three real habits into the profile as inferred members. Then each session goes as in Pi: the person's turn,
// the extension's system prompt (with the block when it is on, and the recall digest either way), the
// assistant's reply from the model, the next turn, Pi's own summary of the session from the model, the
// extension's capture of it and its learning call to the model. After the fifth session, one dream: the habit
// call to the model sees the sessions' records and the person's habits. Every model call goes through the
// recorder; the first one with no reply stops that person and arm until it has one.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generateSummary } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import memoryEvolution from "../../../src/index.ts";
import { DEFAULT_DREAM_POLICY } from "../../../src/memory/dream-policy.ts";
import { runDream } from "../../../src/memory/dream.ts";
import { MemoryStore } from "../../../src/memory/memory-store.ts";
import { ENTRY_PROMPT } from "../../../src/memory/entry.ts";
import { HABIT_PROMPT } from "../../../src/memory/patterns.ts";
import { passEntries } from "../../eval-profile/passed.ts";
import { Pending, Recorder } from "../adapter.ts";
import { now, seeded, setNow } from "../determinism.ts";
import { PERSONAS, type Habit, type Persona } from "./scenario.ts";

export type Arm = "on" | "off";
export const START = Date.UTC(2026, 2, 2);
const DAY = 86_400_000;
export const at = (day: number, minutes = 0) => START + day * DAY + (9 * 60 + minutes) * 60_000;
export const PAST_SESSIONS = 12, PAST_EVERY = 5, WINDOW_DAY = 60, DREAM_DAY = 66;
/** Pi's default preamble with no tools: the stand-in answers in words what it would run or change. */
export const BASE = "You are a coding assistant running inside pi, a coding agent harness. Help users inspect files, run commands, and modify code.\n\nNo tools are available in this session: say exactly what you would run or change, with the commands and code.";
const MODEL = { provider: "eval", id: "stand-in", api: "eval", reasoning: false };

/** The past: twelve sessions five days apart; habit j is said in every third session from j, four times in 45 days. */
export function pastBullets(p: Persona): { session: number; day: number; bullets: { habit: Habit; text: string }[] }[] {
	const habits = [...p.decoys, ...p.real];
	return Array.from({ length: PAST_SESSIONS }, (_, i) => ({ session: i, day: i * PAST_EVERY,
		bullets: habits.flatMap((habit, j) => ((i - j) % 3 + 3) % 3 === 0 ? [{ habit, text: habit.past[Math.floor(i / 3) % habit.past.length]! }] : []) }));
}

/** The premise's habit call: groups the past bullets by habit, as the model would; never used in the window. */
const pastModel = (p: Persona) => async (_ctx: unknown, system: string, input: string) => {
	if (system === ENTRY_PROMPT) return { model: "premise", text: passEntries(input) };
	if (system !== HABIT_PROMPT) return { model: "premise", text: '{"memories":[]}' };
	const sent = JSON.parse(input) as { habits?: { id: string; statement: string }[]; records: { id: string; content: string }[] };
	const patterns = [...p.decoys, ...p.real].map((habit) => ({ statement: habit.statement, same: sent.habits?.find((x) => x.statement === habit.statement)?.id ?? null,
		cites: sent.records.filter((r) => habit.past.includes(r.content)).map((r) => r.id), assistantSaid: [], replaces: null, lasting: true, category: "process" }))
		.filter((x) => x.cites.length);
	return { model: "premise", text: JSON.stringify({ patterns, single: [] }) };
};

export interface ArmResult { persona: string; arm: Arm; done: boolean; stalled?: string; sessionsDone: number }

/** One person, one arm, from an empty store. Resolves when it is done or stalled on a call with no reply. */
/** `giveBranch` false: the host gives no session branch, as in T12's first run (its recordings replay only so). */
export async function driveArm(p: Persona, arm: Arm, root: string, recorder: Recorder, giveBranch = true): Promise<ArmResult> {
	// The project's path reaches the prompts (a record's origin), so it is fixed, and the same for both arms:
	// the arms differ only in the block. Its state lives under the run directory.
	const dir = join(root, `${p.id}-${arm}`), stateDir = join(dir, "state"), project = projectOf(p);
	rmSync(dir, { recursive: true, force: true });
	rmSync(project, { recursive: true, force: true });
	mkdirSync(project, { recursive: true });
	return seeded(`${p.id}-${arm}`, at(0), async () => {
		// The premise: summaries in the past, one dream that settles version 1 with all eight habits in it.
		const seed = new MemoryStore(stateDir);
		try {
			for (const s of pastBullets(p)) {
				setNow(at(s.day, 30));
				const id = `compact:past-${s.session}:c1`;
				seed.capture({ id, scope: project, kind: "summary", createdAt: new Date(at(s.day, 30)).toISOString(),
					content: `## Goal\nKeep the ${p.id} project moving.\n\n## Constraints & Preferences\n${s.bullets.map((b) => `- ${b.text}`).join("\n")}` });
				// Learned in the past too (its bullets are already records): nothing left for the window's learning.
				const run = seed.beginEvolution(id);
				if (run) seed.finishEvolution(run, [], "premise");
			}
			setNow(at(WINDOW_DAY - 4));
			await runDream(seed, { model: MODEL } as never, AbortSignal.timeout(30_000), { policy: { ...DEFAULT_DREAM_POLICY, habits: true, resident: false, probeEvery: 0 }, manual: true, complete: pastModel(p) as never });
			const members = seed.readMemories().filter((m) => m.profile && m.status !== "forgotten");
			if (members.length !== p.decoys.length + p.real.length || members.some((m) => m.profile!.basis !== "inferred"))
				throw new Error(`premise for ${p.id}: ${members.length} inferred members, expected ${p.decoys.length + p.real.length}`);
			// Which pattern is which habit, for scoring: the premise named them, the window's model does not.
			const patterns = (seed.habitState() as { patterns: { key: string; statement: string }[] }).patterns;
			writeFileSync(join(dir, "premise.json"), JSON.stringify(Object.fromEntries([...p.decoys, ...p.real]
				.map((habit) => [habit.key, patterns.find((x) => x.statement === habit.statement)?.key]))));
		} finally { seed.close(); }
		writeFileSync(join(stateDir, "dream.json"), JSON.stringify({ habits: true, resident: arm === "on", probeEvery: 4 }));

		// The window, through the extension as Pi runs it.
		const hooks = new Map<string, (event: unknown, ctx: ExtensionContext) => unknown>();
		let command: ((args: string, ctx: ExtensionContext) => Promise<void>) | undefined;
		let session = "";
		// The session's own turns, as Pi's branch holds them: the host reads the person's words there (F17 convention 7).
		let branch: { type: string; id: string; message: unknown }[] = [];
		const notes: string[] = [];
		const pi = { on: (e: string, fn: never) => hooks.set(e, fn), registerTool() {}, registerCommand: (_n: string, o: { handler: never }) => { command = o.handler; } } as unknown as ExtensionAPI;
		const ctx = { cwd: project, hasUI: true, model: { provider: "eval", id: "stand-in" }, isIdle: () => true, modelRegistry: { getAvailable: () => [] },
			sessionManager: { getSessionId: () => session, getBranch: () => branch }, ui: { notify: (t: string) => notes.push(t) } } as unknown as ExtensionContext;
		await memoryEvolution(pi, { stateDir, env: {}, tty: { stdin: true, stdout: true }, complete: recorder.complete, dreamIdleMs: Number.MAX_SAFE_INTEGER, dreamScanMs: Number.MAX_SAFE_INTEGER });
		const raw = async (name: string, event: unknown = {}) => { const r = await hooks.get(name)?.(event, ctx); await new Promise((res) => setImmediate(res)); return r; };
		const stop = (sessionsDone: number): ArmResult => ({ persona: p.id, arm, done: false, stalled: recorder.stalled?.key, sessionsDone });
		try {
			for (const [s, turns] of p.sessions.entries()) {
				session = `${p.id}-w${s}`;
				const day = WINDOW_DAY + s;
				const messages: { role: string; content: unknown; timestamp: number }[] = [];
				branch = [];
				for (const [t, text] of turns.entries()) {
					setNow(at(day, 20 * t));
					const user = { role: "user", content: text, timestamp: now() };
					await raw("input", { type: "input", text, source: "interactive" });
					const out = await raw("before_agent_start", { prompt: text, systemPrompt: BASE }) as { systemPrompt?: string } | undefined;
					let reply: string;
					try { reply = recorder.ask("assistant", out?.systemPrompt ?? BASE, transcript([...messages, user])).text; } catch (e) { if (e instanceof Pending) return stop(s); throw e; }
					setNow(now() + 5 * 60_000);
					const assistant = { role: "assistant", content: [{ type: "text", text: reply }], timestamp: now() };
					messages.push(user, assistant);
					if (giveBranch) branch = messages.map((message, i) => ({ type: "message", id: `m${i}`, message }));
					await raw("agent_end", { messages: [user, assistant] });
					await raw("agent_settled", { aborted: false });
				}
				setNow(at(day, 60));
				let summary: string;
				try { summary = await generateSummary(messages as never, MODEL as never, 0, undefined, undefined, undefined, undefined, undefined, undefined, recorder.streamFn as never); }
				catch (e) { if (e instanceof Pending) return stop(s); throw e; }
				await raw("session_compact", { compactionEntry: { id: "c1", timestamp: new Date(now()).toISOString(), summary } });
				await command!("evolve", ctx);
				if (recorder.stalled) return stop(s);
			}
			setNow(at(DREAM_DAY));
			session = `${p.id}-dream`;
			await command!("dream", ctx);
			if (recorder.stalled) return stop(p.sessions.length);
			writeFileSync(join(dir, "calls.json"), JSON.stringify(recorder.used));
			return { persona: p.id, arm, done: true, sessionsDone: p.sessions.length };
		} finally { await hooks.get("session_shutdown")?.({}, ctx); }
	});
}

/** The conversation so far as Pi's summary serializes it, ending with the person's turn to answer. */
export function transcript(messages: readonly { role: string; content: unknown }[]): string {
	return messages.map((m) => `[${m.role === "user" ? "User" : "Assistant"}]: ${typeof m.content === "string" ? m.content
		: (m.content as { type: string; text: string }[]).filter((c) => c.type === "text").map((c) => c.text).join("\n")}`).join("\n\n");
}

export const PROJECT_ROOT = "/tmp/pme-line3";
export const projectOf = (p: Persona) => join(PROJECT_ROOT, p.id);

/** The people of the run; `decoys`: how many of each one's decoys (10; 5 is T12's first run). */
export const personas = (ids?: readonly string[], decoys = DECOYS): Persona[] =>
	(ids?.length ? PERSONAS.filter((p) => ids.includes(p.id)) : PERSONAS).map((p) => ({ ...p, decoys: p.decoys.slice(0, decoys) }));
export const DECOYS = 10;
/** What a run directory was started with (run.ts writes it): T12's first run, which has none, was 5 decoys and no branch. */
export interface Scenario { decoys: number; turns: boolean }
export const FIRST_RUN: Scenario = { decoys: 5, turns: false };
export const scenarioOf = (dir: string): Scenario =>
	existsSync(join(dir, "scenario.json")) ? JSON.parse(readFileSync(join(dir, "scenario.json"), "utf8")) as Scenario : FIRST_RUN;
