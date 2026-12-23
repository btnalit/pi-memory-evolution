import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import { MemoryStore, type DurableMemory } from './memory-store.ts';
import { openDatabase } from './sqlite.ts';
import { fingerprint } from './privacy.ts';
import { DEFAULT_DREAM_POLICY } from './dream-policy.ts';
import { planHygiene, type DreamContext } from './dream-select.ts';
import { runDream } from './dream.ts';
import { leftOut, normalized, particulars } from './restatement.ts';

const AT = '2026-11-01T09:00:00.000Z';
let counter = 0;
function record(content: string, extra: Partial<DurableMemory> = {}): DurableMemory {
	return { id: fingerprint(`${content}:${counter++}`), kind: 'fact', content, scope: '/p', sourceEntryId: 'compact:s1:a', createdAt: AT, updatedAt: AT,
		revision: 1, layer: 'durable', status: 'provisional', evidence: { basis: 'summary', method: 'model', sourceId: 'compact:s1:a', at: AT }, ...extra };
}
const ctx: DreamContext = { now: Date.parse('2026-11-28T09:00:00Z'), pendingTargets: new Set(), recentlyChanged: new Set(), seen: new Map(), latestVersion: new Map() };
/** The rule that retires `a` when only `b` stands beside it, if any does. */
function takes(a: string, b: string): string | undefined {
	const first = record(a);
	return planHygiene([first, record(b)], ctx, 1).find((p) => p.rule === 'duplicates' || p.retire.some((r) => r.id === first.id))?.rule;
}

/** What `a` says and `b` does not. */
const missing = (a: string, b: string): string[] => [...leftOut(particulars(a), particulars(b))];

/** One name, another, what both records say of it, and what the longer one adds. */
type Frame = [string, string, (word: string) => string, string];
const ABOUT_ANOTHER: Frame[] = [
	// People and things the segmenter cuts into single characters, and letters that are names.
	['王磊', '李娜', (w) => `${w}负责每周的值班安排和报销审批`, '，也管采购'],
	['甲', '乙', (w) => `客户${w}的合同每年三月续签，由法务审核`, '，再归档'],
	['A', 'B', (w) => `Server ${w} keeps nightly backups on the shared bucket for the finance team`, ' and rotates keys'],
	['C', 'R', (w) => `${w} 语言作业每周五晚上之前提交到课程网站`, '，附带报告'],
	['C++', 'C#', (w) => `${w} 作业每周五晚上之前提交到课程网站`, '，附带报告'],
	// Common words that are the subject here.
	['home', 'work', (w) => `The ${w} router uses the guest network password from the drawer`, ' and restarts nightly'],
	['user', 'admin', (w) => `The ${w} account needs a second factor for the billing console`, ' and approval from finance'],
	// Names in mixed case that share their pieces.
	['MySQL', 'PostgreSQL', (w) => `${w} 备份每周日凌晨执行，保存到仓库服务器`, '，完成后发送邮件通知运维'],
	['MySQL', 'PostgreSQL', (w) => `The ${w} backup runs every Sunday night on host alpha`, ' and mails operations afterwards'],
	['iOS', 'macOS', (w) => `The ${w} build is signed by the release team before every launch`, ' and notarized'],
	['iPhone', 'MyPhone', (w) => `${w} 充电线放在书房抽屉，每年更换`, '，买两根备用'],
	['WireGuard', 'WireGuardUI', (w) => `${w} 密钥每季度轮换一次，存放在密码库`, '，由值班同事操作'],
	// Twenty words and more, one of them missing: the subject.
	['Berlin', 'Lisbon', (w) => `The ${w} warehouse ships replacement parts, printed manuals, spare batteries, cables, adapters, labels, boxes, tape, foam, pallets, straps, seals, tags, bags, crates, lids, trays and racks`, ' weekly'],
];
/** Neither name's record goes for the other's, and each still goes for one that says the same and more. */
function keptApart(frames: Frame[]): void {
	for (const [x, y, frame, more] of frames) for (const [p, q] of [[x, y], [y, x]] as const) {
		assert.equal(takes(frame(p), frame(q) + more), undefined, `${frame(p)} | ${frame(q)}${more}`);
		assert.equal(takes(frame(p), frame(p) + more), 'contained', `${frame(p)} | ${frame(p)}${more}`);
	}
}
test('a record about something else is never taken for a restatement', () => keptApart(ABOUT_ANOTHER));

