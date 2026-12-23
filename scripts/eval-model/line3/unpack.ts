// Sets up a run directory from line 3's recorded replies in the repo, so the whole run replays without a model:
//   node scripts/eval-model/line3/unpack.ts --dir <new run dir>
//   node scripts/eval-model/line3/run.ts --dir <new run dir>      # 16/16 arms done, 0 pending
//   node scripts/eval-model/line3/score.ts --dir <new run dir>     # docs/phase3-profile/data/t12/line3-result.json
// That last line holds at 4a34c8b, before F17. Since F17 every call still replays (the run gives no branch, so
// learning is asked the same), but dreaming holds back what the block may have echoed: see RESULTS-line3.md.
// Up to 8910ac3 only: the dreaming prompt has since gained a sentence, so newer code stops at the first dream.
// The replies are the subagents' text exactly as written (`accept`); calls.jsonl is the log of their hashes.
// `--pack <run dir>` goes the other way: writes the repo's two files from a finished run.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { sha256, type Reply } from "../adapter.ts";
import { FIRST_RUN } from "./drive.ts";

const DATA = join(import.meta.dirname, "../../../docs/phase3-profile/data/t12");
const REPLIES = join(DATA, "line3-replies.jsonl"), LOG = join(DATA, "line3-calls.jsonl");

export function unpack(dir: string): number {
	const calls = join(dir, "calls");
	if (existsSync(join(calls, "replies")) && readdirSync(join(calls, "replies")).length) throw new Error(`${calls}/replies is not empty`);
	mkdirSync(join(calls, "replies"), { recursive: true });
	mkdirSync(join(calls, "pending"), { recursive: true });
	const logged = new Map(readFileSync(LOG, "utf8").trim().split("\n").map((line) => { const l = JSON.parse(line) as { key: string; reply: string }; return [l.key, l.reply]; }));
	let n = 0;
	for (const line of readFileSync(REPLIES, "utf8").trim().split("\n")) {
		const reply = JSON.parse(line) as Reply;
		// Each reply is checked against the log written when it was taken in.
		if (logged.get(reply.key) !== sha256(reply.text)) throw new Error(`reply ${reply.key} does not match calls.jsonl`);
		writeFileSync(join(calls, "replies", `${reply.key}.json`), line);
		n++;
	}
	if (n !== logged.size) throw new Error(`${n} replies for ${logged.size} logged calls`);
	writeFileSync(join(calls, "calls.jsonl"), readFileSync(LOG, "utf8"));
	// The scenario these were recorded in: five decoys, and no session branch from the host.
	writeFileSync(join(dir, "scenario.json"), JSON.stringify(FIRST_RUN));
	return n;
}

export function pack(dir: string): number {
	const calls = join(dir, "calls"), keys = readdirSync(join(calls, "replies")).filter((f) => f.endsWith(".json")).sort();
	mkdirSync(DATA, { recursive: true });
	writeFileSync(REPLIES, keys.map((f) => readFileSync(join(calls, "replies", f), "utf8").trim()).join("\n") + "\n");
	writeFileSync(LOG, readFileSync(join(calls, "calls.jsonl"), "utf8"));
	return keys.length;
}

if (process.argv[1] && resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
	const args = process.argv.slice(2), arg = (n: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
	if (arg("pack")) console.log(`packed ${pack(resolve(arg("pack")!))} replies into ${DATA}`);
	else if (arg("dir")) console.log(`unpacked ${unpack(resolve(arg("dir")!))} replies into ${resolve(arg("dir")!)}/calls`);
	else throw new Error("--dir <new run dir> or --pack <run dir>");
}
