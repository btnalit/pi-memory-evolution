import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { EvolutionError, type FailureCode } from "../memory/recovery.ts";
import { modelLabel, OUTPUT_PROTOCOL_VERSION, type Diagnostic } from '../memory/diagnostics.ts';
import { answerCeiling } from '../memory/limits.ts';
import { diagnosticFetch, httpFailure, observeStatus, observeStructuredError, OBSERVABLE_HTTP_APIS } from './http-diagnostics.ts';

export interface Completion { text: string; model: string; diagnostic?: Diagnostic }

/** Only interpret the documented v1 phase envelope; opaque provider signatures stay opaque. */
function phase(signature?: string): { phase?: string; id?: string } {
	if (!signature) return {};
	try {
		const value = JSON.parse(signature);
		return value?.v === 1 && typeof value.id === 'string' && ['commentary', 'final_answer'].includes(value.phase)
			? { phase: value.phase, id: value.id } : {};
	} catch { return {}; }
}
function responseText(content: { type: string; text?: string; textSignature?: string }[], diagnostic: Diagnostic): string {
	if (content.some(c => c.type === 'toolCall')) throw new EvolutionError('invalid_output', { ...diagnostic, reason: 'unexpected_tool' });
	const blocks = content.filter(c => c.type === 'text').map(c => ({ ...c, ...phase(c.textSignature) }));
	const finals = blocks.filter(c => c.phase === 'final_answer');
	const comments = blocks.filter(c => c.phase === 'commentary');
	Object.assign(diagnostic, { textBlocks: blocks.length, finalBlocks: finals.length, commentaryBlocks: comments.length });
	if (new Set(finals.map(c => c.id)).size > 1) throw new EvolutionError('invalid_output', { ...diagnostic, reason: 'ambiguous_final' });
	const selected = finals.length ? finals : blocks.filter(c => c.phase !== 'commentary');
	if (!selected.length && comments.length) throw new EvolutionError('invalid_output', { ...diagnostic, reason: 'missing_final' });
	const text = selected.map(c => c.text ?? '').join('');
	if (!text.trim()) throw new EvolutionError('invalid_output', { ...diagnostic, reason: 'empty_text' });
	return text;
}
/** Pi's own usage shape for one completion, exactly as the registry reported it. */
export type ReportedUsage = Awaited<ReturnType<ExtensionContext['modelRegistry']['complete']>>['usage'];
export interface UsageReport { provider: string; model: string; usage: ReportedUsage }
/** Receives the provider-reported usage of every call that reached a provider and came back with
 * it, whatever the outcome: a truncated or contract-breaking reply was billed just the same. */
export type UsageSink = (report: UsageReport) => void;
/** Header names a host's tags may not set, in lower case: they carry the provider's credentials, a
 * provider's or gateway's session and routing, or the request's framing. Provider SDKs set several
 * of these (the API key among them) after a caller's headers are merged, and a caller's header of the
 * same name replaces theirs, so this list, not the assembled request, is what keeps them intact. */
export const RESERVED_HEADERS: ReadonlySet<string> = new Set(["authorization", "proxy-authorization", "cookie", "host",
	"content-length", "content-type", "content-encoding", "transfer-encoding", "connection", "keep-alive", "upgrade", "te",
	"trailer", "expect", "accept", "accept-encoding", "user-agent", "origin", "referer", "http-referer", "x-api-key", "api-key",
	"chatgpt-account-id", "ocp-apim-subscription-key", "x-app", "x-initiator", "x-session-id", "x-session-affinity",
	"x-client-request-id", "session_id", "session-id", "x-affinity", "x-billing-invoke-origin", "originator", "editor-version",
	// Protocol headers that decide the call: Google's server-side deadline, and a request identity a
	// gateway may replay a cached answer for (the OpenAI and Anthropic SDKs know it).
	"x-server-timeout", "idempotency-key",
	// A method override turns the POST into another method at Google's front end (every Gemini API and
	// Vertex AI call then fails); its common spellings are reserved alike.
	"x-http-method-override", "x-http-method", "x-method-override",
	// HTTP/2 refuses this connection header outright (Bedrock's SDK talks HTTP/2): the whole call would fail.
	"http2-settings"]);
