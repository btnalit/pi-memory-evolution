import type { DurableMemory } from "./memory-store.ts";
import { retrieveMemories, resolveRecallQuery } from "./retriever.ts";
import { buildRuntimeDigest } from "../injector/digest.ts";
import { redact } from "./privacy.ts";

/** An explicit lookup names its subject, so it can afford a little more than the unprompted digest. */
export const RECALL_LIMIT = 5, RECALL_MAX_BYTES = 3072;
const NONE = "No matching recallable memory. This is not proof the subject was never stored; try a specific subject or known alias, not arbitrary recent records.";

/** The explicit memory_recall lookup: what the tool returns for one query. */
export function recall(memories: readonly DurableMemory[], text: string, now = Date.now(), inactive: (selected: readonly DurableMemory[]) => ReadonlySet<string> = () => new Set()) {
	const query = resolveRecallQuery(redact(text));
	// Asked for explicitly, so dormancy does not apply: it governs what is pushed into a session
	// unprompted, not what can be found. Dormant records come back marked.
	const result = retrieveMemories(query.query ? memories : [], query, RECALL_LIMIT, now, { includeDormant: true, explicit: true });
	let out = buildRuntimeDigest(result.selected, query, now, inactive(result.selected), RECALL_MAX_BYTES);
	if (out && result.diagnostics.more) out += `${result.diagnostics.more} more matched; name a narrower subject to reach them.\n`;
	// An empty answer names what the store does hold, so "not stored" reads differently from "missed".
	if (!out) out = [NONE, catalog(memories)].filter(Boolean).join('\n');
	return { selected: result.selected, text: out, diagnostics: result.diagnostics };
}

/** What origins the store holds, so an empty answer can tell "not stored here" from "missed". */
function catalog(memories: readonly DurableMemory[]): string {
	const by = new Map<string, { n: number; latest: string }>();
	for (const m of memories) {
		if (m.status === 'forgotten' || m.status === 'conflicted') continue;
		const row = by.get(m.scope) ?? { n: 0, latest: '' };
		row.n++; if (m.updatedAt > row.latest) row.latest = m.updatedAt;
		by.set(m.scope, row);
	}
	const rows = [...by].sort((a, b) => b[1].latest.localeCompare(a[1].latest)).slice(0, 8);
	return rows.length ? `Stored origins: ${rows.map(([scope, r]) => `${redact(scope.split(/[\\/]/u).at(-1) || scope)} (${r.n}, latest ${r.latest.slice(0, 10)})`).join('; ')}.` : '';
}