test('a record is not taken for one that says the opposite, either way round', () => {
	keptApart([
		['前', '后', (w) => `数据库升级${w}必须通知值班同事`, '，并在群里留言'],
		['来', '去', (w) => `${w}程机票由行政统一预订报销`, '，酒店自己订'],
		['这个', '那个', (w) => `${w}项目的合同由小林保管，密码另外发给财务`, '，地址不变'],
		['this', 'that', (w) => `The finance team signs ${w} contract before the summer holidays`, ' and files it'],
		['目前', '截至去年', (w) => `${w}客户资料存放在旧系统和共享盘里面`, '，后来搬到新系统'],
		['取', '寄', (w) => `周五下班前去前台${w}合同原件和发票`, '，先读一遍条款'],
		['由', '到', (w) => `${w}上海的货运班车每周三早上发车`, '，提前一天订舱'],
		['把', '被', (w) => `主节点${w}备用节点替换以后要通知运维`, '，并更新文档'],
		['或', '和', (w) => `报销需要发票${w}合同才能提交财务`, '，当月有效'],
		['开', '关', (w) => `夜间模式默认${w}着，用户可以自己改设置`, '，重启后保留'],
		// The longer one has the missing word, but only as part of another word or about something else.
		['前', '后', (w) => `数据库升级${w}必须先通知值班同事`, '，提前准备材料，后天还要开会'],
		['之后', '之前', (w) => `发布${w}冻结代码合并权限`, '，后天开始执行，会提前说明'],
		['下', '上', (w) => `周报放在共享盘${w}层的文件夹`, '，以下人员除外，请上海同事也参加'],
		['仍在', '尚未', (w) => `迁移脚本${w}运行数据同步任务，数据量很大`, '，预计周五'],
		['限定', '不限于', (w) => `这份合同模板${w}华东团队使用`, '，下季度更新'],
		['支持', '不支持', (w) => `小程序${w}微信支付、分期付款和退款`, '，见公告'],
		['in', 'out', (w) => `The badge reader logs everyone going ${w} of the server room`, ' and keeps ninety days'],
		['on', 'off', (w) => `Keep the night mode ${w} by default for the dashboard`, ' and remember the choice'],
		['from', 'to', (w) => `The weekly truck ${w} Shanghai leaves on Wednesday morning`, ' and needs a booking'],
		['with', 'without', (w) => `Ship the release notes ${w} screenshots for the mobile build`, ' and tag support'],
		['my', 'your', (w) => `Use ${w} laptop charger from the drawer beside the printer`, ' and return it'],
		['can', 'cannot', (w) => `Interns ${w} approve production deploys alone at night`, ' during holidays'],
		['=', '!=', (w) => `Skip the spreadsheet row when status ${w} active today`, ' and log it'],
	]);
	assert.equal(takes('会议室没有投影仪和白板，开会要自己带电脑', '会议室有投影仪和白板，尚未装修，开会要自己带电脑'), undefined);
	// The same words, the refusal on another one.
	assert.equal(takes('Use tabs, not spaces, for indentation in Go files', 'Use spaces, not tabs, for indentation in Go files, as gofmt says'), undefined);
	assert.equal(takes('周末不发布新版本到生产环境，只修紧急缺陷', '周末发布新版本到生产环境，不提前通知，只修紧急缺陷，由值班同事负责'), undefined);
});

