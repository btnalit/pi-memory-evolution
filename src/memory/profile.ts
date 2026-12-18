import type { DurableMemory } from "./memory-store.ts";
import { isPathScope } from "./origin.ts";
import { appliesOf, clockOf, GLOBAL, type Applies, type DayBook } from "./data-days.ts";
import { countPattern, habitId, MAX_PATTERNS, ownerOf, type Count, type HabitState, type Pattern } from "./patterns.ts";
import type { Profile } from "./seen.ts";

/**
 * The person's profile (Phase 3, docs/phase3-profile): which habit records the register holds.
 *
 * Three things are kept apart. A pattern *qualifies* when the host's count passes (patterns.ts); that
 * can change at every dreaming run and writes nothing. A record is a *member* when it carries
 * `profile` and is live; membership changes only when a version is settled, and at once when the
 * person turns a habit down or a newer pattern replaces one. What reaches the agent (the resident
 * block, Phase 3 PR-6) is read from the members, never from what merely qualifies.
 *
 * Each place a habit can apply has its own clock of data days (data-days.ts): everywhere (`global`,
 * per owner) and each project. A clock that has run SETTLE_DATA_DAYS data days since its last
 * version settles the next one: the qualifying patterns that apply there join, members that no
 * longer qualify leave, and members whose patterns now apply elsewhere move. Counts and wording are
 * brought up to date then too, and only then, so the register stands still between versions.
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
 * a newer pattern replaced are also in `replaced`. Counts and wording brought up to date in the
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
	/** On an undo: the replacements it took back, the record put back and the one that had replaced it. */
	replacedBy?: Record<string, string>;
	/** Shared by the events of one write filed in several scopes (T4 convention 18): a replacement whose
	 * records are in two scopes is undone whole across them. Absent on a write of one event. */
	change?: string;
}
/** Where one clock stands: its last version, and the last data day that version covered. */
export interface Clock { version: number; through: string }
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
	const added: string[] = [], removed: string[] = [], moved: string[] = [];
	now.forEach((m, i) => {
		const prior = was[i]!;
		if (member(m) && !member(prior)) added.push(m.id);
		else if (!member(m) && member(prior)) removed.push(m.id);
		else if (member(m) && m.profile!.applies !== prior.profile!.applies) moved.push(m.id);
	});
	return { owner: undone.owner, applies: undone.applies, version: undone.version, added, removed, moved, ...(Object.keys(replacedBy).length ? { replacedBy } : {}) };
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
	/** Members whose counts or wording were brought up to date (not a membership change). */
	updated: number;
	/** The habits a replacement here carries out: their patterns leave the list once the plan is
	 * written, and stay if it is not (convention 17). */
	retire?: string[];
}

export interface ProfileContext {
	byId: ReadonlyMap<string, DurableMemory>;
	/** Sessions that are not the person's own (`MemoryStore.notOwnSessions`). */
	notOwn: ReadonlySet<string>;
	/** The clocks habits are counted by (data-days.ts). */
	book: DayBook;
	now: number;
	runId: string;
	blocked: (scope: string, text: string) => boolean;
	/** The person undid dreaming's change to this record and it has not changed since. */
	reverted: (m: DurableMemory) => boolean;
	/** Habits on: patterns may join. Off: the register only loses, moves and recounts what it holds. */
	join: boolean;
	/** Where each clock stands (`MemoryStore.profileState`). */
	clocks: (owner: string, applies: Applies) => Clock | undefined;
	/** Something in dreaming's own state had to be set right: for the run's report. */
	warn?: (line: string) => void;
}

/** The plans one dreaming run makes, in the order they are to be written: the person's own turning
 * down of a habit first, then replacements, then the versions that are due. Patterns are marked as a
 * side effect (dismissed, expired) and the list is pruned. */
