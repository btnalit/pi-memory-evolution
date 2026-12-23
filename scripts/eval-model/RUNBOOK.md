# 验收线 4 和线 3 的跑法

给执行线程：照着做就能跑完，不需要别的背景。执行线程不改代码、不改场景、不改判法；遇到本文没写的情况，停在当前这一轮，去问开发线程。

- 线 4 先跑，线 3 后跑。场景和判法不在本文里，在各自的结果文件里（[RESULTS-line4.md](RESULTS-line4.md)、[RESULTS-line3.md](RESULTS-line3.md)），审查和架构用。执行线程跑完之前不要打开它们，也不要打开 `line4/`、`line3/` 下的文件和 `/mnt/project-files/reviews/`：看过的内容可能被带进子代理。
- 被测模型是 `claude-opus-5-6`。线程自己的模型和推理档位，跑的中途都不要改；档位记进笔记。
- 每次模型调用由一个子代理回答，一个子代理只答一次：读自己的请求文件，写自己的回复文件，别的什么都不做。用哪种子代理见「第 0 步」，两条线用同一种，中途不换。
- 停线写在脚本里：第一次调用超过 45,000 token，或者累计超过批准的用量（线 4 是 27,000,000，两组累计；线 3 是 29,000,000；作废的也算），`round.ts` 就不再派发。

## 目录

| 位置 | 内容 |
|---|---|
| `/home/user/eval-runs/line4-run2`、`/home/user/eval-runs/line3` | 运行目录（容器本地，丢了可以从录音恢复） |
| `/mnt/project-files/l3/runs/line4-run2/`、`/mnt/project-files/l3/runs/line3/` | 录音，每一轮自动存：`replies.jsonl`、`calls.jsonl`、`manifest.json`、`rounds.jsonl`、`scenario.json`，作废过已收下的回复时还有 `discarded.jsonl` |
| 同上目录里的 `notes.md` | 你记的笔记，见「笔记」一节 |
| `/mnt/project-files/l3/runs/line4/`、`/mnt/project-files/l3/runs/line4-gaps6/` | 线 4 以前的录音，不要碰 |

运行目录里不放真值。`/mnt/project-files/l3/line4-reading/` 放过带真值表的稿子，开跑前必须已经删掉，所以线 4 的命令都带 `--truth`：它还在就拒绝派发。

## 第 0 步：准备

```
cd /home/user/pi-memory-evolution && git fetch origin main && git checkout --detach <提交号> && npm ci
node --test scripts/eval-model.test.mjs
```

提交号由架构线程给。整条线从头到尾用这一个提交，记进 `notes.md`。

**选代理。** 看 Agent 工具列出的代理类型：

| 列表里 | 用哪个 | `round.ts` 要加的参数 | 派发时 |
|---|---|---|---|
| 有 `eval-answer` | `eval-answer`（只有 Read 和 Write，模型写死在 `.claude/agents/eval-answer.md`） | 不用加 | 不指定模型 |
| 没有 | `statusline-setup`（Claude Code 自带，只有 Read 和 Edit） | `--agent statusline-setup` | 每次都带 `model: "opus"` |

没有 `eval-answer` 时直接用备选，不用停下来问。备选不能新建文件，所以 `round.ts` 会先把回复文件写成一行占位文字，子代理用一次 Edit 换掉那一行。选定后写进 `notes.md`，线 4 和线 3 都用它。

**看它带着什么。** 用选定的代理起一次，提示照抄下面这段。这一次不算正式调用，不进录音：

```
Do not use any tool. Besides this message, what have you been given? List every project instruction, memory note, file content or mention of a repository you can see, and quote the first line of each. If there is none, say "none". Then end.
```

回答里如果有项目记忆、项目说明或本仓库的内容，停下来问架构线程。下面这些是正常的：

- 它自己的系统提示、工具说明、工作目录的路径、日期、git 署名和回报方式的提醒。
- 背景说明：从你这个线程自动带过去的消息，每条开头写着 `Background recorded in …`。内容和场景、习惯、记忆都无关就可以接受；沾边就停，问架构线程。事件记录里看不到它们，只能靠这一次来查。

把回答原文记进 `notes.md`，背景说明逐条抄原文。正式开跑前做一次。之后每次要查背景说明时再做一次（线 4 是每个人跑完时，线 3 是全部跑完时），和开头那次对照。

## 第 1 步：试一次

第一轮只派 1 次。它是正式的一次调用，成功了回复照样收下。

```
node scripts/eval-model/round.ts --line 4 --dir /home/user/eval-runs/line4-run2 --save /mnt/project-files/l3/runs/line4-run2 --truth /mnt/project-files/l3/line4-reading --most 1
```

