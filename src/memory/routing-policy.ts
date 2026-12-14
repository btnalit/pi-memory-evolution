import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Extension policy only: model catalog, credentials and the default model belong to Pi. */
export interface RoutingPolicy {
 crossProviderFallback: boolean;
 fallbackModels: string[];
 callsPerHour: number;
 sourceCalls: number;
 sourceModels: number;
 timeoutMs: number;
 sourceTimeMs: number;
 dailyEstimatedUsd: number | null;
 /** Per-call ceiling for a model on the user's own machine or network (locality.ts). From locality.json. */
 localTimeoutMs: number;
 /** `provider` or `provider/model` → where it runs, when the endpoint alone says otherwise. From locality.json. */
 locality: Record<string, 'local' | 'remote'>;
 /** Set when locality.json exists but is invalid: its overrides are ignored and the defaults apply. */
 localityError?: string;
}
/** Fixed and safe to show a user: it names the file, never its contents. */
export const INVALID_POLICY_MESSAGE = 'Invalid recovery.json';
export const INVALID_LOCALITY_MESSAGE = 'Invalid locality.json';
/** The keys recovery.json accepts. New settings do not go here: older releases reject unknown keys in
 * recovery.json, and a downgrade must never disable memory because a newer setting was used. */
const RECOVERY_DEFAULTS = {
 crossProviderFallback: true, fallbackModels: [] as string[], callsPerHour: 20, sourceCalls: 4, sourceModels: 2,
 timeoutMs: 120_000, sourceTimeMs: 300_000, dailyEstimatedUsd: null as number | null,
};
type LocalityPolicy = Pick<RoutingPolicy, 'localTimeoutMs' | 'locality'>;
const LOCALITY_DEFAULTS: LocalityPolicy = { localTimeoutMs: 300_000, locality: {} };
export const DEFAULT_POLICY: RoutingPolicy = { ...RECOVERY_DEFAULTS, ...LOCALITY_DEFAULTS };

/** The checks locality.json must pass, shared with a host-set policy. Undefined when invalid. */
function checkLocality(value: unknown): LocalityPolicy | undefined {
 const p = { ...LOCALITY_DEFAULTS, locality: {}, ...(value && typeof value === 'object' && !Array.isArray(value) ? value : {}) } as LocalityPolicy;
 if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !Object.hasOwn(LOCALITY_DEFAULTS, k))
  || !Number.isSafeInteger(p.localTimeoutMs) || p.localTimeoutMs < 1000 || p.localTimeoutMs > 600_000
  || !p.locality || typeof p.locality !== 'object' || Array.isArray(p.locality) || Object.keys(p.locality).length > 32
  || !Object.entries(p.locality).every(([k, v]) => k.length > 0 && k.length <= 200 && !/\s/u.test(k) && (v === 'local' || v === 'remote')))
  return undefined;
 return { localTimeoutMs: p.localTimeoutMs, locality: { ...p.locality } };
}
/** The checks recovery.json must pass, shared with a host-set policy. Undefined when invalid. */
function checkRecovery(value: unknown): typeof RECOVERY_DEFAULTS | undefined {
 if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
 const p = { ...RECOVERY_DEFAULTS, ...value } as typeof RECOVERY_DEFAULTS;
 const bounds = { callsPerHour: [1, 1000], sourceCalls: [1, 8], sourceModels: [1, 3], timeoutMs: [1000, 120_000], sourceTimeMs: [1000, 600_000] };
 if (Object.keys(value).some(k => !Object.hasOwn(RECOVERY_DEFAULTS, k)) || typeof p.crossProviderFallback !== 'boolean'
  || !Array.isArray(p.fallbackModels) || p.fallbackModels.length > 16 || !p.fallbackModels.every(m => typeof m === 'string' && m.length <= 200 && /^[^\s/]+\/.+$/u.test(m))
  || Object.entries(bounds).some(([k, [min, max]]) => !Number.isSafeInteger(p[k as keyof typeof bounds]) || p[k as keyof typeof bounds] < min || p[k as keyof typeof bounds] > max)
  || (p.dailyEstimatedUsd !== null && (!Number.isFinite(p.dailyEstimatedUsd) || p.dailyEstimatedUsd <= 0 || p.dailyEstimatedUsd > 1000))) return undefined;
 return p;
}

/** locality.json, beside recovery.json and in its own file for the same reason as dream.json. Missing:
 * defaults. Invalid: defaults too, and the reason is shown; routing and learning are unaffected. */
export function loadLocalityPolicy(dir: string): LocalityPolicy & { error?: string } {
 const defaults = () => ({ ...LOCALITY_DEFAULTS, locality: {} });
 let value: unknown;
 try { const text = readFileSync(join(dir, 'locality.json'), 'utf8'); if (Buffer.byteLength(text) > 8192) throw new Error(); value = JSON.parse(text); }
 catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? defaults() : { ...defaults(), error: INVALID_LOCALITY_MESSAGE }; }
 return checkLocality(value) ?? { ...defaults(), error: INVALID_LOCALITY_MESSAGE };
}
export function loadRoutingPolicy(dir: string): RoutingPolicy {
 const { error: localityError, ...local } = loadLocalityPolicy(dir);
 const withLocality = (p: typeof RECOVERY_DEFAULTS): RoutingPolicy => ({ ...p, ...local, ...(localityError ? { localityError } : {}) });
 let value: unknown;
 try { const text = readFileSync(join(dir, 'recovery.json'), 'utf8'); if (Buffer.byteLength(text) > 8192) throw new Error(); value = JSON.parse(text); }
 catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return withLocality({ ...RECOVERY_DEFAULTS, fallbackModels: [] }); throw new Error(INVALID_POLICY_MESSAGE); }
 const p = checkRecovery(value);
 if (!p) throw new Error(INVALID_POLICY_MESSAGE);
 return withLocality(p);
}

/** What an embedding host may set: any key recovery.json or locality.json accepts, with the same bounds. */
export type HostRoutingPolicy = Partial<Omit<RoutingPolicy, 'localityError'>>;
/** Where the host defaults differ from the standalone ones: an embedded extension sends sources to
 * no model but the active one unless the host opts in. */
export const HOST_ROUTING_DEFAULTS = { crossProviderFallback: false } as const;
/** A routing policy set by the host that embeds this extension, over the host defaults. It replaces
 * recovery.json and locality.json entirely: neither file is read, so nothing that can write the
 * store directory can change routing. A host's mistake is its own configuration error, so it
 * throws at load instead of being shown later as a file to fix. */
export function hostRoutingPolicy(value: HostRoutingPolicy = {}): RoutingPolicy {
 if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid host routing policy');
 const recovery: Record<string, unknown> = { ...HOST_ROUTING_DEFAULTS }, locality: Record<string, unknown> = {};
 for (const [key, v] of Object.entries(value)) {
  if (v === undefined) continue; // an optional field left unset keeps its default
  if (Object.hasOwn(RECOVERY_DEFAULTS, key)) recovery[key] = v;
  else if (Object.hasOwn(LOCALITY_DEFAULTS, key)) locality[key] = v;
  else throw new Error(`Invalid host routing policy: unknown key ${JSON.stringify(key)}`);
 }
 const r = checkRecovery(recovery), l = checkLocality(locality);
 if (!r || !l) throw new Error('Invalid host routing policy: a value is outside the bounds recovery.json and locality.json accept');
 return { ...r, fallbackModels: [...r.fallbackModels], ...l };
}
