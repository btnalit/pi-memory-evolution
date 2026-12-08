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
}
export const DEFAULT_DREAM_POLICY: DreamPolicy = { enabled: true, minHours: 24, minSessions: 5, minChanges: 40, groupsPerRun: 24, callsPerRun: 6 };
const BOUNDS: Record<Exclude<keyof DreamPolicy, "enabled">, [number, number]> = {
	minHours: [1, 720], minSessions: [1, 100], minChanges: [1, 10_000], groupsPerRun: [1, 100], callsPerRun: [1, 20],
};
/** Fixed and safe to show: it names the file, never its contents. */
export const INVALID_DREAM_POLICY = "Invalid dream.json";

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
	const invalid = { policy: { ...DEFAULT_DREAM_POLICY, enabled: false }, error: INVALID_DREAM_POLICY };
	if (!value || typeof value !== "object" || Array.isArray(value)) return invalid;
	if (Object.keys(value).some((k) => !Object.hasOwn(DEFAULT_DREAM_POLICY, k))) return invalid;
	const p = { ...DEFAULT_DREAM_POLICY, ...value } as DreamPolicy;
	if (typeof p.enabled !== "boolean") return invalid;
	for (const [key, [min, max]] of Object.entries(BOUNDS)) {
		const n = p[key as keyof typeof BOUNDS];
		if (!Number.isSafeInteger(n) || n < min || n > max) return invalid;
	}
	return { policy: p };
}
