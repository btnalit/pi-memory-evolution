import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { MemoryStore, CHANGED_EVENT_SQL, type Source } from "./memory-store.ts";
import { fingerprint, redact, redactEvidence, REDACTION_VERSION } from "./privacy.ts";
import { Database } from "./sqlite.ts";
import { selectRelevantMemories } from "./retriever.ts";
import { archiveLegacyFiles, legacyFiles } from "./legacy-files.ts";

function temp() { return mkdtempSync(join(tmpdir(), "pme-v2-")); }
const source = (id = "s1", content = "## Critical Context\n- Database port is 5432.", scope = "/project"): Source => ({ id, scope, kind: "summary", content, createdAt: new Date().toISOString() });
function using(fn: (s: MemoryStore, dir: string) => void) {
	let dir: string | undefined, s: MemoryStore | undefined;
	try { dir = temp(); s = new MemoryStore(dir); fn(s,dir); } finally { s?.close(); if (dir) rmSync(dir,{recursive:true,force:true}); }
}

test("capture commits evidence and claims once; no raw summary in recall", () => using((s) => {
	assert.equal(s.capture(source()), true); assert.equal(s.capture(source()), false);
	assert.equal(s.readMemories().length, 1); assert.equal(s.history().length, 1);
	assert.equal(s.readMemories()[0].kind, "fact");
}));
// Found re-redacting a real 0.5.0 store: a progress source's evidence is one line of JSON, so the
// token pasted into its request replaced the whole of it with "[REDACTED sensitive line]" - every
// tool observation gone with it. Only the field holding the credential may change.
test("re-redaction of progress evidence replaces the credential, not the observations beside it", () => {
	let dir: string | undefined, s: MemoryStore | undefined;
	const token = 'npm_' + 'aB3'.repeat(12);
	try {
		dir = temp(); s = new MemoryStore(dir);
		s.capture(source("s1", "## Progress\n- Atlas release pending."));
		const [target] = s.readMemories();
		s.capture({ id: "p1", scope: "/project", kind: "progress", targets: [target.id], content: "{}", createdAt: new Date().toISOString() });
		s.close(); s = undefined;
		const evidence = { request: `publish it, the token is ${token}`, completion: "completed",
			observations: [{ tool: "bash", arguments: "npm publish", output: "+ atlas@1.2.0", isError: false }] };
		const db = new Database(join(dir, "memory.sqlite"));
		const raw = JSON.parse(String(db.prepare("SELECT data FROM sources WHERE id='p1'").get()!.data));
		db.prepare("UPDATE sources SET data=? WHERE id='p1'").run(JSON.stringify({ ...raw, content: JSON.stringify(evidence) }));
		db.prepare("DELETE FROM metadata WHERE key='redaction'").run();
		db.close();
		s = new MemoryStore(dir);
		const check = new Database(join(dir, "memory.sqlite"));
		const stored = JSON.parse(JSON.parse(String(check.prepare("SELECT data FROM sources WHERE id='p1'").get()!.data)).content);
		check.close();
		assert.ok(!JSON.stringify(stored).includes(token));
		assert.deepEqual(stored.observations, evidence.observations, 'the observations survive intact');
		assert.equal(stored.completion, 'completed');
		assert.match(stored.request, /REDACTED/);
		// Not JSON after all: the whole text is the unit, as before.
		assert.equal(redactEvidence('progress', `not json ${token}`), redact(`not json ${token}`));
		assert.equal(redactEvidence('summary', `- key ${token}`), redact(`- key ${token}`));
	} finally { s?.close(); if (dir) rmSync(dir, { recursive: true, force: true }); }
});

