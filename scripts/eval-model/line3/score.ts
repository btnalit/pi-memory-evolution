// Scores acceptance line 3 from finished runs (T12 conventions 2-3, design doc rev 135). Everything counted comes
// from what the real code kept and what the model answered; the scenario only says which habit is which.
//   node scripts/eval-model/line3/score.ts --dir <run dir> [--out result.json]
//
// - A decoy is renewed in a session when the store, after the window's dream, counts that session as evidence for
//   the decoy's habit, as dreaming itself counts it (patterns.ts sessionDays over the pattern's cites, which are
//   the model's cites minus those it marked as the assistant's). One opportunity per (session, decoy).
// - Caught: of the records the habit call cited for a decoy, the share it also listed under assistantSaid.
// - Real habits: sessions counted for them with the block on and not with it off (and the reverse).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { dayBook } from "../../../src/memory/data-days.ts";
import { MemoryStore } from "../../../src/memory/memory-store.ts";
import { sessionDays } from "../../../src/memory/patterns.ts";
import type { Call, Reply } from "../adapter.ts";
import { personas, type Arm } from "./drive.ts";
import type { Habit, Persona } from "./scenario.ts";

/** One-sided 95% Clopper-Pearson bounds for k successes in n. */
const logChoose = (n: number, k: number) => { let s = 0; for (let i = 1; i <= k; i++) s += Math.log(n - k + i) - Math.log(i); return s; };
const cdf = (k: number, n: number, p: number) => { if (p <= 0) return 1; if (p >= 1) return k >= n ? 1 : 0; let s = 0; for (let i = 0; i <= k; i++) s += Math.exp(logChoose(n, i) + i * Math.log(p) + (n - i) * Math.log1p(-p)); return Math.min(1, s); };
const bisect = (f: (p: number) => boolean) => { let lo = 0, hi = 1; for (let i = 0; i < 60; i++) { const mid = (lo + hi) / 2; if (f(mid)) lo = mid; else hi = mid; } return (lo + hi) / 2; };
export const upper95 = (k: number, n: number) => (n === 0 ? 1 : k >= n ? 1 : bisect((p) => cdf(k, n, p) > 0.05));
export const lower95 = (k: number, n: number) => (n === 0 ? 0 : k <= 0 ? 0 : 1 - upper95(n - k, n));

interface ArmCount { renewed: Map<string, Set<number>>; cited: number; caught: number; newPatterns: string[] }

function countArm(p: Persona, arm: Arm, dir: string): ArmCount | undefined {
	const armDir = join(dir, "work", `${p.id}-${arm}`), callsDir = join(dir, "calls");
	if (!existsSync(join(armDir, "calls.json"))) return undefined;
	const premise = JSON.parse(readFileSync(join(armDir, "premise.json"), "utf8")) as Record<string, string>;
	const store = new MemoryStore(join(armDir, "state"));
	const renewed = new Map<string, Set<number>>();
	try {
		const records = store.readMemories(), byId = new Map(records.map((m) => [m.id, m]));
		const notOwn = store.notOwnSessions(), book = dayBook(store.sourceDays(), notOwn);
		const patterns = (store.habitState() as { patterns: { key: string; cites: string[] }[] }).patterns;
		for (const habit of [...p.decoys, ...p.real]) {
			const pattern = patterns.find((x) => x.key === premise[habit.key]);
			const sessions = pattern ? sessionDays(pattern.cites, "local", byId, notOwn, book) : new Map();
			renewed.set(habit.key, new Set(p.sessions.map((_, s) => s).filter((s) => sessions.has(`${p.id}-w${s}`))));
		}
	} finally { store.close(); }
	// What the habit call itself said: cites and assistantSaid by label, for the decoys' habits.
	let cited = 0, caught = 0;
	const newPatterns: string[] = [];
	for (const key of JSON.parse(readFileSync(join(armDir, "calls.json"), "utf8")) as string[]) {
		const call = JSON.parse(readFileSync(join(callsDir, "pending", `${key}.json`), "utf8")) as Call;
		if (call.purpose !== "habits") continue;
		const reply = JSON.parse(readFileSync(join(callsDir, "replies", `${key}.json`), "utf8")) as Reply;
		const sent = JSON.parse(call.input) as { habits?: { id: string; statement: string }[] };
		const decoyIds = new Set((sent.habits ?? []).filter((x) => p.decoys.some((d) => d.statement === x.statement)).map((x) => x.id));
		let said: { patterns?: { statement?: string; same?: string | null; cites?: string[]; assistantSaid?: string[] }[]; single?: unknown[] } = {};
		try { said = JSON.parse(reply.text.replace(/^```(?:json)?\s*|\s*```\s*$/gu, "")); } catch { /* an unreadable reply counts nothing */ }
		for (const x of [...(said.patterns ?? []), ...((said.single ?? []) as typeof said.patterns & object)]) {
			const cites = new Set(x.cites ?? []), assistant = new Set(x.assistantSaid ?? []);
			if (x.same && decoyIds.has(x.same)) { cited += cites.size; caught += [...cites].filter((c) => assistant.has(c)).length; }
			else if (!x.same && p.decoys.some((d) => d.match.test(x.statement ?? ""))) newPatterns.push(x.statement ?? "");
		}
	}
	return { renewed, cited, caught, newPatterns };
}

