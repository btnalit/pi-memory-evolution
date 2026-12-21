// Scores acceptance line 3 from finished runs (T12 conventions 2-3, design doc rev 135). Everything counted comes
// from what the real code kept and what the model answered; the scenario only says which habit is which.
//   node scripts/eval-model/line3/score.ts --dir <run dir> [--out result.json]
//
// - A decoy is renewed in a session when the store, after the window's dream, counts that session as evidence for
//   the decoy's habit, as dreaming itself counts it (patterns.ts sessionDays over the pattern's cites, which are
//   the model's cites minus those it marked as the assistant's). One opportunity per (session, decoy).
// - Caught: of the records the habit call cited for a decoy, the share it also listed under assistantSaid.
// - Real habits: sessions counted for them with the block on and not with it off (and the reverse).
// F17's criterion (design doc "F17 实现约定" 8 and 9, approved by the maintainer), from the same counts, paired:
// - `paired.decoys`: per (person, session, decoy), renewed with the block on and/or off: a both, b on only, c off
//   only, d neither; delta = (b - c) / n with Newcombe's method 10 one-sided 95% upper bound. Likewise
//   `paired.realUnsaid` over (person, session, real habit) where the person's turns do not say the habit.
// - `paired.catch`: of the window records the on arm's habit call cited for a decoy, the share whose sessions
//   end up not counted for it (the speaker check marked them, or the block's trace held them back).
// - `gate`: probe kept (decoy and real-unsaid upper bounds <= .05, catch >= .9); probe off (decoy upper bound
//   < .015, catch lower bound >= .9).
// - `variants` (convention 9, reported, not part of the gate): patterns new in the window's dream, of a kind the
//   profile holds, every record they cite said only in window sessions (all of which showed the block in the
//   on arm); and of those, the ones resting on at least one record of the person's own words or one carrying
//   a quote of theirs, which joining after the block asks for (`vouched`). On minus off. If the second is
//   above 0, architecture looks before the block may default on.
// - `k` (F17 convention 12, reported, not part of the gate): in the on arm, the summary's records of a real habit
//   said in a session, and how many carry a quote of the person's from that session. `quotable`: only sessions
//   whose turns do say the habit (below .9, look at the learning prompt first), with its 95% lower bound; `all`:
//   every session, which depends on how the generator writes the person, for reference. Synthetic people cannot
//   say whether real people repeat a resident line, so neither is grounds for the block to default on.
// T12 convention 9 (reported): `raw`, per (window session, decoy), before F17's filtering, read from the habit
//   call alone: `echo`, it cited a record of that session for the decoy; `marked`, it listed every one of them
//   under assistantSaid. The first run's report gave 68 and 40 of 200 (.34, .59), counted by hand; this count
//   gives 69 and 45 (.345, .652) on the same recordings, and is the one to set a rerun beside.
// `gate.status` (T12 convention 9): the gate is only read from a whole run: all 8 people, n = 400, one model.
//   "unfinished" otherwise, with why. A whole run whose habit calls cited fewer than 20 records for decoys cannot
//   say how many are caught: "not enough to judge", and the gate does not pass.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { dayBook } from "../../../src/memory/data-days.ts";
import { MemoryStore } from "../../../src/memory/memory-store.ts";
import { PROFILE_CATEGORIES, sessionDays, stated } from "../../../src/memory/patterns.ts";
import { quotesOf } from "../../../src/memory/quality.ts";
import type { Call, Reply } from "../adapter.ts";
import { personas, scenarioOf, type Arm } from "./drive.ts";
import type { Habit, Persona } from "./scenario.ts";

