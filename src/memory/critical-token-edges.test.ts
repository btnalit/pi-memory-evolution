import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DurableMemory } from './memory-store.ts';
import { planHygiene, type DreamContext, type DreamGroup } from './dream-select.ts';
import { judgeDream } from './dream-contract.ts';
import { criticalTokens, identifiers, statesId, statesToken } from './versions.ts';

// Found reviewing the CJK tokenizer fix: cases where two records about different items compared
// as the same, or one item spelled two ways compared as different. They hold in any language.

test('a single digit, a sign and a thousands separator are part of the item', () => {
	assert.deepEqual([...criticalTokens('Draft is at chapter 3')], ['3']);
	assert.deepEqual([...criticalTokens('[done] 气温-5度时管道冻住了')], ['-5']);
	assert.deepEqual([...criticalTokens('Overnight low -5 C, daytime high 5 C')], ['-5', '5']);
	assert.deepEqual([...criticalTokens('Newsletter reached 1,200 subscribers')], ['1200']);
	assert.deepEqual([...criticalTokens('Budget 10,000,000 approved')], ['10000000']);
	// A range and a date keep their own shape; a minus inside them is not a sign.
	assert.deepEqual([...criticalTokens('Read pages 3-5 and 2027-01-05 notes')], ['3-5', '2027-01-05']);
	assert.deepEqual([...criticalTokens('第3-5章已校对')], ['3-5']);
});

test('statesToken: a sign and a separator decide what is stated', () => {
	assert.ok(statesToken('气温-5度', '-5'));
	assert.ok(!statesToken('气温5度', '-5'));
	assert.ok(!statesToken('气温-5度', '5'), '-5 does not state 5');
	assert.ok(statesToken('low -5 c, high 5 c', '5'));
	assert.ok(statesToken('pages 3-5', '5'), 'a range states its ends');
	assert.ok(!statesToken('pages 3-5', '-5'), 'a range is no negative number');
	assert.ok(statesToken('reached 1,200 subscribers', '1200'));
	assert.ok(!statesToken('reached 2,200 subscribers', '200'));
	assert.ok(!statesToken('reached 1,200 subscribers', '200'));
	assert.ok(!statesToken('now at chapter 5', '3'));
});

test('an id spelled another way is the same id, and a different prefix is a different id', () => {
	assert.deepEqual([...identifiers('Merged PR #104 and JIRA-12; v0.12.1 at docs/a.md')], ['pr-104', 'jira-12']);
	assert.ok(statesToken('merged pr #104, ci green', 'pr-104'));
	assert.ok(statesToken('merged pr104', 'pr-104'));
	assert.ok(statesToken('merged pr_104', 'pr-104'));
	assert.ok(!statesToken('merged pr #1045', 'pr-104'));
	assert.ok(!statesToken('ops-123 closed', 'jira-123'));
});

const at = (d: string) => `${d}T20:00:00.000Z`;
let n = 0;
function rec(content: string, date: string): DurableMemory {
	const id = `e${String(++n).padStart(3, '0')}${'0'.repeat(20)}`;
	return { id, kind: 'project_state', content, scope: '/p', sourceEntryId: `s${n}`, createdAt: at(date), updatedAt: at(date), revision: 1,
		layer: 'durable', status: 'provisional', evidence: { basis: 'summary', method: 'local', sourceId: `s${n}`, at: at(date) } };
}
const ctx: DreamContext = { now: Date.parse('2027-01-12T00:00:00Z'), pendingTargets: new Set(), recentlyChanged: new Set(), seen: new Map(), latestVersion: new Map() };
function judge(records: DurableMemory[], operations: object[]) {
	const group: DreamGroup = { type: 'similar', scope: '/p', ids: records.map((m) => m.id), debt: 0, reasons: [] };
	return judgeDream(JSON.stringify({ operations }), new Map([['g1', group]]), new Map(records.map((m) => [m.id, m])), ctx);
}
/** Whether a one-operation reply is applied. */
const applied = (records: DurableMemory[], op: object) => { try { return judge(records, [op]).plans.length === 1; } catch { return false; } };

