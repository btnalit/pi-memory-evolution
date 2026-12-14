import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { completeMemory, type CompleteMemory, type UsageSink } from "../adapter/pi-api.ts";
import type { DurableMemory, MemoryStore } from "./memory-store.ts";
import type { DreamPolicy } from "./dream-policy.ts";
import { answerCeiling, estimateTokens, MAX_OUTPUT_TOKENS } from "./limits.ts";
import { clipBytes, redactEvidence } from "./privacy.ts";
import { containment, features } from "./search.ts";
import { failureCode, EvolutionError, type FailureCode } from "./recovery.ts";
import type { Diagnostic } from "./diagnostics.ts";
import { contextFor, modelKey, routeCandidates, siblingEligible } from "./scheduler.ts";
import { callTimeoutMs } from "./locality.ts";
import { packGroups, planHygiene, selectGroups, type HygieneRule } from "./dream-select.ts";
import { DREAM_PROMPT, dreamPayload, judgeDream } from "./dream-contract.ts";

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
}
const emptyReport = (runId: string, manual: boolean): DreamReport => ({ runId, manual, hygiene: { duplicates: 0, contained: 0, fragments: 0, conflicts: 0 },
	groups: 0, merged: 0, mergedAway: 0, retired: 0, rewritten: 0, calls: 0, usd: 0, waiting: 0, models: [], failures: [], events: 0, setAside: {} });
export const changedSomething = (r: DreamReport): boolean => r.events > 0;
export function summarize(r: DreamReport): string {
	if (!r?.hygiene) return "incomplete";
	const hygiene = r.hygiene.duplicates + r.hygiene.contained + r.hygiene.fragments + (r.hygiene.conflicts ?? 0);
	return `${r.groups} group(s): merged ${r.merged + r.mergedAway}→${r.merged}, retired ${r.retired}, rewritten ${r.rewritten}; `
		+ `hygiene retired ${hygiene} (duplicates ${r.hygiene.duplicates}, contained ${r.hygiene.contained}, fragments ${r.hygiene.fragments}, stale conflicts ${r.hygiene.conflicts ?? 0}); `
		+ `${r.calls} call(s)${r.usd ? `, $${r.usd.toFixed(2)} reported` : ""}${r.failures.length ? `; failed: ${r.failures.join(", ")}` : ""}`
		+ (Object.keys(r.setAside ?? {}).length ? `; set aside: ${Object.entries(r.setAside).map(([k, n]) => `${n}× ${k}`).join(", ")}` : "");
}

