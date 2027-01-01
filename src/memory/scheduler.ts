import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { completeMemory, type CompleteMemory } from '../adapter/pi-api.ts';
import { modelLabel } from './diagnostics.ts';
import { evolve, HeldBack, type CallHooks } from './evolution.ts';
import { FAILURE_WINDOW_MS, REFUSED, failureCode, type FailureCode } from './recovery.ts';
import type { MemoryStore, RetryMode } from './memory-store.ts';
import { EMPTY_RECORD, proven, reliability, unreliable, yieldsNothing } from './route-stats.ts';
import { FAILURE_CODES } from './recovery.ts';
import { localityOf } from './locality.ts';

type Model = NonNullable<ExtensionContext['model']>;
export const modelKey = (model: Model): string => modelLabel(`${model.provider}/${model.id}`);
/** Which kind of stand-in a failure calls for. A route failure (credentials, quota, limits, an outage)
 * is about the provider, so the same model reached another way is the best substitute. A model
 * failure (an unusable reply, a refused request) would likely repeat on any route to the same model,
 * so a different model is. A capacity failure needs a larger window or output ceiling. */
type FailureClass = 'route' | 'model' | 'context' | 'output';
function classOf(code?: FailureCode): FailureClass | undefined {
 if (!code) return undefined;
 if (['auth', 'quota', 'rate_limit', 'provider', 'timeout', 'interrupted'].includes(code)) return 'route';
 if (['invalid_output', 'request', 'safety'].includes(code)) return 'model';
 return code === 'context_limit' ? 'context' : code === 'output_limit' ? 'output' : undefined;
}
/** Catalog pricing per million tokens. Zero is how custom and local entries say "not stated", not free. */
const priceOf = (m: Model): number | undefined => {
 const total = (m.cost?.input ?? 0) + (m.cost?.output ?? 0);
 return Number.isFinite(total) && total > 0 ? total : undefined;
};

/** Catalog lookup only: no paid probes, credential reads, or changes to the foreground model.
 *
 * The primary is always the model the user chose in Pi; everything here is about what stands in for
 * it, and nothing names a model. Order, most important first:
 * 1. Routes this store has seen give unusable replies or refuse the request (route-stats.ts) go last.
 *    Then stand-ins on the other side of the primary's locality (local machine/network vs hosted).
 * 2. The kind of stand-in the failure calls for (`classOf`): the same model by another route - equal
 *    reasoning, no smaller window or output ceiling - when a provider failed; another model when the
 *    reply was unusable; a larger window or ceiling when one was too small.
 * 3. The user's price tier, as the one quality signal every catalog carries: within an eighth of the
 *    primary's price and not above it first, closest first; then up to twice it; then unpriced; then
 *    far cheaper; then far dearer. A stand-in costs about what the user already chose to pay, and a
 *    model a few hundred times cheaper is not the first to rewrite what the primary could not.
 * 4. Within a band: routes that have given usable replies here first, since a catalog lists models
 *    a user may hold no credit for; then reasoning like the primary's before the price gap; then the
 *    better record, then the name, for a stable order.
 * With no price for the primary there is no tier to match, and priced routes go cheapest first. */
