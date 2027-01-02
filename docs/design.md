# Memory evolution v0.2

## Goal

Automatically improve memory with Pi's active model, then recall relevant claims across
sessions and directories. Directory placement must not determine which memories a
conversation can use. No approval workflow, secondary agent, external retrieval service
or automatic changes to project files, system configuration, skills or extension code.

## Runtime

1. `session_start`: open/migrate lazily, check persisted pending/failed work across all
   origins and start a bounded recovery timer (one source per check, every 15 seconds
   after the previous check/call ends).
2. `session_compact`: atomically capture a sanitized session-qualified source and bounded
   local claims, versioning the heading-extracted state drafts of earlier summaries on the
   same branch ([Phase 0](dreaming.md#phase-0--summaries-version-their-own-drafts));
   enqueue semantic consolidation.
3. `agent_start`/`agent_end`/`agent_settled`: one prompt can take several agent runs (an
   automatic retry after a provider error, a retry after overflow compaction, a continuation
   requested before settling), and a continuation's `agent_end` carries only its own new
   messages. So each run's messages are collected and read once, at `agent_settled`; a host
   that never sends it is read at the next prompt, when the host reports itself idle, or at
   shutdown. When no run kept the user's message (a run that throws reports only its failure),
   the prompt recorded at `before_agent_start` stands in for it. Then
   capture explicit cues and natural user requirements/preferences,
   distinguishing recall questions from new statements, and remarks that
   [something has changed](#a-change-said-in-passing). For work with linked operation
   results, capture a bounded `progress` source, including operations completed before an
   interrupted final response. Mixed statements/work use separate serialized sources;
   assistant/tool text never becomes a user preference. Text another extension sent, and every
   message of a Pi run as a program (non-terminal `-p`/`json`, started by another Pi through the
   inherited `PI_MEMORY_EVOLUTION_PID`, or a session without a UI opened in a process where one with a UI has
   started), is not the user's; such sessions' summaries are marked
   `automated`. A session does not say who sent a message, so the store keeps a hash of its words and
   time (metadata `program_messages`, the newest 1,000, no text and no session id), noted at
   `message_end`, before Pi writes the message. A message that is not among them was typed, if it is no
   older than `since`: when the store began to keep them, or what it had to drop. An older one says nothing
   about who typed in the session. Pure memory lookup/inspection
   without a recognized work operation cannot trigger progress learning. The background
   model call for a captured source waits until Pi reports itself idle (`ctx.isIdle()`;
   without it, until this process sees no run in flight), so it never competes with a
   retry, a compaction or the next prompt. `/memory evolve` is an explicit request and
   runs at once. It first waits for learning this process has already started (for that
   source only, when it names one), so when it returns that work is applied or its failure
   reported; that wait can last until Pi is idle, as the background call does. A failure it
   waited for is reported, not retried in the same command; a background call for the named
   source that was only skipped (backoff, a resting route, a budget wait) is run by the
   command itself. A session that ends during the wait gets no report.
4. Recovery tick, with no source due and Pi idle: background consolidation ("dreaming") when
   its trigger is due ([dreaming](dreaming.md)), in the same serial chain as learning.
5. `before_agent_start`: resolve the current topic, search the whole memory database and
   append a bounded, source-labeled digest to this turn's system prompt. No model call.
6. `session_shutdown`: stop polling, abort work, return cancelled jobs to pending without
   increasing their failure count, drain the serial task chain and close SQLite.

Factories do not write state or start background work. Processes with a nonempty
`PI_SUBAGENT_AGENT_ID` are skipped. Recovery polls only indexed persisted job state;
there is no full-ledger backfill or scanning of arbitrary historical Pi session files.
The timer is unreferenced so it cannot hold a print process open and is never started
from the factory. Session-scoped context getters resolve the current model/auth at each
attempt; no stale model snapshot or foreground turn cancellation controls recovery.

## Conversation-aware recall

`adapter/session-context.ts` uses the public `buildContextEntries()` facade, not session
files or `getEntries()` across branches. It examines at most 4096 trailing active entries
and at most 4096 messages in total (including retained tails), selecting at most 6 user
texts of 2,048 UTF-8 bytes each. Consecutive topic-less continuations share a slot; reset
and unknown-topic barriers remain. Retained user tails survive compaction. The turns a compaction
summarized are no longer context entries, yet the model still knows their topic from the summary,
so once the walk reaches a compaction entry it continues, newest first, through the user turns on
the active branch (`getBranch()`) before that compaction's first kept entry — all of them for a
retain-none compaction, and through earlier compactions the same way — under the same slot and
scan budgets and filters. Assistant/tool/custom and injected messages are excluded, as are raw
compaction summaries: a topic named only by a summary is not inherited. A host without
`getBranch()` keeps the shorter context. Context is transient:
it is never re-captured as a source. Missing/invalidated context leaves direct-query
recall available rather than poisoning the hook.

`memory/query.ts` separates conversational recall framing from the subject, without
rewriting literal paths/filenames or stored evidence. Its query-only discourse vocabulary
handles Chinese/English asking/remembering phrases; technical memory/recall questions
retain those concepts. Unknown single-character query subjects remain unmatched barriers,
not permission to inherit an old topic or generate CJK fragment matches.

Words that only ask (`帮我查一下…`, `告诉我…`, `请问…`, `…来着`, `look up … for me`, `let me know …`) are
not a subject either. Left in, `查` or `up` was a second subject the record had to state, so
`帮我查一下数据库端口` was refused as `subject-attribute-mismatch` where `数据库端口` found its record.
Recall and follow-up detection leave these phrases out of the question. A request in a conversation
(`帮我查一下它的端口`) keeps the subject it refers to, and one with nothing else in it (`帮我查一下`)
continues the topic there is, or recalls nothing. Three things keep this from costing a record:

- They are phrases, cut out only as whole words: `查` in `查重` or `审查` and `请教` in `申请教室` stay.
- With one word left and no conversation behind it (`看一下代码`), the prompt is as likely to ask for work
  on that thing as for a memory of it. It keeps its request words, so a lone match stays as thin as before.
- A question that finds nothing without them is judged once more as it was typed. In
  `顺便帮我查一下数据库端口` the one name left would be `顺便`, and the record does not state it.

Records, and the word sets of `features()` and `queryFeatures()`, are not touched. The list is finite: a
request phrased another way still counts as a subject. `find the …` and `give me the …` are left off
on purpose, because in a coding session they ask for work at least as often. Where the segmenter reads
across the request (`查下车险` as `下车` + `险`), the question is left as it was.

A name in mixed case is split where the case changes, in the question and in the record: `WireGuard` is
`wire` + `guard`, `getUserName` is `get` + `name`. That is how `needle` finds `camelNeedleCase`, but
`wireguard` shared no word with `WireGuard`, and `MySQL` and `PostgreSQL` were both `sql`, so one was
taken for the other. Recall therefore reads a record by the names in it:

- The whole name, in lower case, is a word of the record too, beside its pieces, so any spelling of the
  case finds it. A number at its end is part of it, and the name is also there without it (`PostgreSQL16`).
- A question with a name in mixed case still asks for its pieces, as before, and a record that states the
  name in any case has all of them. So a record that writes it apart (`Claude Code`) or in part (`Postgres`)
  is found as it was.
- A piece of one name is not evidence for another: `sql` in `PostgreSQL` does not answer a question about
  `MySQL`. It counts again when the record or the question also has it as a word of its own, or when one name
  contains the other (`getUser`, `getUserName`).

The thresholds and the way a word is weighed stay as they were: a word left out of a record still counts for how
common it is, and a name does not make a record longer. `features()` and `queryFeatures()` give the same words
as before to every other caller (deduplication, versions, dream contracts, progress targets), so there
`MySQL 端口是 3306` and `NoSQL 端口是 3306` still look alike. Two names of one family are two names:
`PostgreSQL15` in a record is no evidence for a question about `PostgreSQL16` (`PostgreSQL` alone is), nor
`WireGuardConfig` for one about `WireGuardPeer`. Such a record comes up only for other words they share.

Many names are written both as one word and as two: `claudecode` and `Claude Code`, `openwebui` and
`open-webui`. A record that writes a name the other way says the asked words too, and weighs as if it had
written it as asked. Two neighbouring English words, with one space or hyphen between them, are compared with
one word of five letters or more, letter for letter and in either direction. There is no list of names, no
guess at where a word could be split, and no name of three words (`Open Web UI`). What a path is called does
not count.

The live current-turn prompt is not a REPLAYED history turn and is bounded separately: up to
65,536 UTF-8 bytes reach feature extraction, not the 2,048-byte-per-turn budget above. A real
task description routinely runs past one turn's bound — a pasted stack trace, diff or spec
ahead of the actual ask — and the two budgets used to be the same one, so a task naming a
stored record by name past byte 2048 recalled nothing at all: not a low score, no candidate,
because the naming words never reached feature extraction. Replayed history keeps the smaller,
documented bound, enforced at its source (`adapter/session-context.ts`) and again defensively
here, since it is a bounded window that stands in for the whole session, not the live ask.

The bounded user history is replayed oldest first. Topic-less follow-ups inherit the last
resolved subject/focus. Related or attribute-only follow-ups carry a **structured** plan:
current query plus supporting subject context. Thus `SQLite → port? → auth? → continue`
retains SQLite without treating old port matches as answers about authentication. The
context does not grow by concatenating every earlier facet. Explicit new subjects stand
alone, even when unknown to the database; reset phrases stop inheritance. A fresh session
saying only `continue` identifies no topic and injects nothing.

All stored claims, including `legacy` imports, are candidates. Retrieval is local:
`Intl.Segmenter` words, exact path/filename identifiers, and a small Chinese/English
concept map. Synonyms contribute one feature rather than duplicated votes. Model-derived
`searchTerms` extend the vocabulary; old records need no reprocessing for the bootstrap
concepts. Paths such as `/work/pi-memory-evolution` do not imply the topic `memory`.
Common/filler words and generic configuration words cannot qualify a record.

For eligible records, a seen query feature weighs `1 + log((N+1)/(df+1))`; an unseen
feature weighs **1**, not the maximum IDF. Literals multiply weight by 2. Strongest field
factors are **assertion body 1, aliases 0.8, quoted question mention 0.25, explicit origin
identifier 0.2**. Quoted questions (`“...?”`, `「...？」`, `"...?"`) cannot qualify alone:
a replay note repeating a user's question is not evidence of its answer. Other quoted
facts remain ordinary evidence. Concept words in origins are excluded. Source IDs, legacy
labels and cwd have no authority bonus.

A record must qualify on one of two sides, because the two describe different asks.
Current-focus coverage — the share of what was just asked that this record accounts for — must
be **>=0.45**; that is the right measure for a recall question, where the prompt *is* the subject.
Alternatively, the prompt must *name* the record's topic: at least one query feature that is an
exact path/filename, or a curated concept synonym or one of the model-written `searchTerms` for
that claim that is **rare in the store** — document frequency at most `max(3, 2% of records)`, the
same frequency that weights the word — alongside the ordinary multi-match requirement below. The
rarity clause is what keeps the subject side from being only as strong as its weakest alias: a
model asked for aliases grounded in a claim about the server room writes `server`, and an
everyday word must not carry that note onto every task prompt mentioning a server while its
alias-less twin is held out. The floor of 3 is where that rule's two costs meet: a topic keeps
naming its records while up to three carry it, an everyday alias is held out from four, and below
that the data cannot tell the two apart — in a store where only one note talks about servers,
"server" is that note's topic. That is what a task prompt
needs: query coverage is a fraction of everything said, so describing a task in two sentences
rather than three words divides a relevant record's score by the length of the description, and
automatic injection effectively only worked for short questions. Naming is unaffected by whatever
else the prompt says — and by whatever else the *record* says. The subject side has no share floor
on purpose: its first version was the share of the record's own vocabulary, or of its aliases,
that the prompt engaged, and a claim may run to 800 characters and carry 8 bilingual aliases, so
the same two matches that carried a one-line claim were rejected once the claim explained itself,
and a record with the full alias budget could not clear the bar on the very aliases written to
widen its recall. Bare prose words cannot carry a record the query is not otherwise about: on a
long prompt two coincidental everyday words are as many matches as the two that are a claim's
actual subject, and score no lower. The query side is unaffected. The price is paid by a record
with no aliases whose subject is outside the concept vocabulary: it is reachable only when the
prompt is mostly about it, until evolution — which asks for aliases even on unchanged facts —
supplies one that names its topic. A record that shares only a concept and everyday words with a
long prompt is not separated by these gates; the relative cutoff and the three-claim limit below
are what bound it.
Neither side is the no-filler safeguard by itself — the gates below run
first and are unchanged, and the relative cutoff, three-claim limit and digest byte cap run after.
At least 3 focus features still require 2 matches.
A single match cannot qualify alongside unknown non-attribute words. All explicit literal
constraints must match, including qualified paths rather than only shared basenames — explicit
meaning typed as part of the ask. A literal that arrived inside pasted material (a stack-frame
line, a diff header or hunk, fenced code, or a `file:line:col` reference; `memory/query.ts`)
keeps its doubled weight but is not a constraint, because traces and diffs always contain paths
and requiring each of them of every record rejected the whole store before any other gate ran.
Line references and a frame's closing parenthesis are stripped from the literal itself, and so is
what only stands behind a path: bold type, the "/" of a directory, a sentence mark, Chinese ones
included. Inside a name such marks stay, for they tell two files apart. Dreaming's checks read a
path the same way.
Supporting context contributes at 0.35 weight and cannot replace current-focus evidence.
Named context subject features must match; a concept-only contextual subject needs 60%
weighted subject coverage. Generic attributes are not subject anchors. Evidence gets mild
length normalization `0.8 + 0.2 * min(1, 12 / max(1, bodyFeatureCount))`. This cannot bypass
the subject/coverage gates. Scores below 75% of the best eligible result are rejected.
After these relevance gates, scores are multiplied by separate evidence/freshness/feedback
factors; pin/date/ID break remaining ties. These are policy weights, not truth probabilities.
Short queries with one nonnumeric named subject and explicit attributes require both, with
generic status/progress excluded from the mandatory-attribute check. Explicit origin names
can still help a named-origin query; attributes require body/alias evidence. Facet redundancy is tracked per origin **and kind**,
so a project-state mention cannot suppress a factual/preference answer. Exact same-content
same-origin duplicates are still removed, and distinct origins remain separate.
There is **no arbitrary recency fallback** or minimum result count.

One evaluation provides selection and bounded diagnostics. `/memory explain` shows the
last automatic snapshot, including actual digest count/bytes; `/memory explain <query>`
previews an explicit query without user-history inheritance. Snapshots hold normalized
focus/context (up to 32 features each), lifecycle counts and up to 10 scored candidates
(up to 16 matched features each), with no memory bodies. Serialized diagnostics are
sanitized/capped at 8,000 bytes plus an ellipsis, held only in the extension instance,
replaced on every automatic attempt (including empty/error), and never persisted as
learning input. Selection is not a guarantee of model understanding.

These are precision-oriented heuristics, not semantic verification or universal
translation. Word segmentation can vary with the runtime's ICU version; uncommon
languages, short/ambiguous queries and unannotated old records may still be missed.
Chinese the segmenter has no dictionary entry for (`路由器`, `线程池`, a person's name, a
product name) comes out as single characters. For recall ranking only, both the record and the
prompt also carry the adjacent pairs inside such a run (`路由`, `由器`), never across a
single-character stop word such as `的` or punctuation. A single character (`怎`, `交`) and a
question word (`时候`, `怎么`, `when`, `how`) frame a short question; they do not name a second
subject. So `房租怎么交的` finds the record that states 房租, provided its own text says the word
and the word is rare in the store. A one-word match is still thin beside a subject word the
store has never seen, or when it comes only from a model-written alias and the prompt carries any
unknown word. So a generic prompt that shares one alias word with an unrelated record
(`帮我看看这段代码有什么问题` and an alias `代码审查`) injects nothing. A single character that is half of
a matched pair (`车`, `险` beside `车险`) counts as covered. English plurals are folded on both sides
for recall (`invoices` and `invoice`, `policies` and `policy`). Words under four letters, `-ss`,
`-us`, `-is`, `news`, and plurals whose singular is a stop word (`checks`) are left alone. Tenses
are not folded: question verbs (`decide`, `handle`) then matched unrelated records. Every other comparison
(containment, versions, dream contracts, progress nomination) keeps the plain word set, because
it measures set sizes against fixed thresholds.
Each stored record's segmentation is cached in the process by record id and reused while its
content, aliases and scope are the same strings (dropped past 50,000 entries), so a prompt
segments only itself and the records that changed; queries are never cached.

### Why the digest is appended to `systemPrompt`, not a prompt section

Pi 1.8 also lets `before_agent_start` edit `systemPromptOptions.sections`, which become
`SystemMessage.sections` in the transcript; on models that accept a system message mid
conversation, only the changed section is sent, so the earlier prompt stays in the provider's
prompt cache. That is a real saving for the digest, which changes on most prompts. It is not
adopted (assessed for 0.8.x), for four reasons:

1. **Persistence.** A section is written into the session file as part of a system message,
   so every recalled claim, including other projects' records (origins are a hint, not a
   boundary), would be kept in session files and in anything exported or shared from them.
   An appended `systemPrompt` lives for one request.
2. **Accumulation.** Each prompt with a different recall adds another system message to the
   transcript of a long session, which then grows and is replayed.
3. **No gain where it matters most here.** Pi collapses system messages for any model
   without `supportsMidConvoSystemMessages` (the default), which covers OpenAI-compatible
   endpoints and most local models, so the cache benefit is zero there.
4. **One opaque `systemPrompt` from any other extension makes the prompt opaque**, and the
   saving is lost anyway.

Revisit only with a measurement: on an Anthropic or OpenAI Responses model, compare
`cacheRead` tokens in `/session` over the same long session with and without the change. If
it is adopted later, it should be opt-in, limited to models that report the capability, and
keep other projects' records out of the persisted section.

A host application that embeds the extension can take the digest through `onDigest`, and the resident
block through `onResident`, and keep the system prompt unchanged
([embedding](embedding.md#where-the-digest-goes)); where it puts them, and what that persists, is then
the host's decision. What memory says to the person unprompted goes to its `onNotice`, and is marked said only once the host
has it: it may come twice, but is not lost
([embedding](embedding.md#what-memory-tells-the-person)). Pi's own UI has no such answer to wait for, so there a notice is marked first and
said once.

A record captured on a `/tree` branch of the current session that is not the active one is
labeled `"branch":"inactive (left via /tree)"`. The anchor is read from the source ID it already
carries (the session, then a compaction's entry ID or the timestamp of the user message behind a
user or progress source), so no field or migration is needed. Pi keeps every branch in one session
file, so an anchor of this session that is not on `getBranch()` is on a branch the user left. It is
a label, never a filter: Pi does not roll back files when it moves along the tree, and its own
branch summary carries the left branch forward, so that state may still hold. Records from other
sessions (a `/fork` starts a new one), merges, manual edits and hosts without `getBranch()` stay
unlabeled. `memory_recall` shares the digest and the label, with a larger budget (5 claims / 3072
bytes): it is asked for by name, so it can afford more than what is pushed unprompted.

The digest contains at most 3 claims within 2,048 UTF-8 bytes, with historical-data trust
guidance reserved first and an explicit warning that selected matches are not the complete
inventory. Each JSON row includes ID, kind, status, origin, source ID,
stored update date, evidence basis/method (provenance/method in an embedded extension, see [evidence labels](core-quality.md)), aging warning (with the `age` in days when set; `stale`
when dormant, which only an explicit lookup returns), optional explicit accuracy
assessment, an optional `branch` label and a matching excerpt of up to 400 bytes. The excerpt spends any budget the best
sentence leaves on its neighbours, which often carry the attribute it only names; they are cut
from the original text, so sentences keep the space between them. When the
first rows leave less than 400 bytes, a selected record's excerpt shrinks to the room left
(down to 80 bytes) rather than the record being dropped. The source label uses the current
evidence source when known (including manual corrections), otherwise the original source ID. Oversized metadata labels
are clipped with an ellipsis/hash suffix. Origins are provenance hints, not evidence
that another project's fact applies here. Identical content is deduplicated only within
one origin: equal port/path text from different contexts can mean different facts.

Forgotten/conflicted claims never recall. Every unpinned kind becomes **dormant** past its own
horizon — 7 days for project state, 180 for facts, 365 for decisions, 730 for preferences — which
stops it being offered for injection without deleting it: it stays stored, stays recallable on
request, and stays a replacement candidate, so later evidence can revive or retire it with no
human step. A dormant project state is still offered, marked stale, to a short question asked
about it directly (core-quality.md). No kind has automatic age deletion. All kinds have bounded gradual freshness decay,
with separate half-lives/floors and pin exemption. Decay and dormancy run from the last
confirmation rather than the last edit; `updatedAt`, the replacement authority gate, never moves
for a confirmation.
Pin/unpin, legacy annotation, explicit feedback and conflict resolution preserve the evidence
date, and undo restores the prior date. Undo also ignores the confirmation stamp when deciding
whether a record changed, and carries it forward rather than reverting it: confirmation writes no
event, so an event snapshot can never carry a later stamp, and comparing it would make every
confirmed record permanently un-undoable. Every write carries the current stamp forward the same
way: a confirmation is not a change, so it does not make an in-flight result stale, and a result
that then writes through the confirmed record from its older snapshot must not carry that
snapshot's stamp over the newer one. Event history separately records when an operation
occurred.

See [core-quality.md](core-quality.md) for the evidence contract, exact ranking policy,
weaker-replacement guard, replay-safe feedback and read-only mid-task `memory_recall` tool.
Neither automatic injection nor tool lookup is counted as evidence/usefulness feedback.

### Entity links

Records that state the same name are linked, with no model call, stored field or migration. A
record's names are read from its own text at recall time and cached with its segmentation: exact
literals (paths, filenames, kebab-case identifiers), Latin words shaped like identifiers
(`WireGuard`, `OpenWrt`, `release-please`, `RELEASE_TOKEN`, `v0.9.0`) or capitalized and not sentence
filler (`Hermes`), and the record's own `searchTerms` that its content states verbatim, which is how
a Chinese name such as `三奶` becomes one. A name on more than max(8, 5% of active records) records
is a category, not a thing, and links nothing (`ENTITY_HUB_MIN`, `ENTITY_HUB_SHARE` in limits.ts).
A link has no type and no direction; which fact replaced which is already `supersededBy`.

A shared name is a candidate, not evidence. On a real store of progress notes, names such as
`Inspected`, `Added` and `HEAD` start or fill dozens of records, and shared names alone joined 698 of
790 active records. So recall uses a link once, and only to complete a question. When the gates
above select at least one record but fewer than the limit, a record that shares a non-hub name with a
selected one is added if it carries every question word that some record carries and no selected
record does. One supplied word was not enough: on that store it added a record through a review
label (`p0`) because it said `next`. The record is drawn from the same active records, so forgotten,
conflicted, disputed and (for injection) dormant records stay out; at most one is added, last,
inside the same three-row, 2,048-byte digest. `/memory explain` shows it as `linked` with the name it
came through and the words it supplied. The case it serves: "Hermes 的记忆库端口是多少" selects the
record that Hermes keeps its memory in PostgreSQL; the port is in a PostgreSQL record that never says
Hermes.

Learning does not use links. Offering records that share a name with a source as replacement
candidates added about five mostly unrelated candidates to each user-statement call on that store
(`HEAD`, `Inspected`), against no correction it would have caught.

Measure on a copy of a store: `node scripts/eval-entity-links.mjs <copy of memory.sqlite> [questions.jsonl]`
reports the store's names, sample shared names and recall with links off and on (`--synthetic` runs
the hand-written corpus in `scripts/fixtures`).

## Completed-work observations

The old cue/compaction-only input loop could retain “not committed” even when a normal
work turn later committed/pushed: that turn was never an evolution source.
`progress-observation.ts` requires a work request, linked call/result IDs, and at least
one recognized work operation. It scans up to 4096 current-turn messages, retains at most
8 observations by operation importance, and preserves chronological order. Commit/push
and test/process results outrank late routine inspection. Each stored operation <=1024
bytes, output <=2048 bytes; serialized evidence including request/report, bounded resource
hints and omitted-count/completion flags stays <=28,000 bytes. Head/tail previews preserve
failure endings. Internal memory tools and observations referencing the owned state directory
are excluded. An error/aborted final response uses `completion=interrupted` and no assistant
report: observed operations are evidence, not proof the entire task finished.

`memory/progress-targets.ts` separately nominates at most 8 active, unpinned project
states using user topics and explicit operation resources. It does not use answer-recall
literal gates, per-path top-2, relative cutoffs or facet deduplication. Explicit cd/git -C
and real checkout roots from file operations can match qualified paths or explicit bare
project names; capture origin alone supplies no evidence. Pending states receive nomination
priority. Conflicting absolute paths of the same basename cannot qualify through a topic
fallback. States expired from ordinary recall may receive new evidence, without reviving
forgotten/conflicted records. Tool output cannot nominate targets. No tracked related state means no call. `progress` sources are not parsed as local
summary claims: the model must return `project_state` plus `replaces` naming an eligible
host-nominated ID. Store guards enforce these restrictions even for a malformed model
batch. No new record of any kind, unrelated target or cross-origin overwrite is allowed: an
addition is set aside alone (history `additions set aside=N`) rather than failing the reply, and
an outcome no nominated record describes is left to the session's compaction summary.
The prompt requires evidence for each outcome and warns that commit/test success is not
push success, assistant reports are not proof, and failures/unfinished clauses must
remain. Outputs stay **provisional**: this is not independent success verification.

One qualified work source may add one background call. A mixed statement/work turn can
add a separate user-source call, serialized with progress to retain their distinct authority.
There is no assistant-only/ordinary-chat polling or startup transcript replay. Interrupted
work that was durably captured can recover with the existing retry mechanism. Hard kills
before agent_settled, unknown commands and sources outside the scan/selection budgets remain
limits; there is no new disk-backed per-tool work journal. `/memory learning` reports
capture/nomination decisions, while status/history expose processed-versus-changed outcomes.
See [progress-pipeline.md](progress-pipeline.md) for policy details and validation.
Existing stale records are not guessed complete on upgrade. New observations/compactions
can retire them; exact-ID correction remains available. An incorporated new observation
may refresh an unchanged pending state's evidence date. Alias-only enrichment cannot.

## Model boundary and conservative writes

`adapter/pi-api.ts` calls Pi's public (0.85+)
`ctx.modelRegistry.complete(ctx.model, context, options)`, preserving model/provider/auth
resolution. Model identity is captured before awaiting completion, so switching models
or invalidating a context cannot mislabel provenance. No credentials are copied to state.

Each input contains a sanitized source (at most 32,000 bytes) and up to 32 existing active claims
**from that source origin that the source actually mentions**, each capped at 2,400 bytes
(`MAX_CLAIM_BYTES`, i.e. `MAX_CLAIM_CHARS * 3`). A record qualifies when the source mentions at
least 0.4 of its vocabulary, or of the aliases stored to widen its recall — containment, not
Jaccard, because a source is orders of magnitude longer than a claim — or when it names the record
by two of those aliases, each whole and each adding a feature the other does not. Aliases are
written in English and Chinese, so a source in one language covers at most about half of the
joined set; without that rule a Chinese correction that named an English record by its aliases
could not reach it. One alias is not enough, nor one concept said in both languages, nor an alias
that is one short Latin word: only two words, an identifier, a concept, a number or a word of
at least four Latin letters or two Han characters names anything. On a real store `PR` and
`合并` (merged) otherwise named the records of two different pull requests at once. A progress
source instead uses exactly the records nominated in `targets`. An embedding host can keep records out of this list
(`learningFilter`), and can hold back each call of learning and dreaming before it is counted (`beforeRequest`); a call
held back changes nothing in the store ([embedding](embedding.md#asking-before-a-background-call)).

This is a **filter, never a ranking**, and the qualifying records keep the original recency order.
The cap applies **after** the filter, not before: capping by recency first meant a scope holding more
than 32 records could never show an older one again, however squarely the source was about it, so it
could never be superseded — only accumulated alongside. Reach is still bounded by the 32 most recent
qualifying records, and ordering stays by update time, never by recency of confirmation.
Containment is highest for a record the source merely restates and lower for the one it
contradicts, because the changed value is exactly the term that is missing; ordering by it and
cutting to a small cap would drop the record that most needed superseding, and both versions
would stay active forever. IDF weighting is worse rather than better, for the same reason.

The set shown is the set that may be named: **a source cannot replace a record it never mentions**,
because it is never offered one, but for [a message of the person's](#a-change-said-in-passing) and
[what may say the same as a record it is shown, or as a line of its own](#one-thing-on-record-twice). Nor is it offered a record it could not replace anyway: pinned
records are withheld too, and from a tool's observation records already newer than it, since the payload carries no
`updatedAt` and naming one discarded the whole reply. A message or a summary that is learned from late is shown what was said
after it, marked `"newer": true`, and the prompt then has one paragraph more: only the model can tell that the two are about
the same thing. A claim that names such a record is out of date and is not filed; a request without one is what it was
before. Newer goes by when a thing was said, not by when dreaming last worded it, and what the person typed is not out of date
beside what only a summary says. This deliberately
limits automatic replacement authority, **not recall eligibility**. One origin can cover
multiple projects. The prompt requires an explicitly identifiable same subject/fact and
preservation of project/resource qualifications; matching cwd alone is not identity.
The prompt also asks every `project_state` to start with its status in square brackets
(`[done]`, `[in_progress]`, `[pending]`, `[blocked]`) and no other kind to start with one, because
dreaming can merge or rewrite a state only when it carries one ([dreaming](dreaming.md)). It is a
request, not a validator: a state that comes back without one is still kept, and dreaming leaves it
as it is. On one real store, the model in use wrote 29 of its 30 states without one before the
prompt asked.

Output is validated JSON (an outer Markdown fence is tolerated), at most 80,000 bytes
and 16 claims of 4–800 UTF-16 code units each. Fields are restricted to `kind`, `content`,
optional `replaces` and `searchTerms`. Aliases are at most 8 sanitized strings of 2–64
characters, with total JSON <=1024 bytes. Beside `memories`, a reply may carry `aliases`, a map
from the id of a shown record it neither replaces nor repeats to that record's aliases: the way a
heading-filed draft gets them, since a model does not copy a record out word for word to annotate
it. The host lists the records it asks about in `aliasesFor`: shown, active, not pinned and still
without aliases, the drafts this very source filed first, then the rest in the order shown, at most
16 (`MAX_ALIAS_RECORDS`). The learning call is the one certain to show a summary's own drafts; an
older draft takes a place left over whenever a later source shows it again. The map has its own
room beside the claims and never takes a claim's place: sharing the claim limit cost real replies
two to four claims each. Only a listed record that has none takes them and they refresh nothing;
any other entry, a malformed map or an entry past the room is set aside and counted in the
diagnostic's `ignoredAliases`, never fatal. A malformed claim is dropped alone when at most a
quarter of a reply of four or more claims is malformed; otherwise it rejects the batch, and
identity errors (unknown/duplicate/cyclic targets) always do (see [recovery](recovery.md)).
The prompt asks for concise Chinese/English aliases, never added facts. Existing text
can gain aliases without changing its provenance/evidence date; correction clears stale
aliases and undo restores the actual prior metadata. Unknown, cross-origin, pinned,
stale, duplicate-target and cyclic replacements are rejected transactionally, the authority
refusals with a recorded reason. Only normal
`stop` completion is accepted, never truncated/tool/error output. Model paths are not
used for file operations, and model claims remain `provisional`, not awaiting approval. Host-assigned evidence types
cannot be supplied by model output. A weaker proposed replacement is withheld; only that
source's new variant is quarantined and recorded, never an unrelated existing stronger claim.
A fresh explicit user statement or linked project-state tool observation can still supersede
older evidence. Unsupported semantic contradictions without a model `replaces` link are
not detected globally.

Each attempt uses at most one model call, no tools, a fresh request session ID and
`cacheRetention: "none"`. The output ceiling sent is **the active model's own `maxTokens`**,
never a smaller number of the extension's: a ceiling is spent on reasoning before any answer
is written, so an invented one can leave a thinking model with no room to answer, returning
`length` with zero bytes. A model declaring no limit is sent none. Reported `reasoning`
usage is recorded, so a starved reply is distinguishable from a broken one. Spend stays
governed per call, per source and per day by the routing policy. Context reservation and the
spend estimate reserve **exactly the ceiling that will be sent**, so neither can admit a payload
that leaves no room for the reply the request permits, nor admit a call as cheaper than it may
bill. A model declaring no limit is reserved 12,800 tokens, every claim at its character cap,
plus 364 for each record the reply is asked to give aliases (an id and a full term set). The
claims' own search terms and JSON punctuation are deliberately not reserved: about 5,900 tokens
more would cut what a small window can be shown, for replies no real model wrote (the largest of
28 real learning replies estimated 4,572 tokens), and a reply that runs past a provider's default
ends as `output_limit` with its one correction attempt. When such a model's window is tight,
alias requests are dropped, the last asked first, before any candidate, so the alias room never
costs a call a record it would have shown without it; the spend estimate counts that room as output.
Under a declared ceiling a request costs only its id, and candidates are trimmed as before.
A catalog entry whose `maxTokens` is no smaller than its `contextWindow` — the catalog's convention
for "may use the whole window", true of every first-party Mistral, Moonshot and xAI model — is treated
the same way: sent no ceiling and reserved as above, because reserving the whole window
left no room for any input and refused every call unsent. Context arithmetic counts tokens, not
bytes: one per CJK character and at most three bytes per token elsewhere, a deliberate overestimate.
A 120-second per-attempt deadline bounds waiting even when a provider ignores abort;
remote computation/billing cannot be guaranteed to stop. A backup has a fresh deadline,
clamped by the source's remaining 300-second cumulative allowance. Failed calls retain local
summary claims. User-cue prose is saved but needs a successful model attempt to become claims;
it has no local extraction fallback.

On Pi 1.8+ every call that returns provider-reported usage is also recorded in the live Pi session
with `pi.appendUsage` (kind `memory-evolution`), so the footer cost, session stats and `/session`
breakdown include background learning. It is recorded before the stop reason is judged, because a
truncated, refused or contract-breaking reply consumed tokens just the same; a call that never
returned usage cannot be counted. The session is fixed when the attempt starts: a reply arriving
after a session switch or shutdown is dropped from accounting rather than charged to whichever
session is live by then. A source captured in an earlier session and drained by recovery is charged
to the session that made the call, labeled `recovered background learning`. Accounting failures
never fail or retry learning. Pi 0.85–1.7 have no usage entries; nothing is recorded there.

Global recall is **not global rewriting**. Cross-origin variants remain separate instead
of guessing which project they describe. Exact-ID correction/forget works from any
session, affecting the target and exact duplicates within its origin, not identical text
from unrelated origins. Suppression hashes and same-origin conflict controls retain that
boundary. Some truly equivalent cross-origin corrections will consequently coexist;
explicit controls are available without becoming approval gates for automatic learning.

What else is about the same thing is listed for the person (`stillSaid` in `memory/refused.ts`): records in use of that
origin that hold at least 0.6 of the vocabulary of the record they took away, by its own words and not its aliases, with
the number rules below. After a correction only one that has more of the words it took out than of those it put in, or
that says the opposite of it. Nothing is done to them, but for one that has the very same words, be one part in another place
or a small word more in one (`sameWords`): that one goes along, in the same event, whoever said it. Where small words tie the others in another way, or words
trade places across a third, it is only listed: "errors in results" is not "results in errors". Of 41 rules people typed, 27 had something listed, 2.9 records on average,
real repetitions and neighbours on the same subject alike; with aliases it would be 12. One that says the opposite is listed too: the
check for it goes by single words and would hide true repetitions among long records.

### What a summary may not teach again

A forget, a correction and an undo block the text of a record by its hash. The conversation
it was learned in goes on, and the model that summarizes it says the same in other words, which a hash does not catch. So
`memory/refused.ts` reads such a summary line by line and leaves out what says again something the person turned down:

1. **Which sources.** Compaction summaries and session tails, and the person's own turns kept beside them
   for checking [quotes](dreaming.md). It happens twice: when the source is filed, before local drafts are made of it, and again
   before the learning call, for one that waited. The second time only the request is cut, so an undo of the forget
   in between has the source learned from as it was. A message the person typed is cut only then, and only of what they turned
   down after they sent it. A source with nothing left but headings is filed as done, without a call. What the model makes of
   a source is held against the same list: a summary in another language comes back in the record's own words. There it stays
   when it has a word by which the person settled on something else in that conversation ("switch to pnpm").
2. **Which refusals.** What the person forgot, corrected or undid, unless they put it back or said it again since. Not a habit
   they turned down, which says nothing against the records it was counted from, and not a merge or a rewrite of
   dreaming's they undid, which gave them back the records themselves. With everything they forgot goes what had been replaced or
   retired by then: a conversation from before that still has it. Within the origin, or in the whole store under a host's scope, as for blocks.
3. **Which lines.** One that holds at least 0.35 of the record's vocabulary, or of its aliases; one that names two of
   its aliases; one that has a number of the record's with four characters or more (a port, a time, a version); or a short one with hardly
   a word that the record has not. Not counted: words for the user and the assistant, years and dates, and one everyday
   concept as the only word in common. Where both name numbers and share none, or files and share none, the line is about
   another value or another file and stays; so does the news that work once open is done.
   **For what they turned down before the conversation began, and for their own message, the measure is stricter**: at least 0.6
   of the record's own words (`STILL_SAYS`). Such a text may well speak of the same subject.
4. **What stays all the same.** What the person says themselves in the conversation, in passing too: what they typed there is
   read when its summary comes in, and not kept. They said it when a sentence of theirs has 0.6 of the record's words (all of them
   when it has three or fewer) or every word of the line. In passing a person names little more than the choice, so a sentence that
   settles on something (`learningCue`, `changeOfMind` in `memory/learning.ts`) need only name a word of the line that the
   record has not ("switch to pnpm"), or hardly anything but what the line says ("back to npm"). One that may as well tell how the
   work goes ("npm reports an error now", a `hint`) settles on nothing. It is read by its clauses too,
   for an errand often goes with the change ("back to npm, and see if the tests pass"); what limits the change to this once or to the
   place at hand, or leaves it open, counts only in the same clause or ahead of it, but for a question about the change itself
   ("switch to pnpm, or should we stay"). Where a line says all of the record and more,
   the rest of it ("in the Atlas repository") is no such word, and a sentence with a number or a file the line has not settles on
   something else. A question does not count, nor does a remark that only has the subject in it, or that names all of it to
   tell how a run went ("npm install in the Atlas repository failed yesterday"; not where the record is of such a failure itself), nor what they pasted: a code block
   (```, ~~~ or indented) or a quote. What is left of a message and longer than 400 characters may be a document without any such mark. Of that
   the first and the last paragraph are read, and only for what settles something, unless one of the two makes all of it theirs ("remember all of this:"). A message of
   theirs that is learned from by itself is held to the same (`onlyPasted`): what had gone, and stands in it only where they pasted it, is
   not taken from it; there a sentence anywhere that settles on it is theirs, and with a block or a quote and nothing of their own
   beside it nothing that had gone is. Nor does a message kept as a source that names
   another value ("the rack is called narwhal", of one called walrus): it is learned from by itself. A line that something the person put in use since says at least as well: the text of
   their correction, what they brought back, or what they stated, learned already or not (in a message that is kept as a
   source; one that only mentions it is not). It must have the numbers of the record that the
   line has, and not say no to what the line asks for, or the other way round (`memory/halves.ts`, as in the entry check):
   "never use yarn" does not keep "uses yarn". And the line must not say the gone record rather than that one: what counts is
   the words only one of the two has, names before everyday concepts. Other records in use do not protect a line. That was measured: the line closest to the record came through 8 times of 41 instead of 3.
5. **How much goes.** Of a line of several sentences, only those. With a whole line goes what is indented under it, which
   would read as said of the line before. Headings stay, and so does fenced code that is not under such a line.
6. **Open work** that a cut line still lists is not dropped from memory as missing from the newer summary.
7. **The draft goes with the claim.** A line under one of Pi's headings is filed as a draft before a model reads it. When a
   claim of the reply is not taken, because a newer record holds, the evidence is weaker or the person turned it down, the
   drafts of this conversation that say the same are put away with it and not filed again by its next summary: the one the
   claim names, one that has all of the claim, and of the rest the closest one that has 0.6 of it or is a part of it. In
   another language it goes by two of the claim's aliases, or by the names both languages write alike. A draft the person
   confirmed or pinned stays. What holds against a claim holds against the same words in every claim of that reply, for one
   thing may be on record twice.

It goes by likeness, so it is not a guarantee. On summaries a real model wrote, it found the line for 40 of 41 records; in
summaries of other conversations it left out about 2% of the lines. Without a number two values of one thing share all their
other words, so a line with another name may go too, until the person says it themselves. A store in which the person turned
nothing down behaves as it did without it.

### Said again

What the person said last holds, whatever was done in which order and whenever a message is learned from. A claim in the words of a
record that no longer stands brings that record back, with its id and the day it was first said, and everything else from
what was said now (`MemoryStore.again`):

- **The person types it.** It stands, unless what has taken its place was said later than this message. Their message may
  have waited, as its learning failed at the time: what is learned meanwhile from other sources does not cancel it. A forget or a
  correction takes the sentences that repeat the text out of it, and cancels it when it says nothing else.
  A record in use that it repeats word for word is theirs from then on, whether the reply names it or not and whatever kind the reply gives.
  The record keeps its kind; a draft, which has its kind from a heading, is filed anew under the one of the reply.
- **A summary** brings back only what its reply puts in the place of the record that stands there now, by the usual rank of
  evidence, and only when its conversation is sure to tell of a later time: it began after that record was said
  (`from`), or is the one that record is from, or the person says it there themselves (`again`). In other words, such a claim is
  measured against the records the standing one took the place of. Where nothing stands in its place, because the person turned that
  down, it brings it back as well; not what dreaming closed, which a conversation from before would have again each time. What a
  summary says was said by the newest message it tells of (`until`), not when it was written. These three, and fingerprints of the
  words by which the person settled on something else there (`settled`), are kept with the source and never sent to a model.
- **A tool** brings back a project state by replacing the one that stands. It sees what is so now.

### A change said in passing

"Switch to pnpm" has no word that marks it as lasting, and names nothing of the record it changes. Left to the summary of the
conversation it changed nothing, as a summary may not replace what the person laid down. So:

- **Which messages.** `changeOfMind` in `memory/learning.ts` looks for words of changing, and for no sign of a question, a trial, a
  plan or of somebody else. That is a coarse sieve to save calls, and it rather lets too much through: whether the remark lasts, and what it
  is about, the model judges. Such a message is kept as a source (`change`) only where a record stands that no summary may change
  (`hasFirm`). Two kinds must have a word or an alias of such a record as well: an order ("change the port to 7444"), or every "change the
  button to blue" would cost a call, and a hint, which may be a change ("we release on Thursdays now") and as often tells how the work goes
  ("the build is red now"). A new way of saying it belongs with the hints, not with the words that are enough by themselves.
- **What the model is shown.** With every message the person typed, beside the records it names and what goes along with those, up to 24
  others of the origin (32 in all): first those that have any word in common with it, then those no summary may change, then rules before
  facts and work under way last. That it names one record does not tell that it is about no other: "from now on use pnpm, and keep logs in
  the blue bucket" names only the second, and the old rule about npm would stand beside the new one. A record is some 300 characters of
  the request, and no call is added. Too few shown, or in another order, and the one it changes may be missing: then the old rule and the new one
  both stand. Being shown so confirms none of them, and a remark in passing confirms nothing that it does not say again. Only its request has
  the paragraph `IN PASSING`.
- **What may come of it.** It replaces a record, by the rights of any message the person typed, or nothing. A claim that names no
  record is left out. Learned late, after a forget or an undo, it goes by the same rules as the rest (above).
- **What the sieve missed.** The summary of the conversation tells of most of it. It may not change such a record either, but it tells where to
  look. So while one stands, what the person typed there and when is kept with a summary (metadata `typed:<its id>`: redacted, 8 KB at most, a long message only
  by its first or last paragraph where that changes something), until it is learned from. That goes to no model, and as it is no part of the source, not through an older release either. The request has the paragraph
  `THEIR CHANGES`, which asks for such a claim though it will not be taken, and the host then looks for what they typed since they last said the
  old thing: a sentence that is no question, no command to run, not for this once and not what others say, with a word of the new one. Only
  if there is none, one with a word of the line it was read from, which may tell of other things too, and failing that one with a word of the old
  one. Who says no to the new one means the old one: that message is left out, and so is all they typed before it. Two messages at most for a
  change, and the last one typed after those that names the old one or the new, as they may have taken it back in words the host does not know
  ("scratch that, npm stays"); six for a summary (`hear`). Each is filed as a remark in passing at the time it was typed (`about`: the records to
  show with it), the last first, and then all of the above holds: the model judges the sentence by itself, and it may replace, or nothing. Where
  it says the old one again, those before it are not asked about. A message that was learned from already and taught nothing is asked about once
  more this way, as it may not have been shown that record; one that taught something is not, as the person may have undone that since.

In trials on two models with the paragraph as it is now, 68 of 76 changes said in passing were made and none of 90 other sentences changed
anything; of changes said outright that do not name the old rule 34 of 36 were made, and none of 40 new rules took the place of another. What
was missed stayed as it was. Of 39 hints that were changes one model made 32 and the other all, and of 82 ordinary sentences that name such a
record neither changed anything. Of 40 changes in wordings the sieve was not written by, 24 were let through: the rest need a cue, or come
by the summary. Of 16 in wordings the sieve lets none of through but two, both models told of 15 from the summary, and of none of 10 that only touch on
such a record; from the message itself one model then made 13 of 15 and the other all, and none of 7 others. Small samples. With well over 20 rules of the person's in one origin, "switch to npm" that names nothing may
still miss the one it means, as that is not among the 24; naming the matter ("install packages with npm") puts it first.
Of 20 messages with 24 records on file, 12 that change one in other words, 11 of them beside something else or saying another again, both models made all 12 and changed nothing by the other 8.

### One thing on record twice

A line of a summary is filed as a draft before a model reads it, in the words of the summary. So "use npm in Atlas", said by the person, may
stand beside "npm is what installs packages in the Atlas repository" until dreaming merges the two. Some models change only one of
the two when they are shown both, and the other then stands beside the new value. So:

- **Both are shown.** With each record shown go the 3 closest to it, its aliases counted in: drafts, what a model wrote when it read a summary, and
  what the person said themselves; 12 in all, those of the record the source is most about first. In other words, or in another language, the two
  may share no more than a name. Where two or more are shown that the source at hand did not file, the request has the paragraph `TWICE`: return
  the claim once for each that states the old thing. Whether they really say the same, the model tells. Words do not tell two repositories or two servers
  apart, so the host never puts one away by itself because it is like the other.
- **Both give way**, whatever their kinds. The record itself is replaced first and keeps its kind; the draft, which has its kind from a
  heading, then gives way to the same new record.
- **A summary is shown what its lines may change.** "Releases were moved to Thursdays" has too few words of "Releases go out on Mondays" to
  name it. With each line filed as a draft go the 3 records closest to it, 12 at most for a summary.
- **Its own drafts are asked for.** What the person said, or a later conversation, holds against a line of a summary, and the draft of that line has to
  go with the claim. Some models return no claim at all when they can tell that it may not change what stands. So where a summary is shown
  drafts of its own beside other records, the request has the paragraph `DRAFTS`: return the claim for the other record and for the draft as well, and the host
  decides. A draft named in its own words is no sign that it still holds where something holds against those words.
- None of these is confirmed by being shown. A tool's observation is shown the records it was nominated for, and nothing else.

- **Two of the person's own count too**, for what they type: they may have said one thing twice, far apart. A summary can change neither, so it is
  not shown the second for the first, nor asked for both where all it is shown is theirs. Of a record that states more than what changes the rest is
  a claim of its own, and so it is for `DRAFTS`.
- **The draft goes into the record that says it.** Where a summary is shown a draft beside another record, the request has the paragraph `SAME THING`: the
  model names drafts that state what another record states, in the optional key `same`. The host holds each pair against the numbers, files, states
  and names the two have (`cannotBeSame`) and folds the draft into the record: it gives way with `supersededBy` and `sameAs`, and the
  conversations and quotes it was seen in count for the record. From then on the thing has two wordings and one record, and a
  forget, a correction or a "wrong" puts every wording away, and the person who says it again in one of them has said it in all. This is done while it is learned, as it cannot be later: what the person forgot is never sent
  to a model, and by words alone one in three records that look like it is another matter.
- **And every value it had.** Changed from npm to pnpm, then pnpm forgotten: a summary that still says npm does not bring that back either. The person says it again, or
  undoes the change. Said again counts from the moment they last said pnpm, not from the forget: what they typed in between and learning read only
  after it was the last they said.
- **A line turned down while its summary waited** is left out when the summary is read at last, and its draft goes with it, as no model will see
  that line to tell.

In trials on two models the one that had changed only one of two in all of 16 messages changed both in all 16 with the paragraph, and in 12 of 12
summaries; no record on another repository or server was touched. The same one had left the outdated draft standing in all of 23 summaries; with
`DRAFTS` 22 of 23 were right on either model, and no other line was lost. Both folded 13 of 13 drafts that say the same and none of 14 that do not, and
both changed the two records of the person's own in 16 of 16 messages, with no neighbour touched. Small samples.

`scripts/eval-orders` holds all this against every order of what a person and their conversations can do about one thing, in the same words
and in others, in summaries with Pi's headings and without, for records and for the lines of the profile (`npm run test:orders`).

## Persistence and lifecycle

One SQLite database, WAL + FULL synchronous mode and private file permissions.
`sqlite.ts` selects built-in Bun or Node SQLite, with no external database dependency.

- `memories`: claims, optional search aliases, revision/status/layer, source ID, capture origin (`scope`) and hash;
  optional `suppressedHashes` carries correction history through legacy annotation;
  optional host-assigned `evidence` and last explicit utility/accuracy `feedback` describe
  provenance and user assessments, never model-generated confidence.
- `sources`: sanitized evidence and durable job state/lease/attempt, consecutive failure
  count, next retry timestamp, last failure timestamp and a fixed error category;
  `progress` evidence additionally carries a bounded, unique target-ID list.
- `blocked`: origin-qualified exact-content hashes for forgotten/superseded claims, lifted when the person says it again.
- `events`: actual before/after states, actor, operation timestamp and source/model reason.
- `feedback_receipts`: exact source-ID/memory-ID idempotency keys, verdict and numeric
  timestamp, including redundant/late feedback receipts; undo never reopens them.
- `metadata`: schema/import marker.
- `model_calls`: reserved attempts, selected model/provider, outcome, usage and estimated/reported cost.
- `route_health`: provider/model cooldowns, separate from source backoff.
- `recovery_notices`: bounded persistent notice deduplication keys.
Source-level call/model/time/correction counts survive receipt pruning; shared ceilings are
reserved transactionally. The active model is preferred; allowed backups come only from
other Pi-configured providers. [Recovery policy and privacy](recovery.md) define the bounds.

The `scope` field records canonical cwd, not an inferred repository/branch/subject identity
(or an explicit annotation of a legacy record). It is no longer a recall boundary. Reads
are cached globally or for an explicitly requested origin, invalidated by local commits
and SQLite `data_version` across connections. New IDs hash a JSON tuple of origin/kind/
content; existing IDs remain valid. Low-level origin filters are exact, including literal
`*` values; automatic recall uses the unfiltered reader.

Batches use `BEGIN IMMEDIATE`; no transaction spans network I/O. Source-origin generation
and job attempt are checked before completion can commit. A lease lasts the attempt
budget plus 30 seconds (150 seconds by default), preventing another process from stealing
work at the old 60-second boundary. The timer converts expired leases to an `interrupted`
failure with backoff; attempt/state checks prevent late results or failures from changing
a new owner's job. Model waiting and recurring recovery use the same serial task chain;
queued capture/manual work prevents the timer from piling up duplicate tasks.

Automatic selection/claim enforce source backoff and call/time/failure caps. Least-recently
checked ordering prevents temporarily unroutable sources starving other work. Provider/model
cooldowns never contaminate a source's retry_at. Generic runtime backoff is 1 minute,
5 minutes, 15 minutes, then 1 hour with up to 20% jitter; quota/auth/rate-limit errors can
immediately use an allowed other provider. Two recent transport failures pause a model.
Defaults allow 4 reserved calls / 2 models / 300 seconds per source, one format correction,
and 20 reservations/hour shared across providers and processes. A write refused on the store's own authority — pinned,
cross-origin, or a record already newer than what a tool saw — ends a source's first go immediately, because the same
evidence would be refused again. A model that breaks the output contract is not the same thing:
it is reported as `invalid_output` carrying the rule it broke, and is corrected and retried.
Three output failures or five generic failures also end it. From then on the source rests, one call after each rest
([limits](recovery.md)): nothing waiting to be learned needs a person to start it again, except what only a person can put
right: credentials, a broken settings file, a spending ceiling that no model's price can be held against, a damaged old ledger.
Shutdown adds no failures, but an already reserved request may still cost money.
`/memory evolve` overrides source delay/caps for one attempt, never shared ceilings.
Completed/retired jobs are never forced to run again. A source resumed in another directory
retains its original provenance. While Pi is closed no polling occurs.

Only allowlisted error codes are persisted, never exception strings, provider error bodies,
model response text or credentials. Stage categories distinguish provider/unavailable,
output limit, invalid output, write rejection, stale output, timeout and interrupted work.
`unavailable` is reserved for causes waiting cannot fix: a failed legacy
import (tried again each time the store opens), or a host without `registry.complete`. A session with no model selected is not one of
them — nothing is claimed or reserved, and the source stays pending until Pi has a model.
Status reports retrying/paused counts and up to five failed-job details with next due times;
normal structural validation is still separate from model/job health.

Capture is idempotent. Raw summaries are evidence only, never a parent recall fallback.
Exact forgotten content cannot be re-added within its origin under another source/kind (in any
origin, when a host fixes the capture origin; see embedding.md), unless the person says it again
([below](#said-again)).
Suppression also retires known repeating pending/failed sources, including formatted
claims beyond the normal 16-claim ingestion quota, except the current valid replacement
transaction's source. This conservatively skips the whole source's pending model pass;
unrelated local claims remain, but unlearned prose may need a new source.

Memory reads validate indexed identity/origin/hash against JSON. Undo validates paired,
unique before/after IDs and only succeeds when the current records still equal the event's
after state. New records become tombstones rather than being physically erased. Status
also validates source jobs/history and the schema marker. Unsupported schema versions
are rejected before DDL. Schemas 2–6 upgrade transactionally to 7 without rewriting
claims/history or resetting evidence timestamps. Missing retry/feedback tables and routing
accounting are added; known v6 model waits are separated from source backoff. Old evidence metadata stays absent/unknown.
Old failures below the cap are due immediately, with unknown cause/time explicitly labeled.
The source/alias/retry contract is validated on read.
These detect structural corruption, not all well-formed edits by an owner of the database.
Undo never reopens jobs. It keeps what the event suppressed suppressed and blocks the text the
event brought in; a record whose text the event left alone gets no new block, and one taken back
out of a conflict has its block lifted (rules in `docs/embedding.md`). Forget/undo is not secure erasure.

`MemoryAdmin.erase()` is. One write transaction with `secure_delete` empties every table and metadata key but a
short list (`KEPT_TABLES`, `KEPT_METADATA` in `src/memory/erase.ts`; a test names every table and key, so a new one has
to be decided on) and writes a mark `{ id, at, scrubbed }` under the metadata key `erased`. `VACUUM` and a truncated WAL
then take the old text out of the files; when a reader is in the way the mark keeps `scrubbed: false`, and the next
open makes up for it, waiting 100 ms at most. The mark is how everything already under way finds out:

- learning and notices write through a view of the store bound to the mark (`sinceNow`), and dreaming through one
  bound to its lease (`dreaming`), which the erase deletes. Each of their transactions checks first, and ends with
  `Overtaken`, which is not a failure. A dream whose lease ran out and was taken by another process ends the same way;
- capture refuses, in its own transaction, what goes back to before `at`;
- a running extension compares the mark at each event, and drops what it holds in memory.

What only a running extension knows, that a host's callback failed or ran out of time and which request headers were not
sent, it counts in memory (`HostTally`, `src/memory/host-counts.ts`) and adds to the metadata key `host_counts` when a turn
ends and when the session closes, for `MemoryAdmin.status()`. Nothing new writes nothing, so a standalone install never
has the key. An erase takes it.

## Existing data and commands

Earlier 0.2 SQLite records, IDs, histories and origin labels stay intact and become
eligible for global relevance-based recall, including existing `legacy` claims. The
schema-2-through-6-to-7 upgrade requires no data copying, JSONL re-import or manual reset.
Stop/back up before upgrading, reload all processes sharing the DB, and restore a matching
backup for rollback; older code must not be pointed at a manually downgraded marker.

Original JSONL memory/action ledgers are imported once, without rewriting originals.
Invalid JSON/actions halt import rather than losing corrections or reviving forgotten
facts. Parent corrections preserve unchanged children and derive new facts without
reintroducing explicitly suppressed child content. Missing origins retain the `legacy`
label. Adoption is an optional annotation, not a recall prerequisite. Completed imports
are not replayed; earlier discarded revision information is not automatically reconstructed.
Empty/missing ledgers do not consume the import opportunity. Only saved digests proving a
recognized empty v6 snapshot (without a migration event) can reopen old completed markers;
zero derived claims from a real consumed ledger are not sufficient.
Old signals/proposals/execution plans remain historical files, never automatic actions.

List defaults to all origins, 20 per page sorted by update time then ID; `all` is an alias.
`here` and `legacy` are optional inspection filters, not recall settings. Search uses only
its explicit query and returns up to 10 global recallable matches. History shows the latest
10 global events. `show` includes provenance. Status identifies capture origin and global
recall mode. Concurrent writes can shift page boundaries. `export` writes one read snapshot as
redacted JSON (all records, full history, source identity/job state but not evidence); `backup`
is `VACUUM INTO` an exact database copy. Both create their target exclusively as `0600` first,
in a `0700` directory by default, never overwrite, and run outside write transactions.

## Validation and limits

Temporary-directory tests cover lifecycle sequences, real SQLite multi-process writes,
replay/migration/corruption/undo/timeout, global recall, topic switching, weak matches,
context tails, provenance and cross-origin write guards. The real-Pi RPC test uses a
loopback fake OpenAI-compatible model: two automatic updates in one directory, then a
fresh Pi process/session in another directory to verify recall, contextual follow-ups,
topic changes, bilingual aliases and exact-ID forget. A real temporary Git repository
also exercises commit success + push failure through actual tool events and the
constrained progress-update path. It also verifies model/auth reuse, no approval, startup
recovery of persisted failures, and recovery after malformed model output via the real
15-second timer without user activity. Unit tests cover persisted backoff/caps, migration
from the actual schema-3 table shape, long leases, competing owners, cancellation, timeout,
late results, suppressed sources, backlog draining, and fixed-code diagnostics.
The [quality validation record](quality-validation.md) records the three-issue follow-up
and distinguishes synthetic/real-host checks from real-data read-only replay.

Model inference and sanitization are not perfect. Provisional labels, pin/correct/undo
are recovery controls, not proof of truth. Lexical matching can miss semantic or cross-
language equivalence. A vague follow-up whose topic was named only in a compaction summary, or
beyond the six-turn/4096-message bounds, stays unresolved.
A question about one property of a thing ("数据库版本") also brings records of that thing that do not state
the property: asking for the word itself would lose answers that never spell it out ("数据库是 PostgreSQL 16.2").
Cross-origin semantic identity is not
inferred reliably; subdirectories and worktrees of one repository are separate origins (see the
[origin identity note](origin-identity.md)). This is
one user's agent database, not a multi-user access-control boundary. Raw evidence/history
grows until deliberately managed; there is no automatic purge, and only `MemoryAdmin.erase()`, which takes the whole
store, removes text physically.
Background model usage counts in Pi's session totals only on hosts with `pi.appendUsage` (Pi
1.8+); older hosts show it in `/memory status` alone.

Node/npm development requires 22.19+ to match Pi's engine (0.85 through 1.8 declare
`>=22.19`); the standalone Bun host is also tested. GitHub CI runs the regression/package checks and isolated install/host
scripts; [release automation](releasing.md) reuses those gates before publishing.
Fake-provider validation is not live-provider accuracy or a
multi-day TUI trial. See [README.md](../README.md) for commands/recovery, and the historical
[follow-up review](review-0.2.md) for previously reproduced defects and validation limits.

Background consolidation ("dreaming"): summary versioning shipped in 0.7.0; deterministic hygiene
and model dreaming ship in 0.8.0 (tables `dream_runs` and `dream_seen`); habits ship in 0.13.0, on
by default (record fields `seen` and `habit`, metadata `dream_habits`; `"habits": false` in dream.json turns them off). A record keeps the sessions and days
it was said in, with those of the records dreaming merged into it or retired as its duplicates (an undo
takes them back), and a summary of another session that restates it word for word adds its session
instead of being dropped (not a project state, whose seven-day cap nothing but a replacement
resets). The resident block, a few fixed lines from the person's profile placed at the start of
every session, is on by default from 0.16.0 when `habits` is on (an inferred habit is in it once the
person has said it again since it joined): dream.json `"resident": false` turns
it off. A host's own default is off, and a host that takes the digest itself gets it through `onResident`. See the
[Phase 3 profile spec](phase3-profile/phase3-profile-spec.md) and the
[dreaming design and delivery plan](dreaming.md).
