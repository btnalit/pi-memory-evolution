// The rules as the spec writes them, applied straight to the observed evidence: #119's rule (A) and the
// settled one (C). Independent of src/: they say what the code should do, so a gap between them and
// the real code is the code's, and a gap between them and the spec's numbers is the simulation's.
import type { Observed } from "./model.ts";
import { HORIZON } from "./population.ts";

/** Cmax: C with the first draft's exit ruler, the longest of every gap rather than of the last 5 (the
 * spec's "C D3 Kcal7 abs max(14,2x max gap)" run in profile-main.json), to place a spec number that
 * came from that run. */
export type Rules = "A" | "C" | "Cmax";
/** Who is in the profile when a clock settles a version; `placed`: each of them as `key@applies`. */
export interface Snapshot { scope: string; version: number; day: number; members: Set<string>; placed?: Set<string> }
export interface Timeline {
	snapshots: Snapshot[];
	versionEvents: VersionEvent[];
	/** Diagnostics: the person's data day (1-based) each pattern first passed the entry rule on. */
	firstPass?: Map<string, number>;
	/** Versions undone one version later with nothing left over, measured on the real store: [whole, tried]. */
	undo?: [number, number];
}
/** A version that changed something, for the undo measure: its records and their membership after it. */
export interface VersionEvent { scope: string; version: number; day: number; changed: Map<string, boolean> }

const SETTLE = 7;
interface Evidence { session: string; day: number; scope: string }

export function evaluate(o: Observed, rules: Rules): Timeline {
	// What each pattern rests on, day by day: records it was cited for and not marked the assistant's.
	const evidence = new Map<string, Evidence[]>();
	for (const s of o.sessions) for (const b of s.bullets) {
		if (!b.pattern || b.assistant) continue;
		const list = evidence.get(b.pattern) ?? evidence.set(b.pattern, []).get(b.pattern)!;
		if (!list.some((e) => e.session === s.id)) list.push({ session: s.id, day: s.day, scope: s.scope });
	}
	const clocks = new Map<string, number[]>();
	for (const s of o.sessions) {
		const days = clocks.get(s.scope) ?? clocks.set(s.scope, []).get(s.scope)!;
		if (days.at(-1) !== s.day) days.push(s.day);
	}
	const replacedBy = new Map<string, string>();
	for (const [next, old] of o.replaces) for (const key of o.statements.keys()) if (o.itemOf.get(key) === old) replacedBy.set(key, next);

	const members = new Set<string>(), gone = new Set<string>();
	const snapshots: Snapshot[] = [], versionEvents: VersionEvent[] = [];
	const versions = new Map<string, number>();
	const sinceVersion = new Map<string, number>();
	const appliesOf = (key: string, today: number) => {
		const scopes = new Set((evidence.get(key) ?? []).filter((e) => e.day <= today).map((e) => e.scope));
		return scopes.size === 1 ? [...scopes][0]! : "global";
	};
	const clockFor = (scope: string, today: number) => scope === "global"
		? [...new Set([...clocks.values()].flat())].filter((d) => d <= today).sort((a, b) => a - b)
		: (clocks.get(scope) ?? []).filter((d) => d <= today);
	const passes = (key: string, today: number): boolean => {
		const list = (evidence.get(key) ?? []).filter((e) => e.day <= today);
		if (list.length < 3) return false;
		const days = [...new Set(list.map((e) => e.day))];
		const span = days.at(-1)! - days[0]!;
		if (rules === "A") return span >= 7 && today - days.at(-1)! <= 60;
		if (days.length < 3 || span < 7) return false;
		const clock = clockFor(appliesOf(key, today), today);
		const at = days.map((d) => clock.filter((c) => c <= d).length);
		const all = at.slice(1).map((p, i) => p - at[i]!), gaps = rules === "Cmax" ? all : all.slice(-5);
		const line = Math.max(14, 2 * Math.max(0, ...gaps));
		return clock.length - at.at(-1)! <= line;
	};
	const newer = (key: string) => {
		const next = replacedBy.get(key);
		return next ? [...o.statements.keys()].filter((k) => o.itemOf.get(k) === next) : [];
	};

	const firstPass = new Map<string, number>();
	let dataDay = 0;
	for (let today = 0; today < HORIZON; today++) {
		const worked = [...clocks.entries()].filter(([, days]) => days.includes(today)).map(([scope]) => scope);
		if (!worked.length) continue;
		dataDay++;
		for (const key of evidence.keys()) if (!firstPass.has(key) && passes(key, today)) firstPass.set(key, dataDay);
		// Replacements: carried out once the newer one qualifies (C: at once; A: as it joins).
		for (const key of [...members]) {
			const by = newer(key).filter((k) => (evidence.get(k) ?? []).some((e) => e.day <= today));
			if (!by.length) continue;
			if (by.some((k) => members.has(k) || passes(k, today))) {
				members.delete(key); gone.add(key);
				for (const k of by) if (passes(k, today)) members.add(k);
			}
		}
		if (rules === "A") {
			for (const key of evidence.keys()) {
				if (gone.has(key)) continue;
				if (passes(key, today)) members.add(key); else members.delete(key);
			}
		}
		// Versions: every 7 data days of a clock (projects, and everywhere as their union).
		const scopes = [...new Set([...worked, "global"])];
		for (const scope of scopes) {
			const n = (sinceVersion.get(scope) ?? 0) + 1;
			sinceVersion.set(scope, n);
			if (n < SETTLE) continue;
			sinceVersion.set(scope, 0);
			const version = (versions.get(scope) ?? 0) + 1;
			versions.set(scope, version);
			const changed = new Map<string, boolean>();
			if (rules !== "A") {
				for (const key of evidence.keys()) {
					if (gone.has(key) || appliesOf(key, today) !== scope) continue;
					const want = passes(key, today) && !(replacedBy.has(key) && newer(key).some((k) => (evidence.get(k) ?? []).some((e) => e.day <= today)));
					if (want !== members.has(key)) { changed.set(key, want); if (want) members.add(key); else { members.delete(key); if (replacedBy.has(key) && !want) gone.add(key); } }
				}
			}
			snapshots.push({ scope, version, day: today, members: new Set(members), placed: new Set([...members].map((k) => `${k}@${appliesOf(k, today)}`)) });
			if (changed.size) versionEvents.push({ scope, version, day: today, changed });
		}
	}
	return { snapshots, versionEvents, firstPass };
}
