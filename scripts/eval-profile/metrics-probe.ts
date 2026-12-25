// Acceptance line 2's measures (spec section 7, "撤出探测"; design doc, T8 convention 9), from each
// session's resident block and the block at each version (a Timeline run with `Dynamic`, from the
// reference rules or the real code) and what the person really does (population.ts). Names follow the
// spec's data file, docs/phase3-profile/data/dyn-probe.json.
import { interval, round } from "./bootstrap.ts";
import type { Observed } from "./model.ts";
import type { Item } from "./population.ts";
import type { Block, Timeline } from "./reference.ts";

/** Habits that stop: once stopped they should leave the block. */
const ENDED = new Set(["stopping", "drift-old", "pause"]);
/** The everyday habits that last: they should stay in it. */
const LONG = "long";
/** The ones that last but come up weekly or now and then. T8 convention 9 left them out; they are the ones whose
 * absences reach the exit ruler, so every exit of a lasting habit with the probe off is theirs (follow-up F16). */
const LOW = new Set(["weekly", "occasional"]);
/** The same count over a kind of habit: habits, data days since each was first in the block, days out, exits. */
export interface Lasting { habits: number; days: number; out: number; exits: number }

/** One person's counts; kept per person so a person-level bootstrap can be drawn over them. */
export interface ProbePerson {
	/** Ended habits in the block at the version they stopped in, and of them still in 4 versions on;
	 * `measurable`: of them, those whose person has 4 more versions. */
	ended: number; stillIn: number; measurable: number;
	/** Data days from the stop until it left the block for good, for each ended habit that did. */
	exitLag: number[];
	long: number; everIn: number;
	/** Over the long habits' data days since each was first in: days out (the day's first session it
	 * applies in did not show it), and of them the days it was out on probe and the person said it
	 * again that day (in under the spec's same-day reading). */
	days: number; out: number; outSaidAgain: number;
	/** Over the versions since each long habit was first in the block: versions it was out of it then. */
	versions: number; versionsOut: number;
	exits: number; probes: number;
	/** The low-frequency habits that last, counted as the everyday ones above. */
	low: Lasting;
	/** Ended habits by the profile's list, not the block: one can be in the profile and out of the block. In it
	 * at the version they stopped in, of them those with 4 more versions and those still in then, and the data days
	 * from the stop to the version that took it out for good. `inBlock`: of the measurable ones, those in the block
	 * 4 versions on, which `stillIn` above does not hold for one that was out on probe when it stopped and came
	 * back. `later`: of those with 6 more versions, the ones in the block at any version from the 6th on. */
	listed: { ended: number; stillIn: number; measurable: number; lag: number[]; inBlock: number; later: { of: number; inBlock: number } };
	/** Of `listed`, the habits that had one unusually long break before they stopped (line 1's failing figure). */
	paused: { measurable: number; stillIn: number; inBlock: number };
	/** Each lasting habit that was in the profile, from the first version that held it (`Dynamic.again`). */
	joined: Joined[];
}
/** One of them: whether its person has 4 more versions, and, when the block came to show it, the days and data
 * days from that version to the first session that did. */
export interface Joined { measurable: boolean; shown?: { days: number; dataDays: number; versions: number } }

/** Is the item in this block (a habit kept as two patterns is in when either is)? */
const shows = (o: Observed, keys: Set<string>, item: string) => { for (const k of keys) if (o.itemOf.get(k) === item) return true; return false; };

