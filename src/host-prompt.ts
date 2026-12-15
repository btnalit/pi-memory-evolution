import { isPathScope } from "./memory/origin.ts";
/** What a host does to each user message before memory reads it (docs/embedding.md). A host such as
 * one that prefixes every message with `<!--host:turn_id=…-->` routing metadata would otherwise feed
 * that marker into the recall query, the learning cues and the stored sources. */
export type NormalizePrompt = (text: string) => string;

/** One or more HTML comments at the very start of a message: routing metadata a host adds, never
 * something the user typed to Pi. Only the leading ones are removed; a comment later in the text stays. */
const LEADING_COMMENTS = /^\s*(?:<!--[\s\S]*?-->\s*)+/u;

/** The default for an embedded extension: drop leading HTML comments. */
export const stripLeadingComments: NormalizePrompt = (text) => text.replace(LEADING_COMMENTS, '');

const identity: NormalizePrompt = (text) => text;

/** The normalizer the extension applies. Standalone (no host settings): the text unchanged, exactly as
 * before. Embedded: the host's function, else `stripLeadingComments`. A host function that throws or
 * returns something other than a string falls back to `stripLeadingComments`, so a host bug can never
 * put the raw marker back into memory; `onFailure` is told once. */
export function promptNormalizer(hosted: boolean, custom?: NormalizePrompt, onFailure?: () => void): NormalizePrompt {
	if (custom !== undefined && typeof custom !== 'function') throw new Error('Invalid host normalizePrompt: expected a function');
	if (!hosted && !custom) return identity;
	if (!custom) return stripLeadingComments;
	let warned = false;
	return (text) => {
		try {
			const result = custom(text);
			if (typeof result === 'string') return result;
		} catch { /* fall through */ }
		if (!warned) { warned = true; try { onFailure?.(); } catch { /* a notice is best effort */ } }
		return stripLeadingComments(text);
	};
}

/** The longest host scope accepted; a member or tenant id, not a document. */
export const MAX_HOST_SCOPE_CHARS = 256;

/** A host-set capture origin (`HostOptions.scope`), checked at load like the host policy. */
export function checkHostScope(value: unknown): string {
	if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.length > MAX_HOST_SCOPE_CHARS || /\p{Cs}/u.test(value) || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value))
		throw new Error(`Invalid host scope: expected a non-empty string of at most ${MAX_HOST_SCOPE_CHARS} characters without leading or trailing spaces, control, format or line-separator characters or unpaired surrogates`);
	if (value === 'legacy') throw new Error('Invalid host scope: "legacy" is reserved for imported ledgers');
	// A path would be read as a working directory: its words would feed recall and it would be shown to models.
	if (isPathScope(value)) throw new Error('Invalid host scope: it must be an opaque label such as an account id, not a path');
	return value;
}
