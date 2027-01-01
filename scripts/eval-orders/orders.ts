/**
 * Every order of acts about one matter, up to a number of steps, and where memory must end (F46).
 *
 * What holds is what the person said last, in the same words or in others; what they forgot, corrected or undid comes back
 * only when they say it again. That has to come out the same whatever was done in between and whenever a message was learned
 * from, and hand-picked cases kept missing some order of it. So every order is played on a store of its own, twice: once with
 * a value always in the SAME words, once in OTHER words every time. No model is asked: one that reads every message rightly
 * answers, so what is checked here is what the host makes of right answers.
 *
 * The acts, with X one of the values A, B, C:
 *   say:X    the person types X.
 *   late:X   they typed X before the act before this one; it is learned from only now.
 *   talk:X   a new conversation in which the person says X in passing; only its summary is learned from.
 *   sum:X    a new conversation whose summary has X, which the person did not say there.
 *   old:X    a summary made now of a conversation that began before all this and is still going on.
 *   again:X  the same, and the person says X in it in passing, now.
 *   past:X   a summary made now of a conversation that was over before all this.
 *   side:X   a summary made now of a conversation that was over before the act before this one, and began after the one before that.
 *   tool:X   a tool is seen to make a project state X.
 *   fix:X    the person corrects what stands to X.
 *   forget, wrong, clear (forget everything), undo (the last change), close (dreaming retires it with nothing in its place)
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import type { Claim } from "../../src/memory/extractor.ts";
import { MemoryStore, type Source } from "../../src/memory/memory-store.ts";

const HOUR = 3_600_000, SCOPE = "/p";
/** In memory where the system has room for files there: a disk makes it four times as long. */
export const ROOM = existsSync("/dev/shm") ? "/dev/shm" : tmpdir();

export interface Matter { values: Record<string, string>; ways: string[] }
export const PACKAGES: Matter = { values: { A: "npm", B: "pnpm", C: "yarn" }, ways: [
	"Install packages with %s in the Atlas repository", "The Atlas repository gets its packages with %s", "Packages of the Atlas repository come through %s",
	"For the Atlas repository use %s to install packages", "Atlas repository packages: %s does the install", "Use %s whenever packages are installed in the Atlas repository",
	"In the Atlas repository packages are to be installed by %s", "Packages for the Atlas repository are installed using %s", "%s is the installer of packages in the Atlas repository"] };
const MATTERS = {
	preference: PACKAGES, decision: PACKAGES,
	fact: { values: { A: "7443", B: "7444", C: "7445" }, ways: [
		"The staging database listens on port %s", "Port %s is where the staging database listens", "The port of the staging database is %s", "Staging database port: %s",
		"The staging database can be reached on port %s", "Connect to the staging database on port %s", "On port %s the staging database accepts connections"] },
	project_state: { values: { A: "main", B: "release", C: "hotfix" }, ways: [
		"The staging server of the shop runs on branch %s", "Branch %s is deployed on the staging server of the shop", "On the staging server of the shop the branch is %s",
		"The shop's staging server has branch %s", "Staging server of the shop: branch %s", "The branch on the staging server of the shop is %s"] },
} satisfies Record<string, Matter>;
export type Kind = keyof typeof MATTERS;
export const ACTS = ["say:A", "say:B", "late:A", "late:B", "talk:A", "sum:A", "sum:B", "old:A", "old:B", "again:A", "past:A", "past:B", "side:A", "side:B", "forget", "fix:A", "fix:B", "wrong", "clear", "undo", "close"];
/** What is checked of each kind: a tool only ever updates a project state. */
export const actsOf = (kind: Kind): string[] => (kind === "project_state" ? [...ACTS, "tool:A", "tool:B"] : ACTS);

/** What memory must hold at a moment, by the rules. */
interface Truth {
	/** The value that holds, or "-"; what it took the place of; whether the person said it or a tool saw it, not only a summary; and when. */
	value: string; replaced: string[]; firm: boolean; at: number;
	/** When a summary last had the value again. It may have said so or only touched on it: nothing tells the two apart. */
	touched: number;
	/** What the person turned down, and when. */
	down: Map<string, number>;
	/** When they forgot everything, and what was known by then. */
	cleared: number; known: string[];
	/** What went with nothing left in its place, though the person did not turn it down, and when: dreaming put it away, or they
	 * turned down what had replaced it. */
	closed: Map<string, number>;
	/** What they turned down and then said again only in passing. Without a number a later summary that has it in other words is
	 * not told from one that has another value. */
	passing: Set<string>;
}
export interface Outcome {
	/** The values in use at the end, and those the rules allow there. Played only up to the first step that ends wrong. */
	held: string; wanted: string[];
	/** What each step left in use. */
	trail: string[];
	/** An act had nothing to act on: this is no order of its own. */
	idle?: boolean;
	error?: string;
}
export const right = (o: Outcome): boolean => !o.error && o.wanted.includes(o.held);

