// Where a record was said, through dreaming's merges and retirements and the person's undos of them (F41).
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CompleteMemory } from "../adapter/pi-api.ts";
import { runDream } from "./dream.ts";
import { DEFAULT_DREAM_POLICY } from "./dream-policy.ts";
import { MemoryStore, type DurableMemory } from "./memory-store.ts";
import { openDatabase } from "./sqlite.ts";
import { lineage, originalsOf } from "./originals.ts";
import { seenOf } from "./seen.ts";

const DAY = 86_400_000;
const host = { model: { provider: "fake", id: "model" } } as unknown as ExtensionContext;
interface Row { id: string; content: string }
type Op = Record<string, unknown>;

/** A store on a clock of its own: `say` is a later session's summary, `tidy` a dream run in which the model answers `ops`. */
class Days {
	readonly dir = mkdtempSync(join(tmpdir(), "pme-seen-dream-"));
	readonly store = new MemoryStore(this.dir);
	say(session: string, ...lines: string[]): void {
		mock.timers.tick(3 * DAY);
		this.store.capture({ id: `compact:${session}:1`, scope: "/p", kind: "summary", createdAt: new Date().toISOString(), content: `## Constraints & Preferences\n${lines.map((l) => `- ${l}`).join("\n")}` });
	}
	async tidy(ops?: (id: (content: string) => string, rows: Row[]) => Op[]): Promise<void> {
		mock.timers.tick(DAY);
		let asked = 0;
		const complete: CompleteMemory = async (_ctx, _system, input) => {
			const { groups } = JSON.parse(input) as { groups: { group: string; records: Row[] }[] };
			const operations = groups.flatMap((g) => (ops ?? (() => []))((content) => g.records.find((r) => r.content === content)?.id ?? assert.fail(`fixture: not in this group: ${content}`), g.records).map((op) => ({ group: g.group, ...op })));
			asked += operations.length;
			return { model: "fake/model", text: JSON.stringify({ operations }) };
		};
		const report = await runDream(this.store, host, AbortSignal.timeout(10_000), { policy: { ...DEFAULT_DREAM_POLICY, habits: false }, manual: true, complete });
		assert.deepEqual([report.failures, report.setAside], [[], {}], "fixture: the answer is taken as it is");
		assert.equal(asked > 0, ops !== undefined, "fixture: and given");
	}
	record(content: string): DurableMemory {
		const all = this.store.readMemories().filter((m) => m.content === content);
		return all.find((m) => m.status !== "forgotten") ?? all[0]!;
	}
	/** The sessions a line was said in, and whether it is still in use. */
	at(content: string): string { const m = this.record(content); return `${m.status === "forgotten" ? "gone: " : ""}${seenOf(m).map(([session]) => session).join(" ")}`; }
	/** What each of a record's sessions said, before dreaming (what the entry check reads): `session: words`, by session. */
	words(content: string): string[] {
		const m = this.record(content), byId = new Map(this.store.readMemories().map((r) => [r.id, r]));
		return originalsOf([m], this.store.dreamEdits(lineage([m.id], byId.values())), byId).get(m.id)!.map((o) => `${o.session}: ${o.record.content}`).toSorted();
	}
	event(reason: RegExp): string { return this.store.history().find((e) => reason.test(e.reason))!.id; }
	close(): void { this.store.close(); rmSync(this.dir, { recursive: true, force: true }); }
}
const using = (fn: (d: Days) => void | Promise<void>) => async () => {
	mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 5, 1, 9) });
	const d = new Days();
	try { await fn(d); } finally { d.close(); mock.timers.reset(); }
};
const CHECK = "Run the full check before opening a pull request", CHECKED = "The full check runs before a pull request is opened", FIRST = "The full check runs first, then a pull request is opened";
// Each says all the one before it does, so the rules alone retire the shorter one.
const PNPM = "Install the app workspace dependencies with pnpm", NIGHTLY = `${PNPM} on the build server every night`, BACKUP = `${NIGHTLY} before the backup job starts`;
const duplicate = (id: string, by: string): Op => ({ op: "retire", id, by, reason: "duplicate" });
const merge = (rows: Row[], content: string): Op => ({ op: "merge", ids: rows.map((r) => r.id), kind: "preference", content });

