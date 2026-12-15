import type { DurableMemory } from "./memory-store.ts";

/** Where a record's claim came from, in the words a host shows its user:
 * - `stated`: the user said it; `stated/model` in a digest means a learning model extracted it
 *   from the user's own message, so the wording is the model's;
 * - `inferred`: concluded from a session summary, by a model or by the local heading heuristic
 *   (a dreaming merge or rewrite keeps the basis of the records it combines);
 * - `observed`: taken from a tool result the agent saw (progress on the work);
 * - `corrected`: the user corrected it by hand (`/memory correct`);
 * - `unknown`: no evidence recorded, as for imported legacy records. */
export type Provenance = "stated" | "inferred" | "observed" | "corrected" | "unknown";

const BY_BASIS: Record<string, Provenance> = {
	user_statement: "stated", summary: "inferred", tool_observation: "observed", manual_correction: "corrected",
};

export function provenanceOf(memory: Pick<DurableMemory, "evidence">): Provenance {
	return BY_BASIS[memory.evidence?.basis ?? ""] ?? "unknown";
}
