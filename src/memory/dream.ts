import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { completeMemory, type CompleteMemory, type UsageSink } from "../adapter/pi-api.ts";
import type { DurableMemory, MemoryStore } from "./memory-store.ts";
import type { DreamPolicy } from "./dream-policy.ts";
import { answerCeiling, estimateTokens, MAX_OUTPUT_TOKENS } from "./limits.ts";
import { clipBytes, fingerprint, redactEvidence } from "./privacy.ts";
import { containment, features } from "./search.ts";
import { failureCode, EvolutionError, ROUTE_CODES, type FailureCode } from "./recovery.ts";
import type { Diagnostic } from "./diagnostics.ts";
import { contextFor, modelKey, routeCandidates, siblingEligible } from "./scheduler.ts";
import { callTimeoutMs } from "./locality.ts";
import { active, packGroups, planHygiene, reverted, selectGroups, type DreamGroup, type HygieneRule } from "./dream-select.ts";
import { DREAM_PROMPT, dreamPayload, judgeDream } from "./dream-contract.ts";
import { carryStated, emptyHabitState, habitId, HABIT_INPUT_BYTES, habitInput, habitMaterial, HABIT_PROMPT, isCandidate, joinFound, judgeHabits, listed, listOrder, ownerOf, parseHabitState, restorePatterns, splitReplaced, VOTES, type HabitState, type Pattern, type Replacing } from "./patterns.ts";
import { awaiting, member, onProbe, planProfile, PROBE_WHY, recoverClock, turnDown, type Asked, type ProbeOut, type ProfilePlan } from "./profile.ts";
import { askable, askNow, ENTRY_PROMPT, entryCall, failed, judgeEntries, markWaiting, settleEntries, undecided, type Refused, type Settling } from "./entry.ts";
import { quotesOf } from "./quality.ts";
import { handedOn, seenOf, type Gone } from "./seen.ts";
import { dayBook } from "./data-days.ts";
import { blockOn } from "./resident.ts";
import { Overtaken } from "./erase.ts";

/** A run never retires more than this, merges' absorbed records included; the rest waits. */
export const MAX_RUN_RETIREMENTS = 60;
const EXCERPT_BYTES = 600;
const CALL_EXCERPT_BYTES = 4000;
type Model = NonNullable<ExtensionContext["model"]>;

export interface DreamReport {
	runId: string;
	manual: boolean;
	skipped?: string;
	hygiene: Record<HygieneRule, number>;
	groups: number;
	merged: number;
	mergedAway: number;
	retired: number;
	rewritten: number;
	calls: number;
	usd: number;
	waiting: number;
	models: string[];
	failures: string[];
	events: number;
	/** Operations the host set aside, and why, by rule. */
	setAside: Record<string, number>;
	/** Habits (patterns.ts): records read, patterns known after the run, habit records written.
	 * `notCompared`: statements kept unchecked: no word shared, and a record in another language (`wordedFrom`). `checked`: the
	 * patterns the entry check was asked about (F20). `unanswered`: habits were asked for and no usable answer
	 * came, with each model tried and why (`model: code`). Not set when a call that could have brought one was
	 * held back: then nothing is known of the models. */
	habits: { read: number; patterns: number; added: number; updated: number; retired: number; versions: number; notCompared?: number; checked?: number; unanswered?: string[] };
	/** Each member the run's versions took out on probe, and why (F17 convention 12 ②, rev 179): no event says
	 * so, so this is where it is told. Present only when one went out. */
	outOnProbe?: ProbeOut[];
	/** Each line said outright the entry check worded as another line, which the host does not take (F20): what was
	 * asked about, and the wording given. Present only when there was one. */
	refused?: Refused[];
}
const emptyReport = (runId: string, manual: boolean): DreamReport => ({ runId, manual, hygiene: { duplicates: 0, contained: 0, fragments: 0, conflicts: 0 },
	groups: 0, merged: 0, mergedAway: 0, retired: 0, rewritten: 0, calls: 0, usd: 0, waiting: 0, models: [], failures: [], events: 0, setAside: {},
	habits: { read: 0, patterns: 0, added: 0, updated: 0, retired: 0, versions: 0 } });
export const changedSomething = (r: DreamReport): boolean => r.events > 0;
export function summarize(r: DreamReport): string {
	if (!r?.hygiene) return "incomplete";
	const hygiene = r.hygiene.duplicates + r.hygiene.contained + r.hygiene.fragments + (r.hygiene.conflicts ?? 0);
	return `${r.groups} group(s): merged ${r.merged + r.mergedAway}→${r.merged}, retired ${r.retired}, rewritten ${r.rewritten}; `
		+ `hygiene retired ${hygiene} (duplicates ${r.hygiene.duplicates}, contained ${r.hygiene.contained}, fragments ${r.hygiene.fragments}, stale conflicts ${r.hygiene.conflicts ?? 0}); `
		+ (r.habits && (r.habits.read || r.habits.added || r.habits.updated || r.habits.retired || r.habits.versions)
			? `habits: read ${r.habits.read}, ${r.habits.patterns} pattern(s), added ${r.habits.added}, updated ${r.habits.updated}, retired ${r.habits.retired}`
				+ `${r.habits.checked ? `, checked ${r.habits.checked}` : ""}${r.habits.versions ? `, ${r.habits.versions} profile version(s)` : ""}${r.habits.notCompared ? `, ${r.habits.notCompared} statement(s) not compared` : ""}; ` : "")
		+ `${r.calls} call(s)${r.usd ? `, $${r.usd.toFixed(2)} reported` : ""}${r.failures.length ? `; failed: ${r.failures.join(", ")}` : ""}`
		+ (Object.keys(r.setAside ?? {}).length ? `; set aside: ${Object.entries(r.setAside).map(([k, n]) => `${n}× ${k}`).join(", ")}` : "")
		+ outOnProbe(r)
		+ (Array.isArray(r.refused) ? r.refused.filter((x) => typeof x?.given === "string" && typeof x.worded === "string")
			.map((x) => `; said outright, not taken as worded: ${x.id} "${x.given}" => "${x.worded}"`).join("") : "");
}
/** The members a run took out on probe, each by id, its clock and version, grouped by why. Read wide: a stored
 * report from an older release has none, and an entry out of shape is left out. */
