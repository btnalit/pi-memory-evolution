import type { DurableMemory, MemoryKind, Source } from "./memory-store.ts";

export type EvidenceBasis = "summary" | "user_statement" | "tool_observation" | "manual_correction";
export interface Evidence {
	basis: EvidenceBasis;
	method: "local" | "model" | "manual";
	sourceId: string;
	at: string;
}
/** F17 (design doc "F17 实现约定" 4, 7): the person's own words in one session, as the host found them
 * verbatim in that session's own turns. A record filed from a summary of a session that showed the
 * resident block carries them (`DurableMemory.quotes`, one per session, at most MAX_QUOTES): only such
 * evidence counts for a line that session showed, or toward a pattern joining. */
export interface Quote { session: string; text: string }
/** As many as the sessions a record keeps (seen.ts MAX_SEEN): each session it was said in may need its own. */
export const MAX_QUOTES = 24;
/** A quote is at most this long, and at least MIN_QUOTE_WORDS words or MIN_QUOTE_CJK CJK characters:
 * "yes" or "好的" match anywhere (F17 convention 4). */
export const MAX_QUOTE_CHARS = 200, MIN_QUOTE_WORDS = 3, MIN_QUOTE_CJK = 6;
export type FeedbackVerdict = "useful" | "unhelpful" | "accurate" | "incorrect";
export interface FeedbackSignal { verdict: FeedbackVerdict; at: string; sourceId: string }
export interface MemoryFeedback { utility?: FeedbackSignal; accuracy?: FeedbackSignal }
export const FEEDBACK_VERDICTS = new Set<FeedbackVerdict>(["useful", "unhelpful", "accurate", "incorrect"]);
const date = (v: unknown) => typeof v === "string" && Number.isFinite(Date.parse(v));
const identifier = (v: unknown) => typeof v === "string" && v.length > 0 && v.length <= 512 && !/[\u0000-\u001f]/u.test(v);

export function validEvidence(value: unknown): value is Evidence | undefined {
	if (value === undefined) return true;
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const e = value as Evidence;
	return Object.keys(e).every(k => ["basis", "method", "sourceId", "at"].includes(k))
		&& ["summary", "user_statement", "tool_observation", "manual_correction"].includes(e.basis)
		&& ["local", "model", "manual"].includes(e.method) && identifier(e.sourceId) && date(e.at)
		&& (e.basis === "manual_correction" ? e.method === "manual"
			: e.basis === "summary" ? e.method !== "manual" : e.method === "model");
}
/** The person's words a record carries that count (F17): only a record resting on a summary is held to them.
 * A record whose evidence an older release changed (a correction) may still hold some; they are read, never
 * used, and the next write drops them (`MemoryStore.record`). */
export const quotesOf = (m: DurableMemory): readonly Quote[] | undefined => m.evidence?.basis === "summary" ? m.quotes : undefined;
export function validQuotes(value: unknown): value is Quote[] {
	if (!Array.isArray(value) || !value.length || value.length > MAX_QUOTES) return false;
	const sessions = new Set<string>();
	return value.every((q) => {
		if (!q || typeof q !== "object" || Array.isArray(q) || !Object.keys(q).every((k) => k === "session" || k === "text")) return false;
		const { session, text } = q as Quote;
		if (!identifier(session) || sessions.has(session)) return false;
		sessions.add(session);
		return typeof text === "string" && quotable(text);
	});
}
/** Scripts written without spaces between words (F17 convention 4, rev 173 and 179), the "CJK" of the quote
 * rules: in them a quote is counted by characters and matched anywhere in a turn, not only between word
 * boundaries. Korean spaces its words, so it is counted by words and matched like Latin. */
const UNSPACED_SCRIPTS = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}";
const UNSPACED = new RegExp(`[${UNSPACED_SCRIPTS}]`, "u"), UNSPACED_ALL = new RegExp(`[${UNSPACED_SCRIPTS}]`, "gu");
/** Long enough to tell something, short enough to be one statement (F17 convention 4). */
export function quotable(text: string): boolean {
	const t = text.trim();
	if (!t || t.length > MAX_QUOTE_CHARS) return false;
	const cjk = (t.match(UNSPACED_ALL) ?? []).length;
	const words = t.replace(UNSPACED_ALL, " ").split(/[^\p{L}\p{N}]+/u).filter(Boolean).length;
	return words >= MIN_QUOTE_WORDS || cjk >= MIN_QUOTE_CJK;
}
/** How quotes and turns are compared (F17 convention 4): Unicode compatibility forms (full- and
 * half-width), case, and runs of whitespace and punctuation folded, so a quote copied with its own
 * spacing or quote marks still matches; nothing semantic. */
export const foldQuote = (text: string): string =>
	text.normalize("NFKC").toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, " ").trim();
