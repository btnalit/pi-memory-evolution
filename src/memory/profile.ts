import type { DurableMemory } from "./memory-store.ts";
import { isPathScope } from "./origin.ts";
import { appliesOf, clockOf, GLOBAL, type Applies, type DayBook } from "./data-days.ts";
import { countPattern, enough, follow, habitId, heardOf, latest, MAX_PATTERNS, newPatternKey, ownerOf, PROFILE_CATEGORIES, saysElseThan, saysStill, stated, wordsNow, takenFrom, tookBack, turnedDown, turnedDownAt, turnedDownFrom, wholly, type Count, type HabitState, type Pattern, type Replacing, type Shown } from "./patterns.ts";
import type { Profile } from "./seen.ts";
import { turnedDownThere } from "./refused.ts";
import { MAX_CLAIM_CHARS } from "./limits.ts";

/**
 * The person's profile (Phase 3, docs/phase3-profile): which habit records the register holds.
 *
 * Three things are kept apart. A pattern *qualifies* when the host's count passes (patterns.ts); that
 * can change at every dreaming run and writes nothing. A record is a *member* when it carries
 * `profile` and is live; membership changes only when a version is settled, and at once when the
 * person turns a habit down, says one outright, or a newer pattern replaces one; one a version settled
 * without, as the entry check had not read it, joins once it has (F39). What reaches the agent (the resident
 * block, Phase 3 PR-6) is read from the members, never from what merely qualifies.
 *
 * Each place a habit can apply has its own clock of data days (data-days.ts): everywhere (`global`,
 * per owner) and each project. A clock that has run SETTLE_DATA_DAYS data days since its last
 * version settles the next one: the qualifying patterns that apply there join, members that no
 * longer qualify leave, and members whose patterns now apply elsewhere move. Counts are brought up to
 * date then too, and only then, so the register stands still between versions. An entry's wording never
 * changes (F20): another wording is another habit, which may replace it.
 *
 * Nothing comes in on the count alone (I17, F20): the count says in how many sessions the records were said,
 * not that any of them said the whole of the line. What would join, or replace an entry, is named to
 * `ProfileContext.entry` and waits until the entry check (entry.ts) has read what each session really said.
 *
 * Everything here is pure: it returns plans, and `MemoryStore.applyProfileChange` is the one place
 * they are written, each change in exactly one event that names its kind and what it did.
 */

/** A clock settles a version once it has run this many data days since the last one. */
export const SETTLE_DATA_DAYS = 7;

export type ProfileEventKind = "profile_version" | "profile_change" | "profile_undo";
/** Events that change the register; undone by their members' standing only (I14, `undoStanding`). */
export const PROFILE_EVENT_KINDS: ReadonlySet<string> = new Set<ProfileEventKind>(["profile_version", "profile_change", "profile_undo"]);
/** What a profile event did. A version is named by (owner, applies, version); `dataDays` are the
 * first and last data days it covers. `removed` lists the members that left; those among them that
 * a newer pattern replaced are also in `replaced`. Counts brought up to date in the
 * same event are in its records, not in these lists. An undo (`profile_undo`) carries the identity of
 * the event it undid and what it put back (`added`), took out (`removed`) and moved back (`moved`). */
export interface ProfileHeader {
	owner: string;
	applies: Applies;
	version: number;
	dataDays?: [string, string];
	added: string[];
	removed: string[];
	moved: string[];
	replaced?: string[];
	/** Members that became, or on an undo stopped being, what the person said outright: only their
	 * `profile.basis` changed (T5 convention 8). Not in added, removed or moved. */
	rebased?: string[];
	/** On an undo: the replacements it took back, the record put back and the one that had replaced it. */
	replacedBy?: Record<string, string>;
	/** Shared by the events of one write filed in several scopes (T4 convention 18): a replacement whose
	 * records are in two scopes is undone whole across them. Absent on a write of one event. */
	change?: string;
}
/** Where one clock stands: its last version, and the last data day that version covered. */
export interface Clock {
	version: number;
	through: string;
	/** The probe (T8; design doc "T8 实现约定"): an inferred member of this clock in the block at its last
	 * settlement, and how many versions in a row it has been there since (one that went in at or since that
	 * settlement has none yet). */
	streak?: Record<string, number>;
	/** Inferred members of this clock taken out of the resident block for a while, and the day of the
	 * settlement that took each out. Metadata only: the record and the register are as they were. */
	probing?: Record<string, string>;
}
/** Per owner, per place a habit applies: its clock. Metadata `profile_state`; older releases ignore it. */
export interface ProfileState { version: 1; clocks: Record<string, Record<string, Clock>> }
export const emptyProfileState = (): ProfileState => ({ version: 1, clocks: {} });

const DAY = /^\d{4}-\d{2}-\d{2}$/u;
const validApplies = (a: unknown): a is Applies => typeof a === "string" && a.length <= 4096 && (a === GLOBAL || isPathScope(a));
const validClock = (c: unknown): c is Clock => !!c && typeof c === "object" && Number.isSafeInteger((c as Clock).version) && (c as Clock).version >= 1
	&& typeof (c as Clock).through === "string" && DAY.test((c as Clock).through);
/** Unreadable as a whole: undefined, and the clocks are recovered from history (`recoverClock`). */
export function parseProfileState(value: unknown): ProfileState | undefined {
	if (!value || typeof value !== "object") return undefined;
	const s = value as ProfileState;
	if (s.version !== 1 || !s.clocks || typeof s.clocks !== "object" || Array.isArray(s.clocks)) return undefined;
	for (const [owner, clocks] of Object.entries(s.clocks)) {
		if (!owner || !clocks || typeof clocks !== "object" || Array.isArray(clocks)) return undefined;
		for (const [applies, clock] of Object.entries(clocks)) if (!validApplies(applies) || !validClock(clock)) return undefined;
	}
	return s;
}
/** A clock's probe as stored, read wide: anything out of shape reads as nothing. */
export function probeOf(clock: Clock | undefined): { streak: Record<string, number>; probing: Record<string, string> } {
	const streak: Record<string, number> = {}, probing: Record<string, string> = {};
	const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
	if (plain(clock?.streak)) for (const [id, n] of Object.entries(clock.streak)) if (Number.isSafeInteger(n) && n >= 0) streak[id] = n;
	if (plain(clock?.probing)) for (const [id, day] of Object.entries(clock.probing)) if (typeof day === "string" && DAY.test(day)) probing[id] = day;
	return { streak, probing };
}
/** What a settlement does to its clock's probe (T8 conventions 1, 2), applied in the write to what is
 * stored then, not to what the plan read, as a probe may end between the two (`MemoryStore.endProbe`).
 * `members`: the clock's inferred members after the settlement that are in the block (not `awaiting`). One out on
 * probe stays out; one that was in at the last settlement counts one more version, and goes out on probe at
 * `every`, from `on`; one that went in at or since that settlement starts at none. Anything else stored is dropped. */
export function settleProbe(current: Clock | undefined, probe: NonNullable<ProfilePlan["probe"]>): Pick<Clock, "streak" | "probing"> {
	const { streak: was, probing: out } = probeOf(current);
	const streak: Record<string, number> = {}, probing: Record<string, string> = {};
	for (const id of probe.members) {
		if (out[id]) probing[id] = out[id]!;
		else if (probe.withdraw?.includes(id)) probing[id] = probe.on;
		else if (was[id] === undefined) streak[id] = 0;
		else if (was[id]! + 1 >= probe.every) probing[id] = probe.on;
		else streak[id] = was[id]! + 1;
	}
	return { ...(Object.keys(streak).length ? { streak } : {}), ...(Object.keys(probing).length ? { probing } : {}) };
}
/** A clock's probe once `plan` is written over `current`, the probe as stored then (T8 conventions 1, 2,
 * 10): settled at a version with the probe on; ended at a version with it off, as that version was
 * not in the block or not counted, and nothing is out on a probe that is off; as stored at a change
 * between versions, whose keys that are no longer this clock's inferred members are ignored on read
 * and dropped at the next version. Empty fields are left out. */
export function probeAfter(plan: Pick<ProfilePlan, "kind" | "probe">, current: Clock | undefined): Pick<Clock, "streak" | "probing"> {
	const { streak, probing } = plan.probe ? { streak: {}, probing: {}, ...settleProbe(current, plan.probe) } : plan.kind === "profile_version" ? { streak: {}, probing: {} } : probeOf(current);
	return { ...(Object.keys(streak).length ? { streak } : {}), ...(Object.keys(probing).length ? { probing } : {}) };
}
/** Why a member went out on probe at a version: `cadence`, in the resident block its run of versions (T8);
 * `set aside`, it would have left only because F17 set aside the sessions that showed it (F18). */
export type ProbeWhy = "cadence" | "set aside";
/** One member a version's write took out on probe, as the dream report names it (F17 convention 12 ②, rev 179). */
export interface ProbeOut { id: string; owner: string; applies: Applies; version: number; why: ProbeWhy }
/** The members `plan`'s write took out on probe: out after it (`after`, `probeAfter`) and not before (`before`,
 * the clock as stored then). Only a version with the probe on takes one out. */
