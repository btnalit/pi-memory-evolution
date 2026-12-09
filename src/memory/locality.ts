import { isIP } from 'node:net';
import type { RoutingPolicy } from './routing-policy.ts';

/** Where a model runs, as far as memory routing is concerned. `local` is the user's own machine or
 * network (Ollama, LM Studio, a vLLM box on the LAN); `remote` is anything else. It decides three
 * things only: stand-ins on the same side as the user's model are tried first, a local model gets
 * a longer timeout, and a fallback that would send learning input from a local model to a remote
 * one the user never listed is announced as a warning. It never blocks a route. */
export type Locality = 'local' | 'remote';
type Routable = { provider: string; id: string; baseUrl?: string };

const PRIVATE_SUFFIXES = ['.local', '.lan', '.internal', '.home.arpa', '.localhost'];
function privateV4(address: string): boolean {
 const [a, b] = address.split('.').map(Number);
 return a === 127 || a === 10 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
  || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}
function privateV6(address: string): boolean {
 const a = address.toLowerCase();
 if (a === '::1' || a === '::') return true;
 // IPv4-mapped (::ffff:a.b.c.d, which URL normalizes to ::ffff:xxxx:xxxx).
 const dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/u.exec(a);
 if (dotted) return privateV4(dotted[1]);
 const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(a);
 if (hex) { const hi = parseInt(hex[1], 16), lo = parseInt(hex[2], 16); return privateV4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`); }
 return /^f[cd][0-9a-f]{2}:/u.test(a) || /^fe[89ab][0-9a-f]:/u.test(a);
}
/** Inferred from the provider's endpoint: loopback, private and link-local addresses, CGNAT (often a
 * Tailscale peer), and names that only resolve inside a network. No DNS lookup: a public name that
 * points at a LAN address is `remote` here, and `locality` in locality.json says otherwise. A model
 * with no endpoint is `remote`, the cautious side for the warning. */
export function inferLocality(baseUrl: string | undefined): Locality {
 if (!baseUrl) return 'remote';
 let host: string;
 try { host = new URL(baseUrl).hostname.toLowerCase(); } catch { return 'remote'; }
 host = host.replace(/^\[|\]$/gu, '').replace(/\.$/u, '');
 const family = isIP(host);
 if (family === 4) return privateV4(host) ? 'local' : 'remote';
 if (family === 6) return privateV6(host) ? 'local' : 'remote';
 if (host === 'localhost' || PRIVATE_SUFFIXES.some(s => host.endsWith(s))) return 'local';
 // A single-label name (`gpu-box`) resolves only on the local network.
 return host.includes('.') ? 'remote' : 'local';
}
/** `locality` in locality.json wins: `provider/model` first, then `provider`, then the endpoint. */
export function localityOf(model: Routable, policy: Pick<RoutingPolicy, 'locality'>): Locality {
 const table = policy.locality ?? {};
 return table[`${model.provider}/${model.id}`] ?? table[model.provider] ?? inferLocality(model.baseUrl);
}
/** The per-call ceiling for this model: a slow local model is not cut off at the cloud limit and
 * then replaced by a cloud model. */
export function callTimeoutMs(model: Routable, policy: Pick<RoutingPolicy, 'locality' | 'timeoutMs' | 'localTimeoutMs'>): number {
 return localityOf(model, policy) === 'local' ? policy.localTimeoutMs : policy.timeoutMs;
}
