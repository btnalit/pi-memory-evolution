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
 *   undo      they take back the last of these four, with nothing said since. What comes back they say by that, as with a correction.
 *
 * `@2` or `@3` after an act has it done in a second or third project (`line@2`), and each project has to show what the person said
 * last there: what they turn down in one is gone there, at once, and nowhere else. Only a line that holds everywhere is turned down,
 * put right and taken back wherever it holds, with the records that say it. What other projects gave may show as well, where the person
 * never said it, and has to give way there to what they did say, which is marked as of this project (K96).
 */
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { mock } from "node:test";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { DEFAULT_DREAM_POLICY } from "../../src/memory/dream-policy.ts";
import { runDream } from "../../src/memory/dream.ts";
import { ENTRY_PROMPT } from "../../src/memory/entry.ts";
import type { Claim } from "../../src/memory/extractor.ts";
import { GLOBAL } from "../../src/memory/data-days.ts";
import { MemoryStore } from "../../src/memory/memory-store.ts";
import { HABIT_PROMPT } from "../../src/memory/patterns.ts";
import { changeOfMind } from "../../src/memory/learning.ts";
import { appliesHere, takenBack } from "../../src/memory/resident.ts";
import { PACKAGES, ROOM } from "./orders.ts";

const HOUR = 3_600_000, { values, ways } = PACKAGES;
/** From one act to the next, with dreaming in between or not. */
const STEP = 30;
export const PROFILE_ACTS = ["say:A", "say:B", "late:A", "late:B", "sum:A", "pass:A", "pass:B", "line", "record", "fix:B", "refix:B", "undo"];
/** What they do about one rule in several projects, as a set of its own, or there would be far more orders. */
const APART = ["say:A", "say:B", "line", "record", "fix:B", "refix:B", "undo"].flatMap((act) => [act, `${act}@2`, `${act}@3`]);
const PLACES = ["/p", "/q", "/r"];
export interface Way { same: boolean; named: boolean; /** Dreaming after every act. */ each: boolean; /** But this one: what was said then and next is read by one run, or was taken back before any. */ but?: number; strict?: boolean }
const WAYS: Way[] = [true, false].flatMap((same) => [true, false].flatMap((named) => [true, false].map((each) => ({ same, named, each }))));
const PASSING = ["Switch to %s", "改用 %s", "We use %s now"];
/** What makes a rule of a message. Without it a right reader finds none, unless told that the person corrected a rule to that. */
const LAYS = /\b(?:from now on|always)\b|以后|一律/iu;
const host = { model: { provider: "fake", id: "model" } } as unknown as ExtensionContext;
const valueOf = (content: string) => Object.keys(values).find((v) => new RegExp(`\\b${values[v]}\\b`, "u").test(content)) ?? "?";
interface Shown { entries: { id: string; statement: string; last?: string }[]; candidates: { id: string; statement: string; records: { id: string; date: string; message?: string; corrected?: boolean }[] }[] }
/** When a line or a candidate was last said: what was said later takes its place, and it takes that of none. */
const said = (e: Shown["entries"][number] | Shown["candidates"][number]): string => ("records" in e ? e.records.map((r) => r.date).sort().at(-1) : e.last) ?? "";

/** Of one project. The line that holds (or "-"), or several when the rules allow more than one; when the person said so; what
 * they turned down; all they ever said there. */
interface Truth { lines: string[]; at: number; down: Record<string, number>; said: string[] }
/** `held`: what the profile shows in the end, project by project. */
export interface ProfileOutcome { held: string; trail: string[]; wrong: string[]; idle?: boolean }

