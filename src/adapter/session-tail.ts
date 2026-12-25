import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { clipBytes, redact } from "../memory/privacy.ts";

/** Fewer tool results than this since the last compaction is a question answered, not work done. */
export const MIN_TAIL_TOOL_RESULTS = 10;
/** The newest turns that fit; a real session's uncompacted stretch averaged about 2.6 KB. */
export const MAX_TAIL_BYTES = 12_000;
export const MAX_TAIL_ASK_BYTES = 500, MAX_TAIL_REPLY_BYTES = 1_000;
/** The same for a message kept with no reply beside it (`ownWordsTail`). */
export const MAX_OWN_WORDS_BYTES = 1_500;
/** A typed command such as `/exit`; a path such as `/etc/hosts` is content. */
const COMMAND = /^\/[^\s/]+(?:\s|$)/u;

type Entry = { id: string; type: string; message?: { role?: string; content?: unknown; timestamp?: number } };
const text = (content: unknown): string => typeof content === "string" ? content
	: Array.isArray(content) ? content.filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text).join("\n") : "";
const clean = (content: string, bytes: number) => clipBytes(redact(content).replace(/\s+/gu, " ").trim(), bytes);

/** The entries since the last compaction on a branch, or since the last stretch filed when that is later. */
function lastStretch<T extends { id: string; type: string }>(branch: readonly T[], filed: ReadonlySet<string>): T[] {
	let start = branch.length;
	while (start > 0 && branch[start - 1]!.type !== "compaction" && !filed.has(branch[start - 1]!.id)) start--;
	return branch.slice(start);
}
/** The newest of `blocks` that fit under the header, in their order. */
function newest(header: string, blocks: readonly string[]): string {
	const kept: string[] = [];
	let bytes = Buffer.byteLength(header);
	for (const block of [...blocks].reverse()) {
		if (bytes + Buffer.byteLength(block) > MAX_TAIL_BYTES) break;
		kept.unshift(block); bytes += Buffer.byteLength(block);
	}
	return header + kept.join("");
}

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
		const turns: { ask: string; reply: string; at: number }[] = [];
		let tools = 0;
		for (const { type, message } of lastStretch(branch, filedTails())) {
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
		return { id: `tail:${session}:${branch.at(-1)!.id}`, createdAt: new Date(turns.at(-1)!.at).toISOString(),
			content: newest(header, turns.map((turn) => `U: ${turn.ask}\n${turn.reply ? `A: ${turn.reply}\n` : ""}`)) };
	} catch { return undefined; }
}

/** A message the person typed, as memory reads it: the entry it stands in, its text after the host's
 * normalizer, and when it was sent. */
export interface OwnWords { entry: string; text: string; at: number }

/** What may be filed of a conversation that reaches back before the time learning starts from
 * (`reachesBack`): of the last stretch, only what the person typed since (`words`, oldest first), with no
 * reply, summary or tool result, any of which can repeat what was said before. Filed at a compaction
 * (`compaction`, its entry id) in place of the summary, and when the session ends in place of its tail,
 * with a tail's id, so a stretch is filed once. At the end of a session it takes as much work as a tail
 * does; a compaction is work enough. */
export function ownWordsTail(ctx: ExtensionContext, filedTails: () => ReadonlySet<string>, words: readonly OwnWords[], start: number, compaction?: string): { id: string; content: string; createdAt: string } | undefined {
	try {
		const manager = ctx.sessionManager as { getSessionId?: () => string; getBranch?: () => Entry[] };
		if (typeof manager.getSessionId !== "function" || typeof manager.getBranch !== "function") return undefined;
		const whole = manager.getBranch();
		// The newest compaction, not the one the event names: Pi looks that one up by its summary, so of two
		// with the same text it names the first. One not on the branch yet leaves the whole branch.
		const at = whole.some((entry) => entry.id === compaction) ? whole.findLastIndex((entry) => entry.type === "compaction") : -1;
		const branch = at < 0 ? whole : whole.slice(0, at);
		const stretch = lastStretch(branch, filedTails());
		const here = new Set(stretch.map((entry) => entry.id));
		const said = words.filter((w) => here.has(w.entry) && w.at >= start).map((w) => ({ at: w.at, text: clean(w.text, MAX_OWN_WORDS_BYTES) })).filter((w) => w.text);
		if (!said.length) return undefined;
		const tools = stretch.filter(({ type, message }) => type === "message" && message?.role === "toolResult" && Number(message.timestamp) >= start).length;
		if (compaction === undefined && tools < MIN_TAIL_TOOL_RESULTS) return undefined;
		const header = "What the user typed (U) in a stretch of a Pi session, and nothing else: the assistant's replies, tool output and the earlier part of the conversation are left out.\n";
		return { id: `tail:${manager.getSessionId()}:${branch.at(-1)!.id}`, createdAt: new Date(said.at(-1)!.at).toISOString(), content: newest(header, said.map((w) => `U: ${w.text}\n`)) };
	} catch { return undefined; }
}
