// What the model layer makes of a person's sessions (the spec's fidelity settings): which mentions the
// summary keeps, which records the habit call cites and under which pattern, which ones it marks as
// said by the assistant, which non-habits it takes for habits, what it merges wrongly, and which
// replacement it notices. Every decision is drawn once, from the person's seed, so the reference
// rules and the real code see exactly the same evidence.
import { BANDS, HABIT_KINDS, rng, shuffle, type Item, type Person } from "./population.ts";

export interface Fidelity {
	/** A mention makes it into the session's summary. */
	capture: number;
	/** The habit call cites a record of a pattern it reports. */
	cite: number;
	/** In a session within 7 days after a habit came up, the summary restates it as the assistant's. */
	echo: number;
	/** Share of those echoes the model does not mark as the assistant's: they count as evidence. */
	echoLeak: number;
	/** A habit the model keeps as two patterns, its records split between them. */
	split: number;
	/** A recurring non-habit the model takes for a habit. */
	misjudge: number;
	/** Wrong merges per person: three one-off choices reported as one pattern. */
	wrongMerges: number;
	/** A burst of mentions reported as a pattern. */
	burst: number;
	/** The model says the new routine of a tool switch replaces the old one. */
	replace: number;
}
export const FIDELITY: Fidelity = { capture: 0.93, cite: 0.97, echo: 0.1, echoLeak: 0.4, split: 0.05, misjudge: 0.1, wrongMerges: 0.3, burst: 0.5, replace: 0.9 };
export const HELDOUT_FIDELITY: Fidelity = { ...FIDELITY, misjudge: 0.15, wrongMerges: 0.5, replace: 0.6 };

/** One line of a session's summary, as captured: its text and what the model makes of it. */
export interface Bullet {
	text: string;
	item: string;
	/** The pattern the habit call cites it under; none when not cited. */
	pattern?: string;
	/** Marked as said by the assistant: cited, but not counted. */
	assistant: boolean;
	echo: boolean;
}
export interface Seen { id: string; day: number; scope: string; bullets: Bullet[] }
export interface Observed {
	person: Person;
	sessions: Seen[];
	/** Each pattern's statement; the habit record carries it. */
	statements: Map<string, string>;
	/** The item a pattern stands for (a wrong merge: "merge"). */
	itemOf: Map<string, string>;
	/** A newer pattern and the older one it replaces, when the model notices. */
	replaces: Map<string, string>;
}

const FIRST = ["lint", "format", "test", "deploy", "review", "commit", "branch", "release", "docs", "bench", "build", "cache", "logging", "trace", "backup", "schema"];
const SECOND = ["before", "after", "during", "around"];
/** A person's index as letters: digits would be numbers to the store's word features. */
const letters = (n: number) => { let out = ""; do { out += String.fromCharCode(97 + (n % 26)); n = Math.floor(n / 26); } while (n); return `p${out}x`; };
/**
 * A statement for an item: words only, one pair per item, and the same number of words for every item,
 * so dreaming's hygiene never takes one item's record for a restatement of another's (a record whose
 * words another record says all of is retired into it). The session id the summary adds keeps two
 * sessions' records of one item apart, as rewording keeps them apart in real summaries.
 */
const statementOf = (person: Person, item: Item) => {
	const n = Number(item.id.replace(/\D/gu, ""));
	return `${item.kind === "fact" ? "Background" : "Routine"} ${FIRST[n % FIRST.length]} ${SECOND[Math.floor(n / FIRST.length) % SECOND.length]} work for ${person.band} user ${letters(Number(person.id.split("-").at(-1)))}`;
};

