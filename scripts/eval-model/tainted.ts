// A subagent may be given more than its request: background notes from the thread that started it, which the event
// log does not show (T12 convention 10). Their words are looked for in the replies once a run is done:
//   node scripts/eval-model/tainted.ts --dir <run dir> --words <word>[,<word>...] [--personas <id>[,<id>]]
// --personas: only the replies these people's finished runs use, while others are still being answered.
// It prints each reply that has a word its own request has not, never the reply. What architecture then agrees to
// throw away, `round.ts --discard <key>[,<key>] --why "<who, when, what for>"` takes out: the call is answered again,
// and since every round runs from the start, so is each later one whose prompt changes with it.
import { appendFileSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Call, Purpose, Reply } from "./adapter.ts";

const linesOf = (path: string): string[] => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : []);
const read = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;

export interface Hit { key: string; purpose: Purpose; words: string[] }
export interface Hits {
	/** Replies looked at, and those with a word their request has not. */
	replies: number; hits: Hit[];
	/** How many have one of the words because their request has it too. */
	own: number;
	/** Replies left out: this run asks for none of them. A run set up again on other code keeps the replies to the
	 * prompts that changed. Until everybody is done, some of these may only not have been asked for yet. */
	unused: number;
	done: boolean;
}
export function wordHits(dir: string, words: readonly string[], only?: readonly string[]): Hits {
	const calls = join(dir, "calls"), work = join(dir, "work"), names = (sub: string) => readdirSync(join(calls, sub)).filter((f) => f.endsWith(".json")).sort();
	const people = only?.map((id) => join(work, id, "calls.json")) ?? (existsSync(work) ? readdirSync(work, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(work, e.name, "calls.json")) : []);
	const used = new Set(people.filter((path) => existsSync(path)).flatMap((path) => read<string[]>(path))), files = names("replies"), asked = new Set(names("pending"));
	// Everybody who was started has finished, and no call waits for its reply.
	const done = people.length > 0 && people.every((path) => existsSync(path)) && (!!only || [...asked].every((file) => files.includes(file)));
	const hits: Hit[] = [], seen = files.filter((file) => used.has(file.slice(0, -5)) || (!done && !only && asked.has(file)));
	let own = 0;
	for (const file of seen) {
		const reply = read<Reply>(join(calls, "replies", file)), text = reply.text.toLowerCase(), has = words.filter((w) => text.includes(w.toLowerCase()));
		if (!has.length) continue;
		const { system, input } = read<Call>(join(calls, "pending", file)), request = `${system}\n${input}`.toLowerCase(), alone = has.filter((w) => !request.includes(w.toLowerCase()));
		if (alone.length) hits.push({ key: reply.key, purpose: reply.purpose, words: alone }); else own++;
	}
	return { replies: seen.length, hits, own, unused: files.length - seen.length, done };
}

/** Takes replies out of a run that has none handed out: their text and log line go to discarded.jsonl, what they cost
 * stays counted (rounds.jsonl), and everyone who used one is run again. */
export function discard(dir: string, keys: readonly string[], why: string): void {
	const calls = join(dir, "calls"), log = join(calls, "calls.jsonl"), work = join(dir, "work");
	const taken = new Map(linesOf(log).map((l) => [(JSON.parse(l) as { key: string }).key, l])), missing = keys.find((key) => !taken.has(key));
	if (missing) throw new Error(`${missing} is not a reply this run has taken`);
	const out = [...new Set(keys)].map((key) => ({ ...JSON.parse(taken.get(key)!) as { key: string; purpose: Purpose; tokens?: number }, text: read<Reply>(join(calls, "replies", `${key}.json`)).text }));
	const at = new Date().toISOString();
	appendFileSync(join(calls, "discarded.jsonl"), out.map((r) => `${JSON.stringify({ at, why, ...r })}\n`).join(""));
	appendFileSync(join(calls, "rounds.jsonl"), `${JSON.stringify({ at, discarded: out.map(({ key, purpose, tokens }) => ({ key, purpose, ...(tokens === undefined ? {} : { tokens }) })), why })}\n`);
	writeFileSync(`${log}.new`, [...taken].filter(([key]) => !keys.includes(key)).map(([, l]) => `${l}\n`).join(""));
	renameSync(`${log}.new`, log);
	// Its hand-out goes too: the page that shows its first subagent must not bring the same reply back.
	for (const key of keys) for (const file of [`replies/${key}.json`, `handed/${key}.json`, `requests/${key}.md`, `answers/${key}.txt`, `answers/${key}.md`]) rmSync(join(calls, file), { force: true });
	// What was asked and not answered yet may never be asked again: the next replay writes down what still is.
	for (const file of readdirSync(join(calls, "pending"))) if (!existsSync(join(calls, "replies", file))) rmSync(join(calls, "pending", file));
	for (const who of existsSync(work) ? readdirSync(work) : []) {
		const used = join(work, who, "calls.json");
		if (existsSync(used) && read<string[]>(used).some((key) => keys.includes(key))) rmSync(used);
	}
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	const args = process.argv.slice(2), arg = (n: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
	const words = (arg("words") ?? "").split(",").map((w) => w.trim()).filter(Boolean);
	if (!arg("dir") || !words.length) throw new Error("usage: tainted.ts --dir <run dir> --words <word>[,<word>...] [--personas <id>[,<id>]]");
	const only = arg("personas")?.split(","), { replies, hits, own, unused, done } = wordHits(resolve(arg("dir")!), words, only);
	for (const h of hits) console.log(`hit ${h.key} (${h.purpose}): ${h.words.join(", ")}`);
	console.log(`${hits.length} of ${replies} replies have a word their request has not; ${own} more have only words that are in their request`);
	if (unused) console.log(`${unused} more replies were not looked at: ${only ? `${only.join(" and ")} did not use them` : done ? "they answer prompts this run does not ask" : "no call has asked for them so far"}`);
	if (!done) { console.log(`${only ? `${only.join(" and ")}: not done` : "the run is not done"}: go on until it is, then look again`); process.exitCode = 1; }
}