export function planProfile(state: HabitState, replaced: ReadonlyMap<string, { owner: string; by: string }>, ctx: ProfileContext,
	setAside: Record<string, number> = {}): ProfilePlan[] {
	const at = new Date(ctx.now).toISOString();
	const plans: ProfilePlan[] = [];
	// 1. What the person did to a habit record. Forgetting it, undoing it or marking it wrong took it
	// out with their own event, and a correction made it their own statement (`act`): the pattern is
	// turned down and never written again. Taking that back brings the pattern back, with no event.
	// (`/memory notmine` takes only records filed as the person's words, so never a habit record.)
	for (const p of state.patterns) {
		const existing = ctx.byId.get(habitId(p.owner, p.key));
		if (!existing) continue;
		if (!active(existing)) { if (p.state !== "expired") p.state = "dismissed"; continue; }
		if (!existing.habit) { p.state = "dismissed"; continue; }
		// Back in the profile (an undone forget or correction): the person took the turning down back.
		// A habit record live but out of the profile is one whose joining they undid: still turned down.
		if (p.state === "dismissed" && member(existing) && !ctx.reverted(existing)) p.state = undefined;
	}

	// 2. Replacements the model claimed: this run's, and earlier ones still waiting (`state.replaced`).
	// A claim is only that until it is carried out, so the table is dreaming's working state. The newest
	// claim wins and the table never has a cycle (two habits flipping back and forth would otherwise
	// both leave). Nothing the person said outright is replaced by an inferred habit (I6). A claim whose
	// newer pattern the person turned down, or that has left the list, no longer holds. A claim is judged
	// before it is used and touches no pattern until it is carried out (convention 17): the older
	// pattern stays in the list and is counted as before while it waits, so a claim set aside loses
	// nothing it was shown. Only a pattern no record stands on yet goes at once when it is replaced.
	const pending = new Map<string, string>();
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
	let listed = listedAt();
	for (const [older, { owner, by }] of replaced) {
		const oldId = habitId(owner, older), newId = habitId(owner, by), old = ctx.byId.get(oldId);
		if (old && active(old) && old.habit) { claim(oldId, newId); continue; }
		// A candidate no live record stands on is replaced at once, as there is nothing to carry out;
		// unless the newer one was turned down or is not listed.
		const newer = listed.get(newId), p = listed.get(oldId);
		if (newer && newer.state !== "dismissed" && p && p.state !== "dismissed") state.patterns = state.patterns.filter((q) => q !== p);
	}
	const aside = (why: string) => { setAside[why] = (setAside[why] ?? 0) + 1; };
	for (const [oldId, newId] of pending) {
		const old = ctx.byId.get(oldId);
		if (!old || !active(old) || !old.habit) pending.delete(oldId);
		else if (old.profile?.basis === "explicit") { aside("profile: inferred replacing explicit"); pending.delete(oldId); }
		// The person undid this very replacement: the claim is not made again (convention 15).
		else if (old.habit.kept?.includes(newId)) { aside("profile: replacement the person undid"); pending.delete(oldId); }
	}
	listed = listedAt();
	for (const [oldId, newId] of pending) if (!listed.has(newId) || listed.get(newId)!.state === "dismissed") pending.delete(oldId);
	if (pending.size) state.replaced = Object.fromEntries(pending); else delete state.replaced;

	const patternOf = new Map<string, Pattern>(), counts = new Map<string, Count>();
	for (const p of state.patterns) {
		const id = habitId(p.owner, p.key), existing = ctx.byId.get(id);
		patternOf.set(id, p);
		// A member the person kept as it was (an undone exit or move) is counted from then on (convention 15).
		const held = existing && member(existing) && existing.profile!.heldAt ? { at: existing.profile!.heldAt, applies: existing.profile!.applies } : undefined;
		const count = countPattern(p, ctx.byId, ctx.notOwn, ctx.book, held);
		// The replacements the person undid stay with the record whatever is counted.
		counts.set(id, existing?.habit?.kept ? { ...count, habit: { ...count.habit, kept: existing.habit.kept } } : count);
	}
	const touched = new Set<string>();
	const versionOf = (owner: string, applies: Applies) => ctx.clocks(owner, applies)?.version ?? 0;
	const change = (header: Omit<ProfileHeader, "owner" | "version"> & { owner: string }, records: [DurableMemory, DurableMemory | undefined][]): ProfilePlan => {
		const groups = new Map<string, ProfileGroup>();
		for (const [next, prior] of records) {
			const g = groups.get(next.scope) ?? groups.set(next.scope, { scope: next.scope, changes: [], expected: new Map() }).get(next.scope)!;
			g.changes.push(next);
			if (prior && active(prior)) g.expected.set(prior.id, prior.revision);
			touched.add(next.id);
		}
		return { kind: "profile_change", header: { ...header, version: versionOf(header.owner, header.applies) }, groups: [...groups.values()], updated: 0 };
	};

	// Carried out at once when the newer one qualifies, or is already a member (then only the older one
	// leaves; where the newer applies is its clock's to settle). Until then the older one stays, and
	// leaves at its next version as replaced.
	for (const [oldId, newId] of pending) {
		const old = ctx.byId.get(oldId)!;
		if (touched.has(oldId) || touched.has(newId) || ctx.reverted(old)) continue;
		const owner = ownerOf(old.scope), p = patternOf.get(newId)!, count = counts.get(newId)!, current = ctx.byId.get(newId);
		const gone = { ...old, status: "forgotten" as const, revision: old.revision + 1, supersededBy: newId };
		if (current && member(current)) {
			// Carrying a replacement out takes the older pattern out of the list with it, once it is written.
			plans.push({ ...change({ owner, applies: member(old) ? old.profile!.applies : current.profile!.applies, added: [], removed: [oldId], moved: [], replaced: [oldId] },
				[[gone, old]]), retire: [oldId] });
			continue;
		}
		if (!ctx.join || !count.pass) continue;
		const joined = joining(p, count, current, { basis: "inferred", applies: count.applies, version: versionOf(owner, count.applies), since: at }, ctx, at);
		if (!joined) continue;
		p.state = undefined;
		plans.push({ ...change({ owner, applies: count.applies, added: [newId], removed: [oldId], moved: [], replaced: [oldId] }, [[gone, old], [joined, current]]), retire: [oldId] });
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
			plans.push(settle(owner, applies, { version: (prev?.version ?? 0) + 1, through: fresh.at(-1)! }, fresh[0]!));
		}
	}

	function settle(owner: string, applies: Applies, clock: Clock, first: string): ProfilePlan {
		const records: [DurableMemory, DurableMemory | undefined][] = [];
		const added: string[] = [], removed: string[] = [], moved: string[] = [], replacedHere: string[] = [];
		let updated = 0;
		const here = new Set<string>();
		// A move that involves everywhere is settled by the global clock, either way: a project's clock may
		// never run again once the person stops working there. Between projects, by where it goes.
		const settles = (from: Applies, to: Applies) => from === GLOBAL || to === GLOBAL ? applies === GLOBAL : applies === to;
		for (const p of state.patterns) {
			if (p.owner !== owner) continue;
			const id = habitId(owner, p.key), count = counts.get(id)!, existing = ctx.byId.get(id);
			// One waiting to be replaced leaves at this version instead (below).
			if (touched.has(id) || pending.has(id) || p.state === "dismissed" || !count.pass || (existing && ctx.reverted(existing))) continue;
			const from = existing && member(existing) ? existing.profile!.applies : undefined;
			if (from !== undefined && from !== count.applies ? !settles(from, count.applies) : count.applies !== applies) continue;
			here.add(id);
			if (!existing || !active(existing)) {
				if (!ctx.join) continue;
				const joined = joining(p, count, existing, { basis: "inferred", applies, version: clock.version, since: at }, ctx, at);
				if (!joined) continue;
				records.push([joined, existing]); added.push(id); p.state = undefined;
				continue;
			}
			const content = ctx.blocked(existing.scope, p.statement) ? existing.content : p.statement;
			const recounted = { ...existing, content, habit: count.habit, ...(content !== existing.content ? { updatedAt: at } : {}) };
			p.state = undefined;
			if (!member(existing)) {
				// Written, or edited out of shape, by an older release: judged again at its clock's next version.
				records.push([{ ...recounted, kind: "preference", profile: { basis: "inferred", applies: count.applies, version: clock.version, since: at }, revision: existing.revision + 1 }, existing]);
				added.push(id);
			} else if (existing.profile!.applies !== count.applies) {
				// Its version is where it now applies, so its run of versions there starts afresh.
				const version = count.applies === applies ? clock.version : versionOf(owner, count.applies);
				records.push([{ ...recounted, profile: { ...existing.profile!, applies: count.applies, version }, revision: existing.revision + 1 }, existing]);
				moved.push(id);
			} else if (content !== existing.content || JSON.stringify(count.habit) !== JSON.stringify(existing.habit)) {
				records.push([{ ...recounted, revision: existing.revision + 1 }, existing]);
				updated++;
			}
		}
		// Members (and records an older release wrote) timed by this clock that no longer qualify here.
		for (const m of held) {
			if (ownerOf(m.scope) !== owner || here.has(m.id) || touched.has(m.id) || ctx.reverted(m)) continue;
			const p = patternOf.get(m.id), count = counts.get(m.id), by = pending.get(m.id);
			if (p?.state === "dismissed") continue;
			const timed = member(m) ? m.profile!.applies : count?.applies ?? appliesOf([m.scope]);
			if (timed !== applies) continue;
			// Qualifies, but somewhere a later version of another clock settles.
			if (!by && p && count?.pass) continue;
			// Replaced by a newer one that has not joined (step 2), and its pattern goes with it; or no
			// longer qualifying; or an orphan (an older release's record, or one whose pattern could not be
			// rebuilt), which simply leaves. It points at what replaced it only while that record is there and live.
			const heir = by ? ctx.byId.get(by) : undefined;
			records.push([{ ...m, status: "forgotten", revision: m.revision + 1, ...(count ? { habit: count.habit } : {}), ...(heir && active(heir) ? { supersededBy: by } : {}) }, m]);
			removed.push(m.id);
			if (by) replacedHere.push(m.id); else if (p) p.state = "expired";
		}
		const plan = change({ owner, applies, dataDays: [first, clock.through], added, removed, moved, ...(replacedHere.length ? { replaced: replacedHere } : {}) }, records);
		return { ...plan, kind: "profile_version", header: { ...plan.header, version: clock.version }, clock, updated, ...(replacedHere.length ? { retire: replacedHere } : {}) };
	}

	// Nothing left to rest on and nothing standing: the pattern goes. A dismissed one stays, so the
	// records that would state it again join it rather than start it over.
	const standing = new Set(held.map((m) => m.id));
	state.patterns = state.patterns.filter((p) => p.state === "dismissed" || counts.get(habitId(p.owner, p.key))!.habit.cites.length
		|| standing.has(habitId(p.owner, p.key)));
	// Oldest evidence first out, once an owner keeps more than its share.
	const byOwner = new Map<string, Pattern[]>();
	for (const p of state.patterns) (byOwner.get(p.owner) ?? byOwner.set(p.owner, []).get(p.owner)!).push(p);
	for (const [, list] of byOwner) if (list.length > MAX_PATTERNS) {
		const keep = new Set([...list].sort((a, b) => Date.parse(counts.get(habitId(b.owner, b.key))?.habit.lastAt ?? "") - Date.parse(counts.get(habitId(a.owner, a.key))?.habit.lastAt ?? ""))
			.filter((p, i) => i < MAX_PATTERNS || standing.has(habitId(p.owner, p.key))).map((p) => p.key));
		state.patterns = state.patterns.filter((p) => keep.has(p.key) || !list.includes(p));
	}
	return plans;
}

