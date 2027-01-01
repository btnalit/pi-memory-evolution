import type { DurableMemory } from "./memory-store.ts";
import { containment, features } from "./search.ts";
import { leftOut, normalized, particulars, type Particulars } from "./restatement.ts";
import { evidencePriority } from "./quality.ts";
import { criticalTokens, heuristicDraft, openWork, statesToken, statusTag } from "./versions.ts";
import { isPlaceholder } from "./extractor.ts";

/** Records dreaming never edits, merges or retires: they can only stand as the record another one
 * defers to. Pinned, confirmed or assessed records, the user's own statements and corrections, and
 * records with no recorded provenance at all. */
export const isProtected = (m: DurableMemory): boolean => m.layer === "pinned" || m.status === "confirmed" || !!m.feedback
	|| !m.evidence || m.evidence.basis === "user_statement" || m.evidence.basis === "manual_correction";
export const active = (m: DurableMemory): boolean => m.status === "provisional" || m.status === "confirmed";
/** Said by the person not to be their words (`/memory notmine`) and still resting on that summary. An
 * older release can correct such a record and keep the stamp; it is then the person's again. */
export const disowned = (m: DurableMemory): boolean => !!m.notMine && m.evidence?.basis === "summary";
const NEGATION = /\b(?:not|no|never|without|cannot|can't|isn't|wasn't|didn't|doesn't|won't|unresolved|failed|fails)\b|未|没有|不|无|失败/iu;
export const negates = (text: string): boolean => NEGATION.test(text);
const RELATIVE_TIME = /\b(?:currently|now|today|yesterday|tomorrow|recently|latest|this week|last week)\b|当前|目前|现在|今天|昨天|明天|最近|本周|上周/iu;
export const priority = (m: DurableMemory, kind = m.kind): number => evidencePriority(kind, m.evidence?.basis);
const evidenceAt = (m: DurableMemory): number => Date.parse(m.evidence?.at ?? m.updatedAt) || Date.parse(m.updatedAt);
/** Which record of a set stands: protected first, then the strongest evidence, then the newest, then the oldest record. */
export function survivorOrder(a: DurableMemory, b: DurableMemory): number {
	return Number(isProtected(b)) - Number(isProtected(a)) || priority(b) - priority(a) || evidenceAt(b) - evidenceAt(a)
		|| Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id);
}
const sessionOf = (m: DurableMemory): string | undefined => m.sourceEntryId.startsWith("compact:") ? m.sourceEntryId.split(":")[1] : undefined;
const NEIGHBOUR_CONTAINMENT = 0.6;

export interface DreamContext {
	now: number;
	/** Nominated by a pending or running progress source: identity must stay stable for it. */
	pendingTargets: ReadonlySet<string>;
	/** Changed in the last few minutes: possibly in flight elsewhere. */
	recentlyChanged: ReadonlySet<string>;
	/** What earlier runs already looked at, at which revision, and how often a call about it failed. */
	seen: ReadonlyMap<string, { revision: number; attempts: number; at?: number }>;
	/** The newest compaction source id of each session, by capture time. */
	latestVersion: ReadonlyMap<string, string>;
	/** Records the user marked conflicted themselves: theirs to resolve, never expired. */
	userConflicts?: ReadonlySet<string>;
	/** When each conflicted record was last written as conflicted (event time), which the 30 days count from. */
	conflictedAt?: ReadonlyMap<string, number>;
}
/** A heuristic draft filed from a compaction summary that a later summary of its session superseded. */
export function earlierVersion(m: DurableMemory, ctx: DreamContext): boolean {
	const session = sessionOf(m);
	return !!session && heuristicDraft(m) && ctx.latestVersion.has(session) && ctx.latestVersion.get(session) !== m.sourceEntryId;
}

/** A `dream_seen` attempts value: the user undid dreaming's change to this record at this revision. */
export const DREAM_REVERTED = 9;
/** Looks in a row without a usable answer after which an unchanged record rests, for `DREAM_REST_MS` at a time. */
export const MAX_DREAM_ATTEMPTS = 2;
const DREAM_REST_MS = 7 * 86_400_000;
/** The user undid dreaming's change to this record and it has not changed since: leave it alone. */
export const reverted = (m: DurableMemory, ctx: DreamContext): boolean => { const s = ctx.seen.get(m.id); return !!s && s.revision === m.revision && s.attempts === DREAM_REVERTED; };

// ---------------------------------------------------------------- Phase 1: deterministic hygiene

export type HygieneRule = "duplicates" | "contained" | "fragments" | "conflicts";
/** A conflict learning set aside and nobody resolved in this long is closed: the record is already
 * left out of recall, so this only stops it being counted and shown as open. Calendar days, not days
 * Pi ran: a conflict about a project's state is stale by date. Undoable like any dreaming change. */
