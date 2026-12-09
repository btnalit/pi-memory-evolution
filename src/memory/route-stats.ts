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

/** Produce receipts: whether a route's replies to long sources contained anything at all.
 * A reply with no claims keeps the output contract, so the record above counts it as usable; on a
 * real store one route answered every long source it was given with nothing and still showed as the
 * most reliable stand-in. Kept apart from that record, in its own table so an older release sharing
 * the store ignores it, and decayed on the same half-life. A short source may honestly hold nothing,
 * so only sources of at least EMPTY_MIN_CHARS count; progress sources are left out too, because an
 * unchanged project rightly yields nothing. */
export const EMPTY_MIN_CHARS = 800;
/** A route is passed over while either holds: this many counted sources in a row came back empty, or
 * more than EMPTY_RATE of at least EMPTY_MIN_SAMPLES decayed ones did. On a real store the healthy
 * routes' longest empty run was 2 and their worst empty share 33%. */
export const EMPTY_STREAK = 5;
const EMPTY_RATE = 0.7, EMPTY_MIN_SAMPLES = 5;
/** A passed-over route takes one source again after a day left alone; each further empty reply doubles
 * the wait, up to eight days. That retry is how a route that was fixed comes back. */
const PROBE_AFTER_MS = 86_400_000;

export interface RouteYield { produced: number; empty: number; streak: number; at: number }
export function recordYield(db: Database, model: string, now: number, produced: boolean): void {
	const row = db.prepare('SELECT produced,empty,streak,at FROM route_yield WHERE model=?').get(model);
	const old = (key: 'produced' | 'empty') => row ? decay(Number(row[key]), Number(row.at), now) : 0;
	const streak = produced ? 0 : Number(row?.streak ?? 0) + 1;
	db.prepare('INSERT INTO route_yield VALUES (?,?,?,?,?) ON CONFLICT(model) DO UPDATE SET produced=excluded.produced,empty=excluded.empty,streak=excluded.streak,at=excluded.at')
		.run(model, old('produced') + Number(produced), old('empty') + Number(!produced), streak, Math.max(now, Number(row?.at ?? 0)));
	db.prepare('DELETE FROM route_yield WHERE at<?').run(now - RETENTION_MS);
}
export function routeYields(db: Database, now: number): Map<string, RouteYield> {
	const yields = new Map<string, RouteYield>();
	for (const row of db.prepare('SELECT model,produced,empty,streak,at FROM route_yield ORDER BY at DESC LIMIT 256').all()) {
		const at = Number(row.at);
		yields.set(String(row.model), { produced: decay(Number(row.produced), at, now), empty: decay(Number(row.empty), at, now), streak: Number(row.streak), at });
	}
	return yields;
}
/** When a passed-over route may be tried again; undefined while it is not passed over. */
export function emptyUntil(y: RouteYield | undefined): number | undefined {
	if (!y) return undefined;
	const n = y.produced + y.empty;
	if (y.streak < EMPTY_STREAK && !(n >= EMPTY_MIN_SAMPLES && y.empty / n > EMPTY_RATE)) return undefined;
	return y.at + PROBE_AFTER_MS * 2 ** Math.min(3, Math.max(0, y.streak - EMPTY_STREAK));
}
export const yieldsNothing = (y: RouteYield | undefined, now: number): boolean => (emptyUntil(y) ?? 0) > now;
