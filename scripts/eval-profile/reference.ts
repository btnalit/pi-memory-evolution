// The rules as the spec writes them, applied straight to the observed evidence: #119's rule (A) and the
// settled one (C). Independent of src/: they say what the code should do, so a gap between them and
// the real code is the code's, and a gap between them and the spec's numbers is the simulation's.
import { blockEchoes, hash, type BlockEcho, type Fidelity, type Observed } from "./model.ts";
import { HORIZON, rng } from "./population.ts";

/** Cmax: C with the first draft's exit ruler, the longest of every gap rather than of the last few (the
 * spec's "C D3 Kcal7 abs max(14,2x max gap)" run in profile-main.json), to place a spec number that
 * came from that run. */
export type Rules = "A" | "C" | "Cmax";
/** Who is in the profile when a clock settles a version; `placed`: each of them as `key@applies`;
 * `resident`: those of them in the resident block at the end of that day (not out on probe). */
export interface Snapshot { scope: string; version: number; day: number; members: Set<string>; placed?: Set<string>; resident?: Set<string> }
/** One session's resident block as it was fixed when the session started: the patterns in it, and the
 * members left out because they were out on probe. */
export interface Block { session: string; day: number; scope: string; keys: Set<string>; probing: Set<string> }
export interface Timeline {
	snapshots: Snapshot[];
	versionEvents: VersionEvent[];
	/** Diagnostics: the person's data day (1-based) each pattern first passed the entry rule on. */
	firstPass?: Map<string, number>;
	/** Versions undone one version later with nothing left over, measured on the real store: [whole, tried]. */
	undo?: [number, number];
	/** Acceptance line 2: each session's block, in order. */
	blocks?: Block[];
	/** Acceptance line 2: how many times each pattern went out on probe. */
	probes?: Map<string, number>;
	/** F18: how many times a member went out on probe instead of leaving, how many of those were put back
	 * before their clock's next version, and how many left at it (the rest stayed on what counts). */
	withdrawals?: { out: number; putBack: number; leftNext: number };
}
/** Acceptance line 2 (spec section 7): the resident block, its echo and the probe, run over the same
 * evidence. `probeEvery` 0: the probe off, the control. Put back as the code does it (T8 convention 3): the
 * evidence is known once the dream has read the session, so the member is back from the first session
 * after that day's dream. */
export interface Dynamic { probeEvery: number; echo: BlockEcho; fidelity: Fidelity; seed: number; f18?: F18 }
/** F18 (architecture rev 166): a member the block showed that would leave only because F17 set its evidence
 * aside goes out on probe instead, from the settlement day; with the probe off it leaves as before. What F17 set
 * aside: the person's own sayings in sessions that showed it with no words found, and the block's echo the
 * quote check caught that the habit call did not mark as the assistant's (it marks a share `speaker`). */
export interface F18 { speaker: number }
/** A version that changed something, for the undo measure: its records and their membership after it. */
export interface VersionEvent { scope: string; version: number; day: number; changed: Map<string, boolean> }

const SETTLE = 7;
/** C's exit ruler looks at this many of the latest gaps: spec section 3, 6 since 2026-12-21, 5 before. Written down
 * here rather than taken from the code, which these rules are there to check; the test holds the two together. */
export const RECENT_GAPS = 6;
/** F17, as `countsIn` and `vouched` rule in the code. `inBlock`: the session showed the block; `found`: the
 * person's own words for it were found there (a quote); `shown`: that block showed this line, or the line it
 * replaces. Such evidence counts only when found; a pattern with any `inBlock` evidence comes in only when
 * some of it was found. */
interface Evidence { session: string; day: number; scope: string; inBlock?: true; found?: true; shown?: true }