test('hygiene never retires a record about another chapter, temperature or count as contained', () => {
	const kept = (a: DurableMemory, b: DurableMemory) => !planHygiene([a, b], ctx, 1).flatMap((p) => p.retire).some((r) => r.id === a.id);
	assert.ok(kept(rec('[done] Novel draft chapter 3 sent to the editor for review', '2027-01-06'),
		rec('[done] Novel draft chapter 5 sent to the editor for review, editor replies this week', '2027-01-07')));
	assert.ok(kept(rec('[done] Pipes froze when the night low hit -5 degrees outside', '2027-01-06'),
		rec('[done] Pipes froze when the night low hit 5 degrees outside, plumber booked', '2027-01-07')));
	assert.ok(kept(rec('[done] Newsletter list reached 2,200 subscribers after the launch', '2027-01-06'),
		rec('[done] Newsletter list reached 1,200 subscribers after the launch, open rate tracked', '2027-01-07')));
	// The same chapter said again with more is still contained.
	assert.ok(!kept(rec('[done] Novel draft chapter 5 sent to the editor for review', '2027-01-06'),
		rec('[done] Novel draft chapter 5 sent to the editor for review, editor replies this week', '2027-01-07')));
});

test('a dedupe that spells an id another way is accepted; one that changes it is not', () => {
	const a = rec('[done] Merged pr-104 into main', '2027-01-05'), b = rec('[done] Merged PR #104 into main, CI green', '2027-01-06');
	const merge = (records: DurableMemory[], content: string) => applied(records, { op: 'merge', group: 'g1', ids: records.map((m) => m.id), kind: 'project_state', content, searchTerms: ['merge', '合并'] });
	assert.ok(merge([a, b], b.content));
	assert.ok(!merge([rec('[done] Merged jira-104 into main', '2027-01-05'), b], b.content));
	// A merge may not drop a single digit or a sign either.
	assert.ok(!merge([rec('[done] Novel draft chapter 3 sent to the editor', '2027-01-05'), rec('[done] Novel draft chapter 5 sent to the editor', '2027-01-06')], '[done] Novel draft chapter 5 sent to the editor'));
	assert.ok(!merge([rec('[done] Pipes froze at -5 degrees overnight', '2027-01-05'), rec('[done] Pipes froze at 5 degrees overnight, plumber booked', '2027-01-06')], '[done] Pipes froze at 5 degrees overnight, plumber booked'));
});

test('decimals after thousands, a plus sign and a hyphenated id range', () => {
	assert.deepEqual([...criticalTokens('Paid the $3,000.50 deposit')], ['3000.50']);
	assert.deepEqual([...criticalTokens('Paid 1,200.5 in total')], ['1200.5']);
	assert.ok(!statesToken('paid the $3,000.50 deposit', '3000'));
	assert.deepEqual([...criticalTokens('Standup moved to 9am UTC+8')], ['9am', '+8']);
	assert.ok(!statesToken('standup moved to 9am utc-8', '+8'), 'UTC-8 is not UTC+8');
	assert.ok(!statesToken('standup moved to 9am utc+8', '8'));
	assert.deepEqual([...criticalTokens('sum is 3+5')], ['3', '5'], 'a plus after a digit is no sign');
	// "C++17" is a language standard, not "+17": a plus after another plus is no sign either.
	assert.deepEqual([...criticalTokens('Build with C++17')], ['17']);
	assert.ok(statesToken('build with c++17', '17') && statesToken('build with c++ 17', '17'));
	assert.deepEqual([...criticalTokens('Build with C++ 17')], ['17']);
	// Deliberate: a plus sign before a number is kept, so "温度+5度" and "温度5度" do not state each
	// other. Most writers mean the same, but "+5" can be a change, not a level; a rejected merge costs
	// one tidy-up, an accepted one could lose the difference.
	assert.deepEqual([...criticalTokens('温度+5度')], ['+5']);
	assert.ok(!statesToken('温度5度', '+5'));
	assert.ok(!statesToken('温度+5度', '5'));
	assert.deepEqual([...criticalTokens('Merged PRs #104-#105 into main')], ['104', '105']);
	assert.ok(statesToken('merged prs #104-#105 into main', '105'));
});

test('stricter on purpose: a dropped number rejects a merge even where it was only formatting', () => {
	// These are rejected, not accepted with a lost number. The safe side costs one tidy-up, never a fact.
	const merge = (records: DurableMemory[], content: string) => applied(records, { op: 'merge', group: 'g1', ids: records.map((m) => m.id), kind: 'project_state', content, searchTerms: ['merge', '合并'] });
	assert.ok(!statesToken('2027-01-05 call with the bank', '5'), '"Jan 5" is not stated by an ISO day');
	assert.deepEqual([...criticalTokens('1) file taxes 2) renew passport')], ['1', '2'], 'list numbers are tokens');
	assert.deepEqual([...criticalTokens('PR 104,105 merged')], ['104105'], 'an unspaced list reads as one number');
	assert.ok(!statesToken('merged pr 104', '104105'));
	// A newer value may replace an older one in a merge only when the old value is kept as history.
	const raise = [rec('[pending] Seed round: pitch deck v1 drafted, 0 meetings booked.', '2027-01-06'),
		rec('[pending] Seed round: 6 investor meetings booked.', '2027-01-12')];
	assert.ok(!merge(raise, '[pending] Seed round: pitch deck v1 drafted (by 2027-01-06); 6 investor meetings booked as of 2027-01-12.'));
	assert.ok(merge(raise, '[pending] Seed round: pitch deck v1 drafted (by 2027-01-06); investor meetings went from 0 to 6 as of 2027-01-12.'));
});

