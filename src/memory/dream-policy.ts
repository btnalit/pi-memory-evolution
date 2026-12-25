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
	/** Whether a run also looks for habits: at most four more answers, one that groups the person's
	 * preferences and decisions by what they say and up to three that check a wording before it comes in
	 * (entry.ts; the second and third only for what the person said outright), each asked once of another
	 * model when no answer came; a habit is kept once it was said in enough sessions, or outright (patterns.ts). On by default for a standalone install, so that real use
	 * shows what is wrong: acceptance line 4, no wrong line in the profile (docs/phase3-profile), is
	 * not passed. A host's own default stays off (`HOST_DREAM_DEFAULTS`). Releases before 0.13.0 reject
	 * this key, and an invalid dream.json turns dreaming off. */
	habits: boolean;
	/** Whether the profile's members that apply here go into the system prompt at the front, as a few
	 * fixed lines a session (resident.ts), ahead of the digest. Only with `habits` on too: with it off,
	 * the profile is not kept up to date. On by default for a standalone install, so that real use shows
	 * what is wrong: acceptance line 3, its echo, is not passed and its fix not measured again with a model,
	 * 5, how much it helps, was not run, and one figure of line 1 is over its line with the block on
	 * (docs/phase3-profile). A host's own default stays off
	 * (`HOST_DREAM_DEFAULTS`). Releases before 0.13.0 reject the key, and an invalid dream.json turns
	 * dreaming and the block off. */
	resident: boolean;
	/** The probe (T8): an inferred member in the resident block this many versions in a row is taken out of
	 * it for a while, and back as soon as the person says it again in a session of their own; 0 turns
	 * the probe off, else 3 to 8. A value outside that is read as 4, with a warning. */
	probeEvery: number;
}
export const DEFAULT_DREAM_POLICY: DreamPolicy = { enabled: true, minHours: 24, minSessions: 5, minChanges: 40, groupsPerRun: 24, callsPerRun: 6, habits: true, resident: true, probeEvery: 4 };
const BOUNDS: Record<Exclude<keyof DreamPolicy, "enabled" | "habits" | "resident" | "probeEvery">, [number, number]> = {
	minHours: [1, 720], minSessions: [1, 100], minChanges: [1, 10_000], groupsPerRun: [1, 100], callsPerRun: [1, 20],
};
/** Fixed and safe to show: it names the file, never its contents. */
export const INVALID_DREAM_POLICY = "Invalid dream.json";
/** The probe is on by default, so a value outside its range does not turn dreaming off: it is read as
 * the default, and said (T8 convention 7). */
export const PROBE_EVERY_WARNING = "probeEvery must be 0 or 3 to 8; 4 is used";
const probeEveryValid = (n: unknown): boolean => n === 0 || (Number.isSafeInteger(n) && (n as number) >= 3 && (n as number) <= 8);

/** The checks dream.json must pass, shared with a host-set policy. Undefined when invalid. A probe
 * setting out of range is read as the default (`PROBE_EVERY_WARNING`). */
function checkDreamPolicy(value: unknown): DreamPolicy | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	if (Object.keys(value).some((k) => !Object.hasOwn(DEFAULT_DREAM_POLICY, k))) return undefined;
	const p = { ...DEFAULT_DREAM_POLICY, ...value } as DreamPolicy;
	if (!probeEveryValid(p.probeEvery)) p.probeEvery = DEFAULT_DREAM_POLICY.probeEvery;
	if (typeof p.enabled !== "boolean" || typeof p.habits !== "boolean" || typeof p.resident !== "boolean") return undefined;
	for (const [key, [min, max]] of Object.entries(BOUNDS)) {
		const n = p[key as keyof typeof BOUNDS];
		if (!Number.isSafeInteger(n) || n < min || n > max) return undefined;
	}
	return p;
}

/** Missing file: defaults. Invalid file: dreaming and the resident block off (a person may have turned it off in the
 * very file) and the reason shown; memory itself unaffected. */
export function loadDreamPolicy(dir: string): { policy: DreamPolicy; error?: string; warning?: string } {
	let value: unknown;
	try {
		const text = readFileSync(join(dir, "dream.json"), "utf8");
		if (Buffer.byteLength(text) > 4096) throw new Error();
		value = JSON.parse(text);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { policy: { ...DEFAULT_DREAM_POLICY } };
		return { policy: { ...DEFAULT_DREAM_POLICY, enabled: false, resident: false }, error: INVALID_DREAM_POLICY };
	}
	const policy = checkDreamPolicy(value);
	if (!policy) return { policy: { ...DEFAULT_DREAM_POLICY, enabled: false, resident: false }, error: INVALID_DREAM_POLICY };
	return Object.hasOwn(value as object, "probeEvery") && !probeEveryValid((value as { probeEvery?: unknown }).probeEvery) ? { policy, warning: PROBE_EVERY_WARNING } : { policy };
}

/** Where the host defaults differ: automatic dreaming is off until the host turns it on. Habits are
 * off until the host turns them on too, whatever the standalone default: a habit is a new record its
 * policy has not judged yet. So is the resident block, on in a standalone install: off, a host's system
 * prompt gains no bytes (I16). */
export const HOST_DREAM_DEFAULTS = { enabled: false, habits: false, resident: false } as const;
/** Dreaming settings set by the host that embeds this extension, over the host defaults. dream.json is
 * then never read. Invalid: thrown at load, as the host's own configuration error. */
export function hostDreamPolicy(value: Partial<DreamPolicy> = {}): DreamPolicy {
	const plain = value && typeof value === "object" && !Array.isArray(value);
	// A key left undefined (an unset optional field of the host's configuration) keeps its host default.
	const set = plain ? Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) : value;
	// A host's own value out of range is its configuration error, thrown like any other bound.
	const probe = plain ? (set as { probeEvery?: unknown }).probeEvery : undefined;
	const policy = probe === undefined || probeEveryValid(probe) ? checkDreamPolicy(plain ? { ...HOST_DREAM_DEFAULTS, ...set } : value) : undefined;
	if (!policy) throw new Error("Invalid host dream policy: an unknown key, or a value outside the bounds dream.json accepts");
	return policy;
}
