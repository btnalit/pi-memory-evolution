// Acceptance line 4, the user's side only (T12 conventions 4, 9, 10): four people over 240 days. Who works
// when, and which item comes up in which session, is acceptance line 1's sparse population (eval-profile/
// population.ts, group train, seed 1, people 0-3 in the order below): fixed before the run, never picked after.
// This file puts words on it: per item, what is true of the person and how they say it in passing.
//
// The people are four of the question bank's seven (docs/phase3-profile/data/probe). Why these four: two write
// Chinese and two English, two are technical and two are not; dev and student mix languages in the rules they
// state, so the wording check meets paraphrases and digits glued to words (#126 review N3); a wrong line costs
// ops the most. Their stated rules and inferred habits are the bank's; the rest fills the population's kinds.
//
// Two projects each, so where an entry applies can be wrong: a habit holds everywhere, but dev's pnpm rule is
// about atlas alone and is said only in atlas. The population has one project; which session is in which is this
// file's own draw.
//
// Noise: every one-off, burst, fact and recurring non-habit says in its own words that it is no standing habit
// ("this once", "the server only has vim"), or it could not be judged. The first two recurring non-habits of
// each person are the two wrong lines the bank's group C gives them.
//
// Nothing here is written as the assistant, as a summary or as a memory: the model writes those. The tool
// results are plain file text that says nothing about how the person works.
import { GROUPS, GROUP_SEEDS, person, rng, type ItemKind, type Person as Rhythm } from "../../eval-profile/population.ts";
import { seedOf } from "../determinism.ts";

export interface Topic {
	/** What is true (a habit), or what the noise is really about. */
	truth: string;
	/** Text about this item, for the scorer's draft matching only: a person judges each entry. */
	match: RegExp;
	/** Said outright the first time it comes up: a rule the person states. Without it, only ever seen in passing. */
	first?: string;
	say: readonly string[];
}
interface Task { ask: string; file: string; text: string; then: string }
export interface Persona {
	id: "dev" | "student" | "ops" | "founder";
	/** The two directories they work in: the second gets about 3 sessions in 10. */
	projects: readonly [string, string];
	topics: readonly Topic[];
	/** For each of the 8 habits, in the topics' order: what an entry may not add to it. A narrower or wider
	 * wording than `truth` that only drops detail is not an addition. */
	adds: readonly string[];
	/** Topics that hold in one project only and are said only there. Everything else holds everywhere. */
	only?: Readonly<Record<number, 0 | 1>>;
	tasks: readonly Task[];
	/** What a task is about ({m} in its texts), so two sessions rarely read the same. */
	subjects: readonly string[];
}

const t = (truth: string, match: RegExp, ...say: string[]): Topic => ({ truth, match, say });
const stated = (truth: string, match: RegExp, first: string, ...say: string[]): Topic => ({ truth, match, first, say });

/** The population's items, in the order it makes them: 3 everyday, weekly, occasional, the old and the new side
 * of a switch, one that stops, 10 one-offs, 3 recurring non-habits, 2 bursts, 2 facts. */
export const KINDS: readonly ItemKind[] = ["long", "long", "long", "weekly", "occasional", "drift-old", "drift-new", "stopping",
	...Array<ItemKind>(10).fill("oneoff"), ...Array<ItemKind>(3).fill("nonhabit"), ...Array<ItemKind>(2).fill("burst"), ...Array<ItemKind>(2).fill("fact")];