function outOnProbe(r: DreamReport): string {
	const out = Array.isArray(r.outOnProbe) ? r.outOnProbe.filter((o) => !!o && typeof o.id === "string" && typeof o.applies === "string"
		&& Number.isSafeInteger(o.version) && Object.hasOwn(PROBE_WHY, o.why)) : [];
	return (Object.keys(PROBE_WHY) as (keyof typeof PROBE_WHY)[]).map((why) => out.filter((o) => o.why === why))
		.filter((list) => list.length).map((list) => `; out on probe ${PROBE_WHY[list[0]!.why]}: `
			+ list.map((o) => `${o.id} (${o.applies === "global" ? "everywhere" : o.applies}, version ${o.version})`).join(", ")).join("");
}

/** Automatic runs in a row in which no model gave a usable answer about habits, before the person is told. */
export const UNANSWERED_RUNS = 2;
/** Whether to say that habits get no answer, once a row of failed runs: from the runs there were, newest first.
 * The row ends at a run that read an answer, whoever started it. A run the person started told them itself, and
 * one that asked nothing says nothing; both are passed over. `first` names the row; `tried` is each model that
 * failed in it and why, newest first, at most four. */
export function habitsUnanswered(runs: Iterable<{ id: string; data: Record<string, unknown> }>): { first: string; newest: string; runs: number; tried: string[] } | undefined {
	const tried: string[] = [];
	let first = "", newest = "", n = 0;
	for (const { id, data } of runs) {
		const habits = data.habits as Partial<DreamReport["habits"]> | undefined;
		if (data.unansweredTold) return undefined;
		if (Number(habits?.read) > 0) break;
		if (data.manual || !Array.isArray(habits?.unanswered)) continue;
		if (!n++) newest = id;
		first = id;
		for (const x of habits.unanswered) if (typeof x === "string" && tried.length < 4 && !tried.includes(x)) tried.push(x);
	}
	return n >= UNANSWERED_RUNS ? { first, newest, runs: n, tried } : undefined;
}

const QUIET_WEEK_MS = 7 * 86_400_000;
/** Whether an automatic run is due. Cheapest checks first; idle and scan throttling are the caller's. */
export function dreamDue(store: MemoryStore, policy: DreamPolicy, now = Date.now()): { due: boolean; why: string } {
	if (!policy.enabled) return { due: false, why: "disabled" };
	const state = store.dreamState();
	// A backlog bigger than one run can clear is worked through four times as often (at least an hour
	// apart); each run's group and call budget, and the shared spend ceilings, stay as they are (#86).
	const usual = state.waiting > policy.groupsPerRun ? Math.max(1, policy.minHours / 4) : policy.minHours;
	// One that ended before its work was done, as the session closed or learning had to go first, is no run for the day: the next
	// goes on from it an hour later, whatever is new since. Cut off again and again with nothing answered, it waits twice as long each time.
	// Nor is one that reached no model, once a model has answered somebody since: one more run that day, and if that reaches none either, the next day's.
	const hours = state.cut ? Math.min(usual, 2 ** (state.cut - 1)) : state.down === 1 && state.lastRunAt && store.answeredSince(Date.parse(state.lastRunAt)) ? 1 : usual;
	if (state.lastRunAt && now - Date.parse(state.lastRunAt) < hours * 3_600_000)
		return { due: false, why: `next after ${new Date(Date.parse(state.lastRunAt) + hours * 3_600_000).toISOString()}` };
	if (state.lastRunAt && !state.waiting && !state.cut && !state.down) {
		const material = store.dreamMaterial(state);
		// With habits on, a quiet user who works a session or two a week still gets a run each week they
		// work: without it a habit said in three of their sessions waited weeks for the next run to be
		// counted. With habits off nothing waits on it, so the thresholds stand as they were.
		const quietWeek = policy.habits && material.sessions > 0 && now - Date.parse(state.lastRunAt) >= QUIET_WEEK_MS;
		if (material.sessions < policy.minSessions && material.changes < policy.minChanges && !quietWeek)
			return { due: false, why: `waiting for ${policy.minSessions} sessions or ${policy.minChanges} changes (now ${material.sessions} and ${material.changes})` };
	}
	if (store.learningBusy(now)) return { due: false, why: "learning has work" };
	return { due: true, why: "due" };
}

/** The lines of a record's stored source evidence that say most about it, already redacted. */
function excerptFor(store: MemoryStore, m: DurableMemory): string | undefined {
	const source = store.sourceContent(m.sourceEntryId);
	if (!source) return undefined;
	const own = features(m.content);
	const lines = redactEvidence(source.kind, source.content).split(/\n|(?<=\.)\s+/u).map((l) => l.trim()).filter((l) => l.length > 8);
	const ranked = lines.map((line) => ({ line, score: containment(features(line), own) })).filter((x) => x.score > 0.3)
		.sort((a, b) => b.score - a.score).slice(0, 2).map((x) => clipBytes(x.line, EXCERPT_BYTES / 2));
	return ranked.length ? ranked.join(" … ") : undefined;
}