test("a record a model retires as a duplicate is said where the one that stays is; one replaced by another value is not", using(async (d) => {
	d.say("a", CHECK); d.say("b", CHECK); d.say("c", CHECKED);
	await d.tidy((id) => [duplicate(id(CHECK), id(CHECKED))]);
	assert.deepEqual([d.at(CHECK), d.at(CHECKED)], ["gone: a b", "a b c"]);
	assert.deepEqual(d.words(CHECKED), [`a: ${CHECK}`, `b: ${CHECK}`, `c: ${CHECKED}`], "each with what it said itself");
	d.say("d", CHECKED, FIRST);
	await d.tidy((id) => [{ op: "retire", id: id(CHECKED), by: id(FIRST), reason: "superseded" }]);
	assert.deepEqual([d.at(CHECKED), d.at(FIRST)], ["gone: a b c d", "d"]);
	assert.deepEqual(d.words(FIRST), [`d: ${FIRST}`]);
	const english = "Release notes for the atlas service are written in English", chinese = "Release notes for the atlas service are written in Chinese";
	d.say("e", english, chinese);
	await d.tidy((id) => [{ op: "retire", id: id(english), by: id(chinese), reason: "superseded" }]);
	assert.deepEqual(d.words(chinese), [`e: ${chinese}`], "both in one session: that proves no duplicate");
}));

test("retired one into the next in a single run, all their sessions reach the one left, whatever the order", using(async (d) => {
	// By the rules: said by NIGHTLY, which is said by BACKUP.
	d.say("a", PNPM); d.say("c", BACKUP); d.say("b", NIGHTLY);
	for (const i of [0, 1, 2, 3, 4]) d.say(`x${i}`, `Keep note ${i} about ${["harbour", "orchard", "glacier", "violin", "tariff"][i]} work apart`);
	await d.tidy();
	assert.deepEqual([d.record(PNPM).supersededBy, d.record(NIGHTLY).supersededBy], [d.record(NIGHTLY).id, d.record(BACKUP).id], "fixture: a chain");
	assert.deepEqual(d.at(BACKUP).split(" ").toSorted(), ["a", "b", "c"]);
	assert.deepEqual(d.words(BACKUP), [`a: ${PNPM}`, `b: ${NIGHTLY}`, `c: ${BACKUP}`]);
	d.store.undoDreamRun();
	assert.deepEqual([d.at(PNPM), d.at(NIGHTLY), d.at(BACKUP)], ["a", "b", "c"], "undone, each has its own");
}));

test("a chain a model makes hands on all the way to the one left, and each has its own again once undone", using(async (d) => {
	d.say("a", CHECK); d.say("b", CHECKED); d.say("c", FIRST);
	await d.tidy((id) => [duplicate(id(CHECK), id(CHECKED)), duplicate(id(CHECKED), id(FIRST))]);
	assert.deepEqual([d.at(CHECK), d.at(CHECKED), d.at(FIRST)], ["gone: a", "gone: b", "a b c"]);
	assert.deepEqual(d.words(FIRST), [`a: ${CHECK}`, `b: ${CHECKED}`, `c: ${FIRST}`]);
	d.store.undoDreamRun();
	assert.deepEqual([d.at(CHECK), d.at(CHECKED), d.at(FIRST)], ["a", "b", "c"]);
}));

test("a chain a model makes stops where another value took over", using(async (d) => {
	d.say("a", CHECK); d.say("b", CHECKED); d.say("c", FIRST);
	await d.tidy((id) => [duplicate(id(CHECK), id(CHECKED)), { op: "retire", id: id(CHECKED), by: id(FIRST), reason: "superseded" }]);
	assert.deepEqual([d.at(CHECK), d.at(CHECKED), d.at(FIRST)], ["gone: a", "gone: b", "c"]);
	assert.deepEqual(d.words(FIRST), [`c: ${FIRST}`]);
}));

test("what is said again while the model answers counts for the one that stays, merged or retired", using(async (d) => {
	d.say("a", CHECK); d.say("b", CHECKED);
	await d.tidy((_id, rows) => { d.say("late", CHECK); return [merge(rows, CHECKED)]; });
	assert.deepEqual([d.at(CHECK), d.at(CHECKED)], ["gone: a late", "a b late"]);
	d.say("c", FIRST);
	await d.tidy((id) => { d.say("later", CHECKED); return [duplicate(id(CHECKED), id(FIRST))]; });
	assert.equal(d.at(FIRST), "a b late c later");
}));

