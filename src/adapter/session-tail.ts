import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { clipBytes, redact } from "../memory/privacy.ts";

/** Fewer tool results than this since the last compaction is a question answered, not work done. */
export const MIN_TAIL_TOOL_RESULTS = 10;
/** The newest turns that fit; a real session's uncompacted stretch averaged about 2.6 KB. */
export const MAX_TAIL_BYTES = 12_000;
export const MAX_TAIL_ASK_BYTES = 500, MAX_TAIL_REPLY_BYTES = 1_000;
/** A typed command such as `/exit`; a path such as `/etc/hosts` is content. */
const COMMAND = /^\/[^\s/]+(?:\s|$)/u;

type Entry = { id: string; type: string; message?: { role?: string; content?: unknown; timestamp?: number } };
const text = (content: unknown): string => typeof content === "string" ? content
	: Array.isArray(content) ? content.filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text).join("\n") : "";
const clean = (content: string, bytes: number) => clipBytes(redact(content).replace(/\s+/gu, " ").trim(), bytes);

/** What a session leaves behind when it ends without compacting its last stretch of work.
 *
 * Compaction is the main capture channel, so a session that never compacts - or the work after its
 * last compaction - used to leave almost nothing (#85). At shutdown nothing may call a model, so this
 * only files that stretch as an ordinary pending `summary` source; the next session's recovery learns
 * from it with one call, as it does from a compaction summary. A compaction summary is written from
 * the whole conversation; this keeps what names the work and what came of it: each user message and
 * the assistant's final reply to it. Tool output is left out. A stretch with fewer than
 * MIN_TAIL_TOOL_RESULTS tool results is a question answered, not work, and is not filed.
 *
 * The id is anchored to the last entry it covers (`filedTails` lists those entries), so a second shutdown
 * with no new turns files nothing, and a later tail starts after the stretch an earlier one filed. A
 * /fork or /tree move to an earlier entry leaves that anchor off the path, so the shared turns can be
 * filed again; learning then sees the records they gave as candidates, as with any restatement. */
export function sessionTail(ctx: ExtensionContext, filedTails: () => ReadonlySet<string>, normalize: (text: string) => string = (text) => text): { id: string; content: string; createdAt: string } | undefined {
	try {
		const manager = ctx.sessionManager as { getSessionId?: () => string; getBranch?: () => Entry[] };
		if (typeof manager.getSessionId !== "function" || typeof manager.getBranch !== "function") return undefined;
		const session = manager.getSessionId();
		const branch = manager.getBranch();
		if (!branch.length) return undefined;
		const filed = filedTails();
		let start = branch.length;
		while (start > 0 && branch[start - 1].type !== "compaction" && !filed.has(branch[start - 1].id)) start--;
		const turns: { ask: string; reply: string; at: number }[] = [];
		let tools = 0;
		for (const { type, message } of branch.slice(start)) {
			if (type !== "message" || !message) continue;
			if (message.role === "toolResult") tools++;
			else if (message.role === "user") {
				const ask = clean(normalize(text(message.content)), MAX_TAIL_ASK_BYTES);
				if (ask && !COMMAND.test(ask)) turns.push({ ask, reply: "", at: Number(message.timestamp) || Date.now() });
			} else if (message.role === "assistant" && turns.length) {
				const reply = clean(text(message.content), MAX_TAIL_REPLY_BYTES);
				if (reply) turns.at(-1)!.reply = reply;
			}
		}
		if (tools < MIN_TAIL_TOOL_RESULTS || !turns.length) return undefined;
		const header = "A Pi session ended without compacting this stretch of work. Each user message (U) is followed by the assistant's final reply to it (A): an unverified report, not proof the work was done. Tool output is not included.\n";
		const kept: string[] = [];
		let bytes = Buffer.byteLength(header);
		for (const turn of [...turns].reverse()) {
			const block = `U: ${turn.ask}\n${turn.reply ? `A: ${turn.reply}\n` : ""}`;
			if (bytes + Buffer.byteLength(block) > MAX_TAIL_BYTES) break;
			kept.unshift(block); bytes += Buffer.byteLength(block);
		}
		return { id: `tail:${session}:${branch.at(-1)!.id}`, createdAt: new Date(turns.at(-1)!.at).toISOString(), content: header + kept.join("") };
	} catch { return undefined; }
}