/** One thing, said to be done, not to be done, not done yet, done, and planned. Long enough (5 features) to be tidied. */
const MANNERS: Record<'due' | 'denied' | 'undone' | 'done' | 'planned', string[]>[] = [
	{ due: ['支付数据库的备份索引和日志迁移到新机房', '支付数据库的备份索引和日志要迁移到新机房'], denied: ['不要', '别', '不能', '不许', '禁止', '不再', '不', '不可以', '用不着', '忘了', '推迟', '暂缓', '不一定'].map((no) => `支付数据库的备份索引和日志${no}迁移到新机房`),
		undone: ['还没', '没有', '尚未', '没', '并未', '从未', '从来没'].map((no) => `支付数据库的备份索引和日志${no}迁移到新机房`), done: ['支付数据库的备份索引和日志已迁移到新机房', '支付数据库的备份索引和日志已经迁移到新机房', '支付数据库的备份索引和日志迁移到新机房了'],
		planned: ['计划', '准备', '可能', '下周要', '应该'].map((plan) => `支付数据库的备份索引和日志${plan}迁移到新机房`) },
	// 重启 and 网关 are cut into single characters.
	{ due: ['周末晚上值班同事重启支付网关服务器', '周末晚上值班同事要重启支付网关服务器'], denied: ['不要', '别', '不得', '不', '从不', '不需要', '放弃', '再也不'].map((no) => `周末晚上值班同事${no}重启支付网关服务器`),
		undone: ['还没', '没有', '尚未', '未'].map((no) => `周末晚上值班同事${no}重启支付网关服务器`), done: ['周末晚上值班同事已重启支付网关服务器', '周末晚上值班同事重启支付网关服务器了'],
		planned: ['打算', '考虑', '将'].map((plan) => `周末晚上值班同事${plan}重启支付网关服务器`) },
	{ due: ['The night shift sends the weekly report to the finance team'], denied: ['does not send', 'must not send', 'cannot send', "doesn't send", 'never sends', 'failed to send', 'rarely sends', 'almost never sends'].map((verb) => `The night shift ${verb} the weekly report to the finance team`),
		undone: ['has not sent', "hasn't sent", 'has never sent', 'has yet to send'].map((verb) => `The night shift ${verb} the weekly report to the finance team`), done: ['has sent', 'sent'].map((verb) => `The night shift ${verb} the weekly report to the finance team`),
		planned: ['should send', 'will send', 'plans to send', 'might send'].map((verb) => `The night shift ${verb} the weekly report to the finance team`) },
	{ due: ['The payment database is moved to the new rack in March'], denied: ['The payment database must not be moved to the new rack in March'], undone: ['The payment database was not moved to the new rack in March', 'The payment database has not been moved to the new rack in March'],
		done: ['The payment database was moved to the new rack in March', 'The payment database has been moved to the new rack in March'], planned: ['should be', 'could be', 'would be', 'will be', 'is to be'].map((plan) => `The payment database ${plan} moved to the new rack in March`) },
	// Deeds that deny what comes after them are done, planned and denied like any other.
	...['停止', '撤销', '推迟'].map((deed) => {
		const said = (...ways: string[]) => ways.map((way) => `外包同事的生产环境访问权限和测试账号由运维${way}${deed}分配`);
		return { due: said('', '要'), denied: said('不要', '不要再', '不要随便'), undone: said('没有', '尚未'), done: said('已', '已经'), planned: said('计划', '考虑') };
	}),
	{ due: ['The night crew must stop exporting the payment ledger to the client'], denied: ['must not stop', 'never stops', 'does not stop'].map((verb) => `The night crew ${verb} exporting the payment ledger to the client`),
		undone: ['has not stopped', 'has yet to stop'].map((verb) => `The night crew ${verb} exporting the payment ledger to the client`), done: ['stopped', 'has stopped'].map((verb) => `The night crew ${verb} exporting the payment ledger to the client`),
		planned: ['plans to stop', 'might stop'].map((verb) => `The night crew ${verb} exporting the payment ledger to the client`) },
];
test('what is not to be done, or not done yet, never goes for what is, and what is done never for a plan', () => {
	// Each longer record also denies, reports and plans something else.
	const more = ['', '，由小林负责', '，不要通知客户', '，还没通知客户，也没有例外', '，已通知客户', '，计划周五通知客户', ', but do not page the client', ', the client was told already', ', if legal agrees'];
	const apart = [['denied', 'due'], ['denied', 'done'], ['denied', 'planned'], ['undone', 'due'], ['undone', 'done'], ['undone', 'planned'], ['done', 'planned']] as const;
	for (const thing of MANNERS) for (const pair of apart) for (const [x, y] of [pair, [pair[1], pair[0]] as const])
		for (const a of thing[x]) for (const b of thing[y]) for (const end of more) assert.equal(takes(a, b + end), undefined, `${a} | ${b}${end}`);
	for (const thing of MANNERS) for (const a of Object.values(thing).flat()) assert.equal(takes(a, `${a}，由小林负责`), 'contained', a);
});