/** The quote, as found verbatim (after folding) in one of the session's own turns, else nothing. */
export function verifyQuote(text: unknown, turns: readonly string[]): string | undefined {
	if (typeof text !== "string" || !quotable(text)) return undefined;
	return quotedIn(text, turns) ? text.trim() : undefined;
}
/** Whether these words are there verbatim (after folding) in one of `turns`, however few they are. */
export function quotedIn(text: string, turns: readonly string[]): boolean {
	const q = foldQuote(text);
	return !!q && turns.some((turn) => ` ${foldQuote(turn)} `.includes(` ${q} `) || (UNSPACED.test(q) && foldQuote(turn).includes(q)));
}
/** Quotes put together (a merge, a second source of the same session): one per session, newest kept. */
export function mergeQuotes(...lists: (readonly Quote[] | undefined)[]): Quote[] | undefined {
	const by = new Map<string, Quote>();
	for (const list of lists) for (const q of list ?? []) { by.delete(q.session); by.set(q.session, q); }
	const all = [...by.values()].slice(-MAX_QUOTES);
	return all.length ? all : undefined;
}
export function validFeedback(value: unknown): value is MemoryFeedback | undefined {
	if (value === undefined) return true;
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	return Object.entries(value).every(([key, signal]) => {
		if (!["utility", "accuracy"].includes(key) || !signal || typeof signal !== "object" || Array.isArray(signal)) return false;
		const s = signal as FeedbackSignal;
		return Object.keys(s).every(k => ["verdict", "at", "sourceId"].includes(k)) && date(s.at) && identifier(s.sourceId)
			&& (key === "utility" ? ["useful", "unhelpful"].includes(s.verdict) : ["accurate", "incorrect"].includes(s.verdict));
	});
}
/** What a program typed is no statement of the person's (K33). */
export function sourceEvidence(source: Source, method: "local" | "model"): Evidence {
	return { basis: source.kind === "user" && !source.automated ? "user_statement" : source.kind === "progress" ? "tool_observation" : "summary",
		method, sourceId: source.id, at: source.createdAt };
}

/** An ordinal evidence policy, NOT a probability, verification or model self-confidence.
 * User statements are especially appropriate for preferences, not proof of execution. */
export function evidencePriority(kind: MemoryKind, basis?: EvidenceBasis): number {
	if (basis === "manual_correction") return 4;
	if (basis === "user_statement") return kind === "preference" || kind === "decision" ? 3 : 2;
	if (basis === "tool_observation") return kind === "project_state" ? 3 : 1;
	return basis === "summary" ? 1 : 0;
}
export function mayReplace(old: DurableMemory, incoming: Evidence): boolean {
	const priority = evidencePriority(old.kind, old.evidence?.basis);
	const protectedPriority = old.status === "confirmed" || old.feedback?.accuracy?.verdict === "accurate" ? Math.max(4, priority) : priority;
	// Explicit current user corrections can replace prior manual corrections; summaries cannot.
	return incoming.basis === "user_statement" || (old.kind === "project_state" && incoming.basis === "tool_observation")
		|| evidencePriority(old.kind, incoming.basis) >= protectedPriority;
}

const DAY = 86400_000;
/** Age is not evidence of falsity. A preference nobody has restated in a year is almost certainly
 * still true, and a fact nobody has restated in three months might be false — age alone cannot tell
 * them apart, so time never deletes anything here. Only contradicting evidence does, through
 * `replaces`. What time does is stop a record being *offered*: past `dormantDays` it is no longer
 * injected, while staying stored, recallable on request and eligible as a replacement candidate, so
 * a source that mentions it again revives it with no human step. See `reinforcedAt`.
 *
 * The horizons are reasoned, not fitted - the store is far too young to fit them to. A statement
 * about in-flight work is worthless after a week. An environment fact nobody has confirmed in half
 * a year is unreliable. A decision unreferenced for a year has usually been overtaken by unrecorded
 * practice. A preference is the most persistent thing a user tells us, so it gets two years.
 *
 * The floors were high because nothing could refresh a record: they had to protect knowledge that
 * had no other way to stay fresh, which left decay inert (a preference could lose at most 5pp in
 * its whole life). Reinforcement is that other way, so the floors come down and decay does real
 * ranking work again. A floor is what a never-reconfirmed record still counts for at its horizon. */
export const AGING: Record<MemoryKind, { halfLifeDays: number; floor: number; dormantDays: number }> = {
	project_state: { halfLifeDays: 3, floor: 0.5, dormantDays: 7 },
	fact: { halfLifeDays: 60, floor: 0.5, dormantDays: 180 },
	decision: { halfLifeDays: 120, floor: 0.6, dormantDays: 365 },
	preference: { halfLifeDays: 240, floor: 0.7, dormantDays: 730 },
};
export function memoryQuality(memory: DurableMemory, now = Date.now()) {
	const policy = AGING[memory.kind];
	// Decay runs from the last time the record was confirmed, not the last time it was edited.
	// `updatedAt` remains the replacement authority gate and is never moved by confirmation.
	const confirmed = Math.max(Date.parse(memory.updatedAt), Date.parse(memory.reinforcedAt ?? "") || 0);
	const ageDays = Math.max(0, (now - confirmed) / DAY);
	const pinned = memory.layer === "pinned";
	const freshness = pinned ? 1 : policy.floor + (1 - policy.floor) * 2 ** (-ageDays / policy.halfLifeDays);
	const dormant = !pinned && ageDays > policy.dormantDays;
	// Shown to the model as a caution once a record is halfway to dormancy, relative to its own
	// horizon rather than a fixed freshness number, which the floors would make meaningless.
	const aging = !pinned && ageDays > policy.dormantDays / 2;
	const basis = memory.evidence?.basis ?? "unknown";
	const priority = evidencePriority(memory.kind, memory.evidence?.basis);
	const evidenceWeight = 1 + priority * 0.04;
	// Last explicit verdict wins, not frequency. Usefulness never increases evidence priority.
	const utility = memory.feedback?.utility?.verdict === "useful" ? 1.05 : memory.feedback?.utility?.verdict === "unhelpful" ? 0.9 : 1;
	const accuracy = memory.feedback?.accuracy?.verdict === "accurate" ? 1.05 : memory.feedback?.accuracy?.verdict === "incorrect" ? 0.5 : 1;
	return { basis, method: memory.evidence?.method ?? "unknown", ageDays, freshness, dormant, aging,
		confirmedAt: new Date(confirmed).toISOString(),
		evidenceWeight, utility, accuracy, factor: freshness * evidenceWeight * utility * accuracy };
}
