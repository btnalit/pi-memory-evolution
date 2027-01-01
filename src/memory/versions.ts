import type { DurableMemory, Source } from "./memory-store.ts";
import { containment, features, LITERALS, withoutTail } from "./search.ts";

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
/** A record's text without its status tag. */
export const untagged = (content: string): string => content.replace(TAG, "");
const subject = (content: string) => features(untagged(content));
/** What makes one finished item a different item from its neighbour: numbers, versions, hashes,
 * PR and run ids, paths and package specs. "[done] PR #61 merged" and "[done] PR #62 merged" share
 * most of their words; the number is the item. */
export function criticalTokens(content: string): Set<string> {
	const text = numerals(content.replace(TAG, ""));
	const tokens: string[] = [];
	for (const m of text.matchAll(NUMBER)) {
		let run = m[0];
		// A relative path with a CJK folder ("docs/设计/v2.md") is one token; only the path, not the
		// prose glued to it ("规范在docs/设计/v2.md里").
		if (CJK1.test(run)) run = run.replace(REL_PATH, (p) => { tokens.push(clean(p)); return " ".repeat(p.length); });
		// CJK text has no spaces, so "处理了第104张发票" would otherwise be one token: the number is
		// the item, the characters around it are prose.
		// "#104-#105" is two ids, not "104-#105".
		const prose = run.replace(CJK, " ").replace(/-(?=#)/gu, " ");
		for (const n of prose.matchAll(NUMBER)) {
			// A single digit is the item too: "chapter 3" is not "chapter 5", nor "第3章" "第5章". A
			// leading minus is a sign, not punctuation: "-5度" is not "5度".
			// "+" is a sign too ("UTC+8" is not "UTC-8"); it never joins a run, so look just before it.
			const at = m.index + n.index;
			// "PR 104/105" is a list of two ids after one prefix word, not one token "104/105".
			if (/^#?\p{N}+(?:\/#?\p{N}+)+$/u.test(n[0]) && new RegExp(`${NOT_AFTER_WORD}(?:${ID_PREFIX})s?[\\s#_-]*$`, "iu").test(text.slice(0, at))) {
				for (const part of n[0].split("/")) tokens.push(clean(part));
				continue;
			}
			// "CVE-2024-3094/3095" is two keys, each kept on its own.
			const keys = KEY_LIST.exec(n[0]);
			if (keys) {
				for (const v of keys[2]!.split("/")) tokens.push(clean(keys[1] + v));
				continue;
			}
			const t = (SIGNED.test(n[0]) ? "-" : text[at - 1] === "+" && signAt(text, at - 1) ? "+" : "") + clean(n[0]);
			if (t && t !== "-" && t !== "+") tokens.push(t);
		}
	}
	// A versioned file name is read twice: "pi-memory-evolution-0.4.2.tgz" is a token, and the
	// hyphenated-name rule also reads "pi-memory-evolution-0" out of it. No text can state that piece,
	// this one included, so every merge, duplicate retire, hygiene cover and successor check of the
	// record failed on it. A name is kept only when its own text states it: the file name is the item.
	const own = content.toLowerCase();
	for (const l of text.match(LITERALS) ?? []) { const t = clean(withoutTail(l)); if (t.length > 1 && statesToken(own, t)) tokens.push(t); }
	return new Set(tokens);
}
const NUMBER = /[\p{L}\p{N}_@:./#-]*\p{N}[\p{L}\p{N}_@:./#-]*/gu;
const CJK_CLASS = "\\p{scx=Han}\\p{scx=Hiragana}\\p{scx=Katakana}\\p{scx=Hangul}\\p{scx=Bopomofo}";
/** Not inside a word. CJK text has no spaces, so a CJK character before a prefix or key is a gap:
 * "合并了PR 104" names PR 104 as "合并了 PR 104" does. */
const NOT_AFTER_WORD = `(?<!(?![${CJK_CLASS}])[\\p{L}\\p{N}_])`;
/** The same after an id: "PR 104已合并" states PR 104 as "PR 104 已合并" does. */
const NOT_BEFORE_WORD = `(?!(?![${CJK_CLASS}])[\\p{L}\\p{N}])`;
const CJK = new RegExp(`[${CJK_CLASS}]`, "gu"), CJK1 = new RegExp(`[${CJK_CLASS}]`, "u");
/** Shortest first, so two paths in one CJK run ("src/api/v2.ts和src/api/v3.ts") are two, and an
 * extension ends the path only where no "/" follows it. */
const REL_PATH = new RegExp(`[\\w.~@-]+(?:/[\\w.~@${CJK_CLASS}-]+?)+?\\.[A-Za-z][A-Za-z0-9]{0,7}(?![A-Za-z0-9/])`, "gu");
const clean = (t: string) => t.toLowerCase().replace(/^[.:#/-]+|[.,;:)/-]+$/gu, "");
const SIGNED = /^-\p{N}/u;
const WORD = /[\p{L}\p{N}]/u;
/** A "-" at i is a sign when nothing word-like stands before it ("-5", "气温-5度"), not a range or a
 * compound ("3-5", "pr-5"). CJK prose has no spaces, so a CJK character before it counts as a gap.
 * A "+" is a sign unless a digit or another "+" stands before it ("UTC+8", "+5", but not the sum
 * "3+5" or the name "C++17"). */
const signAt = (t: string, i: number) => (t[i] === "-" && !(WORD.test(t[i - 1] ?? "") && !CJK1.test(t[i - 1] ?? "")))
	|| (t[i] === "+" && !DIGIT.test(t[i - 1] ?? "") && t[i - 1] !== "+");
/** Full-width digits as ASCII, and a Chinese or Japanese date ("2027年1月8日") as its ISO day, so it
 * compares with the records' own dates and with ISO dates in their text. */
export function numerals(text: string): string {
	return text.replace(/[\uFF10-\uFF19]/gu, (d) => String.fromCharCode(d.charCodeAt(0) - 0xFF10 + 48))
		// "1,200" and "$3,000.50" are one number each, not "1" and "200". (A list written "104,105"
		// without a space reads as one number too; that only ever makes a comparison stricter.)
		.replace(/(?<![\p{N}.,])(\d{1,3})((?:,\d{3})+)(?![\p{N}]|,\p{N})/gu, (_, head: string, rest: string) => head + rest.replace(/,/gu, ""))
		// "2027/1/12" and "2027-1-12" are the ISO day "2027-01-12", as "2027年1月12日" is. Not "2027.1.12":
		// with dots it may be a calendar version ("certifi 2024.8.30"), so it stays itself.
		.replace(/(?<![\p{L}\p{N}_./-])(\d{4})([-/])(\d{1,2})\2(\d{1,2})(?![\p{L}\p{N}_/]|[.-]\d)/gu, (date: string, y: string, _: string, mo: string, d: string) =>
			Number(mo) >= 1 && Number(mo) <= 12 && Number(d) >= 1 && Number(d) <= 31 ? `${y}-${mo.padStart(2, "0")}-${d.padStart(2, "0")}` : date)
		.replace(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*(?:日|号(?![楼樓室床]))/gu, (_, y: string, mo: string, d: string) => `${y}-${mo.padStart(2, "0")}-${d.padStart(2, "0")}`)
		// After a month, 号 is a day ("1月7号门诊", "1月7号车票", "1月7号房租") unless a building, room or
		// bed follows ("1月7号楼": building 7).
		.replace(/(?<![\d-])(\d{1,2})\s*月\s*(\d{1,2})\s*(?:日|号(?![楼樓室床]))/gu, (_, mo: string, d: string) => `${mo.padStart(2, "0")}-${d.padStart(2, "0")}`);
}
const DIGIT = /\p{N}/u;
/** Dates and clock times, whole: a number inside one is part of it, so "12" is not in "2027/1/12"
 * or "10:12", and a year is not "2026" of "PR #2026" when it is part of "2026-11-12". */
const DATE_TIME = /(?<!\d)(?:\d{4}([-/.])\d{1,2}\1\d{1,2}|\d{1,2}:\d{2}(?::\d{2})?)(?!\d)/gu, MONTH_DAY = /^\d{2}-\d{2}$/u;
/** "v0.12" is not "v0.12.1", nor "2027-01" "2027-01-05": a dot and a digit always continue a
 * number, and a hyphen and a digit continue a version or a date, but not a plain number, so "104"
 * is still stated in the range "104-105". */
const continues = (token: string, next: string, then: string | undefined) => !!then && DIGIT.test(then)
	&& (next === "." || (next === "-" && /[.-]/u.test(token)));
/** Whether a text states a critical token as itself, not as part of a longer number or version:
 * "104" is in "第104张" but not in "第1104张" or "PR #1045", and "v0.12" is not in "v0.12.1". Pass the text lowercased; dates and full-width
 * digits are compared in the form criticalTokens gives them. */
export function statesToken(text: string, token: string): boolean {
	const t = numerals(text);
	const spans = [...t.matchAll(DATE_TIME)].map((d) => [d.index, d.index + d[0].length] as const);
	for (let i = t.indexOf(token); i >= 0; i = t.indexOf(token, i + 1)) {
		const before = t[i - 1], after = t[i + token.length], end = i + token.length;
		if (DIGIT.test(token[0]!) && before && (DIGIT.test(before) || signAt(t, i - 1))) continue;
		if ((token[0] === "-" || token[0] === "+") && !signAt(t, i)) continue;
		// The same on the left: "12" is not stated by "v0.12" or "1.12", nor by a date or a clock time
		// ("2027-01-12", "2027/1/12", "10:12"), and a year is not stated by a date. A month and day
		// ("01-07", from "1月7日") is stated by its ISO day.
		if (DIGIT.test(token[0]!) && before === "." && DIGIT.test(t[i - 2] ?? "")) continue;
		const span = spans.find(([a, b]) => i < b && end > a);
		if (span && !(i <= span[0] && end >= span[1]) && !(end === span[1] && MONTH_DAY.test(token) && t[span[0] + 4] === "-")) continue;
		if (DIGIT.test(token.at(-1)!) && after && (DIGIT.test(after) || continues(token, after, t[i + token.length + 1]))) continue;
		return true;
	}
	// An id spelled another way is the same id: "pr-104" is stated by "PR #104", "pr104" or "pr_104",
	// but "jira-123" is not stated by "ops-123".
	if (inKeyList(t.toLowerCase(), token)) return true;
	const id = ID.exec(token);
	return !!id && new RegExp(`${NOT_AFTER_WORD}${id[1]}[\\s#_-]*${id[2]}(?!\\p{N}|[.-]\\p{N})`, "u").test(t);
}
/** Whether "cve-2024-3095" is a later item of a key list such as "cve-2024-3094/3095". */
function inKeyList(text: string, key: string): boolean {
	const k = KEY.exec(key);
	return !!k && new RegExp(`${NOT_AFTER_WORD}${k[1]}(?:\\p{N}+\\/)+${k[2]}(?![\\p{N}/]|[.-]\\p{N})`, "u").test(text);
}
const KEY = /^([a-z][a-z0-9]{1,9}-(?:\p{N}+-)*)(\p{N}+)$/u;
/** A key list run: "cve-2024-3094/3095" or "atlas-12/13". */
const KEY_LIST = /^([a-z][a-z0-9]{1,9}-(?:\p{N}+-)*)(\p{N}+(?:\/\p{N}+)+)$/iu;
const ID = /^([a-z]{2,})[-_#]?(\p{N}+)$/u;
/** Prefixes that name an item by number: "PR 104", "issue #12", "run_7". A version ("node-18",
 * "gpt-4") or an encoding ("utf-8") is not an id, so only these words count. */
const ID_PREFIX = "pr|mr|issue|ticket|bug|run|build|job|task|incident|case|order|invoice";
/** After a prefix word: a year and a sequence ("invoice 2027-001"), and after "#" a short code
 * ("order #A123"). Lowercase, as identifiers() reads the text. */
const SEQUENCE = "\\p{N}{4}(?:-\\p{N}+)+", CODE = "[a-z]{1,3}\\p{N}+";
/** Numbered CJK items and how a list of them is written: "第104、105张". */
const ITEM = "[张題题章条節节集期号號个個篇页頁]", LIST_CJK = "[、,，和及/]";
/** How a list of numbers after one prefix is written: "PRs 104 and 105", "PR 104/105", "#104、#105". */
const LIST = "(?:,|，|、|/|&|and|or|和|及)";
/** A CJK classifier after a number counts things: "2个热修复". */
const CLASSIFIER = /^\s*[个個项項次处處份位名]/u;
/** Words that, after a number, count things instead of naming an item: "2 hotfixes", "3 more". A
 * short list, since any word ending in "s" would also take verbs ("PRs 1104 and 999 pass CI"). */
const COUNT_WORD = /^\s+(?:more|other|others|new|extra|additional|hot-?fix(?:es)?|fix(?:es)?|patch(?:es)?|tests?|files?|commits?|changes?|lines?|comments?|items?|steps?|times|days?|hours?|minutes?|people|users?|things?)\b/u;
/** Whether a number in a list after a prefix word counts something instead of naming an item:
 * a CJK classifier follows it ("2个"), or it is shorter than the list's first id and a count word
 * follows it ("2 hotfixes", "3 more"). */
const isCount = (after: string, value: string, first: string) =>
	CLASSIFIER.test(after) ||
	(value.length < first.length && COUNT_WORD.test(after));
/** Upper-case words before "-" and a number that are standards, encodings or models, not ticket keys. */
const NOT_A_KEY = /^(?:UTF|UCS|SHA|MD|ISO|IEC|GPT|AES|RSA|ECDSA|TLS|SSL|HTTP|IPV|COVID|PM|ARM|X)$/u;
/** The ids a record names: "#104", "PR 104" or "pr-104" (as "pr-104"), a ticket key such as
 * "ATLAS-12" or "CVE-2024-3094", a numbered item in CJK text such as "第104张" (each of
 * "第104、105张"), and a commit hash. After a prefix word the number may also be a year and a
 * sequence ("invoice 2027-001") or, after "#", a short code ("order #A123"); a plain number with a
 * dash stays a range ("PR 104-105"). A rewrite may condense a record to where things stand now and
 * drop an older value, but an id names a different item, never an older value. */
export function identifiers(content: string): Set<string> {
	const raw = numerals(content.replace(TAG, "")), text = raw.toLowerCase(), ids = new Set<string>();
	// Every item of a list after one prefix word is an id: "PRs 104 and 105", "issues 12, 13 and 14",
	// "invoice 2027-001 and 2027-002", "PR 104/105".
	const item = `(?:#${CODE}(?![\\p{L}\\p{N}])|#?(?:${SEQUENCE}|\\p{N}+)(?![\\p{N}]|[.-]\\p{N}))`;
	for (const m of text.matchAll(new RegExp(`${NOT_AFTER_WORD}(${ID_PREFIX})s?[\\s#_-]*(${item}(?:\\s*${LIST}\\s*${item})*)`, "gu"))) {
		const list = m.index + m[0].length - m[2]!.length;
		let first: string | undefined;
		for (const n of m[2]!.matchAll(new RegExp(`#(${CODE})(?![\\p{L}\\p{N}])|(${SEQUENCE}|\\p{N}+)`, "gu"))) {
			const value = n[1] ?? n[2]!;
			// A later number that counts something ends the list: "PR 104 and 2 hotfixes",
			// "PR 104和2个热修复". It must be shorter than the first id, so "PRs 104 and 105 needs
			// review" keeps 105.
			if (first !== undefined && n[2] && isCount(text.slice(list + n.index! + n[0].length), value, first)) break;
			first ??= value;
			ids.add(`${m[1]}-${value}`);
		}
	}
	for (const m of text.matchAll(/#(\p{N}+)(?![\p{N}]|[.-]\p{N})/gu)) if (![...ids].some((id) => id.endsWith(`-${m[1]}`))) ids.add(`#${m[1]}`);
	// "CVE-2024-3094/3095" is two keys: each number after "/" takes the place of the last one.
	for (const m of raw.matchAll(new RegExp(`(?<!-)${NOT_AFTER_WORD}([A-Z][A-Z0-9]{1,9})-(\\p{N}+(?:-\\p{N}+)*)((?:\\/\\p{N}+)*)(?![\\p{N}/]|[.-]\\p{N})`, "gu"))) {
		if (NOT_A_KEY.test(m[1]!) || new RegExp(`^(?:${ID_PREFIX})$`, "iu").test(m[1]!)) continue;
		const key = m[1]!.toLowerCase(), head = m[2]!.replace(/\p{N}+$/u, "");
		ids.add(`${key}-${m[2]}`);
		for (const n of m[3]!.match(/\p{N}+/gu) ?? []) ids.add(`${key}-${head}${n}`);
	}
	for (const m of text.matchAll(new RegExp(`第((?:\\p{N}+\\s*${LIST_CJK}\\s*)*\\p{N}+)(${ITEM})`, "gu")))
		for (const n of m[1]!.match(/\p{N}+/gu)!) ids.add(`第${n}${m[2]}`);
	for (const m of text.matchAll(new RegExp(`${NOT_AFTER_WORD}(?=[0-9a-f]*\\p{N})(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}${NOT_BEFORE_WORD}`, "gu"))) ids.add(m[0]);
	return ids;
}
/** Whether a text states an id from identifiers() as that id, not as a bare number: "#105" or
 * "PR 105" is not stated by "105 tests pass". A numbered id may be written with its prefix or "#"
 * ("PR #104", "PRs 104 and 105", "pr-104"); a key, a CJK item and a hash only as themselves. */
export function statesId(text: string, id: string): boolean {
	const t = numerals(text).toLowerCase(), n = new RegExp(`^(?:#|[a-z]+-)(\\p{N}+|${SEQUENCE}|${CODE})$`, "u").exec(id);
	const prefix = /^([a-z]+)-/u.exec(id)?.[1];
	if (n && (id.startsWith("#") || new RegExp(`^(?:${ID_PREFIX})$`, "u").test(prefix ?? ""))) {
		const words = id.startsWith("#") ? ID_PREFIX : prefix!;
		const item = `(?:\\p{N}[\\p{N}-]*|${CODE})`;
		return new RegExp(`(?:#|${NOT_AFTER_WORD}(?:${words})s?[\\s#_-]*(?:${item}\\s*${LIST}\\s*#?)*)${n[1]}${NOT_BEFORE_WORD}(?![.-]\\p{N}|\\s*[个個项項次处處份位名])`, "u").test(t);
	}
	// "第104、105张" states "第104张" and "第105张".
	const cjk = new RegExp(`^第(\\p{N}+)(${ITEM})$`, "u").exec(id);
	if (cjk) return new RegExp(`第(?:\\p{N}+\\s*${LIST_CJK}\\s*)*${cjk[1]}(?:\\s*${LIST_CJK}\\s*\\p{N}+)*${cjk[2]}`, "u").test(t);
	// "cve-2024-3094/3095" states "cve-2024-3095".
	if (inKeyList(t, id)) return true;
	// CJK text has no spaces: "处理了第104张" states "第104张".
	const lead = /^[a-z0-9]/u.test(id) ? NOT_AFTER_WORD : "";
	return new RegExp(`${lead}${id.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?![\\p{N}])`, "u").test(t);
}
const keeps = (successor: string, tokens: Set<string>) => { const text = successor.toLowerCase(); return [...tokens].every((t) => statesToken(text, t)); };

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
 *   retired without a successor, is revived - unless the user forgot it (its content is blocked). So is one
 *   retired for another version's draft that this summary no longer states: work done, and open again (F46).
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
		const { supersededBy: _previous, sameAs: _same, ...rest } = m;
		return { ...rest, status: "provisional", sourceEntryId: source.id, updatedAt: at, revision: m.revision + 1,
			evidence: { basis: "summary", method: "local", sourceId: source.id, at } };
	};
	// A draft of this session that another of its versions had replaced, and that this one states again word for word: the work
	// is back where it was (F46).
	const back = (m: DurableMemory) => m.status === "forgotten" && !!m.supersededBy && restatedIds.has(m.id) && eligible(m) && !blocked(m)
		&& scoped.some((by) => by.id === m.supersededBy && eligible(by) && !restatedIds.has(by.id));
	// What the current version states: this capture's new drafts and the records it restated.
	const successors = [...current, ...scoped.filter((m) => restatedIds.has(m.id) && (m.status === "provisional" || back(m)))]
		.filter((m) => m.kind === "project_state" && m.scope === source.scope)
		.map((m) => ({ id: m.id, subject: subject(m.content), content: m.content }));
	// Every state the new version lists, including those past the local extraction cap, which have no
	// record of their own: an item the summary still lists was not dropped, whatever the cap kept.
	const stillListed = listed.map((content) => ({ subject: subject(content), content }));
	for (const m of scoped) {
		if (!eligible(m)) continue;
		if (restatedIds.has(m.id)) {
			if (m.status === "provisional" || back(m) || (m.status === "forgotten" && !m.supersededBy && !blocked(m))) { changes.push(anchor(m)); carried++; }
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
