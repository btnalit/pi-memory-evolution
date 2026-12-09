import { features, LITERALS } from "./search.ts";
import { ENTITY_HUB_MIN, ENTITY_HUB_SHARE } from "./limits.ts";

/**
 * Implicit entity keys: the names a record already carries, read from its text at recall time.
 * No model call, no stored field, no migration - an old record has keys the moment it is read.
 *
 * A key is one of:
 * - an exact literal (path, filename, kebab-case identifier), as `features()` already extracts it;
 * - a Latin name with an internal capital, digit or joiner (`WireGuard`, `OpenWrt`, `v0.9`, `Opsevo-X`),
 *   an all-caps acronym, or a capitalized word that is not sentence filler (`Hermes`, `Victor`);
 * - one of the record's own `searchTerms` that also appears verbatim in its content. This is how a
 *   Chinese name (`三奶`) becomes a key: the model wrote it as an alias and the claim states it.
 *
 * A key is a candidate name, not proof of one. In a real store of progress notes, `Inspected`,
 * `Added` and `HEAD` start or fill dozens of records, and a shared key alone joined hundreds of
 * unrelated ones. So a key never decides anything by itself: recall follows one only to a record
 * that completes the question (retriever.ts). A link has no relation type and no direction;
 * supersession already has one (`supersededBy`) and is not duplicated here.
 */
export type EntityKey = string;

// Capitalized only because a sentence starts with them, or so common they name nothing.
const FILLER = new Set(`always never when then after before because note only each every all both some most first last also since until while once
if else but so yes ok okay see use using must should would could will shall may might keep prefer avoid make run add set get new old
this that these those there here what which who whom whose how why where today tomorrow yesterday`.split(/\s+/u));
const LATIN = /[A-Za-z][A-Za-z0-9]*(?:[.+_-][A-Za-z0-9]+)*/gu;

/** Whether `text` (NFKC, lower-cased) states the key. A name is matched as written, not through its
 * search features: `release-please` would otherwise be the concept `release` and match any release
 * note, and `WireGuard` would be the two words `wire` and `guard`. Latin keys must stand as a word
 * (`art` is not in `start`); Chinese has no spaces to require. */
function states(text: string, key: EntityKey): boolean {
	if (!/^[\x00-\x7f]+$/u.test(key)) return text.includes(key);
	return new RegExp(`(?<![a-z0-9])${key.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?![a-z0-9])`, "u").test(text);
}

// The same words recur across records; segmenting each once keeps a cold recall cache cheap.
const NAMING = new Map<string, boolean>();
/** A key names a thing only if something other than a curated concept or a stop word is left of it. */
function naming(key: string): boolean {
	let named = NAMING.get(key);
	if (named === undefined) {
		named = [...features(key, false, true)].some((feature) => !feature.startsWith("concept:"));
		if (NAMING.size >= 50_000) NAMING.clear();
		NAMING.set(key, named);
	}
	return named;
}

/** `segmented` is the record's own feature set when the caller already has it, so its literals are
 * not segmented a second time. */
export function entityKeys(memory: { content: string; searchTerms?: readonly string[] }, segmented: ReadonlySet<string> = features(memory.content)): Set<EntityKey> {
	const keys = new Set<EntityKey>();
	for (const feature of segmented) if (feature.startsWith("literal:")) keys.add(feature);
	// Literals were taken whole above; their parts are not names of their own.
	const prose = memory.content.normalize("NFKC").replace(LITERALS, " ");
	for (const match of prose.matchAll(LATIN)) {
		const word = match[0];
		const shaped = /[A-Z]/u.test(word.slice(1)) || /\d/u.test(word) || /[.+_-]/u.test(word);
		const capital = /^[A-Z]/u.test(word) && word.length >= 3 && !FILLER.has(word.toLowerCase());
		if (!shaped && !capital) continue;
		const key = word.toLowerCase();
		// A shaped word is an identity by its shape (`release-please`, `RELEASE_TOKEN`) even when its parts
		// are everyday words; a merely capitalized one must still name something.
		if (shaped || naming(key)) keys.add(key);
	}
	const text = memory.content.normalize("NFKC").toLowerCase();
	for (const term of memory.searchTerms ?? []) {
		const key = term.normalize("NFKC").toLowerCase().trim();
		if (key.length >= 2 && states(text, key) && naming(key)) keys.add(key);
	}
	return keys;
}

/** A key on more records than this links nothing (limits.ts). */
export function hubLimit(records: number): number {
	return Math.max(ENTITY_HUB_MIN, Math.floor(ENTITY_HUB_SHARE * records));
}
