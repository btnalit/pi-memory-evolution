// A replayed run must build every prompt byte for byte as the recorded one did, or its replies are never found.
// The real code draws random ids (pattern keys, event ids, run ids) and reads the clock; both can reach a
// prompt. While a person is driven, node:crypto's random functions and Math.random come from a generator
// seeded by that person, and Date from a simulated clock. Nothing else is patched.
import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";

const real = { randomBytes: crypto.randomBytes, randomUUID: crypto.randomUUID, random: Math.random, Date };

/** mulberry32: small, fast and the same everywhere. */
const generator = (seed: number) => () => {
	seed = (seed + 0x6d2b79f5) | 0;
	let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
	return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
export const seedOf = (text: string): number => {
	let h = 2166136261;
	for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
	return h >>> 0;
};

let simNow = 0;
class SimDate extends real.Date {
	constructor(...args: unknown[]) {
		if (args.length) super(...(args as [number])); else super(simNow);
	}
	static override now(): number { return simNow; }
}
export const setNow = (at: number): void => { simNow = at; };
export const now = (): number => simNow;

/** Runs `fn` with seeded randomness and the simulated clock, and puts the real ones back after. */
export async function seeded<T>(seed: string, start: number, fn: () => Promise<T>): Promise<T> {
	const r = generator(seedOf(seed));
	const bytes = (n: number) => Buffer.from(Array.from({ length: n }, () => Math.floor(r() * 256)));
	const c = crypto as unknown as Record<string, unknown>;
	c.randomBytes = ((n: number, cb?: (e: null, b: Buffer) => void) => { const b = bytes(n); if (cb) { cb(null, b); return undefined; } return b; }) as typeof crypto.randomBytes;
	c.randomUUID = (() => { const b = bytes(16); b[6] = (b[6]! & 0x0f) | 0x40; b[8] = (b[8]! & 0x3f) | 0x80; const h = b.toString("hex");
		return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`; }) as typeof crypto.randomUUID;
	syncBuiltinESMExports();
	Math.random = r;
	simNow = start;
	(globalThis as { Date: DateConstructor }).Date = SimDate as DateConstructor;
	try { return await fn(); } finally {
		c.randomBytes = real.randomBytes; c.randomUUID = real.randomUUID;
		syncBuiltinESMExports();
		Math.random = real.random;
		(globalThis as { Date: DateConstructor }).Date = real.Date;
	}
}
