import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { DurableMemory } from "../memory/memory-store.ts";

type Entry = { id: string; type: string; message?: { role?: string; timestamp?: number } };
/** Where in a session file a source was captured, read from the id it already carries: a compaction
 * names its entry, a user or progress source the timestamp of the user message it came from. */
function anchor(sourceId: string): { entry: string } | { at: number } | undefined {
	const [kind, , third] = sourceId.split(":");
	if (kind === "compact") return { entry: sourceId.split(":").slice(2).join(":") };
	if ((kind === "user" || kind === "progress") && Number.isFinite(Number(third))) return { at: Number(third) };
	return undefined;
}
const index = (entries: readonly Entry[]) => ({ ids: new Set(entries.map((e) => e.id)),
	at: new Set(entries.flatMap((e) => e.type === "message" && e.message?.role === "user" ? [e.message.timestamp] : [])) });

/** Records captured on a /tree branch of this session file that is not the active one. A label, never
 * a filter: Pi leaves files as they are when it moves along the tree, so that state may still be true.
 * Records from other session files, merges, manual edits and hosts without the tree API are unknown
 * here and stay unlabeled, exactly as before. */
export function inactiveBranch(ctx: ExtensionContext | undefined, memories: readonly DurableMemory[]): Set<string> {
	const left = new Set<string>();
	const anchored = memories.flatMap((m) => { const a = anchor(m.evidence?.sourceId ?? m.sourceEntryId); return a ? [[m.id, a] as const] : []; });
	if (!anchored.length || !ctx) return left;
	let file: ReturnType<typeof index>, path: ReturnType<typeof index>;
	try {
		const manager = ctx.sessionManager as { getEntries?: () => Entry[]; getBranch?: () => Entry[] };
		if (typeof manager.getEntries !== "function" || typeof manager.getBranch !== "function") return left;
		file = index(manager.getEntries()); path = index(manager.getBranch());
	} catch { return left; }
	for (const [id, a] of anchored) {
		const here = (i: typeof file) => "entry" in a ? i.ids.has(a.entry) : i.at.has(a.at);
		if (here(file) && !here(path)) left.add(id);
	}
	return left;
}
