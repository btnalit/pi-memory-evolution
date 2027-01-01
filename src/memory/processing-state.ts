import type { Database } from './sqlite.ts';
import { fingerprint } from './privacy.ts';
import { CALL_WINDOW_MS, FAILURE_WINDOW_MS, MAX_WINDOW_FAILURES, NOTICE_COOLDOWN_MS, ROUTE_CODES, type FailureCode } from './recovery.ts';
import { DEFAULT_POLICY, type RoutingPolicy } from './routing-policy.ts';
import type { Diagnostic } from './diagnostics.ts';
import { MAX_OUTPUT_TOKENS } from './limits.ts';
import { recordOutcome, recordYield } from './route-stats.ts';

export interface CallPricing { input: number; output: number; cacheRead: number; cacheWrite: number; tiers?: { input: number; output: number; cacheRead: number; cacheWrite: number }[] }
export interface CallOptions { provider: string; pricing?: CallPricing; outputTokens?: number; promptBytes?: number; /** On the user's own machine or network (locality.ts): the longer per-call ceiling applies. */ local?: boolean
 /** Output tokens reserved for each record the reply is asked to give aliases. Set only when the model
  * declares no ceiling (evolution.ts): a declared one already bounds the whole reply, aliases included. */
 aliasTokens?: number; /** The model the person has selected now: a source's model slots bound stand-ins, never it. */ selected?: boolean }
/** `aliasesAsked`: how many records the reply is asked to give aliases (aliasRequests); 0 for a dream. */
export function estimatedCost(inputBytes: number, options?: CallOptions, aliasesAsked = 0): number | null {
 const rates = options?.pricing ? [options.pricing, ...(options.pricing.tiers ?? [])] : [];
 if (!rates.length || rates.some(r => ![r.input,r.output,r.cacheRead,r.cacheWrite].every(n => Number.isFinite(n) && n >= 0))) return null;
 const input = Math.max(...rates.flatMap(r => [r.input,r.cacheRead,r.cacheWrite]));
 const output = Math.max(...rates.map(r => r.output));
 // All-zero custom catalog pricing is frequently missing, not proof of a free account.
 if (!input && !output) return null;
 return ((inputBytes + (options?.promptBytes ?? 20_000)) * input + ((options?.outputTokens ?? MAX_OUTPUT_TOKENS) + aliasesAsked * (options?.aliasTokens ?? 0)) * output) / 1_000_000;
}
/** Atomic callers share the hard request ceiling across models/providers and Pi processes. */
export function budgetUntil(db: Database, model: string, now: number, policy: RoutingPolicy = DEFAULT_POLICY, reserveUsd?: number | null): number {
 const calls = db.prepare('SELECT at FROM model_calls WHERE at>? ORDER BY at DESC').all(now - CALL_WINDOW_MS);
 const failures = db.prepare("SELECT finished_at AS at FROM model_calls WHERE model=? AND outcome='failed' AND code IN ('provider','timeout','interrupted') AND finished_at>? ORDER BY finished_at DESC")
  .all(model, now - FAILURE_WINDOW_MS);
 let until = Math.max(calls.length >= policy.callsPerHour ? Number(calls[policy.callsPerHour - 1].at) + CALL_WINDOW_MS : 0,
  failures.length >= MAX_WINDOW_FAILURES ? Number(failures[MAX_WINDOW_FAILURES - 1].at) + FAILURE_WINDOW_MS : 0);
 if (policy.dailyEstimatedUsd !== null) {
  const day = db.prepare('SELECT at,reserved_usd,charged_usd FROM model_calls WHERE at>? ORDER BY at').all(now - 86_400_000);
  const cost = day.reduce((sum, r) => sum + Number(r.charged_usd ?? r.reserved_usd ?? 0), 0);
  // Waiting only helps once the oldest recorded call leaves the window. A model whose cost cannot be
  // estimated never becomes enforceable, and a single call larger than the whole ceiling never fits,
  // so those are reported as blocked rather than as a deadline that silently never arrives.
  if (reserveUsd === null || (reserveUsd ?? 0) > policy.dailyEstimatedUsd) until = Number.POSITIVE_INFINITY;
  // Reaching here needs a recorded call — an unknown-cost row, or spend already over the ceiling —
  // so the window is non-empty and its oldest entry is a deadline that genuinely admits the call.
  else if (day.some(r => r.charged_usd === null && r.reserved_usd === null) || cost + (reserveUsd ?? 0) > policy.dailyEstimatedUsd) {
   until = Math.max(until, Number(day[0].at) + 86_400_000);
  }
 }
 return until;
}
export function reserveCall(db: Database, source: string, attempt: number, model: string, now: number, provider = model.split('/')[0], reserveUsd: number | null = null): void {
 db.prepare("DELETE FROM model_calls WHERE at<? AND outcome!='running'").run(now - 86_400_000);
 db.prepare('INSERT INTO model_calls(source_id,attempt,model,provider,at,reserved_usd) VALUES (?,?,?,?,?,?)').run(source, attempt, model, provider, now, reserveUsd);
}
const HOUR_MS = 3_600_000;
/** How long a route rests that did not let a call through: twice as long each time in a row, an hour at the most, so that an outage
 * of days costs a call an hour. In a row: since it last answered, in the day that calls are kept. */
