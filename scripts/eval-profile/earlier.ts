// For tests: something done some days ago. An inferred habit goes into the resident block once the person says it
// again after it joined (`awaiting`, src/memory/profile.ts), and a test that seeds a store with sessions of past
// days has to have its dream run back then too for that to have happened.
import { mock } from "node:test";

/** Runs `fn` with `Date` set `days` back, and puts the real clock back after it. */
export async function earlier<T>(days: number, fn: () => Promise<T>): Promise<T> {
	mock.timers.enable({ apis: ["Date"], now: Date.now() - days * 86_400_000 });
	try { return await fn(); } finally { mock.timers.reset(); }
}
