/**
 * Every order of acts about one matter, up to a number of steps, and where memory must end (F46).
 *
 * What holds is what the person said last, in the same words or in others; what they forgot, corrected or undid comes back
 * only when they say it again. That has to come out the same whatever was done in between and whenever a message was learned
 * from, and hand-picked cases kept missing some order of it. So every order is played on stores of its own, in three WAYS: with
 * a value always in the same words; in other words every time; and in other words, in summaries without the headings Pi writes.
 * Under those each line is filed as a draft before a model reads it, which answers in the draft's words the first time round and
 * in words of its own the second. No model is asked: one that reads every message rightly answers, so what is checked here is what
 * the host makes of right answers.
 *
 * The acts, with X one of the values A, B, C:
 *   say:X    the person types X.
 *   late:X   they typed X before the act before this one; it has waited since, and is learned from only now.
 *   pass:X   they type "Switch to X" or the like (K34): nothing marks it as lasting, and it names nothing of the matter.
 *   brief:X  the same with a cue, "From now on use X".       once:X  "Use X just this once", a question, what somebody else says.
 *   two:X    the same in one message with something else, which is on record as well and named there (K82).
 *   talk:X   a new conversation in which the person says X in passing; only its summary is learned from.
 *   sum:X    a new conversation whose summary has X, which the person did not say there.
 *   old:X    a summary made now of a conversation that began before all this and is still going on.
 *   again:X  the same, and the person says X in it in passing, now.
 *   asked:X  a new conversation in which the person only asks whether it should be X, or has it so this once, and its summary says X.
 *   back:X   a new conversation in which the person says X in passing and then takes it back, for what they had laid down; its summary says X.
 *   past:X   a summary made now of a conversation that was over before all this.
 *   side:X   a summary made now of a conversation that was over before the act before this one, and began after the one before that.
 *            Without headings it was made then and has waited since; with them its draft would be in use by now.
 *   tool:X   a tool is seen to make a project state X.
 *   fix:X    the person corrects what stands to X.
 *   forget, wrong, clear (forget everything), undo (the last act that changed anything, all of it), further (right
 *            after an undo: the one before that as well), close (dreaming retires it with nothing in its place),
 *            apart (forget, and then in another project they say the same words, forget that, and take it back: K85)
 * What an act takes away it takes away in every wording in use, and with all it had taken the place of: to forget that it is B
 * does not say that it is A again (K43). The person names one record. Only what they said twice themselves, and so stands twice,
 * they are told of and name as well.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import type { Claim } from "../../src/memory/extractor.ts";
import { changeOfMind, learningCue } from "../../src/memory/learning.ts";
import { MemoryStore, type Source } from "../../src/memory/memory-store.ts";
import { fingerprint } from "../../src/memory/privacy.ts";
import { mayReplace } from "../../src/memory/quality.ts";
import { sessionOfSource } from "../../src/memory/seen.ts";

const HOUR = 3_600_000, SCOPE = "/p", THERE = "/q";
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
/** Where Pi's summary has it: under the heading of its kind, or under another one, as a model files it now and then. */
const HEADINGS: Record<Kind, [string, string]> = { preference: ["## Constraints & Preferences", "## Critical Context"], decision: ["## Key Decisions", "## Constraints & Preferences"],
	fact: ["## Critical Context", "## Constraints & Preferences"], project_state: ["## Progress\n### In Progress", "## Critical Context"] };
export const WAYS = ["the same words", "other words", "other words, under no heading"] as const;
export type Way = (typeof WAYS)[number];
export const ACTS = ["say:A", "say:B", "late:A", "late:B", "talk:A", "sum:A", "sum:B", "old:A", "old:B", "again:A", "past:A", "past:B", "side:A", "side:B", "forget", "fix:A", "fix:B", "wrong", "clear", "undo", "close"];
/** What the person says in passing, among the acts it may come before or after: a set of its own, or there would be twice the orders. */
const PASSING = ["pass:A", "pass:B", "brief:B", "two:B", "once:B", "asked:B", "back:B", "say:A", "late:A", "talk:A", "sum:A", "sum:B", "old:A", "forget", "fix:B", "undo", "further"];
/** What they do to the same words in another project, among the acts that may bring back what went here. */
const ELSEWHERE = ["apart", "say:A", "say:B", "pass:B", "talk:A", "sum:A", "sum:B", "old:A", "old:B", "past:A", "fix:B", "undo"];
/** What is checked of each kind, as sets of acts: a tool only ever updates a project state. */
export const actsOf = (kind: Kind): string[][] => [ACTS, PASSING, ELSEWHERE].map((acts) => (kind === "project_state" ? [...acts, "tool:A", "tool:B"] : acts));
/** What they type then. */
const BRIEF: Record<string, string[]> = { pass: ["Switch to %s", "改用 %s", "We use %s now", "还是用 %s 吧"], brief: ["From now on use %s", "以后用 %s"], two: ["From now on use %s, and keep replies short", "以后用 %s，回复还是简短"],
	once: ["Use %s just this once", "这次先用 %s", "Should we switch to %s?", "同事说改用 %s"] };

