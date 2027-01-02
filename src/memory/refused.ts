import { isPlaceholder } from "./extractor.ts";
import { CJK, halvesOf, opposes } from "./halves.ts";
import { changeOfMind, learningCue, MAX_CHANGE_CHARS, QUESTION, statedIn, withoutPasted } from "./learning.ts";
import type { DurableMemory } from "./memory-store.ts";
import { containment, features, featuresOf, foldPlural, namedBy } from "./search.ts";
import { criticalTokens, numerals, openWork, statesToken, statusTag, untagged } from "./versions.ts";

/**
 * What a summary may still teach once the person turned something down (F34).
 *
 * Forgetting or correcting a record blocks its text. But the conversation it was learned in goes on, and the
 * next summary of it says the same in other words. So such a summary is read line by line, and a line that says
 * again what was turned down is left out; the rest is learned as ever. It goes by shared words and numbers, no
 * model is asked: a line in entirely other words is not found, and one about the same subject may go too.
 *
 * A conversation that began after that may teach it again only where the person says it there themselves (F46). Its
 * lines are measured more strictly (`itself`), as it may well speak of the same subject; and so is what learning makes of
 * a summary, which may be in the record's words again where the summary was in another language.
 */

/** Something the person turned down, as it was, and when. `itself`: only what says the thing itself goes (F46). `now`: what
 * stands in its place, where something does. `settled`: whether by a word they have settled on something else since (`settledOn`). */
export interface Refused { was: DurableMemory; at: number; itself?: boolean; now?: DurableMemory; settled?: (word: string) => boolean }
/** What the person typed, and when. `kept`: in a message that is a source by itself, and learned from as such. */
export interface Typed { text: string; at: number; kept?: boolean }
/** What the person has put in use or said since: records that stand by an act or a statement of theirs, and the
 * messages themselves, learned from or not. `inUse`: every record in use, whatever it stands by. `learned`: every record
 * with its evidence from since, in use or not. */
export interface Since { records: readonly DurableMemory[]; inUse: readonly DurableMemory[]; said: readonly Typed[]; learned: readonly Refused[] }

/** How much of a record's words a line must have to be taken for the same thing said again. */
export const SAYS_AGAIN = 0.35;
/** A line with hardly a word the record has not says a part of it. One word alone says nothing. */
const PART_OF = 0.8, MIN_PART = 2;
/** A number this long says it alone: a port, a time, a version ("Restarted on 7444."). Not a year or a date, which
 * tells when something was said more often than what. */
const OWN_NUMBER = /^[+-]?v?(?=.{4})\p{N}[\p{N}.:]*$/u, DATE = /^(?:\d{4}-)?\d{2}-\d{2}$|^(?:19|20)\d{2}$/u;
const HEADING = /^\s*#{1,6}\s+/u, FENCE = /^\s*(?:`{3,}|~{3,})/u;
/** What stands before the words of a line: a list mark with its checkbox, or whose turn it is in a session's tail. */
const LEAD = /^\s*(?:(?:[-*•]|\d+[.)])\s+(?:\[([ xX])\]\s*)?|[UA]:\s+)?/u;
const SENTENCE = /(?<=[。！？；])|(?<=[.!?;]\s+)(?=\S)/u;
const DONE = /^(?:done|completed?|finished|已?完成)$/iu;

/** Whether a status says that work is still open (`true`) or done (`false`); undefined when it says neither. */
const stillOpen = (status: string | undefined): boolean | undefined =>
	status === undefined ? undefined : openWork(`[${status}]`) ? true : DONE.test(status.trim()) ? false : undefined;

