// Acceptance line 1's measures, from who was in the profile at each version (a Timeline, from the
// reference rules or from the real code) and what the person really does (population.ts).
// Names follow the spec's data files (docs/phase3-profile/data/profile-*.json).
import type { Observed } from "./model.ts";
import type { Item, Person } from "./population.ts";
import type { Snapshot, Timeline } from "./reference.ts";

/** Habits that last the whole stretch: the 3 everyday ones and the two low-frequency ones. */
const LASTING = new Set(["long", "weekly", "occasional"]);
const LOW = new Set(["weekly", "occasional"]);
/** Habits that stop: they should leave. */
const STOPS = new Set(["stopping", "drift-old", "pause"]);

export interface Tally {
	users: number;
	versions: number;
	recall4v: [number, number];
	lowFreqRecall6v: [number, number];
	recallEver: [number, number];
	stale: number;
	breakLost: [number, number];
	/** Still in 4 versions after the stop, of those in at the stop: [still, in at the stop, of them with 4 versions left]. */
	pausefade: [number, number, number];
	undo1: [number, number];
	/** The reference rules only: undo1, but a record that has moved since (where it applies) also stops it, as it does the real code. */
	undo1Placed: [number, number];
	/** The version a lasting habit is first published in, and its calendar day. */
	toVersion: number[];
	toPublishedCal: number[];
	/** Lasting habits passing the entry rule within 4 / 6 versions' data days (28 / 42), whatever the versions. */
	gate4v: [number, number];
	gateLow6v: [number, number];
	/** Diagnostics: per kind, [in by version 4, in by version 6, ever, all]. */
	byKind: Record<string, [number, number, number, number]>;
	activeDays: number;
}
export const emptyTally = (): Tally => ({
	users: 0, versions: 0, recall4v: [0, 0], lowFreqRecall6v: [0, 0], recallEver: [0, 0], stale: 0, breakLost: [0, 0], pausefade: [0, 0, 0], undo1: [0, 0], undo1Placed: [0, 0],
	toVersion: [], toPublishedCal: [], byKind: {}, activeDays: 0, gate4v: [0, 0], gateLow6v: [0, 0],
});

/** An item is in a snapshot when any pattern standing for it is (a split habit has two). */
function holds(o: Observed, members: Set<string>): Set<string> {
	const items = new Set<string>();
	for (const key of members) { const item = o.itemOf.get(key); if (item) items.add(item); }
	return items;
}

