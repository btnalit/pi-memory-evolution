import type { DurableMemory } from "./memory-store.ts";

/** A record keeps at most this many (session, day) pairs: its first and the newest. */
export const MAX_SEEN = 24;
/** One place a record was said: the Pi session and the UTC day of the source that said it. */
export type SeenPair = [session: string, day: string];

const DAY = /^\d{4}-\d{2}-\d{2}$/u;
const SESSION_SOURCE = /^(?:user|compact|tail|progress):([^:]+):/u;
/** The Pi session a captured source belongs to, from its id; undefined for anything else (a habit's `dream:` id). */
export const sessionOfSource = (id: string): string | undefined => SESSION_SOURCE.exec(id)?.[1];

export function validSeen(value: unknown): value is SeenPair[] | undefined {
	if (value === undefined) return true;
	return Array.isArray(value) && value.length <= MAX_SEEN && value.every((pair) => Array.isArray(pair) && pair.length === 2
		&& typeof pair[0] === "string" && !!pair[0] && pair[0].length <= 512 && !/[\u0000-\u001f]/u.test(pair[0])
		&& typeof pair[1] === "string" && DAY.test(pair[1]) && Number.isFinite(Date.parse(pair[1])));
}

/** Where a record was said. A record that has only ever had one source carries no list: its pair is
 * that source's session and the day it was created, so nothing is written for the common case. */
export function seenOf(m: Pick<DurableMemory, "seen" | "sourceEntryId" | "createdAt">): SeenPair[] {
	if (m.seen) return m.seen;
	const session = sessionOfSource(m.sourceEntryId);
	return session ? [[session, m.createdAt.slice(0, 10)]] : [];
}

/** The union of two lists, one pair per (session, day), sorted by day. Past `limit` the first pair
 * stays with the newest, so a habit's span still runs from its first day. */
export function mergeSeen(a: readonly SeenPair[], b: readonly SeenPair[], limit = MAX_SEEN): SeenPair[] {
	const pairs = new Map<string, SeenPair>();
	for (const [session, day] of [...a, ...b]) pairs.set(`${session}\u0000${day}`, [session, day]);
	const sorted = [...pairs.values()].sort((x, y) => x[1].localeCompare(y[1]) || x[0].localeCompare(y[0]));
	return sorted.length <= limit ? sorted : [sorted[0]!, ...sorted.slice(sorted.length - limit + 1)];
}

const same = (a: readonly SeenPair[], b: readonly SeenPair[]) => a.length === b.length && a.every((p, i) => p[0] === b[i]![0] && p[1] === b[i]![1]);
/** The record with `pairs` as its list, or without a list when its own source already says exactly that. */
export function withSeen<T extends DurableMemory>(m: T, pairs: readonly SeenPair[]): T {
	const { seen: _seen, ...rest } = m;
	return same(mergeSeen([], pairs), seenOf(rest)) ? rest as T : { ...rest, seen: mergeSeen([], pairs) } as T;
}

/** Whether a session is the person's own: typed in by them (not #118's automated sessions) and not
 * one they said is not theirs (`/memory notmine --session`). `notOwn` is `MemoryStore.notOwnSessions()`.
 * The one test habits use, for what they read and what they count. */
export const ownSession = (session: string, notOwn: ReadonlySet<string>): boolean => !notOwn.has(session);

/** At most this many records a habit names; the newest are kept. */
export const MAX_HABIT_CITES = 64;
/** On a habit dreaming found (see patterns.ts): the records it rests on, and what the host counted
 * over them when it last checked: distinct sessions, days from the first to the last, and the last day. */
export interface Habit { cites: string[]; sessions: number; days: number; lastAt: string }
export function validHabit(value: unknown): value is Habit | undefined {
	if (value === undefined) return true;
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const h = value as Habit;
	return Array.isArray(h.cites) && h.cites.length <= MAX_HABIT_CITES && h.cites.every((id) => typeof id === "string" && !!id && id.length <= 512)
		&& Number.isSafeInteger(h.sessions) && h.sessions >= 0 && Number.isSafeInteger(h.days) && h.days >= 0
		&& typeof h.lastAt === "string" && Number.isFinite(Date.parse(h.lastAt));
}
