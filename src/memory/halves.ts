import { features } from "./search.ts";

/**
 * What a line asks for and what it says no to, by its words: the entry check tells another line from the same line
 * narrowed by it (entry.ts), and a summary's line from what the person said against it (refused.ts).
 */

/** Words that say no, outright or in what they come to. Compounds that say nothing of the sort (不同, 特别) are left out. */
const NO = /\b(?:not|no|never|none|nor|neither|without|cannot|avoid(?:s|ed|ing)?|instead\sof|rather\sthan)\b|n['’]t\b|不(?![同仅断过])|没(?!问题)|未(?!来)|无(?!线)|勿|(?<![特分级类区个性识])别(?![人的名])|避免|避开|而非|(?<![门违])禁止?/giu;
/** Words that take something out of a line. Which of the two is asked for, they do not tell by themselves. */
const EXCEPT = /\b(?:except|unless)\b|除(?:了|非)|除(?=.+外)/iu;
/** What holds a "no" and says none, with what stands for it: two that make a yes (不得不), a choice left open (要不要),
 * "whichever it is" (不论), and "not only". A mark is put where the verb said again ("走电话不走邮件") starts a new half. */
const NO_NO: ReadonlyArray<readonly [RegExp, string]> = [
	[/\b(?:never|not|cannot)\swithout\b/giu, "with"],
	[/不[得能可会]?不|(?:没有|无)不|不[能可]没有?/gu, " "],
	[/(\p{Script=Han})不\1|有没有/gu, "$1"],
	[/\b(?:not\sonly|no\smatter|whether\sor\snot)\b|不论|无论|不但|不只|不管(?=.*(?:都|也|一律))/giu, " "],
	[/(\p{Script=Han})([^，；。]{1,12}?)(?=[不别]\1)/gu, "$1$2，"],
];
/** A bound says no to going past it, not to what it is the bound of ("no later than Friday", "不超过三句话"). */
const BOUND = /不(?:[能要得会许准]|可以?|应该?)?(?:超过|多于|少于|晚于|早于|迟于|低于|高于|大于|小于)|\b(?:no|not|never|cannot)\s(?:be\s)?(?:more|less|(?!rather|other)\w+er)\sthan\b|(?:\b(?:not|never|cannot)|n['’]t)\s(?:exceed|go\sover)\b/giu;
export const CJK = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u;
/** Where the halves of a wording end: at its punctuation, and before a "no" that only rules something out beside what is
 * asked for, or what is asked for beside it, though no mark says so ("by phone and not by email", "on paper without a
 * cover", "记在表格里而不记邮件"). One that goes with the verb ("is not", "do not") is about the whole of its half,
 * whichever side of it the words are on. */
const HALVES = new RegExp([
	String.raw`[，；。！？()（）：—–]|[,;:.!?](?=\s|$|[\u3040-\u9fff])|\s-\s`,
	String.raw`(?:而|但|且)(?=不|没|别|勿|无)|(?=而[是非]|[以来]?避[免开])`,
	String.raw`\s(?=(?:and|but|or)\s(?:(?:i|we|you|they|it|the|user|is|are|was|were|do|does|did|has|have|can|should|will|would|must|then|also)\s){0,3}(?:not|no|never|cannot|avoid(?:s|ed|ing)?|\w+n['’]t)\b)`,
	String.raw`\s(?=(?:with\sno|without|instead\sof|rather\sthan|to\savoid|but)\b)`,
	String.raw`(?<=\b(?:with\sno|without|instead\sof|rather\sthan)\s(?!\S+ing\b)\S+(?:\s\S+){0,3})\s(?=(?:for|in|on|at|to|by|when|while|if|before|after|during)\b)`,
	String.raw`(?<=而(?:不是|非)\s?[\w.-]+)\s?(?=\p{Script=Han})`,
	String.raw`(?<!\b(?:is|are|was|were|be|been|do|does|did|has|have|had|can|could|should|will|would|must|may|might))\s(?=(?:not|never)\s(?:by|in|on|to|with|at|from|for|into|via|as|through|the|an?)\b)`,
].join("|"), "iu");
/** Words that say nothing of what a half is about: the small ones, and those that only say who allows it or wants it. */
export const SMALL = /\b(?:an?|the|this|that|it|they|user|i|we|you|do|does|as|by|on|in|into|to|at|for|with|from|of|over|via|through|allow(?:ed|s)?|want(?:ed|s)?|need(?:ed|s)?|accept(?:ed|s)?)\b|用户|允许|同意|需要|接受|可以|再|了(?!解)/giu;
/** What may be left of a half that is no more than a "no" (不行, 不许). */
const MAY = /[行可许准能必要]/gu;
/** `words`: what it is about; `all`: those, and each Han character in it; whether it asks for that or says no to it. */
interface Half { words: ReadonlySet<string>; all: ReadonlySet<string>; says: "yes" | "no" | "either" }
/** The halves of a line. One that is no more than a "no" is about the half before it. */
export function halvesOf(text: string): Half[] {
	const halves: Half[] = [];
	const add = (half: string, no: boolean, either = false) => {
		const words = features(half, false, true), chars = half.match(/\p{Script=Han}/gu) ?? [], before = halves.at(-1);
		// A verb of one character is no word of its own ("不改"), but it is what the half is about.
		const about = words.size || !no ? words : new Set(half.replace(MAY, "").match(/\p{Script=Han}/gu));
		if (about.size) halves.push({ words: about, all: new Set([...words, ...chars]), says: either ? "either" : no ? "no" : "yes" });
		else if (no && before) before.says = "no";
	};
	for (const half of NO_NO.reduce((t, [no, stands]) => t.replace(no, stands), text).split(HALVES)) {
		const rest = half.replace(BOUND, (bound) => { add(bound.replace(NO, " "), true); return " "; }), bare = rest.replace(NO, " ");
		add(bare.replace(SMALL, " "), bare !== rest, EXCEPT.test(rest));
	}
	return halves;
}
/** Whether a half of `a` says no to what `b` asks for: one of its words is asked for there, and none only said no to.
 * A word `a` itself also asks for does not tell. */
export function saysNoTo(a: readonly Half[], b: readonly Half[]): boolean {
	const on = (halves: readonly Half[], ...says: Half["says"][]) => new Set(halves.filter((h) => says.includes(h.says)).flatMap((h) => [...h.all]));
	const mine = on(a, "yes", "either"), asked = on(b, "yes"), ruledOut = on(b, "no", "either");
	return a.filter((h) => h.says === "no").map((h) => [...h.words].filter((w) => !mine.has(w)))
		.some((words) => words.some((w) => asked.has(w)) && !words.some((w) => ruledOut.has(w) && !asked.has(w)));
}
/** Whether one of two texts says no to what the other asks for. */
export const opposes = (a: string, b: string): boolean => { const x = halvesOf(a), y = halvesOf(b); return saysNoTo(x, y) || saysNoTo(y, x); };
