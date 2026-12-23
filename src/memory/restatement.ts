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
 * something else, as 前 and 后, 只 and 也, in and out, my and your, only and also do. What 要, 会, 了, is and
 * should do to the words around them is compared by `manners`. */
const GRAMMAR = new Set(`的 了 是 在 着 地 得 之 其 所 该 此 个 种 为 于 及 并 而 且 但 即 则 会 要 时 吗 呢 吧 啊 呀 么 以及 然后 但是
 the a an is are was were be been am being do does did has have had it its there of which should`.split(/\s+/u));
/** What a character may have before and after it and still be itself: 前 in 之前 and 做 in 做完, but not 前 in 提前. */
const BEFORE = "之先再我", AFTER = "了完过把让要";
/** The same said in another word: "改完后才提交" and "改完再提交", 用 and 使用. */
const SAME = new Map<string, RegExp>([
	["才", /再/u], ["再", /再/u], ["完", /完成|[后了过好]/u], ["过", /过/u], ["指", /是/u], ["全", /都|所有/u], ["别", /不要|勿/u],
	["原", /原来|原先|[改取辑换动新]前/u], ["目前", /当前|现在/u], ["当前", /目前|现在/u],
	["没有", /[没未]|尚无/u], ["没", /未|尚无/u], ["未", /没|尚无/u], ["无", /没有|未/u],
	["改", /修改|编辑|更换/u], ["动", /改|编辑/u], ["修改", /改|编辑/u], ["修复", /修/u], ["修", /修复|维修/u], ["读", /读取/u], ["看", /查看/u], ["查", /检查|查看/u], ["找", /查找/u],
	["用", /使用/u], ["跑", /运行/u], ["加", /添加|增加/u], ["排", /安排/u], ["讲", /讲解/u], ["学", /学习/u], ["说", /说明/u], ["给", /给出/u], ["错", /错误/u], ["空", /空闲/u],
]);
const SAME_TIME = new Map([["之前", ["前", "以前"]], ["前", ["以前"]], ["之后", ["后", "以后"]], ["后", ["以后"]]]);
/** May be missing but not swapped: "由用户提交" and "用户提交", but not "由上海发货" and "到上海发货". */
const OTHER = "那 那个 那些 上 下 上个 下个 上次 下次 另 另外 另一 别的 其他 其它 每 每个 各 that those last next previous other another every each".split(" ");
const RIVALS = new Map<string, Iterable<string>>([["由", "从到往向被让给"], ["把", "被让给"], ["才", "就"], ["道", "路街巷"], ["和", "或"], ["对", "从向给跟替把被错"],
	["这", OTHER], ["这个", OTHER], ["这些", OTHER], ["this", OTHER], ["these", OTHER]]);
/** Opposites that `features` takes for one concept. */
const OPPOSITES: [RegExp, RegExp][] = [
	[/仍在|\bin progress\b/iu, /尚未|待完成|未完成|\b(?:pending|not yet)\b/iu],
	[/限定|限制|\b(?:restrict|limit)/iu, /不限|跨|\b(?:across|regardless|cross-)/iu],
];

/** How a word is said. A record must not go for one that says the same words of the same thing in another
 * manner: "不要重启" for "重启", "尚未重启" for "已重启", "已重启" for "计划重启". */
type Manner =
	/** outright: "重启网关", and "is restarted", which may be a habit or a fact */
	| "said" | "is"
	/** before a denial in its clause: "网关" in "网关不要重启" */
	| "beside"
	/** "不要重启"; and not so yet, "尚未重启" */
	| "denied" | "undone"
	/** "已重启"; and "重启了" */
	| "done" | "past"
	/** "要重启"; and no more than possible, intended or a condition: "计划重启", "should restart", "重启之前" */
	| "due" | "open";
