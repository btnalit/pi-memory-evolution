import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { CommandError } from "./memory/command-error.ts";
import { MemoryStore, nothingUndone, type DurableMemory, type MemoryExport, type MemoryKind, type StoreStatus, type UndoSkip } from "./memory/memory-store.ts";
import { PROFILE_EVENT_KINDS, validHeader, type ProfileEventKind, type ProfileHeader } from "./memory/profile.ts";
import { ownerOf } from "./memory/patterns.ts";
import { GLOBAL } from "./memory/data-days.ts";
import { isPathScope } from "./memory/origin.ts";
import type { Habit, Profile } from "./memory/seen.ts";
import { evidencePriority, memoryQuality, type Evidence, type FeedbackVerdict, type MemoryFeedback } from "./memory/quality.ts";
import { redact } from "./memory/privacy.ts";
import { hostDreamPolicy, type DreamPolicy } from "./memory/dream-policy.ts";
import { hostRoutingPolicy, type HostRoutingPolicy } from "./memory/routing-policy.ts";
import { provenanceOf, type Provenance } from "./memory/provenance.ts";
import { recallQuery, selectRelevantMemories } from "./memory/retriever.ts";
import type { Erased } from "./memory/erase.ts";

export { CommandError as MemoryAdminError };
export { provenanceOf, type Provenance };
export type { Erased as AdminErased, Habit as AdminHabit, MemoryExport, Profile as AdminProfile, ProfileEventKind, ProfileHeader as AdminProfileChange, StoreStatus as AdminStatus };

export interface AdminQuality {
	/** 0–1; how much age has discounted the record. Pinned records stay at 1. */
	freshness: number;
	/** Past its kind's horizon: no longer injected unprompted, still stored and recallable. */
	dormant: boolean;
	/** Halfway to dormant; shown to the model as a caution. */
	aging: boolean;
	/** When later evidence last confirmed the record, or when it last changed. */
	confirmedAt: string;
	/** The combined ranking factor recall uses (freshness × evidence × feedback). */
	factor: number;
	/** 0–1; how far the record can be believed, apart from its age (see `confidenceOf`). */
	confidence: number;
}

export interface AdminMemory {
	id: string;
	kind: MemoryKind;
	/** Passed through the same secret filter as `/memory show`. */
	content: string;
	scope: string;
	status: DurableMemory["status"];
	layer: DurableMemory["layer"];
	revision: number;
	createdAt: string;
	updatedAt: string;
	/** Where the claim came from: `stated`, `inferred`, `observed`, `corrected` or `unknown`. */
	provenance: Provenance;
	/** When the evidence behind the current text was recorded (the record's creation when none was). */
	learnedAt: string;
	/** The user said the record is right (`confirm`, a resolved conflict, or `/memory feedback … accurate`). */
	userConfirmed: boolean;
	/** The records this one stands in conflict with, either way round; empty when there are none or when
	 * a conflicted record was marked wrong by feedback rather than by a contradicting record. */
	conflictsWith: string[];
	evidence?: Evidence;
	feedback?: MemoryFeedback;
	supersededBy?: string;
	mergedFrom?: string[];
	/** On a habit: its entry in the person's profile (how it got in, where it applies, since when), as stored.
	 * A record no longer in the profile may still carry one; `profile()` lists the members. */
	profile?: Profile;
	/** On a habit: what it was counted from (`cites`, record ids), in how many sessions, and when it was last said. */
	habit?: Habit;
	quality: AdminQuality;
}

/** One habit in the person's profile, as `/memory profile` lists it. */
export interface AdminProfileMember {
	id: string;
	/** Passed through the same secret filter as `/memory show`. */
	content: string;
	/** `explicit`: the person said it outright. `inferred`: a habit counted over several sessions. */
	basis: "explicit" | "inferred";
	/** Where it holds: `"global"`, or the path of one project. */
	applies: string;
	/** Of one that holds everywhere, the projects it does not hold in, as the person turned it down there. An admin bound to one scope is not told. */
	except?: string[];
	/** Where the record is filed, which is not where it holds. */
	scope: string;
	/** The version the profile had, in the place it applies, when it joined or last moved. Not a handle to
	 * this one habit: a version can bring several, and one that joined between two versions carries the
	 * number of the version before it (0 before the first) without being part of it. To take one habit out,
	 * `forget` it; to take back the change that brought it, `undo` the event of `get(id).history` whose
	 * `profile.added` holds its id. */
	version: number;
	/** When it joined. */
	since: string;
	/** The sessions it was counted in. */
	sessions: number;
	/** When the person last said it, as far as the count knows. */
	lastSaidAt: string | null;
	/** Out of the resident block for a while, to see whether the person still says it; still in the profile. */
	probing: boolean;
}

