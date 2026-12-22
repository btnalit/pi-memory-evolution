import { isPathScope } from "./origin.ts";

/** Data days (Phase 3 profile, docs/phase3-profile): the clock habits enter and leave by. A data day
 * of a scope is a UTC day on which at least one of the person's own sessions has a source in that
 * scope; days nobody worked do not count, so a long break does not age a habit. Each project keeps
 * its own clock, and the global clock is the union of the owner's sessions. Everything here is
 * derived from captured sources and the records' `seen`: nothing is stored, and nothing is a model's
 * number. Days are UTC (a known limit: work either side of midnight UTC is two days). */

/** A source as the clock reads it: its Pi session, the scope it was captured in, its UTC day. */
export interface SourceDay { session: string; scope: string; day: string }
/** Where a habit applies: everywhere the person works, or one project (a path scope). */
export type Applies = "global" | string;
export const GLOBAL: Applies = "global";
/** The exit line never drops below this many data days. */
export const EXIT_FLOOR_DAYS = 14;
/** The exit line follows the longest of this many most recent gaps between evidence days. Fewer, and a
 * habit said now and then leaves and comes back by itself more often; more, and one unusual break keeps
 * a stopped habit longer (spec §3, acceptance line 1). */
export const EXIT_RECENT_GAPS = 6;

/** Whether a session is the person's own: typed in by them (not #118's automated sessions) and not
 * one they said is not theirs (`/memory notmine --session`). `notOwn` is `MemoryStore.notOwnSessions()`.
 * The one test habits use, for what they read, what they count and the clocks they count by. */
export const ownSession = (session: string, notOwn: ReadonlySet<string>): boolean => !notOwn.has(session);

/** The clocks of one store, built once per dreaming run from its sources. */
export interface DayBook {
	/** Each own session's first UTC day: a session counts once, on the day it started. */
	firstDay: ReadonlyMap<string, string>;
	/** The sorted data days of each scope (own sessions only). */
	byScope: ReadonlyMap<string, readonly string[]>;
}
export function dayBook(sources: Iterable<SourceDay>, notOwn: ReadonlySet<string>): DayBook {
	const firstDay = new Map<string, string>(), days = new Map<string, Set<string>>();
	for (const { session, scope, day } of sources) {
		if (!ownSession(session, notOwn)) continue;
		const first = firstDay.get(session);
		if (!first || day < first) firstDay.set(session, day);
		(days.get(scope) ?? days.set(scope, new Set()).get(scope)!).add(day);
	}
	return { firstDay, byScope: new Map([...days].map(([scope, set]) => [scope, [...set].sort()])) };
}

/** Where a habit resting on records of these scopes applies. A host's member scope has no projects,
 * so it is global; so is anything resting on more than one project, or on the unscoped `legacy`
 * imports. Only records of one project make it that project's. */
export function appliesOf(scopes: Iterable<string>): Applies {
	const distinct = new Set(scopes);
	if (distinct.size !== 1) return GLOBAL;
	const [scope] = distinct;
	return isPathScope(scope!) ? scope! : GLOBAL;
}

/** The data days a habit that applies to `applies` is timed by, for the owner whose scopes are
 * `ownerScopes`: one project's own days, or for a global habit every day the owner worked. */
export function clockOf(book: DayBook, applies: Applies, ownerScopes: Iterable<string>): string[] {
	if (applies !== GLOBAL) return [...(book.byScope.get(applies) ?? [])];
	const all = new Set<string>();
	for (const scope of ownerScopes) for (const day of book.byScope.get(scope) ?? []) all.add(day);
	return [...all].sort();
}

/** How many of `clock`'s days are on or before `day`: the position of `day` on that clock, so gaps and
 * absences count only days the person worked. */
const position = (clock: readonly string[], day: string): number => {
	let lo = 0, hi = clock.length;
	while (lo < hi) { const mid = (lo + hi) >> 1; if (clock[mid]! <= day) lo = mid + 1; else hi = mid; }
	return lo;
};

/** A habit's place on its clock. `evidence` is the sorted distinct first days of the own sessions that
 * said it. The exit line is max(14, 2 × the longest of the last 6 gaps between evidence days), in data
 * days, so one unusually long break is forgotten once six newer gaps follow it; with fewer than two
 * evidence days there is no gap and the line is 14. `absent` is how many data days passed since the
 * last evidence day; the habit leaves once `absent` exceeds the line. With an `anchor` (the day the
 * person undid dreaming's change to it) absence counts from whichever is later. */
export interface Standing { absent: number; exitLine: number; gone: boolean }
export function standing(evidence: readonly string[], clock: readonly string[], anchor?: string): Standing {
	const at = evidence.map((day) => position(clock, day));
	const gaps = at.slice(1).map((p, i) => p - at[i]!);
	const longest = Math.max(0, ...gaps.slice(-EXIT_RECENT_GAPS));
	const exitLine = Math.max(EXIT_FLOOR_DAYS, 2 * longest);
	const from = [evidence.at(-1), anchor].filter((d): d is string => !!d).sort().at(-1);
	const absent = from ? clock.length - position(clock, from) : clock.length;
	return { absent, exitLine, gone: absent > exitLine };
}