test('a rewrite may condense to where things stand now, but not drop an id', () => {
	const two = rec('[done] Merged PR #104 and PR #105 into main', '2027-01-05');
	const dropped = judge([two], [{ op: 'rewrite', group: 'g1', id: two.id, content: '[done] Merged PR #104 into main' }]);
	assert.deepEqual(dropped.reasons, { 'rewrite: drops an id its record names': 1 });
	assert.equal(dropped.plans.length, 0);
	assert.ok(applied([two], { op: 'rewrite', group: 'g1', id: two.id, content: '[done] Merged PR #104 and #105 into main on 2027-01-05' }));
	const zh = rec('[done] 合并了 PR #104 和 #105', '2027-01-05');
	assert.ok(!applied([zh], { op: 'rewrite', group: 'g1', id: zh.id, content: '[done] 合并了 PR #104' }));
	// An older value is not an id: condensing it away is what a rewrite is for.
	const moved = rec('[done] Atlas moved from v0.12.1 to v0.12.2 and now runs v0.12.2', '2027-01-05');
	assert.ok(applied([moved], { op: 'rewrite', group: 'g1', id: moved.id, content: '[done] Atlas runs v0.12.2' }));
});

test('ids: the common spellings count, versions and encodings do not, and a bare number is no id', () => {
	const ids = (x: string) => [...identifiers(x)];
	assert.deepEqual(ids('Merged PR 104 and PR 105'), ['pr-104', 'pr-105']);
	assert.deepEqual(ids('Merged PR104/PR105'), ['pr-104', 'pr-105']);
	assert.deepEqual(ids('Closed issue 12'), ['issue-12']);
	assert.deepEqual(ids('处理了第104张和第105张发票'), ['第104张', '第105张']);
	assert.deepEqual(ids('Reverted commit 3f9a2c1d'), ['3f9a2c1d']);
	assert.deepEqual(ids('Fixed ATLAS-12 and the UTF-8 bug'), ['atlas-12']);
	assert.deepEqual(ids('Upgraded to node-18, gpt-4, utf-8, latin-1, Python 3.12'), []);
	// A key with a dashed number, a prefix with a year and sequence or a short code, and a CJK list.
	assert.deepEqual(ids('Patched CVE-2024-3094 in xz'), ['cve-2024-3094']);
	assert.deepEqual(ids('Paid invoice 2027-001'), ['invoice-2027-001']);
	assert.deepEqual(ids('Shipped order #A123'), ['order-a123']);
	assert.deepEqual(ids('处理了第104、105张发票'), ['第104张', '第105张']);
	assert.deepEqual(ids('Merged PR 104-105'), [], 'a plain number with a dash is a range, not one id');
	// Every item of a list after one prefix word is an id.
	assert.deepEqual(ids('Merged PRs 104 and 105'), ['pr-104', 'pr-105']);
	assert.deepEqual(ids('Merged PR 104/105'), ['pr-104', 'pr-105']);
	assert.deepEqual(ids('Closed issues 12, 13 and 14'), ['issue-12', 'issue-13', 'issue-14']);
	assert.deepEqual(ids('Paid invoice 2027-001 and 2027-002'), ['invoice-2027-001', 'invoice-2027-002']);
	assert.deepEqual(ids('Merged PR #104, #105'), ['pr-104', 'pr-105']);
	assert.ok(statesId('paid invoice 2027-001 today', 'invoice-2027-001'));
	assert.ok(!statesId('paid invoice 2027-0012 today', 'invoice-2027-001'));
	assert.ok(statesId('shipped order #a123', 'order-a123') && !statesId('shipped order #a1234', 'order-a123'));
	assert.ok(statesId('处理了第104、105张', '第104张') && statesId('处理了第104、105张', '第105张'));
	assert.ok(!statesId('处理了第1104、105张', '第104张'));
	assert.ok(statesId('merged pr 104/105', 'pr-104') && statesId('merged pr 104/105', 'pr-105'));
	assert.ok(!statesId('105 tests pass', '#105'), 'a bare number does not state an id');
	assert.ok(!statesId('105 tests pass', 'pr-105'));
	assert.ok(statesId('PRs 104 and 105 merged', 'pr-105'));
	assert.ok(statesId('Merged PRs #104 and #105', 'pr-105'));
	assert.ok(statesId('处理了第104张', '第104张'));
	assert.ok(!statesId('处理了第1104张', '第104张'));
	assert.ok(!statesId('atlas-123 closed', 'atlas-12'));
	const zh = rec('[done] 处理了第104张和第105张发票', '2027-01-05');
	assert.ok(!applied([zh], { op: 'rewrite', group: 'g1', id: zh.id, content: '[done] 处理了第104张发票' }));
	const spaced = rec('[done] Merged PR 104 and PR 105 into main', '2027-01-05');
	assert.ok(!applied([spaced], { op: 'rewrite', group: 'g1', id: spaced.id, content: '[done] Merged PR 104 into main, 105 tests pass' }));
	// Two ids kept in a list form are kept.
	assert.ok(applied([zh], { op: 'rewrite', group: 'g1', id: zh.id, content: '[done] 处理了第104、105张发票' }));
	assert.ok(applied([spaced], { op: 'rewrite', group: 'g1', id: spaced.id, content: '[done] Merged PR 104/105 into main' }));
	const listed = rec('[done] Merged PRs 104 and 105', '2027-01-05');
	assert.ok(!applied([listed], { op: 'rewrite', group: 'g1', id: listed.id, content: '[done] Merged PR 104' }));
	assert.ok(applied([listed], { op: 'rewrite', group: 'g1', id: listed.id, content: '[done] Merged PR 104/105' }));
	const issues = rec('[done] Closed issues 12, 13 and 14', '2027-01-05');
	assert.ok(!applied([issues], { op: 'rewrite', group: 'g1', id: issues.id, content: '[done] Closed issues 12 and 13' }));
	const cve = rec('[done] Patched CVE-2024-3094 and CVE-2024-3095 in xz', '2027-01-05');
	assert.ok(!applied([cve], { op: 'rewrite', group: 'g1', id: cve.id, content: '[done] Patched CVE-2024-3095 in xz, 3094 checked' }));
	// A later number that counts something is not an id, and a key list with "/" is two keys.
	assert.deepEqual(ids('Merged PR 104 and 2 hotfixes'), ['pr-104']);
	assert.deepEqual(ids('PR 104和2个热修复都合并了'), ['pr-104']);
	assert.deepEqual(ids('Merged PR 104 and 3 more'), ['pr-104']);
	assert.deepEqual(ids('PRs 104 and 105 needs review'), ['pr-104', 'pr-105'], 'as long as the first id, so an id');
	assert.deepEqual(ids('Patched CVE-2024-3094/3095 in xz'), ['cve-2024-3094', 'cve-2024-3095']);
	assert.deepEqual(ids('Closed ATLAS-12/13'), ['atlas-12', 'atlas-13']);
	assert.ok(statesId('patched cve-2024-3094/3095', 'cve-2024-3095') && !statesId('patched cve-2024-3094/30951', 'cve-2024-3095'));
	const hotfix = rec('[done] Merged PR 104 and 2 hotfixes', '2027-01-05');
	assert.ok(applied([hotfix], { op: 'rewrite', group: 'g1', id: hotfix.id, content: '[done] Merged PR 104 with 2 hotfixes' }));
	const pair = rec('[done] Patched CVE-2024-3094/3095 in xz', '2027-01-05');
	assert.ok(!applied([pair], { op: 'rewrite', group: 'g1', id: pair.id, content: '[done] Patched CVE-2024-3094 in xz' }));
	assert.ok(applied([pair], { op: 'rewrite', group: 'g1', id: pair.id, content: '[done] Patched CVE-2024-3095 and CVE-2024-3094 in xz' }));
	assert.ok(applied([pair], { op: 'rewrite', group: 'g1', id: pair.id, content: '[done] xz: CVE-2024-3094/3095 patched' }));
	// A prefix or key glued to CJK text is still an id: Chinese records rarely put a space before "PR".
	assert.deepEqual(ids('[done] 合并了PR 104'), ['pr-104']);
	assert.deepEqual(ids('合并了PR104和PR105'), ['pr-104', 'pr-105']);
	assert.deepEqual(ids('修复了issue 12，修好了bug 7'), ['issue-12', 'bug-7']);
	assert.deepEqual(ids('修复了ATLAS-12'), ['atlas-12']);
	assert.ok(statesId('合并了pr 104', 'pr-104') && statesId('修复了atlas-12', 'atlas-12'));
	const glued = rec('[done] 合并了PR 104', '2027-01-05');
	assert.ok(!applied([glued], { op: 'rewrite', group: 'g1', id: glued.id, content: '[done] 合并完成' }));
	assert.ok(applied([glued], { op: 'rewrite', group: 'g1', id: glued.id, content: '[done] PR 104 已合并' }));
	// CJK text right after the number is a gap too: "PR 104已合并" states PR 104, a count does not.
	assert.ok(statesId('pr 104已合并', 'pr-104') && statesId('#104已合并', '#104') && statesId('issue 12已关闭', 'issue-12'));
	assert.ok(!statesId('pr 1040已合并', 'pr-104') && !statesId('pr 104和2个热修复', 'pr-2'));
	assert.ok(applied([glued], { op: 'rewrite', group: 'g1', id: glued.id, content: '[done] PR 104已合并' }));
	const hash = rec('[done] 提交abc1234已部署', '2027-01-05');
	assert.deepEqual(ids('提交abc1234已部署'), ['abc1234']);
	assert.ok(!applied([hash], { op: 'rewrite', group: 'g1', id: hash.id, content: '[done] 已部署' }));
	// Only count words end a list, not any word ending in "s": a verb keeps the shorter id.
	assert.deepEqual(ids('PRs 1104 and 999 pass CI'), ['pr-1104', 'pr-999']);
	assert.deepEqual(ids('Issues 120 and 98 address the bug'), ['issue-120', 'issue-98']);
	const verb = rec('[done] PRs 1104 and 999 pass CI', '2027-01-05');
	assert.ok(!applied([verb], { op: 'rewrite', group: 'g1', id: verb.id, content: '[done] PR 1104 passes CI' }));
	const node = rec('[done] Atlas moved from node-18 to node-22 and now runs node-22', '2027-01-05');
	assert.ok(applied([node], { op: 'rewrite', group: 'g1', id: node.id, content: '[done] Atlas runs node-22' }));
});

