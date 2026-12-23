// What each subagent of a run really did, read from the session's own event log rather than typed in by the
// person running it (T12 convention 9). The log comes in pages: `list_events` of the claude-code-remote server
// (limit 100, no `kinds`), whose reply is long enough that the harness saves it to a file. Any number of
// pages, overlapping or not, can be read together.
import { readFileSync } from "node:fs";

/** `text`: what a Write wrote or an Edit put in, and `replaced` what the Edit took out. The log keeps them whole
 * (checked on a tool call of 24 KB). */
export interface ToolUse { name: string; path?: string; text?: string; replaced?: string }
export interface AgentRun {
	id: string;
	/** The agent definition it ran as, and the prompt it was given. */
	type: string;
	prompt: string;
	startedAt: number;
	/** Every model that answered it, as the API named it. */
	models: string[];
	tools: ToolUse[];
	/** Set once the log holds its end; `complete` is false while part of what it did is on a page not given. */
	ended?: { status: string; last: string; tokens?: number };
	complete: boolean;
}

/** How a subagent hands its last message back; the harness does not count it as a tool use. */
const HANDBACK = "SubagentHandback";
interface Body {
	uuid?: string; subtype?: string; claude_code_version?: string; task_id?: string; agent_id?: string; subagent_type?: string; prompt?: string; status?: string;
	usage?: { total_tokens?: number; tool_uses?: number }; handback_report?: { text?: string };
	message?: { model?: string; content?: unknown };
}
interface Block { type?: string; text?: string; name?: string; input?: { file_path?: string; content?: string; old_string?: string; new_string?: string } }

interface Event { at: number; kind: string; body: Body }
function eventsOf(files: readonly string[]): Event[] {
	const events = new Map<string, Event>();
	for (const file of files) {
		const page = JSON.parse(readFileSync(file, "utf8")) as { ccr?: { data?: unknown }; data?: unknown };
		const data = page.ccr?.data ?? page.data;
		if (!Array.isArray(data)) throw new Error(`${file} is not a page of list_events`);
		for (const e of data as Record<string, unknown>[]) for (const kind of ["system", "assistant"]) {
			const value = e[kind] as (Body & { internal_anthropic_catchall?: Body }) | undefined;
			if (value?.uuid) events.set(value.uuid, { at: Date.parse(String(e.created_at)), kind, body: value.internal_anthropic_catchall ?? value });
		}
	}
	return [...events.values()].sort((a, b) => a.at - b.at);
}
/** The Claude Code that runs the session, whole ("2.1.355-ccs.sha8cc60d526e53"), and since when: every turn's
 * start names it. It is the one that starts the subagents; the `claude` in the container is another. */
export interface ClientSince { at: number; version: string }
export const clientsIn = (files: readonly string[]): ClientSince[] =>
	eventsOf(files).flatMap((e) => (e.body.subtype === "init" && e.body.claude_code_version ? [{ at: e.at, version: e.body.claude_code_version }] : []));

export function agentRuns(files: readonly string[]): AgentRun[] {
	const ordered = eventsOf(files), runs = new Map<string, AgentRun>(), said = new Map<string, string>(), counted = new Map<string, number>();
	for (const { at, kind, body } of ordered) if (kind === "system" && body.subtype === "task_started" && body.task_id && body.subagent_type)
		runs.set(body.task_id, { id: body.task_id, type: body.subagent_type, prompt: body.prompt ?? "", startedAt: at, models: [], tools: [], complete: false });
	for (const { kind, body } of ordered) {
		const run = runs.get(body.agent_id ?? body.task_id ?? "");
		if (!run) continue;
		if (kind === "assistant") {
			const model = body.message?.model;
			if (model && !run.models.includes(model)) run.models.push(model);
			for (const block of (Array.isArray(body.message?.content) ? body.message.content : []) as Block[]) {
				if (block.type === "text" && block.text?.trim()) said.set(run.id, block.text);
				else if (block.type === "tool_use" && block.name && block.name !== HANDBACK) run.tools.push({ name: block.name, ...(block.input?.file_path ? { path: block.input.file_path } : {}), ...(block.name === "Write" ? { text: block.input?.content } : block.name === "Edit" ? { text: block.input?.new_string, replaced: block.input?.old_string } : {}) } as ToolUse);
			}
		} else if (body.subtype === "task_notification") {
			run.ended = { status: body.status ?? "", last: body.handback_report?.text ?? "", ...(body.usage?.total_tokens === undefined ? {} : { tokens: body.usage.total_tokens }) };
			counted.set(run.id, body.usage?.tool_uses ?? -1);
		}
	}
	for (const run of runs.values()) if (run.ended) {
		if (!run.ended.last) run.ended.last = said.get(run.id) ?? "";
		// One that was stopped or failed is over whatever the pages show of it; its reply is not taken.
		run.complete = run.ended.status !== "completed" || (run.models.length > 0 && counted.get(run.id) === run.tools.length);
	}
	return [...runs.values()];
}