/** Whether an automatic run is due. Cheapest checks first; idle and scan throttling are the caller's. */
export function dreamDue(store: MemoryStore, policy: DreamPolicy, now = Date.now()): { due: boolean; why: string } {
	if (!policy.enabled) return { due: false, why: "disabled" };
	const state = store.dreamState();
	// A backlog bigger than one run can clear is worked through four times as often (at least an hour
	// apart); each run's group and call budget, and the shared spend ceilings, stay as they are (#86).
	const hours = state.waiting > policy.groupsPerRun ? Math.max(1, policy.minHours / 4) : policy.minHours;
	if (state.lastRunAt && now - Date.parse(state.lastRunAt) < hours * 3_600_000)
		return { due: false, why: `next after ${new Date(Date.parse(state.lastRunAt) + hours * 3_600_000).toISOString()}` };
	if (state.lastRunAt && !state.waiting) {
		const material = store.dreamMaterial(state);
		if (material.sessions < policy.minSessions && material.changes < policy.minChanges)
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
}
/**
 * One run: deterministic hygiene, then model operations over the groups worth a call, each group
 * applied as one undoable event. Learning keeps priority: an automatic run stops when learning has
 * work, and every call is reserved under the shared hourly and daily ceilings.
 */
export async function runDream(store: MemoryStore, ctx: ExtensionContext, signal: AbortSignal, options: DreamOptions): Promise<DreamReport> {
	const runId = randomUUID().replace(/-/gu, "").slice(0, 8);
	const manual = !!options.manual;
	const report = emptyReport(runId, manual);
	if (!store.dreamLease(runId)) return { ...report, skipped: "another Pi process is dreaming" };
	const startedAt = new Date().toISOString();
	const watermark = store.historyWatermark();
	store.startDreamRun(runId, { manual });
	try {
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
			}
		}
		// Phase 2: the groups worth a model call, packed several to a call.
		const memories = store.readMemories();
		const byId = new Map(memories.map((m) => [m.id, m]));
		const dctx = store.dreamContext();
		const selection = selectGroups(memories, dctx, options.policy.groupsPerRun);
		report.waiting = selection.waiting;
		const primary = ctx.model;
		if (!primary) { report.skipped = "no model selected"; return report; }
		let removed = 0, processed = 0;
		for (const call of packGroups(selection.groups, byId).slice(0, options.policy.callsPerRun)) {
			if (signal.aborted || (!manual && store.learningBusy())) break;
			store.dreamLease(runId);
			const { input, labels, support } = dreamPayload(call, byId, dctx, ((budget) => (m: DurableMemory) => {
				if (budget <= 0) return undefined;
				const text = excerptFor(store, m);
				if (text) budget -= Buffer.byteLength(text);
				return text;
			})(CALL_EXCERPT_BYTES));
			const reply = await routedCall(store, ctx, primary, input, signal, options, report);
			if (reply === "stop") break;
			if (!reply) { store.markDreamSeen(call.flatMap((g) => g.ids), true); continue; }
			let outcome;
			try { outcome = judgeDream(reply.text, labels, byId, dctx, support); }
			catch (error) {
				report.failures.push(`${reply.model}: ${failureCode(error)}${error instanceof EvolutionError && error.diagnostic.reason ? `/${error.diagnostic.reason}` : ""}`);
				store.markDreamSeen(call.flatMap((g) => g.ids), true);
				continue;
			}
			for (const [reason, n] of Object.entries(outcome.reasons)) report.setAside[reason] = (report.setAside[reason] ?? 0) + n;
			const planned = new Map(outcome.plans.map((p) => [p.group, p]));
			for (const group of call) {
				const plan = planned.get(group);
				if (plan) {
					if (removed + plan.retired + plan.mergedAway > MAX_RUN_RETIREMENTS) continue; // waits for the next run
					const event = store.applyDream(plan.changes, plan.expected, "model",
						`Dream ${runId} ${reply.model}: ${plan.label} merged ${plan.merged + plan.mergedAway}→${plan.merged} retired=${plan.retired} rewritten=${plan.rewritten}`);
					if (!event) continue; // something moved since selection: the group stays for later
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
		return report;
	} finally {
		store.finishDreamRun(runId, report, startedAt, watermark, report.waiting);
		store.dreamLease(runId, Date.now(), true);
	}
}

/** The session model first; one stand-in chosen by the failure, as learning chooses one. "stop" ends
 * the run (budget or no route left); undefined is a failed call whose groups wait for a later run. */
async function routedCall(store: MemoryStore, ctx: ExtensionContext, primary: Model, input: string, signal: AbortSignal,
	options: DreamOptions, report: DreamReport): Promise<{ text: string; model: string } | "stop" | undefined> {
	const complete = options.complete ?? completeMemory;
	let failed: Model | undefined, code: FailureCode | undefined;
	for (let attempt = 0; attempt < 2; attempt++) {
		const candidates = routeCandidates(ctx, store, code, failed);
		const model = (candidates.length ? candidates : [primary]).find((m) => m !== failed && modelKey(m) !== (failed && modelKey(failed))
			&& store.routeAvailable(modelKey(m), m.provider) && !(failed && m.provider === failed.provider && !siblingEligible(code)));
		if (!model) return attempt ? undefined : "stop";
		const reserve = answerCeiling(model.maxTokens, model.contextWindow) ?? MAX_OUTPUT_TOKENS;
		if (Number.isSafeInteger(model.contextWindow) && model.contextWindow! > 0
			&& estimateTokens(DREAM_PROMPT) + estimateTokens(input) + reserve + 400 > model.contextWindow!) { failed = model; code = "context_limit"; continue; }
		const callId = `dream:${report.runId}:${report.calls + 1}`;
		if (!store.reserveDreamCall(callId, modelKey(model), { provider: model.provider, pricing: model.cost, outputTokens: reserve, promptBytes: Buffer.byteLength(DREAM_PROMPT) }, Buffer.byteLength(input)))
			return "stop";
		report.calls++;
		const timeout = AbortSignal.timeout(options.timeoutMs ?? callTimeoutMs(model, store.policy));
		options.onRoute?.(model);
		try {
			const result = await complete(contextFor(ctx, model), DREAM_PROMPT, input, AbortSignal.any([signal, timeout]), options.onUsage);
			store.finishDreamCall(callId, "done", "", result.diagnostic ?? {});
			report.usd += result.diagnostic?.reportedUsd ?? 0;
			if (!report.models.includes(result.model)) report.models.push(result.model);
			return { text: result.text, model: result.model };
		} catch (error) {
			code = failureCode(error, signal);
			const diagnostic: Diagnostic = error instanceof EvolutionError ? error.diagnostic : {};
			store.finishDreamCall(callId, signal.aborted ? "cancelled" : "failed", code, diagnostic);
			report.usd += diagnostic.reportedUsd ?? 0;
			report.failures.push(`${modelKey(model)}: ${code}`);
			if (signal.aborted) return "stop";
			failed = model;
		}
	}
	return undefined;
}