export function wentOut(plan: Pick<ProfilePlan, "header" | "probe">, before: Clock | undefined, after: Pick<Clock, "probing">): ProbeOut[] {
	if (!plan.probe) return [];
	const { probing: was } = probeOf(before), { owner, applies, version } = plan.header;
	return Object.keys(after.probing ?? {}).filter((id) => !was[id]).sort()
		.map((id) => ({ id, owner, applies, version, why: plan.probe!.withdraw?.includes(id) ? "set aside" : "cadence" }));
}
/** The members out on probe: each clock's `probing` entries that are an inferred member of that clock
 * now (T8 convention 1: any other entry is ignored, and the clock's next settlement drops it). */
export function onProbe(state: ProfileState, get: (id: string) => DurableMemory | undefined): Map<string, { owner: string; applies: Applies; since: string }> {
	const found = new Map<string, { owner: string; applies: Applies; since: string }>();
	for (const [owner, clocks] of Object.entries(state.clocks)) for (const [applies, clock] of Object.entries(clocks)) {
		for (const [id, since] of Object.entries(probeOf(clock).probing)) {
			const m = get(id);
			if (m && member(m) && m.profile!.basis === "inferred" && m.profile!.applies === applies && ownerOf(m.scope) === owner) found.set(id, { owner, applies, since });
		}
	}
	return found;
}
/** A clock as its newest version event left it: when the state is lost, versions go on from there. */
export function recoverClock(headers: readonly ProfileHeader[], owner: string, applies: Applies): Clock | undefined {
	let best: Clock | undefined;
	for (const h of headers) if (h.owner === owner && h.applies === applies && h.dataDays && (!best || h.version > best.version))
		best = { version: h.version, through: h.dataDays[1] };
	return best;
}

const ids = (v: unknown): v is string[] => Array.isArray(v) && v.every((id) => typeof id === "string" && !!id && id.length <= 512) && new Set(v).size === v.length;
export function validHeader(h: unknown, kind: ProfileEventKind): h is ProfileHeader {
	if (!h || typeof h !== "object") return false;
	const p = h as ProfileHeader;
	if (typeof p.owner !== "string" || !p.owner || !validApplies(p.applies) || !Number.isSafeInteger(p.version) || p.version < 0) return false;
	if (!ids(p.added) || !ids(p.removed) || !ids(p.moved) || (p.replaced !== undefined && (!ids(p.replaced) || !p.replaced.every((id) => p.removed.includes(id))))) return false;
	if (new Set([...p.added, ...p.removed, ...p.moved]).size !== p.added.length + p.removed.length + p.moved.length) return false;
	if (p.rebased !== undefined && (!ids(p.rebased) || p.rebased.some((id) => p.added.includes(id) || p.removed.includes(id)))) return false;
	if (p.change !== undefined && !(typeof p.change === "string" && /^[0-9a-f]{1,64}$/u.test(p.change))) return false;
	if (p.replacedBy !== undefined && (kind !== "profile_undo" || !p.replacedBy || typeof p.replacedBy !== "object" || Array.isArray(p.replacedBy)
		|| !Object.entries(p.replacedBy).every(([back, by]) => p.added.includes(back) && typeof by === "string" && !!by && by.length <= 512))) return false;
	if (kind === "profile_version") return p.version >= 1 && Array.isArray(p.dataDays) && p.dataDays.length === 2
		&& p.dataDays.every((d) => typeof d === "string" && DAY.test(d)) && p.dataDays[0] <= p.dataDays[1];
	return p.dataDays === undefined;
}

const active = (m: DurableMemory): boolean => m.status === "provisional" || m.status === "confirmed";
/** What a record must be to hold `profile` as a member: a preference; an inferred one counted
 * (`habit`); one that applies to a project filed in a project (or the legacy scope it came from). */
const holds = (m: DurableMemory): boolean => !!m.profile && m.kind === "preference" && (m.profile.basis !== "inferred" || !!m.habit)
	&& (m.profile.applies === GLOBAL || isPathScope(m.scope) || m.scope === "legacy");
/** A member of the register: live, and carrying `profile` it can hold. A record an older release
 * edited out of shape (made a decision, say) keeps the field but is not a member: it is judged again
 * at its clock's next version like any record that release wrote. */
export const member = (m: DurableMemory): boolean => active(m) && holds(m);
/** An inferred member the person has not said again since it joined, in a session of a later day: in the profile, not in
 * the resident block yet. The one test for it (the block, the marks a dream sets, the probe, /memory profile and
 * /memory status). The count is brought up to date at versions, so it goes in from the version after they said it. One
 * said outright never waits, nor one they kept with an undo (`heldAt`): that is their word on it. */
export const awaiting = (m: DurableMemory): boolean => m.profile?.basis === "inferred" && !m.profile.heldAt
	&& (m.habit?.lastAt.slice(0, 10) ?? "") <= m.profile.since.slice(0, 10);
/** The report's name for the sessions `countsIn` held back, summed over patterns. */
export const HELD_BACK = "profile: sessions with the resident block, not counted without the person's words";
/** The report's name for a pattern that qualifies but rests on sessions that showed the block with no
 * record of the person's own words (`vouched`, F17 convention 5): it comes in once they say it. */
export const UNVOUCHED = "profile: joining after the resident block waits for the person's words";
/** What the report says of a member out on probe, by why it went out (`ProbeOut`). One that would have left
 * only because F17 set aside sessions that showed it with no words of the person's (F18, F17 convention 12) is
 * back on what they say while it is out (T8); if they say nothing, it leaves at its clock's next version. */
export const PROBE_WHY: Record<ProbeWhy, string> = {
	cadence: "after its run of versions in the resident block",
	"set aside": "instead of leaving, its recent evidence being from sessions that showed it without the person's own words",
};

/** Where a member holds: what makes a change to it a move. */
const placeOf = (m: DurableMemory): string => JSON.stringify([m.profile!.applies, ...(m.profile!.except ?? [])]);
/** What undoing a profile event compares and restores (I14): whether the record is live, its kind,
 * its entry in the register and what replaced it. Content, counts, sessions, confirmation and layer
 * are not compared and stay as they are now, so dreaming having counted a habit again since (a later
 * version, a restatement) does not stop the undo. Nor does the anchor of the person's undo of a later
 * version (`heldAt`): undoing the later version first is how an earlier one is reached. */
export const standingOf = (m: DurableMemory | null | undefined): string => {
	if (!m) return "none";
	const { heldAt: _held, ...entry } = m.profile ?? {};
	return JSON.stringify([active(m), m.kind, m.profile ? entry : null, m.supersededBy ?? null]);
};
/** `current` with its standing as it was in `before` (none: the event created it, so it goes). With
 * `heldAt`, an entry it keeps in the profile is held from then (convention 15). */
export function restoreStanding(current: DurableMemory, before: DurableMemory | null, heldAt?: string): DurableMemory {
	const { profile: _profile, supersededBy: _by, ...rest } = current;
	if (!before) return { ...rest, status: "forgotten", revision: current.revision + 1 };
	return { ...rest, kind: before.kind, status: active(before) === active(current) ? current.status : before.status,
		...(before.profile ? { profile: heldAt ? { ...before.profile, heldAt } : before.profile } : {}),
		...(before.supersededBy ? { supersededBy: before.supersededBy } : {}), revision: current.revision + 1 };
}
/** The records of one event that are undone together, in event order: each alone, except a record and
 * the one that replaced it in the same event (a replacement is undone whole or not at all). */
export function undoUnits(before: readonly (DurableMemory | null)[], after: readonly DurableMemory[]): string[][] {
	const ids = after.map((m) => m.id), root = new Map(ids.map((id) => [id, id]));
	const find = (id: string): string => { let r = id; while (root.get(r) !== r) r = root.get(r)!; return r; };
	for (const m of [...after, ...before]) if (m?.supersededBy && root.has(m.supersededBy) && root.has(m.id)) root.set(find(m.id), find(m.supersededBy));
	const units = new Map<string, string[]>();
	for (const id of ids) (units.get(find(id)) ?? units.set(find(id), []).get(find(id))!).push(id);
	return [...units.values()];
}
/** What an undo did to the register, under the identity of the event it undid; `replacedBy`, the
 * replacements it took back (the record put back, and what had replaced it). */
export function undoHeader(undone: ProfileHeader, was: readonly DurableMemory[], now: readonly DurableMemory[], replacedBy: Record<string, string>): ProfileHeader {
	const added: string[] = [], removed: string[] = [], moved: string[] = [], rebased: string[] = [];
	now.forEach((m, i) => {
		const prior = was[i]!;
		if (member(m) && !member(prior)) added.push(m.id);
		else if (!member(m) && member(prior)) removed.push(m.id);
		else if (member(m)) {
			if (placeOf(m) !== placeOf(prior)) moved.push(m.id);
			if (m.profile!.basis !== prior.profile!.basis) rebased.push(m.id);
		}
	});
	return { owner: undone.owner, applies: undone.applies, version: undone.version, added, removed, moved, ...(rebased.length ? { rebased } : {}),
		...(Object.keys(replacedBy).length ? { replacedBy } : {}) };
}

/** One event's worth of a plan: the records of one scope (an event is filed under one scope). */
export interface ProfileGroup { scope: string; changes: DurableMemory[]; expected: Map<string, number> }
/** A change to the register, written all or nothing. A version also moves its clock on, even when no
 * member changed: then it writes no event. */