test("undoing a merge leaves each record where it was said itself, the text changed by it or not", using(async (d) => {
	for (const content of [CHECKED, "Always run the full check before a pull request is opened"]) {
		const tag = content === CHECKED ? "same" : "new";
		d.say(`${tag}-a`, CHECK); d.say(`${tag}-b`, CHECKED);
		await d.tidy((_id, rows) => [merge(rows, content)]);
		assert.equal(d.at(content), `${tag}-a ${tag}-b`);
		d.say(`${tag}-c`, content);
		assert.equal(d.at(content), `${tag}-a ${tag}-b ${tag}-c`);
		d.store.undoDreamRun();
		assert.deepEqual([d.at(CHECK), d.at(CHECKED)], [`${tag}-a`, `${tag}-b`], "said once each");
		for (const line of [CHECK, CHECKED]) d.store.act(d.record(line).id, "forget");
		d.store.erase();
	}
}));

test("undoing a duplicate takes its sessions back from the one that stayed, but not that one's own source", using(async (d) => {
	d.say("a", CHECK); d.say("b", CHECK, CHECKED); d.say("c", CHECKED);
	await d.tidy((id) => [duplicate(id(CHECK), id(CHECKED))]);
	assert.equal(d.at(CHECKED), "a b c");
	const { revision } = d.record(CHECKED), other = openDatabase(join(d.dir, "memory.sqlite")), writes = () => other.prepare("PRAGMA data_version").get()!.data_version;
	const before = writes();
	d.store.addSeen(d.record(CHECKED).id, seenOf(d.record(CHECK)));
	assert.equal(writes(), before, "nothing new: nothing written");
	other.close();
	d.store.undoDreamRun();
	assert.deepEqual([d.at(CHECK), d.at(CHECKED)], ["a b", "b c"], "b filed both");
	assert.equal(d.record(CHECKED).revision, revision, "no event of its own");
}));

test("two runs one after the other, undone in either order, leave each record its own", using(async (d) => {
	for (const order of [[0, 1], [1, 0]]) {
		d.say("a", PNPM); d.say("b", NIGHTLY);
		await d.tidy();
		d.say("c", BACKUP);
		await d.tidy();
		assert.deepEqual([d.at(PNPM), d.at(NIGHTLY), d.at(BACKUP)], ["gone: a", "gone: a b", "a b c"]);
		const runs = d.store.history().filter((e) => e.reason.includes("contained")).map((e) => e.id).toReversed();
		d.store.undo(runs[order[0]!]!);
		assert.deepEqual([d.at(PNPM), d.at(BACKUP)], order[0] ? ["gone: a", "c"] : ["a", "b c"]);
		d.store.undo(runs[order[1]!]!);
		assert.deepEqual([d.at(PNPM), d.at(NIGHTLY), d.at(BACKUP)], ["a", "b", "c"]);
		d.store.erase();
	}
}));

test("undoing the second correction gives back where the first was said, and not where the second was", using((d) => {
	d.say("a", "Use tabs in the atlas code"); d.say("b", "Use tabs in the atlas code");
	const { id } = d.record("Use tabs in the atlas code"), first = "Use four spaces in the atlas code", second = "Use two spaces in the atlas code";
	d.store.act(id, "correct", first);
	d.say("c", first); d.say("d", first);
	d.store.act(id, "correct", second);
	const correction = d.store.history()[0]!.id;
	d.say("e", second);
	assert.equal(d.at(second), "e");
	// An undo that brings no record back takes nothing from this one.
	d.say("f", CHECK);
	d.store.act(d.record(CHECK).id, "pin");
	d.store.undo(d.store.history()[0]!.id);
	d.store.undo(correction);
	assert.equal(d.at(first), "c d");
	d.store.undo(d.store.history()[0]!.id);
	assert.equal(d.at(second), "e", "and that undone in turn");
}));

test("undoing a pin or a forget leaves a record where it was said until now", using((d) => {
	d.say("a", CHECK);
	const { id } = d.record(CHECK);
	d.store.act(id, "pin");
	const pin = d.store.history()[0]!.id;
	d.say("b", CHECK);
	d.store.undo(pin);
	assert.equal(d.at(CHECK), "a b");
	d.store.act(id, "forget");
	d.store.undo(d.store.history()[0]!.id);
	assert.equal(d.at(CHECK), "a b");
}));

