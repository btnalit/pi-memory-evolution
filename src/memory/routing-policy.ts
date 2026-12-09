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

/** locality.json, beside recovery.json and in its own file for the same reason as dream.json. Missing:
 * defaults. Invalid: defaults too, and the reason is shown; routing and learning are unaffected. */
export function loadLocalityPolicy(dir: string): LocalityPolicy & { error?: string } {
 const defaults = () => ({ ...LOCALITY_DEFAULTS, locality: {} });
 let value: unknown;
 try { const text = readFileSync(join(dir, 'locality.json'), 'utf8'); if (Buffer.byteLength(text) > 8192) throw new Error(); value = JSON.parse(text); }
 catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? defaults() : { ...defaults(), error: INVALID_LOCALITY_MESSAGE }; }
 const p = { ...defaults(), ...(value && typeof value === 'object' && !Array.isArray(value) ? value : {}) } as LocalityPolicy;
 if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !Object.hasOwn(LOCALITY_DEFAULTS, k))
  || !Number.isSafeInteger(p.localTimeoutMs) || p.localTimeoutMs < 1000 || p.localTimeoutMs > 600_000
  || !p.locality || typeof p.locality !== 'object' || Array.isArray(p.locality) || Object.keys(p.locality).length > 32
  || !Object.entries(p.locality).every(([k, v]) => k.length > 0 && k.length <= 200 && !/\s/u.test(k) && (v === 'local' || v === 'remote')))
  return { ...defaults(), error: INVALID_LOCALITY_MESSAGE };
 return { localTimeoutMs: p.localTimeoutMs, locality: { ...p.locality } };
}
export function loadRoutingPolicy(dir: string): RoutingPolicy {
 const { error: localityError, ...local } = loadLocalityPolicy(dir);
 const withLocality = (p: typeof RECOVERY_DEFAULTS): RoutingPolicy => ({ ...p, ...local, ...(localityError ? { localityError } : {}) });
 let value: unknown;
 try { const text = readFileSync(join(dir, 'recovery.json'), 'utf8'); if (Buffer.byteLength(text) > 8192) throw new Error(); value = JSON.parse(text); }
 catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return withLocality({ ...RECOVERY_DEFAULTS, fallbackModels: [] }); throw new Error(INVALID_POLICY_MESSAGE); }
 if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(INVALID_POLICY_MESSAGE);
 const p = { ...RECOVERY_DEFAULTS, ...value } as typeof RECOVERY_DEFAULTS;
 const bounds = { callsPerHour: [1, 1000], sourceCalls: [1, 8], sourceModels: [1, 3], timeoutMs: [1000, 120_000], sourceTimeMs: [1000, 600_000] };
 if (Object.keys(value).some(k => !Object.hasOwn(RECOVERY_DEFAULTS, k)) || typeof p.crossProviderFallback !== 'boolean'
  || !Array.isArray(p.fallbackModels) || p.fallbackModels.length > 16 || !p.fallbackModels.every(m => typeof m === 'string' && m.length <= 200 && /^[^\s/]+\/.+$/u.test(m))
  || Object.entries(bounds).some(([k, [min, max]]) => !Number.isSafeInteger(p[k as keyof typeof bounds]) || p[k as keyof typeof bounds] < min || p[k as keyof typeof bounds] > max)
  || (p.dailyEstimatedUsd !== null && (!Number.isFinite(p.dailyEstimatedUsd) || p.dailyEstimatedUsd <= 0 || p.dailyEstimatedUsd > 1000))) throw new Error(INVALID_POLICY_MESSAGE);
 return withLocality(p);
}
