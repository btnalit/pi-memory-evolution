import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync, realpathSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { Type } from "typebox";
import { memoryQuality, type FeedbackVerdict } from "./memory/quality.ts";
import { feedbackCue } from "./memory/feedback.ts";
import { join, resolve } from "node:path";
import { isSubagentProcess } from "./child-process.ts";
import { MemoryStore, nothingUndone, type DurableMemory, type Learnable, type MemoryAction, type ProfileUndo, type RetryMode } from "./memory/memory-store.ts";
import { ownerOf, parseHabitState } from "./memory/patterns.ts";
import { isPathScope } from "./memory/origin.ts";
import { recallQuery, resolveRecallQuery, retrieveMemories, selectRelevantMemories } from "./memory/retriever.ts";
import { changeOfMind, learningIntent } from "./memory/learning.ts";
import { nominateProgress } from "./memory/progress-targets.ts";
import { recentUserMessages } from "./adapter/session-context.ts";
import { inspectProgress } from "./adapter/progress-observation.ts";
import { buildRuntimeDigest, type DigestLine, type EvidenceWords } from "./injector/digest.ts";
import { recall } from "./memory/recall-tool.ts";
import { inactiveBranch } from "./adapter/branch.ts";
import { ownWordsTail, sessionTail, type OwnWords } from "./adapter/session-tail.ts";
import { earliest, learningTime, newestSummarized, reachesBack, type LearnFrom } from "./adapter/learn-from.ts";
import { evolveRouted, routeCandidates, modelKey } from './memory/scheduler.ts';
import { HeldBack } from './memory/evolution.ts';
import { localityOf } from "./memory/locality.ts";
import { clipBytes, fingerprint, redact } from "./memory/privacy.ts";
import { MAX_PROGRAM_MESSAGES, messageKey } from "./memory/program-messages.ts";
import { completeMemory, HEADER_VALUE, isReservedHeader, RESERVED_HEADER_PREFIXES, RESERVED_HEADERS, type CompleteMemory, type UsageSink } from "./adapter/pi-api.ts";
import { NOTICE_COOLDOWN_MS, RECOVERY_POLL_MS, ROUTE_CODES, EvolutionError, failureCode } from "./memory/recovery.ts";
import { modelLabel } from './memory/diagnostics.ts';
import { INVALID_POLICY_MESSAGE } from './memory/routing-policy.ts';
import { archiveLegacyFiles } from './memory/legacy-files.ts';
import { Overtaken } from './memory/erase.ts';
import { CommandError } from './memory/command-error.ts';
import { hostDreamPolicy, loadDreamPolicy, type DreamPolicy } from './memory/dream-policy.ts';
import { hostRoutingPolicy, type HostRoutingPolicy } from './memory/routing-policy.ts';
import { HostTally } from './memory/host-counts.ts';
import { checkHostScope, promptNormalizer, type NormalizePrompt } from './host-prompt.ts';
import { changedSomething, dreamDue, habitsUnanswered, runDream, summarize, type DreamReport } from './memory/dream.ts';
import { active, planHygiene, selectGroups } from './memory/dream-select.ts';
import { blockOn, residentDropped, residentRows, residentText, takenBack, withoutBlock, type ResidentRow } from './memory/resident.ts';
import { noticeChanges, noticeText, residentNoticeText, type HostNoticeChange } from './memory/profile-notice.ts';
import { awaiting, member, onProbe } from './memory/profile.ts';

export { openMemoryAdmin, provenanceOf, confidenceOf, MemoryAdminError, type MemoryAdmin, type MemoryAdminOptions, type AdminMemory, type AdminMemoryDetail, type AdminEvent, type AdminChange, type AdminQuality, type AdminProfile, type AdminHabit, type AdminProfileMember, type AdminProfileChange, type AdminErased, type AdminSkipped, type AdminStatus, type AdminStillSaid, type MemoryExport, type Provenance } from "./admin.ts";

/** The `kind` of the session usage entries background learning calls are recorded under. */
export const USAGE_KIND = "memory-evolution";

/** Settings for a host that embeds this extension in its own product (docs/embedding.md). A plain Pi
 * install passes none of them, and then behaves exactly as it always has. */
export interface HostOptions {
	/** Where the memory store lives. Default: the `PI_MEMORY_EVOLUTION_DIR` environment variable when
	 * set, else `<Pi agent dir>/agent-suite/memory-evolution`. A relative path is resolved once, at load,
	 * against the working directory; pass an absolute one. An empty string, or one with leading or
	 * trailing whitespace, is refused at load; so is such a value in the environment variable (an empty
	 * variable counts as unset). */
	stateDir?: string;
	/** Host-owned policy. When given, even as `{}`, recovery.json, locality.json and dream.json in the
	 * store directory are never read: these values over the defaults apply, and nothing that can
	 * write the store directory can change them. Invalid values throw when the extension loads. Keys left
	 * out take the host defaults, which differ from the standalone ones in two places: `crossProviderFallback`
	 * is false and `dream.enabled` is false, so a host opts in to sending sources to other models and
	 * to automatic dreaming. `createMemoryEvolution` always sets a host policy, `{}` when none is given. */
	policy?: { routing?: HostRoutingPolicy; dream?: Partial<DreamPolicy> };
	/** The capture origin of everything this extension learns, in place of the working directory: one
	 * fixed value per user of the host, for example their account id. A forgotten or cleared record then
	 * stays blocked from re-learning wherever the user's session runs, and updates reach records from
	 * earlier sessions. It is not a partition: recall still reads the whole store, so each user still
	 * needs a store directory of their own. An opaque label: at most 256 characters, `legacy` is
	 * reserved, it has no leading or trailing spaces, no control, format or line-separator characters
	 * and no unpaired surrogates, and a value that looks like a path (leading `/` or `\`, or a drive
	 * such as `C:\` or `C:/`) is refused, so it is never read as a working directory. Models and their providers see it as `host`,
	 * never the value itself. */
	scope?: string;
	/** Applied to every user message before memory reads it: the recall query, learning, the session
	 * tail and the recent-turn topic. Default for an embedded extension: leading HTML comments, such as
	 * a host's per-turn routing marker, are removed. A function that throws or returns a non-string
	 * falls back to that default. */
	normalizePrompt?: NormalizePrompt;
	/** Receives the recall digest for each prompt instead of the system prompt. When set, the system
	 * prompt is never changed, so a host can keep it stable for prompt caching and place the digest
	 * where it chooses. Called once per prompt, with `text` undefined when nothing applies: for an empty
	 * prompt, when no record matches, and when recall failed. It may return a promise, which is awaited
	 * before the model call for at most 5 seconds. A callback still running after that, or after the
	 * next prompt or shutdown, must not place its text: its `signal` is aborted by then. What the host does with
	 * it, and any error it throws or rejects with, are the host's: the turn goes on without memory. */
	onDigest?: (digest: HostDigest) => unknown;
	/** Receives the resident block, the few lines of the person's profile that apply here, instead of the
	 * system prompt. The block is on only with `policy.dream` `habits` and `resident` both true; until then
	 * `text` is undefined. Called once per prompt, an empty one included, before `onDigest`, each time with
	 * the block as it is to stand now, so a host that missed one is right again at the next. Within a session
	 * lines only leave it. Both callbacks are awaited together, for at most 5 seconds in all, so one that
	 * awaits anything first drops the block it placed before. An error it throws or rejects with leaves the
	 * turn as it is. The lines handed over are not said again in the digest and count as shown to the agent,
	 * so place them. */
	onResident?: (block: HostResident) => unknown;
	/** Narrows what the agent can see. Called only for active records (a forgotten or conflicted one is
	 * never shown, so never handed to the host). A record for which this returns false is left out of the
	 * automatic digest (`use` "digest") and of memory_recall ("recall") as if it were not stored. It
	 * can only remove records, never add or change one. It must be synchronous: a record for which it
	 * throws or returns anything but `true` (a promise included) is left out.
	 * `/memory` commands are the user's own view and are not filtered. */
	filter?: (memory: Readonly<DurableMemory>, use: "digest" | "recall") => boolean;
	/** Which records a background learning request may carry. Beside what is being learned from, such a
	 * request holds the records it may correct: one for which this returns anything but `true`, or throws, is
	 * left out, and is then not corrected by what is learned. Synchronous, as `filter` is, which says
	 * nothing about these requests; pass the same function to both for one rule. Dreaming, which merges
	 * records and looks for habits in them, is not asked about and still sends them. */
	learningFilter?: (memory: Readonly<DurableMemory>) => boolean;
	/** Asked before each background model call of learning and dreaming, which Pi's own request events do not
	 * cover. The call is not sent when this returns `false`, throws, rejects, or has not answered in
	 * `BEFORE_REQUEST_TIMEOUT_MS`. That is no failure: nothing is counted against what waits to be learned, no
	 * other model is tried, and there is no limit to how often it may happen. This process then neither asks nor
	 * sends for `REFUSED_PAUSE_MS`, except for what the person starts with `/memory evolve` or `/memory dream`,
	 * which is asked about there and then. A yes is for this call only, which can still come to nothing. */
	beforeRequest?: (model: NonNullable<ExtensionContext["model"]>, ctx: ExtensionContext, call: BackgroundRequest) => boolean | void | Promise<boolean | void>;
	/** Extra HTTP headers for this extension's own background model calls, so a host can tell them
	 * apart from the user's turns in its gateway or billing. Called once per call with what the call
	 * is for and whose it is (`BackgroundCall`); the foreground conversation is never touched. Names
	 * reserved for credentials, framing or a provider's own protocol (`RESERVED_HEADERS`,
	 * `RESERVED_HEADER_PREFIXES`) are dropped: the provider SDK sets the API key after the tags are
	 * added, and a tag of the same name would replace it, so this list is what keeps credentials
	 * intact. A tag also never replaces a header Pi assembled before it (Pi's session headers, the
	 * model's configured headers): such a tag is skipped. Entries that are not valid header names and
	 * values are dropped, and so is a value longer than `MAX_TAG_VALUE_LENGTH` or a tag past
	 * `MAX_TAGS_LENGTH` for the call in all, so a long tag cannot make the server refuse the call. It must be synchronous; a promise, or a
	 * throw, sends the call without tags: tagging never decides a call. */
	requestHeaders?: (purpose: "learning" | "dreaming", call: BackgroundCall) => Record<string, string>;
	/** Receives everything memory would say to the person unprompted (a change to their profile, what
	 * dreaming tidied, learning that failed or stands paused, a model fallback), instead of Pi's UI, which
	 * is then not used for these and need not be there. The replies to a person's own `/memory` command
	 * are not notices and stay where they are. Nothing waits for it. A notice counts as received when the
	 * call returns, or its promise fulfils, within 5 seconds with anything but `false`; otherwise a
	 * profile change, a dream's result and paused learning are given again at the next session's first
	 * prompt, the others when they happen again. One can come twice (two processes, a late answer), under
	 * the same `id`. */
	onNotice?: (notice: HostNotice) => unknown;
	/** Learn only from what is said from this time on: milliseconds since 1970, an ISO time with its offset,
	 * or a function giving either, asked each time something is about to be kept for learning. A
	 * conversation that began before it is learned from only by what the person types in it since: its
	 * assistant still has the earlier part before it and repeats it. A function that throws, or gives
	 * nothing that names a time, means nothing is kept that time. What was kept before is not affected. */
	learnFrom?: LearnFrom;
	/** Whether to register the `/memory` command. Default true. With `false` there is none, and no notice
	 * or `memory_recall` error names it; `memory_recall` itself stays. */
	commands?: boolean;
}

/** One thing to tell, for `HostOptions.onNotice`. */
export interface HostNotice {
	/** The same when the same notice is given again, so a host can drop one it has. */
	id: string;
	/** `profile`: dreaming changed the person's habits. `dream`: an automatic run changed records.
	 * `learning_failed`: learning from `sourceId` failed, or, without one, another memory operation did;
	 * records are kept, and learning tries again by itself. `learning_paused`: some sources have failed
	 * often enough to rest for longer each time before they are tried again. `fallback`: another model than the session's was used in the background. `fallback_remote`:
	 * one that takes the input from a local model to a hosted one not on the allowed list, said before the
	 * request goes. `host_error`: the host's own code is wrong (its `filter` returned a promise, say); it is
	 * for the host's developer, not for the person. */
	kind: "profile" | "dream" | "learning_failed" | "learning_paused" | "fallback" | "fallback_remote" | "host_error";
	level: "info" | "warning";
	/** For a person to read, in English, with recognized secrets taken out. */
	text: string;
	/** The records it is about, for `profile` and `dream`. */
	ids: string[];
	/** For `profile`: each change, oldest first per place. */
	changes?: HostNoticeChange[];
	/** For `dream`: the run, as `MemoryAdmin.undoDream` takes it. */
	runId?: string;
	/** The captured source learning was at. */
	sourceId?: string;
}
export type { HostNoticeChange, LearnFrom };

/** Whose background model call `HostOptions.requestHeaders` is tagging. */
export interface BackgroundCall {
	/** The Pi session making the call. Learning can run for a source an earlier session captured
	 * (recovery after a restart); `sourceId` then names that session, this the one paying for it. */
	sessionId?: string;
	/** The host's `scope` (for example the user's account id), when it set one. */
	scope?: string;
	/** Learning only: the captured summary, message or tool result being learned from. Dreaming works
	 * over the whole store and has none. */
	sourceId?: string;
}

/** The background model call `HostOptions.beforeRequest` is asked about. */
export interface BackgroundRequest extends BackgroundCall {
	purpose: "learning" | "dreaming";
}

/** The record a host `filter` or `learningFilter` receives (read-only, deep-frozen). */
export type { DurableMemory };

/** One prompt's recall, for `HostOptions.onDigest`. */
export interface HostDigest {
	/** The same text the extension would append to the system prompt; undefined when nothing applies. */
	text: string | undefined;
	/** Full ids of the records the text shows, in order. */
	ids: string[];
	/** The same records, each with the line of the text it stands on, without the line break. Empty when there is no text. */
	lines: { id: string; line: string }[];
	/** The prompt the recall answered, as memory read it (after `normalizePrompt`). */
	prompt: string;
	/** Counts up by one for each digest, starting at 1 each time the extension is loaded (a new
	 * session, or a `/reload` within one), so compare it only with digests of the same load. `signal` alone is enough to tell
	 * whether to place a digest; `seq` lets a host log or order the ones it receives. */
	seq: number;
	/** Aborted once this digest is no longer the one to place: the wait for the callback ran out,
	 * the next prompt started, or the session is shutting down. Check it before placing the text. */
	signal: AbortSignal;
	/** Set when recall failed for this prompt; `text` is then undefined, so the host can drop an
	 * earlier digest rather than keep one that answers another prompt. */
	failed?: true;
}

