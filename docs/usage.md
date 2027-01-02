# Usage and operations reference

See the [README](../README.md) for a project overview and installation.
This reference covers detailed behavior and optional controls; normal use is automatic.

- [Installation and updates](#installation-and-updates)
- [Automatic learning and recall](#what-happens-automatically)
- [Evidence, decay and ranking](#evidence-decay-and-self-ranking)
- [Storage and privacy](#local-storage-and-provenance)
- [Commands](#commands)
- [Migration](#migration-from-01)
- [Recovery and troubleshooting](#recovery-and-troubleshooting)
- [Provider fallback, error policies and budgets](recovery.md)

## Installation and updates

Use Pi 0.85+ with a configured model. The runtime can be standalone Pi/Bun or npm
Pi on Node 22.19+. Git installation also requires Git and npm on PATH. Pi supplies
its own APIs and TypeBox; the extension uses built-in SQLite.

Choose **one** source:

```bash
# npm package
pi install npm:pi-memory-evolution

# Git default branch (main), without a historical tag pin
pi install https://github.com/btnalit/pi-memory-evolution

# Local checkout: direct reference, no copy
pi install /absolute/path/to/pi-memory-evolution
```

Run `/reload` and `/memory status` inside Pi. There is no separate installer,
post-install script, owner approval, or additional API key to configure. For local
development, install dev dependencies with `npm ci --ignore-scripts` in the checkout.

Before upgrading, read [migration and backups](#migration-from-01). Update the same
source you installed:

```bash
pi update npm:pi-memory-evolution
# Or, for a Git install:
pi update https://github.com/btnalit/pi-memory-evolution
# For a local checkout, update it yourself:
cd /absolute/path/to/pi-memory-evolution
git switch main
git pull --ff-only origin main
```

Plain `pi update` updates Pi itself, not this package. `PI_OFFLINE=1` also suppresses
explicit package updates; unset it or use `PI_OFFLINE=0` when updating. Package
subcommands do not accept the general `--offline` flag.

Pinned npm versions stay pinned. The old `v0.1.0` Git tag is historical; install the
unpinned Git source to follow the default branch instead. Use `pi list` and remove
the old source before switching between npm/Git/local forms, which Pi treats as
different package identities. `pi remove <source>` does not erase memory state.
Restart or `/reload` all sessions using the extension after changing versions.

### Recovering from duplicate installation sources

Pi treats npm, Git and local paths as different package identities. Installing the
same source twice is idempotent, but keeping both a dev checkout and an npm copy can
register `memory_recall` twice and prevent Pi from starting. Updating either copy
does not remove the other. This is not a failure of a single-source upgrade.

Use terminal commands, not commands inside the broken Pi session:

```bash
pi list
# Keep npm; remove the local source shown by pi list:
pi remove /absolute/path/to/pi-memory-evolution
# Or keep the checkout; remove npm instead:
# pi remove npm:pi-memory-evolution
```

Choose only the removal matching your intended source. If installed project-locally,
run `pi list --approve` and `pi remove <source> -l --approve` from that trusted project.
A manually configured `extensions` entry is not a package entry: remove that explicit
entry from the appropriate settings file as well. Then restart Pi and run
`/memory status`. Package CLI operations work without loading the conflicting
extensions, and removal leaves memory data intact. Do not delete the database or
rename the tool to hide the conflict; an old installation would still run its hooks.

## What happens automatically

- A successful `session_compact` saves a sanitized source and extracts up to 16
  facts, preferences, decisions or project-state claims using recognizable headings.
  Pi compaction is iterative, so earlier summaries on the same branch are earlier versions
  of this one. Their heading-extracted project states are versioned in the same capture:
  - a state repeated word for word is carried forward;
  - a state restated with a new status is retired, pointing to its successor;
  - open work (`in progress`, `pending`, `blocked`, `next steps`…) the new version no longer
    lists is retired;
  - finished work and undecided headings stay.

  Records a model, a tool or you wrote are never touched. `/memory undo` on the capture
  entry restores them, and a host that cannot show the session branch versions nothing
  ([details](dreaming.md#phase-0--summaries-version-their-own-drafts)).
- A session that ends with work after its last compaction (or with none at all) leaves that
  stretch for the next session to learn: at shutdown it files each of your messages (up to 500
  bytes) with the assistant's final reply to it (up to 1,000 bytes), newest first within 12,000
  bytes. Tool output is left out, and a stretch with fewer than 10 tool results is a question
  answered, not work, so it files nothing. Nothing calls a model at shutdown; the next session's
  recovery learns from it with one call, keeping stated preferences and decisions and the lasting
  outcome of the work, not status output or one-off steps. A `/reload` files nothing: the session
  goes on. Without this, sessions that never compacted left almost no memory: on one real machine,
  most of three months of desktop configuration
  ([#85](https://github.com/btnalit/pi-memory-evolution/issues/85)).
- Only what a person types is learned as their words. A prompt another extension sends
  (Pi's `input` event with source `extension`, for example `pi.sendUserMessage`) is never a user
  statement and never applies a `memory <id> is useful` verdict; each such text matches one message,
  so the user typing the same words later is the user again. Pi writes such a message to the
  session like any other, so the store keeps which ones they were, as a hash and a time without the
  words: they are still known after Pi restarts, in a session that is resumed, cloned or forked. It keeps the
  newest 1,000, from the first start of a release that does this. A Pi run as a program files no
  statements at all: `pi -p` or `--mode json` with neither stdin nor stdout a terminal, or a Pi
  started by another Pi (each standalone Pi sets `PI_MEMORY_EVOLUTION_PID` for the processes it
  starts, and a Pi that finds another Pi's value there is a program). Nor does a session that
  another extension opens inside your own Pi, for a subagent for example. Its work and compaction
  summaries are still learned, and their sources carry `automated`, as do those of a session
  only other extensions prompted. Interactive and RPC sessions are a person, as before, and so
  is a Pi embedded through the SDK with a host scope or policy: it neither reads nor sets the
  marker. On one real machine, 34 of 43 stored prompts were briefs one Pi sent another.
- Explicit user statements containing cues such as `remember`, `prefer`, `记住`,
  `偏好`, `纠正` or `以后` (but not `以后再`, which means "later") also trigger learning,
  without waiting for another compaction. `不对`, `改为` and `不要` are usually how a user
  steers the step at hand (`不对，第 3 行写反了`, `这次先不要跑测试`), so they count only next to a
  word saying the rule outlives the step: a scope (`今后`, `每次`, `一律`, `所有`, `默认`, `总是`)
  or a standing context (`项目`, `仓库`, `规范`, `要求`, `约定`). `这个仓库不要提交 dist 目录` is
  learned; `不要给我加 emoji` is not until it says `以后` or `记住`.
  English follows the same rules. At the *start of a sentence*, `from now on`, `going forward`,
  `in the future` (or `in future`), `always`, `never`, `don't` and `do not` are cues. Position is
  what separates a standing rule from a question about one — `Always run the tests.` and
  `In the future, always run the tests.` state a rule, while `Do you always run the
  tests?`, `Don't you think we should refactor?` and `Will this work in the future?` stay
  questions and are not learned. Both `'` and `’` are accepted. Two further narrowings keep
  ordinary sentences out: a text ending in `?` or `？` is a question whatever word it opened
  with (`Never seen this error before, what is it?`), and a bare imperative that limits itself
  to the step at hand — `for now`, `for this`, `this time`, `just`, `yet`, `here`, `right now` or
  `like this` after the cue, as in `Don't worry about the tests for now, just make it compile.`
  or `Don't use sed here` — is an instruction, not a rule (`like this:` introducing the rule's own
  example still counts, and so does `here` next to a scope word such as `repo`). The explicit
  openers are durable by their own words, so `From now on,
  just run the unit tests.` is still learned. Inside a sentence, `instead` and an imperative
  `don't` are the counterparts of `改为`/`不要`: they count only next to a scope or standing
  context (`always`, `every time`, `by default`, `project`, `repo`, `codebase`, `convention`,
  `policy`, `rule`, `requirement`). `Use pnpm instead of npm in this repo` and `This project uses
  pnpm, don't use npm` are learned; `Use map instead of forEach here` is not.
  A reproach that invokes an earlier arrangement is a cue even as a question, because it says a
  standing expectation was broken: `你不是用 subagent 做独立审查？`, `我不是说过不要用 sed 吗`,
  `不是说好先备份吗`, `Aren't you supposed to use a subagent for independent review?`,
  `Didn't I tell you not to use sed?`, `Didn't we agree to back up before upgrading?`, `I've
  already told you …`, `How many times do I have to say it …`. A question about a status, a
  claim or how something was done is not (`你不是已经修好了吗`, `你不是说能跑通吗`, `你不是用 npm
  装的吗`, `Didn't you already fix this?`, `How many times did I run this?`), and neither is a
  reproach about an earlier step of the same task (`Didn't I ask you to fix line 3?`,
  `我不是说过这次先别提交吗`).
  A directive quoted from a pasted log or document is indistinguishable from your own
  by position alone, so it is learned; this matches the existing `以后`/`不要` behavior. Natural declarations such as `我比较在意的三大功能…`,
  `我们的核心需求是…` or `Our priorities are…` also trigger learning, even if followed
  by a question asking for feedback. This is bounded intent recognition, not universal
  understanding. Quotes, ordinary recall questions and one-off commands are not requirements.
  Assistant/tool text never becomes a user memory instruction.
- **Saying in passing that something has changed changes it too**, with no cue: `Switch to pnpm`, `Let's go back to npm`,
  `改用 pnpm`, `端口现在是 7444`. What you laid down yourself no summary may change, so until now such a remark left the old rule
  standing. It is learned from at once, as your own words, and can only change a record that is there, never add one. Where
  nothing stands that only you can change (what you said or corrected, or a tool saw), no request is made, and a summary
  brings the change as before. An order to change the thing itself (`change the staging port to 7444`) counts as well, and so does
  saying how it is now (`we release on Thursdays now`, `发版改周四了`), when it has a word of such a record. An instruction for the
  step at hand, something to try, a question, a plan, or what somebody else says or does changes nothing. The model judges that, and it can be wrong: for now only, say so (`just this once`, `这次先用 pnpm`).
  A change you did not mean goes back with `/memory undo`, or by saying what is right. The line of your profile that the old rule
  made gives way to the new one at the next dreaming.
  A change worded in a way this does not recognise is made later, when the conversation is compacted or ends: where its summary tells of
  the change, your own message is looked up and learned from. For that, what you typed there is kept with the summary until it is learned from:
  secrets taken out, 8 KB at most, and sent to no model but for the message looked up. That takes a summary that mentions it and a request or two more; a cue
  (`remember`, `以后`) is surer. Where you have laid down many rules (well over
  20 in one project), say what it is about as well: `use npm to install packages` rather than `switch to npm`.
- Work requests (commit/push/fix/test/review, etc.) can update existing project states
  from linked tool results. Important commit/push/test results are retained ahead of
  late routine inspection, not simply the last 8 tools. Normal completion and interrupted
  assistant responses are distinguished: a completed tool operation is usable evidence
  even if the final reply failed, but it does **not** prove the entire task completed.
  Internal `memory_recall` results and observations referencing this extension's own
  state directory are excluded from this evidence path.
- **Dreaming** tidies the records about once a day ([design](dreaming.md)). It needs all of:
  24 hours since the last run (6 hours while more groups wait than one run handles); new material (5 sessions or 40 changes, a week and one new session, or
  groups left waiting); an empty learning queue; Pi idle for 5 minutes; and no other Pi process dreaming.

  A run does three things:
  - It first retires exact duplicates, records another record already says word for word
    (numbers, versions, negations and status included) and label fragments, and closes
    conflicts learning set aside that nobody resolved for 30 days. This costs nothing.
  - It then sends up to 24 small groups of related records, at most 6 calls, to the session
    model, which proposes merges, retirements and rewrites. The host checks every operation
    against the records shown: no new numbers, paths or negations; status from the newest
    evidence; no protected record touched; evidence never raised.
  - Last, with habits on (the default; `"habits": false` in `dream.json` turns them off),
    one call groups your `preference` and `decision` records into habits
    ([when one is wrong](#when-a-habit-is-wrong)). When one would come in, another call checks its wording against
    what each session said. A rule you stated outright ("from now on", "always") does not wait for that count:
    the same check reads it in your own message and it joins at that dream, in the words it was recorded in, for the
    project you said it in. It takes two answers that agree, so habits take at most four answers a run, and one when
    nothing is new. When the model gives none (it
    times out, or is out of credit), one [stand-in](recovery.md#adaptive-stand-ins) is asked instead, and
    is asked first for the rest of that run when the model did not answer at all.
    When no model answers in two automatic runs in a row, a notice says so once, with the models
    tried and why. The model only groups and checks the wording; the host checks every record it cites and counts the sessions,
    leaving out what the assistant said and sessions a program ran. Something you said in 3
    or more of your own sessions, started on 3 or more different days at least 7 days apart
    from first to last (after an upgrade, only sessions since then, as older releases could take a program's words
    for yours), qualifies as a habit, and joins your profile as one `preference`
    record the digest and `memory_recall` find like any other at the next version: once
    every 7 days you work in that project (or anywhere, for a habit of several
    projects); one whose wording could not be checked in time for its version joins as soon as it has been. It leaves at a version once it has been absent for more of your working days than
    max(14, twice its longest recent gap), and at once when a newer habit that qualifies replaces
    it. Days off do not count. One you forget, correct or undo leaves at once and is not written
    again; a correction keeps your words as your own preference, and the next dream may put them in the profile in its place. The first run reads everything; later runs read only what
    changed. A summary of another session that repeats a stored preference, decision or fact
    word for word adds its session to that record and refreshes it, unless the record was shown
    to the agent in that session, whether or not habits are on, so the sessions are there if
    you turn them back on. A project state repeated this way keeps its seven-day cap.
  - Your habits reach the agent like every other record: the digest and `memory_recall` find one
    when it is relevant. From 0.16.0 the ones that apply here also stand in front of every session by
    default, as at most 20 lines and 3 KB (the resident block). What you said outright is there as
    soon as it is in your profile. One inferred from your sessions is in your profile first (`/memory profile`
    marks it `waiting to be said again`) and in the block only after you say it again, in a session you start
    on a later day than the one it joined on; it goes in at the next version, with nothing for you to confirm.
    A line shown every session can come back as an echo: the agent follows it, and a summary writes that down as if you
    had asked for it again. So a summary counts for a line the block showed only with your
    own words from that session, and a line shown for four versions in a row, or one with too few of
    your own words behind it lately, is taken out of the block for a while. It stays in your profile
    meanwhile (`/memory profile` marks it `out on probe`) and is back once you say it again. So a habit you
    dropped leaves the block first and the list later, as a rule after two or three weeks of use.
    What this stores, and how to turn it off, is [below](#the-lines-in-front-of-every-session)
    ([design](dreaming.md#phase-3--habits)).

  Each group is one history entry, and `/memory dream undo` reverts a run. Records an undo
  restored are left alone until they change, so an undone change is not redone. A profile version
  is undone with `/memory profile undo`, record by record (each change is said once at the next
  session's start, with the command that undoes it); dreaming may change those records again
  only on evidence from after the undo ([dreaming](dreaming.md#phase-3--habits)). Calls share the
  hourly and daily ceilings and leave learning at least half the hourly reservations.
  `/memory status` shows the last run and what is set aside. Configure or disable it in
  `dream.json` ([dreaming](dreaming.md#configuration)).
- Update nomination is separate from answering a query: explicit operation resources and
  project names nominate up to 8 active, unpinned states in the same capture origin,
  prioritizing pending states without a per-path top-2 or answer-deduplication gate.
  Expired states can receive new evidence; forgotten/conflicted states cannot. A state seen to change back
  to what it was stands again. The model
  can only replace nominated project states, never create preferences from tool results.
  A mixed requirement/work turn can create **two separate serialized sources/calls**,
  preserving statement versus tool authority instead of silently discarding the work.
- Each processing attempt makes at most one background model call, using up to 32
  recently updated active memories from that source's capture origin **that the source
  actually mentions** — the host filters the rest out, so a source cannot replace a
  record it never talks about. The filter runs **before** the cap, so an older record the
  source is squarely about is no longer hidden behind newer unrelated ones; reach is still
  bounded by the 32 most recent records that qualify. This is a
  conservative automatic-replacement safeguard, **not a recall restriction**.
  It defaults to **the current Pi session model and Pi's own provider/auth resolution**.
  With no session override, this is Pi's configured default. Quota/rate limits or repeated
  failures may switch to an available model from another configured provider, not a sibling
  sharing the default provider's quota. The foreground model is never changed. See
  [fallback privacy, error handling and budgets](recovery.md); no extra credentials are stored.
- Valid additions/replacements commit immediately, with provenance and before/after
  history. Inferred memories remain labeled `provisional`, but are recallable without
  approval. Pinned memories cannot be automatically replaced.
- Replayed source events are idempotent. Calls have a **120-second deadline** (300 seconds
  for a model on the user's own machine or network, see [local and hosted models](recovery.md#local-and-hosted-models)) and send
  **the active model's own output limit** as the cap, never a smaller one: a ceiling is
  consumed by the model's reasoning before it writes an answer, so an invented one can
  leave a thinking model with nothing to say. Cost is governed by the routing policy
  instead. They are
  cancelled on session shutdown/reload. On Pi 1.8+ their provider-reported token usage and
  cost are recorded in the current session, so Pi's footer and `/session` totals include
  background learning (labeled `memory-evolution`; recovered work from an earlier session is
  marked as such). Structured summary claims survive model failure. A bullet that only
  introduces a list (ending in `:` with sub-items, or with nothing after it) is not a claim
  by itself; its items are.
  User-cue prose has no local-extraction fallback: its sanitized source is saved, but
  learning its claims requires a successful model attempt.
- Session start checks persisted work across **all origins**. While Pi remains running,
  a local recovery timer checks every **15 seconds** (after the previous check/call ends),
  gradually draining eligible pending/failed work one source per check (at most one immediate
  backup per check). Selection favors least recently checked work, then retry time and oldest
  capture, so unavailable routes do not indefinitely block other sources.
- Recovery is **error-specific**, with persisted source backoff, separate provider/model
  cooldowns, at most one output correction, and bounded cross-provider fallback. Generic
  backoff is 1 minute, 5 minutes, 15 minutes, then 1 hour, plus up to 20% jitter. Defaults
  cap each source at **4 reserved calls / 2 models / 300 seconds** (the model you have selected is
  always allowed), and all models and
  processes share **20 calls per rolling hour**. Three output failures or five generic
  failures also end a source's first go; a write refused on the store's own authority (pinned, cross-origin,
  or a record already newer than what a tool saw) ends it immediately, while a model that breaks the
  output contract is corrected and retried like any other invalid output. After its first go a source
  is never given up: it gets one call after each rest, and the rests grow from an hour to 30 days, or to one day when
  only the network, the provider or your credentials were the trouble. `/memory status`
  explains routes, budgets and actual outcomes. `/memory evolve` overrides source limits
  for one attempt with the selected model, never shared ceilings or settled jobs. When that fails,
  it names the model and suggests choosing another with `/model`. [Full policy/configuration](recovery.md).
- A job lease lasts the call's deadline plus a 30-second grace: **150 seconds** for a
  hosted model, 330 for a local one. The timer
  detects expired running jobs and schedules them with the same bounded backoff. Shutdown/
  reload cancellation returns work to pending without consuming the failure budget.
  Timers stop at shutdown and do not keep a print-mode process alive. Recovery resumes
  next time Pi runs; this is not a standalone daemon.
- Recall searches **the whole memory database**, including previous sessions, other
  directories and existing legacy claims. No project-directory startup or manual adoption
  is needed. Matching uses exact literals, word segmentation and weighted topic coverage
  locally, without a model call. Paths/filenames do not earn extra votes for their component
  words; for example, a repository named `pi-memory-evolution` is not itself evidence
  about cross-session memory.
- Natural questions such as `X相关记忆你还记得吗？` or `What do you remember about X?`
  separate the recall request from its actual subject. This applies across topics, not
  through per-device exceptions. Technical questions about memory/recall remain topics.
  Everyday ways of asking (`帮我查一下数据库端口`, `告诉我…`, `…来着？`, `look up the database port for me`)
  find what the bare `数据库端口` finds.
  A name is found however its letters are cased (`wireguard` and `WireGuard`) and whether it is written
  as one word or two (`claudecode` and `Claude Code`), and a record about `PostgreSQL` is not offered for
  `MySQL`.
  Asking what Pi remembers does not itself trigger a paid learning call.
- Vague follow-ups use bounded recent **user** messages from the active branch, including
  retained compaction tails and the user turns a compaction summarized away (so `端口呢？`
  right after a compaction still knows the subject; the summary text itself never does). Multi-hop refinements such as `SQLite 数据库 → 端口呢？ →
  认证呢？ → 继续` retain the subject and require the current attribute; prior-topic-only
  matches cannot satisfy the new question. Explicit new, unknown and reset topics stop
  old-topic inheritance. Assistant/tool/injected text never supplies the topic.
  The active-context scan covers up to 4096 entries/messages, returning at most six
  user texts; repeated topic-less continuations share a slot so long tool-heavy work
  does not immediately lose its subject. These bounds still limit recall.
  A fresh session saying only `继续` injects nothing; naming a topic enables cross-session
  recall regardless of its original directory.
- Recall works from an ordinary task prompt, not only from a question aimed at the memory:
  a record qualifies either when it accounts for enough of what was asked **or** when the
  prompt names that record's topic — an exact path/filename, or a known concept or one of the
  record's own aliases that is rare in the store (an alias such as `server` that many records
  share names nothing) — and engages it more than once. Neither measure shrinks as the request
  gets longer, nor as the stored claim gets longer or gains aliases, so describing a task in
  full no longer suppresses the background it is about, and a claim that explains itself is
  no harder to recall than a one-liner. A prompt that engages nothing stored still injects nothing.
  The live prompt itself may run up to 65,536 UTF-8 bytes before feature extraction — far past a
  single conversational turn — so a task naming a stored record after a long pasted log, diff or
  spec is still recalled, provided any paths in the paste sit on stack-frame, diff or fenced lines
  or carry a line reference (next point); a path on an ordinary line of an unfenced paste reads as
  typed and stays required. Only bounded **replayed** history from earlier turns keeps the smaller
  2,048-byte-per-turn budget.
- Query coverage, topic naming, evidence-based document frequency, field weights, mild length
  normalization and a relative cutoff reject weak secondary matches. Unseen query words
  no longer receive the highest rarity weight. Short questions work in both languages: the
  framing (`怎么`, a single character such as `交`, `when`, `how`) is not a second subject, and an
  English plural matches its singular (`invoice terms` finds `Invoices go out …`). An exact path or filename you type must match,
  including case; `/srv/Atlas` and `/srv/atlas` are distinct. A hyphenated name such as
  `pi-claude-supervisor` is not a path: it matches in any case (`PI-CLAUDE-SUPERVISOR`). A path that arrived inside pasted
  material — a stack-frame line (`at …location:line:col`; a line that merely opens with the word
  `at` is the ask), a diff (a hunk ends where its `@@` header says), fenced code, or
  a `file:line:col` reference — still counts in favour of a record that names it but is not
  required of every record, so a trace pasted ahead of the ask does not block recall of the
  background the ask is about; a path that also appears in the ask itself is typed, and stays
  required. A quoted
  question in a replay/incident note is weaker than evidence answering it. Redundancy
  filtering cannot let a project-state note hide a preference of the same origin.
  Source IDs/cwd have no authority bonus. After relevance gates, host-assigned evidence,
  type-specific freshness and explicit feedback order eligible matches; pin/date break remaining ties.
  Common words such as `没有` or `现在` cannot trigger recall.
- When the selected records answer only part of a question, one more record can join them
  through a name both state (`PostgreSQL`, `WireGuard`, a path, or an alias the record's
  content states): it must carry every question word that the store knows and no selected
  record carries, and the name must not be on more than max(8, 5%) of active records. "Hermes
  的记忆库端口是多少" then brings the PostgreSQL port record next to the record that Hermes
  uses PostgreSQL. At most one is added, inside the same three-claim budget; `/memory explain
  <query>` shows it as `linked`. See [entity links](design.md#entity-links).
  At most three claims fit within **2048 UTF-8 bytes**, with origin/source labels and
  non-truncatable trust guidance. Fewer matches means fewer claims, not padding with recent
  records. Identical content from different origins retains separate provenance.
  Unpinned project-state claims still age out after seven days; pinning exempts age, not truth checks.
  Short named-attribute queries require the subject and attribute, rather than substituting
  another subject/attribute when the correct memory is missing or suppressed.
- Common Chinese/English concepts are normalized locally for existing records. Evolution
  can add up to 8 validated bilingual `searchTerms` per claim, extending matching without
  changing its factual text or adding a recall-time translation call. Aliases alone do
  not refresh evidence dates. This is bounded bilingual support, not universal translation.

A model call may incur the usual charges of your active provider. These background
calls are not assistant turns and their usage is not added to Pi's session token totals.
There is no additional call on ordinary recall. Eligible work turns may now incur one
additional background call each; no related tracked state or no tool observation means
no progress call. A mixed statement/work turn may additionally incur a separate learning
call; interrupted turns with usable observations may also learn through automatic recovery.
Automatic retries/fallback share a default total of four reserved calls per source;
they do not get separate budgets per model. Each request uses Pi's authentication for the
selected provider. Cross-provider data sharing and optional estimated-cost limits are
explained in [recovery configuration](recovery.md). Model mistakes
remain possible; tool observations and model-generated aliases are not proof of truth. Use
history, correction, pinning and undo rather than treating generated claims as verified facts.

## When a habit is wrong

From 0.13.0 dreaming finds your habits by default, and some of them will be wrong: in
[two simulated runs with a real model](https://github.com/btnalit/pi-memory-evolution/blob/main/scripts/eval-model/RESULTS-line4.md)
5 of the 32 kept were wrong in the first and 1 of 13 in the second. They were not what the person had
said, or were still there after the person had stopped.

**See it.** When dreaming changed your habits, your next session's first prompt brings one notice of
what came in and what left, with the command that undoes it. `/memory profile` lists every habit that
applies here with its id, whether you stated it or it was inferred, and when you last said it. The
notice says nothing about a habit that stays too long, so look there at the ones last said long ago.
`/memory show <id>` shows what one rests on.

**One is missing.** A rule you stated that is not listed was read and not taken for a rule. Say it again, in the same
words or in others, and it is checked again at the next dream. That takes learning to note that you said it, which a
model may miss. When no model gave a usable answer about the new lines, the list says so under the members: they are kept, and asked
about again by themselves.

**Fix it.** Each of these works at once, and prints the command that takes it back:

| Command | What it does |
| --- | --- |
| `/memory forget <id>` | Takes one habit out. It is not inferred again; it comes back only if you state it outright afterwards, in the same words or in others, at the next dream. The command it printed (`/memory undo <event-id>`) brings it back at once |
| `/memory correct <id> <replacement>` | Puts your own words in its place, as an ordinary preference: recalled as before. It counts as saying them, so the next dream lists them in the profile if they lay down a rule |
| `/memory profile undo [N] [global]` | Takes back a whole version, what is right in it too; by default the newest. It leaves alone what you changed since |
| `/memory notmine --session <session>` | Stops counting a session that was not you, such as one a program typed in |

**Keep habits, but not in front of every session.** `{ "resident": false }` in `dream.json`: see
[below](#the-lines-in-front-of-every-session).

**Turn it off.** Put `{ "habits": false }` in `dream.json` in the
[state directory](#local-storage-and-provenance), or add the key to the file you have; no restart is
needed. No habit comes in from then on, and dreaming makes no calls for them. The ones already kept
stay until they run out; forget those you want gone now. Take the key out again before going back to a
release older than 0.13.0: those do not know it, and stop dreaming altogether.

**Tell us.** [Report it here](https://github.com/btnalit/pi-memory-evolution/issues/new?template=habit.yml):
a short form that asks what was wrong. Nothing is ever sent for you, so a wrong habit nobody reports
stays unknown. The page is public: say the habit in your own general words, and do not paste your
records, an export, a backup or the whole of `/memory status`, which holds your state directory and
project paths.

## The lines in front of every session

From 0.16.0 the habits that apply where you work are put into the system prompt of every session, as a
few lines labelled `(stated 2026-12-30)` or `(inferred)` under the heading `# Pi Memory: habits`, which tells the
agent to use one only when it is relevant and that what you say now comes first. The date is the day (UTC) you last said
it, with the time where two lines are of the same day: should two of them contradict each other, the agent goes by the
newer, and by one of this project, `(this project, stated 2026-12-30)`, before one that applies everywhere. Said again in a session, it has its new date from the next one on. Until 0.15 they were only
found when a prompt was about them.

**It is on before it is proven.** Of the checks written for it, two were not met. The echo test with a real
model failed on its first design
([results](https://github.com/btnalit/pi-memory-evolution/blob/main/scripts/eval-model/RESULTS-line3.md));
the fix is tested in code and in simulation, not again with a model. How much the lines help was not
measured. A wrong habit costs more here than it did: the agent reads it in every session.

**Which ones.** What you said outright, as soon as it is in your profile. A habit inferred from your sessions, only once
you have said it again since it joined your profile, in a session you started on a later day; it goes in at the
next version (7 days you work there), with nothing for you to confirm. Until then `/memory profile` marks
it `waiting to be said again`, and it is found when relevant like any record. If you had these lines on before
0.16.0, an inferred one you have not said again since it joined leaves them when you upgrade, and is back once
you do.

**See it.** The first session that shows them says so once, with what is kept and how to turn them off.
`/memory profile` lists your habits, those not among the lines marked. `/memory status` says whether they are on, how many this session has, and in how
many sessions they were shown, counting only sessions that left something to learn from; then how often a line
came up again in the same session that showed it, and how many of those times your own words were found there.
Only those count for the habit.

**What it stores.** For each session that showed the lines, which lines it showed (ids only, no text). With
each summary of such a session, what you typed in it: with the secrets it recognizes taken out, the newest
8 KB at most, never what a program or a tool wrote. That is there to tell your words from the agent's own
echo; it is sent to the model that learns from the summary, with the summary, and deleted once that is done.
A sentence of yours found there word for word stays with the record it backs, as a quote of at most 200
characters. When you forget or correct that record the quote is no longer used, but it is not erased: like
the rest of the record it stays in the history. All of this is in the
[local database](#local-storage-and-provenance). A backup holds all of it; an export holds the quotes, and
not what else you typed.

**Turn it off.** Put `{ "resident": false }` in `dream.json` in the
[state directory](#local-storage-and-provenance), or add the key to the file you have. The lines are gone
from your next prompt on, in sessions that are running too, and new sessions store none of the above.
Habits stay on and are found when relevant, as in 0.15. One that you have not said in your own words
for long may leave your profile one version sooner than with the lines on.

**A line made the agent do the wrong thing?** `/memory forget <id>` takes it out of the session you are in,
and [please tell us](https://github.com/btnalit/pi-memory-evolution/issues/new?template=habit.yml): that is
the report this default is waiting for.

## Evidence, decay and self-ranking

- New claims carry **host-assigned** evidence: `summary`, `user_statement`,
  `tool_observation` or `manual_correction`, plus extraction method, source ID and date.
  Model output cannot supply confidence/verification/feedback fields. Old records without
  this metadata remain `unknown`; migration does not guess their source or certify them.
- Source appropriateness matters: a user's stated preference is stronger evidence of that
  preference than a summary; a linked tool observation supports a project state, not a
  user preference or independent proof of success. A weaker model-proposed replacement
  is withheld and its new variant quarantined, with history. Current user corrections
  and new tool-backed project progress can still update automatically; pins remain protected.
- Freshness decreases smoothly by type: project state fastest, then facts, decisions,
  preferences. Every kind retains a nonzero floor, and past its own horizon becomes
  **dormant** — no longer injected automatically, but still stored, still returned by the
  `memory_recall` tool and by `/memory search`, and still offered to learning, so later evidence
  revives or retires it without you doing anything. Dormancy governs what is pushed into a
  session unprompted; it never makes a record unfindable for someone looking for it. Asking
  about a dormant project state directly ("车保养做了吗？") still brings it in, marked stale.
  Project states keep the seven-day cap; no upgrade revives old states. Read/search/injection,
  pinning, alias enrichment, feedback and conflict resolution never move the evidence date,
  and nothing does except a replacement. The separate decay clock is moved only by a later
  source that mentions a record and either leaves it standing or reaffirms it outright — never
  for project states, whose seven-day cap nothing resets, and not by a source that had to leave
  a record standing (a summary beside what you stated) while writing its own, different record
  about the same thing.
- Ranking keeps **relevance, evidence, freshness and feedback separate**. Quality cannot
  rescue an unrelated/weak lexical match. `useful` is not `accurate`; neither is independent
  verification. Repeated retrieval or repeated positive feedback earns no cumulative boost.
  `/memory show` and `/memory explain` expose the factors. Injected claims include evidence
  labels and an aging warning, not a fictitious probability of truth.

Optional `/memory feedback <id> useful|unhelpful|accurate|incorrect` records a precise user
verdict without a model call. `unhelpful` modestly lowers utility, not factual credibility.
`incorrect` quarantines the claim and same-origin exact duplicates, retires known pending
repeats, and is undoable. Use `correct` for new content or `resolve` to restore a disputed
claim; conflict/resolution does not rejuvenate old evidence. Feedback with a timestamp
older than the current content's evidence date is ignored. Receipts prevent replay after restart/undo; identical repeated verdicts do not
accumulate weight. Feedback receipts, like history, are not securely erased by forget.
Whole user messages `记忆 <24-hex-id> 有用。` / `memory <24-hex-id> incorrect` also work;
quotes, questions, assistant/tool text and vague “wrong” do not identify a feedback target.
Ordinary natural-language corrections continue through automatic model evolution.

The model also gets a **read-only `memory_recall` tool** for missing background discovered
mid-task. It takes an explicit topic and returns up to five relevant claims / 3072 UTF-8
bytes, using the same lifecycle and quality gates. Records past their freshness horizon come
back marked `stale`, and aging ones carry their `age` in days. It does not modify memory, persist a
query in the memory DB, or make an additional retrieval-model call (normal agent tool
turns still incur normal usage and appear in the Pi transcript). Automatic per-user-turn
injection remains the default; the model chooses whether a second lookup is needed.
Explicit tool allowlists must include `memory_recall`; the extension never overrides them.

These are bounded evidence policies, not learned semantic verification, independent-source
corroboration, or a universally accurate self-evolving ranker. See
[core quality design and validation](core-quality.md) for formulas and remaining gaps.

## Local storage and provenance

State lives under Pi's public agent directory (`getAgentDir()`). By default:

```text
~/.pi/agent/agent-suite/memory-evolution/
├── memory.sqlite       # memories, sources, suppression hashes, jobs and history
├── memory.sqlite-wal   # SQLite-managed when open
├── memory.sqlite-shm
├── dream.json          # optional dreaming settings (see dreaming.md)
├── locality.json       # optional local-model settings (see recovery.md)
├── backups/            # /memory backup (private, created on first use)
└── exports/            # /memory export (private, created on first use)
```

If `PI_CODING_AGENT_DIR` is set, replace `~/.pi/agent` with that directory. Using a
different agent directory means a different database. `PI_MEMORY_EVOLUTION_DIR` names the
store directory itself, for an application embedding the extension ([embedding](embedding.md)); a value with leading or
trailing whitespace is refused when the extension loads. Changing cwd does **not** hide
memories in that database or create a recall boundary.

SQLite transactions/WAL protect concurrent processes and interrupted commits.
Model calls run outside transactions; stale responses cannot overwrite intervening
changes. Raw summaries are evidence only, **never a separate recall fallback**, so
forgetting a derived claim cannot expose it again through its parent summary.

The stored `scope` field records capture origin (canonical cwd, not an inferred project
identity). It is retained for provenance and conservative write protection, not eligibility
for recall. An origin can cover multiple projects; facts must retain explicit subject names
where available. Explicit origin identifiers can help a named-context query at low weight;
current cwd, `legacy` labels and source IDs do not boost a claim's authority or relevance.

Global recall does **not** mean global rewriting: automatic replacement candidates remain
within the source origin, and the model must identify the same subject/fact, not just a
matching port or path. Cross-origin variants are not automatically merged or overwritten.
Exact-ID manual corrections/forget work from any session and affect the selected record
and exact duplicates within its origin, **not identical text from unrelated origins**. Only a habit that holds in several
projects is forgotten or corrected in all of them; one you said in several and forget or correct in a record of one goes on in the others.
Suppression hashes likewise remain origin-qualified, except that when a host fixes the
capture origin a blocked text is blocked in every origin (see [embedding](embedding.md#one-capture-origin-per-user)).

Other records may say the same in other words: what you typed, and the summary of that conversation. So the reply to a
`forget` or a `correct` lists the records of the same origin that are still in use and share most of its words, up to
five, the closest first. After a correction those are the ones that are closer to the old wording than to the new, or say the
opposite of it. **They are only listed, never forgotten or changed for you**: one may be about something next to it, or say the
opposite. Two kinds are not listed, as they go along and come back with the same undo: a record with the very same words, one part of them
in another place at most, and another wording of the same thing that learning has already put together with it. Nor is what a habit in your
profile rests on: with a habit go the records that say the same, in every project it holds in, and the reply names each. To forget some of them too, name them in one command: `/memory forget <id> <id>`. A record that says it in entirely
other words is not found; look for the subject with `/memory search`. When none is found the reply is the undo line alone.

Arbitrary paraphrases or semantic identity across origins cannot be resolved reliably by a local hash. These safeguards
may leave ambiguous variants for inspection rather than guessing which one to retire.
Subdirectories and worktrees of one repository are separate origins today; the
[origin identity note](origin-identity.md) explains why and what a change would require.
Forget is logical suppression, not secure erasure of history or the original Pi transcript.

**What you said last holds**, in the same words or in others, and however late it is learned from. Change a rule and change
it back, and the first one stands again. What you forgot, corrected, marked wrong or undid comes back only when **you** say it
again: in a message of its own ("remember", "from now on", "always"), or in passing ("back to npm") in any conversation whose
summary has it. Forgetting the newer of two does not bring the older one back either: for that, say it, or undo the change. A question, or a remark that only
touches the subject or tells how a run went, does not count, nor does what you paste: a code block, a quote, or the middle of a message of over 400
characters. That holds for the message itself too, where it is learned from for a "remember" of your own or of the document.
"Remember all of this:" makes the whole message yours. Nothing else brings it back: not a message from before that is learned from only now, nor a summary of a
conversation in which you did not say it, whether that began before or after, and whatever the assistant wrote there. What a
summary says never outranks what you typed, and of two conversations the one that tells of the later time holds. A project
state is different: when a tool sees it really change back, it is so.

Lines are recognised by the words and numbers they share with the record, so this is no guarantee. One in
entirely other words can slip through. And a line about the same thing with another name ("installs with yarn", after you forgot
"installs with npm") can be left out with it, as all its other words are the same. To have that one learned, say it, be it in
passing: "switch to yarn".

Sensitive lines/blocks are suppressed before capture, edits, model submission and
recall. This covers common token/password/JSON/Chinese/Bearer/private-key formats,
including quoted multiline values, indented YAML blocks and control-character cleanup,
and unlabelled pasted tokens recognised by issuer prefix (GitHub, OpenAI-style `sk-`,
npm, GitLab, Slack, AWS access key ids, Google API keys, Hugging Face, Stripe live keys,
PyPI, JWTs), but not every possible secret. When the filter learns a new format, the
store re-redacts what it already holds once on open: raw source evidence, history
snapshots, and claims, where a claim whose text changes is forgotten. Work-observation
evidence is redacted field by field, as it was captured: 0.6.0 treated its one line of JSON
as a single line, so one credential erased every observation stored beside it. It does not reach
the Pi session transcript, so revoke a credential that was pasted into a conversation. Do not rely on a regex as a complete DLP system.
The filter is for credentials, not personal details: names, email addresses and hostnames that a
conversation states can be learned like any other fact. Sanitized
sources and selected existing memories go to the active Pi model provider or an allowed
already-configured fallback provider, chosen by the kind of failure, the price tier of the
active model and the replies each route has given (see [adaptive stand-ins](recovery.md#adaptive-stand-ins)).
Fallback is enabled by default; restrict the model allowlist or disable it in
[recovery configuration](recovery.md) to constrain data sharing. A local model falling back to a
hosted one you have not listed is announced as a warning before the request is sent.

## Commands

These are optional direct controls, **not approval gates**:

```text
/memory list [page]                  # all origins, 20 non-forgotten records per page
/memory list all [page]              # alias for list
/memory list here [page]             # optional current-origin view
/memory list legacy [page]           # optional unknown-origin view
/memory show <id>                     # exact ID, any scope/status; includes provenance
/memory search <query>                # up to 10 recallable matches across all origins
/memory explain                       # last automatic recall snapshot, including injection count
/memory explain <query>               # preview retrieval reasons for an explicit query (3-claim cap)
/memory learning                     # last capture/nomination reasons + recent transaction outcomes
/memory status                       # integrity + retries + processed-versus-changed outcomes
/memory history                      # last 10 events across all origins
/memory evolve                       # optional one-off retry, overriding delay/failure limit; waits for learning already running (until Pi is idle)
/memory evolve <source-id>            # retry one named source without clearing other failure counts; waits if it is already being learned
/memory dream                         # tidy now: hygiene, then model operations; skips time and idle gates, not budgets
/memory dream preview                 # what a run would do, with no model call and no change
/memory dream undo [run-id]           # undo a run (default: the latest that changed something)
/memory profile                       # the profile here: each member, stated or inferred, where it applies, when last said
/memory profile undo [N] [global]     # take back profile version N here (default: the newest); record by record
/memory export [path]                 # readable JSON: every record (all statuses) + full history; no source evidence
/memory backup [path]                 # exact SQLite copy from a consistent snapshot, while Pi keeps running
/memory import [directory]            # explicit, repeat-safe legacy JSONL import; never replays a completed one
/memory archive-legacy                # copy inactive legacy plan files to a private unique archive; originals kept
/memory undo <event-id>               # reverse actual changes, if not modified since
/memory feedback <id> <verdict>       # useful | unhelpful | accurate | incorrect
/memory correct <id> <replacement>    # literal replacement, 4–800 characters
/memory forget <id> [<id> ...]        # up to 16 IDs, all of them or none; one undo each
/memory notmine <id> [<id> ...]       # not your words: kept, but as inferred; up to 64 IDs, one undo per scope
/memory notmine --session [--undo] [<session> ...]  # whole sessions not yours: no habit counts them; no IDs lists them
/memory pin <id>
/memory unpin <id>
/memory conflict <id> <other-id>       # suppress both
/memory resolve <id>                  # restore this conflicted side, unblocking its words; other stays suppressed
/memory adopt <id>                    # optionally label a legacy claim with this directory (a host's scope when embedded)
```

A refused command says why in one warning: an unknown operation, a usage error, an unknown
memory or event ID, an existing target file or a missing target directory. Anything
unexpected stays a generic warning without internal error text; `/memory status` has the
details.

Pages start at 1, sorted by update time descending, then ID. For example,
`/memory list legacy 2` reaches the next 20 imports. `all` is retained as an alias;
`here` and `legacy` are optional inspection filters, never recall settings. Concurrent
updates can move records between pages.

`export` and `backup` are explicit and never overwrite: without a path they write a
timestamped file under `exports/` or `backups/` in the state directory (both `0700`); a
directory path receives that default name, and a file path must not exist yet. Files are
created empty and private (`0600`) before anything is written. `export` reads one
consistent snapshot into JSON — every memory including forgotten/conflicted ones, every
history event with its before/after records, and each source's identity, origin, kind,
creation time and job state, **without** its evidence text or what you typed beside it. Memory text passes the same
secret filter as display, which is not complete DLP: treat the file as private. `backup`
uses SQLite `VACUUM INTO` for an exact, compacted copy of the whole database, including raw
source evidence, and is the one to use before an upgrade. Neither changes the store. To
restore a backup, stop every Pi process sharing the state directory, delete
`memory.sqlite-wal` and `memory.sqlite-shm`, and replace `memory.sqlite` with the copy. Lists can show conflicted or stale project-state records that search/recall
excludes. Status counts include all scopes and tombstones and validate source jobs and
history as well as memory records. Long content previews are capped at 1,440 bytes in
lists/search or 8,000 bytes in `show`, with an ellipsis when truncated.
Commands that take exact IDs can address records outside the current cwd. `search` and
`explain <query>` use only their explicit query, whereas automatic recall can resolve
follow-ups from recent user context. `explain` without arguments shows the last automatic
snapshot: normalized focus/context features, eligible/excluded counts, scores, query coverage,
up to 10 candidate IDs and rejection/selection reasons, plus actual injected count/bytes.
It retains at most 8,000 bytes (+ truncation marker) in memory, not a database/session log;
no memory bodies or provider errors are included. It resets on reload and is not proof
of what the model subsequently understood. Empty/no-match turns replace the old snapshot. Pin protects against automatic replacement/age expiry,
not manual edits, and does not force an unrelated record into every prompt. Pin/unpin
and adoption, feedback and conflict resolution preserve the stored evidence date; undo restores the prior date. These
bookkeeping actions do not restart the seven-day project-state recall window. Alias-only
model enrichment also preserves that date. A new, explicitly incorporated progress
observation can refresh it, even if the observed state is still unchanged/pending.
Manual correction clears old search aliases rather than attaching them to new content.
`notmine` is for records filed as your words that you did not write, such as a brief another
program typed into the session. Nothing is deleted and recall still finds them: each now rests on a
summary (provenance "inferred", no longer protected as a user statement), and dreaming neither
retires records into it nor merges it into your own records, nor counts it toward a habit. The command names what it skipped and
why (unknown, not active, or not filed as your words). Your own
statement or correction of the same record later makes it yours again; `/memory undo` of the
printed event restores it as it was.

`notmine --session` is for whole sessions another program typed into, such as an orchestrator's
briefs to a subagent before such sessions were told apart. The session id is the middle part of a
record's source (`compact:<session>:...`, shown by `/memory show`). A marked session stops counting
toward a habit: its records are not read for habits, its sessions are left out of every count, and a
summary of it repeating a record adds nothing. Nothing is deleted and no record changes (demote one
with `/memory notmine <id>`). `--undo` takes the mark back, and the next dreaming run reads every
record again so nothing said there is missed. `/memory status` shows how many sessions are marked.

Undo reverses claim changes only when the affected records have not changed since (what was changed and
undone again has not: go back one step after another, the newest first);
it is not a database rollback, and jobs are not reopened. Text the undone event brought in,
or brought back from forgotten, is kept from being learned again until you say it again, and text the event itself
suppressed (a forget, a correction, the losing side of a settled conflict) stays suppressed as long. A record
whose text the event left alone, such as a pin or a feedback verdict, gets its earlier state
back with no new block. One the undo takes out of a conflict (a `conflict` or an `incorrect`
verdict undone) has its block lifted, as `resolve` lifts it, and one it puts back in a
conflict (a `resolve` undone) is blocked again. Undoing an undo reverses it, blocks included. The
[embedding guide](embedding.md#managing-a-users-memory-from-the-host) has the full rules,
which `/memory` and the host's admin interface share.
Suppression retires pending sources known to repeat that fact, not just its first parent.
This skips the entire pending model pass for those sources; unrelated local claims remain,
but unlearned prose may need to be restated in a new source. Job state `done` also includes
these retired sources; history identifies actual model transactions.
There is no `/memory confirm`, `/evolution approve`, or owner-approval step in 0.2.

## Migration from 0.1

On first database use, valid `memories.jsonl` and `memory-actions.jsonl` are imported
once in a transaction. **Original files are not modified or deleted.** Corrupt or
unreadable ledgers stop migration rather than silently ignoring forget/correct actions.

Old records without origin metadata retain the label `legacy`. They participate in
relevance-based recall without adoption, with their unknown origin visible. Use
`/memory list legacy [page]` for inspection; `/memory adopt <id>` is an optional metadata
annotation, not a prerequisite for recall. Structured claims are extracted from eligible
legacy summaries, respecting existing lifecycle actions. Free-form raw summaries
remain available in the original JSONL but are not injected as claims. New imports
preserve unchanged children of corrected summaries and carry superseded-content hashes
when corrected legacy claims are adopted into a project.

**Upgrading from earlier 0.2 development builds:** stop Pi and back up the state directory
first, then update/reload all Pi processes sharing it. Schema markers **2–6 upgrade
transactionally to 7**, adding missing recovery/feedback fields, source call/time/model
budgets, provider cooldowns and usage receipts. Known v6 route waits are separated from
source failure backoff; retained call history seeds counters without inventing missing calls. Existing records, IDs, histories and
evidence dates remain unchanged. Missing evidence stays unknown, with no fabricated backfill.
Existing failures below the limit become automatically eligible; their old error cause/time
remain labeled unknown rather than invented. No copying, manual marker reset or JSONL
re-import is needed. Older builds reject schema 7; rollback requires a matching backup,
not editing the marker. Existing records are immediately eligible for global relevance-based recall.
Legacy claims previously excluded by cwd filtering become eligible too. This shares
relevant stored claims with the active Pi session/provider, not raw session archives.

Empty/missing ledgers do not mark an import completed. After supplying files, use
`/memory import [directory]`. One that failed on damaged files is tried again each time Pi starts. Provably empty v6 snapshots can reopen safely; a zero claim
count alone never authorizes replay of a real consumed ledger. See [migration details](recovery.md).

These migration fixes do not replay an already completed real import or retroactively erase
previously stored sensitive data. If an older import already lost revision information,
use the preserved ledgers/backup to review and correct affected records; do not reset the
migration marker or replace a populated database blindly.

Old signals, agenda, thresholds, proposals, journals and execution plans are historical
files only. This version neither processes nor deletes them. Back up the entire state
directory with Pi stopped before changing versions. Returning to 0.1 reads the old
JSONL, not changes made in the new database.

## Recovery and troubleshooting

- **No `/memory` command:** check `pi list`, then `/reload` (or restart Pi). Only one
  source of this extension should be installed. Processes marked by a nonempty
  `PI_SUBAGENT_AGENT_ID` deliberately do not load it.
- **No recalled memories:** check the active agent directory and `/memory search <topic>`.
  Name the topic if the current session has no recent user context; cwd is not a recall
  gate. `/memory explain` shows the last automatic decision; `explain <query>` previews
  an explicit query without invoking a model or updating claims. Forgotten/conflicted records and unpinned project state older than seven days
  are not recalled. Matching remains lexical, not a guarantee of semantic or cross-language
  equivalence; vague references and languages/terms outside the concept map or learned
  aliases can still be missed.
- **Old progress still shown:** `/memory learning` distinguishes no work observation,
  no update targets, already captured and newly captured sources, with retained/omitted
  observation counts and nomination reasons. `/memory status` shows actual changed-record
  counts from recent model transactions: `done` means processed/retired, **not learned**.
  Age/weight does not prove a task finished. A new eligible
  work observation or compaction can update tracked progress; upgrading alone does not
  invent completion or replay old tool transcripts. Inspect `/memory show <id>` and
  history, or correct the record explicitly when you know the current state.
- **Pending/failed jobs:** normally no command is needed: leave Pi running and recovery
  automatically processes due work. `/memory status` distinguishes scheduled retries from
  resting (`paused`) sources and shows the next eligible time (the next poll may be up to 15 seconds
  later when no local work is queued). After a crash, the 150-second lease must expire first.
  Inspect source call/time/output limits as well as failure count. Status distinguishes
  `auth`, `quota`, `rate_limit`, `context_limit`, `request`, `safety`, transport, output and
  stale-write failures. Provider cooldowns are separate from source retry times; switching
  providers cannot bypass the shared budget. `/memory evolve` makes one explicit source
  attempt without resetting counters or overriding shared ceilings. See [error policy](recovery.md).
  A bad source remains saved/visible rather than being deleted or labeled successful.
- **Persistent storage/import errors:** stop all Pi processes using that agent directory
  and back up the **entire** state directory (a `/memory backup` taken earlier is an exact
  database copy), including any SQLite sidecars and legacy
  ledgers. Check file permissions and restore a known-good matching backup if needed.
  Do not delete `memory-actions.jsonl` to bypass an import failure: that can discard
  forget/correct history. Failed imports can retry after repairing the original ledgers;
  successful imports are never replayed merely because the old JSONL changes.
- **Disable the extension:** `pi remove <installed-source>`, then `/reload`. Its local
  database remains on disk. Restore/replace state only with all processes using it
  stopped; do not mix one backup's database with another's WAL/SHM files.

Diagnostics intentionally do not echo provider error bodies, which may contain secrets.
`SQLite ok (schema 7)` checks database structure/record validity, not the truth of model claims.