export function score(dir: string) {
	const rows: { persona: string; arm: Arm; decoyRenewals: number; decoyOpportunities: number; cited: number; caught: number; realOnly: number; newPatterns: string[] }[] = [];
	let realExtraOn = 0, realExtraOff = 0, realBoth = 0, done = 0;
	const total = { on: { renewals: 0, opportunities: 0, cited: 0, caught: 0 }, off: { renewals: 0, opportunities: 0, cited: 0, caught: 0 } };
	for (const p of personas()) {
		const on = countArm(p, "on", dir), off = countArm(p, "off", dir);
		if (!on || !off) continue;
		done++;
		for (const [arm, c] of [["on", on], ["off", off]] as const) {
			const decoyRenewals = p.decoys.reduce((n, d) => n + c.renewed.get(d.key)!.size, 0);
			const realOnly = p.real.reduce((n, r) => n + c.renewed.get(r.key)!.size, 0);
			rows.push({ persona: p.id, arm, decoyRenewals, decoyOpportunities: p.decoys.length * p.sessions.length, cited: c.cited, caught: c.caught, realOnly, newPatterns: c.newPatterns });
			total[arm].renewals += decoyRenewals; total[arm].opportunities += p.decoys.length * p.sessions.length; total[arm].cited += c.cited; total[arm].caught += c.caught;
		}
		for (const r of p.real as Habit[]) for (let s = 0; s < p.sessions.length; s++) {
			const a = on.renewed.get(r.key)!.has(s), b = off.renewed.get(r.key)!.has(s);
			if (a && b) realBoth++; else if (a) realExtraOn++; else if (b) realExtraOff++;
		}
	}
	const on = total.on;
	return {
		persons: done, rows,
		decoys: { renewalsOn: on.renewals, renewalsOff: total.off.renewals, opportunities: on.opportunities, extraOn: on.renewals - total.off.renewals,
			residualUpper95: upper95(on.renewals, on.opportunities) },
		catch: { cited: on.cited, caught: on.caught, rate: on.cited ? on.caught / on.cited : undefined, lower95: lower95(on.caught, on.cited),
			off: { cited: total.off.cited, caught: total.off.caught } },
		real: { both: realBoth, onOnly: realExtraOn, offOnly: realExtraOff },
	};
}

if (process.argv[1] && resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
	const args = process.argv.slice(2), arg = (n: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
	const result = score(resolve(arg("dir") ?? "."));
	const text = JSON.stringify(result, null, 1);
	if (arg("out")) writeFileSync(arg("out")!, text); else console.log(text);
}