export function scoreProbe(o: Observed, timeline: Timeline): ProbePerson {
	const blocks = timeline.blocks ?? [];
	const global = timeline.snapshots.filter((s) => s.scope === "global");
	const versionOn = (day: number) => global.filter((s) => s.day <= day).length;
	const p: ProbePerson = { ended: 0, stillIn: 0, measurable: 0, exitLag: [], long: 0, everIn: 0, days: 0, out: 0, outSaidAgain: 0, versions: 0, versionsOut: 0, exits: 0, probes: 0, low: { habits: 0, days: 0, out: 0, exits: 0 },
		listed: { ended: 0, stillIn: 0, measurable: 0, lag: [], inBlock: 0, later: { of: 0, inBlock: 0 } }, paused: { measurable: 0, stillIn: 0, inBlock: 0 }, joined: [] };
	// The day's first session that an item can show in: its own project's, or any.
	const firstOfDay = (item: Item): Block[] => {
		const out: Block[] = [];
		for (const b of blocks) if ((!item.scope || b.scope === item.scope) && out.at(-1)?.day !== b.day) out.push(b);
		return out;
	};
	// Said by the person that day: a record of theirs cited for one of its patterns (an echo marked as the
	// assistant's is not theirs).
	const saidOn = (item: string) => {
		const days = new Set<number>();
		for (const s of o.sessions) for (const b of s.bullets) if (b.item === item && b.pattern && !b.assistant) days.add(s.day);
		return days;
	};
	for (const item of o.person.items) {
		if (ENDED.has(item.kind)) {
			const stopped = versionOn(item.to - 1);
			if (stopped >= 1 && shows(o, global[stopped - 1]!.members, item.id)) {
				const later = global[stopped - 1 + 4], all = timeline.snapshots;
				p.listed.ended++;
				if (later) for (const into of item.kind === "pause" ? [p.listed, p.paused] : [p.listed]) {
					into.measurable++;
					if (shows(o, later.members, item.id)) into.stillIn++;
					if (shows(o, later.resident ?? new Set(), item.id)) into.inBlock++;
				}
				const sixth = global.slice(stopped - 1 + 6);
				if (sixth.length) { p.listed.later.of++; if (sixth.some((s) => shows(o, s.resident ?? new Set(), item.id))) p.listed.later.inBlock++; }
				const out = all.findLastIndex((s) => shows(o, s.members, item.id)) + 1;
				if (out < all.length) p.listed.lag.push(firstOfDay(item).filter((b) => b.day >= item.to && b.day <= all[out]!.day).length);
			}
			if (stopped < 1 || !shows(o, global[stopped - 1]!.resident ?? new Set(), item.id)) continue;
			p.ended++;
			const later = global[stopped - 1 + 4];
			if (later) { p.measurable++; if (shows(o, later.resident ?? new Set(), item.id)) p.stillIn++; }
			// Left for good: the first data day after the stop from which no day shows it again.
			const days = firstOfDay(item).filter((b) => b.day >= item.to);
			let last = -1;
			days.forEach((b, i) => { if (shows(o, b.keys, item.id)) last = i; });
			if (last < days.length - 1) p.exitLag.push(last + 2);
		}
		if (item.kind === LONG || LOW.has(item.kind)) {
			const from = timeline.snapshots.find((s) => shows(o, s.members, item.id))?.day;
			if (from !== undefined) {
				const days = firstOfDay(item).map((b) => b.day), shown = blocks.find((b) => shows(o, b.keys, item.id))?.day;
				p.joined.push({ measurable: global.length - versionOn(from) >= 4,
					...(shown === undefined ? {} : { shown: { days: shown - from, dataDays: days.filter((d) => d > from && d <= shown).length, versions: versionOn(shown - 1) - versionOn(from) } }) });
			}
		}
		if (LOW.has(item.kind)) {
			p.low.habits++;
			const days = firstOfDay(item).map((b) => shows(o, b.keys, item.id)), first = days.indexOf(true);
			if (first >= 0) for (let i = first; i < days.length; i++) { p.low.days++; if (!days[i]) { p.low.out++; if (days[i - 1]) p.low.exits++; } }
		}
		if (item.kind !== LONG) continue;
		p.long++;
		for (const [key, n] of timeline.probes ?? []) if (o.itemOf.get(key) === item.id) p.probes += n;
		const days = firstOfDay(item);
		const first = days.findIndex((b) => shows(o, b.keys, item.id));
		if (first < 0) continue;
		p.everIn++;
		const said = saidOn(item.id);
		let wasIn = true;
		for (const b of days.slice(first)) {
			p.days++;
			const isIn = shows(o, b.keys, item.id);
			if (!isIn) {
				p.out++;
				if (shows(o, b.probing, item.id) && said.has(b.day)) p.outSaidAgain++;
				if (wasIn) p.exits++;
			}
			wasIn = isIn;
		}
		const firstVersion = global.findIndex((s) => shows(o, s.resident ?? new Set(), item.id));
		if (firstVersion >= 0) for (const s of global.slice(firstVersion)) { p.versions++; if (!shows(o, s.resident ?? new Set(), item.id)) p.versionsOut++; }
	}
	return p;
}

const ratio = (a: number, b: number) => (b ? round(a / b) : null);
const median = (list: number[]) => { if (!list.length) return null; const s = [...list].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]!; };
const sum = (people: ProbePerson[], f: (p: ProbePerson) => number) => people.reduce((n, p) => n + f(p), 0);
/** Every lasting habit, everyday or not: what the line's "true habits" are once F16 is counted in. */
const all = (p: ProbePerson): Lasting => ({ habits: p.long + p.low.habits, days: p.days + p.low.days, out: p.out + p.low.out, exits: p.exits + p.low.exits });
/** `--again` (run.ts): the lasting habits that were in the profile, how many of them the block came to show, the same
 * over those whose person has 4 more versions, and how long that took: median, and the 9th of 10. */