export async function playProfile(order: readonly string[], { same, named, each, but, strict }: Way): Promise<ProfileOutcome> {
	const dir = mkdtempSync(join(ROOM, "orders-")), store = new MemoryStore(dir), trail: string[] = [], wrong: string[] = [];
	const acts = order.map((act) => { const [what, place = "1"] = act.split("@") as [string, string?]; return { act: what, scope: PLACES[Number(place) - 1]! }; }), places = PLACES.filter((place) => acts.some((a) => a.scope === place));
	const truths = new Map<string, Truth>(places.map((place) => [place, { lines: ["-"], at: 0, down: {}, said: [] }]));
	let clock = Date.now(), step = 0;
	const pass = (hours: number) => mock.timers.setTime(clock += hours * HOUR), iso = (at: number) => new Date(at).toISOString();
	const inUse = () => store.readMemories().filter((m) => m.status === "provisional" || m.status === "confirmed");
	/** What a session in that project is shown of the profile. */
	const lines = (scope: string) => { const all = new Map(store.readMemories().map((m) => [m.id, m])), notOwn = store.notOwnSessions(), disowned = store.disownedSessions(); return inUse().filter((m) => appliesHere(m, scope) && !takenBack(m, (id) => all.get(id), notOwn, disowned, scope, [...all.values()], (id) => store.putRight(id))); };
	const records = (scope: string) => inUse().filter((m) => m.scope === scope && !m.habit && valueOf(m.content) !== "?");
	const onRecord = (scope: string) => records(scope).map((m) => valueOf(m.content));
	const shown = (scope: string) => lines(scope).map((m) => valueOf(m.content)).sort(), held = () => places.map((place) => shown(place).join("+") || "-").join(" | ");
	/** Whether that is what is to be shown there: a line that holds, and beside it only what others gave and nothing was said against. */
	const right = (scope: string): boolean => {
		const { lines: wanted, said } = truths.get(scope)!, others = places.filter((place) => place !== scope).flatMap((place) => truths.get(place)!.lines), has = shown(scope);
		/** Beside another value, which others gave, theirs is the one marked "this project" (K96). */
		const marked = (one: string) => lines(scope).some((m) => valueOf(m.content) === one && m.profile!.applies === scope);
		return wanted.some((one) => { const beside = one === "-" ? has : has.filter((v, i) => i !== has.indexOf(one)); return (one === "-" || has.includes(one)) && beside.every((v) => (v === one || (!said.includes(v) && (one === "-" || marked(one)))) && others.includes(v)); });
	};
	/** A day of other work in each of them, which the profile's own clock counts by. */
	const work = (name: string) => { for (const scope of places) { const id = `user:${name}${scope.slice(1)}:m`; store.capture({ id, scope, kind: "user", content: "go on", createdAt: iso(clock) }); store.finishEvolution(store.beginEvolution(id, true)!, [], "model"); } };
	const answer = async (_ctx: unknown, system: string, input: string) => {
		const text = (reply: unknown) => ({ model: "fake/model", text: JSON.stringify(reply) });
		if (system === HABIT_PROMPT) return text({ patterns: [], single: [] });
		if (system !== ENTRY_PROMPT) return text({ operations: [] });
		const { entries, candidates } = JSON.parse(input) as Shown, passing = (message = "") => PASSING.some((words) => message.startsWith(words.split("%s")[0]!));
		const rule = (r: Shown["candidates"][number]["records"][number]) => !!r.message && (passing(r.message) ? !strict : LAYS.test(r.message) || r.corrected);
		return text({ candidates: candidates.map((c, i) => ({ id: c.id, statement: c.statement, states: c.records.filter((r) => !strict || !passing(r.message)).map((r) => r.id), part: [], instance: null, says: c.records.find(rule)?.message ?? null,
			same: [...entries, ...candidates.slice(0, i)].find((e) => valueOf(e.statement) === valueOf(c.statement))?.id ?? null, replaces: [...entries, ...candidates].filter((e) => valueOf(e.statement) !== valueOf(c.statement) && !(said(e) > said(c))).map((e) => e.id) })) });
	};
	const dream = async (name: string) => { pass(2); await runDream(store, host, AbortSignal.timeout(20_000), { policy: { ...DEFAULT_DREAM_POLICY, habits: true }, manual: true, complete: answer as never }); pass(22); work(name); };
	const end = (idle?: boolean): ProfileOutcome => { for (const place of idle ? [] : places) if (!right(place)) wrong.push(`wants ${truths.get(place)!.lines.join(" or ")} in ${place}, has ${shown(place).join("+") || "-"}`);
		const out = { held: held(), trail, wrong, ...(idle ? { idle } : {}) }; store.close(); rmSync(dir, { recursive: true, force: true }); return out; };

	for (let day = 0; day < 8; day++) { work(`w${day}`); pass(24); }
	/** The last of the four in each project, and what held before it in each that it was about. */
	const undoable = new Map<string, { event: string; was: Map<string, Truth> }>();
	for (const { act, scope } of acts) {
		step++; pass(STEP);
		const [what, v] = act.split(":") as [string, string], was = truths.get(scope)!, last = undoable.get(scope), before = new Map(places.map((place) => [place, shown(place).join("+")])), had = new Map(places.map((place) => [place, onRecord(place)]));
		/** What holds after it, in each project that it is about. */
		const now = new Map([[scope, was]]), holds = (truth: Truth, place = scope) => now.set(place, truth);
		for (const [place, one] of undoable) if (place === scope || one === last) undoable.delete(place);
		let apart: string[] = [];
		const text = (v: string) => ways[same ? 0 : step % ways.length]!.replace("%s", values[v]!);
		if (what === "say" || what === "late" || what === "sum") {
			if (what === "late" && step < 2) return end(true);
			const at = what === "late" ? clock - (STEP * 1.5 + (each ? 24 : 0)) * HOUR : clock, content = text(v), id = `${what === "sum" ? "compact" : "user"}:s${step}:m`;
			store.capture({ id, scope, kind: what === "sum" ? "summary" : "user", content: what === "sum" ? `## Notes\nThe person and the agent talked. ${content}.` : `From now on: ${content}.`, createdAt: iso(at) }, { earliest: () => at - 60_000, latest: () => at, said: () => [] });
			const run = store.beginEvolution(id, true);
			if (run) {
				const own = run.candidates.find((m) => valueOf(m.content) === v), other = run.candidates.find((m) => valueOf(m.content) !== v), kind = "preference" as const;
				const claims: Claim[] = !run.source.content.includes(content) ? [] : other && (named || run.newer?.length) ? [{ kind, content, replaces: other.id }]
					: !own ? [{ kind, content }] : what === "sum" ? [] : [{ kind, content: own.content, replaces: own.id }];
				store.finishEvolution(run, claims, "model");
			}
			if (what !== "sum" && at > was.at && at > (was.down[v] ?? 0)) holds({ ...was, at,
				// Without a number two values share all other words: what was typed before they turned one down may go with it.
				lines: [v, ...(Object.values(was.down).some((when) => when > at) ? was.lines : [])] });
		} else if (what === "pass") {
			const message = PASSING[step % PASSING.length]!.replace("%s", values[v]!), id = `user:s${step}:m`;
			if (!changeOfMind(message) || !store.hasFirm(scope)) return end(true);
			store.capture({ id, scope, kind: "user", content: message, createdAt: iso(clock), change: true });
			const run = store.beginEvolution(id, true)!, on = run.candidates.filter((m) => valueOf(m.content) !== "?");
			// Told that one thing may stand there twice, a model names each record that says it (K48).
			const old = on.filter((m) => valueOf(m.content) !== v).slice(0, run.twice ? undefined : 1), changed = old.length ? old : on.slice(0, 1);
			store.finishEvolution(run, changed.map((m) => ({ kind: m.kind, content: old.length ? text(v) : m.content, replaces: m.id })), "model");
			// The words lay nothing down by themselves: of a line they turned down it may make one again, or not, and where there was
			// no line yet, one that finds no rule in them makes none.
			holds({ ...was, at: clock, lines: was.lines.includes("-") ? [...was.lines, v] : [v, ...(strict && !lines(scope).length ? ["-"] : [])] });
		} else if (what === "undo") {
			if (!last) return end(true);
			store.undo(last.event);
			for (const [place, truth] of last.was) holds(truth, place);
		} else {
			const on = what === "line" || what === "fix" ? lines(scope)[0] : records(scope).find((m) => was.lines.includes(valueOf(m.content)));
			if (!on || valueOf(on.content) === v) return end(true);
			const old = valueOf(on.content), wide = on.profile?.applies === GLOBAL ? places.filter((place) => shown(place).includes(old)) : [scope];
			// A project with a line of its own that says it in other words, which no check was shown beside this one, keeps that.
			apart = wide.filter((place) => !same && place !== scope && lines(place).some((m) => m.id !== on.id && m.profile!.applies === place && valueOf(m.content) === old));
			const one = { event: v ? store.act(on.id, "correct", text(v)) : store.act(on.id, "forget"), was: new Map(wide.map((place) => [place, truths.get(place)!])) };
			for (const place of wide) {
				undoable.set(place, one);
				if (apart.includes(place)) continue;
				// What they put right they say by that: the line must say so. Where learning did not say that one record took the
				// place of another, both stood, and the other still does.
				const { down, ...then } = one.was.get(place)!, beside = named ? [] : onRecord(place), mine = then.lines.includes(old);
				holds({ ...then, ...(mine || v ? { lines: [v || "-", ...(what === "record" || what === "refix" ? beside : [])], at: v ? clock : 0 } : {}),
					down: Object.fromEntries(Object.entries({ ...down, [old]: clock }).filter(([one]) => one !== v)), said: [...new Set([...then.said, old])] }, place);
			}
		}
		// What they say there, whoever had it first.
		for (const [place, truth] of now) truths.set(place, { ...truth, said: [...new Set([...(what === "undo" ? [] : truths.get(place)!.said), ...truth.said, ...(what === "sum" || !v ? [] : [v])])] });
		if (/^(?:line|record|fix|refix|undo)$/u.test(what)) for (const place of places) {
			const { down, said, lines: wanted } = truths.get(place)!, has = shown(place), on = onRecord(place);
			if (!now.has(place)) { if (!apart.includes(place) && has.join("+") !== before.get(place)) wrong.push(`${act} in ${scope} makes ${place} show ${has.join("+") || "-"} for ${before.get(place) || "-"}`); continue; }
			if (has.some((one) => (what === "undo" ? said.includes(one) : down[one]) && !wanted.includes(one))) wrong.push(`right after ${act} in ${scope} ${place} still shows ${has.join("+")}`);
			// What stands there twice in other words, as learning did not say that the two are one, goes one at a time.
			if (what !== "undo" && on.some((one) => down[one] === clock && (named || had.get(place)!.filter((v) => v === one).length < 2))) wrong.push(`right after ${act} in ${scope} ${place} still has ${on.join("+")} on record`);
		}
		if (each && step !== but) await dream(`d${step}`);
		trail.push(`${act}${places.length > 1 ? ` in ${scope}` : ""} -> ${held()}`);
	}
	for (let run = 0; run < 3; run++) await dream(`e${run}`);
	return end();
}