test('a denial or a plan holds for its own words only', () => {
	for (const [a, b] of [
		['不要在周五下午合并数据库迁移的改动', '周五下午合并数据库迁移的改动，不要忘了通知小林'],
		['不要在周末重启网关和数据库服务器，也不要清理日志', '不要在周末通知客户，周末重启网关和数据库服务器，也不要清理日志'],
		['测试没通过就不部署到生产环境，也不发公告', '测试没通过就部署到生产环境，也不回滚，不发公告'],
		['不要停止夜里的数据库备份和校验任务', '停止夜里的数据库备份和校验任务，不要通知客户'],
		['药不能和牛奶一起吃，饭后半小时服用', '药和牛奶一起吃，不能喝酒，饭后半小时服用'],
		['The vendor refused, so the old office printer is not replaced', 'The vendor refused, so the old office printer is replaced by us and not repaired'],
		['The contract is signed by the vendor and stored in the shared drive', 'The contract would be signed by the vendor and stored in the shared drive, if legal agrees'],
		['发票已寄给客户财务部门，单号在共享表格里', '发票寄给客户财务部门之前要小林核对，单号在共享表格里，合同已寄出'],
		['发票寄给客户财务部门了，单号在共享表格里', '发票寄给客户财务部门之前要小林核对，单号在共享表格里，合同寄出了'],
		['新版官网已上线，域名和证书继续用旧的供应商', '新版官网上线，域名和证书继续用旧的供应商，要等法务确认'],
	] as const) {
		assert.equal(takes(a, b), undefined, `${a} | ${b}`);
		assert.equal(takes(a, `${a}，由小林负责`), 'contained', a);
	}
});

test('each word is compared in the manner it is said in', () => {
	for (const [a, b] of [
		// The denial, 已 or plan of the longer one is about other words.
		['不要重启网关服务器', '重启网关服务器不要通知客户'], ['不要重启网关服务器', '不要重启缓存，还没重启网关服务器'], ['网关服务器不要重启', '网关服务器正常，数据库不要重启'],
		['已迁移数据库备份到新机房', '已迁移缓存到新机房，计划迁移数据库备份'], ['数据库密码不要提交', '数据库密码不要推送，可以 commit'], ['周末去客户的公司培训', '周末没去客户的公司培训，去了展会'],
		// Habits, plans, conditions and results.
		['每周日清理旧日志', '计划每周日清理旧日志'], ['合同寄给客户', '合同寄给客户之前要核对'], ['合同寄给客户了', '合同寄给客户，时间等通知'], ['合同要寄给客户', '合同已寄给客户，发票要补开'],
		['数据库迁移完成了', '数据库迁移要在周五完成，缓存好了'], ['完成数据库迁移', '数据库迁移要继续，缓存完成了'],
		['The report was sent to the client', 'The report will have been sent to the client'], ['The report was sent to the client', 'The report might have been sent to the client'],
		// "不得不" and "不要停止" deny nothing.
		['网关服务器不要重启', '网关服务器不得不重启，不要通知客户'], ['停止备份数据库', '不要停止备份数据库'],
		['不要备份旧的数据库', '不要停止备份旧的数据库'], ['不要备份旧的数据库', '不要再停止备份旧的数据库'], ['不要重启、停止旧的服务器', '停止旧的服务器，不要重启'], ['已停掉旧的数据库备份', '计划停掉旧的数据库备份'],
		['The ledger is to be moved to the new rack', 'The ledger is not yet to be moved to the new rack'], ['The ledger is to be moved to the new rack', 'The ledger has yet to be moved to the new rack'],
	] as const) assert.notDeepEqual(missing(a, b), [], `${a} | ${b}`);
	for (const [a, b] of [
		['网关服务器要重启', '网关服务器不得不重启'], ['上线时跳过回归测试', '上线时要跳过回归测试'], ['周日晚上由用户自己定下周的学习计划', '下周的学习计划由用户自己在周日晚上定'],
		['先给提示、不直接给答案', '先给提示，不直接给答案'], ['不要重启数据库但重启缓存服务器', '重启缓存服务器，不要重启数据库'], ['铃铛旁边显示未读数', '未读数每分钟刷新，铃铛旁边显示数字'], ['[done] 不要重启网关服务器', '[done] 检查网关服务器，不要重启网关服务器'],
		['上传日志、停止备份数据库', '停止备份数据库，上传日志'], ['[pending] The ledger is to be moved', '[pending] The ledger has yet to be moved'],
		['已做数据库迁移的演练', '已做完数据库迁移的演练'], ['未来三天不同机房轮流值班', '机房不同，未来三天轮流值班'],
	] as const) assert.deepEqual(missing(a, b), [], `${a} | ${b}`);
});

