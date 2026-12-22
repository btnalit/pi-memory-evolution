// The model, recorded and replayed (T12 convention 1). The real code runs as it does in Pi; each call it
// makes to a model is looked up by the hash of its exact text. A reply on file is returned as it is. A call
// with none is written down as pending, and the run stops there: the person running the harness has each
// pending call answered by one subagent, writes the reply back, and runs again from the start. With every
// reply on file a run makes no call at all, so anyone can replay it and get the same numbers.
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CompleteMemory } from "../../src/adapter/pi-api.ts";

/** What a call is for, so the log and the report can count them. */
export type Purpose = "assistant" | "summary" | "learning" | "habits" | "entry" | "dream" | "answer";

/** Thrown when a call has no reply on file: the run stops for this person until it has one. */
export class Pending extends Error {
	readonly key: string;
	readonly purpose: Purpose;
	constructor(key: string, purpose: Purpose) { super(`model call ${key} (${purpose}) has no reply yet`); this.key = key; this.purpose = purpose; }
}

export interface Call { key: string; purpose: Purpose; system: string; input: string }
export interface Reply { key: string; purpose: Purpose; model: string; text: string; tokens?: number }
/** Where a reply's model name comes from: "log", the session's event log named it; "dispatch", the log could
 * not be read and this is the model the agent definition asks for, not checked. */
export type ModelFrom = "log" | "dispatch";

export const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
/** A call is named by its exact text: the same prompt always gets the same reply. */
export const keyOf = (system: string, input: string): string => sha256(`${system}\0${input}`);

/**
 * One run's calls and replies, kept in `dir`:
 * - `replies/<key>.json`: the reply to one call, as the subagent wrote it, never edited;
 * - `pending/<key>.json`: every call asked, with its exact text, whether or not it has a reply (a replay into a
 *   fresh directory writes them down again, so scoring can read what each call said); `pending()` lists those
 *   with no reply yet;
 * - `calls.jsonl`: one line per reply, with the hashes of the call and the reply (written by `accept`).
 * A run that has stalled asks nothing more, so a person never waits on a call that a later reply makes moot.
 */
export class Recorder {
	/** Every reply this recorder returned, in order (a key once): the run's calls, for scoring. */
	readonly used: string[] = [];
	stalled: Pending | undefined;
	readonly dir: string;
	constructor(dir: string) {
		this.dir = dir;
		for (const sub of ["replies", "pending"]) mkdirSync(join(dir, sub), { recursive: true });
	}
	reply(key: string): Reply | undefined {
		const path = join(this.dir, "replies", `${key}.json`);
		return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as Reply : undefined;
	}
	/** The reply to a call, or `Pending` after writing the call down. */
	ask(purpose: Purpose, system: string, input: string): Reply {
		if (this.stalled) throw this.stalled;
		const key = keyOf(system, input);
		const reply = this.reply(key), path = join(this.dir, "pending", `${key}.json`);
		if (!existsSync(path)) writeFileSync(path, JSON.stringify({ key, purpose, system, input } satisfies Call));
		if (reply) { if (!this.used.includes(key)) this.used.push(key); return reply; }
		throw (this.stalled = new Pending(key, purpose));
	}
	/** The extension's and dreaming's model: system prompt and input, as the real code builds them. */
	readonly complete: CompleteMemory = async (_ctx, system, input) => {
		const reply = this.ask(purposeOf(system), system, input);
		return { model: reply.model, text: reply.text };
	};
	/** Pi's summary call (`generateSummary`'s `streamFn`): Pi's own summary prompt, as Pi builds it. */
	readonly streamFn = async (_model: unknown, context: { messages: { role: string; content: unknown }[] }) => {
		// Pi folds the system prompt into a leading system message (pi-ai normalizeContext).
		const system = context.messages.filter((m) => m.role === "system").map((m) => textOf(m.content)).join("\n\n");
		const input = context.messages.filter((m) => m.role !== "system").map((m) => textOf(m.content)).join("\n\n");
		const reply = this.ask("summary", system, input);
		const message = { role: "assistant", content: [{ type: "text", text: reply.text }], api: "eval", provider: "eval", model: reply.model,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop", timestamp: 0 };
		return { result: async () => message };
	};
	pending(): Call[] {
		return readdirSync(join(this.dir, "pending")).filter((f) => f.endsWith(".json")).sort()
			.map((f) => JSON.parse(readFileSync(join(this.dir, "pending", f), "utf8")) as Call)
			.filter((c) => !this.reply(c.key));
	}
}

const textOf = (content: unknown): string => typeof content === "string" ? content
	: Array.isArray(content) ? content.filter((c) => c && typeof c === "object" && (c as { type?: string }).type === "text").map((c) => (c as { text: string }).text).join("\n") : "";

const PURPOSES: [RegExp, Purpose][] = [
	[/^You read a user's memory records and find their standing habits\./u, "habits"],
	[/^You check habits before they enter a user's profile\./u, "entry"],
	[/^You are tidying a small memory store offline/u, "dream"],
];
/** Which of the extension's prompts this is: the habit call, the entry check, the tidying call, else learning. */
export const purposeOf = (system: string): Purpose => PURPOSES.find(([re]) => re.test(system))?.[1] ?? "learning";

/** Takes a subagent's reply file into the run: the text exactly as written, and one line in calls.jsonl. */
export function accept(dir: string, call: Call, text: string, model: string, tokens?: number, from: { modelFrom?: ModelFrom; agent?: string; client?: string } = {}): Reply {
	const reply: Reply = { key: call.key, purpose: call.purpose, model, text, ...(tokens === undefined ? {} : { tokens }) };
	writeFileSync(join(dir, "replies", `${call.key}.json`), JSON.stringify(reply));
	appendFileSync(join(dir, "calls.jsonl"), `${JSON.stringify({ key: call.key, purpose: call.purpose, system: sha256(call.system), input: sha256(call.input),
		reply: sha256(text), model, ...(tokens === undefined ? {} : { tokens }), ...from })}\n`);
	return reply;
}