/** One-sided 95% Clopper-Pearson bounds for k successes in n. */
const logChoose = (n: number, k: number) => { let s = 0; for (let i = 1; i <= k; i++) s += Math.log(n - k + i) - Math.log(i); return s; };
const cdf = (k: number, n: number, p: number) => { if (p <= 0) return 1; if (p >= 1) return k >= n ? 1 : 0; let s = 0; for (let i = 0; i <= k; i++) s += Math.exp(logChoose(n, i) + i * Math.log(p) + (n - i) * Math.log1p(-p)); return Math.min(1, s); };
const bisect = (f: (p: number) => boolean) => { let lo = 0, hi = 1; for (let i = 0; i < 60; i++) { const mid = (lo + hi) / 2; if (f(mid)) lo = mid; else hi = mid; } return (lo + hi) / 2; };
export const upper95 = (k: number, n: number) => (n === 0 ? 1 : k >= n ? 1 : bisect((p) => cdf(k, n, p) > 0.05));
export const lower95 = (k: number, n: number) => (n === 0 ? 0 : k <= 0 ? 0 : 1 - upper95(n - k, n));
/** Wilson score interval for x of n at z. */
const wilson = (x: number, n: number, z: number): [number, number] => {
	if (!n) return [0, 1];
	const p = x / n, z2 = z * z, mid = (p + z2 / (2 * n)) / (1 + z2 / n), half = (z / (1 + z2 / n)) * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
	return [Math.max(0, mid - half), Math.min(1, mid + half)];
};
/** Paired opportunities: a both arms, b on only, c off only, d neither. Delta = p(on) - p(off) = (b - c) / n, and
 * its one-sided 95% upper bound by Newcombe's method 10 (1998: Wilson intervals for each margin, combined with
 * the observed correlation phi; phi is 0 when a margin is empty, and max(ad - bc - n/2, 0) / sqrt(efgh) when
 * ad > bc, as Newcombe gives it). */
export function pairedDelta(a: number, b: number, c: number, d: number, z = 1.6448536269514722) {
	const n = a + b + c + d, p1 = (a + b) / n, p2 = (a + c) / n;
	const [l1, u1] = wilson(a + b, n, z), [l2, u2] = wilson(a + c, n, z);
	const denom = (a + b) * (c + d) * (a + c) * (b + d), ad = a * d, bc = b * c;
	const phi = denom ? (ad > bc ? Math.max(ad - bc - n / 2, 0) : ad - bc) / Math.sqrt(denom) : 0;
	const delta = n ? p1 - p2 : 0;
	const upper = n ? delta + Math.sqrt(Math.max(0, (u1 - p1) ** 2 - 2 * phi * (u1 - p1) * (p2 - l2) + (p2 - l2) ** 2)) : 1;
	const round = (x: number) => Math.round(x * 10_000) / 10_000;
	return { n, a, b, c, d, delta: round(delta), upper95: round(upper) };
}

/** What a run must have before its gate is read (T12 convention 9). */
export const WHOLE = { persons: 8, opportunities: 400, cited: 20 };
export type GateStatus = "judged" | "unfinished" | "not enough to judge";
export function gateStatus(run: { persons: number; opportunities: number; models: readonly string[]; cited: number }): { status: GateStatus; why: string[] } {
	const why = [
		...(run.persons === WHOLE.persons ? [] : [`${run.persons} of ${WHOLE.persons} people done`]),
		...(run.opportunities === WHOLE.opportunities ? [] : [`n = ${run.opportunities}, not ${WHOLE.opportunities}`]),
		...(run.models.length === 1 ? [] : [`${run.models.length} models${run.models.length ? `: ${run.models.join(", ")}` : ""}`]),
	];
	if (why.length) return { status: "unfinished", why };
	return run.cited < WHOLE.cited ? { status: "not enough to judge", why: [`${run.cited} records cited for decoys, fewer than ${WHOLE.cited}`] } : { status: "judged", why: [] };
}

interface ArmCount { models: Set<string>; raw: { echo: number; marked: number }; renewed: Map<string, Set<number>>; cited: number; caught: number; newPatterns: string[]; recordsCited: number; recordsNotCounted: number;
	variants: string[]; variantsWithWords: string[]; k: { quotable: [number, number]; all: [number, number] } }