export function evaluate(o: Observed, rules: Rules, dynamic?: Dynamic, recentGaps = RECENT_GAPS): Timeline {
	// What each pattern rests on, day by day: records it was cited for and not marked the assistant's.
	const evidence = new Map<string, Evidence[]>();
	for (const s of o.sessions) for (const b of s.bullets) {
		if (!b.pattern || b.assistant) continue;
		const list = evidence.get(b.pattern) ?? evidence.set(b.pattern, []).get(b.pattern)!;
		if (!list.some((e) => e.session === s.id)) list.push({ session: s.id, day: s.day, scope: s.scope });
	}
	// An echo counted as the person's: kept in day order, as the rules read the list in that order.
	const addEvidence = (key: string, e: Evidence) => {
		const list = evidence.get(key) ?? evidence.set(key, []).get(key)!;
		if (list.some((x) => x.session === e.session)) return;
		const at = list.findIndex((x) => x.day > e.day);
		if (at < 0) list.push(e); else list.splice(at, 0, e);
	};
	const clocks = new Map<string, number[]>();
	for (const s of o.sessions) {
		const days = clocks.get(s.scope) ?? clocks.set(s.scope, []).get(s.scope)!;
		if (days.at(-1) !== s.day) days.push(s.day);
	}
	const replacedBy = new Map<string, string>();
	for (const [next, old] of o.replaces) for (const key of o.statements.keys()) if (o.itemOf.get(key) === old) replacedBy.set(key, next);

	const members = new Set<string>(), gone = new Set<string>();
	const replaces = new Map<string, string[]>();
	for (const [old, next] of replacedBy) for (const key of o.statements.keys()) if (o.itemOf.get(key) === next) (replaces.get(key) ?? replaces.set(key, []).get(key)!).push(old);
	/** The evidence a pattern is counted on now (F17): in a session that showed it, or what it replaces, only
	 * what the person's words were found for, member or not. */
	const counted = (key: string): Evidence[] => (evidence.get(key) ?? []).filter((e) => !e.inBlock || e.found || !e.shown);
	/** F18: what the pattern would be counted on without F17, the echo F17 caught included. */
	const hidden = new Map<string, Evidence[]>();
	const unfiltered = (key: string): Evidence[] => {
		const own = evidence.get(key) ?? [], sessions = new Set(own.map((e) => e.session));
		return [...own, ...(hidden.get(key) ?? []).filter((e) => !sessions.has(e.session))].sort((a, b) => a.day - b.day);
	};
	/** Coming in on sessions that showed the block takes the person's words found at least once (F17 convention 5). */
	const vouched = (key: string, today: number): boolean => {
		const list = counted(key).filter((e) => e.day <= today);
		return !list.some((e) => e.inBlock) || list.some((e) => e.inBlock && e.found);
	};
	/** In a session with a block of `keys`: each pattern said there has the person's words found with chance `keep`. */
	const mark = (s: { id: string }, keys: ReadonlySet<string>, keep: number, seed: number) => {
		if (keep >= 1 || !keys.size) return;
		for (const [key, list] of evidence) {
			const e = list.find((x) => x.session === s.id);
			if (!e) continue;
			e.inBlock = true;
			if (rng(hash(`${seed}|${o.person.id}|${s.id}|${key}|keep`))() < keep) e.found = true;
			if (keys.has(key) || (replaces.get(key) ?? []).some((k) => keys.has(k))) e.shown = true;
		}
	};
	const snapshots: Snapshot[] = [], versionEvents: VersionEvent[] = [];
	const versions = new Map<string, number>();
	const sinceVersion = new Map<string, number>();
	const appliesOf = (key: string, today: number, view = counted) => {
		const scopes = new Set(view(key).filter((e) => e.day <= today).map((e) => e.scope));
		return scopes.size === 1 ? [...scopes][0]! : "global";
	};
	const clockFor = (scope: string, today: number) => scope === "global"
		? [...new Set([...clocks.values()].flat())].filter((d) => d <= today).sort((a, b) => a - b)
		: (clocks.get(scope) ?? []).filter((d) => d <= today);
	const passes = (key: string, today: number, view = counted): boolean => {
		const list = view(key).filter((e) => e.day <= today);
		if (list.length < 3) return false;
		const days = [...new Set(list.map((e) => e.day))];
		const span = days.at(-1)! - days[0]!;
		if (rules === "A") return span >= 7 && today - days.at(-1)! <= 60;
		if (days.length < 3 || span < 7) return false;
		const clock = clockFor(appliesOf(key, today, view), today);
		const at = days.map((d) => clock.filter((c) => c <= d).length);
		const all = at.slice(1).map((p, i) => p - at[i]!), gaps = rules === "Cmax" ? all : all.slice(-recentGaps);
		const line = Math.max(14, 2 * Math.max(0, ...gaps));
		return clock.length - at.at(-1)! <= line;
	};
	/** A pattern not in the profile coming in: it qualifies, on evidence the person vouched for (F17). */
	const joins = (key: string, today: number): boolean => passes(key, today) && vouched(key, today);
	const newer = (key: string) => {
		const next = replacedBy.get(key);
		return next ? [...o.statements.keys()].filter((k) => o.itemOf.get(k) === next) : [];
	};

	// The block and the probe (acceptance line 2 only): where each member applies as its clock last settled it,
	// and each clock's probe as T8 keeps it (`settleProbe`).
	const placedAt = new Map<string, string>(), probe = new Map<string, { streak: Map<string, number>; probing: Map<string, number> }>();
	const blocks: Block[] = [], probes = new Map<string, number>();
	const withdrawals = { out: 0, putBack: 0, leftNext: 0 }, withdrawnOn = new Map<string, number>();
	const outOnProbe = (key: string, today: number) => { const at = placedAt.get(key) ?? appliesOf(key, today); return probe.get(at)?.probing.has(key) ? at : undefined; };
	const sessionsOn = new Map<number, typeof o.sessions>();
	if (dynamic) for (const s of o.sessions) (sessionsOn.get(s.day) ?? sessionsOn.set(s.day, []).get(s.day)!).push(s);

	const firstPass = new Map<string, number>();
	let dataDay = 0;
	for (let today = 0; today < HORIZON; today++) {
		const worked = [...clocks.entries()].filter(([, days]) => days.includes(today)).map(([scope]) => scope);
		if (!worked.length) continue;
		dataDay++;
		// Each session's block, fixed at its start: the members that apply there, less those out on probe;
		// what it shows and the person does not say may come back as an echo.
		if (dynamic) for (const s of sessionsOn.get(today) ?? []) {
			const keys = new Set<string>(), probing = new Set<string>();
			for (const key of members) {
				const at = placedAt.get(key) ?? appliesOf(key, today);
				if (at !== "global" && at !== s.scope) continue;
				if (outOnProbe(key, today)) probing.add(key); else keys.add(key);
			}
			blocks.push({ session: s.id, day: today, scope: s.scope, keys, probing });
			// F17's price: in a session with a block, the person's own words are found with chance `keep` (`counted`,
			// `vouched`). An echo the speaker check misses passes as theirs (the quote check's residual).
			const keep = dynamic.echo.keep ?? 1;
			mark(s, keys, keep, dynamic.seed);
			for (const b of blockEchoes(o, dynamic.seed, s, keys, dynamic.fidelity, dynamic.echo)) {
				if (b.pattern && !b.assistant) addEvidence(b.pattern, { session: s.id, day: today, scope: s.scope, ...(keep < 1 ? { inBlock: true as const, found: true as const } : {}) });
				else if (b.pattern && dynamic.f18 && keep < 1 && rng(hash(`${dynamic.seed}|${o.person.id}|${s.id}|${b.pattern}|speaker`))() >= dynamic.f18.speaker)
					(hidden.get(b.pattern) ?? hidden.set(b.pattern, []).get(b.pattern)!).push({ session: s.id, day: today, scope: s.scope, inBlock: true, shown: true });
			}
		}
		for (const key of evidence.keys()) if (!firstPass.has(key) && joins(key, today)) firstPass.set(key, dataDay);
		// Replacements: carried out once the newer one qualifies (C: at once; A: as it joins).
		for (const key of [...members]) {
			const by = newer(key).filter((k) => (evidence.get(k) ?? []).some((e) => e.day <= today));
			if (!by.length) continue;
			if (by.some((k) => members.has(k) || joins(k, today))) {
				members.delete(key); gone.add(key);
				for (const k of by) if (joins(k, today)) members.add(k);
			}
		}
		if (rules === "A") {
			for (const key of evidence.keys()) {
				if (gone.has(key)) continue;
				if (members.has(key) ? passes(key, today) : joins(key, today)) members.add(key); else members.delete(key);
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
			const changed = new Map<string, boolean>(), withdrawn = new Set<string>();
			// F18's outcome: one it took out at an earlier version of this clock, still out, either leaves now or stays.
			const settling = [...withdrawnOn].filter(([k, on]) => on < today && (placedAt.get(k) ?? appliesOf(k, today)) === scope).map(([k]) => k);
			if (rules !== "A") {
				for (const key of evidence.keys()) {
					if (gone.has(key) || appliesOf(key, today) !== scope) continue;
					const replaced = replacedBy.has(key) && newer(key).some((k) => (evidence.get(k) ?? []).some((e) => e.day <= today));
					const want = (members.has(key) ? passes(key, today) : joins(key, today)) && !replaced;
					// F18: leaving only because F17 set its evidence aside: out on probe instead, if not out already.
					if (!want && members.has(key) && !replaced && dynamic?.f18 && dynamic.probeEvery && (dynamic.echo.keep ?? 1) < 1
						&& !outOnProbe(key, today) && passes(key, today, unfiltered)) { withdrawn.add(key); continue; }
					if (want !== members.has(key)) { changed.set(key, want); if (want) members.add(key); else { members.delete(key); if (replacedBy.has(key) && !want) gone.add(key); } }
				}
			}
			for (const k of settling) { if (!members.has(k)) withdrawals.leftNext++; withdrawnOn.delete(k); }
			snapshots.push({ scope, version, day: today, members: new Set(members), placed: new Set([...members].map((k) => `${k}@${appliesOf(k, today)}`)) });
			if (changed.size) versionEvents.push({ scope, version, day: today, changed });
			if (dynamic) {
				// The clock's members as this version leaves them, each where it now applies; then its probe.
				const here = [...members].filter((k) => appliesOf(k, today) === scope).sort();
				for (const k of here) placedAt.set(k, scope);
				const was = probe.get(scope) ?? { streak: new Map(), probing: new Map() }, next = { streak: new Map<string, number>(), probing: new Map<string, number>() };
				if (dynamic.probeEvery) for (const k of here) {
					const n = was.streak.get(k);
					if (was.probing.has(k)) next.probing.set(k, was.probing.get(k)!);
					else if (withdrawn.has(k)) { next.probing.set(k, today); probes.set(k, (probes.get(k) ?? 0) + 1); withdrawals.out++; withdrawnOn.set(k, today); }
					else if (n === undefined) next.streak.set(k, 0);
					else if (n + 1 >= dynamic.probeEvery) { next.probing.set(k, today); probes.set(k, (probes.get(k) ?? 0) + 1); }
					else next.streak.set(k, n + 1);
				}
				probe.set(scope, next);
			}
		}
		if (!dynamic) continue;
		// After the dream: a member out on probe that the person said again in a session of a later day than
		// the one it went out on is back from the next session (T8 convention 3).
		for (const [scope, p] of probe) for (const [k, since] of [...p.probing]) {
			if (!members.has(k) || (placedAt.get(k) ?? appliesOf(k, today)) !== scope) continue;
			if (counted(k).some((e) => e.day > since && e.day <= today)) { p.probing.delete(k); if (withdrawnOn.delete(k)) withdrawals.putBack++; }
		}
		for (const snap of snapshots) if (snap.day === today) snap.resident = new Set([...snap.members].filter((k) => !outOnProbe(k, today)));
	}
	return { snapshots, versionEvents, firstPass, ...(dynamic ? { blocks, probes } : {}), ...(dynamic?.f18 ? { withdrawals } : {}) };
}