export function routeCandidates(ctx: ExtensionContext, store: MemoryStore, failure?: FailureCode, failed?: Model): Model[] {
 const primary = ctx.model;
 if (!primary) return [];
 if (!store.policy.crossProviderFallback) return [primary];
 const available = typeof ctx.modelRegistry?.getAvailable === 'function' ? ctx.modelRegistry.getAvailable() : [];
 const order = store.policy.fallbackModels;
 // A sibling on the same provider shares credentials and account quota, so it is never chosen
 // automatically. An explicit allowlist entry is the operator overriding that, and it is the only
 // redundancy available when Pi has a single configured provider.
 const fallback = [...new Map(available.filter(m => modelKey(m) !== modelKey(primary)
  && (m.provider !== primary.provider || order.includes(modelKey(m)))
  && m.input?.includes('text') && ((m as Model & { output?: string[] }).output?.includes('text') ?? true)
  && (!order.length || order.includes(modelKey(m)))).map(m => [modelKey(m), m])).values()];
 // An explicit order is the operator's decision, for every kind of failure.
 if (order.length) return [primary, ...fallback.sort((a, b) => order.indexOf(modelKey(a)) - order.indexOf(modelKey(b))).slice(0, 32)];
 const records = store.routeRecords();
 const record = (m: Model) => records.get(modelKey(m)) ?? EMPTY_RECORD;
 const now = Date.now(), yields = store.routeYields(now);
 const empty = (m: Model) => yieldsNothing(yields.get(modelKey(m)), now);
 const reference = failed ?? primary;
 const kind = classOf(failure);
 const same = (m: Model) => m.id === primary.id && !!m.reasoning === !!primary.reasoning
  && (m.maxTokens ?? 0) >= (primary.maxTokens ?? 0) && (m.contextWindow ?? 0) >= (primary.contextWindow ?? 0);
 const wanted = (m: Model) => kind === 'model' ? m.id !== reference.id
  : kind === 'context' ? (m.contextWindow ?? 0) > (reference.contextWindow ?? 0)
  : kind === 'output' ? (m.maxTokens ?? 0) > (reference.maxTokens ?? 0)
  : same(m);
 const tier = priceOf(primary);
 const band = (m: Model) => {
  const price = priceOf(m);
  if (tier === undefined) return price === undefined ? 1 : 0;
  if (price === undefined) return 2;
  return price <= tier ? (price >= tier / 8 ? 0 : 3) : price <= tier * 2 ? 1 : 4;
 };
 const distance = (m: Model) => {
  const price = priceOf(m);
  return tier === undefined ? price ?? 0 : price === undefined ? 0 : Math.abs(Math.log(price / tier));
 };
 // Within a tier, reasoning like the primary's says more about fitness than a small price gap. With
 // no tier, the order is cheapest first and reasoning only breaks ties.
 const unlike = (m: Model) => Number(!!m.reasoning !== !!primary.reasoning);
 // A stand-in on the same side as the user's model - their machine or network, or a hosted
 // provider - comes before one on the other side, whatever the price: a local model has no catalog
 // price, and its user chose not to send this work out (locality.ts). Never a filter.
 const home = localityOf(primary, store.policy);
 const keys = (m: Model) => [Number(unreliable(record(m))), Number(empty(m)), Number(localityOf(m, store.policy) !== home), Number(!wanted(m)), band(m), Number(!proven(record(m))),
  tier === undefined ? 0 : unlike(m), distance(m), unlike(m), -reliability(record(m))];
 const ranked = fallback.map(m => ({ m, k: keys(m) })).sort((a, b) => {
  for (let i = 0; i < a.k.length; i++) if (a.k[i] !== b.k[i]) return a.k[i] - b.k[i];
  return modelKey(a.m).localeCompare(modelKey(b.m));
 });
 return [primary, ...ranked.map(r => r.m).slice(0, 32)];
}
/** Learning's order for one source. A primary that keeps answering long sources with nothing (see
 * `yieldsNothing` in route-stats.ts) is tried after the first stand-in on its own side of the locality
 * line that is neither doing the same nor unreliable; with none, it stays first. Only the order
 * changes: the primary keeps its source slot, and it gets a source again when its probe time comes. */
