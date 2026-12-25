import type { DurableMemory } from "./memory-store.ts";
import { mergeSeen, seenOf, sessionOfSource } from "./seen.ts";

/**
 * What each session said, before dreaming put it together (F20).
 *
 * Dreaming merges records and rewords them. A merged record carries the sessions of all it absorbed,
 * and one text, which may be what only one of them said; so a record alone cannot tell which sessions
 * said the whole of it. The history can: every change dreaming makes is an event holding the record
 * before and after. This walks those events and gives, for a record that stands now, the record each
 * of its sessions was filed as before dreaming first touched it.
 *
 * Pure: `MemoryStore.dreamEdits` reads the events, once, and only on a run that has a habit to check.
 */

/** One session's own record behind a standing one. */
export interface Original {
	session: string;
	day: string;
	/** The record as it stood before dreaming first merged or reworded it. */
	record: DurableMemory;
}
/** A dreaming event's records, before and after, in the order written. */
export interface DreamEdit { reason: string; before: readonly (DurableMemory | null)[]; after: readonly DurableMemory[] }

/** Every record whose place `ids` took, directly or through others, with them: whatever could have
 * been merged into one of them, and what learning replaced on the way. */
export function lineage(ids: Iterable<string>, memories: Iterable<DurableMemory>): Set<string> {
	const absorbed = new Map<string, string[]>();
	for (const m of memories) if (m.supersededBy) (absorbed.get(m.supersededBy) ?? absorbed.set(m.supersededBy, []).get(m.supersededBy)!).push(m.id);
	const all = new Set(ids);
	for (const id of all) for (const older of absorbed.get(id) ?? []) all.add(older);
	return all;
}

/** Hygiene that files a retired record's sessions with the one that stays (`MemoryStore.addSeen`). */
const PASSES_SESSIONS = /^Dream [a-f0-9]+ hygiene: (?:duplicates|contained)=/u;

/** For each record of `standing`, what each session it was said in said, oldest first. `edits`:
 * dreaming's events, oldest first; those that touch none of its lineage may be left out. `byId`: every record as it is now. */
export function originalsOf(standing: readonly DurableMemory[], edits: Iterable<DreamEdit>, byId: ReadonlyMap<string, DurableMemory> = new Map()): Map<string, Original[]> {
	/** What a record was before dreaming, and the text dreaming last left in it. */
	const known = new Map<string, { record: DurableMemory; written: string }>();
	/** By record: `session\0original record` → original. */
	const said = new Map<string, Map<string, Original>>();
	const observe = (m: DurableMemory): Map<string, Original> => {
		let k = known.get(m.id), list = said.get(m.id) ?? new Map<string, Original>();
		// Another text than dreaming left: the person corrected it, or an undo put it back. What it says
		// now is what its sessions are read by.
		if (k && k.written !== m.content) { k = undefined; list = new Map(); }
		if (!k) known.set(m.id, k = { record: m, written: m.content });
		said.set(m.id, list);
		// Its own source's session, and those a later summary said it again in, word for word. A session
		// that only came with a record it absorbed is that record's.
		const filed = sessionOfSource(k.record.sourceEntryId), passed = new Set([...list.values()].filter((o) => o.record.id !== m.id).map((o) => o.session));
		for (const [session, day] of seenOf(m)) if (session === filed || !passed.has(session)) {
			const key = `${session}\u0000${k.record.id}`;
			if (!list.has(key)) list.set(key, { session, day, record: k.record });
		}
		return list;
	};
	const pass = (from: Map<string, Original>, to: string) => {
		const list = said.get(to) ?? said.set(to, new Map()).get(to)!;
		for (const [key, o] of from) if (!list.has(key)) list.set(key, o);
	};
	/** Whether a model retired `m` as a duplicate. No event says so, nor that it went for another value; but only a duplicate's
	 * sessions were given to the one that stayed (`MemoryStore.addSeen`), which may since have gone in turn. */
	const duplicate = (m: DurableMemory): boolean => {
		const passed = new Set([m.id]);
		for (let by = byId.get(m.supersededBy!); by && !passed.has(by.id); by = by.supersededBy === undefined ? undefined : byId.get(by.supersededBy)) {
			passed.add(by.id);
			const own = sessionOfSource(by.sourceEntryId), given = seenOf(m).filter(([session]) => session !== own);
			if (given.length && String(mergeSeen(seenOf(by), given)) === String(mergeSeen(seenOf(by), []))) return true;
		}
		return false;
	};
	for (const e of edits) {
		const lists = e.before.map((b) => (b ? observe(b) : undefined));
		const stays = new Set(e.after.filter((m) => m.status !== "forgotten").map((m) => m.id));
		e.after.forEach((m, i) => {
			if (stays.has(m.id)) { const k = known.get(m.id); if (k) k.written = m.content; return; }
			// Merged into a record this event kept, or retired as said by another: before that one goes in turn, if it does.
			if (m.supersededBy && lists[i] && (stays.has(m.supersededBy) || PASSES_SESSIONS.test(e.reason) || duplicate(m))) pass(lists[i], m.supersededBy);
		});
	}
	return new Map(standing.map((m) => {
		const list = [...observe(m).values()], sessions = new Set(seenOf(m).map(([session]) => session));
		return [m.id, list.filter((o) => sessions.has(o.session)).sort((a, b) => a.day.localeCompare(b.day) || a.session.localeCompare(b.session))];
	}));
}