/** The other thing, on record from the start where an order has such a message. It is none of the values. */
const BESIDE = "Replies are kept short", BESIDE_TERMS = ["回复", "简短"];
/** And to take a change back, in words that say no to nothing the host knows. */
const BACK = ["Scratch that, %s stays", "算了，%s 照旧", "On second thought %s is fine"];

/** What memory must hold at a moment, by the rules. */
interface Truth {
	/** The value that holds, or "-"; what it took the place of; whether the person said it or a tool saw it, not only a summary; and when. */
	value: string; replaced: string[]; firm: boolean; at: number;
	/** When a summary last had the value again. It may have said so or only touched on it: nothing tells the two apart. */
	touched: number;
	/** What the person turned down, and when. */
	down: Map<string, number>;
	/** When that was last said which one of these went with, as what it had taken the place of: typed after that, it was the last they said. */
	since: Map<string, number>;
	/** When they forgot everything, and what was known by then. */
	cleared: number; known: string[];
	/** What dreaming put away with nothing left in its place, or went with everything, and when. */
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

export interface Options { kind: Kind; way: Way; /** Whether the answers name the record a claim takes the place of. */ named?: boolean }

/** Plays one order on a new store. The clock only ever goes forward, from one play to the next. */
export function play(order: readonly string[], { kind, way, named = true }: Options): Outcome {
	const { values, ways }: Matter = MATTERS[kind], dir = mkdtempSync(join(ROOM, "orders-")), start = Date.now(), trail: string[] = [];
	const store = new MemoryStore(dir);
	let clock = start, step = 0;
	/** Then there is always something only the person can change, and every remark in passing is learned from. */
	const beside = order.some((act) => act.startsWith("two:"));
	const tick = () => mock.timers.setTime(clock += HOUR), iso = (at: number) => new Date(at).toISOString();
	const text = (v: string, other = 0, at = step) => ways[way === WAYS[0] ? 0 : (at + other) % ways.length]!.replace("%s", values[v]!);
	const valueOf = (content: string) => Object.keys(values).find((v) => new RegExp(`\\b${values[v]}\\b`, "u").test(content))!;
	const inUse = () => store.readMemories(SCOPE).filter((m) => (m.status === "provisional" || m.status === "confirmed") && m.content !== BESIDE);
	const held = () => [...new Set(inUse().map((m) => valueOf(m.content)))].sort().join("+") || "-";

	/** The sources that wait to be learned from since the act before, and whether something was turned down by then. */
	const waits = new Set<string>();
	let downThen = false;
	const file = (v: string, source: Pick<Source, "id" | "kind" | "createdAt"> & { targets?: string[]; change?: true }, options?: Parameters<MemoryStore["capture"]>[1], at = step, message?: string) => {
		const line = text(v, 0, at), heading = HEADINGS[kind][(at + Number(way === WAYS[0])) % 2];
		store.capture({ ...source, scope: SCOPE, content: message ?? (source.kind !== "summary" ? `${line}.` : way === WAYS[2] ? `## Notes\nThe person and the agent talked. ${line}.` : `## Goal\nThe shop.\n${heading}\n- ${line}`) }, options);
	};
	/** What the host looks for in a conversation is learned from last of all first, in other words the other way round: a model may fail at one,
	 * and be asked again later. */
	const turned = way === WAYS[1];
	/** Files a source, unless it waits already, and learns from it as a model that reads it rightly would: from what it was sent, so not a line left out. */
	const learn = (v: string, source: Parameters<typeof file>[1], options?: Parameters<MemoryStore["capture"]>[1], message?: string): string | undefined => {
		const line = text(v), drafted = source.kind === "summary" && way !== WAYS[2];
		if (!waits.delete(source.id)) file(v, source, options, step, message);
		const run = store.beginEvolution(source.id, true);
		if (!run) return undefined;
		const shown = run.candidates.filter((m) => m.content !== BESIDE), alike = shown.filter((m) => valueOf(m.content) === v), same = alike.find((m) => m.kind !== kind) ?? alike[0], others = shown.filter((m) => valueOf(m.content) !== v), content = text(v, drafted ? 4 : 0);
		// Some models say nothing of a line that they think may not change what stands, unless they are asked for its draft as well (K56).
		const moves = others.some((o) => !run.newer?.includes(o.id) && mayReplace(o, { basis: "summary", method: "model", sourceId: source.id, at: source.createdAt }));
		const drafts = run.drafts ? run.candidates.filter((m) => m.sourceEntryId === source.id) : [];
		const claims: Claim[] = !run.source.content.includes(message ?? line) || (others.length && source.kind === "summary" && !run.drafts && !run.hears && !moves) ? []
			: others.length && (named || run.newer?.length || source.kind === "progress") ? [...(run.twice || source.kind === "progress" ? others : others.slice(0, 1)).map((o) => ({ kind: o.evidence?.method === "local" && source.kind === "summary" ? kind : o.kind, content, replaces: o.id })),
				...drafts.map((m) => ({ kind: m.kind, content, replaces: m.id }))]
			// Said again by the person, it is given back as it is (F45); a summary's unchanged fact is not. Its draft under the wrong heading is
			// filed anew only where no other record says it: otherwise a model tells that it is the same thing, as below (11 of 11, two models).
			: same ? (source.kind === "user" ? [{ kind: same.kind, content: same.content, replaces: same.id }] : drafted && same.kind !== kind && same.evidence?.method === "local" && !(run.same && alike.some((m) => m.evidence?.method !== "local")) ? [{ kind, content, replaces: same.id }] : []) : [{ kind, content }];
		// Asked for it, a model tells which drafts say what another record says (K68).
		const twins = !run.same ? [] : shown.filter((m) => m.evidence?.method === "local" && !claims.some((c) => c.replaces === m.id && c.content !== m.content)).flatMap((m) => {
			const alike = shown.filter((o) => o.id !== m.id && valueOf(o.content) === valueOf(m.content)), other = alike.find((o) => o.evidence?.method !== "local") ?? alike[0];
			return other ? [{ id: m.id, as: other.id }] : [];
		});
		const event = store.finishEvolution(run, claims, "model", {}, undefined, [], [], twins);
		// What a summary may not change, the host looks for in what the person typed there, and that is learned from next (K60).
		const typed = source.kind === "summary" ? options?.said?.() ?? [] : [];
		for (const { text: words, at } of turned ? typed : typed.toReversed()) {
			const found = store.beginEvolution(`user:${sessionOfSource(source.id)}:${at}:${fingerprint(words)}`, true), says = found && valueOf(words);
			if (!found) continue;
			const others = found.candidates.filter((m) => says && m.content !== BESIDE && valueOf(m.content) !== says && !found.newer?.includes(m.id)), same = others.length ? undefined : found.candidates.find((m) => valueOf(m.content) === says);
			store.finishEvolution(found, same ? [{ kind: same.kind, content: same.content, replaces: same.id }] : others.slice(0, found.twice ? undefined : 1).map((m) => ({ kind: m.kind, content: text(says!), replaces: m.id })), "model");
		}
		return event;
	};

	let truth: Truth = { value: "-", replaced: [], firm: false, at: 0, touched: 0, down: new Map(), since: new Map(), cleared: 0, known: [], closed: new Map(), passing: new Set() }, wanted = ["-"];
	/** What held before each change that can be undone, and the value it taught. */
	let last: { events: string[]; filed: Set<string>; truth: Truth; taught?: string; undid?: boolean } | undefined;
	/** The changes that stand, oldest first, and those undone, the last of them last. */
	const steps: NonNullable<typeof last>[] = [], undone: NonNullable<typeof last>[] = [];
	const seen = new Set<string>();
	const end = (o: Partial<Outcome>): Outcome => { const out = { held: held(), wanted, trail, ...o }; store.close(); rmSync(dir, { recursive: true, force: true }); return out; };
	try {
		if (beside) {
			store.capture({ id: "user:s0:m0", scope: SCOPE, kind: "user", content: `Remember: ${BESIDE}.`, createdAt: iso(start) });
			store.finishEvolution(store.beginEvolution("user:s0:m0", true)!, [{ kind: "preference", content: BESIDE, searchTerms: BESIDE_TERMS }], "model");
			for (const { id } of store.history(SCOPE)) seen.add(id);
		}
		for (const act of order) {
			const [then, x] = (order[step + 1] ?? "").split(":") as [string, string], waiting = then === "late" ? `user:s${step + 2}:m${step + 2}` : then === "side" && way === WAYS[2] ? `compact:s${step + 2}:m${step + 2}` : undefined;
			if (waiting) {
				const at = clock + 0.5 * HOUR;
				mock.timers.setTime(at); waits.add(waiting); downThen = kind !== "fact" && truth.down.size > 0;
				file(x, { id: waiting, kind: then === "late" ? "user" : "summary", createdAt: iso(at) }, then === "late" ? {} : { earliest: () => at - HOUR, latest: () => at }, step + 2);
			}
			step++; tick();
			const [what, v] = act.split(":") as [string, string], was = truth, all = inUse().sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)), [standing, ...others] = all;
			const alike = others.filter((m) => valueOf(m.content) === valueOf(standing!.content) && m.evidence?.basis !== "summary");
			/** Both what the rules give and what held before are right: nothing in the words tells which was meant. */
			let either = false;
			/** A message that waits was typed after they turned this value down, and says it again; or another one, and then only a number tells the two apart. */
			const heard = then === "late" && (x === v || kind !== "fact") && !was.firm && (was.down.has(v) || was.known.includes(v));
			truth = copy(was);
			const becomes = (firm: boolean, at: number) => {
				if (was.value !== v) truth.replaced = was.value === "-" ? [] : [...was.replaced.filter((x) => x !== v), was.value];
				Object.assign(truth, { value: v, firm: firm || (was.value === v && was.firm), at, touched: 0 });
				truth.down.delete(v); truth.since.delete(v); truth.closed.delete(v); truth.passing.delete(v);
			};
			/** Nothing holds any more. */
			const goes = () => { Object.assign(truth, { value: "-", replaced: [], firm: false, at: 0, touched: 0 }); };
			/** Without a number two values of one matter share all other words: one may go with the other that was turned down. */
			const besideOne = (since: number) => kind !== "fact" && [...was.down].some(([gone, at]) => gone !== was.value && at > since);

			if (what === "say" || what === "late") {
				const at = what === "say" ? clock : clock - 2.5 * HOUR;
				learn(v, { id: `user:s${step}:m${step}`, kind: "user", createdAt: iso(at) });
				// What only a summary says gives way to what the person typed, however early.
				if (at > (was.down.has(v) ? was.since.get(v) ?? was.down.get(v)! : 0) && at > was.cleared && (at > was.at || !was.firm)) { either = what === "late" && (besideOne(at) || was.passing.size > 0); becomes(true, at); }
				else if (heard) { either = true; becomes(true, at); }
			} else if (BRIEF[what]) {
				const message = BRIEF[what][way === WAYS[0] ? 0 : step % BRIEF[what].length]!.replace("%s", values[v]!), cue = learningCue(message);
				// As the extension files it: with a cue as any message, without one only where it may change something.
				if (cue || (changeOfMind(message) && store.hasFirm(SCOPE))) learn(v, { id: `user:s${step}:m${step}`, kind: "user", createdAt: iso(clock), ...(cue ? {} : { change: true as const }) }, undefined, message);
				if (what === "brief" || what === "two" || (what === "pass" && was.value !== "-" && (was.firm || beside))) becomes(true, clock);
			} else if (["talk", "sum", "old", "again", "asked", "back", "past", "side"].includes(what)) {
				const [began, until] = what === "talk" || what === "sum" || what === "asked" || what === "back" ? [clock - 60_000, clock] : what === "side" ? [clock - 3.5 * HOUR, clock - 2.5 * HOUR]
					// Of two conversations that were over before all this, the one summarized later here was the later one.
					: [start - 900 * HOUR, what === "past" ? start - 800 * HOUR + step * 60_000 : clock];
				const said = what === "talk" || what === "again" ? [{ text: `${text(v)}.`, at: clock - 30_000 }] : [], asked = BRIEF.once[step % BRIEF.once.length]!.replace("%s", values[v]!);
				if (what === "back") {
					if (!was.firm || was.value === v) return end({ idle: true });
					said.push({ text: `${text(v)}.`, at: clock - 40_000 }, { text: BACK[step % BACK.length]!.replace("%s", values[was.value]!), at: clock - 20_000 });
				}
				learn(v, { id: `compact:s${step}:m${step}`, kind: "summary", createdAt: iso(clock) },
					{ earliest: () => began, latest: () => until, said: () => what === "asked" ? [{ text: asked, at: clock - 30_000 }] : said });
				if (what === "back") Object.assign(truth, { at: said[1]!.at, replaced: turned ? [...was.replaced.filter((x) => x !== v), v] : was.replaced });
				else if (was.value === v) truth.touched = Math.max(was.touched, until);
				else if (!said.length && (was.down.has(v) || (began <= was.cleared && was.known.includes(v)))) { if (heard) { either = true; becomes(false, until); } /* or only the person brings it back */ }
				// What they typed there, they said last, and the summary tells where to look for it.
				else if (said.length && was.firm && said[0]!.at > was.at) becomes(true, said[0]!.at);
				// A summary never outranks them, and of two conversations the one that tells of the later time holds.
				else if (was.value !== "-" && (was.firm || until <= was.at || (!said.length && began <= was.at && was.replaced.includes(v)))) { /* stays */ }
				else {
					either = (was.value !== "-" && until <= was.touched) || (what === "side" && way === WAYS[2] && downThen)
						// It may have it from before that went, or before everything was forgotten.
						|| (!said.length && (besideOne(0) || (kind !== "fact" && began <= was.at && was.replaced.length > 0) || began <= Math.max(was.closed.get(v) ?? 0, was.cleared) || was.passing.size > 0));
					becomes(false, until);
					if (said.length && was.down.has(v) && kind !== "fact") truth.passing.add(v);
				}
			} else if (what === "undo" || what === "further") {
				if (what === "further") { if (!last?.undid || !steps.length) return end({ idle: true }); last = steps.at(-1); }
				const [from, to] = last?.undid ? [undone, steps] : [steps, undone], moved = from.pop();
				if (moved) to.push(moved);
				// With one wording of what still holds taken back, nothing tells what was meant of the other: not gone on from.
				if (!last || (order.length > step && last.taught === last.truth.value && was.value === last.truth.value)) return end({ idle: true });
				truth = copy(last.truth);
				// Newest first. Part of it may be refused, as a record changed since, and the person is told: what is left of it is theirs to
				// forget then: the draft of a line that was put away since, or when it was an undo that they undo, what does not hold. Not a
				// draft that says what holds again: to forget that is to forget the thing.
				for (const event of last.events) try { store.undo(event); } catch {
					for (const m of inUse()) if (valueOf(m.content) !== truth.value && (last.filed.has(m.id) || last.undid)) store.act(m.id, "forget");
					// What holds again does so in one wording, and stays turned down in the other.
					if (last.undid && kind !== "fact" && truth.value !== "-") truth.passing.add(truth.value);
				}
				for (const gone of [was.value, last.taught]) if (gone && gone !== "-" && gone !== truth.value) { truth.down.set(gone, clock); truth.since.delete(gone); }
				truth.down.delete(truth.value);
			} else if (!standing) return end({ idle: true });
			else if (what === "tool") {
				// It reaches no record of another kind: a draft filed under the wrong heading would stay beside what it saw.
				if (valueOf(standing.content) === v || all.some((m) => m.kind !== "project_state")) return end({ idle: true });
				learn(v, { id: `progress:s${step}:m${step}`, kind: "progress", createdAt: iso(clock), targets: all.filter((m) => m.kind === "project_state").slice(0, 8).map((m) => m.id) });
				becomes(true, clock);
			} else if (what === "close") {
				if (!store.applyDream(all.map((m) => ({ ...m, status: "forgotten" as const, revision: m.revision + 1 })), new Map(all.map((m) => [m.id, m.revision])), "local", "Dream 12345678 hygiene: fragments=1")) return end({ idle: true });
				goes(); for (const x of [was.value, ...was.replaced]) if (!was.down.has(x)) truth.closed.set(x, clock);
			} else if (what === "clear") {
				store.forgetAll();
				goes(); Object.assign(truth, { cleared: clock, known: [...new Set(store.readMemories(SCOPE).filter((m) => m.content !== BESIDE).map((m) => valueOf(m.content)))], closed: new Map() });
			} else if (what === "forget" || what === "apart" || what === "wrong") {
				for (const m of [standing, ...alike]) if (what !== "wrong") store.act(m.id, "forget"); else store.feedback(m.id, "incorrect");
				goes(); for (const gone of [was.value, ...was.replaced]) { truth.down.set(gone, clock); if (gone === was.value) truth.since.delete(gone); else truth.since.set(gone, was.at); }
				if (what === "apart") for (const line of new Set(store.readMemories(SCOPE).filter((m) => m.content !== BESIDE).map((m) => m.content))) {
					const stands = () => store.readMemories(THERE).find((m) => m.status !== "forgotten" && m.content === line), id = `user:t${step}:${fingerprint(line)}`;
					if (!stands()) {
						store.capture({ id, scope: THERE, kind: "user", content: `${line}.`, createdAt: iso(clock) });
						store.finishEvolution(store.beginEvolution(id, true)!, [{ kind, content: line, searchTerms: [values[valueOf(line)]!] }], "model");
					}
					store.undo(store.act(stands()!.id, "forget"));
				}
			} else if (what === "fix") {
				if (valueOf(standing.content) === v) return end({ idle: true });
				store.act(standing.id, "correct", text(v));
				if (alike.length) store.forgetEach(alike.map((m) => m.id));
				truth.down.set(was.value, clock); truth.since.delete(was.value); truth.down.delete(v); truth.since.delete(v); truth.closed.delete(v);
				Object.assign(truth, { value: v, firm: true, at: clock, touched: 0 });
			} else throw new Error(`Unknown act ${act}`);

			tick();
			const got = held();
			trail.push(`${act} -> ${got}`);
			wanted = either ? [truth.value, was.value] : [truth.value];
			if (!wanted.includes(got)) return end({});
			if (either && got !== truth.value) truth = was;
			const events = store.history(SCOPE).filter((e) => !seen.has(e.id) && e.after.length > 0);
			for (const { id } of events) seen.add(id);
			if (events.length) last = { events: events.map((e) => e.id), filed: new Set(events.flatMap((e) => e.after.filter((m) => m.sourceEntryId.includes(`:m${step}`)).map((m) => m.id))), truth: was, undid: what === "undo" || what === "further", ...(v && what !== "fix" ? { taught: v } : {}) };
			if (events.length && !last!.undid) { steps.push(last!); undone.length = 0; }
		}
		return end({});
	} catch (error) { return end({ error: error instanceof Error ? error.message : String(error) }); }
}
const copy = (t: Truth): Truth => ({ ...t, replaced: [...t.replaced], down: new Map(t.down), since: new Map(t.since), closed: new Map(t.closed), passing: new Set(t.passing) });