function restOf(db: Database, by: 'model' | 'provider', id: unknown, base: number, from = 1): number {
 const n = Number(db.prepare(`SELECT COUNT(*) AS n FROM model_calls WHERE ${by}=? AND outcome='failed' AND code IN (${ROUTE_CODES.map(c => `'${c}'`).join()})
  AND finished_at>COALESCE((SELECT MAX(finished_at) FROM model_calls WHERE ${by}=? AND outcome='done'),0)`).get(String(id), String(id))!.n);
 return n < from ? 0 : Math.min(HOUR_MS, base * 2 ** Math.min(n - from, 10));
}
/** Whether the way a call took has answered anybody since: what fails on it then is likelier the source's own fault. */
export function answeredSince(db: Database, source: string, attempt: number, code: FailureCode, since: number): boolean {
 const by = code === 'auth' || code === 'quota' ? 'provider' : 'model';
 return !!db.prepare(`SELECT 1 FROM model_calls WHERE ${by}=(SELECT ${by} FROM model_calls WHERE source_id=? AND attempt=?) AND outcome='done' AND finished_at>? LIMIT 1`).get(source, attempt, since);
}
/** `kept` is the share of a done reply's claims that survived salvage, credited to the route's record;
 * null credits nothing either way (a reply with no claim the source could have taken). `produced`,
 * when given, is the done reply's produce receipt: whether it held any claim at all (route-stats.ts). */
