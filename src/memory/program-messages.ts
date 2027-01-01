import { fingerprint } from "./privacy.ts";

/** How many are kept, the newest. */
export const MAX_PROGRAM_MESSAGES = 1_000;

/** The messages of conversations that no person typed: another extension sent them, or a program ran Pi.
 * Pi writes them to the session like any other, so only the process that saw them made knows, and this keeps
 * it for the next one (metadata `program_messages`): a hash and the message's time, never its words. No
 * session is named: a fork or a clone takes its messages along, times and all. */
export interface ProgramMessages {
	/** From here on every one of them is in `sent`, so a message that is not was typed. Of an older one, nothing is
	 * known: a release before this one may have been running, or there were too many to keep. */
	since: number;
	/** Hash to time. */
	sent: ReadonlyMap<string, number>;
}

/** What a message is known by: its own time and words, so the same words typed at another time are not it. */
export const messageKey = (text: string, at: number): string => fingerprint(`${at}\u0000${text.trim()}`);

export function parseProgramMessages(value: unknown): ProgramMessages | undefined {
	try {
		const { since, sent } = JSON.parse(String(value)) as { since?: unknown; sent?: unknown };
		if (!Number.isSafeInteger(since) || !Array.isArray(sent)) return undefined;
		return { since: since as number, sent: new Map(sent.filter((s): s is [string, number] => Array.isArray(s) && typeof s[0] === "string" && Number.isSafeInteger(s[1]))) };
	} catch { return undefined; }
}
export const programMessagesText = ({ since, sent }: ProgramMessages): string => JSON.stringify({ since, sent: [...sent] });

/** With one more; past the limit the oldest goes, and with it what is known of its time. */
export function withProgramMessage({ since, sent }: ProgramMessages, key: string, at: number): ProgramMessages {
	const all = [...new Map(sent).set(key, at)].sort((a, b) => a[1] - b[1]);
	const gone = all.length - MAX_PROGRAM_MESSAGES;
	return gone > 0 ? { since: Math.max(since, all[gone - 1]![1] + 1), sent: new Map(all.slice(gone)) } : { since, sent: new Map(all) };
}
