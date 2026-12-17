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

test("a state not tagged finished, said again, keeps its seven-day cap and gains no session", () => using((s) => {
	const lines = ["## Progress\n- [in_progress] Migrating the billing service to the new queue.", "## Progress\n- [done] Moved the billing cron to the new queue.",
		"## Next Steps\n1. Continue the billing migration tomorrow.", "### Blocked\n- Waiting on the vendor key for the billing queue."];
	for (const [i, state] of lines.entries()) {
		s.capture(summary(`a${i}`, day(1), state));
		const first = s.readMemories().find((m) => m.kind === "project_state" && state.includes(m.content.replace(/^(?:\[[^\]]+\]\s*)+/u, "")))!;
		assert.ok(first, "the summary files a project state");
		s.capture(summary(`b${i}`, day(5), state));
		const after = s.readMemories().find((m) => m.id === first.id)!;
		assert.equal(after.reinforcedAt, undefined, "stale progress repeated by a later summary is not kept alive");
		assert.equal(after.seen, undefined);
	}
}));

test("a finished project state said again in another session gains it and is refreshed", () => using((s) => {
	const state = "## Progress\n### Done\n- Went over the mistakes notebook before bed, as usual.";
	s.capture(summary("sA", day(1), state));
	const first = s.readMemories().find((m) => m.kind === "project_state")!;
	assert.ok(first, "the summary files a project state");
	s.capture({ ...summary("sA", day(2), state), id: "tail:sA:end" });
	assert.equal(s.readMemories().find((m) => m.id === first.id)!.reinforcedAt, undefined, "its own session carrying it forward is no new evidence");
	s.capture(summary("sB", day(5), state));
	const after = s.readMemories().find((m) => m.id === first.id)!;
	assert.deepEqual(after.seen, [["sA", "2026-11-01"], ["sB", "2026-11-05"]], "done again in another session: it happened again");
	assert.equal(after.reinforcedAt, day(5), "so its week starts again");
}));