export const CONFLICT_EXPIRY_MS = 30 * 86_400_000;
export interface HygienePlan { scope: string; rule: HygieneRule; retire: { id: string; by?: string }[] }
const HYGIENE_MIN_FEATURES = 5;

/** Free, deterministic, conservative: when in doubt a record stays. One plan per origin and rule.
 * `capRatio` bounds one run's retirements per origin; the rest wait for the next run. */
export function planHygiene(memories: readonly DurableMemory[], ctx: DreamContext, capRatio = 0.25): HygienePlan[] {
	const plans: HygienePlan[] = [];
	const byScope = new Map<string, DurableMemory[]>();
	// A habit is counted from other records (patterns.ts): it neither stands in for them nor goes for them.
	// A record the person said is not theirs takes no part: nothing is retired into it, and it is never
	// retired into a record of theirs.
	for (const m of memories) if (active(m) && !m.habit && !disowned(m)) (byScope.get(m.scope) ?? byScope.set(m.scope, []).get(m.scope)!).push(m);
	for (const [scope, records] of byScope) {
		let budget = Math.max(1, Math.floor(records.length * capRatio));
		const gone = new Set<string>();
		const movable = (m: DurableMemory) => !isProtected(m) && !ctx.pendingTargets.has(m.id) && !ctx.recentlyChanged.has(m.id) && !gone.has(m.id) && !reverted(m, ctx);
		const take = (rule: HygieneRule, list: { id: string; by?: string }[]) => {
			const kept = list.slice(0, Math.max(0, budget));
			budget -= kept.length;
			for (const r of kept) gone.add(r.id);
			if (kept.length) plans.push({ scope, rule, retire: kept });
		};
		// 1. The same claim twice, up to case, spacing and the punctuation of prose.
		const groups = new Map<string, DurableMemory[]>();
		for (const m of records) {
			const key = `${m.kind}\u0000${normalized(m.content)}`;
			(groups.get(key) ?? groups.set(key, []).get(key)!).push(m);
		}
		const duplicates: { id: string; by: string }[] = [];
		for (const same of groups.values()) {
			if (same.length < 2) continue;
			const [survivor, ...rest] = [...same].sort(survivorOrder);
			for (const m of rest) if (movable(m)) duplicates.push({ id: m.id, by: survivor!.id });
		}
		take("duplicates", duplicates);
		// 2. A record whose every word, number, version, path and negation another record already says.
		const vocab = new Map(records.map((m) => [m.id, features(m.content)]));
		const details = new Map<string, Particulars>();
		const read = (m: DurableMemory): Particulars => {
			let result = details.get(m.id);
			if (!result) details.set(m.id, result = particulars(m.content));
			return result;
		};
		const contained: { id: string; by: string }[] = [];
		for (const a of records) {
			if (!movable(a)) continue;
			const fa = vocab.get(a.id)!;
			if (fa.size < HYGIENE_MIN_FEATURES) continue;
			const tokens = criticalTokens(a.content), negated = negates(a.content), tag = statusTag(a.content);
			const cover = records.filter((b) => b.id !== a.id && !gone.has(b.id) && !contained.some((c) => c.id === b.id)
				&& (b.kind === a.kind || heuristicDraft(a)) && priority(b, a.kind) >= priority(a)
				&& vocab.get(b.id)!.size > fa.size && containment(vocab.get(b.id)!, fa) === 1
				&& (!tag || statusTag(b.content) === tag) && (!negated || negates(b.content))
				&& [...tokens].every((t) => statesToken(b.content.toLowerCase(), t))
				&& leftOut(read(a), read(b)).next().done).sort(survivorOrder)[0];
			if (cover) contained.push({ id: a.id, by: cover.id });
		}
		take("contained", contained);
		// 3. A heading-heuristic label whose content was the sub-list under it, or an empty section's
		// placeholder ("[Blocked] (none)") filed before the extractor skipped them.
		take("fragments", records.filter((m) => movable(m) && heuristicDraft(m) && (/[:：]\s*$/u.test(m.content) || isPlaceholder(m.content))).map((m) => ({ id: m.id })));
	}
	// 4. Conflicts learning set aside long ago and nobody resolved. Not active, so outside the budget.
	const stale = new Map<string, { id: string }[]>();
	for (const m of memories) if (m.status === "conflicted" && !isProtected(m) && !ctx.userConflicts?.has(m.id)
		&& !ctx.pendingTargets.has(m.id) && !ctx.recentlyChanged.has(m.id) && !reverted(m, ctx)
		&& ctx.now - Math.max(Date.parse(m.updatedAt), ctx.conflictedAt?.get(m.id) ?? 0) > CONFLICT_EXPIRY_MS) (stale.get(m.scope) ?? stale.set(m.scope, []).get(m.scope)!).push({ id: m.id });
	for (const [scope, retire] of stale) plans.push({ scope, rule: "conflicts", retire });
	return plans;
}