export interface DreamOptions {
	policy: DreamPolicy;
	manual?: boolean;
	complete?: CompleteMemory;
	onUsage?: UsageSink;
	timeoutMs?: number;
	/** Called with each model just before it is asked, so the host can say where the work is going. */
	onRoute?: (model: Model) => void;
	/** Whether the host lets a call to this model go out (`HostOptions.beforeRequest`). A no ends the run's calls,
	 * as a used-up budget does. */
	allow?: (model: Model) => Promise<boolean>;
	/** What reading dream.json found and read differently, said in the run's report. */
	warning?: string;
	/** The resident block has a place to go (`blockOn`); missing: it has. */
	blockPlaced?: boolean;
	/** The host can give a session's own turns (`blockOn`, F17 convention 5); missing: it can. */
	hasTurns?: boolean;
	/** A host is told the result of an automatic run (`onNotice`): one that changed something is stored as
	 * `untold` until the host has it, so what it missed is told again. */
	tellHost?: boolean;
}
/** The options of a run, and who has answered in it so far. */
interface Run extends DreamOptions {
	/** The models (`modelKey`) that brought no answer to a call of this run. */
	silent: Set<string>;
	/** The one that answered last, unless it has gone silent since. */
	answered?: string;
	/** The last call found no way to a model: every route rests, this one was closed, or the host let it go to none. */
	down?: boolean;
	/** It stops before its work is done: learning goes first, a ceiling leaves it no call, or the person turned down what
	 * a question holds while it was asked. */
	cut?: boolean;
}
/** A model that fails so was waited for and said nothing (F39). A refusal is an answer, and a host's no is no failure. */
const SILENT: readonly FailureCode[] = ["timeout", "provider", "interrupted"];
/**
 * One run: deterministic hygiene, then model operations over the groups worth a call, each group
 * applied as one undoable event. Learning keeps priority: an automatic run stops when learning has
 * work, and every call is reserved under the shared hourly and daily ceilings.
 *
 * Every write of the run checks first that the run still has the lease (`MemoryStore.dreaming`). It is gone
 * when the memory was erased meanwhile: what the run read is not there any more, and must not come back
 * with what it writes. Then the run ends at its next write, before another call is made.
 */
export async function runDream(base: MemoryStore, ctx: ExtensionContext, signal: AbortSignal, given: DreamOptions): Promise<DreamReport> {
	const runId = randomUUID().replace(/-/gu, "").slice(0, 8);
	const options: Run = { ...given, silent: new Set() }, manual = !!options.manual;
	const report = emptyReport(runId, manual);
	if (!base.dreamLease(runId)) return { ...report, skipped: "another Pi process is dreaming" };
	if (options.warning) report.failures.push(`dream.json: ${options.warning}`);
	const startedAt = new Date().toISOString();
	const watermark = base.historyWatermark();
	const store = base.dreaming(runId);
	const phases = async (): Promise<void> => {
		store.startDreamRun(runId, { manual });
		// Phase 1: free and deterministic.
		const before = store.readMemories();
		const byIdBefore = new Map(before.map((m) => [m.id, m]));
		for (const plan of planHygiene(before, store.dreamContext())) {
			const changes: DurableMemory[] = [], expected = new Map<string, number>();
			for (const { id, by } of plan.retire) {
				const m = byIdBefore.get(id)!;
				expected.set(id, m.revision);
				changes.push({ ...m, status: "forgotten", revision: m.revision + 1, ...(by ? { supersededBy: by } : {}) });
			}
			if (store.applyDream(changes, expected, "local", `Dream ${runId} hygiene: ${plan.rule}=${changes.length}`, plan.rule === "conflicts")) {
				report.hygiene[plan.rule] += changes.length; report.events++;
				// A duplicate, or a record another says all of, was said where the one that stands now was too.
				if (plan.rule === "duplicates" || plan.rule === "contained") handOn(store, plan.retire.filter((r): r is Gone => !!r.by));
			}
		}
		// Phase 2: the groups worth a model call, packed several to a call.
		const memories = store.readMemories();
		const byId = new Map(memories.map((m) => [m.id, m]));
		const dctx = store.dreamContext();
		const selection = selectGroups(memories, dctx, options.policy.groupsPerRun);
		report.waiting = selection.waiting;
		const primary = ctx.model;
		if (!primary) {
			report.skipped = "no model selected";
			// Counting habits again is free: one that no longer passes is still retired.
			if (!signal.aborted) await findHabits(store, ctx, undefined, signal, options, report);
			return;
		}
		let removed = 0, processed = 0;
		for (const packed of packGroups(selection.groups, byId).slice(0, options.policy.callsPerRun)) {
			if (signal.aborted || (!manual && store.learningBusy())) break;
			store.renewDream(runId);
			// The records were read before the first call, minutes ago by now. A group with one the person forgot or
			// corrected since is not sent: it waits for the next run, as it then stands.
			const gone = movedSince(store, recordsOf(packed, byId));
			const call = packed.filter((g) => !g.ids.some((id) => gone.has(id)));
			if (!call.length) continue;
			const sent = recordsOf(call, byId);
			// Nothing is quoted from a source that holds what the person turned down: it would go out, and could be
			// written back into a record, as what is quoted supports the answer's wording.
			const quotable = store.quotable(), quoted = new Set<string>();
			const { input, labels, support } = dreamPayload(call, byId, dctx, ((budget) => (m: DurableMemory) => {
				if (budget <= 0 || !quotable(m.sourceEntryId)) return undefined;
				const text = excerptFor(store, m);
				if (text) { budget -= Buffer.byteLength(text); quoted.add(m.sourceEntryId); }
				return text;
			})(CALL_EXCERPT_BYTES));
			const question: Question = { still: () => !movedSince(store, sent).size && allQuotable(store, quoted) };
			const reply = await routedCall(store, ctx, primary, DREAM_PROMPT, input, signal, options, report, question);
			if (reply === "stop") break;
			if (!reply) { if (!question.held && !question.closed) store.markDreamSeen(sent.keys(), true); continue; }
			// Turned down while the model answered: the answer may be worded from it, so the groups wait for the next run.
			if (!allQuotable(store, quoted)) continue;
			let outcome;
			try { outcome = judgeDream(reply.text, labels, byId, dctx, support); }
			catch (error) {
				report.failures.push(`${reply.model}: ${failureCode(error)}${error instanceof EvolutionError && error.diagnostic.reason ? `/${error.diagnostic.reason}` : ""}`);
				store.markDreamSeen(call.flatMap((g) => g.ids), true);
				continue;
			}
			for (const [reason, n] of Object.entries(outcome.reasons)) report.setAside[reason] = (report.setAside[reason] ?? 0) + n;
			const planned = new Map(outcome.plans.map((p) => [p.group, p]));
			// A new text may be worded from any record of its group, not only from those the plan changes, which are all
			// that `applyDream` looks at. A group with one turned down while the model answered waits for the next run too.
			const turned = movedSince(store, sent);
			for (const group of call) {
				if (group.ids.some((id) => turned.has(id))) continue;
				const plan = planned.get(group);
				if (plan) {
					if (removed + plan.retired + plan.mergedAway > MAX_RUN_RETIREMENTS) continue; // waits for the next run
					const event = store.applyDream(plan.changes, plan.expected, "model",
						`Dream ${runId} ${reply.model}: ${plan.label} merged ${plan.merged + plan.mergedAway}→${plan.merged} retired=${plan.retired} rewritten=${plan.rewritten}`);
					if (!event) continue; // something moved since selection: the group stays for later
					handOn(store, plan.gone);
					removed += plan.retired + plan.mergedAway; report.events++;
					report.merged += plan.merged; report.mergedAway += plan.mergedAway; report.retired += plan.retired; report.rewritten += plan.rewritten;
				}
				report.groups++; processed++;
				// A merge's survivor stays changed for the next run. Only the closest few unchanged records
				// are sent beside a changed one, so a long list the model starts merging is merged a few
				// records per run: the next run offers the survivor again with its next closest few, and
				// the list is left once the model answers that nothing more is to merge.
				// (mergedFrom keeps only the last few ids, so a survivor is one that names a record it did not.)
				const survivors = new Set(plan?.changes.filter((c) => c.status !== "forgotten"
					&& (c.mergedFrom ?? []).some((id) => !(byId.get(c.id)?.mergedFrom ?? []).includes(id))).map((c) => c.id) ?? []);
				// A group the reply set aside for naming a record outside it, or one twice, was not
				// answered: it is retried like the groups of a failed call, once, until it changes.
				store.markDreamSeen(group.ids.filter((id) => !survivors.has(id)), outcome.unanswered.has(group));
			}
		}
		report.waiting = Math.max(0, selection.waiting - processed);
		// Phase 3: habits, after the merges so it reads the records as they now stand.
		if (!signal.aborted && (manual || !store.learningBusy())) await findHabits(store, ctx, primary, signal, options, report);
		else options.cut = true;
	};
	let kept = false;
	try { await phases(); }
	catch (error) {
		if (!(error instanceof Overtaken)) throw error;
		report.failures.push("ended early, another Pi process took over");
	} finally {
		kept = base.finishDreamRun(runId, options.tellHost && !manual && changedSomething(report) ? { ...report, untold: true } : report, startedAt, watermark, report.waiting, undefined,
			{ cut: !!options.cut || signal.aborted, down: !!options.down, answered: report.models.length > 0 });
		base.dreamLease(runId, Date.now(), true);
	}
	// Erased while it ran: nothing it did is left, and there is nothing to tell of it.
	return kept ? report : { ...emptyReport(runId, manual), skipped: "the memory was erased meanwhile" };
}