/** The habit record a pattern joins with: new, or an earlier one of the same pattern brought back.
 * Undefined when its wording is blocked where it would be filed. */
function joining(p: Pattern, count: Count, existing: DurableMemory | undefined, profile: Profile, ctx: ProfileContext, at: string): DurableMemory | undefined {
	const scope = existing?.scope ?? (p.owner === "local" ? count.scope : p.owner);
	if (!scope) return undefined;
	const content = ctx.blocked(scope, p.statement) ? existing?.content : p.statement;
	if (!content || ctx.blocked(scope, content)) return undefined;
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
	const { replaced, ...rest } = plan.header;
	return { ...rest, added: cut(rest.added), removed: cut(rest.removed), moved: cut(rest.moved), ...(replaced && cut(replaced).length ? { replaced: cut(replaced) } : {}) };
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
	const added: string[] = [], removed: string[] = [], moved: string[] = [], seen = new Set<string>();
	for (const g of plan.groups) for (const m of g.changes) {
		if (m.scope !== g.scope || seen.has(m.id)) fail("group");
		seen.add(m.id);
		const prior = current(m.id);
		if (!(prior?.habit ?? m.habit)) fail("not a habit record");
		if (active(m) && m.profile && (m.profile.basis !== "inferred" || !holds(m) || ownerOf(m.scope) !== plan.header.owner)) fail("member");
		const was = prior && member(prior) ? prior : undefined;
		if (member(m) && !was) added.push(m.id);
		else if (member(m) && was!.profile!.applies !== m.profile!.applies) moved.push(m.id);
		if (prior && active(prior) && prior.habit && !active(m)) removed.push(m.id);
	}
	const same = (a: string[], b: string[]) => a.length === b.length && a.every((id) => b.includes(id));
	const h = plan.header;
	if (!same(added, h.added)) fail("added");
	if (!same(moved, h.moved)) fail("moved");
	if (!same(removed, h.removed)) fail("removed");
	if (plan.kind === "profile_change") for (const id of h.added) if ([...plan.groups.flatMap((g) => g.changes)].find((m) => m.id === id)!.profile!.applies !== h.applies) fail("added");
}
