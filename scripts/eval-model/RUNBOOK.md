# 验收线 4 和线 3 的跑法

给执行线程：照着做就能跑完，不需要别的背景。执行线程不改代码、不改场景、不改判法；遇到本文没写的情况，停在当前这一轮，去问开发线程。

- 线 4 先跑，线 3 后跑。线 4 的场景、判法和预期在 [RESULTS-line4.md](RESULTS-line4.md)，线 3 的在 [RESULTS-line3.md](RESULTS-line3.md)。
- 被测模型是 `claude-opus-5-6`，由代理定义 `.claude/agents/eval-answer.md` 写死。线程自己的模型和推理档位，跑的中途都不要改；档位记进笔记。
- 每次模型调用由一个 `eval-answer` 子代理回答，一个子代理只答一次。它只有 Read 和 Write 两个工具，读自己的请求文件，写自己的回复文件。

## 目录

| 位置 | 内容 |
|---|---|
| `/home/user/eval-runs/line4`、`/home/user/eval-runs/line3` | 运行目录（容器本地，丢了可以从录音恢复） |
| `/mnt/project-files/l3/runs/line4/`、`/mnt/project-files/l3/runs/line3/` | 录音，每一轮自动存：`replies.jsonl`、`calls.jsonl`、`manifest.json`、`rounds.jsonl`、`scenario.json` |
| 同上目录里的 `notes.md` | 你记的笔记，见「笔记」一节 |

运行目录里不放真值。`/mnt/project-files/l3/line4-reading/` 是审查开跑前读的稿子，里面有真值表，开跑前必须已经删掉，所以线 4 的命令都带 `--truth`：它还在就拒绝派发。

## 第 0 步：准备

```
cd /home/user/pi-memory-evolution && git fetch origin main && git checkout --detach origin/main && npm ci
node --test scripts/eval-model.test.mjs
```

看 Agent 工具列出的代理类型里有没有 `eval-answer`。没有的话：

```
mkdir -p ~/.claude/agents && cp .claude/agents/eval-answer.md ~/.claude/agents/
```

定义只在会话启动时读，所以复制完要结束这一回合，等会话重启再看。重启后还是没有，就停下来问开发线程。不要用别的代理类型代替：收回时会核对类型，用别的都会作废。

## 第 1 步：试一次

第一轮只派 1 次。它是正式的一次调用，成功了回复照样收下。

```
node scripts/eval-model/round.ts --line 4 --dir /home/user/eval-runs/line4 --save /mnt/project-files/l3/runs/line4 --truth /mnt/project-files/l3/line4-reading --most 1
```

按下一节派发、取记录、收回。收回时打印 `taken 1, voided 0`，就说明代理定义、模型、工具都对。把这一次的 token 数（`calls.jsonl` 最后一行的 `tokens`）告诉开发线程和架构线程，然后接着跑，不用等回复。如果作废，把原因发给开发线程，停下。

## 每一轮

1. **派。** `round.ts` 最后每行是一个提示：`Read <请求文件> and do what it says.`。每行起一个子代理：类型 `eval-answer`，提示原样照抄，不加别的话，不指定模型。同一轮的放在一条消息里一起派。
2. **等**它们全部结束。不用看它们写了什么，也不要去读请求和回复文件。
3. **取记录。** 用 `mcp__claude-code-remote__list_events`，`session_id` 填自己的（`mcp__claude-code-remote__get_session` 不带参数能查到），`limit` 填 100，**不要**加 `kinds`。这样一页超过大小上限，会自动存成文件，返回里给出路径，几乎不占上下文；加了 `kinds` 反而会整页显示出来。
4. **收回，再跑下一轮**：把路径交给 `--log`，其余参数不变。

```
node scripts/eval-model/round.ts --line 4 --dir /home/user/eval-runs/line4 --save /mnt/project-files/l3/runs/line4 --truth /mnt/project-files/l3/line4-reading --log <路径>
```

它依次做四件事：核对并收下上一轮的回复，存录音，用真实代码从头重放到没有回复的地方，写出下一轮的请求。

- 每个子代理大约留 10 到 15 条事件，一页 100 条约够 7 个。派了 16 个就要两三页：用上一页文件里的 `first_id` 作 `before_id` 再取一页，路径用逗号隔开一起给 `--log`。
- 打印 `waiting <key>`：给的几页里没有这个子代理的完整记录。再往前取一页，连同原来的页一起重跑同一条命令。在它们收齐之前不会派新的。
- 打印 `voided <key>: <原因>`：这次回复不合规，已经丢掉，这个调用会自动重新派出去。不用处理。同一个调用作废 3 次，或者一轮里作废超过一半，停下来问开发线程。
- 有子代理根本没起来（派发失败、额度到了）：确认它没有在跑，再加 `--redo <key>[,<key>]`，这些调用重新派。
- 每一轮默认最多派 16 个，机器或额度吃紧时用 `--most` 调小。