export interface Options { kind: Kind; same: boolean; /** Whether the answers name the record a claim takes the place of. */ named?: boolean }

/** Plays one order on a new store. The clock only ever goes forward, from one play to the next. */
export function play(order: readonly string[], { kind, same, named = true }: Options): Outcome {
	const { values, ways }: Matter = MATTERS[kind], dir = mkdtempSync(join(ROOM, "orders-")), start = Date.now(), trail: string[] = [];
	const store = new MemoryStore(dir);
	let clock = start, step = 0;
	const tick = () => mock.timers.setTime(clock += HOUR), iso = (at: number) => new Date(at).toISOString();
	const text = (v: string) => ways[same ? 0 : step % ways.length]!.replace("%s", values[v]!);
	const valueOf = (content: string) => Object.keys(values).find((v) => new RegExp(`\\b${values[v]}\\b`, "u").test(content))!;
	const inUse = () => store.readMemories().filter((m) => m.status === "provisional" || m.status === "confirmed");
	const held = () => [...new Set(inUse().map((m) => valueOf(m.content)))].sort().join("+") || "-";

	/** Files a source and learns from it as a model that reads it rightly would: from what it was sent, so not a line left out. */
	const learn = (v: string, source: Pick<Source, "id" | "kind" | "createdAt"> & { targets?: string[] }, options?: Parameters<MemoryStore["capture"]>[1]): string | undefined => {
		const content = text(v);
		store.capture({ ...source, scope: SCOPE, content: source.kind === "summary" ? `## Notes\nThe person and the agent talked. ${content}.` : `${content}.` }, options);
		const run = store.beginEvolution(source.id, true);
		if (!run) return undefined;
		const same = run.candidates.find((m) => valueOf(m.content) === v), other = run.candidates.find((m) => valueOf(m.content) !== v);
		const claims: Claim[] = !run.source.content.includes(content) ? []
			: other && (named || run.newer?.length || source.kind === "progress") ? [{ kind, content, replaces: other.id }]
			// Said again by the person, it is given back as it is (F45); a summary's unchanged fact is not.
			: same ? (source.kind === "user" ? [{ kind, content: same.content, replaces: same.id }] : []) : [{ kind, content }];
		return store.finishEvolution(run, claims, "model");
	};

	let truth: Truth = { value: "-", replaced: [], firm: false, at: 0, touched: 0, down: new Map(), cleared: 0, known: [], closed: new Map(), passing: new Set() }, wanted = ["-"];
	/** What held before each change that can be undone, and the value it taught. */
	const before = new Map<string, { truth: Truth; taught?: string }>();
	let last: string | undefined;
	const end = (o: Partial<Outcome>): Outcome => { const out = { held: held(), wanted, trail, ...o }; store.close(); rmSync(dir, { recursive: true, force: true }); return out; };
	try {
		for (const act of order) {
			step++; tick();
			const [what, v] = act.split(":") as [string, string], was = truth, standing = inUse().sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
			/** Both what the rules give and what held before are right: nothing in the words tells which was meant. */
			let either = false, event: string | undefined;
			truth = copy(was);
			const becomes = (firm: boolean, at: number) => {
				if (was.value !== v) truth.replaced = was.value === "-" ? [] : [...was.replaced.filter((x) => x !== v), was.value];
				Object.assign(truth, { value: v, firm: firm || (was.value === v && was.firm), at, touched: 0 });
				truth.down.delete(v); truth.closed.delete(v); truth.passing.delete(v);
			};
			/** Nothing holds any more. */
			const goes = () => { for (const x of was.replaced) if (!was.down.has(x)) truth.closed.set(x, clock); Object.assign(truth, { value: "-", replaced: [], firm: false, at: 0, touched: 0 }); };
			/** Without a number two values of one matter share all other words: one may go with the other that was turned down. */
			const besideOne = (since: number) => was.value === "-" && kind !== "fact" && [...was.down.values()].some((at) => at > since);

			if (what === "say" || what === "late") {
				const at = what === "say" ? clock : clock - 2.5 * HOUR;
				event = learn(v, { id: `user:s${step}:m${step}`, kind: "user", createdAt: iso(at) });
				// What only a summary says gives way to what the person typed, however early.
				if (at > (was.down.get(v) ?? 0) && at > was.cleared && (at > was.at || !was.firm)) { either = what === "late" && besideOne(at); becomes(true, at); }
			} else if (["talk", "sum", "old", "again", "past", "side"].includes(what)) {
				const [began, until] = what === "talk" || what === "sum" ? [clock - 60_000, clock] : what === "side" ? [clock - 3.5 * HOUR, clock - 2.5 * HOUR]
					// Of two conversations that were over before all this, the one summarized later here was the later one.
					: [start - 900 * HOUR, what === "past" ? start - 800 * HOUR + step * 60_000 : clock];
				const said = what === "talk" || what === "again" ? [{ text: `${text(v)}.`, at: clock - 30_000 }] : [];
				event = learn(v, { id: `compact:s${step}:m${step}`, kind: "summary", createdAt: iso(clock) },
					{ earliest: () => began, latest: () => until, said: () => said });
				if (was.value === v) truth.touched = Math.max(was.touched, until);
				else if (!said.length && (was.down.has(v) || (began <= was.cleared && was.known.includes(v)))) { /* only the person brings it back */ }
				// A summary never outranks them, and of two conversations the one that tells of the later time holds.
				else if (was.value !== "-" && (was.firm || until <= was.at || (!said.length && began <= was.at && was.replaced.includes(v)))) { /* stays */ }
				else {
					either = (was.value !== "-" && until <= was.touched)
						// It may have it from before that went, or before everything was forgotten.
						|| (!said.length && (besideOne(0) || began <= Math.max(was.closed.get(v) ?? 0, was.cleared) || was.passing.has(v)));
					becomes(false, until);
					if (said.length && was.down.has(v) && kind !== "fact") truth.passing.add(v);
				}
			} else if (what === "undo") {
				const change = last === undefined ? undefined : before.get(last);
				if (!change) return end({ idle: true });
				event = store.undo(last!);
				truth = copy(change.truth);
				for (const gone of [was.value, change.taught]) if (gone && gone !== "-" && gone !== truth.value) truth.down.set(gone, clock);
				truth.down.delete(truth.value);
			} else if (!standing) return end({ idle: true });
			else if (what === "tool") {
				if (valueOf(standing.content) === v) return end({ idle: true });
				event = learn(v, { id: `progress:s${step}:m${step}`, kind: "progress", createdAt: iso(clock), targets: [standing.id] });
				becomes(true, clock);
			} else if (what === "close") {
				event = store.applyDream([{ ...standing, status: "forgotten", revision: standing.revision + 1 }], new Map([[standing.id, standing.revision]]), "local", "Dream 12345678 hygiene: fragments=1");
				if (!event) return end({ idle: true });
				goes(); truth.closed.set(was.value, clock);
			} else if (what === "clear") {
				event = store.forgetAll().at(-1);
				goes(); Object.assign(truth, { cleared: clock, known: [...new Set(store.readMemories().map((m) => valueOf(m.content)))], closed: new Map() });
			} else if (what === "forget" || what === "wrong") {
				event = what === "forget" ? store.act(standing.id, "forget") : store.feedback(standing.id, "incorrect");
				goes(); truth.down.set(was.value, clock);
			} else if (what === "fix") {
				if (valueOf(standing.content) === v) return end({ idle: true });
				event = store.act(standing.id, "correct", text(v));
				truth.down.set(was.value, clock); truth.down.delete(v); truth.closed.delete(v);
				Object.assign(truth, { value: v, firm: true, at: clock, touched: 0 });
			} else throw new Error(`Unknown act ${act}`);

			tick();
			const got = held();
			trail.push(`${act} -> ${got}`);
			wanted = either ? [truth.value, was.value] : [truth.value];
			if (!wanted.includes(got)) return end({});
			if (either && got !== truth.value) truth = was;
			if (event && changes(store, event)) { last = event; before.set(event, { truth: was, ...(v && what !== "fix" ? { taught: v } : {}) }); }
		}
		return end({});
	} catch (error) { return end({ error: error instanceof Error ? error.message : String(error) }); }
}
const copy = (t: Truth): Truth => ({ ...t, replaced: [...t.replaced], down: new Map(t.down), closed: new Map(t.closed), passing: new Set(t.passing) });
const changes = (store: MemoryStore, event: string): boolean => store.history().some((e) => e.id === event && e.after.length > 0);