export interface ProfilePlan {
	kind: ProfileEventKind;
	header: ProfileHeader;
	groups: ProfileGroup[];
	/** On a version: the clock after it. */
	clock?: Clock;
	/** Members whose counts were brought up to date (not a membership change). */
	updated: number;
	/** The habits a replacement here carries out: their patterns leave the list once the plan is
	 * written, and stay if it is not (convention 17). */
	retire?: string[];
	/** On a version, with the probe on: the clock's inferred members after it that are in the block, the versions
	 * in a row that take one out on probe, and the day (`settleProbe`). `withdraw`: members that go out on probe at this
	 * version instead of leaving (F18). */
	probe?: { every: number; members: string[]; on: string; withdraw?: string[] };
}

export interface ProfileContext {
	byId: ReadonlyMap<string, DurableMemory>;
	/** Sessions that are not the person's own (`MemoryStore.notOwnSessions`). */
	notOwn: ReadonlySet<string>;
	/** The sessions the person disowned, and when (`MemoryStore.disownedSessions`): when what a habit said
	 * outright rests on was taken away (T5 convention 4). */
	disowned?: ReadonlyMap<string, string>;
	/** The clocks habits are counted by (data-days.ts). */
	book: DayBook;
	/** The sessions a newly inferred habit counts (`MemoryStore.knownSessions`, F44); missing: all. */
	known?: { since: string; sessions: ReadonlySet<string> };
	now: number;
	runId: string;
	blocked: (scope: string, text: string) => boolean;
	/** The person undid dreaming's change to this record and it has not changed since. */
	reverted: (m: DurableMemory) => boolean;
	/** When a record last came to stand for less, as `standing` ranks it (`MemoryStore.droppedAt`): when the person turned
	 * it down, also by an undo, which leaves the record's own date as it was. */
	droppedAt?: (id: string, standing: (m: DurableMemory | null | undefined) => number) => string | undefined;
	/** What a record said before the person put it right (`MemoryStore.putRight`). */
	putRight?: (id: string) => readonly string[];
	/** Habits on: patterns may join. Off: the register only loses, moves and recounts what it holds. */
	join: boolean;
	/** Where each clock stands (`MemoryStore.profileState`). */
	clocks: (owner: string, applies: Applies) => Clock | undefined;
	/** Something in dreaming's own state had to be set right: for the run's report. */
	warn?: (line: string) => void;
	/** The patterns (keys) the fast lane reads (T5 convention 3): the statements of the person's own (`Pattern.own`, F43), and
	 * the entries one of them says again. */
	lasting?: ReadonlySet<string>;
	/** Versions in a row in the resident block that take an inferred member out on probe (T8); 0 or
	 * missing: no probe, nothing counted (also when habits or the resident block is off). */
	probeEvery?: number;
	/** What each session's resident block showed (`MemoryStore.residentShown`, F17): in those sessions a
	 * summary's records count for a line shown there only with the person's own words found there
	 * (`countsIn`), and a pattern resting on such sessions comes in only on at least one record of the
	 * person's words (`vouched`). Missing: no session is held back. */
	shown?: Shown;
	/** The entry check (F20): `ask` is told each pattern that would come in, become what the person said
	 * outright, or replace an entry, but has not been judged on what it now rests on; it waits, and what it
	 * would replace stays. `confirmed`: the older records (ids) the check called replaced, whose claims in
	 * `replaced` hold. `late`: the patterns (keys) a version settled without, as the check had not read them (F39);
	 * `moved`: whether the person acted on what a pattern rests on while the check was answered. Null: nothing is checked, for tests of the rest alone and for runs of the rules as they were. */
	entry: { ask: (a: Asked) => void; confirmed: ReadonlySet<string>; late?: ReadonlySet<string>; moved?: (p: Pattern) => boolean } | null;
}
/** A pattern the entry check is asked about. `said`: as what the person said outright; `fixed`: it is in the
 * profile already, so its wording stands; `claims`: the keys of the entries it is said to replace; `due`: a version
 * settles without it, for want of the check alone (F39). */
export interface Asked { pattern: Pattern; id: string; count: Count; said: boolean; fixed: boolean; claims: string[]; due?: true }

/** How a habit record stands: in the profile, only live, or neither. */
const rank = (m: DurableMemory | null | undefined): number => !m || !active(m) || !m.habit ? 0 : member(m) ? 2 : 1;
/** How a record of the person's own words stands. */
const spoken = (m: DurableMemory | null | undefined): number => !!m && active(m) && stated(m) ? 1 : 0;
/** The person turned the pattern down, at `when`: only what they say outright after that brings it back (I7, T5
 * convention 3). What the check made of it goes too: they turned the line down as it stood, so it is asked about anew. */
function dismiss(p: Pattern, when: string): void {
	p.state = "dismissed"; p.dismissedAt = when; p.dismissedOn = when.slice(0, 10);
	delete p.check; delete p.holds;
}
/** Back, on what the person said since they turned it down (`Count.before`). */
function back(p: Pattern): void {
	const from = turnedDownFrom(p);
	p.state = undefined; delete p.dismissedOn;
	if (from) p.dismissedAt = from;
}
/** What the person did to a habit record. Forgetting it, undoing it or marking it wrong took it
 * out with their own event, and a correction made it their own statement (`act`): the pattern is
 * turned down, and not written again unless they say it outright later. Taking that back brings the
 * pattern back, with no event.
 * (`/memory notmine` takes only records filed as the person's words, so never a habit record; what
 * a habit said outright rests on is judged in `planProfile`.) */
export function turnDown(state: HabitState, ctx: Pick<ProfileContext, "byId" | "reverted" | "droppedAt" | "now">): void {
	const now = new Date(ctx.now).toISOString();
	for (const p of state.patterns) {
		const existing = ctx.byId.get(habitId(p.owner, p.key));
		// A list put back from the records does not know when (`restorePatterns`).
		if (p.state === "dismissed" && !turnedDownFrom(p)) p.dismissedOn = ((existing && (ctx.droppedAt?.(existing.id, rank) ?? existing.updatedAt)) ?? now).slice(0, 10);
		if (!existing) continue;
		const out = !active(existing) || !existing.habit;
		if (out && p.state !== "dismissed" && (active(existing) || p.state !== "expired")) {
			dismiss(p, ctx.droppedAt?.(existing.id, rank) ?? now); p.dismissedRev = existing.revision;
		}
		// Turned down again after they took that back, and no dream came in between: from the last time.
		if (p.state === "dismissed" && !member(existing) && p.dismissedRev !== existing.revision) {
			const last = ctx.droppedAt?.(existing.id, rank);
			if (last && last > turnedDownFrom(p)!) dismiss(p, last);
			p.dismissedRev = existing.revision;
		}
		if (out) continue;
		// Back in the profile (an undone forget or correction): the person took the turning down back.
		// A habit record live but out of the profile is one whose joining they undid: still turned down.
		// It rests on what it did: a record in the same words was forgotten with it, and a run since left that one out.
		if (p.state === "dismissed" && member(existing) && !ctx.reverted(existing)) {
			p.state = undefined; delete p.dismissedOn; delete p.dismissedAt; delete p.dismissedRev;
			// Not on what the person said in the place of some of it, where a line of its own was made of that meanwhile (K110).
			const cites = existing.habit!.cites, lines = state.patterns.filter((q) => { const line = q !== p && ctx.byId.get(habitId(q.owner, q.key)); return line && member(line) && line.profile!.basis === "explicit"; });
			const other = (id: string) => { const now = follow(id, ctx.byId).now?.id; return !!now && !cites.includes(now) && lines.some((q) => q.cites.includes(now)); };
			p.cites = [...new Set([...cites, ...p.cites])].filter((id) => !other(id));
		}
		// The entry's wording is the line's, from the day it came in (F20 convention 2): also what the habit call is shown.
		if (member(existing) && p.state !== "dismissed" && existing.content.length <= MAX_CLAIM_CHARS) p.statement = existing.content;
	}
}

/** The plans one dreaming run makes, in the order they are to be written: the person's own turning
 * down of a habit first, then replacements, then the versions that are due. Patterns are marked as a
 * side effect (dismissed, expired) and the list is pruned. */