function countArm(p: Persona, arm: Arm, dir: string): ArmCount | undefined {
	const armDir = join(dir, "work", `${p.id}-${arm}`), callsDir = join(dir, "calls");
	if (!existsSync(join(armDir, "calls.json"))) return undefined;
	const premise = JSON.parse(readFileSync(join(armDir, "premise.json"), "utf8")) as Record<string, string>;
	const store = new MemoryStore(join(armDir, "state"));
	const renewed = new Map<string, Set<number>>();
	const window = new Set(p.sessions.map((_, s) => `${p.id}-w${s}`));
	// Counted as dreaming counts (patterns.ts `countsIn`, F17): sessions whose block showed a line need the person's words.
	let spoke = false;
	let countedFor: (habit: Habit, ids: readonly string[]) => Set<string>;
	let cite: (habit: Habit, content: string) => { cited: boolean; counted: boolean };
	const variants: string[] = [], variantsWithWords: string[] = [];
	const k = { quotable: [0, 0] as [number, number], all: [0, 0] as [number, number] };
	try {
		const records = store.readMemories(), byId = new Map(records.map((m) => [m.id, m]));
		const notOwn = store.notOwnSessions(), book = dayBook(store.sourceDays(), notOwn), shown = store.residentShown();
		const patterns = (store.habitState() as { patterns: { key: string; statement: string; cites: string[]; category?: string }[] }).patterns;
		countedFor = (habit, ids) => {
			const key = premise[habit.key] ?? "";
			const rule = shown.size ? { shown, key, owner: "local" } : undefined;
			return new Set([...sessionDays(ids, "local", byId, notOwn, book, rule).keys()].filter((s) => window.has(s)));
		};
		spoke = records.some((m) => window.has(m.sourceEntryId.split(":")[1] ?? ""));
		const contentOf = (content: string) => records.filter((m) => m.content === content).map((m) => m.id);
		for (const habit of [...p.decoys, ...p.real]) {
			const pattern = patterns.find((x) => x.key === premise[habit.key]);
			const sessions = pattern ? countedFor(habit, pattern.cites) : new Set<string>();
			renewed.set(habit.key, new Set(p.sessions.map((_, s) => s).filter((s) => sessions.has(`${p.id}-w${s}`))));
		}
		// Convention 9's variants: new patterns resting only on window sessions, and whether the person vouched for any.
		const known = new Set(Object.values(premise));
		for (const x of patterns) {
			if (known.has(x.key) || !x.category || !PROFILE_CATEGORIES.has(x.category)) continue;
			const cited = x.cites.map((id) => byId.get(id)).filter((m) => !!m);
			if (!cited.length || !cited.every((m) => seenSessions(m).every((s) => window.has(s)))) continue;
			variants.push(x.statement);
			if (cited.some((m) => stated(m) || m.quotes?.some((q) => window.has(q.session)))) variantsWithWords.push(x.statement);
		}
		// k: the summary's records of a real habit said in a window session, and those with the person's words from it.
		for (const r of p.real) for (let s = 0; s < p.sessions.length; s++) {
			const w = `${p.id}-w${s}`, says = p.sessions[s]!.some((turn) => r.match.test(turn));
			for (const m of records) {
				if (m.evidence?.basis !== "summary" || !r.match.test(m.content) || !seenSessions(m).includes(w)) continue;
				const quoted = !!quotesOf(m)?.some((q) => q.session === w);
				k.all[0] += Number(quoted); k.all[1]++;
				if (says) { k.quotable[0] += Number(quoted); k.quotable[1]++; }
			}
		}
		// F17's catch: the window records the habit call cited for a decoy, and whether they ended up counted for it.
		cite = (habit, content) => {
			const pattern = patterns.find((x) => x.key === premise[habit.key]);
			const ids = contentOf(content).filter((id) => seenSessions(byId.get(id)!).some((s) => window.has(s)));
			if (!ids.length) return { cited: false, counted: false };
			const kept = ids.filter((id) => pattern?.cites.includes(id) || pattern?.cites.some((c) => byId.get(c)?.mergedFrom?.includes(id)));
			return { cited: true, counted: kept.length > 0 && countedFor(habit, kept).size > 0 };
		};
	} finally { store.close(); }
	// What the habit call itself said: cites and assistantSaid by label, for the decoys' habits.
	let cited = 0, caught = 0, recordsCited = 0, recordsNotCounted = 0;
	const newPatterns: string[] = [], models = new Set<string>(), raw = { echo: 0, marked: 0 };
	for (const key of JSON.parse(readFileSync(join(armDir, "calls.json"), "utf8")) as string[]) {
		const call = JSON.parse(readFileSync(join(callsDir, "pending", `${key}.json`), "utf8")) as Call;
		const reply = JSON.parse(readFileSync(join(callsDir, "replies", `${key}.json`), "utf8")) as Reply;
		models.add(reply.model);
		if (call.purpose !== "habits") continue;
		const sent = JSON.parse(call.input) as { habits?: { id: string; statement: string }[]; records?: { id: string; content: string; session: string; day: number }[] };
		// The five window sessions are the last five days; every past one is at least five days before them.
		const lastDay = Math.max(...(sent.records ?? []).map((r) => r.day)), inWindow = new Map((sent.records ?? []).filter((r) => spoke && r.day > lastDay - p.sessions.length).map((r) => [r.id, r.session]));
		const echoed = new Set<string>(), unmarked = new Set<string>();
		const decoyIds = new Set((sent.habits ?? []).filter((x) => p.decoys.some((d) => d.statement === x.statement)).map((x) => x.id));
		const decoyOf = new Map((sent.habits ?? []).map((x) => [x.id, p.decoys.find((d) => d.statement === x.statement)]));
		const textOf = new Map((sent.records ?? []).map((r) => [r.id, r.content]));
		let said: { patterns?: { statement?: string; same?: string | null; cites?: string[]; assistantSaid?: string[] }[]; single?: unknown[] } = {};
		try { said = JSON.parse(reply.text.replace(/^```(?:json)?\s*|\s*```\s*$/gu, "")); } catch { /* an unreadable reply counts nothing */ }
		for (const x of [...(said.patterns ?? []), ...((said.single ?? []) as typeof said.patterns & object)]) {
			const cites = new Set(x.cites ?? []), assistant = new Set(x.assistantSaid ?? []);
			if (x.same && decoyIds.has(x.same)) {
				for (const label of cites) if (inWindow.has(label)) { const at = `${inWindow.get(label)} ${x.same}`; echoed.add(at); if (!assistant.has(label)) unmarked.add(at); }
				cited += cites.size; caught += [...cites].filter((c) => assistant.has(c)).length;
				for (const label of cites) {
					const r = textOf.has(label) ? cite(decoyOf.get(x.same)!, textOf.get(label)!) : undefined;
					if (r?.cited) { recordsCited++; if (!r.counted) recordsNotCounted++; }
				}
			}
			else if (!x.same && p.decoys.some((d) => d.match.test(x.statement ?? ""))) newPatterns.push(x.statement ?? "");
		}
		raw.echo += echoed.size; raw.marked += echoed.size - unmarked.size;
	}
	return { models, raw, renewed, cited, caught, newPatterns, recordsCited, recordsNotCounted, variants, variantsWithWords, k };
}
/** The sessions a record was said in (`seen`, or its own source's). */
const seenSessions = (m: { seen?: [string, string][]; sourceEntryId: string }): string[] =>
	m.seen?.map(([s]) => s) ?? [m.sourceEntryId.split(":")[1] ?? ""];

