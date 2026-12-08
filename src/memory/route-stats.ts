import type { Database } from './sqlite.ts';
import { modelLabel } from './diagnostics.ts';

/** What this store has seen each route (provider/model) do. Three outcomes are kept:
 * - usable: a reply the store applied (a salvaged reply in proportion to the claims it kept);
 * - unusable: a reply that broke the output contract (`invalid_output`, `output_limit`);
 * - refused: the route turned the request away for its configuration - credentials, credit or a
 *   request it will not serve (`auth`, `quota`, `request`). A catalog lists models a user may hold
 *   no credit for; only trying shows it.
 * Outages, timeouts and rate limits are not held against a route: they pass, and route_health
 * already rests it for them. This is the long memory the 24-hour call log cannot keep.
 *
 * Counts decay with a two-week half-life, so a provider fixing (or breaking) a model is noticed
 * within weeks, and a route nobody has used for half a year is dropped. */
export const ROUTE_STATS_HALF_LIFE_MS = 14 * 86_400_000;
const RETENTION_MS = 180 * 86_400_000;

export interface RouteRecord { ok: number; invalid: number; refused: number }
export const EMPTY_RECORD: RouteRecord = { ok: 0, invalid: 0, refused: 0 };
export const reliability = (r: RouteRecord): number => (r.ok + 1) / (r.ok + r.invalid + 2);
/** An unusable reply can be one source's difficulty, so it takes more than one recent one (counts decay
 * continuously: two a moment ago weigh just under 2) outnumbering usable replies. A refusal is about the
 * route - "this model is not available on your plan" - so one within about six days outweighing the
 * usable replies is enough; a month-old success does not outvote it. Once it fades the route is tried
 * again, which is how a renewed plan is noticed. */
export const unreliable = (r: RouteRecord): boolean => (r.invalid > 1.5 && reliability(r) < 0.5) || (r.refused >= 0.75 && r.refused > r.ok);
/** Has given usable replies here lately - about one within four weeks, or several within two months:
 * known to be reachable with the user's credentials and to keep the contract. */
export const proven = (r: RouteRecord): boolean => r.ok >= 0.25 && !unreliable(r);

const decay = (value: number, from: number, now: number) => value * 0.5 ** (Math.max(0, now - from) / ROUTE_STATS_HALF_LIFE_MS);

/** Callers hold the store's write transaction, which serializes this read-modify-write across Pi processes. */
export function recordOutcome(db: Database, model: string, now: number, outcome: Partial<RouteRecord>): void {
	const add = { ...EMPTY_RECORD, ...outcome };
	if (![add.ok, add.invalid, add.refused].every((n) => Number.isFinite(n) && n >= 0) || add.ok + add.invalid + add.refused <= 0) return;
	const row = db.prepare('SELECT ok,invalid,refused,at FROM route_stats WHERE model=?').get(model);
	const at = Math.max(now, Number(row?.at ?? 0));
	const old = (key: keyof RouteRecord) => row ? decay(Number(row[key]), Number(row.at), now) : 0;
	db.prepare('INSERT INTO route_stats VALUES (?,?,?,?,?) ON CONFLICT(model) DO UPDATE SET ok=excluded.ok,invalid=excluded.invalid,refused=excluded.refused,at=excluded.at')
		.run(model, old('ok') + add.ok, old('invalid') + add.invalid, old('refused') + add.refused, at);
	db.prepare('DELETE FROM route_stats WHERE at<?').run(now - RETENTION_MS);
}

export function routeRecords(db: Database, now: number): Map<string, RouteRecord> {
	const records = new Map<string, RouteRecord>();
	for (const row of db.prepare('SELECT model,ok,invalid,refused,at FROM route_stats ORDER BY at DESC LIMIT 256').all()) {
		const at = Number(row.at);
		records.set(String(row.model), { ok: decay(Number(row.ok), at, now), invalid: decay(Number(row.invalid), at, now), refused: decay(Number(row.refused), at, now) });
	}
	return records;
}

/** Once, when the ledger is created: a store already holds each route's applied replies in its
 * history ("<provider/model>: <source>"), so an upgraded store starts from what it has seen work
 * rather than from nothing. Failures were never kept that long, so only usable replies are seeded. */
export function seedFromHistory(db: Database, now: number): void {
	for (const row of db.prepare("SELECT data FROM events WHERE json_extract(data,'$.actor')='model'").all()) {
		let event: { reason?: unknown; at?: unknown };
		try { event = JSON.parse(String(row.data)); } catch { continue; }
		const reason = typeof event.reason === 'string' ? event.reason : '';
		const end = reason.indexOf(': ');
		if (end <= 0) continue;
		const model = reason.slice(0, end);
		const at = Date.parse(String(event.at));
		if (!/^[^\s/:]+\/\S+$/u.test(model) || modelLabel(model) !== model || !Number.isFinite(at) || at > now || now - at > RETENTION_MS) continue;
		recordOutcome(db, model, now, { ok: decay(1, at, now) });
	}
}