/** At most one answer to each of two questions (I15). One finds habits: the records of one owner that changed
 * since it was last read (all of them the first time), beside the patterns found so far. Then every pattern is
 * counted again, free and local, and the habit records follow the count. The other is asked only when something
 * would come into the profile, or replace a line of it: the entry check (entry.ts), which reads what each session
 * really said.
 * With `habits` off nothing is read or asked and no habit is added, but the ones there are still counted,
 * and retired when they no longer pass. */
async function findHabits(store: MemoryStore, ctx: ExtensionContext, primary: Model | undefined, signal: AbortSignal, options: Run, report: DreamReport): Promise<void> {
	const saved = store.habitState(), parsed = parseHabitState(saved);
	let state = parsed ?? emptyHabitState();
	// Patterns whose list was lost come back from the members that carry their key, before any model
	// call, so the members keep their ids (rather than leaving as orphans and joining again anew).
	const restored = restorePatterns(state, store.readMemories());
	if (saved !== undefined && !parsed) report.failures.push(`habits: state unreadable, ${restored} pattern(s) rebuilt from the profile, the rest are found again`);
	if (!options.policy.habits && !state.patterns.length) return;
	const notOwn = store.notOwnSessions();
	// The person marked sessions not theirs, or took a mark back, since the last read: read everything
	// again. A record said only in a session taken back was never read, and nothing else would bring it.
	const disowned = [...store.disownedSessions().keys()].sort();
	const marks = disowned.length ? fingerprint(JSON.stringify(disowned)) : undefined;
	if (state.disowned !== marks) {
		state.read = {};
		if (marks) state.disowned = marks; else delete state.disowned;
	}
	const replaced = new Map<string, Replacing>(), lasting = new Set<string>();
	// The probe counts and takes members out only while the block they are taken out of is on (T8 convention 2),
	// and the habits are marked as in it only then (F13): one test, `blockOn`.
	const on = blockOn(options.policy, options.blockPlaced ?? true, options.hasTurns ?? true);
	const probeEvery = on ? options.policy.probeEvery : 0;
	if (options.policy.habits && primary) {
		const watermark = store.historyWatermark();
		const owners = new Map<string, DurableMemory[]>();
		const all = store.readMemories();
		for (const m of habitMaterial(all, notOwn)) {
			const owner = ownerOf(m.scope);
			(owners.get(owner) ?? owners.set(owner, []).get(owner)!).push(m);
		}
		// One owner a run: a host's members are never read together. The one with the most to read goes first.
		const changed = new Map<number, Set<string>>();
		let owner: string | undefined, fresh: DurableMemory[] = [];
		for (const [o, records] of [...owners].sort(([a], [b]) => a.localeCompare(b))) {
			const read = state.read[o];
			const since = read && (changed.get(read.watermark) ?? changed.set(read.watermark, store.changedSince(read.watermark)).get(read.watermark)!);
			const backlog = new Set(read?.backlog ?? []);
			const unread = read ? records.filter((m) => since!.has(m.id) || backlog.has(m.id)) : records;
			if (unread.length > fresh.length) { owner = o; fresh = unread; }
		}
		if (owner && fresh.length) {
			store.renewDream(report.runId);
			// The habits in the resident block now are marked, so the model can tell the assistant following one from the
			// person saying it: none while the block is off, and not those out on probe or not in it yet (`awaiting`) (T5
			// convention 11, T8 convention 6).
			const byId = new Map(all.map((m) => [m.id, m]));
			const out = probeEvery ? onProbe(store.profileState().state, (id) => byId.get(id)) : new Map();
			const resident = new Set(on ? all.filter((m) => member(m) && !awaiting(m) && m.habit?.key && ownerOf(m.scope) === owner && !out.has(m.id)).map((m) => m.habit!.key!) : []);
			const call = habitInput(fresh, listOrder(listed(state.patterns, owner, byId), byId), HABIT_INPUT_BYTES, resident);
			// One answer a run, never two models' groupings joined: only a call that brought none goes to a stand-in.
			const once: OneAnswer = { what: "habits", still: () => !movedSince(store, byId).size, tried: [] };
			const reply = await routedCall(store, ctx, primary, HABIT_PROMPT, call.input, signal, options, report, once);
			if ((!reply || reply === "stop") && once.tried.length && !once.held && !signal.aborted) report.habits.unanswered = once.tried;
			if (reply && reply !== "stop") {
				try {
					const judged = judgeHabits(reply.text, { ...call, quoted: new Set(fresh.filter((m) => quotesOf(m)?.length).map((m) => m.id)) });
					for (const [why, n] of Object.entries(judged.setAside)) report.setAside[`habits: ${why}`] = (report.setAside[`habits: ${why}`] ?? 0) + n;
					if (judged.notCompared) report.habits.notCompared = (report.habits.notCompared ?? 0) + judged.notCompared;
					for (const [older, by] of joinFound(state, owner, judged.found, byId, report.setAside)) replaced.set(older, { owner, by });
					state.read[owner] = { watermark, backlog: call.left };
					report.habits.read += call.sent.length;
				} catch (error) {
					report.failures.push(`${reply.model}: habits ${failureCode(error)}`);
					report.habits.unanswered = [...once.tried, `${reply.model}: ${failureCode(error)}`];
				}
			}
		}
	}
	const memories = store.readMemories();
	const dctx = store.dreamContext();
	const { state: clocks, lost } = store.profileState();
	const versions = store.profileVersions();
	// A state that cannot be read: each clock goes on from its newest version event, so no version is numbered twice.
	if (lost) report.failures.push("profile: state unreadable, clocks recovered from history");
	const byId = new Map(memories.map((m) => [m.id, m])), book = dayBook(store.sourceDays(), notOwn);
	// What an earlier run had no answer for is asked again as it was found then (F20 convention 4). A claim is
	// dropped once the older line is gone. `late`: one its version settled without.
	const late = new Set<string>();
	let moved: ((p: Pattern) => boolean) | undefined;
	for (const p of state.patterns) {
		if (p.check?.asks?.due) late.add(p.key);
		for (const older of Object.keys(p.check?.claims ?? {})) {
			const m = byId.get(habitId(p.owner, older));
			if (!m || !active(m) || !m.habit) delete p.check!.claims![older];
			else if (!replaced.has(older)) replaced.set(older, { owner: p.owner, by: p.key });
		}
	}
	const known = store.knownSessions(), disownedAt = store.disownedSessions(), shown = store.residentShown(), confirmed = new Set<string>(), now = Date.now();
	const droppedAt: MemoryStore["droppedAt"] = (id, standing) => store.droppedAt(id, standing);
	// Before anything is asked: a line turned down is asked about anew, on what the person said since.
	turnDown(state, { byId, now, droppedAt, reverted: (m) => reverted(m, dctx) });
	// After that, so of a line they brought back too (K119).
	splitReplaced(state, byId);
	// What the person said outright is asked about for itself, whatever the habit call made of it (F43).
	if (options.policy.habits) {
		carryStated(state, habitMaterial(memories, notOwn), byId, notOwn, book, store);
		for (const p of state.patterns) if (isCandidate(p, byId)) lasting.add(p.key);
	}
	/** The plans for a list of patterns, what in it waits for the entry check, and what the run has to say of them. */
	const plan = (from: HabitState) => {
		const waiting: Asked[] = [], aside: Record<string, number> = {}, warned: string[] = [];
		const plans = planProfile(from, replaced, { byId, notOwn, disowned: disownedAt, book, ...(known ? { known } : {}),
			now, runId: report.runId, blocked: (scope, text) => store.textBlocked(scope, text), reverted: (m) => reverted(m, dctx), droppedAt, putRight: (id) => store.putRight(id),
			join: options.policy.habits, clocks: (owner, applies) => clocks.clocks[owner]?.[applies] ?? recoverClock(versions, owner, applies),
			warn: (line) => warned.push(line), lasting, probeEvery, shown, entry: { ask: (a) => waiting.push(a), confirmed, late, ...(moved ? { moved } : {}) } }, aside);
		return { plans, waiting: askable(store, waiting, { state: from, byId, notOwn, book }), aside, warned };
	};
	// Planned on a copy first. Only when something waits is a call made, and the profile planned again with its answer.
	const trial = structuredClone(state);
	let planned = plan(trial);
	if (planned.waiting.length && primary && options.policy.habits && !signal.aborted) {
		// Asked about all of it once, then again, in the other order, about the statements of the person's own that are not
		// settled and what is said to be one of those (F43); not once they changed something meanwhile.
		let ask: Asked[] | undefined = planned.waiting;
		for (let calls = 0; ask?.length && calls < MAX_CHECKS; calls++) {
			if (calls && (signal.aborted || movedMeanwhile(store, byId, notOwn).any)) { options.cut = true; break; }
			ask = (await checkEntries(store, ctx, primary, signal, options, report, { state, byId, notOwn, book, replaced, confirmed, lasting }, ask))?.reverse();
		}
		const { rests } = movedMeanwhile(store, byId, notOwn);
		if (late.size) moved = rests;
		// A statement they took back while a call was out does not come in on it, and nothing keeps its words.
		for (const p of state.patterns) if (rests(p)) lasting.delete(p.key);
		state.patterns = state.patterns.filter((p) => !isCandidate(p, byId) || !rests(p));
		planned = plan(state);
	} else state = trial;
	markWaiting(state, planned.waiting);
	for (const [why, n] of Object.entries(planned.aside)) report.setAside[why] = (report.setAside[why] ?? 0) + n;
	report.failures.push(...planned.warned);
	for (const plan of planned.plans) {
		const what = plan.kind === "profile_version" ? `version ${plan.header.version} of ${plan.header.applies}` : "change";
		let events: string[] | undefined, out: ProbeOut[] = [];
		// Each plan is written all or nothing, and one that cannot be written never stops the others or
		// the run: it is reported, and a version is tried again next run.
		try { events = store.applyProfileChange(plan, `Dream ${report.runId} ${profileReason(plan)}`, (members) => { out = members; }); }
		catch (error) {
			if (error instanceof Overtaken) throw error;
			report.failures.push(`profile: ${what} not written (${error instanceof Error ? error.message : String(error)})`);
			continue;
		}
		if (!events) {
			// Someone changed a record it names since it was made.
			report.failures.push(`profile: ${what} not written, records changed meanwhile`);
			continue;
		}
		report.events += events.length;
		if (out.length) (report.outOnProbe ??= []).push(...out);
		// A replacement carried out: the older pattern leaves the list now that it is written (convention 17).
		if (plan.retire?.length) { const gone = new Set(plan.retire); state.patterns = state.patterns.filter((p) => !gone.has(habitId(p.owner, p.key))); }
		if (plan.kind === "profile_version") report.habits.versions++;
		report.habits.added += plan.header.added.length; report.habits.retired += plan.header.removed.length;
		report.habits.updated += plan.header.moved.length + plan.updated + (plan.header.rebased?.length ?? 0);
	}
	report.habits.patterns = state.patterns.length;
	store.setHabitState(state);
	// A member out on probe said again since: back in the block from the next session (T8 convention 3).
	if (probeEvery) try { store.endProbe(); } catch (error) { if (error instanceof Overtaken) throw error; report.failures.push(`profile: probe not checked (${error instanceof Error ? error.message : String(error)})`); }
}