/** Header name prefixes a host's tags may not use, in lower case: provider protocol and credential
 * families (Anthropic's version and beta flags, OpenAI's organization and project, Google's API key
 * and billing project, Vertex AI's request type, which picks pay-as-you-go or provisioned throughput, Cloudflare AI Gateway's auth, AWS signing and Bedrock's own, the AWS SDK's signed retry headers (amz-sdk-), SDK telemetry, Copilot's editor
 * headers, OpenRouter's and opencode's own, and TypeSafe's opt-ins). */
export const RESERVED_HEADER_PREFIXES: readonly string[] = ["anthropic-", "openai-", "x-goog-", "x-vertex-ai-", "cf-aig-", "x-amz-", "x-stainless-",
	"x-amzn-", "amz-sdk-", "typesafe-", "proxy-", "sec-", "x-ms-", "copilot-", "x-openrouter-", "x-opencode-",
	// NVIDIA's NVCF-POLL-SECONDS decides when a call returns 202 for polling instead of the answer.
	"nvcf-"];
export const isReservedHeader = (name: string): boolean => {
	const lower = name.toLowerCase();
	return RESERVED_HEADERS.has(lower) || RESERVED_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix));
};

/** Per-call request options a host may add; see `HostOptions.requestHeaders`. */
export interface CallExtras {
	/** Tags to add to the request. A reserved name is never sent; a name Pi already assembled (its
	 * session headers, the model's configured headers) is never replaced: such a tag is skipped. */
	headers?: Record<string, string>;
	/** Told which tag names were skipped because Pi had already assembled them. */
	onSkipped?: (names: string[]) => void;
}

/** A tag value every transport sends as it was signed: tab, space and visible ASCII. Fetch would send
 * Latin-1 too, but Node sends it as one byte a character while the AWS SDK signs it as UTF-8, so on
 * Bedrock a value such as `café` would fail the call; anything else makes fetch refuse the request. */
export const HEADER_VALUE = /^[\t\x20-\x7e]*$/u;

/** Adds `tags` to the headers Pi assembled for a request, leaving every name already there, or set
 * by the model's own configuration, as it was (names compared without regard to case). A reserved
 * name, or a value that is not plain ASCII, is dropped here too, whoever passed it. That a name is absent here does not make it safe:
 * the provider SDK adds credentials after this runs, which is why reserved names never get through. */
export function addTags(assembled: Record<string, string | null>, tags: Record<string, string>, configured?: Record<string, string>, onSkipped?: (names: string[]) => void): Record<string, string | null> {
	const taken = new Set([...Object.keys(assembled), ...Object.keys(configured ?? {})].map((name) => name.toLowerCase()));
	const out = { ...assembled }, skipped: string[] = [];
	for (const [name, value] of Object.entries(tags)) {
		if (isReservedHeader(name) || !HEADER_VALUE.test(value)) continue;
		if (taken.has(name.toLowerCase())) skipped.push(name.toLowerCase());
		// In lower case: an SDK that later sets the same header in lower case in a plain object (the AWS
		// SDK's amz-sdk-* retry headers) then replaces the tag instead of sending the header twice.
		// Spaces and tabs at either end trimmed, as fetch trims them (HTTP/2 refuses such a value).
		else out[name.toLowerCase()] = value.replace(/^[\t ]+|[\t ]+$/gu, "");
	}
	if (skipped.length) try { onSkipped?.(skipped); } catch { /* reporting only */ }
	return out;
}
export type CompleteMemory = (ctx: ExtensionContext, systemPrompt: string, input: string, signal: AbortSignal, onUsage?: UsageSink, extras?: CallExtras) => Promise<Completion>;

/** The provider SDK's own request timeout, set above every policy ceiling (routing-policy.ts:
 * localTimeoutMs is at most 600 s). The caller's abort signal enforces the real per-call limit,
 * which depends on where the model runs; a fixed 120 s here cut slow local models off early. */