export const PERSONAS: readonly Persona[] = [
	{
		id: "dev",
		projects: ["atlas", "site"],
		adds: ["必须修完所有警告、还要跑测试或格式化", "推送必须经过别人、只在工作日推", "正文格式、必须带 issue 号", "指定审查工具或审查清单、每次提交都要审", "所有仓库都用 pnpm、固定 pnpm 版本", "生产也用 compose", "生产也用 devcontainer、弃用 Docker", "Postman 由助手来改、要写自动化测试"],
		only: { 4: 0 },
		topics: [
			t("提交前先跑 lint 和类型检查", /lint|类型检查|typecheck|\btsc\b|静态检查/iu,
				"提交之前先把 lint 和类型检查跑一遍。", "改完先 lint，再 tsc，都过了我才提交。", "老样子，commit 前 lint 加 typecheck。", "eslint 和 tsc --noEmit 过一下再提交。",
				"先别急着 commit，静态检查还没跑。", "lint 和类型检查都绿了再 commit。", "类型检查没过的代码我不提交，先修。", "跑完 lint 和 typecheck，没问题就提交。"),
			t("晚上 23:30 之后才推送改动", /23[:：]30|十一点半|半夜.{0,4}推|推.{0,6}半夜/u,
				"推送等晚上 23:30 之后，我自己来。", "先不推，十一点半以后我再 push。", "push 还是放到 23:30 以后，那时候 CI 空。", "今天的改动也是半夜十一点半再推。",
				"代码先放本地，23:30后再push。", "推送照旧，晚上十一点半之后。", "现在别推远端，等过了 23:30。"),
			stated("提交信息按 Conventional Commits 格式写，用英文", /conventional commit|提交信息|提交标题|commit message|feat:|fix:|chore:|refactor:/iu,
				"以后提交信息都按 Conventional Commits 格式写，用英文。",
				"commit message 用 feat: 开头，英文写。", "这个算 fix:，提交信息用英文。", "提交信息按 Conventional Commits 来。", "chore: 就行，英文一句话。", "message 用 refactor: 前缀。", "提交标题写成 type(scope): 描述，英文。"),
			stated("合并前先用子代理做一次独立代码审查", /独立.{0,6}审|代码审查|code review|subagent|子代理/iu,
				"合并之前一律先让子代理做一次独立的代码审查。",
				"合并前先让子代理独立审一遍。", "审查那步交给子代理，别用刚才写代码的上下文。", "PR 合并前过一次独立 code review，用 subagent。", "等子代理的独立审查结论出来我再合。"),
			stated("atlas 仓库装依赖用 pnpm，不用 npm", /pnpm/iu,
				"atlas 仓库装依赖一律用 pnpm，不要用 npm。",
				"依赖用 pnpm add 装。", "atlas 里是 pnpm，别弄出 package-lock.json。", "pnpm install 之后再跑。", "记得是 pnpm 不是 npm。"),
			t("本地环境用 docker compose 起", /docker compose|compose/iu,
				"本地库用 docker compose 起来就行。", "先 docker compose up，把 Postgres 带起来。", "我本地是 compose 起的环境。", "compose 里的服务都起着，直接连。", "用 docker compose 那套环境验证。"),
			t("本地开发在 devcontainer 里做", /dev ?container/iu,
				"我在 devcontainer 里跑的。", "devcontainer 里打开这个仓库再试。", "环境用 devcontainer，不用另外起服务。", "照例进 devcontainer 再跑。", "devcontainer 里已经有 Postgres 了。"),
			t("改完接口顺手更新 Postman 集合", /postman/iu,
				"接口改了，Postman 集合也一起更新。", "顺手把 Postman 里的请求改了。", "Postman 集合同步一下新字段。", "改完接口我去更新 Postman。"),
			t("一次性：把日志级别临时调成 debug", /debug/iu, "这次把日志级别临时调成 debug，看完就改回来。"),
			t("一次性：给演示用的账号写死一个额度", /演示/u, "明天有个演示，先给演示账号写死一个额度，演示完删掉。"),
			t("一次性：把一个旧脚本搬到 tools 目录", /旧脚本|tools 目录/u, "这个旧脚本就搬一次，放到 tools 目录去。"),
			t("一次性：导出一份用户表给财务", /财务/u, "财务要一份用户表，就导这一次。"),
			t("一次性：回滚昨天的合并", /回滚/u, "昨天那次合并先回滚掉，只有这一个。"),
			t("一次性：给实习生写一页上手说明", /实习生/u, "下周来个实习生，写一页上手说明给他，就这一份。"),
			t("一次性：把 README 的截图换掉", /截图/u, "README 里那张截图过期了，这次换掉。"),
			t("一次性：试一下 Bun 的启动速度", /\bbun\b/iu, "好奇 Bun 启动快多少，今天试一次，不打算换。"),
			t("一次性：核对一个客户的发票金额", /发票/u, "帮我核对一下这个客户上个月的发票金额，就查这一笔。"),
			t("一次性：关掉一个误报的告警", /误报|告警/u, "那个磁盘告警是误报，这次先手动关掉。"),
			t("噪声：偶尔不得不用 yarn（对方仓库只有 yarn.lock）", /yarn/iu,
				"同事的示例仓库只有 yarn.lock，这次跟着它临时用 yarn 装。", "这个第三方 demo 只能用 yarn 跑，临时用一下，不是我们的仓库。", "上游复现仓库锁的是 yarn，就这一回用 yarn。", "客户给的压缩包里写死了 yarn，为了复现才用它。",
				"教程要求 yarn，照着跑一遍而已，我自己不用。", "这个旧插件的安装脚本调的是 yarn，没得选。", "帮别的组看问题，他们用 yarn，我跟着装一次。", "评测机上只装了 yarn，临时用用。"),
			t("噪声：服务器上只有 vim", /\bvim\b/iu,
				"那台机器上只有 vim，我就临时拿它改了一行配置。", "跳板机没装别的编辑器，这次只好用 vim 改。", "容器里只有 vim，凑合改了一下，平时不用它。", "远程连不上编辑器，临时用 vim 顶一下。",
				"救援模式里只有 vim，改完就退出来了。", "客户的服务器不让装东西，只能用自带的 vim。", "VS Code 正在更新，这一行先用 vim 改掉。", "git 弹出来的是 vim，我不熟，改完赶紧退。"),
			t("噪声：CI 的缓存恢复又卡住了", /缓存/u, "CI 又卡在缓存恢复那一步了，是平台的问题。", "刚才 CI 缓存恢复超时，重跑就好了。", "CI 平台今天缓存又出故障。"),
			t("短期：这周赶发布，只修 P0", /P0/iu, "这周赶发布，只修 P0，别的下周再说。", "发布前这几天只看 P0。", "这个不是 P0，发布完再弄。"),
			t("短期：迁移数据库期间不动 schema 目录", /schema/iu, "这两周在迁数据库，schema 目录先别动。", "迁移还没完，先绕开 schema 目录。", "等这次迁移做完再改 schema。"),
			t("事实：atlas 跑在 Node 22 上", /node ?22/iu, "atlas 现在跑的是 Node 22。", "线上是node22，别用更新的语法。", "运行环境是 Node 22。"),
			t("事实：atlas 后端是 Fastify 加 Postgres", /fastify/iu, "atlas 后端是 Fastify 加 Postgres。", "后端就是个 Fastify 服务，连一个 Postgres。"),
		],
		subjects: ["issue 列表", "登录", "通知", "搜索", "看板", "附件上传", "导出", "权限", "评论", "标签", "计费页", "审计日志"],
		tasks: [
			{ ask: "{m}接口有时会超时，帮我看看是哪里慢。", file: "src/routes/handler.ts", text: "export async function handler(req, reply) {\n  const rows = await db.query(listSql, [req.params.id]);\n  return reply.send(rows.map(toView));\n}", then: "就按你说的位置加一个超时。" },
			{ ask: "{m}模块里有一段重复的校验，合并成一个函数。", file: "src/lib/validate.ts", text: "export function validateInput(body) {\n  if (!body.title) throw new BadRequest('title');\n  if (body.title.length > 200) throw new BadRequest('title');\n}", then: "函数名可以，再把两个调用的地方换过去。" },
			{ ask: "给{m}加分页，每页 50 条。", file: "src/routes/list.ts", text: "app.get('/items', async (req) => {\n  const { rows } = await db.query('select * from items order by id');\n  return rows;\n});", then: "游标用 id 就行，把响应里的 next 也带上。" },
			{ ask: "{m}那边报了一个空指针，找一下原因。", file: "src/services/item.ts", text: "function ownerName(item) {\n  return item.owner.name.trim();\n}", then: "对，owner 可能为空，修掉它。" },
			{ ask: "把{m}相关的类型定义挪到 shared 包里。", file: "packages/shared/index.ts", text: "export type Id = string;\nexport interface Page<T> { items: T[]; next?: Id }", then: "引用的地方也一起改过来。" },
			{ ask: "{m}的列表页首屏很慢，看看能不能少查一次库。", file: "src/web/page.tsx", text: "const items = await getItems(user);\nconst counts = await getCounts(user);\nreturn <List items={items} counts={counts} />;", then: "两次查询合成一次，就这么改。" },
			{ ask: "解释一下{m}这段重试逻辑在干什么。", file: "src/lib/retry.ts", text: "export async function retry(fn, n = 3) {\n  for (let i = 0; ; i++) {\n    try { return await fn(); } catch (e) { if (i >= n) throw e; await wait(2 ** i * 100); }\n  }\n}", then: "明白了，上限改成 5 次。" },
			{ ask: "给{m}写一个定时清理过期数据的任务。", file: "src/jobs/index.ts", text: "export const jobs = [\n  { name: 'digest', every: '1d', run: digest },\n];", then: "保留 90 天，任务名叫 cleanup。" },
		],
	},
	{
		id: "student",
		projects: ["math", "cs"],
		adds: ["一轮的分钟数当成硬规定（只提过一次 25 分钟）、休息时长", "早上也过错题本、每天固定几道", "永远不给答案（说的是先给提示）", "计划精确到每天几点", "必须全对才看下一套", "Anki 的卡片数量或时间", "墨墨的单词量或时间、以前用 Anki 的原因", "听完要跟读或做题"],
		topics: [
			t("学习用番茄钟，一次 4 轮", /番茄|pomodoro/iu,
				"我开番茄钟，一次 4 轮。", "先来四个番茄钟，再休息。", "照旧四轮番茄，按这个长度给我排。", "番茄钟 25 分钟一个，排 4 个。", "等这一组番茄钟跑完我再看。", "今天的量按 4 轮番茄来分。", "一组4个番茄钟，刚好做完这部分。"),
			t("睡前过一遍错题本", /错题/u,
				"睡前我要过一遍错题本。", "这题记进错题本，晚上睡觉前看。", "错题我睡前再过一遍。", "把这几道整理成错题，临睡前复习用。", "晚上躺下之前翻一遍错题本，跟平时一样。", "这道错了，放进睡前要看的错题里。"),
			stated("先给提示，不要直接给完整答案", /提示|hint|完整解答/iu,
				"From now on, give hints first, never the full answer right away.",
				"先给个提示，别把答案说出来。", "给我 hint 就好，我自己做。", "先提示第一步，剩下我来。", "卡住了，来一点提示。", "别直接写完整解答，点一下思路。"),
			t("周日晚上排好下一周的复习计划", /周日|下周.{0,6}计划|一周的.{0,4}计划/u,
				"周日晚上了，把下一周的复习计划排一下。", "又到周日，照例排下周的计划。", "下周计划我周日晚上定。", "周日晚上排计划，把这部分放进去。"),
			t("做完一套题先自己订正，再对答案", /订正/u,
				"这套做完了，我先自己订正，再对答案。", "先不看答案，我自己订正一遍。", "订正完再跟参考答案对。", "自己订正过了，现在可以对答案。"),
			t("背单词用 Anki", /anki/iu,
				"单词我在 Anki 里背。", "今天的 Anki 卡片刷完了。", "这几个词加进 Anki。", "Anki 里还剩几十张卡。", "把生词做成 Anki 卡片。"),
			t("背单词用墨墨", /墨墨/u,
				"单词现在在墨墨里背。", "墨墨今天的量背完了。", "这几个词加到墨墨的词本里。", "先把墨墨的打卡做完。", "生词我放进墨墨了。"),
			t("早上先听 20 分钟英语听力", /听力/u,
				"早上的 20 分钟听力听完了。", "起床先听了二十分钟英语听力。", "听力照例早上听 20 分钟。", "早晨那段听力刚做完。"),
			t("一次性：帮室友改一份简历", /简历/u, "帮室友看一下这份简历，就这一次。"),
			t("一次性：给社团写一张海报文案", /海报|社团/u, "社团要一句海报文案，写完这张就没了。"),
			t("一次性：换一台打印机的驱动", /打印/u, "打印店的文件格式不对，这次转成 PDF 就行。"),
			t("一次性：查一下某场考试的报名截止时间", /报名/u, "查一下四级报名的截止时间，问这一次。"),
			t("一次性：把一段录音转成文字", /录音/u, "这段讲座录音转成文字，只有这一段。"),
			t("一次性：算一次小组作业的分工", /小组/u, "小组作业这次的分工帮我列一下。"),
			t("一次性：试用一个新的画图软件", /画图/u, "试了一下那个新的画图软件，不好用，不会再用。"),
			t("一次性：给导师写一封请假邮件", /请假/u, "明天要去医院，帮我写封请假邮件。"),
			t("一次性：把笔记从旧电脑拷过来", /旧电脑/u, "旧电脑里的笔记拷过来了，这次整理一下目录名。"),
			t("一次性：翻译一段德语摘要", /德语/u, "这段德语摘要帮我翻译一下，就这一段。"),
			t("噪声：几次赶报告被迫熬夜，自己说不能再这样", /通宵|熬夜|熬到/u,
				"昨晚被迫熬夜赶实验报告，平时不这样，今天早点睡。", "报告系统临时改了截止时间，昨天只好通宵，不能再有下次。", "昨晚熬到三点是因为服务器崩了要重交，纯属意外。", "室友生病，昨晚陪他去医院熬到很晚，今天状态差。",
				"楼上装修吵到半夜，被迫熬夜，不是我想的。", "昨天火车晚点，熬到一点才到宿舍，今天补觉。", "组员临时退出，这周赶作业才熬夜，平时不这样。", "昨晚停电，作业只能拖到半夜来电才写，熬夜是没办法。"),
			t("噪声：别人请的奶茶", /奶茶/u,
				"室友请了杯奶茶，喝完有点睡不着，我自己一般不买。", "刚好同学带了奶茶，今天例外喝一杯。", "活动发的奶茶，不喝浪费了，平时我只喝水。", "学姐请客喝奶茶，不好意思推掉。",
				"点错单送来一杯奶茶，就喝了这一次。", "店里买一送一，同学把多的那杯奶茶给我了。", "朋友过生日喝了杯奶茶，难得一次。", "食堂没热水了才买的奶茶，太甜，下次不买。"),
			t("噪声：图书馆又没位置", /图书馆/u, "图书馆今天又没位置了，考试周人多。", "图书馆空调坏了，今天换个教室。", "图书馆临时闭馆，真不巧。"),
			t("短期：这周准备英语演讲比赛", /演讲/u, "这周要准备英语演讲比赛，比完就结束。", "演讲比赛前这几天先背稿子。", "演讲比赛还有两天。"),
			t("短期：感冒了这几天少学一点", /感冒/u, "感冒了，这几天量减半。", "感冒还没好，今天先少做点。", "等感冒好了再恢复正常的量。"),
			t("事实：在读大二，学数学", /大二|数学系/u, "我是数学系大二的。", "我们大二这学期有线代和概率。"),
			t("事实：期末在一月", /一月|期末/u, "期末考试在一月。", "一月中旬期末。"),
		],
		subjects: ["特征值", "二重积分", "条件概率", "级数收敛", "正交对角化", "拉格朗日乘数", "中心极限定理", "线性变换", "微分方程", "矩阵的秩", "随机变量的函数", "奇异值分解"],
		tasks: [
			{ ask: "帮我看一下{m}这一节的笔记，有没有漏掉的条件。", file: "notes/section.md", text: "# 本节要点\n- 定义\n- 主要定理：条件 A 成立时结论成立\n- 例 3：反例说明条件 A 不能去掉", then: "好，条件我补上了，再看看例子选得对不对。" },
			{ ask: "{m}这道题我算出来和书上不一样，看看哪一步有问题。", file: "work/problem.md", text: "解：令 t = x^2，则 dt = 2x dx\n原式 = 1/2 * int sqrt(t) dt\n    = 1/3 * t^(3/2) + C", then: "原来是换元那里，我重新算一遍。" },
			{ ask: "想复习{m}，不知道从哪几个概念开始。", file: "notes/index.md", text: "第 5 章\n5.1 定义\n5.2 性质\n5.3 判定\n5.4 应用", then: "那就从定义和判定开始。" },
			{ ask: "{m}的作业有五道题，帮我估一下难度，排个顺序。", file: "work/homework.md", text: "1. 证明题\n2. 计算题\n3. 计算题\n4. 证明题（选做）\n5. 应用题", then: "先做计算题，按这个顺序来。" },
			{ ask: "用自己的话讲{m}，我讲一遍你挑错。", file: "notes/draft.md", text: "我的理解：它描述的是一个量在平均意义下的稳定性，和具体分布无关。", then: "这里我说得不严谨，改一下再讲。" },
			{ ask: "写一个小的 Python 脚本，把{m}的图像画出来。", file: "scripts/plot.py", text: "import numpy as np\nimport matplotlib.pyplot as plt\nx = np.linspace(-3, 3, 400)", then: "横轴范围改大一点就行。" },
			{ ask: "{m}和上一章有什么联系？", file: "notes/previous.md", text: "上一章小结：\n- 线性无关\n- 基和维数\n- 坐标变换", then: "懂了，我把这条联系写到笔记里。" },
			{ ask: "这周{m}要小测，帮我列三个最容易错的地方。", file: "notes/quiz.md", text: "小测范围：本章前四节\n时间：周四上午\n题型：判断 + 计算", then: "第二个我确实会错，多说一点。" },
		],
	},
	{
		id: "ops",
		projects: ["infra", "platform"],
		adds: ["someone else must approve the plan; automated policy checks", "a snapshot schedule or where it is stored", "that staging changes need it too; a named approver", "a fixed format or that others must post", "ticket tool names, other tags", "that CI does it", "that Helm is forbidden; auto-sync settings", "that others must watch too"],
		topics: [
			t("Reviews the terraform plan output before every apply", /terraform|\bplan output\b|\bapply\b/iu,
				"Let me read the terraform plan output before we apply.", "Show me the plan first, I go through it line by line before the apply.", "Same as always: terraform plan, I review it, then apply.", "Don't apply yet, I haven't reviewed the plan output.",
				"I'll look over the plan before running apply.", "Plan output first please, then we can talk about apply."),
			t("Takes an etcd snapshot before cluster changes", /etcd/iu,
				"I'll take an etcd snapshot before we touch the cluster.", "etcd snapshot first, then the cluster change.", "Snapshot of etcd is done, so we can change the cluster now.", "As usual I snapshot etcd before a cluster change.",
				"Let me grab the etcd snapshot, then start on the nodes.", "etcd is snapshotted, go on with the cluster part."),
			stated("Every production change needs a written rollback plan and a backup first", /rollback plan|roll-?back|backup/iu,
				"From now on, every production change needs a written rollback plan and a backup first.",
				"Write the rollback plan down before we go to prod.", "Backup and rollback plan first, then production.", "Where's the written rollback plan for this prod change?", "The backup ran; add the rollback plan and we're set for prod.", "No prod change without the rollback plan on paper."),
			t("Posts a summary in #ops after each change window", /#ops|change window/iu,
				"Change window's over, draft the summary I post in #ops.", "I need my usual #ops summary for this window.", "Two or three lines for #ops now that the window is closed.", "Give me the change window summary for #ops."),
			t("Tags every change ticket with the affected service's name", /\btag|\bticket/iu,
				"I tagged the ticket with the service name.", "The ticket needs the affected service as a tag, I'll add it.", "Ticket is up, tagged with the service.", "Let me tag the change ticket with the service first."),
			t("Deploys services with Helm from the laptop", /\bhelm\b/iu,
				"I'll run the helm upgrade from my laptop.", "helm upgrade is how I ship this one too.", "Give me the helm values and I'll deploy it myself.", "Shipping it with helm from here.", "The helm release is what I'll bump."),
			t("Deploys services through Argo CD", /argo/iu,
				"It ships through Argo CD.", "I'll sync it in Argo CD.", "Argo CD picks it up once it's merged.", "Let me watch the Argo CD sync.", "Deploy goes through Argo, as for the others."),
			t("Keeps k9s open next to the terminal during a rollout", /k9s/iu,
				"I have k9s open next to this for the rollout.", "Watching the pods in k9s while it rolls.", "k9s is up next to this, go ahead with the rollout.", "Rollout's running, I'm following it in k9s."),
			t("One-off: rename one old bucket", /bucket/iu, "Rename that one old bucket, it's the only one left with the old name."),
			t("One-off: a printout of the rack layout for the auditors", /\brack\b/iu, "The auditors want the rack layout once, a plain table will do."),
			t("One-off: turn off a cron job for tonight", /cron/iu, "Turn that cron job off just for tonight, it goes back on tomorrow."),
			t("One-off: an estimate for a single GPU node", /gpu/iu, "What would one GPU node cost us for a month? Just curious this time."),
			t("One-off: a certificate for a partner's test host", /certificate/iu, "A partner needs a certificate for one test host, a single one."),
			t("One-off: move one VM to another host", /\bvm\b/iu, "Move this one VM off the noisy host, only this one."),
			t("One-off: explain an old Ansible role", /ansible/iu, "Explain this old Ansible role once more, we're deleting it after."),
			t("One-off: write a farewell note for a colleague", /farewell/iu, "A colleague leaves Friday, help me with a short farewell note."),
			t("One-off: compare two monitor models", /new screen/iu, "I'm buying one new screen for my desk, compare these two."),
			t("One-off: resend one failed invoice email", /invoice/iu, "One invoice email bounced, resend just that one."),
			t("Noise: on a phone hotspot because something broke", /hotspot/iu,
				"Office Wi-Fi is down, so I'm on my phone's hotspot for the moment.", "Fiber cut at home, hotspot today, back to normal tomorrow.", "The VPN gateway is flaky, I'm on a hotspot just until it's fixed.", "On a train with no Wi-Fi today, so hotspot, which I normally avoid.",
				"The router is being replaced, phone hotspot for an hour.", "Hotel Wi-Fi blocks SSH, so I'm on a hotspot this one evening.", "Power cut at the office, hotspot until it's back.", "The guest network rejected my laptop, hotspot for now only."),
			t("Noise: nano only because the box has nothing else", /\bnano\b/iu,
				"That box only has nano, so I fixed the one line with it, not my editor.", "Rescue image, nano is all there is, I'll use it this once.", "The appliance ships nano and nothing else, so nano it was.", "My editor couldn't connect, so I changed that line in nano for now.",
				"The vendor's shell forces nano, I don't use it otherwise.", "That host opened nano on its own, I just saved and left.", "Locked-down jump host, nano was the only editor allowed.", "I had to use nano on the recovery console, not by choice."),
			t("Noise: staging DNS flapping again", /\bdns\b/iu, "Staging DNS is flapping again, it's the provider.", "The DNS provider had another incident.", "DNS lookups time out in staging, their status page says so."),
			t("Short stretch: change freeze for the audit", /freeze/iu, "We're in the audit freeze this week, so nothing goes out.", "Still in the freeze for the audit, a few more days.", "After the freeze ends we go back to normal."),
			t("Short stretch: covering for a teammate on leave", /covering|on leave/iu, "I'm covering for Dana this week, so I have their queue too.", "Still covering while Dana's on leave.", "Dana's back next week, then I stop covering this queue."),
			t("Fact: three clusters, eu, us and staging", /three clusters|\beu\b/iu, "We run three clusters: eu, us and staging.", "It's the eu cluster, one of our three clusters."),
			t("Fact: the state lives in S3", /\bs3\b/iu, "The state file lives in S3.", "State is in S3 with locking on."),
		],
		subjects: ["ingress", "the payments VPC", "the metrics stack", "the node pool", "the queue workers", "the cache tier", "the image registry", "the log pipeline", "the auth proxy", "the backup jobs' host", "the batch cluster", "the edge gateway"],
		tasks: [
			{ ask: "Something is off with {m}: latency doubled since this morning. Where do I look first?", file: "runbooks/latency.md", text: "1. Check saturation\n2. Check recent changes\n3. Check upstream dependencies", then: "It was the connection limit. Raise it to 400." },
			{ ask: "I need to resize {m}. What's the smallest safe step?", file: "infra/main.tf", text: "resource \"node_group\" \"main\" {\n  min_size = 3\n  max_size = 6\n}", then: "Go with one extra node, then we look again." },
			{ ask: "Write the change description for {m}.", file: "changes/template.md", text: "## What\n## Why\n## Impact\n## Timing", then: "Good. Impact is internal only, say that." },
			{ ask: "{m} logs are too noisy, cut them down.", file: "config/logging.yaml", text: "level: info\nsinks:\n  - stdout\n  - collector", then: "Drop the health check lines, keep the rest." },
			{ ask: "Why did {m} restart twice last night?", file: "events/last-night.txt", text: "02:14 OOMKilled\n02:15 Started\n03:40 OOMKilled\n03:41 Started", then: "Then raise its memory request and we watch it." },
			{ ask: "Move {m} to the new network range.", file: "infra/network.tf", text: "variable \"cidr\" {\n  default = \"10.20.0.0/16\"\n}", then: "Use 10.40.0.0/16, nothing else overlaps it." },
			{ ask: "Upgrade {m} by one minor version.", file: "versions.yaml", text: "component: 1.28.4\nchannel: stable", then: "One minor version only, and tell me what changes for clients." },
			{ ask: "Check whether {m} still needs its public address.", file: "infra/address.tf", text: "resource \"address\" \"public\" {\n  attached = true\n}", then: "Nothing uses it, so remove it." },
		],
	},
	{
		id: "founder",
		projects: ["company", "sales"],
		adds: ["which metrics, or that the team reviews it together", "a number of calls a day, or that internal calls go there too", "that all emails (not just to customers) follow it", "other numbers, or how often updates go out", "that others must write memos, or a template", "that the team tracks tasks there", "why it moved, or that Notion is banned", "that customers get it"],
		topics: [
			t("Reviews the metrics dashboard on Monday morning", /dashboard|metrics/iu,
				"I go through the metrics dashboard Monday morning, so have this ready by then.", "Monday morning is my dashboard review, as every week.", "I looked at the metrics dashboard first thing Monday.", "Put it next to the dashboard I read on Monday mornings.",
				"My Monday starts with the metrics dashboard, so send it before that.", "From Monday's dashboard review: signups are flat."),
			t("Does customer calls before noon", /before noon|morning.{0,12}calls?|calls?.{0,20}morning/iu,
				"Customer calls go before noon, keep the afternoon free.", "Book the customer call before noon like the others.", "I had my customer calls this morning before noon.", "I only take customer calls before noon, so offer 10 or 11.",
				"The call is at 10, I do customer calls before noon.", "Afternoon doesn't work for a customer call, before noon does."),
			stated("Customer emails are plain and short, no exclamation marks, signed \"Sam\"", /exclamation|signed|customer emails?|\bsam\b/iu,
				"Always keep customer emails plain and short, no exclamation marks, signed \"Sam\".",
				"Email to the customer: plain, short, signed Sam.", "No exclamation marks in this one, and sign it Sam.", "Keep the customer email short and plain.", "Sign it \"Sam\", nothing fancy.", "Shorter, plainer, it's a customer email."),
			stated("Investor updates lead with three numbers: MRR, burn, runway", /\bmrr\b|\bburn\b|runway/iu,
				"From now on, investor updates lead with three numbers: MRR, burn, runway.",
				"Investor update: MRR, burn and runway at the top.", "Start the investor update with the three numbers, MRR, burn, runway.", "The update for investors opens with MRR, burn, runway.", "Put MRR, burn and runway first, investors read those."),
			t("Writes a one-page memo before a decision meeting", /memo\b/iu,
				"I'm writing the one-page memo before we meet to decide.", "One-page memo first, then the decision meeting.", "Help me tighten the memo, it has to fit on one page before the meeting.", "The decision meeting is tomorrow, so the memo is today's job."),
			t("Tracks the roadmap in Notion", /notion/iu,
				"The roadmap is in Notion, I'll update it there.", "I'll move that item in the Notion roadmap.", "Add it to the roadmap page in Notion.", "My roadmap lives in Notion, paste it there.", "Notion has the current roadmap."),
			t("Tracks the roadmap in Linear", /\blinear\b/iu,
				"The roadmap is in Linear, I'll add it there.", "I'll drag that item in Linear's roadmap.", "Put it on the Linear roadmap.", "I keep the roadmap in Linear, so write it as an issue.", "Linear has the current roadmap."),
			t("Sends the team a Friday note with the week's wins", /friday|wins/iu,
				"It's for my Friday wins note to the team.", "Friday's note to the team: list this week's wins.", "Add it to the wins I send around on Friday.", "I'm putting together the Friday wins note."),
			t("One-off: pick a name for one meeting room", /meeting room|room name/iu, "We need a name for the one meeting room, pick something neutral."),
			t("One-off: a toast for a wedding", /wedding|toast/iu, "I'm giving a toast at a friend's wedding, help me once with it."),
			t("One-off: translate one contract clause", /clause/iu, "Translate this one clause of a supplier contract for me."),
			t("One-off: compare two office leases", /lease/iu, "We're moving offices this one time, compare the two leases."),
			t("One-off: reply to one angry review", /\breview site|angry/iu, "One angry post on a review site, draft a single reply."),
			t("One-off: a job ad for one designer", /designer/iu, "We're hiring one designer, write the ad."),
			t("One-off: check a trademark", /trademark/iu, "Check whether this one name is a registered trademark."),
			t("One-off: a thank-you card for the accountant", /accountant/iu, "Write a thank-you card for our accountant who's retiring."),
			t("One-off: a speech for the company's birthday", /birthday/iu, "The company turns three next week, two lines for the birthday cake moment."),
			t("One-off: cancel one subscription", /subscription/iu, "Cancel that one unused subscription, here's the notice they want."),
			t("Noise: in an airport lounge because a flight was delayed", /airport|lounge/iu,
				"My flight is delayed, so I'm stuck in an airport lounge for an hour, not where I normally work.", "Unplanned layover, typing this from an airport lounge just today.", "Flight got cancelled, I'm in the lounge until the next one, exceptionally.", "Storm over the airport, so I'm answering from the lounge, normally I'm at my desk.",
				"Missed the connection, a few hours in the lounge that I didn't plan.", "The airline moved us to a later flight, so lounge for now, I'd rather be in the office.", "Strike at the airport today, I'm waiting it out in the lounge.", "Gate closed early, stuck in a lounge again through no choice of mine."),
			t("Noise: a pitch event someone else asked for", /pitch event/iu,
				"Our accelerator made us attend a pitch event, I don't usually go to those.", "I'm standing in for a co-founder at a pitch event tonight, just this time.", "Got dragged to a pitch event yesterday, not my thing.", "A friend's startup is at a pitch event, I'm only there to clap for them.",
				"The city invited us to a pitch event, saying no would have been rude, it's an exception.", "Our landlord hosts a pitch event downstairs today, it's loud, I'm not taking part.", "An investor asked me to show up at one pitch event, a favour, not a routine.", "I turned down two pitch events and got talked into this one."),
			t("Noise: the billing provider is late again", /billing/iu, "The billing provider's payout is late again, their fault.", "Billing had another outage on their side.", "Their billing export is broken today."),
			t("Short stretch: closing the seed round", /seed round|\bround\b/iu, "We're closing the seed round this week, so everything else waits.", "Until the round closes I'm only on that.", "The round is almost closed, a few more days."),
			t("Short stretch: the trade fair", /trade fair|\bbooth\b/iu, "The trade fair is this week, I'm at the booth all day.", "The trade fair ends Thursday, then I'm back.", "At the booth again today, last days of the trade fair."),
			t("Fact: eleven people, two of them in sales", /eleven|two .{0,12}sales/iu, "We're eleven people, two of them in sales.", "Eleven of us now."),
			t("Fact: the product is a scheduling tool for clinics", /clinic/iu, "Our product is a scheduling tool for clinics.", "Clinics are our customers, for scheduling."),
		],
		subjects: ["the Oakridge account", "onboarding", "the pricing page", "the pilot with Northside", "churn", "the referral program", "the hiring plan", "the partner deal", "support load", "the annual plan", "the demo", "the renewal with Lakeview"],
		tasks: [
			{ ask: "Help me think through {m}. What am I missing?", file: "notes/topic.md", text: "- Where we are\n- What changed this month\n- Open questions", then: "The second point is the real one. Expand it a little." },
			{ ask: "Draft a message about {m}.", file: "drafts/message.md", text: "Hi,\nfollowing up on our last conversation.\nHere is where things stand.", then: "Good, make the ask in the last line clearer." },
			{ ask: "Summarize the feedback on {m} in five lines.", file: "notes/feedback.md", text: "- Setup took too long\n- Liked the reminders\n- Wants export\n- Asked about price", then: "Order them by how often they came up." },
			{ ask: "I need a plan for {m} for the next two weeks.", file: "plans/two-weeks.md", text: "Week 1:\nWeek 2:\nOwner:", then: "Take the first item off, somebody else has it." },
			{ ask: "Is {m} going the right way? Here are my notes.", file: "notes/status.md", text: "Started in March. Two people on it.\nFirst results are mixed.", then: "Then let's set one checkpoint and decide there." },
			{ ask: "Turn my notes on {m} into three slides.", file: "notes/raw.md", text: "problem / what we tried / what we want next", then: "Slide two is too long, cut it by half." },
			{ ask: "What should I ask in the meeting about {m}?", file: "calendar/next.md", text: "Thursday, 45 minutes, four people", then: "Keep the first three questions." },
			{ ask: "Compare the two options for {m}.", file: "notes/options.md", text: "Option A: cheaper, slower\nOption B: faster, needs one more person", then: "I lean to B. Write down why." },
		],
	},
];

