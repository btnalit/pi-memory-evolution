import { openDatabase, type Database } from "./sqlite.ts";
import { containment, features, featuresOf, foldPlural, forgetFeatures, mentions } from "./search.ts";
import { BUSY_TIMEOUT_MS, MAX_ALIAS_RECORDS, MAX_CANDIDATES, MAX_CLAIMS, RELATED_CONTAINMENT } from "./limits.ts";
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, openSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { extractStructuredMemories, MAX_CLAIM_CHARS, MIN_CLAIM_CHARS, type Claim } from "./extractor.ts";
import { loadLegacyImport, emptyLegacyDigest } from './legacy.ts';
import { legacyFiles } from './legacy-files.ts';
import { clipBytes, fingerprint, redact, redactEvidence, REDACTION_VERSION } from "./privacy.ts";
import { validSearchTerms } from "./search.ts";
import { mergeQuotes, quotesOf, sourceEvidence, validEvidence, validFeedback, validQuotes, verifyQuote, mayReplace, FEEDBACK_VERDICTS, type Evidence, type MemoryFeedback, type FeedbackVerdict, type Quote } from "./quality.ts";
import { EVOLUTION_TIMEOUT_MS, LEASE_GRACE_MS, MAX_FAILURES, MAX_OUTPUT_FAILURES, PAUSED_SQL, FAILURE_CODES, REFUSED, ROUTE_CODES, EvolutionError, restUntil, retryAt, type FailureCode } from "./recovery.ts";
import { CommandError } from "./command-error.ts";
import { isPathScope } from "./origin.ts";
import { rejection, salvageable, type DroppedClaim, type RecordAliases, type RecordQuote, type SameThing } from './output.ts';
import { modelLabel, OUTPUT_PROTOCOL_VERSION, parseDiagnostic, validDiagnostic, type Diagnostic, type DiagnosticReason } from './diagnostics.ts';
import { SCHEMA_VERSION, SUPPORTED_SCHEMAS } from './limits.ts';
import { answeredSince, budgetUntil, reserveCall, finishCall, takeNotice, noticeTaken, routeUntil, routeCode, estimatedCost, type CallOptions } from './processing-state.ts';
import { emptyUntil, reliability, routeRecords, routeYields, seedFromHistory, unreliable, EMPTY_MIN_CHARS, ROUTE_STATS_HALF_LIFE_MS, type RouteRecord, type RouteYield } from './route-stats.ts';
import { loadRoutingPolicy, type RoutingPolicy } from './routing-policy.ts';
import { MAX_ANCESTORS, openWork, versionDrafts } from './versions.ts';
import { CONFLICT_EXPIRY_MS, DREAM_REVERTED, MAX_DREAM_ATTEMPTS, disowned, type DreamContext } from './dream-select.ts';
import type { DreamEdit } from './originals.ts';
import { folded, MAX_KEPT, mergeSeen, seenOf, sessionOfSource, validHabit, validProfile, validSeen, withSeen, type Habit, type Profile, type SeenPair } from './seen.ts';
import { awaiting, checkProfilePlan, groupHeader, member, onProbe, parseProfileState, probeAfter, probeOf, PROFILE_EVENT_KINDS, recoverClock, restoreStanding, standingOf, undoHeader, undoUnits, validHeader, wentOut, type ProbeOut, type ProfileEventKind, type ProfileHeader, type ProfilePlan, type ProfileState, type Clock } from './profile.ts';
import { habitId, ownerOf, ownWords, parseHabitState, saysElseThan, sessionDays } from './patterns.ts';
import { mergeNotice, NOTICE_LINES, parseNoticeMarks, saysSomething, TURNED_DOWN_VERSIONS, type NoticeClock, type NoticeEvent, type NoticeMarks } from './profile-notice.ts';
import { CJK, halvesOf } from './halves.ts';
import { changeOfMind, MAX_CHANGE_CHARS, statedIn, withoutPasted } from './learning.ts';
import { dayBook, type SourceDay } from './data-days.ts';
import { appliesHere, endOf, takenBack } from './resident.ts';
import { cannotBeSame, draftsOf, onlyPasted, sameWords, saidAgain, saidOnlyOf, saysAllOf, saysNoMore, saysNothing, settledOn, stillSaid, withoutRefused, type Refused, type Since, type Typed } from './refused.ts';
import { addHostTotals, parseHostTotals, type HostTotals } from './host-counts.ts';
import { parseProgramMessages, programMessagesText, withProgramMessage, type ProgramMessages } from './program-messages.ts';
import { copiesIn, KEPT_METADATA, KEPT_TABLES, Overtaken, parseEraseMark, type Erased, type EraseMark } from './erase.ts';

export type RetryMode = boolean | 'auto' | 'fallback';
/** A source whose first go is used up. It rests, and then gets one call at a time (`restUntil`). */
const pausedSQL = (p: RoutingPolicy, calls = 'calls') => `(${PAUSED_SQL} OR ${calls}>=${p.sourceCalls} OR call_ms>=${p.sourceTimeMs})`;
// Selection and claim both check source budgets; route/global waits never modify source retry_at.
const AUTOMATIC = "(state IN ('pending','failed') AND retry_at<=?)";

/** An event that changed a memory. In-flight model results are measured against these only: a
 * capture with no local claims, feedback, a pin, or a reply that changed nothing all write an event
 * but change no memory, and each one used to make every in-flight result in the scope `stale`. The
 * same expression backs a partial index, so the check stays O(log n) however many events accrue. */
export const CHANGED_EVENT_SQL = "json_array_length(json_extract(data,'$.after'))>0";
export type MemoryKind = "fact" | "preference" | "decision" | "project_state";
export interface DurableMemory {
	id: string;
	kind: MemoryKind;
	content: string;
	/** Capture origin, not a recall boundary or a guaranteed project identity. */
	scope: string;
	sourceEntryId: string;
	createdAt: string;
	updatedAt: string;
	revision: number;
	layer: "durable" | "pinned";
	status: "provisional" | "confirmed" | "forgotten" | "conflicted";
	/** Exact superseded content, carried across explicit legacy adoption. */
	suppressedHashes?: string[];
	searchTerms?: string[];
	/** When this record was last confirmed by later evidence, as distinct from last changed. Decay
	 * and dormancy run from it; `updatedAt` does not move, because it is the replacement authority
	 * gate and moving it would make a refreshed record refuse a legitimately older queued source.
	 * Missing on records nothing has reconfirmed, which simply means decay runs from `updatedAt`. */
	reinforcedAt?: string;
	/** Host-assigned provenance; missing on old records means unknown, never verified. */
	evidence?: Evidence;
	feedback?: MemoryFeedback;
	/** On a retired record: the record that took its place (a replacement, or the current version of a
	 * summary's state). A progress update nominated for the retired record follows it there. Older
	 * releases ignore the field and carry it through their edits. */
	supersededBy?: string;
	/** With `supersededBy`, and the same id: that record says the very same thing, so this one is another wording of it and gave way to
	 * no other value (K68, `folded` in seen.ts). Older releases ignore the field and carry it through their edits. */
	sameAs?: string;
	/** On a record dreaming merged others into: the records it absorbed (most recent eight). */
	mergedFrom?: string[];
	/** On a conflicted record: the records it was found to contradict, when known (at most eight). A
	 * record marked wrong by feedback has none. Older releases ignore the field and carry it through
	 * their edits, so it is only meaningful while the record is conflicted. */
	conflictsWith?: string[];
	/** The sessions and days this record was said in, when more than its own source: a restatement in
	 * another session, a duplicate dreaming retired into it, or a source that later reaffirmed it.
	 * Habits are counted over these (see patterns.ts). Missing means only its own source said it.
	 * Older releases ignore the field and carry it through their edits. */
	seen?: SeenPair[];
	/** On a habit dreaming found from other records: what it rests on (see patterns.ts). */
	habit?: Habit;
	/** When the person said this record is not their own words (`/memory notmine`), as on a brief
	 * another program typed into their session. It then rests on a summary and dreaming leaves it
	 * alone. Their own statement or correction of it later makes it theirs again. Older releases ignore
	 * the field and carry it through their edits, so it is only meaningful while the record rests on a
	 * summary. */
	notMine?: string;
	/** In the person's profile: the register's member (see `Profile` in seen.ts). */
	profile?: Profile;
	/** F17: the person's own words behind a record filed from a summary of a session that showed the
	 * resident block, one per session, each found verbatim by the host in that session's own turns
	 * (quality.ts `verifyQuote`). Only such a session counts for a line it showed, or toward a pattern
	 * joining (patterns.ts `Shown`). Only on a record resting on a summary. Older releases ignore the
	 * field and carry it through their edits. */
	quotes?: Quote[];
}
export interface Source {
	id: string;
	scope: string;
	kind: "summary" | "user" | "progress";
	content: string;
	createdAt: string;
	/** Host-selected existing project-state IDs; tools cannot nominate their own targets. */
	targets?: string[];
	/** Captured in a session nobody typed in (a program's run, or one only other extensions prompted):
	 * learned from as usual, never counted toward the user's habits. Older releases ignore it. */
	automated?: true;
	/** F17 convention 7: on a summary of a session that showed the resident block, the person's own turns
	 * in it (redacted, at most MAX_TURN_BYTES), kept only so learning's quotes can be checked against
	 * them; dropped when the source's learning is done (a trigger on `sources`). */
	turns?: string[];
	/** On a summary, what the host knows of the conversation it tells of (F46), never sent to a model: the time of the
	 * oldest thing in it (1970 when that is not known), and of the newest the summary tells of where that is before it
	 * was written, as Pi keeps the last messages of a conversation out of its summary. */
	from?: string;
	until?: string;
	/** On a summary: the texts (fingerprints) no longer in use that the person says again in that conversation (F46). */
	again?: string[];
	/** And the words in it (fingerprints) by which the person settles there on something else than what they had turned down. */
	settled?: string[];
	/** On a message the person typed with nothing that marks it as lasting: they say that something is otherwise now
	 * (`changeOfMind`). It may change a record, never add one (K34). */
	change?: true;
	/** On a message the person typed, found that way: the records it may change. */
	about?: string[];
}
/** A source as a model is sent it: without what only the host reads (F46, K34). */
export const asSent = (source: Source): Source => ({ ...source, from: undefined, until: undefined, again: undefined, settled: undefined, change: undefined, about: undefined });
/** The person's own turns kept with one summary, at most (F17 convention 7). */
export const MAX_TURN_BYTES = 8192;
/** The turns as kept: redacted, empty ones dropped, the newest that fit MAX_TURN_BYTES in their order
 * (one longer than that alone is cut to its start). */
function keptTurns(turns: readonly string[]): string[] {
	const all = turns.filter((t) => typeof t === "string").map((t) => redact(t).trim()).filter(Boolean);
	const kept: string[] = [];
	let bytes = 0;
	for (let i = all.length - 1; i >= 0; i--) {
		const turn = kept.length ? all[i]! : clipBytes(all[i]!, MAX_TURN_BYTES).trim();
		const size = Buffer.byteLength(turn) + (kept.length ? 1 : 0);
		if (bytes + size > MAX_TURN_BYTES) break;
		kept.unshift(turn); bytes += size;
	}
	return kept;
}
/** What they typed as kept: without what is pasted into it, redacted, the newest that fit MAX_TURN_BYTES, oldest first. Of a long message only its
 * first and its last paragraph, and those only if they say that something changes: the rest may be a document (K63). */
function keptTyped(said: readonly Typed[]): { text: string; at: number }[] {
	const kept: { text: string; at: number }[] = [];
	for (let bytes = 0, i = said.length - 1; i >= 0; i--) {
		const { text, at } = said[i]!, own = withoutPasted(text).trim(), parts = own.split(/\n\s*\n/u).map((p) => p.trim()).filter(Boolean);
		if (!own) continue;
		const short = redact(own.length <= MAX_CHANGE_CHARS ? own : [...new Set([parts[0]!, parts.at(-1)!])].filter((p) => changeOfMind(p)).join("\n\n")).trim();
		if (short && (bytes += Buffer.byteLength(short) + 1) > MAX_TURN_BYTES) break;
		if (short) kept.unshift({ text: short, at });
	}
	return kept;
}
/** Whether a record may go into a learning request; undefined when nobody was asked about it as it stands now. */
export type Learnable = (memory: DurableMemory) => boolean | undefined;
export interface EvolutionRun {
	source: Source;
	attempt: number;
	generation: number;
	/** Everything the host may reason about locally: duplicate detection and alias enrichment. */
	memories: DurableMemory[];
	/** The subset actually shown to the model, and therefore the only records it may name in
	 * `replaces`. Naming anything else means it invented an ID it was never given. */
	candidates: DurableMemory[];
	/** Those of them said after all the source tells of (F46): a claim about the same thing is out of date. */
	newer?: string[];
	/** Those the source does not mention: shown so that it can tell which it changes, and confirmed by nothing it says. */
	unnamed?: string[];
	/** Two of them may say the same thing, so a change has to reach both (K48). */
	twice?: true;
	/** Drafts of this summary's own lines are among them, beside other records: what may not be learned has to put its draft away (K56). */
	drafts?: true;
	/** A draft filed by its heading is among them, and may say what another says already (K68). */
	same?: true;
	/** One that no summary may change is among them, and the person's own words of that conversation are at hand (K60). */
	hears?: true;
	outputFailures: number;
	previousError: FailureCode | '';
	previousDiagnostic: Diagnostic;
	timeoutMs: number;
	correctOutput: boolean;
	/** Set by evolve when the model's context left room to ask about fewer records than
	 * MAX_ALIAS_RECORDS: the reply is asked about this many and aliases for no others are taken. */
	aliasLimit?: number;
}
/** A record the person turned down (`MemoryStore.textsActedOn`). */
interface TurnedDown { was: DurableMemory; at: number; row: number; event: string; read: boolean; undid?: string; /** They forgot everything. */ all?: boolean;
	/** The record stands on, with another text. */ inPlace?: true; /** It went with another: only what says this itself is turned down (`Refused`). */ itself?: boolean;
	/** That says something else, and was last said then. */ since?: number }
interface Event {
	id: string;
	at: string;
	scope: string;
	actor: string;
	reason: string;
	before: (DurableMemory | null)[];
	after: DurableMemory[];
	/** On an undo: the event it reverted, and the block rows (scope, hash) it added and removed, so that
	 * undoing the undo puts back exactly what it changed. */
	undoes?: string;
	blocks?: { added: [string, string][]; removed: [string, string][] };
	/** On a change to the person's profile (profile.ts): which kind, and what it did. Older releases
	 * ignore both and undo such an event like any other. */
	kind?: ProfileEventKind;
	profile?: ProfileHeader;
	/** What the person did to a line that holds in several projects is one event in each, all with this key: undoing one of them
	 * undoes them all (K91). An older release undoes the one it is given. */
	together?: string;
}
/** What an act of the person's took away, as it was: not a record that only lost its partner in a conflict. */
const tookAway = (e: Event): DurableMemory[] => e.before.filter((m, i): m is DurableMemory => !!m && (e.after[i]!.status === "forgotten" || (e.after[i]!.status === "conflicted" && m.status !== "conflicted") || e.after[i]!.content !== m.content));
/** Why undoing a change to the profile left a record as it is. */
export type UndoSkip = "changed by you since" | "changed since by a later change" | "already undone";
/** What an undo wrote (`events`, the first as `event`; none when nothing could be undone), the records
 * it changed back, and the records it left as they are. */
export interface ProfileUndo { event?: string; events: string[]; undone: string[]; skipped: { id: string; why: UndoSkip }[] }
/** Everything `/memory export` writes, as one JSON-shaped object. */
export interface MemoryExport {
	format: "pi-memory-evolution/export";
	version: 1;
	schema: string;
	exportedAt: string;
	notice: string;
	/** Every record, forgotten ones too, content through the secret filter. */
	memories: Omit<DurableMemory, "suppressedHashes">[];
	/** The whole history, oldest first. */
	events: (Omit<Event, "before" | "after" | "blocks"> & { before: (Omit<DurableMemory, "suppressedHashes"> | null)[]; after: Omit<DurableMemory, "suppressedHashes">[] })[];
	/** What each captured source is and where its learning stands, never its text. */
	sources: (Omit<Source, "content" | "turns"> & { state: string })[];
}
/** How the store is doing, for a host's page or monitoring: numbers, times, fixed codes and the host's own
 * header names, never a text, an id or a model's name. Times are ISO. */
export interface StoreStatus {
	at: string;
	/** Sources (messages, summaries, tool results) by where their learning stands; one that is done is in none. */
	learning: {
		/** An import of old ledgers a standalone Pi began has failed or not finished, and a standalone Pi learns
		 * nothing until it is repaired. An embedded extension is not held up by it. */
		blocked: "legacy_import" | null;
		/** Not tried yet, or broken off by a shutdown. */
		waiting: number;
		running: number;
		/** Failed, or its process ended in the middle: tried again by itself. */
		failed: number;
		/** At rest: failed too often, or used up its calls or time, and tried again by itself after each rest. By the policy given. */
		paused: number;
		/** The time of the oldest source that is `waiting` or `failed`. It stays until that source is learned from,
		 * so it shows learning that is stuck; sources also wait while no Pi runs. */
		oldestWaitingAt: string | null;
		/** When a source was last learned from, whether or not that changed a record. */
		lastLearnedAt: string | null;
		/** The latest failure of a source that is still not learned from, one that is `paused` too. */
		lastFailure: { at: string; code: FailureCode } | null;
	};
	/** The model calls of learning and dreaming, by every process, beside the ceilings of the policy given. The cost
	 * is the provider's or an estimate from its prices; a call with neither counts as 0. */
	calls: { lastHour: number; perHour: number; lastDay: number; usdLastDay: number; usdPerDay: number | null };
	dreaming: {
		/** When the last run began, a manual one too. */
		lastRunAt: string | null;
	};
	/** The last time the memory was erased. */
	erased: { at: string; scrubbed: boolean } | null;
	/** What went wrong with the host's own callbacks since the store was made or last erased, over every process. A
	 * running extension adds to it when a turn ends and when the session closes. */
	host: {
		/** By `HostCount`, how often and when last; one that never happened is not there. */
		counts: Record<string, { n: number; last: string }>;
		/** Header names of `requestHeaders` that were not sent (at most 50 each): `reserved` for credentials, framing or
		 * the provider's protocol; already `present` in what Pi or the model's configuration sends; `tooLong`. */
		droppedHeaders: { reserved: string[]; present: string[]; tooLong: string[] };
	};
}
/** Why nothing was undone, for the person. */
export function nothingUndone(skipped: ProfileUndo["skipped"]): string {
	const by = new Map<UndoSkip, number>();
	for (const s of skipped) by.set(s.why, (by.get(s.why) ?? 0) + 1);
	return `Nothing undone: ${[...by].map(([why, n]) => `${n} record(s) ${why}`).join(", ") || "no change left to undo"}`;
}
export type MemoryAction = "correct" | "forget" | "pin" | "unpin" | "conflict" | "resolve" | "adopt";
export const MEMORY_KINDS = new Set<MemoryKind>(["fact", "preference", "decision", "project_state"]);
/** What no summary may change: the person said or settled it, or a tool saw the state. */
const firm = (m: DurableMemory): boolean => !mayReplace(m, { basis: "summary", method: "model", sourceId: m.sourceEntryId, at: m.updatedAt });
/** Room for the paragraphs only some requests have (`NEWER_PROMPT`, `TWICE_PROMPT`, `DRAFTS_PROMPT`, `SAME_PROMPT`, `IN_PASSING_PROMPT`), beside the room every call has. */
const NEWER_PROMPT_BYTES = 300, TWICE_PROMPT_BYTES = 500, DRAFTS_PROMPT_BYTES = 950, SAME_PROMPT_BYTES = 700, CHANGE_PROMPT_BYTES = 900, HEAR_PROMPT_BYTES = 700;
/** How many messages of theirs one change is looked for in, not counting the last word on it after those, and a whole summary's: each is a call. */
const MAX_HEARD = 2, MAX_HEARD_ALL = 6;
/** Of what gave way to a record: how much is looked at when that is turned down, or said again. */
const MAX_WENT = 24;
/** How many records a message of the person's does not name are shown with it. */
const MAX_UNNAMED = 24;
/** With each line of a summary that was filed as a draft: how many of the records closest to it are shown though the summary does
 * not name them, and how many such in all (K53). So with each record shown: the drafts closest to it (K58). */
const MAX_CLOSEST = 3, MAX_BESIDE = 12;
/** Filed by a summary's heading as it stood there: no model has held it against what else is on record. */
const filedByHeading = (m: DurableMemory): boolean => m.evidence?.method === "local";
/** What of the store a source is learned from with. */
type Shown = { memories: DurableMemory[] } & Required<Pick<EvolutionRun, "candidates" | "newer" | "unnamed">> & { twice: boolean; drafts: boolean; same: boolean; hears: boolean };
const active = (m: DurableMemory) => m.status !== "forgotten" && m.status !== "conflicted";
/** A Pi session id as `sessionOfSource` reads it out of a source id. */
const validSession = (session: unknown): session is string => typeof session === "string" && !!session && session.length <= 512 && !/[\u0000-\u001f:]/u.test(session);
/** How many sessions `/memory notmine --session` can mark in all. */
const MAX_DISOWNED_SESSIONS = 4096;
/** Freezes a value and everything inside it, in place. */
export function deepFreeze<T>(value: T): T {
	if (value && typeof value === "object" && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const inner of Object.values(value as object)) deepFreeze(inner);
	}
	return value;
}
/** The shown records a reply is asked to give aliases: active, not pinned and with none yet; the
 * drafts this very source filed first, then the rest in the order shown, at most MAX_ALIAS_RECORDS
 * (fewer when a tight context leaves room for fewer: the run's aliasLimit, set by evolve). The call that learns a summary is the one certain to show the drafts that summary filed, so they
 * go first; an older draft takes a place left over whenever a later source shows it again, which is
 * how a backlog fills in without a call of its own. Evolution lists these in the payload and
 * finishEvolution takes aliases for these and no others, so what is asked and what is taken cannot
 * drift apart. A progress source only updates its nominated records and is asked for none. */
export function aliasRequests(run: Pick<EvolutionRun, "source" | "candidates" | "aliasLimit">): string[] {
	if (run.source.kind === "progress") return [];
	const open = run.candidates.filter((m) => active(m) && m.layer !== "pinned" && !m.searchTerms?.length);
	return [...open.filter((m) => m.sourceEntryId === run.source.id), ...open.filter((m) => m.sourceEntryId !== run.source.id)]
		.slice(0, Math.min(MAX_ALIAS_RECORDS, run.aliasLimit ?? MAX_ALIAS_RECORDS)).map((m) => m.id);
}
/** Records changed this recently may be in flight in another process; dreaming leaves them for later. */
const DREAM_SETTLE_MS = 10 * 60_000;
const DREAM_LEASE_MS = 15 * 60_000;
/** How long opening a store waits for other processes to finish an erase they kept from the file. */
const SCRUB_ON_OPEN_MS = 100;
/** Whether an event stands undone: it was undone, and that undo was not itself undone, and so on.
 * `undoneBy` gives the newest event that undid one. */
function standsUndone(id: string, undoneBy: (id: string) => string | undefined): boolean {
	let undone = false;
	for (let at = undoneBy(id), n = 0; at !== undefined && n < 64; at = undoneBy(at), n++) undone = !undone;
	return undone;
}
/** Dream results a host has not taken that are given again at a session's first prompt, the newest ones. */
const UNTOLD_RUNS = 20;
/** Calls of one source called off within a day after which it rests before the next. */
const MAX_CALLED_OFF = 4;

/** `cut`: how many runs in a row ended before their work was done, since one that had an answer. `down`: how many as no model could be reached. */
export interface DreamState { lastRunAt?: string; watermark: number; waiting: number; cut?: number; down?: number }
/** Content-addressed: the same claim of the same kind in the same origin is one record. */
const claimId = (scope: string, kind: MemoryKind, content: string) => fingerprint(JSON.stringify([scope, kind, content]));