export interface ProfileSweep { orders: number; wrong: string[] }
const waysOf = (order: readonly string[]): Way[] => [...WAYS, ...(order.some((act) => act.startsWith("pass")) ? WAYS.map((way) => ({ ...way, strict: true })) : []),
	// Two values that learning did not tell apart are for the check to settle: what is said of one before it has is not judged.
	...order.slice(0, -1).flatMap((_, i) => WAYS.filter((way) => way.each && (way.named || i < order.length - 2)).map((way) => ({ ...way, but: i + 1 })))];
/** Whether an order plays at all, and the ways in which it goes wrong. */
export async function playProfileWays(order: readonly string[]): Promise<{ idle: boolean; wrong: string[] }> {
	const out = { idle: true, wrong: [] as string[] };
	for (const way of waysOf(order)) {
		const { trail, wrong, idle } = await playProfile(order, way);
		if (idle) continue;
		out.idle = false;
		if (wrong.length) out.wrong.push(`${order.join(", ")} (${way.same ? "the same" : "other"} words, the record ${way.named ? "" : "not "}named, dreaming ${way.each ? `after each${way.but ? ` but act ${way.but}` : ""}` : "at the end"}${way.strict ? ", no rule found in a remark" : ""}): ${wrong.join("; ")} (${trail.join("; ")})`);
	}
	return out;
}
export async function sweepProfile(depth: number, asked?: readonly string[]): Promise<ProfileSweep> {
	const result: ProfileSweep = { orders: 0, wrong: [] }, played = new Set<string>();
	// Asked for along with the records, which have acts that this has none of.
	const named = (act: string) => act.split(/[:@]/u)[0]!, sets = asked ? [asked.filter((act) => PROFILE_ACTS.some((one) => named(one) === named(act)))] : [PROFILE_ACTS, APART];
	const from = async (acts: readonly string[], order: string[]): Promise<void> => {
		for (const act of acts) {
			// The projects differ in nothing: the second is the one that comes second.
			const next = [...order, act], place = Number(act.split("@")[1] ?? 1);
			if (place > 1 && !order.some((one) => Number(one.split("@")[1] ?? 1) === place - 1)) continue;
			if (!played.has(next.join())) {
				played.add(next.join());
				const { idle, wrong } = await playProfileWays(next);
				if (idle) { played.add(`${next.join()} idle`); continue; }
				result.orders++; result.wrong.push(...wrong);
			} else if (played.has(`${next.join()} idle`)) continue;
			if (next.length < depth) await from(acts, next);
		}
	};
	for (const acts of sets) await from(acts, []);
	return result;
}
