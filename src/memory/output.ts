import { type Claim } from './extractor.ts';
import { MAX_ALIAS_ID_CHARS, MAX_ALIAS_RECORDS, MAX_CLAIMS, MAX_CLAIM_CHARS, MAX_OUTPUT_BYTES, MIN_CLAIM_CHARS } from './limits.ts';
import { MEMORY_KINDS } from './memory-store.ts';
import { EvolutionError } from './recovery.ts';
import { OUTPUT_PROTOCOL_VERSION, type Diagnostic, type DiagnosticReason } from './diagnostics.ts';
import { validSearchTerms } from './search.ts';
import { MAX_QUOTE_CHARS } from './quality.ts';

/** One bounded, unambiguous JSON value; no JSON repair or extraction from nested broken output. */
export function jsonValue(text: string, fail: (reason: DiagnosticReason) => never): unknown {
 const body = text.trim();
 if (!body) return fail('empty_text');
 try { return JSON.parse(body); } catch { /* Permit only a single complete envelope below. */ }
 // Starting a JSON document and then truncating/corrupting it cannot fall back to an inner claim.
 if (/^[{[]/u.test(body)) return fail('json_syntax');
 const start = body.search(/[{[]/u);
 if (start < 0) return fail('json_syntax');
 const stack: string[] = [];
 let quoted = false, escaped = false, end = -1;
 for (let i = start; i < body.length; i++) {
  const c = body[i];
  if (quoted) {
   if (escaped) escaped = false;
   else if (c === '\\') escaped = true;
   else if (c === '"') quoted = false;
   continue;
  }
  if (c === '"') quoted = true;
  else if (c === '{' || c === '[') {
   stack.push(c);
   if (stack.length > 64) return fail('json_syntax');
  } else if (c === '}' || c === ']') {
   if (stack.pop() !== (c === '}' ? '{' : '[')) return fail('json_syntax');
   if (!stack.length) { end = i + 1; break; }
  }
 }
 if (end < 0) return fail('json_syntax');
 let prefix = body.slice(0, start), suffix = body.slice(end);
 // A single matching fence is presentation only. Extra fences/containers are ambiguous.
 const fenced = /```(?:json)?\s*$/iu.test(prefix);
 if (fenced) {
  prefix = prefix.replace(/```(?:json)?\s*$/iu, '');
  if (!/^\s*```/u.test(suffix)) return fail('json_syntax');
  suffix = suffix.replace(/^\s*```/u, '');
 }
 if (/[{}[\]]|```/u.test(prefix + suffix)) return fail('ambiguous_json');
 try { return JSON.parse(body.slice(start, end)); } catch { return fail('json_syntax'); }
}

/** A claim-local mistake the parser found: that claim is unusable, the others may still be sound. */
export interface DroppedClaim { index: number; reason: DiagnosticReason; field: string; actual?: number }
/** Recall hints for a shown record the reply neither replaced nor repeated: never a claim, never evidence. */
export interface RecordAliases { id: string; searchTerms: string[] }
/** The person's own words the reply found in the session for a record it did not write (F17 convention 3):
 * checked by the store against the session's turns, never taken as they are. */
export interface RecordQuote { id: string; text: string }
/** A draft the reply says states what another shown record states already (K68): a hint the store checks, as with quotes. */
export interface SameThing { id: string; as: string }
export interface ParsedOutput { claims: Claim[]; diagnostic: Diagnostic; indices: number[]; dropped: DroppedClaim[]; total: number; aliases: RecordAliases[]; quotes: RecordQuote[]; same: SameThing[] }

export function parseMemoryOutput(text: string): ParsedOutput {
 const diagnostic: Diagnostic = { protocol: OUTPUT_PROTOCOL_VERSION, outputBytes: Buffer.byteLength(text) };
 const fail = (reason: DiagnosticReason, field = 'result', actual?: number): never => {
  throw new EvolutionError('invalid_output', { ...diagnostic, reason, field, ...(actual === undefined ? {} : { actual }) });
 };
 if (diagnostic.outputBytes! > MAX_OUTPUT_BYTES) fail('output_too_large');
 const value = jsonValue(text, fail);
 if (!value || typeof value !== 'object' || Array.isArray(value)) fail('result_shape');
 const root = value as Record<string, unknown>;
 if (Object.keys(root).some(k => !['memories', 'aliases', 'quotes', 'same'].includes(k))) fail('unknown_field');
 if (!Array.isArray(root.memories)) fail('result_shape', 'memories');
 const memories = root.memories as unknown[];
 if (memories.length > MAX_CLAIMS) fail('too_many_claims', 'memories', memories.length);
 let ignoredAliases = 0;
 // Aliases are optional recall hints, never authority. Drop, don't repair or echo, invalid values.
 const terms = (value: unknown): string[] => {
  const kept: string[] = [];
  if (!Array.isArray(value)) { ignoredAliases++; return kept; }
  for (const term of value) {
   if (!validSearchTerms([term]) || !validSearchTerms([...kept, term])) { ignoredAliases++; continue; }
   if (!kept.includes(term as string)) kept.push(term as string);
  }
  return kept;
 };
 const claims: Claim[] = [], indices: number[] = [], dropped: DroppedClaim[] = [];
 // Whole-reply rules above stay fatal. Below, a mistake confined to one claim drops that claim only;
 // the store decides whether what is left is enough to keep (see `salvageable` there).
 for (const [index, claim] of memories.entries()) {
  const field = `memories[${index}]`;
  const drop = (reason: DiagnosticReason, at = field, actual?: number) => { dropped.push({ index, reason, field: at, ...(actual === undefined ? {} : { actual }) }); };
  if (!claim || typeof claim !== 'object' || Array.isArray(claim)) { drop('claim_shape'); continue; }
  const c = claim as Record<string, unknown>;
  if (Object.keys(c).some(k => !['kind', 'content', 'replaces', 'searchTerms', 'quote'].includes(k))) { drop('unknown_field'); continue; }
  if (!MEMORY_KINDS.has(c.kind as Claim['kind'])) { drop('invalid_kind', `${field}.kind`); continue; }
  if (typeof c.content !== 'string') { drop('content_type', `${field}.content`); continue; }
  const content = (c.content as string).trim();
  if (content.length < MIN_CLAIM_CHARS || content.length > MAX_CLAIM_CHARS) { drop('content_length', `${field}.content`, content.length); continue; }
  if (c.replaces !== undefined && (typeof c.replaces !== 'string' || !c.replaces.trim())) { drop('invalid_replaces', `${field}.replaces`); continue; }
  const searchTerms = c.searchTerms === undefined ? [] : terms(c.searchTerms);
  // The person's own words behind it (F17): a hint the store checks against the session, never a fact,
  // so one that is no usable text is left out, not held against the claim.
  const quote = quoteText(c.quote);
  claims.push({ kind: c.kind as Claim['kind'], content,
   ...(c.replaces === undefined ? {} : { replaces: c.replaces as string }),
   ...(searchTerms.length ? { searchTerms } : {}), ...(quote ? { quote } : {}) });
  indices.push(index);
 }
 // Aliases for records already shown have their own room beside the claims, never a claim's slot:
 // sharing the 16 slots cost real replies three claims each. They are hints, so a malformed map or
 // an entry past MAX_ALIAS_RECORDS is set aside and counted, never fatal; the store counts in the
 // same field an id it did not ask about.
 const aliases: RecordAliases[] = [];
 if (root.aliases !== undefined) {
  if (!root.aliases || typeof root.aliases !== 'object' || Array.isArray(root.aliases)) ignoredAliases++;
  else for (const [id, value] of Object.entries(root.aliases as Record<string, unknown>)) {
   if (aliases.length >= MAX_ALIAS_RECORDS || !id.trim() || id.length > MAX_ALIAS_ID_CHARS) { ignoredAliases++; continue; }
   const searchTerms = terms(value);
   if (searchTerms.length) aliases.push({ id, searchTerms });
  }
 }
 if (ignoredAliases) diagnostic.ignoredAliases = ignoredAliases;
 // Quotes for records the reply left standing (this summary's own drafts, mostly): hints like aliases,
 // so a malformed map or entry is left out, never fatal. The store checks each against the session.
 const quotes: RecordQuote[] = [];
 if (root.quotes && typeof root.quotes === 'object' && !Array.isArray(root.quotes))
  for (const [id, value] of Object.entries(root.quotes as Record<string, unknown>)) {
   const text = quoteText(value);
   if (quotes.length < MAX_ALIAS_RECORDS && id.trim() && id.length <= MAX_ALIAS_ID_CHARS && text) quotes.push({ id, text });
  }
 const same: SameThing[] = [], given = root.same && typeof root.same === 'object' && !Array.isArray(root.same) ? Object.entries(root.same as Record<string, unknown>) : [];
 for (const [id, as] of given) if (same.length < MAX_ALIAS_RECORDS && typeof as === 'string' && [id, as].every((x) => x.trim() && x.length <= MAX_ALIAS_ID_CHARS)) same.push({ id, as });
 return { claims, diagnostic, indices, dropped, total: memories.length, aliases, quotes, same };
}
/** A quote as a reply gives it: a string of at most MAX_QUOTE_CHARS once trimmed, else nothing. */
function quoteText(value: unknown): string | undefined {
 const text = typeof value === 'string' ? value.trim() : '';
 return text && text.length <= MAX_QUOTE_CHARS ? text : undefined;
}

/** Kept when the mistakes stay a small part of a real reply: at most a quarter of its claims, and
 * never all of them. A reply of fewer than four claims has no part to spare, so any mistake rejects
 * it whole, as one confused enough to fumble most of its claims is not trusted with the rest. */
export function salvageable(total: number, dropped: number): boolean {
 return dropped === 0 || (dropped <= Math.floor(total / 4) && total > dropped);
}
/** The whole-reply rejection for a mistake: it names the first broken rule, for the correction. */
export function rejection(diagnostic: Diagnostic, first: DroppedClaim): EvolutionError {
 return new EvolutionError('invalid_output', { ...diagnostic, reason: first.reason, field: first.field, ...(first.actual === undefined ? {} : { actual: first.actual }) });
}