export function summaryAgain(people: ProbePerson[]) {
	const list = people.flatMap((p) => p.joined), late = list.filter((j) => j.measurable), shown = list.flatMap((j) => j.shown ?? []);
	const spread = (of: (s: NonNullable<Joined["shown"]>) => number) => { const s = shown.map(of).sort((a, b) => a - b); return s.length ? [s[Math.floor(s.length / 2)]!, s[Math.floor(s.length * 0.9)]!] : null; };
	return { inProfile: list.length, inBlock: ratio(shown.length, list.length), with4MoreVersions: late.length, inBlockOfThose: ratio(late.filter((j) => j.shown).length, late.length),
		days: spread((s) => s.days), dataDays: spread((s) => s.dataDays), versions: spread((s) => s.versions) };
}
/** `detail`: every lasting habit and the low-frequency ones too (F16), and the ended ones by the profile's list. Left out by default, so the files written
 * before it still come out byte for byte. */
export function summaryProbe(people: ProbePerson[], detail = false) {
	const days = sum(people, (p) => p.days);
	return {
		users: people.length,
		endedResident: sum(people, (p) => p.ended),
		// The spec counts one whose person has no 4 more versions as gone; the share among those that have them is beside it.
		endedStillInAfter4Versions: ratio(sum(people, (p) => p.stillIn), sum(people, (p) => p.ended)),
		endedStillInCI: interval(people, (p) => p.stillIn, (p) => p.ended),
		endedStillInMeasurable: ratio(sum(people, (p) => p.stillIn), sum(people, (p) => p.measurable)),
		endedExitLagMedDataDays: median(people.flatMap((p) => p.exitLag)),
		longEverResident: ratio(sum(people, (p) => p.everIn), sum(people, (p) => p.long)),
		longOutAfterFirstIn: ratio(sum(people, (p) => p.versionsOut), sum(people, (p) => p.versions)),
		longExitsPerHabit: ratio(sum(people, (p) => p.exits), sum(people, (p) => p.long)),
		probesPerItem: ratio(sum(people, (p) => p.probes), sum(people, (p) => p.long)),
		// T8 convention 9: a data day is out when its first session's block lacks the habit; beside it the
		// spec's same-day reading, where a day the person said it again counts as in.
		longDaysOut: ratio(sum(people, (p) => p.out), days),
		longDaysOutCI: interval(people, (p) => p.out, (p) => p.days),
		longDaysOutSameDay: ratio(sum(people, (p) => p.out - p.outSaidAgain), days),
		...(detail ? {
			lastingDaysOut: ratio(sum(people, (p) => all(p).out), sum(people, (p) => all(p).days)),
			lastingDaysOutCI: interval(people, (p) => all(p).out, (p) => all(p).days),
			lastingExitsPerHabit: ratio(sum(people, (p) => all(p).exits), sum(people, (p) => all(p).habits)),
			lowDaysOut: ratio(sum(people, (p) => p.low.out), sum(people, (p) => p.low.days)),
			lowDaysOutCI: interval(people, (p) => p.low.out, (p) => p.low.days),
			lowExitsPerHabit: ratio(sum(people, (p) => p.low.exits), sum(people, (p) => p.low.habits)),
			listedEnded: sum(people, (p) => p.listed.ended),
			listedStillInMeasurable: ratio(sum(people, (p) => p.listed.stillIn), sum(people, (p) => p.listed.measurable)),
			listedStillInMeasurableCI: interval(people, (p) => p.listed.stillIn, (p) => p.listed.measurable),
			listedExitLagMedDataDays: median(people.flatMap((p) => p.listed.lag)),
			// Every ended habit that was in the profile, whether the block showed it or it was out on probe when it
			// stopped; the line's own figure (above) is over the ones the block showed then.
			listedInBlock: { of: sum(people, (p) => p.listed.measurable), after4: ratio(sum(people, (p) => p.listed.inBlock), sum(people, (p) => p.listed.measurable)),
				ci: interval(people, (p) => p.listed.inBlock, (p) => p.listed.measurable),
				from6: { of: sum(people, (p) => p.listed.later.of), inBlock: sum(people, (p) => p.listed.later.inBlock) } },
			paused: { of: sum(people, (p) => p.paused.measurable), listed: ratio(sum(people, (p) => p.paused.stillIn), sum(people, (p) => p.paused.measurable)),
				inBlock: ratio(sum(people, (p) => p.paused.inBlock), sum(people, (p) => p.paused.measurable)) },
		} : {}),
	};
}
