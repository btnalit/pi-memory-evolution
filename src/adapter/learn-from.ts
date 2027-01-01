import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/** From when on memory may learn: milliseconds since 1970 (0 for everything), an ISO time with its offset
 * (`2026-12-23T09:00:00Z`; a date alone is its midnight in UTC), or a function giving either, asked each time. */
export type LearnFrom = number | string | (() => number | string);

const ISO = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/u;
/** Below this a number is seconds, not milliseconds: read as given it would name a day in the 1970s, and
 * so let through everything the host meant to keep out. */
const SECONDS = 1e11;
/** The last time a Date can name. */
const LAST = 8.64e15;

/** The time `value` names, in milliseconds, or undefined when it names none for certain. */
export function learningTime(value: unknown): number | undefined {
	if (typeof value === "number") return value === 0 || (value >= SECONDS && value <= LAST) ? value : undefined;
	if (typeof value !== "string" || !ISO.test(value)) return undefined;
	const at = Date.parse(value);
	return Number.isFinite(at) ? at : undefined;
}

/** Entries that put no text in the conversation. Any other kind counts, those a later Pi adds included. */
const SILENT = new Set(["model_change", "thinking_level_change", "custom", "label", "session_info", "usage"]);
interface Entry { type: string; timestamp?: string; message?: { timestamp?: number } }

/** Whether a conversation reaches back before `start`. The assistant still has all of it before it, and
 * repeats it in replies and compaction summaries written long after: so what may be learned from is
 * decided for the conversation, not message by message. */
export function reachesBack(ctx: ExtensionContext, start: number): boolean { return earliest(ctx) < start; }

/** The time of the oldest thing in a conversation, `Infinity` when it is empty. The whole session counts,
 * not only the branch it is on: the summary of a branch left behind is written now, from what was said
 * then. With an entry that has no time, or on a host that does not show the entries, nothing is known to
 * be new: `-Infinity`. */
export function earliest(ctx: ExtensionContext): number {
	try {
		const manager = ctx.sessionManager as { getBranch?: () => Entry[]; getEntries?: () => Entry[] };
		if (typeof manager.getBranch !== "function") return -Infinity;
		const branch = manager.getBranch(), session = typeof manager.getEntries === "function" ? manager.getEntries() : branch;
		// A summary with nothing before it tells of messages this host no longer shows, whatever its own time.
		const first = session.find((entry) => !SILENT.has(entry.type));
		if (first?.type === "compaction" || first?.type === "branch_summary") return -Infinity;
		let oldest = Infinity;
		for (const entry of [...branch, ...session]) {
			if (SILENT.has(entry.type)) continue;
			const times = [entry.message?.timestamp, entry.timestamp === undefined ? undefined : Date.parse(entry.timestamp)].filter((t) => t !== undefined).map(Number);
			if (!times.length || !times.every(Number.isFinite)) return -Infinity;
			oldest = Math.min(oldest, ...times);
		}
		return oldest;
	} catch { return -Infinity; }
}

/** The time of the newest thing a compaction's summary tells of, which is the last entry before those it kept (F46): a
 * conversation left for days and compacted now is summarized from what was said then. Undefined when the host does not show it. */
export function newestSummarized(ctx: ExtensionContext, compaction: { id: string; firstKeptEntryId?: string | null }): number | undefined {
	try {
		const branch = (ctx.sessionManager as { getBranch?: () => (Entry & { id: string })[] }).getBranch?.() ?? [];
		const end = branch.findIndex((entry) => entry.id === compaction.firstKeptEntryId), at = branch.findLastIndex((entry) => entry.id === compaction.id);
		const cut = end < 0 || (at >= 0 && end > at) ? at : end;
		const last = cut < 0 ? undefined : branch.slice(0, cut).findLast((entry) => !SILENT.has(entry.type) && entry.type !== "compaction");
		const time = last?.message?.timestamp ?? (last?.timestamp === undefined ? NaN : Date.parse(last.timestamp));
		return Number.isFinite(time) ? time : undefined;
	} catch { return undefined; }
}