// From a real store: a file name with a version in it gave a second token cut at the version,
// "pi-memory-evolution-0" of "pi-memory-evolution-0.4.0.tgz", that no text states, its own included.
test('every critical token is stated by its own text; a file name is one token', () => {
	for (const text of [
		'[done] Confirmed local and registry 0.4.2 package contents match. The old dist/pi-memory-evolution-0.4.0.tgz was stale.',
		'pi-memory-evolution 0.7.0 is done. The store was backed up to backups/memory-2026-12-08T14-23-18Z-before-0.7.0.sqlite (993 memories).',
		'升级前备份了 memory-2026-12-09T04-33-32Z-before-0.9.0.sqlite，共 993 条。',
		'Release notes for atlas-api-2.4.1.tar.gz and node-18 builds, CVE-2024-3094/3095 fixed.',
	]) {
		const own = text.toLowerCase();
		for (const t of criticalTokens(text)) assert.ok(statesToken(own, t), `${t} is not stated by its own text`);
	}
	assert.deepEqual([...criticalTokens('Unpacked pi-memory-evolution-0.4.2.tgz and compared.')], ['pi-memory-evolution-0.4.2.tgz']);
	assert.ok(!statesToken('unpacked pi-memory-evolution-0.4.3.tgz and compared.', 'pi-memory-evolution-0.4.2.tgz'), 'another version is another file');
});

test('a record naming a versioned file can be merged, and only with the same file', () => {
	const merge = (records: DurableMemory[], content: string) => applied(records, { op: 'merge', group: 'g1', ids: records.map((m) => m.id), kind: 'project_state', content, searchTerms: ['merge', '合并'] });
	const a = rec('[done] Old dist/pi-memory-evolution-0.4.0.tgz was stale; registry 0.4.2 contents match.', '2027-01-05');
	const b = rec('[done] Registry 0.4.2 contents match local; the old dist/pi-memory-evolution-0.4.0.tgz was stale and removed.', '2027-01-06');
	assert.ok(merge([a, b], b.content));
	assert.ok(!merge([a, rec('[done] Registry 0.4.2 contents match local; dist/pi-memory-evolution-0.4.1.tgz removed.', '2027-01-06')],
		'[done] Registry 0.4.2 contents match local; dist/pi-memory-evolution-0.4.1.tgz removed.'));
	// Hygiene: the longer record that names the same file covers the shorter one.
	const contained = planHygiene([a, b], ctx, 1).flatMap((p) => p.retire).map((r) => r.id);
	assert.deepEqual(contained, [a.id]);
});