最后打印 `nothing to answer: the run is done` 就是跑完了。

## 线 4

- 第一阶段是 326 个会话摘要，互不依赖，每轮 16 个，约 21 轮。
- 之后 4 个人各自一条链，每轮最多 4 个调用（每人 1 个），最长的一条约 150 轮。这是代码决定的：每次学习调用都要看到前一次学到的东西，不能并行。
- 总共约 820 次调用。这是不调模型的演练数出来的，真模型会有出入。

跑完：

```
node scripts/eval-model/line4/score.ts --dir /home/user/eval-runs/line4 --out /mnt/project-files/l3/runs/line4/score
```

- 状态是「跑完，等审查逐条判」或「不足以判」才算跑完。「未完成」说明有人没跑完，回到上一节。
- **先**把 `score/entries.md` 交给审查线程逐条判。`score/draft/` 是脚本的比对和真值表，审查判完、存下结论之后才能看，所以不要在给审查的消息里提到草稿的结果，连条数也不要提。
- 状态和用量告诉开发线程、架构线程。结论由审查和架构给，执行线程不下结论。

## 线 3

线 4 跑完、用量报告过之后再开始。先跑 1 个人：

```
node scripts/eval-model/round.ts --line 3 --dir /home/user/eval-runs/line3 --save /mnt/project-files/l3/runs/line3 --personas web --most 1
```

第一次收下之后去掉 `--most 1`，`--personas web` 一直带着，直到这个人的开、关两组都走完（约 50 次调用）。然后：

```
node scripts/eval-model/line3/score.ts --dir /home/user/eval-runs/line3 --out /tmp/line3-pilot.json
node -p 'JSON.stringify(JSON.parse(require("fs").readFileSync("/tmp/line3-pilot.json")).paired.k, null, 1)'
```

- 只看 `quotable.quoted`：带上原话的记录数，要大于 0。大于 0，说明宿主给了用户的话、学习调用摘出了原话、原话核对得上。这时 `gate.status` 一定是 `unfinished`，不用管，也不要引用里面别的数。
- 等于 0：停下来，把 `/tmp/line3-pilot.json` 复制到录音目录，去问开发线程。改过代码之后，1 人小跑和全量都换新的运行目录和录音目录重来。
- 大于 0：同一个目录去掉 `--personas web` 接着跑剩下的 7 个人，小跑的回复原样算在内。

全部跑完（约 400 次调用）：

```
node scripts/eval-model/line3/score.ts --dir /home/user/eval-runs/line3 --out /mnt/project-files/l3/runs/line3/result.json
```

`gate.status` 是 `judged` 或 `not enough to judge` 才算跑完。把文件路径和用量发给审查、架构和开发线程。

## 断了怎么接着跑

- **同一个容器**：运行目录还在。直接按「每一轮」第 3、4 步，取事件记录，用 `--log` 收上一轮。
- **换了容器，或者运行目录丢了**：从录音恢复，再不带 `--log` 跑一轮。没来得及收的那几个会重新派，只损失一轮。

```
node scripts/eval-model/save.ts load --from /mnt/project-files/l3/runs/line4 --dir /home/user/eval-runs/line4
```

- **额度用完**：停下，录音已经在共享目录里。额度恢复后照样接着跑，模型不变，中间隔几天都可以。
- **main 有了新提交**：不要更新代码，一次跑从头到尾用同一个提交。换了容器要重新检出时，检出 `notes.md` 里记的那个提交。
- 清单（`manifest.json`）记着模型、代理定义和包装说明的哈希。对不上时会拒绝派发，这时去问开发线程，不要删清单。

## 事件记录读不到时

`list_events` 连续失败，才用这个办法：把每个子代理的最后一行、token 数和工具次数写成一行一个的 JSON，用 `--done` 收，然后不带 `--log` 再跑 `round.ts`。

```
{"key": "<key>", "done": "done <key>", "tokens": 21000, "tools": 2}
node scripts/eval-model/dispatch.ts collect --dir /home/user/eval-runs/line4/calls --done <文件>
rm /home/user/eval-runs/line4/calls/out.json
```

这样收下的回复，模型来源记成 `dispatch`（没有核对过），报告里要写明有多少条。

## 笔记

`notes.md` 开跑时建，记：被测代码的提交号；执行线程的模型和推理档位；开始和结束时间；中途停过几次、为什么；用 `--redo` 或 `--done` 的每一次。作废的次数、原因和 token 在 `rounds.jsonl` 里，不用手抄。

用量在每条线跑完后报一次：派发次数、收下次数、作废次数和各自的 token（`calls.jsonl` 和 `rounds.jsonl` 相加），每次的中位数，经过的时间。
