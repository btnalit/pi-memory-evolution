// The real code over one simulated person: each session captured as Pi captures it (the person's turn
// and the compaction summary), the model replaced by a stub that answers from the decisions model.ts
// drew in advance, and dreaming run at the end of each working day (or when `dreamDue` says so), on a
// simulated clock. What the profile holds once each version has settled comes back as reference.ts's Timeline, and
// each version that changed something is undone on a copy of the store one version later.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { DreamPolicy } from "../../src/memory/dream-policy.ts";
import { DEFAULT_DREAM_POLICY } from "../../src/memory/dream-policy.ts";
import { dreamDue, runDream } from "../../src/memory/dream.ts";
import { MemoryStore } from "../../src/memory/memory-store.ts";
import { ENTRY_PROMPT } from "../../src/memory/entry.ts";
import { HABIT_PROMPT } from "../../src/memory/patterns.ts";
import { awaiting, onProbe } from "../../src/memory/profile.ts";
import { residentRows } from "../../src/memory/resident.ts";
import { blockEchoes, hash, type Bullet, type Observed } from "./model.ts";
import { passEntries } from "./passed.ts";
import { rng } from "./population.ts";
import { finds, type Block, type Check, type Dynamic, type Snapshot, type Timeline } from "./reference.ts";

/** "daily": a run at the end of every working day. "real": only when dreamDue says one is due. */
export type Gates = "daily" | "real";

// The clock: Date.now() and `new Date()` read the simulated time; everything else is the real Date.
const RealDate = Date;
let simNow = RealDate.UTC(2026, 0, 5);
class SimDate extends RealDate {
	constructor(...args: unknown[]) {
		if (args.length) super(...(args as [number])); else super(simNow);
	}
	static override now(): number { return simNow; }
}
/** The simulated clock is the process's Date while a person is driven, and only then. */
const setClock = (on: boolean) => { (globalThis as { Date: DateConstructor }).Date = (on ? SimDate : RealDate) as DateConstructor; };
const START = RealDate.UTC(2026, 0, 5);
const DAY = 86_400_000;
const at = (day: number, minutes: number) => START + day * DAY + minutes * 60_000;

const HOST = { model: { provider: "eval", id: "stub" } } as never;

/** What the stub model says to one habit call: the pre-drawn decisions of the records it was sent. */
function answer(o: Observed, byText: Map<string, Bullet>, input: string): string {
	const sent = JSON.parse(input) as { habits?: { id: string; statement: string }[]; records: { id: string; content: string }[] };
	const listed = new Map((sent.habits ?? []).map((h) => [h.statement, h.id]));
	const groups = new Map<string, { cites: string[]; assistantSaid: string[] }>();
	for (const record of sent.records) {
		const bullet = byText.get(record.content);
		if (!bullet?.pattern) continue;
		const g = groups.get(bullet.pattern) ?? groups.set(bullet.pattern, { cites: [], assistantSaid: [] }).get(bullet.pattern)!;
		g.cites.push(record.id);
		if (bullet.assistant) g.assistantSaid.push(record.id);
	}
	const patterns = [...groups].map(([key, g]) => {
		const statement = o.statements.get(key)!;
		const olderItem = o.replaces.get(o.itemOf.get(key)!);
		let replaces: string | null = null;
		if (olderItem) {
			const older = [...o.itemOf].filter(([, item]) => item === olderItem).map(([k]) => o.statements.get(k)!);
			replaces = older.map((s) => listed.get(s)).find((id) => id) ?? older.find((s) => [...groups.keys()].some((k) => o.statements.get(k) === s)) ?? null;
		}
		// Every simulated habit is a way of working the person keeps up: the four categories a habit may join in
		// are the model's call, and "process" stands for all of them here.
		return { statement, same: listed.get(statement) ?? null, cites: g.cites, assistantSaid: g.assistantSaid, replaces, category: "process" };
	});
	return JSON.stringify({ patterns, single: [] });
}