test('the same said in other words is still a restatement', () => {
	for (const [a, b] of [
		['改完后先跑 lint，再跑 tsc，两项都通过才提交代码', '改完代码先跑 lint，然后再跑 tsc，两项都通过后再提交代码，不要跳过'],
		['[done] 读取 notes/process.md，原内容为地址空间、文件描述符、栈', '[done] 编辑了 notes/process.md，编辑前读到的内容为地址空间、文件描述符、栈，结果未知'],
		['提交信息的标题由用户指定，用英文写，不超过五十个字符', '用户指定提交信息的标题用英文，不超过五十个字符，正文随意'],
		['iOS 客户端每周五发布测试版本给内部同事。', 'iOS 客户端每周五发布测试版本给内部同事，走 TestFlight'],
		['合并代码之前跑一遍完整的回归测试，结果贴到群里', '合并代码前跑一遍完整的回归测试，结果贴到群里，由值班同事确认'],
		['晚上十一点半以后再推送代码到远端仓库', '推送代码到远端仓库放在晚上十一点半以后，由用户自己来做'],
		['A backup of the wiki runs on Fridays before the maintenance window', 'Every backup of the wiki runs on Fridays before the maintenance window, to the second bucket'],
		['[pending] 运行 eslint 检查标签颜色改动', '[pending] 标签颜色改动的 eslint 检查截至周五尚未运行，等环境恢复'],
		['[pending] 标签颜色改动的 eslint 检查尚未运行', '[pending] 标签颜色改动的 eslint 检查要等环境恢复再运行，尚无时间'],
		// The same denial, plan or result, with the words around it moved.
		['支付网关的证书和密钥不要在周末更换', '周末不要更换支付网关的证书和密钥，由值班同事统一处理'],
		['测试没通过就不部署到生产环境，也不发布公告', '测试没通过就不部署到生产环境，也不发布公告，由小林通知客户'],
		['支付数据库已迁移到新机房，旧机器已关机下架', '支付数据库已经迁移到新机房，旧机器已关机下架，下周要退还机柜'],
		['发布前要跑一遍完整的回归测试，结果贴到群里', '发布前跑一遍完整的回归测试，结果贴到群里，由值班同事确认'],
		['这个项目的合同由小林保管，密码另外发给财务', '项目的合同由小林保管，密码另外发给财务，地址不变'],
		['The migration script should not touch the finance tables in production', 'As agreed, the migration script should not touch the finance tables in production, or the audit log'],
	] as const) {
		assert.deepEqual(missing(a, b), []);
		assert.equal(takes(a, b), 'contained', `${a} | ${b}`);
	}
	assert.deepEqual(missing('Server A 由王磊看管', 'Server B 由李娜看管'), ['A', '王', '磊']);
});