/** A record that may still say what was forgotten or corrected, or went with it. `content` passed the same secret filter as `/memory show`. */
export interface AdminStillSaid { id: string; content: string }

/** A record an undo left as it was, and why. */
export interface AdminSkipped { id: string; why: UndoSkip }

export interface AdminChange {
	id: string;
	before: { status: DurableMemory["status"]; layer: DurableMemory["layer"]; content: string } | null;
	after: { status: DurableMemory["status"]; layer: DurableMemory["layer"]; content: string };
}

export interface AdminEvent {
	id: string;
	at: string;
	scope: string;
	/** `manual` for anything done through this API or `/memory`; otherwise what the automatic loop recorded. */
	actor: string;
	reason: string;
	changes: AdminChange[];
	/** On a change to the person's profile: a version dreaming settled (`profile_version`), a change between
	 * versions (`profile_change`) or the person's undo of either (`profile_undo`). Absent on any other event. */
	kind?: ProfileEventKind;
	/** With `kind`: whose profile, where it applies, the version (of a change between two, the one before it),
	 * and the ids of the records it changed. */
	profile?: ProfileHeader;
}

export interface AdminMemoryDetail extends AdminMemory {
	/** Events that changed this record, newest first (at most 20). */
	history: AdminEvent[];
}

export interface MemoryAdmin {
	/** Records, newest change first. Forgotten records are left out unless `include: "all"`. */
	list(options?: { scope?: string; include?: "active" | "all" }): AdminMemory[];
	/** The same topic search `/memory search` runs, dormant records included. */
	search(query: string, limit?: number): AdminMemory[];
	/** One record with its evidence and history, or undefined. */
	get(id: string): AdminMemoryDetail | undefined;
	/** Preferences, the records about the person rather than the work: not forgotten, newest change first.
	 * Each carries its provenance, evidence and `learnedAt`, and is edited with `correct`, `confirm` or `forget`.
	 * Habits in the person's profile are preferences and in here too, but this is not the list of its members. */
	preferences(): AdminMemory[];
	/** Every conflicted record, and every record a conflicted record contradicts, newest change first. */
	conflicts(): AdminMemory[];
	/** `stillSaid`: other records in use, of the same origin, that may still say it the old way, closest first; empty
	 * when none is found. Nothing is done to them, and one in entirely other words is not found. `wentAlong`: of a member of the
	 * profile, the records that said the same and went with it, in every project it held in; `undo` brings them all back. */
	correct(id: string, content: string): { eventId: string; stillSaid: AdminStillSaid[]; wentAlong: AdminStillSaid[] };
	/** The user says the record is right: its confidence rises and learning from a summary can no longer
	 * replace it. `eventId` is null when this changes nothing (it was already confirmed). */
	confirm(id: string): { eventId: string | null };
	/** Mark two records as contradicting each other; both stop being injected until one is resolved. */
	conflict(id: string, otherId: string): { eventId: string };
	/** Settle a conflict: `keepId` is right. It is confirmed and every record it stands in conflict with
	 * is forgotten, in one event `undo` reverts. */
	resolve(keepId: string): { eventId: string };
	/** `stillSaid`, `wentAlong`: as with `correct`. Ask the person before forgetting what is in `stillSaid`
	 * too: one may be about something next to it. */
	forget(id: string): { eventId: string; stillSaid: AdminStillSaid[]; wentAlong: AdminStillSaid[] };
	pin(id: string): { eventId: string };
	unpin(id: string): { eventId: string };
	/** Forget everything (or one scope). One event per scope, each undoable with `undo`. A tombstone,
	 * like `forget`: the text stays in history. `erase` takes it out for good. */
	clear(options?: { scope?: string }): { eventIds: string[]; forgotten: number };
	/** Erase the whole memory for good: records, history, sources, the profile, what is waiting to be learned.
	 * It cannot be undone, so ask the person first. Safe beside running Pi processes: each notices at its next
	 * event, and nothing said before `at` is learned again, in old conversations either. `files` in the
	 * store's directory hold old content and are left to the host. With `scrubbed` false, old text may still
	 * be in free parts of the database file: call it again, or leave it to the next process that opens the
	 * store. When it throws, nothing was deleted. Not for an admin bound to one scope. */
	erase(): Erased;
	/** Revert one event: any of the above, or a change the automatic loop made. `skipped`: the records of a
	 * change to the profile that were left as they are, because they changed since (empty for any other
	 * event, which is undone whole or refused). Refused when nothing of it can be undone. */
	undo(eventId: string): { eventId: string; skipped: AdminSkipped[] };
	/** The person's profile: its members, what they said outright first. With `scope` (a project path, or
	 * the `scope` the host gives the extension), those a session there has, as `/memory profile` lists
	 * them; without, all in the store. */
	profile(options?: { scope?: string }): AdminProfileMember[];
	/** Undo one version of the profile, as `/memory profile undo`: the newest that changed something when
	 * none is given, and all of it: a `version` that `profile()` gives for one habit names every habit
	 * that came with that version, and not one that joined between two. Versions are counted per owner
	 * and per place: a store with the profiles of several owners needs a `scope` of the owner meant, a
	 * version number that more than one place has needs `applies`; both are refused rather than guessed. Records the person or a later version changed since are left as they are and
	 * returned in `skipped`: when that is all of them, `eventIds` is empty. Each of `eventIds` can be
	 * undone with `undo`, which puts the version back. */
	undoProfile(version?: number, options?: { scope?: string; applies?: string }): { version: number; applies: string; eventIds: string[]; undone: string[]; skipped: AdminSkipped[] };
	/** How the memory is doing, for the host's page or monitoring: numbers, times and codes, no text. `paused` and
	 * the ceilings go by this admin's `policy`, so give it the one the extension has. Not for an admin bound to
	 * one scope. */
	status(): StoreStatus;
	/** Every record, the whole history and the state of every source, as one object: what `export` writes. */
	exportData(): MemoryExport;
	/** Write `exportData()` to a private JSON file; refuses to overwrite an existing file. */
	export(target?: string): { file: string; memories: number; events: number; sources: number };
	/** Sessions the person said are not theirs, as `/memory notmine --session` marks them: session id
	 * and when. With a bound scope, only sessions with a source in it. */
	disownedSessions(): { session: string; at: string }[];
	/** Marks whole sessions as not the person's (a program typed into them): they stop counting toward a
	 * habit. No record changes and no event is written; `reownSessions` takes the mark back. Unknown
	 * sessions and ones already marked are skipped, with the reason. */
	disownSessions(sessions: string[]): { changed: string[]; skipped: { session: string; reason: string }[] };
	reownSessions(sessions: string[]): { changed: string[]; skipped: { session: string; reason: string }[] };
	dreamRuns(limit?: number): { id: string; startedAt: string; finishedAt: string; summary: Record<string, unknown> }[];
	/** Undo one dream run (the latest that changed something, when no id is given). */
	undoDream(runId?: string): { runId: string; undone: number; refused: number };
	close(): void;
}