/** Calls of the entry check a run makes at most: VOTES answers that agree take that many (F43). */
const MAX_CHECKS = 2 * VOTES - 1;
/** The entry check (F20, entry.ts): one call about what waits, for one owner, and what it answers goes onto the
 * patterns. Whatever gets no usable answer still waits, and the next run asks again. Returns what is to be asked about
 * once more in this one, in the order it was sent; undefined when no answer came. */
async function checkEntries(store: MemoryStore, ctx: ExtensionContext, primary: Model, signal: AbortSignal, options: Run, report: DreamReport,
	c: Omit<Settling, "aside" | "refused">, waiting: readonly Asked[]): Promise<Asked[] | undefined> {
	// Told on a copy of the list: the patterns themselves carry the answer.
	const real = new Map(c.state.patterns.map((p) => [p.key, p]));
	const all = waiting.flatMap((a) => { const pattern = real.get(a.pattern.key); return pattern ? [{ ...a, pattern }] : []; });
	// A host's members are never asked about together; the one with the most to ask about goes first, and among equals the
	// one whose lines went without an answer less often, so one no model answers about does not hold up the others.
	const owners = new Map<string, Asked[]>();
	for (const a of all) (owners.get(a.pattern.owner) ?? owners.set(a.pattern.owner, []).get(a.pattern.owner)!).push(a);
	const tried = (list: readonly Asked[]) => list.reduce((n, { pattern: { check } }) => n + (check?.asks?.down ? 0 : check?.asks?.fails ?? 0), 0);
	const next = [...owners].map(([owner, list]) => ({ owner, asked: askNow(list, c.state.atMost?.[owner]), tried: tried(list) }))
		.sort((a, b) => b.asked.length - a.asked.length || a.tried - b.tried)[0];
	if (!next?.asked.length) return;
	const { owner, asked } = next;
	const aside = (why: string) => { report.setAside[why] = (report.setAside[why] ?? 0) + 1; };
	const call = entryCall(store, asked, c, aside);
	if (!call) return;
	store.renewDream(report.runId);
	const stillSays = () => { const only = call.parts.length ? store.quotedOnly() : undefined; return allQuotable(store, call.quoted) && call.parts.every((p) => only!(p.id, p.of) === p.text); };
	const question: OneAnswer = { what: "entry check", still: () => !movedSince(store, c.byId).size && stillSays(), tried: [] };
	const reply = await routedCall(store, ctx, primary, ENTRY_PROMPT, call.input, signal, options, report, question);
	if (reply === "stop") return;
	// As with a merge: what it quoted was turned down meanwhile, so what waits is asked about again without it.
	if (reply && !stillSays()) { options.cut = true; return; }
	const giveUp = (a: Asked, why: string) => {
		const id = habitId(a.pattern.owner, a.pattern.key);
		if (failed(a)) report.failures.push(`entry check: ${id} set down for a week, or until another session says it (${why})`);
	};
	// No model answered: that says nothing of any one line, and may be because there were too many of them. The next run
	// asks about half as many, down to one alone, which then counts as a failure of its own (F39). A model that did
	// answer, by refusing or with nothing to read, counts for each of them, and they are asked one at a time.
	if (!reply) {
		if (question.closed) return;
		if (call.candidates.size > 1 && !question.answered) (c.state.atMost ??= {})[owner] = Math.ceil(call.candidates.size / 2);
		else for (const { asked: a } of call.candidates.values()) giveUp(a, "no answer");
		return;
	}
	// Answered: twice as many next time, until nothing of theirs waits (`markWaiting`).
	if (c.state.atMost?.[owner]) c.state.atMost[owner]! *= 2;
	report.habits.checked = Math.max(report.habits.checked ?? 0, call.candidates.size);
	let verdicts: ReturnType<typeof judgeEntries>;
	try { verdicts = judgeEntries(reply.text, call); }
	catch (error) {
		report.failures.push(`${reply.model}: entry check ${failureCode(error)}`);
		for (const { asked: a } of call.candidates.values()) giveUp(a, "no answer");
		return;
	}
	for (const [label, v] of verdicts) if (typeof v === "string") { aside(`entry check: ${v}`); giveUp(call.candidates.get(label)!.asked, v); }
	const waits = settleEntries(call, verdicts, { ...c, aside, refused: (r) => (report.refused ??= []).push(r) });
	return all.filter((a) => a.pattern.owner === owner && c.state.patterns.includes(a.pattern) && (undecided(a) || waits.has(a.pattern.key)));
}

