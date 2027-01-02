import type { DurableMemory } from "./memory-store.ts";
import { isPathScope } from "./origin.ts";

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

/** Whether a record went because the one that stands says the very same thing in other words (`DurableMemory.sameAs`): it gave way to
 * no other value. */
export const folded = (m: Pick<DurableMemory, "status" | "supersededBy" | "sameAs">): boolean => m.status === "forgotten" && m.sameAs !== undefined && m.sameAs === m.supersededBy;
/** A record that went because another says the same, and that one. */
export interface Gone { id: string; by: string }
/** What each record gets of those that went for it: where they were said. The one a record went for may have gone in turn,
 * so its sessions go to every record down that chain. */
export function handedOn(gone: readonly Gone[], seen: (id: string) => readonly SeenPair[]): Map<string, SeenPair[]> {
	const next = new Map(gone.map(({ id, by }) => [id, by])), to = new Map<string, SeenPair[]>();
	for (const id of next.keys()) {
		const pairs = seen(id), passed = new Set([id]);
		for (let by = next.get(id); by !== undefined && !passed.has(by); by = next.get(by)) {
			passed.add(by);
			to.set(by, mergeSeen(to.get(by) ?? [], pairs));
		}
	}
	return to;
}

const same = (a: readonly SeenPair[], b: readonly SeenPair[]) => a.length === b.length && a.every((p, i) => p[0] === b[i]![0] && p[1] === b[i]![1]);
/** The record with `pairs` as its list, or without a list when its own source already says exactly that. */
export function withSeen<T extends DurableMemory>(m: T, pairs: readonly SeenPair[]): T {
	const { seen: _seen, ...rest } = m;
	return same(mergeSeen([], pairs), seenOf(rest)) ? rest as T : { ...rest, seen: mergeSeen([], pairs) } as T;
}

/** At most this many records a habit names; the newest are kept. */
export const MAX_HABIT_CITES = 64;
/** On a habit dreaming found (see patterns.ts): the records it rests on, and what the host counted
 * over them when it last checked: distinct sessions, days from the first to the last, and the last day.
 * `key` is its pattern's, so a lost list of patterns can be rebuilt from the profile (`restorePatterns`);
 * records written before it was kept have none. `kept`: the habits the person undid its replacement by
 * (their record ids); the same replacement is not made again (profile.ts). `words`: what the
 * records that are the person's own words said then (`Worded`). `holds`: of those, the ones learning put
 * something newer in the place of, which the entry check found to leave this as it was (K88), each with what was read
 * (`latest`): what the person says there after that may be a change of mind again. */
export interface Habit { cites: string[]; sessions: number; days: number; lastAt: string; key?: string; kept?: string[]; words?: Worded; holds?: Record<string, string> }
/** By record, what it said when a pattern or a line was made of it, as the start of its fingerprint: that is about what was said
 * then, and rests on the record no more once the person puts it right, or takes back the correction it had (K86, K87). */
export type Worded = Record<string, string>;
export const validWorded = (value: unknown): value is Worded => !!value && typeof value === "object" && !Array.isArray(value)
	&& Object.entries(value).length <= MAX_HABIT_CITES && Object.entries(value).every((pair) => pair.every((id) => typeof id === "string" && !!id && id.length <= 512));
/** At most this many replacements the person undid a habit keeps (`habit.kept`), the newest. */
export const MAX_KEPT = 8;
export function validHabit(value: unknown): value is Habit | undefined {
	if (value === undefined) return true;
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const h = value as Habit;
	return Array.isArray(h.cites) && h.cites.length <= MAX_HABIT_CITES && h.cites.every((id) => typeof id === "string" && !!id && id.length <= 512)
		&& Number.isSafeInteger(h.sessions) && h.sessions >= 0 && Number.isSafeInteger(h.days) && h.days >= 0
		&& typeof h.lastAt === "string" && Number.isFinite(Date.parse(h.lastAt))
		&& (h.key === undefined || (typeof h.key === "string" && !!h.key && h.key.length <= 64))
		&& (h.words === undefined || validWorded(h.words))
		&& (h.holds === undefined || validWorded(h.holds))
		&& (h.kept === undefined || (Array.isArray(h.kept) && h.kept.length <= MAX_KEPT && h.kept.every((id) => typeof id === "string" && !!id && id.length <= 512)));
}

/** Membership in the person's profile (docs/phase3-profile, profile.ts): on a record the register
 * holds. `inferred` is a habit dreaming counted (the record also carries `habit`); `explicit` is
 * something the person said outright (Phase 3 PR-5). `applies` is where it holds, everywhere
 * (`global`) or one project (a path scope), which is not where the record was filed (`scope`).
 * `version` is the version of its clock it joined or last moved in, `since` when it joined. The
 * register changes only through `MemoryStore.applyProfileChange`. Older releases ignore the field
 * and carry it through their edits, which may leave it on a record that can no longer be a member
 * (one their dreaming made a decision): so reading checks only its shape, and what makes a member is
 * `member()` (profile.ts). `heldAt`: when the person undid dreaming's change to it, kept as it then
 * was; only evidence after it may take it out or move it (profile.ts). `except`: of one that
 * applies everywhere, the projects it does not hold in, as the person turned down there what they had said of it
 * there (K86). */
export interface Profile { basis: "inferred" | "explicit"; applies: string; version: number; since: string; heldAt?: string; except?: string[] }
export function validProfile(value: unknown): value is Profile | undefined {
	if (value === undefined) return true;
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const p = value as Profile;
	return (p.basis === "inferred" || p.basis === "explicit")
		&& typeof p.applies === "string" && p.applies.length <= 4096 && (p.applies === "global" || isPathScope(p.applies))
		&& Number.isSafeInteger(p.version) && p.version >= 0
		&& typeof p.since === "string" && Number.isFinite(Date.parse(p.since))
		&& (p.heldAt === undefined || (typeof p.heldAt === "string" && Number.isFinite(Date.parse(p.heldAt))))
		&& (p.except === undefined || (Array.isArray(p.except) && p.except.every((scope) => typeof scope === "string" && isPathScope(scope))));
}