export function planProfile(state: HabitState, replaced: ReadonlyMap<string, Replacing>, ctx: ProfileContext,
	setAside: Record<string, number> = {}): ProfilePlan[] {
	const at = new Date(ctx.now).toISOString(), today = at.slice(0, 10);
	const plans: ProfilePlan[] = [];
	const aside = (why: string) => { setAside[why] = (setAside[why] ?? 0) + 1; };
	// A pattern waiting for the person's words is reported once, whichever way it would have come in.
	const waiting = new Set<string>();
	const waits = (id: string) => { if (!waiting.has(id)) { waiting.add(id); aside(UNVOUCHED); } };
	// 1. What the person did to a habit record.
	turnDown(state, ctx);

	// Every pattern counted before anything is judged on it. A pattern claimed to replace another, in this run
	// or earlier, counts a session that showed the older line as that line would (F17 convention 3).
	const replacing = new Map<string, string[]>();
	const claimed = (oldId: string, newId: string) => { const olds = replacing.get(newId) ?? []; if (!olds.includes(oldId)) olds.push(oldId); replacing.set(newId, olds); };
	for (const [oldId, newId] of Object.entries(state.replaced ?? {})) claimed(oldId, newId);
	for (const [older, { owner, by }] of replaced) claimed(habitId(owner, older), habitId(owner, by));
	const patternOf = new Map<string, Pattern>(), counts = new Map<string, Count>();
	// What each counts as inferred (F44): in a store an older release wrote, only the sessions known to tell the person
	// from a program. Everything it was said in for what they said outright, and for a line in before that was known.
	const inferred = new Map<string, Count>();
	const allCount = (m: DurableMemory | undefined): boolean => !ctx.known || (!!m && member(m) && (m.profile!.basis === "explicit" || m.profile!.since < ctx.known.since));
	// `blocked` false: counted as if no session had shown the block (F18 asks whether F17 alone takes a member out).
	const countOf = (p: Pattern, blocked = true, known?: ReadonlySet<string>): Count => {
		const existing = ctx.byId.get(habitId(p.owner, p.key));
		// A member the person kept as it was (an undone exit or move) is counted from then on (convention 15).
		const held = existing && member(existing) && existing.profile!.heldAt ? { at: existing.profile!.heldAt, applies: existing.profile!.applies } : undefined;
		// Counting rewrites what a pattern cites, which only the count of everything may.
		const count = countPattern(known ? { ...p } : p, ctx.byId, ctx.notOwn, ctx.book, held, ctx.shown && blocked ? { shown: ctx.shown, replaces: replacing.get(habitId(p.owner, p.key)) } : undefined, known);
		// The replacements the person undid stay with the record whatever is counted.
		const { holds, ...habit } = count.habit, read = Object.entries(holds ?? {}).filter(([cid]) => settledOn(cid));
		return { ...count, habit: { ...habit, ...(read.length ? { holds: Object.fromEntries(read) } : {}), ...(existing?.habit?.kept ? { kept: existing.habit.kept } : {}) } };
	};
	// What each pattern cited before this count (counting keeps only what still stands): what a habit said
	// outright rested on since its last version is found there once the person takes it away (convention 4).
	const citedBefore = new Map(state.patterns.map((p) => [habitId(p.owner, p.key), { cites: [...p.cites], words: { ...p.words } }]));
	/** A line as it rested before this count: on what its record names, and on what its pattern took in since. */
	const before = (m: DurableMemory): { rests: string[]; line: DurableMemory } => { const was = citedBefore.get(m.id);
		return { rests: [...new Set([...m.habit!.cites, ...was?.cites ?? []])], line: { ...m, habit: { ...m.habit!, words: { ...m.habit!.words, ...was?.words } } } }; };
	/** Whether the check has read what the person said in the place of a record a line rests on (`Pattern.holds`): until it has, it may be a change of mind. */
	const settledOn = (id: string): boolean => { const by = follow(id, ctx.byId).now?.id;
		return !ctx.entry || !by || !state.patterns.some((q) => q.own && q.state !== "dismissed" && q.cites.includes(by) && !q.check?.heard?.includes(latest(by, ctx))); };
	const recount = (p: Pattern): void => {
		const id = habitId(p.owner, p.key), count = countOf(p);
		patternOf.set(id, p); counts.set(id, count);
		inferred.set(id, allCount(ctx.byId.get(id)) ? count : countOf(p, true, ctx.known!.sessions));
	};
	for (const p of state.patterns) recount(p);
	// Sessions of a pattern's records that did not count because the resident block may have put the words
	// there (F17): reported, so a long-standing habit that stops being renewed can be traced to it.
	const heldBack = [...counts.values()].reduce((n, c) => n + (c.heldBack ?? 0), 0);
	if (heldBack) setAside[HELD_BACK] = (setAside[HELD_BACK] ?? 0) + heldBack;
	const lasting = ctx.lasting ?? new Set<string>();
	/** What the entry check says of a pattern coming in, as said outright or as inferred: `ask`, it rests on something
	 * the check has not read. Judged once on the same words and the same evidence: only another session, or another
	 * statement of the person's, is asked about, so no line gets in by being asked often enough (F20 convention 4). */
	const cleared = (p: Pattern, count: Count, said: boolean): "yes" | "no" | "ask" => {
		if (!ctx.entry) return "yes";
		const c = p.check;
		if (said) {
			if (c?.says && count.basisSaid.includes(c.says.session)) return "yes";
			return count.basis.some((id) => !c?.heard?.includes(latest(id, ctx))) ? "ask" : "no";
		}
		if (!c?.yes) return "ask";
		const sessions = [...count.said], whole = new Set(c.yes), part = new Set(c.part);
		const unread = sessions.some(([s]) => !whole.has(s) && !part.has(s));
		// Both gates (I17): the sessions that say it, whole or in part, make a habit, and enough of them say the whole.
		const days = (of: (s: string) => boolean): string[] => sessions.filter(([s]) => of(s)).map(([, day]) => day);
		const inPart = days((s) => part.has(s));
		const opens = (says: (s: string) => boolean): boolean => enough([...days(says), ...inPart]) && wholly(days(says), inPart.length);
		// Not even if every session still to be read said the whole of it.
		if (!opens((s) => !part.has(s))) return "no";
		if (c.under !== undefined) {
			// Only a case of an entry that is still there; once that one has left, what this is by itself is asked again.
			const over = ctx.byId.get(habitId(p.owner, c.under));
			return unread || !over || !member(over) ? "ask" : "no";
		}
		return opens((s) => whole.has(s)) ? "yes" : unread ? "ask" : "no";
	};
	const asked = new Map<string, Asked>();
	const ask = (id: string, said: boolean, claim?: string, due?: true) => {
		const existing = ctx.byId.get(id);
		const a = asked.get(id) ?? asked.set(id, { pattern: patternOf.get(id)!, id, count: inferred.get(id)!, said: false, fixed: !!existing && member(existing), claims: [] }).get(id)!;
		a.said ||= said;
		if (a.said) a.count = counts.get(id)!;
		if (due) a.due = true;
		if (claim !== undefined && !a.claims.includes(claim)) a.claims.push(claim);
	};
	/** About one of the four things a profile holds (T5 convention 6): both ways in as inferred ask for it. What the
	 * person laid down themselves comes in whatever the habit call takes it to be about (F43). */
	const holdable = (p: Pattern): boolean => !!p.category && PROFILE_CATEGORIES.has(p.category);
	/** Said outright, as this run reads it (T5 convention 3): it rests on the person's own words that
	 * still stand (I5), and it is not already past its exit line. One the person turned down, only on what they said after they did;
	 * a member the person kept as it was with an undo (`heldAt`), only on what they said after that day
	 * (convention 8, as convention 15: else undoing its becoming theirs would not hold). */
	const outright = (id: string): boolean => {
		const p = patternOf.get(id), count = counts.get(id);
		if (!p || !count || !lasting.has(p.key) || !count.basis.length || count.standing.gone) return false;
		// Read by the check, and no words of theirs make it a rule.
		if (cleared(p, count, true) === "no") return false;
		const kept = ctx.byId.get(id), heldOn = kept && member(kept) ? kept.profile!.heldAt?.slice(0, 10) : undefined;
		if (heldOn && !(count.basisLast && count.basisLast > heldOn)) return false;
		return p.state !== "dismissed" || !count.before;
	};

	// 2. Replacements the model claimed: this run's, and earlier ones still waiting (`state.replaced`).
	// A claim is only that until it is carried out, so the table is dreaming's working state. The newest
	// claim wins and the table never has a cycle (two habits flipping back and forth would otherwise
	// both leave). What the person said outright, or says outright in this run, is replaced only by what
	// they said outright (I6), judged first, whatever record carries the older one; the claim is dropped,
	// so the older one can become theirs in this run (T5 convention 9). A claim whose newer pattern
	// the person turned down, or that has left the list, no longer holds. A claim is judged before it is
	// used and touches no pattern until it is carried out (convention 17): the older pattern stays in
	// the list and is counted as before while it waits, so a claim set aside loses nothing it was shown.
	// Only a pattern no record stands on yet goes at once when it is replaced.
	const pending = new Map<string, string>(), beside = new Map<string, string[]>();
	const claim = (oldId: string, newId: string) => {
		pending.set(oldId, newId);
		for (let id = newId, hops = 0; pending.has(id) && hops <= pending.size; hops++) {
			const next = pending.get(id)!;
			if (next === oldId) { pending.delete(id); break; }
			id = next;
		}
	};
	// The saved claims go through the same rule, so a damaged table (a habit replacing itself, a
	// cycle) is set right rather than refused every run.
	const saved = Object.entries(state.replaced ?? {});
	for (const [oldId, newId] of saved) claim(oldId, newId);
	if (pending.size !== saved.length) ctx.warn?.(`habits: replacement list repaired, ${saved.length - pending.size} entr${saved.length - pending.size === 1 ? "y" : "ies"} dropped`);
	const listedAt = () => new Map(state.patterns.map((p) => [habitId(p.owner, p.key), p]));
	const explicit = (m: DurableMemory | undefined): boolean => !!m && active(m) && m.profile?.basis === "explicit";
	const INFERRED_FOR_EXPLICIT = "profile: inferred cannot replace explicit", UNDONE_BY_PERSON = "profile: replacement the person undid";
	let listed = listedAt();
	for (const [older, { owner, by, beside: others }] of replaced) {
		if (others) beside.set(habitId(owner, older), others.map((key) => habitId(owner, key)));
		const oldId = habitId(owner, older), newId = habitId(owner, by), old = ctx.byId.get(oldId);
		// A claim that does not hold is not kept with the newer pattern to be made again.
		const forget = () => { const claims = listed.get(newId)?.check?.claims; if (claims) delete claims[older]; };
		if ((explicit(old) || outright(oldId)) && !outright(newId)) { aside(INFERRED_FOR_EXPLICIT); forget(); continue; }
		if (old && active(old) && old.habit) {
			// The model's claim takes an entry out before the newer one is in, so it is asked about as soon as it is
			// made, whether or not the newer one qualifies (F20 convention 4). Until it is called a change of mind it
			// changes nothing. Judged once on the same sessions; it is asked again when another one says the newer.
			if (ctx.entry && !ctx.entry.confirmed.has(oldId)) {
				const newer = listed.get(newId), judged = newer?.check?.claims?.[older];
				if (old.habit.kept?.includes(newId)) { aside(UNDONE_BY_PERSON); forget(); continue; }
				if (!newer || newer.state === "dismissed" || !ctx.join) continue;
				// No session counts for the newer one yet (F17 may hold them all back), or only ones already judged:
				// there is nothing to ask, and the claim stays with it.
				const theirs = outright(newId);
				if ([...(theirs ? counts : inferred).get(newId)!.said.keys()].every((s) => judged?.includes(s))) {
					if (!judged) ((newer.check ??= {}).claims ??= {})[older] = [];
					continue;
				}
				ask(newId, theirs, older);
				continue;
			}
			claim(oldId, newId); continue;
		}
		// A candidate no live record stands on is replaced at once, as there is nothing to carry out;
		// unless the newer one was turned down or is not listed.
		const newer = listed.get(newId), p = listed.get(oldId);
		if (!newer || newer.state === "dismissed" || !p || p.state === "dismissed") continue;
		// A statement of the person's own would be made a candidate again of its record, so it is settled as no rule instead.
		if (p.own) p.check = { heard: heardOf(p.cites, ctx) }; else state.patterns = state.patterns.filter((q) => q !== p);
	}
	for (const [oldId, newId] of pending) {
		const old = ctx.byId.get(oldId);
		// One that took the place of several lines takes one a run: the rest was settled then, when it was said outright (K92).
		if ((explicit(old) || outright(oldId)) && !outright(newId) && !(state.replaced?.[oldId] === newId && explicit(ctx.byId.get(newId)))) { aside(INFERRED_FOR_EXPLICIT); pending.delete(oldId); }
		else if (!old || !active(old) || !old.habit) pending.delete(oldId);
		// The person undid this very replacement: the claim is not made again (convention 15).
		else if (old.habit.kept?.includes(newId)) { aside(UNDONE_BY_PERSON); pending.delete(oldId); }
	}
	listed = listedAt();
	for (const [oldId, newId] of pending) if (!listed.has(newId) || listed.get(newId)!.state === "dismissed") pending.delete(oldId);
	if (pending.size) state.replaced = Object.fromEntries(pending); else delete state.replaced;

	const touched = new Set<string>();
	/** Each record as the plans so far leave it. */
	const planned = new Map<string, DurableMemory>();
	const versionOf = (owner: string, applies: Applies) => ctx.clocks(owner, applies)?.version ?? 0;
	const change = (header: Omit<ProfileHeader, "owner" | "version"> & { owner: string }, records: [DurableMemory, DurableMemory | undefined][]): ProfilePlan => {
		const groups = new Map<string, ProfileGroup>();
		for (const [next] of records) planned.set(next.id, next);
		for (const [next, prior] of records) {
			const g = groups.get(next.scope) ?? groups.set(next.scope, { scope: next.scope, changes: [], expected: new Map() }).get(next.scope)!;
			g.changes.push(next);
			if (prior && active(prior)) g.expected.set(prior.id, prior.revision);
			// Its words are mostly those of the record it rests on: not written once that one is gone (F43).
			if (active(next) && next.profile?.basis === "explicit") for (const r of next.habit!.cites.map((id) => ctx.byId.get(id)!)) if (active(r)) g.expected.set(r.id, r.revision);
			touched.add(next.id);
		}
		return { kind: "profile_change", header: { ...header, version: versionOf(header.owner, header.applies) }, groups: [...groups.values()], updated: 0 };
	};
	const disownedAt = ctx.disowned ?? new Map<string, string>(), standsFor = (id: string) => saysStill(id, (rid) => ctx.byId.get(rid));
	let down: Map<string, { gone: DurableMemory[]; inUse: DurableMemory[] }> | undefined;
	/** The projects a line for everywhere does not hold in (`Profile.except`): those where the person has turned down all they
	 * had said of it there, until something there says it again. `rests`: what it rests on now; `also`: where another line stands in its place. */
	const exceptOf = (m: DurableMemory, rests: readonly string[], also: readonly string[] = []): string[] => {
		if (ownerOf(m.scope) !== "local") return [];
		const now = new Set(rests.map((id) => ctx.byId.get(id)?.scope)), there = new Map<string, boolean>();
		const was = before(m);
		for (const r of new Set(was.rests.map(standsFor))) {
			if (!r || !isPathScope(r.scope)) continue;
			const taken = takenFrom(r, was.line, ctx.byId, ctx.notOwn, disownedAt);
			there.set(r.scope, there.get(r.scope) !== false && !!taken && taken > (m.profile!.heldAt ?? ""));
		}
		// Also by a record it never rested on, as they took it back or put it right before dreaming came to it.
		if (!down) {
			down = new Map();
			for (const r of ctx.byId.values()) if (!r.habit && isPathScope(r.scope)) {
				const { gone, inUse } = down.get(r.scope) ?? down.set(r.scope, { gone: [], inUse: [] }).get(r.scope)!;
				const back = active(r) ? undefined : standsFor(r.id) === r && tookBack(r, ctx.notOwn, disownedAt);
				if (active(r)) inUse.push(r); else if (back) gone.push({ ...r, updatedAt: back });
				// Also what it said before they put it right, though they forgot it after that, or said again what they put there.
				if (stated(r) && back !== false && (r.evidence!.basis === "manual_correction" || (r.suppressedHashes?.length && r.evidence!.at !== r.createdAt))) for (const content of ctx.putRight?.(r.id) ?? []) if (content !== r.content) gone.push({ ...r, content, updatedAt: r.evidence!.at });
			}
		}
		for (const [scope, { gone, inUse }] of down) if (!now.has(scope) && !there.has(scope)
			&& turnedDownThere(m, gone.filter((r) => r.updatedAt > (m.profile!.heldAt ?? "")), inUse)) there.set(scope, true);
		return [...new Set([...m.profile!.except ?? [], ...also, ...[...there].filter(([, taken]) => taken).map(([scope]) => scope)])].filter((scope) => !now.has(scope)).sort();
	};
	/** A member with its count brought up to date: what it rests on, where it holds and where it does not. */
	const upToDate = (m: DurableMemory, count: Count, applies: Applies, also?: readonly string[]): DurableMemory => {
		const { except: _was, ...profile } = m.profile!, except = applies === GLOBAL ? exceptOf(m, count.habit.cites, also) : [];
		return { ...m, habit: count.habit, profile: { ...profile, applies, ...(except.length ? { except } : {}) }, revision: m.revision + 1 };
	};
	/** A member that becomes what the person said outright: its basis changes, and its habit is counted now,
	 * so it names what it rests on (basis records first; T5 convention 8). */
	const rebased = (m: DurableMemory, count: Count): DurableMemory => { const next = upToDate(m, count, m.profile!.applies); return { ...next, profile: { ...next.profile!, basis: "explicit" } }; };
	/** A pattern coming in (`joining`), and where it does not hold from the start. */
	const entering = (p: Pattern, count: Count, existing: DurableMemory | undefined, profile: Profile): DurableMemory | undefined => {
		const joined = joining(p, count, existing, profile, ctx, at), except = joined && profile.applies === GLOBAL ? exceptOf(joined, count.habit.cites, existing?.profile?.except) : [];
		return joined && except.length ? { ...joined, profile: { ...profile, except } } : joined;
	};
	const countNow = (m: DurableMemory): Count | undefined => (m.profile?.basis === "explicit" ? counts : inferred).get(m.id);
	const placesOf = (count: Count | undefined): Set<string> => new Set((count?.habit.cites ?? []).map((id) => ctx.byId.get(id)!.scope).filter(isPathScope));
	/** The projects in which another line takes the place of this one, and those in which it stays: what the person says in one
	 * project is about that one, and this line rests on what they said in others, where they have not said the other (K86).
	 * Undefined: it is replaced altogether. */
	const partly = (old: DurableMemory, newId: string): { there: string[]; stays: string[] } | undefined => {
		if (!member(old) || !patternOf.has(old.id) || !patternOf.has(newId)) return undefined;
		const where = (id: string): string[] => { const current = ctx.byId.get(id), count = (outright(id) ? counts : inferred).get(id), to = current && member(current) ? current.profile!.applies : count!.applies;
			return to === GLOBAL ? [...placesOf(count)] : [to]; };
		const there = [...new Set([newId, ...(beside.get(old.id) ?? []).filter((id) => patternOf.has(id) && outright(id))].flatMap(where))], stays = [...placesOf(countNow(old))].filter((scope) => !there.includes(scope));
		return stays.length ? { there, stays } : undefined;
	};
	/** That line as it goes on, without what it rested on there. What still stands of it there is settled as no rule: it would be
	 * asked about for itself again. */
	const without = (old: DurableMemory, scopes: readonly string[]): DurableMemory => {
		const p = patternOf.get(old.id)!, there = p.cites.filter((id) => scopes.includes(ctx.byId.get(id)?.scope ?? ""));
		p.cites = p.cites.filter((id) => !there.includes(id));
		if (p.holds) { p.holds = p.holds.filter((id) => !there.includes(id)); if (!p.holds.length) delete p.holds; }
		recount(p);
		for (const r of there.map((id) => ctx.byId.get(id)!)) if (active(r) && stated(r)) {
			const settled: Pattern = { key: newPatternKey(), owner: p.owner, own: true, statement: r.content, cites: [r.id], check: { heard: heardOf([r.id], ctx) } };
			state.patterns.push(settled); recount(settled);
		}
		return placed(old, countNow(old)!, scopes);
	};
	const differs = (next: DurableMemory, was: DurableMemory): boolean => placeOf(next) !== placeOf(was) || JSON.stringify(next.habit) !== JSON.stringify(was.habit);
	/** A line as it holds from now on: in the one project it still rests on, or everywhere but where it was turned down. */
	const placed = (m: DurableMemory, count: Count, also?: readonly string[]): DurableMemory => {
		const next = upToDate(m, count, m.profile!.applies, also);
		if (!next.profile!.except || placeOf(next) === placeOf(m) || count.applies === GLOBAL) return next;
		const { except: _none, ...profile } = next.profile!;
		return { ...next, profile: { ...profile, applies: count.applies, version: versionOf(ownerOf(m.scope), count.applies) } };
	};

	// Carried out at once when the newer one qualifies (or was said outright), or is already a member
	// (then only the older one leaves, and the newer one becomes what was said outright if it was;
	// where it applies is its clock's to settle). Until then the older one stays, and leaves at its
	// next version as replaced.
	for (const [oldId, newId] of pending) {
		const old = ctx.byId.get(oldId)!;
		if (touched.has(oldId) || touched.has(newId) || ctx.reverted(old)) continue;
		const part = partly(old, newId), current = ctx.byId.get(newId);
		// Carried out in an earlier run.
		if (part && part.there.every((scope) => (old.profile!.applies === GLOBAL ? old.profile!.except?.includes(scope) : old.profile!.applies !== scope) && !placesOf(countNow(old)).has(scope))
			&& current && member(current) && (current.profile!.applies !== GLOBAL || part.stays.every((scope) => current.profile!.except?.includes(scope)))) {
			pending.delete(oldId); delete state.replaced![oldId];
			if (!pending.size) delete state.replaced;
			continue;
		}
		const owner = ownerOf(old.scope), p = patternOf.get(newId)!, said = outright(newId), count = (said ? counts : inferred).get(newId)!;
		// With all it rested on by now: none of that is asked about for itself again (`carryStated`).
		const gone = { ...old, habit: counts.get(oldId)?.habit ?? old.habit!, status: "forgotten" as const, revision: old.revision + 1, supersededBy: newId };
		if (current && member(current)) {
			const rebase = said && current.profile!.basis !== "explicit" && !ctx.reverted(current) && cleared(p, count, true) === "yes";
			if (part) {
				const next = without(old, part.there), other = current.profile!.applies === GLOBAL ? upToDate(current, countNow(current)!, GLOBAL, part.stays) : current;
				const records: [DurableMemory, DurableMemory][] = differs(next, old) ? [[next, old]] : [], newer = rebase ? { ...other, habit: count.habit, profile: { ...other.profile!, basis: "explicit" as const }, revision: current.revision + 1 } : other;
				if (rebase || differs(newer, current)) records.push([newer, current]);
				plans.push(change({ owner, applies: old.profile!.applies, added: [], removed: [], moved: records.filter(([now, was]) => placeOf(now) !== placeOf(was)).map(([m]) => m.id), ...(rebase ? { rebased: [newId] } : {}) }, records));
				continue;
			}
			// Carrying a replacement out takes the older pattern out of the list with it, once it is written.
			plans.push({ ...change({ owner, applies: member(old) ? old.profile!.applies : current.profile!.applies, added: [], removed: [oldId], moved: [], replaced: [oldId],
				...(rebase ? { rebased: [newId] } : {}) }, rebase ? [[gone, old], [rebased(current, count), current]] : [[gone, old]]), retire: [oldId] });
			continue;
		}
		if (!ctx.join || !(said || (count.pass && holdable(p)))) continue;
		if (!said && count.unvouched) { waits(newId); continue; }
		const may = cleared(p, count, said);
		if (may !== "yes") { if (may === "ask") ask(newId, said); continue; }
		const joined = entering(p, count, current, { basis: said ? "explicit" : "inferred", applies: count.applies, version: versionOf(owner, count.applies), since: at });
		if (!joined) continue;
		back(p);
		if (part) {
			const next = without(old, part.there), except = count.applies === GLOBAL ? [...new Set([...joined.profile!.except ?? [], ...part.stays])].sort() : [];
			plans.push(change({ owner, applies: count.applies, added: [newId], removed: [], moved: placeOf(next) !== placeOf(old) ? [oldId] : [] },
				[...(differs(next, old) ? [[next, old] as [DurableMemory, DurableMemory]] : []), [except.length ? { ...joined, profile: { ...joined.profile!, except } } : joined, current]]));
			continue;
		}
		plans.push({ ...change({ owner, applies: count.applies, added: [newId], removed: [oldId], moved: [], replaced: [oldId] }, [[gone, old], [joined, current]]), retire: [oldId] });
	}

	// What was said outright no longer resting on anything the person said (T5 convention 4). When what
	// they did took it away, it leaves now and is turned down, in its own event; a replacement carried
	// out above came first. Its habit is left as it was, so the event shows what it rested on. One the
	// person kept with an undo (`heldAt`) leaves only for what they did after that; what they did before
	// it is theirs to have kept, and is not reported (convention 15). One that came back after they turned it
	// down rests on what they said since, not on what they had said before.
	for (const p of state.patterns) {
		const id = habitId(p.owner, p.key), m = ctx.byId.get(id), count = counts.get(id)!;
		if (!m || !member(m) || m.profile!.basis !== "explicit" || !m.habit || touched.has(id) || (count.basis.length && !count.before) || ctx.reverted(m)) continue;
		const was = before(m), former = was.rests.map((cid) => ctx.byId.get(cid)).filter((r): r is DurableMemory => !!r && (turnedDown(r, ctx.notOwn) || saysElseThan(r, was.line)));
		// A correction they took back: when they did, as the history tells.
		const standing = (r: DurableMemory | null | undefined) => (r && was.line.habit!.words![r.id] === wordsNow(r) ? 1 : 0);
		const act = former.map((r) => turnedDown(r, ctx.notOwn) ? turnedDownAt(r, disownedAt) : r.evidence?.basis === "manual_correction" ? r.evidence.at : ctx.droppedAt?.(r.id, standing) ?? at).sort().at(-1);
		if (m.profile!.heldAt && (!act || act <= m.profile!.heldAt)) continue;
		if (!act) { if (!count.basis.length) ctx.warn?.(`profile: ${id} was said outright and rests on nothing the person said, kept as it is`); continue; }
		plans.push(change({ owner: ownerOf(m.scope), applies: m.profile!.applies, added: [], removed: [id], moved: [] },
			[[{ ...m, status: "forgotten", revision: m.revision + 1 }, m]]));
		dismiss(p, [act, ...former.map((r) => ctx.droppedAt?.(r.id, spoken) ?? "")].sort().at(-1)!);
	}

	// A line that goes on though the person did something about what it rested on since it was last gone over: they turned it down in
	// one project of several (K86), said it again in other words, which learning put in its place, or said something else
	// once (K88, K89). It is brought up to date now, as what it rests on tells what a session is shown (`takenBack`). Not
	// while the check still has to say what the newer words are to it, nor when nothing is left: then it leaves, or is asked about;
	// nor one that is to leave by its count, which its version settles.
	for (const p of state.patterns) {
		const id = habitId(p.owner, p.key), m = ctx.byId.get(id);
		if (!m || !member(m) || !m.habit || touched.has(id) || pending.has(id) || p.state === "dismissed" || ctx.reverted(m)) continue;
		const count = countNow(m)!;
		if (!count.habit.cites.length || (m.profile!.basis === "explicit" ? !count.basis.length || count.before || count.standing.gone : !count.pass)) continue;
		const next = placed(m, count), moved = placeOf(next) !== placeOf(m);
		// Said by now in a project it did not rest on: it names that at once, or what they did there before would hide it there (K117).
		const places = new Set(m.habit.cites.map((cid) => standsFor(cid)?.scope)), wider = next.profile!.applies === GLOBAL && count.habit.cites.some((cid) => !places.has(ctx.byId.get(cid)!.scope));
		if (!moved && !wider && !m.habit.cites.some((cid) => { const r = standsFor(cid); return !!r && !!takenFrom(r, m, ctx.byId, ctx.notOwn, disownedAt); })) continue;
		if (!(p.holds ?? []).every(settledOn)) continue;
		plans.push({ ...change({ owner: p.owner, applies: m.profile!.applies, added: [], removed: [], moved: moved ? [id] : [] }, [[next, m]]), updated: moved ? 0 : 1 });
	}

	// The fast lane (T5 convention 3): what the person said outright joins now, between versions, at the
	// version its clock is on, without the three sessions, three days and seven calendar days; one in the
	// profile as inferred becomes what they said (convention 8). Its exit is the same as any member's.
	if (ctx.join) for (const p of state.patterns) {
		let id = habitId(p.owner, p.key);
		if (!lasting.has(p.key) || touched.has(id) || pending.has(id) || !outright(id)) continue;
		let existing = ctx.byId.get(id);
		if (existing && ctx.reverted(existing)) continue;
		const theirs = !!existing && member(existing) && existing.profile!.basis === "explicit";
		if (!theirs && cleared(p, counts.get(id)!, true) !== "yes") { ask(id, true); continue; }
		if (existing && member(existing)) {
			if (!theirs) plans.push(change({ owner: p.owner, applies: existing.profile!.applies, added: [], removed: [], moved: [], rebased: [id] }, [[rebased(existing, counts.get(id)!), existing]]));
			continue;
		}
		// Its record is the person's own now (a correction made it theirs, T4 convention 7): the host never
		// writes a habit onto it, so the pattern takes a new key and the old one is not used again (convention 1).
		if (existing && active(existing) && !existing.habit) {
			const was = id;
			p.key = newPatternKey(); id = habitId(p.owner, p.key); existing = ctx.byId.get(id);
			recount(p);
			// No claim waits on the key it leaves: the pattern was turned down in step 1, so claims naming it
			// were dropped above. A claim made before the person's correction does not outlive it; should one
			// ever be left, it is dropped here too, and said, as that would be a broken invariant (F10).
			const stale = [...pending].filter(([, newId]) => newId === was).map(([oldId]) => oldId);
			if (stale.length) {
				for (const oldId of stale) pending.delete(oldId);
				if (pending.size) state.replaced = Object.fromEntries(pending); else delete state.replaced;
				ctx.warn?.(`habits: ${stale.length} replacement claim(s) on a pattern that took a new key dropped`);
			}
		}
		const count = counts.get(id)!;
		const joined = entering(p, count, existing, { basis: "explicit", applies: count.applies, version: versionOf(p.owner, count.applies), since: at });
		if (!joined) continue;
		back(p);
		plans.push(change({ owner: p.owner, applies: count.applies, added: [id], removed: [], moved: [] }, [[joined, existing]]));
	}

	// Its version settled before the entry check had read it: no model answered, or there was no room left in the call.
	// Waiting a whole version more would be for that alone, so it joins as soon as the check lets it in, as inferred and
	// at the version its clock is on (F39). It is judged as at that version, on what counts now; one that no longer
	// qualifies waits for a version like any other.
	const anew = new Set<string>();
	if (ctx.join && ctx.entry?.late?.size) for (const p of state.patterns) {
		const id = habitId(p.owner, p.key), count = inferred.get(id)!, existing = ctx.byId.get(id), version = versionOf(p.owner, count.applies);
		if (!ctx.entry.late.has(p.key) || touched.has(id) || pending.has(id) || p.state === "dismissed" || (existing && (member(existing) || ctx.reverted(existing)))) continue;
		if (!version || !count.pass || !holdable(p) || count.unvouched) continue;
		// Not on what the person took back while the check was answered: it is counted anew in the next run, and does
		// not come in with a version of this one either.
		if (ctx.entry.moved?.(p)) { anew.add(id); ask(id, false, undefined, true); continue; }
		// Not read yet: asked about with all that waits, below.
		if (cleared(p, count, false) !== "yes") continue;
		const joined = entering(p, count, existing, { basis: "inferred", applies: count.applies, version, since: at });
		if (!joined) continue;
		p.state = undefined;
		plans.push(change({ owner: p.owner, applies: count.applies, added: [id], removed: [], moved: [] }, [[joined, existing]]));
	}

	// 3. The versions that are due.
	const held = [...ctx.byId.values()].filter((m) => active(m) && !!m.habit);
	const owners = new Set(held.map((m) => ownerOf(m.scope)));
	if (ctx.join) for (const p of state.patterns) owners.add(p.owner);
	for (const owner of [...owners].sort()) {
		const scopes = [...ctx.book.byScope.keys()].filter((scope) => ownerOf(scope) === owner);
		const places = owner === "local" ? [GLOBAL, ...scopes.filter(isPathScope).sort()] : [GLOBAL];
		for (const applies of places) {
			const clock = clockOf(ctx.book, applies, scopes), prev = ctx.clocks(owner, applies);
			const fresh = prev ? clock.filter((day) => day > prev.through) : clock;
			if (fresh.length < SETTLE_DATA_DAYS) continue;
			plans.push(settle(owner, applies, { version: (prev?.version ?? 0) + 1, through: fresh.at(-1)! }, fresh[0]!, prev));
		}
	}

	function settle(owner: string, applies: Applies, clock: Clock, first: string, prev: Clock | undefined): ProfilePlan {
		const records: [DurableMemory, DurableMemory | undefined][] = [];
		const added: string[] = [], removed: string[] = [], moved: string[] = [], replacedHere: string[] = [], withdraw: string[] = [];
		const every = ctx.probeEvery ?? 0, probingNow = probeOf(prev).probing;
		let updated = 0;
		const here = new Set<string>();
		// A move that involves everywhere is settled by the global clock, either way: a project's clock may
		// never run again once the person stops working there. Between projects, by where it goes.
		const settles = (from: Applies, to: Applies) => from === GLOBAL || to === GLOBAL ? applies === GLOBAL : applies === to;
		for (const p of state.patterns) {
			if (p.owner !== owner) continue;
			const id = habitId(owner, p.key), count = inferred.get(id)!, existing = ctx.byId.get(id);
			// One waiting to be replaced leaves at this version instead (below).
			if (touched.has(id) || anew.has(id) || pending.has(id) || p.state === "dismissed" || (existing && ctx.reverted(existing))) continue;
			// A member said outright stays while it is not past its exit line (T5 convention 4); one coming in
			// also needs to be about something the profile holds (convention 6).
			if (existing && member(existing) ? (existing.profile!.basis === "explicit" ? count.standing.gone : !count.pass) : !count.pass || !holdable(p)) continue;
			const from = existing && member(existing) ? existing.profile!.applies : undefined;
			if (from !== undefined && from !== count.applies ? !settles(from, count.applies) : count.applies !== applies) continue;
			// Coming in (a record an older release wrote included) on sessions that showed the block needs at
			// least one record of the person's own words (F17 convention 5); one already in stays on its count.
			if (!(existing && member(existing)) && count.unvouched) { if (ctx.join) waits(id); continue; }
			if (!(existing && member(existing)) && ctx.join) {
				const may = cleared(p, count, false);
				if (may !== "yes") { if (may === "ask") ask(id, false, undefined, true); continue; }
			}
			here.add(id);
			if (!existing || !active(existing)) {
				if (!ctx.join) continue;
				const joined = entering(p, count, existing, { basis: "inferred", applies, version: clock.version, since: at });
				if (!joined) continue;
				records.push([joined, existing]); added.push(id); p.state = undefined;
				continue;
			}
			// An entry keeps its wording; what is judged again as if new takes its pattern's.
			const content = member(existing) || ctx.blocked(existing.scope, p.statement) ? existing.content : p.statement;
			const recounted = { ...existing, content, habit: count.habit, ...(content !== existing.content ? { updatedAt: at } : {}) };
			p.state = undefined;
			if (!member(existing)) {
				// Written, or edited out of shape, by an older release: judged again at its clock's next version.
				records.push([{ ...recounted, kind: "preference", profile: { basis: "inferred", applies: count.applies, version: clock.version, since: at }, revision: existing.revision + 1 }, existing]);
				added.push(id);
			} else if (existing.profile!.applies !== count.applies) {
				// Its version is where it now applies, so its run of versions there starts afresh.
				const version = count.applies === applies ? clock.version : versionOf(owner, count.applies);
				const next = upToDate({ ...recounted, habit: existing.habit! }, count, count.applies);
				records.push([{ ...next, profile: { ...next.profile!, version } }, existing]);
				moved.push(id);
			} else {
				const next = upToDate({ ...recounted, habit: existing.habit! }, count, count.applies);
				if (placeOf(next) !== placeOf(existing)) moved.push(id);
				else if (content !== existing.content || JSON.stringify(count.habit) !== JSON.stringify(existing.habit)) updated++;
				else continue;
				records.push([next, existing]);
			}
		}
		// Members (and records an older release wrote) timed by this clock that no longer qualify here.
		for (const m of held) {
			if (ownerOf(m.scope) !== owner || here.has(m.id) || touched.has(m.id) || ctx.reverted(m)) continue;
			const p = patternOf.get(m.id), count = inferred.get(m.id), by = pending.get(m.id), part = by ? partly(m, by) : undefined;
			if (p?.state === "dismissed") continue;
			const timed = member(m) ? m.profile!.applies : count?.applies ?? appliesOf([m.scope]);
			if (timed !== applies) continue;
			// Qualifies (or was said outright and is not past its exit line), but somewhere a later version
			// of another clock settles.
			if (!by && p && (count?.pass || (member(m) && m.profile!.basis === "explicit" && !count?.standing.gone))) continue;
			// Replaced by a newer one that has not joined (step 2), and its pattern goes with it; or no
			// longer qualifying; or an orphan (an older release's record, or one whose pattern could not be
			// rebuilt), which simply leaves. It points at what replaced it only while that record is there and live.
			// F18 (F17 convention 12): an inferred member that leaves only because F17 did not count the sessions that
			// showed it goes out on probe instead. Counted again without that one rule only: what the person disowned,
			// forgot or turned down, and what the habit call marked as the assistant's, still do not count. Not if it is
			// out on probe already, by the cadence or by this rule, or not in the block (`awaiting`): then it leaves.
			// `every` is the probe as the block is on (F13's `blockOn`, dream.ts), so with the probe or the block off
			// it leaves as before. The run's report names it once written (`wentOut`).
			if (!by && p && count && every && ctx.shown?.size && member(m) && m.profile!.basis === "inferred" && !awaiting(m) && !probingNow[m.id] && countOf(p, false, allCount(m) ? undefined : ctx.known!.sessions).pass) {
				withdraw.push(m.id); continue;
			}
			if (part) {
				const next = without(m, part.there);
				if (differs(next, m)) records.push([next, m]);
				if (placeOf(next) !== placeOf(m)) moved.push(m.id);
				continue;
			}
			const heir = by ? ctx.byId.get(by) : undefined;
			records.push([{ ...m, status: "forgotten", revision: m.revision + 1, ...(count ? { habit: count.habit } : {}), ...(heir && active(heir) ? { supersededBy: by } : {}) }, m]);
			removed.push(m.id);
			if (by) replacedHere.push(m.id); else if (p) p.state = "expired";
		}
		const plan = change({ owner, applies, dataDays: [first, clock.through], added, removed, moved, ...(replacedHere.length ? { replaced: replacedHere } : {}) }, records);
		// The probe (T8 convention 2): this clock's inferred members in the block, as this version leaves them.
		const members = every ? [...new Set([...ctx.byId.keys(), ...planned.keys()])].map((id) => planned.get(id) ?? ctx.byId.get(id)!)
			.filter((m) => member(m) && m.profile!.basis === "inferred" && !awaiting(m) && m.profile!.applies === applies && ownerOf(m.scope) === owner).map((m) => m.id).sort() : [];
		return { ...plan, kind: "profile_version", header: { ...plan.header, version: clock.version }, clock, updated, ...(replacedHere.length ? { retire: replacedHere } : {}),
			...(every ? { probe: { every, members, on: today, ...(withdraw.length ? { withdraw } : {}) } } : {}) };
	}

	// What waits to be asked, whether or not a version is due: what an earlier run could not get an answer for (F20
	// convention 4).
	if (ctx.entry && ctx.join) for (const p of state.patterns) {
		const id = habitId(p.owner, p.key), count = inferred.get(id)!, asks = p.check?.asks, existing = ctx.byId.get(id);
		if (!asks || p.state === "dismissed" || touched.has(id) || (existing && (member(existing) || ctx.reverted(existing)))) continue;
		if (count.pass && holdable(p) && !count.unvouched && cleared(p, count, false) === "ask") ask(id, false);
	}
	if (ctx.entry) for (const a of asked.values()) ctx.entry.ask(a);

	// Nothing left to rest on and nothing standing: the pattern goes. A dismissed one stays, so the
	// records that would state it again join it rather than start it over; so does one whose records the entry
	// check read and found not to say it, so they are not read as new and asked about again.
	const standing = new Set(held.map((m) => m.id));
	state.patterns = state.patterns.filter((p) => p.state === "dismissed" || counts.get(habitId(p.owner, p.key))!.habit.cites.length || (p.check?.no?.length && p.cites.length)
		|| standing.has(habitId(p.owner, p.key)));
	// Oldest evidence first out, once an owner keeps more than its share. The statements of the person's own take no room
	// in it: there is one for each record of theirs, and it would only be made again (F43).
	const byOwner = new Map<string, Pattern[]>();
	for (const p of state.patterns) if (!p.own) (byOwner.get(p.owner) ?? byOwner.set(p.owner, []).get(p.owner)!).push(p);
	for (const [, list] of byOwner) if (list.length > MAX_PATTERNS) {
		const keep = new Set([...list].sort((a, b) => Date.parse(counts.get(habitId(b.owner, b.key))?.habit.lastAt ?? "") - Date.parse(counts.get(habitId(a.owner, a.key))?.habit.lastAt ?? ""))
			.filter((p, i) => i < MAX_PATTERNS || standing.has(habitId(p.owner, p.key))).map((p) => p.key));
		state.patterns = state.patterns.filter((p) => keep.has(p.key) || !list.includes(p));
	}
	return plans;
}

