import { CommandError } from "./memory/command-error.ts";
import { MemoryStore, type DurableMemory, type MemoryKind } from "./memory/memory-store.ts";
import { memoryQuality, type Evidence, type MemoryFeedback } from "./memory/quality.ts";
import { redact } from "./memory/privacy.ts";
import { hostRoutingPolicy } from "./memory/routing-policy.ts";
import { recallQuery, selectRelevantMemories } from "./memory/retriever.ts";

export { CommandError as MemoryAdminError };

/** Where a record came from, in words a person can act on. Derived from its evidence, never stored.
 * `stated`: the user said it. `inferred`: a model or a local rule took it from a summary of the work.
 * `observed`: a tool result showed it. `corrected`: someone set it by hand. `unknown`: written before
 * evidence was recorded, which means unknown, not verified. */
export type Provenance = "stated" | "inferred" | "observed" | "corrected" | "unknown";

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
	provenance: Provenance;
	evidence?: Evidence;
	feedback?: MemoryFeedback;
	supersededBy?: string;
	mergedFrom?: string[];
	quality: AdminQuality;
}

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
	correct(id: string, content: string): { eventId: string };
	forget(id: string): { eventId: string };
	pin(id: string): { eventId: string };
	unpin(id: string): { eventId: string };
	/** Forget everything (or one scope). One event per scope, each undoable with `undo`. A tombstone,
	 * like `forget`: to erase content for good, delete the state directory. */
	clear(options?: { scope?: string }): { eventIds: string[]; forgotten: number };
	/** Revert one event: any of the above, or a change the automatic loop made. */
	undo(eventId: string): { eventId: string };
	/** Write a private JSON export; refuses to overwrite an existing file. */
	export(target?: string): { file: string; memories: number; events: number; sources: number };
	dreamRuns(limit?: number): { id: string; startedAt: string; finishedAt: string; summary: Record<string, unknown> }[];
	/** Undo one dream run (the latest that changed something, when no id is given). */
	undoDream(runId?: string): { runId: string; undone: number; refused: number };
	close(): void;
}

const PROVENANCE: Record<Evidence["basis"], Provenance> = {
	user_statement: "stated", summary: "inferred", tool_observation: "observed", manual_correction: "corrected",
};
export const provenanceOf = (memory: Pick<DurableMemory, "evidence">): Provenance =>
	memory.evidence ? PROVENANCE[memory.evidence.basis] : "unknown";

const copy = <T>(value: T): T => structuredClone(value);
const view = (m: DurableMemory, now: number): AdminMemory => {
	const q = memoryQuality(m, now);
	return {
		id: m.id, kind: m.kind, content: redact(m.content), scope: m.scope, status: m.status, layer: m.layer,
		revision: m.revision, createdAt: m.createdAt, updatedAt: m.updatedAt, provenance: provenanceOf(m),
		...(m.evidence ? { evidence: copy(m.evidence) } : {}), ...(m.feedback ? { feedback: copy(m.feedback) } : {}),
		...(m.supersededBy ? { supersededBy: m.supersededBy } : {}), ...(m.mergedFrom ? { mergedFrom: [...m.mergedFrom] } : {}),
		quality: { freshness: q.freshness, dormant: q.dormant, aging: q.aging, confirmedAt: q.confirmedAt, factor: q.factor },
	};
};
const state = (m: DurableMemory) => ({ status: m.status, layer: m.layer, content: redact(m.content) });

/** A JSON-shaped management interface over one store, for a host's own UI. It changes records only
 * through the same operations `/memory` uses, so every change is recorded in history and undoable.
 * It runs no model and reads no policy file. It is safe beside a running Pi on the same store (SQLite
 * WAL, the same as two Pi processes). Nothing here is used unless a host calls it. */
export function openMemoryAdmin(options: { stateDir: string; scope?: string }): MemoryAdmin {
	if (!options || typeof options.stateDir !== "string" || !options.stateDir) throw new Error("openMemoryAdmin needs a stateDir");
	if (options.scope !== undefined && (typeof options.scope !== "string" || !options.scope)) throw new Error("openMemoryAdmin scope must be a non-empty string");
	const store = new MemoryStore(options.stateDir, { policy: hostRoutingPolicy() });
	const bound = options.scope;
	// With a bound scope, ids from another scope read as unknown and store-wide calls are refused.
	const within = (scope?: string) => {
		if (bound !== undefined && scope !== undefined && scope !== bound) throw new CommandError("Scope is outside this admin");
		return bound ?? scope;
	};
	const byId = (id: string) => store.readMemories(bound).find((m) => m.id === id);
	const own = (id: string) => { if (bound !== undefined && !byId(id)) throw new CommandError("Unknown memory id"); return id; };
	const storeWide = <T>(run: () => T): T => { if (bound !== undefined) throw new CommandError("Not available to an admin bound to one scope"); return run(); };
	return {
		list({ scope, include = "active" } = {}) {
			const now = Date.now();
			return store.readMemories(within(scope)).filter((m) => include === "all" || m.status !== "forgotten")
				.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || a.id.localeCompare(b.id)).map((m) => view(m, now));
		},
		search(query, limit = 10) {
			const now = Date.now();
			return selectRelevantMemories(store.readMemories(bound), recallQuery(query), limit, now, { includeDormant: true }).map((m) => view(m, now));
		},
		get(id) {
			const m = byId(id);
			if (!m) return undefined;
			const history = store.memoryHistory(id).map((e) => ({ id: e.id, at: e.at, scope: e.scope, actor: e.actor, reason: redact(e.reason),
				changes: e.after.map((after, i) => ({ id: after.id, before: e.before[i] ? state(e.before[i]!) : null, after: state(after) })) }));
			return { ...view(m, Date.now()), history };
		},
		correct: (id, content) => ({ eventId: store.act(own(id), "correct", content) }),
		forget: (id) => ({ eventId: store.act(own(id), "forget") }),
		pin: (id) => ({ eventId: store.act(own(id), "pin") }),
		unpin: (id) => ({ eventId: store.act(own(id), "unpin") }),
		clear({ scope } = {}) {
			scope = within(scope);
			const forgotten = store.readMemories(scope).filter((m) => m.status !== "forgotten").length;
			return { eventIds: store.forgetAll(scope), forgotten };
		},
		undo(eventId) {
			if (bound !== undefined && store.eventScope(eventId) !== bound) throw new CommandError("Unknown event id");
			return { eventId: store.undo(eventId) };
		},
		export: (target) => storeWide(() => store.export(target)),
		dreamRuns: (limit = 10) => store.dreamRuns(limit).map((r) => ({ id: r.id, startedAt: new Date(r.startedAt).toISOString(),
			finishedAt: new Date(r.finishedAt).toISOString(), summary: r.data })),
		undoDream: (runId) => storeWide(() => store.undoDreamRun(runId)),
		close: () => store.close(),
	};
}