/** Where the records that went were said counts for the one that says the same now. Read as the store has them now: one may
 * have been given another's just before, or been said again while the model answered. */
function handOn(store: MemoryStore, gone: readonly Gone[]): void {
	for (const [by, pairs] of handedOn(gone, (id) => { const m = store.memory(id); return m ? seenOf(m) : []; })) store.addSeen(by, pairs);
}

/** What a profile event says it did, for the person reading history. */
function profileReason(plan: ProfilePlan): string {
	const h = plan.header, where = h.applies === "global" ? "everywhere" : h.applies;
	return `${plan.kind === "profile_version" ? `profile version ${h.version} (${where}, data days ${h.dataDays![0]}..${h.dataDays![1]})` : `profile change (${where})`}: `
		+ `added=${h.added.length} removed=${h.removed.length} moved=${h.moved.length} updated=${plan.updated}${h.replaced?.length ? ` replaced=${h.replaced.length}` : ""}`
		+ `${h.rebased?.length ? ` said-outright=${h.rebased.length}` : ""}`;
}

/** Whether every one of these sources may still be quoted (`MemoryStore.quotable`). */
const allQuotable = (store: MemoryStore, sources: ReadonlySet<string>): boolean => !sources.size || [...sources].every(store.quotable());

/** The records of these groups as the run read them. */
const recordsOf = (groups: readonly DreamGroup[], byId: ReadonlyMap<string, DurableMemory>): Map<string, DurableMemory> =>
	new Map(groups.flatMap((g) => g.ids).map((id) => [id, byId.get(id)!]));

