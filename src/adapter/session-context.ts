import type { CompactionEntry, ExtensionContext, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { clipBytes, redact } from "../memory/privacy.ts";
import { resolveRecallQuery } from "../memory/query.ts";
import { MAX_HISTORY_TURN_BYTES } from "../memory/limits.ts";

type Message = SessionMessageEntry["message"];
const MAX_TURNS = 6;
const MAX_SCANNED = 4096;

/** Read only the active branch; never index full session files or use injected/assistant
 * messages as a topic. Pi's context entries honor /tree, /resume and compaction tails. */
export function recentUserMessages(ctx: ExtensionContext, normalize: (text: string) => string = (text) => text): string[] {
	try {
		const manager = ctx.sessionManager;
		if (typeof manager.buildContextEntries !== "function") return [];
		const entries = manager.buildContextEntries();
		const result: string[] = [];
		let scanned = 0;
		/** Newest first; true once the slots or the scan budget are used up. */
		const take = (messages: readonly Message[]): boolean => {
			for (const message of messages.slice(-MAX_SCANNED).reverse()) {
				if (++scanned > MAX_SCANNED) return true;
				if (message.role !== "user") continue;
				const content = typeof message.content === "string" ? message.content
					: message.content.filter((part) => part.type === "text").map((part) => part.text).join("\n");
				const clean = clipBytes(redact(normalize(content)), MAX_HISTORY_TURN_BYTES).trim();
				if (clean && !/^\/\w/u.test(clean)) {
					// Repeated topic-less continuations must not consume every subject slot.
					// Reset/unknown-topic messages are retained as hard inheritance barriers.
					const empty = resolveRecallQuery(clean).mode === 'empty';
					if (!(empty && result.length && resolveRecallQuery(result.at(-1)!).mode === 'empty')) result.push(clean);
				}
				if (result.length >= MAX_TURNS) return true;
			}
			return false;
		};
		for (const entry of entries.slice(-MAX_SCANNED).reverse()) {
			// Standalone Pi supports retainedTail before some npm SDK declarations do.
			const tail = (entry as { retainedTail?: Message[] }).retainedTail;
			const messages = entry.type === "message" ? [entry.message]
				: entry.type === "compaction" && Array.isArray(tail) ? tail
				: entry.type === "compaction" ? summarizedTurns(manager, entry) : [];
			if (take(messages)) break;
		}
		return result.reverse();
	} catch { return []; } // A missing/invalidated context must not disable direct-query recall.
}

/** The messages a compaction replaced with its summary, oldest first. Pi drops them from the context
 * entries, so after any compaction a topic-less follow-up ("继续", "the port?") had nothing left to
 * inherit its subject from, although the model itself still knew it from the summary. They remain
 * the active branch's own turns, so they are read from that branch and filtered exactly like live
 * ones; the summary text itself stays excluded. Earlier compactions on the same branch are walked
 * through the same way: their turns are older still, and the newest-first budget reaches them last. */
function summarizedTurns(manager: ExtensionContext["sessionManager"], compaction: CompactionEntry): Message[] {
	if (typeof manager.getBranch !== "function") return [];
	const branch = manager.getBranch();
	const at = branch.findIndex((entry) => entry.id === compaction.id);
	if (at < 0) return [];
	// A retain-none compaction names itself as the first kept entry: everything before it was summarized.
	const kept = branch.slice(0, at).findIndex((entry) => entry.id === compaction.firstKeptEntryId);
	return branch.slice(0, kept < 0 ? at : kept).flatMap((entry) => entry.type === "message" ? [entry.message] : []);
}