/** The habit record a pattern joins with: new, or an earlier one of the same pattern brought back.
 * Undefined when its wording is blocked where it would be filed, unless the person turned the pattern down and has
 * said it outright since (I7): then that is their word, in the wording they had forgotten too. A statement of the
 * person's own is then worded as the record they said it in, which stands (F43). */
function joining(p: Pattern, count: Count, existing: DurableMemory | undefined, profile: Profile, ctx: ProfileContext, at: string): DurableMemory | undefined {
	// A live record without a habit is the person's own: never written over (T5 convention 1).
	if (existing && active(existing) && !existing.habit) return undefined;
	const scope = existing?.scope ?? (p.owner === "local" ? count.scope : p.owner);
	if (!scope) return undefined;
	const open = (text: string) => (profile.basis === "explicit" && p.state === "dismissed") || !ctx.blocked(scope, text);
	// The text of a record of theirs that stands is in use, though it may still be blocked from a forget they took back.
	const own = p.own ? count.basis.map((id) => ctx.byId.get(id)?.content) : [];
	const content = [p.statement, existing?.content, ...own].find((text) => !!text && (open(text) || own.includes(text)));
	if (!content) return undefined;
	const id = habitId(p.owner, p.key);
	if (!existing) return { id, kind: "preference", content, scope, sourceEntryId: `dream:${ctx.runId}`, createdAt: at, updatedAt: at,
		revision: 1, layer: "durable", status: "provisional", evidence: { basis: "summary", method: "model", sourceId: `dream:${ctx.runId}`, at },
		habit: count.habit, profile };
	const { supersededBy: _gone, ...rest } = existing;
	// count.habit carries the record's `kept` (planProfile counts with it).
	return { ...rest, kind: "preference", content, status: "provisional", revision: existing.revision + 1, updatedAt: at, habit: count.habit, profile };
}

