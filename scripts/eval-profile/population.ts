// The simulated people of acceptance line 1 (docs/phase3-profile/phase3-profile-spec.md, "方法"):
// who works when, which habits they have and when each one comes up. Seeded and deterministic. Only
// the user's side is generated here; what the model makes of it is model.ts.

export type Band = "sparse" | "normal" | "heavy";
export const BANDS: readonly Band[] = ["sparse", "normal", "heavy"];

/** What an item is, for scoring only: the pipeline never sees it. */
export type ItemKind =
	| "long" // one of the 3 everyday habits
	| "weekly" // comes up about once a week
	| "occasional" // comes up now and then
	| "drift-old" | "drift-new" // a tool switch: the old routine stops when the new one starts
	| "stopping" // a habit the person stops at some point
	| "pause" // stress: stops for 30-75 days, comes back, later stops for good
	| "project" // stress: a habit of a second project that sits idle for 21-60 days
	| "oneoff" // said once
	| "nonhabit" // recurs, but is not a habit (a repository fact, an incident)
	| "burst" // said in several sessions within a short stretch, then never again
	| "fact"; // background fact about the person or project
export const HABIT_KINDS: ReadonlySet<ItemKind> = new Set(["long", "weekly", "occasional", "drift-old", "drift-new", "stopping", "pause", "project"]);

export interface Item {
	id: string;
	kind: ItemKind;
	/** The project it is said in; none: the person's own, said in any of their projects. */
	scope?: string;
	/** Per-session chance it comes up (long-like kinds and non-habits). */
	freq: number;
	/** Calendar days it can come up in: [from, to). */
	from: number;
	to: number;
	/** pause: calendar days it does not come up in. */
	gap?: [number, number];
}
export interface Session { id: string; day: number; scope: string; items: string[] }
export interface Person {
	id: string;
	band: Band;
	items: Item[];
	sessions: Session[];
	vacation?: [number, number];
	/** stress: the second project's idle stretch. */
	idle?: [number, number];
	/** drift-old's key -> drift-new's key. */
	drift: [string, string];
}

export interface BandSpec { activity: number; concentration: number; sessionsPerDay: number }
export interface LowFreq { unit: "week" | "day"; chance: number }
export interface GroupSpec {
	name: string;
	bands: Record<Band, BandSpec>;
	vacationShare: number;
	vacationDays: [number, number];
	/** Per-session chance of an everyday habit, uniform in this range. */
	habitFreq: [number, number];
	/** Low-frequency habits: the chance one comes up per working week ("week") or per working day ("day"). */
	weekly: LowFreq;
	occasional: LowFreq;
	nonhabitFreq: [number, number];
	factFreq: [number, number];
	stress: boolean;
	crowded?: boolean;
}

// Fitted to the spec's numbers for rule A (#119) on train, then held fixed (README, "Calibration"):
// habitFreq is the spec's "habit p base"; the low-frequency chances and each band's spread of activity
// (concentration) are fitted. Activity means and sessions per day give the spec's active days.
const base = {
	vacationShare: 0.2, vacationDays: [21, 45] as [number, number], habitFreq: [0.25, 0.8] as [number, number],
	weekly: { unit: "day", chance: 0.15 } as LowFreq, occasional: { unit: "day", chance: 0.14 } as LowFreq,
	nonhabitFreq: [0.05, 0.2] as [number, number], factFreq: [0.05, 0.15] as [number, number], stress: false,
};
export const TRAIN_BANDS: Record<Band, BandSpec> = {
	sparse: { activity: 0.237, concentration: 40, sessionsPerDay: 1.15 },
	normal: { activity: 0.584, concentration: 20, sessionsPerDay: 1.51 },
	heavy: { activity: 0.95, concentration: 40, sessionsPerDay: 3.36 },
};
/** Held-out personas: fewer working days, more long breaks, habits from rare to constant. The spread of
 * activity is fitted to the spec's held-out numbers for rule A, like train's. */
