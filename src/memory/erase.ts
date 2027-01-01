import { readdirSync } from "node:fs";
import { join } from "node:path";
import { LEGACY_FILES } from "./legacy-files.ts";

/** What an erase leaves in the store (design doc, U4): everything not named here goes. A new table or
 * metadata key must be decided on: `erase.test.ts` lists them all and fails for one that is not. */
export const KEPT_TABLES: ReadonlySet<string> = new Set([
	"metadata",
	// What calls cost and which routes rest, or erasing would be a way past the call ceilings. The source ids
	// in `model_calls` hold a fingerprint of what the person said, and are replaced.
	"model_calls", "route_health", "route_stats", "route_yield",
]);
/** `legacy_import` is set to `not_found`, or the old ledgers beside the store would be imported again.
 * `resident_notice` holds a time only: what it told the person about the block is as true afterwards.
 * `program_messages` holds hashes: a conversation from before that goes on must still not take a program's words for the person's. */
export const KEPT_METADATA: ReadonlySet<string> = new Set(["schema", "redaction", "legacy_import", "erased", "resident_notice", "speakers_since", "program_messages"]);

/** The last time the memory was erased: metadata `erased`. What is told apart by it is `id`. */
export interface EraseMark {
	id: string;
	/** Milliseconds: nothing said before it is learned again. */
	at: number;
	/** The database file and its log were rewritten since, so no old text is left in their free pages. */
	scrubbed: boolean;
}
export function parseEraseMark(value: unknown): EraseMark | undefined {
	try {
		const mark = JSON.parse(String(value)) as Partial<EraseMark> | null;
		return mark && typeof mark.id === "string" && mark.id && Number.isSafeInteger(mark.at) ? { id: mark.id, at: mark.at!, scrubbed: mark.scrubbed === true } : undefined;
	} catch { return undefined; }
}

/** What a store's view was made for is over (`MemoryStore.sinceNow`, `dreaming`): the memory was erased, or
 * another process has the dream. Nothing was written, and it is no failure to report. */
export class Overtaken extends Error {}

export interface Erased {
	/** When: nothing said before it is learned again. */
	at: string;
	/** How many of each there were, retired ones included. */
	memories: number;
	events: number;
	sources: number;
	/** False when another process kept the file busy: nothing can be read any more, but old text may still be in
	 * free parts of the file. The next process to open the store tries again, and so does another `erase()`. */
	scrubbed: boolean;
	/** The paths of files in the store's directory that hold old content and were left: backups, exports, old ledgers. */
	files: string[];
}

/** The copies of a store's content that lie beside it, which an erase does not touch: they were made as files. */
export function copiesIn(stateDir: string): string[] {
	const found: string[] = [];
	const walk = (directory: string): void => {
		let entries;
		try { entries = readdirSync(directory, { withFileTypes: true }); } catch { return; }
		for (const entry of entries) {
			if (entry.isDirectory()) walk(join(directory, entry.name));
			else found.push(join(directory, entry.name));
		}
	};
	for (const name of ["backups", "exports", "legacy-archives"]) walk(join(stateDir, name));
	const ledgers = new Set<string>(["memories.jsonl", "memory-actions.jsonl", ...LEGACY_FILES]);
	try { for (const name of readdirSync(stateDir)) if (ledgers.has(name)) found.push(join(stateDir, name)); } catch { /* the store's own directory is there */ }
	return found.sort();
}
