import { test } from "node:test";
import assert from "node:assert/strict";
import { changeOfMind, learningIntent } from "./learning.ts";

test("不对 / 改为 / 不要 that steer the current step are not learned", () => {
	for (const text of ["先不要提交，等我看完", "不对，第 3 行写反了", "把这个函数改为 async", "这次先不要跑测试",
		"不要动 package-lock.json，就改 src", "改为用 fetch，不要 axios", "当前分支先不要 rebase", "不要重构，只修 bug", "不要这样写"])
		assert.deepEqual(learningIntent(text), { learn: false, reason: "one-off-instruction" }, text);
});

test("the same words next to a scope or a standing context are still a rule", () => {
	for (const text of ["这个仓库不要提交 dist 目录", "这个项目统一用 pnpm，不要用 npm", "不要在代码里写死密钥，这是硬性要求",
		"改为默认用 UTF-8 读文件", "不要用 any，这是项目规范", "今后提交前不要跳过 lint", "每次都不要自动 push"])
		assert.equal(learningIntent(text).learn, true, text);
});

test("以后 means from now on, 以后再 means later", () => {
	assert.equal(learningIntent("以后提交信息都用中文").learn, true);
	assert.equal(learningIntent("这个以后再说").learn, false);
});

test("a project requirement stated through 我们的项目 is a stated requirement", () => {
	for (const text of ["我们的项目要求是所有接口都要有超时", "我的项目目标是先跑通最小闭环", "这个项目的优先级是稳定性"])
		assert.deepEqual(learningIntent(text), { learn: true, reason: "stated-requirement" }, text);
});

// Found replaying a real store: "审查你不是用subagent做独立审查？而且模型也要修改为 …" was learned only
// through 改为, so the guard above lost the standing preference it carried. The reproach is the cue.
test("a reproach that invokes an earlier arrangement is a standing rule, though it is a question", () => {
	for (const text of ["审查你不是用subagent做独立审查？而且模型也要修改为 example-model 的来", "你不是用 subagent 做独立审查？",
		"我不是说过不要用 sed 吗？", "我不是说过了吗，不要用 sed", "不是说好先备份再升级吗？", "你不是应该先跑测试再提交吗？", "你不是一直用 pnpm 吗",
		"你不是用 subagent 做独立审查吗", "说过多少次了，提交信息用中文"])
		assert.deepEqual(learningIntent(text), { learn: true, reason: "explicit-cue" }, text);
	for (const text of ["你不是已经修好了吗？", "你不是说能跑通吗？", "我说过的那个文件在哪？", "你为什么不用 pnpm？", "你不是在跑测试吗？",
		// How something was done, or an earlier step of this task, is not a standing rule.
		"你不是用 npm 装的吗？", "你不是用 sed 改的？", "我不是说过这次先别提交吗"])
		assert.equal(learningIntent(text).learn, false, text);
});

// The English counterparts under the same rules: steering words need a scope, a reproach is a cue,
// and a question about a status or a claim is not.
test("English: instead and an in-sentence don't steer the step unless a scope says otherwise", () => {
	for (const text of ["Use map instead of forEach here", "Use fetch instead, not axios", "Ok, don't add a changelog entry"])
		assert.deepEqual(learningIntent(text), { learn: false, reason: "one-off-instruction" }, text);
	for (const text of ["Use pnpm instead of npm in this repo", "Read files as UTF-8 by default instead", "This project uses pnpm, don't use npm"])
		assert.deepEqual(learningIntent(text), { learn: true, reason: "explicit-cue" }, text);
	for (const text of ["I don't know why the project fails", "The project doesn't build, what's wrong?"])
		assert.equal(learningIntent(text).learn, false, text);
});
test("English: a sentence-initial directive pointing at the step at hand is not a rule", () => {
	for (const text of ["Don't use sed here", "Do not push to main right now", "Don't write it like this"])
		assert.equal(learningIntent(text).learn, false, text);
	for (const text of ["Don't use sed.", "Never auto-push", "Always format dates like this: YYYY-MM-DD", "Never commit dist here in this repo"])
		assert.equal(learningIntent(text).learn, true, text);
});
test("English: a reproach that invokes an earlier arrangement is a rule; a question about a status is not", () => {
	for (const text of ["Aren't you supposed to use a subagent for independent review?", "Didn't I tell you not to use sed?",
		"Didn't we agree to back up before upgrading?", "I've already told you: commit messages in English.",
		"How many times do I have to say it, use pnpm", "How many times have I told you to use pnpm?"])
		assert.deepEqual(learningIntent(text), { learn: true, reason: "explicit-cue" }, text);
	for (const text of ["Didn't you say it works?", "Didn't you already fix this?", "How many times does this loop run?",
		"Aren't you done yet?", "Why don't you use pnpm?", "I told you about the bug yesterday, did you fix it?",
		// Questions about facts that happen to share a reproach's words, and reproaches about an earlier step.
		"How many times did I run this?", "How many times do I need to call init()?", "As I said before, the build is broken.",
		"Don't you usually need to restart after this?", "Didn't I ask you to fix line 3?", "Didn't we agree to back up first?"])
		assert.equal(learningIntent(text).learn, false, text);
});

