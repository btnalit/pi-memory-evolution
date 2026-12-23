import { LITERALS, MIXED_CASE, STOP } from "./search.ts";
import { openWork } from "./versions.ts";

/**
 * Whether one record says no more than another, for the free tidying (dream-select.ts, `planHygiene`): no
 * model reads what it takes away. `features` answers "what is this about" and leaves out what cannot tell
 * two subjects apart: single characters, a list of common words, the case of a name, signs. A claim can turn
 * on any of them: 王磊 and 李娜, before and after, iOS and macOS, C++ and C#, >200ms and <200ms. Here it is
 * the other way round: what `features` leaves out counts, but for short lists of what may be missing. In
 * doubt a record stays: one kept twice costs a little room, one taken for another is lost. The order of
 * words is not compared ("从上海到北京" and "从北京到上海").
 */

const OPEN = "\"'`“‘「『(【《〈", CLOSE = "`”’」』)】》〉,;:。、….";
const EDGE = new RegExp(`(?<=^|\\s)[${OPEN}]+|(?<=\\S)(?:[${CLOSE}]|(?<!\\p{N})["'!])+(?=\\s|$)`, "gu");
/** Without the marks of Markdown: emphasis, headings, list items, a dash between two sentences. */
const plain = (text: string): string => text.normalize("NFKC").replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/gu, "$2")
	.replace(/^[ \t]*(?:#{1,6}|[-*•·])(?=\s)/gmu, " ").replace(/(?<=\s)[–—]+(?=\s)/gu, " ");
/** One key for the ways one claim is typed: case, spacing and the punctuation of prose at the edge of a word
 * are folded. Punctuation inside a word ("0.4.2", "a/b") stays, and so does every sign and a question mark. */
export const normalized = (text: string): string => plain(text).toLowerCase().replace(EDGE, " ").replace(/\s+/gu, " ").trim();

/** Words that only hold a sentence together. None here has an opposite or another of its kind that would say
 * something else, as 前 and 后, 只 and 也, in and out, my and your, only and also do. */
const GRAMMAR = new Set(`的 了 是 在 着 地 得 之 其 所 该 此 这 那 个 种 为 于 及 并 而 且 但 即 则 会 要 时 吗 呢 吧 啊 呀 么 这个 那个 这些 那些 以及 然后 但是
 the a an is are was were be been am being do does did has have had it its this that these those there of should would could can which`.split(/\s+/u));
/** What a character may have before and after it and still be itself: 前 in 之前 and 做 in 做完, but not 前 in 提前. */
const BEFORE = "之先再我", AFTER = "了完过把让要";
/** The same said in another word: "改完后才提交" and "改完再提交", 用 and 使用. */
const SAME = new Map<string, RegExp>([
	["才", /再/u], ["再", /再/u], ["完", /完成|[后了过好]/u], ["过", /过/u], ["指", /是/u], ["全", /都|所有/u], ["别", /不要|勿/u],
	["原", /原来|原先|[改取辑换动新]前/u], ["目前", /当前|现在|截至/u], ["当前", /目前|现在|截至/u],
	["没有", /[没未]|尚无/u], ["没", /未|尚无/u], ["未", /没|尚无/u], ["无", /没有|未/u],
	["改", /修改|编辑|更换/u], ["动", /改|编辑/u], ["修改", /改|编辑/u], ["修复", /修/u], ["修", /修复|维修/u], ["取", /读/u], ["读", /读取/u], ["看", /查看/u], ["查", /检查|查看/u], ["找", /查找/u],
	["用", /使用/u], ["跑", /运行/u], ["加", /添加|增加/u], ["排", /安排/u], ["讲", /讲解/u], ["学", /学习/u], ["说", /说明/u], ["给", /给出/u], ["错", /错误/u], ["空", /空闲/u],
]);
const SAME_TIME = new Map([["之前", ["前", "以前"]], ["前", ["以前"]], ["之后", ["后", "以后"]], ["后", ["以后"]]]);
/** May be missing but not swapped: "由用户提交" and "用户提交", but not "由上海发货" and "到上海发货". */
const RIVALS = new Map([["由", "从到往向被让给"], ["把", "被让给"], ["才", "就"], ["道", "路街巷"], ["已", "未没将待尚"], ["和", "或"], ["对", "从向给跟替把被错"]]);
/** Opposites that `features` takes for one concept. */
const OPPOSITES: [RegExp, RegExp][] = [
	[/仍在|\bin progress\b/iu, /尚未|待完成|未完成|\b(?:pending|not yet)\b/iu],
	[/限定|限制|\b(?:restrict|limit)/iu, /不限|跨|\b(?:across|regardless|cross-)/iu],
];
const NOT = /^(?:不|不要|没|没有|未|无|尚未|尚无|别|勿|not|no|never|without|cannot|[a-z]+n['’]t)$/u, NOT_YET = /^(?:未|尚未|尚无)$/u, REFUSED = /^(?:不|不要|别|勿|never|.*t)$/u;

const WORDS = new Intl.Segmenter("zh", { granularity: "word" });
const HAN = /^\p{Script=Han}+$/u;
/** A name with a sign at its end: C++, C#. */
const SIGNED_NAME = /(?<![\p{L}\p{N}_])[A-Za-z]\w*(?:\+\+|#)/gu;
/** Signs with the ASCII word or number they stand at: `>200ms`, `50%`, `$500`, `!=`, `✓`. Not the
 * punctuation of prose, nor what joins two words: those are compared one by one. */
const SIGNS = /(?:(?<![\w.])[A-Za-z0-9][\w.]*)?(?:!=|(?![-/\\_.·•–—|[\]{}?"'`“”‘’「」『』()【】《》〈〉,;:!。、…])[\p{P}\p{S}]|(?<![\p{L}\p{N}_])-(?=\p{N})|(?<=\s)-(?=\s))+(?:[\w.]*\w)?/gu;
/** A capital on its own is a name (Server A), unless it is the article that opens a sentence. */
const CAPITAL = /(?<![A-Za-z0-9_'’])[A-Z](?![A-Za-z0-9_'’])/gu, ARTICLE = /(?<=^|[.!?:;\]]\s+|\n\s*)A(?=\s+[a-z])/gu;

function particulars(content: string) {
	const names = new Set<string>(), signs = new Set<string>();
	const text = plain(content).replace(LITERALS, " ")
		.replace(SIGNED_NAME, (name) => { names.add(name.toLowerCase()); return " "; });
	for (const [name] of text.matchAll(MIXED_CASE)) names.add(name.toLowerCase());
	for (const [sign] of text.matchAll(SIGNS)) signs.add(sign.toLowerCase());
	const capitals = new Set([...text.replace(ARTICLE, " ").matchAll(CAPITAL)].map(([letter]) => letter));
	const lower = text.toLowerCase(), words = new Set<string>();
	// What is said outright, and what only after a "not".
	const stated = new Set<string>(), denied = new Map<string, string>(), had = new Set<string>();
	let not = "", has = false;
	// "用英文写" is "用英文" and "以后再推送" is "以后推送"; anywhere else 写 and 再 say something.
	for (const { segment, isWordLike } of WORDS.segment(lower.replace(/(?<=\p{Script=Han}[文语])写(?!\p{Script=Han})|(?<=后)再/gu, " "))) {
		if (!isWordLike) { if (segment.trim()) not = ""; continue; }
		words.add(segment);
		if (NOT.test(segment)) { not = segment; continue; }
		if (GRAMMAR.has(segment)) continue;
		if (has) had.add(segment);
		has = segment === "有";
		if (not) denied.set(segment, not); else stated.add(segment);
		not = "";
	}
	return { text: lower, words, capitals, names, signs, stated, denied, had };
}

/** What `a` says beside the words `features` holds, and `b` does not say or says the other way round. */
export function leftOut(a: string, b: string): string[] {
	const of = particulars(a), by = particulars(b);
	const inside = (word: string, compound: string) => {
		const at = compound.indexOf(word), light = (part: string, companions: string) => [...part].every((c) => companions.includes(c) || of.text.includes(c));
		return at >= 0 && light(compound.slice(0, at), BEFORE) && light(compound.slice(at + word.length), AFTER);
	};
	const says = (word: string) => by.words.has(word) || (HAN.test(word) && [...by.words].some((w) => inside(word, w)));
	const swapped = (word: string) => [...RIVALS.get(word)!].some((rival) => by.words.has(rival) && !of.words.has(rival));
	const open = openWork(a);
	return [
		// Numbers are compared by criticalTokens.
		...[...of.words].filter((w) => (w.length === 1 || STOP.has(w)) && !GRAMMAR.has(w) && !/^\p{N}$/u.test(w)
			&& !says(w) && !SAME_TIME.get(w)?.some(says) && !SAME.get(w)?.test(by.text) && !(RIVALS.has(w) && !swapped(w))),
		...[...of.capitals].filter((letter) => !by.capitals.has(letter)),
		...[...of.names].filter((name) => !by.names.has(name)),
		...[...of.signs].filter((sign) => !by.signs.has(sign)),
		...OPPOSITES.flatMap(([x, y]) => [[x, y], [y, x]] as const).filter(([x, y]) => x.test(of.text) && !y.test(of.text) && y.test(by.text) && !x.test(by.text)).map(([x]) => x.source),
		// "尚未运行" is no news about work that is still to do.
		...[...of.denied].filter(([w, not]) => w.length > 1 && (by.had.has(w) || (REFUSED.test(not) && by.stated.has(w))) && !by.denied.has(w)).map(([w]) => w),
		...(of.denied.size ? [] : [...of.stated].filter((w) => by.denied.has(w) && !by.stated.has(w) && !(open && NOT_YET.test(by.denied.get(w)!)))),
	];
}