export interface Driven extends Timeline {
	undo: [number, number];
	dreamRuns: number;
	habitCalls: number;
	failures: string[];
}

/** `dynamic` (acceptance line 2): the resident block on, put together at each session's start as the
 * extension does (`residentFor`: the probe checked first, then the rows), its lines echoed by the
 * pre-drawn `blockEchoes`, and the probe checked again after each capture (`probeAfterCapture`). `check`: the entry
 * check answers as reference C draws it, rather than passing everything. */
export async function drive(o: Observed, options: { gates: Gates; root: string; policy?: Partial<DreamPolicy>; dynamic?: Dynamic; check?: Check; inspect?: (store: MemoryStore, day: number, report?: unknown) => void }): Promise<Driven> {
	setClock(true);
	const dynamic = options.dynamic;
	const policy: DreamPolicy = { ...DEFAULT_DREAM_POLICY, habits: true, resident: !!dynamic, ...(dynamic ? { probeEvery: dynamic.probeEvery } : {}), ...options.policy };
	const byText = new Map<string, Bullet>();
	for (const s of o.sessions) for (const b of s.bullets) byText.set(b.text, b);
	const keyOf = new Map([...o.statements].map(([key, statement]) => [statement, key]));
	let habitCalls = 0;
	// A record's text ends in its session (model.ts).
	const found = (statement: string, text: string) => finds(options.check!, o.person.id, /\(([^()]+)\)$/u.exec(text)![1]!, keyOf.get(statement)!);
	const complete = async (_ctx: unknown, system: string, input: string) => {
		if (system === ENTRY_PROMPT) return { model: "eval/stub", text: passEntries(input, [], options.check && found) };
		if (system !== HABIT_PROMPT) return { model: "eval/stub", text: JSON.stringify({ operations: [] }) };
		habitCalls++;
		return { model: "eval/stub", text: answer(o, byText, input) };
	};
	const dir = mkdtempSync(join(options.root, "pme-eval-"));
	const store = new MemoryStore(dir, { legacyImport: false });
	const db = (store as unknown as { db: Db }).db;
	const snapshots: Snapshot[] = [];
	const blocks: Block[] = [], probes = new Map<string, number>();
	const undo: [number, number] = [0, 0];
	const failures: string[] = [];
	const waiting: { applies: string; version: number }[] = [];
	const cursor = { rowid: 0 };
	let runs = 0, taken = 0;
	const days = [...new Set(o.sessions.map((s) => s.day))].sort((a, b) => a - b);
	try {
		for (const day of days) {
			const today = o.sessions.filter((s) => s.day === day);
			today.forEach((s, k) => {
				const minutes = 8 * 60 + k * 50;
				simNow = at(day, minutes);
				let bullets = s.bullets;
				// F17 (`dynamic.echo.keep` given): the person's words for each pattern this session says, as the host
				// would find them in the session's turns: with chance `keep` (the draw reference C makes), and for an
				// echo only when the speaker check missed it (the quote check's own slip, `g`).
				let turns: string[] = [];
				if (dynamic) {
					// The session's block, as the extension fixes it at the session's first prompt.
					if (dynamic.probeEvery) store.endProbe();
					const records = store.readMemories(), byId = new Map(records.map((m) => [m.id, m]));
					const out = dynamic.probeEvery ? new Set(onProbe(store.profileState().state, (id) => byId.get(id)).keys()) : new Set<string>();
					const rows = residentRows({ records, scope: s.scope, notOwn: store.notOwnSessions(), disowned: store.disownedSessions(), probing: out });
					const keys = new Set(rows.map((r) => keyOf.get(byId.get(r.id)!.content)).filter((key): key is string => !!key));
					const probing = new Set([...out].map((id) => byId.get(id)).filter((m) => m?.profile && (m.profile.applies === "global" || m.profile.applies === s.scope))
						.map((m) => keyOf.get(m!.content)).filter((key): key is string => !!key));
					blocks.push({ session: s.id, day, scope: s.scope, keys, probing });
					const echoes = blockEchoes(o, dynamic.seed, s, keys, dynamic.fidelity, dynamic.echo);
					for (const b of echoes) byText.set(b.text, b);
					bullets = [...s.bullets, ...echoes];
					const keep = dynamic.echo.keep;
					if (keep !== undefined && rows.length) {
						store.traceResident(s.id, rows.map((r) => ({ habit: r.id, pattern: byId.get(r.id)?.habit?.key ?? "" })));
						// Never what the habit call marks as the assistant's (a quote would outweigh that mark). The block's own
						// echoes pass only as the speaker check's slip; the rest the session says, the model layer's older echo
						// included, is the person's words with chance `keep`, as reference C draws it.
						const fromBlock = new Set(echoes);
						turns = bullets.filter((b) => b.pattern && !b.assistant && (fromBlock.has(b) || rng(hash(`${dynamic.seed}|${o.person.id}|${s.id}|${b.pattern}|keep`))() < keep)).map((b) => b.text);
					}
				}
				store.capture({ id: `user:${s.id}:1`, scope: s.scope, kind: "user", content: "Carry on with the task from where we left it.", createdAt: new Date(at(day, minutes)).toISOString() });
				// Background facts go where a summary keeps context: they are filed as facts, never read for habits.
				const fact = (b: Bullet) => b.item.startsWith("fact");
				const prefs = bullets.filter((b) => !fact(b)).map((b) => `- ${b.text}`), facts = bullets.filter(fact).map((b) => `- ${b.text}`);
				const summary = [prefs.length ? `## Constraints & Preferences\n${prefs.join("\n")}` : "", facts.length ? `## Critical Context\n${facts.join("\n")}` : ""].filter(Boolean).join("\n\n");
				if (summary) {
					const id = `compact:${s.id}:1`;
					store.capture({ id, scope: s.scope, kind: "summary", content: summary, createdAt: new Date(at(day, minutes + 30)).toISOString() }, { turns });
					// Learning, where it has something to check: each record the summary says, with the person's words when
					// they are in the turns (finishEvolution keeps a quote only where they are).
					if (dynamic?.echo.keep !== undefined && turns.length) {
						const run = store.beginEvolution(id);
						if (run) store.finishEvolution(run, [], "eval/stub", {}, undefined, [], run.candidates.filter((m) => turns.includes(m.content)).map((m) => ({ id: m.id, text: m.content })));
					}
				}
				if (dynamic?.probeEvery) { simNow = at(day, minutes + 30); store.endProbe(); }
			});
			// Learning is not simulated: what it would add, the summaries' own bullets already are.
			db.exec("UPDATE sources SET state='done', lease=0 WHERE state IN ('pending','running','failed')");
			simNow = at(day, 22 * 60);
			if (options.gates === "daily" || dreamDue(store, policy).due) {
				const before = dynamic?.probeEvery ? probingNow(store) : new Set<string>();
				const report = await runDream(store, HOST, AbortSignal.timeout(60_000), { policy, complete: complete as never });
				if (dynamic?.probeEvery) for (const id of probingNow(store)) if (!before.has(id)) { const key = keyOf.get(store.memory(id)?.content ?? ""); if (key) probes.set(key, (probes.get(key) ?? 0) + 1); }
				runs++;
				options.inspect?.(store, day, report);
				failures.push(...report.failures);
				await probeUndo(store, dir, waiting, cursor, undo, failures);
				// A version exists once dreaming has settled it, on its clock's 7th data day when dreaming runs
				// daily, later under the real gates. The global clock counts every data day, so it is the
				// furthest along; two versions settled in one run both show what the run left.
				const settled = Math.max(0, ...Object.values(store.profileState().state.clocks.local ?? {}).map((c) => c.version));
				while (taken < settled) {
					const now = members(store, keyOf);
					snapshots.push({ scope: "global", version: ++taken, day, members: now.members, placed: now.placed,
						...(dynamic ? { resident: new Set([...now.members].filter((key) => !now.awaiting.has(key) && !probingKeys(store, keyOf).has(key))) } : {}) });
				}
			}
		}
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
		setClock(false);
	}
	return { snapshots, versionEvents: [], undo, dreamRuns: runs, habitCalls, failures, ...(dynamic ? { blocks, probes } : {}) };
}