export function passOverEmpty(store: MemoryStore, candidates: Model[], now = Date.now()): Model[] {
 const [primary, ...rest] = candidates;
 if (!primary || !rest.length) return candidates;
 const yields = store.routeYields(now);
 if (!yieldsNothing(yields.get(modelKey(primary)), now)) return candidates;
 const records = store.routeRecords(now);
 const home = localityOf(primary, store.policy);
 const i = rest.findIndex(m => localityOf(m, store.policy) === home && !yieldsNothing(yields.get(modelKey(m)), now)
  && !unreliable(records.get(modelKey(m)) ?? EMPTY_RECORD));
 return i < 0 ? candidates : [rest[i]!, primary, ...rest.filter((_, j) => j !== i)];
}
/** Shared credentials and account quota mean a sibling only helps when the failure was model-specific. */
const SIBLING_RECOVERABLE: readonly FailureCode[] = ['rate_limit', 'invalid_output', 'output_limit', 'context_limit'];
export const siblingEligible = (code?: FailureCode): boolean => !code || SIBLING_RECOVERABLE.includes(code);
export function contextFor(ctx: ExtensionContext, model: Model): ExtensionContext {
 const child = Object.create(ctx) as ExtensionContext;
 Object.defineProperty(child, 'model', { value: model });
 return child;
}
/** At most two immediate attempts. Delayed retries are persisted, never sleeping in the queue. */
export async function evolveRouted(store: MemoryStore, id: string, ctx: ExtensionContext, signal: AbortSignal,
 complete: CompleteMemory = completeMemory, retry: RetryMode = false, timeoutMs?: number,
 hooks: CallHooks = {}): Promise<boolean> {
 const initial = routeCandidates(ctx, store);
 // Preserve the single-model/old-host error path and dependency-injected test seam.
 if (!initial.length) return evolve(store, id, ctx, signal, complete, retry, timeoutMs, hooks);
 const primary = initial[0];
 const attempted = new Set<string>();
 const sibling = (m: Model) => m.provider === primary.provider && modelKey(m) !== modelKey(primary);
 let lastError: unknown;
 let lastCode: FailureCode | undefined;
 let failed: Model | undefined;
 for (let pass = 0; pass < (retry === true ? 1 : 2); pass++) {
  signal.throwIfAborted();
  const info = store.routingInfo(id);
  // What the stand-in must be good at: this call's failure, else why the primary is resting, else
  // how this source last failed.
  const why = lastCode ?? store.routeCode(modelKey(primary), primary.provider)
   ?? (FAILURE_CODES.includes(info.error as FailureCode) ? info.error as FailureCode : undefined);
  const candidates = passOverEmpty(store, routeCandidates(ctx, store, why, failed));
  // Twice unreadable: another model is asked at once, the same one only after a rest.
  const resting = (m: Model) => info.outputFailures >= 2 && info.model === modelKey(m) && ['invalid_output','output_limit'].includes(info.error) && (info.restedAt ?? 0) > Date.now();
  // What was refused is asked again of the one the person has selected only, never of a stand-in.
  const open = candidates.filter(m => !attempted.has(modelKey(m)) && !(REFUSED.includes(info.error) && modelKey(m) !== modelKey(primary))
   && !(sibling(m) && !siblingEligible(lastCode))
   && (retry === true
    // One of a source's model slots is always the primary's: stand-ins that failed while it rested
    // must not lock the user's own model out of the source for good.
    || info.models.includes(modelKey(m)) || modelKey(m) === modelKey(primary)
    || info.models.filter(k => k !== modelKey(primary)).length < store.policy.sourceModels - 1));
  const candidate = open.find(m => retry === true || (store.routeAvailable(modelKey(m), m.provider) && !resting(m)));
  if (!candidate) {
   // Nobody can be asked now. It is looked at again a little later, at no cost, by when a route may be back or the person have selected
   // another model. Until then it holds no place in the queue, where it would keep dreaming from running.
   if (open.length) store.rest(id, Math.min(Date.now() + FAILURE_WINDOW_MS, ...open.map(m => resting(m) ? info.restedAt! : store.routeUntil(modelKey(m), m.provider))));
   break;
  }
  attempted.add(modelKey(candidate));
  try {
   // Only a known route failure justifies bypassing source backoff for an alternate model.
   const result = await evolve(store, id, contextFor(ctx, candidate), signal, complete, pass ? 'fallback' : retry, timeoutMs,
    hooks, modelKey(candidate) === modelKey(primary));
   if (result) return true;
   // A concurrent claim, terminal source or shared budget rejection cannot authorize another call.
   break;
  } catch (error) {
   // The host's no holds for every model: no other is tried. After a real failure that failure is what is reported.
   if (error instanceof HeldBack) throw lastError ?? error;
   lastError = error;
   const code = failureCode(error, signal);
   lastCode = code;
   failed = candidate;
   const reroute = ['auth','quota','rate_limit','request','context_limit','timeout'].includes(code)
    || (['provider','invalid_output','output_limit','interrupted'].includes(code)
     && !store.routeAvailable(modelKey(candidate), candidate.provider));
   if (!reroute || retry === true || signal.aborted) throw error;
  }
 }
 store.checked(id); // Round-robin past sources waiting on unavailable routes, without consuming attempts.
 if (lastError) throw lastError;
 return false;
}
