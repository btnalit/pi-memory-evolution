import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { DurableMemory } from "../memory/memory-store.ts";

type Entry = { id: string; type: string; message?: { role?: string; timestamp?: number } };

/** Records captured on a /tree branch of the current session that is not the active one. The anchor is
 * read from the source id a record already carries: a compaction names its entry
 * (`compact:<session>:<entry>`), as does a session tail (`tail:<session>:<entry>`), a user or progress source the timestamp of the user message it came
 * from (`user:<session>:<timestamp>:…`). Pi keeps every branch in the one session file, so an anchor
 * of this session that is not on the active path is on a branch the user moved away from.
 *
 * A label, never a filter: Pi leaves files as they are when it moves along the tree, so that state may
 * still be true. Records of other sessions (a /fork starts a new one), merges, manual edits and hosts
 * without the tree API are unknown here and stay unlabeled, exactly as before. */
export function inactiveBranch(ctx: ExtensionContext | undefined, memories: readonly DurableMemory[]): Set<string> {
	const left = new Set<string>();
	try {
		const manager = ctx?.sessionManager as { getSessionId?: () => string; getBranch?: () => Entry[] } | undefined;
		if (typeof manager?.getSessionId !== "function" || typeof manager.getBranch !== "function") return left;
		const session = manager.getSessionId();
		const anchored = memories.flatMap((m) => {
			const [kind, owner, ...rest] = (m.evidence?.sourceId ?? m.sourceEntryId).split(":");
			const entry = kind === "compact" || kind === "tail";
			const anchor = entry ? rest.join(":") : kind === "user" || kind === "progress" ? rest[0] : undefined;
			return owner === session && anchor ? [{ id: m.id, compaction: entry, anchor }] : [];
		});
		if (!anchored.length) return left;
		const path = manager.getBranch();
		const entries = new Set(path.map((e) => e.id));
		const asked = new Set(path.flatMap((e) => e.type === "message" && e.message?.role === "user" ? [String(e.message.timestamp)] : []));
		for (const { id, compaction, anchor } of anchored) if (!(compaction ? entries.has(anchor) : asked.has(anchor))) left.add(id);
	} catch { left.clear(); }
	return left;
}
