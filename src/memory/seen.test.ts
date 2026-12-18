import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { MemoryStore, type Source } from "./memory-store.ts";
import { seenOf } from "./seen.ts";

const RULE = "## Constraints & Preferences\n- Always run the full test suite before opening a pull request.";
const day = (d: number) => new Date(Date.UTC(2026, 10, d, 9)).toISOString();
const summary = (session: string, at: string, content = RULE, extra: Partial<Source> = {}): Source =>
	({ id: `compact:${session}:${at}`, scope: "/project", kind: "summary", content, createdAt: at, ...extra });
function using(fn: (s: MemoryStore) => void) {
	const dir = mkdtempSync(join(tmpdir(), "pme-seen-"));
	const s = new MemoryStore(dir);
	try { fn(s); } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
}
const rule = (s: MemoryStore) => s.readMemories().find((m) => m.kind === "preference")!;

test("a record said again in a later session gains that session and is refreshed, with no event", () => using((s) => {
	s.capture(summary("sA", day(1)));
	const first = rule(s);
	assert.deepEqual(seenOf(first), [["sA", "2026-11-01"]]);
	assert.equal(first.seen, undefined, "a record said once carries no list");
	s.capture(summary("sB", day(5)));
	assert.deepEqual(s.history()[0]!.after, [], "said again: the capture changes no record");
	s.capture(summary("sC", day(9), `${RULE}\n- Keep commits small.`));
	const after = rule(s);
	assert.equal(after.id, first.id, "the same record, not a duplicate");
	assert.deepEqual(after.seen, [["sA", "2026-11-01"], ["sB", "2026-11-05"], ["sC", "2026-11-09"]]);
	assert.equal(after.reinforcedAt, day(9));
	assert.equal(after.revision, first.revision, "nothing a running result can go stale on");
	assert.deepEqual(s.history()[0]!.after.map((m) => m.content), ["Keep commits small."], "only the new record beside it is a change");
}));

test("a session's own repeats, a session nobody typed in and what the agent was shown add no session", () => using((s) => {
	s.capture(summary("sA", day(1)));
	const id = rule(s).id;
	s.capture({ ...summary("sA", day(2)), id: "tail:sA:end" });
	assert.equal(rule(s).seen, undefined, "the same session twice is one session");
	assert.equal(rule(s).reinforcedAt, undefined, "and its later summary carrying the bullet forward is not new evidence");
	s.capture(summary("bot", day(3), RULE, { automated: true }));
	assert.equal(rule(s).seen, undefined);
	assert.equal(rule(s).reinforcedAt, undefined, "a program's summary refreshes nothing either");
	s.capture(summary("sB", day(4)), { shown: [id] });
	assert.equal(rule(s).seen, undefined, "the agent repeating what it was told is not the person saying it");
	s.capture(summary("sC", day(5)), { shown: ["someone-else"] });
	assert.deepEqual(seenOf(rule(s)).map(([session]) => session), ["sA", "sC"]);
}));

test("undoing the capture that filed a record still works after it was said again", () => using((s) => {
	s.capture(summary("sA", day(1)));
	const id = rule(s).id;
	s.capture(summary("sB", day(5)));
	assert.equal(rule(s).seen?.length, 2);
	const capture = s.history().find((e) => e.after.some((m) => m.id === id))!;
	assert.doesNotThrow(() => s.undo(capture.id), "a restatement is not a change the undo has to refuse");
	assert.notEqual(s.readMemories().find((m) => m.id === id)?.status, "provisional");
}));

test("a pinned record keeps its date; a forgotten one is not brought back by being said again", () => using((s) => {
	s.capture(summary("sA", day(1)));
	const id = rule(s).id;
	s.act(id, "pin");
	s.capture(summary("sB", day(5)));
	assert.equal(rule(s).reinforcedAt, undefined);
	assert.equal(rule(s).seen?.length, 2, "its sessions still count");
	s.act(id, "forget");
	s.capture(summary("sC", day(9)));
	const gone = s.readMemories().find((m) => m.id === id);
	assert.equal(gone?.status, "forgotten");
	assert.equal(gone?.seen?.length, 2);
}));

test("a project state said again keeps its seven-day cap and gains no session, [done] included", () => using((s) => {
	// Refreshing a [done] state said again (plan step 8) is split out of Phase 3: every state keeps the cap.
	const lines = ["## Progress\n- [in_progress] Migrating the billing service to the new queue.",
		"## Progress\n### Done\n- Went over the mistakes notebook before bed, as usual."];
	for (const [i, state] of lines.entries()) {
		s.capture(summary(`a${i}`, day(1), state));
		const first = s.readMemories().find((m) => m.kind === "project_state" && state.includes(m.content.replace(/^(?:\[[^\]]+\]\s*)+/u, "")))!;
		assert.ok(first, "the summary files a project state");
		s.capture(summary(`b${i}`, day(5), state));
		const after = s.readMemories().find((m) => m.id === first.id)!;
		assert.equal(after.reinforcedAt, undefined, "a state repeated by a later summary is not kept alive");
		assert.equal(after.seen, undefined);
	}
}));