/** Which of the records a run read do not read as they did any more: what the person forgot or corrected while a
 * model was asked is not sent in a later call, nor to a second model, nor written back by the answer. The habits and the entry check look at every
 * record, not only at the ones they are about: they carry the lines of the profile and the habits found so far too. */
function movedSince(store: MemoryStore, as: ReadonlyMap<string, DurableMemory>): Set<string> {
	const now = new Map(store.readMemories().map((m) => [m.id, m]));
	return new Set([...as].filter(([id, a]) => { const b = now.get(id); return !b || a.content !== b.content || active(a) !== active(b); }).map(([id]) => id));
}

/** What the person has acted on since the run read the store: a record forgotten, corrected, undone or marked not
 * theirs, or a session marked so. `any` of it, and whether a pattern `rests` on it. */
function movedMeanwhile(store: MemoryStore, byId: ReadonlyMap<string, DurableMemory>, notOwn: ReadonlySet<string>): { any: boolean; rests: (p: Pattern) => boolean } {
	const moved = movedSince(store, byId), now = new Map(store.readMemories().map((m) => [m.id, m]));
	for (const [id, m] of byId) if (!!m.notMine !== !!now.get(id)?.notMine) moved.add(id);
	const sessions = [...store.notOwnSessions()].some((session) => !notOwn.has(session));
	// Counted already, so its list names the records as they stood then, one that dreaming merged by what it became.
	return { any: sessions || moved.size > 0, rests: (p) => sessions || p.cites.some((id) => moved.has(id)) };
}

/** What a call asks, whichever model answers. */
interface Question {
	/** Whether the input may still be sent to a second model. */
	still: () => boolean;
	/** A stand-in was there and was not asked, because `still` or its like said no: that is no failure. */
	held?: boolean;
	/** The key, the quota or a limit kept the call from being answered: no failure of what it asks either. */
	closed?: boolean;
}
/** One a run wants one answer to: the habits and the entry check. No call left this hour holds a stand-in back too. */
interface OneAnswer extends Question {
	what: string;
	/** Each model that gave no usable answer, and why: one resting after an earlier failure counts with that. */
	tried: string[];
	/** One of them did answer: it refused, or there was nothing to read in what it sent. */
	answered?: boolean;
}
/** After these no second model is asked where one answer is wanted: the first did answer, though not usably, or
 * the host cannot make the call at all. */