export function observe(person: Person, fidelity: Fidelity, seed: number): Observed {
	const r = rng((seed * 2_654_435_761 + Number(person.id.split("-").at(-1)) * 40_503 + BANDS.indexOf(person.band) * 9973) >>> 0);
	const byId = new Map(person.items.map((i) => [i.id, i]));
	const statements = new Map<string, string>(), itemOf = new Map<string, string>(), replaces = new Map<string, string>();
	// Which items the model reports as patterns, and under which pattern each record goes.
	const reported = new Map<string, string[]>();
	for (const item of person.items) {
		// Background facts are filed as facts, which the habit call never reads (only preferences and
		// decisions are habit material), so none is reported here.
		const reports = HABIT_KINDS.has(item.kind) ? true
			: item.kind === "nonhabit" ? r() < fidelity.misjudge
			: item.kind === "burst" ? r() < fidelity.burst : false;
		if (!reports) continue;
		const keys = HABIT_KINDS.has(item.kind) && r() < fidelity.split ? [item.id, `${item.id}b`] : [item.id];
		reported.set(item.id, keys);
		for (const key of keys) { statements.set(key, `${statementOf(person, item)}${key.endsWith("b") ? " (variant)" : ""}`); itemOf.set(key, item.id); }
	}
	const [old, next] = person.drift;
	if (r() < fidelity.replace) replaces.set(next, old);
	// Wrong merges: one-off choices that the model reports as one pattern.
	const oneoffs = person.items.filter((i) => i.kind === "oneoff");
	const merged = new Map<string, string>();
	let merges = 0;
	for (let left = fidelity.wrongMerges; left > 0; left--) if (r() < Math.min(1, left)) merges++;
	for (let m = 0; m < merges; m++) {
		const key = `merge${m}`;
		statements.set(key, `Routine merged ${FIRST[m % FIRST.length]} choices for ${person.band} user ${letters(Number(person.id.split("-").at(-1)))}`);
		itemOf.set(key, "merge");
		for (const o of shuffle(r, oneoffs.filter((o) => !merged.has(o.id))).slice(0, 3)) merged.set(o.id, key);
	}

	const sessions: Seen[] = [];
	const lastSaid = new Map<string, number>();
	let count = 0;
	for (const s of person.sessions) {
		const bullets: Bullet[] = [];
		const line = (item: Item, echo: boolean): Bullet => {
			const keys = reported.get(item.id);
			const key = keys ? keys[count++ % keys.length] : merged.get(item.id);
			const cited = key !== undefined && r() < fidelity.cite;
			const assistant = echo && r() >= fidelity.echoLeak;
			return { text: `${statementOf(person, item)}${echo ? ", as the assistant said" : ""} (${s.id})`, item: item.id, ...(cited ? { pattern: key } : {}), assistant, echo };
		};
		for (const id of s.items) {
			const item = byId.get(id)!;
			if (r() < fidelity.capture) bullets.push(line(item, false));
			lastSaid.set(id, s.day);
		}
		// Echoes: a habit said in the last 7 days, restated in this summary.
		for (const [id, day] of lastSaid) {
			const item = byId.get(id)!;
			if (!HABIT_KINDS.has(item.kind) || s.items.includes(id) || s.day - day > 7 || (item.scope && s.scope !== item.scope)) continue;
			if (r() < fidelity.echo) bullets.push(line(item, true));
		}
		sessions.push({ id: s.id, day: s.day, scope: s.scope, bullets });
	}
	return { person, sessions, statements, itemOf, replaces };
}


/** Acceptance line 2's echo through the resident block (spec section 7, the probe's stress test): in a
 * session whose block shows a line the person does not bring up, the assistant follows it and the summary
 * restates it as the person's, with chance `e`; the dream's model marks that as the assistant's with
 * chance `g` (speaker discrimination), else it counts as the person saying it. `keep` (F17, reference rules
 * only, default 1): a session where a line was in the block counts for it from the person's own words only
 * with chance `keep`, the price of a check that asks such evidence for the person's verbatim words. */
export interface BlockEcho { e: number; g: number; keep?: number }
/** FNV-1a: a draw that depends only on what it is about, not on the order things happen in. */
export const hash = (text: string) => { let h = 2_166_136_261; for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 16_777_619); } return h >>> 0; };
/**
 * The echoes of one session, given the patterns in its block when it started: one per line the person did
 * not bring up (a habit kept as two patterns is one line, as the block shows it once in effect), each
 * drawn from the seed, the session and the line alone. So the reference rules and the real code, and the
 * probe on and off, draw the same echo for the same session and line, and differ only in what was shown.
 */
export function blockEchoes(o: Observed, seed: number, session: Seen, block: Iterable<string>, fidelity: Fidelity, echo: BlockEcho): Bullet[] {
	if (!echo.e) return [];
	const said = new Set(o.person.sessions.find((s) => s.id === session.id)?.items ?? []);
	for (const b of session.bullets) said.add(b.item);
	const lines = new Map<string, string>();
	for (const key of [...block].sort()) {
		const item = o.itemOf.get(key);
		if (!item) continue;
		const line = item === "merge" ? key : item;
		if (!lines.has(line)) lines.set(line, key);
	}
	const out: Bullet[] = [];
	for (const [line, key] of lines) {
		if (said.has(line)) continue;
		const r = rng(hash(`${seed}|${o.person.id}|${session.id}|${line}`));
		if (r() >= echo.e) continue;
		const cited = r() < fidelity.cite, assistant = r() < echo.g;
		const item = o.person.items.find((i) => i.id === line);
		const base = item ? statementOf(o.person, item) : o.statements.get(key)!;
		out.push({ text: `${base} as the assistant applied it (${session.id})`, item: line, ...(cited ? { pattern: key } : {}), assistant, echo: true });
	}
	return out;
}