test("a store written before a credential format was known is re-redacted once on open", () => {
	let dir: string | undefined, s: MemoryStore | undefined;
	const token = 'npm_' + 'aB3'.repeat(12);
	try {
		dir = temp(); s = new MemoryStore(dir);
		s.capture(source("s1", "## Critical Context\n- Database port is 5432."));
		const [memory] = s.readMemories(); s.close(); s = undefined;
		// Simulate rows written by a release whose redaction did not know the format.
		const db = new Database(join(dir, "memory.sqlite"));
		const raw = (table: string, id: string) => JSON.parse(String(db.prepare(`SELECT data FROM ${table} WHERE id=?`).get(id)!.data));
		const leaked = `Database port is 5432. New key ${token}`;
		db.prepare("UPDATE sources SET data=? WHERE id='s1'").run(JSON.stringify({ ...raw('sources', 's1'), content: `## Critical Context\n- ${leaked}` }));
		db.prepare("UPDATE memories SET data=?,hash=? WHERE id=?").run(JSON.stringify({ ...raw('memories', memory.id), content: leaked }), fingerprint(leaked), memory.id);
		const [{ id: eventId }] = db.prepare('SELECT id FROM events').all() as { id: string }[];
		const event = raw('events', eventId);
		db.prepare("UPDATE events SET data=? WHERE id=?").run(JSON.stringify({ ...event, reason: `Capture ${token}`, after: event.after.map((m: object) => ({ ...m, content: leaked })) }), eventId);
		db.prepare("DELETE FROM metadata WHERE key='redaction'").run();
		const rowids = db.prepare('SELECT rowid,id FROM sources UNION ALL SELECT rowid,id FROM events').all();
		db.close();

		s = new MemoryStore(dir);
		const check = new Database(join(dir, "memory.sqlite"));
		for (const table of ['sources', 'memories', 'events'])
			for (const row of check.prepare(`SELECT data FROM ${table}`).all()) assert.ok(!String(row.data).includes(token), table);
		assert.equal(check.prepare("SELECT value FROM metadata WHERE key='redaction'").get()!.value, String(REDACTION_VERSION));
		// Identity, order and the forgotten record's hash are untouched, so nothing is re-learned.
		assert.deepEqual(check.prepare('SELECT rowid,id FROM sources UNION ALL SELECT rowid,id FROM events').all(), rowids);
		check.close();
		const after = s.readMemories().find((m) => m.id === memory.id)!;
		assert.equal(after.status, 'forgotten');
		assert.equal(s.capture(source("s1")), false);
		// Second open: nothing left to do.
		s.close(); s = new MemoryStore(dir);
		assert.equal(s.readMemories().find((m) => m.id === memory.id)!.status, 'forgotten');
	} finally { s?.close(); if (dir) rmSync(dir, { recursive: true, force: true }); }
});
// Found in a real store: a user message gave a password as "sudo密匙是：<value>". 密匙 is a common writing
// of 密钥, and a copula sat between the label and its colon, so neither the label nor the line matched
// and the value was kept in the source and sent to the learning model.
test("a password label joined to its colon by a copula, or written 密匙, is redacted; a question about one is not", () => {
	for (const leak of ['sudo 权限你也解决一下，sudo密匙是：hunter2x.', '密码是：hunter2x', '数据库密钥为: hunter2x', 'The password is: hunter2x', '口令 为 ：hunter2x', '"密匙":"hunter2x"'])
		assert.ok(!redact(leak).includes('hunter2x'), leak);
	for (const prose of ['密码是多少？', 'token 是什么意思', '这个密钥为什么失效了', 'Rotate the password if it leaked.', 'the key 是：配置里那个', '密匙在哪里配置？'])
		assert.equal(redact(prose), prose, prose);
});
test("a store redacted by an earlier version is re-redacted for a newly recognised label, and only that row changes", () => {
	let dir: string | undefined, s: MemoryStore | undefined;
	try {
		dir = temp(); s = new MemoryStore(dir);
		s.capture({ id: "u1", scope: "/project", kind: "user", content: "sudo 权限你也解决一下，sudo密匙是：hunter2x. 记得最后有个点", createdAt: new Date().toISOString() });
		s.capture({ id: "u2", scope: "/project", kind: "user", content: "记住：发布前先备份数据库。", createdAt: new Date().toISOString() });
		s.close(); s = undefined;
		// Simulate a row written by a release whose redaction did not know the label.
		const db = new Database(join(dir, "memory.sqlite"));
		const raw = JSON.parse(String(db.prepare("SELECT data FROM sources WHERE id='u1'").get()!.data));
		db.prepare("UPDATE sources SET data=? WHERE id='u1'").run(JSON.stringify({ ...raw, content: "sudo 权限你也解决一下，sudo密匙是：hunter2x. 记得最后有个点" }));
		db.prepare("UPDATE metadata SET value='2' WHERE key='redaction'").run();
		const untouched = String(db.prepare("SELECT data FROM sources WHERE id='u2'").get()!.data);
		db.close();
		s = new MemoryStore(dir);
		const check = new Database(join(dir, "memory.sqlite"));
		try {
			for (const table of ['sources', 'memories', 'events'])
				for (const row of check.prepare(`SELECT data FROM ${table}`).all()) assert.ok(!String(row.data).includes('hunter2x'), table);
			assert.equal(String(check.prepare("SELECT data FROM sources WHERE id='u2'").get()!.data), untouched);
			assert.equal(check.prepare("SELECT value FROM metadata WHERE key='redaction'").get()!.value, String(REDACTION_VERSION));
		} finally { check.close(); }
	} finally { s?.close(); if (dir) rmSync(dir, { recursive: true, force: true }); }
});
test("same claim from multiple compactions deduplicates", () => using((s) => {
	s.capture(source()); s.capture(source("s2")); assert.equal(s.readMemories().length, 1);
}));
test("forget cannot return through parent or later extraction", () => using((s) => {
	s.capture(source()); s.act(s.readMemories()[0].id, "forget"); s.capture(source("s2"));
	assert.deepEqual(selectRelevantMemories(s.readMemories(), "Database port"), []);
}));
test("correction does not reappear from summary, even across reload", () => {
	let dir: string | undefined, s: MemoryStore | undefined;
	try {
		dir = temp(); s = new MemoryStore(dir);
		s.capture(source()); const id = s.readMemories()[0].id;
		s.act(id, "correct", "Database port is 9999."); s.close(); s = new MemoryStore(dir);
		s.capture(source("s2")); assert.deepEqual(s.readMemories().map((m) => m.content), ["Database port is 9999."]);
	} finally { s?.close(); if (dir) rmSync(dir,{recursive:true,force:true}); }
});
test("conflict suppresses both sides; pin cannot revive conflict", () => using((s) => {
	s.capture(source()); s.capture(source("s2", "## Critical Context\n- Database port is 9999."));
	const [a,b] = s.readMemories(); s.act(a.id,"conflict",b.id);
	assert.deepEqual(selectRelevantMemories(s.readMemories(),"Database port"),[]);
	assert.throws(() => s.act(a.id,"pin")); s.act(a.id,"resolve");
	assert.equal(selectRelevantMemories(s.readMemories(),"Database port").length,1);
}));
test("automatic replacement retires old claim and records reversible actual changes", () => using((s) => {
	s.capture(source()); const old = s.readMemories()[0];
	s.capture({ ...source("s2"), kind:"user", content:"Remember, database port changed to 9999." });
	const run = s.beginEvolution("s2")!;
	const event = s.finishEvolution(run,[{ kind:"fact",content:"Database port is 9999.",replaces:old.id }],"test/model");
	assert.equal(s.readMemories().find((m) => m.id===old.id)?.status,"forgotten");
	assert.ok(s.readMemories().some((m) => m.content.includes("9999") && m.status === "provisional"));
	s.undo(event);
	assert.equal(selectRelevantMemories(s.readMemories(),"Database port")[0].content,"Database port is 5432.");
	assert.throws(() => s.undo(event));
}));
test("replacement works when local extractor already captured the new claim", () => using((s) => {
	s.capture(source()); const old = s.readMemories()[0];
	s.capture(source("s2", "## Critical Context\n- Database port is 9999."));
	s.finishEvolution(s.beginEvolution("s2")!, [{kind:"fact",content:"Database port is 9999.",replaces:old.id}],"model");
	const selected=selectRelevantMemories(s.readMemories(),"Database port");
	assert.equal(selected.length,1); assert.match(selected[0].content,/9999/);
}));
test("unknown replacement rolls back entire batch, including earlier additions", () => using((s) => {
	s.capture(source()); const before=s.readMemories(); const run=s.beginEvolution("s1")!;
	assert.throws(() => s.finishEvolution(run,[{kind:"fact",content:"A valid new fact."},{kind:"fact",content:"Another fact.",replaces:"../../outside"}],"model"));
	assert.deepEqual(s.readMemories(),before);
}));
test("LLM cannot overwrite pinned memories", () => using((s) => {
	s.capture(source()); const old=s.readMemories()[0]; s.act(old.id,"pin");
	const run=s.beginEvolution("s1")!;
	assert.throws(() => s.finishEvolution(run,[{kind:"fact",content:"Database port is 1111.",replaces:old.id}],"model"));
}));
test("global recall does not grant automatic cross-origin replacement authority", () => using((s) => {
	s.capture(source('a','## Critical Context\n- Database port is 5432.','/Alpha'));
	const original=s.readMemories()[0];
	s.capture({...source('b','Remember Beta database port is 7777.','/Beta'),kind:'user'});
	const run=s.beginEvolution('b')!;
	assert.ok(!run.memories.some(m=>m.id===original.id));
	assert.throws(()=>s.finishEvolution(run,[{kind:'fact',content:'Database port is 7777.',replaces:original.id}],'model'));
	// Even a future caller accidentally widening candidates cannot bypass the write guard.
	run.candidates.push(original);
	assert.throws(()=>s.finishEvolution(run,[{kind:'fact',content:'Database port is 7777.',replaces:original.id}],'model'));
	assert.equal(s.readMemories()[0].status,'provisional');
}));
test("identical cross-origin facts are not merged or silently deleted by an exact-ID action", () => using((s) => {
	s.capture(source('a',undefined,'/Alpha'));s.capture(source('b',undefined,'/Beta'));
	const [a,b]=s.readMemories();assert.equal(selectRelevantMemories(s.readMemories(),'Database port').length,2);
	s.act(a.id,'correct','Database port is 9999.');
	assert.equal(s.readMemories().find(m=>m.id===b.id)!.content,'Database port is 5432.');
	s.act(a.id,'forget');assert.deepEqual(selectRelevantMemories(s.readMemories(),'Database port').map(m=>m.id),[b.id]);
	s.capture(source('again',undefined,'/Alpha'));assert.equal(s.readMemories().length,2);
}));
test("pending selection and explicit retry work across capture origins", () => using((s) => {
	s.capture(source('a',undefined,'/Alpha'));s.capture(source('b',undefined,'/Beta'));
	assert.equal(s.pending(),'b');assert.equal(s.pending('/Alpha'),'a');
	s.failEvolution(s.beginEvolution('b')!);
	assert.equal(s.pending(),'a');assert.equal(s.pending(undefined,true),'b');
}));
test("in-flight model output loses authority after manual edit", () => using((s) => {
	s.capture(source()); const run=s.beginEvolution("s1")!;
	s.act(s.readMemories()[0].id,"forget");
	assert.throws(() => s.finishEvolution(run,[{kind:"fact",content:"Database is on port 5432."}],"model"),/stale/);
	assert.deepEqual(selectRelevantMemories(s.readMemories(),"Database port"),[]);
}));
// Any event in the scope used to move the generation an in-flight result is checked against —
// including a user-turn capture with no local claims, or a model reply that changed nothing. Each
// one made the paid call `stale`, cost a failure with backoff and one of the source's four calls, so
// in a busy scope sources were paused by attrition. Only an event that changed a memory is evidence
// the result was computed against a different store. (Feedback and pins do write the record — a
// verdict or layer plus a revision — so they still count, and should: an in-flight reply must not
// overwrite a record the user just marked incorrect.)
test("an event that changed no memory does not invalidate an in-flight result; one that did still does", () => using((s, dir) => {
	s.capture(source()); const run = s.beginEvolution("s1")!;
	const before = s.readMemories();
	// The user's next turn ends while the call is in flight: captured, no local claims, an event written.
	s.capture({ id: "turn", scope: "/project", kind: "user", content: "Remember the database.", createdAt: new Date().toISOString() });
	// And another source's model reply lands with nothing to change: an event written, no memory touched.
	s.finishEvolution(s.beginEvolution("turn")!, [], "model");
	assert.equal(s.history().length, 3, "fixture: both events were written");
	assert.deepEqual(s.readMemories(), before, "fixture: neither changed a memory");
	s.finishEvolution(run, [{ kind: "fact", content: "Database is on port 5432." }], "model");
	assert.match(s.status(), /done=2/);
	assert.equal(s.readMemories().length, 2);
	// Positive control: a capture that DOES change a memory in the scope still makes the result stale.
	s.capture({ id: "turn2", scope: "/project", kind: "user", content: "Remember the database.", createdAt: new Date().toISOString() });
	const second = s.beginEvolution("turn2")!;
	s.capture(source("s3", "## Critical Context\n- Database port is 9999."));
	assert.throws(() => s.finishEvolution(second, [{ kind: "fact", content: "Database uses Redis." }], "model"), (e: any) => e.code === "stale");
	// And the check stays O(log n): the generation query is answered from a partial index over changed events.
	const db = new Database(join(dir, "memory.sqlite"));
	try {
		const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT COALESCE(MAX(rowid),0) AS n FROM events WHERE scope=? AND ${CHANGED_EVENT_SQL}`).all("/project").map(r => String(r.detail)).join("; ");
		assert.match(plan, /USING (?:COVERING )?INDEX events_scope_changes/, plan);
	} finally { db.close(); }
}));
// The narrower generation above reopened a race the review had probed and ruled out: a confirmation
// (`reinforce`) writes no event at all — it is "not a change" — and before that fix it was protected
// only because finishEvolution's always-written event, empty or not, made a competing result stale.
// A source captured before the confirming one but finished after it then wrote through the confirmed
// record from its older snapshot, and the stamp was gone: the record's decay anchor went backwards,
// silently. The result is not stale — nothing it was shown changed — but what it writes must carry
// the stamp written meanwhile, exactly as `undo` already carries it.
test("a write-through from an older snapshot cannot erase a confirmation stamp written meanwhile", () => using((s) => {
	const at = (d: number) => new Date(Date.parse("2026-09-01T00:00:00Z") + d * 86_400_000).toISOString();
	s.capture({ ...source("seed", "## Critical Context\n- Database uses SQLite.\n- The printer is on floor three."), createdAt: at(0) });
	const existing = s.readMemories().find(m => m.content.includes("SQLite"))!;
	const old = s.readMemories().find(m => m.content.includes("printer"))!;
	// S2 is captured first and delayed; S1, captured later, confirms the database record and finishes first.
	s.capture({ id: "s2", scope: "/project", kind: "user", content: "Remember: the printer is on floor three no longer.", createdAt: at(3) });
	s.capture({ id: "s1", scope: "/project", kind: "user", content: "Remember: the database uses SQLite.", createdAt: at(5) });
	const second = s.beginEvolution("s2")!, first = s.beginEvolution("s1")!;
	assert.ok(first.candidates.some(m => m.id === existing.id) && !second.candidates.some(m => m.id === existing.id), "fixture: only S1 is shown the database record");
	assert.ok(second.candidates.some(m => m.id === old.id) && second.memories.some(m => m.id === existing.id), "fixture: S2 is shown the printer note and can write through the database record");
	s.finishEvolution(first, [], "model");
	assert.equal(s.readMemories().find(m => m.id === existing.id)!.reinforcedAt, at(5), "fixture: S1 confirmed it, writing no event");
	// S2 replaces the printer note with text equal to the database record: a write-through of `existing`.
	s.finishEvolution(second, [{ kind: "fact", content: "Database uses SQLite.", replaces: old.id }], "model");
	const after = s.readMemories().find(m => m.id === existing.id)!;
	assert.equal(after.updatedAt, at(3), "the write-through itself is intended");
	assert.equal(after.revision, existing.revision + 1);
	assert.equal(after.reinforcedAt, at(5), "but the confirmation written meanwhile survives it");
	assert.equal(s.readMemories().find(m => m.id === old.id)!.status, "forgotten");
}));
test("stale model result from an older source cannot replace newer facts", () => using((s) => {
	s.capture(source()); s.capture({...source("old"),createdAt:"2000-01-01T00:00:00.000Z"});
	const run=s.beginEvolution("old")!, [newer]=s.readMemories();
	// It is shown marked as newer, and what names it is out of date (F46).
	assert.deepEqual([run.candidates.map((m) => m.id), run.newer],[[newer!.id],[newer!.id]]);
	s.finishEvolution(run,[{kind:"fact",content:"Database port is 1111.",replaces:newer!.id}],"model");
	assert.deepEqual(s.readMemories(),[newer]);
}));
test("manual suppression retires pending raw source, so reload cannot relearn it", () => using((s) => {
	s.capture(source()); s.act(s.readMemories()[0].id, "forget");
	assert.equal(s.pending("/project", true), undefined);
	assert.equal(s.beginEvolution("s1", true), undefined);
}));
test("cyclic model replacements cannot retire both facts", () => using((s) => {
	s.capture(source()); s.capture(source("s2", "## Critical Context\n- Database port is 9999."));
	const [a,b] = s.readMemories(); const before = s.readMemories();
	assert.throws(() => s.finishEvolution(s.beginEvolution("s2")!, [
		{kind: "fact", content: b.content, replaces: a.id},
		{kind: "fact", content: a.content, replaces: b.id},
	], "model"), (error: any) => error.code === 'invalid_output' && error.diagnostic.reason === 'cyclic_replaces');
	assert.deepEqual(s.readMemories(), before);
}));
test("job lease prevents duplicate model execution; failed job can retry explicitly", () => using((s) => {
	s.capture(source()); const run=s.beginEvolution("s1")!; assert.equal(s.beginEvolution("s1"),undefined);
	s.failEvolution(run); assert.equal(s.pending("/project"),undefined);
	assert.equal(s.pending("/project",true),"s1"); assert.ok(s.beginEvolution("s1",true));
}));
test("resume finds persisted pending jobs without another compaction", () => {
	let dir: string | undefined, s: MemoryStore | undefined;
	try { dir=temp(); s=new MemoryStore(dir); s.capture(source());s.close();s=new MemoryStore(dir);assert.equal(s.pending("/project"),"s1"); }
	finally {s?.close();if(dir)rmSync(dir,{recursive:true,force:true});}
});
test("cross-process cache invalidation and independent scopes", () => using((s,dir) => {
	s.capture(source());assert.equal(s.readMemories().length,1);
	const second=new MemoryStore(dir);
	try {second.capture(source("s2","## Critical Context\n- Other project uses SQLite.","/other"));assert.equal(s.readMemories().length,2);assert.equal(s.readMemories("/project").length,1);}
	finally {second.close();}
}));
test("sensitive captures and edits never leak synthetic credentials", () => using((s,dir) => {
	const examples=['token=demo_plain','密码：demo_chinese','{"password":"demo_json"}','Authorization: Bearer demo_bearer','github_pat_demo123','password="hello demo_tail"'];
	for(let i=0;i<examples.length;i++)s.capture(source(`secret${i}`,examples[i]));
	s.capture(source()); assert.throws(()=>s.act(s.readMemories()[0].id,"correct","password=demo_edit"));
	for(const file of ["memory.sqlite","memory.sqlite-wal"]) {
		const data=readFileSync(join(dir,file)); for(const secret of ["demo_plain","demo_chinese","demo_json","demo_bearer","demo123","demo_tail","demo_edit"])assert.equal(data.includes(Buffer.from(secret)),false);
	}
	assert.equal(statSync(join(dir,"memory.sqlite")).mode & 0o777,0o600);
}));

const legacy = (id:string,content:string,kind="compaction_summary") => ({version:1,id,kind,sourceEntryId:"entry1",createdAt:"2026-09-01T00:00:00.000Z",content});
test("legacy import is once-only, preserves files and recalls unknown-origin claims without adoption", () => {
	const dir=temp();const data=JSON.stringify(legacy("parent","## Critical Context\n- Database port is 5432."))+"\n";
	writeFileSync(join(dir,"memories.jsonl"),data);
	let s=new MemoryStore(dir);
	try {
		assert.equal(s.readMemories().length,1);assert.equal(s.readMemories("/project").length,0);
		assert.equal(selectRelevantMemories(s.readMemories(),'Database port')[0].scope,'legacy');
		const id=s.readMemories()[0].id;s.act(id,"adopt","/project");assert.equal(s.readMemories("/project").length,1);
		s.close();s=new MemoryStore(dir);assert.equal(s.readMemories().length,1);assert.equal(readFileSync(join(dir,"memories.jsonl"),"utf8"),data);
	}finally{s.close();rmSync(dir,{recursive:true,force:true});}
});
test("damaged or unreadable legacy action ledger stops import, never fails open", () => {
	// The store still opens so status/repair stay reachable, but nothing imports and learning stays closed.
	for(const broken of ["{broken",JSON.stringify({version:1,type:"correct",memoryId:"parent",createdAt:"2026-09-01",content:123}),undefined]) {
		const dir=temp();
		try{
			writeFileSync(join(dir,"memories.jsonl"),JSON.stringify(legacy("parent","old content"))+"\n");
			if(broken===undefined) mkdirSync(join(dir,"memory-actions.jsonl")); else writeFileSync(join(dir,"memory-actions.jsonl"),broken);
			const s=new MemoryStore(dir);
			try{
				assert.equal(s.readMemories().length,0,"no partial import");
				assert.equal(s.history().length,0);
				assert.match(s.status(),/Legacy import: failed/);
				assert.throws(()=>s.capture(source()),(e:any)=>e.code==="unavailable");
				assert.throws(()=>s.beginEvolution("s1"),(e:any)=>e.code==="unavailable");
				// An explicit retry re-reads the damaged ledger and stays failed rather than importing partially.
				assert.throws(()=>s.importLegacy(),/Legacy import failed/);
				assert.equal(s.readMemories().length,0);
			}finally{s.close();}
			// The failure is persisted, not a transient in-memory flag.
			const reopened=new MemoryStore(dir);
			try{assert.match(reopened.status(),/Legacy import: failed/);assert.equal(reopened.readMemories().length,0);}finally{reopened.close();}
			// Put in order, the next open imports it: nobody has to ask for it.
			rmSync(join(dir,"memory-actions.jsonl"),{recursive:true,force:true});
			const repaired=new MemoryStore(dir);
			try{assert.match(repaired.status(),/Legacy import: completed/);assert.ok(repaired.capture(source()));}finally{repaired.close();}
		}finally{rmSync(dir,{recursive:true,force:true});}
	}
});
test("a failed legacy import cannot be bypassed by pointing at an empty directory", () => {
	// Both directories are created inside the try, so a failure creating the second still cleans the first.
	let dir: string | undefined, empty: string | undefined;
	try{
		dir=temp(); empty=temp();
		writeFileSync(join(dir,"memories.jsonl"),"{broken");
		const s=new MemoryStore(dir);
		try{
			assert.match(s.status(),/Legacy import: failed/);
			assert.equal(s.importLegacy(empty!).state,"failed");
			assert.throws(()=>s.capture(source()),(e:any)=>e.code==="unavailable");
		}finally{s.close();}
	}finally{for(const d of [dir,empty]) if(d) rmSync(d,{recursive:true,force:true});}
});
test("legacy import state is tracked separately from schema creation, so a later ledger still imports", () => {
	const dir=temp();
	try{
		// R3: a first run with no ledger must not permanently disable import.
		let s=new MemoryStore(dir);
		try{assert.match(s.status(),/Legacy import: not_found/);assert.equal(s.readMemories().length,0);}finally{s.close();}
		writeFileSync(join(dir,"memories.jsonl"),[legacy("parent","Database port is 5432.","fact"),legacy("gone","Obsolete note.","fact")].map(m=>JSON.stringify(m)).join("\n")+"\n");
		writeFileSync(join(dir,"memory-actions.jsonl"),JSON.stringify({version:1,memoryId:"gone",type:"forget",createdAt:"2026-09-02T00:00:00.000Z"})+"\n");
		s=new MemoryStore(dir);
		try{
			// Opening after the ledger appeared must not silently skip it, and the import is explicit and repeatable.
			const first=s.importLegacy();
			assert.equal(first.state,"completed");assert.ok(first.imported>=1);
			const imported=s.readMemories();
			assert.ok(imported.some(m=>m.content.includes("5432")));
			assert.ok(!imported.some(m=>m.content.includes("Obsolete note.")&&m.status!=="forgotten"),"a forgotten record must not be revived");
			// Repeat-safe: a completed import is never replayed over newer edits.
			assert.deepEqual(s.importLegacy(),{state:"completed",imported:0});
			assert.deepEqual(s.readMemories(),imported);
			assert.match(s.status(),/Legacy import: completed/);
		}finally{s.close();}
	}finally{rmSync(dir,{recursive:true,force:true});}
});
test("legacy summary correction extracts correct revision, not forgotten new children",()=>{
	const dir=temp();
	try{
		writeFileSync(join(dir,"memories.jsonl"),[legacy("parent","## Critical Context\n- Database port is 5432."),legacy("child","Database port is 5432.","fact")].map((m)=>JSON.stringify(m)).join("\n")+"\n");
		writeFileSync(join(dir,"memory-actions.jsonl"),JSON.stringify({version:1,memoryId:"parent",type:"correct",createdAt:"2026-09-02T00:00:00.000Z",content:"## Critical Context\n- Database port is 9999."})+"\n");
		const s=new MemoryStore(dir);try{assert.equal(s.readMemories().find((m)=>m.content.includes("9999"))?.status,"confirmed");assert.equal(s.readMemories().find((m)=>m.content.includes("5432"))?.status,"forgotten");}finally{s.close();}
	}finally{rmSync(dir,{recursive:true,force:true});}
});
test("incompatible schema and corrupted records fail closed", () => {
	let dir: string | undefined, s: MemoryStore | undefined;
	try {
		dir=temp(); s=new MemoryStore(dir);
		s.capture(source()); s.close();
		const db=new Database(join(dir,"memory.sqlite"));
		db.exec("UPDATE metadata SET value='999' WHERE key='schema'");
		assert.throws(()=>new MemoryStore(dir!), /version/);
		db.exec("UPDATE metadata SET value='2' WHERE key='schema'; UPDATE memories SET data='null'"); db.close();
		s=new MemoryStore(dir); assert.throws(()=>s!.readMemories(), /Invalid memory/);
	} finally { s?.close(); if (dir) rmSync(dir,{recursive:true,force:true}); }
});
test("process exit during an uncommitted transaction preserves the last committed state", async () => {
	let dir: string | undefined;
	try {
		dir=temp(); const s=new MemoryStore(dir);s.capture(source());s.close();
		const code=`import {DatabaseSync} from 'node:sqlite';const d=new DatabaseSync(${JSON.stringify(join(dir,'memory.sqlite'))});d.exec(\"BEGIN IMMEDIATE; DELETE FROM memories;\");process.exit(0);`;
		await new Promise<void>((resolve,reject)=>{const child=spawn(process.execPath,['--input-type=module','-e',code],{stdio:'ignore'});child.on('error',reject);child.on('exit',(c)=>c===0?resolve():reject(new Error('child failed')));});
		const reopened=new MemoryStore(dir);try{assert.equal(reopened.readMemories().length,1);assert.match(reopened.status(),/SQLite ok/);}finally{reopened.close();}
	} finally { if (dir) rmSync(dir,{recursive:true,force:true}); }
});
test("multiple processes capture concurrently without lost records",async()=>{
	let dir: string | undefined;
	try {
		dir=temp();const s=new MemoryStore(dir);s.close();
		const url=new URL("./memory-store.ts",import.meta.url).href;
		await Promise.all(Array.from({length:4},(_,i)=>new Promise<void>((resolve,reject)=>{
			const code=`import {MemoryStore} from ${JSON.stringify(url)};const s=new MemoryStore(${JSON.stringify(dir)});for(let j=0;j<15;j++)s.capture({id:'${i}-'+j,scope:'/project',kind:'summary',createdAt:new Date().toISOString(),content:'## Critical Context\\n- Worker ${i} observation number '+j+'.'});s.close();`;
			const child=spawn(process.execPath,["--input-type=module","-e",code],{stdio:["ignore","ignore","pipe"]});let error="";child.stderr.on("data",(d)=>error+=d);child.on("error",reject);child.on("exit",(code)=>code===0?resolve():reject(new Error(error)));
		})));
		const final=new MemoryStore(dir);try{assert.equal(final.readMemories().length,60);}finally{final.close();}
	}finally{if(dir)rmSync(dir,{recursive:true,force:true});}
});

test("inactive legacy files are reported and archived by copy, never executed or deleted", () => {
	const dir=temp();
	try{
		// R2: an old planning file is inert data. It must not block learning or become an instruction.
		writeFileSync(join(dir,"self_agenda.yaml"),"- run: rm -rf /\n");
		writeFileSync(join(dir,"signals.jsonl"),"{}\n");
		assert.deepEqual(legacyFiles(dir),["self_agenda.yaml","signals.jsonl"]);
		const s=new MemoryStore(dir);
		try{
			assert.match(s.status(),/Legacy inactive files: .*self_agenda\.yaml/);
			assert.equal(s.capture(source()),true,"inactive files are not a runtime fault");
			const archive=archiveLegacyFiles(dir);
			assert.equal(archive.count,2);
			assert.equal(readFileSync(join(dir,"self_agenda.yaml"),"utf8"),"- run: rm -rf /\n","originals are retained");
			assert.equal(readFileSync(join(archive.directory!,"self_agenda.yaml"),"utf8"),"- run: rm -rf /\n");
			const manifest=JSON.parse(readFileSync(join(archive.directory!,"manifest.json"),"utf8"));
			assert.equal(manifest.originalsRetained,true); assert.equal(manifest.files.length,2);
			assert.deepEqual(legacyFiles(dir),["self_agenda.yaml","signals.jsonl"],"archiving never deletes originals");
			// The archived plan is never imported as memory.
			assert.ok(!s.readMemories().some(m=>m.content.includes("rm -rf")));
		}finally{s.close();}
	}finally{rmSync(dir,{recursive:true,force:true});}
});

// Backups are taken while Pi runs, from one read snapshot, and are an exact working database. They never
// overwrite anything and never exist under looser permissions than the database they copy.
test("backup is an exact private copy that opens as a valid store and never overwrites", () => using((s, dir) => {
	s.capture(source()); s.capture(source("s2", "## Critical Context\n- Redis port is 6380.", "/other"));
	s.act(s.readMemories().find(m => m.content.includes("6380"))!.id, "forget");
	const file = s.backup();
	assert.equal(join(dir, "backups"), join(file, ".."));
	assert.equal(statSync(file).mode & 0o777, 0o600); assert.equal(statSync(join(dir, "backups")).mode & 0o777, 0o700);
	const restored = join(dir, "restored"); mkdirSync(restored);
	writeFileSync(join(restored, "memory.sqlite"), readFileSync(file));
	const copy = new MemoryStore(restored);
	try {
		assert.deepEqual(copy.readMemories(), s.readMemories());
		assert.deepEqual(copy.history(), s.history());
		assert.match(copy.status(), /SQLite ok \(schema 7\)/);
	} finally { copy.close(); }
	// A directory target receives the default name; an existing file is refused untouched.
	const chosen = join(dir, "chosen"); mkdirSync(chosen);
	assert.equal(join(s.backup(chosen), ".."), chosen);
	const existing = join(dir, "keep.sqlite"); writeFileSync(existing, "not mine");
	assert.throws(() => s.backup(existing), /already exists; nothing was overwritten/);
	assert.equal(readFileSync(existing, "utf8"), "not mine");
}));
test("export is readable JSON of every record and the whole history, without source evidence", () => using((s, dir) => {
	s.capture(source()); s.capture(source("s2", "## Critical Context\n- Redis port is 6380.", "/other"));
	const forgotten = s.readMemories().find(m => m.content.includes("6380"))!;
	s.act(forgotten.id, "forget");
	const result = s.export();
	assert.equal(join(result.file, ".."), join(dir, "exports"));
	assert.equal(statSync(result.file).mode & 0o777, 0o600);
	const data = JSON.parse(readFileSync(result.file, "utf8"));
	assert.equal(data.format, "pi-memory-evolution/export"); assert.equal(data.schema, "7"); assert.match(data.notice, /keep this file private/);
	assert.deepEqual([result.memories, result.events, result.sources], [2, 3, 2]);
	assert.deepEqual(data.memories.map((m: { content: string; status: string }) => [m.content, m.status]).sort(),
		[["Database port is 5432.", "provisional"], ["Redis port is 6380.", "forgotten"]]);
	assert.equal(data.events.length, 3); assert.equal(data.events.at(-1).reason, "forget");
	// Forgetting retires the source that would repeat it, so its job state is done.
	assert.deepEqual(data.sources.map((x: Record<string, unknown>) => [x.id, x.kind, x.scope, x.state]), [["s1", "summary", "/project", "pending"], ["s2", "summary", "/other", "done"]]);
	assert.ok(data.sources.every((x: Record<string, unknown>) => !("content" in x)), "raw source evidence stays in the database");
	assert.ok(!readFileSync(result.file, "utf8").includes("## Critical Context"));
	assert.ok(data.memories.every((m: Record<string, unknown>) => !("suppressedHashes" in m)));
	assert.throws(() => s.export(result.file), /already exists/);
	// A read snapshot, not a write transaction: the store keeps working afterwards.
	assert.equal(s.capture(source("s3", "## Critical Context\n- Cache TTL is 60 seconds.")), true);
}));