test("a change of mind said in passing is told from a step at hand, a question and what somebody else says", () => {
	for (const text of ["改用 pnpm", "还是用 npm 吧", "端口还是 7443", "以后不用 yarn 了", "let's go back to npm", "we're on pnpm now", "we are on pnpm now", "Never mind, use npm after all.", "看一下日志。另外改用 pnpm",
		// An errand that goes with the change, before it or after it.
		"改回 npm，然后跑一下测试", "不用 yarn 了，把锁文件清理一下", "改用 pnpm，把锁文件改成新的", "先看日志，然后改用 pnpm", "go back to npm, and rerun the install first", "use npm, not pnpm, from now on",
		"改用 pnpm，看看能不能跑通", "换成 k3s，可能要重启一下服务器", "不用 yarn 了，同事说锁文件也要删掉", "switch to pnpm, and see if the tests pass",
		"改用 pnpm，如果报错就告诉我", "日志还是用中文写吧", "we use pnpm now, and you can delete the yarn lock"])
		assert.equal(changeOfMind(text), "said", text);
	// Told to the agent, or how something is now: a change only where it names something the person laid down (K60).
	for (const text of ["把端口改成 7444", "change the port to 7444", "把端口改成 7444，更新那个文件"]) assert.equal(changeOfMind(text), "order", text);
	for (const text of ["发版改周四了", "部署全都上 k3s 了", "新的包管理器是 pnpm", "备份提前到一点了", "we release on Thursdays now", "our new package manager is pnpm",
		"our backups are on the NAS now", "our release notes live here now", "swapped yarn for pnpm", "现在报错了", "the build is red now"])
		assert.equal(changeOfMind(text), "hint", text);
	for (const text of ["这次先用 npm 装一下", "use npm for now", "要不要改用 pnpm？", "如果改用 pnpm 会怎样", "他说改用 pnpm", "把变量名改成 total", "change this function to async", "go to line 12",
		"npm install 报错了", "看看日志", "发版改周四了吗", "if we release on Thursdays now, tell the team", "这里换成 k3s", "他们换到 k3s 了", "run the new test", "ok, run the new tests", "the port goes here now", "如果改用 pnpm，要改哪些地方", "同事说，以后改用 pnpm", "maybe, switch to pnpm", "if it is faster, switch to pnpm", "日志里说改用 pnpm",
		// Asked about the change itself, not about the errand after it.
		"改用 pnpm，是不是更快", "改用 pnpm，行不行，你定", "switch to pnpm, or should we stay",
		// What limits it, in a clause of its own.
		"这个脚本里，改用 npm", "On this branch, switch to npm", "先改成 7444，调完改回来", "改用 npm，先这样", "在配置文件里，把端口改成 7444", "改用 npm 行吗，先看一下", "今天改用 npm，明天再说", "```\nswitch to pnpm\n```", "> switch to pnpm", `${"x ".repeat(201)}switch to pnpm`])
		assert.equal(changeOfMind(text), undefined, text);
});