const NO_SECOND: readonly FailureCode[] = ["invalid_output", "output_limit", "unavailable", "unknown"];

/** The session model first; one stand-in chosen by the failure, as learning chooses one. "stop" ends
 * the run (budget or no route left); undefined is a failed call whose groups wait for a later run.
 * Before the same text is sent again the lease is renewed (after an erase it is gone), and `still` says whether
 * the person has forgotten or corrected what it holds meanwhile: if so the question waits for the next run.
 * One that wants one answer is taken to a stand-in only when no answer came at all, and not while learning waits
 * for its turn either; it then ends as "stop". A refusal is never taken to another model. */
async function routedCall(store: MemoryStore, ctx: ExtensionContext, primary: Model, prompt: string, input: string, signal: AbortSignal,
	options: Run, report: DreamReport, question: Question | OneAnswer): Promise<{ text: string; model: string } | "stop" | undefined> {
	const once = "tried" in question ? question : undefined;
	const complete = options.complete ?? completeMemory;
	let failed: Model | undefined, code: FailureCode | undefined;
	for (let attempt = 0; attempt < 2; attempt++) {
		const candidates = routeCandidates(ctx, store, code, failed);
		// The session model brought no answer earlier in this run and another one has: that one is asked first (F39).
		const stood = !attempt && options.silent.has(modelKey(primary)) ? candidates.filter((m) => modelKey(m) === options.answered) : [];
		const model = [...stood, ...(candidates.length ? candidates : [primary])].find((m) => m !== failed && modelKey(m) !== (failed && modelKey(failed))
			&& store.routeAvailable(modelKey(m), m.provider) && !(failed && m.provider === failed.provider && !siblingEligible(code)));
		if (!model) {
			// Every model that could be asked is resting after failures of its own: that is no answer from them either.
			options.down = true;
			if (!attempt) once?.tried.push(`${modelKey(primary)}: ${store.routeCode(modelKey(primary), primary.provider) ?? "unavailable"}`);
			return attempt ? undefined : "stop";
		}
		const reserve = answerCeiling(model.maxTokens, model.contextWindow) ?? MAX_OUTPUT_TOKENS;
		if (Number.isSafeInteger(model.contextWindow) && model.contextWindow! > 0
			&& estimateTokens(prompt) + estimateTokens(input) + reserve + 400 > model.contextWindow!) {
			failed = model; code = "context_limit"; once?.tried.push(`${modelKey(model)}: ${code}`); continue;
		}
		if (attempt) {
			store.renewDream(report.runId);
			if ((once && !options.manual && store.learningBusy()) || !question.still()) { question.held = true; options.cut ||= !!once; return once && "stop"; }
		}
		const callId = `dream:${report.runId}:${report.calls + 1}`;
		const call = { provider: model.provider, pricing: model.cost, outputTokens: reserve, promptBytes: Buffer.byteLength(prompt) }, bytes = Buffer.byteLength(input);
		// The host is asked only about a call that could go out now, and before it is counted. A no ends the run's calls,
		// and is no failure. Its answer can take a while: what the person forgot or corrected meanwhile is not sent.
		const ready = !options.allow || store.dreamCallReady(modelKey(model), call, bytes);
		if (ready && options.allow) {
			if (!(await options.allow(model))) { question.held = options.down = true; return "stop"; }
			if (!question.still()) { question.held = true; options.cut ||= !!once; return once && "stop"; }
		}
		if (!ready || !store.reserveDreamCall(callId, modelKey(model), call, bytes)) {
			options.cut = true;
			if (!attempt || !once) return "stop";
			once.held = true;
			return undefined;
		}
		report.calls++;
		const limited = AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs ?? callTimeoutMs(model, store.policy))]);
		let cancel: (() => void) | undefined;
		// A provider that does not listen to the signal must not hold the queue learning waits in.
		const cancelled = new Promise<never>((_, reject) => {
			cancel = () => reject(new Error("Dream call cancelled/timed out"));
			limited.addEventListener("abort", cancel, { once: true });
		});
		options.onRoute?.(model);
		try {
			const result = await Promise.race([complete(contextFor(ctx, model), prompt, input, limited, options.onUsage), cancelled]);
			store.finishDreamCall(callId, "done", "", result.diagnostic ?? {});
			report.usd += result.diagnostic?.reportedUsd ?? 0;
			options.answered = modelKey(model); options.down = question.closed = false;
			if (!report.models.includes(result.model)) report.models.push(result.model);
			return { text: result.text, model: result.model };
		} catch (error) {
			code = failureCode(error, limited);
			const diagnostic: Diagnostic = error instanceof EvolutionError ? error.diagnostic : {};
			store.finishDreamCall(callId, signal.aborted ? "cancelled" : "failed", code, diagnostic);
			report.usd += diagnostic.reportedUsd ?? 0;
			report.failures.push(`${modelKey(model)}: ${once ? `${once.what} ` : ""}${code}`);
			if (signal.aborted) return "stop";
			options.down = ROUTE_CODES.includes(code);
			question.closed = options.down && code !== "provider";
			if (SILENT.includes(code)) {
				options.silent.add(modelKey(model));
				if (options.answered === modelKey(model)) delete options.answered;
			}
			once?.tried.push(`${modelKey(model)}: ${code}`);
			if (once && (code === "safety" || code === "invalid_output")) once.answered = true;
			if (code === "safety" || (once && NO_SECOND.includes(code))) return undefined;
			failed = model;
		} finally { limited.removeEventListener("abort", cancel!); }
	}
	return undefined;
}
