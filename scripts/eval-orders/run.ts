/**
 * npm run test:orders [-- --kind fact --depth 3 --acts say:A,say:B,forget --unnamed]
 * npm run test:orders -- --order "say:A, say:B, say:A" [--kind fact]
 * Plays every order of acts and exits 1 when one ends wrong: on three kinds of records (orders.ts), and on the line of the
 * profile (profile.ts, --kind profile). Without --kind, all four side by side.
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { describe, play, right, startClock, sweep, WAYS, type Kind } from "./orders.ts";
import { playProfileWays, sweepProfile } from "./profile.ts";

const { values: given } = parseArgs({ options: { kind: { type: "string" }, depth: { type: "string", default: "3" }, acts: { type: "string" }, order: { type: "string" }, unnamed: { type: "boolean", default: false } } });
const list = (text: string) => text.split(",").map((act) => act.trim());

if (given.order && given.kind === "profile") {
	startClock();
	const { idle, wrong } = await playProfileWays(list(given.order));
	console.log(idle ? "nothing to play" : wrong.join("\n") || "right");
	process.exitCode = idle || wrong.length ? 1 : 0;
} else if (given.order) {
	startClock();
	const kind = (given.kind ?? "preference") as Kind, ends = WAYS.map((way) => play(list(given.order!), { kind, way, named: !given.unnamed }));
	console.log(describe({ order: list(given.order), ends }));
	process.exitCode = ends.every(right) ? 0 : 1;
} else if (given.kind) {
	startClock();
	const depth = Number(given.depth), acts = given.acts ? list(given.acts) : undefined;
	const { orders, wrong } = given.kind === "profile" ? await sweepProfile(depth, acts) : sweep(given.kind as Kind, depth, acts && [acts], !given.unnamed);
	console.log(`${given.kind}: ${orders} orders up to ${given.depth} steps, ${wrong.length} end wrong`);
	for (const one of wrong.slice(0, 20)) console.log(typeof one === "string" ? one : describe(one));
	process.exitCode = wrong.length || !orders ? 1 : 0;
} else {
	const own = process.argv.slice(2);
	await Promise.all(["preference", "fact", "project_state", "profile"].map((kind) => new Promise<void>((done) => {
		spawn(process.execPath, ["--disable-warning=ExperimentalWarning", fileURLToPath(import.meta.url), ...own, "--kind", kind], { stdio: "inherit" })
			.on("close", (code) => { if (code) process.exitCode = 1; done(); });
	})));
}