// ---------------------------------------------------------------- Phase 2: what a model sees

export interface DreamGroup {
	type: "similar" | "session";
	scope: string;
	ids: string[];
	debt: number;
	reasons: string[];
}
export const GROUP_RECORDS = 12;
export const GROUP_BYTES = 8000;
export const MIN_GROUP_DEBT = 6;
/** Records a call already looked at, unchanged since, that travel with a changed record as its context. */
export const GROUP_CONTEXT = 4;
const SESSION_CONTEXT = 4;

/** Free local signals that a record needs tidying. Age alone is never one. */
function debtOf(m: DurableMemory, neighbours: DurableMemory[], ctx: DreamContext): { score: number; reasons: string[] } {
	const reasons: string[] = [];
	let score = 0;
	if (heuristicDraft(m)) { score += 2; reasons.push("heuristic draft"); }
	if (earlierVersion(m, ctx)) { score += 2; reasons.push("earlier summary version"); }
	if (neighbours.length) { score += 3 * Math.min(neighbours.length, 3); reasons.push("has near neighbours"); }
	const tag = statusTag(m.content);
	if (tag && neighbours.some((n) => { const t = statusTag(n.content); return t && t !== tag; })) { score += 3; reasons.push("conflicting status"); }
	if (m.kind === "project_state" && openWork(m.content) && ctx.now - Date.parse(m.updatedAt) > 14 * 86_400_000
		&& neighbours.some((n) => Date.parse(n.updatedAt) > Date.parse(m.updatedAt))) { score += 2; reasons.push("long-open state with newer neighbour"); }
	if (RELATIVE_TIME.test(m.content)) { score += 1; reasons.push("relative time"); }
	return { score, reasons };
}

/** Groups worth a model call, best first, and how many there were before the cap. Session-version
 * groups (an earlier summary version's drafts, with the current version's states for reference)
 * are formed first; similarity groups then form around the highest-debt changed records, with at
 * most `GROUP_CONTEXT` unchanged records already looked at as context. */