// A correction says something else: the sessions that said the old text are not evidence for the new one.
const TABS = "Always indent code with tabs, never with spaces.";
const SPACES = "Always indent code with spaces, never with tabs.";
const tabs = (session: string, d: number) => summary(session, day(d), `## Constraints & Preferences\n- ${TABS}`);

test("a correction that changes what a record says starts its sessions afresh", () => using((s) => {
	for (const [session, d] of [["sA", 1], ["sB", 4], ["sC", 8], ["sD", 12]] as const) s.capture(tabs(session, d));
	const before = rule(s);
	assert.equal(seenOf(before).length, 4, "fixture: said in four sessions");
	s.act(before.id, "correct", SPACES);
	const after = s.readMemories().find((m) => m.id === before.id)!;
	assert.equal(after.content, SPACES);
	assert.deepEqual(seenOf(after), [], "the four sessions said tabs, not spaces");
	// The undo of the correction gives the old text its sessions back.
	s.undo(s.history()[0]!.id);
	const back = s.readMemories().find((m) => m.id === before.id)!;
	assert.equal(back.content, TABS);
	assert.equal(seenOf(back).length, 4);
}));

test("the text a correction replaced, said again word for word, adds no session to the corrected record", () => using((s) => {
	for (const [session, d] of [["sA", 1], ["sB", 4]] as const) s.capture(tabs(session, d));
	const id = rule(s).id;
	s.act(id, "correct", SPACES);
	const corrected = s.readMemories().find((m) => m.id === id)!;
	s.capture(tabs("sE", 20));
	const after = s.readMemories().find((m) => m.id === id)!;
	assert.deepEqual(seenOf(after), [], "sE said what the person corrected away");
	assert.equal(after.reinforcedAt, corrected.reinforcedAt, "and it is not refreshed either");
	assert.equal(s.readMemories().filter((m) => m.content === TABS && m.status !== "forgotten").length, 0, "nor filed again");
}));

test("the corrected text, said word for word in later sessions, adds them to the corrected record", () => using((s) => {
	for (const [session, d] of [["sA", 1], ["sB", 4]] as const) s.capture(tabs(session, d));
	const id = rule(s).id;
	s.act(id, "correct", SPACES);
	s.capture(summary("sE", day(20), `## Constraints & Preferences\n- ${SPACES}`));
	s.capture(summary("sF", day(24), `## Constraints & Preferences\n- ${SPACES}`));
	const after = s.readMemories().find((m) => m.id === id)!;
	assert.deepEqual(seenOf(after), [["sE", "2026-11-20"], ["sF", "2026-11-24"]], "the record now says spaces; sE and sF said spaces");
	assert.equal(s.readMemories().filter((m) => m.content === SPACES).length, 1, "and it is not filed twice");
	// The agent was shown the corrected record: its echo in a summary is not the person saying it.
	s.capture(summary("sG", day(26), `## Constraints & Preferences\n- ${SPACES}`), { shown: [id] });
	assert.deepEqual(seenOf(s.readMemories().find((m) => m.id === id)!).map(([session]) => session), ["sE", "sF"]);
}));

test("a record dreaming reworded keeps the sessions that said it, and its original wording said again adds one", () => using((s) => {
	for (const [session, d] of [["sA", 1], ["sB", 4], ["sC", 8]] as const) s.capture(tabs(session, d));
	const before = rule(s);
	const reworded = "Indent code with tabs rather than spaces.";
	assert.ok(s.applyDream([{ ...before, content: reworded, revision: before.revision + 1 }], new Map([[before.id, before.revision]]), "model", "Dream test rewrite"));
	const after = s.readMemories().find((m) => m.id === before.id)!;
	assert.equal(after.content, reworded);
	assert.deepEqual(seenOf(after), seenOf(before), "the same statement, reworded: its sessions stand");
	// Its original wording said again in another session is the same statement said again.
	s.capture(tabs("sE", 20));
	const later = s.readMemories().find((m) => m.id === before.id)!;
	assert.deepEqual(seenOf(later).map(([session]) => session), ["sA", "sB", "sC", "sE"]);
	assert.equal(later.content, reworded, "the rewording stands");
}));
