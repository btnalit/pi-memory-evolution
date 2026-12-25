/** What went wrong with a host's own callbacks (`HostOptions`), added up for the host's own page
 * (`MemoryAdmin.status`): only names from here, times and header names, never what a callback was given.
 * A running extension counts in memory (`HostTally`) and hands over what is new when a turn ends and when the
 * session closes; the store adds it up over every process, in metadata `host_counts`. */
export type HostCount =
	/** `normalizePrompt` threw or gave no string, and the default was used: once per reading, and one message is read several times. */
	| "normalizePromptFailed"
	/** `filter` returned a promise, or threw: once per record, which was hidden. */
	| "filterPromise" | "filterFailed"
	/** `learningFilter` returned a promise, or threw: once per record and request, which it was kept out of. */
	| "learningFilterPromise" | "learningFilterFailed"
	/** `requestHeaders` returned a promise, or threw: once per background call, which went untagged. */
	| "requestHeadersPromise" | "requestHeadersFailed"
	/** Background calls not sent: `beforeRequest` answered `false`, threw or rejected, or had not answered in time. */
	| "beforeRequestRefused" | "beforeRequestFailed" | "beforeRequestTimeout"
	/** Prompts that went on without the callback: it had not finished in time, or it threw or rejected. */
	| "onResidentTimeout" | "onResidentFailed" | "onDigestTimeout" | "onDigestFailed"
	/** Notices `onNotice` did not take: it threw, rejected, answered `false`, or had not answered in time. */
	| "onNoticeMissed"
	/** `learnFrom` threw or gave no usable time, and nothing was kept for learning. */
	| "learnFromFailed"
	/** Prompts whose resident block could not be read: the host was given none. */
	| "blockUnread";

/** Why a header name the host's `requestHeaders` gave was not sent. */
export type DroppedHeader =
	/** Reserved for credentials, framing or the provider's protocol. */
	| "reserved"
	/** Pi's session or the model's configuration already sets it. */
	| "present"
	/** The value, or all the tags together, were too long to send safely. */
	| "tooLong";
const DROPPED: readonly DroppedHeader[] = ["reserved", "present", "tooLong"];

export interface HostTotals {
	/** By `HostCount`; a later release may have written others. `last` is in milliseconds. */
	counts: Record<string, { n: number; last: number }>;
	dropped: Record<DroppedHeader, string[]>;
}

/** Header names kept per reason, and characters of each: a host may make names up per request. */
const MAX_NAMES = 50, MAX_NAME_CHARS = 100;

export class HostTally {
	/** The header names not sent since this extension was loaded, or the memory erased, for `/memory status`. */
	readonly dropped: Record<DroppedHeader, Set<string>> = { reserved: new Set(), present: new Set(), tooLong: new Set() };
	private readonly counts = new Map<HostCount, { n: number; last: number }>();
	private readonly savedCounts = new Map<HostCount, number>();
	private readonly savedNames: Record<DroppedHeader, Set<string>> = { reserved: new Set(), present: new Set(), tooLong: new Set() };

	/** Counts one more, and returns whether it is the first since this extension was loaded. */
	add(what: HostCount, now = Date.now()): boolean {
		const n = this.n(what);
		this.counts.set(what, { n: n + 1, last: now });
		return n === 0;
	}
	n(what: HostCount): number { return this.counts.get(what)?.n ?? 0; }
	/** Hands `write` what is new since the last time, if anything is. When it throws, that stays new. */
	save(write: (fresh: HostTotals) => void): void {
		const counts = [...this.counts].flatMap(([what, { n, last }]) => { const more = n - (this.savedCounts.get(what) ?? 0); return more ? [[what, { n: more, last }] as const] : []; });
		const fresh = (why: DroppedHeader) => [...this.dropped[why]].filter((name) => !this.savedNames[why].has(name));
		const dropped = { reserved: fresh("reserved"), present: fresh("present"), tooLong: fresh("tooLong") };
		if (!counts.length && !DROPPED.some((why) => dropped[why].length)) return;
		write({ counts: Object.fromEntries(counts), dropped });
		for (const [what, { n }] of this.counts) this.savedCounts.set(what, n);
		for (const why of DROPPED) for (const name of dropped[why]) this.savedNames[why].add(name);
	}
	/** The memory was erased, and the stored totals with it. What was not handed over yet is dropped, and a header
	 * name is new again the next time it is not sent. */
	restart(): void {
		for (const [what, { n }] of this.counts) this.savedCounts.set(what, n);
		for (const why of DROPPED) { this.dropped[why].clear(); this.savedNames[why].clear(); }
	}
}

/** The stored totals; what is not in order counts as nothing. */
export function parseHostTotals(value: unknown): HostTotals {
	let stored: { counts?: unknown; dropped?: unknown } | null = null;
	try { stored = JSON.parse(String(value)); } catch { /* none yet, or unreadable */ }
	const part = (v: unknown): Record<string, unknown> => v && typeof v === "object" ? v as Record<string, unknown> : {};
	const counts = Object.entries(part(stored?.counts)).flatMap(([what, v]) => {
		const { n, last } = part(v);
		return /^[a-z]{1,64}$/iu.test(what) && Number.isSafeInteger(n) && Number(n) > 0 && Number.isFinite(new Date(Number(last)).getTime()) ? [[what, { n: Number(n), last: Number(last) }] as const] : [];
	});
	const names = (v: unknown): string[] => Array.isArray(v) ? v.filter((name) => typeof name === "string") : [];
	const dropped = part(stored?.dropped);
	return { counts: Object.fromEntries(counts), dropped: { reserved: names(dropped.reserved), present: names(dropped.present), tooLong: names(dropped.tooLong) } };
}

export function addHostTotals(stored: HostTotals, fresh: HostTotals): HostTotals {
	const counts = { ...stored.counts };
	for (const [what, { n, last }] of Object.entries(fresh.counts)) counts[what] = { n: (counts[what]?.n ?? 0) + n, last: Math.max(counts[what]?.last ?? 0, last) };
	const names = (why: DroppedHeader) => [...new Set([...stored.dropped[why], ...fresh.dropped[why].map((name) => name.slice(0, MAX_NAME_CHARS))])].slice(0, MAX_NAMES);
	return { counts, dropped: { reserved: names("reserved"), present: names("present"), tooLong: names("tooLong") } };
}
