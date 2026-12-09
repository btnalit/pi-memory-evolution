import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { clipBytes, redact } from "../memory/privacy.ts";

/** Fewer user turns than this since the last compaction is a quick question, not a workstream. */
export const MIN_TAIL_TURNS = 6;
const MAX_TAIL_TURNS = 24;
const MAX_TAIL_TURN_BYTES = 500;

type Entry = { id: string; type: string; message?: { role?: string; content?: unknown; timestamp?: number } };

/** What a session leaves behind when it ends without compacting its last stretch of work.
 *
 * Compaction is the main capture channel, so a session that never compacts - or the turns after its
 * last compaction - used to leave almost nothing: a live store traced 93% of its records to
 * compaction, and a three-month workstream with no compaction had no record at all (#85). At
 * shutdown, nothing may call a model, so this only files the user's own messages from that stretch
 * as an ordinary pending source; the next session's recovery learns from it with one call, the same
 * way it learns from a compaction summary. Assistant replies and tool output are left out: they are
 * long, and what the user asked for is what names the work.
 *
 * The id is anchored to the last entry it covers, so a second shutdown of the same branch with no new
 * turns files nothing, and a later tail starts after the stretch an earlier one already filed. */
export function sessionTail(ctx: ExtensionContext, filed: (id: string) => boolean): { id: string; content: string; createdAt: string } | undefined {
	try {
		const manager = ctx.sessionManager as { getSessionId?: () => string; getBranch?: () => Entry[] };
		if (typeof manager.getSessionId !== "function" || typeof manager.getBranch !== "function") return undefined;
		const session = manager.getSessionId();
		const branch = manager.getBranch();
		let start = 0;
		for (const [index, entry] of branch.entries())
			if (entry.type === "compaction" || filed(`tail:${session}:${entry.id}`)) start = index + 1;
		const turns: { text: string; at: number }[] = [];
		for (const entry of branch.slice(start)) {
			const message = entry.type === "message" ? entry.message : undefined;
			if (message?.role !== "user") continue;
			const content = typeof message.content === "string" ? message.content
				: Array.isArray(message.content) ? message.content.filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text).join("\n") : "";
			const text = clipBytes(redact(content), MAX_TAIL_TURN_BYTES).replace(/\s+/gu, " ").trim();
			if (text && !/^\/\w/u.test(text)) turns.push({ text, at: Number(message.timestamp) || Date.now() });
		}
		if (turns.length < MIN_TAIL_TURNS || start >= branch.length) return undefined;
		const kept = turns.slice(-MAX_TAIL_TURNS);
		return { id: `tail:${session}:${branch.at(-1)!.id}`, createdAt: new Date(kept.at(-1)!.at).toISOString(),
			content: `A Pi session ended without compacting these turns. The user's own messages, oldest first; assistant replies and tool output are not included, and a request is not proof it was done:\n${kept.map((t) => `- ${t.text}`).join("\n")}` };
	} catch { return undefined; }
}
