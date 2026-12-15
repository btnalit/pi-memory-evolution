import type { DurableMemory } from "./memory-store.ts";
import { retrieveMemories, resolveRecallQuery } from "./retriever.ts";
import { buildRuntimeDigest, type EvidenceWords } from "../injector/digest.ts";
import { redact } from "./privacy.ts";

/** An explicit lookup names its subject, so it can afford more than the 3 claims / 2048 bytes pushed unasked. */
export const RECALL_BUDGET = { rows: 5, bytes: 3072 };
const NONE = "No matching recallable memory. This is not proof the subject was never stored; try a specific subject or known alias, not arbitrary recent records.";

/** The memory_recall tool's answer to one query. Read-only: no score, evidence or query is stored. */
/** `memories` may be a function: it is then called only when the query has words to search for (a host
 * filter is not asked about every record for a query that recalls nothing). `words` labels evidence as
 * the digest does: `basis` standalone, `provenance` for an embedded host. */
export function recall(memories: readonly DurableMemory[] | (() => readonly DurableMemory[]), text: string, now = Date.now(), inactive: (selected: readonly DurableMemory[]) => ReadonlySet<string> = () => new Set(), words: EvidenceWords = "basis") {
	const query = resolveRecallQuery(redact(text));
	// Asked for explicitly, so dormancy does not apply: it governs what is pushed into a session
	// unprompted, not what can be found. Dormant records come back marked `stale` with their age.
	const candidates = !query.query ? [] : typeof memories === "function" ? memories() : memories;
	const result = retrieveMemories(candidates, query, RECALL_BUDGET.rows, now, { includeDormant: true });
	return { selected: result.selected, text: buildRuntimeDigest(result.selected, query, now, inactive(result.selected), RECALL_BUDGET, undefined, words) ?? NONE };
}