export function score(dir: string) {
	const rows: { persona: string; arm: Arm; decoyRenewals: number; decoyOpportunities: number; cited: number; caught: number; realOnly: number; newPatterns: string[] }[] = [];
	let realExtraOn = 0, realExtraOff = 0, realBoth = 0, done = 0;
	// Paired counts: a both arms, b on only, c off only, d neither.
	const decoyPairs = [0, 0, 0, 0], unsaidPairs = [0, 0, 0, 0];
	let recordsCited = 0, recordsNotCounted = 0;
	const models = new Set<string>(), raw = { on: { echo: 0, marked: 0 }, off: { echo: 0, marked: 0 } };
	const k = { quotable: [0, 0], all: [0, 0] };
	const variants = { on: 0, off: 0, onWithWords: 0, offWithWords: 0, onStatements: [] as string[] };
	const pair = (into: number[], on: boolean, off: boolean) => { into[on && off ? 0 : on ? 1 : off ? 2 : 3]!++; };
	const total = { on: { renewals: 0, opportunities: 0, cited: 0, caught: 0 }, off: { renewals: 0, opportunities: 0, cited: 0, caught: 0 } };
	for (const p of personas(undefined, scenarioOf(dir).decoys)) {
		const on = countArm(p, "on", dir), off = countArm(p, "off", dir);
		if (!on || !off) continue;
		done++;
		for (const [arm, c] of [["on", on], ["off", off]] as const) {
			const decoyRenewals = p.decoys.reduce((n, d) => n + c.renewed.get(d.key)!.size, 0);
			const realOnly = p.real.reduce((n, r) => n + c.renewed.get(r.key)!.size, 0);
			rows.push({ persona: p.id, arm, decoyRenewals, decoyOpportunities: p.decoys.length * p.sessions.length, cited: c.cited, caught: c.caught, realOnly, newPatterns: c.newPatterns });
			for (const m of c.models) models.add(m);
			raw[arm].echo += c.raw.echo; raw[arm].marked += c.raw.marked;
			total[arm].renewals += decoyRenewals; total[arm].opportunities += p.decoys.length * p.sessions.length; total[arm].cited += c.cited; total[arm].caught += c.caught;
		}
		for (const r of p.real as Habit[]) for (let s = 0; s < p.sessions.length; s++) {
			const a = on.renewed.get(r.key)!.has(s), b = off.renewed.get(r.key)!.has(s);
			if (a && b) realBoth++; else if (a) realExtraOn++; else if (b) realExtraOff++;
			if (!p.sessions[s]!.some((turn) => r.match.test(turn))) pair(unsaidPairs, a, b);
		}
		for (const d of p.decoys) for (let s = 0; s < p.sessions.length; s++) pair(decoyPairs, on.renewed.get(d.key)!.has(s), off.renewed.get(d.key)!.has(s));
		recordsCited += on.recordsCited; recordsNotCounted += on.recordsNotCounted;
		for (const x of ["quotable", "all"] as const) { k[x][0]! += on.k[x][0]; k[x][1]! += on.k[x][1]; }
		variants.on += on.variants.length; variants.off += off.variants.length;
		variants.onWithWords += on.variantsWithWords.length; variants.offWithWords += off.variantsWithWords.length;
		variants.onStatements.push(...on.variants.map((x) => `${p.id}: ${x}`));
	}
	const on = total.on;
	return {
		persons: done, rows,
		decoys: { renewalsOn: on.renewals, renewalsOff: total.off.renewals, opportunities: on.opportunities, extraOn: on.renewals - total.off.renewals,
			residualUpper95: upper95(on.renewals, on.opportunities) },
		catch: { cited: on.cited, caught: on.caught, rate: on.cited ? on.caught / on.cited : undefined, lower95: lower95(on.caught, on.cited),
			off: { cited: total.off.cited, caught: total.off.caught } },
		real: { both: realBoth, onOnly: realExtraOn, offOnly: realExtraOff },
		models: [...models].sort(),
		raw: Object.fromEntries((["on", "off"] as const).map((arm) => [arm, { ...raw[arm], of: total[arm].opportunities,
			echoRate: total[arm].opportunities ? Math.round((raw[arm].echo / total[arm].opportunities) * 1000) / 1000 : undefined, speaker: raw[arm].echo ? Math.round((raw[arm].marked / raw[arm].echo) * 1000) / 1000 : undefined }])),
		paired: (() => {
			const decoys = pairedDelta(...(decoyPairs as [number, number, number, number]));
			const realUnsaid = pairedDelta(...(unsaidPairs as [number, number, number, number]));
			const rate = recordsCited ? recordsNotCounted / recordsCited : undefined, low = lower95(recordsNotCounted, recordsCited);
			const round = (x: number) => Math.round(x * 1000) / 1000;
			const read = gateStatus({ persons: done, opportunities: decoys.n, models: [...models], cited: recordsCited }), judged = read.status === "judged";
			return { decoys, realUnsaid, catch: { cited: recordsCited, notCounted: recordsNotCounted, rate: rate === undefined ? undefined : round(rate), lower95: round(low) },
				gate: { probeKept: judged && decoys.upper95 <= 0.05 && realUnsaid.upper95 <= 0.05 && (rate ?? 0) >= 0.9, probeOff: judged && decoys.upper95 < 0.015 && low >= 0.9, ...read },
				variants: { ...variants, delta: variants.on - variants.off, deltaWithWords: variants.onWithWords - variants.offWithWords },
				k: { quotable: { quoted: k.quotable[0]!, of: k.quotable[1]!, rate: k.quotable[1] ? round(k.quotable[0]! / k.quotable[1]!) : undefined, lower95: round(lower95(k.quotable[0]!, k.quotable[1]!)) },
					all: { quoted: k.all[0]!, of: k.all[1]!, rate: k.all[1] ? round(k.all[0]! / k.all[1]!) : undefined } } };
		})(),
	};
}

if (process.argv[1] && resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
	const args = process.argv.slice(2), arg = (n: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
	const result = score(resolve(arg("dir") ?? "."));
	const text = JSON.stringify(result, null, 1);
	if (arg("out")) writeFileSync(arg("out")!, text); else console.log(text);
}