export function score(o: Observed, timeline: Timeline, into: Tally): void {
	const person: Person = o.person;
	// The profile as published: every scope's members after each version of the global clock.
	const global = timeline.snapshots.filter((s) => s.scope === "global");
	const held = global.map((s) => ({ ...s, items: holds(o, s.members) }));
	into.users++;
	into.versions += global.length;
	const versionOn = (day: number) => held.filter((s) => s.day <= day).length; // versions settled by then
	into.activeDays += new Set(person.sessions.map((s) => s.day)).size;
	for (const item of person.items) {
		{
			const first = held.findIndex((s) => s.items.has(item.id));
			const k = (into.byKind[item.kind] ??= [0, 0, 0, 0]);
			if (first >= 0 && first < 4) k[0]++;
			if (first >= 0 && first < 6) k[1]++;
			if (first >= 0) k[2]++;
			k[3]++;
		}
		if (LASTING.has(item.kind)) {
			// Published: in the profile by the 4th (6th) version of the person's clock.
			const first = held.findIndex((s) => s.items.has(item.id));
			const in4 = first >= 0 && first < 4, in6 = first >= 0 && first < 6;
			into.recall4v[1]++; if (in4) into.recall4v[0]++;
			into.recallEver[1]++; if (first >= 0) into.recallEver[0]++;
			if (LOW.has(item.kind)) { into.lowFreqRecall6v[1]++; if (in6) into.lowFreqRecall6v[0]++; }
			// Where the rule's own pass day is not known (the real code), the version it was published in stands for it.
			const passed = timeline.firstPass
				? Math.min(...[...o.itemOf].filter(([, id]) => id === item.id).map(([key]) => timeline.firstPass!.get(key) ?? Infinity))
				: first >= 0 ? (first + 1) * 7 : Infinity;
			into.gate4v[1]++; if (passed <= 28) into.gate4v[0]++;
			if (LOW.has(item.kind)) { into.gateLow6v[1]++; if (passed <= 42) into.gateLow6v[0]++; }
			if (first >= 0) {
				into.toVersion.push(first + 1);
				into.toPublishedCal.push(held[first]!.day);
			}
		}
		// Stale: a stopped habit still in more than 2 versions after the version it stopped in.
		if (STOPS.has(item.kind)) {
			const stopped = versionOn(item.to - 1);
			for (let v = stopped + 2; v < held.length; v++) if (held[v]!.items.has(item.id)) into.stale++;
		}
		if (item.kind === "pause") pauseFade(item, held, versionOn, into);
	}
	// A long break: lasting habits in the last version before it and out of the first one after.
	if (person.vacation) {
		const [from, to] = person.vacation;
		const before = held.filter((s) => s.day < from).at(-1);
		const after = held.find((s) => s.day >= to);
		if (before && after) for (const item of person.items) {
			if (!LASTING.has(item.kind) || !before.items.has(item.id)) continue;
			into.breakLost[1]++;
			if (!after.items.has(item.id)) into.breakLost[0]++;
		}
	}
	// Undo one version later: the real code's own result where there is one; for the reference rules, a
	// version undoes whole when every record it moved still stands where it put it one version on.
	if (timeline.undo) { into.undo1[0] += timeline.undo[0]; into.undo1[1] += timeline.undo[1]; }
	else for (const event of timeline.versionEvents) {
		const own = timeline.snapshots.filter((s) => s.scope === event.scope);
		const at = own.find((s) => s.version === event.version), next = own.find((s) => s.version === event.version + 1);
		if (!next) continue;
		into.undo1[1]++;
		const kept = [...event.changed].every(([key, inAfter]) => next.members.has(key) === inAfter);
		if (kept) into.undo1[0]++;
		into.undo1Placed[1]++;
		if (kept && [...event.changed].every(([key, inAfter]) => !inAfter || whereIn(at, key) === whereIn(next, key))) into.undo1Placed[0]++;
	}
}
/** Where a member applies in a snapshot, from its `key@applies` entries. */
function whereIn(s: Snapshot | undefined, key: string): string | undefined {
	for (const p of s?.placed ?? []) if (p.startsWith(`${key}@`)) return p.slice(key.length + 1);
	return undefined;
}

function pauseFade(item: Item, held: (Snapshot & { items: Set<string> })[], versionOn: (day: number) => number, into: Tally): void {
	const stopped = versionOn(item.to - 1);
	if (stopped < 1 || !held[stopped - 1]!.items.has(item.id)) return;
	// The spec's data count one whose person has no 4 more versions as gone (its n is nearly everyone);
	// the share among those that do have them is kept beside it.
	into.pausefade[1]++;
	const later = held[stopped - 1 + 4];
	if (!later) return;
	into.pausefade[2]++;
	if (later.items.has(item.id)) into.pausefade[0]++;
}

const ratio = ([a, b]: [number, number]) => (b ? Math.round((a / b) * 1000) / 1000 : null);
const median = (list: number[]) => { if (!list.length) return null; const s = [...list].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]!; };
export function summary(t: Tally) {
	return {
		users: t.users,
		versionsPerUser: Math.round((t.versions / Math.max(1, t.users)) * 1000) / 1000,
		// The spec's numbers count a habit as taken in once it passes the entry rule (A and C agree on
		// them while A's calendar expiry empties sparse users' versions), so these are the comparable ones.
		recall4v: ratio(t.gate4v),
		lowFreqRecall6v: ratio(t.gateLow6v),
		published4v: ratio(t.recall4v),
		publishedLow6v: ratio(t.lowFreqRecall6v),
		recallEver: ratio(t.recallEver),
		stalePerUserVersion: Math.round((t.stale / Math.max(1, t.versions)) * 1000) / 1000,
		breakLost: ratio(t.breakLost),
		pausefadeStillInAfter4Versions: ratio([t.pausefade[0], t.pausefade[1]]),
		pausefadeN: t.pausefade[1],
		pausefadeMeasurable: ratio([t.pausefade[0], t.pausefade[2]]),
		undo1BatchOk: ratio(t.undo1),
		undo1BatchOkPlaced: ratio(t.undo1Placed),
		undoEvents: t.undo1[1],
		medVersion: median(t.toVersion),
		medCalToPublished: median(t.toPublishedCal),
		activeDaysMean: Math.round((t.activeDays / Math.max(1, t.users)) * 10) / 10,
		byKind: Object.fromEntries(Object.entries(t.byKind).map(([k, [a, b, c, n]]) => [k, [a, b, c].map((x) => Math.round((x / n) * 1000) / 1000).join(" ")])),
	};
}
