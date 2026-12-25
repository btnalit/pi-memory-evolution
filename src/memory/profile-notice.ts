import type { DurableMemory } from "./memory-store.ts";
import type { ProfileHeader } from "./profile.ts";
import { GLOBAL } from "./data-days.ts";
import { redact } from "./privacy.ts";

/**
 * What changed in the person's profile, said once at the start of the next session that it applies to
 * (Phase 3, T9; docs/phase3-profile section 4; design doc "T9 实现约定" 1–9). Every change dreaming made
 * is said, a version's and one made between versions (a habit said outright joining or becoming stated, one
 * joining once the entry check had read it, a replacement carried out, one archived when its basis was taken
 * back); what the person did themselves is not. Each line carries the command that undoes it. Everything here is pure.
 */

/** The newest lines said per clock at once; older ones are counted. */
export const NOTICE_LINES = 3;
/** Habits named in one list of a line; the rest are counted. */
export const NOTICE_NAMES = 3;
/** Characters of a habit's text in a line. */
export const NOTICE_TEXT_CHARS = 80;
/** D's window, in versions of the clock (spec, noise section (c)). */
export const TURNED_DOWN_VERSIONS = 8;
/** The last line of every notice. Undoing a version takes back what is right in it too, so one wrong
 * habit has its own way out here, and a place to say so: package.json's `bugs.url`. */
export const NOTICE_HELP = "One wrong? /memory profile lists them with ids, /memory forget <id> takes one out. Tell us: https://github.com/btnalit/pi-memory-evolution/issues";

/** Metadata `profile_notice`: per owner and place a habit applies, the last event (by rowid) said there;
 * `floor`, below which nothing is said for a place with no entry (set when the record was unreadable). */
export interface NoticeMarks { version: 1; floor: number; seen: Record<string, Record<string, number>> }
const rowid = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
/** Read wide: anything out of shape reads as nothing (undefined: unreadable as a whole). */
export function parseNoticeMarks(value: unknown): NoticeMarks | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const v = value as Partial<NoticeMarks>;
	if (v.version !== 1 || !rowid(v.floor) || !v.seen || typeof v.seen !== "object" || Array.isArray(v.seen)) return undefined;
	const seen: NoticeMarks["seen"] = {};
	for (const [owner, places] of Object.entries(v.seen)) {
		if (!places || typeof places !== "object" || Array.isArray(places)) continue;
		for (const [applies, at] of Object.entries(places)) if (rowid(at)) (seen[owner] ??= {})[applies] = at;
	}
	return { version: 1, floor: v.floor, seen };
}

/** One event to say: its id, kind, header and the records as it left them; `ids`, when it is several as
 * one (`mergeNotice`), the ids of them all. */
export interface NoticeEvent { id: string; kind: "profile_version" | "profile_change"; header: ProfileHeader; after: DurableMemory[]; ids?: string[] }
/** A clock's events to say, newest last, with how many older ones were left unsaid, and its D. `older` are
 * those older ones, oldest first: a person is told how many, a host gets them (`noticeChanges`). */
export interface NoticeClock { applies: string; events: NoticeEvent[]; more: number; turnedDown: number; older?: NoticeEvent[] }
/** One change to the profile, for a host's `onNotice`: a version, or a change made between versions. The
 * lists hold record ids. */
export interface HostNoticeChange {
	/** Where these habits apply: `global`, or a project's path. */
	applies: string;
	/** The version, for a version; a change between versions has none. */
	version?: number;
	/** The events it was written as, one for each scope its records are filed in; undoing them all takes the
	 * change back, and undoing one takes back its own records (a replacement whole, wherever it is filed). */
	eventIds: string[];
	added: string[]; removed: string[]; moved: string[];
	/** Now resting on the person's own words rather than inferred. */
	rebased: string[];
	/** Of `removed`, the ones a new habit took the place of. */
	replaced: string[];
}

/** Changed something a person would see: an event with nothing in its lists is not said. */
export const saysSomething = (h: ProfileHeader): boolean =>
	h.added.length + h.removed.length + h.moved.length + (h.rebased?.length ?? 0) + (h.replaced?.length ?? 0) > 0;

/** The events of one change as one (T9 convention 5): a version's events, or those of one change between
 * versions, written one per scope their records are filed in. Their lists and records together, under the
 * first event's id, which the undo command names (an undo by event takes the whole change, T6 convention 13). */
export function mergeNotice(events: readonly NoticeEvent[]): NoticeEvent {
	const [first] = events;
	if (!first) throw new Error("mergeNotice: no events");
	if (events.length === 1) return first;
	const union = (pick: (h: ProfileHeader) => readonly string[] | undefined) => [...new Set(events.flatMap((e) => pick(e.header) ?? []))];
	const header: ProfileHeader = { ...first.header, added: union((h) => h.added), removed: union((h) => h.removed), moved: union((h) => h.moved) };
	const rebased = union((h) => h.rebased), replaced = union((h) => h.replaced);
	if (rebased.length) header.rebased = rebased; else delete header.rebased;
	if (replaced.length) header.replaced = replaced; else delete header.replaced;
	return { id: first.id, kind: first.kind, header, after: events.flatMap((e) => e.after), ids: events.map((e) => e.id) };
}