/** The header a group's event carries: the plan's, with its lists cut to the group's records. */
export function groupHeader(plan: ProfilePlan, group: ProfileGroup): ProfileHeader {
	const mine = new Set(group.changes.map((m) => m.id));
	const cut = (list: string[]) => list.filter((id) => mine.has(id));
	const { replaced, rebased, ...rest } = plan.header;
	return { ...rest, added: cut(rest.added), removed: cut(rest.removed), moved: cut(rest.moved), ...(replaced && cut(replaced).length ? { replaced: cut(replaced) } : {}),
		...(rebased && cut(rebased).length ? { rebased: cut(rebased) } : {}) };
}

/** What `applyProfileChange` refuses outright, as a programming error: anything but habit records, a
 * header that does not match its records, or a member that breaks the register's rules. */
export function checkProfilePlan(plan: ProfilePlan, current: (id: string) => DurableMemory | undefined): void {
	const fail = (why: string): never => { throw new Error(`Invalid profile change: ${why}`); };
	if (plan.kind !== "profile_version" && plan.kind !== "profile_change") fail("kind");
	if (!validHeader(plan.header, plan.kind)) fail("header");
	if ((plan.kind === "profile_version") !== !!plan.clock || (plan.clock && (!validClock(plan.clock) || plan.clock.version !== plan.header.version
		|| plan.clock.through !== plan.header.dataDays![1]))) fail("clock");
	// What each record's change does to the register must be exactly what the header says it did.
	const added: string[] = [], removed: string[] = [], moved: string[] = [], rebased: string[] = [], seen = new Set<string>();
	for (const g of plan.groups) for (const m of g.changes) {
		if (m.scope !== g.scope || seen.has(m.id)) fail("group");
		seen.add(m.id);
		const prior = current(m.id);
		if (!(prior?.habit ?? m.habit)) fail("not a habit record");
		// Never a habit or a place in the profile on a live record that is the person's own (T5 convention 1).
		if (prior && active(prior) && !prior.habit) fail("not a habit record");
		// Written strict: whatever its basis, a member written here is a habit record (T5 convention 1).
		if (active(m) && m.profile && (!m.habit || !holds(m) || ownerOf(m.scope) !== plan.header.owner)) fail("member");
		const was = prior && member(prior) ? prior : undefined;
		if (member(m) && !was) added.push(m.id);
		else if (member(m)) {
			if (placeOf(was!) !== placeOf(m)) moved.push(m.id);
			if (was!.profile!.basis !== m.profile!.basis) rebased.push(m.id);
		}
		if (prior && active(prior) && prior.habit && !active(m)) removed.push(m.id);
	}
	const same = (a: string[], b: string[]) => a.length === b.length && a.every((id) => b.includes(id));
	const h = plan.header;
	if (!same(added, h.added)) fail("added");
	if (!same(moved, h.moved)) fail("moved");
	if (!same(removed, h.removed)) fail("removed");
	if (!same(rebased, h.rebased ?? [])) fail("rebased");
	if (plan.kind === "profile_change") for (const id of h.added) if ([...plan.groups.flatMap((g) => g.changes)].find((m) => m.id === id)!.profile!.applies !== h.applies) fail("added");
}