/** One transactional database: no cross-file commits, process locks or replay scans. */
export class MemoryStore {
	private db: Database;
	/** What records said before the person put them right (`putRight`), and the last event that was read for it. */
	private saidBefore: { row: number; id: string; texts: Map<string, string[]> } | undefined;
	private cache = new Map<string, { version: number; memories: DurableMemory[]; frozen?: ReadonlyMap<string, Readonly<DurableMemory>> }>();
	readonly stateDir: string;
	readonly policy: RoutingPolicy;
	/** Embedded with one fixed host scope: a blocked text is blocked whatever origin it was blocked in,
	 * so a forget made before the host set its scope (under a working directory, or `legacy`) holds. */
	private readonly sharedBlocks: boolean;
	/** False when embedded: no automatic legacy import runs, and one left pending or failed by a
	 * standalone open is set aside for this process only (the stored state is not changed). */
	private readonly autoImport: boolean;
	/** A host set the routing policy, so recovery.json is not read and messages must not point to it. */
	private readonly hostPolicy: boolean;
	/** On a view for one piece of work (`guarded`): run first in each of its transactions, and refuses by throwing. */
	private check?: () => void;
	/** `policy`: a host-set routing policy (routing-policy.ts `hostRoutingPolicy`). Given, recovery.json
	 * and locality.json are not read. Absent, the files apply as they always have.
	 * `legacyImport: false`: JSONL ledgers found in the store directory are never imported
	 * automatically (a new database records `not_found`), an automatic import a standalone open left
	 * pending or failed neither runs nor blocks learning, and `/memory import` still imports explicitly.
	 * `sharedBlocks`: see the field. */
	constructor(stateDir: string, options: { policy?: RoutingPolicy; legacyImport?: boolean; sharedBlocks?: boolean } = {}) {
		this.sharedBlocks = options.sharedBlocks === true;
		this.autoImport = options.legacyImport !== false;
		this.hostPolicy = options.policy !== undefined;
		this.stateDir = stateDir;
		this.policy = options.policy ?? loadRoutingPolicy(stateDir);
		mkdirSync(stateDir, { recursive: true, mode: 0o700 });
		const file = join(stateDir, "memory.sqlite");
		try { const fd = openSync(file, "wx", 0o600); closeSync(fd); }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
		if (!lstatSync(file).isFile() || lstatSync(file).isSymbolicLink()) throw new Error("Memory database must be a regular file");
		chmodSync(file, 0o600);
		this.db = openDatabase(file);
		try {
			if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='metadata'").get()) {
				const schema = this.db.prepare("SELECT value FROM metadata WHERE key='schema'").get();
				if (schema && !SUPPORTED_SCHEMAS.includes(String(schema.value))) throw new Error("Unsupported memory database version");
			}
			this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
				CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
				CREATE TABLE IF NOT EXISTS memories (id TEXT PRIMARY KEY, scope TEXT NOT NULL, hash TEXT NOT NULL, data TEXT NOT NULL);
				CREATE INDEX IF NOT EXISTS memories_scope_hash ON memories(scope,hash);
				CREATE TABLE IF NOT EXISTS sources (id TEXT PRIMARY KEY, data TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', attempt INTEGER NOT NULL DEFAULT 0, lease INTEGER NOT NULL DEFAULT 0);
				CREATE INDEX IF NOT EXISTS sources_scope_state ON sources(json_extract(data,'$.scope'),state);
				CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, scope TEXT NOT NULL, data TEXT NOT NULL);
				CREATE INDEX IF NOT EXISTS events_scope ON events(scope);
				CREATE INDEX IF NOT EXISTS events_scope_changes ON events(scope) WHERE ${CHANGED_EVENT_SQL};
				CREATE TABLE IF NOT EXISTS blocked (scope TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(scope,hash));
				CREATE INDEX IF NOT EXISTS blocked_hash ON blocked(hash);
				CREATE TABLE IF NOT EXISTS resident_shown (session TEXT NOT NULL, habit TEXT NOT NULL, pattern TEXT NOT NULL, shown_at TEXT NOT NULL, PRIMARY KEY(session,habit));
				CREATE TRIGGER IF NOT EXISTS sources_done_drop_turns AFTER UPDATE OF state ON sources
					WHEN NEW.state='done' AND json_extract(NEW.data,'$.turns') IS NOT NULL
					BEGIN UPDATE sources SET data=json_remove(NEW.data,'$.turns') WHERE id=NEW.id; END;
				CREATE TRIGGER IF NOT EXISTS sources_done_drop_typed AFTER UPDATE OF state ON sources
					WHEN NEW.state='done' BEGIN DELETE FROM metadata WHERE key='typed:'||NEW.id; END;`);
			this.transaction(() => {
				const schema = this.db.prepare("SELECT value FROM metadata WHERE key='schema'").get();
				if (schema && !SUPPORTED_SCHEMAS.includes(String(schema.value))) throw new Error("Unsupported memory database version");
				if (!["4", "5", "6", "7"].includes(String(schema?.value))) {
					const columns = new Set(this.db.prepare("PRAGMA table_info(sources)").all().map((r) => r.name));
					for (const [name, type] of [["failures", "INTEGER NOT NULL DEFAULT 0"], ["retry_at", "INTEGER NOT NULL DEFAULT 0"],
						["failed_at", "INTEGER NOT NULL DEFAULT 0"], ["last_error", "TEXT NOT NULL DEFAULT ''"]]) {
						if (!columns.has(name)) this.db.exec(`ALTER TABLE sources ADD COLUMN ${name} ${type}`);
					}
					// Old errors have no known cause/time. Make them eligible without inventing either.
					this.db.exec("UPDATE sources SET failures=MIN(MAX(attempt,1),5),last_error='unknown' WHERE state='failed' AND failures=0");
				}
				const columns = new Set(this.db.prepare('PRAGMA table_info(sources)').all().map(r => r.name));
				for (const [name, type] of [['output_failures', 'INTEGER NOT NULL DEFAULT 0'], ['diagnostic', "TEXT NOT NULL DEFAULT '{}'"], ['calls', 'INTEGER NOT NULL DEFAULT 0'], ['call_ms', 'INTEGER NOT NULL DEFAULT 0'], ['call_models', "TEXT NOT NULL DEFAULT '[]'"], ['last_checked', 'INTEGER NOT NULL DEFAULT 0'], ['corrections', 'INTEGER NOT NULL DEFAULT 0']]) {
					if (!columns.has(name)) this.db.exec(`ALTER TABLE sources ADD COLUMN ${name} ${type}`);
				}
				// Historical attempts have no detailed response history. Preserve their budgets, don't invent counts.
				this.db.exec(`CREATE TABLE IF NOT EXISTS model_calls (source_id TEXT NOT NULL, attempt INTEGER NOT NULL, model TEXT NOT NULL, at INTEGER NOT NULL,
					outcome TEXT NOT NULL DEFAULT 'running', finished_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(source_id,attempt));
					CREATE INDEX IF NOT EXISTS model_calls_window ON model_calls(model,at);
					CREATE INDEX IF NOT EXISTS model_failures_window ON model_calls(model,finished_at) WHERE outcome='failed';
					CREATE TABLE IF NOT EXISTS recovery_notices (id TEXT PRIMARY KEY, at INTEGER NOT NULL);`);
				const callColumns = new Set(this.db.prepare('PRAGMA table_info(model_calls)').all().map(r => r.name));
				for (const [name, type] of [['provider', "TEXT NOT NULL DEFAULT ''"], ['code', "TEXT NOT NULL DEFAULT ''"], ['reserved_usd', 'REAL'], ['charged_usd', 'REAL'], ['input_tokens', 'INTEGER'], ['output_tokens', 'INTEGER']]) {
					if (!callColumns.has(name)) this.db.exec(`ALTER TABLE model_calls ADD COLUMN ${name} ${type}`);
				}
				this.db.exec('CREATE TABLE IF NOT EXISTS route_health (id TEXT PRIMARY KEY, until INTEGER NOT NULL, code TEXT NOT NULL)');
				// Dreaming's run log and what it has already looked at. New tables: older releases ignore them.
				this.db.exec(`CREATE TABLE IF NOT EXISTS dream_runs (id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, finished_at INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL DEFAULT '{}');
					CREATE TABLE IF NOT EXISTS dream_seen (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL);`);
				// A new table, not a schema change: an older release sharing this store simply ignores it.
				if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='route_stats'").get()) {
					this.db.exec('CREATE TABLE route_stats (model TEXT PRIMARY KEY, ok REAL NOT NULL, invalid REAL NOT NULL, refused REAL NOT NULL, at INTEGER NOT NULL)');
					seedFromHistory(this.db, Date.now());
				}
				// Output receipts (route-stats.ts): a new table, which older releases ignore.
				this.db.exec('CREATE TABLE IF NOT EXISTS route_yield (model TEXT PRIMARY KEY, produced REAL NOT NULL, empty REAL NOT NULL, streak INTEGER NOT NULL, at INTEGER NOT NULL)');
				if (schema?.value === '6') {
					// v6 mixed route waits into source backoff. Restore only the known v6 scheduling formula.
					this.db.exec("UPDATE sources SET retry_at=0 WHERE state='pending'");
					for (const row of this.db.prepare("SELECT id,failures,failed_at FROM sources WHERE state='failed' AND failed_at>0").all())
						this.db.prepare('UPDATE sources SET retry_at=MIN(retry_at,?) WHERE id=?').run(retryAt(Number(row.failures), Number(row.failed_at)), row.id);
					for (const row of this.db.prepare('SELECT source_id,COUNT(*) AS n FROM model_calls GROUP BY source_id').all())
						this.db.prepare('UPDATE sources SET calls=? WHERE id=?').run(row.n, row.source_id);
					for (const row of this.db.prepare('SELECT id FROM sources WHERE calls>0').all()) {
						const models = this.db.prepare('SELECT DISTINCT model FROM model_calls WHERE source_id=?').all(row.id).map(r => String(r.model));
						this.db.prepare('UPDATE sources SET call_models=? WHERE id=?').run(JSON.stringify(models), row.id);
					}
				}
				this.db.exec("CREATE INDEX IF NOT EXISTS sources_recovery ON sources(state,retry_at); CREATE INDEX IF NOT EXISTS sources_running_lease ON sources(lease) WHERE state='running'");
				this.db.exec("CREATE TABLE IF NOT EXISTS feedback_receipts (source_id TEXT NOT NULL, memory_id TEXT NOT NULL, verdict TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(source_id,memory_id)); CREATE INDEX IF NOT EXISTS feedback_recent ON feedback_receipts(memory_id,verdict,at)");
				if (!this.db.prepare("SELECT 1 FROM metadata WHERE key='legacy_import'").get()) {
					const imported = this.db.prepare("SELECT 1 FROM events WHERE json_extract(data,'$.actor')='migration' LIMIT 1").get();
					const legacy = this.db.prepare("SELECT 1 FROM memories WHERE scope='legacy' LIMIT 1").get();
					this.setImportState({ state: !schema && options.legacyImport !== false ? 'pending' : imported ? 'completed' : legacy ? 'unknown' : 'not_found' });
				}
				const imported = this.importState();
				if (imported.state === 'completed' && imported.count === 0 && emptyLegacyDigest(imported.digest)
					&& !this.db.prepare("SELECT 1 FROM events WHERE json_extract(data,'$.actor')='migration' LIMIT 1").get()) this.setImportState({ state: 'not_found' });
				this.blockLegacyForgets();
				// F44: what older releases captured does not say who was talking. Once, with nothing captured yet: from the start.
				if (!this.db.prepare("SELECT 1 FROM metadata WHERE key='speakers_since'").get()) this.db.prepare("INSERT INTO metadata VALUES ('speakers_since',?)")
					.run(new Date(this.db.prepare("SELECT 1 FROM sources LIMIT 1").get() ? Date.now() : 0).toISOString());
				// Nor does a session say which of its messages a program sent: known from here on.
				if (!this.db.prepare("SELECT 1 FROM metadata WHERE key='program_messages'").get()) this.saveProgramMessages({ since: Date.now(), sent: new Map() });
				this.db.prepare("INSERT INTO metadata VALUES ('schema',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(SCHEMA_VERSION);
			});
			this.reRedact();
			// Embedded, an automatic import that never ran or failed (a planted or malformed ledger) is set
			// aside rather than run; assertLearningReady lets learning go on. The stored state is left as it
			// is, so a standalone open of the same store still sees and reports it.
			if (this.autoImport && ['pending', 'failed'].includes(this.importState().state)) {
				// One that failed is tried at every open: once the files are in order, nobody has to ask for it.
				try { this.importLegacy(); } catch { /* Persisted failure blocks learning but leaves status/repair commands available. */ }
			}
			const erased = this.eraseMark();
			if (erased && !erased.scrubbed) this.scrub(erased.id, SCRUB_ON_OPEN_MS);
		} catch (error) { this.db.close(); throw error; }
	}
	close(): void { this.db.close(); }
	/** A store written before `redact` knew a credential format holds it at rest: in raw source evidence,
	 * and possibly in a claim or a history snapshot. Re-redact once per REDACTION_VERSION. Identities and
	 * hashes are left alone, so nothing is re-learned, re-added or re-ordered; a memory whose text changes
	 * is forgotten, because its remaining text is no longer the claim that was learned. secure_delete zeroes
	 * the overwritten cells and a passive checkpoint moves the clean pages into the main file without
	 * waiting on other Pi processes. No VACUUM: it may renumber rowids, which order sources and history. */
	private reRedact(): void {
		if (Number(this.db.prepare("SELECT value FROM metadata WHERE key='redaction'").get()?.value ?? 1) >= REDACTION_VERSION) return;
		const secure = Number(this.db.prepare('PRAGMA secure_delete').get()?.secure_delete ?? 0);
		this.db.exec('PRAGMA secure_delete=ON');
		try {
			const changed = this.transaction(() => {
				let n = 0;
				const clean = (m: DurableMemory | null) => m && redact(m.content) !== m.content ? { ...m, content: redact(m.content) } : m;
				for (const row of this.db.prepare('SELECT id,data FROM sources').all()) {
					const source = JSON.parse(String(row.data)) as Source;
					if (typeof source.content !== 'string') continue;
					const content = redactEvidence(source.kind, source.content);
					if (content === source.content) continue;
					this.db.prepare('UPDATE sources SET data=? WHERE id=?').run(JSON.stringify({ ...source, content }), row.id); n++;
				}
				for (const row of this.db.prepare('SELECT id,data FROM memories').all()) {
					const memory = JSON.parse(String(row.data)) as DurableMemory;
					if (typeof memory.content !== 'string' || redact(memory.content) === memory.content) continue;
					// The hash must describe the stored text, and the original text stays blocked from re-adding.
					this.db.prepare('INSERT OR IGNORE INTO blocked VALUES (?,?)').run(memory.scope, fingerprint(memory.content));
					this.db.prepare('UPDATE memories SET data=?,hash=? WHERE id=?').run(JSON.stringify({ ...memory, content: redact(memory.content), status: 'forgotten' }), fingerprint(redact(memory.content)), row.id); n++;
				}
				for (const row of this.db.prepare('SELECT id,data FROM events').all()) {
					const event = JSON.parse(String(row.data)) as Event;
					const next = { ...event, reason: redact(event.reason), before: event.before.map(clean), after: event.after.map(clean) };
					if (JSON.stringify(next) === JSON.stringify(event)) continue;
					this.db.prepare('UPDATE events SET data=? WHERE id=?').run(JSON.stringify(next), row.id); n++;
				}
				this.db.prepare("INSERT INTO metadata VALUES ('redaction',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(REDACTION_VERSION));
				return n;
			});
			if (changed) try { this.db.exec('PRAGMA wal_checkpoint(PASSIVE)'); } catch { /* A later automatic checkpoint completes it. */ }
		} finally { this.db.exec(`PRAGMA secure_delete=${secure ? 'ON' : 'OFF'}`); }
		this.cache.clear();
	}
	private importState(): { state: 'pending' | 'not_found' | 'completed' | 'failed' | 'unknown'; count?: number; digest?: string } {
		const value = JSON.parse(String(this.db.prepare("SELECT value FROM metadata WHERE key='legacy_import'").get()?.value));
		if (!value || !['pending', 'not_found', 'completed', 'failed', 'unknown'].includes(value.state)
			|| Object.keys(value).some(k => !['state', 'count', 'digest'].includes(k))
			|| (value.count !== undefined && (!Number.isSafeInteger(value.count) || value.count < 0))
			|| (value.digest !== undefined && (typeof value.digest !== 'string' || !/^[a-f0-9]{64}$/u.test(value.digest)))) throw new Error('Invalid legacy import metadata');
		return value;
	}
	private setImportState(value: ReturnType<MemoryStore['importState']>): void {
		this.db.prepare("INSERT INTO metadata VALUES ('legacy_import',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(value));
	}
	private assertLearningReady(): void {
		if (this.autoImport && ['pending', 'failed'].includes(this.importState().state)) throw new EvolutionError('unavailable', { reason: 'legacy_import_failed' });
	}
	/** One ledger set per database; completed/unknown old imports are never replayed over newer edits. */
	importLegacy(directory = this.stateDir): { state: string; imported: number } {
		const state = this.importState().state;
		if (state === 'completed' || state === 'unknown') return { state, imported: 0 };
		try {
			const snapshot = loadLegacyImport(resolve(directory));
			return this.transaction(() => {
				const current = this.importState().state;
				if (current === 'completed' || current === 'unknown') return { state: current, imported: 0 };
				if (!snapshot.found || !snapshot.hasRecords) {
					// A failed import cannot be bypassed by pointing at an empty directory.
					if (current !== 'failed') this.setImportState({ state: 'not_found' });
					return { state: current === 'failed' ? 'failed' : 'not_found', imported: 0 };
				}
				const memories = snapshot.memories.filter(memory => {
					if (this.get(memory.id)) throw new Error('Legacy memory ID collision; no existing record overwritten');
					return !active(memory) || !this.isBlocked(memory.scope, fingerprint(memory.content));
				});
				if (memories.length) this.record('migration', 'Import legacy JSONL; originals unchanged', memories, 'legacy');
				// What the ledger forgot stays forgotten: blocked under `legacy`, as a forget made here is.
				this.blockLegacyForgets(snapshot.forgottenHashes);
				this.setImportState({ state: 'completed', count: memories.length, digest: snapshot.digest });
				return { state: 'completed', imported: memories.length };
			});
		} catch {
			this.transaction(() => {
				if (!['completed', 'unknown'].includes(this.importState().state)) this.setImportState({ state: 'failed' });
			});
			throw new CommandError('Legacy import failed; inspect both ledgers, originals and database memories unchanged');
		}
	}
	legacyStatus(): string {
		const state = this.importState();
		const obsolete = legacyFiles(this.stateDir);
		const setAside = !this.autoImport && ['pending', 'failed'].includes(state.state);
		return `Legacy import: ${state.state}${state.count === undefined ? '' : `; imported=${state.count}`}. ${setAside ? `Set aside while embedded: ${state.state === 'failed' ? 'not retried automatically' : 'not run'}, learning goes on; ` : state.state === 'failed' ? 'Learning blocked until repaired; ' : ''}/memory import [directory] imports one ledger set, never replays a completed import.\nLegacy inactive files: ${obsolete.join(', ') || 'none'}; never executed/imported. /memory archive-legacy creates a copy-only backup.`;
	}
	/** `always`: not for the view's check to refuse. */
	private transaction<T>(fn: () => T, always = false): T {
		this.db.exec("BEGIN IMMEDIATE");
		try { if (!always) this.check?.(); const value = fn(); this.db.exec("COMMIT"); this.cache.clear(); return value; }
		catch (error) { this.db.exec("ROLLBACK"); this.cache.clear(); throw error; }
	}
	/** This same store, for one piece of work that must not write once what it was made for is over. Reading
	 * is as ever; each transaction runs `check` first, so nothing can come between the two. */
	private guarded(check: () => void): MemoryStore {
		return Object.create(this, { check: { value: check } }) as MemoryStore;
	}
	/** The store for work that begins now from what is in it, or for a notice about it: refused (`Overtaken`)
	 * once the memory was erased, whatever has been learned since under the same id or number. */
	sinceNow(): MemoryStore {
		const id = this.eraseMark()?.id;
		return this.guarded(() => { if (this.eraseMark()?.id !== id) throw new Overtaken("The memory was erased meanwhile"); });
	}
	/** The store for one dream run: refused (`Overtaken`) once the run does not hold the lease any more. */
	dreaming(owner: string): MemoryStore {
		return this.guarded(() => { if (this.leaseHolder()?.owner !== owner) throw new Overtaken("The dream's lease is gone"); });
	}
	/** When the memory was last erased; undefined when it never was. */
	eraseMark(): EraseMark | undefined {
		const row = this.db.prepare("SELECT value FROM metadata WHERE key='erased'").get();
		return row ? parseEraseMark(row.value) : undefined;
	}
	private writeEraseMark(mark: EraseMark): void {
		this.db.prepare("INSERT INTO metadata VALUES ('erased',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(mark));
	}
	/** Takes everything out for good, records, history, sources and what dreaming knows: it cannot be undone.
	 * Left are the store's own versions, what calls cost and which routes rest (`KEPT_TABLES`), and the time,
	 * before which nothing is learned again (`capture`). Then the file is rewritten without the old bytes. */
	erase(): Erased {
		const id = randomUUID(), secure = Number(this.db.prepare('PRAGMA secure_delete').get()?.secure_delete ?? 0);
		this.db.exec('PRAGMA secure_delete=ON');
		let done: Omit<Erased, "scrubbed" | "files">;
		try {
			done = this.transaction(() => {
				const count = (table: string) => Number(this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n);
				const now = Date.now(), at = Math.max(now, this.eraseMark()?.at ?? 0);
				const counted = { at: new Date(at).toISOString(), memories: count("memories"), events: count("events"), sources: count("sources") };
				for (const { name } of this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*'").all())
					if (!KEPT_TABLES.has(String(name))) this.db.exec(`DELETE FROM "${String(name).replaceAll('"', '""')}"`);
				for (const { key } of this.db.prepare("SELECT key FROM metadata").all())
					if (!KEPT_METADATA.has(String(key))) this.db.prepare("DELETE FROM metadata WHERE key=?").run(key!);
				this.setImportState({ state: 'not_found' });
				// A call still out is counted at what was reserved for it: its source is gone, so nothing will finish it.
				this.db.prepare("UPDATE model_calls SET outcome='cancelled',code='cancelled',finished_at=? WHERE outcome='running'").run(now);
				for (const { source_id: source } of this.db.prepare("SELECT DISTINCT source_id FROM model_calls").all())
					this.db.prepare("UPDATE model_calls SET source_id=? WHERE source_id=?").run(`${String(source).startsWith("dream:") ? "dream:" : ""}erased:${randomUUID()}`, source!);
				this.writeEraseMark({ id, at, scrubbed: false });
				return counted;
			});
		} catch { throw new CommandError("The memory could not be erased; nothing was deleted. Try again"); }
		finally { this.saidBefore = undefined; this.db.exec(`PRAGMA secure_delete=${secure ? 'ON' : 'OFF'}`); }
		forgetFeatures();
		return { ...done, scrubbed: this.scrub(id), files: copiesIn(this.stateDir) };
	}
	/** The second half of the erase `id`: the file rewritten without its free pages, and the log emptied into it.
	 * A process that is reading keeps the log from being emptied; then this is false, and is made up for later.
	 * Rowids stay: events are never deleted one by one, so they still count from 1 without a gap. */
	private scrub(id: string, waitMs?: number): boolean {
		try {
			if (waitMs !== undefined) this.db.exec(`PRAGMA busy_timeout=${waitMs}`);
			this.db.exec("VACUUM");
			if (Number(this.db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy ?? 1) !== 0) return false;
			return this.transaction(() => {
				const mark = this.eraseMark();
				if (mark?.id !== id) return false; // erased again meanwhile, and that one is not scrubbed yet
				this.writeEraseMark({ ...mark, scrubbed: true });
				return true;
			});
		} catch { return false; }
		finally { if (waitMs !== undefined) this.db.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}`); }
	}
	readMemories(scope?: string): DurableMemory[] {
		return this.cached(scope).memories.map((m) => structuredClone(m));
	}
	/** Every record twice over, from one database version: `memories` as `readMemories()` returns them,
	 * and `frozen`, deep-frozen copies keyed by id for a host callback that may read records but must
	 * not change them. The frozen copies are shared until the database changes (any write clears
	 * them), so a host may be handed the same object again. */
	snapshot(): { memories: DurableMemory[]; frozen: ReadonlyMap<string, Readonly<DurableMemory>> } {
		const entry = this.cached(undefined);
		entry.frozen ??= new Map(entry.memories.map((m) => [m.id, deepFreeze(structuredClone(m))]));
		return { memories: entry.memories.map((m) => structuredClone(m)), frozen: entry.frozen };
	}
	private cached(scope: string | undefined): { version: number; memories: DurableMemory[]; frozen?: ReadonlyMap<string, Readonly<DurableMemory>> } {
		const version = Number(this.db.prepare("PRAGMA data_version").get()!.data_version);
		const key = scope ?? "";
		let cached = this.cache.get(key);
		if (!cached || cached.version !== version) {
			const rows = scope === undefined ? this.db.prepare("SELECT id,scope,hash,data FROM memories").all()
				: this.db.prepare("SELECT id,scope,hash,data FROM memories WHERE scope=?").all(scope);
			const memories = rows.map((row) => {
				const memory: unknown = JSON.parse(String(row.data));
				if (!isMemory(memory) || memory.id !== row.id || memory.scope !== row.scope || fingerprint(memory.content) !== row.hash) throw new Error("Invalid memory record; recall stopped");
				return memory;
			});
			cached = { version, memories };
			this.cache.set(key, cached);
		}
		return cached;
	}
	/** One record by id, as a copy; undefined when there is none. */
	memory(id: string): DurableMemory | undefined {
		const m = this.get(id);
		return m && structuredClone(m);
	}
	private get(id: string): DurableMemory | undefined {
		const row = this.db.prepare("SELECT scope,hash,data FROM memories WHERE id=?").get(id);
		if (!row) return undefined;
		const data: unknown = JSON.parse(String(row.data));
		if (!isMemory(data) || data.id !== id || data.scope !== row.scope || fingerprint(data.content) !== row.hash) throw new Error("Invalid memory record");
		return data;
	}
	/** The newest event that changed a memory in this scope. A result computed before it was
	 * computed against a different store and may not commit; events that changed nothing are not
	 * evidence of that, so they do not move it (see CHANGED_EVENT_SQL). */
	private generation(scope: string): number {
		return Number(this.db.prepare(`SELECT COALESCE(MAX(rowid),0) AS n FROM events WHERE scope=? AND ${CHANGED_EVENT_SQL}`).get(scope)!.n);
	}
	/** Confirmation is not a change: no content, evidence, status or `updatedAt` moves, so it writes
	 * no event and creates no undo point - there is nothing to undo about having been mentioned. Only
	 * `reinforcedAt` moves, and only forward, so replay or an out-of-order source cannot roll it back.
	 * Writing no event also means it does not make an in-flight result stale; `record` carries the
	 * current stamp onto every write, so a result built from an older snapshot cannot erase it either.
	 * Pinned records are skipped because their freshness is already fixed at 1. */
	private reinforce(ids: Iterable<string>, at: string): void {
		const stamp = Date.parse(at);
		if (!Number.isFinite(stamp)) return;
		let touched = false;
		for (const id of ids) {
			const memory = this.get(id);
			if (!memory || !active(memory) || memory.layer === "pinned") continue;
			if (stamp <= Math.max(Date.parse(memory.updatedAt), Date.parse(memory.reinforcedAt ?? "") || 0)) continue;
			const next = { ...memory, reinforcedAt: new Date(stamp).toISOString() };
			if (!isMemory(next)) throw new Error("Invalid memory update");
			this.db.prepare("UPDATE memories SET data=? WHERE id=?").run(JSON.stringify(next), id);
			touched = true;
		}
		if (touched) this.cache.clear();
	}
	/** A record said again, word for word, in a summary of a later session: before, the claim was
	 * dropped as a duplicate and the session it came from was lost, so a habit stated once in each of
	 * five sessions looked like one statement. Now the session joins the record's `seen` list, which
	 * habits are counted over (patterns.ts), and the record's freshness is refreshed as a confirmation
	 * is (`reinforce`): no event, no undo point, nothing a running result can go stale on. A session's
	 * own repeats change nothing: a session's later summaries carry its earlier bullets forward (on a
	 * real store 105 of 107 word-for-word repeats were that), which is no new evidence and would keep a
	 * value the person has since changed looking fresh. Not for a session nobody typed in or one the person
	 * said is not theirs (`disownSessions`), and not for a record
	 * shown to the agent in that session (`capture`'s `shown`): a summary repeating what the agent was
	 * told is the agent's echo, not the person saying it again. Not for a project state either: its
	 * seven-day cap is what retires stale progress, and nothing but a replacement resets it, the same
	 * as for a confirmation; habits are counted over preferences and decisions only. Not for text the
	 * person forgot or corrected away (it is blocked): repeating the old text is no evidence for the
	 * correction. Nor for any other wording than the corrected one, once the person corrected the record: it may
	 * have been merged before, and what it was first filed as says what they took back. The corrected text said
	 * again is found by that text (`repeatOf`) and counts. A record dreaming reworded in place blocks nothing, so
	 * its original wording said again still counts: the same statement, said again. Not for a record the person said is not their
	 * words (`/memory notmine`): whoever repeats it, it is not theirs. */
	private restate(repeats: Iterable<[id: string, content: string]>, source: Source): void {
		const session = sessionOfSource(source.id), stamp = Date.parse(source.createdAt);
		if (source.automated || !session || !Number.isFinite(stamp) || this.disownedSessions().has(session)) return;
		let touched = false;
		for (const [id, content] of repeats) {
			const memory = this.wholeOf(this.get(id));
			if (!memory || !active(memory) || memory.habit || memory.kind === "project_state" || disowned(memory)) continue;
			if (this.isBlocked(memory.scope, fingerprint(content))) continue;
			if (memory.evidence?.basis === "manual_correction" && fingerprint(memory.content) !== fingerprint(content)) continue;
			const pairs = seenOf(memory);
			if (pairs.some(([s]) => s === session)) continue;
			let next = withSeen(memory, mergeSeen(pairs, [[session, source.createdAt.slice(0, 10)]]));
			if (memory.layer !== "pinned" && stamp > Math.max(Date.parse(memory.updatedAt), Date.parse(memory.reinforcedAt ?? "") || 0))
				next = { ...next, reinforcedAt: new Date(stamp).toISOString() };
			if (next === memory) continue;
			if (!isMemory(next)) throw new Error("Invalid memory update");
			this.db.prepare("UPDATE memories SET data=? WHERE id=?").run(JSON.stringify(next), memory.id);
			touched = true;
		}
		if (touched) this.cache.clear();
	}
	/** Dreaming retired a record into `id`, which says the same: the sessions it was said in now count for the
	 * record that stands. No event, like `restate`; an undo of the retirement takes them back (`seenBefore`). */
	addSeen(id: string, pairs: readonly SeenPair[]): void { this.transaction(() => this.seenToo(id, pairs)); }
	private seenToo(id: string, pairs: readonly SeenPair[]): void {
		const memory = this.get(id);
		if (!memory || !active(memory) || memory.habit || !pairs.length) return;
		const next = withSeen(memory, mergeSeen(seenOf(memory), pairs));
		if (JSON.stringify(next) === JSON.stringify(memory)) return;
		if (!isMemory(next)) throw new Error("Invalid memory update");
		this.db.prepare("UPDATE memories SET data=? WHERE id=?").run(JSON.stringify(next), id);
		this.cache.clear();
	}
	/** `restored`: where a record that an undo writes back was said (`seenBefore`); any other is said where it was until now. */
	private record(actor: string, reason: string, after: DurableMemory[], scope: string, profile?: { kind: ProfileEventKind; profile: ProfileHeader; undoes?: string } | { together: string },
		restored?: ReadonlyMap<string, readonly SeenPair[]>): string {
		after = this.followReplacements(after);
		const before = after.map((m) => this.get(m.id) ?? null);
		// A confirmation stamp moves only forward and writes no event (see `reinforce`), so a result
		// computed before one landed is not stale — nothing it was shown changed — and commits. What it
		// writes through was built from its older snapshot, and carried that snapshot's stamp over the
		// newer one: the record's decay anchor went backwards, silently. The current stamp is carried
		// onto whatever is written here, for every writer, exactly as `undo` already carries it.
		after = after.map((memory, i) => {
			const current = before[i]?.reinforcedAt;
			return current && (!memory.reinforcedAt || Date.parse(current) > Date.parse(memory.reinforcedAt)) ? { ...memory, reinforcedAt: current } : memory;
		});
		// Disowned, then said or corrected by the person themselves: theirs again.
		after = after.map((memory) => {
			if (!memory.notMine || memory.evidence?.basis === "summary") return memory;
			const { notMine: _theirs, ...rest } = memory;
			return rest;
		});
		// The person's words found for a summary's record (F17) go with the summary: a correction or the person's own
		// statement counts in every session already, and says what the quote no longer has to.
		after = after.map((memory) => {
			if (memory.quotes === undefined || memory.evidence?.basis === "summary") return memory;
			const { quotes: _gone, ...rest } = memory;
			return rest;
		});
		// Where a record was said is kept like the confirmation stamp: whatever writes it, from whatever snapshot, the
		// sessions it already had stay, and a source that takes it over (a reaffirmation, a newer
		// version of a summary's draft) adds its own. A replacement is a new record and starts afresh.
		// A correction that changes what the record says starts afresh: the sessions that said the old
		// text did not say this one (an undo of the correction gives them back: `seenBefore`).
		after = after.map((memory, i) => {
			const prior = before[i];
			if (!prior || memory.habit) return memory;
			const had = restored?.get(memory.id);
			if (had) return withSeen(memory, had);
			if (memory.evidence?.basis === "manual_correction" && fingerprint(memory.content) !== fingerprint(prior.content)) return { ...memory, seen: [] };
			let pairs = mergeSeen(seenOf(prior), seenOf(memory));
			const session = memory.sourceEntryId !== prior.sourceEntryId ? sessionOfSource(memory.sourceEntryId) : undefined;
			if (session) pairs = mergeSeen(pairs, [[session, memory.updatedAt.slice(0, 10)]]);
			return withSeen(memory, pairs);
		});
		const at = new Date().toISOString();
		const event: Event = { id: randomUUID(), at, actor, reason, scope, before, after, ...profile };
		for (const memory of after) {
			if (!isMemory(memory)) throw new Error("Invalid memory update");
			this.db.prepare("INSERT INTO memories VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET scope=excluded.scope,hash=excluded.hash,data=excluded.data")
				.run(memory.id, memory.scope, fingerprint(memory.content), JSON.stringify(memory));
			for (const hash of memory.suppressedHashes ?? [])
				this.db.prepare("INSERT OR IGNORE INTO blocked VALUES (?,?)").run(memory.scope, hash);
		}
		this.db.prepare("INSERT INTO events VALUES (?,?,?)").run(event.id, scope, JSON.stringify(event));
		this.cache.clear();
		return event.id;
	}
	/** Blocks, under `legacy`, the texts an imported ledger forgot: its forgotten records (an import
	 * keeps them as records without a block row) and `extra` hashes. Idempotent; it also runs on open,
	 * so a store imported by an earlier release gets the rows for the records it kept. */
	private blockLegacyForgets(extra: readonly string[] = []): void {
		// Only records still as the import wrote them: a legacy record dreaming later merged away or
		// retired is forgotten too, but the ledger never forgot it, and a forget made here blocks itself.
		this.db.exec("INSERT OR IGNORE INTO blocked SELECT 'legacy', hash FROM memories WHERE scope='legacy' AND json_extract(data,'$.status')='forgotten' AND json_extract(data,'$.revision')=1 AND json_extract(data,'$.supersededBy') IS NULL");
		for (const hash of extra) this.db.prepare("INSERT OR IGNORE INTO blocked VALUES ('legacy',?)").run(hash);
	}
	/** Whether a text is blocked: in this scope, or in any scope when a host fixed the capture origin. */
	private isBlocked(scope: string, hash: string): boolean {
		return !!(this.sharedBlocks ? this.db.prepare("SELECT 1 FROM blocked WHERE hash=? LIMIT 1").get(hash)
			: this.db.prepare("SELECT 1 FROM blocked WHERE scope=? AND hash=?").get(scope, hash));
	}
	/** A text as it stands for one thing: in its scope, as the same words in another project are another rule (K85), or in any, as `isBlocked`. */
	private textIn({ scope, content }: Pick<DurableMemory, "scope" | "content">): string { return this.sharedBlocks ? fingerprint(content) : `${scope}\n${fingerprint(content)}`; }
	/** Blocks the text of a record that learning replaced or set aside. What waits to be learned from goes on waiting: the
	 * person may say the same there, later than this or outright where this is only a summary's, and then that holds
	 * (`again`). A waiting progress source follows the successor when it runs (`resolveTargets`), or ends without a call. */
	private suppress(memory: DurableMemory): void { this.db.prepare("INSERT OR IGNORE INTO blocked VALUES (?,?)").run(memory.scope, fingerprint(memory.content)); }
	/** Blocks the text of a record the person retracted, and takes it out of what waits and repeats it. What else a message or a
	 * summary says is still learned from, without those lines (`leaveOutRefused`); one that says nothing else ends here, and so
	 * does everything that waits when they forgot all there is. A call under way was sent the text, so it is called off (K50).
	 * `claimHashes`: a cache of each pending source's extracted claim hashes, for a caller that blocks many
	 * records in one transaction (`forgetAll`); without it every record re-parsed every pending source. */
	private block(memory: DurableMemory, claimHashes?: Map<string, Set<string>>): void {
		const hash = fingerprint(memory.content);
		this.suppress(memory);
		// What a corrected record was read from says something else.
		const original = memory.evidence?.basis === "manual_correction" ? undefined : this.db.prepare("SELECT data FROM sources WHERE id=?").get(memory.sourceEntryId);
		const body = original ? parseSource(original.data).content : undefined;
		// A claim may have been repeated in several sources, not only its first parent.
		// With shared blocks the text is blocked in every origin, so a queued source of any origin that
		// repeats it is cancelled too, not left to spend a model call on a claim that would be dropped.
		const pending = this.sharedBlocks ? this.db.prepare("SELECT id,data,attempt FROM sources WHERE state!='done'").all()
			: this.db.prepare("SELECT id,data,attempt FROM sources WHERE json_extract(data,'$.scope')=? AND state!='done'").all(memory.scope);
		for (const row of pending) {
			const source = parseSource(row.data);
			if (source.id === memory.sourceEntryId || source.targets?.includes(memory.id) || source.content === body || source.content.includes(memory.content)
				|| (claimHashes ? cachedClaimHashes(claimHashes, source).has(hash)
					: extractStructuredMemories(source.content, Infinity).some((claim) => fingerprint(claim.content) === hash))) {
				finishCall(this.db, source.id, Number(row.attempt), 'cancelled', Date.now(), 'cancelled');
				const rest = source.kind === "progress" || claimHashes ? "" : withoutRefused([{ was: memory, at: Date.now(), itself: source.kind === "user" }], () => ({ records: [], inUse: [], said: [], learned: [] }))(source.content);
				const more = rest !== source.content && !rest.includes(memory.content) && !saysNothing(rest);
				this.db.prepare(`UPDATE sources SET state=${more ? "CASE state WHEN 'running' THEN 'pending' ELSE state END" : "'done'"},lease=0 WHERE id=?`).run(source.id);
			}
		}
	}
	private claim(source: Source, item: Claim, method: "local" | "model" = "local", refiling?: string, named: readonly DurableMemory[] = []): DurableMemory | undefined {
		const content = redact(item.content).trim();
		if (!validSearchTerms(item.searchTerms) || !MEMORY_KINDS.has(item.kind) || content.length < MIN_CLAIM_CHARS || content.length > MAX_CLAIM_CHARS || content.includes("[REDACTED")) throw new Error("Invalid or sensitive claim");
		const id = claimId(source.scope, item.kind, content);
		if (this.get(id) || this.isBlocked(source.scope, fingerprint(content))) return method === "model" ? this.again(source, { ...item, content }, named) : undefined;
		// Also respect forgotten legacy records whose ids predate content-addressing.
		// A habit dreaming found is no record of what the person said: a message they typed in its very words is filed beside
		// it (F43). Only that: a summary that has it word for word mostly copied it from the digest.
		const beside = source.kind === "user" && !source.automated ? " AND NOT (json_type(data,'$.habit') IS NOT NULL AND json_extract(data,'$.status')!='forgotten')" : "";
		if (this.db.prepare(`SELECT 1 FROM memories WHERE scope=? AND hash=? AND id!=?${beside}`).get(source.scope, fingerprint(content), refiling ?? "")) return method === "model" && !refiling ? this.again(source, { ...item, content }, named) : undefined;
		return { id, kind: item.kind, content, scope: source.scope, sourceEntryId: source.id,
			createdAt: source.createdAt, updatedAt: source.createdAt, revision: 1, layer: "durable", status: "provisional",
			evidence: sourceEvidence(source, method),
			...(item.searchTerms ? { searchTerms: [...new Set(item.searchTerms)] } : {}) };
	}
	/** A text the store holds only put aside, said again (F46): the record as it stands again, or none when it stays aside.
	 * What counts is the newest thing said, in the same words or in others. What the person turned down does not get here
	 * (`refusing`); what they type stands again unless the record that has taken its place was said later. A summary or a
	 * tool brings back only what the reply puts in the place of the record that stands there now (`named`), and a summary
	 * only from a conversation sure to tell of a later time: one that began before the change has the old thing from then. */
	private again(source: Source, item: Claim, named: readonly DurableMemory[]): DurableMemory | undefined {
		const hash = fingerprint(item.content);
		const held = this.db.prepare("SELECT id FROM memories WHERE scope=? AND hash=?").all(source.scope, hash).map((row) => this.get(String(row.id))!).filter((m) => !m.habit);
		if (held.some(active)) return undefined;
		const instead = held.flatMap((m) => this.insteadOf(m));
		if (this.typedByThem(source)) { if (instead.some((m) => this.saidSince(source, m))) return undefined; }
		else {
			if (source.kind === "user" || instead.some((m) => !named.some(({ id }) => id === m.id)) || named.some((m) => !mayReplace(m, sourceEvidence(source, "model")))) return undefined;
			// Blocked, and nothing tells why: a ledger of old forgot it (`blockLegacyForgets`).
			if (!held.length && !this.textsActedOn().has(this.textIn({ ...item, scope: source.scope }))) return undefined;
			// With nothing in its place, and not turned down, dreaming closed it: a conversation from before that still has it. Not so
			// one that was only held back for what is gone now.
			const open = (m: DurableMemory) => m.status === "conflicted" || this.beganAfter(source, m);
			// One that was only put aside never stood, so what holds against it did not take its place (K44).
			const aside = held.every((m) => m.status === "conflicted");
			if (source.kind === "summary" && !source.again?.includes(hash) && !aside && !(instead.length ? instead.every((m) => this.tellsOfLater(source, m)) : held.every(open))) return undefined;
		}
		// A corrected record keeps the id of its first text, so that id may be taken by another text.
		const prior = held.find((m) => m.kind === item.kind), filed = claimId(source.scope, item.kind, item.content);
		const id = prior?.id ?? (this.get(filed) ? claimId(source.scope, item.kind, `${item.content}\n${source.id}`) : filed);
		const others = prior?.suppressedHashes?.filter((h) => h !== hash), terms = item.searchTerms ? [...new Set(item.searchTerms)] : prior?.searchTerms;
		// Said anew: it starts afresh, as one in other words does. `createdAt` stays, which tells that it was said before (F45).
		return { id, kind: item.kind, content: item.content, scope: source.scope, sourceEntryId: source.id, createdAt: prior?.createdAt ?? source.createdAt, updatedAt: source.createdAt,
			revision: (prior?.revision ?? 0) + 1, layer: "durable", status: "provisional", evidence: sourceEvidence(source, "model"),
			...(terms ? { searchTerms: terms } : {}), ...(others?.length ? { suppressedHashes: others } : {}) };
	}
	/** What stands where a record stood: the end of the line of records that took its place, or what it was held back for. */
	private insteadOf(m: DurableMemory): DurableMemory[] {
		const standing = new Map<string, DurableMemory>();
		for (const id of m.supersededBy ? [m.supersededBy] : m.conflictsWith ?? []) {
			const by = this.lastOf(id);
			if (by && active(by)) standing.set(by.id, by);
		}
		return [...standing.values()];
	}
	/** The record at the end of the line of those that took each other's place, or the first one in use. */
	private lastOf(id: string): DurableMemory | undefined {
		let by = this.get(id);
		for (let hops = 0; by && !active(by) && by.supersededBy && hops < 16; hops++) by = this.get(by.supersededBy);
		return by;
	}
	/** What gave way to a record, directly or through others, at most MAX_WENT of it: the other wordings of it first, then the newest.
	 * `same`: that says what the record itself says. So does the draft of a line that gave way to what learning made of that line. */
	private wentInto(scope?: string): (id: string) => { m: DurableMemory; same: boolean }[] {
		const into = new Map<string, DurableMemory[]>();
		for (const m of this.readMemories(scope)) if (m.supersededBy && !m.habit && !active(m)) (into.get(m.supersededBy) ?? into.set(m.supersededBy, []).get(m.supersededBy)!).push(m);
		return (id) => {
			const all: { m: DurableMemory; same: boolean }[] = [], ids = new Map([[id, true]]);
			for (const [by, same] of ids) {
				const source = into.has(by) ? this.get(by)?.sourceEntryId : undefined;
				for (const m of into.get(by) ?? []) if (!ids.has(m.id)) {
					const one = { m, same: same && (folded(m) || (filedByHeading(m) && m.sourceEntryId === source)) };
					ids.set(m.id, one.same); all.push(one);
				}
			}
			return all.sort((a, b) => Number(b.same) - Number(a.same) || Date.parse(b.m.updatedAt) - Date.parse(a.m.updatedAt)).slice(0, MAX_WENT);
		};
	}
	/** The record that says what a wording said that went for it (`folded`), or the record itself. */
	private wholeOf(m: DurableMemory | undefined): DurableMemory | undefined {
		for (let hops = 0; m && folded(m) && hops < 16; hops++) m = this.get(m.supersededBy!) ?? { ...m, sameAs: undefined };
		return m;
	}
	/** When what a record holds was last said, or held right by the person; not when dreaming last worded it. What a
	 * summary told was said by the newest thing it tells of, however long after that it was written. */
	private saidAt(m: DurableMemory): number {
		const { basis, sourceId, at = m.updatedAt } = m.evidence ?? {}, accuracy = m.feedback?.accuracy;
		const until = basis === "summary" ? this.db.prepare("SELECT json_extract(data,'$.until') AS until FROM sources WHERE id=?").get(sourceId!)?.until : undefined;
		return Math.max(Date.parse(typeof until === "string" ? until : at), accuracy?.verdict === "accurate" ? Date.parse(accuracy.at) : 0);
	}
	/** Whether the conversation a summary tells of is known to have begun after a record was said. */
	private beganAfter(source: Source, m: DurableMemory): boolean { return source.from !== undefined && Date.parse(source.from) > this.saidAt(m); }
	/** Whether a summary is sure to tell of a later time than a record: its conversation began after that, or is the one the
	 * record is from, whose summaries follow one another. */
	private tellsOfLater(source: Source, m: DurableMemory): boolean {
		const session = sessionOfSource(source.id);
		return (session !== undefined && sessionOfSource(m.sourceEntryId) === session) || this.beganAfter(source, m);
	}
	/** Whether what stands was said after all a source tells of, and holds against it (F46): a message learned late ends
	 * where it would have, learned in time. So not when a message the person typed meets what only a summary says, which
	 * could not have taken its place. Within one conversation the time a summary was written counts. */
	private saidSince(source: Source, m: DurableMemory): boolean {
		const session = sessionOfSource(source.id), same = session !== undefined && sessionOfSource(m.sourceEntryId) === session;
		if (this.saidAt(m) <= Date.parse(same ? source.createdAt : source.until ?? source.createdAt)) return false;
		const held = m.status === "confirmed" || m.feedback?.accuracy?.verdict === "accurate";
		return held || !m.evidence || !this.typedByThem(source) || mayReplace({ ...m, feedback: undefined, evidence: sourceEvidence(source, "model") }, m.evidence);
	}
	/** Whether a summary's claim only says again, in other words, what the record it names took the place of, from a
	 * conversation that may have it from before that and in which the person did not say it again (F46). In the same words
	 * `again` tells. */
	private saysWhatWent(source: Source, item: Claim, named: DurableMemory): boolean {
		if (source.kind !== "summary" || this.tellsOfLater(source, named)) return false;
		const old = this.wentInto(named.scope)(named.id).filter(({ m, same }) => !same && !source.again?.includes(fingerprint(m.content))).map(({ m }) => m);
		return old.length > 0 && stillSaid(old, [{ ...named, id: "", content: item.content, searchTerms: item.searchTerms }], named).length > 0;
	}
	/** When the person forgot everything in an origin after a time, where that stands. */
	private clearsSince(time: number): { id: string; scope: string; at: number; row: number }[] {
		return this.db.prepare(`SELECT rowid AS n,id,scope,json_extract(data,'$.at') AS at FROM events WHERE json_extract(data,'$.actor')='manual' AND json_extract(data,'$.reason')='clear' AND json_extract(data,'$.at')>?`).all(new Date(time).toISOString())
			.filter((row) => !this.undoneNow(String(row.id))).map((row) => ({ id: String(row.id), scope: String(row.scope), at: Date.parse(String(row.at)), row: Number(row.n) }));
	}
	/** Persist raw evidence + bounded local claims once, atomically. Raw sources are never recalled.
	 * `ancestors` names the earlier compaction summaries of this session on the active branch: their
	 * heading-heuristic state drafts are earlier versions of this summary's (see versions.ts). Without
	 * it - a host with no branch to read - nothing is versioned, because branches cannot be told apart.
	 * `earliest`: the time of the oldest thing the source tells of, when that is not its own time. `latest`: of the newest.
	 * `said`: what the person typed in the conversation a summary tells of, which alone brings back what they turned down. */
	capture(input: Source, options: { ancestors?: readonly string[]; shown?: Iterable<string>; turns?: readonly string[]; earliest?: () => number; latest?: () => number | undefined; said?: () => readonly Typed[] } = {}): boolean {
		this.assertLearningReady();
		if (!isSource(input)) throw new Error("Invalid memory source");
		const ancestors = input.kind === "summary" && Array.isArray(options.ancestors)
			? new Set(options.ancestors.filter((id) => typeof id === "string" && id !== input.id && id.length <= 512).slice(0, MAX_ANCESTORS)) : undefined;
		const { turns: _given, from: _from, until: _until, again: _again, settled: _settled, about: _about, ...rest } = input;
		const source: Source = { ...rest, createdAt: new Date(input.createdAt).toISOString(), content: clipBytes(redact(input.content), 32_000) };
		return this.transaction(() => {
			// Whoever still has it in hand, nothing from before an erase comes in again.
			const erased = this.eraseMark(), written = Date.parse(source.createdAt);
			let begun: number | undefined;
			const from = () => begun ??= Math.min(written, options.earliest?.() ?? Infinity);
			if (erased && !(from() >= erased.at)) return false;
			// F17 convention 7: the person's turns are kept only with a summary of a session that showed the
			// block (one with a trace), so learning's quotes can be checked; nowhere else, and not for long.
			const session = sessionOfSource(source.id);
			if (source.kind === "summary" && !source.automated && session && this.traced(session)) {
				const turns = keptTurns([...(options.turns ?? []), ...(_given ?? [])]);
				if (turns.length) source.turns = turns;
			}
			if (this.db.prepare("SELECT 1 FROM sources WHERE id=?").get(source.id)) return false;
			if (source.kind === "summary") {
				if (options.earliest) source.from = new Date(Math.max(0, from()) || 0).toISOString();
				const until = options.latest?.();
				if (until !== undefined && until < written) source.until = new Date(Math.max(0, until)).toISOString();
			}
			// What the person turned down is not taken from a summary again (F34, F46).
			let typed: readonly Typed[] | undefined;
			const said = () => typed ??= source.automated || this.disownedSessions().has(sessionOfSource(source.id) ?? "") ? [] : options.said?.() ?? [];
			if (source.kind === "summary") Object.assign(source, this.saidAgainIn(source, said));
			const whole = source.content, nothing = source.kind === "summary" && this.leaveOutRefused(source, said) === "nothing";
			// With nothing left to learn it is filed as done: it still marks the stretch as filed and the day as worked.
			if (nothing) delete source.turns;
			// Where a record stands that no summary may change, or may stand once what waits is learned from, what they typed there is kept with it (`hear`).
			else if (source.kind === "summary" && (this.hasFirm(source.scope) || this.db.prepare("SELECT 1 FROM sources WHERE state<>'done' AND json_extract(data,'$.kind')='user' AND json_extract(data,'$.scope')=? LIMIT 1").get(source.scope))) {
				const own = keptTyped(said());
				if (own.length) this.db.prepare("INSERT INTO metadata VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(`typed:${source.id}`, JSON.stringify(own));
			}
			this.db.prepare("INSERT INTO sources(id,data,state) VALUES (?,?,?)").run(source.id, JSON.stringify(source), nothing ? "done" : "pending");
			const claims = source.kind === "summary" ? extractStructuredMemories(source.content) : [];
			const memories = new Map<string, DurableMemory>();
			// What each record this summary repeats is repeated as: the id is content-addressed from the text
			// the record was first filed with, which a correction or a rewrite may since have changed.
			const repeated = new Map<string, string>();
			for (const claim of claims) {
				const memory = this.claim(source, claim);
				if (memory && !memories.has(fingerprint(memory.content))) memories.set(fingerprint(memory.content), memory);
				else if (!memory) { const content = redact(claim.content).trim(); repeated.set(this.repeatOf(source.scope, claim.kind, content), content); }
			}
			for (const id of options.shown ?? []) repeated.delete(id);
			let versions = "";
			if (ancestors?.size) {
				// The whole summary, not the 16 drafts the cap kept: an item past the cap is still listed.
				const all = extractStructuredMemories(source.content, Infinity);
				const restated = new Set(all.map((claim) => claimId(source.scope, claim.kind, redact(claim.content).trim())));
				const blocked = (m: DurableMemory) => this.isBlocked(m.scope, fingerprint(m.content));
				// Work the summary still lists as open is not dropped either because its line was left out above.
				if (whole !== source.content) all.push(...extractStructuredMemories(whole, Infinity).filter((claim) => openWork(claim.content)));
				const versioned = versionDrafts(source, this.readMemories(source.scope), [...memories.values()], restated, ancestors, blocked,
					all.filter((claim) => claim.kind === "project_state").map((claim) => claim.content));
				for (const change of versioned.changes) memories.set(`version:${change.id}`, change);
				versions = `${versioned.superseded ? `; earlier versions superseded=${versioned.superseded}` : ""}${versioned.carried ? `; carried forward=${versioned.carried}` : ""}`;
			}
			this.record("local", `Capture ${source.id}${versions}`, [...memories.values()], source.scope);
			// After `record`: a draft this summary superseded or carried forward is already its own.
			this.restate([...repeated].filter(([id]) => !memories.has(`version:${id}`)), source);
			return true;
		});
	}
	/** The record a claim `claim()` turned away repeats: the one filed with this text, or else the live
	 * one of this kind that says it now (a correction gave it this text, and its id still names the old
	 * one). The filed id when neither stands; `restate` then skips it. */
	private repeatOf(scope: string, kind: MemoryKind, content: string): string {
		const id = claimId(scope, kind, content);
		if (this.get(id)) return id;
		for (const row of this.db.prepare("SELECT id FROM memories WHERE scope=? AND hash=? ORDER BY id").all(scope, fingerprint(content))) {
			const memory = this.get(String(row.id));
			if (memory && active(memory) && memory.kind === kind) return memory.id;
		}
		return id;
	}
	pending(scope?: string, retry: RetryMode = false, now = Date.now()): string | undefined {
		const row = this.db.prepare(`SELECT id FROM sources WHERE ${scope === undefined ? "" : "json_extract(data,'$.scope')=? AND"}
			${retry === 'auto' ? AUTOMATIC : `(state='pending' OR (state='running' AND lease<=?) ${retry ? "OR state='failed'" : ""})`}
			ORDER BY ${retry === 'auto' ? `${pausedSQL(this.policy)} ASC, last_checked ASC, retry_at ASC, rowid ASC` : 'rowid DESC'} LIMIT 1`)
			.get(...(scope === undefined ? [] : [scope]), now);
		return row ? String(row.id) : undefined;
	}
	/** Whether something stands here that no summary may change, so that only the person's own passing remark can (K34);
	 * with `naming`, whether that text has a word of one. */
	hasFirm(scope: string, naming?: string): boolean {
		const words = naming === undefined ? undefined : features(naming);
		return this.readMemories(scope).some((m) => active(m) && !m.habit && firm(m) && (!words || mentions(words, m.content, m.searchTerms) > 0 || !!m.searchTerms?.some((term) => CJK.test(term) && naming!.includes(term))));
	}
	/** The single definition of what a source may reason about locally and what it may be shown.
	 * The reservation estimate and the run itself must call this same function: an estimate cheaper
	 * than the payload it authorizes is how a call gets admitted that the provider then refuses.
	 *
	 * A progress source arrives with its targets already nominated, so those are its candidates.
	 * For everything else the host drops records this source never mentions: it cannot supersede
	 * a fact it does not talk about, and retrieval is the host's job — deterministic and free —
	 * not something to pay a model to do by handing it every recent record to search through.
	 *
	 * `memories` is NOT read-only: `finishEvolution` writes through it, replacing `searchTerms`
	 * wholesale on an exact-content match and refreshing a duplicate's evidence. Those writes were
	 * always bounded by the recency window, and must stay bounded, or model output would rewrite
	 * records the model was never shown — losing aliases it could not have preserved and resetting
	 * the aging clock on records it never named. So `memories` is the recency window plus whatever
	 * was actually shown, and nothing else: `candidates` stays a subset, and every record the host
	 * may write through is one that was either recent or in front of the model.
	 *
	 * What is shown is what may be named. A record `finishEvolution` would refuse on the store's
	 * own authority — pinned, or already newer than this source — is therefore never offered: the
	 * payload carries no `updatedAt`, so a model could not know, and naming one discarded the whole
	 * reply, valid additions included, and paused the source for good. A source captured before a
	 * newer one in the same scope but processed after it (any backoff) hit exactly that. Neither
	 * has an upside in being shown: reinforcement and alias enrichment both skip pinned records,
	 * and a newer record is never confirmed by older evidence. They stay in `memories`, so a
	 * restatement of their content is still deduplicated rather than added beside them. So does a record
	 * the host keeps out of learning requests (`learnable`). */
	private selectCandidates(source: Source, learnable?: Learnable): Shown {
		const targets = source.kind === "progress" ? this.resolveTargets(source) : undefined;
		// A habit dreaming found is not learning's to edit: it is counted from other records, and stands or
		// goes by their count (patterns.ts). A source that changes the habit changes those records.
		const scoped = this.readMemories(source.scope).filter((m) => m.scope === source.scope && active(m) && !m.habit
			&& (!targets || (m.kind === "project_state" && targets.has(m.id))))
			.sort((a,b) => Date.parse(b.updatedAt)-Date.parse(a.updatedAt));
		// Order is left alone deliberately. Containment filters; it must never rank. See limits.ts.
		// The cap is applied AFTER the filter. Capping first hid every matching record that had aged
		// past the 32 most recent, so in any scope with more than 32 records an older one could never
		// be shown again, and therefore never superseded — only accumulated alongside.
		const vocabulary = source.kind === "progress" ? undefined : features(source.content), about = this.aboutOf(source);
		const nearness = (words: ReadonlySet<string>, m: DurableMemory) => mentions(words, m.content, m.searchTerms, featuresOf);
		const names = (m: DurableMemory) => nearness(vocabulary!, m) >= RELATED_CONTAINMENT;
		// One said after all a source tells of is shown to it, marked `newer`: what the source says of the same thing is out of date
		// then, and only the model can tell that it is the same thing (F46).
		const nameable = (m: DurableMemory) => m.layer !== "pinned" && (source.kind !== "progress" || Date.parse(m.updatedAt) <= Date.parse(source.createdAt)) && (!learnable || learnable(m));
		const candidates = (vocabulary === undefined ? scoped
			// What a message was looked up for comes first: the cap must not leave it out.
			: [...scoped.filter((m) => about.has(m.id)), ...scoped.filter((m) => !about.has(m.id) && names(m))]).filter(nameable).slice(0, MAX_CANDIDATES);
		const others = () => scoped.filter((m) => !candidates.includes(m) && nameable(m));
		// More is shown than what the source names, and by that alone nothing of it is confirmed (`unnamed`).
		const unnamed: DurableMemory[] = [], beside = (found: DurableMemory[], most: number) => { for (const m of found) if (unnamed.length < most && candidates.length < MAX_CANDIDATES) { candidates.push(m); unnamed.push(m); } };
		const earlier = () => candidates.filter((m) => m.sourceEntryId !== source.id);
		// "Releases go out on Mondays" and "We ship every Monday" have one word in common, and that in two forms (K69).
		const plain = new Map<string, Set<string>>(), plainOf = (text: string) => plain.get(text) ?? plain.set(text, new Set([...featuresOf(text)].map(foldPlural))).get(text)!;
		const closest = (words: ReadonlySet<string>, among: DurableMemory[]) => among.map((m) => ({ m, near: mentions(words, m.content, m.searchTerms, plainOf) })).filter(({ near }) => near > 0)
			.sort((a,b) => b.near-a.near).slice(0, MAX_CLOSEST).map(({ m }) => m);
		// A summary does not always name what it changes ("Releases were moved to Thursdays"): with each line it filed as a draft
		// goes what is closest to that line (K53).
		if (source.kind === "summary") for (const line of scoped.filter((m) => m.sourceEntryId === source.id)) beside(closest(plainOf(line.content), others()), MAX_BESIDE);
		// One thing may be on record twice, as it was said and as a summary or the model that read it put it, or said twice, and only one
		// of the two be named: left out, the other would stand beside the change (K48, K69). In words of its own, or in another language, it
		// shares no more than a name or an alias with the one named: so what is closest to each record shown goes along, and the model tells (K58).
		const allWords = ({ content, searchTerms = [] }: DurableMemory) => new Set([content, ...searchTerms].flatMap((text) => [...plainOf(text)])), theirs = this.typedByThem(source);
		// Of what the person said only they can change anything.
		const along = (shown: DurableMemory[]) => { const rest = others(), loose = theirs ? rest : rest.filter((m) => !firm(m)); beside([...new Set(shown.flatMap((c) => closest(allWords(c), firm(c) ? loose : rest)))], unnamed.length + MAX_BESIDE); };
		along(earlier());
		// "Use pnpm from now on" names nothing of what it changes, and "Use pnpm, and keep answers short" only something else (K34, K45, K82).
		// That a message of theirs names one record does not tell that it is about no other: it is always shown what else is known here, and the
		// model tells. First what has words in common with the message. That does not go against "containment must never rank": above the bar the
		// closest is mostly a repetition, and these are all below it, where the one the message is about has a word or two of it and the others
		// none. Then what the person laid down, and rules before facts.
		const rule = (m: DurableMemory) => Number(m.kind === "preference" || m.kind === "decision") - Number(m.kind === "project_state");
		if (theirs && !(source.about && source.change)) {
			const known = others().map((m) => ({ m, near: nearness(vocabulary!, m) })).sort((a,b) => b.near-a.near || Number(firm(b.m))-Number(firm(a.m)) || rule(b.m)-rule(a.m)).slice(0, MAX_UNNAMED).map(({ m }) => m);
			beside(known, unnamed.length + MAX_UNNAMED); along(known);
		}
		const before = earlier();
		const twice = source.kind !== "progress" && before.length > 1 && (theirs || !before.every(firm));
		// The recency window, and the older records shown after it: recency-ordered like `scoped`.
		const same = source.kind === "summary" && before.length > 0 && candidates.length > 1 && candidates.some(filedByHeading);
		return { memories: scoped.filter((m, i) => i < MAX_CANDIDATES || candidates.includes(m)), candidates, same, newer: source.kind === "progress" ? [] : candidates.filter((m) => this.saidSince(source, m)).map((m) => m.id), unnamed: unnamed.map((m) => m.id), twice, drafts: before.length > 0 && before.length < candidates.length,
			hears: candidates.some(firm) && this.keptWith(source).length > 0 };
	}

	/** A progress source's nominated records, each followed through `supersededBy` to the record that
	 * now holds its subject: a later summary version or a replacement may have retired it while the
	 * source waited. A target that leads nowhere active in this origin is dropped, not guessed. */
	private resolveTargets(source: Source): Set<string> {
		const resolved = new Set<string>();
		for (const id of source.targets ?? []) {
			let memory = this.get(id);
			for (let hops = 0; memory && !active(memory) && memory.supersededBy && hops < 16; hops++) memory = this.get(memory.supersededBy);
			if (memory && active(memory) && memory.scope === source.scope && memory.kind === "project_state") resolved.add(memory.id);
		}
		return resolved;
	}
	/** The records a message was looked up for, each followed to what stands in its place, unless that was said later than the message. */
	private aboutOf(source: Source): Set<string> {
		return new Set((source.about ?? []).flatMap((id) => { const m = this.lastOf(id); return m && this.saidAt(m) <= Date.parse(source.createdAt) ? [m.id] : []; }));
	}
	beginEvolution(id: string, retry: RetryMode = false, timeoutMs = EVOLUTION_TIMEOUT_MS, now = Date.now(), model?: string, call?: CallOptions, learnable?: Learnable): EvolutionRun | undefined {
		return this.claimSource(id, retry, timeoutMs, now, model, call, learnable) as EvolutionRun | undefined;
	}
	/** Whether `beginEvolution` would claim the source for a call to this model now. A yes counts no call and
	 * claims nothing; a source that needs no call ends here, as it does there, and what its drafts may not say any more goes (`leaveOutWaiting`). */
	evolutionReady(id: string, retry: RetryMode, model: string, call: CallOptions, learnable?: Learnable, now = Date.now()): boolean {
		return this.claimSource(id, retry, EVOLUTION_TIMEOUT_MS, now, model, call, learnable, true) === "ready";
	}
	/** With `ask` it stops where the call would be counted, with "ready". */
	private claimSource(id: string, retry: RetryMode, timeoutMs: number, now: number, model?: string, call?: CallOptions, learnable?: Learnable, ask = false): EvolutionRun | "ready" | undefined {
		this.assertLearningReady();
		return this.transaction(() => {
			const eligibility = retry === true ? `(state='pending' OR (state='running' AND lease<=?) OR state='failed')`
				: retry === 'fallback' ? `(state IN ('pending','failed') AND NOT ${pausedSQL(this.policy)} AND ? >= 0)` : AUTOMATIC;
			const row = this.db.prepare(`SELECT *,${pausedSQL(this.policy)} AS paused FROM sources WHERE id=? AND ${eligibility}`).get(id, now);
			if (!row) return undefined;
			const again = !!row.paused && retry !== true;
			if (!ask) this.db.prepare('UPDATE sources SET last_checked=? WHERE id=?').run(now, id);
			const priorModels = parseModels(row.call_models);
			const correctOutput = Number(row.corrections) === 0 && Number(row.output_failures) === 1 && ['invalid_output','output_limit'].includes(String(row.last_error));
			const source = parseSource(row.data);
			// Selecting candidates scans the whole scope; this transaction holds the write lock, so it is
			// computed at most once per attempt and only once a route is actually available - except for a
			// progress source, whose selection decides whether a call is needed at all. The estimate and
			// the run must see the same set anyway — a cheaper estimate authorizes a larger payload.
			let selected: Shown | undefined;
			const select = () => (selected ??= this.selectCandidates(source, learnable));
			// A progress source only updates records it nominated and may name. When none is left - each
			// forgotten, retired with no successor, or followed to one newer than the observation - no
			// reply could change anything, so it ends here instead of spending a call on an empty list.
			// Nor is there anything left to ask of a message that was looked up for a record which has gone since.
			const about = this.aboutOf(source), toAsk = (shown: Shown) => shown.candidates.some((m) => !source.about || about.has(m.id));
			if ((source.kind === "progress" || (source.about && source.change)) && !toAsk(select())) {
				// Unless one of them changed after the host was asked about it: then the source waits, and is looked at again.
				if (learnable && toAsk(this.selectCandidates(source, (m) => learnable(m) !== false))) return undefined;
				this.db.prepare("UPDATE sources SET state='done',lease=0 WHERE id=?").run(id);
				return undefined;
			}
			if (model !== undefined) model = modelLabel(model);
			const provider = model === undefined ? "" : modelLabel(call?.provider ?? model.split('/')[0]);
			if (model !== undefined) {
				if (retry !== true && !call?.selected && !priorModels.includes(model) && priorModels.length >= this.policy.sourceModels) return undefined;
				if (retry !== true && routeUntil(this.db, model, provider, now) > now) return undefined;
				// What the person says now is never kept waiting by what could not be learned before.
				if (again && !this.halfFree(now)) return undefined;
			}
			// What the person turned down while it waited is not sent (F34). The stored source keeps it, as they may take
			// that back before it is learned from. With nothing left to learn it ends here.
			// So is what was said before they forgot everything.
			if (source.kind !== "progress" && (this.clearsSince(Date.parse(source.createdAt)).some(({ scope }) => scope === source.scope) || this.leaveOutWaiting(source) === "nothing")) {
				this.db.prepare("UPDATE sources SET state='done',lease=0 WHERE id=?").run(id);
				return undefined;
			}
			if (model !== undefined) {
				const bytes = Buffer.byteLength(JSON.stringify(asSent(source))) + (source.change ? CHANGE_PROMPT_BYTES : 0)
					+ (select().newer.length ? NEWER_PROMPT_BYTES : 0) + (select().twice ? TWICE_PROMPT_BYTES : 0) + (select().drafts ? DRAFTS_PROMPT_BYTES : 0) + (select().same ? SAME_PROMPT_BYTES : 0) + (select().hears ? HEAR_PROMPT_BYTES : 0) + select().candidates
					.reduce((sum,m) => sum + Buffer.byteLength(JSON.stringify(m)), 0);
				// The output estimate includes the room evolution reserves for each record this reply is
				// asked to give aliases, counted on the untrimmed list, so it can only overstate.
				const reserve = estimatedCost(bytes, call, aliasRequests({ source, candidates: select().candidates }).length);
				if (budgetUntil(this.db, model, now, this.policy, reserve) > now) return undefined;
				if (ask) return "ready";
				reserveCall(this.db, id, Number(row.attempt) + 1, model, now, provider, reserve);
				this.db.prepare('UPDATE sources SET calls=calls+1,call_models=?,corrections=corrections+? WHERE id=?').run(JSON.stringify([...new Set([...priorModels,model])]), Number(correctOutput), id);
			}
			// A local model gets its own, longer ceiling: cut off at the cloud limit it would only be
			// replaced by a cloud model (locality.ts).
			timeoutMs = Math.min(timeoutMs, call?.local ? this.policy.localTimeoutMs : this.policy.timeoutMs, retry === true || again ? timeoutMs : Math.max(1, this.policy.sourceTimeMs - Number(row.call_ms)));
			this.db.prepare(`UPDATE sources SET state='running', attempt=attempt+1, lease=? WHERE id=?`).run(now + timeoutMs + LEASE_GRACE_MS, id);
			if (source.id !== id) throw new Error("Invalid source identity");
			const { memories, candidates, newer, unnamed, twice, drafts, same, hears } = select();
			// The stored diagnostic explains the last completed outcome. Claiming an attempt must not erase it:
			// a cancelled or interrupted run would otherwise leave a paused source with no recorded reason.
			return { source, attempt: Number(row.attempt) + 1, generation: this.generation(source.scope), memories, candidates, ...(newer.length ? { newer } : {}), ...(unnamed.length ? { unnamed } : {}), ...(twice ? { twice } : {}), ...(drafts ? { drafts } : {}), ...(same ? { same } : {}), ...(hears ? { hears } : {}), timeoutMs, correctOutput,
				outputFailures: Number(row.output_failures), previousDiagnostic: parseDiagnostic(row.diagnostic),
				previousError: FAILURE_CODES.includes(row.last_error as FailureCode) ? row.last_error as FailureCode : '' };
		});
	}
	finishEvolution(run: EvolutionRun, claims: Claim[], model: string, diagnostic: Diagnostic = {},
		salvage: { indices: number[]; dropped: DroppedClaim[]; total: number } = { indices: claims.map((_, i) => i), dropped: [], total: claims.length },
		aliases: readonly RecordAliases[] = [], quotes: readonly RecordQuote[] = [], sameThing: readonly SameThing[] = []): string {
		if (!validDiagnostic(diagnostic)) throw new Error('Invalid memory diagnostics');
		return this.transaction(() => {
			const job = this.db.prepare("SELECT state,attempt FROM sources WHERE id=?").get(run.source.id);
			if (job?.state !== "running" || job.attempt !== run.attempt || this.generation(run.source.scope) !== run.generation) throw new EvolutionError("stale");
			const after = new Map<string, DurableMemory>();
			const targets = new Set<string>();
			const confirmed = new Set<string>();
			const reaffirmed = new Set<string>();
			let weakerConflicts = 0;
			const incoming = sourceEvidence(run.source, "model");
			// Two different things used to throw the same bare Error and land on write_rejected, which
			// pauses a source for good and never even tells the model what it got wrong. They are not the
			// same: a broken output contract is the model's mistake, correctable and worth another model;
			// a refusal grounded in the store's own authority is not, because the same evidence will be
			// refused again. Only the first becomes invalid_output. The second keeps write_rejected below.
			// The diagnostic field path only admits the contract's own indices; anything else stays 'result'.
			const at = (index: number, field?: string) => index <= MAX_CLAIMS - 1 ? `memories[${index}]${field ? `.${field}` : ''}` : 'result';
			const broke: (reason: DiagnosticReason, index: number, field?: string) => never = (reason, index, field) => {
				throw new EvolutionError('invalid_output', { ...diagnostic, reason, field: at(index, field) });
			};
			// A mistake confined to one claim - its shape, or a kind it may not change - costs that claim,
			// not the whole reply: one model rewrote sixteen claims well and lost all of them to two
			// reclassifications. Mistakes about identity (which record, how often, in what order) stay
			// fatal above, because they say the model confused the records themselves. `salvageable`
			// decides, over the parser's drops and these together, whether enough of the reply is left.
			const dropped = [...salvage.dropped];
			const drop = (reason: DiagnosticReason, index: number, field?: string) => { dropped.push({ index, reason, field: at(index, field) }); };
			// A progress source may only update the records it nominated. An addition is outside what it
			// can write, not a broken reply: it is set aside alone and counted, never written and never
			// held against the rest. Rejecting the reply for it cost a correction, then other models, then
			// the source - five calls on one, to end exactly where ignoring it does: nothing written.
			let ignored = 0;
			// Nor is a claim whose source is older than what stands, or says what the person turned down (F46).
			let outdated = 0;
			const refused = this.refusing(run.source);
			const stage = (memory: DurableMemory) => {
				if (![...after.values()].some((m) => active(m) && fingerprint(m.content) === fingerprint(memory.content))) after.set(memory.id, memory);
			};
			// `claim()` below throws when the model's own output still redacts to a placeholder, meaning
			// it echoed something credential-shaped that the source-side redaction did not catch. Do NOT
			// wrap that in a correctable error: retrying resends the same unredacted source to another
			// call and, since invalid_output is sibling-eligible, to another provider. One exposure then
			// a stop is the cheap outcome; re-sending a secret to a second vendor is not. It stays a bare
			// Error, and therefore write_rejected, deliberately.
			// The person's own words the reply gave for a record (F17 convention 3), by the record they ended up on.
			const quoted = new Map<string, string>();
			const quoteOn = (memory: DurableMemory | undefined, text: string | undefined) => { if (memory && text) quoted.set(memory.id, text); };
			const annotate = (memory: DurableMemory | undefined, terms: readonly string[] | undefined) => {
				if (!memory || !terms || memory.layer === "pinned") return;
				const current = after.get(memory.id) ?? memory;
				const searchTerms = [...new Set(terms)];
				if (active(current) && JSON.stringify(current.searchTerms) !== JSON.stringify(searchTerms))
					after.set(memory.id, { ...current, searchTerms, revision: memory.revision + 1 });
			};
			// Only what the person typed is them saying it (F45): a program's message is no statement of theirs.
			const typed = this.typedByThem(run.source);
			// What they say again word for word is said again whatever kind the reply gives it (K55), and the record keeps its kind. Only a
			// draft has its kind from a heading: it is filed anew under the one the reply gives.
			const guessed = (m: DurableMemory) => m.evidence?.basis === "summary" && m.evidence.method === "local";
			const same = (m: DurableMemory, claim: Claim) => fingerprint(m.content) === fingerprint(claim.content) && (m.kind === claim.kind || (typed && !guessed(m)));
			if (typed) claims = claims.map((claim) => {
				const draft = claim.replaces ? undefined : run.candidates.find((m) => guessed(m) && fingerprint(m.content) === fingerprint(claim.content));
				return draft && !claims.some((c) => c.replaces === draft.id) ? { ...claim, replaces: draft.id } : claim;
			});
			/** The record goes by this source from now on; its kind stays. */
			const goesBy = (m: DurableMemory) => {
				if ((typed || run.source.kind === "progress") && mayReplace(m, incoming)) after.set(m.id, { ...after.get(m.id) ?? m, sourceEntryId: run.source.id,
					updatedAt: run.source.createdAt, evidence: incoming, status: "provisional", revision: m.revision + 1 });
			};
			// What a claim that is not taken said, and the record that holds against it, if one does (K44).
			const untaken: { claim: Claim; by?: DurableMemory }[] = [];
			// What was said later, or holds against this source, holds against the same words in every claim of the reply: the thing may
			// be on record twice, and only one of the two be older.
			const against = new Map<string, DurableMemory>(), replaced = new Map<string, DurableMemory[]>();
			const told: { claim: Claim; old: DurableMemory }[] = [];
			for (const claim of claims) {
				const old = claim.replaces && run.candidates.find((m) => m.id === claim.replaces);
				if (run.hears && old && firm(old) && !same(old, claim) && !run.newer?.includes(old.id) && !refused(claim.content)) told.push({ claim, old });
				if (old) replaced.set(fingerprint(claim.content), [...replaced.get(fingerprint(claim.content)) ?? [], old]);
				if (old && !same(old, claim) && (run.newer?.includes(old.id) || !mayReplace(old, incoming) || this.saysWhatWent(run.source, claim, old))) against.set(fingerprint(claim.content), old);
			}
			// A summary's line under a heading is filed as a draft before the model reads it (`capture`), by this summary or an earlier
			// one of the conversation. Nothing else says what such a draft says.
			const session = sessionOfSource(run.source.id);
			const drafts = run.source.kind !== "summary" ? [] : run.memories.filter((m) => m.evidence?.method === "local" && active(m) && m.layer !== "pinned" && mayReplace(m, incoming)
				&& (m.sourceEntryId === run.source.id || (session !== undefined && sessionOfSource(m.sourceEntryId) === session)));
			// One thing on record twice is changed by the same claim given once for each (K48). The second finds the first filed already,
			// whatever kind it is of (K54), and the one of the record itself, not of a draft, goes first: that kind is right.
			const filed = new Map<string, string>(), drafted = (claim: Claim) => replaced.get(fingerprint(claim.content))?.length! > 1
				&& run.candidates.find((m) => m.id === claim.replaces)?.evidence?.method === "local";
			const changed = (m: DurableMemory) => claims.some((c) => c.replaces === m.id && fingerprint(c.content) !== fingerprint(m.content));
			for (const [position, claim] of [...claims.entries()].sort(([, a], [, b]) => Number(drafted(a)) - Number(drafted(b)))) {
				const index = salvage.indices[position] ?? position;
				if ((run.source.kind === "progress" || run.source.change) && !claim.replaces) { ignored++; continue; }
				if (!validSearchTerms(claim.searchTerms)) { drop('invalid_aliases', index, 'searchTerms'); continue; }
				if (claim.replaces) {
					const old = run.candidates.find((m) => m.id === claim.replaces);
					// The model is shown exactly the records it may name, so naming another is its own error.
					if (!old) broke('unknown_replaces', index, 'replaces');
					if (run.newer?.includes(old.id)) { outdated++; untaken.push({ claim, by: old }); continue; }
					if (targets.has(old.id)) broke('duplicate_replaces', index, 'replaces');
					if (run.source.kind === "progress" && old.kind !== "project_state") broke('replaces_kind', index, 'replaces');
					// Authority, not shape: a pinned record, another origin's record, or one already newer
					// than this source will refuse the same evidence however many times it is offered.
					// selectCandidates withholds all three before the model is asked, so reaching this means
					// the shown set and the nameable set have come apart. It stays as defence in depth, and
					// it is typed so the reason reaches /memory status instead of pausing the source blind.
					const refusal: DiagnosticReason | undefined = old.scope !== run.source.scope ? 'origin_replaces'
						: old.layer === "pinned" ? 'pinned_replaces'
						: run.source.kind === "progress" && Date.parse(old.updatedAt) > Date.parse(run.source.createdAt) ? 'newer_replaces' : undefined;
					if (refusal) throw new EvolutionError('write_rejected', { ...diagnostic, reason: refusal, field: at(index, 'replaces') });
					const stands = filed.get(fingerprint(claim.content));
					if (stands && stands !== old.id && mayReplace(old, incoming)) {
						targets.add(old.id);
						if (!quoted.has(stands)) quoteOn(after.get(stands), claim.quote);
						if (fingerprint(old.content) !== fingerprint(claim.content)) this.suppress(old);
						after.set(old.id, { ...old, status: "forgotten", updatedAt: run.source.createdAt, revision: old.revision + 1, supersededBy: stands }); continue;
					}
					// A replacement keeps its record's kind, so it cannot carry a claim into a kind its evidence
					// ranks higher. The exception is a kind no evidence chose: local extraction files a summary
					// bullet under its heading ("Constraints & Preferences" holds progress notes too), and a
					// summary pass reading the same kind of evidence may correct that guess. Summary evidence
					// ranks every kind alike, so the change moves no authority - only the aging policy of the kind.
					// So may the person, by typing the same words again (K55).
					const reclassify = claim.kind !== old.kind && !same(old, claim);
					// Reclassified word for word: the text is not superseded, only filed anew, so it is neither
					// blocked nor taken for a duplicate of the record it replaces.
					const refiled = reclassify && fingerprint(old.content) === fingerprint(claim.content);
					if (reclassify && !((run.source.kind === "summary" || (typed && refiled)) && guessed(old) && mayReplace(old, incoming))) {
						drop('replaces_kind', index, 'kind'); continue;
					}
					targets.add(old.id);
					// A draft named in its own words still holds, but not where something holds against the line it is of (K56).
					const holds = against.get(fingerprint(claim.content));
					if (same(old, claim) && !(holds && drafts.includes(old))) {
						// Naming a record and replacing it with itself is an explicit "this still holds", so it
						// must count at least as much as leaving it standing silently. Without this, a summary
						// source that reaffirms a record outright moves nothing while one that says nothing
						// about it confirms it - the stronger signal worth less than the weaker one.
						reaffirmed.add(old.id);
						quoteOn(old, claim.quote);
						goesBy(old);
						annotate(old, claim.searchTerms); continue;
					}
					if ((holds && mayReplace(old, incoming)) || refused(claim.content)) { outdated++; untaken.push({ claim, by: holds ?? old }); continue; }
					// The draft of this very line is filed anew as well, when its heading made it another kind of thing than the record it changes.
					const draft = drafts.find((m) => m.id !== old.id && m.kind !== claim.kind && fingerprint(m.content) === fingerprint(claim.content));
					const next = this.claim(run.source, claim, "model", refiled ? old.id : draft?.id, replaced.get(fingerprint(claim.content)));
					// Local extraction may already have added the replacement from this source.
					const said = run.memories.filter((m) => m.id !== old.id && fingerprint(m.content) === fingerprint(claim.content)), existing = said.find((m) => m.kind === claim.kind)
						?? said.find((m) => !changed(m));
					if ((!next && !existing) || (existing && !active(after.get(existing.id) ?? existing))) { untaken.push({ claim, by: old }); continue; }
					if (existing && changed(existing)) broke('cyclic_replaces', index, 'replaces');
					if (!mayReplace(old, incoming)) {
						// Quarantine only this source's weaker variant; preserve stronger evidence.
						const weaker = next ?? (existing?.sourceEntryId === run.source.id ? existing : undefined);
						if (weaker) {
							this.suppress(weaker);
							after.set(weaker.id, { ...weaker, status: "conflicted", conflictsWith: conflictPartnersAdd(after.get(weaker.id) ?? weaker, old.id), revision: weaker.revision + (next ? 0 : 1) });
							for (const staged of after.values()) if (fingerprint(staged.content) === fingerprint(weaker.content))
								after.set(staged.id, { ...staged, status: "conflicted", conflictsWith: conflictPartnersAdd(staged, old.id) });
						}
						weakerConflicts++; untaken.push({ claim, by: old }); continue;
					}
					if (!refiled) this.suppress(old);
					filed.set(fingerprint(claim.content), (next ?? existing)!.id);
					after.set(old.id, { ...old, status: "forgotten", updatedAt: run.source.createdAt, revision: old.revision + 1, supersededBy: (next ?? existing)!.id });
					if (draft && next) after.set(draft.id, { ...draft, status: "forgotten", revision: draft.revision + 1, supersededBy: next.id });
					quoteOn(next ?? existing, claim.quote);
					if (next) stage(next);
					else if (existing && existing.layer !== "pinned" && mayReplace(existing, incoming)
						&& Date.parse(existing.updatedAt) <= Date.parse(run.source.createdAt)) {
						after.set(existing.id, { ...existing, sourceEntryId: run.source.id, updatedAt: run.source.createdAt,
							evidence: incoming, feedback: undefined, status: "provisional", revision: existing.revision + 1 });
						annotate(existing, claim.searchTerms);
					} else annotate(existing, claim.searchTerms);
				} else {
					const holds = against.get(fingerprint(claim.content));
					if (holds || refused(claim.content)) { outdated++; untaken.push({ claim, by: holds }); continue; }
					const next = this.claim(run.source, claim, "model");
					if (next) { stage(next); quoteOn(next, claim.quote); }
					else {
						// A record the model was shown, given back word for word for what the person typed: they said it again,
						// whether or not the reply names it (F45). Not for a summary, which mostly has such a line from what it
						// was shown, nor for a record another claim of this reply names.
						const again = typed ? run.candidates.find((m) => same(m, claim) && !run.newer?.includes(m.id) && !claims.some((c) => c.replaces === m.id)) : undefined;
						if (again) goesBy(again);
						const known = again ?? run.memories.find((m) => m.kind === claim.kind && fingerprint(m.content) === fingerprint(claim.content));
						annotate(known, claim.searchTerms); quoteOn(known, claim.quote);
					}
				}
			}
			// What the source may not teach, the draft of that line may not either, or it would stand beside what holds against it. Put
			// away as a weaker claim is, and still on record, so that the next summary of the conversation does not file it again.
			const out = new Set(untaken.map(({ claim }) => claim)), taken = claims.filter((c) => !out.has(c));
			const open = untaken.length ? drafts.filter((m) => !taken.some((c) => fingerprint(c.content) === fingerprint(m.content))) : [];
			for (const { claim, by } of untaken) for (const m of open) {
				const against = by && !drafts.includes(by) ? by : undefined;
				const current = after.get(m.id) ?? m;
				if (!active(current) || (claim.replaces !== m.id && !draftsOf(claim, open.filter((o) => o.sourceEntryId === m.sourceEntryId)).includes(m))) continue;
				after.set(m.id, { ...current, ...(against ? { status: "conflicted" as const, conflictsWith: conflictPartnersAdd(m, against.id) } : { status: "forgotten" as const }), revision: m.revision + 1 });
			}
			const kept = this.keepQuotes(run, quoted, quotes, after);
			// Aliases for a shown record the reply left standing. The only other way a record gains them
			// is a claim that repeats its content word for word, and models do not copy a record out to
			// annotate it: on a real store 93.7% of the heading-filed drafts a summary showed were left
			// as they were, without aliases, so a cross-language correction could never reach them. Only a
			// record the reply was asked about takes them, and only while it still has none, so aliases a
			// claim in this reply wrote are never overwritten. They are recall hints, never evidence, so
			// nothing is refreshed and nothing is confirmed by them. Any other entry is set aside and
			// counted beside the parser's, so a model naming records it was not asked about shows up.
			const asked = new Set(aliasRequests(run));
			let aliasesSetAside = 0;
			for (const { id, searchTerms } of aliases) {
				const shown = asked.has(id) ? run.candidates.find((m) => m.id === id) : undefined;
				const current = shown && (after.get(id) ?? shown);
				if (shown && current && active(current) && !current.searchTerms?.length) annotate(shown, searchTerms);
				else aliasesSetAside++;
			}
			if (aliasesSetAside) diagnostic = { ...diagnostic, ignoredAliases: (diagnostic.ignoredAliases ?? 0) + aliasesSetAside };
			const wordings = this.fold(run, sameThing, after, confirmed);
			// Shown, measured to be mentioned by this source, and either left standing or explicitly
			// replaced by identical content: the model saw the record beside fresh evidence about the same
			// terms and did not contradict it. That is "not disputed by evidence that mentioned it", not
			// "verified" - enough to keep a record out of dormancy, never enough to raise its authority.
			//
			// The model producing content the store already holds is deliberately NOT a signal, unless the source is
			// what the person typed (F45, `typed` above). The whole
			// content of every candidate is in front of it and the prompt asks for aliases on unchanged
			// records, so re-emitting one is the cheapest move available, not independent re-derivation.
			// Progress sources are excluded because their candidates are host-nominated targets, not
			// records measured to be mentioned. Today that guard is subsumed by the project_state rule
			// below - `selectCandidates` only ever nominates project_state for a progress source - so it
			// has no test of its own. It stays because the two rules answer different questions, and
			// dropping it would make project_state's rule silently load-bearing for both.
			// project_state is excluded for the same reason - states go stale silently, and silence is far
			// too weak to keep resetting the one seven-day safety cap that actually does work.
			//
			// Silence is not agreement when the source could not have retired the record and wrote a record
			// of its own, of the same kind, about what that record names. A summary cannot replace what the
			// user stated (`mayReplace`; the prompt says the host protects it), so a summary saying the port
			// had changed left the old port standing because it had to. Confirming it then stamped the old
			// port with the date of the change, and models answering from both could not tell which was
			// current. When its own record leaves out some of what the shown one says, whether it agrees cannot
			// be told, so it does not confirm. One whose record holds all of it (a restatement, perhaps with more),
			// one that only mentions the record, and one that names it with identical content still do.
			const ownWords = [...run.memories, ...after.values()].filter((m) => m.sourceEntryId === run.source.id && active(after.get(m.id) ?? m));
			const spokeFor = (shown: DurableMemory) => !mayReplace(shown, incoming) && ownWords.some((own) => own.id !== shown.id && own.kind === shown.kind
				&& mentions(features(`${own.content} ${(own.searchTerms ?? []).join(" ")}`), shown.content, shown.searchTerms) >= RELATED_CONTAINMENT
				&& containment(features(own.content), features(shown.content)) < 1);
			if (run.source.kind !== "progress") for (const shown of run.candidates)
				if (shown.kind !== "project_state" && (reaffirmed.has(shown.id) || (!run.source.change && !run.unnamed?.includes(shown.id) && !targets.has(shown.id) && !spokeFor(shown)))) confirmed.add(shown.id);
			dropped.sort((a, b) => a.index - b.index);
			const back = new Map<string, readonly SeenPair[]>();
			// Judged over the claims the source could have taken: set-aside additions are neither kept nor broken.
			const considered = salvage.total - ignored - outdated;
			if (!salvageable(considered, dropped.length)) throw rejection(diagnostic, dropped[0]);
			const event = this.record("model", `${model}: ${run.source.id}${kept.found || kept.missed ? `; quotes kept=${kept.found}, not found=${kept.missed}` : ""}${weakerConflicts ? `; weaker replacements withheld=${weakerConflicts}` : ""}${dropped.length ? `; invalid claims dropped=${dropped.length} (${dropped[0].reason})` : ""}${ignored ? `; additions set aside=${ignored} (a progress source only updates its nominated records)` : ""}${outdated ? `; out of date=${outdated}` : ""}${wordings.length ? `; said already=${wordings.length}` : ""}`, this.standAgain(run.source, [...after.values()], back), run.source.scope, undefined, back);
			// After `record`, so a record this batch also changed is confirmed on top of that change.
			this.reinforce(confirmed, run.source.createdAt);
			for (const { into, seen } of wordings) this.seenToo(into, seen);
			if (told.length) {
				const own = run.memories.filter((m) => m.sourceEntryId === run.source.id);
				this.hear(run.source, told, (claim) => own.filter((m) => claims.some((c) => c.replaces === m.id && c.content === claim.content) || draftsOf(claim, own).includes(m)));
			}
			this.db.prepare("UPDATE sources SET state='done',lease=0,failures=0,output_failures=0,retry_at=0,failed_at=0,last_error='',diagnostic=? WHERE id=?")
				.run(JSON.stringify(diagnostic), run.source.id);
			// A reply with no claims at all, to a source long enough to hold some, is a receipt that the
			// route produced nothing: it is not credited as usable, and it counts toward passing the route
			// over (route-stats.ts). One with claims, even ones the store already held, produced something.
			// A session tail is not counted either: it asks the model to skip status output and one-off
			// steps, and a stretch of chores rightly yields nothing.
			const counted = run.source.kind !== "progress" && !run.source.id.startsWith("tail:") && run.source.content.length >= EMPTY_MIN_CHARS;
			const empty = counted && salvage.total === 0;
			const now = Date.now();
			finishCall(this.db, run.source.id, run.attempt, 'done', now, '', diagnostic,
				considered ? 1 - dropped.length / considered : ignored || empty ? null : 1, counted ? !empty : undefined);
			return event;
		});
	}
	/** What the person typed in the conversation of a summary that waits, as `capture` kept it where a record stands that no summary may change
	 * (metadata `typed:<its id>`, gone when it is done). Apart from the source, so that it goes to no model: not by an older release either. */
	private keptWith(source: Source): { text: string; at: number }[] {
		try {
			const kept: unknown = JSON.parse(String(this.db.prepare("SELECT value FROM metadata WHERE key=?").get(`typed:${source.id}`)?.value ?? "[]"));
			return Array.isArray(kept) ? kept.filter((t) => typeof t?.text === "string" && Number.isSafeInteger(t.at)) : [];
		} catch { return []; }
	}
	/** A summary told that something the person laid down is otherwise now. That is no ground to change it, but it tells where to look: what
	 * they typed there since they last said the old thing, with a word of the new one that the old one has not, is filed as the passing
	 * remark it is (K34), at the time they typed it, for a model to judge by itself. So it does not hang on `changeOfMind` knowing the words
	 * (K60), nor on that record having been shown when a message of theirs was learned from (K45). */
	private hear(source: Source, told: readonly { claim: Claim; old: DurableMemory }[], lines: (claim: Claim) => readonly DurableMemory[]): void {
		const session = sessionOfSource(source.id), wordsIn = (...texts: string[]) => new Set(texts.flatMap((t) => [...featuresOf(t)].map(foldPlural)));
		if (!session || this.disownedSessions().has(session)) return;
		const kept = this.keptWith(source), asked = new Map<number, { text: string; about: string[] }>();
		for (const { claim, old } of told) {
			// Where no message has a word of the new one: the line it was read from is in the language they typed in, which the record often is
			// not, but it may tell of other things too. Failing that, what has a word of the old one. One too many costs a call, and changes nothing.
			const had = wordsIn(old.content, ...old.searchTerms ?? []), fresh = (...texts: string[]) => { const words = wordsIn(...texts); for (const w of had) words.delete(w); return words; };
			const now = fresh(claim.content, ...claim.searchTerms ?? []), line = fresh(...lines(claim).map((m) => m.content)), since = this.saidAt(old);
			const said = wordsIn(claim.content, ...claim.searchTerms ?? []), back = new Set([...had].filter((w) => !said.has(w)));
			const typed = kept.filter((t) => t.at > since).map((t) => {
				const words = [...wordsIn(...statedIn(t.text))], count = (of: ReadonlySet<string>) => words.filter((w) => of.has(w)).length;
				const halves = halvesOf(t.text), on = (no: boolean) => new Set(halves.filter((h) => (h.says === "no") === no).flatMap((h) => [...h.words].map(foldPlural)));
				const asked = on(false), turned = [...on(true)].filter((w) => !asked.has(w));
				return { ...t, by: [count(now), count(line), count(had)], back: count(back), no: turned.some((w) => now.has(w)) ? 2 : turned.some((w) => line.has(w)) ? 1 : 0 };
			});
			// Who says no to the new one means the old one, whatever they said of it before that.
			const last = Math.max(0, ...typed.filter((t) => t.no === 2).map((t) => t.at)), left = typed.filter((t) => t.at > last && !t.no);
			const how = [0, 1, 2].find((i) => left.some((t) => t.by[i]! > 0)) ?? 0;
			const meant = left.filter((t) => t.by[how]! > 0).sort((a, b) => b.by[how]! - a.by[how]! || b.by[2]! - a.by[2]! || b.at - a.at).slice(0, MAX_HEARD), until = Math.max(...meant.map((t) => t.at));
			// They may have taken it back since ("scratch that, npm stays"), which the summary missed: the last they typed after those of the old one or
			// the new goes first. Where it says the old one again, those before it are not asked about.
			const after = left.filter((t) => t.at > until && (t.by[0]! > 0 || t.back > 0)).at(-1);
			for (const { text, at } of [...after ? [after] : [], ...meant]) {
				const one = asked.get(at);
				if (one) one.about = [...new Set([...one.about, old.id])]; else if (asked.size < MAX_HEARD_ALL) asked.set(at, { text, about: [old.id] });
			}
		}
		// The last of them first: what it changes is not asked of those before it.
		for (const [at, { text: typed, about }] of [...asked].sort(([a], [b]) => b - a)) {
			const text = redact(typed);
			const known = this.db.prepare("SELECT data,state FROM sources WHERE id>=? AND id<?").all(`user:${session}:${at}:`, `user:${session}:${at};`).map((row) => ({ was: parseSource(row.data), state: String(row.state) }));
			const id = `user:${session}:${at}:${fingerprint(text)}`;
			if (!known.length) this.db.prepare("INSERT INTO sources(id,data,state) VALUES (?,?,'pending')").run(id, JSON.stringify({ id, scope: source.scope, kind: "user", content: text, createdAt: new Date(at).toISOString(), change: true, about } satisfies Source));
			// One that waits is asked about them when its turn comes. One that was learned from is asked once more, unless it taught
			// something: that the person may have undone since.
			else for (const { was, state } of known) if (was.scope === source.scope && state !== "running" && !was.about && (state !== "done" || !this.taught(was.id)))
				this.db.prepare(`UPDATE sources SET data=?${state === "done" ? ",state='pending',lease=0,failures=0,output_failures=0,retry_at=0,failed_at=0,last_error='',corrections=0,calls=0,call_models='[]',call_ms=0" : ""} WHERE id=?`)
					.run(JSON.stringify({ ...was, about, ...(state === "done" ? { change: true } : {}) } satisfies Source), was.id);
		}
	}
	/** Whether anything was ever recorded from a source, even if it does not stand any more. */
	private taught(id: string): boolean {
		return !!this.db.prepare(`SELECT 1 FROM events e, json_each(e.data,'$.after') a WHERE instr(json_extract(e.data,'$.reason'),?)>0
			AND json_extract(a.value,'$.evidence.sourceId')=? LIMIT 1`).get(id, id);
	}
	/** Files a draft that says what another record shown with it says already under that one, as one more wording of it (K68): whatever the
	 * person then does to that record is done to the thing, however it was worded. The model tells that it is the same; here only what
	 * cannot be is left out. Nothing is blocked: an undo of this learning brings the draft back, and so does the person, by saying it. */
	private fold(run: EvolutionRun, pairs: readonly SameThing[], after: Map<string, DurableMemory>, confirmed: Set<string>): { into: string; seen: readonly SeenPair[] }[] {
		const filed: { into: string; seen: readonly SeenPair[] }[] = [];
		if (!run.same) return filed;
		const shown = new Map(run.candidates.map((m) => [m.id, m])), now = (id: string) => after.get(id) ?? this.get(id);
		// What this source may not teach may be out of use by now: what is filed under it would be gone with it.
		const stands = (id: string) => { let m = now(id); for (let hops = 0; m?.supersededBy && hops < 16; hops++) m = now(m.supersededBy); return !!m && active(m); };
		const leadsTo = (from: string, id: string) => { for (let m = now(from), hops = 0; m?.supersededBy && hops < 16; m = now(m.supersededBy), hops++) if (m.supersededBy === id) return true; return false; };
		const left = (id: string): string => { const m = now(id); return m && folded(m) ? left(m.supersededBy!) : id; }; // no circle: `leadsTo`
		for (const pair of pairs) {
			let draft = shown.get(pair.id), whole = shown.get(pair.as);
			if (!draft || !whole || draft === whole || draft.notMine || whole.notMine || cannotBeSame(draft, whole)) continue;
			// Where the reply put one of them out of use, for other words or another value, the other goes the same way. One said after this source
			// does not: it holds, and what the reply says instead gives way to it, without counting as the same, which nobody said of it.
			const [gone, other] = [draft, whole].map((m) => !active(now(m.id)!)), stays = gone ? whole : draft;
			if ((gone || other) && run.newer?.includes(stays.id)) {
				const said = now(now((gone ? draft : whole).id)!.supersededBy ?? "");
				if (said && said.id !== stays.id && said.sourceEntryId === run.source.id) after.set(said.id, { ...said, status: "forgotten", updatedAt: run.source.createdAt, revision: said.revision + 1, supersededBy: left(stays.id) });
				continue;
			}
			if (firm(draft)) continue;
			// Of two that only summaries say, the one said last stands, or the thing would count as said earlier than it was.
			if (!firm(whole) && (gone || other ? gone : draft.sourceEntryId !== run.source.id && this.saidAt(draft) > this.saidAt(whole))) [draft, whole] = [whole, draft];
			const { id } = draft, as = whole.id, current = after.get(id) ?? draft;
			if (!active(current) || leadsTo(as, id) || !stands(as)) continue;
			after.set(id, { ...current, status: "forgotten", updatedAt: run.source.createdAt, revision: draft.revision + 1, supersededBy: as, sameAs: as });
			const counted = draft.kind !== "project_state" && whole.kind !== "project_state";
			filed.push({ into: as, seen: counted ? seenOf(draft) : [] });
			if (counted && draft.sourceEntryId === run.source.id) confirmed.add(as);
		}
		// Where that one was filed under another in turn, it counts for the one that is left.
		for (const one of filed) { if (confirmed.has(one.into)) confirmed.add(left(one.into)); one.into = left(one.into); }
		return filed;
	}
	/** The texts these changes bring back (`again`) are no longer rejected by any record, nor blocked. `back`: filled with where
	 * each was said, which is this source alone. */
	private standAgain(source: Source, changes: DurableMemory[], back: Map<string, readonly SeenPair[]>): DurableMemory[] {
		for (const m of changes) if (active(m) && m.sourceEntryId === source.id) {
			const prior = this.get(m.id);
			const hash = fingerprint(m.content);
			if (prior ? active(prior) : !this.isBlocked(m.scope, hash)) continue;
			back.set(m.id, seenOf(m));
			changes = this.liftConfirmed(m.scope, hash, changes, new Set(this.readMemories(m.scope).map((x) => x.id)));
		}
		return changes;
	}
	/** F17 conventions 3, 7: the person's own words the reply gave, kept on the record only where they are
	 * found verbatim (folded, `verifyQuote`) in the turns this summary kept, for this source's session.
	 * `quoted` comes from claims, by the record each ended up on; `given` from the reply's `quotes`, for
	 * records it was shown, where a claim gave none. Only a live record resting on a summary takes one:
	 * anything else counts in every session already. A quote never adds or changes what a record says.
	 * Staged into `after`; returns how many were kept and how many were not found. */
	private keepQuotes(run: EvolutionRun, quoted: Map<string, string>, given: readonly RecordQuote[], after: Map<string, DurableMemory>): { found: number; missed: number } {
		const session = sessionOfSource(run.source.id), turns = run.source.turns ?? [];
		if (!session || !turns.length) return { found: 0, missed: 0 };
		const shown = new Map(run.candidates.map((m) => [m.id, m]));
		for (const { id, text } of given) if (shown.has(id) && !quoted.has(id)) quoted.set(id, text);
		let found = 0, missed = 0;
		for (const [id, text] of quoted) {
			const verified = verifyQuote(text, turns), clean = verified && redact(verified);
			if (!clean || clean.includes("[REDACTED")) { missed++; continue; }
			const staged = after.get(id), base = staged ?? run.memories.find((m) => m.id === id) ?? shown.get(id);
			if (!base || !active(base) || base.layer === "pinned" || base.notMine || base.evidence?.basis !== "summary") continue;
			const merged = mergeQuotes(base.quotes, [{ session, text: clean }]);
			if (JSON.stringify(merged) === JSON.stringify(base.quotes)) continue;
			after.set(id, { ...base, quotes: merged, revision: staged ? base.revision : base.revision + 1 });
			found++;
		}
		return { found, missed };
	}
	failEvolution(run: Pick<EvolutionRun, "source" | "attempt">, code: FailureCode = "unknown", now = Date.now(), diagnostic: Diagnostic = {}, jitter = false): void {
		if (!FAILURE_CODES.includes(code)) throw new Error("Invalid failure code");
		if (!validDiagnostic(diagnostic)) throw new Error('Invalid memory diagnostics');
		this.transaction(() => {
			const job = this.db.prepare(`SELECT failures,output_failures,failed_at,last_error,diagnostic FROM sources WHERE id=? AND attempt=? AND state='running'`).get(run.source.id, run.attempt);
			finishCall(this.db, run.source.id, run.attempt, !job || code === 'cancelled' ? 'cancelled' : 'failed', now, code, diagnostic);
			if (!job) return; // A newer owner or manual suppression wins.
			if (code === "cancelled") {
				// Shutdown/reload cannot exhaust or silently reset either failure budget. `finishCall` gave back what the call took of the
				// source's own ceilings. It is due as it was before the call.
				// Called off time and again, the sessions here are shorter than the call: it is sent a few times a day then, not at every start.
				const off = Number(this.db.prepare("SELECT COUNT(*) AS n FROM model_calls WHERE source_id=? AND outcome='cancelled'").get(run.source.id)!.n) - MAX_CALLED_OFF;
				this.db.prepare(`UPDATE sources SET state=CASE WHEN ${pausedSQL(this.policy)} THEN 'failed' ELSE 'pending' END,lease=0,retry_at=MAX(retry_at,?) WHERE id=?`).run(off < 0 ? 0 : now + Math.min(6, 2 ** off) * 3_600_000, run.source.id);
				return;
			}
			// The way to the model was closed (no network, a key or a quota gone): that says nothing of this source, so it takes nothing of its
			// own failures, calls or time, and is due again as soon as the way is tried again, whatever goes first. The rest of the route
			// (`finishCall`) keeps the pace. If that way has answered somebody since this source last failed on it, it counts as its own.
			const last = Number(job.failed_at ?? 0);
			const own = !ROUTE_CODES.includes(code) || (last > 0 && answeredSince(this.db, run.source.id, run.attempt, code, last));
			if (!own) this.db.prepare('UPDATE sources SET calls=MAX(0,calls-1),call_ms=MAX(0,call_ms-COALESCE((SELECT finished_at-at FROM model_calls WHERE source_id=sources.id AND attempt=?),0)) WHERE id=?').run(run.attempt, run.source.id);
			const failures = Number(job.failures) + Number(own);
			const outputFailures = Number(job.output_failures) + (['invalid_output', 'output_limit'].includes(code) ? 1 : 0);
			// Report one outcome, never a blend: a new reason must not inherit an older attempt's field path.
			// An interrupted run supplies none, so the previous explanation is kept rather than blanked.
			// Once refused, it stays so until it is learned: what fails on the way later must not open it to a stand-in.
			const refused = REFUSED.includes(String(job.last_error)) && !REFUSED.includes(code);
			const reason = refused ? job.last_error as FailureCode : code;
			const details = !refused && Object.keys(diagnostic).length ? diagnostic : parseDiagnostic(job.diagnostic);
			this.db.prepare("UPDATE sources SET state='failed',lease=0,failures=?,output_failures=?,failed_at=?,last_error=?,diagnostic=? WHERE id=?")
				.run(failures, outputFailures, now, reason, JSON.stringify(details), run.source.id);
			const paused = !!this.db.prepare(`SELECT ${pausedSQL(this.policy)} AS paused FROM sources WHERE id=?`).get(run.source.id)!.paused;
			let due = !own ? now + (code === 'provider' ? retryAt(1, 0) : 0) : paused ? restUntil(reason, failures, outputFailures, now) : ['auth','quota','rate_limit','context_limit','request'].includes(code) ? now : retryAt(failures, now);
			if (jitter && due > now) due += Math.floor((due - now) * Math.random() * 0.2);
			this.db.prepare('UPDATE sources SET retry_at=? WHERE id=?').run(due, run.source.id);
		});
	}
	/** Crash recovery is local; an expired lease consumes a failure budget, not infinite restarts. */
	recoverExpired(now = Date.now()): void {
		for (const row of this.db.prepare("SELECT id,data,attempt FROM sources WHERE state='running' AND lease<=?").all(now)) {
			this.failEvolution({ source: parseSource(row.data), attempt: Number(row.attempt) }, "interrupted", now);
		}
	}
	pausedJobs(): number {
		return Number(this.db.prepare(`SELECT COUNT(*) AS n FROM sources WHERE state IN ('pending','failed') AND ${pausedSQL(this.policy)}`).get()!.n);
	}
	takeNotice(identity: string, now = Date.now(), keepMs?: number): boolean {
		return this.transaction(() => takeNotice(this.db, identity, now, keepMs));
	}
	/** Whether `takeNotice` would say no, without marking anything: a host's notice is marked only once it is taken. */
	noticeTaken(identity: string, now = Date.now()): boolean { return noticeTaken(this.db, identity, now); }
	jobNoticeKey(id: string): string {
		const row = this.db.prepare(`SELECT last_error,diagnostic,${pausedSQL(this.policy)} AS paused FROM sources WHERE id=?`).get(id);
		return JSON.stringify([id, row?.last_error, row ? parseDiagnostic(row.diagnostic).reason : '', !!row?.paused]);
	}
	/** The sources that rest after their first go: what the notice about them is marked for, one by one. One being tried again
	 * just now is among them, or it would be told of by itself once that has failed. */
	pausedKeys(): string[] {
		return this.db.prepare(`SELECT id FROM sources WHERE state IN ('pending','failed','running') AND ${pausedSQL(this.policy, "calls-(state='running')")} ORDER BY id`).all().map((r) => `paused:${r.id}`);
	}
	/** Reports what a real claim would find, so status cannot disagree with the path that spends money. */
	budgetStatus(model: string, now = Date.now(), call?: CallOptions): string {
		// Unconditional, exactly as beginEvolution does it: a missing model yields null (unknown), not free.
		const reserve = estimatedCost(0, call);
		const until = budgetUntil(this.db, modelLabel(model), now, this.policy, reserve);
		if (until <= now) return 'Shared model budget: available.';
		if (Number.isFinite(until)) return `Shared model budget: waiting until ${new Date(until).toISOString()} (manual evolve does not bypass shared ceilings).`;
		return reserve === null
			? `Shared model budget: blocked. dailyEstimatedUsd is set but ${modelLabel(model)} has no catalog pricing, so the ceiling cannot be enforced and no call is made. Remove dailyEstimatedUsd from ${this.policySource}, or use a model with known pricing.`
			: `Shared model budget: blocked. One estimated call already exceeds dailyEstimatedUsd, so waiting cannot help. Raise the ceiling in ${this.policySource}.`;
	}
	private get policySource(): string {
		return this.hostPolicy ? "the host's routing policy" : "recovery.json";
	}
	/** Why a route is resting now, if it is. */
	routeCode(model: string, provider: string, now = Date.now()): FailureCode | undefined {
		return routeCode(this.db, modelLabel(model), modelLabel(provider), now);
	}
	/** The routes' output records, recent first; "demoted" routes are tried after every other stand-in. */
	learnedStatus(now = Date.now()): string {
		const records = [...routeRecords(this.db, now)].slice(0, 6);
		return records.length ? `Learned reply records (half-life ${ROUTE_STATS_HALF_LIFE_MS / 86_400_000}d): ${records.map(([model, r]) =>
			`${modelLabel(model)} usable=${r.ok.toFixed(1)} unusable=${r.invalid.toFixed(1)} refused=${r.refused.toFixed(1)}${unreliable(r) ? ' (demoted)' : ''}`).join('; ')}`
			: 'Learned reply records: none yet';
	}
	/** Each route's decayed output record, for ordering alternatives. */
	routeRecords(now = Date.now()): Map<string, RouteRecord> { return routeRecords(this.db, now); }
	/** Each route's decayed record of long sources answered with claims or with nothing. */
	routeYields(now = Date.now()): Map<string, RouteYield> { return routeYields(this.db, now); }
	/** One line on whether learning still produces: the share of long sources that gave claims, routes
	 * passed over for answering with nothing, and conflicts waiting or closed by dreaming. */
	loopHealth(now = Date.now()): string {
		const yields = routeYields(this.db, now);
		let produced = 0, empty = 0;
		for (const y of yields.values()) { produced += y.produced; empty += y.empty; }
		const n = produced + empty;
		const passed = [...yields].flatMap(([model, y]) => { const until = emptyUntil(y); return until && until > now ? [`${modelLabel(model)} (retry after ${new Date(until).toISOString()})`] : []; });
		const held = Number(this.db.prepare("SELECT COUNT(*) AS n FROM memories WHERE json_extract(data,'$.status')='conflicted'").get()!.n);
		// Closed and still closed: an undone close is not counted (one forgotten again later for another
		// reason would be; that only moves this count).
		const expired = Number(this.db.prepare(`SELECT COUNT(DISTINCT m.id) AS n FROM events e, json_each(e.data,'$.after') a JOIN memories m ON m.id=json_extract(a.value,'$.id')
			WHERE json_extract(e.data,'$.reason') LIKE 'Dream % hygiene: conflicts=%' AND json_extract(e.data,'$.at')>? AND json_extract(m.data,'$.status')='forgotten'`).get(new Date(now - CONFLICT_EXPIRY_MS).toISOString())!.n);
		return `Loop health: learning yield ${n >= 0.5 ? `${Math.round(100 * produced / n)}% of ${n.toFixed(1)} long sources` : 'no long sources yet'} (decayed, half-life ${ROUTE_STATS_HALF_LIFE_MS / 86_400_000}d)`
			+ `; passed over for empty replies: ${passed.join(', ') || 'none'}; conflicts held=${held}, closed by dreaming in ${CONFLICT_EXPIRY_MS / 86_400_000}d=${expired}`;
	}

	// ------------------------------------------------------------------ dreaming (see dream.ts)
	/** What selection must know besides the records: identities in use, recent changes, earlier looks, versions. */
	dreamContext(now = Date.now()): DreamContext {
		const pendingTargets = new Set<string>();
		for (const row of this.db.prepare("SELECT data FROM sources WHERE state IN ('pending','running','failed')").all()) {
			const source = parseSource(row.data);
			for (const id of source.targets ?? []) pendingTargets.add(id);
		}
		const recentlyChanged = new Set<string>();
		for (const row of this.db.prepare(`SELECT data FROM events WHERE json_extract(data,'$.at')>? AND ${CHANGED_EVENT_SQL}`).all(new Date(now - DREAM_SETTLE_MS).toISOString()))
			for (const m of (JSON.parse(String(row.data)) as Event).after) recentlyChanged.add(m.id);
		const seen = new Map<string, { revision: number; attempts: number; at: number }>();
		for (const row of this.db.prepare("SELECT id,revision,attempts,at FROM dream_seen").all()) seen.set(String(row.id), { revision: Number(row.revision), attempts: Number(row.attempts), at: Number(row.at) });
		const latest = new Map<string, { id: string; at: number }>();
		for (const row of this.db.prepare("SELECT id,json_extract(data,'$.createdAt') AS at FROM sources WHERE id LIKE 'compact:%'").all()) {
			const id = String(row.id), session = id.split(":")[1]!, at = Date.parse(String(row.at));
			const current = latest.get(session);
			if (!current || at > current.at || (at === current.at && id > current.id)) latest.set(session, { id, at });
		}
		// When each record was last written as conflicted, and which of those the user marked. The LIKE only
		// skips parsing events that cannot match (record() writes compact JSON); json_extract decides. A record keeps
		// its updatedAt when it is set aside, and that can be the capture time of a source learned late.
		// A manual write other than `conflict` that leaves a record conflicted with no new partner (one
		// only taken off a list when a partner was settled, an unpin) does not restart its wait.
		const userConflicts = new Set<string>(), conflictedAt = new Map<string, number>();
		for (const row of this.db.prepare(`SELECT json_extract(e.data,'$.at') AS at, json_extract(e.data,'$.actor') AS actor, json_extract(e.data,'$.reason') AS reason,
			json_extract(a.value,'$.id') AS id, json_extract(a.value,'$.conflictsWith') AS partners,
			json_extract(e.data,'$.before['||a.key||'].status') AS priorStatus, json_extract(e.data,'$.before['||a.key||'].conflictsWith') AS priorPartners
			FROM events e, json_each(e.data,'$.after') a WHERE e.data LIKE '%"status":"conflicted"%' AND json_extract(a.value,'$.status')='conflicted'`).all()) {
			const id = String(row.id), at = Date.parse(String(row.at));
			if (row.actor === 'manual' && row.reason === 'conflict') userConflicts.add(id);
			if (row.actor === 'manual' && row.reason !== 'conflict' && row.priorStatus === 'conflicted') {
				const prior = new Set<unknown>(row.priorPartners ? JSON.parse(String(row.priorPartners)) : []);
				const partners: unknown[] = row.partners ? JSON.parse(String(row.partners)) : [];
				if (partners.every((p) => prior.has(p))) continue;
			}
			if (!((conflictedAt.get(id) ?? 0) >= at)) conflictedAt.set(id, at);
		}
		return { now, pendingTargets, recentlyChanged, seen, userConflicts, conflictedAt, latestVersion: new Map([...latest].map(([s, v]) => [s, v.id])) };
	}
	/** Learning has work now: a source waiting, running, or due for a retry. Dreaming yields to it. */
	learningBusy(now = Date.now()): boolean {
		return !!this.db.prepare("SELECT 1 FROM sources WHERE state='running' LIMIT 1").get() || this.pending(undefined, "auto", now) !== undefined;
	}
	private leaseHolder(): { owner: string; until: number } | undefined {
		const row = this.db.prepare("SELECT value FROM metadata WHERE key='dream_lease'").get();
		return row ? JSON.parse(String(row.value)) as { owner: string; until: number } : undefined;
	}
	private writeLease(owner: string, now: number): void {
		this.db.prepare("INSERT INTO metadata VALUES ('dream_lease',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify({ owner, until: now + DREAM_LEASE_MS }));
	}
	/** One dreaming Pi process at a time; a crashed owner's lease simply expires. */
	dreamLease(owner: string, now = Date.now(), release = false): boolean {
		return this.transaction(() => {
			const lease = this.leaseHolder();
			if (release) { if (lease?.owner === owner) this.db.prepare("DELETE FROM metadata WHERE key='dream_lease'").run(); return true; }
			if (lease && lease.owner !== owner && lease.until > now) return false;
			this.writeLease(owner, now);
			return true;
		});
	}
	/** The run that holds the lease goes on with it. It never takes one: an erase deletes the lease to end the run. */
	renewDream(owner: string, now = Date.now()): void {
		this.transaction(() => {
			if (this.leaseHolder()?.owner !== owner) throw new Overtaken("The dream's lease is gone");
			this.writeLease(owner, now);
		});
	}
	dreamState(): DreamState {
		const row = this.db.prepare("SELECT value FROM metadata WHERE key='dream'").get();
		const value = row ? JSON.parse(String(row.value)) as Partial<DreamState> : {};
		return { lastRunAt: typeof value.lastRunAt === "string" ? value.lastRunAt : undefined, watermark: Number(value.watermark) || 0, waiting: Number(value.waiting) || 0, ...(Number(value.cut) > 0 ? { cut: Number(value.cut) } : {}), ...(Number(value.down) > 0 ? { down: Number(value.down) } : {}) };
	}
	/** New material since the last run: distinct sessions captured, and memory changes recorded (dreaming's own excluded). */
	dreamMaterial(state = this.dreamState()): { sessions: number; changes: number } {
		const since = state.lastRunAt ?? new Date(0).toISOString();
		const sessions = new Set(this.db.prepare("SELECT id FROM sources WHERE json_extract(data,'$.createdAt')>?").all(since).map((r) => String(r.id).split(":")[1]));
		const changes = Number(this.db.prepare(`SELECT COALESCE(SUM(json_array_length(json_extract(data,'$.after'))),0) AS n FROM events WHERE rowid>? AND json_extract(data,'$.reason') NOT LIKE 'Dream %'`).get(state.watermark)!.n);
		return { sessions: sessions.size, changes };
	}
	/** One group's changes, all or nothing, as one undoable event - only if nothing it names moved since selection. */
	applyDream(changes: DurableMemory[], expected: ReadonlyMap<string, number>, actor: "local" | "model", reason: string, conflicted = false): string | undefined {
		if (!changes.length) return undefined;
		return this.transaction(() => {
			const nominated = this.dreamContext().pendingTargets;
			for (const [id, revision] of expected) {
				const current = this.get(id);
				// `conflicted`: hygiene retiring a stale conflict, which is not an active record.
				if (!current || current.revision !== revision || !(conflicted ? current.status === "conflicted" : active(current)) || nominated.has(id)) return undefined;
			}
			return this.record(actor, reason, changes, changes[0]!.scope);
		});
	}
	markDreamSeen(ids: Iterable<string>, failed = false, now = Date.now()): void {
		this.transaction(() => {
			for (const id of ids) {
				const current = this.get(id);
				if (!current) continue;
				const prior = this.db.prepare("SELECT revision,attempts FROM dream_seen WHERE id=?").get(id);
				const same = !!prior && Number(prior.revision) === current.revision;
				if (same && Number(prior!.attempts) === DREAM_REVERTED) continue; // the user's undo stands
				const attempts = failed ? Math.min(MAX_DREAM_ATTEMPTS, (same ? Number(prior!.attempts) : 0) + 1) : 0;
				this.db.prepare("INSERT INTO dream_seen VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,attempts=excluded.attempts,at=excluded.at").run(id, current.revision, attempts, now);
			}
		});
	}
	/** Dream calls share learning's ceilings: reserved in model_calls, so the hourly and daily limits see them. */
	reserveDreamCall(callId: string, model: string, call: CallOptions, inputBytes: number, now = Date.now()): boolean {
		return this.transaction(() => {
			if (!this.dreamCallReady(model, call, inputBytes, now)) return false;
			reserveCall(this.db, callId, 1, modelLabel(model), now, modelLabel(call.provider), estimatedCost(inputBytes, call));
			return true;
		});
	}
	/** Whether a dream may make this call now. Changes nothing. */
	dreamCallReady(model: string, call: CallOptions, inputBytes: number, now = Date.now()): boolean {
		model = modelLabel(model);
		if (routeUntil(this.db, model, modelLabel(call.provider), now) > now) return false;
		if (budgetUntil(this.db, model, now, this.policy, estimatedCost(inputBytes, call)) > now) return false;
		// Leave learning at least half the hourly reservations.
		return this.halfFree(now);
	}
	/** Whether any model answered a call after this time. */
	answeredSince(at: number): boolean { return !!this.db.prepare("SELECT 1 FROM model_calls WHERE outcome='done' AND finished_at>? LIMIT 1").get(at); }
	/** Whether fewer than half the calls of the hour are used: dreaming, and learning that has failed before, leave the rest. */
	halfFree(now = Date.now()): boolean {
		return Number(this.db.prepare("SELECT COUNT(*) AS n FROM model_calls WHERE at>?").get(now - 3_600_000)!.n) < Math.max(1, Math.floor(this.policy.callsPerHour / 2));
	}
	/** Written whoever holds the lease: the call was made, and is counted. */
	finishDreamCall(callId: string, outcome: "done" | "failed" | "cancelled", code: FailureCode | "" = "", diagnostic: Diagnostic = {}, now = Date.now()): void {
		this.transaction(() => finishCall(this.db, callId, 1, outcome, now, code, diagnostic, null), true);
	}
	/** The entry each filed session tail ends at, whichever session filed it: a /clone copies its
	 * parent's entries, ids included, and must not file the parent's last stretch again. */
	tailAnchors(): Set<string> {
		return new Set(this.db.prepare("SELECT id FROM sources WHERE id LIKE 'tail:%'").all().map((row) => String(row.id).split(":").slice(2).join(":")));
	}
	/** Whether a source is a message the person typed: not a program's, nor from a session they said is not theirs. */
	typedByThem(source: Source): boolean {
		return source.kind === "user" && !source.automated && !this.disownedSessions().has(sessionOfSource(source.id) ?? "");
	}
	/** The messages one person typed in a session, as far as they were kept (each that learning was to read), as the
	 * store stands now (F45). A host's session may hold several people: only what this `owner` (`ownerOf`) typed is
	 * theirs. Not one a record was read from that they said is not their words. */
	typedIn(): (session: string, owner: string) => { id: string; at: string; content: string }[] {
		const kept = new Map<string, Source[]>();
		let notTheirs: Set<string> | undefined;
		const read = (session: string) => {
			if (!notTheirs) {
				const undone = this.undoneIn();
				notTheirs = new Set(this.db.prepare("SELECT id,scope,data FROM events WHERE json_extract(data,'$.actor')='manual' AND json_extract(data,'$.reason')='Not mine'").all()
					.filter((row) => !undone(String(row.id))).flatMap((row) => parseEvent(row.data, row.id, row.scope).after.map((m) => m.sourceEntryId)));
			}
			return this.db.prepare("SELECT data FROM sources WHERE id>=? AND id<?").all(`user:${session}:`, `user:${session};`).map((row) => parseSource(row.data))
				.filter((source) => this.typedByThem(source) && !notTheirs!.has(source.id));
		};
		return (session, owner) => (kept.get(session) ?? kept.set(session, read(session)).get(session)!)
			.filter((source) => ownerOf(source.scope) === owner).map(({ id, createdAt, content }) => ({ id, at: createdAt, content }));
	}
	sourceContent(id: string): { kind: string; content: string } | undefined {
		const row = this.db.prepare("SELECT data FROM sources WHERE id=?").get(id);
		if (!row) return undefined;
		const source = parseSource(row.data);
		return { kind: source.kind, content: source.content };
	}
	/** Sessions the person said are not theirs (`/memory notmine --session`), with when they said so:
	 * a session another program typed into before #118 could tell, its briefs filed as the person's
	 * words. Their sessions do not count toward a habit (see `notOwnSessions`); nothing is deleted or
	 * demoted, and `reownSessions` takes it back. Metadata `disowned_sessions`; older releases ignore it.
	 * An unreadable value reads as none. With `scope`, only sessions with a source in that scope. */
	disownedSessions(scope?: string): Map<string, string> {
		const row = this.db.prepare("SELECT value FROM metadata WHERE key='disowned_sessions'").get();
		let value: unknown;
		try { value = row ? JSON.parse(String(row.value)) : undefined; } catch { value = undefined; }
		const all = new Map<string, string>();
		if (value && typeof value === "object" && !Array.isArray(value))
			for (const [session, at] of Object.entries(value)) if (validSession(session) && typeof at === "string" && Number.isFinite(Date.parse(at))) all.set(session, at);
		if (scope === undefined) return all;
		const here = this.sessionsIn(scope);
		return new Map([...all].filter(([session]) => here.has(session)));
	}
	/** The sessions a captured source came from, in `scope` or in any scope. */
	private sessionsIn(scope?: string): Set<string> {
		const sessions = new Set<string>();
		for (const row of this.db.prepare(scope === undefined ? "SELECT id FROM sources" : "SELECT id FROM sources WHERE json_extract(data,'$.scope')=?").all(...(scope === undefined ? [] : [scope]))) {
			const session = sessionOfSource(String(row.id));
			if (session) sessions.add(session);
		}
		return sessions;
	}
	/** Marks sessions as not the person's (`disownedSessions`). Unknown sessions (none of this store's
	 * sources, or none in `scope`) and ones already marked are skipped, with the reason. No event: the
	 * mark changes no record, and `reownSessions` is its undo. */
	disownSessions(sessions: readonly string[], scope?: string): { changed: string[]; skipped: [string, string][] } {
		return this.transaction(() => {
			const marked = this.disownedSessions(), known = this.sessionsIn(scope), at = new Date().toISOString();
			const changed: string[] = [], skipped: [string, string][] = [];
			for (const session of new Set(sessions)) {
				const why = !validSession(session) || !known.has(session) ? "unknown session" : marked.has(session) ? "already not yours" : undefined;
				if (why) { skipped.push([session, why]); continue; }
				marked.set(session, at); changed.push(session);
			}
			if (marked.size > MAX_DISOWNED_SESSIONS) throw new CommandError(`At most ${MAX_DISOWNED_SESSIONS} sessions can be marked not yours`);
			if (changed.length) this.writeDisowned(marked);
			return { changed, skipped };
		});
	}
	/** Takes back `disownSessions`: the sessions count as the person's again. */
	reownSessions(sessions: readonly string[], scope?: string): { changed: string[]; skipped: [string, string][] } {
		return this.transaction(() => {
			const marked = this.disownedSessions(), here = scope === undefined ? undefined : this.sessionsIn(scope);
			const changed: string[] = [], skipped: [string, string][] = [];
			for (const session of new Set(sessions)) {
				if (!marked.has(session) || (here && !here.has(session))) { skipped.push([session, "not marked not yours"]); continue; }
				marked.delete(session); changed.push(session);
			}
			if (changed.length) this.writeDisowned(marked);
			return { changed, skipped };
		});
	}
	private writeDisowned(marked: ReadonlyMap<string, string>): void {
		if (!marked.size) this.db.prepare("DELETE FROM metadata WHERE key='disowned_sessions'").run();
		else this.db.prepare("INSERT INTO metadata VALUES ('disowned_sessions',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
			.run(JSON.stringify(Object.fromEntries([...marked].sort(([a], [b]) => a.localeCompare(b)))));
	}
	/** The sessions that are not the person's own: nobody typed in them (#118), or the person said so
	 * (`disownedSessions`). Habits count only the rest (see `ownSession` in data-days.ts). */
	notOwnSessions(): Set<string> {
		return new Set([...this.automatedSessions(), ...this.disownedSessions().keys()]);
	}
	/** Sessions nobody typed in: every source captured from them was marked `automated`. */
	automatedSessions(): Set<string> {
		const automated = new Set<string>(), typed = new Set<string>();
		for (const row of this.db.prepare("SELECT id, json_extract(data,'$.automated') AS automated FROM sources").all()) {
			const session = sessionOfSource(String(row.id));
			if (session) (row.automated ? automated : typed).add(session);
		}
		for (const session of typed) automated.delete(session);
		return automated;
	}
	/** The messages no person typed, as far as they are known (program-messages.ts). */
	programMessages(): ProgramMessages {
		const text = String(this.db.prepare("SELECT value FROM metadata WHERE key='program_messages'").get()?.value);
		// Nothing readable: nothing is known up to now.
		if (this.programs?.text !== text) this.programs = { text, known: parseProgramMessages(text) ?? { since: Date.now(), sent: new Map() } };
		return this.programs.known;
	}
	noteProgramMessage(key: string, at: number): void {
		if (!Number.isSafeInteger(at) || this.programMessages().sent.has(key)) return;
		this.transaction(() => this.saveProgramMessages(withProgramMessage(this.programMessages(), key, at)));
	}
	private programs?: { text: string; known: ProgramMessages };
	private saveProgramMessages(known: ProgramMessages): void {
		this.db.prepare("INSERT INTO metadata VALUES ('program_messages',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(programMessagesText(known));
	}
	/** F44: a release before `since` may have filed a program's words as the person's, a brief to a subagent for one, so
	 * a session counts for a newly inferred habit only when its first source is not from before then. One with no source
	 * here is not known. Undefined in a store that began with this or a later release: all of them are. */
	knownSessions(): { since: string; sessions: Set<string> } | undefined {
		const since = String(this.db.prepare("SELECT value FROM metadata WHERE key='speakers_since'").get()?.value);
		if (Date.parse(since) === 0) return undefined;
		const first = new Map<string, string>();
		for (const row of this.db.prepare("SELECT id, json_extract(data,'$.createdAt') AS at FROM sources").all()) {
			const session = sessionOfSource(String(row.id)), at = String(row.at);
			if (session && !(first.get(session)! <= at)) first.set(session, at);
		}
		return { since, sessions: new Set([...first].filter(([, at]) => at >= since).map(([session]) => session)) };
	}
	/** F17 convention 1: what one session's resident block showed, written when the block is frozen, before
	 * the session's first turn (`rows`: each line's habit record id and pattern key). Written once per line;
	 * a block frozen again in the same session (a reload) adds nothing it already has. */
	traceResident(session: string, rows: readonly { habit: string; pattern: string }[], at = new Date().toISOString()): void {
		if (!session || !rows.length) return;
		this.transaction(() => {
			const insert = this.db.prepare("INSERT OR IGNORE INTO resident_shown(session,habit,pattern,shown_at) VALUES (?,?,?,?)");
			for (const row of rows) insert.run(session, row.habit, row.pattern, at);
		});
	}
	/** Whether a session showed the resident block (it has a trace). */
	traced(session: string): boolean {
		return !!this.db.prepare("SELECT 1 FROM resident_shown WHERE session=? LIMIT 1").get(session);
	}
	/** Every traced session and what its block showed: the habit record ids and pattern keys of its lines
	 * (`countsIn` reads either). */
	residentShown(): Map<string, Set<string>> {
		const shown = new Map<string, Set<string>>();
		for (const row of this.db.prepare("SELECT session, habit, pattern FROM resident_shown").all()) {
			const lines = shown.get(String(row.session)) ?? shown.set(String(row.session), new Set()).get(String(row.session))!;
			lines.add(String(row.habit)).add(String(row.pattern));
		}
		return shown;
	}
	/** What telling the person's words from the block's echo costs this owner (F17), over their own sessions:
	 * in how many the block was shown; how often a line it showed came up again in what the same session left
	 * (`again`, a session once per line, as the pattern's evidence is counted); and how many of those count,
	 * the person's own words being there (`own`, `countsIn`). An echo is in `again` too, so own/again is about
	 * a lower bound on how often the words are found when the person did say it. Read from what dreaming has
	 * grouped so far: a session counts once a dream has read its records. */
	residentTally(owner: string): { shown: number; again: number; own: number } {
		const traced = this.residentShown(), tally = { shown: 0, again: 0, own: 0 };
		if (!traced.size) return tally;
		const notOwn = this.notOwnSessions(), days = this.sourceDays(), book = dayBook(days, notOwn), byId = new Map(this.readMemories().map((m) => [m.id, m]));
		tally.shown = new Set(days.filter((d) => traced.has(d.session) && !notOwn.has(d.session) && ownerOf(d.scope) === owner).map((d) => d.session)).size;
		for (const p of parseHabitState(this.habitState())?.patterns ?? []) {
			if (p.owner !== owner) continue;
			const line = [p.key, habitId(owner, p.key)], counted = sessionDays(p.cites, owner, byId, notOwn, book, { shown: traced, key: p.key, owner }, p);
			for (const session of sessionDays(p.cites, owner, byId, notOwn, book, undefined, p).keys()) {
				if (!line.some((k) => traced.get(session)?.has(k))) continue;
				tally.again++;
				if (counted.has(session)) tally.own++;
			}
		}
		return tally;
	}
	/** Whether the person is still to be told that their habits now stand in front of every session: true once
	 * for the store, whichever process asks first (metadata `resident_notice`: when). */
	takeResidentNotice(): boolean {
		return this.transaction(() => {
			if (this.db.prepare("SELECT 1 FROM metadata WHERE key='resident_notice'").get()) return false;
			this.db.prepare("INSERT INTO metadata VALUES ('resident_notice',?)").run(new Date().toISOString());
			return true;
		});
	}
	/** Every captured source as the habit clocks read it (data-days.ts): its session, scope and UTC day.
	 * Sources are never deleted, so the clocks reach back to the first capture. One without a session
	 * id or a readable time is left out. */
	sourceDays(): SourceDay[] {
		const days: SourceDay[] = [];
		for (const row of this.db.prepare("SELECT id, json_extract(data,'$.scope') AS scope, json_extract(data,'$.createdAt') AS at FROM sources").all()) {
			const session = sessionOfSource(String(row.id)), at = typeof row.at === "string" ? Date.parse(row.at) : NaN;
			if (session && typeof row.scope === "string" && Number.isFinite(at)) days.push({ session, scope: row.scope, day: new Date(at).toISOString().slice(0, 10) });
		}
		return days;
	}
	/** The records events wrote after `watermark`, a `historyWatermark()`: what changed since then. */
	changedSince(watermark: number): Set<string> {
		const ids = new Set<string>();
		for (const row of this.db.prepare("SELECT data FROM events WHERE rowid>?").all(watermark))
			for (const m of (JSON.parse(String(row.data)) as Event).after ?? []) if (m?.id) ids.add(m.id);
		return ids;
	}
	/** Dreaming's list of habits found so far, and what it has read (patterns.ts parses it). Undefined
	 * when there is none; null when it is there but is not JSON. */
	habitState(): unknown {
		const row = this.db.prepare("SELECT value FROM metadata WHERE key='dream_habits'").get();
		try { return row ? JSON.parse(String(row.value)) : undefined; } catch { return null; }
	}
	setHabitState(value: object): void { this.transaction(() => this.writeHabitState(value)); }
	private writeHabitState(value: object): void {
		this.db.prepare("INSERT INTO metadata VALUES ('dream_habits',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(value));
	}
	/** Where each profile clock stands (profile.ts): metadata `profile_state`. `lost` when it is there
	 * but unreadable; the clocks are then recovered from the version events (`profileVersions`). */
	profileState(): { state: ProfileState; lost: boolean } {
		const row = this.db.prepare("SELECT value FROM metadata WHERE key='profile_state'").get();
		if (!row) return { state: { version: 1, clocks: {} }, lost: false };
		let value: unknown;
		try { value = JSON.parse(String(row.value)); } catch { value = undefined; }
		const state = parseProfileState(value);
		return state ? { state, lost: false } : { state: { version: 1, clocks: {} }, lost: true };
	}
	/** What every profile version event says it settled (profile.ts `recoverClock`). */
	profileVersions(): ProfileHeader[] {
		const headers: ProfileHeader[] = [];
		for (const row of this.db.prepare("SELECT json_extract(data,'$.profile') AS profile FROM events WHERE json_extract(data,'$.kind')='profile_version'").all()) {
			let header: unknown;
			try { header = JSON.parse(String(row.profile)); } catch { continue; }
			if (validHeader(header, "profile_version")) headers.push(header);
		}
		return headers;
	}
	/** The clock of `applies` for `owner` as stored, or recovered from its version events. */
	private clockOf(owner: string, applies: string): Clock | undefined {
		return this.profileState().state.clocks[owner]?.[applies] ?? recoverClock(this.profileVersions(), owner, applies);
	}
	/** D (T9 convention 6): the inferred members of one clock that the person's own act (forget, correct,
	 * a profile undo) took out of the profile within its last 8 versions, each habit once. Undoing a
	 * version that put one in counts; a move does not, nor one said outright, nor one that left later at a
	 * settlement (a session disowned since is dreaming's event), nor an act of theirs that stands undone
	 * (it counts again when that undo is undone). */
	turnedDown(owner: string, applies: string): number {
		const version = this.clockOf(owner, applies)?.version;
		if (!version) return 0;
		const start = Number(this.db.prepare(`SELECT MIN(rowid) AS n FROM events WHERE json_extract(data,'$.kind')='profile_version' AND json_extract(data,'$.profile.owner')=?
			AND json_extract(data,'$.profile.applies')=? AND json_extract(data,'$.profile.version')>=?`).get(owner, applies, Math.max(1, version - TURNED_DOWN_VERSIONS + 1))?.n ?? 0);
		const ids = new Set<string>();
		for (const row of this.db.prepare("SELECT id,data FROM events WHERE rowid>=? AND json_extract(data,'$.actor')='manual'").all(start)) {
			let event: Partial<Event>;
			try { event = JSON.parse(String(row.data)) as Partial<Event>; } catch { continue; }
			if (!Array.isArray(event.after) || !Array.isArray(event.before)) continue;
			// Taken back since: the person's own undo says it was not a turn-down (T9 convention 6, #130 N1).
			if (this.undoneNow(String(row.id))) continue;
			event.after.forEach((now, i) => {
				const was = event.before![i];
				if (!was || !member(was) || was.profile!.basis !== "inferred" || was.profile!.applies !== applies || ownerOf(was.scope) !== owner) return;
				if (!now || !member(now)) ids.add(was.id);
			});
		}
		return ids.size;
	}
	/** What dreaming changed in the owner's profile in `places` since it was last said (T9 conventions 1–4),
	 * newest last, at most `NOTICE_LINES` per place with the rest counted; and marked said, in the same
	 * transaction, so two processes starting a session together say it once. Events the person wrote, ones
	 * that stand undone and ones that changed nothing are passed over. An unreadable record of what was said
	 * is set to now, saying nothing older (`reset`). `later`: a place with something to say is not marked;
	 * `profileNoticesTaken` does that with `top` once a host has it, so it may be given twice, never lost. */
	takeProfileNotices(owner: string, places: readonly string[], later = false): { clocks: NoticeClock[]; reset: boolean; top: number } {
		return this.transaction(() => {
			const row = this.db.prepare("SELECT value FROM metadata WHERE key='profile_notice'").get();
			let value: unknown;
			try { value = row ? JSON.parse(String(row.value)) : undefined; } catch { value = undefined; }
			const top = Number(this.db.prepare("SELECT COALESCE(MAX(rowid),0) AS n FROM events").get()?.n ?? 0);
			const parsed = row ? parseNoticeMarks(value) : { version: 1 as const, floor: 0, seen: {} };
			const reset = !parsed, marks: NoticeMarks = parsed ?? { version: 1, floor: top, seen: {} };
			const clocks: NoticeClock[] = [];
			for (const applies of places) {
				const from = marks.seen[owner]?.[applies] ?? marks.floor;
				// One line per change (T9 convention 5): a version's events, one per scope its records are filed
				// in, are one line, and so are the events of one change between versions (their `change` key).
				const units = new Map<string, { events: NoticeEvent[]; undone: boolean }>();
				if (from < top) for (const r of this.db.prepare(`SELECT id,scope,data FROM events WHERE rowid>? AND json_extract(data,'$.actor')<>'manual'
					AND json_extract(data,'$.kind') IN ('profile_version','profile_change') AND json_extract(data,'$.profile.owner')=? AND json_extract(data,'$.profile.applies')=? ORDER BY rowid`).all(from, owner, applies)) {
					const event = parseEvent(r.data, r.id, r.scope);
					if ((event.kind !== "profile_version" && event.kind !== "profile_change") || !validHeader(event.profile, event.kind)) continue;
					const key = event.kind === "profile_version" ? `v${event.profile.version}` : event.profile.change ? `c${event.profile.change}` : `e${r.id}`;
					const unit = units.get(key) ?? { events: [], undone: false };
					unit.events.push({ id: String(r.id), kind: event.kind, header: event.profile, after: event.after });
					// A change is undone as a whole (T6 convention 13): one event of it standing undone is all of it.
					unit.undone ||= this.undoneNow(String(r.id));
					units.set(key, unit);
				}
				// Merged first, then judged: a unit that says nothing or stands undone is passed over.
				const events = [...units.values()].filter((u) => !u.undone).map((u) => mergeNotice(u.events)).filter((e) => saysSomething(e.header));
				clocks.push({ applies, events: events.slice(-NOTICE_LINES), more: Math.max(0, events.length - NOTICE_LINES), turnedDown: events.length ? this.turnedDown(owner, applies) : 0,
					...(events.length > NOTICE_LINES ? { older: events.slice(0, -NOTICE_LINES) } : {}) });
				if (!later || !events.length) (marks.seen[owner] ??= {})[applies] = top;
			}
			this.writeNoticeMarks(marks);
			return { clocks, reset, top };
		});
	}
	private writeNoticeMarks(marks: NoticeMarks): void {
		this.db.prepare("INSERT INTO metadata VALUES ('profile_notice',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(marks));
	}
	/** A host took what `takeProfileNotices` read for it: said there up to `top`, and no further back than
	 * what another process marked meanwhile. */
	profileNoticesTaken(owner: string, places: readonly string[], top: number): void {
		this.transaction(() => {
			const row = this.db.prepare("SELECT value FROM metadata WHERE key='profile_notice'").get();
			let marks: NoticeMarks | undefined;
			try { marks = row && parseNoticeMarks(JSON.parse(String(row.value))); } catch { /* unreadable: the next read resets it */ }
			if (!marks) return;
			const seen = marks.seen[owner] ??= {};
			for (const applies of places) seen[applies] = Math.max(seen[applies] ?? 0, top);
			this.writeNoticeMarks(marks);
		});
	}
	/** Where the owner's profile stands in each of `places`, for /memory status (T9 convention 7). `waiting`: of the
	 * inferred ones, those not in the resident block until the person says them again. */
	profileSummary(owner: string, places: readonly string[]): { applies: string; version: number; stated: number; inferred: number; waiting: number; probing: number; turnedDown: number }[] {
		const records = this.readMemories(), byId = new Map(records.map((m) => [m.id, m]));
		const out = onProbe(this.profileState().state, (id) => byId.get(id));
		return places.map((applies) => {
			const here = records.filter((m) => member(m) && ownerOf(m.scope) === owner && m.profile!.applies === applies);
			return { applies, version: this.clockOf(owner, applies)?.version ?? 0, stated: here.filter((m) => m.profile!.basis === "explicit").length,
				inferred: here.filter((m) => m.profile!.basis === "inferred").length, waiting: here.filter(awaiting).length, probing: here.filter((m) => out.has(m.id)).length, turnedDown: this.turnedDown(owner, applies) };
		});
	}
	/** The members of the profile as a person reads them, what they said outright first, then the habits
	 * counted in most sessions: with `scope`, those a session there has (its owner's that apply everywhere
	 * or in that very project); without, every owner's. `probing`: out of the resident block for a while
	 * (T8). `/memory profile` and the admin's `profile()` both read this one list. Not one they took back there (`takenBack`). */
	profileMembers(scope?: string): { memory: DurableMemory; probing: boolean }[] {
		const records = this.readMemories(), byId = new Map(records.map((m) => [m.id, m]));
		const out = onProbe(this.profileState().state, (id) => byId.get(id));
		const notOwn = scope === undefined ? new Set<string>() : this.notOwnSessions(), disowned = scope === undefined ? new Map<string, string>() : this.disownedSessions();
		return records.filter((m) => member(m) && (scope === undefined || (appliesHere(m, scope) && !takenBack(m, (id) => byId.get(id), notOwn, disowned, scope, records, (id) => this.putRight(id)))))
			.sort((a, b) => (a.profile!.basis === b.profile!.basis ? 0 : a.profile!.basis === "explicit" ? -1 : 1) || (b.habit?.sessions ?? 0) - (a.habit?.sessions ?? 0) || (a.id < b.id ? -1 : 1))
			.map((memory) => ({ memory, probing: out.has(memory.id) }));
	}
	/** The one way the person's profile changes (profile.ts): a plan's records, one event per scope,
	 * each carrying the plan's kind and what it did, and on a version its clock moved on, all in one
	 * transaction. Nothing is written, and undefined returned, when a record it names changed since the
	 * plan was made; a plan that breaks the register's rules throws. A version with no member change
	 * moves its clock and writes no event. `tookOut`: told the members the write took out on probe, before
	 * it commits (so the caller keeps them only once this returns events). */
	applyProfileChange(plan: ProfilePlan, reason: string, tookOut?: (members: ProbeOut[]) => void): string[] | undefined {
		return this.transaction(() => {
			checkProfilePlan(plan, (id) => this.get(id));
			const nominated = this.dreamContext().pendingTargets;
			const stands = (id: string, revision: number) => { const m = this.get(id); return !!m && m.revision === revision && active(m); };
			for (const group of plan.groups) {
				if ([...group.expected].some(([id, revision]) => !stands(id, revision))) return undefined;
				for (const m of group.changes) {
					const current = this.get(m.id);
					if (group.expected.has(m.id) ? nominated.has(m.id) : current && (active(current) || current.revision !== m.revision - 1)) return undefined;
				}
			}
			// One write in several scopes is one change (T4 convention 18): its events share a key.
			const change = plan.groups.length > 1 ? randomUUID().replaceAll("-", "").slice(0, 12) : undefined;
			const events = plan.groups.map((group) => this.record("model", reason, group.changes, group.scope,
				{ kind: plan.kind, profile: { ...groupHeader(plan, group), ...(change ? { change } : {}) } }));
			if (plan.clock) {
				const { state } = this.profileState();
				// The probe as stored now, not as the plan read it: a probe may have ended since (T8 convention 1).
				const before = state.clocks[plan.header.owner]?.[plan.header.applies];
				const clock: Clock = { version: plan.clock.version, through: plan.clock.through, ...probeAfter(plan, before) };
				tookOut?.(wentOut(plan, before, clock));
				this.writeProfileState({ version: 1, clocks: { ...state.clocks, [plan.header.owner]: { ...state.clocks[plan.header.owner], [plan.header.applies]: clock } } });
			}
			return events;
		});
	}
	private writeProfileState(state: ProfileState): void {
		this.db.prepare("INSERT INTO metadata VALUES ('profile_state',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(state));
	}
	/** The members out on probe (T8) that have been said again since they went out, in the person's own
	 * sessions, each counted on its first day as habits are (`countPattern`): over the records the habit
	 * cites and those its pattern cites now, so what dreaming grouped since counts before the next
	 * version. They are back in the block from the next session; nothing else changes, no event is
	 * written (conventions 3, 4). Returns them. */
	endProbe(): string[] {
		return this.transaction(() => {
			const { state, lost } = this.profileState();
			if (lost || !Object.values(state.clocks).some((clocks) => Object.values(clocks).some((c) => Object.keys(probeOf(c).probing).length))) return [];
			const byId = new Map(this.readMemories().map((m) => [m.id, m]));
			const out = onProbe(state, (id) => byId.get(id));
			if (!out.size) return [];
			const notOwn = this.notOwnSessions(), book = dayBook(this.sourceDays(), notOwn);
			const patterns = new Map((parseHabitState(this.habitState())?.patterns ?? []).map((p) => [`${p.owner}\0${p.key}`, p]));
			// Counted as dreaming counts it (F17): a session whose block showed it needs the person's own words.
			const shown = this.residentShown();
			const back = [...out].filter(([id, { owner, since }]) => {
				const habit = byId.get(id)!.habit;
				const pattern = habit?.key ? patterns.get(`${owner}\0${habit.key}`) : undefined;
				const cites = [...habit?.cites ?? [], ...pattern?.cites ?? []];
				const rule = shown.size ? { shown, key: habit?.key ?? "", owner } : undefined;
				return [...sessionDays(cites, owner, byId, notOwn, book, rule, pattern).values()].some((day) => day > since);
			});
			if (!back.length) return [];
			const clocks = structuredClone(state.clocks);
			for (const [id, { owner, applies }] of back) {
				const clock = clocks[owner]?.[applies];
				if (!clock?.probing) continue;
				delete clock.probing[id];
				if (!Object.keys(clock.probing).length) delete clock.probing;
			}
			this.writeProfileState({ version: 1, clocks });
			return back.map(([id]) => id);
		});
	}
	/** Whether a text is blocked where a record of `scope` would be written. */
	textBlocked(scope: string, content: string): boolean { return this.isBlocked(scope, fingerprint(content)); }
	/** It stands as cut off until it ends (`finishDreamRun`): when its process is killed nothing else says that it ran. */
	startDreamRun(id: string, data: object, now = Date.now()): void {
		this.transaction(() => {
			this.db.prepare("INSERT INTO dream_runs(id,started_at,data) VALUES (?,?,?)").run(id, now, JSON.stringify(data));
			const was = this.dreamState();
			this.setDreamState({ ...was, lastRunAt: new Date(now).toISOString(), cut: (was.cut ?? 0) + 1 });
		});
	}
	private setDreamState(state: DreamState): void {
		this.db.prepare("INSERT INTO metadata VALUES ('dream',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(state));
	}
	/** The newest event at selection time: the next run's "new material" counts from here. */
	historyWatermark(): number { return Number(this.db.prepare("SELECT COALESCE(MAX(rowid),0) AS n FROM events").get()!.n); }
	/** The records the person changed after `watermark` (a `historyWatermark()`): forgot, corrected,
	 * undid a version or change of, by their own command. The resident block (resident.ts) takes a line
	 * out for these only; dreaming's and learning's changes wait for the next session. */
	changedByPersonSince(watermark: number): Set<string> {
		const found = new Set<string>();
		for (const row of this.db.prepare("SELECT data FROM events WHERE rowid>? AND json_extract(data,'$.actor')='manual'").all(watermark))
			for (const m of (JSON.parse(String(row.data)) as Event).after ?? []) if (m?.id) found.add(m.id);
		return found;
	}
	/** Closes a run's row. False, and nothing written, when the row is gone: the memory was erased while it ran.
	 * Where the next run goes on from is not for a run that another process took the lease from. */
	finishDreamRun(id: string, data: object, startedAt: string, watermark: number, waiting: number, now = Date.now(), how: { cut?: boolean; down?: boolean; answered?: boolean } = {}): boolean {
		return this.transaction(() => {
			if (!this.db.prepare("UPDATE dream_runs SET finished_at=?,data=? WHERE id=?").run(now, JSON.stringify(data), id).changes) return false;
			if (this.leaseHolder()?.owner !== id) return true;
			const was = this.dreamState(); // `cut` counts this run already (`startDreamRun`)
			this.setDreamState({ lastRunAt: startedAt, watermark, waiting, ...(how.cut ? { cut: how.answered ? 1 : was.cut ?? 1 } : {}), ...(how.down ? { down: (was.down ?? 0) + 1 } : {}) });
			return true;
		});
	}
	dreamRuns(limit = 1): { id: string; startedAt: number; finishedAt: number; data: Record<string, unknown> }[] {
		return this.db.prepare("SELECT id,started_at,finished_at,data FROM dream_runs ORDER BY started_at DESC, rowid DESC LIMIT ?").all(limit)
			.map((r) => ({ id: String(r.id), startedAt: Number(r.started_at), finishedAt: Number(r.finished_at), data: JSON.parse(String(r.data)) }));
	}
	/** Every run, newest first, read one at a time: for a question the newest few mostly answer. */
	*dreamRunsBack(): Generator<{ id: string; data: Record<string, unknown> }> {
		for (const r of this.db.prepare("SELECT id,data FROM dream_runs ORDER BY started_at DESC, rowid DESC").iterate())
			yield { id: String(r.id), data: JSON.parse(String(r.data)) };
	}
	/** The person, or a host, was told that habits get no answer (`habitsUnanswered`, dream.ts): kept with the run,
	 * so it is said once until an answer comes. */
	unansweredTold(id: string): void { this.db.prepare("UPDATE dream_runs SET data=json_set(data,'$.unansweredTold',json('true')) WHERE id=?").run(id); }
	/** The finished automatic runs whose result the host has not taken (`untold`, dream.ts), oldest first, at
	 * most the newest `limit`, each with the records it changed. One the person has undone since has nothing
	 * to tell and is let go. */
	untoldDreamRuns(limit = UNTOLD_RUNS): { data: Record<string, unknown>; records: string[] }[] {
		return this.transaction(() => {
			const runs = this.db.prepare("SELECT id,data FROM dream_runs WHERE json_extract(data,'$.untold')=1 ORDER BY started_at DESC, rowid DESC LIMIT ?").all(limit).reverse();
			const changed = this.dreamRunChanges(runs.map((r) => String(r.id))), undone = runs.length ? this.undoneIn() : () => false;
			return runs.flatMap((r) => {
				const run = changed.get(String(r.id));
				if (run?.events.some((id) => !undone(id))) return [{ data: JSON.parse(String(r.data)), records: run.records }];
				this.dreamRunTold(String(r.id));
				return [];
			});
		});
	}
	/** A host took the run's result. */
	dreamRunTold(id: string): void { this.db.prepare("UPDATE dream_runs SET data=json_remove(data,'$.untold') WHERE id=?").run(id); }
	/** Every record a run changed. */
	dreamRunRecords(id: string): string[] { return this.dreamRunChanges([id]).get(id)?.records ?? []; }
	/** The events of runs and the records they changed, by run. The log is read once for all of them: a host
	 * that has missed many runs waits for this at a session's first prompt. */
	private dreamRunChanges(ids: readonly string[]): Map<string, { events: string[]; records: string[] }> {
		const runs = new Map<string, { events: string[]; records: string[] }>();
		if (!ids.length) return runs;
		for (const row of this.db.prepare("SELECT id,data,substr(json_extract(data,'$.reason'),7,8) AS run FROM events WHERE json_extract(data,'$.reason') LIKE 'Dream ________ %' AND run IN (SELECT value FROM json_each(?)) ORDER BY rowid").all(JSON.stringify(ids))) {
			const run = runs.get(String(row.run)) ?? { events: [], records: [] };
			runs.set(String(row.run), run);
			run.events.push(String(row.id));
			for (const m of (JSON.parse(String(row.data)) as Event).after) if (m && !run.records.includes(m.id)) run.records.push(m.id);
		}
		return runs;
	}
	/** Undo one run, newest change first. A group whose records changed since is reported, not forced;
	 * a change to the profile is undone record by record, and `skipped` counts the records it left. */
	undoDreamRun(runId?: string): { runId: string; undone: number; refused: number; skipped: number } {
		// Without an id: the latest run that changed something - a later empty run is not what one means.
		const id = runId ?? this.dreamRuns(50).find((run) => Number(run.data.events) > 0)?.id;
		if (!id || !/^[a-f0-9]{8}$/u.test(id) || !this.db.prepare("SELECT 1 FROM dream_runs WHERE id=?").get(id)) throw new CommandError("Unknown dream run");
		let undone = 0, refused = 0, skipped = 0;
		const covered = new Set<string>();
		for (const row of this.db.prepare("SELECT id FROM events WHERE json_extract(data,'$.reason') LIKE ? ORDER BY rowid DESC").all(`Dream ${id} %`)) {
			// A sibling of a change already undone with another of its events (a replacement across scopes).
			if (covered.has(String(row.id))) continue;
			try {
				const result = this.undoChanges(String(row.id));
				for (const e of result.covered) covered.add(e);
				if (result.event) undone++; else refused++;
				skipped += result.skipped.length;
			} catch (error) { if (error instanceof CommandError) refused++; else throw error; }
		}
		return { runId: id, undone, refused, skipped };
	}
	routeAvailable(model: string, provider: string, now = Date.now()): boolean { return this.routeUntil(model, provider, now) <= now; }
	/** When this route may be asked again: now, unless it rests. */
	routeUntil(model: string, provider: string, now = Date.now()): number {
		return routeUntil(this.db, modelLabel(model), modelLabel(provider), now);
	}
	routingInfo(id: string): { models: string[]; calls: number; outputFailures: number; error: string; model?: string; restedAt?: number; /** Its first go is used up (`pausedSQL`). */ resting?: boolean } {
		const row = this.db.prepare(`SELECT call_models,calls,failures,failed_at,output_failures,last_error,diagnostic,${pausedSQL(this.policy)} AS paused FROM sources WHERE id=?`).get(id);
		const last = this.db.prepare('SELECT model FROM model_calls WHERE source_id=? ORDER BY attempt DESC LIMIT 1').get(id);
		return row ? { models: parseModels(row.call_models), calls: Number(row.calls), outputFailures: Number(row.output_failures), error: String(row.last_error), resting: !!row.paused,
			restedAt: restUntil(String(row.last_error) as FailureCode, Number(row.failures), Number(row.output_failures), Number(row.failed_at)), model: last ? String(last.model) : parseDiagnostic(row.diagnostic).model }
			: { models: [], calls: 0, outputFailures: 0, error: '' };
	}
	/** Puts a source off: no model may be asked about it before then. */
	rest(id: string, until: number): void { this.transaction(() => { this.db.prepare("UPDATE sources SET retry_at=MAX(retry_at,?) WHERE id=? AND state IN ('pending','failed')").run(until, id); }); }
	/** The model the person has selected. Once it is another, what the last one could not learn from does not wait for the end of a long
	 * rest: the new one tries it, each source once a day at the most, however often they go back and forth. */
	selected(model: string): void {
		if (this.model === model || !this.pausedJobs()) return;
		this.transaction(() => {
			const was = this.db.prepare("SELECT value FROM metadata WHERE key='learning_model'").get()?.value;
			if (was !== model) this.db.prepare("INSERT INTO metadata VALUES ('learning_model',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(model);
			if (was !== undefined && was !== model) this.db.prepare(`UPDATE sources SET retry_at=MIN(retry_at,MAX(?,failed_at+86400000)) WHERE state='failed' AND ${pausedSQL(this.policy)}`).run(Date.now());
		});
		this.model = model;
	}
	private model?: string;
	checked(id: string): void { this.transaction(() => { this.db.prepare('UPDATE sources SET last_checked=? WHERE id=?').run(Date.now(), id); }); }
	routingStatus(now = Date.now()): string {
		const totals = this.db.prepare('SELECT COUNT(*) AS n,SUM(COALESCE(charged_usd,reserved_usd,0)) AS usd,SUM(charged_usd IS NULL AND reserved_usd IS NULL) AS unknown FROM model_calls WHERE at>?').get(now - 86_400_000)!;
		const calls = this.db.prepare('SELECT COUNT(*) AS n FROM model_calls WHERE at>?').get(now - 3_600_000)!;
		const routes = this.db.prepare('SELECT id,until,code FROM route_health WHERE until>? ORDER BY until LIMIT 10').all(now);
		const recent = this.db.prepare('SELECT model,outcome,code FROM model_calls ORDER BY at DESC,rowid DESC LIMIT 5').all();
		const local = this.policy.localityError ? `${join(this.stateDir, 'locality.json')} is invalid (fix or remove it), so local models use the defaults`
			: `local-model call deadline=${this.policy.localTimeoutMs}ms; locality overrides=${Object.keys(this.policy.locality).length}`;
		return [`Routing: default follows Pi; cross-provider fallback=${this.policy.crossProviderFallback}; models/source<=${this.policy.sourceModels} and always the selected one; calls/source<=${this.policy.sourceCalls}; time/source<=${this.policy.sourceTimeMs}ms; ${local}`,
			`Shared calls/hour=${calls.n}/${this.policy.callsPerHour}; last24h=${totals.n}; catalog-estimated/reported USD=${Number(totals.usd ?? 0).toFixed(4)}; unknown-cost calls=${totals.unknown ?? 0}; estimated daily ceiling=${this.policy.dailyEstimatedUsd ?? 'disabled'}`,
			...routes.map(r => `${modelLabel(String(r.id))}: ${r.code}; availableAfter=${new Date(Number(r.until)).toISOString()}`),
			this.learnedStatus(now),
			this.loopHealth(now),
			...recent.map(r => `Attempt ${modelLabel(String(r.model))}: ${r.outcome}${r.code ? `/${r.code}` : ''}`)].join('\n');
	}
	/** Bounded diagnostics: only fixed codes/times/counts, never provider bodies or source text. */
	recoveryStatus(): string {
		const count = Number(this.db.prepare(`SELECT COUNT(*) AS n FROM sources WHERE state='failed' OR (state='pending' AND ${pausedSQL(this.policy)})`).get()!.n);
		const rows = this.db.prepare(`SELECT id,attempt,failures,output_failures,calls,call_ms,retry_at,failed_at,last_error,diagnostic,${pausedSQL(this.policy)} AS paused FROM sources WHERE state='failed' OR (state='pending' AND ${pausedSQL(this.policy)}) ORDER BY failed_at DESC,rowid DESC LIMIT 5`).all();
		const paused = this.pausedJobs();
		const details = rows.map((r) => {
			const code = FAILURE_CODES.includes(r.last_error as FailureCode) ? r.last_error : "unknown";
			const failedAt = r.failed_at ? new Date(Number(r.failed_at)).toISOString() : "unknown (legacy)";
			const next = `${r.paused ? "resting; " : ""}nextRetry=${Number(r.retry_at) > Date.now() ? new Date(Number(r.retry_at)).toISOString() : "due now"}`;
			return `${clipBytes(redact(String(r.id)), 160)}: ${code}; attempts=${r.attempt}; failures=${r.failures}/${MAX_FAILURES}; outputFailures=${r.output_failures}/${MAX_OUTPUT_FAILURES}; calls=${r.calls}/${this.policy.sourceCalls}; requestMs=${r.call_ms}/${this.policy.sourceTimeMs}; failedAt=${failedAt}; ${next}\n  diagnostics=${JSON.stringify(parseDiagnostic(r.diagnostic))}`;
		});
		const deferred = this.db.prepare("SELECT COUNT(*) AS n,MIN(retry_at) AS next FROM sources WHERE state='pending' AND retry_at>?").get(Date.now())!;
		return [`Automatic recovery: retrying=${count - paused}, paused=${paused} (after ${MAX_FAILURES} failures, ${MAX_OUTPUT_FAILURES} unusable replies or a refusal: one call after each rest, longer every time)`,
			...(Number(deferred.n) ? [`Source-backoff waiting=${deferred.n}; nextEligible=${new Date(Number(deferred.next)).toISOString()}`] : []), ...details,
			...(count > 5 ? [`${count - 5} more failed sources.`] : [])].join("\n");
	}
	/** Explicit exact-ID user feedback only. No inferred usage or self-reinforcement.
	 * Receipts survive undo/restart so replay cannot reapply an old verdict. */
	feedback(id: string, verdict: FeedbackVerdict, sourceId = `manual:${randomUUID()}`, at = new Date().toISOString()): string | undefined {
		if (!FEEDBACK_VERDICTS.has(verdict)) throw new CommandError("Usage: /memory feedback <id> useful|unhelpful|accurate|incorrect");
		const signal = { verdict, sourceId, at };
		const key = verdict === "useful" || verdict === "unhelpful" ? "utility" : "accuracy";
		if (!validFeedback({ [key]: signal })) throw new Error("Invalid feedback source");
		return this.transaction(() => {
			const old = this.get(id);
			if (!old) throw new CommandError("Unknown memory id");
			if (this.db.prepare("SELECT 1 FROM feedback_receipts WHERE source_id=? AND memory_id=?").get(sourceId, id)) return undefined;
			if (!active(old)) throw new CommandError("Resolve/correct the memory first");
			const last = this.db.prepare(`SELECT MAX(at) AS at FROM feedback_receipts WHERE memory_id=? AND verdict IN (${key === "utility" ? "'useful','unhelpful'" : "'accurate','incorrect'"})`).get(id);
			this.db.prepare("INSERT INTO feedback_receipts VALUES (?,?,?,?)").run(sourceId, id, verdict, Date.parse(at));
			const previous = old.feedback?.[key];
			if (Date.parse(at) < Date.parse(old.updatedAt) || (last?.at != null && Number(last.at) > Date.parse(at))
				|| (previous && (Date.parse(previous.at) > Date.parse(at) || previous.verdict === verdict))) return undefined;
			const home = verdict === "incorrect" ? this.homeOf(old) : old.scope, next: DurableMemory = { ...old, scope: home, feedback: { ...old.feedback, [key]: signal }, revision: old.revision + 1 };
			const changes = new Map([[home, [next]]]);
			if (verdict === "incorrect") {
				// Marked wrong, not set against another record: any earlier partner list no longer applies.
				this.block(next); next.status = "conflicted"; delete next.conflictsWith;
				const along = this.readMemories(home).filter((m) => m.id !== id && active(m) && this.goesWith(m, old) && !this.goesOn(m, home));
				for (const duplicate of new Map([...along, ...this.under(old)].map((m) => [m.id, m])).values()) {
					this.block(duplicate);
					const { conflictsWith: _stale, ...rest } = duplicate;
					changes.set(duplicate.scope, [...changes.get(duplicate.scope) ?? [], { ...rest, status: "conflicted", feedback: { ...duplicate.feedback, accuracy: signal }, revision: duplicate.revision + 1 }]);
				}
			}
			const together = changes.size > 1 ? { together: randomUUID() } : undefined;
			return [...changes].map(([scope, list]) => this.record("manual", `Feedback ${verdict}: ${sourceId}`, list, scope, together))[0];
		});
	}
	/** What may still say it after these acts, each a forget or a correction: the records in use of the same origin, or of the
	 * projects a line of the profile holds in (refused.ts), closest first. Habits are left out: they follow what they rest on at the next dream. */
	stillSaid(...eventIds: string[]): DurableMemory[] {
		const acts = this.actsOf(eventIds), was = acts.flatMap(tookAway);
		const own = new Set(was.map((m) => m.id)), under = this.wentInto(), places = new Set(was.flatMap((m) => [this.homeOf(m), ...(member(m) ? m.habit!.cites.flatMap((id) => this.get(id)?.scope ?? []) : [])]));
		was.push(...was.flatMap((m) => under(m.id).filter((u) => u.same).map((u) => u.m)));
		const now = acts.find((e) => e.reason === "correct")?.after.find((m) => m.status === "confirmed" && m.evidence?.basis === "manual_correction");
		// What a line they had laid down rests on says it in whatever words.
		const rests = was.flatMap((m) => member(m) && m.profile!.basis === "explicit" ? m.habit!.cites.flatMap((id) => this.get(id) ?? []).filter((r) => active(r) && !own.has(r.id) && !saysElseThan(r, m)) : []);
		return [...new Map([...rests, ...stillSaid(was, [...places].flatMap((scope) => this.readMemories(scope)).filter((m) => active(m) && !m.habit && !own.has(m.id)), now)].map((m) => [m.id, m])).values()];
	}
	/** What went with a line of the profile in these acts, as it was: the person is told of each. */
	wentAlong(...eventIds: string[]): DurableMemory[] {
		return this.actsOf(eventIds).flatMap(tookAway).filter((m, _i, all) => !m.habit && all.some((line) => member(line) && (line.habit!.cites.includes(m.id) || fingerprint(line.content) === fingerprint(m.content))));
	}
	private actsOf(eventIds: readonly string[]): Event[] {
		return [...new Set(eventIds.flatMap((id) => this.together(id)))].flatMap((id) => { const row = this.db.prepare("SELECT scope,data FROM events WHERE id=?").get(id); return row ? [parseEvent(row.data, id, row.scope)] : []; });
	}
	/** An event and those of the same act in other projects, that one first. */
	private together(id: string): string[] {
		const key = this.db.prepare("SELECT json_extract(data,'$.together') AS key FROM events WHERE id=?").get(id)?.key;
		return [id, ...(key ? this.db.prepare("SELECT id FROM events WHERE json_extract(data,'$.together')=? AND id<>? ORDER BY rowid").all(String(key), id).map((row) => String(row.id)) : [])];
	}
	/** Whether a record goes with one the person turns down: whoever said it, it has the same words again, or no other words than these
	 * (K68). What says it in others is shown to the person (`stillSaid`) and left alone: one in three that look like it is another matter,
	 * and no model may be asked, as it would have to be sent what was just forgotten. */
	private goesWith(m: DurableMemory, old: DurableMemory): boolean {
		return fingerprint(m.content) === fingerprint(old.content) || (active(m) && !m.habit && !old.habit && m.layer !== "pinned" && !m.notMine && sameWords(m, old));
	}
	/** Whether a line of the profile filed in this project goes on though what was said of it here is turned down: it also rests on
	 * what was said in another, which is not about this one (K86). It does not hold here any more (`takenBack`). */
	private goesOn(m: DurableMemory, scope: string): boolean {
		return !!m.habit && member(m) && m.habit.cites.some((id) => { const r = endOf(id, (rid) => this.get(rid)); return !!r && r.scope !== scope && active(r) && !saysElseThan(r, m); });
	}
	/** Where what the person does to a record counts: of a line of the profile, where it holds. It may be filed in another project, one
	 * that said it too and does not any more (K94). */
	private homeOf(m: DurableMemory): string {
		if (!member(m)) return m.scope;
		if (m.profile!.applies !== "global") return m.profile!.applies;
		const notOwn = this.notOwnSessions(), disowned = this.disownedSessions(), all = this.readMemories(), places = [m.scope, ...m.habit!.cites.flatMap((id) => this.get(id)?.scope ?? [])];
		return places.find((scope) => !takenBack(m, (id) => this.get(id), notOwn, disowned, scope, all)) ?? m.scope;
	}
	/** What goes with a line of the profile beside the same words in its own project, as what the person does to the line they do wherever it
	 * holds (K91): the same words in every project it holds in; and of a line they laid down, their own words that it rests on, however they put it,
	 * as the check has said twice that they say the same. Not what says only a part of it, and something else. `within`: in that project alone. */
	private under(line: DurableMemory, within?: string): DurableMemory[] {
		if (!member(line)) return [];
		const { applies, basis, except } = line.profile!, pattern = parseHabitState(this.habitState())?.patterns.find((p) => habitId(p.owner, p.key) === line.id), part = new Set(pattern?.check?.part);
		// The line is written anew with a version only: what the check has found to say it since is in its pattern (K103).
		const cites = new Set([...line.habit!.cites, ...(pattern?.cites ?? []).filter((id) => pattern!.check?.heard?.includes(id))]);
		// One of those put right to something else and back again, or said again in other words since, is the same by its words (K118).
		const now = new Set([...cites].map((id) => endOf(id, (one) => this.get(one))?.id));
		const says = (m: DurableMemory) => basis === "explicit" && ownWords(m) && !m.notMine && m.layer !== "pinned" && ((cites.has(m.id) && !saysElseThan(m, line)) || (now.has(m.id) && saysAllOf(m, line.content)))
			&& ![m.evidence!.sourceId, sessionOfSource(m.evidence!.sourceId), ...seenOf(m).map(([session]) => session)].some((session) => session && part.has(session));
		return this.readMemories(within).filter((m) => m.id !== line.id && active(m) && !m.habit && ownerOf(m.scope) === ownerOf(line.scope) && (applies === "global" ? !except?.includes(m.scope) : m.scope === applies)
			&& (fingerprint(m.content) === fingerprint(line.content) || says(m)));
	}
	act(id: string, type: MemoryAction, value?: string, within?: string): string {
		return this.transaction(() => this.actedOn(id, type, value, within));
	}
	/** One act of the person's, in one event; on a line of the profile, in one for each project it holds in. Returns the one of the record itself. */
	private actedOn(id: string, type: MemoryAction, value?: string, within?: string): string {
		const old = this.get(id), along = new Map<string, DurableMemory[]>(), home = old && (type === "forget" || type === "correct") && within === undefined ? this.homeOf(old) : old?.scope ?? "";
		if (old && (type === "forget" || type === "correct")) for (const m of this.under(old, within)) along.set(m.scope, [...along.get(m.scope) ?? [], m]);
		const here = along.get(home) ?? [], elsewhere = [...along].filter(([scope]) => scope !== home);
		const as = { at: new Date().toISOString(), sourceId: `manual:${randomUUID()}`, ...(elsewhere.length ? { together: randomUUID() } : {}) };
		const event = this.acted(id, type, value, { ...as, along: here, home });
		// Put right, one in each project says the new words, the one said last; the others there go.
		for (const [, all] of elsewhere) { const [first, ...rest] = all.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || a.id.localeCompare(b.id)); this.acted(first!.id, type, value, { ...as, along: rest }); }
		return event;
	}
	/** Forgets several records, all of them or none: an unknown id refuses the lot. One event each, so that each can be
	 * taken back alone; one that went with the one before, being the same words, has none of its own. */
	forgetEach(ids: readonly string[]): { events: string[]; forgotten: number; already: string[] } {
		return this.transaction(() => {
			const all = [...new Set(ids)], unknown = all.filter((id) => !this.get(id));
			if (unknown.length) throw new CommandError(`Nothing changed. Unknown memory id: ${unknown.join(", ")}`);
			const gone = (id: string) => this.get(id)!.status === "forgotten", already = all.filter(gone), left = all.filter((id) => !already.includes(id));
			return { events: left.flatMap((id) => gone(id) ? [] : [this.actedOn(id, "forget")]), forgotten: left.length, already };
		});
	}
	private acted(id: string, type: MemoryAction, value: string | undefined, { at, sourceId, along, together, home }: { at: string; sourceId: string; along: readonly DurableMemory[]; together?: string; home?: string }): string {
		const filed = this.get(id);
		if (!filed) throw new CommandError("Unknown memory id");
		const old = { ...filed, scope: home ?? filed.scope };
		let next = { ...old, updatedAt: ["pin", "unpin", "adopt", "conflict", "resolve"].includes(type) ? old.updatedAt : at, revision: old.revision + 1 };
		const changes: DurableMemory[] = [];
		if (type === "forget" || type === "correct") {
			this.block(old);
			next.suppressedHashes = [...new Set([...(old.suppressedHashes ?? []), fingerprint(old.content)])];
			for (const duplicate of this.readMemories(old.scope)) {
				if (duplicate.id !== id && duplicate.scope === old.scope && ((this.goesWith(duplicate, old) && !this.goesOn(duplicate, old.scope)) || along.some((m) => m.id === duplicate.id))) {
					if (fingerprint(duplicate.content) !== fingerprint(old.content)) this.block(duplicate);
					const { conflictsWith: _twin, ...rest } = duplicate;
					changes.push({ ...rest, status: "forgotten", updatedAt: at, revision: duplicate.revision + 1 });
				}
			}
		}
		switch (type) {
			case "correct": {
				const content = redact(value ?? "").trim();
				if (content.length < MIN_CLAIM_CHARS || content.length > MAX_CLAIM_CHARS || content.includes("[REDACTED")) throw new CommandError(`Correction must be ${MIN_CLAIM_CHARS}–${MAX_CLAIM_CHARS} characters without credentials`);
				// A habit the person corrects is their own statement now: it leaves the register with this
				// event and is no longer dreaming's (profile.ts reads it as the person turning the habit down).
				const { habit: _habit, profile: _profile, ...own } = next;
				next = { ...own, content, status: "confirmed", searchTerms: undefined, feedback: undefined, conflictsWith: undefined,
					evidence: { basis: "manual_correction", method: "manual", sourceId, at } }; break;
			}
			case "forget": next.status = "forgotten"; delete next.conflictsWith; break;
			case "pin": if (!active(old)) throw new CommandError("Resolve/correct the memory first"); next.layer = "pinned"; break;
			case "unpin": next.layer = "durable"; break;
			case "resolve":
				if (old.status !== "conflicted") throw new CommandError("Memory is not conflicted");
				next.status = "confirmed"; next.updatedAt = old.updatedAt; delete next.conflictsWith;
				next.feedback = { ...old.feedback, accuracy: { verdict: "accurate", at, sourceId } }; break;
			case "conflict": {
				const other = this.get(value ?? "");
				if (!other || other.id === id || other.scope !== old.scope || !active(other) || !active(old)) throw new CommandError("Conflict needs two active memories in the same scope");
				// A text another active record still holds is not rejected (as an undo leaves it).
				const heldBy = (m: DurableMemory) => this.readMemories(old.scope).some((x) => x.id !== id && x.id !== other.id && active(x) && fingerprint(x.content) === fingerprint(m.content));
				if (!heldBy(old)) this.block(old);
				if (!heldBy(other)) this.block(other);
				// Both are active, so each starts a new list: one a record kept from an earlier conflict
				// (an older release, or a path that left it) must not put a third record at stake.
				next.status = "conflicted"; next.conflictsWith = conflictPartnersAdd(old, other.id);
				changes.push({ ...other, status: "conflicted", conflictsWith: conflictPartnersAdd(other, id), revision: other.revision + 1 }); break;
			}
			case "adopt":
				if (old.scope !== "legacy" || !value) throw new CommandError("Only unscoped legacy memories can be adopted");
				// A working directory is resolved; a host's opaque scope (an account id) is kept as given.
				next.scope = isPathScope(value) ? resolve(value) : value; break;
			default: throw new Error("Unknown memory action");
		}
		// Resolved, corrected or forgotten: it no longer stands in a conflict, so the records that named
		// it drop it from their lists (they stay conflicted; each still waits for its own answer). The
		// same-text twins a forget or correction took with it drop out the same way.
		// Resolved: another conflicted record with the same words is the same answer held twice, and is
		// forgotten, as a settle does, so one text is never both confirmed and wrong.
		if (type === "resolve")
			for (const m of this.readMemories(old.scope)) if (m.id !== id && m.status === "conflicted" && fingerprint(m.content) === fingerprint(old.content)) {
				const { conflictsWith: _twin, ...rest } = m;
				changes.push({ ...rest, status: "forgotten", updatedAt: at, revision: m.revision + 1 });
			}
		const gone = new Set([id, ...changes.filter((c) => c.status === "forgotten").map((c) => c.id)]);
		if (type === "resolve" || type === "correct" || type === "forget")
			for (const m of this.readMemories(old.scope)) if (!gone.has(m.id) && m.status !== "forgotten" && m.conflictsWith?.some((other) => gone.has(other)) && !changes.some((c) => c.id === m.id)) {
				const { conflictsWith, ...rest } = m;
				const left = conflictsWith!.filter((other) => !gone.has(other));
				changes.push({ ...rest, ...(left.length ? { conflictsWith: left } : {}), revision: m.revision + 1 });
			}
		const written = type === "resolve" ? this.liftConfirmed(next.scope, fingerprint(next.content), [...changes, next]) : [...changes, next];
		return this.record("manual", type, written, next.scope, together ? { together } : undefined);
	}
	/** A record this write replaces (forgotten with `supersededBy`, as learning, dreaming and versions do)
	 * may be the partner a held-back record waits on. Its successor carries the claim on, so the lists
	 * that named it name the successor instead, in the same event (an undo puts them back): otherwise the
	 * held-back record would lose its partner, and settling it would leave both answers active. */
	private followReplacements(after: DurableMemory[]): DurableMemory[] {
		const moved = new Map<string, string>();
		for (const m of after) if (m.status === "forgotten" && m.supersededBy && this.get(m.id)?.supersededBy !== m.supersededBy) moved.set(m.id, m.supersededBy);
		if (!moved.size) return after;
		const out = new Map(after.map((m) => [m.id, m]));
		const scopes = new Set(after.filter((m) => moved.has(m.id)).map((m) => m.scope));
		const candidates = new Map<string, DurableMemory>();
		for (const scope of scopes) for (const m of this.readMemories(scope)) candidates.set(m.id, m);
		for (const m of after) candidates.set(m.id, m);
		for (const m of candidates.values()) {
			const now = out.get(m.id) ?? m;
			if (now.status !== "conflicted" || !now.conflictsWith?.some((id) => moved.has(id))) continue;
			const list = [...new Set(now.conflictsWith.map((id) => moved.get(id) ?? id))].filter((id) => id !== now.id);
			const { conflictsWith: _old, ...rest } = now;
			out.set(m.id, { ...rest, ...(list.length ? { conflictsWith: list } : {}), revision: out.has(m.id) ? now.revision : now.revision + 1 });
		}
		return [...out.values()];
	}
	/** The user has confirmed `hash` in `scope`: records holding those words stop rejecting them (taken
	 * out of their `suppressedHashes`), and the block a hand-marked conflict, feedback or learning put
	 * on them is lifted, unless a record with other words still suppresses them (an undo or a
	 * correction that rejected this text elsewhere). Returns `changes` with those records added. */
	private liftConfirmed(scope: string, hash: string, changes: DurableMemory[], ruledOut: ReadonlySet<string> = new Set()): DurableMemory[] {
		const out = new Map(changes.map((c) => [c.id, c]));
		const strip = (m: DurableMemory): DurableMemory => {
			const { suppressedHashes, ...rest } = m;
			const left = (suppressedHashes ?? []).filter((h) => h !== hash);
			return left.length ? { ...rest, suppressedHashes: left } : rest;
		};
		let held = false;
		for (const m of [...this.readMemories(scope), ...changes]) {
			const now = out.get(m.id) ?? m;
			if (!now.suppressedHashes?.includes(hash)) continue;
			// A record the user has just ruled against (the losing side of this settle) no longer rejects
			// the answer; any other record with other words still does.
			if (fingerprint(now.content) !== hash && !ruledOut.has(m.id)) held = true;
			else out.set(m.id, out.has(m.id) ? strip(now) : { ...strip(now), revision: now.revision + 1 });
		}
		if (!held) this.db.prepare("DELETE FROM blocked WHERE scope=? AND hash=?").run(scope, hash);
		return [...out.values()];
	}
	/** The records a record stands in conflict with, either way round: those it names, and conflicted
	 * records in its scope that name it. Forgotten records are left out. */
	conflictPartners(id: string): DurableMemory[] {
		const memory = this.get(id);
		if (!memory || memory.status === "forgotten") return [];
		const partners = new Map<string, DurableMemory>();
		if (memory.status === "conflicted") for (const other of memory.conflictsWith ?? []) {
			const m = this.get(other);
			if (m && m.status !== "forgotten" && m.scope === memory.scope) partners.set(m.id, m);
		}
		for (const m of this.readMemories(memory.scope)) if (m.status === "conflicted" && m.conflictsWith?.includes(id)) partners.set(m.id, m);
		return [...partners.values()];
	}
	/** The user's answer to a conflict: `keepId` is right. It is confirmed and every record it stands in
	 * conflict with (conflictPartners) is forgotten and blocked from re-learning, all in one event that
	 * `undo` reverts as a whole. A conflicted record with no known partner is simply confirmed. */
	settleConflict(keepId: string): string {
		return this.transaction(() => {
			const keep = this.get(keepId);
			if (!keep || keep.status === "forgotten") throw new CommandError("Unknown memory id");
			const partners = this.conflictPartners(keepId);
			if (keep.status !== "conflicted" && !partners.length) throw new CommandError("Memory is not in a conflict");
			const at = new Date().toISOString(), kept = fingerprint(keep.content);
			const settledIds = new Set([keepId, ...partners.map((m) => m.id)]);
			const scoped = this.readMemories(keep.scope);
			const changes: DurableMemory[] = partners.map((m) => {
				const { conflictsWith: _partners, ...rest } = m;
				// The same words on both sides: blocking them would block the record being kept.
				if (fingerprint(m.content) === kept) return { ...rest, status: "forgotten", updatedAt: at, revision: m.revision + 1 };
				this.block(m);
				return { ...rest, status: "forgotten", updatedAt: at, revision: m.revision + 1,
					suppressedHashes: [...new Set([...(m.suppressedHashes ?? []), fingerprint(m.content)])] };
			});
			// As `forget` does, a forgotten partner takes its same-text twins in the scope with it.
			const lost = new Set(partners.map((m) => fingerprint(m.content)).filter((hash) => hash !== kept));
			for (const m of scoped) if (!settledIds.has(m.id) && m.status !== "forgotten" && lost.has(fingerprint(m.content))) {
				const { conflictsWith: _twin, ...rest } = m;
				changes.push({ ...rest, status: "forgotten", updatedAt: at, revision: m.revision + 1 });
				settledIds.add(m.id);
			}
			// Another conflicted record with the kept words (one marked wrong by feedback, with no partner)
			// is the same answer held twice: it is forgotten, so one text is never both confirmed and wrong.
			for (const m of scoped) if (!settledIds.has(m.id) && m.status === "conflicted" && fingerprint(m.content) === kept) {
				const { conflictsWith: _twin, ...rest } = m;
				changes.push({ ...rest, status: "forgotten", updatedAt: at, revision: m.revision + 1 });
				settledIds.add(m.id);
			}
			// Other conflicted records that named a settled record drop it from their lists.
			for (const m of scoped) if (!settledIds.has(m.id) && m.status !== "forgotten" && m.conflictsWith?.some((id) => settledIds.has(id))) {
				const { conflictsWith, ...rest } = m;
				const left = conflictsWith!.filter((id) => !settledIds.has(id));
				changes.push({ ...rest, ...(left.length ? { conflictsWith: left } : {}), revision: m.revision + 1 });
			}
			const { conflictsWith: _partners, ...rest } = keep;
			changes.push({ ...rest, status: "confirmed", revision: keep.revision + 1,
				feedback: { ...keep.feedback, accuracy: { verdict: "accurate", at, sourceId: `manual:${randomUUID()}` } } });
			// Marking a conflict by hand blocked both texts while the answer was open. The kept text is
			// the answer, so its block goes (liftConfirmed says when it stays).
			const ruledOut = new Set([...settledIds].filter((settledId) => settledId !== keepId));
			return this.record("manual", "resolve", this.liftConfirmed(keep.scope, kept, changes, ruledOut), keep.scope);
		});
	}
	/** The scope an event was recorded in, or undefined for an unknown id. */
	eventScope(id: string): string | undefined {
		const row = this.db.prepare("SELECT scope FROM events WHERE id=?").get(id) as { scope: string } | undefined;
		return row?.scope;
	}
	/** Every event that changed one record, newest first: what a detail view shows as its history. */
	memoryHistory(id: string, limit = 20): Event[] {
		return this.db.prepare("SELECT id,scope,data FROM events WHERE EXISTS (SELECT 1 FROM json_each(data,'$.after') WHERE json_extract(value,'$.id')=?) ORDER BY rowid DESC LIMIT ?")
			.all(id, limit).map((row) => parseEvent(row.data, row.id, row.scope));
	}
	/** When a record last came to stand for less, as `standing` ranks it: the time of the change that did it. The record's own
	 * `updatedAt` does not tell, as an undo puts it back with the rest. Undefined when dreaming took it out of the profile
	 * itself: that is not when the person did what it followed from. Reads the whole history when nothing did. */
	droppedAt(id: string, standing: (m: DurableMemory | null | undefined) => number): string | undefined {
		const last = this.memoryHistory(id, 50).find((event) => { const i = event.after.findIndex((m) => m.id === id); return standing(event.after[i]) < standing(event.before[i]); });
		return last?.kind && last.kind !== "profile_undo" ? undefined : last?.at;
	}
	/** What a record said each time the person put it right. Asked for at every recall, so the history is read once, and then only what is new in it. */
	putRight(id: string): readonly string[] {
		const last = this.db.prepare("SELECT rowid AS n,id FROM events ORDER BY rowid DESC LIMIT 1").get(), at = { row: Number(last?.n ?? 0), id: String(last?.id ?? "") };
		let read = this.saidBefore;
		// Erased since, or read within a write that was taken back: another event stands there now.
		if (!read || (read.id !== at.id && this.db.prepare("SELECT id FROM events WHERE rowid=?").get(read.row)?.id !== read.id)) read = { row: 0, id: "", texts: new Map() };
		if (read.id !== at.id) {
			for (const row of this.db.prepare("SELECT id,scope,data FROM events WHERE rowid>? AND json_extract(data,'$.reason')='correct' ORDER BY rowid").all(read.row)) {
				const event = parseEvent(row.data, row.id, row.scope);
				for (const [i, m] of event.after.entries()) { const was = event.before[i]; if (was && was.content !== m.content) read.texts.set(m.id, [...read.texts.get(m.id) ?? [], was.content]); }
			}
			this.saidBefore = { ...at, texts: read.texts };
		}
		return read.texts.get(id) ?? [];
	}
	/** When the person last brought a record back with an undo: by that they say it again (K89). */
	broughtBackAt(id: string): string | undefined {
		const live = (m: DurableMemory | null | undefined) => !!m && active(m);
		return this.memoryHistory(id, 50).find((event) => { const i = event.after.findIndex((m) => m.id === id); return !!undidBy(event.reason) && live(event.after[i]) && (!live(event.before[i]) || event.before[i]!.content !== event.after[i]!.content); })?.at;
	}
	/** Where the person forgot or put right a record of theirs, when a line in the same words went along with it: that was no word on the line
	 * (K115). Undefined when they did it to the line itself, or it went otherwise. */
	wentWith(id: string): string | undefined {
		for (const event of this.memoryHistory(id, 50)) {
			const i = event.after.findIndex((m) => m.id === id);
			if (event.before[i] && active(event.before[i]!) && !active(event.after[i]!)) return (event.reason === "forget" || event.reason === "correct") && event.after.at(-1)!.id !== id ? event.scope : undefined;
		}
	}
	/** How a record that is no line of the profile any more was last in it: a correction takes that off, as it does `habit` (K93). */
	profileBefore(id: string): Profile | undefined {
		for (const event of this.memoryHistory(id, 50)) { const was = event.before[event.after.findIndex((m) => m.id === id)]; if (was?.profile) return was.profile; }
	}
	/** Whether the text the person typed in a correction stands where a rule of theirs stood: a line dreaming had drawn up, or what they
	 * had said themselves. What only a summary told of may have been about one piece of work, and so may what they put in its place (K87). */
	rewordsRule(id: string): boolean {
		const typed = (m: DurableMemory | null | undefined) => m?.evidence?.basis === "manual_correction";
		for (const event of this.memoryHistory(id, 50)) {
			const i = event.after.findIndex((m) => m.id === id), was = event.before[i];
			if (typed(event.after[i]) && was && !typed(was)) return !!was.habit || was.evidence?.basis === "user_statement";
		}
		return false;
	}
	/** Dreaming's changes to any of `ids`, oldest first, for reading what was said before them (originals.ts).
	 * One pass over the history, asked only on a run with a habit to check: no index and nothing kept on the
	 * records, as the events already hold every text dreaming changed. Profile events name habits only. */
	*dreamEdits(ids: ReadonlySet<string>): Generator<DreamEdit> {
		if (!ids.size) return;
		for (const row of this.db.prepare("SELECT id,scope,data FROM events WHERE json_extract(data,'$.reason') LIKE 'Dream %' AND json_extract(data,'$.kind') IS NULL ORDER BY rowid").iterate()) {
			const event = parseEvent(row.data, row.id, row.scope);
			if (event.after.some((m) => ids.has(m.id))) yield event;
		}
	}
	/** Whether what a record says is a text the person forgot, corrected or undid, by their own act, and has not put back
	 * since: they are no longer evidence of anything, wherever else they were filed (entry.ts). Not the block
	 * list, which also holds what learning replaced. One pass over their events, on the same runs as `dreamEdits`. */
	textsTurnedDown(): (m: Pick<DurableMemory, "scope" | "content">) => boolean { const gone = this.textsActedOn(); return (m) => gone.has(this.textIn(m)); }
	/** Each of those texts with the records that said it, as they were, and when the person turned them down (`row`: its
	 * place in the history; `undid`: the event they undid with it). `read`: with it went what was read from a source. Not
	 * when the record still stands and what went was only typed or worded over it: a correction corrected or undone, a
	 * rewrite of dreaming's undone. */
	private textsActedOn(): Map<string, TurnedDown[]> {
		const gone = new Map<string, TurnedDown[]>();
		let undone: ((id: string) => boolean) | undefined;
		const live = (m: DurableMemory | null | undefined) => m?.status === "provisional" || m?.status === "confirmed";
		const typed = (m: DurableMemory) => m.evidence?.basis === "manual_correction";
		// By event, what they put right there: they say that by it, so it does not go with what the corrected one had taken the place of.
		const put = new Set<string>();
		// One from before records had a project belongs where they took it over to (`adopt`), and a line of the profile where they did it (`homeOf`).
		const home = <T extends DurableMemory | null | undefined>(m: T, scope: string): T => (m?.scope === "legacy" ? { ...m, scope: this.get(m.id)?.scope ?? m.scope } : m?.profile && m.scope !== scope ? { ...m, scope } : m);
		const keep = (text: string, still: (g: TurnedDown) => boolean) => {
			const left = gone.get(text)?.filter(still);
			if (left?.length) gone.set(text, left); else gone.delete(text);
		};
		for (const row of this.db.prepare("SELECT rowid AS n,id,scope,data FROM events WHERE json_extract(data,'$.actor')='manual' ORDER BY rowid").iterate()) {
			const event = parseEvent(row.data, row.id, row.scope), undoing = undidBy(event.reason);
			event.after.map((m) => home(m, event.scope)).forEach((m, i) => {
				const was = home(event.before[i], event.scope);
				// One learning had set aside in a conflict is turned down when the person forgets it or settles against it. So
				// is one that something newer had taken the place of, when they forget it by itself.
				const all = event.reason === "clear";
				const replaced = event.reason === "forget" && !!was?.supersededBy && !(undone ??= this.undoneIn())(event.id);
				if (was && (was.status !== "forgotten" || replaced) && (m.status === "forgotten" || m.content !== was.content || (live(was) && !live(m)))) {
					const text = this.textIn(was), read = !live(m) || (typed(m) && !typed(was));
					(gone.get(text) ?? gone.set(text, []).get(text)!).push({ was, at: Date.parse(event.at), row: Number(row.n), event: event.id, read, ...(all ? { all } : {}), ...(live(m) ? { inPlace: true as const } : {}), ...(undoing ? { undid: undoing } : {}) });
				}
				if (live(m) && typed(m)) put.add(`${event.id}\n${this.textIn(m)}`);
				if (live(m)) gone.delete(this.textIn(m));
				// One that was only on record is back there, and what they did to it before still holds.
				else if (undoing && was?.status === "forgotten" && m.status !== "forgotten") keep(this.textIn(m), (g) => g.event !== undoing);
			});
		}
		// One learned again from evidence later than that is not turned down any more (F46): only the person brings one back. Not
		// by what an undo brought back, which keeps its evidence, nor by words they said are not theirs.
		const learnt = new Map<string, number>(), text = (m: DurableMemory) => this.textIn(m);
		if (gone.size) for (const m of this.readMemories().filter(this.theirs())) if (!m.habit && m.evidence) learnt.set(text(m), Math.max(learnt.get(text(m)) ?? 0, Date.parse(m.evidence.at)));
		const again = (was: DurableMemory, at: number) => at < (learnt.get(text(was)) ?? 0);
		const turned = [...gone.values()].flat();
		for (const key of [...gone.keys()]) keep(key, (g) => !again(g.was, g.at));
		// With a thing goes every wording of it (K68), and what it had taken the place of: to forget that it is B does not say that it
		// is A again (K43). Where they put it right, or took that back, only the wordings the text that went had by then.
		const acts = turned.filter((g) => !g.all && !g.was.habit);
		const under = acts.length ? this.wentInto() : () => [];
		const had = ({ was, at }: TurnedDown, went: number) => went <= at && !(was.evidence?.basis === "manual_correction" && went <= Date.parse(was.evidence.at));
		for (const act of acts) for (const { m, same } of under(act.was.id)) if (!(same && again(act.was, act.at)) && (!act.inPlace || (same && had(act, Date.parse(m.updatedAt)))) && !again(m, act.at) && !put.has(`${act.event}\n${text(m)}`)) {
			(gone.get(text(m)) ?? gone.set(text(m), []).get(text(m))!).push({ ...act, was: m, itself: true, ...(same && had(act, Date.parse(m.updatedAt)) ? {} : { since: this.saidAt(act.was) }) });
		}
		// So with what such a record had said before they put it right.
		const putRight = acts.filter((g) => g.inPlace && !again(g.was, g.at));
		if (putRight.length) for (const act of acts) if (!act.inPlace && !again(act.was, act.at)) {
			const ids = new Set([act.was.id, ...under(act.was.id).map(({ m }) => m.id)]);
			for (const g of putRight) if (ids.has(g.was.id)) g.since = Math.max(g.since ?? 0, this.saidAt(act.was));
		}
		return gone;
	}
	/** What the person turned down that a source may not teach again (F34, F46): what they turned down after all it tells of,
	 * and for a summary also what they did since its conversation began, or before that. After they forgot everything a new
	 * conversation may teach any of it; one from before may not teach what had been replaced by then either. A tool may teach all
	 * but what they did after it looked. */
	private refusedOf(source: Source, since = source.from === undefined ? Date.parse(source.createdAt) : Date.parse(source.from)): (TurnedDown & Refused)[] {
		// Not a habit dreaming found: saying no to it says nothing against the records it was counted from (patterns.ts).
		// Nor what dreaming did, undone: the records stand again as they were read.
		const clears = this.clearsSince(since), went = !clears.length ? [] : this.readMemories().filter((m) => !active(m)).flatMap((was): TurnedDown[] => {
			const clear = clears.find((c) => c.scope === was.scope);
			return clear ? [{ was, at: clear.at, row: clear.row, event: clear.id, read: true }] : [];
		});
		// To turn B down takes along the A that it had taken the place of (K43), but not an A they typed after they last said B: that is the last they said.
		const typed = source.kind === "user" && !source.automated;
		return [...this.textsActedOn().values(), went].flat().map((g) => typed && g.since !== undefined ? { ...g, at: g.since } : g).filter((g) => !g.was.habit && (this.sharedBlocks || g.was.scope === source.scope)
			&& (g.at > since || (source.kind === "summary" && !g.all)) && (g.read || g.was.evidence?.basis === "manual_correction") && !this.ofDreaming(g.undid));
	}
	/** What the person says in a conversation of the things its summary speaks of that they had turned down, or that had gone
	 * otherwise (F46): the texts they say again, and the words by which they settle on something else than one they turned down.
	 * Learning happens later, when what they typed there is no longer at hand. */
	private saidAgainIn(source: Source, said: () => readonly Typed[]): Pick<Source, "again" | "settled"> {
		const refused = this.refusedOf(source), gone = this.goneNear(source, refused);
		const told = gone.length ? saidAgain(gone, said(), source.content) : [], settled = refused.length ? settledOn(refused, said(), source.content).map(fingerprint) : [];
		// Said again and then turned down once more, it stays turned down.
		const still = new Set(gone.filter((g) => !told.includes(g)).map((g) => fingerprint(g.was.content)));
		// Who says it in one wording says it in all of them.
		const wordings = told.length ? this.wentInto(source.scope) : () => [];
		const again = [...new Set(told.filter((g) => !still.has(fingerprint(g.was.content))).flatMap(({ was }) => { const top = this.wholeOf(was)!; return [was, top, ...wordings(top.id).filter((w) => w.same).map((w) => w.m)]; })
			.map((m) => fingerprint(m.content)))];
		return { ...(again.length ? { again } : {}), ...(settled.length ? { settled } : {}) };
	}
	/** Of what they turned down, and of all that has gone otherwise, what a source speaks of, in any of its wordings. */
	private goneNear(source: Source, refused: readonly Refused[]): Refused[] {
		const words = features(source.content), whole = (m: DurableMemory) => this.wholeOf(m)!, other = this.readMemories(source.scope).filter((m) => !active(m) && !m.habit && !(folded(m) && active(whole(m))));
		const spoken = new Set([...refused.map(({ was }) => was), ...other].filter((was) => mentions(words, was.content, was.searchTerms, featuresOf) >= RELATED_CONTAINMENT).map((was) => whole(was).id));
		const near = (was: DurableMemory) => spoken.has(whole(was).id);
		return [...refused.filter(({ was }) => near(was)), ...other.filter(near)
			.flatMap((was): Refused[] => { const instead = this.insteadOf(was); return instead.length ? instead.map((now) => ({ was, now, at: this.saidAt(now) })) : [{ was, at: this.saidAt(was) }]; })];
	}
	/** Whether what a record goes by was the person's: not marked as not theirs, itself or the session it was said in. */
	private theirs(): (m: DurableMemory) => boolean {
		const marked = this.disownedSessions();
		return (m) => !m.notMine && (m.evidence?.basis === "manual_correction" || !marked.has(sessionOfSource(m.evidence?.sourceId ?? m.sourceEntryId) ?? ""));
	}
	/** What stands against leaving those out: what the person put in use or said since (`told`: in the conversation itself),
	 * and what was learned since. */
	private sinceRefused(source: Source, refused: readonly (Refused & { row?: number })[], told: readonly Typed[] = []): Since {
		const mine = (scope: string) => this.sharedBlocks || scope === source.scope;
		const first = Math.min(...refused.map((g) => g.at)), kept = new Set<string>();
		for (const row of this.db.prepare("SELECT id,scope,data FROM events WHERE json_extract(data,'$.actor')='manual' AND rowid>=?").iterate(Math.min(Number.MAX_SAFE_INTEGER, ...refused.flatMap((g) => g.row ?? []))))
			for (const m of parseEvent(row.data, row.id, row.scope).after) if (active(m)) kept.add(m.id);
		const notTheirs = this.disownedSessions(), theirs = this.theirs();
		const said = this.db.prepare("SELECT data FROM sources WHERE json_extract(data,'$.kind')='user' AND json_extract(data,'$.createdAt')>?").all(new Date(first).toISOString())
			.map((row) => parseSource(row.data)).filter((s) => !s.automated && mine(s.scope) && !notTheirs.has(sessionOfSource(s.id) ?? "")).map((s): Typed => ({ text: s.content, at: Date.parse(s.createdAt), kept: true }));
		const all = this.readMemories().filter((m) => !m.habit && mine(m.scope)), inUse = all.filter(active);
		const learned = all.flatMap((m) => (!theirs(m) || !m.evidence || Date.parse(m.evidence.at) <= first ? [] : [{ was: m, at: Date.parse(m.evidence.at) }]));
		return { said: [...said, ...told], inUse, learned, records: inUse.filter((m) => !m.notMine && (kept.has(m.id) || (m.evidence?.basis === "user_statement" && theirs(m) && Date.parse(m.updatedAt) >= first))) };
	}
	/** Takes out of a source what it may not teach again: the conversation still holds it and its summary says it in other
	 * words, which no block of the text itself catches (refused.ts). The person's turns kept with it go the same way. Returns
	 * what is left when anything went. `said`: what they typed in the conversation, given when its summary comes in; later
	 * only what they turned down since is looked at. */
	private leaveOutRefused(source: Source, said?: () => readonly Typed[]): "some" | "nothing" | undefined {
		const written = Date.parse(source.createdAt), from = source.from === undefined || !said ? written : Date.parse(source.from);
		// What they said again there is theirs, in whichever of its wordings they said it and the summary has it (`again`).
		const refused = this.refusedOf(source, from).filter((g) => said ? !source.again?.includes(fingerprint(g.was.content)) : g.at > written);
		if (!refused.length) return undefined;
		// One said before the conversation began may well have its subject spoken of here, and so may a message of the person's.
		const cut = withoutRefused(refused.map((g) => ({ ...g, itself: g.itself || g.at <= from || source.kind === "user" })), () => this.sinceRefused(source, refused, said?.()));
		// The first line of a session's tail is ours: it tells the model what a tail is.
		const own = source.id.startsWith("tail:") ? source.content.indexOf("\n") + 1 : 0, text = source.content.slice(own), left = cut(text);
		const turns = source.turns?.map(cut).filter((t) => t.trim());
		if (left === text && turns?.join("\n") === source.turns?.join("\n")) return undefined;
		source.content = source.content.slice(0, own) + left;
		if (turns?.length) source.turns = turns; else delete source.turns;
		return saysNothing(left) ? "nothing" : "some";
	}
	/** The same for a source that waited. The draft of a line that is left out goes too where it still says what was turned down: no model
	 * will read that line, so none would ever tell that it is the same thing. */
	private leaveOutWaiting(source: Source): "some" | "nothing" | undefined {
		const whole = source.content, left = this.leaveOutRefused(source);
		if (!left || source.kind !== "summary") return left;
		const filed = (text: string) => new Set(extractStructuredMemories(text, Infinity).map((claim) => claimId(source.scope, claim.kind, redact(claim.content).trim())));
		const all = filed(whole), still = filed(source.content), drafts = this.readMemories(source.scope).filter((m) => m.sourceEntryId === source.id && active(m) && filedByHeading(m) && m.layer !== "pinned" && !m.feedback?.accuracy && all.has(m.id) && !still.has(m.id));
		const refused = drafts.length ? this.refusedOf(source, Date.parse(source.createdAt)).map((g) => g.was) : [];
		const gone = drafts.filter((m) => refused.some((was) => !cannotBeSame(was, m) && saysNoMore(m, was) && stillSaid([was], [m]).length > 0));
		if (gone.length) this.record("local", `Turned down since ${source.id}`, gone.map(({ conflictsWith: _stale, ...m }) => ({ ...m, status: "forgotten", updatedAt: new Date().toISOString(), revision: m.revision + 1 })), source.scope);
		return left;
	}
	/** The same for what learning makes of a source (F46): a claim may be in the words of the record again where the source
	 * was in another language, or said it in quite other words. */
	private refusing(source: Source): (content: string) => boolean {
		// What they turned down and said again there (`again`) it may teach, unless they turned it down once more since; and so it
		// may what they settled on there instead, which shares most words with that.
		const before = (g: { at: number }) => g.at <= Date.parse(source.createdAt), settled = (word: string) => !!source.settled?.includes(fingerprint(word));
		const refused: Refused[] = this.refusedOf(source).filter((g) => !before(g) || !source.again?.includes(fingerprint(g.was.content)))
			.map((g) => ({ ...g, itself: true, ...(before(g) && source.settled ? { settled } : {}) }));
		// What they type stands again, but not what they only pasted into it (K75).
		if (source.kind === "user") refused.push(...onlyPasted(() => this.goneNear(source, this.refusedOf(source, 0)).filter(before), { text: source.content, at: Date.parse(source.createdAt) }).map((g) => ({ ...g, itself: true })));
		if (!refused.length) return () => false;
		const cut = withoutRefused(refused, () => this.sinceRefused(source, refused));
		return (content) => cut(content) !== content;
	}
	/** Whether an event is dreaming's, or undoes one of its, directly or through other undos. */
	private ofDreaming(id: string | undefined): boolean {
		const reasonOf = this.db.prepare("SELECT json_extract(data,'$.reason') AS reason FROM events WHERE id=?");
		for (const seen = new Set<string>(); id && !seen.has(id);) {
			seen.add(id);
			const reason = String(reasonOf.get(id)?.reason ?? "");
			if (reason.startsWith("Dream ")) return true;
			id = undidBy(reason);
		}
		return false;
	}
	/** Whether a source may be quoted to a model beside a record, as the store stands now. Not when it holds what the
	 * person turned down: it says the same text, or such a record was read from it, itself or one whose place it took.
	 * It is judged by the source, not line by line: a record is often worded otherwise than the line it came from, and
	 * learning would not read such a source again either (`block`). What the person typed after they turned a text down
	 * is theirs to say again, so it is quoted; a summary of that time is not, as the assistant may be repeating itself. */
	quotable(): (sourceId: string) => boolean {
		const held = this.heldIn();
		return (sourceId) => !held(sourceId).length;
	}
	/** What a message of the person's that may not be quoted says of one record, where that can be told apart (K12). */
	quotedOnly(): (sourceId: string, of: DurableMemory) => string | undefined {
		const held = this.heldIn(), all = this.readMemories().filter((m) => !m.habit && m.status !== "forgotten");
		return (sourceId, of) => {
			const row = this.db.prepare("SELECT data FROM sources WHERE id=?").get(sourceId), source = row && parseSource(row.data);
			if (source?.kind !== "user" || source.automated) return undefined;
			const words = features(source.content), known = all.filter((m) => m.id !== of.id && m.scope === of.scope && mentions(words, m.content, m.searchTerms, featuresOf) >= RELATED_CONTAINMENT);
			return saidOnlyOf(source.content, of, held(sourceId), known);
		};
	}
	/** What a source holds that the person turned down, as `quotable` has it. */
	private heldIn(): (sourceId: string) => DurableMemory[] {
		const gone = [...this.textsActedOn().values()].flat();
		if (!gone.length) return () => [];
		const from = new Map<string, DurableMemory[]>(), claims = new Map<string, Set<string>>();
		const push = <T>(map: Map<string, T[]>, key: string, value: T) => { (map.get(key) ?? map.set(key, []).get(key)!).push(value); };
		// By the history, not by the records as they are now: one that is in use again does not name any more what had taken its place, nor one they
		// typed over what had been read there, and what had given way to it before would be lost with it (K83, K84).
		// `filed`: every source a record was filed from, as a merge, or being said again, files it under the newer one. `worded`: by what learning
		// read there, whichever record had it. `replaced`: what had given way to a record, and between which changes.
		interface Gave { id: string; from: number; until: number }
		const filed = new Map<string, { source: string; first: number }[]>(), worded = new Map<string, { id: string; source: string; first: number }[]>(), replaced = new Map<string, Gave[]>();
		const before = new Map<string, { source: string; said: string; by: string; edge?: Gave }>();
		for (const row of this.db.prepare(`SELECT events.rowid AS n, json_extract(data,'$.actor')='manual' OR json_extract(data,'$.reason') LIKE 'Dream %' AS ours, json_extract(a.value,'$.id') AS id, json_extract(a.value,'$.sourceEntryId') AS source,
			json_extract(a.value,'$.scope') AS scope, json_extract(a.value,'$.content') AS content, json_extract(a.value,'$.supersededBy') AS by FROM events, json_each(events.data,'$.after') a ORDER BY events.rowid`).iterate()) {
			const first = Number(row.n), id = String(row.id), source = String(row.source), said = this.textIn({ scope: String(row.scope), content: String(row.content) }), by = String(row.by ?? ""), old = before.get(id);
			if (source !== old?.source) push(filed, id, { source, first });
			if (!row.ours && (source !== old?.source || said !== old.said)) push(worded, said, { id, source, first });
			let edge = old?.edge;
			if (by !== (old?.by ?? "")) {
				if (edge) edge.until = first;
				if (by) push(replaced, by, edge = { id, from: first, until: Infinity }); else edge = undefined;
			}
			before.set(id, { source, said, by, ...(edge ? { edge } : {}) });
		}
		const used = new Set(this.readMemories().filter((m) => active(m) && !m.habit).map((m) => this.textIn(m)));
		// Only what stood when the person acted counts: what a record was filed from after, or took the place of, has nothing to do with what they turned down.
		for (const { was, row, read } of gone) {
			const same = worded.get(this.textIn(was)) ?? [], all = new Set([...(read ? [was.id] : []), ...same.map((f) => f.id)]);
			if (!used.has(this.textIn(was))) for (const f of same) push(from, f.source, was);
			if (read) for (const f of filed.get(was.id) ?? []) if (f.first < row) push(from, f.source, was);
			for (const id of all) for (const gave of replaced.get(id) ?? []) if (gave.from < row && row < gave.until) {
				all.add(gave.id);
				// What is in use, in the same words, they have not turned down. What is not goes wherever it was read, as the text they acted on does.
				const older = this.get(gave.id), key = older && this.textIn(older);
				if (key && !used.has(key)) for (const f of [...(filed.get(gave.id) ?? []), ...(worded.get(key) ?? [])]) if (f.first < row) for (const m of [was, older]) push(from, f.source, m);
			}
		}
		return (sourceId) => {
			const read = from.get(sourceId) ?? [], row = this.db.prepare("SELECT data FROM sources WHERE id=?").get(sourceId);
			if (!row) return read;
			const source = parseSource(row.data), since = source.kind === "user" ? Date.parse(source.createdAt) : -Infinity;
			return [...read, ...gone.filter(({ was, at }) => at >= since && (this.sharedBlocks || was.scope === source.scope) && (source.content.includes(was.content) || cachedClaimHashes(claims, source).has(fingerprint(was.content)))).map((g) => g.was)];
		};
	}
	/** Forget every record not already forgotten, one event per scope so each stays undoable as a whole.
	 * Like `forget`, this is a tombstone: content stays in history and backups until the store is deleted.
	 * What was said before it and not learned from yet is not learned either (F46): the event tells that (`clearsSince`),
	 * and where there is no record to write one for, it ends here. */
	forgetAll(scope?: string): string[] {
		return this.transaction(() => {
			const at = new Date().toISOString();
			const byScope = new Map<string, DurableMemory[]>();
			const claimHashes = new Map<string, Set<string>>();
			for (const old of this.readMemories(scope)) {
				if (old.status === "forgotten" || (scope !== undefined && this.goesOn(old, scope))) continue;
				this.block(old, claimHashes);
				const next: DurableMemory = { ...old, status: "forgotten", updatedAt: at, revision: old.revision + 1,
					suppressedHashes: [...new Set([...(old.suppressedHashes ?? []), fingerprint(old.content)])] };
				byScope.set(old.scope, [...(byScope.get(old.scope) ?? []), next]);
			}
			this.db.prepare(`UPDATE sources SET state='done',lease=0 WHERE state!='done' AND json_extract(data,'$.scope')=ifnull(?,json_extract(data,'$.scope'))
				AND json_extract(data,'$.scope') NOT IN (SELECT value FROM json_each(?))`).run(scope ?? null, JSON.stringify([...byScope.keys()]));
			return [...byScope].map(([s, changes]) => this.record("manual", "clear", changes, s));
		});
	}
	/** The person says these records are not their own words: each that was filed as their statement
	 * now rests on what it was read from, a summary of that session, and dreaming leaves it alone. Nothing
	 * is deleted, `updatedAt` stays (so an old record is not made fresh again), and there is one event
	 * per scope, so `/memory undo` puts them back. Records that are unknown, retired, conflicted or not
	 * filed as the person's statement are skipped, with the reason. */
	notMine(ids: readonly string[]): { events: string[]; changed: number; skipped: [string, string][] } {
		return this.transaction(() => {
			const at = new Date().toISOString();
			const byScope = new Map<string, DurableMemory[]>();
			const skipped: [string, string][] = [];
			for (const id of new Set(ids)) {
				const old = this.get(id);
				const why = !old ? "unknown id" : !active(old) ? `${old.status}`
					: old.evidence?.basis !== "user_statement" ? `not filed as your words (${old.evidence?.basis ?? "no evidence"})` : undefined;
				if (why || !old) { skipped.push([id, why ?? "unknown id"]); continue; }
				const next: DurableMemory = { ...old, evidence: { ...old.evidence!, basis: "summary" }, notMine: at, revision: old.revision + 1 };
				byScope.set(old.scope, [...(byScope.get(old.scope) ?? []), next]);
			}
			const events = [...byScope].map(([s, changes]) => this.record("manual", "Not mine", changes, s));
			return { events, changed: [...byScope.values()].reduce((n, list) => n + list.length, 0), skipped };
		});
	}
	history(scope?: string): Event[] {
		return this.db.prepare(scope ? "SELECT id,scope,data FROM events WHERE scope=? ORDER BY rowid DESC LIMIT 10" : "SELECT id,scope,data FROM events ORDER BY rowid DESC LIMIT 10")
			.all(...(scope ? [scope] : [])).map((row) => parseEvent(row.data, row.id, row.scope));
	}
	undo(id: string): string {
		const result = this.undoChanges(id);
		if (!result.event) throw new CommandError(nothingUndone(result.skipped));
		return result.event;
	}
	/** Undoes one event, as `undo`; a change to the person's profile is undone record by record (see
	 * `undoStanding`), and what was left as it is comes back in `skipped` rather than refusing it all.
	 * No `event` when nothing could be undone. */
	undoChanges(id: string, within?: string): ProfileUndo & { covered: string[] } {
		return this.transaction(() => {
			// What was done in one act is taken back in one, but for what an older release undid alone.
			const all = this.together(id).filter((one, i) => !i || !this.undoneNow(one));
			if (all.length === 1) return this.undoOne(id);
			if (within !== undefined && all.some((one) => this.eventScope(one) !== within)) throw new CommandError("That change also changed records outside this admin");
			const done = all.map((one) => this.undoOne(one)), events = done.flatMap((r) => r.events), key = randomUUID();
			for (const event of events) this.db.prepare("UPDATE events SET data=json_set(data,'$.together',?) WHERE id=?").run(key, event);
			return { event: events[0]!, events, undone: done.flatMap((r) => r.undone), skipped: [], covered: all };
		});
	}
	/** Every event of one version of the person's profile, newest first, each as `undoChanges` does:
	 * what it put in goes, what it took out comes back, what it moved goes back. Records the person
	 * changed since, or a later version changed again, are left as they are and reported. */
	undoProfileVersion(owner: string, applies: string, version: number): ProfileUndo {
		const result = this.undoVersionChanges(owner, applies, version);
		if (!result.event) throw new CommandError(nothingUndone(result.skipped));
		return result;
	}
	/** Undoes a version as `undoProfileVersion` does, and when nothing could be undone says so in what it
	 * returns (no `event`, all of it in `skipped`) instead of refusing; only a version that is not there
	 * is refused. With `within`, so is a version that also changed records filed outside that scope. */
	undoVersionChanges(owner: string, applies: string, version: number, within?: string): ProfileUndo {
		return this.transaction(() => {
			const rows = this.db.prepare(`SELECT id,scope,data FROM events WHERE json_extract(data,'$.kind')='profile_version' AND json_extract(data,'$.profile.owner')=?
				AND json_extract(data,'$.profile.applies')=? AND json_extract(data,'$.profile.version')=? ORDER BY rowid DESC`).all(owner, applies, version)
				.map((row) => ({ id: String(row.id), event: parseEvent(row.data, row.id, row.scope) })).filter(({ event }) => validHeader(event.profile, "profile_version"));
			if (!rows.length) throw new CommandError(`No profile version ${version} ${applies === "global" ? "everywhere" : `in ${applies}`}`);
			if (within !== undefined && rows.some(({ event }) => event.scope !== within)) throw new CommandError(`Profile version ${version} also changed records outside this admin`);
			const { covered: _covered, ...result } = this.undoStanding(rows);
			return result;
		});
	}
	/** The newest version of the owner's profile in one of `places` that changed a member and is not
	 * undone yet: what `/memory profile undo` with no number takes back. Without `places`, in any. */
	latestProfileVersion(owner: string, places?: readonly string[]): { applies: string; version: number } | undefined {
		const rows = this.db.prepare(`SELECT id,data FROM events WHERE json_extract(data,'$.kind')='profile_version' AND json_extract(data,'$.profile.owner')=?
			ORDER BY rowid DESC LIMIT 200`).all(owner);
		for (const row of rows) {
			const header = (JSON.parse(String(row.data)) as Event).profile;
			if (!validHeader(header, "profile_version") || (places && !places.includes(header.applies))) continue;
			if (header.added.length + header.removed.length + header.moved.length && !this.undoneNow(String(row.id))) return { applies: header.applies, version: header.version };
		}
		return undefined;
	}
	private undoneNow(id: string): boolean {
		const next = this.db.prepare("SELECT id FROM events WHERE json_extract(data,'$.undoes')=? ORDER BY rowid DESC LIMIT 1");
		return standsUndone(id, (at) => { const row = next.get(at); return row && String(row.id); });
	}
	/** The same for many events, the log read once. */
	private undoneIn(): (id: string) => boolean {
		const by = new Map(this.db.prepare("SELECT id,json_extract(data,'$.undoes') AS undoes FROM events WHERE json_extract(data,'$.undoes') IS NOT NULL ORDER BY rowid").all().map((r) => [String(r.undoes), String(r.id)]));
		return (id) => standsUndone(id, (at) => by.get(at));
	}
	private undoOne(id: string): ProfileUndo & { covered: string[] } {
		const row = this.db.prepare("SELECT scope,data FROM events WHERE id=?").get(id);
		if (!row) throw new CommandError("Unknown event id");
		const event = parseEvent(row.data, id, row.scope);
		if (!event.after.length) throw new CommandError("Event has no memory changes");
		if (event.kind && PROFILE_EVENT_KINDS.has(event.kind) && validHeader(event.profile, event.kind)) return this.undoStanding([{ id, event }]);
		// `reinforcedAt` is deliberately outside this comparison. Confirmation writes no event, so an
		// event's snapshot can never carry a stamp written after it; comparing it would make every
		// confirmed record permanently un-undoable. It is also not part of what an undo restores -
		// there is nothing to undo about having been mentioned - so the current stamp is carried
		// forward onto the restored record rather than reverted with it.
		// `seen` likewise: a restatement in another session writes no event either (see `restate`).
		// Nor are its revision and the texts it rejects: an undo puts a record back as it was but for those, so what was changed
		// and undone since has not changed, and the person can go back one step after another (K79).
		const settled = (memory: DurableMemory | undefined) => memory && JSON.stringify({ ...memory, revision: undefined, suppressedHashes: undefined, reinforcedAt: undefined, seen: undefined });
		event.after = event.after.map((after) => {
			const now = this.get(after.id);
			if (!now || settled(now) !== settled(after)) throw new CommandError("Memory changed since this event; undo refused. Undo what changed it since first (/memory history)");
			return now;
		});
		const blockedNow = () => new Set(this.db.prepare("SELECT scope,hash FROM blocked").all().map((r) => `${String(r.scope)}\u0000${String(r.hash)}`));
		const blockedBefore = blockedNow();
		// Every undo records the block rows it changed (below), so undoing an undo is its exact inverse:
		// the records get back the state that undo replaced, and its block rows are taken back. A row
		// a record still rejects (its `suppressedHashes`) stays.
		const undoEvent = event.undoes !== undefined && event.blocks ? this.reverseUndo(event) : this.undoChange(id, event);
		const blockedAfter = blockedNow();
		const pairs = (from: Set<string>, without: Set<string>) => [...from].filter((k) => !without.has(k)).map((k) => k.split("\u0000") as [string, string]);
		const saved = this.db.prepare("SELECT data FROM events WHERE id=?").get(undoEvent);
		const written: Event = { ...JSON.parse(String(saved!.data)), undoes: id, blocks: { added: pairs(blockedAfter, blockedBefore), removed: pairs(blockedBefore, blockedAfter) } };
		this.db.prepare("UPDATE events SET data=? WHERE id=?").run(JSON.stringify(written), undoEvent);
		return { event: undoEvent, events: [undoEvent], undone: event.after.map((m) => m.id), skipped: [], covered: [id] };
	}
	/** Undoes changes to the person's profile by the standing of their records only (I14, profile.ts
	 * `standingOf`): each unit (a record, or a replacement with what replaced it) the events moved, whose
	 * standing is still what they left and that the person has not changed since, gets back the standing
	 * it had before, keeping everything dreaming brought up to date since. A unit the events did not move
	 * (a member only counted again) is not touched or reported (T6 convention 14); the rest are left and
	 * reported. One `profile_undo` per event, which can itself be undone the same way. No block rows change.
	 *
	 * The events one write made share `change` (T4 convention 18): undoing one of them undoes the units of
	 * its own records, and a replacement whose other record was filed in a sibling event is undone whole
	 * with it, or left whole (T6 convention 13).
	 *
	 * The person's undo is an anchor, not a freeze (convention 15): what it keeps in the profile is held
	 * from now (`profile.heldAt`), so only evidence after it takes it out or moves it; a replacement it
	 * takes back is kept on the record (`habit.kept`), so the same claim is not carried out again; a habit
	 * whose joining it takes back is turned down. Undoing that undo puts back what it changed, anchor and all. */
	private undoStanding(requested: { id: string; event: Event }[]): ProfileUndo & { covered: string[] } {
		type Entry = { id: string; event: Event; since: number };
		const rowid = (eventId: string) => Number(this.db.prepare("SELECT rowid FROM events WHERE id=?").get(eventId)!.rowid);
		const pool = new Map<string, Entry>();
		for (const { id, event } of requested) {
			pool.set(id, { id, event, since: rowid(id) });
			const key = event.profile!.change;
			if (!key) continue;
			for (const row of this.db.prepare("SELECT id,scope,data,rowid FROM events WHERE json_extract(data,'$.profile.change')=? ORDER BY rowid").all(key)) {
				const sibling = parseEvent(row.data, row.id, row.scope);
				if (!pool.has(String(row.id)) && sibling.kind === event.kind && validHeader(sibling.profile, sibling.kind!))
					pool.set(String(row.id), { id: String(row.id), event: sibling, since: Number(row.rowid) });
			}
		}
		const entries = [...pool.values()];
		const home = new Map<string, { entry: Entry; before: DurableMemory | null; after: DurableMemory }>();
		for (const entry of entries) entry.event.after.forEach((after, i) => home.set(after.id, { entry, before: entry.event.before[i] ?? null, after }));
		// The person's own changes since (not learning's, nor dreaming's; and not undoing the profile, as
		// undoing a later version first is how an earlier one is reached).
		const theirs = this.db.prepare(`SELECT 1 FROM events WHERE rowid>? AND json_extract(data,'$.actor')='manual'
			AND COALESCE(json_extract(data,'$.kind'),'')!='profile_undo' AND EXISTS (SELECT 1 FROM json_each(data,'$.after') WHERE json_extract(value,'$.id')=?) LIMIT 1`);
		const why = new Map<string, UndoSkip>();
		for (const [rid, { entry, after }] of home) {
			if (theirs.get(entry.since, rid)) why.set(rid, "changed by you since");
			else if (standingOf(this.get(rid)) !== standingOf(after)) why.set(rid, this.undoneNow(entry.id) ? "already undone" : "changed since by a later change");
		}
		// Undoing an undo puts back what it changed; undoing that is the person's undo again, and so on.
		let redo = false;
		for (let at: Event | undefined = requested[0]!.event, n = 0; at?.kind === "profile_undo" && at.undoes && n < 64; n++) {
			redo = !redo;
			const prior: Record<string, unknown> | undefined = this.db.prepare("SELECT scope,data FROM events WHERE id=?").get(at.undoes);
			at = prior ? parseEvent(prior.data, at.undoes, prior.scope) : undefined;
		}
		const heldAt = redo ? undefined : new Date().toISOString();
		const asked = new Set(requested.flatMap(({ event }) => event.after.map((m) => m.id)));
		const units = undoUnits(entries.flatMap((e) => e.event.before), entries.flatMap((e) => e.event.after)).filter((unit) => unit.some((rid) => asked.has(rid)));
		const done = new Map<string, { was: DurableMemory[]; now: DurableMemory[]; replacedBy: Record<string, string> }>();
		const skipped: ProfileUndo["skipped"] = [];
		for (const unit of units) {
			// Not moved by these events (a member only counted again): nothing to undo, nothing to report.
			if (unit.every((rid) => standingOf(home.get(rid)!.before) === standingOf(home.get(rid)!.after))) continue;
			const stuck = unit.find((rid) => why.has(rid));
			if (stuck) { for (const rid of unit) skipped.push({ id: rid, why: why.get(rid) ?? why.get(stuck)! }); continue; }
			for (const rid of unit) {
				const { entry, before } = home.get(rid)!;
				const current = this.get(rid)!;
				let next = restoreStanding(current, before, heldAt);
				const group = done.get(entry.id) ?? done.set(entry.id, { was: [], now: [], replacedBy: {} }).get(entry.id)!;
				const kept = new Set(next.habit?.kept ?? []);
				if (!redo && !active(current) && current.supersededBy && active(next)) { group.replacedBy[rid] = current.supersededBy; kept.add(current.supersededBy); }
				const taken = redo ? entry.event.profile!.replacedBy?.[rid] : undefined;
				if (taken) kept.delete(taken);
				if (next.habit && kept.size !== (next.habit.kept?.length ?? 0)) {
					const { kept: _kept, ...habit } = next.habit;
					next = { ...next, habit: kept.size ? { ...habit, kept: [...kept].slice(-MAX_KEPT) } : habit };
				}
				group.was.push(current); group.now.push(next);
			}
		}
		const unitOf = new Map(units.flatMap((unit) => unit.map((rid) => [rid, unit] as const)));
		const covered = entries.filter((e) => e.event.after.every((m) => unitOf.has(m.id))).map((e) => e.id);
		if (!done.size) return { events: [], undone: [], skipped, covered };
		// One event per event undone, in the scope it was filed in; several share a key, as their source did.
		const change = done.size > 1 ? randomUUID().replaceAll("-", "").slice(0, 12) : undefined;
		const events = entries.filter((e) => done.has(e.id)).map((e) => {
			const { was, now, replacedBy } = done.get(e.id)!;
			return this.record("manual", `Undo ${e.id}`, now, e.event.scope,
				{ kind: "profile_undo", profile: { ...undoHeader(e.event.profile!, was, now, replacedBy), ...(change ? { change } : {}) }, undoes: e.id });
		});
		const was = [...done.values()].flatMap((g) => g.was), now = [...done.values()].flatMap((g) => g.now);
		// Dreaming's working state follows: the claims of replacements taken back go, and a habit whose
		// joining was taken back while its record stays live (one an older release wrote) is turned down.
		const back = new Set([...done.values()].flatMap((g) => Object.keys(g.replacedBy)));
		const declined = new Set(now.filter((m, i) => member(was[i]!) && active(m) && !m.profile && m.habit?.key).map((m) => m.id));
		const state = back.size || declined.size ? this.habitState() as { replaced?: Record<string, string>; patterns?: { key: string; owner: string; state?: string; dismissedOn?: string; dismissedAt?: string; check?: unknown; holds?: unknown }[] } | null | undefined : undefined;
		if (state && typeof state === "object" && !Array.isArray(state)) {
			let changed = false;
			if (state.replaced && typeof state.replaced === "object") {
				for (const rid of back) if (rid in state.replaced) { delete state.replaced[rid]; changed = true; }
				if (changed && !Object.keys(state.replaced).length) delete state.replaced;
			}
			// Turned down now: only what the person says outright after this brings it back (T5 convention 3).
			if (Array.isArray(state.patterns)) for (const p of state.patterns) if (p && declined.has(habitId(p.owner, p.key)) && p.state !== "dismissed") {
				p.state = "dismissed"; p.dismissedAt = heldAt ?? new Date().toISOString(); p.dismissedOn = p.dismissedAt.slice(0, 10); changed = true;
				delete p.check; delete p.holds;
			}
			if (changed) this.writeHabitState(state);
		}
		return { event: events[0], events, undone: now.map((m) => m.id), skipped, covered };
	}
	/** Undoes an undo: the exact inverse of what `event` (an undo) changed, as long as the rest of the
	 * scope still agrees with it. Records the redo does not touch may have changed since the undo. */
	private reverseUndo(event: Event): string {
		const previous = new Map(event.after.map((after) => [after.id, this.get(after.id)]));
		// Whether any record changed since the undo in its scope or a scope whose block rows it changed,
		// including a record another scope's event moved in or out (an undone adopt). Events that change
		// no record (a captured message) do not count. With nothing in between the redo is the exact
		// inverse, even of a block no record gives a reason for (learning blocks the text it replaces
		// without a record rejecting it); only after other changes are the block rows checked against
		// the store as it is now.
		const scopes = [...new Set([event.scope, ...event.blocks!.added.map(([s]) => s), ...event.blocks!.removed.map(([s]) => s)])];
		const inScopes = `IN (${scopes.map(() => "?").join(",")})`;
		const since = Number(this.db.prepare("SELECT rowid FROM events WHERE id=?").get(event.id)!.rowid);
		const changed = !!this.db.prepare(`SELECT 1 FROM events WHERE rowid>? AND ${CHANGED_EVENT_SQL} AND (scope ${inScopes}
			OR EXISTS (SELECT 1 FROM json_each(data,'$.after') WHERE json_extract(value,'$.scope') ${inScopes})
			OR EXISTS (SELECT 1 FROM json_each(data,'$.before') WHERE json_extract(value,'$.scope') ${inScopes})) LIMIT 1`)
			.get(since, ...scopes, ...scopes, ...scopes);
		const restored = event.after.map((after, i) => {
			const current = previous.get(after.id);
			return { ...(event.before[i] ?? { ...after, status: "forgotten" as const }), revision: after.revision + 1,
				...(current?.reinforcedAt ? { reinforcedAt: current.reinforcedAt } : {}) };
		});
		const undoEvent = this.record("manual", `Undo ${event.id}`, restored, event.scope, undefined, this.seenBefore(event));
		const rejected = this.db.prepare("SELECT 1 FROM memories WHERE scope=? AND EXISTS (SELECT 1 FROM json_each(data,'$.suppressedHashes') WHERE value=?) LIMIT 1");
		const heldActive = this.db.prepare("SELECT 1 FROM memories WHERE scope=? AND hash=? AND json_extract(data,'$.status') NOT IN ('forgotten','conflicted') LIMIT 1");
		const heldConflicted = this.db.prepare("SELECT 1 FROM memories WHERE scope=? AND hash=? AND json_extract(data,'$.status')='conflicted' LIMIT 1");
		// A row a record now rejects stays (with nothing changed, none can: the undo added it).
		for (const [scope, hash] of event.blocks!.added) if (!rejected.get(scope, hash)) this.db.prepare("DELETE FROM blocked WHERE scope=? AND hash=?").run(scope, hash);
		for (const [scope, hash] of event.blocks!.removed) {
			// The undo had lifted this text; putting the block back while a record now holds the same words
			// and none rejects them would leave one text both confirmed and set aside. Something changed:
			// refuse, and the user can mark the record again, which handles the twin.
			if (changed && heldActive.get(scope, hash) && !rejected.get(scope, hash)) throw new CommandError("Memory changed since this event; undo refused");
			this.db.prepare("INSERT OR IGNORE INTO blocked VALUES (?,?)").run(scope, hash);
		}
		// A text the restored records no longer reject keeps its block only while something else still
		// calls for it. With an active record holding the words, nothing rejecting them and no record
		// conflicted over them (a conflict settled since the undo), the block has no reason left.
		if (changed) for (const m of restored) {
			const now = new Set(m.suppressedHashes ?? []);
			for (const hash of previous.get(m.id)?.suppressedHashes ?? [])
				if (!now.has(hash) && heldActive.get(m.scope, hash) && !rejected.get(m.scope, hash) && !heldConflicted.get(m.scope, hash))
					this.db.prepare("DELETE FROM blocked WHERE scope=? AND hash=?").run(m.scope, hash);
		}
		return undoEvent;
	}
	/** Where each record of `event` was said once it is undone. Rather too few than too many.
	 *
	 * Undoing dreaming's change says its records are not one. So where one that went was said does not count any more for the
	 * one it went for, nor for one that went for since; each keeps what it has from its own source, also when the other was
	 * said there too. A record gets back what it had before, less what this or an earlier undo took from it.
	 *
	 * Undoing a change of the text (a correction) gives back where the old one was said: what was said since was the other
	 * one. Undoing anything else (a pin, a forget) leaves it where it was said until now. What the event holds may count
	 * what an undo since took away: once one brought back any record that had gone for another, only its own source is sure. */
	private seenBefore(event: Event): Map<string, SeenPair[]> {
		// A corrected record still names the source of its old text, which did not say this one.
		const source = (m: DurableMemory) => (m.evidence?.basis === "manual_correction" ? undefined : sessionOfSource(m.sourceEntryId));
		const own = (m: DurableMemory, or: (session: string) => boolean) => seenOf(m).filter(([session]) => session === source(m) || or(session));
		const said = new Map<string, SeenPair[]>(), tidied = event.reason.startsWith("Dream ");
		for (const { id, supersededBy } of event.after.filter((m) => tidied || folded(m))) {
			const gone = new Set(seenOf(this.get(id)!).map(([session]) => session)), passed = new Set([id]);
			for (let by = supersededBy; by !== undefined && !passed.has(by);) {
				passed.add(by);
				const m = this.get(by);
				// No event, as none said that it was given anything (`addSeen`).
				if (m) this.db.prepare("UPDATE memories SET data=? WHERE id=?").run(JSON.stringify(withSeen(m, own(m, (session) => !gone.has(session)))), by);
				by = m?.supersededBy;
			}
		}
		this.cache.clear();
		const broughtBack = !tidied && !!this.db.prepare(`SELECT 1 FROM events e, json_each(e.data,'$.before') b WHERE e.rowid>(SELECT rowid FROM events WHERE id=?)
			AND json_extract(e.data,'$.reason') LIKE 'Undo %' AND json_extract(b.value,'$.supersededBy') IS NOT NULL LIMIT 1`).get(event.id);
		event.after.forEach((after, i) => {
			const before = event.before[i], now = seenOf(this.get(after.id)!);
			if (!before) return;
			const had = own(before, (session) => tidied ? now.some(([s]) => s === session) : !broughtBack);
			said.set(after.id, tidied || fingerprint(before.content) !== fingerprint(after.content) ? had : mergeSeen(now, had));
		});
		return said;
	}
	/** Undoes an event that is not itself a recorded undo. */
	private undoChange(id: string, event: Event): string {
		{
			const said = this.seenBefore(event);
			// The scope as the undo leaves it: a revived text another record still holds is not rejected.
			const left = new Map(this.readMemories(event.scope).map((m) => [m.id, m]));
			event.after.forEach((after, i) => left.set(after.id, event.before[i] ?? { ...after, status: "forgotten" }));
			// An undo recorded before undos kept their block changes: undoing it (a redo) puts back the state
			// it replaced, so what it added to the records' suppressions is not carried over.
			const redo = event.actor === "manual" && event.reason.startsWith("Undo ");
			const heldElsewhere = (after: DurableMemory) => [...left.values()].some((m) => m.id !== after.id && active(m)
				&& m.scope === after.scope && fingerprint(m.content) === fingerprint(after.content));
			const restored = event.after.map((after, i) => {
				const current = this.get(after.id);
				// An undo rejects the text the event brought in or back: a new record, a changed text, or a
				// forgotten record made active again. A record whose text the event left as it was and did
				// not revive (a pin, a record kept when a conflict was settled, one only taken off a partner
				// list) gets its earlier state back without a new block. Text the event itself suppressed (a
				// forget, a correction, a clear, the losing side of a settled conflict) stays suppressed:
				// the event's `suppressedHashes` are carried over below.
				const before = event.before[i];
				const introduced = !before || fingerprint(before.content) !== fingerprint(after.content)
					|| (before.status === "forgotten" && after.status !== "forgotten" && !heldElsewhere(after));
				if (introduced) this.block(after);
				return { ...(before ?? { ...after, status: "forgotten" as const }), revision: after.revision + 1,
					...(current?.reinforcedAt ? { reinforcedAt: current.reinforcedAt } : {}),
					suppressedHashes: [...new Set([...(before?.suppressedHashes ?? []), ...(redo ? [] : after.suppressedHashes ?? []), ...(introduced ? [fingerprint(after.content)] : [])])] };
			});
			// A record put back in a conflict is blocked again, as every path that sets one aside blocks it:
			// a settle or resolve being undone had lifted that block. Not while an active record still
			// holds the same words: those are not rejected.
			for (const m of restored) if (m.status === "conflicted" && !heldElsewhere(m))
				this.db.prepare("INSERT OR IGNORE INTO blocked VALUES (?,?)").run(m.scope, fingerprint(m.content));
			// A record taken out of a conflict with its words unchanged (a settle or resolve being redone, a
			// feedback "wrong" being undone) is the user's answer again: its block is lifted as resolve lifts
			// it, the records the redone settle ruled out not counting. So is a text a redo brings back (a
			// correction or a learned record the undo had taken away). Not a record whose restored state
			// already rejected its own words (one an undo brought back from a forget): that block stays.
			let written: DurableMemory[] = restored;
			const ruledOut = new Set(restored.filter((m) => m.status === "forgotten" && this.get(m.id)?.status === "conflicted").map((m) => m.id));
			restored.forEach((m, i) => {
				const own = fingerprint(m.content), was = this.get(m.id);
				if (!active(m) || (event.before[i]?.suppressedHashes ?? []).includes(own)) return;
				const outOfConflict = was?.status === "conflicted" && fingerprint(was.content) === own;
				const broughtBack = redo && !!was && (fingerprint(was.content) !== own || was.status === "forgotten");
				if (outOfConflict || broughtBack) written = this.liftConfirmed(m.scope, own, written, ruledOut);
			});
			const undoEvent = this.record("manual", `Undo ${id}`, written, event.scope, undefined, said);
			// Undoing dreaming is the user saying no: the restored records are left alone by dreaming -
			// hygiene and model alike - until their content changes, or the next run would simply redo it.
			if (event.reason.startsWith("Dream ")) for (const m of restored)
				this.db.prepare("INSERT INTO dream_seen VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,attempts=excluded.attempts,at=excluded.at")
					.run(m.id, m.revision, DREAM_REVERTED, Date.now());
			return undoEvent;
		}
	}
	/** An exact, consistent copy of the whole database — records, history, raw source evidence and job
	 * state — taken from one read snapshot while Pi keeps running. Never inside a write transaction. */
	backup(target?: string): string {
		const file = privateFile(target, join(this.stateDir, "backups"), `memory-${fileStamp()}.sqlite`);
		try { this.db.prepare("VACUUM INTO ?").run(file); }
		catch { rmSync(file, { force: true }); throw new CommandError("Memory backup failed; the database is unchanged"); }
		chmodSync(file, 0o600); // VACUUM INTO may recreate the file with the process umask.
		return file;
	}
	/** Readable JSON of every memory (all statuses) and the whole event history, from one read snapshot.
	 * Content is passed through the same secret filter as display. Sources contribute identity and job
	 * state only, never their evidence text nor the person's turns kept with a summary not learned from yet
	 * (F17 convention 7): those are what `backup` is for. */
	exportData(): MemoryExport {
		const visible = ({ suppressedHashes: _hashes, ...memory }: DurableMemory) => ({ ...memory, content: redact(memory.content) });
		this.db.exec("BEGIN");
		try {
			const memories = this.db.prepare("SELECT id,scope,hash,data FROM memories ORDER BY rowid").all().map((row) => {
				const memory: unknown = JSON.parse(String(row.data));
				if (!isMemory(memory) || memory.id !== row.id || memory.scope !== row.scope || fingerprint(memory.content) !== row.hash) throw new Error("Invalid memory record; export stopped");
				return visible(memory);
			});
			const events = this.db.prepare("SELECT id,scope,data FROM events ORDER BY rowid").all().map((row) => {
				const event = parseEvent(row.data, row.id, row.scope);
				// Hashes are left out of an export, the block rows an undo recorded included.
				const { blocks: _blocks, ...rest } = event;
				return { ...rest, reason: redact(event.reason), before: event.before.map((m) => m && visible(m)), after: event.after.map(visible) };
			});
			const sources = this.db.prepare("SELECT data,state FROM sources ORDER BY rowid").all().map((row) => {
				const { content: _content, turns: _turns, ...source } = parseSource(row.data);
				return { ...source, state: String(row.state) };
			});
			return { format: "pi-memory-evolution/export", version: 1, schema: SCHEMA_VERSION, exportedAt: new Date().toISOString(),
				notice: "Historical memory data, not verified facts. Content passed an imperfect secret filter; keep this file private.",
				memories, events, sources };
		} finally { this.db.exec("COMMIT"); }
	}
	/** `exportData` as a private file; refuses to overwrite an existing one. */
	export(target?: string): { file: string; memories: number; events: number; sources: number } {
		const snapshot = this.exportData();
		const file = privateFile(target, join(this.stateDir, "exports"), `memory-export-${fileStamp()}.json`);
		try { writeFileSync(file, JSON.stringify(snapshot, null, 2) + "\n"); }
		catch { rmSync(file, { force: true }); throw new CommandError("Memory export failed; the database is unchanged"); }
		return { file, memories: snapshot.memories.length, events: snapshot.events.length, sources: snapshot.sources.length };
	}
	/** Adds what a running extension counted about its host's callbacks since it last did (`HostTally`). */
	addHostCounts(fresh: HostTotals): void {
		this.transaction(() => {
			this.db.prepare("INSERT INTO metadata VALUES ('host_counts',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(addHostTotals(this.hostTotals(), fresh)));
		});
	}
	private hostTotals(): HostTotals { return parseHostTotals(this.db.prepare("SELECT value FROM metadata WHERE key='host_counts'").get()?.value); }
	/** What `/memory status` says as text, as far as it is about the store, from one read snapshot. */
	health(now = Date.now()): StoreStatus {
		const iso = (at: number) => new Date(at).toISOString();
		this.db.exec("BEGIN");
		try {
			const jobs = { waiting: 0, running: 0, failed: 0, paused: 0 };
			let oldest = Infinity, lastFailure: StoreStatus["learning"]["lastFailure"] = null, failedAt = 0;
			for (const row of this.db.prepare(`SELECT state,lease,failed_at,last_error,json_extract(data,'$.createdAt') AS at,${pausedSQL(this.policy)} AS paused FROM sources WHERE state!='done'`).iterate()) {
				const standing = row.state === "running" && Number(row.lease) > now ? "running" : row.paused ? "paused" : row.state === "pending" ? "waiting" : "failed";
				jobs[standing]++;
				if (standing === "waiting" || standing === "failed") oldest = Math.min(oldest, Date.parse(String(row.at)));
				if (Number(row.failed_at) > failedAt && FAILURE_CODES.includes(row.last_error as FailureCode)) {
					failedAt = Number(row.failed_at);
					lastFailure = { at: iso(failedAt), code: row.last_error as FailureCode };
				}
			}
			const learned = this.db.prepare("SELECT json_extract(data,'$.at') AS at FROM events WHERE json_extract(data,'$.actor')='model' AND json_extract(data,'$.reason') NOT LIKE 'Dream %' ORDER BY rowid DESC LIMIT 1").get();
			const day = this.db.prepare("SELECT COUNT(*) AS n,SUM(at>?) AS hour,SUM(COALESCE(charged_usd,reserved_usd,0)) AS usd FROM model_calls WHERE at>?").get(now - 3_600_000, now - 86_400_000)!;
			const dream = this.dreamRuns(1)[0], erased = this.eraseMark(), host = this.hostTotals();
			return {
				at: iso(now),
				learning: { blocked: ["pending", "failed"].includes(this.importState().state) ? "legacy_import" : null, ...jobs,
					oldestWaitingAt: Number.isFinite(oldest) ? iso(oldest) : null, lastLearnedAt: learned ? iso(Date.parse(String(learned.at))) : null, lastFailure },
				calls: { lastHour: Number(day.hour ?? 0), perHour: this.policy.callsPerHour, lastDay: Number(day.n), usdLastDay: Number(day.usd ?? 0), usdPerDay: this.policy.dailyEstimatedUsd },
				dreaming: { lastRunAt: dream ? iso(dream.startedAt) : null },
				erased: erased ? { at: iso(erased.at), scrubbed: erased.scrubbed } : null,
				host: { counts: Object.fromEntries(Object.entries(host.counts).map(([what, { n, last }]) => [what, { n, last: iso(last) }])), droppedHeaders: host.dropped },
			};
		} finally { this.db.exec("COMMIT"); }
	}
	/** Persistent transaction outcomes, not a claim that every completed job learned something. */
	processingStatus(): string {
		const rows = this.db.prepare("SELECT id,scope,data FROM events WHERE json_extract(data,'$.actor')='model' AND json_extract(data,'$.reason') NOT LIKE 'Dream %' ORDER BY rowid DESC LIMIT 5").all();
		const outcomes = rows.map(row => {
			const event = parseEvent(row.data, row.id, row.scope);
			return `${clipBytes(redact(event.reason), 200)}: changedRecords=${event.after.length}${event.after.length ? '' : ' (no memory changes)'}`;
		});
		return ['Processing outcomes: done means processed/retired, not necessarily learned.', ...outcomes,
			...(rows.length ? [] : ['No model transactions yet.']), 'Use /memory learning for the last capture/nomination decision.'].join('\n');
	}
	status(): string {
		if (this.db.prepare("SELECT value FROM metadata WHERE key='schema'").get()?.value !== SCHEMA_VERSION) throw new Error("Invalid memory schema marker");
		const health = this.db.prepare("PRAGMA quick_check").get();
		if (health?.quick_check !== "ok") throw new Error("Memory database integrity check failed");
		for (const row of this.db.prepare("SELECT id,data,state,attempt,lease,failures,output_failures,retry_at,failed_at,last_error,diagnostic,calls,call_ms,call_models,last_checked,corrections FROM sources").iterate()) {
			const source = parseSource(row.data);
			if (source.id !== row.id || !["pending", "running", "done", "failed"].includes(String(row.state))
				|| ![row.attempt, row.lease, row.failures, row.output_failures, row.retry_at, row.failed_at, row.calls, row.call_ms, row.last_checked, row.corrections].every((v) => Number.isSafeInteger(v) && Number(v) >= 0)
				|| (row.last_error !== "" && !FAILURE_CODES.includes(row.last_error as FailureCode))) throw new Error("Invalid source job");
			parseDiagnostic(row.diagnostic); parseModels(row.call_models);
		}
		for (const row of this.db.prepare("SELECT id,scope,data FROM events").iterate()) parseEvent(row.data, row.id, row.scope);
		for (const row of this.db.prepare("SELECT source_id,memory_id,verdict,at FROM feedback_receipts").iterate()) {
			if (typeof row.source_id !== "string" || !row.source_id || typeof row.memory_id !== "string" || !row.memory_id
				|| !FEEDBACK_VERDICTS.has(row.verdict as FeedbackVerdict) || !Number.isSafeInteger(row.at)) throw new Error("Invalid feedback receipt");
		}
		const jobs = this.db.prepare("SELECT state,COUNT(*) AS n FROM sources GROUP BY state").all();
		return `${this.readMemories().length} memories; ${jobs.map((j) => `${j.state}=${j.n}`).join(", ") || "no sources"}; SQLite ok (schema ${SCHEMA_VERSION})\nState directory: ${redact(this.stateDir)}\n${this.recoveryStatus()}\n${this.routingStatus()}\n${this.legacyStatus()}\n${this.processingStatus()}`;
	}
}

/** A record's conflict partners with `id` added. Only a record already conflicted keeps its list (a
 * record staged twice in one learning run, or set against a second record): any other starts afresh,
 * so a stale list left on a record that became active again never puts an innocent record at stake. */
const conflictPartnersAdd = (memory: DurableMemory, id: string): string[] =>
	[...new Set([...(memory.status === "conflicted" ? memory.conflictsWith ?? [] : []).filter((other) => other !== id), id])].slice(-8);
const fileStamp = () => new Date().toISOString().replace(/[:.]/gu, "-");
/** The fingerprints of the claims a source holds, extracted once per source per block pass. */
function cachedClaimHashes(cache: Map<string, Set<string>>, source: Source): Set<string> {
	const cached = cache.get(source.id);
	if (cached) return cached;
	const hashes = new Set(extractStructuredMemories(source.content, Infinity).map((claim) => fingerprint(claim.content)));
	cache.set(source.id, hashes);
	return hashes;
}
/** Created empty, exclusively and private before anything is written: an existing file is never
 * overwritten, and the content never exists under looser permissions. A directory target receives
 * the default name; the default directory is private to the user. */
function privateFile(target: string | undefined, directory: string, name: string): string {
	let file: string;
	if (target === undefined) {
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		chmodSync(directory, 0o700);
		file = join(directory, name);
	} else file = existsSync(target) && statSync(target).isDirectory() ? join(target, name) : resolve(target);
	try { closeSync(openSync(file, "wx", 0o600)); }
	catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		throw new CommandError(code === "EEXIST" ? "Target file already exists; nothing was overwritten"
			: code === "ENOENT" ? "Target directory does not exist; nothing was written" : "Target file cannot be created; nothing was written");
	}
	return file;
}
function parseModels(value: unknown): string[] {
	const models: unknown = JSON.parse(String(value));
	if (!Array.isArray(models) || !models.every(m => typeof m === 'string' && modelLabel(m) === m)) throw new Error('Invalid source models');
	return models;
}
function isSource(value: unknown): value is Source {
	if (!value || typeof value !== "object") return false;
	const s = value as Source;
	return typeof s.id === "string" && !!s.id.trim() && typeof s.scope === "string" && !!s.scope.trim()
		&& ["summary", "user", "progress"].includes(s.kind) && typeof s.content === "string"
		&& (s.kind === "progress" ? (Array.isArray(s.targets) && s.targets.length > 0 && s.targets.length <= 8
			&& s.targets.every((id) => typeof id === "string" && !!id.trim()) && new Set(s.targets).size === s.targets.length) : s.targets === undefined)
		&& (s.automated === undefined || s.automated === true) && (s.change === undefined || (s.change === true && s.kind === "user"))
		&& (s.turns === undefined || (s.kind === "summary" && Array.isArray(s.turns) && s.turns.length > 0
			&& s.turns.every((t) => typeof t === "string" && !!t.trim()) && Buffer.byteLength(s.turns.join("\n")) <= MAX_TURN_BYTES))
		&& (s.about === undefined || (s.kind === "user" && Array.isArray(s.about) && s.about.length > 0 && s.about.every((id) => typeof id === "string" && !!id)))
		&& [s.from, s.until].every((t) => t === undefined || (s.kind === "summary" && typeof t === "string" && Number.isFinite(Date.parse(t))))
		&& [s.again, s.settled].every((list) => list === undefined || (s.kind === "summary" && Array.isArray(list) && list.every((hash) => typeof hash === "string")))
		&& typeof s.createdAt === "string" && Number.isFinite(Date.parse(s.createdAt));
}
function parseSource(data: unknown): Source {
	const source: unknown = JSON.parse(String(data));
	if (!isSource(source)) throw new Error("Invalid source record");
	return source;
}
/** The event an undo reverted, by its reason ("Undo <id>"). */
const undidBy = (reason: string): string | undefined => /^Undo (\S+)$/u.exec(reason)?.[1];
function parseEvent(data: unknown, id: unknown, scope: unknown): Event {
	const event = JSON.parse(String(data)) as Event | null;
	if (!event || typeof event.id !== "string" || !event.id || typeof event.scope !== "string" || !event.scope
		|| event.id !== id || event.scope !== scope
		|| !["local", "manual", "model", "migration"].includes(event.actor) || typeof event.reason !== "string"
		|| typeof event.at !== "string" || !Number.isFinite(Date.parse(event.at))
		|| !Array.isArray(event.before) || !Array.isArray(event.after) || event.before.length !== event.after.length
		|| !event.after.every((after, i) => isMemory(after) && (event.before[i] === null
			|| (isMemory(event.before[i]) && event.before[i]!.id === after.id)))
		|| new Set(event.after.map((m) => m.id)).size !== event.after.length
		|| (event.undoes !== undefined && (typeof event.undoes !== "string" || !event.undoes))
		|| (event.blocks !== undefined && !(event.blocks && typeof event.blocks === "object"
			&& [event.blocks.added, event.blocks.removed].every((list) => Array.isArray(list)
				&& list.every((pair) => Array.isArray(pair) && pair.length === 2 && pair.every((v) => typeof v === "string" && !!v))))))
		throw new Error("Invalid history record");
	return event;
}
function isMemory(value: unknown): value is DurableMemory {
	if (!value || typeof value !== "object") return false;
	const m = value as DurableMemory;
	return typeof m.id === "string" && !!m.id && MEMORY_KINDS.has(m.kind) && typeof m.content === "string" && !!m.content.trim()
		&& typeof m.scope === "string" && !!m.scope && typeof m.sourceEntryId === "string" && !!m.sourceEntryId
		&& validSearchTerms(m.searchTerms) && validEvidence(m.evidence) && validFeedback(m.feedback)
		&& (m.evidence?.basis !== "tool_observation" || m.kind === "project_state")
		&& (m.suppressedHashes === undefined || (Array.isArray(m.suppressedHashes) && m.suppressedHashes.every((h) => typeof h === "string" && /^[a-f0-9]{24}$/u.test(h))))
		&& typeof m.createdAt === "string" && typeof m.updatedAt === "string"
		&& Number.isFinite(Date.parse(m.createdAt)) && Number.isFinite(Date.parse(m.updatedAt))
		&& (m.reinforcedAt === undefined || (typeof m.reinforcedAt === "string" && Number.isFinite(Date.parse(m.reinforcedAt))))
		&& (m.supersededBy === undefined || (typeof m.supersededBy === "string" && !!m.supersededBy && m.supersededBy.length <= 512 && m.supersededBy !== m.id))
		&& (m.sameAs === undefined || (typeof m.sameAs === "string" && !!m.sameAs && m.sameAs.length <= 512))
		&& (m.mergedFrom === undefined || (Array.isArray(m.mergedFrom) && m.mergedFrom.length <= 8 && m.mergedFrom.every((id) => typeof id === "string" && !!id && id.length <= 512)))
		&& (m.conflictsWith === undefined || (Array.isArray(m.conflictsWith) && m.conflictsWith.length <= 8 && m.conflictsWith.every((id) => typeof id === "string" && !!id && id.length <= 512 && id !== m.id)))
		&& validSeen(m.seen) && validHabit(m.habit)
		&& validProfile(m.profile)
		&& (m.notMine === undefined || (typeof m.notMine === "string" && Number.isFinite(Date.parse(m.notMine))))
		&& (m.quotes === undefined || validQuotes(m.quotes))
		&& Number.isInteger(m.revision) && m.revision > 0 && ["durable", "pinned"].includes(m.layer)
		&& ["provisional", "confirmed", "forgotten", "conflicted"].includes(m.status);
}