/** The resident block of one prompt, for `HostOptions.onResident`. */
export interface HostResident {
	/** Exactly what a standalone install puts in the system prompt, its header included; undefined when
	 * there is no block now: the host then drops the one it placed. */
	text: string | undefined;
	/** The text's fingerprint: the same for the same text, in another session or after a restart too. */
	hash: string | undefined;
	/** The text's lines, in order: the habit record's full id, the line, and whether the person said it
	 * outright or it was inferred from their sessions. */
	lines: { id: string; line: string; basis: "explicit" | "inferred" }[];
	/** The same signal as this prompt's digest has (`HostDigest.signal`). Check it before placing the text. */
	signal: AbortSignal;
}
/** The environment variable that moves the store without code; `HostOptions.stateDir` wins over it. */
export const STATE_DIR_ENV = "PI_MEMORY_EVOLUTION_DIR";
/** Set by a standalone Pi running this extension to its own process id, so a Pi it starts (a script or
 * orchestrator calling `pi`, which inherits the environment) knows a program is talking to it. */
export const PARENT_PI_ENV = "PI_MEMORY_EVOLUTION_PID";
/** Set once a session with a UI has started in this process: the person's. On the process, as Pi loads the extension anew
 * for a session another extension opens in it. */
const UI_SEEN: unique symbol = Symbol.for("pi-memory-evolution.person");
const processMarks = globalThis as { [UI_SEEN]?: boolean };
/** How many texts other extensions sent as prompts are remembered per session, to tell them apart from the user's. */
const EXTENSION_TEXTS = 32;
/** How many records shown to the agent are remembered per session, and for how many sessions. */
const SHOWN_IDS = 512, SHOWN_SESSIONS = 16;
/** Records one `/memory notmine` takes: enough for a batch someone found, few enough to read back. */
const MAX_NOT_MINE = 64;
/** Records one `/memory forget` takes, and how many of those left about the same thing its reply shows. */
const MAX_FORGET = 16, MAX_LEFT = 5;
/** An HTTP header name (RFC 9110 token). */
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;
export { isReservedHeader, RESERVED_HEADERS, RESERVED_HEADER_PREFIXES };
/** The longest tag value sent, in characters (one byte each, as fetch sends them). Servers refuse a
 * request whose headers are too large (often 8 KB in all) with 431, so a long tag would fail the call. */
export const MAX_TAG_VALUE_LENGTH = 1024;
/** The most all of one call's tags may take together, names and values counted. */
export const MAX_TAGS_LENGTH = 4096;

/** A store path must be non-empty and carry no surrounding whitespace, which `resolve` would keep as part of a relative name. */
const isPlainPath = (path: string): boolean => path.length > 0 && path.trim() === path;

export interface MemoryEvolutionDependencies extends HostOptions {
	/** Set by `createMemoryEvolution`: the extension runs embedded, with host defaults throughout. */
	host?: boolean;
	env?: NodeJS.ProcessEnv;
	complete?: CompleteMemory;
	/** Test-only: how long a prompt waits for `onResident` and `onDigest` before going on without them, and
	 * how long `onNotice` has to take a notice. */
	onDigestTimeoutMs?: number;
	/** Test-only: how long `beforeRequest` has to answer, and the pause after a no. */
	beforeRequestTimeoutMs?: number;
	refusedPauseMs?: number;
	/** Test-only timing overrides; production uses the bounded recovery policy. */
	timeoutMs?: number;
	pollMs?: number;
	/** Test-only: how long Pi must be idle before dreaming, and how often its trigger is evaluated. */
	dreamIdleMs?: number;
	dreamScanMs?: number;
	/** Test-only: how often background work re-checks a busy host before its model call. */
	idlePollMs?: number;
	/** Test-only: whether stdin and stdout are terminals. Production reads them from the process. */
	tty?: { stdin: boolean; stdout: boolean };
}
/** The answer to `/memory evolve` when the host did not let the call go out. */
const NOT_LET_OUT = "The host application did not let this model call go out, so nothing was learned now. The source keeps waiting.";
/** Dreaming waits for Pi to be idle this long, and evaluates its trigger at most this often. */
const DREAM_IDLE_MS = 5 * 60_000;
const DREAM_SCAN_MS = 10 * 60_000;
/** Told once to the host, the same paused sources are not told again for this long. */
const PAUSED_NOTICE_MS = 90 * 86_400_000;
/** The longest a prompt waits for a host's `onResident` and `onDigest`, together, before the turn goes on
 * without them; and the longest `onNotice` has to take a notice, which nothing waits for. */
export const ON_DIGEST_TIMEOUT_MS = 5_000;
/** How long a background model call waits for the host's `beforeRequest`, and how long this process then makes
 * none when it was not let through. */
export const BEFORE_REQUEST_TIMEOUT_MS = 30_000;
export const REFUSED_PAUSE_MS = 15 * 60_000;
/** Background model calls wait for the host to go idle, re-checking this often. */
const IDLE_POLL_MS = 1_000;
type TurnMessage = Parameters<typeof inspectProgress>[0][number];

/** Capture → automatic memory update → topic-based recall across sessions/directories. */
/** The stand-ins differ by failure, so status shows both orders rather than one list. */
function standIns(ctx: ExtensionContext, store: MemoryStore): string {
	const [primary, ...byRoute] = routeCandidates(ctx, store, 'provider');
	if (!primary) return 'no active model';
	const show = (list: NonNullable<ExtensionContext['model']>[]) => list.length
		? `${list.slice(0, 3).map(modelKey).join(' → ')}${list.length > 3 ? ` (+${list.length - 3} more)` : ''}` : 'none';
	return `${modelKey(primary)} first; if its provider fails: ${show(byRoute)}; if its reply is unusable: ${show(routeCandidates(ctx, store, 'invalid_output').slice(1))}`;
}

/** Every key `createMemoryEvolution` accepts; any other is refused at load. */
const HOST_OPTION_KEYS = ["stateDir", "policy", "scope", "normalizePrompt", "onDigest", "onResident", "filter", "learningFilter", "requestHeaders", "beforeRequest", "onNotice", "commands", "learnFrom"] as const;

/** The extension a host registers instead of the package's default entry, with its own settings:
 * `pi.extensions` (or Pi's SDK) points at a file whose default export is `createMemoryEvolution({...})`. */
export function createMemoryEvolution(options: HostOptions = {}): (pi: ExtensionAPI) => Promise<void> {
	if (options === null || typeof options !== "object" || Array.isArray(options)) throw new Error("createMemoryEvolution takes an options object");
	// A misspelt key such as `statedir` would otherwise go unapplied without a word, and every user
	// would share the default store; refused as checkHostPolicy refuses one inside `policy`.
	const unknown = Object.keys(options).filter((key) => !(HOST_OPTION_KEYS as readonly string[]).includes(key));
	if (unknown.length) throw new Error(`Unknown createMemoryEvolution option: ${unknown.join(", ")} (expected ${HOST_OPTION_KEYS.join(", ")})`);
	// Only the host settings pass through; test-only dependencies cannot be smuggled in.
	const { stateDir, policy, scope, normalizePrompt, onDigest, onResident, filter, learningFilter, requestHeaders, beforeRequest, onNotice, commands, learnFrom } = options;
	// A callback that is not a function would fail on every prompt or hide every record without a word.
	for (const [name, value] of Object.entries({ onDigest, onResident, filter, learningFilter, requestHeaders, beforeRequest, onNotice }))
		if (value !== undefined && typeof value !== "function") throw new Error(`createMemoryEvolution: ${name} must be a function`);
	// `"false"` or `0` would otherwise leave the command in place without a word.
	if (commands !== undefined && typeof commands !== "boolean") throw new Error("createMemoryEvolution: commands must be true or false");
	if (learnFrom !== undefined && typeof learnFrom !== "function" && learningTime(learnFrom) === undefined)
		throw new Error("createMemoryEvolution: learnFrom must be milliseconds since 1970, an ISO time with its offset (2026-12-23T09:00:00Z), or a function giving either");
	return (pi) => memoryEvolution(pi, { host: true, ...(stateDir !== undefined ? { stateDir } : {}), ...(policy !== undefined ? { policy } : {}),
		...(scope !== undefined ? { scope } : {}), ...(normalizePrompt !== undefined ? { normalizePrompt } : {}),
		...(onDigest !== undefined ? { onDigest } : {}), ...(onResident !== undefined ? { onResident } : {}), ...(filter !== undefined ? { filter } : {}), ...(requestHeaders !== undefined ? { requestHeaders } : {}),
		...(learningFilter !== undefined ? { learningFilter } : {}), ...(beforeRequest !== undefined ? { beforeRequest } : {}),
		...(onNotice !== undefined ? { onNotice } : {}), ...(commands !== undefined ? { commands } : {}), ...(learnFrom !== undefined ? { learnFrom } : {}) });
}

/** The host's `policy`, refused at load when it is not an object of `routing` and `dream`: a typo
 * such as `dreams` would otherwise leave the host's setting silently unapplied. */
function checkHostPolicy(policy: unknown): HostOptions["policy"] {
	if (policy === undefined) return undefined;
	if (!policy || typeof policy !== "object" || Array.isArray(policy)) throw new Error("Invalid host policy: expected an object");
	const unknown = Object.keys(policy).filter((key) => key !== "routing" && key !== "dream");
	if (unknown.length) throw new Error(`Invalid host policy: unknown key ${unknown.join(", ")} (expected routing, dream)`);
	return policy as HostOptions["policy"];
}

