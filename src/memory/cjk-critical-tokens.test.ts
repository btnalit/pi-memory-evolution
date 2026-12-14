import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DurableMemory } from './memory-store.ts';
import { planHygiene, type DreamContext, type DreamGroup } from './dream-select.ts';
import { judgeDream } from './dream-contract.ts';
import { criticalTokens, statesToken } from './versions.ts';
import { LITERALS } from './search.ts';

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
	// A single digit beside CJK is the item; Chinese dates and full-width digits compare as ISO/ASCII.
	assert.deepEqual([...criticalTokens('完成了第5章的初稿')], ['5']);
	assert.deepEqual([...criticalTokens('第９版合同')], ['9']);
	assert.deepEqual([...criticalTokens('2027年1月8日 寄出了报销单')], ['2027-01-08']);
	// A relative path with a CJK folder stays one token.
	assert.deepEqual([...criticalTokens('更新了 docs/设计/v2.md')], ['docs/设计/v2.md']);
	// Latin text tokenises as before.
	assert.deepEqual([...criticalTokens('[done] Merged PR #104 into main at v0.12.2')], ['104', 'v0.12.2']);
	assert.deepEqual([...criticalTokens('bumped lodash@4.17.21 in src/app.ts')], ['lodash@4.17.21', 'src/app.ts']);
});

