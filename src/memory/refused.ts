import { isPlaceholder } from "./extractor.ts";
import { opposes } from "./halves.ts";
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
 */

/** Something the person turned down, as it was, and when. */
export interface Refused { was: DurableMemory; at: number }
/** What the person has put in use or said since: records that stand by an act or a statement of theirs, and the
 * messages themselves with their time, learned from or not. */
export interface Since { records: readonly DurableMemory[]; said: readonly { text: string; at: number }[] }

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
const wordsOf = (text: string): Set<string> => { const words = features(text); for (const who of WHO) words.delete(who); return words; };

/** `own`: the numbers that say it alone (OWN_NUMBER). */
interface Read { text: string; words: Set<string>; numbers: string[]; own: string[]; open?: boolean; terms?: readonly string[]; aliases?: Set<string> }
const read = (content: string, open?: boolean): Read => {
	const tokens = [...criticalTokens(content)].filter((t) => /\p{N}/u.test(t)), numbers = tokens.filter((t) => !DATE.test(t)), words = wordsOf(content);
	// Nor do two things have a date in common because both happened that day: "2026-05-04" would be three words.
	for (const date of tokens) if (DATE.test(date)) for (const piece of date.split("-")) words.delete(piece);
	return { text: numerals(content.toLowerCase()), words, numbers, own: numbers.filter((n) => OWN_NUMBER.test(n)), open };
};
const readRecord = (m: DurableMemory): Read =>
	({ ...read(untagged(m.content), stillOpen(statusTag(m.content))), ...(m.searchTerms?.length ? { terms: m.searchTerms, aliases: wordsOf(m.searchTerms.join(" ")) } : {}) });

const states = (line: Read, number: string): boolean => line.numbers.length > 0 && line.text.includes(number) && statesToken(line.text, number);
/** Another value of the same thing (both name numbers and share none), or the news that work once open is done. */
const differs = (line: Read, o: Read): boolean => (line.open !== undefined && o.open !== undefined && line.open !== o.open)
	|| (line.numbers.length > 0 && o.numbers.length > 0 && !o.numbers.some((n) => states(line, n)));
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

/** How much of its words a record must share to be shown to the person beside what they just took away. Above
 * SAYS_AGAIN, and by its own words only, not by its aliases: a list is read, and a neighbour on it costs attention. */
export const STILL_SAYS = 0.6;
/** The records in use about what the person forgot or corrected, of the same origin, closest first. Nothing is
 * done to them: which of them go is the person's call, and one may be a neighbour, or say the opposite. `now`: the
 * corrected wording. Then only a record is meant that has more of the words the correction took out than of those it
 * put in, or says the opposite of it. */
export function stillSaid(was: readonly DurableMemory[], inUse: readonly DurableMemory[], now?: DurableMemory): DurableMemory[] {
	const gone = was.map((m) => ({ scope: m.scope, record: readRecord(m) })), corrected = now && readRecord(now);
	const less = (a: Set<string>, b: Set<string>) => new Set([...a].filter((word) => !b.has(word)));
	const outdated = (line: Read, o: Read) => !corrected || opposes(corrected.text, line.text)
		|| containment(line.words, less(o.words, corrected.words)) > containment(line.words, less(corrected.words, o.words));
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

/** Takes out of a text what says again what was turned down. A line of several sentences loses only those; headings
 * and code stay. `since` is asked for only when something would go. */
export function withoutRefused(refused: readonly Refused[], since: () => Since): (text: string) => string {
	let off: { record: Read; at: number }[] | undefined, on: { records: Read[]; said: { sentence: Read; at: number }[] } | undefined;
	const stands = () => {
		if (on) return on;
		const { records, said } = since();
		return on = { records: records.map(readRecord), said: said.flatMap(({ text, at }) => text.split("\n").flatMap((l) => l.split(SENTENCE)).map((s) => ({ sentence: read(s), at }))) };
	};
	const again = (line: Read): boolean => (off ??= refused.map(({ was, at }) => ({ record: readRecord(was), at }))).some(({ record, at }) => {
		const how = says(line, record);
		if (!how) return false;
		const own = saysOf(line, record), numbers = record.numbers.filter((n) => states(line, n)), holds = (o: Read) => numbers.every((n) => states(o, n));
		// It stays when what stands since is at least as close to it, a corrected record without aliases by the words alone;
		// or when the person has said as much of what they had turned down again themselves. Never by saying no to it.
		return !stands().records.some((o) => holds(o) && says(line, o) >= Math.max(SAYS_AGAIN, o.aliases ? how : own) && !opposes(o.text, line.text))
			&& !stands().said.some((s) => s.at > at && holds(s.sentence) && says(s.sentence, record) >= how && !opposes(s.sentence.text, line.text));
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