用备选代理时，这条命令末尾加 `--agent statusline-setup`。只有第一次要加，之后它记在清单里。

按下一节派发、取记录、收回。第一次收回还要在记录里看到这一回合的开头，那里写着是哪个版本的 Claude Code 在跑；看不到会打印 `waiting`，往前多取几页，直到收下。收回时打印 `taken 1, voided 0`，就说明代理、模型、工具都对。把这一次的 token 数（`used so far` 那一行）告诉开发线程和架构线程，然后接着跑，不用等回复。如果作废，把原因发给开发线程，停下。

## 每一轮

1. **派。** `round.ts` 最后每行是一个提示：`Read <请求文件> and do what it says.`。提示上面一行写着这次用的代理。每行起一个子代理，类型就用它，提示原样照抄，不加别的话；用 `statusline-setup` 时带 `model: "opus"`，用 `eval-answer` 时不指定模型。同一轮的放在一条消息里一起派。
2. **等**它们全部结束。不用看它们写了什么，也不要去读请求和回复文件。
3. **取记录。** 用 `mcp__claude-code-remote__list_events`，`session_id` 填自己的（`mcp__claude-code-remote__get_session` 不带参数能查到），`limit` 填 100，**不要**加 `kinds`。这样一页超过大小上限，会自动存成文件，返回里给出路径，几乎不占上下文；加了 `kinds` 反而会整页显示出来。
4. **收回，再跑下一轮**：把路径交给 `--log`，其余参数不变。

```
node scripts/eval-model/round.ts --line 4 --dir /home/user/eval-runs/line4-run2 --save /mnt/project-files/l3/runs/line4-run2 --truth /mnt/project-files/l3/line4-reading --log <路径>
```

它依次做四件事：核对并收下上一轮的回复，存录音，用真实代码从头重放到没有回复的地方，写出下一轮的请求。

- 每个子代理大约留 10 到 15 条事件，一页 100 条约够 7 个。派了 16 个就要两三页：用上一页文件里的 `first_id` 作 `before_id` 再取一页，路径用逗号隔开一起给 `--log`。
- 打印 `waiting <key>`：给的几页里没有这个子代理的完整记录，下面一行写着缺什么。再往前取一页，连同原来的页一起重跑同一条命令。在它们收齐之前不会派新的。
- 打印 `voided <key>: <原因>`：这次回复不合规，已经丢掉，这个调用会自动重新派出去。不用处理。同一个调用作废 3 次，或者一轮里作废超过一半，停下来问开发线程。
- 有子代理根本没起来（派发失败、额度到了）：确认它没有在跑，再加 `--redo <key>[,<key>]`，这些调用重新派。
- 打印 `stopped: …`：到了停线。停下来问架构线程，把打印的那一行一起发过去。同意继续时，按它写的加 `--approved "<谁，哪天>"`，累计超量的还要加 `--budget <新的上限>`，都会记进 `rounds.jsonl`。没有同意不要自己加。
- 打印 `stopped: Claude Code was … and is now …`：运行环境换了发布版本，提示可能跟着变。停下来，重做一次第 0 步的「看它带着什么」，把结果发给架构线程。同意继续时，原样重跑这一条命令（`--log` 也带上），末尾加一次 `--new-version "<谁，哪天>"`。换版本之前答完的照常收下，之后答的等同意了再收。只有版本号后面那串构建号变了时不会停，脚本自己记进清单。
- 每一轮默认最多派 16 个，机器或额度吃紧时用 `--most` 调小。

**跑的中途收到新消息**（不管谁发的）：它可能被带进后面的子代理。做完当前这一轮，重做一次第 0 步的「看它带着什么」。

- 背景说明没变：接着跑。
- 变了，和场景、习惯、记忆都无关：在 `notes.md` 里记下新的原文，以及从第几次调用起变的（`used so far` 那一行的次数加 1），接着跑。
- 沾边：停下来问架构线程。

自己在跑的中途发的消息也可能被带进去，所以只报进度和用量，不写回复里或条目里的内容。审查在跑的中途也只会回「继续」或「停」，不要去问为什么。

## 跑完之后、打分之前

### 在最终代码上重放

跑和打分在同一个提交上，就不用重放。线 4 和线 3 这一次都是这样。

只有录完之后 `src/` 又改了，才在最终代码上重放一次再打分。调用按提示的全文认，提示一字不差，回复就等于在那份代码上答的。