test("what an undo took from a record does not come back with a later undo of something else", using(async (d) => {
	for (const act of ["pin", "correct"] as const) {
		d.say("a", PNPM); d.say("b", NIGHTLY); d.say("c", NIGHTLY);
		await d.tidy();
		assert.equal(d.at(NIGHTLY), "a b c");
		d.store.act(d.record(NIGHTLY).id, act, act === "correct" ? "Install the app workspace dependencies with yarn" : undefined);
		const changed = d.store.history()[0]!.id;
		d.store.undo(d.event(/contained/u));
		d.store.undo(changed);
		assert.equal(d.at(NIGHTLY), act === "pin" ? "b c" : "b", "a corrected one keeps only its own source: the event may count too much");
		d.store.erase();
	}
}));

test("the session a corrected record comes from said the old text: what it counted for another record goes when that is undone", using(async (d) => {
	const ALWAYS = `${NIGHTLY} always`;
	d.say("a", PNPM, NIGHTLY);
	d.store.act(d.record(NIGHTLY).id, "correct", ALWAYS);
	d.say("b", PNPM);
	await d.tidy();
	assert.deepEqual([d.at(PNPM), d.at(ALWAYS)], ["gone: a b", "a b"]);
	d.store.undo(d.event(/contained/u));
	assert.deepEqual([d.at(PNPM), d.at(ALWAYS)], ["a b", ""]);
}));

test("an undo of an undo counts nothing the records were not said in", using(async (d) => {
	d.say("a", CHECK); d.say("b", CHECKED);
	await d.tidy((_id, rows) => [merge(rows, CHECKED)]);
	const undo = () => d.store.undo(d.store.history()[0]!.id);
	d.store.undoDreamRun();
	undo();
	assert.equal(d.record(CHECK).status, "forgotten", "merged again");
	assert.equal(d.at(CHECKED), "b", "known limit: what the undo took is not given back");
	undo();
	assert.deepEqual([d.at(CHECK), d.at(CHECKED)], ["a", "b"]);
}));

test("a merge a release made that kept no sessions leaves each its own source once undone", using(async (d) => {
	d.say("a", CHECK); d.say("b", CHECKED);
	await d.tidy((_id, rows) => [merge(rows, CHECKED)]);
	const db = openDatabase(join(d.dir, "memory.sqlite"));
	try {
		for (const { id, data } of db.prepare("SELECT id,data FROM memories").all()) { const { seen: _seen, ...m } = JSON.parse(String(data)); db.prepare("UPDATE memories SET data=? WHERE id=?").run(JSON.stringify(m), String(id)); }
		for (const { id, data } of db.prepare("SELECT id,data FROM events").all()) { const e = JSON.parse(String(data)); for (const m of [...e.before, ...e.after]) if (m) delete m.seen; db.prepare("UPDATE events SET data=? WHERE id=?").run(JSON.stringify(e), String(id)); }
	} finally { db.close(); }
	d.say("c", CHECKED);
	assert.equal(d.at(CHECKED), "b c", "said since");
	d.store.undoDreamRun();
	assert.deepEqual([d.at(CHECK), d.at(CHECKED)], ["a", "b"]);
}));

test("a duplicate up to case and marks, retired by the rules, is said where the one that stays is", using(async (d) => {
	d.say("a", CHECK); d.say("b", `${CHECK}.`.replace("full", "Full"));
	await d.tidy();
	const [stands] = d.store.readMemories().filter((m) => m.status !== "forgotten");
	assert.equal(d.store.history()[0]!.reason.includes("duplicates=1"), true, "fixture: by the rules alone");
	assert.equal(d.at(stands!.content), "a b");
	d.store.undoDreamRun();
	assert.deepEqual(d.store.readMemories().map((m) => seenOf(m).map(([session]) => session)).toSorted(), [["a"], ["b"]]);
}));

test("once the person corrected a merged record, only the corrected words said again count for it", using(async (d) => {
	const npm = "Install the app workspace dependencies with npm", passive = "The app workspace dependencies are installed with npm";
	d.say("a", npm); d.say("b", passive);
	await d.tidy((_id, rows) => [merge(rows, npm)]);
	const { id } = d.store.readMemories().find((m) => m.status !== "forgotten")!;
	d.say("c", passive);
	assert.equal(d.at(npm), "a b c", "said again in the words it was first filed with");
	d.store.act(id, "correct", PNPM);
	const { reinforcedAt } = d.record(PNPM);
	d.say("d", passive);
	assert.deepEqual([d.at(PNPM), d.record(PNPM).reinforcedAt], ["", reinforcedAt], "that is what they took back");
	d.say("e", PNPM);
	assert.equal(d.at(PNPM), "e");
}));
