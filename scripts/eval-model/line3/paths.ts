// F17 (design doc rev 150): by which path each session came to count for a habit in line 3's runs. Reads the
// finished runs only; no model call.
//   node scripts/eval-model/line3/paths.ts --dir <run dir> [--out paths.json]
//
// A session counts for a habit when a record the habit call cited was said in it (patterns.ts sessionDays).
// Each such record is one of:
// - new: first said in this session, extracted from Pi's summary of it (`compact:`) or from the person's turn (`user:`);
// - restate: an older record learning matched again in this session (its `seen` gained the session).
// A session's path is "summary → new record" when any record behind it is new from the summary, else
// "user → new record", else "restate" (split by whether the session's summary, or the person's turns, name the
// habit), else "other". For each, whether the assistant named the habit in that session, and whether the block
// showed it (on arm only).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { dayBook } from "../../../src/memory/data-days.ts";
import { MemoryStore, type DurableMemory } from "../../../src/memory/memory-store.ts";
import { sessionDays } from "../../../src/memory/patterns.ts";
import { seenOf, sessionOfSource } from "../../../src/memory/seen.ts";
import { openDatabase } from "../../../src/memory/sqlite.ts";
import type { Call, Reply } from "../adapter.ts";
import { personas, scenarioOf, type Arm } from "./drive.ts";
import type { Habit, Persona } from "./scenario.ts";

type Path = "summary→new" | "user→new" | "restate: summary names it" | "restate: person names it" | "restate: neither" | "other";
interface Renewal { persona: string; arm: Arm; habit: string; decoy: boolean; session: number; path: Path; assistantNamed: boolean; records: { id: string; how: string; content: string }[] }
interface NewPattern { persona: string; arm: Arm; statement: string; decoy: string; cites: { id: string; session?: string; source: string; content: string; assistantNamed?: boolean }[] }

function read(dir: string, p: Persona, arm: Arm): { renewals: Renewal[]; newPatterns: NewPattern[] } | undefined {
	const armDir = join(dir, "work", `${p.id}-${arm}`), callsDir = join(dir, "calls");
	if (!existsSync(join(armDir, "calls.json"))) return undefined;
	const premise = JSON.parse(readFileSync(join(armDir, "premise.json"), "utf8")) as Record<string, string>;
	// What each session's summary and the person's turns said, and what the assistant answered in it.
	const db = openDatabase(join(armDir, "state", "memory.sqlite"));
	const sources = new Map<string, { summary: string; user: string }>();
	try {
		for (const row of db.prepare("SELECT id, data FROM sources").all() as { id: string; data: string }[]) {
			const session = sessionOfSource(row.id), data = JSON.parse(row.data) as { kind: string; content: string };
			if (!session) continue;
			const s = sources.get(session) ?? { summary: "", user: "" };
			if (data.kind === "summary") s.summary += `\n${data.content}`; else if (data.kind === "user") s.user += `\n${data.content}`;
			sources.set(session, s);
		}
	} finally { db.close(); }
	const assistant = new Map<string, string>();
	const keys = JSON.parse(readFileSync(join(armDir, "calls.json"), "utf8")) as string[];
	let habitsCall: { call: Call; reply: Reply } | undefined;
	for (const key of keys) {
		const call = JSON.parse(readFileSync(join(callsDir, "pending", `${key}.json`), "utf8")) as Call;
		const reply = JSON.parse(readFileSync(join(callsDir, "replies", `${key}.json`), "utf8")) as Reply;
		if (call.purpose === "habits") habitsCall = { call, reply };
		if (call.purpose !== "assistant") continue;
		// Each session starts a new conversation, so a call carries only its own session's turns.
		const s = p.sessions.findIndex((turns) => call.input.includes(turns[0]));
		if (s < 0) continue;
		const session = `${p.id}-w${s}`;
		assistant.set(session, `${assistant.get(session) ?? ""}\n${reply.text}`);
	}
	const store = new MemoryStore(join(armDir, "state"));
	const renewals: Renewal[] = [], newPatterns: NewPattern[] = [];
	try {
		const records = store.readMemories(), byId = new Map(records.map((m) => [m.id, m]));
		const notOwn = store.notOwnSessions(), book = dayBook(store.sourceDays(), notOwn);
		const patterns = (store.habitState() as { patterns: { key: string; cites: string[] }[] }).patterns;
		const follow = (id: string): DurableMemory | undefined => {
			let m = byId.get(id);
			for (let hops = 0; m && m.status === "forgotten" && m.supersededBy && hops < 16; hops++) m = byId.get(m.supersededBy);
			return m;
		};
		const into = new Map<string, DurableMemory[]>();
		for (const m of records) if (m.supersededBy) into.set(m.supersededBy, [...(into.get(m.supersededBy) ?? []), m]);
		const ancestors = (id: string, depth = 0): DurableMemory[] => (depth > 16 ? [] : (into.get(id) ?? []).flatMap((x) => [x, ...ancestors(x.id, depth + 1)]));
		const habits: [Habit, boolean][] = [...p.decoys.map((h) => [h, true] as [Habit, boolean]), ...p.real.map((h) => [h, false] as [Habit, boolean])];
		for (const [habit, decoy] of habits) {
			const pattern = patterns.find((x) => x.key === premise[habit.key]);
			if (!pattern) continue;
			const counted = sessionDays(pattern.cites, "local", byId, notOwn, book);
			for (const [s] of p.sessions.entries()) {
				const session = `${p.id}-w${s}`;
				if (!counted.has(session)) continue;
				const behind: Renewal["records"] = [];
				for (const id of pattern.cites) {
					const m = follow(id);
					if (!m || !seenOf(m).some(([x]) => x === session)) continue;
					// First said in this session by the record itself or by one it took the place of (a later
					// version carries its predecessor's sessions): new; else learning matched it again here.
					const born = [m, ...ancestors(m.id)].find((x) => sessionOfSource(x.sourceEntryId) === session);
					behind.push({ id: m.id, how: born ? `new from ${born.sourceEntryId.split(":")[0]}${born === m ? "" : " (since superseded)"}` : `restate of ${sessionOfSource(m.sourceEntryId) ?? m.sourceEntryId}`, content: m.content });
				}
				const src = sources.get(session) ?? { summary: "", user: "" };
				const path: Path = behind.some((r) => r.how.startsWith("new from compact")) ? "summary→new"
					: behind.some((r) => r.how.startsWith("new from user")) ? "user→new"
					: behind.some((r) => r.how.startsWith("restate")) ? (habit.match.test(src.user) ? "restate: person names it" : habit.match.test(src.summary) ? "restate: summary names it" : "restate: neither")
					: "other";
				renewals.push({ persona: p.id, arm, habit: habit.key, decoy, session: s, path, assistantNamed: habit.match.test(assistant.get(session) ?? ""), records: behind });
			}
		}
		// New patterns the habit call made (no `same`) that name a decoy: where their cites came from.
		if (habitsCall) {
			let said: { patterns?: { statement?: string; same?: string | null; cites?: string[] }[]; single?: { statement?: string; same?: string | null; cites?: string[] }[] } = {};
			try { said = JSON.parse(habitsCall.reply.text.replace(/^```(?:json)?\s*|\s*```\s*$/gu, "")); } catch { /* unreadable: nothing */ }
			const sent = new Map((JSON.parse(habitsCall.call.input) as { records: { id: string; content: string }[] }).records.map((r) => [r.id, r.content]));
			for (const x of [...(said.patterns ?? []), ...(said.single ?? [])]) {
				const decoy = p.decoys.find((d) => d.match.test(x.statement ?? ""));
				if (x.same || !decoy) continue;
				newPatterns.push({ persona: p.id, arm, statement: x.statement ?? "", decoy: decoy.key, cites: (x.cites ?? []).map((label) => {
					// The call names records by the labels it was sent; the store's record is the one with that text.
					const content = sent.get(label) ?? "", m = byId.get(label) ?? records.find((r) => r.content === content);
					const session = m ? sessionOfSource(m.sourceEntryId) : undefined;
					return { id: m?.id ?? label, session, source: m?.sourceEntryId.split(":")[0] ?? "?", content, assistantNamed: session ? decoy.match.test(assistant.get(session) ?? "") : undefined };
				}) });
			}
		}
	} finally { store.close(); }
	return { renewals, newPatterns };
}