export function selectGroups(memories: readonly DurableMemory[], ctx: DreamContext, cap: number): { groups: DreamGroup[]; waiting: number } {
	const universe = memories.filter((m) => active(m) && !m.habit && !disowned(m) && m.layer !== "pinned" && !ctx.pendingTargets.has(m.id) && !ctx.recentlyChanged.has(m.id) && !reverted(m, ctx));
	const byId = new Map(universe.map((m) => [m.id, m]));
	const vocab = new Map(universe.map((m) => [m.id, features(m.content)]));
	const similarity = (a: string, b: string) => { const fa = vocab.get(a)!, fb = vocab.get(b)!;
		return fa.size < 3 || fb.size < 3 ? 0 : Math.max(containment(fa, fb), containment(fb, fa)); };
	const neighbours = new Map<string, DurableMemory[]>(universe.map((m) => [m.id, []]));
	const byScope = new Map<string, DurableMemory[]>();
	for (const m of universe) (byScope.get(m.scope) ?? byScope.set(m.scope, []).get(m.scope)!).push(m);
	for (const records of byScope.values()) for (let i = 0; i < records.length; i++) for (let j = i + 1; j < records.length; j++) {
		if (similarity(records[i]!.id, records[j]!.id) < NEIGHBOUR_CONTAINMENT) continue;
		neighbours.get(records[i]!.id)!.push(records[j]!); neighbours.get(records[j]!.id)!.push(records[i]!);
	}
	const debt = new Map(universe.map((m) => [m.id, debtOf(m, neighbours.get(m.id)!, ctx)]));
	const dirty = (m: DurableMemory) => { const s = ctx.seen.get(m.id); return !s || s.revision !== m.revision || s.attempts === 1 || (s.attempts >= MAX_DREAM_ATTEMPTS && ctx.now - (s.at ?? ctx.now) >= DREAM_REST_MS); };
	const taken = new Set<string>();
	const groups: DreamGroup[] = [];
	// A record already looked at and unchanged was judged tidy as it stands: only its relation to the
	// changed records it travels with is new, so that is all it adds to a group's debt.
	const owed = (id: string, ids: string[]) => {
		const m = byId.get(id)!;
		if (isProtected(m)) return 0;
		if (dirty(m)) return debt.get(id)!.score;
		const changed = neighbours.get(id)!.filter((n) => dirty(n) && ids.includes(n.id));
		return debtOf(m, changed, ctx).score - debtOf(m, [], ctx).score;
	};
	const total = (ids: string[]) => ids.reduce((sum, id) => sum + owed(id, ids), 0);
	const reasons = (ids: string[]) => {
		const counts = new Map<string, number>();
		for (const id of ids) for (const r of debt.get(id)!.reasons) counts.set(r, (counts.get(r) ?? 0) + 1);
		return [...counts].map(([r, n]) => `${n}× ${r}`);
	};
	const bytes = (ids: string[]) => ids.reduce((sum, id) => sum + Buffer.byteLength(byId.get(id)!.content), 0);
	// Session-version groups.
	const earlier = new Map<string, DurableMemory[]>();
	for (const m of universe) if (earlierVersion(m, ctx) && !isProtected(m) && dirty(m)) {
		const key = `${m.scope}\u0000${sessionOf(m)}`;
		(earlier.get(key) ?? earlier.set(key, []).get(key)!).push(m);
	}
	for (const [key, drafts] of earlier) {
		const session = key.split("\u0000")[1]!;
		const current = universe.filter((m) => m.sourceEntryId === ctx.latestVersion.get(session) && m.kind === "project_state" && m.scope === drafts[0]!.scope);
		drafts.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id.localeCompare(b.id));
		for (let i = 0; i < drafts.length; i += GROUP_RECORDS - SESSION_CONTEXT) {
			const ids = drafts.slice(i, i + GROUP_RECORDS - SESSION_CONTEXT).map((m) => m.id);
			while (ids.length > 3 && bytes(ids) > GROUP_BYTES) ids.pop();
			if (ids.length < 3 || bytes(ids) > GROUP_BYTES) continue;
			// The current version's states closest to these drafts, for reference and as `by` targets.
			const closest = (m: DurableMemory) => Math.max(...ids.map((id) => similarity(id, m.id)));
			for (const m of current.filter((m) => !taken.has(m.id)).sort((a, b) => closest(b) - closest(a) || a.id.localeCompare(b.id)).slice(0, SESSION_CONTEXT))
				if (bytes([...ids, m.id]) <= GROUP_BYTES) ids.push(m.id);
			for (const id of ids) taken.add(id);
			groups.push({ type: "session", scope: drafts[0]!.scope, ids, debt: total(ids), reasons: reasons(ids) });
		}
	}
	// Similarity groups.
	const seeds = universe.filter((m) => !taken.has(m.id) && !isProtected(m) && dirty(m) && neighbours.get(m.id)!.length)
		.sort((a, b) => debt.get(b.id)!.score - debt.get(a.id)!.score || a.id.localeCompare(b.id));
	for (const seed of seeds) {
		if (taken.has(seed.id)) continue;
		const ids = [seed.id];
		let context = 0;
		// Equally similar neighbours (one ticket per record is a common list) go newest first: the record
		// a new state most likely updates.
		for (const n of neighbours.get(seed.id)!.filter((n) => !taken.has(n.id)).sort((a, b) => similarity(seed.id, b.id) - similarity(seed.id, a.id)
			|| Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || a.id.localeCompare(b.id))) {
			if (ids.length >= GROUP_RECORDS) break;
			// Records an earlier call already judged together are not sent again in full: the closest
			// few are enough to judge the changed record against.
			if (!dirty(n) && context >= GROUP_CONTEXT) continue;
			if (bytes([...ids, n.id]) > GROUP_BYTES) continue;
			ids.push(n.id);
			if (!dirty(n)) context++;
		}
		if (ids.length < 2 || total(ids) < MIN_GROUP_DEBT) continue;
		for (const id of ids) taken.add(id);
		groups.push({ type: "similar", scope: seed.scope, ids, debt: total(ids), reasons: reasons(ids) });
	}
	groups.sort((a, b) => b.debt - a.debt || a.ids[0]!.localeCompare(b.ids[0]!));
	return { groups: groups.slice(0, cap), waiting: groups.length };
}

export const CALL_GROUPS = 4;
export const CALL_RECORDS = 24;
export const CALL_BYTES = 12_000;
/** Several small groups share one call; a call never splits a group. */
export function packGroups(groups: readonly DreamGroup[], byId: ReadonlyMap<string, DurableMemory>): DreamGroup[][] {
	const calls: DreamGroup[][] = [];
	let current: DreamGroup[] = [], records = 0, size = 0;
	for (const g of groups) {
		const b = g.ids.reduce((sum, id) => sum + Buffer.byteLength(byId.get(id)?.content ?? ""), 0);
		if (current.length && (current.length >= CALL_GROUPS || records + g.ids.length > CALL_RECORDS || size + b > CALL_BYTES)) {
			calls.push(current); current = []; records = 0; size = 0;
		}
		current.push(g); records += g.ids.length; size += b;
	}
	if (current.length) calls.push(current);
	return calls;
}