test('two texts are one claim only when case, spacing or prose punctuation is all that differs', () => {
	for (const [a, b] of [
		['C++ 项目用 clang 编译', 'C# 项目用 clang 编译'], ['冰箱设为 -5 度', '冰箱设为 5 度'], ['延迟 >200ms 时告警', '延迟 <200ms 时告警'],
		['转化率 +3% 就上线', '转化率 -3% 就上线'], ['延迟 ≥200ms 时告警', '延迟 ≤200ms 时告警'], ['合同总价 $500 一次付清', '合同总价 €500 一次付清'],
		['折扣上限是 50%', '折扣上限是 50'], ['构建读取 .env 文件', '构建读取 env 文件'], ['配置放在 ~/app 目录', '配置放在 /app 目录'], ['提醒发给 @lin', '提醒发给 #lin'],
		['Run the build with --fast', 'Run the build with -fast'], ['路径匹配 *.ts', '路径匹配 .ts'], ['x = y 时跳过', 'x != y 时跳过'], ['a && b 才发布', 'a || b 才发布'],
		['面积写成 w * h', '面积写成 w - h'], ['桌子长 6\'', '桌子长 6"'], ['签到 ✓ 小林', '签到 ✗ 小林'], ['新版本上线了。', '新版本上线了？'], ['区间 (0,1)', '区间 [0,1]'],
	] as const) assert.notEqual(normalized(a), normalized(b), `${a} | ${b}`);
	for (const [a, b] of [
		['日志写到 stdout', '日志写到 stdout。'], ['The deploy runs on Fridays', 'the deploy  runs on Fridays.'], ['Deploy with `make ship`', 'Deploy with make ship'],
		['- 周报周五交', '周报周五交'], ['## 周报周五交', '周报周五交'], ['**周报**：周五交', '周报：周五交'], ['“周报周五交！”', '周报周五交'], ['周报 (周五) 交', '周报 “周五” 交'],
	] as const) assert.equal(normalized(a), normalized(b), `${a} | ${b}`);
	assert.equal(takes('冰箱设为 -5 度', '冰箱设为 5 度'), undefined);
	assert.equal(takes('冰箱设为 -5 度', '冰箱设为 -5 度。'), 'duplicates');
});

test('a whole dream run keeps the records about something else and retires only the restatements', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'pme-restatement-'));
	const s = new MemoryStore(dir);
	try {
		const apart = [...ABOUT_ANOTHER.flatMap(([x, y, frame, more]) => [frame(x), frame(y) + more]), 'C++ 项目用 clang 编译', 'C# 项目用 clang 编译', '冰箱设为 -5 度', '冰箱设为 5 度'];
		const said = record('会议纪要由小陈整理，周五之前发到团队群里'), again = record('会议纪要由小陈整理，周五之前发到团队群里，抄送经理');
		const twice = [record('备用钥匙在前台抽屉'), record('备用钥匙在前台抽屉。')];
		const db = openDatabase(join(dir, 'memory.sqlite'));
		try { for (const m of [...apart.map((c) => record(c)), said, again, ...twice]) db.prepare('INSERT INTO memories VALUES (?,?,?,?)').run(m.id, m.scope, fingerprint(m.content), JSON.stringify(m)); }
		finally { db.close(); }
		const report = await runDream(s, { model: { provider: 'fake', id: 'model' } } as unknown as ExtensionContext, AbortSignal.timeout(5000),
			{ policy: DEFAULT_DREAM_POLICY, manual: true, complete: async () => ({ model: 'fake/model', text: '{"operations":[],"single":[],"patterns":[]}' }) });
		assert.deepEqual([report.hygiene.duplicates, report.hygiene.contained], [1, 1]);
		const after = s.readMemories(), active = new Set(after.filter((m) => !m.supersededBy && m.status !== 'forgotten').map((m) => m.content));
		for (const content of apart) assert.ok(active.has(content), content);
		assert.equal(after.find((m) => m.id === said.id)!.supersededBy, again.id);
	} finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
});