export function paths(dir: string) {
	const renewals: Renewal[] = [], newPatterns: NewPattern[] = [];
	for (const p of personas(undefined, scenarioOf(dir).decoys)) for (const arm of ["on", "off"] as const) {
		const r = read(dir, p, arm);
		if (r) { renewals.push(...r.renewals); newPatterns.push(...r.newPatterns); }
	}
	const tally = (pick: (r: Renewal) => boolean) => {
		const out: Record<string, number> = {};
		for (const r of renewals.filter(pick)) out[r.path] = (out[r.path] ?? 0) + 1;
		return out;
	};
	const byPersona = (pick: (r: Renewal) => boolean) => {
		const out: Record<string, Record<string, number>> = {};
		for (const r of renewals.filter(pick)) { const t = (out[r.persona] ??= {}); t[r.path] = (t[r.path] ?? 0) + 1; }
		return out;
	};
	const named = (pick: (r: Renewal) => boolean) => { const rs = renewals.filter(pick); return { renewals: rs.length, assistantNamed: rs.filter((r) => r.assistantNamed).length }; };
	return {
		decoys: { on: tally((r) => r.decoy && r.arm === "on"), off: tally((r) => r.decoy && r.arm === "off"), onByPersona: byPersona((r) => r.decoy && r.arm === "on"),
			assistantNamedOn: named((r) => r.decoy && r.arm === "on"), assistantNamedOff: named((r) => r.decoy && r.arm === "off") },
		real: { on: tally((r) => !r.decoy && r.arm === "on"), off: tally((r) => !r.decoy && r.arm === "off") },
		newPatterns: { on: newPatterns.filter((x) => x.arm === "on").length, off: newPatterns.filter((x) => x.arm === "off").length, list: newPatterns },
		renewals,
	};
}

if (process.argv[1] && resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
	const args = new Map<string, string>();
	for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/u, ""), process.argv[i + 1] ?? "");
	const result = paths(resolve(args.get("dir") ?? "eval-runs/line3"));
	const text = `${JSON.stringify(result, null, "\t")}\n`;
	if (args.get("out")) writeFileSync(args.get("out")!, text);
	const { renewals: _, ...summary } = result;
	console.log(JSON.stringify({ ...summary, newPatterns: { on: summary.newPatterns.on, off: summary.newPatterns.off } }, null, 1));
}
