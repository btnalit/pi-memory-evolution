/**
 * The same for the profile (F46): every order of acts about one rule, and the line that must stand for it in the end.
 *
 * A line the person stated comes of what they typed, so the same holds: what they said last, the same words or others alike,
 * and what they turned down only when they say it again. Each order is played in both wordings, with learning naming the
 * record a claim takes the place of or not, and with dreaming after every act or only once they are all done. The entry check
 * is answered as one that reads rightly would, and once more as one that finds no rule in what was said in passing, though it
 * tells that it takes the line's place (`strict`; K59).
 *
 * The acts, with X one of the values A, B:
 *   say:X     the person types X.
 *   late:X    they typed X before the act before this one; it is learned from only now.
 *   sum:X     a new conversation whose summary has X, which the person did not say there.
 *   pass:X    they change it to X in passing, where a record of theirs stands ("switch to X").
 *   line      they forget the line.        fix:X    they correct it to X.
 *   record    they forget the record.      refix:X  they correct that to X.
 *   undo      they take back the last of these four, with nothing said since.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { mock } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_DREAM_POLICY } from "../../src/memory/dream-policy.ts";
import { runDream } from "../../src/memory/dream.ts";
import { ENTRY_PROMPT } from "../../src/memory/entry.ts";
import type { Claim } from "../../src/memory/extractor.ts";
import { MemoryStore } from "../../src/memory/memory-store.ts";
import { HABIT_PROMPT } from "../../src/memory/patterns.ts";
import { changeOfMind } from "../../src/memory/learning.ts";
import { PACKAGES, ROOM } from "./orders.ts";

const HOUR = 3_600_000, { values, ways } = PACKAGES;
/** From one act to the next, with dreaming in between or not. */
const STEP = 30;
export const PROFILE_ACTS = ["say:A", "say:B", "late:A", "late:B", "sum:A", "pass:A", "pass:B", "line", "record", "fix:B", "refix:B", "undo"];
export interface Way { same: boolean; named: boolean; /** Dreaming after every act. */ each: boolean; strict?: boolean }
const WAYS: Way[] = [true, false].flatMap((same) => [true, false].flatMap((named) => [true, false].map((each) => ({ same, named, each }))));
const PASSING = ["Switch to %s", "改用 %s", "We use %s now"];
const host = { model: { provider: "fake", id: "model" } } as unknown as ExtensionContext;
const valueOf = (content: string) => Object.keys(values).find((v) => new RegExp(`\\b${values[v]}\\b`, "u").test(content)) ?? "?";
interface Shown { entries: { id: string; statement: string }[]; candidates: { id: string; statement: string; records: { id: string; message?: string }[] }[] }

/** The line that holds (or "-"), or several when the rules allow more than one; when the person said so; what they turned down. */
interface Truth { lines: string[]; at: number; down: Record<string, number> }
export interface ProfileOutcome { held: string; wanted: string[]; trail: string[]; idle?: boolean }