export const HELDOUT_BANDS: Record<Band, BandSpec> = {
	sparse: { activity: 0.118, concentration: 100, sessionsPerDay: 1.17 },
	normal: { activity: 0.4, concentration: 5, sessionsPerDay: 1.91 },
	heavy: { activity: 0.675, concentration: 5, sessionsPerDay: 4.47 },
};
export const GROUPS: Record<string, GroupSpec> = {
	train: { name: "train", bands: TRAIN_BANDS, ...base },
	heldoutSeeds: { name: "heldoutSeeds", bands: TRAIN_BANDS, ...base },
	heldoutPersonas: { name: "heldoutPersonas", bands: HELDOUT_BANDS, ...base, vacationShare: 0.4, habitFreq: [0.1, 0.9], nonhabitFreq: [0.05, 0.3] },
	stress: { name: "stress", bands: TRAIN_BANDS, ...base, stress: true },
	stressHeldout: { name: "stressHeldout", bands: HELDOUT_BANDS, ...base, vacationShare: 0.4, habitFreq: [0.1, 0.9], nonhabitFreq: [0.05, 0.3], stress: true },
};
/** The seed each group's people are drawn from: held-out seeds share train's settings only. */
export const GROUP_SEEDS: Record<string, number> = { train: 1, heldoutSeeds: 7001, heldoutPersonas: 9001, stress: 1, stressHeldout: 9001 };

export const HORIZON = 240;

