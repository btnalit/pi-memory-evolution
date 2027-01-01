import { isPlaceholder } from "./extractor.ts";
import { CJK, halvesOf, opposes } from "./halves.ts";
import { changeOfMind, learningCue, QUESTION, withoutPasted } from "./learning.ts";
import type { DurableMemory } from "./memory-store.ts";
import { containment, features, namedBy } from "./search.ts";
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
const wordsOf = (text: string): Set<string> => {
	const words = new Set([...features(text)].map((word) => word.replace(/['’]s$/u, "")));
	for (const who of WHO) words.delete(who);
	return words;
};

/** `own`: the numbers that say it alone (OWN_NUMBER). `files`: the paths it names. */
interface Read { text: string; words: Set<string>; numbers: string[]; own: string[]; files: string[]; open?: boolean; terms?: readonly string[]; aliases?: Set<string> }
const read = (content: string, open?: boolean): Read => {
	const named = [...criticalTokens(content)], tokens = named.filter((t) => /\p{N}/u.test(t)), numbers = tokens.filter((t) => !DATE.test(t)), words = wordsOf(content);
	// Nor do two things have a date in common because both happened that day: "2026-05-04" would be three words.
	for (const date of tokens) if (DATE.test(date)) for (const piece of date.split("-")) words.delete(piece);
	return { text: numerals(content.toLowerCase()), words, numbers, own: numbers.filter((n) => OWN_NUMBER.test(n)), files: named.filter((t) => t.includes("/")), open };
};
const readRecord = (m: Pick<DurableMemory, "content" | "searchTerms">): Read =>
	({ ...read(untagged(m.content), stillOpen(statusTag(m.content))), ...(m.searchTerms?.length ? { terms: m.searchTerms, aliases: wordsOf(m.searchTerms.join(" ")) } : {}) });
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

/** The records that say what a line of the profile says, by the same measure, wherever they were filed: once the person
 * turned that line down, one of them from before does not bring it back (F43). */
export function sayingIt(records: readonly DurableMemory[]): (line: string) => DurableMemory[] {
	const all = records.map((m) => ({ m, says: readRecord(m) }));
	return (line) => { const gone = read(untagged(line), stillOpen(statusTag(line))); return all.filter(({ says }) => saysOf(says, gone) >= STILL_SAYS).map(({ m }) => m); };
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
/** Of a long message, its start and its end are read: between them stands a log or a file more often than what the person says. */
const MAX_SIDE = 1_000;
const ownWords = (text: string): string => { const own = withoutPasted(text); return own.length > 2 * MAX_SIDE ? `${own.slice(0, MAX_SIDE)}\n${own.slice(-MAX_SIDE)}` : own; };
/** Whether it changes something. Not by a hint: what tells how the work goes ("npm reports an error now") is no word on what they
 * turned down, and here no model judges it. */
const changes = (part: string): boolean => !["hint", undefined].includes(changeOfMind(part));
/** The clauses that change something, each by itself: what follows one may be an errand ("改回 npm，然后跑一下测试"), which says nothing
 * of what was settled on. */
const settledIn = (part: string): string[] => changes(part) ? part.split(/[，,]/u).filter((clause) => clause !== part && changes(clause)) : [];
/** The messages of a conversation are looked at several times while its summary comes in, and there may be hundreds. */
const heard = new WeakMap<Typed, Spoken[]>();
const sentencesOf = (said: readonly Typed[]): Spoken[] => said.flatMap((message) => heard.get(message) ?? heard.set(message, ownWords(message.text).split("\n").flatMap((line) => line.split(SENTENCE))
	.filter((part) => !QUESTION.test(part)).flatMap((part) => [part, ...settledIn(part)]).map((part) => ({ sentence: read(part), at: message.at, kept: message.kept, settles: learningCue(part) || changes(part) }))).get(message)!);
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
/** Whether a sentence may name another value of the thing a line has from a record: it lacks a word both of them have, and has one
 * neither has ("the rack is called narwhal" does not say that it is called walrus). */
const another = (sentence: Read, line: Read, record: Read): boolean => [...record.words].some((w) => !w.startsWith("concept:") && line.words.has(w) && !hasForm(sentence, w))
	&& [...sentence.words].some((w) => !SETTLING.has(w) && !w.startsWith("concept:") && !hasForm(record, w) && !hasForm(line, w));
/** Whether a sentence of the person's says what a line says, so that the line is theirs though it is close to a record they
 * turned down. It has most of that record, or every word of the line; a remark with its subject in it has not. Or it settles on
 * something: what a person settles on in passing names hardly more than the choice ("use pnpm now"), so it need only name what
 * sets the line apart from the record, or nothing but what the line says, and part of that is the record's. A message that is
 * learned from by itself must not name another value: what it says is a record by then. */
const tells = (spoken: Spoken, line: Read, record: Read): boolean => {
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
		const record = readRecord(was), instead = now && readRecord(now), whole = [record, ...lines.filter((line) => saysAll(line, record) && !against(line, record))];
		return sentences.some((s) => s.at > at && whole.some((line) => tells(s, line, record)) && !against(s.sentence, record)
			&& (!instead || saysRather(s.sentence, record, instead))
			&& (!record.numbers.length || record.numbers.some((n) => states(s.sentence, n))));
	});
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