const where = (applies: string) => (applies === GLOBAL ? "everywhere" : "this project");
/** Cut by characters as a person counts them (code points), never inside a surrogate pair. */
const short = (text: string) => {
	const one = [...redact(text).replace(/\s+/gu, " ").trim()];
	return one.length > NOTICE_TEXT_CHARS ? `${one.slice(0, NOTICE_TEXT_CHARS - 1).join("")}…` : one.join("");
};
function named(ids: readonly string[], byId: ReadonlyMap<string, DurableMemory>, tag: (m: DurableMemory) => string = () => ""): string {
	const list = ids.map((id) => byId.get(id)).filter((m): m is DurableMemory => !!m);
	const shown = list.slice(0, NOTICE_NAMES).map((m) => `"${short(m.content)}"${tag(m)}`);
	return `${shown.join(", ")}${list.length > NOTICE_NAMES ? ` +${list.length - NOTICE_NAMES} more` : ""}`;
}

/** One event as a line: what it added, removed, moved and made stated, then how to undo it. A version is
 * undone by number, with `global` for everywhere's clock (T6 convention 8: written out in full, so it
 * undoes the right clock); a change between versions by its event id. `commands`: there is a /memory to name. */
export function noticeLine(e: NoticeEvent, commands = true): string {
	const h = e.header, byId = new Map(e.after.map((m) => [m.id, m]));
	const stated = (m: DurableMemory) => (m.profile?.basis === "explicit" ? " (stated)" : "");
	const parts: string[] = [];
	if (e.kind === "profile_version") {
		if (h.added.length) parts.push(`added ${named(h.added, byId)}`);
		if (h.removed.length) parts.push(`removed ${named(h.removed, byId)}`);
		if (h.moved.length) parts.push(`${h.moved.length} moved`);
		if (h.rebased?.length) parts.push(`${h.rebased.length} now stated`);
		return `Profile version ${h.version} (${where(h.applies)}): ${parts.join("; ")}.${commands ? ` Undo: /memory profile undo ${h.version}${h.applies === GLOBAL ? " global" : ""}` : ""}`;
	}
	if (h.added.length) parts.push(`added ${named(h.added, byId, stated)}`);
	if (h.rebased?.length) parts.push(`${named(h.rebased, byId)} now stated`);
	if (h.removed.length) parts.push(`removed ${named(h.removed, byId)}`);
	if (h.moved.length) parts.push(`${h.moved.length} moved`);
	return `Profile (${where(h.applies)}): ${parts.join("; ")}.${commands ? ` Undo: /memory undo ${e.id}` : ""}`;
}

/** D, said after a clock's newest line when it is above 0 (spec, noise section (c)). */
export const turnedDownText = (n: number, commands = true): string =>
	`${n} inferred habit${n === 1 ? "" : "s"} turned down in the last ${TURNED_DOWN_VERSIONS} versions${commands ? " (/memory status)" : ""}.`;

/** The whole notice, or nothing to say. Without `commands` it names no /memory command. `help`: with the last
 * line, which a host's `onNotice` does not get: it names our issue tracker, and a host has its own. */
export function noticeText(clocks: readonly NoticeClock[], { commands = true, help = commands }: { commands?: boolean; help?: boolean } = {}): string | undefined {
	const lines: string[] = [];
	for (const c of clocks) {
		if (!c.events.length) continue;
		if (c.more) lines.push(`Profile (${where(c.applies)}): ${c.more} earlier change${c.more === 1 ? "" : "s"}${commands ? ", see /memory history" : ""}.`);
		c.events.forEach((e, i) => lines.push(`${noticeLine(e, commands)}${i === c.events.length - 1 && c.turnedDown > 0 ? ` ${turnedDownText(c.turnedDown, commands)}` : ""}`));
	}
	return lines.length ? [...lines, ...(help ? [NOTICE_HELP] : [])].join("\n") : undefined;
}

/** Every change of these clocks, the ones the text only counts included, for a host. */
export const noticeChanges = (clocks: readonly NoticeClock[]): HostNoticeChange[] => clocks.flatMap((c) => [...(c.older ?? []), ...c.events].map((e) => ({
	applies: c.applies, ...(e.kind === "profile_version" ? { version: e.header.version } : {}), eventIds: [...(e.ids ?? [e.id])],
	added: [...e.header.added], removed: [...e.header.removed], moved: [...e.header.moved], rebased: [...(e.header.rebased ?? [])], replaced: [...(e.header.replaced ?? [])],
})));

/** Said once for a store, at the first session whose block has a line (`MemoryStore.takeResidentNotice`):
 * the system prompt changed and what the person types is kept for a while, which an upgrade alone would not
 * tell them. `lines`: the block's; `file`: the dream.json that turns it off. */
export const residentNoticeText = (lines: number, file: string): string =>
	`Your habits now stand in front of every session (${lines} line${lines === 1 ? "" : "s"} here; /memory profile lists them). To tell your words from their echo, what you type in such a session is kept until its summary is learned from, with the secrets it recognizes taken out; a sentence that backs a habit stays with it as a quote. { "resident": false } in ${file} turns this off.`;
