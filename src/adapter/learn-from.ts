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
 * decided for the conversation, not message by message. The whole session counts, not only the branch it
 * is on: the summary of a branch left behind is written now, from what was said then. An entry with no
 * time, or a host that does not show the session's entries, counts as reaching back. */
export function reachesBack(ctx: ExtensionContext, start: number): boolean {
	try {
		const manager = ctx.sessionManager as { getBranch?: () => Entry[]; getEntries?: () => Entry[] };
		if (typeof manager.getBranch !== "function") return true;
		const branch = manager.getBranch(), session = typeof manager.getEntries === "function" ? manager.getEntries() : branch;
		// A summary with nothing before it tells of messages this host no longer shows, whatever its own time.
		const first = session.find((entry) => !SILENT.has(entry.type));
		if (first?.type === "compaction" || first?.type === "branch_summary") return true;
		return [...branch, ...session].some((entry) => {
			if (SILENT.has(entry.type)) return false;
			const times = [entry.message?.timestamp, entry.timestamp === undefined ? undefined : Date.parse(entry.timestamp)].filter((t) => t !== undefined);
			return !times.length || times.some((t) => !(Number(t) >= start));
		});
	} catch { return true; }
}