export function finishCall(db: Database, source: string, attempt: number, outcome: 'done' | 'failed' | 'cancelled', now: number, code: FailureCode | '' = '', diagnostic: Diagnostic = {}, kept: number | null = 1, produced?: boolean): void {
 const row = db.prepare("SELECT at,model,provider FROM model_calls WHERE source_id=? AND attempt=? AND outcome='running'").get(source, attempt);
 if (!row) return;
 // Zero usage on an error/timeout is not a receipt proving a request was free.
 const reported = diagnostic.reportedUsd !== undefined && (outcome === 'done' || diagnostic.inputTokens || diagnostic.outputTokens) ? diagnostic.reportedUsd : null;
 db.prepare("UPDATE model_calls SET outcome=?,finished_at=?,code=?,charged_usd=?,input_tokens=?,output_tokens=? WHERE source_id=? AND attempt=?")
  .run(outcome, now, code, reported, diagnostic.inputTokens ?? null, diagnostic.outputTokens ?? null, source, attempt);
 // One called off (the session closed or switched, or the person forgot what the source holds) says nothing of the source, so it takes
 // none of its own calls or time. The ceilings for the hour and the day count it like any other: it was sent.
 if (outcome === 'cancelled') db.prepare('UPDATE sources SET calls=MAX(0,calls-1) WHERE id=?').run(source);
 else db.prepare('UPDATE sources SET call_ms=call_ms+? WHERE id=?').run(Math.max(0, now - Number(row.at)), source);
 // A dream reply answers a different contract: whether it parsed says nothing about learning, so it is
 // credited neither way. Refusals are provider facts and still count.
 const dream = source.startsWith('dream:');
 if (outcome === 'done' && produced !== undefined) recordYield(db, String(row.model), now, produced);
 if (outcome === 'done' && kept !== null) recordOutcome(db, String(row.model), now, { ok: kept, invalid: 1 - kept });
 else if (outcome === 'failed' && !dream && ['invalid_output', 'output_limit'].includes(code)) recordOutcome(db, String(row.model), now, { invalid: 1 });
 else if (outcome === 'failed' && ['auth', 'quota', 'request'].includes(code)) recordOutcome(db, String(row.model), now, { refused: 1 });
 if (outcome !== 'failed' || !code) return;
 let scope = '', delay = 0;
 if (['auth','quota'].includes(code)) {
  // Credentials and account quota are provider-wide: no sibling on that provider can help.
  scope = `provider:${row.provider}`;
  delay = restOf(db, 'provider', row.provider, code === 'auth' ? 900_000 : HOUR_MS);
 } else if (code === 'rate_limit') {
  // tpm/rpm ceilings are per model on the major providers, so a provider-wide wait would also
  // block a sibling holding its own budget. Retry-After still widens the wait when supplied.
  scope = `model:${row.model}`; delay = restOf(db, 'model', row.model, 60_000);
 } else if (['request','context_limit'].includes(code)) { scope = `model:${row.model}`; delay = 3_600_000; }
 else if (['provider','timeout','interrupted'].includes(code) || (!dream && ['invalid_output','output_limit'].includes(code))) {
  const output = ['invalid_output','output_limit'].includes(code);
  const family = output ? "'invalid_output','output_limit'" : "'provider','timeout','interrupted'";
  const count = Number(db.prepare(`SELECT COUNT(*) AS n FROM model_calls WHERE model=? AND outcome='failed' AND code IN (${family}) AND finished_at>?${output ? " AND source_id NOT LIKE 'dream:%'" : ''}`).get(row.model, now - FAILURE_WINDOW_MS)!.n);
  delay = Math.max(count >= 2 ? FAILURE_WINDOW_MS : 0, code === 'provider' ? restOf(db, 'model', row.model, FAILURE_WINDOW_MS, 2) : 0);
  if (delay) scope = `model:${row.model}`;
 }
 if (scope) db.prepare('INSERT INTO route_health VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET until=MAX(until,excluded.until),code=excluded.code')
  .run(scope, now + Math.max(delay, diagnostic.retryAfterMs ?? 0), code);
}
/** Why a route is resting now, if it is: the code that put it there, for choosing what may stand in. */
export function routeCode(db: Database, model: string, provider: string, now: number): FailureCode | undefined {
 const row = db.prepare('SELECT code FROM route_health WHERE id IN (?,?) AND until>? ORDER BY until DESC LIMIT 1').get(`model:${model}`, `provider:${provider}`, now);
 return row ? String(row.code) as FailureCode : undefined;
}
export function routeUntil(db: Database, model: string, provider: string, now: number): number {
 const row = db.prepare('SELECT MAX(until) AS until FROM route_health WHERE id IN (?,?)').get(`model:${model}`, `provider:${provider}`);
 return Math.max(now, Number(row?.until ?? 0));
}
/** Marks a notice said, unless it was within the cooldown (false). `keepMs` holds the mark longer. */
export function takeNotice(db: Database, identity: string, now: number, keepMs = NOTICE_COOLDOWN_MS): boolean {
 const key = fingerprint(identity);
 db.prepare('DELETE FROM recovery_notices WHERE at<=?').run(now - NOTICE_COOLDOWN_MS);
 return !!db.prepare('INSERT OR IGNORE INTO recovery_notices VALUES (?,?)').run(key, now + keepMs - NOTICE_COOLDOWN_MS).changes;
}
/** Whether a notice stands marked said, marking nothing. */
export function noticeTaken(db: Database, identity: string, now: number): boolean {
 return !!db.prepare('SELECT 1 FROM recovery_notices WHERE id=? AND at>?').get(fingerprint(identity), now - NOTICE_COOLDOWN_MS);
}
