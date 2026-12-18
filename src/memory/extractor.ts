import type { MemoryKind } from "./memory-store.ts";
import { redact, fingerprint } from "./privacy.ts";
import { MAX_CLAIM_CHARS, MIN_CLAIM_CHARS } from './limits.ts';

export { MAX_CLAIM_BYTES, MAX_CLAIM_CHARS, MIN_CLAIM_CHARS } from './limits.ts';

export interface Claim {
	kind: MemoryKind;
	content: string;
	/** Existing memory replaced by this claim; absent means addition. */
	replaces?: string;
	/** Optional bilingual search aliases; not additional factual claims. */
	searchTerms?: string[];
	/** The person's own words in the session it was learned from, as the reply gives them (F17): kept on
	 * the record only once the store finds them in that session's turns. */
	quote?: string;
}

const RULES: [MemoryKind, RegExp][] = [
	["preference", /constraints\s*(?:&|and)\s*preferences|偏好|约束/iu],
	["decision", /key decisions|关键决策|决定/iu],
	["project_state", /progress|blocked|next steps|进展|进行中|阻塞|下一步/iu],
	["fact", /critical context|关键上下文|环境信息/iu],
];

/** No model needed: keep literal code/path characters and task status. */
export function extractStructuredMemories(summary: string, limit = 16): Claim[] {
	const claims: Claim[] = [];
	if (limit <= 0) return claims;
	const seen = new Set<string>();
	const sections: { kind?: MemoryKind; level: number; task: string }[] = [];
	let fence: string | undefined;
	const lines = redact(summary).split(/\r?\n/u);
	for (const [index, line] of lines.entries()) {
		const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
		if (fence) {
			if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
			continue;
		}
		if (marker) { fence = marker[1]; continue; }
		const heading = /^(#{1,6})\s+(.+)$/u.exec(line);
		if (heading) {
			const level = heading[1].length;
			while (sections.length && sections.at(-1)!.level >= level) sections.pop();
			const rule = RULES.find(([, pattern]) => pattern.test(heading[2]));
			sections.push({ level, kind: rule?.[0] ?? sections.at(-1)?.kind, task: heading[2] });
			continue;
		}
		const section = sections.at(-1);
		if (!section?.kind) continue;
		const bullet = /^ {0,3}(?:[-*]|\d+[.)])\s+(?:\[([ xX])\]\s*)?(.+)$/u.exec(line);
		if (!bullet) continue;
		// Protect code before stripping simple bold labels; globs are not emphasis.
		const code: string[] = [];
		let content = bullet[2].replace(/(?<!`)(`+)(?!`)(.+?)\1(?!`)/gu, (_match, _ticks, body: string) => {
			code.push(/^ .* $/u.test(body) && /\S/u.test(body) ? body.slice(1, -1) : body);
			return `\u0000${code.length - 1}\u0000`;
		}).replace(/\*\*([\p{L}\p{N}_-]+(?: [\p{L}\p{N}_-]+)*)\*\*/gu, "$1")
			.replace(/\u0000(\d+)\u0000/gu, (_match, index: string) => code[Number(index)]).trim();
		// Before the status tag goes on, so a long or unusual heading cannot hide the marker.
		if (isPlaceholder(content)) continue;
		if (section.kind === "project_state") {
			const state = bullet[1]?.toLowerCase() === "x" ? "done" : bullet[1] === " " ? "pending" : section.task;
			if (state) content = `[${state}] ${content}`;
		}
		if (content.includes("[REDACTED") || content.length < MIN_CLAIM_CHARS || content.length > MAX_CLAIM_CHARS) continue;
		if (/[:：]$/u.test(bullet[2].trim()) && introducesList(lines, index)) continue;
		const key = fingerprint(`${section.kind}:${content}`);
		if (!seen.has(key)) { seen.add(key); claims.push({ kind: section.kind, content }); }
		if (claims.length >= limit) break;
	}
	return claims;
}

/** What a summary writes under a heading it has nothing for. Pi's own compaction prompt asks for
 * "(none)"; models also write "None.", "None identified.", "N/A" or "无". Only a bullet that is the
 * marker and nothing else counts: "None of the tests fail" is a claim. A leading status tag such as
 * "[Blocked]" is ignored when something follows it, so the same test finds the drafts filed before
 * this check existed, and a bullet that is only "[None]" is still the marker. */
const PLACEHOLDER = /^(?:none(?: (?:yet|so far|identified|mentioned|noted|reported|known))?|nothing(?: (?:yet|so far|to report))?|n\/a|not applicable|无|暂无|尚无|没有)$/iu;
export function isPlaceholder(content: string): boolean {
	const text = content.replace(/^\s*\[[^\]\n]{1,40}\]\s*(?=\S)/u, "").replace(/[*_`]/gu, "").trim()
		.replace(/[.。!！;；,，]+$/u, "").trim().replace(/^[(（\[]\s*(.*?)\s*[)）\]]$/u, "$1").replace(/\s+/gu, " ");
	return PLACEHOLDER.test(text);
}

/** "Open PRs, all from dependabot:" says nothing by itself: its content is the list under it. Such a
 * label is skipped when sub-items follow or nothing does; before a sibling or prose it is kept,
 * since "Blocked on:" followed by a plain line may be the whole statement. */
function introducesList(lines: string[], index: number): boolean {
	const indent = lines[index].match(/^ */u)![0].length;
	const next = lines.slice(index + 1).find((line) => line.trim());
	if (next === undefined || /^ {0,3}#{1,6}\s/u.test(next)) return true;
	const bullet = /^( *)(?:[-*]|\d+[.)])\s+/u.exec(next);
	return !!bullet && bullet[1].length > indent;
}
