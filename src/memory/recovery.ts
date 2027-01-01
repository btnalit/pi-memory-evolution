import { validDiagnostic, type Diagnostic } from './diagnostics.ts';

/** Bounded background work; retries are persisted by MemoryStore, not session timers. Nothing waiting to be learned is ever given
 * up: a source gets a first go (`PAUSED_SQL` and the policy say how much), and then one call after each rest, longer every time. */
export const EVOLUTION_TIMEOUT_MS = 120_000;
export const RECOVERY_POLL_MS = 15_000;
export const LEASE_GRACE_MS = 30_000;
export const MAX_FAILURES = 5;
export const MAX_OUTPUT_FAILURES = 3; // Initial output, one correction, at most one alternate model.
export const CALL_WINDOW_MS = 3_600_000;
export const MAX_CALLS_PER_WINDOW = 20;
export const FAILURE_WINDOW_MS = 900_000;
export const MAX_WINDOW_FAILURES = 5;
export const NOTICE_COOLDOWN_MS = 3_600_000;
export const PAUSED_SQL = `(failures>=${MAX_FAILURES} OR output_failures>=${MAX_OUTPUT_FAILURES} OR last_error IN ('write_rejected','safety'))`;
const HOUR = 3_600_000, DAY = 24 * HOUR;
/** The rest after the nth failure. The first four fall in a source's first go. */
const RETRY_DELAYS_MS = [60_000, 300_000, 900_000, HOUR, 6 * HOUR, DAY, 3 * DAY, 7 * DAY, 30 * DAY];
const DAY_STEP = 6;
/** Failures of the way to the model, not of what was sent. They cost a source nothing of its own, unless that way has answered
 * somebody since the source last failed (`failEvolution`); then the source rests, but a day at the most. */
export const ROUTE_CODES: readonly string[] = ["auth", "quota", "rate_limit", "provider"];
const NOT_ITS_FAULT: readonly string[] = [...ROUTE_CODES, "unavailable"];
/** Of these the first is enough: the same would most likely be said again at once. */
export const REFUSED: readonly string[] = ["write_rejected", "safety"];

export const FAILURE_CODES = ["timeout", "cancelled", "output_limit", "invalid_output", "stale", "write_rejected", "unavailable", "provider", "auth", "request", "rate_limit", "quota", "context_limit", "safety", "interrupted", "unknown"] as const;
export type FailureCode = typeof FAILURE_CODES[number];

/** Never persist raw exception messages/provider bodies (they may contain secrets). */
export class EvolutionError extends Error {
	readonly code: FailureCode;
	readonly diagnostic: Diagnostic;
	constructor(code: FailureCode, diagnostic: Diagnostic = {}) {
		super(`Memory evolution: ${code}`);
		if (!validDiagnostic(diagnostic)) throw new Error('Invalid memory diagnostics');
		this.code = code; this.diagnostic = { ...diagnostic };
	}
}
export function failureCode(error: unknown, signal?: AbortSignal): FailureCode {
	if (signal?.aborted) return signal.reason?.name === "TimeoutError" ? "timeout" : "cancelled";
	return error instanceof EvolutionError ? error.code : "unknown";
}
const after = (step: number, now: number): number => now + RETRY_DELAYS_MS[Math.min(Math.max(step, 1), RETRY_DELAYS_MS.length) - 1]!;
export const retryAt = (failures: number, now: number): number => after(failures, now);
/** When a source whose first go is used up is tried again. What no model could read, or one refused, rests a day at the least. */
export function restUntil(code: FailureCode, failures: number, outputFailures: number, now: number): number {
	const step = Math.max(failures, outputFailures >= MAX_OUTPUT_FAILURES - 1 ? outputFailures - MAX_OUTPUT_FAILURES + DAY_STEP : 0, REFUSED.includes(code) ? failures - 1 + DAY_STEP : 0);
	return after(NOT_ITS_FAULT.includes(code) ? Math.min(step, DAY_STEP) : step, now);
}