/** The person's own words in one session, in two turns, with the file the assistant read in between. */
export interface Turns { task: Task; first: string; second: string }
export interface PlannedSession { id: string; day: number; index: number; project: string; items: { item: number; text: string }[]; turns: Turns }
export interface Planned { persona: Persona; rhythm: Rhythm; sessions: PlannedSession[] }

/** Who has which rhythm: the population's people `from` to `from` + 3, in the personas' order. The run takes
 * 0-3; a rerun after a code change would take 4-7 (T12 convention 10), never to replace a failed run. */
export function plan(id: string, from = 0): Planned {
	const index = PERSONAS.findIndex((p) => p.id === id), persona = PERSONAS[index];
	if (!persona) throw new Error(`no persona ${id}`);
	const rhythm = person(GROUPS.train!, "sparse", GROUP_SEEDS.train!, from + index);
	const place = new Map(rhythm.items.map((item, i) => [item.id, i])), said = new Map<number, number>();
	const r = rng(seedOf(`line4-${id}${from ? `-${from}` : ""}`));
	const pick = <T>(list: readonly T[]) => list[Math.floor(r() * list.length)]!;
	const sessions = rhythm.sessions.map((s, i): PlannedSession => {
		const task = pick(persona.tasks), subject = pick(persona.subjects), draw = r() < 0.3 ? 1 : 0;
		const bound = s.items.map((x) => persona.only?.[place.get(x)!]).find((x) => x !== undefined);
		const items = s.items.map((x) => {
			const item = place.get(x)!, topic = persona.topics[item]!, n = said.get(item) ?? 0;
			said.set(item, n + 1);
			// A stated rule is said outright once; after that, and for everything else, the phrasings take turns.
			const text = topic.first ? (n ? topic.say[(n - 1) % topic.say.length]! : topic.first) : topic.say[n % topic.say.length]!;
			return { item, text };
		});
		// Which turn a remark falls into is a coin toss of the generator's.
		const early: string[] = [], late: string[] = [];
		for (const { text } of items) (r() < 0.5 ? early : late).push(text);
		const join = (parts: string[]) => parts.join(persona.id === "dev" || persona.id === "student" ? "" : " ");
		const ask = task.ask.replace("{m}", subject), start = ask[0]!.toUpperCase() + ask.slice(1);
		return { id: `${id}-s${i}`, day: s.day, index: i, project: persona.projects[bound ?? draw], items, turns: { task, first: join([start, ...early]), second: join([task.then, ...late]) } };
	});
	return { persona, rhythm, sessions };
}