export const SDK_TIMEOUT_MS = 600_000;
/** Pi's public model facade (0.85+) reuses the active model, provider composition and auth. */
export const completeMemory: CompleteMemory = async (ctx, systemPrompt, input, signal, onUsage, extras) => {
	const model = ctx.model;
	if (!model) throw new EvolutionError("unavailable");
	const modelId = modelLabel(`${model.provider}/${model.id}`);
	const diagnostic: Diagnostic = { protocol: OUTPUT_PROTOCOL_VERSION, model: modelId };
	// Feature check allows old Pi to fall back to local extraction.
	const registry = ctx.modelRegistry;
	if (typeof registry.complete !== "function") throw new EvolutionError("unavailable");
	// The model's own ceiling, never a smaller number of ours. A caller cap is spent on reasoning
	// before any answer is written, so an invented ceiling can leave a thinking model with no room
	// to answer at all. This one cannot: it is the most the model could ever emit. Not every adapter
	// substitutes a default when the field is omitted, so it is sent explicitly rather than left out.
	// A ceiling no smaller than the window is the catalog saying "the whole window", not a number to
	// send; that case is left out like a model declaring none (see limits.ts).
	const maxTokens = answerCeiling(model.maxTokens, model.contextWindow);
	try {
		const response = await registry.complete(model, {
			systemPrompt,
			messages: [{ role: "user", content: input, timestamp: Date.now() }],
		}, { signal,
			// Tags go in after Pi has merged its session headers and the provider's models.json headers
			// (Pi 0.85+ applies transformHeaders last), and addTags skips any name already there. Headers
			// set on the catalog model itself are passed as `configured`, so they are skipped too. The SDK
			// sets the API key and its own headers after this, which is why reserved names are dropped.
			...(extras?.headers && Object.keys(extras.headers).length ? { transformHeaders: (assembled: Record<string, string | null>) =>
				addTags(assembled, extras.headers!, (model as { headers?: Record<string, string> }).headers, extras.onSkipped) } : {}),
			...(maxTokens === undefined ? {} : { maxTokens }), timeoutMs: SDK_TIMEOUT_MS, maxRetries: 0, cacheRetention: "none", sessionId: randomUUID(),
			...(OBSERVABLE_HTTP_APIS.has(model.api) ? { fetch: diagnosticFetch(diagnostic, signal) } : {}),
			// A request-local HTTP path exposes failed statuses; the foreground transport is unchanged.
			...(model.api === 'openai-codex-responses' ? { transport: 'sse' as const } : {}),
			onResponse: (response: { status: number; headers?: Record<string, string> }) => observeStatus(diagnostic, response.status, response.headers) });
		const usage = response.usage;
		if (usage && [usage.input, usage.output, usage.cacheRead, usage.cacheWrite].every(n => Number.isSafeInteger(n) && n >= 0)
			&& usage.input + usage.output + usage.cacheRead + usage.cacheWrite > 0) {
			diagnostic.inputTokens = usage.input + usage.cacheRead + usage.cacheWrite;
			diagnostic.outputTokens = usage.output;
			// A subset of output, when the provider breaks it out: the one signal that says an empty
			// or truncated reply was thinking, not a broken model.
			if (Number.isSafeInteger(usage.reasoning) && usage.reasoning! >= 0) diagnostic.reasoningTokens = usage.reasoning;
			if (Number.isFinite(usage.cost?.total) && usage.cost.total >= 0) diagnostic.reportedUsd = usage.cost.total;
			// Before the stop-reason checks below, which throw: a reply rejected for its stop reason or
			// its content still consumed tokens. Accounting is the host's; it must never decide the call.
			try { onUsage?.({ provider: response.provider || model.provider, model: response.responseModel || response.model || model.id, usage }); } catch { /* host accounting only */ }
		}
		if (['refusal', 'sensitive', 'content_filter', 'incomplete.content_filter', 'SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII'].includes(response.rawStopReason ?? ''))
			throw new EvolutionError('safety', { ...diagnostic, errorClass: 'safety' });
		if (['stop', 'length', 'error', 'aborted', 'toolUse'].includes(response.stopReason)) diagnostic.stopReason = response.stopReason as Diagnostic['stopReason'];
		if (response.stopReason !== 'stop') {
			observeStructuredError(diagnostic, response.errorMessage);
			const code: FailureCode = response.stopReason === 'length' ? 'output_limit' : httpFailure(diagnostic);
			throw new EvolutionError(code, { ...diagnostic, reason: 'abnormal_stop' });
		}
		return { model: modelId, text: responseText(response.content, diagnostic), diagnostic };
	} catch (error) {
		if (error instanceof EvolutionError) throw error;
		throw new EvolutionError(httpFailure(diagnostic), { ...diagnostic,
			reason: diagnostic.httpStatus && diagnostic.httpStatus >= 400 ? 'http_error' : 'request_failed' });
	}
};
