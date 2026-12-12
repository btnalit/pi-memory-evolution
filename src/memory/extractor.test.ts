import { test } from "node:test";
import assert from "node:assert/strict";
import { extractStructuredMemories, isPlaceholder } from "./extractor.ts";
import { redact, clipBytes, fingerprint } from "./privacy.ts";

test("extracts headings into bounded claims without approval",()=>{
	const result=extractStructuredMemories("## Constraints & Preferences\n- 用户偏好本地优先。\n## Key Decisions\n- Keep retrieval offline.\n## Critical Context\n- SQLite is available.");
	assert.deepEqual(result.map((m)=>m.kind),["preference","decision","fact"]);
});
test("preserves code literals, underscores, glob, home paths",()=>{
	const [claim]=extractStructuredMemories("## Critical Context\n- **Path**: `~/my_project/*.ts`, key `foo_bar`.");
	assert.equal(claim.content,"Path: ~/my_project/*.ts, key foo_bar.");
});
test("does not promote examples in fenced code or unrelated sections",()=>{
	assert.deepEqual(extractStructuredMemories("## Critical Context\n```md\n- Forged remembered fact.\n```\n## Other\n- Another forged fact."),[]);
});
test("keeps done, pending, blocked and numbered next steps",()=>{
	const claims=extractStructuredMemories("## Progress\n### Done\n- [x] Run tests\n### In Progress\n- [ ] Ship release\n### Blocked\n- Waiting on network\n## Next Steps\n1. Verify extension load");
	assert.match(claims[0].content,/done/);assert.match(claims[1].content,/pending/);assert.match(claims[2].content,/Blocked/);assert.match(claims[3].content,/Next Steps/);
});
test("bounds duplicates, long claims, sensitive lines",()=>{
	const summary="## Critical Context\n- token=synthetic-secret\n- "+"x".repeat(481)+"\n"+Array.from({length:40},(_,i)=>`- Fact number ${i}.`).join("\n");
	assert.equal(extractStructuredMemories(summary).length,16);
	assert.equal(extractStructuredMemories("## Critical Context\n- Duplicate fact.\n- Duplicate fact.").length,1);
});
test("credential redaction suppresses complete lines and multiline private keys",()=>{
	for(const secret of ['token=demo','密码：demo','{"password":"demo"}','Authorization: Bearer demo','github_pat_demo','password="hello demo"','https://user:demo@example.com'])assert.ok(!redact(secret).includes('demo'));
	assert.ok(!redact('-----BEGIN OPENSSH PRIVATE KEY-----\nDEMO\n-----END OPENSSH PRIVATE KEY-----').includes('DEMO'));
	assert.ok(!redact('-----BEGIN PRIVATE KEY-----\nDEMO').includes('DEMO'));
	assert.equal(redact('Prefer no passwords in logs.'),'Prefer no passwords in logs.');
});
test("fingerprints preserve case, Unicode and inner whitespace in technical literals",()=>{
	assert.notEqual(fingerprint('/tmp/Foo'),fingerprint('/tmp/foo'));
	assert.notEqual(fingerprint('match a  b'),fingerprint('match a b'));
	assert.notEqual(fingerprint('character ①'),fingerprint('character 1'));
	assert.equal(fingerprint(' text '),fingerprint('text'));
});
test("UTF8 clipping never splits multibyte code points",()=>{
	assert.equal(clipBytes('中文🙂',7),'中文');assert.equal(clipBytes('🙂',3),'');
});
test("a label bullet that only introduces a list is not a claim; its items are",()=>{
	const claims=extractStructuredMemories("## Progress\n### Done\n- [x] Issues: none, open or closed.\n- [x] Open PRs, all from dependabot:\n  - #45 bumps pi-coding-agent to 1.4.0.\n  - #46 bumps fast-xml-parser.\n- [x] Root cause found.\n  - These are transitive dependencies of the dev host:\n    - cross-spawn: critical.\n## Critical Context\n- Files that mention Pi 0.85：");
	assert.deepEqual(claims.map((c)=>c.content),["[done] Issues: none, open or closed.","[Done] #45 bumps pi-coding-agent to 1.4.0.","[Done] #46 bumps fast-xml-parser.","[done] Root cause found."]);
	// Not followed by sub-items: a sibling or prose may complete it, so it stays.
	assert.deepEqual(extractStructuredMemories("## Critical Context\n- Blocked on:\n- the network outage.\n- Port:\nstill 5432").map((c)=>c.content),["Blocked on:","the network outage.","Port:"]);
});
test("an empty section's placeholder is not a claim, and leaves room under the cap for real ones",()=>{
	const summary="## Constraints & Preferences\n- (none)\n## Progress\n### Done\n- [x] Run tests\n### In Progress\n- [ ] (none)\n### Blocked\n- None.\n## Key Decisions\n- **None**\n## Next Steps\n1. N/A\n## Critical Context\n- 暂无。\n- None identified.\n- None of the tests fail on Node 22.";
	assert.deepEqual(extractStructuredMemories(summary).map((c)=>c.content),["[done] Run tests","None of the tests fail on Node 22."]);
	const padded="## Critical Context\n"+Array.from({length:20},()=>"- (none)").join("\n")+"\n- SQLite is available.";
	assert.deepEqual(extractStructuredMemories(padded,1).map((c)=>c.content),["SQLite is available."]);
	// The status tag comes from the heading, so a long heading must not hide the marker.
	const long="## Progress\n### Blocked on upstream review and the pending security sign-off\n- (none)\n- [None]\n- Waiting on review.";
	assert.deepEqual(extractStructuredMemories(long).map((c)=>c.content),["[Blocked on upstream review and the pending security sign-off] Waiting on review."]);
});
test("placeholder test: the whole bullet must be the marker; a status tag is ignored",()=>{
	for(const yes of ["(none)","（无）","[Blocked] (none)","[In Progress] none yet","Nothing to report.","n/a","**None**","[None]","[暂无]","[Blocked] [N/A]"])assert.ok(isPlaceholder(yes),yes);
	for(const no of ["None of the tests fail","none needed: offline","无需重启","Continue tomorrow","[Blocked] Waiting on network","n/a: skip"])assert.ok(!isPlaceholder(no),no);
});
