import type { DurableMemory, Source } from "./memory-store.ts";
import { containment, features, LITERALS } from "./search.ts";

/** How much of an earlier state's subject a current state must contain to be its successor. The
 * status tag is ignored, because a tag change ("[in progress]" to "[done]") is exactly the update. */
export const SUCCESSOR_CONTAINMENT = 0.6;
/** Bounds what one capture may be told about its own history; a session has far fewer compactions. */
export const MAX_ANCESTORS = 512;

const TAG = /^\s*\[([^\]\n]{1,40})\]\s*/u;
/** Tags that say the work was still open. A summary heading such as "Early progress" or "Progress so
 * far" says nothing either way, so a draft filed under one is left for dreaming to judge, not retired. */
const OPEN_WORK = /^(?:pending|blocked|in[ _-]?progress|next[ _-]?steps?|to[ -]?do|open|waiting|进行中|阻塞|待办|下一步|未完成)$/iu;
export const statusTag = (content: string): string | undefined => TAG.exec(content)?.[1].trim().toLowerCase();
export const openWork = (content: string): boolean => OPEN_WORK.test(statusTag(content) ?? "");
const subject = (content: string) => features(content.replace(TAG, ""));
/** What makes one finished item a different item from its neighbour: numbers, versions, hashes,
 * PR and run ids, paths and package specs. "[done] PR #61 merged" and "[done] PR #62 merged" share
 * most of their words; the number is the item. */
export function criticalTokens(content: string): Set<string> {
	const text = content.replace(TAG, "");
	// CJK text has no spaces, so "处理了第104张发票" would otherwise be one token: the number is
	// the item, the characters around it are prose. Paths keep their characters (LITERALS below).
	const tokens = [...(text.replace(CJK, " ").match(/[\p{L}\p{N}_@:./#-]*\p{N}[\p{L}\p{N}_@:./#-]*/gu) ?? []), ...(text.match(LITERALS) ?? [])];
	return new Set(tokens.map((t) => t.toLowerCase().replace(/^[.:#/-]+|[.,;:)/-]+$/gu, "")).filter((t) => t.length > 1));
}
const CJK = /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}\p{scx=Bopomofo}]/gu;
const DIGIT = /\p{N}/u;
/** Whether a text states a critical token as itself, not as part of a longer number: "104" is in
 * "第104张" but not in "第1104张" or "PR #1045". Case-sensitive; pass both sides lowercased. */
export function mentions(text: string, token: string): boolean {
	for (let i = text.indexOf(token); i >= 0; i = text.indexOf(token, i + 1)) {
		const before = text[i - 1], after = text[i + token.length];
		if (DIGIT.test(token[0]!) && before && DIGIT.test(before)) continue;
		if (DIGIT.test(token.at(-1)!) && after && DIGIT.test(after)) continue;
		return true;
	}
	return false;
}
const keeps = (successor: string, tokens: Set<string>) => { const text = successor.toLowerCase(); return [...tokens].every((t) => mentions(text, t)); };

/** The heading heuristic's own drafts: the only records a later summary version may retire. */
export const heuristicDraft = (m: DurableMemory): boolean => m.evidence?.basis === "summary" && m.evidence.method === "local";

export interface Versioning { changes: DurableMemory[]; superseded: number; carried: number }

/**
 * Pi compaction is iterative: each summary is written with the previous one as context, so a
 * session's newest summary is the current version of its state document and the summaries before it
 * on the same branch are earlier versions. Their heuristic `project_state` drafts are therefore not
 * current state, and they used to stay active forever beside the new ones - most of a real store.
 *
 * Only drafts filed by the heading heuristic from an ANCESTOR summary are considered (the caller
 * passes ancestors from the active branch, so a sibling branch is never treated as an earlier
 * version). Records a model, a tool observation or the user wrote are never touched, nor pinned,
 * confirmed or assessed records, nor facts, preferences and decisions, which a summary may drop
 * without them being false.
 *
 * - Restated word for word: carried forward - re-anchored to the new summary, still active.
 * - Restated with changes (a current state contains its subject and every number, version, id and
 *   path it named): retired, `supersededBy` the successor.
 * - Not restated and its tag says the work was open: retired. An open state from an earlier version
 *   is not the current state.
 * - Not restated and done, or under an undecided heading: kept. It is history; dreaming condenses it.
 * - An earlier version's draft this summary restates word for word, which a previous version had
 *   retired without a successor, is revived - unless the user forgot it (its content is blocked).
 */
export function versionDrafts(source: Source, scoped: readonly DurableMemory[], current: readonly DurableMemory[],
	restatedIds: ReadonlySet<string>, ancestors: ReadonlySet<string>, blocked: (m: DurableMemory) => boolean,
	listed: readonly string[] = []): Versioning {
	const changes: DurableMemory[] = [];
	let superseded = 0, carried = 0;
	const at = source.createdAt;
	const eligible = (m: DurableMemory) => m.scope === source.scope && m.kind === "project_state" && heuristicDraft(m)
		&& m.layer === "durable" && !m.feedback && ancestors.has(m.sourceEntryId) && Date.parse(m.updatedAt) <= Date.parse(at);
	const anchor = (m: DurableMemory): DurableMemory => {
		const { supersededBy: _previous, ...rest } = m;
		return { ...rest, status: "provisional", sourceEntryId: source.id, updatedAt: at, revision: m.revision + 1,
			evidence: { basis: "summary", method: "local", sourceId: source.id, at } };
	};
	// What the current version states: this capture's new drafts and the records it restated.
	const successors = [...current, ...scoped.filter((m) => restatedIds.has(m.id) && m.status === "provisional")]
		.filter((m) => m.kind === "project_state" && m.scope === source.scope)
		.map((m) => ({ id: m.id, subject: subject(m.content), content: m.content }));
	// Every state the new version lists, including those past the local extraction cap, which have no
	// record of their own: an item the summary still lists was not dropped, whatever the cap kept.
	const stillListed = listed.map((content) => ({ subject: subject(content), content }));
	for (const m of scoped) {
		if (!eligible(m)) continue;
		if (restatedIds.has(m.id)) {
			if (m.status === "provisional" || (m.status === "forgotten" && !m.supersededBy && !blocked(m))) { changes.push(anchor(m)); carried++; }
			continue;
		}
		if (m.status !== "provisional") continue;
		const own = subject(m.content), tokens = criticalTokens(m.content);
		let best: { id: string; score: number } | undefined;
		for (const s of successors) {
			const score = containment(s.subject, own);
			if (s.id !== m.id && score >= SUCCESSOR_CONTAINMENT && score > (best?.score ?? 0) && keeps(s.content, tokens)) best = { id: s.id, score };
		}
		if (!best && (!openWork(m.content)
			|| stillListed.some((s) => containment(s.subject, own) >= SUCCESSOR_CONTAINMENT && keeps(s.content, tokens)))) continue;
		changes.push({ ...m, status: "forgotten", updatedAt: at, revision: m.revision + 1, ...(best ? { supersededBy: best.id } : {}) });
		superseded++;
	}
	return { changes, superseded, carried };
}