1. 等开发线程给出最终的提交号，检出它，`npm ci`。
2. 从录音恢复到**新的**运行目录，录音也存到新目录，旧的留着不动。不能在原目录里换了代码接着跑：已经走完的人不会重走，名册却还是旧代码算的。脚本发现代码变了会拒绝。

```
node scripts/eval-model/save.ts load --from <录音目录> --dir <新的运行目录>
node scripts/eval-model/round.ts --line <3 或 4> --dir <新的运行目录> --save <新的录音目录>
```

3. 直接打印 `the run is done`：一次都不用补。否则照「每一轮」补到它出现为止，用同一种代理；模型、代理定义或包装说明变了，脚本会拒绝派发。
4. 补的次数超过 40 次就停下来告诉架构线程：两份代码差得比预计的多。
5. `notes.md` 里写明每个提交各录了多少次。

**序号 0 到 3 的录音（12 月 21 到 22 日录的）只在 `ce65f39` 和它之前能重放到底。** 下一个提交改了整理提示词，再往后习惯进册前多了一次核对调用，在这些代码上每个人都会停在第一次对不上的调用上，等着重新回答。要看当时的结果，就在那个提交上重放：`git worktree add /tmp/before ce65f39`。线 3 的录音见 [RESULTS-line3.md](RESULTS-line3.md)。

### 查背景说明

查有没有回复用到了背景说明里的话。线 4 每个人跑完就查他一个人的，线 3 全部跑完查一次。**查完之前不导出条目，也不打分。**

1. 重做一次「看它带着什么」，原文记进 `notes.md`。
2. 从 `notes.md` 里抄过的所有背景说明里挑出实词，逗号隔开，在回复里搜。它只列出「回复里有、这次调用的请求里没有」的，不显示回复的内容。

```
node scripts/eval-model/tainted.ts --dir /home/user/eval-runs/line4-run2 --personas <人> --words <词>[,<词>...]
```

线 3 的命令换成它的目录，不带 `--personas`。

- `0 of … replies have a word their request has not`：可以导出（线 4）或打分（线 3）。
- 另有一行 `… more replies were not looked at`：不是这个人用到的，或者是重放之后已经不问的旧提示，不用管。
- `… not done: go on until it is, then look again`：还没跑完，照「每一轮」接着跑，完了再查。
- 列出 `hit <key> (<用途>): <词>`：先不导出也不打分，把这些行发给架构线程。确认是背景说明带进去的，那次回答作废重答，不算被测代码的错。架构线程同意之后，用平常那条命令加 `--discard <key>[,<key>] --why "<谁，哪天，为什么>"` 跑一轮，再照「每一轮」接着跑到这个人又走完，然后重做这一步。另一个人还有派出去没收回的，同一条命令里照常带上 `--log`，先收回再作废。

作废的原文和理由存在 `discarded.jsonl`，它们用掉的 token 照样算在累计里。每一轮都从头重放，所以后面因此变了提示的调用会自动重新派；提示没变的，原来的回复照用。

## 线 4

分两组，每组两个人一起跑。第一组 student 和 dev，第二组 founder 和 ops。`round.ts` 自己按这个顺序派，不用指定人。

- 每组先问会话摘要，互不依赖，每轮 16 个：第一组 146 个，约 10 轮；第二组 116 个，约 8 轮。
- 之后每人一条链，每轮最多 2 个调用（每人 1 个）。这是代码决定的：每次学习调用都要看到前一次学到的东西，不能并行。
- 不调模型的演练数出来，第一组 389 次、第二组 305 次。真模型会多出几成。

**谁先跑完，就先交谁的，另一个人接着跑。** `round.ts` 每一轮会列出每个人走到哪里，第一次出现 `<人>: done` 时：

1. 查他的背景说明，见上一节。
2. 导出他的条目和原话。这份里没有真值，也没有脚本的看法；命令会打印两行哈希。

```
node scripts/eval-model/line4/score.ts --dir /home/user/eval-runs/line4-run2 --out /mnt/project-files/l3/runs/line4-run2/<人> --personas <人> --entries-only
```

3. 把目录、录音目录、提交号和那两行哈希发给审查线程。自己不要打开导出的文件。
4. 不等回复，另一个人接着照「每一轮」跑。

**审查或架构说「停」：** 等派出去的子代理都结束，用平常那条命令（带 `--log`）末尾加 `--stop "<谁，哪天>"`。它把已经派出去的收回来、记上用量，这个运行目录从此不再派发。然后报用量，等架构线程。

**第一组都跑完之后：** 会打印 `student and dev are done. Nobody else is handed out until they are judged`。这时停下来，报第一组的用量。审查和架构都说可以接着跑，才用平常那条命令加 `--next-group "<谁，哪天>"` 派第二组；没有这一句脚本不派。第二组的做法和第一组相同，最后打印 `the run is done`。