export async function playProfile(order: readonly string[], { same, named, each, strict }: Way): Promise<ProfileOutcome> {
	const dir = mkdtempSync(join(ROOM, "orders-")), store = new MemoryStore(dir), trail: string[] = [];
	let clock = Date.now(), truth: Truth = { lines: ["-"], at: 0, down: {} }, step = 0;
	const pass = (hours: number) => mock.timers.setTime(clock += hours * HOUR), iso = (at: number) => new Date(at).toISOString();
	const inUse = () => store.readMemories().filter((m) => m.status === "provisional" || m.status === "confirmed");
	const lines = () => inUse().filter((m) => m.profile), records = () => inUse().filter((m) => !m.habit && valueOf(m.content) !== "?");
	const held = () => lines().map((m) => valueOf(m.content)).sort().join("+") || "-";
	/** A day of other work, which the profile's own clock counts by. */
	const work = (name: string) => { const id = `user:${name}:m`; store.capture({ id, scope: "/p", kind: "user", content: "go on", createdAt: iso(clock) }); store.finishEvolution(store.beginEvolution(id, true)!, [], "model"); };
	const answer = async (_ctx: unknown, system: string, input: string) => {
		const text = (reply: unknown) => ({ model: "fake/model", text: JSON.stringify(reply) });
		if (system === HABIT_PROMPT) return text({ patterns: [], single: [] });
		if (system !== ENTRY_PROMPT) return text({ operations: [] });
		const { entries, candidates } = JSON.parse(input) as Shown, passing = (message?: string) => !!strict && !!message && PASSING.some((words) => message.startsWith(words.split("%s")[0]!));
		return text({ candidates: candidates.map((c, i) => ({ id: c.id, statement: c.statement, states: c.records.filter((r) => !passing(r.message)).map((r) => r.id), part: [], instance: null, says: c.records.find((r) => r.message && !passing(r.message))?.message ?? null,
			same: [...entries, ...candidates.slice(0, i)].find((e) => valueOf(e.statement) === valueOf(c.statement))?.id ?? null, replaces: [...entries, ...candidates].filter((e) => valueOf(e.statement) !== valueOf(c.statement)).map((e) => e.id) })) });
	};
	const dream = async (name: string) => { pass(2); await runDream(store, host, AbortSignal.timeout(20_000), { policy: { ...DEFAULT_DREAM_POLICY, habits: true }, manual: true, complete: answer as never }); pass(22); work(name); };
	const end = (idle?: boolean): ProfileOutcome => { const out = { held: held(), wanted: truth.lines, trail, ...(idle ? { idle } : {}) }; store.close(); rmSync(dir, { recursive: true, force: true }); return out; };

	for (let day = 0; day < 8; day++) { work(`w${day}`); pass(24); }
	let last: { event: string; truth: Truth } | undefined;
	for (const act of order) {
		step++; pass(STEP);
		const [what, v] = act.split(":") as [string, string], was = truth, text = (v: string) => ways[same ? 0 : step % ways.length]!.replace("%s", values[v]!);
		if (what === "say" || what === "late" || what === "sum") {
			if (what === "late" && step < 2) return end(true);
			last = undefined;
			const at = what === "late" ? clock - (STEP * 1.5 + (each ? 24 : 0)) * HOUR : clock, content = text(v), id = `${what === "sum" ? "compact" : "user"}:s${step}:m`;
			store.capture({ id, scope: "/p", kind: what === "sum" ? "summary" : "user", content: what === "sum" ? `## Notes\nThe person and the agent talked. ${content}.` : `From now on: ${content}.`, createdAt: iso(at) }, { earliest: () => at - 60_000, latest: () => at, said: () => [] });
			const run = store.beginEvolution(id, true);
			if (run) {
				const own = run.candidates.find((m) => valueOf(m.content) === v), other = run.candidates.find((m) => valueOf(m.content) !== v), kind = "preference" as const;
				const claims: Claim[] = !run.source.content.includes(content) ? [] : other && (named || run.newer?.length) ? [{ kind, content, replaces: other.id }]
					: !own ? [{ kind, content }] : what === "sum" ? [] : [{ kind, content: own.content, replaces: own.id }];
				store.finishEvolution(run, claims, "model");
			}
			if (what !== "sum" && at > was.at && at > (was.down[v] ?? 0)) truth = { ...was, at,
				// Without a number two values share all other words: what was typed before they turned one down may go with it.
				lines: [v, ...(Object.values(was.down).some((when) => when > at) ? was.lines : [])] };
		} else if (what === "pass") {
			const message = PASSING[step % PASSING.length]!.replace("%s", values[v]!), id = `user:s${step}:m`;
			if (!changeOfMind(message) || !store.hasFirm("/p")) return end(true);
			last = undefined;
			store.capture({ id, scope: "/p", kind: "user", content: message, createdAt: iso(clock), change: true });
			const run = store.beginEvolution(id, true)!, on = run.candidates.filter((m) => valueOf(m.content) !== "?");
			// Told that one thing may stand there twice, a model names each record that says it (K48).
			const old = on.filter((m) => valueOf(m.content) !== v).slice(0, run.twice ? undefined : 1), changed = old.length ? old : on.slice(0, 1);
			store.finishEvolution(run, changed.map((m) => ({ kind: m.kind, content: old.length ? text(v) : m.content, replaces: m.id })), "model");
			// The words lay nothing down by themselves: of a line they turned down it may make one again, or not, and where there was
			// no line yet, one that finds no rule in them makes none.
			truth = { ...was, at: clock, lines: was.lines.includes("-") ? [...was.lines, v] : [v, ...(strict && !lines().length ? ["-"] : [])] };
		} else if (what === "undo") {
			if (!last) return end(true);
			store.undo(last.event);
			truth = last.truth; last = undefined;
		} else {
			const on = what === "line" || what === "fix" ? lines()[0] : records().find((m) => was.lines.includes(valueOf(m.content)));
			if (!on || valueOf(on.content) === v) return end(true);
			last = { event: v ? store.act(on.id, "correct", text(v)) : store.act(on.id, "forget"), truth: was };
			// A correction is no line until a later conversation has it. And where learning did not say that one record took the
			// place of another, both stood, and the other still does.
			const beside = named ? [] : records().map((m) => valueOf(m.content));
			truth = { lines: ["-", ...(v ? [v] : []), ...(what === "record" || what === "refix" ? beside : [])], at: v ? clock : 0, down: { ...was.down, [valueOf(on.content)]: clock } };
			if (v) delete truth.down[v];
		}
		if (each) await dream(`d${step}`);
		trail.push(`${act} -> ${held()}`);
	}
	for (let run = 0; run < 3; run++) await dream(`e${run}`);
	return end();
}

export interface ProfileSweep { orders: number; wrong: string[] }
export async function sweepProfile(depth: number, asked: readonly string[] = PROFILE_ACTS): Promise<ProfileSweep> {
	const result: ProfileSweep = { orders: 0, wrong: [] };
	// Asked for along with the records, which have acts that this has none of.
	const named = (act: string) => act.split(":")[0]!, acts = asked.filter((act) => PROFILE_ACTS.some((one) => named(one) === named(act)));
	const from = async (order: string[]): Promise<void> => {
		for (const act of acts) {
			const next = [...order, act];
			let idle = true;
			for (const way of next.some((one) => one.startsWith("pass")) ? [...WAYS, ...WAYS.map((way) => ({ ...way, strict: true }))] : WAYS) {
				const { held, wanted, trail, idle: none } = await playProfile(next, way);
				if (none) continue;
				idle = false;
				if (!wanted.includes(held)) result.wrong.push(`${next.join(", ")} (${way.same ? "the same" : "other"} words, the record ${way.named ? "" : "not "}named, dreaming ${way.each ? "after each" : "at the end"}${way.strict ? ", no rule found in a remark" : ""}): wants ${wanted.join(" or ")}, has ${held} (${trail.join("; ")})`);
			}
			if (idle) continue;
			result.orders++;
			if (next.length < depth) await from(next);
		}
	};
	await from([]);
	return result;
}