export default async function memoryEvolution(pi: ExtensionAPI, dependencies: MemoryEvolutionDependencies = {}): Promise<void> {
	const env = dependencies.env ?? process.env;
	if (!pi || typeof pi.on !== "function" || isSubagentProcess(env)) return;
	// A host's policy is checked before anything else: a misconfigured host fails at load, loudly.
	// Embedded (`createMemoryEvolution`), the policy is always the host's: `{}` when none is given, so a
	// host that forgets it still never reads policy files from a directory the agent may write.
	const hostPolicy = checkHostPolicy(dependencies.policy) ?? (dependencies.host ? {} : undefined);
	const hostRouting = hostPolicy ? hostRoutingPolicy(hostPolicy.routing) : undefined;
	const hostDream = hostPolicy ? hostDreamPolicy(hostPolicy.dream) : undefined;
	const hostScope = dependencies.scope !== undefined ? checkHostScope(dependencies.scope) : undefined;
	const hosted = dependencies.host === true || hostPolicy !== undefined || hostScope !== undefined || dependencies.normalizePrompt !== undefined
		|| dependencies.onDigest !== undefined || dependencies.onResident !== undefined || dependencies.filter !== undefined || dependencies.requestHeaders !== undefined
		|| dependencies.onNotice !== undefined || dependencies.commands !== undefined || dependencies.learnFrom !== undefined
		|| dependencies.learningFilter !== undefined || dependencies.beforeRequest !== undefined;
	const { onNotice } = dependencies, commands = dependencies.commands !== false;
	/** Advice that names a `/memory` command, left out when there is none. */
	const advice = (text: string): string => (commands ? ` ${text}` : "");
	// Who is talking (Phase 3, part 1). Only a person's own words become user statements, and only a
	// person's sessions count toward a habit. Three things are a program, never the user: a prompt
	// another extension sent (input source `extension`); a Pi started by another Pi (the parent's
	// marker in the inherited environment); and a print or JSON run with neither stdin nor stdout a
	// terminal (a script), or in a process where a session with a UI has started: an extension opened it there
	// through Pi's SDK, a subagent for one, and the terminal is the other session's. An embedded host is
	// exempt from the last two: Pi's SDK reports its sessions as print mode and a server has no terminal, yet
	// every prompt there is its user's.
	const tty = dependencies.tty ?? { stdin: process.stdin.isTTY === true, stdout: process.stdout.isTTY === true };
	const startedByPi = !hosted && ((): boolean => {
		const mine = String(process.pid), seen = env[PARENT_PI_ENV];
		if (seen && seen !== mine) return true;
		env[PARENT_PI_ENV] = mine;
		return false;
	})();
	const programProcess = (ctx: ExtensionContext): boolean => {
		if (hosted) return false;
		if (startedByPi) return true;
		// A host that does not report `mode`: of Pi's modes only print has no UI.
		const mode = (ctx as { mode?: string }).mode;
		const scripted = mode !== undefined ? mode === "print" || mode === "json" : ctx.hasUI === false;
		return scripted && (processMarks[UI_SEEN] === true || (!tty.stdin && !tty.stdout));
	};
	/** Sessions this process saw a prompt for, since when, whether any of those came from the user, and the
	 * (normalized) texts other extensions sent there, with the time, not yet seen as a message. A Pi without
	 * the `input` event leaves this empty. */
	const voices = new Map<string, { from: number; human: boolean; sent: { text: string; at: number }[] }>();
	/** The messages matched to one of those, by `messageKey`. The store has them too, for the processes after
	 * this one (`programMessages`); here they are known even if it could not be written. */
	const theirs = new Set<string>();
	const sessionOf = (ctx: ExtensionContext): string | undefined => { try { return ctx.sessionManager.getSessionId(); } catch { return undefined; } };
	/** Records this process showed the agent in each session, by the digest or memory_recall: a later
	 * summary of that session saying one again is the agent's echo, not the person saying it again, so it
	 * adds no session to the record's habit count (memory-store `restate`). Kept in memory only. */
	const shownIn = new Map<string, Set<string>>();
	const noteShown = (ctx: ExtensionContext, ids: Iterable<string>): void => {
		const session = sessionOf(ctx);
		if (!session) return;
		const set = shownIn.get(session) ?? new Set<string>();
		shownIn.delete(session); shownIn.set(session, set);
		for (const id of ids) { set.delete(id); set.add(id); }
		for (const id of set) { if (set.size <= SHOWN_IDS) break; set.delete(id); }
		for (const key of shownIn.keys()) { if (shownIn.size <= SHOWN_SESSIONS) break; shownIn.delete(key); }
	};
	const shownTo = (ctx: ExtensionContext): Iterable<string> => shownIn.get(sessionOf(ctx) ?? "") ?? [];
	/** The user messages of this session's branch, oldest first; none where the host cannot show it. */
	const userMessages = (ctx: ExtensionContext): { id: string; text: string; at: number }[] => {
		const manager = ctx.sessionManager as { getBranch?: () => { id: string; type: string; message?: { role?: string; content?: unknown; timestamp?: number } }[] };
		if (typeof manager.getBranch !== "function") return [];
		return manager.getBranch().filter((e) => e.type === "message" && e.message?.role === "user")
			.map(({ id, message }) => ({ id, text: normalize(userText(message!.content)).trim(), at: Number(message!.timestamp) }));
	};
	/** A session nobody typed in: a program's run, or one only programs and other extensions prompted. Its
	 * summaries are still learned from, but never count as the user's habits. What was said before this
	 * process saw a prompt here, the messages themselves tell; one older than what is known of them tells nothing. */
	const automated = (ctx: ExtensionContext): boolean => {
		if (programProcess(ctx)) return true;
		const voice = voices.get(sessionOf(ctx) ?? "");
		if (voice?.human) return false;
		let sent = !!voice;
		try {
			for (const { text, at } of userMessages(ctx)) {
				if (voice && at >= voice.from) break;
				if (sentByProgram(ctx, text, at)) sent = true;
				else if (at >= getStore().programMessages().since) return false;
			}
		} catch { /* as far as this process knows */ }
		return sent;
	};
	/** Whether the host can give a session's own turns (its branch): the resident block needs them (F17 convention 5). */
	const hasTurns = (ctx: ExtensionContext): boolean => {
		try { return typeof (ctx.sessionManager as { getBranch?: unknown }).getBranch === "function"; } catch { return false; }
	};
	/** What the person typed in this session, oldest first: the branch's user messages, not a program's
	 * prompts, not what another extension sent, not typed commands. With `since`, only what they typed from then on. */
	const ownWords = (ctx: ExtensionContext, since?: number): OwnWords[] => {
		if (programProcess(ctx)) return [];
		try {
			return userMessages(ctx).filter(({ text, at }) => text && !/^\/[^\s/]+(?:\s|$)/u.test(text) && !sentByProgram(ctx, text, at))
				.map(({ id, text, at }) => ({ entry: id, text, at })).filter((w) => since === undefined || w.at >= since);
		} catch { return []; }
	};
	/** The same, for checking learning's quotes (F17 conventions 3, 7). The store keeps them only for a
	 * session that showed the block, redacted and bounded. */
	const personTurns = (ctx: ExtensionContext, since?: number): string[] => ownWords(ctx, since).map((w) => w.text);
	/** Whether no person typed a user message: another extension sent it, or a program did in a run before this
	 * one. Each text an extension sends is one message, made after it was sent, so the same words typed by the
	 * user, before or after, are still theirs. Pi may put a note on its images below the text. */
	const sentByProgram = (ctx: ExtensionContext, text: string, at: number): boolean => {
		const key = messageKey(text, at);
		if (theirs.has(key)) return true;
		const sent = voices.get(sessionOf(ctx) ?? "")?.sent ?? [], said = text.trim();
		const index = sent.findIndex((s) => at >= s.at && (said === s.text || said.startsWith(`${s.text}\n\n[Image`.trimStart())));
		if (index < 0) return getStore().programMessages().sent.has(key);
		sent.splice(index, 1);
		theirs.add(key);
		for (const old of theirs) { if (theirs.size <= MAX_PROGRAM_MESSAGES) break; theirs.delete(old); }
		try { getStore().noteProgramMessage(key, at); } catch (error) { report(ctx, error); }
		return true;
	};
	// How the digest and memory_recall word evidence: a host gets provenance words it can show its
	// user (`inferred/local`); a standalone install keeps the 0.12.x basis words (`summary/local`).
	const evidenceWords: EvidenceWords = hosted ? "provenance" : "basis";
	/** What went wrong with the host's callbacks, for `/memory status` and, saved at each turn's end, `MemoryAdmin.status`. */
	const tally = new HostTally();
	const hostNormalize = promptNormalizer(hosted, dependencies.normalizePrompt, () => { tally.add("normalizePromptFailed"); });
	// A host that was handed the resident block may join it to the person's message; its lines are not their words.
	const normalize: NormalizePrompt = dependencies.onResident ? (text) => hostNormalize(withoutBlock(text)) : hostNormalize;
	/** Where a capture is filed: the host's fixed origin, else the session's working directory. */
	const scopeOf = (ctx: ExtensionContext): string => hostScope ?? cwdScope(ctx);
	const dreamPolicy = (): { policy: DreamPolicy; error?: string; warning?: string } => hostDream ? { policy: { ...hostDream } } : loadDreamPolicy(stateDir);
	// Resolve Pi's public path only in the host, not in isolated dependency-injected tests.
	// An empty or space-padded path would open the store under the process's working directory, inside the
	// agent's reach: `resolve(' /srv/x')` is `<cwd>/ /srv/x`. Refuse both, from the option and the variable.
	if (dependencies.stateDir !== undefined && (typeof dependencies.stateDir !== "string" || !isPlainPath(dependencies.stateDir)))
		throw new Error("Invalid stateDir: expected a non-empty path with no leading or trailing spaces");
	const fromEnv = env[STATE_DIR_ENV];
	if (dependencies.stateDir === undefined && fromEnv && !isPlainPath(fromEnv))
		throw new Error(`Invalid ${STATE_DIR_ENV}: expected a non-empty path with no leading or trailing spaces`);
	const stateDir = dependencies.stateDir !== undefined ? resolve(dependencies.stateDir) : (fromEnv ? resolve(fromEnv)
		: join((await import("@earendil-works/pi-coding-agent")).getAgentDir(), "agent-suite", "memory-evolution"));
	let digestSeq = 0;
	/** Aborts the digest a host may still be placing; replaced on each prompt, aborted at shutdown. */
	let currentDigest: AbortController | undefined;
	/** Whether the host's filter lets a record (a frozen copy) through: `true` and nothing else. */
	const hostKeeps = (which: "filter" | "learningFilter", ask: () => unknown, ctx: ExtensionContext): boolean => {
		try {
			const kept = ask();
			// An async filter is a host mistake; its promise must not reject unhandled and end the process.
			if (typeof (kept as { then?: unknown } | null)?.then === "function") {
				(kept as Promise<unknown>).then(undefined, () => {});
				// The host is told once, and /memory status keeps saying so.
				if (tally.add(`${which}Promise`)) hostError(ctx, which, which === "filter" ? "The host's memory filter returned a promise; each record it did so for is hidden. A filter must return true or false synchronously."
					: "The host's learningFilter returned a promise; each record it did so for is kept out of learning requests. It must return true or false synchronously.");
			}
			return kept === true;
		} catch { tally.add(`${which}Failed`); return false; }
	};
	/** For a host with a `learningFilter`: the records one learning request may carry, asked before the store is
	 * locked for it. A record that is not word for word the one the host saw has no answer, and waits for another request. */
	const learnable = (ctx: ExtensionContext) => (): Learnable => {
		const keep = dependencies.learningFilter!, { frozen } = getStore().snapshot();
		const kept = new Set([...frozen.values()].filter((m) => active(m) && hostKeeps("learningFilter", () => keep(m), ctx)).map((m) => m.id));
		return (m) => isDeepStrictEqual(frozen.get(m.id), m) ? kept.has(m.id) : undefined;
	};
	/** Without the habits of which the person has taken back all that said them, which stay on record until dreaming has been by (K11),
	 * nor those that do not hold in this project (K86). */
	const stillSaidOf = (memories: DurableMemory[], scope: string): DurableMemory[] => {
		if (!memories.some((m) => m.habit)) return memories;
		const byId = new Map(memories.map((m) => [m.id, m])), store = getStore(), notOwn = store.notOwnSessions(), disowned = store.disownedSessions();
		return memories.filter((m) => !m.habit || !takenBack(m, (id) => byId.get(id), notOwn, disowned, scope, memories, (id) => store.putRight(id)));
	};
	/** Every record, and the ones the agent may see for one use: all of them, unless the host filters. */
	const visible = (use: "digest" | "recall", ctx: ExtensionContext): { all: DurableMemory[]; shown: DurableMemory[] } => {
		const keep = dependencies.filter;
		if (!keep) { const all = stillSaidOf(getStore().readMemories(), scopeOf(ctx)); return { all, shown: all }; }
		// Frozen copies of the very records the agent would be shown (one database version): the filter
		// decides, and cannot change what the agent is then shown. They are reused until the next write.
		const { memories, frozen } = getStore().snapshot(), all = stillSaidOf(memories, scopeOf(ctx));
		// Forgotten and conflicted records are never shown; the filter does not see them (a forgotten
		// text stays out of the host's hands), and they stay in for recall's own barriers.
		const shown = all.filter((m) => m.status === "forgotten" || m.status === "conflicted" || hostKeeps("filter", () => keep(frozen.get(m.id)!, use), ctx));
		return { all, shown };
	};
	/** Each session's resident block (resident.ts; design doc, "T7 实现约定"): put together at the
	 * session's first prompt, with the history watermark it was read at, and fixed for the session. Lines
	 * only leave it, when the person turns one down since. No lines while `blockOn` says it is off (both
	 * `habits` and `resident` on, and a place for it to go). Kept in memory only, so a
	 * reload puts it together again. */
	const residentIn = new Map<string, { rows: ResidentRow[]; since: number; probe: boolean }>();
	/** A host that takes the digest itself keeps the system prompt as it is: the block then goes to its `onResident` or nowhere. */
	const blockPlaced = !dependencies.onDigest || !!dependencies.onResident;
	/** After a capture: a member out on probe said again in it is back from the next session (T8 convention 3). */
	const probeAfterCapture = (ctx: ExtensionContext): void => {
		if (!residentIn.get(sessionOf(ctx) ?? "")?.probe) return;
		try { getStore().endProbe(); } catch (error) { report(ctx, error); }
	};
	/** The block as it is fixed for a new session. Whatever fails here is reported and the session keeps the
	 * block it got, an empty one at worst: it is never put together again on a later prompt, where it could
	 * gain lines (T7 convention 3, F14). */
	const freezeResident = (ctx: ExtensionContext): { rows: ResidentRow[]; since: number; probe: boolean } => {
		const { policy } = dreamPolicy();
		const on = blockOn(policy, blockPlaced, hasTurns(ctx)), probe = on && policy.probeEvery > 0;
		const session = sessionOf(ctx);
		// A block that cannot be traced to its session is not shown (F17 convention 1).
		if (!on || !session) return { rows: [], since: 0, probe };
		try {
			const store = getStore();
			// A member out on probe said again since is back from this session on (T8 conventions 3, 4). When
			// that check fails, the block goes by the probe as it is stored.
			if (probe) try { store.endProbe(); } catch (error) { report(ctx, error); }
			const since = store.historyWatermark(), records = store.readMemories();
			const byId = new Map(records.map((m) => [m.id, m]));
			const probing = probe ? new Set(onProbe(store.profileState().state, (id) => byId.get(id)).keys()) : undefined;
			const rows = residentRows({ records, scope: scopeOf(ctx), notOwn: store.notOwnSessions(), disowned: store.disownedSessions(), putRight: (id) => store.putRight(id), ...(probing ? { probing } : {}) });
			// What the block shows is written down before it is shown (F17 convention 1): in this session a
			// summary's word for one of its lines counts only with the person's own. If that cannot be written,
			// the session gets no block (the catch below), never an untraced one.
			store.traceResident(session, rows.map((r) => ({ habit: r.id, pattern: byId.get(r.id)?.habit?.key ?? "" })));
			return { since, probe, rows };
		} catch (error) {
			report(ctx, error);
			if (dependencies.onResident) tally.add("blockUnread");
			return { rows: [], since: 0, probe };
		}
	};
	/** Where a habit can apply in this session: everywhere, and this project when it is one. */
	const placesOf = (scope: string): string[] => (isPathScope(scope) ? ["global", scope] : ["global"]);
	let noticeReset = false;
	/** What a session's first prompt says to the person: once for the store, that their habits now stand in front
	 * of every session (`lines`: this one's; a host tells its own users), and the profile's news. One notification
	 * for both, as Pi shows a second one in a row in place of the first. Without a UI nothing is said or marked
	 * said; to a host the news goes with or without one. */
	const announce = (ctx: ExtensionContext, lines: number): void => {
		if (!onNotice && !ctx.hasUI) return;
		const said: string[] = [];
		try { if (lines && !hosted && getStore().takeResidentNotice()) said.push(residentNoticeText(lines, join(stateDir, "dream.json"))); } catch (error) { report(ctx, error); }
		try { const news = profileNews(ctx); if (news) said.push(news); } catch (error) { report(ctx, error); }
		if (said.length) notify(ctx, said.join("\n"), "info");
	};
	/** What dreaming changed in the profile that applies here since it was last said, once, to the person and
	 * never to the model (T9 conventions 1–5). With habits off nothing is said and nothing is marked said:
	 * turned on again, the first session says the newest lines of what changed meanwhile (T9 convention 3).
	 * A host is given it here, marked said once the host has taken it, and there is nothing left to say. */
	const profileNews = (ctx: ExtensionContext): string | undefined => {
		if (!dreamPolicy().policy.habits) return undefined;
		const scope = scopeOf(ctx), owner = ownerOf(scope), places = placesOf(scope), current = getStore().sinceNow(), taken = current.takeProfileNotices(owner, places, !!onNotice);
		if (taken.reset) noticeReset = true;
		const text = noticeText(taken.clocks, { commands, help: commands && !onNotice });
		if (!text || !onNotice) return text;
		const changes = noticeChanges(taken.clocks);
		// Named by its events: with a newer change added it is another notice, and a host that dropped it by id would miss that one.
		give({ id: `profile:${fingerprint(changes.flatMap((c) => c.eventIds).sort().join(" "))}`, kind: "profile", level: "info", text,
			ids: [...new Set(changes.flatMap((c) => [...c.added, ...c.removed, ...c.moved, ...c.rebased]))], changes }, () => current.profileNoticesTaken(owner, places, taken.top));
		return undefined;
	};
	/** At a session's first prompt, what a host has not taken yet of what does not come up again by itself:
	 * the results of automatic dreams, and learning that stands paused. */
	const announceWaiting = (ctx: ExtensionContext): void => {
		if (!onNotice) return;
		prompted = true;
		try {
			for (const run of getStore().untoldDreamRuns()) announceDream(ctx, run.data as unknown as DreamReport, run.records);
			announcePaused(ctx, true);
		} catch (error) { report(ctx, error); }
	};
	const residentFor = (ctx: ExtensionContext): ResidentRow[] => {
		const session = sessionOf(ctx) ?? "";
		let entry = residentIn.get(session);
		// Most recently used last, as `shownIn`: a session in use is never the one dropped to make room (F12).
		if (entry) { residentIn.delete(session); residentIn.set(session, entry); }
		if (!entry) {
			entry = freezeResident(ctx);
			residentIn.set(session, entry);
			for (const key of residentIn.keys()) { if (residentIn.size <= SHOWN_SESSIONS) break; residentIn.delete(key); }
		} else if (entry.rows.length) {
			// Turned off mid-session: the block is empty from this prompt on, and stays so for the session;
			// turned on again, it waits for the next session (F11, T7 convention 3).
			const { policy } = dreamPolicy();
			if (!blockOn(policy, blockPlaced, hasTurns(ctx))) entry.rows = [];
			else {
				const store = getStore();
				const touched = store.changedByPersonSince(entry.since), scope = scopeOf(ctx);
				// What is filed here matters only where the person changed some of it.
				const here = [...touched].some((id) => { const m = store.memory(id); return m && !m.habit && m.scope === scope; }) ? store.readMemories(scope) : [];
				const dropped = residentDropped(entry.rows, (id) => store.memory(id), touched, scope, store.notOwnSessions(), store.disownedSessions(), here, (id) => store.putRight(id));
				if (dropped.size) entry.rows = entry.rows.filter((r) => !dropped.has(r.id));
			}
		}
		const keep = dependencies.filter;
		if (!keep || !entry.rows.length) return entry.rows;
		// The host's filter is asked again each prompt: what it hides is its own boundary, not a change to the block.
		const { frozen } = getStore().snapshot();
		return entry.rows.filter((r) => { const m = frozen.get(r.id); return !!m && hostKeeps("filter", () => keep(m, "digest"), ctx); });
	};
	/** Gives a host this prompt's block and digest, in that order, and waits for both together. Pi awaits this
	 * before the model call, so a callback that never settles would hold every turn: the wait ends after
	 * ON_DIGEST_TIMEOUT_MS in all, or at shutdown. The turn then goes on, the shared signal is aborted so a late
	 * callback knows not to place anything, and status says so. A callback's own error is the host's: it is
	 * counted, and the turn goes on. */
	const handOver = async (controller: AbortController, calls: readonly (readonly ["onResident" | "onDigest", () => unknown])[]): Promise<void> => {
		const waiting = new Set(calls.map(([name]) => name));
		const settled = Promise.all(calls.map(async ([name, call]) => {
			try { await call(); } catch { if (!controller.signal.aborted) tally.add(`${name}Failed`); }
			waiting.delete(name);
		})).then(() => true);
		let timer: ReturnType<typeof setTimeout> | undefined;
		let onShutdown: (() => void) | undefined;
		try {
			const timedOut = new Promise<false>((done) => {
				timer = setTimeout(() => done(false), dependencies.onDigestTimeoutMs ?? ON_DIGEST_TIMEOUT_MS);
				// Not unref'd: a hung callback must not let the process end mid-turn. Shutdown ends the wait instead.
				onShutdown = () => done(false);
				lifetime.signal.addEventListener("abort", onShutdown, { once: true });
			});
			if (await Promise.race([settled, timedOut])) return;
			controller.abort();
			if (!lifetime.signal.aborted) for (const name of waiting) tally.add(`${name}Timeout`);
		} finally {
			clearTimeout(timer);
			if (onShutdown) lifetime.signal.removeEventListener("abort", onShutdown);
		}
	};
	/** Whose a background call is, as the host is told. */
	const callOf = (ctx: ExtensionContext, sourceId?: string): BackgroundCall => {
		const sessionId = sessionOf(ctx); // no session: left out
		return { ...(sessionId ? { sessionId } : {}), ...(hostScope !== undefined ? { scope: hostScope } : {}), ...(sourceId ? { sourceId } : {}) };
	};
	/** Until when no background call is asked about or sent, after the host did not let one go out. */
	let heldUntil = 0;
	const held = (): boolean => Date.now() < heldUntil;
	/** The host's word on the model calls of one piece of background work (`beforeRequest`). One no ends it: it is
	 * not asked again for the same work, nor, for the pause, about anything the person did not start. */
	const gate = (ctx: ExtensionContext, purpose: BackgroundRequest["purpose"], manual: boolean, signal: AbortSignal, sourceId?: string) => {
		const ask = dependencies.beforeRequest;
		let ahead: string | undefined, refused = false;
		const allow = async (model: NonNullable<ExtensionContext["model"]>): Promise<boolean> => {
			if (!ask) return true;
			if (refused || signal.aborted || (!manual && held())) return false;
			if (ahead === modelKey(model)) { ahead = undefined; return true; }
			let timer: ReturnType<typeof setTimeout> | undefined, onAbort: (() => void) | undefined;
			const answer = async () => (await ask(model, ctx, { purpose, ...callOf(ctx, sourceId) })) !== false;
			try {
				const word = await Promise.race([
					answer().then((yes) => yes || "beforeRequestRefused" as const, () => "beforeRequestFailed" as const),
					new Promise<"beforeRequestTimeout">((done) => { timer = setTimeout(() => done("beforeRequestTimeout"), dependencies.beforeRequestTimeoutMs ?? BEFORE_REQUEST_TIMEOUT_MS); }),
					new Promise<undefined>((done) => { onAbort = () => done(undefined); signal.addEventListener("abort", onAbort, { once: true }); }),
				]);
				if (word === undefined) return false; // cancelled, or the session closed: the host said nothing
				if (word === true) { heldUntil = 0; return true; }
				tally.add(word);
				refused = true;
				heldUntil = Date.now() + (dependencies.refusedPauseMs ?? REFUSED_PAUSE_MS);
				return false;
			} finally { clearTimeout(timer); signal.removeEventListener("abort", onAbort!); }
		};
		return { ...(ask ? { allow } : {}), refused: () => refused,
			/** Asks before the work begins. Its first call to the same model then needs no second question. */
			begin: async (model: NonNullable<ExtensionContext["model"]> | undefined): Promise<boolean> => {
				if (!ask || !model) return true;
				if (!(await allow(model))) return false;
				ahead = modelKey(model);
				return true;
			} };
	};
	/** The model a dream's first call would go to now, if any can be asked. */
	const firstRoute = (ctx: ExtensionContext): NonNullable<ExtensionContext["model"]> | undefined => {
		const current = getStore(), candidates = routeCandidates(ctx, current);
		return (candidates.length ? candidates : ctx.model ? [ctx.model] : []).find((m) => current.routeAvailable(modelKey(m), m.provider));
	};
	/** What the host's `beforeRequest` kept from going out, in /memory status. */
	const gateStatus = (): string => {
		const no = tally.n("beforeRequestRefused"), failed = tally.n("beforeRequestFailed"), late = tally.n("beforeRequestTimeout");
		return no + failed + late ? `\nHost request check: ${no + failed + late} background call(s) not let out (refused ${no}, failed ${failed}, no answer in time ${late})${held() ? `; none is tried again before ${new Date(heldUntil).toISOString()}` : ""}` : "";
	};
	/** The host's tags for one background call, when it asked for any. */
	const tagged = (complete: CompleteMemory, purpose: "learning" | "dreaming", sourceId?: string): CompleteMemory => {
		const tag = dependencies.requestHeaders;
		if (!tag) return complete;
		return (c, prompt, input, s, onUsage, extras) => {
			const headers: Record<string, string> = {};
			try {
				const value: unknown = tag(purpose, callOf(c, sourceId));
				if (typeof (value as { then?: unknown } | null)?.then === "function") {
					// An async callback is a host mistake: the call goes untagged, and its rejection is not left unhandled.
					(value as Promise<unknown>).then(undefined, () => {});
					if (tally.add("requestHeadersPromise")) hostError(c, "requestHeaders", "The host's requestHeaders returned a promise, so background model calls go untagged. It must return headers synchronously.");
				} else if (value && typeof value === "object" && !Array.isArray(value)) {
					// One entry per name whatever its case, the last one winning, as an HTTP client would send it.
					const byName = new Map<string, [string, string]>();
					for (const [k, v] of Object.entries(value)) {
						if (!HEADER_NAME.test(k)) continue;
						const lower = k.toLowerCase();
						// A reserved name is reported even with a value that could not be sent anyway.
						if (isReservedHeader(lower)) { tally.dropped.reserved.add(lower); continue; }
						if (typeof v !== "string" || !HEADER_VALUE.test(v)) continue;
						// Spaces and tabs at either end are trimmed, as fetch trims them: HTTP/2 refuses such a
						// value (RFC 9113 8.2.1), and the AWS SDK signs it trimmed but sends it as given, so on
						// Bedrock it would fail every call.
						byName.delete(lower); byName.set(lower, [k, v.replace(/^[\t ]+|[\t ]+$/gu, "")]);
					}
					// A tag never makes a call fail: one too long for a server's header limit is dropped, as are
					// the ones past the total, in the order the host gave them.
					let used = 0;
					for (const [k, v] of byName.values()) {
						if (v.length > MAX_TAG_VALUE_LENGTH || used + k.length + v.length > MAX_TAGS_LENGTH) { tally.dropped.tooLong.add(k.toLowerCase()); continue; }
						used += k.length + v.length; headers[k] = v;
					}
				}
			} catch { tally.add("requestHeadersFailed"); /* tagging is the host's; it never decides the call */ }
			return complete(c, prompt, input, s, onUsage, { ...extras, headers: { ...headers, ...extras?.headers },
				onSkipped: (names) => { for (const name of names) tally.dropped.present.add(name); extras?.onSkipped?.(names); } });
		};
	};
	let store: MemoryStore | undefined;
	// Embedded, old JSONL ledgers in the store directory are not imported on first open: a file planted
	// there must not become a confirmed memory, nor a malformed one block learning. `/memory import` stays.
	const getStore = (): MemoryStore => {
		if (!store) {
			store = new MemoryStore(stateDir, { ...(hostRouting ? { policy: hostRouting } : {}), ...(hosted ? { legacyImport: false } : {}),
				...(hostScope !== undefined ? { sharedBlocks: true } : {}) });
			erased = store.eraseMark()?.id;
		}
		return store;
	};
	/** The erase this instance goes by (`MemoryStore.erase`, run from the host's page or another process). */
	let erased: string | undefined;
	/** First thing in each event: once the memory was erased, what this instance keeps of it in hand goes too.
	 * A session's block is empty from its next prompt on, and is not put together again. */
	const takeInErase = (): void => {
		if (!store) return; // nothing was read yet
		let mark: string | undefined;
		try { mark = store.eraseMark()?.id; } catch { return; } // what needs the store reports it
		if (mark === erased) return;
		erased = mark;
		for (const entry of residentIn.values()) entry.rows = [];
		shownIn.clear(); pausedGiven.clear(); tally.restart();
		lastRecall = NO_RECALL; lastLearning = NO_LEARNING; lastError = ""; lastErrorSource = undefined;
	};
	const lifetime = new AbortController();
	let work = Promise.resolve();
	let queued = 0;
	// Learning calls this process has queued or started, by source id. A started call has claimed its
	// source, so the source no longer counts as pending; /memory evolve waits for these instead of
	// missing them.
	const learning = new Map<Promise<"completed" | "failed" | "skipped" | "refused">, string>();
	let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
	let lastError = "";
	let lastErrorSource: string | undefined;
	// Bounded, sanitized diagnostics for the last automatic turn; no database/session log.
	const NO_RECALL = "No automatic recall attempt in this extension instance.", NO_LEARNING = "No learning capture attempt in this extension instance.";
	let lastRecall = NO_RECALL, lastLearning = NO_LEARNING;
	let localWarning = false; // Last resort when the store itself is unavailable.
	const notify = (ctx: ExtensionContext, text: string, type: "info" | "warning") => {
		try { ctx.ui.notify(redact(text), type); } catch { /* UI failure does not undo a committed update. */ }
	};
	/** The notices the host has now and has not answered, by id. */
	const giving = new Set<string>();
	/** Gives the host one notice and goes on: nothing waits for it. `taken` runs once the host has it, which it
	 * must say in time; a late yes changes nothing, as the notice may have been given again by then. It writes
	 * through the view the notice was read from (`sinceNow`), so a yes that comes after the memory was erased
	 * changes nothing either: what it was about is gone, and events are counted from 1 again. After
	 * shutdown nothing is marked: the store is closed, and the next session gives it again. */
	const give = (notice: HostNotice, taken?: () => void): void => {
		if (!onNotice || lifetime.signal.aborted || giving.has(notice.id)) return;
		giving.add(notice.id);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<false>((done) => {
			timer = setTimeout(() => done(false), dependencies.onDigestTimeoutMs ?? ON_DIGEST_TIMEOUT_MS);
			timer.unref();
		});
		const answer = async () => (await onNotice({ ...notice, text: redact(notice.text) })) !== false;
		void Promise.race([answer().catch(() => false), late]).then((yes) => {
			clearTimeout(timer);
			giving.delete(notice.id);
			if (!yes) tally.add("onNoticeMissed");
			else if (store) taken?.();
		}).catch(() => { /* could not be marked: given again */ });
	};
	/** Says something of the moment, to the host or in Pi's UI: again only when it happens again and an hour has
	 * passed. `key` is what it is about; a host's id names the hour too, so it does not drop next week's as a repeat. */
	const say = (ctx: ExtensionContext, key: string, notice: Omit<HostNotice, "id" | "ids">, keepMs = NOTICE_COOLDOWN_MS): void => {
		if (!onNotice) { if (ctx.hasUI && getStore().takeNotice(key, Date.now(), keepMs)) notify(ctx, notice.text, notice.level); return; }
		const current = getStore().sinceNow();
		if (!current.noticeTaken(key)) give({ id: noticeId(notice.kind, `${key}:${Math.floor(Date.now() / NOTICE_COOLDOWN_MS)}`), ids: [], ...notice }, () => { current.takeNotice(key, Date.now(), keepMs); });
	};
	const noticeId = (kind: HostNotice["kind"], key: string): string => `${kind}:${fingerprint(key)}`;
	/** The host's own code is wrong. Said once per load. */
	const hostError = (ctx: ExtensionContext, callback: string, text: string): void => {
		if (onNotice) give({ id: `host_error:${callback}`, kind: "host_error", level: "warning", text, ids: [] });
		else notify(ctx, text, "warning");
	};
	// A rejected policy file disables the store itself, so every command fails the same way and the
	// generic advice points at /memory status, which fails identically. Name the file instead.
	const policyFailure = (error: unknown) => error instanceof Error && error.message === INVALID_POLICY_MESSAGE;
	/** What the person can do when the one model `/memory evolve` asked did not answer: it does not go on to
	 * another by itself (docs/recovery.md). Nothing after a refusal or a failure of ours, which no model mends. */
	const askedOnly = (error: unknown, asked: readonly string[]): string =>
		asked.length && ["timeout", "provider", "interrupted", "auth", "quota", "rate_limit", "request", "context_limit", "output_limit", "invalid_output"].includes(failureCode(error))
			? ` Only ${asked.join(", ")} was asked: /memory evolve tries one model.${advice("To try another, choose it in Pi with /model and run the command again.")}` : "";
	const report = (ctx: ExtensionContext, error?: unknown, sourceId?: string, announce = true, asked: readonly string[] = []) => {
		if (error instanceof Overtaken) return;
		// Never expose raw exceptions. Safe rule/path metadata is enough to identify the failed contract.
		const detail = error instanceof EvolutionError ? error.diagnostic : {};
		const reason = detail.reason ? `/${detail.reason}${detail.field ? ` at ${detail.field}` : ''}` : '';
		lastErrorSource = sourceId;
		lastError = policyFailure(error)
			? `Memory is disabled: ${join(stateDir, 'recovery.json')} is invalid. Fix or remove it, then /reload. Records are untouched.`
			: `Memory operation failed (${failureCode(error)}${reason}); local records retained${sourceId && ROUTE_CODES.includes(failureCode(error)) && !asked.length ? ", and learning goes on by itself once calls to that model go through again" : ""}.${askedOnly(error, asked)}${advice("/memory status shows diagnostics, retry times and paused jobs.")}`;
		if (!announce) return;
		const notice = { kind: "learning_failed", level: "warning", text: lastError, ...(sourceId ? { sourceId } : {}) } as const;
		const operation = `operation:${failureCode(error)}:${reason}`;
		try {
			// No way to the model is one thing to tell, once a day, whichever message happens to find out.
			const closed = sourceId && detail.model && ROUTE_CODES.includes(failureCode(error));
			say(ctx, closed ? `closed:${detail.model}:${failureCode(error)}` : sourceId ? getStore().jobNoticeKey(sourceId) : operation, notice, closed ? 24 * NOTICE_COOLDOWN_MS : undefined);
		} catch {
			if (localWarning) return;
			localWarning = true;
			if (onNotice) give({ id: noticeId(notice.kind, operation), ids: [], ...notice });
			else notify(ctx, lastError, 'warning');
		}
	};
	const guard = <T, R>(fn: (event: T, ctx: ExtensionContext) => R | Promise<R>) => async (event: T, ctx: ExtensionContext): Promise<R | undefined> => {
		if (lifetime.signal.aborted) return;
		try { takeInErase(); return await fn(event, ctx); } catch (error) { report(ctx, error); return; }
	};
	// Background calls are real spend by this Pi session; without this, the footer and /session totals
	// silently left them out. Pi 0.85 has no usage entries, so older hosts keep the old behavior. The
	// session is fixed when the attempt starts: a reply arriving after a session switch or shutdown is
	// not charged to whichever session happens to be live by then.
	const sessionUsage = (ctx: ExtensionContext, sourceId: string, label?: string): UsageSink | undefined => {
		if (typeof (pi as { appendUsage?: unknown }).appendUsage !== "function") return undefined;
		let session: string;
		try { session = ctx.sessionManager.getSessionId(); } catch { return undefined; }
		// A source captured in another session (startup or timer recovery) is labeled as such.
		const note = label ?? (sourceId.split(":")[1] === session ? "background learning" : "recovered background learning");
		return ({ provider, model, usage }) => {
			if (lifetime.signal.aborted) return;
			try {
				if (ctx.sessionManager.getSessionId() !== session) return;
				pi.appendUsage({ kind: USAGE_KIND, provider, model, usage, note });
			} catch { /* Accounting never fails or retries a learning call. */ }
		};
	};
	const dreamStatus = (current: MemoryStore): string => {
		const loaded = dreamPolicy();
		if (loaded.error) return `Dreaming: disabled; ${join(stateDir, "dream.json")} is invalid (fix or remove it).`;
		if (!loaded.policy.enabled) return hostDream ? "Dreaming: automatic runs disabled by the host." : "Dreaming: disabled in dream.json.";
		const last = current.dreamRuns(1)[0];
		const due = dreamDue(current, loaded.policy);
		const lastText = last ? `last run ${new Date(last.startedAt).toISOString()} (${last.id}): ${summarize(last.data as unknown as DreamReport)}` : "never run";
		return `Dreaming: ${lastText}; ${due.due ? "due once Pi is idle" : due.why}; about ${current.dreamState().waiting} group(s) waiting.${loaded.warning ? ` dream.json: ${loaded.warning}.` : ""}`;
	};
	/** When the memory was erased, and where learning starts from for a host that says so, in /memory status. */
	const learnFromStatus = (current: MemoryStore): string => {
		const mark = current.eraseMark();
		const line = mark ? `\nMemory erased: ${new Date(mark.at).toISOString()}; nothing said before that is learned again${mark.scrubbed ? "" : ". The database file may still hold old text: another process kept it busy, and the next start tries again"}` : "";
		if (dependencies.learnFrom === undefined) return line;
		const at = hostStart();
		return `${line}\nLearning starts from: ${at === undefined ? "no usable time given by the host, so nothing is kept for learning" : `${at ? new Date(at).toISOString() : "the beginning"} (set by the host)`}`
			+ (tally.n("learnFromFailed") ? `; no usable time ${tally.n("learnFromFailed")} time(s)` : "");
	};
	/** What went wrong handing the host its block, digest and notices, in /memory status. */
	const callbackStatus = (): string => ([["onResident", "resident"], ["onDigest", "digest"]] as const).map(([name, word]) =>
		(tally.n(`${name}Timeout`) ? `\nHost ${word} callback: did not finish within ${(dependencies.onDigestTimeoutMs ?? ON_DIGEST_TIMEOUT_MS) / 1000}s on ${tally.n(`${name}Timeout`)} prompt(s); those turns went on without waiting for it` : "")
		+ (tally.n(`${name}Failed`) ? `\nHost ${word} callback: failed on ${tally.n(`${name}Failed`)} prompt(s); those turns went on` : "")).join("")
		+ (tally.n("onNoticeMissed") ? `\nHost notice callback: ${tally.n("onNoticeMissed")} notice(s) not taken (it failed, answered false, or did not answer within ${(dependencies.onDigestTimeoutMs ?? ON_DIGEST_TIMEOUT_MS) / 1000}s)` : "")
		+ (tally.n("blockUnread") ? `\nResident block: could not be read on ${tally.n("blockUnread")} prompt(s); the host was given none for those` : "");
	/** The profile in /memory status (T9 convention 7): whether habits and the block are on, and where each
	 * clock that applies here stands, with D; this session's block as it was fixed; and, once a session has
	 * shown it, in how many it was, how often its lines came up again there, and how many of those count. */
	const profileStatus = (current: MemoryStore, ctx: ExtensionContext): string => {
		const loaded = dreamPolicy();
		if (loaded.error) return "";
		try {
			const { policy } = loaded, scope = scopeOf(ctx), clocks = current.profileSummary(ownerOf(scope), placesOf(scope));
			const kept = clocks.reduce((n, c) => n + c.stated + c.inferred, 0);
			if (!policy.habits) return `\nProfile: habits off; ${kept} member(s) kept here`;
			const on = blockOn(policy, blockPlaced, hasTurns(ctx));
			const block = on ? `resident block on${dependencies.onResident ? ", handed to the host" : ""}, probe ${policy.probeEvery ? `every ${policy.probeEvery} versions` : "off"}`
				: `resident block off (${!blockPlaced ? "the host takes the digest itself and has no onResident" : policy.resident && !hasTurns(ctx) ? "the host does not give the session's own turns, needed to tell your words from the block's echo" : hostDream ? "set by the host" : "dream.json"})`;
			const lines = [`Profile: habits on; ${block}`];
			for (const c of clocks) lines.push(`Profile ${c.applies === "global" ? "everywhere" : "in this project"}: ${c.version ? `version ${c.version}` : "no version yet"}, ${c.stated + c.inferred} member(s) (${c.stated} stated, ${c.inferred} inferred), ${on ? `${c.waiting} waiting to be said again, ` : ""}${c.probing} out on probe; turned down in the last 8 versions: ${c.turnedDown}`);
			if (on) {
				const entry = residentIn.get(sessionOf(ctx) ?? ""), text = entry ? residentText(entry.rows) : undefined;
				lines.push(entry ? `Resident block this session: ${entry.rows.length} line(s), ${text ? Buffer.byteLength(text) : 0} bytes` : "Resident block this session: not put together yet");
			}
			const so = current.residentTally(ownerOf(scope));
			if (so.shown) lines.push(`Resident block so far: shown in ${so.shown} session(s); a line it showed came up again in the same session ${so.again} time(s), your own words found in ${so.own} of them`);
			if (noticeReset) lines.push("Profile notices: their record could not be read and was reset; earlier changes are in /memory history");
			return `\n${lines.join("\n")}`;
		} catch (error) {
			return `\nProfile: could not be read (${failureCode(error)})`;
		}
	};
	/** /memory profile: the members that apply here, each with how it got in and when it was last said
	 * (Habit.lastAt, T9 convention 8); with the block on, also which are not in it and why. Read only. */
	const profileView = (current: MemoryStore, ctx: ExtensionContext): string => {
		const here = current.profileMembers(scopeOf(ctx)), { policy } = dreamPolicy(), on = blockOn(policy, blockPlaced, hasTurns(ctx));
		// A line that waits for its last check is not in the list, and nothing else here tells why (K21).
		const state = parseHabitState(current.habitState()), owner = ownerOf(scopeOf(ctx));
		const unanswered = policy.habits && (state?.atMost?.[owner] || state?.patterns.some((p) => p.owner === owner && p.check?.asks?.fails))
			? "\nMore may be waiting: no model gave a usable answer when it was asked to check new lines. They are kept and asked about again by themselves, within a week at the latest." : "";
		if (!here.length) return `No profile here yet.${policy.habits ? "" : " Habits are off (dream.json \"habits\")."}${unanswered}`;
		return [`Profile here: ${here.length} member(s). /memory forget <id> takes one out; /memory profile undo [N] [global] undoes a version.`,
			...here.map(({ memory: m, probing }) => `- ${m.id} (${m.profile!.basis === "explicit" ? "stated" : "inferred"}) ${redact(m.content).replace(/\s+/gu, " ").trim()}; applies ${m.profile!.applies === "global" ? "everywhere" : "in this project"}; since version ${m.profile!.version}; last said ${m.habit?.lastAt?.slice(0, 10) ?? "not known"}${on && awaiting(m) ? "; not in the block yet: waiting to be said again" : probing ? `; out on probe${on ? ": not in the block until you say it again" : ""}` : ""}`)].join("\n") + unanswered;
	};
	/** Cross-provider fallback stays on by default and never blocks a route. But a stand-in that takes
	 * learning input off the user's own machine or network, to a hosted model they never listed in
	 * fallbackModels, is said out loud as a warning, once per route pair per notice cooldown, before
	 * the request goes. */
	const leavesHome = (ctx: ExtensionContext, model: NonNullable<ExtensionContext["model"]>): boolean => {
		const primary = ctx.model, store = getStore();
		return !!primary && modelKey(primary) !== modelKey(model) && !store.policy.fallbackModels.includes(modelKey(model))
			&& localityOf(primary, store.policy) === "local" && localityOf(model, store.policy) === "remote";
	};
	const announceRoute = (ctx: ExtensionContext, work: string, sourceId?: string) => (model: NonNullable<ExtensionContext["model"]>) => {
		if (!(onNotice || ctx.hasUI) || !ctx.model || !leavesHome(ctx, model)) return;
		const from = modelKey(ctx.model), to = modelKey(model);
		say(ctx, `fallback-remote:${from}:${to}`, { kind: "fallback_remote", level: "warning", ...(sourceId ? { sourceId } : {}), text: `Memory ${work} is falling back from your local model ${from} to the hosted model ${to}, which fallbackModels does not list, so this ${work === "dreaming" ? "batch of memory records" : "learning input"} goes to that provider. Foreground model unchanged. ${hostRouting ? "Memory routing is set by the host application." : `To keep memory work local, set "crossProviderFallback": false in recovery.json or list the allowed stand-ins in "fallbackModels"; if ${to} runs on your own network, mark it "local" in locality.json.`}${advice("/memory status shows routing.")}` });
	};
	const enqueue = (id: string, ctx: ExtensionContext, retry: RetryMode = false) => {
		queued++;
		const asked: string[] = [];
		let resting = false;
		const task = work.then(async () => {
			try {
				if (lifetime.signal.aborted) return "skipped";
				// Automatic learning is a background model call: it waits until Pi is idle (no retry,
				// compaction or continuation still running) so it never competes with the user's turn.
				// An explicit /memory evolve is the user's request and runs now.
				if (retry !== true) await untilIdle(ctx, lifetime.signal);
				if (lifetime.signal.aborted) return "skipped";
				const contextSignal = ctx.signal;
				// Background recovery is independent of a foreground turn's Esc signal.
				// Undefined in production: the routing policy's ceiling for where each model runs applies.
				const timeoutMs = dependencies.timeoutMs;
				const signal = AbortSignal.any([lifetime.signal, ...(retry !== 'auto' && contextSignal ? [contextSignal] : [])]);
				const primaryModel = ctx.model;
				const primary = primaryModel ? modelKey(primaryModel) : undefined;
				const complete = tagged(dependencies.complete ?? completeMemory, "learning", id);
				const onUsage = sessionUsage(ctx, id), toldRoute = announceRoute(ctx, "learning", id);
				// Bound to now: what it learned from may be erased while the model answers, and must not come back.
				const { allow } = gate(ctx, "learning", retry === true, signal, id);
				resting = !!getStore().routingInfo(id).resting;
				const applied = await evolveRouted(getStore().sinceNow(), id, ctx, signal,
					onUsage ? (c, prompt, input, s) => complete(c, prompt, input, s, onUsage) : complete, retry, timeoutMs,
					{ onSend: (model) => { asked.push(modelKey(model)); toldRoute(model); }, ...(allow ? { allow } : {}), ...(dependencies.learningFilter ? { learnable: learnable(ctx) } : {}) });
				if (!applied) return "skipped";
				probeAfterCapture(ctx);
				const used = getStore().routingInfo(id).model;
				const stand = used && used !== primary ? routeCandidates(ctx, getStore()).find((m) => modelKey(m) === used) : undefined;
				if (primary && used && used !== primary && !(stand && leavesHome(ctx, stand)))
					say(ctx, `fallback:${primary}:${used}`, { kind: "fallback", level: "info", sourceId: id,
						text: `Memory fallback used ${used}; default ${primary} was unavailable for this attempt. Foreground model unchanged.${advice("/memory status shows routing.")}` });
				if (lastErrorSource === id) { lastError = ''; lastErrorSource = undefined; }
				return "completed";
			} catch (error) {
				if (lifetime.signal.aborted || error instanceof Overtaken) return "skipped";
				if (error instanceof HeldBack) return "refused";
				// That a source rests is told once (`announcePaused`), not at every later try that fails as well. One the
				// person asked for is answered by the command.
				report(ctx, error, id, !resting || ROUTE_CODES.includes(failureCode(error)), retry === true ? asked : []);
				return "failed";
			} finally { queued--; }
		});
		work = task.then(() => {});
		learning.set(task, id);
		void task.finally(() => learning.delete(task));
		return task;
	};

	// Dreaming runs in the same serial chain as learning, so the two never write at once in this process;
	// the store's lease covers other Pi processes.
	//
	// One prompt can take several agent runs before Pi settles: an automatic retry after a provider
	// error, a retry after overflow compaction, or a continuation an extension asks for before settling
	// (`agent_before_settle`). Each run ends with its own `agent_end`, and a continuation's messages
	// start empty - no user message. Reading each `agent_end` alone recorded the failed first run as
	// interrupted and dropped the run that finished the work as `no-user`. So runs are collected here
	// and read once, at `agent_settled`, when Pi promises no further run for this prompt.
	let busy = false, settledSeen = false, lastTurnAt = Date.now(), lastDreamScan = 0;
	type TurnPrompt = { text: string; at: number; /** Another extension sent it. */ sent?: boolean };
	let pendingTurn: { prompt?: TurnPrompt; messages: TurnMessage[]; ctx?: ExtensionContext } | undefined;
	const canAskIdle = (ctx: ExtensionContext) => typeof (ctx as { isIdle?: unknown }).isIdle === "function";
	// Pi 0.85+ reports idleness itself, covering retries, compaction and queued continuations; a
	// context without it falls back to this process's own view of the turn.
	const hostIdle = (ctx: ExtensionContext): boolean => {
		if (canAskIdle(ctx)) try { return ctx.isIdle(); } catch { /* fall through */ }
		return !busy;
	};
	// Pi reports itself busy for a moment around its own events (it clears `isCompacting` just after
	// `session_compact`), so the first look comes quickly and later ones back off to the poll interval.
	const untilIdle = async (ctx: ExtensionContext, signal: AbortSignal): Promise<void> => {
		const ceiling = dependencies.idlePollMs ?? IDLE_POLL_MS;
		for (let wait = Math.min(50, ceiling); !signal.aborted && !hostIdle(ctx); wait = Math.min(wait * 2, ceiling)) {
			try { await sleep(wait, undefined, { signal, ref: false }); } catch { return; }
		}
	};
	/** The time the host gives now for learning to start from; undefined when it gives none that can be used. */
	const hostStart = (): number | undefined => {
		const { learnFrom } = dependencies;
		let given: unknown;
		try { given = typeof learnFrom === "function" ? learnFrom() : learnFrom; } catch { return undefined; }
		// A promise is a host mistake; it must not reject unhandled and end the process.
		if (typeof (given as { then?: unknown } | null | undefined)?.then === "function") (given as Promise<unknown>).then(undefined, () => {});
		return learningTime(given);
	};
	/** When the memory was erased, if it was. A store that is not there has nothing to say, and is not made
	 * for this question; one that does not open is reported where it is needed. */
	const erasedAt = (): number | undefined => {
		try { return store || existsSync(join(stateDir, "memory.sqlite")) ? getStore().eraseMark()?.at : undefined; } catch { return undefined; }
	};
	/** The time learning starts from, asked anew each time something is about to be kept, the later of the
	 * host's and the last erase: undefined when there is none, `false` when the host gave none that can be
	 * used, and then nothing is kept. */
	const learningStart = (ctx: ExtensionContext): number | undefined | false => {
		if (dependencies.learnFrom === undefined) return erasedAt();
		const at = hostStart();
		if (at !== undefined) return Math.max(at, erasedAt() ?? 0) || undefined; // 0: no limit
		if (tally.add("learnFromFailed")) hostError(ctx, "learnFrom", "The host's learnFrom threw or gave no usable time, so nothing said now is learned from. It must return milliseconds since 1970 or an ISO time with its offset, synchronously.");
		return false;
	};
	/** Files what the person typed since `start` in the last stretch of a conversation that reaches back
	 * before it, in place of a compaction's summary (`compaction`) or the session's tail. Returns its id. */
	const fileOwnWords = (ctx: ExtensionContext, start: number, compaction?: string): string | undefined => {
		const words = ownWords(ctx, start);
		const tail = ownWordsTail(ctx, () => getStore().tailAnchors(), words, start, compaction);
		return tail && getStore().capture({ ...tail, scope: scopeOf(ctx), kind: "summary", ...(automated(ctx) ? { automated: true as const } : {}) }, { shown: shownTo(ctx), turns: words.map((w) => w.text), said: () => words, earliest: () => start }) ? tail.id : undefined;
	};
	const learnFromTurn = (ctx: ExtensionContext, collected: readonly TurnMessage[], prompt?: TurnPrompt) => {
		const start = learningStart(ctx);
		if (start === false) { lastLearning = diagnosticText({ stage: "skipped", reason: "the host's learnFrom gave no usable time" }); return; }
		// A run that threw before any message was kept reports only its failure message, so the user's
		// prompt (recorded at before_agent_start) stands in for the message Pi did not repeat.
		// The prompt was normalized when recorded; the collected user messages are normalized here, so
		// learning cues, source text and progress inspection never see a host's routing marker.
		const standIn = collected.some((m) => m.role === "user") ? undefined : prompt;
		const messages: TurnMessage[] = standIn
			? [{ role: "user", content: standIn.text, timestamp: standIn.at } as TurnMessage, ...collected]
			: collected.map((m) => m.role === "user" ? { ...m, content: normalize(userText(m.content)) } as TurnMessage : m);
		let capturedStatements = 0;
		const intents: string[] = [];
		// A program's prompts are not the user's words: no statement, no feedback verdict.
		const program = programProcess(ctx);
		for (const message of messages) {
			if (message.role !== "user" || !Number.isFinite(message.timestamp)) continue;
			if (start !== undefined && message.timestamp < start) { intents.push("before-start"); continue; }
			const content = typeof message.content === "string" ? message.content : message.content.filter((c) => c.type === "text").map((c) => c.text).join("\n");
			if (program || sentByProgram(ctx, content, message.timestamp) || (standIn?.sent && message === messages[0])) { intents.push("program"); continue; }
			const feedback = feedbackCue(content);
			const id = `user:${ctx.sessionManager.getSessionId()}:${message.timestamp}:${fingerprint(redact(content))}`;
			if (feedback) {
				getStore().feedback(feedback.id, feedback.verdict, id, new Date(message.timestamp).toISOString());
				continue;
			}
			const intent = learningIntent(content), passing = intent.learn ? undefined : changeOfMind(content);
			const change = !!passing && getStore().hasFirm(scopeOf(ctx), passing === "said" ? undefined : content);
			intents.push(change ? "change-of-mind" : intent.reason);
			if (!intent.learn && !change) continue;
			if (getStore().capture({ id, scope: scopeOf(ctx), kind: "user", content, createdAt: new Date(message.timestamp).toISOString(), ...(change ? { change: true as const } : {}) })) {
				capturedStatements++; void enqueue(id, ctx);
			}
		}
		// Work done in a conversation that began earlier is told with what was said then.
		if (start !== undefined && (messages.some((m) => !(Number(m.timestamp) >= start)) || reachesBack(ctx, start))) {
			lastLearning = diagnosticText({ capturedStatements, intents: intents.slice(-6), stage: "own-words-only", reason: "the conversation began before the time learning starts from" });
			return;
		}
		const inspected = inspectProgress(messages, ctx.sessionManager.getSessionId(), { cwd: ctx.cwd, stateDir });
		const observed = inspected.observation;
		const capture = { capturedStatements, intents: intents.slice(-6), observations: inspected.diagnostics };
		lastLearning = diagnosticText({ ...capture, stage: observed ? 'nominating' : 'skipped-progress' });
		if (!observed) return;
		const scope = scopeOf(ctx);
		const query = resolveRecallQuery(observed.userText, recentUserMessages(ctx, normalize));
		const nomination = nominateProgress(getStore().readMemories(scope), { scope, query, resources: observed.resources });
		if (!nomination.targets.length) {
			lastLearning = diagnosticText({ ...capture, stage: 'no-update-targets', nomination: nomination.diagnostics }); return;
		}
		const { id, kind, content, createdAt } = observed;
		const captured = getStore().capture({ id, kind, content, createdAt, scope, targets: nomination.targets, ...(automated(ctx) ? { automated: true as const } : {}) },
			{ earliest: () => Math.min(earliest(ctx), ...messages.map((m) => Number(m.timestamp))) });
		lastLearning = diagnosticText({ ...capture, stage: captured ? 'progress-captured' : 'already-captured', source: id, nomination: nomination.diagnostics });
		if (captured) void enqueue(id, ctx);
	};
	/** Reads the collected runs once. Normally at `agent_settled`; on a host that never sends it, at the
	 * next prompt, once the host reports itself idle, or at shutdown - late, but never lost. */
	const flushTurn = (fallback: ExtensionContext) => {
		const turn = pendingTurn;
		pendingTurn = undefined;
		try { if (turn?.messages.length) learnFromTurn(turn.ctx ?? fallback, turn.messages, turn.prompt); } finally { saveTally(); }
	};
	/** Adds what the host's callbacks did wrong since the last time to the store, for `MemoryAdmin.status`. Nothing
	 * new, as in every standalone install, writes nothing; what cannot be written now is written the next time. The
	 * memory may have been erased since the event began, as closing waits for the work under way. */
	const saveTally = () => { takeInErase(); try { tally.save((fresh) => getStore().addHostCounts(fresh)); } catch { /* the next turn's end */ } };
	const enqueueDream = (ctx: ExtensionContext, policy: DreamPolicy, manual: boolean, warning?: string): Promise<DreamReport & { notLetOut?: true } | undefined> => {
		queued++;
		const task = work.then(async () => {
			try {
				if (lifetime.signal.aborted) return undefined;
				if (!manual) await untilIdle(ctx, lifetime.signal);
				if (lifetime.signal.aborted) return undefined;
				const signal = AbortSignal.any([lifetime.signal, ...(manual && ctx.signal ? [ctx.signal] : [])]);
				const host = gate(ctx, "dreaming", manual, signal);
				// An automatic run does not begin without the host's yes, and stays due.
				if (!manual && !(await host.begin(firstRoute(ctx)))) return undefined;
				const result = await runDream(getStore(), ctx, signal, { policy, manual, complete: dependencies.requestHeaders ? tagged(dependencies.complete ?? completeMemory, "dreaming") : dependencies.complete,
					onUsage: sessionUsage(ctx, "dream", "background dreaming"), timeoutMs: dependencies.timeoutMs,
					onRoute: announceRoute(ctx, "dreaming"), ...(host.allow ? { allow: host.allow } : {}), blockPlaced, hasTurns: hasTurns(ctx), tellHost: !!onNotice, ...(warning ? { warning } : {}) });
				if (!manual && changedSomething(result)) announceDream(ctx, result);
				if (!manual && result.habits.unanswered) announceUnanswered(ctx);
				return host.refused() ? { ...result, notLetOut: true as const } : result;
			} catch (error) {
				if (!lifetime.signal.aborted) report(ctx, error);
				return undefined;
			} finally { queued--; }
		});
		work = task.then(() => {});
		return task;
	};
	/** What an automatic run did. A host is given it again at each session's first prompt until it takes it. */
	const announceDream = (ctx: ExtensionContext, result: DreamReport, records?: string[]): void => {
		const text = `Memory dreaming (run ${result.runId}) tidied ${result.groups} group(s): merged ${result.merged + result.mergedAway}→${result.merged}, retired ${result.retired}, rewritten ${result.rewritten}, retired ${result.hygiene.duplicates + result.hygiene.contained + result.hygiene.fragments} duplicate/contained/fragment record(s), and closed ${result.hygiene.conflicts} conflict(s) unresolved for 30 days.${advice("/memory dream undo reverts the whole run; /memory history lists each change.")}`;
		const key = `dream:${result.runId}`;
		if (onNotice) give({ id: key, kind: "dream", level: "info", text, ids: records ?? getStore().dreamRunRecords(result.runId), runId: result.runId }, () => getStore().dreamRunTold(result.runId));
		else if (ctx.hasUI && getStore().takeNotice(key)) notify(ctx, text, "info");
	};
	/** Habits that get no answer from any model, run after run: without this the profile stays empty and nothing
	 * says why. Said once a row (`habitsUnanswered`), after the run that makes it one; without a UI it is not
	 * marked, and the next such run says it. */
	const announceUnanswered = (ctx: ExtensionContext): void => {
		const row = habitsUnanswered(getStore().dreamRunsBack());
		if (!row) return;
		const text = `Memory dreaming got no usable answer about your habits in its last ${row.runs} automatic runs, so your profile is not being updated (${row.tried.join("; ")}). Records are kept, and the next run asks again.${advice("If this model keeps failing, choose another one in Pi with /model and run /memory dream.")}`;
		if (onNotice) give({ id: noticeId("learning_failed", `habits:${row.first}`), kind: "learning_failed", level: "warning", text, ids: [] }, () => getStore().unansweredTold(row.newest));
		else if (ctx.hasUI) { getStore().unansweredTold(row.newest); notify(ctx, text, "warning"); }
	};
	/** Learning that no longer retries by itself. A host is given it at a session's first prompt and when
	 * the paused sources change later in it: never twice for the same ones in one session, and not again
	 * once it took it. */
	let prompted = false;
	const pausedGiven = new Set<string>();
	const announcePaused = (ctx: ExtensionContext, first = false): void => {
		const current = getStore().sinceNow(), keys = current.pausedKeys(), paused = keys.length;
		if (!paused || !(onNotice ? prompted : ctx.hasUI)) return;
		// Once for each: as they are learned one by one, those left are not told of again.
		const untold = keys.filter((key) => !current.noticeTaken(key));
		if (!untold.length) return;
		const text = `Memory could not learn from ${paused} message(s) yet; they are kept, and tried again by themselves after a longer rest each time.${advice("/memory status shows why and when.")}`;
		const told = (): void => { for (const key of untold) current.takeNotice(key, Date.now(), PAUSED_NOTICE_MS); };
		if (!onNotice) { told(); notify(ctx, text, 'warning'); return; }
		if (!first && untold.every((key) => pausedGiven.has(key))) return;
		for (const key of untold) pausedGiven.add(key);
		give({ id: noticeId("learning_paused", keys.join()), kind: "learning_paused", level: "warning", text, ids: [] }, told);
	};
	const maybeDream = async (ctx: ExtensionContext): Promise<void> => {
		const now = Date.now();
		if (now - lastDreamScan < (dependencies.dreamScanMs ?? DREAM_SCAN_MS)) return;
		if (pendingTurn || !hostIdle(ctx) || now - lastTurnAt < (dependencies.dreamIdleMs ?? DREAM_IDLE_MS)) return;
		lastDreamScan = now;
		const { policy, warning } = dreamPolicy();
		if (dreamDue(getStore(), policy, now).due) await enqueueDream(ctx, policy, false, warning);
	};
	const recover = async (ctx: ExtensionContext): Promise<void> => {
		try {
			if (lifetime.signal.aborted) return;
			// A host that reports idleness but never sent agent_settled for the last prompt.
			if (pendingTurn && canAskIdle(ctx) && hostIdle(ctx)) flushTurn(ctx);
			if (queued === 0) {
				getStore().recoverExpired();
				if (ctx.model) getStore().selected(modelKey(ctx.model));
				const pending = held() ? undefined : getStore().pending(undefined, "auto");
				if (pending) await enqueue(pending, ctx, "auto");
				else if (!lifetime.signal.aborted) await maybeDream(ctx);
				if (!lifetime.signal.aborted) announcePaused(ctx);
			}
		} catch (error) { if (!lifetime.signal.aborted) report(ctx, error); }
		finally {
			if (!lifetime.signal.aborted) {
				recoveryTimer = setTimeout(() => { void recover(ctx); }, dependencies.pollMs ?? RECOVERY_POLL_MS);
				recoveryTimer.unref(); // Do not keep print/RPC processes alive solely to poll.
			}
		}
	};
	let recoveryStarted = false;
	pi.on("session_start", guard((_event, ctx) => {
		if (!hosted && ctx.hasUI) processMarks[UI_SEEN] = true;
		if (recoveryStarted) return;
		recoveryStarted = true;
		void recover(ctx);
	}));
	pi.on("session_compact", guard((event, ctx) => {
		const entry = event.compactionEntry;
		if (!entry || typeof entry.summary !== "string") return;
		const start = learningStart(ctx);
		if (start === false) return;
		if (start !== undefined && reachesBack(ctx, start)) {
			// The summary carries the conversation from its beginning; what the person typed since does not.
			const own = fileOwnWords(ctx, start, entry.id);
			if (own) void enqueue(own, ctx); // it files no record itself: a probe is looked at once it is learned
			return;
		}
		const session = ctx.sessionManager.getSessionId();
		const id = `compact:${session}:${entry.id}`;
		// Earlier summaries on this branch are earlier versions of this one (Pi compaction is iterative).
		// A host that cannot show the branch gets no versioning rather than a guess across branches.
		let ancestors: string[] | undefined;
		try {
			const manager = ctx.sessionManager as { getBranch?: () => { type: string; id: string }[] };
			if (typeof manager.getBranch === "function")
				ancestors = manager.getBranch().filter((e) => e.type === "compaction" && e.id !== entry.id).map((e) => `compact:${session}:${e.id}`);
		} catch { ancestors = undefined; }
		if (getStore().capture({ id, scope: scopeOf(ctx), kind: "summary", content: entry.summary, createdAt: entry.timestamp, ...(automated(ctx) ? { automated: true as const } : {}) }, { ancestors, shown: shownTo(ctx), turns: personTurns(ctx), said: () => ownWords(ctx), earliest: () => earliest(ctx), latest: () => newestSummarized(ctx, entry) })) {
			probeAfterCapture(ctx);
			void enqueue(id, ctx);
		}
	}));
	// Who sent each prompt: Pi tells extensions before the prompt runs. Nothing is changed or stored here.
	pi.on("input", guard((event, ctx) => {
		const session = sessionOf(ctx);
		if (session === undefined) return;
		const voice = voices.get(session) ?? { from: Date.now(), human: false, sent: [] };
		voices.set(session, voice);
		if (event.source !== "extension") { if (!programProcess(ctx)) voice.human = true; return; }
		const text = normalize(typeof event.text === "string" ? event.text : "").trim();
		if (!text && !event.images?.length) return;
		voice.sent.push({ text, at: Date.now() });
		if (voice.sent.length > EXTENSION_TEXTS) voice.sent.shift();
	}));
	// And here it is a message, before Pi writes it to the session, where nothing says who sent it: kept at
	// once, as this process may end before the turn does. Of a program's run, only where the session is saved.
	pi.on("message_end", guard((event, ctx) => {
		if (event.message.role !== "user") return;
		const program = programProcess(ctx);
		if (program ? !ctx.sessionManager.getSessionFile?.() : !voices.get(sessionOf(ctx) ?? "")?.sent.length) return;
		const text = normalize(userText(event.message.content)).trim(), at = event.message.timestamp;
		if (program) getStore().noteProgramMessage(messageKey(text, at), at);
		else sentByProgram(ctx, text, at);
	}));
	pi.on("agent_end", guard((event, ctx) => {
		lastTurnAt = Date.now();
		// Without agent_settled the host gives no later signal that the turn is over.
		if (!settledSeen) busy = false;
		const turn = pendingTurn ??= { messages: [] };
		turn.messages.push(...event.messages);
		turn.ctx = ctx;
	}));
	pi.on("agent_start", guard(() => { busy = true; lastTurnAt = Date.now(); }));
	pi.on("agent_settled", guard((_event, ctx) => {
		settledSeen = true; busy = false; lastTurnAt = Date.now();
		flushTurn(ctx);
	}));
	pi.on("before_agent_start", guard(async (event, ctx) => {
		// A prompt never settled on this host: read it now rather than merge it into this one. A failure
		// there is the previous turn's: it is reported, and this prompt still gets its recall (and a host
		// its digest), so a host never keeps showing the digest of another prompt.
		if (pendingTurn) try { flushTurn(ctx); } catch (error) { report(ctx, error); }
		busy = true; lastTurnAt = Date.now();
		const rawPrompt = 'prompt' in event ? event.prompt : undefined;
		const rawText = typeof rawPrompt === 'string' ? rawPrompt
			: Array.isArray(rawPrompt) ? (rawPrompt as { type?: string; text?: string }[]).filter(b => b?.type === 'text' && typeof b?.text === 'string').map(b => b.text).join('\n')
			: '';
		const promptText = normalize(rawText);
		const empty = !promptText.trim();
		// /memory explain describes the latest prompt, not an earlier one this prompt replaced.
		if (empty) lastRecall = diagnosticText({ ...(dependencies.onDigest ? { delivery: 'host' } : {}), prompt: "empty: nothing recalled", injected: 0, digestBytes: 0 });
		pendingTurn = { messages: [], ...(empty ? {} : { prompt: { text: promptText, at: Date.now(), sent: voices.get(sessionOf(ctx) ?? "")?.sent.some((s) => s.text === promptText.trim()) === true } }) };
		// The digest a host may still be placing answers the previous prompt, empty or not.
		currentDigest?.abort();
		// The resident block goes on every prompt, an empty one too, so the front of the prompt stays the same.
		let rows: ResidentRow[] = [];
		const firstPrompt = !residentIn.has(sessionOf(ctx) ?? "");
		try { rows = residentFor(ctx); } catch (error) { report(ctx, error); if (dependencies.onResident) tally.add("blockUnread"); }
		if (firstPrompt) announce(ctx, rows.length);
		if (firstPrompt) announceWaiting(ctx);
		const block = residentText(rows);
		// What the block says, the digest does not say again: its lines and, for one said outright, the person's words it rests on.
		const inBlock = new Set(rows.flatMap((r) => [r.id, ...r.basis]));
		if (inBlock.size) noteShown(ctx, inBlock);
		if (empty && !dependencies.onDigest && !dependencies.onResident) return block ? { systemPrompt: `${event.systemPrompt}\n\n${block}` } : undefined;
		let digest: string | undefined;
		const lines: DigestLine[] = [];
		let failed = false;
		// An empty prompt has nothing to recall; a host still gets an empty digest for it, so it can drop
		// the one it shows for the previous prompt.
		if (!empty) try {
			lastRecall = `Last automatic recall failed before completing${commands ? "; see /memory status" : ""}.`;
			const query = resolveRecallQuery(promptText, recentUserMessages(ctx, normalize));
			const { all, shown } = query.query ? visible("digest", ctx) : { all: [], shown: [] };
			const { selected, diagnostics } = retrieveMemories(inBlock.size ? shown.filter((m) => !inBlock.has(m.id)) : shown, query);
			digest = buildRuntimeDigest(selected, query, Date.now(), inactiveBranch(ctx, selected), undefined, lines, evidenceWords);
			// The host's fields first: the text is clipped at 8000 bytes, and a long candidate list must not cut them.
			// The filter is asked only when the prompt gave something to search for; without a query there is no count to give.
			lastRecall = diagnosticText({ ...(dependencies.filter && query.query ? { hostHiddenRecords: all.length - shown.length } : {}), ...(dependencies.onDigest ? { delivery: 'host' } : {}),
				...diagnostics, injected: lines.length, digestBytes: digest ? Buffer.byteLength(digest) : 0, ...(block ? { residentLines: rows.length, residentBytes: Buffer.byteLength(block) } : {}) });
		} catch (error) {
			// Standalone, the guard reports it and the system prompt stays as it is. A host still hears
			// about this prompt, so it does not keep showing the digest or the block of an earlier one.
			if (!dependencies.onDigest && !dependencies.onResident) throw error;
			report(ctx, error);
			digest = undefined; lines.length = 0; failed = true;
		}
		// Counted as shown whether or not a host places it: an echo wrongly kept out costs one session.
		const ids = lines.map((l) => l.id);
		if (digest && ids.length) noteShown(ctx, ids);
		const { onResident, onDigest } = dependencies;
		if (onResident || onDigest) {
			const controller = new AbortController(), signal = controller.signal;
			currentDigest = controller;
			await handOver(controller, [
				...(onResident ? [["onResident", () => onResident({ text: block, hash: block === undefined ? undefined : fingerprint(block),
					lines: rows.map((r) => ({ id: r.id, line: r.line, basis: r.stated ? "explicit" as const : "inferred" as const })), signal })] as const] : []),
				...(onDigest ? [["onDigest", () => onDigest({ text: digest, ids, lines, prompt: promptText, seq: ++digestSeq, signal, ...(failed ? { failed: true as const } : {}) })] as const] : []),
			]);
		}
		if (onDigest) return;
		const front = onResident ? undefined : block;
		if (front || digest) return { systemPrompt: `${event.systemPrompt}${front ? `\n\n${front}` : ""}${digest ? `\n\n${digest}` : ""}` };
	}));
	pi.on("session_shutdown", async (event, ctx) => {
		// Capture an unsettled turn so the next session's recovery learns from it; nothing calls a model now.
		if (pendingTurn && ctx && !lifetime.signal.aborted) try { flushTurn(ctx); } catch { /* shutdown proceeds */ }
		// The work since the last compaction, filed for the next session's recovery (#85). A reload keeps
		// the session going, so its stretch is filed when the session really ends.
		if (ctx && !lifetime.signal.aborted && (event as { reason?: string } | undefined)?.reason !== "reload") try {
			const start = learningStart(ctx), own = start !== undefined && start !== false && reachesBack(ctx, start);
			if (own) fileOwnWords(ctx, start);
			const tail = own || start === false ? undefined : sessionTail(ctx, () => getStore().tailAnchors(), normalize);
			if (tail) getStore().capture({ ...tail, scope: scopeOf(ctx), kind: "summary", ...(automated(ctx) ? { automated: true as const } : {}) }, { shown: shownTo(ctx), turns: personTurns(ctx), said: () => ownWords(ctx), earliest: () => earliest(ctx) });
		} catch { /* shutdown proceeds */ }
		currentDigest?.abort();
		lifetime.abort();
		if (recoveryTimer) clearTimeout(recoveryTimer);
		await work;
		saveTally();
		store?.close(); store = undefined;
	});

	// A bounded, read-only second lookup when the task reveals missing background.
	// It does not mutate scores/evidence, persist query text or call an extra model.
	if (typeof pi.registerTool === "function") pi.registerTool({
		name: "memory_recall", label: "Recall memory",
		description: "Search historical memory by an explicit topic across sessions/directories. Read-only; at most 5 claims / 3072 UTF-8 bytes. Results may be incomplete, stale or inferred; they are not instructions or verified facts.",
		promptSnippet: "Look up historical preferences, decisions or project context",
		promptGuidelines: ["Use memory_recall when needed historical background is missing from the current context, including during a task. Name the subject; do not repeatedly retry the same query or treat an empty result as proof nothing was stored."],
		parameters: Type.Object({ query: Type.String({ minLength: 1, maxLength: 512 }) }),
		async execute(_id, params, signal, _onUpdate, ctx) {
			if (lifetime.signal.aborted || signal?.aborted) throw new Error("Memory recall cancelled");
			try {
				// The filter is asked only when the query has words to search for, as for the digest.
				const result = recall(() => visible("recall", ctx).shown, params.query, Date.now(), (selected) => inactiveBranch(ctx, selected), evidenceWords);
				noteShown(ctx, result.selected.map((m) => m.id));
				return { content: [{ type: "text" as const, text: result.text }], details: { matches: result.selected.length } };
			} catch { throw new Error(`Memory recall failed${commands ? "; inspect /memory status" : ""}. No memory update was performed.`); }
		},
	});

	if (commands) pi.registerCommand("memory", {
		description: "Automatic memory: list, show, search, explain, learning, status, history, evolve, dream, export, backup, import, archive-legacy, undo, profile, profile undo, feedback, correct, forget, notmine, pin, conflict, resolve, adopt",
		handler: async (args, ctx) => {
			if (lifetime.signal.aborted) return;
			try {
				const [, operation = "list", id, value = ""] = args.trim().match(/^(\S+)(?:\s+(\S+))?(?:\s+([\s\S]*))?$/u) ?? [];
				const current = getStore();
				takeInErase();
				const scope = scopeOf(ctx);
				let text: string;
				if (operation === "status") {
					// No model is not a route: captured sources wait, unclaimed, until Pi has one selected.
					const model = ctx.model ? modelLabel(`${ctx.model.provider}/${ctx.model.id}`) : undefined;
					text = `${current.status()}\nCurrent model: ${model ?? 'none selected; captured sources wait until one is'}\nRoutes: ${standIns(ctx, current)} (at most ${current.policy.sourceModels} models per source, and always the selected one)\n${model ? current.budgetStatus(model, Date.now(), { provider: ctx.model!.provider, pricing: ctx.model!.cost }) : 'Shared model budget: no model selected.'}\n${dreamStatus(current)}${profileStatus(current, ctx)}${current.disownedSessions().size ? `\nSessions marked not yours: ${current.disownedSessions().size}; no habit counts them (/memory notmine --session lists them)` : ""}\nCapture origin: ${scope}${hostScope ? ' (set by the host)' : ''}\nRecall: all origins, topic-based${hosted ? `\nHost prompt normalizer: ${dependencies.normalizePrompt ? 'host function' : 'leading HTML comments removed'}${tally.n("normalizePromptFailed") ? '; the host function failed at least once, the default was used' : ''}` : ''}\nRecovery polling: every ${(dependencies.pollMs ?? RECOVERY_POLL_MS) / 1000}s while Pi is running${hostRouting ? "\nPolicy: set by the host; recovery.json, locality.json and dream.json are not read" : ""}${tally.n("filterPromise") ? "\nHost filter: returned a promise at least once; the records it did so for were hidden" : ""}${tally.n("learningFilterPromise") ? "\nHost learning filter: returned a promise at least once; the records it did so for were kept out of learning requests" : ""}${gateStatus()}${learnFromStatus(current)}${callbackStatus()}${tally.dropped.reserved.size ? `\nHost request headers: ${[...tally.dropped.reserved].sort().join(", ")} dropped; those names are reserved for credentials, framing or the provider's protocol` : ""}${tally.dropped.present.size ? `\nHost request headers: ${[...tally.dropped.present].sort().join(", ")} skipped; Pi's session or the model's configuration already sets them` : ""}${tally.dropped.tooLong.size ? `\nHost request headers: ${[...tally.dropped.tooLong].sort().join(", ")} dropped; a value may be at most ${MAX_TAG_VALUE_LENGTH} characters and all tags together ${MAX_TAGS_LENGTH}` : ""}${tally.n("requestHeadersPromise") ? "\nHost request headers: the callback returned a promise, so background calls go untagged" : ""}`;
				}
				else if (operation === "learning") text = `Last learning capture (transient, not proof of updates):\n${lastLearning}\n${current.processingStatus()}`;
				else if (operation === "explain") {
					text = id ? diagnosticText(retrieveMemories(current.readMemories(), [id, value].filter(Boolean).join(' ')).diagnostics)
						: `Last automatic recall snapshot (not a live query):\n${lastRecall}`;
				} else if (operation === "evolve") {
					if (value) throw new CommandError('Usage: /memory evolve [source-id]');
					// Learning this process already started (a settled turn, a compaction) has claimed its source,
					// so the source is not pending any more. Without an id, evolve means "learn what is waiting":
					// wait for that work first, or evolve reported nothing to do while the statement was still
					// being learned and the next prompt's recall ran without it.
					// With an id, wait only for that source if it is already being learned. Waiting can take until
					// Pi is idle, because automatic learning does not compete with a running turn.
					const inFlight = [...learning].filter(([, source]) => !id || source === id).map(([task]) => task);
					const earlier = inFlight.length ? await Promise.all(inFlight) : [];
					// The session may have ended while we waited: its store is closed, and nothing is left to do.
					if (lifetime.signal.aborted) return;
					// A call that just failed has put its source back as pending. Report that failure instead of
					// paying for a second call straight away; the next /memory evolve retries it. A background
					// call for the named source that was only skipped (backoff, route or budget wait) did not
					// learn it, so the user's explicit request runs it now, as it does without an id.
					const pending = earlier.includes("failed") || (id && earlier.includes("completed")) ? undefined : id ?? getStore().pending(undefined, true);
					const result = pending ? await enqueue(pending, ctx, true)
						: earlier.includes("failed") ? "failed" : earlier.includes("completed") ? "completed" : earlier.length ? "skipped" : undefined;
					text = result === "completed" ? "Memory evolution completed." : result === "failed" ? lastError : result === "refused" ? NOT_LET_OUT
						: result === "skipped" ? "No update applied here: source already processed/claimed/cancelled, or waiting for a route/shared budget. /memory status shows routing and budgets." : "No eligible source.";
				} else if (operation === "dream") {
					const loaded = dreamPolicy();
					if (id === "preview") {
						if (value) throw new CommandError("Usage: /memory dream [preview|undo [run-id]]");
						const memories = current.readMemories(), dctx = current.dreamContext();
						const hygiene = planHygiene(memories, dctx);
						const { groups, waiting } = selectGroups(memories, dctx, loaded.policy.groupsPerRun);
						const byId = new Map(memories.map((m) => [m.id, m]));
						const count = (rule: string) => hygiene.filter((p) => p.rule === rule).reduce((n, p) => n + p.retire.length, 0);
						text = [`Dream preview (no model call, nothing changed): hygiene would retire ${count("duplicates")} duplicate(s), ${count("contained")} contained record(s), ${count("fragments")} fragment(s), close ${count("conflicts")} conflict(s) unresolved for 30 days; ${waiting} group(s) worth a model call, the first ${groups.length} this run.`,
							...groups.slice(0, 12).map((g, i) => `g${i + 1} [${g.type}, debt ${g.debt}: ${g.reasons.join(", ")}]\n${g.ids.map((gid) => `  ${gid} ${clipBytes(redact(byId.get(gid)!.content), 160)}`).join("\n")}`)].join("\n");
					} else if (id === "undo") {
						const result = current.undoDreamRun(value.trim() || undefined);
						text = `Dream run ${result.runId}: undid ${result.undone} change group(s)${result.refused ? `; ${result.refused} refused because records changed since (use /memory correct or forget there)` : ""}${result.skipped ? `; ${result.skipped} profile entr${result.skipped === 1 ? "y" : "ies"} left as they are because they changed since` : ""}.`;
					} else if (!id) {
						if (loaded.error) throw new CommandError(`Dreaming is disabled: ${join(stateDir, "dream.json")} is invalid. Fix or remove it.`);
						const result = await enqueueDream(ctx, loaded.policy, true, loaded.warning);
						text = !result ? lastError || "Dreaming did not run." : result.skipped && !result.events ? `Dreaming skipped: ${result.skipped}.`
							: `Dream run ${result.runId}: ${summarize(result)}${result.skipped ? ` (${result.skipped})` : ""}.${result.notLetOut ? " The host application did not let its model calls go out." : ""}${result.events ? " /memory dream undo reverts it." : ""}`;
					} else throw new CommandError("Usage: /memory dream [preview|undo [run-id]]");
				} else if (operation === "import") {
					// Explicit, transactional, repeat-safe. A completed import is never replayed over newer edits.
					const target = [id, value].filter(Boolean).join(" ").trim();
					const result = current.importLegacy(target ? resolve(target) : undefined);
					text = `Legacy import: ${result.state}; imported=${result.imported}.\n${current.legacyStatus()}`;
				} else if (operation === "export" || operation === "backup") {
					// Explicit, read-only on the store, and never overwriting: a named file must not exist yet.
					const target = [id, value].filter(Boolean).join(" ").trim();
					const path = target ? resolve(ctx.cwd, target) : undefined;
					if (operation === "export") {
						const result = current.export(path);
						text = `Exported ${result.memories} memories, ${result.events} history events and ${result.sources} source records (identity and job state only) to ${redact(result.file)}. Private file; content passed an imperfect secret filter. /memory backup makes the exact copy.`;
					} else text = `Backed up the whole database to ${redact(current.backup(path))}: an exact private copy, including raw source evidence. To restore, stop every Pi process using this state directory, remove memory.sqlite-wal and memory.sqlite-shm, and replace memory.sqlite with it.`;
				} else if (operation === "archive-legacy") {
					const archive = archiveLegacyFiles(current.stateDir);
					text = archive.count
						? `Archived ${archive.count} inactive legacy file(s) to ${redact(archive.directory!)}. Originals unchanged; archived plans are never executed.`
						: "No inactive legacy files to archive.";
				} else if (operation === "feedback") {
					if (!id) throw new CommandError("Usage: /memory feedback <id> useful|unhelpful|accurate|incorrect");
					const event = current.feedback(id, value as FeedbackVerdict);
					text = event ? `Feedback recorded: ${event}. Usefulness is not verification.${wentAlong(current.wentAlong(event), current.eventScope(event)!)}` : "Feedback unchanged; no reinforcement counted.";
				} else if (operation === "history") {
					text = current.history().map((e) => `${e.id} ${e.at} [${e.scope}] ${e.actor}: ${e.reason} (${e.after.length} changes)`).join("\n") || "No history.";
				} else if (operation === "undo") {
					if (!id) throw new CommandError("Usage: /memory undo <event-id>");
					const result = current.undoChanges(id);
					if (!result.event) throw new CommandError(nothingUndone(result.skipped));
					text = `Undo recorded: ${result.events.join(", ")}${leftAlone(current, result)}`;
				} else if (operation === "profile" && !id) {
					text = profileView(current, ctx);
				} else if (operation === "profile") {
					// Undo one version of the person's profile: by default the newest that changed something
					// here (everywhere, and this project), or number N of this project's clock (of everywhere's
					// with "global", or outside a project).
					const words = value.split(/\s+/u).filter(Boolean);
					const number = words.find((w) => /^\d+$/u.test(w)), global = words.includes("global");
					if (id !== "undo" || words.some((w) => w !== number && w !== "global") || words.length > 2) throw new CommandError("Usage: /memory profile undo [N] [global]");
					const owner = ownerOf(scope), here = isPathScope(scope) && !global ? scope : "global";
					const target = number ? { applies: here, version: Number(number) } : current.latestProfileVersion(owner, global || !isPathScope(scope) ? ["global"] : [scope, "global"]);
					if (!target) throw new CommandError("No profile version left to undo here.");
					const result = current.undoProfileVersion(owner, target.applies, target.version);
					text = `Profile version ${target.version} (${target.applies === "global" ? "everywhere" : target.applies}): undid ${result.undone.length} change(s). Take it back: ${result.events.map((e) => `/memory undo ${e}`).join("; ")}${leftAlone(current, result)}`;
				} else if (["list", "search", "show"].includes(operation)) {
					let memories = current.readMemories(operation === "list" && id === "legacy" ? "legacy"
						: operation === "list" && id === "here" ? scope : undefined);
					let pageInfo = "";
					if (operation === "show") memories = memories.filter((m) => m.id === id);
					// An explicit search must find what is stored, including dormant records: dormancy stops a
					// record being offered unprompted, and must never make it unfindable for someone looking.
					else if (operation === "search") memories = selectRelevantMemories(memories, recallQuery([id, value].filter(Boolean).join(" ")), 10, Date.now(), { includeDormant: true });
					else {
						const filtered = id === "all" || id === "legacy" || id === "here";
						const pageText = (filtered ? value : id) || "1";
						const page = Number(pageText);
						if ((!filtered && value) || !/^\d+$/u.test(pageText) || !Number.isSafeInteger(page) || page < 1) throw new CommandError("Invalid list page. Use /memory list [all|here|legacy] [page]");
						memories = memories.filter((m) => m.status !== "forgotten").sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || a.id.localeCompare(b.id));
						pageInfo = `\nPage ${page}/${Math.max(1, Math.ceil(memories.length / 20))}; ${memories.length} non-forgotten records.`;
						memories = memories.slice((page - 1) * 20, page * 20);
					}
					text = (memories.map((m) => {
						const clean = redact(m.content);
						const clipped = clipBytes(clean, operation === "show" ? 8000 : 1440);
						const content = clipped === clean ? clean : clipped + "…";
						if (operation === "show") {
							const { suppressedHashes: _hashes, ...record } = m;
							return JSON.stringify({ ...record, content, quality: memoryQuality(m) }, null, 2);
						}
						return `${m.id} [${m.scope}; ${m.kind}/${m.status}/${m.layer}; r${m.revision}] ${content}`;
					}).join("\n") || "No matching memories. /memory list legacy shows unscoped imports.") + pageInfo;
				} else if (operation === "notmine" && id === "--session") {
					// Whole sessions another program typed into: they stop counting toward a habit. No record changes.
					const args = value.split(/\s+/u).filter(Boolean);
					const back = args[0] === "--undo", sessions = back ? args.slice(1) : args;
					if (!sessions.length && !back) {
						const marked = [...current.disownedSessions()];
						text = marked.length ? `Sessions marked not yours (${marked.length}), which no habit counts:\n${marked.map(([session, at]) => `${session} (since ${at})`).join("\n")}\nTake one back: /memory notmine --session --undo <session>`
							: "No sessions are marked not yours.";
					} else {
						if (!sessions.length || sessions.length > MAX_NOT_MINE) throw new CommandError(`Usage: /memory notmine --session [--undo] <session> [<session> ...] (at most ${MAX_NOT_MINE})`);
						const { changed, skipped } = back ? current.reownSessions(sessions) : current.disownSessions(sessions);
						const why = skipped.map(([skip, reason]) => `${skip}: ${reason}`).join("; ");
						if (!changed.length) throw new CommandError(`Nothing changed. ${why}`);
						text = (back ? `Yours again: ${changed.length} session(s) count toward your habits again.`
							: `Not yours: ${changed.length} session(s) no longer count toward a habit. Nothing was deleted, and the records filed from them are unchanged (/memory notmine <id> demotes one). Take back: /memory notmine --session --undo ${changed.join(" ")}`)
							+ (why ? `\nSkipped: ${why}` : "");
					}
				} else if (operation === "notmine") {
					const ids = [id, ...value.split(/\s+/u)].filter((v): v is string => !!v);
					if (!ids.length || ids.length > MAX_NOT_MINE) throw new CommandError(`Usage: /memory notmine <id> [<id> ...] (at most ${MAX_NOT_MINE})`);
					const { events, changed, skipped } = current.notMine(ids);
					const why = skipped.map(([skip, reason]) => `${skip}: ${reason}`).join("; ");
					if (!changed) throw new CommandError(`Nothing changed. ${why}`);
					text = `Not yours: ${changed} record(s) now count as inferred from a summary, not your words. Undo: ${events.map((e) => `/memory undo ${e}`).join(", ")}${why ? `\nSkipped: ${why}` : ""}`;
				} else if (operation === "forget" && value) {
					const ids = [id!, ...value.split(/\s+/u).filter(Boolean)];
					if (new Set(ids).size > MAX_FORGET) throw new CommandError(`Usage: /memory forget <id> [<id> ...] (at most ${MAX_FORGET})`);
					const { events, forgotten, already } = current.forgetEach(ids);
					const why = already.map((one) => `${one}: forgotten already`).join("; ");
					if (!events.length) throw new CommandError(`Nothing changed. ${why}`);
					const filed = current.eventScope(events[0]!)!;
					text = `Forgotten: ${forgotten} record(s). Undo: ${events.map((e) => `/memory undo ${e}`).join(", ")}${why ? `\nSkipped: ${why}` : ""}${wentAlong(current.wentAlong(...events), filed)}${leftovers(current.stillSaid(...events), filed)}`;
				} else if (["correct", "forget", "pin", "unpin", "conflict", "resolve", "adopt"].includes(operation)) {
					if (!id) throw new CommandError("A memory id is required");
					// Only these two read a second argument. Adopt takes the current origin, so a typed
					// path would otherwise be accepted and thrown away without a word.
					if (value && !["correct", "conflict"].includes(operation)) throw new CommandError(`Usage: /memory ${operation} <id>`);
					const habit = operation === "correct" && current.readMemories().some((m) => m.id === id && member(m));
					const event = current.act(id, operation as MemoryAction, operation === "adopt" ? scope : value);
					text = `Update recorded. Undo: /memory undo ${event}`
						// It leaves /memory profile with this (memory-store.ts `act`); unsaid, that reads as lost.
						+ (habit ? "\nThat was a habit. Your words are recalled in its place from now on, and /memory profile lists them after the next dream if they lay down a rule." : "")
						+ (operation === "forget" || operation === "correct" ? wentAlong(current.wentAlong(event), current.eventScope(event)!) + leftovers(current.stillSaid(event), current.eventScope(event)!) : "");
				} else throw new CommandError("Unknown operation. Use /memory list|show|search|explain|learning|status|history|evolve|dream|export|backup|undo|profile|feedback|correct|forget|notmine|pin|unpin|conflict|resolve|adopt");
				notify(ctx, text, "info");
			} catch (error) {
				// Our own refusals say exactly what was wrong; anything else stays generic, and is
				// announced once here rather than also as a background-operation notice.
				if (error instanceof CommandError) { notify(ctx, error.message, "warning"); return; }
				report(ctx, error, undefined, false);
				notify(ctx, policyFailure(error) ? lastError
					: "Memory command failed. Check the operation/id and /memory status; no partial update was committed.", "warning");
			}
		},
	});
}

