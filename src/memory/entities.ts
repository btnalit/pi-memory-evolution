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
 * Keys are identities, not vocabulary: two records that share one are about the same thing. That is
 * all a link means. It carries no relation type and no direction; supersession already has one
 * (`supersededBy`) and is not duplicated here.
 */
export type EntityKey = string;

// Capitalized only because a sentence starts with them, or so common they name nothing.
const FILLER = new Set(`always never when then after before because note only each every all both some most first last also since until while once
if else but so yes ok okay see use using must should would could will shall may might keep prefer avoid make run add set get new old
this that these those there here what which who whom whose how why where today tomorrow yesterday`.split(/\s+/u));
const LATIN = /[A-Za-z][A-Za-z0-9]*(?:[.+_-][A-Za-z0-9]+)*/gu;

/** The search features a key accounts for, so a linked record is not credited with the name itself. */
export function keyFeatures(key: EntityKey): ReadonlySet<string> {
	if (key.startsWith("literal:")) return new Set([key]);
	return features(key, false, true);
}

/** Whether `text` (NFKC, lower-cased) states the key. A name is matched as written, not through its
 * search features: `release-please` would otherwise be the concept `release` and match any release
 * note, and `WireGuard` would be the two words `wire` and `guard`. Latin keys must stand as a word
 * (`art` is not in `start`); Chinese has no spaces to require. */
function states(text: string, key: EntityKey): boolean {
	if (!/^[\x00-\x7f]+$/u.test(key)) return text.includes(key);
	return new RegExp(`(?<![a-z0-9])${key.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}(?![a-z0-9])`, "u").test(text);
}

/** A key names a thing only if something other than a curated concept or a stop word is left of it. */
function naming(key: string): boolean {
	return [...keyFeatures(key)].some((feature) => !feature.startsWith("concept:"));
}

export function entityKeys(memory: { content: string; searchTerms?: readonly string[] }): Set<EntityKey> {
	const keys = new Set<EntityKey>();
	for (const feature of features(memory.content)) if (feature.startsWith("literal:")) keys.add(feature);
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

/** key -> ids, with hub keys already removed. Rebuilt per call: sub-millisecond at 1,000 records. */
export function entityIndex(records: Iterable<{ id: string; keys: ReadonlySet<EntityKey> }>, size: number): Map<EntityKey, string[]> {
	const index = new Map<EntityKey, string[]>();
	for (const { id, keys } of records) for (const key of keys) {
		const ids = index.get(key);
		if (ids) ids.push(id); else index.set(key, [id]);
	}
	const limit = hubLimit(size);
	for (const [key, ids] of index) if (ids.length > limit) index.delete(key);
	return index;
}

/** Records that share a non-hub key the source text names. Used to widen the learning model's
 * replacement candidates: a correction that rewords a fact ("WireGuard 换到 51821 了") shares the
 * name and little else with the record it corrects, so containment alone never showed it. */
export function namedBy(source: string, records: readonly { id: string; content: string; searchTerms?: readonly string[] }[]): Set<string> {
	const literals = features(source);
	const text = source.normalize("NFKC").toLowerCase();
	const index = entityIndex(records.map((m) => ({ id: m.id, keys: entityKeys(m) })), records.length);
	const named = new Set<string>();
	for (const [key, ids] of index) {
		if (key.startsWith("literal:") ? literals.has(key) : states(text, key)) for (const id of ids) named.add(id);
	}
	return named;
}