export interface Sweep { kind: Kind; orders: number; wrong: { order: string[]; ends: Outcome[] }[] }
/** Plays every order of the acts in each of `sets` up to `depth` steps in each way. One that ends wrong is not gone on from. */
export function sweep(kind: Kind, depth: number, sets: readonly (readonly string[])[] = actsOf(kind), named = true): Sweep {
	const result: Sweep = { kind, orders: 0, wrong: [] };
	const from = (order: string[], acts: readonly string[]) => {
		for (const act of acts) {
			const next = [...order, act], ends: Outcome[] = [];
			for (const way of WAYS) { ends.push(play(next, { kind, way, named })); if (ends.at(-1)!.idle) break; }
			if (ends.at(-1)!.idle) continue;
			result.orders++;
			if (!ends.every(right)) result.wrong.push({ order: next, ends });
			else if (next.length < depth) from(next, acts);
		}
	};
	for (const acts of sets) from([], acts);
	return result;
}
export const describe = ({ order, ends }: Sweep["wrong"][number]): string => `${order.join(", ")}\n${ends
	.map(({ held, wanted, trail, error }, i) => { return `    in ${WAYS[i]}: wants ${wanted.join(" or ")}, ${error ? `failed: ${error}` : `has ${held}`} (${trail.join("; ")})`; }).join("\n")}`;
/** The store reads the time of the process; from here on it is this one's. */
export const startClock = (): void => mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-05-01T08:00:00.000Z") });
export const stopClock = (): void => mock.timers.reset();