/** How far a record can be believed, apart from its age, as a number from 0 to 1. It follows the same
 * evidence order learning uses to decide what may replace what (`evidencePriority`): a hand correction
 * 1, the user's own statement of a preference or decision and a tool observation of progress 0.9, the
 * user's own statement of a fact 0.75, a claim inferred from a summary 0.6, no recorded evidence 0.4.
 * The user confirming it raises it to at least 0.95; a conflict caps it at 0.5, and feedback that it is
 * wrong at 0.1. It is for display; recall ranks by `quality.factor`, which also counts age. */
export function confidenceOf(memory: DurableMemory): number {
	const base = [0.4, 0.6, 0.75, 0.9, 1][evidencePriority(memory.kind, memory.evidence?.basis)] ?? 0.4;
	const accuracy = memory.feedback?.accuracy?.verdict;
	let confidence = accuracy === "accurate" ? Math.max(base, 0.95) : base;
	if (memory.status === "conflicted") confidence = Math.min(confidence, 0.5);
	if (accuracy === "incorrect") confidence = Math.min(confidence, 0.1);
	return confidence;
}

const copy = <T>(value: T): T => structuredClone(value);
const view = (m: DurableMemory, now: number, partners: string[]): AdminMemory => {
	const q = memoryQuality(m, now);
	return {
		id: m.id, kind: m.kind, content: redact(m.content), scope: m.scope, status: m.status, layer: m.layer,
		revision: m.revision, createdAt: m.createdAt, updatedAt: m.updatedAt, provenance: provenanceOf(m),
		learnedAt: m.evidence?.at ?? m.createdAt, userConfirmed: m.feedback?.accuracy?.verdict === "accurate", conflictsWith: partners,
		...(m.evidence ? { evidence: copy(m.evidence) } : {}), ...(m.feedback ? { feedback: copy(m.feedback) } : {}),
		...(m.supersededBy ? { supersededBy: m.supersededBy } : {}), ...(m.mergedFrom ? { mergedFrom: [...m.mergedFrom] } : {}),
		...(m.profile ? { profile: copy(m.profile) } : {}), ...(m.habit ? { habit: copy(m.habit) } : {}),
		quality: { freshness: q.freshness, dormant: q.dormant, aging: q.aging, confirmedAt: q.confirmedAt, factor: q.factor, confidence: confidenceOf(m) },
	};
};
const state = (m: DurableMemory) => ({ status: m.status, layer: m.layer, content: redact(m.content) });