/** Who a summary speaks of in nearly every line ("user" is a stop word already): no sign that it says the same thing. */
const WHO = ["用户", "助手", "assistant"];
const wordsOf = (text: string, known?: true): Set<string> => {
	const words = new Set([...(known ? featuresOf(text) : features(text))].map((word) => word.replace(/['’]s$/u, "")));
	for (const who of WHO) words.delete(who);
	return words;
};

/** `own`: the numbers that say it alone (OWN_NUMBER). `files`: the paths it names. */
interface Read { text: string; words: Set<string>; numbers: string[]; own: string[]; files: string[]; open?: boolean; terms?: readonly string[]; aliases?: Set<string> }
const read = (content: string, open?: boolean, known?: true): Read => {
	const named = [...criticalTokens(content)], tokens = named.filter((t) => /\p{N}/u.test(t)), numbers = tokens.filter((t) => !DATE.test(t)), words = wordsOf(content, known);
	// Nor do two things have a date in common because both happened that day: "2026-05-04" would be three words.
	for (const date of tokens) if (DATE.test(date)) for (const piece of date.split("-")) words.delete(piece);
	return { text: numerals(content.toLowerCase()), words, numbers, own: numbers.filter((n) => OWN_NUMBER.test(n)), files: named.filter((t) => t.includes("/")), open };
};
const readRecord = (m: Pick<DurableMemory, "content" | "searchTerms">): Read =>
	({ ...read(untagged(m.content), stillOpen(statusTag(m.content)), true), ...(m.searchTerms?.length ? { terms: m.searchTerms, aliases: wordsOf(m.searchTerms.join(" "), true) } : {}) });
/** Whether one says no to the other. The halves of each are read once: one line is held against many records. */
const halves = new WeakMap<Read, ReturnType<typeof halvesOf>>(), halvesIn = (r: Read) => halves.get(r) ?? halves.set(r, halvesOf(r.text)).get(r)!;
const against = (a: Read, b: Read): boolean => opposes(halvesIn(a), halvesIn(b));

const states = (line: Read, number: string): boolean => line.numbers.length > 0 && line.text.includes(number) && statesToken(line.text, number);
const sameFile = (a: string, b: string): boolean => a === b || a.endsWith(`/${b}`) || b.endsWith(`/${a}`);
/** Another value of the same thing (both name numbers, or files, and share none), or the news that work once open is done. */
const differs = (line: Read, o: Read): boolean => (line.open !== undefined && o.open !== undefined && line.open !== o.open)
	|| (line.numbers.length > 0 && o.numbers.length > 0 && !o.numbers.some((n) => states(line, n)))
	|| (line.files.length > 0 && o.files.length > 0 && !o.files.some((a) => line.files.some((b) => sameFile(a, b))));
/** All they share is one everyday word ("test", "commit"): a subject both touch, not what was said of it. */
const inPassing = (line: Set<string>, record: Set<string>): boolean => {
	const shared = record.size > 1 ? [...record].filter((word) => line.has(word)) : [];
	return shared.length === 1 && shared[0]!.startsWith("concept:");
};
/** The share of the record's own words, compared first: most lines have next to none, and need no look at the numbers. */
function byWords(line: Read, o: Read): number {
	const whole = containment(line.words, o.words), part = line.words.size >= MIN_PART ? containment(o.words, line.words) : 0;
	return Math.max(whole >= SAYS_AGAIN && inPassing(line.words, o.words) ? 0 : whole, part >= PART_OF ? part : 0, o.own.some((n) => states(line, n)) ? SAYS_AGAIN : 0);
}
/** The same with its aliases, which name it in another language. */
function byAliases(line: Read, o: Read): number {
	if (!o.aliases) return byWords(line, o);
	const some = containment(line.words, o.aliases);
	// Two aliases, each one whole, name it. That takes two of their words at least.
	return some * o.aliases.size > 1.5 && namedBy(line.words, o.terms!) >= 2 ? 1 : Math.max(some, byWords(line, o));
}
const same = (line: Read, o: Read, how: number): number => how >= SAYS_AGAIN && !differs(line, o) ? how : 0;
/** How far a line says what a record says, 0 to 1; 0 when it does not say it. `saysOf` goes by the record's own words. */
const says = (line: Read, o: Read): number => same(line, o, byAliases(line, o));
const saysOf = (line: Read, o: Read): number => same(line, o, byWords(line, o));

const less = (a: Set<string>, b: Set<string>): Set<string> => new Set([...a].filter((word) => !b.has(word)));
const lean = (line: Read, one: Set<string>, other: Set<string>): number => containment(line.words, less(one, other)) - containment(line.words, less(other, one));
const names = (o: Read): Set<string> => new Set([...o.words].filter((word) => !word.startsWith("concept:")));
/** Whether a line says the one of two records about one thing rather than the other: it has more of the words only the one has. A
 * word for the subject tells them apart only when no name does: the line may have it however it words the gone value. */
const saysRather = (line: Read, one: Read, other: Read): boolean => (lean(line, names(one), names(other)) || lean(line, one.words, other.words)) > 0;

/** How much of its words a record must share to be shown to the person beside what they just took away. Above
 * SAYS_AGAIN, and by its own words only, not by its aliases: a list is read, and a neighbour on it costs attention. */
export const STILL_SAYS = 0.6;
const saysItself = (line: Read, o: Read): number => { const own = saysOf(line, o); return own >= STILL_SAYS ? own : 0; };
/** The records in use about what the person forgot or corrected, of the same origin, closest first. Nothing is
 * done to them: which of them go is the person's call, and one may be a neighbour, or say the opposite. `now`: the
 * corrected wording. Then only a record is meant that has more of the words the correction took out than of those it
 * put in, or says the opposite of it. */
export function stillSaid(was: readonly DurableMemory[], inUse: readonly DurableMemory[], now?: DurableMemory): DurableMemory[] {
	const gone = was.map((m) => ({ scope: m.scope, record: readRecord(m) })), corrected = now && readRecord(now);
	const outdated = (line: Read, o: Read) => !corrected || against(corrected, line) || saysRather(line, o, corrected);
	return inUse.map((m) => {
		const line = readRecord(m);
		return { m, how: Math.max(0, ...gone.filter((g) => g.scope === m.scope).map(({ record }) => { const how = saysOf(line, record); return how >= STILL_SAYS && outdated(line, record) ? how : 0; })) };
	}).filter(({ how }) => how > 0).sort((a, b) => b.how - a.how).map(({ m }) => m);
}

/** Whether two records have the very same words, be there a small word more in one, and be one part in another place where that says
 * nothing: one of them goes with the other when the person turns that down. In another number, file or state, or with a no to it, it is not the same. */
export function sameWords(one: DurableMemory, other: DurableMemory): boolean {
	const [of, by] = [one, other].map((m) => untagged(m.content)) as [string, string], mine = partsOf(of), theirs = partsOf(by);
	const words = (parts: Part[]) => parts.map(({ word }) => word), line = (parts: string[]) => parts.join("\n"), links = (parts: Part[]) => parts.flatMap(({ word, link }) => link ? [`${link} ${word}`] : []);
	if (line(words(mine)) !== line(words(theirs)) && (!moved(words(mine), words(theirs)) || IN_TURN.test(of))) return false;
	const [here, there] = [links(mine), links(theirs)];
	if (here.some((l) => !there.includes(l)) && there.some((l) => !here.includes(l))) return false;
	const a = readRecord(one), b = readRecord(other);
	return a.words.size >= FEW && !differs(a, b) && !differs(b, a) && !against(a, b);
}
/** Whether one part moved past what stood beside it ("用 npm 装包", "装包用 npm"), and nothing else. Two parts that change places across a
 * third say another thing: "docs in Chinese, comments in English". */
const moved = (one: string[], other: string[]): boolean => {
	if (one.length !== other.length) return false;
	let from = 0, end = one.length;
	while (from < end && one[from] === other[from]) from++;
	while (end > from && one[end - 1] === other[end - 1]) end--;
	const a = one.slice(from, end), b = other.slice(from, end);
	return a.some((_, n) => n > 0 && b.every((part, i) => part === a[(i + n) % a.length]));
};
/** A word of a text, and the small word that ties it to the rest: "errors in results" is not "results in errors", nor "by Friday" "on Friday". */
interface Part { word: string; link: string }
/** What a text is made of but for the smallest words, which `features` leaves more out of: "row A" is not "row B", nor "fix" "describe".
 * Chinese by its characters: "仓库装包用的是 npm" and "仓库用 npm 装包" are cut into other words, out of the very same ones. */
const partsOf = (text: string): Part[] => {
	const parts: Part[] = [], chinese = CJK.test(text), small = chinese ? SMALL_ZH : SMALL; let link = "";
	const all = chinese ? text.toLowerCase().match(/[\p{L}\p{N}<>=+#$%]/gu) ?? []
		: [...text.matchAll(/[\p{L}\p{N}][\p{L}\p{N}_+#./:@-]*|[<>=]+/gu)].map(([word], i) => i && word === "A" ? "A" : word.toLowerCase().replace(/[./:-]+$/u, ""));
	for (const word of all) {
		const ties = small.get(word);
		if (ties !== undefined) { link = ties || link; continue; }
		parts.push({ word: word.length > 2 && word !== "https" ? word.replace(/(?:ing|ed|es|s|e)$/u, "") : word, link }); link = "";
	}
	return parts;
};
/** The smallest words, each with how it ties the next one; "" where it says nothing of that. */
const SMALL = new Map([..."the a an it its this that which what and".split(" ").map((word) => [word, ""] as const), ..."of in on at by with through via".split(" ").map((word) => [word, word] as const),
	..."is are was were be been being".split(" ").map((word) => [word, "is"] as const)]);
const SMALL_ZH = new Map([...[..."了着过吧呢啊"].map((c) => [c, ""] as const), ...[..."的在被"].map((c) => [c, c] as const), ["是", "is"], ["为", "is"], ["把", "把"], ["将", "把"]]);
/** With these it matters which comes first: "test before you deploy", "from staging to production", "用 npm 不用 pnpm". */
const IN_TURN = /只|仅|先|再|后|前|从|到|比|给|向|由|对|不|别|没|依赖|代替|替换|覆盖|调用|同步|引用|属于|\b(?:only|just|before|after|then|from|to|into|onto|over|than|instead|rather|not|no|never|without|until|unless|if|when|(?:depend|call|override|replace|extend|import|feed|own|trigger|sync)s?)\b/iu;
/** Names as a text writes them: in capitals within a sentence, in mixed case, or in Latin letters among Chinese. */
const namesIn = (text: string): string[] => CJK.test(text) ? text.match(/[A-Za-z][\w+#-]{2,}/gu) ?? []
	: [...text.matchAll(/(?<=[\p{Ll}\p{N},;:)"'’]\s+)\p{Lu}[\w+#-]{2,}|\b[a-z]+[A-Z]\w*/gu)].map(([name]) => name);
/** Whether what a model takes for the same thing in two records cannot be it (K68): they have another number, file or state, one says
 * no to the other, or each names something the other does not have. */
export function cannotBeSame(one: DurableMemory, other: DurableMemory): boolean {
	const a = readRecord(one), b = readRecord(other);
	const lacks = (from: DurableMemory, by: DurableMemory) => { const has = new Set([by.content, ...by.searchTerms ?? []].flatMap((text) => text.toLowerCase().match(/[a-z][\w+#-]*/gu) ?? []).map(foldPlural));
		return namesIn(from.content).some((name) => !has.has(foldPlural(name.toLowerCase()))); };
	return differs(a, b) || differs(b, a) || against(a, b) || (lacks(one, other) && lacks(other, one));
}

/** The records that say what a line of the profile says, by the same measure, wherever they were filed: once the person
 * turned that line down, one of them from before does not bring it back (F43). */
export function sayingIt(records: readonly DurableMemory[]): (line: string) => DurableMemory[] {
	const all = records.map((m) => ({ m, says: readRecord(m) }));
	return (line) => { const gone = read(untagged(line), stillOpen(statusTag(line))); return all.filter(({ says }) => saysOf(says, gone) >= STILL_SAYS).map(({ m }) => m); };
}

/** Whether one word alone stands in the place of another: as likely as not another value of the same thing. */
const swapped = (one: ReadonlySet<string>, other: ReadonlySet<string>): boolean =>
	one.size > 1 && one.size === other.size && [...one].filter((word) => !other.has(word)).length === 1;
/** A record as read, kept for as long as the record is: every line is held against the same ones. */
const readOnce = new WeakMap<DurableMemory, Read>(), once = (m: DurableMemory): Read => readOnce.get(m) ?? readOnce.set(m, readRecord(m)).get(m)!;
/** Whether a record has every word of a line: another value of the same thing has not, however alike the rest. */
export const hasWordsOf = (m: DurableMemory, line: string): boolean => less(names(readRecord({ content: line })), names(once(m))).size === 0;
/** Whether a record says what a line does, by its words alone: all of them, in the same manner. */
export const saysAllOf = (m: DurableMemory, line: string): boolean => hasWordsOf(m, line) && sayingIt([m])(line).length > 0;
/** Whether the person turned down in a project what a line of the profile says, though the line does not rest on what they said there.
 * `gone`: what they turned down there, as it read then; `inUse`: what stands there, which may say the line in its place. No model may
 * be asked, so it goes by the words, and takes what stands for the line only if it has all the words that one shared with it. */
export function turnedDownThere(line: DurableMemory, gone: readonly DurableMemory[], inUse: readonly DurableMemory[]): boolean {
	const its = names(once(line)), of = read(untagged(line.content), stillOpen(statusTag(line.content)));
	const says = (m: DurableMemory) => saysOf(once(m), of) >= STILL_SAYS && !cannotBeSame(m, line) && !swapped(names(once(m)), its);
	return gone.some((m) => {
		if (!says(m)) return false;
		const shared = [...names(once(m))].filter((word) => its.has(word));
		return !inUse.some((now) => { const has = names(once(now)); return shared.every((word) => has.has(word)) && says(now); });
	});
}

/** Whether one record is sure to say what another does: by its number, or with every word of it. Where only a name tells two
 * values of a thing apart, all their other words are the same. */
const isThat = (line: Read, o: Read): boolean => (o.numbers.length ? o.numbers.every((n) => states(line, n)) && saysOf(line, o) >= STILL_SAYS : containment(line.words, o.words) === 1) && !against(line, o);

/** How much of a draft in another language is names that both write alike ("Atlas", "npm"). */
const bySharedNames = (line: Read, draft: Read): number => { const share = containment(line.words, draft.words); return share >= STILL_SAYS ? share : 0; };
/** Which drafts of a summary say what a claim made of it says: those that have all of the claim, and the closest one that has most
 * of it, or is a part of it. In another language it goes by the claim's aliases, or by the names both languages write alike, as the
 * draft has no aliases of its own. */
export function draftsOf(claim: Pick<DurableMemory, "content" | "searchTerms">, drafts: readonly DurableMemory[]): DurableMemory[] {
	const line = readRecord(claim), found = drafts.map((m) => ({ m, draft: readRecord(m) })).filter(({ draft }) => !differs(draft, line) && !against(draft, line))
		.map(({ m, draft }) => ({ m, all: isThat(draft, line), how: Math.max(saysItself(draft, line), containment(line.words, draft.words) === 1 ? STILL_SAYS : 0),
			named: CJK.test(m.content) === CJK.test(claim.content) ? 0 : line.aliases && namedBy(draft.words, line.terms!) >= 2 ? containment(draft.words, line.aliases) : bySharedNames(line, draft) }));
	const closest = (how: (f: (typeof found)[number]) => number) => found.filter((f) => how(f) > 0).sort((a, b) => how(b) - how(a))[0];
	const near = closest((f) => f.how) ?? closest((f) => f.named);
	return found.filter((f) => f.all || f === near).map(({ m }) => m);
}

/** A sentence of the person's, and when. `settles`: it settles on something, for good or in passing. */
interface Spoken { sentence: Read; at: number; settles: boolean; kept?: boolean }
/** Of a long message that is theirs as a whole, its start and its end are read. */
const MAX_SIDE = 1_000;
/** A paragraph set in by four spaces or a tab is code, unless it is a list. */
const withoutCode = (text: string): string => text.split(/\n[^\S\n]*\n/u).filter((part) => !part.split("\n").every((line) => !line.trim() || /^(?: {4}|\t)(?!\s*(?:[-*•]|\d+[.)])\s)/u.test(line))).join("\n\n");
/** By which the person makes all that follows, or went before, their own: "记住下面这些：". */
const COVERS = /记住|牢记|以后(?!再)|今后|从现在起|\b(?:remember|from now on|going forward)\b/iu;
/** What they say that of, where it is a block or a quote, or went before: a document's last line may have "from now on" of its own. */
const POINTS = /这|[上下]面|以下|[:：][^\S\n]*(?:\n|$)|\b(?:this|these|following|above|below)\b/iu;
/** What a message starts or ends with: its first or last paragraph, or line, or sentences, no longer than a message that is all theirs. */
function side(text: string, last: boolean): string {
	const pick = (parts: string[]) => { const some = parts.filter((part) => part.trim()); return some.at(last ? -1 : 0) ?? ""; };
	const part = [/\n[^\S\n]*\n/u, "\n"].map((by) => pick(text.split(by))).find((one) => one.length <= MAX_CHANGE_CHARS);
	if (part !== undefined) return part;
	let taken = "";
	for (const one of last ? pick(text.split("\n")).split(SENTENCE).reverse() : pick(text.split("\n")).split(SENTENCE)) { if (taken.length + one.length > MAX_CHANGE_CHARS) break; taken = last ? one + taken : taken + one; }
	return taken;
}
/** What of a message is the person's (K63). Between its start and its end a long one has a log or a document more often than what they
 * say, and nothing marks that as pasted: unless they make all of it theirs, only what they settle on at either end counts (`ends`). */
function ownWords(text: string): { own: string; ends?: true } {
	const bare = withoutCode(withoutPasted(text)), own = COVERS.test(bare) && POINTS.test(bare) ? text.replace(/^[^\S\n]*>+ ?/gmu, "") : bare;
	if (own.trim().length <= MAX_CHANGE_CHARS) return { own };
	const ends = [side(own, false), side(own, true)];
	return !COVERS.test(ends[0]!) && !(COVERS.test(ends[1]!) && POINTS.test(ends[1]!)) ? { own: ends.join("\n"), ends: true } : { own: own.length > 2 * MAX_SIDE ? `${own.slice(0, MAX_SIDE)}\n${own.slice(-MAX_SIDE)}` : own };
}
/** Whether it changes something. Not by a hint: what tells how the work goes ("npm reports an error now") is no word on what they
 * turned down, and here no model judges it. */
const changes = (part: string): boolean => !["hint", undefined].includes(changeOfMind(part));
/** The clauses that change something, each by itself: what follows one may be an errand ("改回 npm，然后跑一下测试"), which says nothing
 * of what was settled on. */
const settledIn = (part: string): string[] => changes(part) ? part.split(/[，,]/u).filter((clause) => clause !== part && changes(clause)) : [];
/** The messages of a conversation are looked at several times while its summary comes in, and there may be hundreds. */
const heard = new WeakMap<Typed, Spoken[]>();
const sentencesOf = (said: readonly Typed[]): Spoken[] => said.flatMap((message) => heard.get(message) ?? heard.set(message, spokenIn(message)).get(message)!);
function spokenIn({ text, at, kept }: Typed): Spoken[] {
	const { own, ends } = ownWords(text);
	return own.split("\n").flatMap((line) => line.split(SENTENCE)).filter((part) => !QUESTION.test(part)).flatMap((part) => [part, ...settledIn(part)])
		.map((part) => ({ sentence: read(part), at, kept, settles: learningCue(part) || changes(part) })).filter(({ settles }) => settles || !ends);
}
/** Words of settling on something, which are not what was settled on. */
const SETTLING = new Set(["let", "go", "back", "switch", "switched", "move", "moved", "change", "changed", "use", "after", "all", "again", "now", "from", "on", "instead", "please", "actually", "ok", "stick", "stay", "no", "longer", "more", "mind",
	"算了", "主意", "以后", "今后", "现在", "决定", "统一", "改用", "改成", "改到", "改回", "改为", "换成", "换到", "换回", "换用", "用回", "回到", "不用", "不要", "别再"]);
/** In a record of this few words, all but one may be no more than its subject ("提交信息"). */
const FEW = 3;
/** How much of a record a sentence has, in its words or its aliases. */
const shareOf = (sentence: Read, o: Read): number =>
	differs(sentence, o) ? 0 : Math.max(containment(sentence.words, o.words), o.aliases && namedBy(sentence.words, o.terms!) >= 2 ? containment(sentence.words, o.aliases) : 0);
/** What the person settled on that a record has not: the words that set another choice apart from it. */
const choice = ({ sentence, settles }: Spoken, record: Read): string[] =>
	settles ? [...sentence.words].filter((w) => !SETTLING.has(w) && !w.startsWith("concept:") && !record.words.has(w)) : [];
/** Whether the person said a line themselves, each word of it. */
const saidLine = ({ sentence }: Spoken, line: Read): boolean => shareOf(sentence, line) === 1;
/** Whether what a sentence settles on is something else than a line says: it names a number or a file the line does not. */
const elsewhere = (sentence: Read, line: Read): boolean => (sentence.numbers.length > 0 && !sentence.numbers.some((n) => states(line, n)))
	|| (sentence.files.length > 0 && !sentence.files.some((a) => line.files.some((b) => sameFile(a, b))));
/** Whether a text has a word, or another form of it. */
const hasForm = (text: Read, word: string): boolean => text.words.has(word) || (word.length > 3 && [...text.words].some((w) => w.length > 3 && (w.startsWith(word) || word.startsWith(w))));
/** Whether a line says all of a record, be it in other forms of its words. What it says more ("in the Atlas repository") is not
 * another choice then. */
const saysAll = (line: Read, record: Read): boolean => [...record.words].every((w) => hasForm(line, w));
/** Whether a record names nothing that the one turned down does not: a word of its own ("the staging cache") may make it another matter. */
export const saysNoMore = (m: DurableMemory, was: DurableMemory): boolean => saysAll(readRecord(was), readRecord(m));
/** Whether a sentence may name another value of the thing a line has from a record: it lacks a word both of them have, and has one
 * neither has ("the rack is called narwhal" does not say that it is called walrus). */
const another = (sentence: Read, line: Read, record: Read): boolean => [...record.words].some((w) => !w.startsWith("concept:") && line.words.has(w) && !hasForm(sentence, w))
	&& [...sentence.words].some((w) => !SETTLING.has(w) && !w.startsWith("concept:") && !hasForm(record, w) && !hasForm(line, w));
/** How a run went: a sentence that tells of it and settles on nothing may name all of the thing, and says nothing of how it is to be
 * ("npm install in the Atlas repository failed yesterday", K76). Not by how many words it has besides: another wording has as many. Where the
 * record or the line is of that itself ("the login test fails on Windows"), it says what that says. */
const RUN_WENT = /报[过了]?错|出[过了]?错|失败|卡[住死]|崩[溃了]|挂了|超时|\b(?:fail(?:s|ed|ing|ure)?|errors?|broken?|crash(?:es|ed|ing)?|hangs?|hung|stuck|timed?\s?out)\b/u;
/** Whether a sentence of the person's says what a line says, so that the line is theirs though it is close to a record they
 * turned down. It has most of that record, or every word of the line; a remark with its subject in it has not. Or it settles on
 * something: what a person settles on in passing names hardly more than the choice ("use pnpm now"), so it need only name what
 * sets the line apart from the record, or nothing but what the line says, and part of that is the record's. A message that is
 * learned from by itself must not name another value: what it says is a record by then. */
const tells = (spoken: Spoken, line: Read, record: Read): boolean => {
	if (!spoken.settles && RUN_WENT.test(spoken.sentence.text) && ![line, record].some(({ text }) => RUN_WENT.test(text))) return false;
	if (saidLine(spoken, line)) return true;
	const other = spoken.kept && another(spoken.sentence, line, record);
	if (!other && shareOf(spoken.sentence, record) >= (record.words.size > FEW ? STILL_SAYS : 1)) return true;
	if (!spoken.settles || elsewhere(spoken.sentence, line)) return false;
	if (!saysAll(line, record) && choice(spoken, record).some((w) => line.words.has(w))) return true;
	const words = [...spoken.sentence.words].filter((w) => !SETTLING.has(w));
	return !other && words.some((w) => !w.startsWith("concept:") && (record.words.has(w) || record.aliases?.has(w))) && words.filter((w) => line.words.has(w) || record.aliases?.has(w)).length / words.length >= STILL_SAYS;
};
/** Which of the things turned down or replaced the person has said again since, by what they typed. One with numbers they say
 * by a number, and one that something took the place of by saying it rather than that. `text`: what was written down of it. They
 * said the record when they said a line there that says all of it, which may name more ("npm for Atlas"). */
export function saidAgain(refused: readonly Refused[], said: readonly Typed[], text = ""): Refused[] {
	const sentences = sentencesOf(said), lines = sentences.length ? text.split("\n").map((line) => read(line)) : [];
	return refused.filter(({ was, at, now }) => {
		const record = readRecord(was), instead = now && readRecord(now);
		let whole: Read[] | undefined;
		return sentences.some((s) => s.at > at && (!record.numbers.length || record.numbers.some((n) => states(s.sentence, n)))
			&& (whole ??= [record, ...lines.filter((line) => saysAll(line, record) && !against(line, record) && (!RUN_WENT.test(line.text) || RUN_WENT.test(record.text)))]).some((line) => tells(s, line, record)) && !against(s.sentence, record)
			&& (!instead || saysRather(s.sentence, record, instead)));
	});
}
/** What of the things they had turned down is in a message of theirs only in what they pasted into it: a block, a quote, or a document nothing
 * marks as one, in which no sentence that says it settles on anything (K75). */
export function onlyPasted(refused: () => readonly Refused[], message: Typed): Refused[] {
	const unmarked = withoutPasted(message.text), marked = unmarked !== message.text, bare = withoutCode(unmarked);
	if (!marked && !ownWords(message.text).ends && bare.replace(/\s+/gu, "") === unmarked.replace(/\s+/gu, "")) return [];
	const theirs = [...spokenIn(message), ...bare.split("\n").flatMap((line) => line.split(SENTENCE)).filter((part) => !QUESTION.test(part) && (learningCue(part) || changes(part))).map((part): Spoken => ({ sentence: read(part), at: message.at, settles: true }))];
	const lines = message.text.split("\n").flatMap((line) => line.replace(/^[^\S\n]*>+/u, "").split(SENTENCE)).map((part) => read(part));
	// In another language than the record a sentence has no more of it than a name ("以后还是用 npm 吧"); the model reads the rest.
	const named = (s: Spoken, record: Read) => s.settles && CJK.test(s.sentence.text) !== CJK.test(record.text) && [...s.sentence.words].some((w) => /^[a-z][^:]+$/u.test(w) && record.words.has(w));
	// Beside a block or a quote they may have laid down nothing at all: then whatever a model takes from it, in whatever language, is not theirs.
	const nothing = marked && !theirs.some((s) => s.settles);
	return refused().filter(({ was }) => { const record = readRecord(was); return (nothing || lines.some((line) => says(line, record) >= STILL_SAYS && !against(line, record))) && !theirs.some((s) => (tells(s, record, record) || named(s, record)) && !against(s.sentence, record)); });
}
/** The words of a text by which the person settled on something else than what they turned down, or said there what a line close to
 * it says: a model that words that line anew shares as much with what is gone. */
export function settledOn(refused: readonly Refused[], said: readonly Typed[], text: string): string[] {
	const sentences = sentencesOf(said), lines = sentences.length ? text.split("\n").map((line) => read(line)) : [];
	return [...new Set(refused.flatMap(({ was, at }) => {
		const record = readRecord(was), close = lines.filter((line) => says(line, record) > 0);
		return sentences.filter((s) => s.at > at).flatMap((s) => {
			const own = close.filter((line) => saidLine(s, line)), near = s.settles ? lines.filter((line) => !elsewhere(s.sentence, line)) : own;
			return choice({ ...s, settles: s.settles || own.length > 0 }, record).filter((w) => near.some((line) => line.words.has(w)));
		});
	}))];
}
/** One turned down, read. `learned`: whether it was learned again since, which is the same for every line. */
interface Gone extends Omit<Refused, "was"> { record: Read; learned?: boolean }
/** What refers to words that stand beside it: by itself it may be taken for anything. */
const REFERS = /它|[那这]|同上|同样|也一样|一样|照旧|也是|同理|\b(?:ditto|so (?:is|are|do|does|should)|it|its|they|them|this|those|these|that one|the same|likewise|as well|too)\b/iu;
/** The word by which a sentence of the person's makes what follows hold for good, where it begins with it: "不用记住" or "现在用 npm，以后用 pnpm" do not. */
const OPENS = /^(?:请|please\s+)?(记住|牢记|以后(?!再)|今后|从现在起|remember|from now on|going forward)/iu;
/** The same over a list, with nothing in it that limits the list: "记住三条：", not "From now on, in Atlas only:". */
const OVER_LIST = /^(?:请|please\s+)?(?:(?:记住|牢记|以后|今后|从现在起|remember|from now on|going forward)[，,]?\s*)+(?:都|就)?(?:按照?|照|遵守)?(?:这|以下|下面|下列)?(?:[一二两三四五六七八九十几\d]+[条点件个])?(?:规则|规矩|要求|约定)?(?:来|做|办)?(?:(?:follow\s+|keep\s+to\s+)?(?:these|this|the following)(?:\s+(?:\d+|two|three|four|five))?(?:\s+(?:rules?|things?|points?))?)?\s*[:：]$/iu;
const ITEM = /^\s*(?:[-*•]\s+|\d+[.)、．]\s*)/u, TITLE = /^\s*#|[:：]\s*$/u;
/** Says nothing, and limits nothing. */
const CIVIL = /^(?:好的?|嗯+|行|对了|另外|还有|记一下|记下|谢谢|多谢|辛苦了?|你好|ok(?:ay)?|thanks|thank you|also|hi|hello)[。.!！~]*$/iu;
/** What says that something holds now, or for once. */
const AT_ONCE = /现在|目前|今[天晚]|(?<![优首])先|\b(?:now(?!\son)|today|tonight|first|then)\b/iu;
/** What says when, where or for what the words behind it hold: where they go and another thing stays, it would be lost. Most of it is no word to `features`.
 * A clause that begins with it, or names a place, may say it of the next one too, whatever the record of it has; the rest belongs to what has it. */
const OVER_NEXT = /^(?:在|当|对|给|为|只|仅)|[里内]|^(?:and\s+)?(?:at|in|on|for|during|within|under|after|before|with)\b/iu;
const LIMITS = /时候?|期间|之[前后]|以前|直到|为止|[这本][周月天几两次回]|今[天晚]|明天|现在|目前|[暂临]时|(?<![优首])先|如果|要是|的话|\b(?:when(?:ever)?|while|if|until|till|only|unless|except|this|these|today|tonight|now(?!\son)|once)\b/giu;
const limited = (text: string, of: Read): boolean => OVER_NEXT.test(text) || [...text.matchAll(LIMITS)].some(([limit]) => !new RegExp(`(?<![a-z])${limit}(?![a-z])`, "iu").test(of.text));
/** Words that only say how strictly something holds. */
const STRICT = new Set(["一律", "统一", "都要", "每次", "必须", "总是", "习惯", "优先", "只用", "always", "never", "every", "all", "must", "please", "make", "sure", "keep"]);
/** What a clause has besides what these records say, and those in other forms: words, and in Chinese, where a name is cut in two, pairs of characters. */
function besides(line: Read, records: readonly Read[]): { words: string[]; pairs: string[] } {
	const all: Read = { ...line, words: new Set(records.flatMap((o) => [...o.words, ...(o.aliases ?? [])])) };
	const bare = [...STRICT].reduce((text, word) => CJK.test(word) ? text.replaceAll(word, " ") : text, line.text);
	return { words: [...line.words].filter((word) => !STRICT.has(word) && !hasForm(all, word)), pairs: [...bare.matchAll(/(?=(\p{Script=Han}{2}))/gu)].map((m) => m[1]!).filter((two) => !records.some((o) => o.text.includes(two))) };
}
/** Whether a word is another form of one of these, as "write" is of "written". */
const formOf = (word: string, words: readonly string[]): boolean => word.length > 3 && words.some((w) => w.length > 3 && w.slice(0, 3) === word.slice(0, 3));
/** Of a message of the person's that holds something they turned down since, what it says of one other thing (K12): the clauses that say that
 * record, each with the word by which its sentence or list holds for good. What they turned down goes to no model, in whatever words, and
 * nothing that limits the other thing may be lost. So such a clause has at most one word that the record has not, and none in the place of one the record has ("with npm" for "with yarn"), or that another thing on record
 * it says the whole of (`known`) has not, and every other clause of the message says nothing but what was turned down (`gone`) or the whole of
 * such another thing. Else nothing is taken. */
export function saidOnlyOf(text: string, record: DurableMemory, gone: readonly DurableMemory[], known: readonly DurableMemory[]): string | undefined {
	const bare = withoutPasted(text), wanted = readRecord(record), off = gone.map(readRecord), others = known.map(readRecord), kept: string[] = [];
	let over = "";
	for (const line of bare.split("\n").filter((part) => part.trim())) {
		if (OVER_LIST.test(line.trim())) { over = COVERS.exec(line)![0]; continue; }
		if (TITLE.test(line)) return undefined;
		if (!ITEM.test(line)) over = "";
		for (const sentence of line.replace(ITEM, "").split(SENTENCE).map((part) => part.trim()).filter(Boolean)) {
			let word: string | undefined, front = false;
			for (const clause of sentence.split(/[，,、]/u).map((part) => part.trim())) {
				if (CIVIL.test(clause)) continue;
				word ??= OPENS.exec(clause)?.[1] ?? over;
				const rest = clause.replace(OPENS, "").trim(), said = read(rest);
				if (!speaks(rest)) continue;
				// A question, what holds for once and what others say: the clause alone would not show that.
				if (!statedIn(sentence).length) return undefined;
				const not = off.find((o) => says(said, o) > 0 && !besides(said, [o]).words.length);
				if (not) { front ||= limited(rest, not); continue; }
				const whole = others.filter((o) => saysAll(said, o)), more = besides(said, [wanted, ...whole]);
				// The word it has more may be theirs: in another language nothing tells.
				const absent = [...wanted.words].filter((w) => !hasForm(said, w)), theirs = (o: Read) => more.words.some((w) => hasForm(o, w) || o.aliases?.has(w) || CJK.test(o.text) !== CJK.test(said.text)) || more.pairs.some((two) => o.text.includes(two));
				if (says(said, wanted) > 0 && !against(said, wanted) && more.words.length <= 1 && (!absent.length || more.words.every((w) => formOf(w, absent))) && !off.some(theirs) && !REFERS.test(clause)) {
					if (front) return undefined;
					kept.push(word && !COVERS.test(clause) && !AT_ONCE.test(clause) ? `${word} … ${clause}` : clause);
				} else if (!whole.length || besides(said, whole).words.length) return undefined;
				else front ||= limited(rest, whole[0]!);
			}
		}
	}
	const left = kept.join(" … ");
	return left && (learningCue(left.replace(/^and\s+/iu, "")) || !learningCue(bare)) ? left : undefined;
}
/** Takes out of a text what says again what was turned down. A line of several sentences loses only those; headings
 * and code stay. `since` is asked for only when something would go. */
export function withoutRefused(refused: readonly Refused[], since: () => Since): (text: string) => string {
	let off: Gone[] | undefined, on: { records: Read[]; inUse: Read[]; said: Spoken[]; learned: { record: Read; at: number }[] } | undefined;
	const stands = () => {
		if (on) return on;
		const { records, inUse, said, learned } = since(), known = new Map<DurableMemory, Read>();
		const reading = (m: DurableMemory): Read => known.get(m) ?? known.set(m, readRecord(m)).get(m)!;
		return on = { records: records.map(reading), inUse: inUse.map(reading), said: sentencesOf(said), learned: learned.map(({ was, at }) => ({ record: reading(was), at })) };
	};
	const again = (line: Read): boolean => (off ??= refused.map(({ was, ...act }): Gone => ({ record: readRecord(was), ...act }))).some((gone) => {
		const { record, at, itself, settled } = gone;
		const how = itself ? saysItself(line, record) : says(line, record);
		if (!how) return false;
		const own = itself ? how : saysOf(line, record), numbers = record.numbers.filter((n) => states(line, n)), holds = (o: Read) => numbers.every((n) => states(o, n));
		if (settled && !numbers.length && !saysAll(line, record) && [...line.words].some((w) => !record.words.has(w) && settled(w))) return false;
		// It stays when what stands since is at least as close to it, a corrected record without aliases by the words alone;
		// or when the person has said it themselves since. Never by saying no to it.
		const close = (o: Read) => (holds(o) ? says(line, o) : 0), other = (o: Read) => !against(o, line) && !saysRather(line, record, o);
		const near = (o: Read) => Math.max(SAYS_AGAIN, o.aliases ? how : own);
		return !stands().records.some((o) => close(o) >= near(o) && other(o))
			// What was in use all along says it was about something else only when it is closer.
			&& !(itself && stands().inUse.some((o) => close(o) > near(o) && other(o)))
			// Learned again since, they had said it again.
			&& !(gone.learned ??= stands().learned.some((o) => o.at > at && isThat(o.record, record)))
			&& !stands().said.some((s) => s.at > at && holds(s.sentence) && tells(s, line, record) && !against(s.sentence, line));
	});
	return (text) => {
		let under: boolean | undefined, code = false, gone: number | undefined;
		return text.split("\n").flatMap((line) => {
			const indent = line.search(/\S/u), fence = FENCE.test(line);
			if (fence) code = !code;
			if (indent < 0) return [line];
			// What is indented under a line that went goes with it: left there, it would read as said of the line before.
			if (gone !== undefined && (indent > gone || code !== fence)) return [];
			gone = undefined;
			if (fence || code) return [line];
			if (HEADING.test(line)) { under = stillOpen(line.replace(HEADING, "").trim()); return [line]; }
			const [lead, box] = LEAD.exec(line)!, body = line.slice(lead.length);
			const open = box === undefined ? stillOpen(statusTag(body)) ?? under : box === " ";
			const parts = body.split(SENTENCE), kept = parts.filter((part) => !again(read(part, open)));
			return kept.length === parts.length ? [line] : kept.some(speaks) ? [`${lead}${kept.join("")}`.trimEnd()] : (gone = indent, []);
		}).join("\n");
	};
}
const speaks = (text: string): boolean => /[\p{L}\p{N}]{2}/u.test(text);
/** Whether a summary says nothing any more: headings, and what is written under one there is nothing for. */
export const saysNothing = (text: string): boolean =>
	text.split("\n").every((line) => HEADING.test(line) || !speaks(line) || isPlaceholder(line.replace(LEAD, "")));
