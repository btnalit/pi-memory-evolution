import { createHash } from "node:crypto";

// A label may be joined to its colon by a copula: "密码是：…", "密钥为：…", "the password is: …". Without
// the colon nothing is redacted ("密码是多少", "token 是什么意思"): that is a question, not a value. 密匙 is
// a common writing of 密钥.
const KEY = String.raw`["']?(?:api[_ -]?key|access[_ -]?token|refresh[_ -]?token|token|password|passwd|secret|credentials?|authorization|密码|口令|密钥|密匙)["']?\s*(?:(?:is|是|为)\s*)?[:=：]`;
const ASSIGNMENT = new RegExp(KEY, "iu");
const QUOTED_VALUE = new RegExp(`${KEY}\\s*(?:"(?:\\\\[\\s\\S]|[^"\\\\])*(?:"|$)|'(?:\\\\[\\s\\S]|[^'\\\\])*(?:'|$))`, "giu");
const SECRET = /\bbearer\s+\S|\b(?:gh[opsu]_|github_pat_|sk-)[A-Za-z0-9_-]+|:\/\/[^\s/@]+:[^\s/@]+@|--(?:password|token|api-key|secret)\s+\S/iu;
// Unlabelled, pasteable credentials recognisable by their issuer's fixed prefix and body. Case matters
// here (unlike the labels above): `AKIA` keys are upper case, and requiring each issuer's full body
// length keeps ordinary identifiers such as `npm_config_registry` or `hf_hub` out of it.
const TOKEN = /\b(?:npm_[A-Za-z0-9]{36}|glpat-[A-Za-z0-9_-]{20,}|xox[abeprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[0-9A-Za-z_-]{35}|hf_[A-Za-z0-9]{30,}|[rs]k_live_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{50,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})/u;
/** Bump whenever `redact` learns to suppress more, so stores written before re-redact once on open. */
export const REDACTION_VERSION = 3;

/** Conservative block/line suppression, shared by ingestion, edits and recall. */
export function redact(content: string): string {
	// Normalize first: removing a control must not assemble an unchecked password label.
	const clean = content.replace(/\r\n?/gu, "\n")
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu, "")
		.replace(/-----BEGIN [^-\n]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY(?: BLOCK)?-----|$)/gu, "[REDACTED PRIVATE KEY]")
		.replace(QUOTED_VALUE, "[REDACTED sensitive value]");
	const lines: string[] = [];
	let hidden: { indent: number; first: boolean } | undefined;
	for (const line of clean.split("\n")) {
		const indent = line.match(/^\s*/u)![0].length;
		if (hidden) {
			if (!line.trim()) continue;
			if (hidden.first || indent > hidden.indent) { hidden.first = false; continue; }
			hidden = undefined;
		}
		const assignment = ASSIGNMENT.exec(line);
		if (assignment || SECRET.test(line) || TOKEN.test(line)) {
			lines.push("[REDACTED sensitive line]");
			if (assignment) {
				const tail = line.slice(assignment.index + assignment[0].length).trim();
				hidden = { indent, first: !tail };
			}
		} else lines.push(line);
	}
	return lines.join("\n");
}

/** A progress source's evidence is one line of JSON, so `redact` treats it as one line: a single
 * credential anywhere - in the request, one tool's output - replaced the whole of it, every
 * observation included. The capture redacted each field; this does the same, and only falls back to
 * the whole text when it is not the JSON it should be. */
export function redactEvidence(kind: string, content: string): string {
	if (kind !== "progress") return redact(content);
	let parsed: unknown;
	try { parsed = JSON.parse(content); } catch { return redact(content); }
	const walk = (value: unknown): unknown => typeof value === "string" ? redact(value)
		: Array.isArray(value) ? value.map(walk)
		: value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v)]))
		: value;
	return JSON.stringify(walk(parsed));
}
export function fingerprint(content: string): string {
	// Case and inner whitespace can be significant in paths, identifiers and literals.
	return createHash("sha256").update(content.trim()).digest("hex").slice(0, 24);
}

/** UTF-8 budget, never split a code point. */
export function clipBytes(text: string, budget: number): string {
	let bytes = 0;
	let result = "";
	for (const char of text) {
		bytes += Buffer.byteLength(char);
		if (bytes > budget) break;
		result += char;
	}
	return result;
}