export interface MemoryAdminOptions {
	/** The same directory the extension uses. A relative path is resolved against the current directory. */
	stateDir: string;
	/** Bind the admin to one capture origin, for a store that keeps several projects apart by origin.
	 * A host with one store per user leaves it out, even when it gives the extension a `scope`:
	 * records learned before that scope was set keep their old origin and are still recalled, and a
	 * bound admin can neither list nor clear them. */
	scope?: string;
	/** The same `policy` the host gives the extension, so both open the store with one routing policy.
	 * The admin runs no model; an invalid policy is refused here as it would be there. */
	policy?: { routing?: HostRoutingPolicy; dream?: Partial<DreamPolicy> };
	/** Create an empty store when there is none. Default false: a missing store is an error, so a
	 * mistyped directory is not mistaken for a user with no memories. */
	create?: boolean;
}

/** A JSON-shaped management interface over one store, for a host's own UI. It changes records only
 * through the same operations `/memory` uses, so every change is recorded in history and undoable.
 * It runs no model, reads no policy file and never imports legacy ledgers. It is safe beside a running
 * Pi on the same store (SQLite WAL, the same as two Pi processes). Nothing here is used unless a host
 * calls it. */
export function openMemoryAdmin(options: MemoryAdminOptions): MemoryAdmin {
	if (!options || typeof options.stateDir !== "string" || !options.stateDir) throw new Error("openMemoryAdmin needs a stateDir");
	if (options.scope !== undefined && (typeof options.scope !== "string" || !options.scope)) throw new Error("openMemoryAdmin scope must be a non-empty string");
	if (options.policy !== undefined && (!options.policy || typeof options.policy !== "object" || Array.isArray(options.policy))) throw new Error("Invalid host policy");
	const routing = hostRoutingPolicy(options.policy?.routing);
	hostDreamPolicy(options.policy?.dream);
	const stateDir = resolve(options.stateDir);
	if (options.create !== true && !existsSync(join(stateDir, "memory.sqlite"))) throw new CommandError(`No memory store in ${stateDir}`);
	const store = new MemoryStore(stateDir, { policy: routing, legacyImport: false });
	const bound = options.scope;
	// With a bound scope, ids from another scope read as unknown and store-wide calls are refused.
	const within = (scope?: string) => {
		if (bound !== undefined && scope !== undefined && scope !== bound) throw new CommandError("Scope is outside this admin");
		return bound ?? scope;
	};
	const place = (value: string | undefined, name: string) => {
		if (value !== undefined && (typeof value !== "string" || !value)) throw new CommandError(`${name} must be a non-empty string`);
		return value;
	};
	const byId = (id: string) => { const m = store.memory(id); return m && (bound === undefined || m.scope === bound) ? m : undefined; };
	const own = (id: string) => { if (bound !== undefined && !byId(id)) throw new CommandError("Unknown memory id"); return id; };
	const storeWide = <T>(run: () => T): T => { if (bound !== undefined) throw new CommandError("Not available to an admin bound to one scope"); return run(); };
	// Conflict partners both ways round, from one pass over the store (the same rule as the store's
	// conflictPartners, without a scan per record).
	const partnerIndex = (records = store.readMemories(bound)) => {
		const all = new Map(records.map((m) => [m.id, m]));
		const index = new Map<string, Set<string>>();
		const link = (a: string, b: string) => { if (!index.has(a)) index.set(a, new Set()); index.get(a)!.add(b); };
		for (const m of all.values()) if (m.status === "conflicted") for (const id of m.conflictsWith ?? []) {
			const other = all.get(id);
			if (other && other.status !== "forgotten" && other.scope === m.scope) { link(m.id, id); link(id, m.id); }
		}
		return index;
	};
	const show = (records: DurableMemory[], index = partnerIndex()) => {
		const now = Date.now();
		return records.map((m) => view(m, now, m.status === "forgotten" ? [] : [...index.get(m.id) ?? []]));
	};
	const brief = (records: DurableMemory[]) => records.filter((m) => bound === undefined || m.scope === bound).map((m) => ({ id: m.id, content: redact(m.content) }));
	const left = (eventId: string) => ({ eventId, stillSaid: brief(store.stillSaid(eventId)), wentAlong: brief(store.wentAlong(eventId)) });
	const newestFirst = (a: DurableMemory, b: DurableMemory) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || a.id.localeCompare(b.id);
	return {
		list({ scope, include = "active" } = {}) {
			// Partners share a scope, so the records read for the list are enough to find them.
			const records = store.readMemories(within(scope));
			return show(records.filter((m) => include === "all" || m.status !== "forgotten").sort(newestFirst), partnerIndex(records));
		},
		search(query, limit = 10) {
			const records = store.readMemories(bound);
			return show(selectRelevantMemories(records, recallQuery(query), limit, Date.now(), { includeDormant: true }), partnerIndex(records));
		},
		preferences() {
			const records = store.readMemories(bound);
			return show(records.filter((m) => m.kind === "preference" && m.status !== "forgotten").sort(newestFirst), partnerIndex(records));
		},
		conflicts() {
			const records = store.readMemories(bound);
			const index = partnerIndex(records);
			return show(records.filter((m) => m.status !== "forgotten"
				&& (m.status === "conflicted" || index.has(m.id))).sort(newestFirst), index);
		},
		get(id) {
			const m = byId(id);
			if (!m) return undefined;
			const history = store.memoryHistory(id).map((e) => ({ id: e.id, at: e.at, scope: e.scope, actor: e.actor, reason: redact(e.reason),
				changes: e.after.map((after, i) => ({ id: after.id, before: e.before[i] ? state(e.before[i]!) : null, after: state(after) })),
				...(e.kind && PROFILE_EVENT_KINDS.has(e.kind) && validHeader(e.profile, e.kind) ? { kind: e.kind, profile: copy(e.profile) } : {}) }));
			return { ...show([m], partnerIndex(store.readMemories(m.scope)))[0]!, history };
		},
		correct: (id, content) => left(store.act(own(id), "correct", content, bound)),
		confirm: (id) => ({ eventId: store.feedback(own(id), "accurate" satisfies FeedbackVerdict) ?? null }),
		conflict: (id, otherId) => ({ eventId: store.act(own(id), "conflict", own(otherId)) }),
		resolve: (keepId) => ({ eventId: store.settleConflict(own(keepId)) }),
		forget: (id) => left(store.act(own(id), "forget", undefined, bound)),
		pin: (id) => ({ eventId: store.act(own(id), "pin") }),
		unpin: (id) => ({ eventId: store.act(own(id), "unpin") }),
		clear({ scope } = {}) {
			scope = within(scope);
			const forgotten = store.readMemories(scope).filter((m) => m.status !== "forgotten").length;
			return { eventIds: store.forgetAll(scope), forgotten };
		},
		erase: () => storeWide(() => store.erase()),
		undo(eventId) {
			if (bound !== undefined && store.eventScope(eventId) !== bound) throw new CommandError("Unknown event id");
			const { event, skipped } = store.undoChanges(eventId, bound);
			if (!event) throw new CommandError(nothingUndone(skipped));
			return { eventId: event, skipped };
		},
		profile({ scope } = {}) {
			scope = within(place(scope, "scope"));
			return store.profileMembers(scope).filter(({ memory: m }) => bound === undefined || m.scope === bound).map(({ memory: m, probing }) => ({
				id: m.id, content: redact(m.content), basis: m.profile!.basis, applies: m.profile!.applies, ...(m.profile!.except && bound === undefined ? { except: [...m.profile!.except] } : {}), scope: m.scope, version: m.profile!.version,
				since: m.profile!.since, sessions: m.habit?.sessions ?? 0, lastSaidAt: m.habit?.lastAt ?? null, probing }));
		},
		undoProfile(version, { scope, applies } = {}) {
			if (version !== undefined && !Number.isSafeInteger(version)) throw new CommandError("undoProfile needs a version number, or none for the newest");
			scope = within(place(scope, "scope")); place(applies, "applies");
			const versions = store.profileVersions();
			const owners = new Set(versions.map((v) => v.owner));
			if (scope === undefined && owners.size > 1) throw new CommandError(`This store holds the profiles of ${owners.size} owners; give a scope of the one meant`);
			const owner = scope === undefined ? [...owners][0] : ownerOf(scope);
			// As the command: a project's own profile and the one that applies everywhere.
			const places = applies !== undefined ? [applies] : scope === undefined ? undefined : isPathScope(scope) ? [scope, GLOBAL] : [GLOBAL];
			const found = [...new Set(versions.filter((v) => v.owner === owner && v.version === version && (!places || places.includes(v.applies))).map((v) => v.applies))];
			if (found.length > 1) throw new CommandError(`Profile version ${version} is found in ${found.length} places (${found.join(", ")}); give applies`);
			const target = owner === undefined ? undefined : version === undefined ? store.latestProfileVersion(owner, places) : found[0] === undefined ? undefined : { version, applies: found[0] };
			if (!target) throw new CommandError(version === undefined ? "No profile version left to undo" : `No profile version ${version}${applies === undefined ? "" : applies === GLOBAL ? " everywhere" : ` in ${applies}`}`);
			const { events, undone, skipped } = store.undoVersionChanges(owner!, target.applies, target.version, bound);
			return { version: target.version, applies: target.applies, eventIds: events, undone, skipped };
		},
		status: () => storeWide(() => store.health()),
		exportData: () => storeWide(() => store.exportData()),
		export: (target) => storeWide(() => store.export(target)),
		disownedSessions: () => [...store.disownedSessions(bound)].map(([session, at]) => ({ session, at })),
		disownSessions(sessions) {
			if (!Array.isArray(sessions)) throw new CommandError("disownSessions needs an array of session ids");
			const { changed, skipped } = store.disownSessions(sessions, bound);
			return { changed, skipped: skipped.map(([session, reason]) => ({ session, reason })) };
		},
		reownSessions(sessions) {
			if (!Array.isArray(sessions)) throw new CommandError("reownSessions needs an array of session ids");
			const { changed, skipped } = store.reownSessions(sessions, bound);
			return { changed, skipped: skipped.map(([session, reason]) => ({ session, reason })) };
		},
		dreamRuns: (limit = 10) => store.dreamRuns(limit).map((r) => ({ id: r.id, startedAt: new Date(r.startedAt).toISOString(),
			finishedAt: new Date(r.finishedAt).toISOString(), summary: Object.fromEntries(Object.entries(r.data).filter(([key]) => key !== "untold" && key !== "unansweredTold")) })),
		undoDream: (runId) => storeWide(() => store.undoDreamRun(runId)),
		close: () => store.close(),
	};
}