test('a token is mentioned only as itself, never as part of a longer number', () => {
	assert.ok(statesToken('处理了第104张待报销的发票', '104'));
	assert.ok(statesToken('merged pr #104 into main', '104'));
	assert.ok(statesToken('released v0.12.2', 'v0.12.2'));
	assert.ok(!statesToken('处理了第1104张待报销的发票', '104'));
	assert.ok(!statesToken('处理了第1045张待报销的发票', '104'));
	assert.ok(!statesToken('merged pr #1045', '104'));
	assert.ok(!statesToken('处理了第104张', '10'));
	assert.ok(statesToken('2027年1月10日 处理了第121张', '2027-01-10'));
	assert.ok(!statesToken('完成了第3章', '5'));
	assert.ok(!statesToken('atlas v0.12.1 tagged', 'v0.12'));
	assert.ok(!statesToken('第3.5章', '3'));
	assert.ok(!statesToken('2027-01-05 交了水费', '2027-01'));
	assert.ok(statesToken('处理了第104-105张', '104'));
	assert.ok(statesToken('released v0.12.', 'v0.12'));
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

test('a merge cannot change a single CJK digit, a Chinese date or a CJK folder in a path', () => {
	const chapter = [rec('[done] 完成了小说第3章的初稿', '2027-01-06'), rec('[done] 小说第3章的初稿发给编辑审阅', '2027-01-07')];
	assert.equal(merge(chapter, '[done] 完成了小说第5章的初稿并发给编辑审阅').accepted, false);
	assert.equal(merge(chapter, '[done] 完成了小说第3章的初稿并发给编辑审阅').accepted, true);
	const mailed = [rec('[done] 2027年1月7日 寄出了差旅报销单', '2027-01-07'), rec('[done] 差旅报销单寄给财务部门', '2027-01-07')];
	assert.equal(merge(mailed, '[done] 2027年1月8日 寄出了差旅报销单给财务部门').accepted, false);
	assert.equal(merge(mailed, '[done] 2027-01-07 寄出了差旅报销单给财务部门').accepted, true);
	const doc = [rec('[done] 更新了 docs/设计/v2.md 的接口说明', '2027-01-07'), rec('[done] docs/设计/v2.md 接口说明已评审', '2027-01-08')];
	assert.equal(merge(doc, '[done] 更新了 docs/其他/v2.md 的接口说明并已评审').accepted, false);
});

test('hygiene never retires a record about another chapter or another day as contained', () => {
	const kept = (a: DurableMemory, b: DurableMemory) => !planHygiene([a, b], ctx, 1).flatMap((p) => p.retire).some((r) => r.id === a.id);
	assert.ok(kept(rec('[done] 完成了小说第3章的初稿并发给编辑审阅修改', '2027-01-06'),
		rec('[done] 完成了小说第5章的初稿并发给编辑审阅修改，编辑回复本周内给意见', '2027-01-07')));
	assert.ok(kept(rec('[done] 2027年1月7日 寄出了差旅报销单给财务部门', '2027-01-07'),
		rec('[done] 2027年1月8日 寄出了差旅报销单给财务部门，财务确认已收到', '2027-01-08')));
	// Same chapter, said again with more: still contained, as before.
	assert.ok(!kept(rec('[done] 完成了小说第5章的初稿并发给编辑审阅修改', '2027-01-06'),
		rec('[done] 完成了小说第5章的初稿并发给编辑审阅修改，编辑回复本周内给意见', '2027-01-07')));
});

test('a number is not stated by the day, month or decimal part of another number', () => {
	assert.ok(!statesToken('2027-01-12 处理了第13张', '12'));
	assert.ok(!statesToken('2027-12-05 寄出', '12'));
	assert.ok(!statesToken('v0.12 发布', '12'));
	assert.ok(!statesToken('price 3.5', '5'));
	// A year is not stated by a date: "PR #2026" is not "2026-11-12".
	assert.ok(!statesToken('2027-03-01 完成', '2027'));
	assert.ok(statesToken('2027-03-01 完成', '2027-03-01'));
	// A date or a clock time in another format is one number too.
	assert.ok(!statesToken('2027/1/12 处理了第13张', '12'));
	assert.ok(!statesToken('2027-1-12 处理了第13张', '12'));
	assert.ok(!statesToken('10:12 处理了第13张', '12'));
	assert.ok(!statesToken('12:30 开会', '12'));
	assert.ok(statesToken('10:12 处理了第13张', '10:12'));
	// The same day written with slashes, dots or an unpadded month is the same date.
	for (const day of ['2027/1/12', '2027-1-12']) {
		assert.deepEqual([...criticalTokens(`${day} 寄出`)], ['2027-01-12'], day);
		assert.ok(statesToken(`${day} 寄出`, '2027-01-12'), day);
	}
	assert.deepEqual([...criticalTokens('v2027.1.12 发布')], ['v2027.1.12']);
	// With dots it may be a calendar version, not a day: "certifi 2024.8.30" is not "2024-08-30".
	assert.deepEqual([...criticalTokens('certifi 升级到 2024.8.30')], ['2024.8.30']);
	assert.ok(!statesToken('2024-08-30 certifi 升级完成', '2024.8.30'));
	assert.ok(!statesToken('2027.1.12 发布', '12'));
	// A path that starts with a date-like folder is still the path.
	assert.deepEqual([...criticalTokens('日志在 2027/1/12/app.log')], ['2027/1/12/app.log']);
	// "7号楼" is building 7, not a day.
	assert.deepEqual([...criticalTokens('1月7号楼的会议室订好了')], ['1', '7']);
	assert.deepEqual([...criticalTokens('1月7号寄出了报销单')], ['01-07']);
	for (const text of ['1月7号门诊', '1月7号车票买好了', '1月7号房租交了']) assert.deepEqual([...criticalTokens(text)], ['01-07'], text);
	// A path with a folder that mixes ASCII and CJK is the same token for both tokenizers.
	assert.deepEqual([...criticalTokens('见docs/v2设计/readme.md里')], ['docs/v2设计/readme.md']);
	assert.deepEqual('见docs/v2设计/readme.md里'.match(LITERALS), ['docs/v2设计/readme.md']);
	// Two paths in one CJK run are two tokens, and prose after a path is not part of it.
	assert.deepEqual([...criticalTokens('接口在src/api/v2.ts和src/api/v3.ts里')], ['src/api/v2.ts', 'src/api/v3.ts']);
	assert.deepEqual([...criticalTokens('配置在 ~/.pi/config.json里，已更新')], ['~/.pi/config.json']);
	assert.deepEqual([...criticalTokens('见 ./docs/设计/v2.md里的说明')], ['docs/设计/v2.md']);
	// A path with a CJK folder and no digit is a token too.
	assert.deepEqual([...criticalTokens('规范在docs/设计/readme.md里')], ['docs/设计/readme.md']);
	assert.ok(statesToken('2027-01-07 寄出', '01-07'));
	assert.deepEqual([...criticalTokens('1月7日寄出了报销单')], ['01-07']);
	// A relative path with a CJK folder is the path, not the prose glued to it; a ratio is not a path.
	assert.deepEqual([...criticalTokens('规范在docs/设计/v2.md里')], ['docs/设计/v2.md']);
	assert.deepEqual([...criticalTokens('收入/支出比为1.5倍')], ['1.5']);
	// #12 is not kept by a text that only has 12 as a day, and hygiene does not retire it.
	const twelve = [rec('[done] 处理了第12张待报销的发票', '2027-01-12'), rec('[done] 处理了第13张待报销的发票', '2027-01-12')];
	assert.equal(merge(twelve, '[done] 2027-01-12 处理了第12张和第13张待报销的发票').accepted, true);
	assert.equal(merge([twelve[1]!], '[done] 2027-01-12 处理了第12张和第13张待报销的发票').accepted, false);
	const kept = (a: DurableMemory, b: DurableMemory) => !planHygiene([a, b], ctx, 1).flatMap((p) => p.retire).some((r) => r.id === a.id);
	assert.ok(kept(rec('[done] 完成了小说第12章的初稿并发给编辑', '2027-01-11'), rec('[done] 2027-01-12 完成了小说第14章的初稿并发给编辑审阅', '2027-01-12')));
	assert.ok(kept(rec('[done] Merged PR #12 into main', '2027-01-11'), rec('[done] 2027-01-12 Merged PR #13 into main and CI is green', '2027-01-12')));
	// A Chinese date without a year compares with the records' ISO days.
	const mailed = [rec('[done] 1月7日寄出了差旅报销单', '2027-01-07'), rec('[done] 2027-01-07 差旅报销单寄给了财务部门', '2027-01-07')];
	assert.equal(merge(mailed, '[done] 2027-01-07 寄出了差旅报销单给财务部门').accepted, true);
	assert.equal(merge(mailed, '[done] 1月8日寄出了差旅报销单给财务部门').accepted, false);
});

test('hygiene keeps PR #2026 beside a date in 2026 and #12 beside a clock time; paths said again in another order lose nothing', () => {
	const kept = (a: DurableMemory, b: DurableMemory) => !planHygiene([a, b], ctx, 1).flatMap((p) => p.retire).some((r) => r.id === a.id);
	assert.ok(kept(rec('[done] Merged PR #2026 into main', '2026-11-12'), rec('[done] 2026-11-12 merged PR #2027 into main', '2026-11-12')));
	assert.ok(kept(rec('[done] 处理了第12张待报销的发票', '2027-01-12'), rec('[done] 10:12 处理了第13张待报销的发票', '2027-01-12')));
	const api = [rec('[done] 接口在src/api/v2.ts和src/api/v3.ts里', '2027-01-07'), rec('[done] 接口在src/api/v2.ts和src/api/v3.ts里，已评审', '2027-01-08')];
	assert.equal(merge(api, '[done] 接口 src/api/v3.ts 和 src/api/v2.ts 已评审').accepted, true);
	const cfg = [rec('[done] 配置在 ~/.pi/config.json里，已更新', '2027-01-07'), rec('[done] 配置在 ~/.pi/config.json里，已更新并生效', '2027-01-08')];
	assert.equal(merge(cfg, '[done] 配置 ~/.pi/config.json 已更新并生效').accepted, true);
});

// A calendar version is not a day: a merge cannot make up "certifi 2026.11.12" because its records
// are dated 2026-11-12.
test('a merge cannot invent a calendar version because its records are dated that day', () => {
	const dated = [rec('[done] certifi 升级并重新打包', '2026-11-12'), rec('[done] certifi 升级并重新打包，CI 通过', '2026-11-12')];
	assert.equal(merge(dated, '[done] certifi 升级到 2026.11.12 并重新打包，CI 通过').accepted, false);
	assert.equal(merge(dated, '[done] 2026-11-12 certifi 升级并重新打包，CI 通过').accepted, true);
});