/** The members out on probe now, by record id and by pattern key. */
function probingNow(store: MemoryStore): Set<string> {
	const byId = new Map(store.readMemories().map((m) => [m.id, m]));
	return new Set(onProbe(store.profileState().state, (id) => byId.get(id)).keys());
}
function probingKeys(store: MemoryStore, keyOf: Map<string, string>): Set<string> {
	return new Set([...probingNow(store)].map((id) => keyOf.get(store.memory(id)?.content ?? "")).filter((key): key is string => !!key));
}

/** The keys of the patterns in the profile now (live records the profile holds, by their wording), each as
 * `key@applies`, and those of them waiting to be said again (`awaiting`). */
function members(store: MemoryStore, keyOf: Map<string, string>): { members: Set<string>; placed: Set<string>; awaiting: Set<string> } {
	const out = new Set<string>(), placed = new Set<string>(), again = new Set<string>();
	for (const m of store.readMemories()) {
		if (!m.profile || (m.status !== "provisional" && m.status !== "confirmed")) continue;
		const key = keyOf.get(m.content);
		if (key) { out.add(key); placed.add(`${key}@${m.profile.applies}`); if (awaiting(m)) again.add(key); }
	}
	return { members: out, placed, awaiting: again };
}

/** Versions that changed something wait until their clock has settled one more, then are undone on a copy. */
interface Db { exec(sql: string): void; prepare(sql: string): { all(...args: unknown[]): Record<string, unknown>[] } }
async function probeUndo(store: MemoryStore, dir: string, waiting: { applies: string; version: number }[], cursor: { rowid: number },
	undo: [number, number], failures: string[]): Promise<void> {
	const db = (store as unknown as { db: Db }).db;
	for (const row of db.prepare("SELECT rowid AS n, json_extract(data,'$.profile') AS h FROM events WHERE rowid>? AND json_extract(data,'$.kind')='profile_version' ORDER BY rowid").all(cursor.rowid)) {
		cursor.rowid = Number(row.n);
		const h = JSON.parse(String(row.h)) as { applies: string; version: number; added: unknown[]; removed: unknown[]; moved: unknown[] };
		if (!(h.added.length + h.removed.length + h.moved.length)) continue;
		if (!waiting.some((w) => w.applies === h.applies && w.version === h.version)) waiting.push({ applies: h.applies, version: h.version });
	}
	const clocks = store.profileState().state.clocks.local ?? {};
	for (const w of [...waiting]) {
		if ((clocks[w.applies]?.version ?? 0) < w.version + 1) continue;
		waiting.splice(waiting.indexOf(w), 1);
		undo[1]++;
		const copyDir = `${dir}-undo`;
		rmSync(copyDir, { recursive: true, force: true });
		mkdirSync(copyDir, { recursive: true });
		db.exec(`VACUUM INTO '${join(copyDir, "memory.sqlite").replace(/'/gu, "''")}'`);
		const copy = new MemoryStore(copyDir, { legacyImport: false });
		try {
			const result = copy.undoProfileVersion("local", w.applies, w.version);
			if (!result.skipped.length) undo[0]++;
		} catch (error) {
			failures.push(`undo ${w.applies} v${w.version}: ${error instanceof Error ? error.message : String(error)}`);
		} finally {
			copy.close();
			rmSync(copyDir, { recursive: true, force: true });
		}
	}
}