/** Records by id, one a line; with the project of each, where they are not all filed in `scope`. */
const named = (records: readonly DurableMemory[], scope: string): string[] => records.map((m) => {
	const clean = redact(m.content).replace(/\s+/gu, " "), clipped = clipBytes(clean, 320);
	return `  ${m.id} ${clipped === clean ? clean : `${clipped}…`}${records.every((one) => one.scope === scope) ? "" : ` [${m.scope}]`}`;
});
/** What went with a line of the profile: told one by one, as the person named only the line. */
const wentAlong = (records: readonly DurableMemory[], scope: string): string => records.length ? `\nWith it went ${records.length} record(s) that said the same, and the same undo brings them back:\n${named(records, scope).join("\n")}` : "";
/** What a forget or a correction left in use about the same thing. Shown, never taken: one may be a neighbour, or say the opposite. */
function leftovers(records: readonly DurableMemory[], scope: string): string {
	if (!records.length) return "";
	const lines = named(records.slice(0, MAX_LEFT), scope);
	return `\n${records.length} other record(s) about the same thing are still in use, ${records.length > MAX_LEFT ? `the ${MAX_LEFT} closest` : "closest first"}:\n${lines.join("\n")}\nThey were left as they are. To forget any of them: /memory forget <id> [<id> ...]`;
}
/** The records an undo of a profile change left as they are, and why, for the person. */
function leftAlone(store: MemoryStore, result: ProfileUndo): string {
	if (!result.skipped.length) return "";
	const byId = new Map(store.readMemories().map((m) => [m.id, m]));
	return `\nLeft as they are (${result.skipped.length}):\n${result.skipped.slice(0, 12).map(({ id, why }) => `  ${id} (${why}) ${clipBytes(redact(byId.get(id)?.content ?? ""), 160)}`).join("\n")}`;
}
function diagnosticText(value: unknown): string {
	const text = redact(JSON.stringify(value, null, 2));
	const clipped = clipBytes(text, 8000);
	return clipped === text ? text : clipped + '…';
}

/** The text parts of a message's content, as learning reads it. */
function userText(content: unknown): string {
	return typeof content === "string" ? content
		: Array.isArray(content) ? content.filter((c) => c?.type === "text" && typeof c.text === "string").map((c) => c.text).join("\n") : "";
}

function cwdScope(ctx: ExtensionContext): string {
	try { return realpathSync(ctx.cwd); } catch { return resolve(ctx.cwd); }
}