/** The manners in the longer record that say a word no less than the shorter one's do. */
const COVERS: Record<Manner, readonly Manner[]> = {
	said: ["said", "is", "beside", "done", "past", "due"], is: ["said", "is", "beside", "done", "past"],
	beside: ["beside", "denied", "undone"], denied: ["denied", "beside"], undone: ["undone", "beside"],
	done: ["done", "past", "said", "is", "beside"], past: ["done", "past", "is", "beside"],
	due: ["due", "said", "beside"], open: ["open", "due", "said", "beside"],
};
/** The word that a denial or 已 stands at must be said in that manner itself; the rest of its clause may stand before it. */
const AT_HEAD: Partial<Record<Manner, readonly Manner[]>> = { denied: ["denied"], undone: ["undone"], done: ["done", "past"] };
/** All the same of work that is still to do: "尚未运行", "要运行", "计划运行" and "运行". */
const TO_DO: ReadonlySet<Manner> = new Set(["said", "is", "beside", "undone", "due", "open"]);
const list = (words: string): ReadonlySet<string> => new Set(words.split(/\s+/u));
/** Words of denial. A list like the others: "假装" or "反对" are read as any other word. */
const DENIAL = /^(?:[也都还并从绝决再才就而我先暂]|从来|再也|仍然?|至今)?([不没未无别勿莫甭])(?:再?[要能会可得许准必用该宜应想是有曾经需须敢肯愿法权]|再|需要|必要|可能)?$|^(?:尚[未无]|不一定|[用犯]不着|免得|差点|懒得|难以|not|no|never|hardly|barely|rarely|seldom|almost|nobody|nothing|none|without|cannot|nor|neither|forbidden|unable|[a-z]+n['’]t)$/u;
/** Deeds that deny what comes after them, and are done, planned or denied themselves: "已撤销权限", "不要推迟发布". */
const REFUSAL = list("禁止 严禁 杜绝 拒绝 谢绝 避免 停止 暂停 中止 叫停 取消 撤销 放弃 搁置 推迟 延后 忘了 忘记 avoid avoids stop stops stopped refuse refuses fail fails failed");
/** The segmenter takes "不看" and "没给" for one word; the ones listed are. */
const GLUED = /^([不没未别])(\p{Script=Han}{1,2})$/u, WHOLE = list(`不得不 不能不 不可不 不同 不仅 不仅是 不但 不只 不只是 不过 不论 不论是 不管 不管是 不如 不然 不然就 不及 不便 不利 不多 不少 不大 不小 不好
 不错 不断 不停 不久 不久就 不起 不安 不安定 不明 不一 不至于 不下于 不足 不法 不等 不巧 没用 没错 没准 没事 未来 未必 未免 未读 未知 别人 别的 别处 别名 别墅`);
const DONE = list("已 已经 早已 均已 都已 刚 刚刚"), PAST = list("了 完 完了 完成 完毕 好了 过"), IS = list("is are was were been has have had");
const DUE = list("要 将 将要 即将 应 应该 应当 需 需要 必须 不得不 不能不 不可不 会 得 must shall will");
const OPEN_ENDED = list("准备 打算 计划 待 等 等待 等到 考虑 可能 也许 拟 想 预计 争取 如果 若 假如 一旦 是否 能否 would should could might may can if once when unless until before after whether being");
/** What was said of the words before ends here without a comma: "不通过就提交", "改完后提交". */
const WHEN = list("后 之后 以后 前 之前 以前 时 就 才 则 再"), TURN = list("而是 但 但是 然后 but then instead and while");
/** But not in "不要在测试之前重启", "不要一失败就重启", "不要再重启". */
const HELD = list("在 于 一 再 等"), CLAUSE = /[,，。；;.!?！？:：\n()（）—]/u;
/** Words of which it says nothing how they are said. */
const LIGHT = list("as of by on at in to for with from i he she they you we who what where yet be this that these those any 我 你 他 她 它 对 从 到 向 给 上 下 中 里 都 也");

const WORDS = new Intl.Segmenter("zh", { granularity: "word" });
const HAN = /^\p{Script=Han}+$/u;
/** A name with a sign at its end: C++, C#. */
const SIGNED_NAME = /(?<![\p{L}\p{N}_])[A-Za-z]\w*(?:\+\+|#)/gu;
/** Signs with the ASCII word or number they stand at: `>200ms`, `50%`, `$500`, `!=`, `✓`. Not the
 * punctuation of prose, nor what joins two words: those are compared one by one. */
const SIGNS = /(?:(?<![\w.])[A-Za-z0-9][\w.]*)?(?:!=|(?![-/\\_.·•–—|[\]{}?"'`“”‘’「」『』()【】《》〈〉,;:!。、…])[\p{P}\p{S}]|(?<![\p{L}\p{N}_])-(?=\p{N})|(?<=\s)-(?=\s))+(?:[\w.]*\w)?/gu;
/** A capital on its own is a name (Server A), unless it is the article that opens a sentence. */
const CAPITAL = /(?<![A-Za-z0-9_'’])[A-Z](?![A-Za-z0-9_'’])/gu, ARTICLE = /(?<=^|[.!?:;\]]\s+|\n\s*)A(?=\s+[a-z])/gu;

/** Each word of lower-case prose with every manner it is said in, and the words that a denial or 已 stands at.
 * A clause at a time: 不要 and 计划 hold for what comes after them up to a comma or a turn, 了 for what comes before. */
function manners(prose: string): { said: Map<string, Set<Manner>>; heads: Map<string, Set<Manner>> } {
	const said = new Map<string, Set<Manner>>(), heads = new Map<string, Set<Manner>>();
	const segments = [...WORDS.segment(prose)].filter(({ segment }) => segment.trim()).flatMap(({ segment }) => {
		const glued = WHOLE.has(segment) || DENIAL.test(segment) ? null : GLUED.exec(segment);
		return glued ? [glued[1]!, glued[2]!] : [segment];
	});
	const note = (to: Map<string, Set<Manner>>, { word, manner }: { word: string; manner: Manner }) => {
		const all = to.get(word);
		if (all) all.add(manner); else to.set(word, new Set([manner]));
	};
	// `ahead` is how the words to come are said, `from` the word that made it so, `at` where a time or place starts ("在周五以后").
	let clause: { word: string; manner: Manner; from: number }[] = [], ahead = "said" as Manner, from = -1, held = false, at = 0;
	const turn = (manner: Manner, at: number) => { ahead = manner; from = at; };
	const change = (before: readonly Manner[], after: Manner, start = 0) => { for (const one of clause.slice(start)) if (before.includes(one.manner)) one.manner = after; };
	const end = () => {
		for (const [i, one] of clause.entries()) {
			note(said, one);
			// In "不要在晚上重启" what is denied comes last.
			if (AT_HEAD[one.manner] && (held ? clause[i + 1] : clause[i - 1])?.from !== one.from) note(heads, one);
		}
		clause = []; held = false; at = 0;
		turn("said", -1);
	};
	for (const [i, word] of segments.entries()) {
		if (word.endsWith("在")) at = clause.length;
		const next = segments[i + 1] ?? "", denying = ahead === "denied" || ahead === "undone";
		const denial = DENIAL.exec(word), refusal = REFUSAL.has(word), yet = word === "yet" && next === "to" && !denying;
		if (CLAUSE.test(word) || (word === "、" && (DENIAL.test(next) || (REFUSAL.has(next) && !denying)))) end();
		else if (denial || refusal || yet) {
			change(["said"], "beside");
			if (refusal) clause.push({ word, manner: ahead, from });
			// "不得不重启" and "不要再停止备份" deny nothing, "almost never" does.
			if (denying && (refusal || (from === i - 1 && segments[from] !== "almost"))) turn("said", i);
			else turn(yet || /[没未]/u.test(denial?.[1] ?? "") || word.startsWith("尚") ? "undone" : "denied", i);
			held = HELD.has(next);
		} else if (WHEN.has(word) || TURN.has(word)) {
			if (held) continue;
			// "改完后", "寄出之前" and "通过才" say when, not that it is so.
			if (WHEN.has(word)) change(["said", "past"], "open", at);
			end();
		} else if (PAST.has(word)) {
			// "要在周五完成" and "改完代码先跑测试" are not done yet, and "跳过" is one word.
			if (ahead === "due" || ahead === "open" || (word === "完" && /\p{L}/u.test(next)) || (word === "过" && /^[跳通经超越绕错路]$/u.test(segments[i - 1] ?? ""))) continue;
			change(["said"], "past");
			if (word === "完成" && (ahead === "said" || ahead === "done")) turn("past", i);
		} else if (!denying && (OPEN_ENDED.has(word) || (word === "to" && next === "be")) && !(word === "计划" && /^(?:[由的是为和]|\P{L}+|)$/u.test(next))) turn("open", i);
		else if (DONE.has(word) || DUE.has(word) || IS.has(word)) {
			if (!denying && ahead !== "open" && !(IS.has(word) && ahead === "due")) turn(DONE.has(word) ? "done" : DUE.has(word) ? "due" : "is", i);
		} else if (!GRAMMAR.has(word) && !LIGHT.has(word) && /\p{L}/u.test(word)) clause.push({ word, manner: ahead, from });
	}
	end();
	return { said, heads };
}

/** What `leftOut` compares of a record, read once however many others it is compared with. */
export interface Particulars {
	text: string; words: ReadonlySet<string>; capitals: ReadonlySet<string>; names: ReadonlySet<string>; signs: ReadonlySet<string>;
	said: ReadonlyMap<string, ReadonlySet<Manner>>; heads: ReadonlyMap<string, ReadonlySet<Manner>>;
	/** it is about work still to do */
	open: boolean;
}
export function particulars(content: string): Particulars {
	const names = new Set<string>(), signs = new Set<string>();
	const text = plain(content).replace(LITERALS, " ")
		.replace(SIGNED_NAME, (name) => { names.add(name.toLowerCase()); return " "; });
	for (const [name] of text.matchAll(MIXED_CASE)) names.add(name.toLowerCase());
	for (const [sign] of text.matchAll(SIGNS)) signs.add(sign.toLowerCase());
	const capitals = new Set([...text.replace(ARTICLE, " ").matchAll(CAPITAL)].map(([letter]) => letter));
	const lower = text.toLowerCase();
	// "用英文写" is "用英文", "以后再推送" is "以后推送" and 读取 is 读; anywhere else 写, 再 and 取 say something.
	const words = new Set([...WORDS.segment(lower.replace(/(?<=\p{Script=Han}[文语])写(?!\p{Script=Han})|(?<=后)再|(?<=读)取/gu, " "))].filter((w) => w.isWordLike).map((w) => w.segment));
	// A status tag is compared by dream-select, an unread count (未读数) denies nothing, and the segmenter cuts 暂缓 in two.
	return { text: lower, words, capitals, names, signs, ...manners(lower.replace(/^\s*\[[^\]]*\]|未读(?=数|消息|邮件|的)/gu, " ").replace(/暂缓|停掉|免于/gu, "停止")), open: openWork(content) };
}

/** What `of` says beside the words `features` holds, and `by` does not say or says in another manner. One at a
 * time: the first is enough to keep a record. */
export function* leftOut(of: Particulars, by: Particulars): Generator<string, void> {
	const inside = (word: string, compound: string) => {
		const at = compound.indexOf(word), light = (part: string, companions: string) => [...part].every((c) => companions.includes(c) || of.text.includes(c));
		return at >= 0 && light(compound.slice(0, at), BEFORE) && light(compound.slice(at + word.length), AFTER);
	};
	const within = (word: string) => HAN.test(word) ? [...by.words].filter((w) => w.length > word.length && inside(word, w)) : [];
	const says = (word: string) => by.words.has(word) || within(word).length > 0;
	const swapped = (word: string) => [...RIVALS.get(word)!].some((rival) => by.words.has(rival) && !of.words.has(rival));
	for (const capital of of.capitals) if (!by.capitals.has(capital)) yield capital;
	for (const name of of.names) if (!by.names.has(name)) yield name;
	for (const sign of of.signs) if (!by.signs.has(sign)) yield sign;
	// Numbers are compared by criticalTokens, 已 by its manner.
	for (const word of of.words) if ((word.length === 1 || STOP.has(word)) && !GRAMMAR.has(word) && !DONE.has(word) && !/^\p{N}$/u.test(word)
		&& !says(word) && !SAME_TIME.get(word)?.some(says) && !SAME.get(word)?.test(by.text) && !(RIVALS.has(word) && !swapped(word))) yield word;
	for (const [x, y] of OPPOSITES.flatMap(([x, y]) => [[x, y], [y, x]] as const)) if (x.test(of.text) && !y.test(of.text) && y.test(by.text) && !x.test(by.text)) yield x.source;
	const still = (manner: Manner, other: Manner) => of.open && by.open && TO_DO.has(manner) && TO_DO.has(other);
	for (const [words, covers] of [[of.heads, AT_HEAD], [of.said, COVERS]] as const) for (const [word, manners] of words) for (const manner of manners) {
		const covered = (w: string) => [...(by.said.get(w) ?? [])].some((other) => covers[manner]!.includes(other) || still(manner, other));
		if (covered(word)) continue;
		const others = within(word).filter((w) => by.said.has(w));
		// A word it says in no manner at all is missing, which matters here only when it was denied or done.
		if (others.length || by.said.has(word) ? !others.some(covered) : manner in AT_HEAD) yield `${word} (${manner})`;
	}
}
