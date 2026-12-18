import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Dreaming's own settings. A separate file from recovery.json on purpose: older releases reject
 * unknown keys there, and a downgrade must never disable memory because dreaming was configured. */
export interface DreamPolicy {
	enabled: boolean;
	/** Hours since the last completed run before an automatic one. */
	minHours: number;
	/** Distinct Pi sessions captured since the last run that count as new material... */
	minSessions: number;
	/** ...or memory changes recorded since then, whichever comes first. */
	minChanges: number;
	groupsPerRun: number;
	callsPerRun: number;
	/** Whether a run also looks for habits: one more call at most, which groups the person's
	 * preferences and decisions by what they say; a habit is kept once it was said in enough sessions
	 * (patterns.ts). Off by default until the settled Phase 3 design (docs/phase3-profile) lands and
	 * passes its acceptance lines. Older releases reject this key, and an invalid dream.json turns
	 * dreaming off. */
	habits: boolean;
	/** Whether the profile's members that apply here go into the system prompt at the front, as a few
	 * fixed lines a session (resident.ts), ahead of the digest. Only with `habits` on too: with it off,
	 * the profile is not kept up to date. Off by default until the enabling release (docs/phase3-profile);
	 * releases before 0.13.0 reject the key, and an invalid dream.json turns dreaming off. */
	resident: boolean;
}
export const DEFAULT_DREAM_POLICY: DreamPolicy = { enabled: true, minHours: 24, minSessions: 5, minChanges: 40, groupsPerRun: 24, callsPerRun: 6, habits: false, resident: false };
const BOUNDS: Record<Exclude<keyof DreamPolicy, "enabled" | "habits" | "resident">, [number, number]> = {
	minHours: [1, 720], minSessions: [1, 100], minChanges: [1, 10_000], groupsPerRun: [1, 100], callsPerRun: [1, 20],
};
/** Fixed and safe to show: it names the file, never its contents. */
export const INVALID_DREAM_POLICY = "Invalid dream.json";

/** The checks dream.json must pass, shared with a host-set policy. Undefined when invalid. */
function checkDreamPolicy(value: unknown): DreamPolicy | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	if (Object.keys(value).some((k) => !Object.hasOwn(DEFAULT_DREAM_POLICY, k))) return undefined;
	const p = { ...DEFAULT_DREAM_POLICY, ...value } as DreamPolicy;
	if (typeof p.enabled !== "boolean" || typeof p.habits !== "boolean" || typeof p.resident !== "boolean") return undefined;
	for (const [key, [min, max]] of Object.entries(BOUNDS)) {
		const n = p[key as keyof typeof BOUNDS];
		if (!Number.isSafeInteger(n) || n < min || n > max) return undefined;
	}
	return p;
}

/** Missing file: defaults. Invalid file: dreaming off and the reason shown; memory itself unaffected. */
export function loadDreamPolicy(dir: string): { policy: DreamPolicy; error?: string } {
	let value: unknown;
	try {
		const text = readFileSync(join(dir, "dream.json"), "utf8");
		if (Buffer.byteLength(text) > 4096) throw new Error();
		value = JSON.parse(text);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { policy: { ...DEFAULT_DREAM_POLICY } };
		return { policy: { ...DEFAULT_DREAM_POLICY, enabled: false }, error: INVALID_DREAM_POLICY };
	}
	const policy = checkDreamPolicy(value);
	return policy ? { policy } : { policy: { ...DEFAULT_DREAM_POLICY, enabled: false }, error: INVALID_DREAM_POLICY };
}

/** Where the host defaults differ: automatic dreaming is off until the host turns it on. Habits are
 * off until the host turns them on too, whatever the standalone default: a habit is a new record its
 * policy has not judged yet. So is the resident block: off, a host's system prompt gains no bytes (I16). */
export const HOST_DREAM_DEFAULTS = { enabled: false, habits: false, resident: false } as const;
/** Dreaming settings set by the host that embeds this extension, over the host defaults. dream.json is
 * then never read. Invalid: thrown at load, as the host's own configuration error. */
export function hostDreamPolicy(value: Partial<DreamPolicy> = {}): DreamPolicy {
	const plain = value && typeof value === "object" && !Array.isArray(value);
	// A key left undefined (an unset optional field of the host's configuration) keeps its host default.
	const set = plain ? Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) : value;
	const policy = checkDreamPolicy(plain ? { ...HOST_DREAM_DEFAULTS, ...set } : value);
	if (!policy) throw new Error("Invalid host dream policy: an unknown key, or a value outside the bounds dream.json accepts");
	return policy;
}