/** mulberry32: small, fast, and the same everywhere. */
export function rng(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
export const uniform = (r: () => number, [lo, hi]: [number, number]) => lo + (hi - lo) * r();
export const int = (r: () => number, lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
function poisson(r: () => number, mean: number): number {
	const l = Math.exp(-mean);
	let k = 0, p = 1;
	do { k++; p *= r(); } while (p > l);
	return k - 1;
}
function gamma(r: () => number, shape: number): number {
	if (shape < 1) return gamma(r, shape + 1) * r() ** (1 / shape);
	const d = shape - 1 / 3, c = 1 / Math.sqrt(9 * d);
	for (;;) {
		let x: number, v: number;
		do { const u1 = r(), u2 = r(); x = Math.sqrt(-2 * Math.log(u1 || 1e-12)) * Math.cos(2 * Math.PI * u2); v = 1 + c * x; } while (v <= 0);
		v = v * v * v;
		const u = r();
		if (u < 1 - 0.0331 * x ** 4 || Math.log(u) < 0.5 * x * x + d * (1 - v + Math.log(v))) return d * v;
	}
}
export function shuffle<T>(r: () => number, list: readonly T[]): T[] {
	const out = [...list];
	for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [out[i], out[j]] = [out[j]!, out[i]!]; }
	return out;
}
/** Beta(mean, concentration). */
function beta(r: () => number, mean: number, concentration: number): number {
	const a = gamma(r, mean * concentration), b = gamma(r, (1 - mean) * concentration);
	return a / (a + b);
}

/** One person of a band and group, from a seed. */
export function person(group: GroupSpec, band: Band, seed: number, index: number): Person {
	const r = rng((seed * 1_000_003 + index * 7919 + BANDS.indexOf(band) * 104_729) >>> 0);
	const spec = group.bands[band];
	const activity = Math.min(0.99, beta(r, spec.activity, spec.concentration));
	const vacation: [number, number] | undefined = r() < group.vacationShare ? (() => {
		const length = int(r, group.vacationDays[0], group.vacationDays[1]);
		const start = int(r, 30, HORIZON - length - 30);
		return [start, start + length] as [number, number];
	})() : undefined;
	const items: Item[] = [];
	let n = 0;
	const add = (kind: ItemKind, freq: number, from = 0, to = HORIZON, scope?: string, extra: Partial<Item> = {}) => {
		const item: Item = { id: `${kind}${n++}`, kind, freq, from, to, ...(scope ? { scope } : {}), ...extra };
		items.push(item);
		return item;
	};
	const crowded = !!group.crowded;
	for (let i = 0; i < (crowded ? 8 : 3); i++) add("long", uniform(r, group.habitFreq));
	for (let i = 0; i < (crowded ? 3 : 1); i++) add("weekly", 0);
	for (let i = 0; i < (crowded ? 3 : 1); i++) add("occasional", 0);
	const switchAt = int(r, 60, 180);
	const old = add("drift-old", uniform(r, group.habitFreq), 0, switchAt), next = add("drift-new", uniform(r, group.habitFreq), switchAt, HORIZON);
	add("stopping", uniform(r, group.habitFreq), 0, int(r, 60, 200));
	for (let i = 0; i < 10; i++) add("oneoff", 0);
	for (let i = 0; i < 3; i++) add("nonhabit", uniform(r, group.nonhabitFreq));
	for (let i = 0; i < 2; i++) { const at = int(r, 10, HORIZON - 20); add("burst", 0, at, at + int(r, 7, 14)); }
	for (let i = 0; i < (crowded ? 6 : 2); i++) add("fact", uniform(r, group.factFreq));
	let idle: [number, number] | undefined;
	if (group.stress) {
		const pauseFrom = int(r, 40, 110), pause = int(r, 30, 75);
		add("pause", uniform(r, [Math.max(0.3, group.habitFreq[0]), group.habitFreq[1]]), 0, Math.min(HORIZON, pauseFrom + pause + int(r, 20, 50)), undefined, { gap: [pauseFrom, pauseFrom + pause] });
		const idleFrom = int(r, 60, 150);
		idle = [idleFrom, idleFrom + int(r, 21, 60)];
		add("project", uniform(r, group.habitFreq), 0, HORIZON, "/q");
	}

	// Days and sessions. The second project, where there is one, gets a share of the working days.
	const sessions: Session[] = [];
	for (let day = 0; day < HORIZON; day++) {
		if (vacation && day >= vacation[0] && day < vacation[1]) continue;
		if (r() >= activity) continue;
		const count = 1 + poisson(r, spec.sessionsPerDay - 1);
		for (let k = 0; k < count; k++) {
			const scope = idle && !(day >= idle[0] && day < idle[1]) && r() < 0.3 ? "/q" : "/p";
			sessions.push({ id: `${band[0]}${index}d${day}k${k}`, day, scope, items: [] });
		}
	}
	// What comes up in each session.
	const mention = (session: Session, item: Item) => session.items.push(item.id);
	for (const item of items) {
		const open = sessions.filter((s) => (!item.scope || s.scope === item.scope) && s.day >= item.from && s.day < item.to && !(item.gap && s.day >= item.gap[0] && s.day < item.gap[1]));
		if (item.kind === "weekly" || item.kind === "occasional") {
			const { unit, chance } = item.kind === "weekly" ? group.weekly : group.occasional;
			const span = unit === "week" ? 7 : 1;
			for (let at = 0; at < HORIZON; at += span) {
				const these = open.filter((s) => s.day >= at && s.day < at + span);
				if (these.length && r() < chance) mention(these[Math.floor(r() * these.length)]!, item);
			}
		} else if (item.kind === "oneoff") {
			if (open.length) mention(open[Math.floor(r() * open.length)]!, item);
		} else if (item.kind === "burst") {
			const these = open.filter((s) => s.day >= item.from && s.day < item.to);
			const times = int(r, 3, 5);
			for (const s of shuffle(r, these).slice(0, times)) mention(s, item);
		} else {
			for (const s of open) if (r() < item.freq) mention(s, item);
		}
	}
	return { id: `${group.name}-${band}-${index}`, band, items, sessions, ...(vacation ? { vacation } : {}), ...(idle ? { idle } : {}), drift: [old.id, next.id] };
}
