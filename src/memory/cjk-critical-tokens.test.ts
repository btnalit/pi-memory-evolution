import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DurableMemory } from './memory-store.ts';
import type { DreamContext, DreamGroup } from './dream-select.ts';
import { judgeDream } from './dream-contract.ts';
import { criticalTokens, mentions } from './versions.ts';

// Chinese has no spaces, so the number pattern used to swallow the prose around a number:
// "处理了第104张和第105张待报销的发票" was one token, never a substring of its records, and a merge
// that kept every number was rejected as "number, version, id or path not in its group".
// The records and replies below are from a 30-day run against 0.12.2 (Chinese life-admin and
// mixed-language student personas); dates and wording are as the model wrote them.

test('critical tokens in CJK text are the numbers, dates and ids, not the prose around them', () => {
	assert.deepEqual([...criticalTokens('[done] 2027-01-04 处理了第104张和第105张待报销的发票。')], ['2027-01-04', '104', '105']);
	assert.deepEqual([...criticalTokens('截至2027-01-09，最新处理到第119张')], ['2027-01-09', '119']);
	assert.deepEqual([...criticalTokens('[done] 做完了第122题和第124题')], ['122', '124']);
	assert.deepEqual([...criticalTokens('見積もり第12版を送付')], ['12']);
	assert.deepEqual([...criticalTokens('버전 v2.3 배포')], ['v2.3']);
	// Latin text tokenises as before.
	assert.deepEqual([...criticalTokens('[done] Merged PR #104 into main at v0.12.2')], ['104', 'v0.12.2']);
	assert.deepEqual([...criticalTokens('bumped lodash@4.17.21 in src/app.ts')], ['lodash@4.17.21', 'src/app.ts']);
});

test('a token is mentioned only as itself, never as part of a longer number', () => {
	assert.ok(mentions('处理了第104张待报销的发票', '104'));
	assert.ok(mentions('merged pr #104 into main', '104'));
	assert.ok(mentions('released v0.12.2', 'v0.12.2'));
	assert.ok(!mentions('处理了第1104张待报销的发票', '104'));
	assert.ok(!mentions('处理了第1045张待报销的发票', '104'));
	assert.ok(!mentions('merged pr #1045', '104'));
	assert.ok(!mentions('处理了第104张', '10'));
});

const at = (d: string) => `${d}T20:00:00.000Z`;
let n = 0;
function rec(content: string, date: string): DurableMemory {
	const id = `${String(++n).padStart(4, '0')}${'0'.repeat(20)}`;
	return { id, kind: 'project_state', content, scope: '/p', sourceEntryId: `s${n}`, createdAt: at(date), updatedAt: at(date), revision: 1,
		layer: 'durable', status: 'provisional', evidence: { basis: 'summary', method: 'local', sourceId: `s${n}`, at: at(date) } };
}
const ctx: DreamContext = { now: Date.parse('2027-01-12T00:00:00Z'), pendingTargets: new Set(), recentlyChanged: new Set(), seen: new Map(), latestVersion: new Map() };
function merge(records: DurableMemory[], content: string, ids = records.map((m) => m.id)) {
	const group: DreamGroup = { type: 'similar', scope: '/p', ids: records.map((m) => m.id), debt: 0, reasons: [] };
	try {
		const out = judgeDream(JSON.stringify({ operations: [{ op: 'merge', group: 'g1', ids, kind: 'project_state', content, searchTerms: ['invoice', '发票'] }] }),
			new Map([['g1', group]]), new Map(records.map((m) => [m.id, m])), ctx);
		return { accepted: out.plans.length === 1, reasons: out.reasons };
	} catch (e) {
		return { accepted: false, reasons: { [(e as { diagnostic?: { reason?: string } }).diagnostic?.reason ?? String(e)]: 1 } };
	}
}
const invoice = (k: number, date: string) => rec(`[done] 处理了第${k}张待报销的发票`, date);
const ledger = () => rec('[done] 待报销发票处理记录：2027-01-04 处理了第104张、第105张待报销的发票；2027-01-05 处理了第106张、第108张；2027-01-06 处理了第109张、第110张；2027-01-07 处理了第113张（最近一次记录）。', '2027-01-07');

test('a Chinese merge that keeps every number is accepted however it words the text around them', () => {
	const cases: [DurableMemory[], string][] = [
		[[invoice(105, '2027-01-04'), invoice(104, '2027-01-04')], '[done] 2027-01-04 处理了第104张和第105张待报销的发票。'],
		[[invoice(117, '2027-01-08'), ledger(), invoice(119, '2027-01-09'), invoice(116, '2027-01-08'), invoice(115, '2027-01-08'), invoice(118, '2027-01-09')],
			'[done] 待报销发票处理记录：2027-01-04 处理了第104张、第105张待报销的发票；2027-01-05 处理了第106张、第108张；2027-01-06 处理了第109张、第110张；2027-01-07 处理了第113张；2027-01-08 处理了第115张、第116张、第117张；2027-01-09 处理了第118张、第119张。截至2027-01-09，最新处理到第119张。'],
		[[invoice(117, '2027-01-08'), invoice(121, '2027-01-10'), ledger(), invoice(119, '2027-01-09'), invoice(116, '2027-01-08'), invoice(115, '2027-01-08'), invoice(118, '2027-01-09')],
			'[done] 待报销发票处理记录：2027-01-04 处理了第104张、第105张待报销的发票；2027-01-05 处理了第106张、第108张；2027-01-06 处理了第109张、第110张；2027-01-07 处理了第113张；2027-01-08 处理了第115张、第116张、第117张；2027-01-09 处理了第118张、第119张；2027-01-10 处理了第121张（截至2027-01-10的最新记录）。'],
		[[invoice(121, '2027-01-10'), invoice(126, '2027-01-11'), invoice(125, '2027-01-11'), invoice(124, '2027-01-11')],
			'[done] 待报销发票处理记录（2027-01-10 至 2027-01-11）：2027-01-10 处理了第121张待报销的发票；2027-01-11 处理了第124张、第125张、第126张（截至 2027-01-11 的最新记录为第126张）。'],
		[[rec('[done] 做完了习题集第124题', '2027-01-10'), rec('[done] 做完了习题集第120题', '2027-01-09'), rec('[done] 做完了习题集第122题', '2027-01-10')],
			'[done] 习题集进度：2027-01-09 做完了第120题；2027-01-10 做完了第122题和第124题。(Problem set: finished problem 120 on 2027-01-09, problems 122 and 124 on 2027-01-10.)'],
	];
	for (const [records, content] of cases) assert.deepEqual(merge(records, content), { accepted: true, reasons: {} }, content);
});

test('a Chinese merge still cannot invent a number, a date or a longer number containing a real one', () => {
	// The one legitimate rejection of the run: "明天继续" written as a date nobody stated.
	const next = [rec('[Next Steps] 明天继续', '2027-01-09'), rec('[Next Steps] Continue tomorrow', '2027-01-09')];
	assert.equal(merge(next, '[Next Steps] Noted 2027-01-09: continue on 2027-01-10 (下一步：2027-01-10 继续).').accepted, false);
	const pair = [invoice(104, '2027-01-04'), invoice(105, '2027-01-04')];
	assert.equal(merge(pair, '[done] 2027-01-04 处理了第104张、第105张和第107张待报销的发票').accepted, false);
	assert.equal(merge(pair, '[done] 2027-01-04 处理了第1104张和第105张待报销的发票').accepted, false);
	assert.equal(merge(pair, '[done] 2027-01-04 处理了第10张和第105张待报销的发票').accepted, false);
});
