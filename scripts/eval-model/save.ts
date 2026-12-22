// A run's recordings, kept outside the run directory (and later in the repo), and set up again from there:
//   node scripts/eval-model/save.ts save --dir <run dir> --to <dir>
//   node scripts/eval-model/save.ts load --from <dir> --dir <new run dir>
// Kept: every reply as its subagent wrote it, the log of their hashes, tokens and models, the manifest, the
// scenario, what each round took and threw away, and any reply taken out later (tainted.ts). With them a run goes on in
// another container, or replays without a model. Everything else in a run directory is made again. `load` checks each reply against its logged hash and never writes over a run.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { sha256, type Reply } from "./adapter.ts";

const COPIED = [["calls/calls.jsonl", "calls.jsonl"], ["calls/manifest.json", "manifest.json"], ["calls/rounds.jsonl", "rounds.jsonl"], ["calls/discarded.jsonl", "discarded.jsonl"], ["scenario.json", "scenario.json"]] as const;

export function save(dir: string, to: string): number {
	const replies = join(dir, "calls", "replies"), files = existsSync(replies) ? readdirSync(replies).filter((f) => f.endsWith(".json")).sort() : [];
	mkdirSync(to, { recursive: true });
	// Written beside and moved into place, so a save cut short never leaves half a file.
	const put = (name: string, write: (path: string) => void) => { const path = join(to, `.${name}.new`); write(path); renameSync(path, join(to, name)); };
	put("replies.jsonl", (path) => writeFileSync(path, files.map((f) => `${readFileSync(join(replies, f), "utf8").trim()}\n`).join("")));
	for (const [from, name] of COPIED) if (existsSync(join(dir, from))) put(name, (path) => copyFileSync(join(dir, from), path));
	return files.length;
}

export function load(from: string, dir: string): number {
	const calls = join(dir, "calls"), replies = join(calls, "replies");
	if (existsSync(replies) && readdirSync(replies).length) throw new Error(`${replies} is not empty`);
	const logged = new Map(readFileSync(join(from, "calls.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => { const l = JSON.parse(line) as { key: string; reply: string }; return [l.key, l.reply]; }));
	const lines = readFileSync(join(from, "replies.jsonl"), "utf8").split("\n").filter(Boolean);
	for (const line of lines) { const r = JSON.parse(line) as Reply; if (logged.get(r.key) !== sha256(r.text)) throw new Error(`reply ${r.key} does not match calls.jsonl`); }
	if (lines.length !== logged.size) throw new Error(`${lines.length} replies for ${logged.size} logged calls`);
	mkdirSync(replies, { recursive: true });
	mkdirSync(join(calls, "pending"), { recursive: true });
	for (const line of lines) writeFileSync(join(replies, `${(JSON.parse(line) as Reply).key}.json`), line);
	for (const [to, name] of COPIED) if (existsSync(join(from, name))) copyFileSync(join(from, name), join(dir, to));
	return lines.length;
}

if (process.argv[1] && resolve(process.argv[1]) === new URL(import.meta.url).pathname) {
	const [, , op, ...rest] = process.argv, arg = (n: string) => { const i = rest.indexOf(`--${n}`); return i >= 0 ? rest[i + 1] : undefined; };
	const dir = arg("dir");
	if (op === "save" && dir && arg("to")) console.log(`saved ${save(resolve(dir), resolve(arg("to")!))} replies to ${arg("to")}`);
	else if (op === "load" && dir && arg("from")) console.log(`loaded ${load(resolve(arg("from")!), resolve(dir))} replies into ${dir}`);
	else throw new Error("usage: save.ts save --dir <run dir> --to <dir> | load --from <dir> --dir <new run dir>");
}