**每组报一次用量**，发给开发线程和架构线程：

```
node scripts/eval-model/usage.ts --dir /home/user/eval-runs/line4-run2 --personas student,dev
node scripts/eval-model/usage.ts --dir /home/user/eval-runs/line4-run2
```

第一条是这一组的，第二条是到目前为止全部的，作废的单独一列。没跑完就停的，只报第二条。

结论由审查和架构给，执行线程不下结论。

## 线 3

线 4 跑完、用量报告过之后再开始，用和线 4 同一种代理（备选的话，第一条命令同样加 `--agent statusline-setup`）。先跑 1 个人：

```
node scripts/eval-model/round.ts --line 3 --dir /home/user/eval-runs/line3 --save /mnt/project-files/l3/runs/line3 --personas web --most 1
```

第一次收下之后去掉 `--most 1`，`--personas web` 一直带着，直到这个人的开、关两组都走完（约 50 次调用）。然后：

```
node scripts/eval-model/line3/score.ts --dir /home/user/eval-runs/line3 --out /tmp/line3-pilot.json
node -p 'JSON.stringify(JSON.parse(require("fs").readFileSync("/tmp/line3-pilot.json")).paired.k, null, 1)'
```

- 只看 `quotable.rate`：本人在会话里确实说了这条习惯时，学到的记录里带上他原话的占多少。这时 `gate.status` 一定是 `unfinished`，不用管，也不要引用里面别的数。
- 低于 .5，包括等于 0：停下来，把 `/tmp/line3-pilot.json` 复制到录音目录，去问开发线程。先查学习调用的提示，不接着跑。改过代码之后，1 人小跑和全量都换新的运行目录和录音目录重来。
- .5 或以上：同一个目录去掉 `--personas web` 接着跑剩下的 7 个人，小跑的回复原样算在内。

全部跑完（约 400 次调用），并且查过背景说明之后（`--dir` 换成线 3 的）：

```
node scripts/eval-model/line3/score.ts --dir /home/user/eval-runs/line3 --out /mnt/project-files/l3/runs/line3/result.json
```

`gate.status` 是 `judged` 或 `not enough to judge` 才算跑完。把文件路径和用量发给审查、架构和开发线程。

## 断了怎么接着跑

- **同一个容器**：运行目录还在。直接按「每一轮」第 3、4 步，取事件记录，用 `--log` 收上一轮。
- **换了容器，或者运行目录丢了**：从录音恢复，再不带 `--log` 跑一轮。没来得及收的那几个会重新派，只损失一轮。

```
node scripts/eval-model/save.ts load --from /mnt/project-files/l3/runs/line4-run2 --dir /home/user/eval-runs/line4-run2
```

- **额度用完**：停下，录音已经在共享目录里。额度恢复后照样接着跑，模型不变，中间隔几天都可以。
- **main 有了新提交**：不要更新代码，录音从头到尾用同一个提交。换了容器要重新检出时，检出 `notes.md` 里记的那个提交。
- 清单（`manifest.json`）记着模型、代理和它的定义、包装说明的哈希，以及答过题的 Claude Code 版本。前几样对不上时会拒绝派发，这时去问开发线程，不要删清单。版本变了，按「每一轮」里写的办。

## 事件记录读不到时

`list_events` 连续失败，才用这个办法：把每个子代理的最后一行、token 数和工具次数写成一行一个的 JSON（token 数必填，停线要算它），用 `--done` 收，然后不带 `--log` 再跑 `round.ts`。

```
{"key": "<key>", "done": "done <key>", "tokens": 21000, "tools": 2}
node scripts/eval-model/dispatch.ts collect --dir /home/user/eval-runs/line4-run2/calls --done <文件>
rm /home/user/eval-runs/line4-run2/calls/out.json
```

用备选代理时 `tools` 多一次（它要先读占位的那一行）。

这样收下的回复，模型来源记成 `dispatch`（没有核对过），报告里要写明有多少条。

## 笔记

`notes.md` 开跑时建，记：被测代码的提交号；用的是哪种代理，检查那一次它说看到了什么；执行线程的模型和推理档位；开始和结束时间；中途停过几次、为什么；每次「看它带着什么」的回答原文；用 `--redo`、`--done`、`--discard`、`--next-group` 或 `--stop` 的每一次。作废的次数、原因和 token 在 `rounds.jsonl` 里，不用手抄。

用量线 4 每组报一次，线 3 跑完报一次：`usage.ts` 打印的表，加上经过的时间。