export interface Sweep { kind: Kind; orders: number; wrong: { order: string[]; same: Outcome; other: Outcome }[] }
/** Plays every order of `acts` up to `depth` steps in both wordings. One that ends wrong is not gone on from. */
export function sweep(kind: Kind, depth: number, acts: readonly string[] = actsOf(kind), named = true): Sweep {
	const result: Sweep = { kind, orders: 0, wrong: [] };
	const from = (order: string[]) => {
		for (const act of acts) {
			const next = [...order, act], same = play(next, { kind, same: true, named });
			if (same.idle) continue;
			const other = play(next, { kind, same: false, named });
			if (other.idle) continue;
			result.orders++;
			if (!right(same) || !right(other)) result.wrong.push({ order: next, same, other });
			else if (next.length < depth) from(next);
		}
	};
	from([]);
	return result;
}
export const describe = ({ order, same, other }: Sweep["wrong"][number]): string => `${order.join(", ")}\n${[["the same words", same], ["other words", other]]
	.map(([words, o]) => { const { held, wanted, trail, error } = o as Outcome; return `    in ${words}: wants ${wanted.join(" or ")}, ${error ? `failed: ${error}` : `has ${held}`} (${trail.join("; ")})`; }).join("\n")}`;
/** The store reads the time of the process; from here on it is this one's. */
export const startClock = (): void => mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-05-01T08:00:00.000Z") });
export const stopClock = (): void => mock.timers.reset();
