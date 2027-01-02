# Embedding in a host application

Most users install this package as a Pi extension and never read this page. It is for an
application that runs Pi on behalf of its own users and wants each user to keep a memory
store of their own, with settings the application chooses rather than files the agent can
edit.

Without `createMemoryEvolution()` and its options, the extension behaves as before they existed:
the store lives under Pi's agent directory (or `PI_MEMORY_EVOLUTION_DIR`, which a standalone
install can also set, see [usage](usage.md#local-storage-and-provenance)), the optional
`recovery.json`, `locality.json` and `dream.json` files apply, and messages are read as typed.
The digest and `memory_recall` keep their evidence labels too (`summary/local`); only an embedded
extension words them by provenance (`inferred/local`), see [core quality](core-quality.md).

Embedding supports **Pi 0.85+**, as a standalone install does. Every change runs a host extension
of the kind described here in a real Pi, on that oldest version and on the development one
([testing](testing.md#real-host-with-a-simulated-model)). The peer dependency is `*` and sets no upper
bound, so a host pins the Pi version it has tested.

An extension created with `createMemoryEvolution()` is *embedded*: it always runs with a host
policy (`{}` when none is given), imports no old JSONL ledgers on its own, and removes a host's
routing marker from each message. The sections below say what each of these means.

## Where the store lives

The store directory is chosen in this order:

1. `stateDir` passed to `createMemoryEvolution()` (an empty string, or one with leading or
   trailing whitespace, is refused at load);
2. the `PI_MEMORY_EVOLUTION_DIR` environment variable (unset or empty skips it; a value with
   leading or trailing whitespace is refused at load, since it would resolve under the working
   directory);
3. `agent-suite/memory-evolution` under Pi's agent directory (the default, see
   [local storage](usage.md#local-storage-and-provenance)).

A relative `stateDir` or variable is accepted by design and resolved as described below; only an
absolute path keeps the store out of the project the user opens. An option name
`createMemoryEvolution()` does not know, such as a misspelt `statedir`, is refused at load, so a
typo cannot silently send every user to the shared default store.

Pi creates a fresh extension instance for each new, resumed or forked session, so a store
outside a temporary agent directory is what makes memory outlive a session. The directory
holds one SQLite database (WAL mode), safe for several Pi processes at once. Give each user
their own directory: there is no per-user partition inside one database. Pass an absolute
path: a relative one, like the environment variable, is resolved once when the extension loads,
against the working directory of the Pi process, which changes with the project the user opens. To empty a user's
memory, [erase it](#erasing-a-users-memory) through the admin: that works beside running Pi processes, and old
conversations do not bring it back. `/memory forget` retires a record but keeps it in history.

Embedded, a new store does not import `memories.jsonl` or `memory-actions.jsonl` found in its
directory, as a standalone store does on first open: a ledger placed there by anything that can
write the directory would otherwise become confirmed memory, and a malformed one would stop
learning. `/memory status` shows `Legacy import: not_found`. The same holds for an existing store
opened embedded whose automatic import never finished or failed: it is set aside, not run, and
does not block learning, and `/memory status` says so. The stored state is left as it is, so the
same store opened standalone again still reports it and handles it as before. A host that is
moving a user's old standalone store in runs `/memory import <directory>` once, deliberately.

## One capture origin per user

```ts
export default createMemoryEvolution({ stateDir: '/srv/memory/<user>', scope: '<user id>' });
```

Each record is filed under a capture origin: by default the working directory of the Pi session
that learned it. Two things follow from the origin. A forgotten record is kept from being
learned again, until the person says it again, *within its origin*, and an update to a record only reaches records of the
same origin. A host that opens each conversation in its own working directory would therefore
see a forgotten record come back from the next conversation.

`scope` replaces the working directory with one fixed origin for everything this extension
learns, such as the user's account id: a forget then holds wherever the user's sessions run, as far
as [a single forget reaches](#what-a-single-forget-keeps-out). With a `scope`, a blocked text is blocked in the whole store, whatever origin it was forgotten
under, and a queued learning input of any origin that repeats it loses it, or is cancelled when it says nothing else, so a forget made
before the host set its scope (under a working directory, or `legacy` after `/memory import`,
including a forget the imported ledger itself recorded) holds too.

One exception: a store imported by a release before this one kept no trace of the facts of a
summary the ledger forgot whole, so those can be learned again unless the ledger is imported afresh
into a new store. A line such a summary shares with a summary the ledger kept is not blocked (the
ledger still holds it, even past the number of lines an import takes from one summary). The text a
correction took out of a record stays blocked: from a summary, kept or not, and from a record the
import drops because its text is already blocked.

The scope is checked at load: a non-empty string of at most 256 characters, with no leading or
trailing spaces, no control, format or line-separator characters and no unpaired surrogates, not
`legacy`, and not a path (nothing starting with `/` or `\`, or a drive such as `C:\` or `C:/`).
`/memory status` shows it as `Capture origin: <scope> (set by the host)`. It is not a partition:
recall still reads the whole store, so each user still needs a store directory of their own.

The scope is an opaque label. Unlike a working directory, its words take no part in recall, and
the learning model and the digest see it as `origin: "host"`, so it is not sent to a model
provider. It is still stored with every record and shown in the user's own `/memory` output and
exports, so an opaque id is a better choice than an email address.

One origin for all of a user's work also means what the working directory used to keep apart is
now together: `/memory adopt <id>` labels a legacy claim with the host's `scope`, not a directory;
the same claim learned in two projects becomes one record, a progress update can
reach any of the user's project-state records, and `/memory list here` lists everything.
Learning keeps project names in the claims it writes, which is what tells them apart. Records a
store already holds under working-directory origins stay under them: the same claim learned
again under the host's `scope` becomes a second record, and both can be shown until one is
forgotten.

## Routing markers in messages

A host that puts metadata in front of each message, such as
`<!--host:turn_id=…-->`, would otherwise have that text read as part of what the user said: it
would join the recall query, hide a "from now on…" instruction from learning, and be stored in
every learned source. Embedded, every user message is passed through `normalizePrompt` before
memory reads it: the recall query, learning, the recent turns a follow-up inherits its topic
from, and the session tail filed at shutdown. The default removes HTML comments at the very
start of the message and nothing else. A host with another marker format passes its own:

```ts
createMemoryEvolution({ normalizePrompt: (text) => text.replace(/^\[turn:\d+\]\s*/u, '') });
```

A function that throws or returns something other than a string falls back to the default, and
`/memory status` says so. The model still receives the message exactly as the host sent it;
only memory's reading of it changes. Compaction summaries are not normalized: Pi's model writes
them from the raw messages, and may now and then quote a marker in one.

## Learning only from a point in time

A user who turned memory off for a while, or whose store directory was deleted, does not expect what they said
before to be learned. It would be: the conversations are still there, and going on with an old one has it learned from
again. `learnFrom` sets the time learning starts from. (`erase()` keeps its own time in the store, and needs no
`learnFrom`; where a store has both, the later one holds.)

```ts
createMemoryEvolution({ learnFrom: () => settings.learnFrom });   // milliseconds, or "2026-12-23T09:00:00Z"
```

Leaving out the older messages would not be enough. The assistant still has the whole conversation before it, and
repeats it in replies and compaction summaries written today. So the conversation decides, not only the message:

| Conversation | Learned from |
| --- | --- |
| began after the time | everything, as without the option |
| has anything older in it | only what the user typed since: their statements as always and, where a compaction summary or the [end of a session](usage.md#local-storage-and-provenance) is learned from otherwise, their own messages and nothing else. No reply, compaction summary, tool result or progress of work |
| has anything older in it, and the user has typed nothing since | nothing |

A conversation that goes back stays so, whatever is compacted. So does one whose messages carry no time, or whose
session manager has no `getBranch` or shows a summary with nothing before it. A user who keeps one conversation for good
still has new things learned, and habits counted; what only the assistant concluded there is not. New conversations are
not affected.

- **The value** is milliseconds since 1970 (`Date.now()`, not seconds; `0` is no limit), an ISO date-time with its offset
  (`Z` or `+08:00`), or an ISO date alone, its midnight in UTC. A fixed value that is none of these throws when
  `createMemoryEvolution` is called.
- **A function** is asked each time something is about to be kept, so a new time holds in running sessions from the next turn. It
  answers at once: a promise is not waited for. When it throws or gives no usable time, nothing said in that
  turn is learned from. The host gets one `host_error` [notice](#what-memory-tells-the-person) per load, and `/memory status` counts the times.
- **What it does not touch.** Records, and sources already waiting to be learned from: they were allowed when they
  were kept. The digest and recall are not affected.
- **`normalizePrompt` runs first.** The user's own messages, in the summary too, go through it before anything is cut
  (each at 1,500 bytes) and stored. A host that adds the text of attachments to a message takes it out there, or it
  is kept as the user's words.
- **Old text in a new conversation is the host's to prevent.** When a host starts a new conversation and pastes an old one
  or its summary into it, memory sees it as said now.

## Host-set policy

```ts
// host-extension.ts, loaded by the host with `pi -e host-extension.ts`
import { createMemoryEvolution } from 'pi-memory-evolution';

export default createMemoryEvolution({
	stateDir: '/srv/memory/<user>',
	policy: {
		routing: { crossProviderFallback: false },
		dream: { enabled: false },
	},
});
```

Embedded, the three policy files are **never read**: the host's values apply, and every key
the host leaves out takes its host default. `createMemoryEvolution()` without `policy` is the
same as `policy: {}`. A file the agent
writes into the store directory therefore cannot reopen fallback, raise budgets or turn
dreaming on, and an invalid file cannot switch memory off. `routing` takes the keys of
`recovery.json` and `locality.json` ([recovery](recovery.md#optional-configuration)); `dream`
takes the keys of `dream.json` ([dreaming](dreaming.md)). The bounds are the same as for the
files. An unknown key or a value out of bounds throws when the extension loads, as does a
`policy` that is not an object or has a key other than `routing` and `dream`.

The host defaults are the standalone defaults with four exceptions, all off until the host
turns them on: `crossProviderFallback` is `false`, so learning uses only the active model and
`fallbackModels` is ignored; `dream.enabled` is `false`, so dreaming runs only on a manual
`/memory dream`; `dream.habits` is `false`, so no run looks for habits
([dreaming](dreaming.md#phase-3--habits)); and `dream.resident` is `false`, so the system prompt
gains no resident block. In the standalone defaults habits are on, and so is the block from 0.16.0; the host
defaults are `false` for both whatever the standalone ones are. A host that turns the
block on gets it in the system prompt, or through `onResident`
([below](#where-the-resident-block-goes)), each line asked of its `filter` with `use` `"digest"` on every
prompt; for a host with `onDigest` and no `onResident` the block is off. A standalone install tells its person once that
the block is there and what is kept for it; a host that turns it on tells its own users. The block also needs a session manager with `getBranch`, which gives the session's own turns: they tell the
person's words from the block's echo, and without them the block stays off and `/memory status` says so. The
block's probe (`dream.probeEvery`, [dreaming](dreaming.md#phase-3--habits)) defaults to 4 for a host
as it does standalone; a value outside 0 or 3 to 8 throws at load, as any other bound does. A host that wants fallback to approved models only sets
`crossProviderFallback: true` with a `fallbackModels` allowlist
([recovery](recovery.md#optional-configuration)).

Two things change for a host even with habits off. Releases before 0.13.0 do not know the
`dream.habits`, `dream.resident` and `dream.probeEvery` keys and throw at load when the host passes one, so upgrade the package before the
host sets it. And whatever `dream.habits` says, a summary of another session that repeats a stored
preference, decision or fact word for word now adds that session to the record and refreshes it
as a confirmation does, instead of being dropped as a duplicate
([dreaming](dreaming.md#phase-3--habits)): the record stays fresher in recall, and `memory_recall`
and the digest may rank it higher than before. Sessions nobody typed in, sessions marked with
`/memory notmine --session` (or the admin's `disownSessions`) and records shown to the agent in
that session do not count.

In a store an older release wrote, sessions from before the upgrade do not count toward a habit newly
inferred, for a host too; what a user stated in them does.

With habits on, a member's habits join its profile at versions settled on that member's own data
days, and always apply to the whole member: a member scope has no projects. A habit record in the
profile carries a `profile` field, and the events that change the profile carry `kind`
(`profile_version`, `profile_change`, or `profile_undo` for the person's undo of either) and
`profile` (what they did). The [admin interface](#a-members-profile) shows all of them and lists the
profile's members; a host that reads an export or the store itself should pass fields it does not know
through. A record the person kept by an undo also carries `profile.heldAt` or
`habit.kept`, and the events of one change filed in several scopes share `profile.change`. Releases before 0.13.0 ignore them.

An invalid `policy`, `scope` or `normalizePrompt` throws when the extension loads. Pi reports
that on stderr and runs the session without memory, so a host should check its startup output
rather than expect a crash; it never runs with a policy it did not intend. Options that are not an
object, an unknown option, a fixed `learnFrom` that names no time, or an `onDigest`, `onResident`, `filter`, `learningFilter`, `requestHeaders`, `beforeRequest` or `onNotice` that is not a function,
makes `createMemoryEvolution` throw as soon as it is called: in the host's own code when it embeds
Pi through the SDK, or while Pi imports a `pi.extensions` file, which Pi reports as a failed load in
the same way.

The policy lock covers the policy files, not the database. An agent that can write to the
store directory can still change `memory.sqlite` itself, so keep the directory outside what
the agent's tools may write, for example outside its working directory and sandbox mounts.

`/memory status` ends with a line saying the policy is set by the host, and its dreaming line
says automatic runs are disabled by the host when the host turned them off. A manual
`/memory dream` still runs, as it does with `enabled: false` in `dream.json`.

Standalone, the files are read as before: `recovery.json` and `locality.json` once when a
session opens the store, `dream.json` on every dreaming check.

## Where the digest goes

By default the recall digest for each prompt is appended to the system prompt
([why](design.md#why-the-digest-is-appended-to-systemprompt-not-a-prompt-section)). The digest changes on most
prompts, so a host that relies on prompt caching can take it instead:

```ts
export default createMemoryEvolution({
	stateDir,
	onDigest: async ({ text, ids, prompt, signal }) => {
		/* first drop the text placed for the last prompt */
		// ...any await...
		if (signal.aborted) return; // a newer prompt, a timeout or shutdown came first
		/* place text where the host wants it, without awaiting after the check */
	},
});
```

With `onDigest`, the system prompt is never changed. The callback runs once per prompt, before
the model call: `text` is exactly what would have been appended (undefined when nothing applies,
including for an empty prompt, so the host can drop an earlier digest), `ids` are the full ids of the records it
shows, `lines` has the same records in the same order, each as `{ id, line }` with the line of `text` it stands on
(without the line break), and `prompt` is the prompt it answers, as memory read it after `normalizePrompt`. When
recall itself fails, the callback still runs, with `text` undefined, no ids or lines and `failed: true`, and
the failure is reported as any other. The callback may be async: its promise is awaited
before the model call, inside Pi's `before_agent_start` event, which Pi awaits as it does for the
system-prompt digest. Every prompt waits for it, so keep it to placing the text and leave slow work
such as network calls out of it. A prompt waits at most 5 seconds: after that the turn goes on
without waiting, and `/memory status` counts the prompts that timed out. The callback itself is
not cancelled, so it can still finish after its turn has started or after the next prompt has
delivered a newer digest. `signal` tells it: it is aborted once the digest is no longer the one to
place, when the wait runs out, the next prompt starts (empty or not) or the session shuts down. A
callback that awaits anything drops the previous digest before it waits, so that a wait that runs out does not send
the last prompt's digest with this one, and checks `signal` before it places the text, as above. `seq` counts the
digests up by one, starting at 1 each time the extension is loaded (a new session, or a `/reload`
within one), so it orders the digests of one load only; `signal` alone decides whether to place one. Shutdown also ends
the wait at once.

Where the text goes is up to the host. A handler of Pi's `context` event can add it to the messages of
the coming model call: that leaves the system prompt alone, and Pi does not write it to the session
file. Do not join it to the person's own message: learning would read it as their words, unless the
host's `normalizePrompt` takes it out again. If the callback throws or its promise rejects, the turn
goes on without memory, and `/memory status` counts it. `memory_recall` answers as a tool result and
is not affected by the callback.

In an embedded extension, each line of the digest and of `memory_recall` has an `evidence` label
that starts with the record's provenance (a standalone install shows the stored basis instead):
`stated` (the user said it), `inferred` (concluded from a session summary), `observed` (from a
tool result), `corrected` (the user corrected it) or `unknown`, then how it was extracted, as in
`inferred/local` or `stated/model` (the user said it, and a learning model wrote it down). A host
that shows the digest can mark inferred lines from it without a lookup.

## Where the resident block goes

The [resident block](dreaming.md#phase-3--habits) is a few lines of the person's profile that stand in front of every
session. By default it goes into the system prompt. A host that keeps the system prompt fixed takes
it with `onResident`:

```ts
let block: string | undefined, digest: string | undefined;
const memory = createMemoryEvolution({
	stateDir,
	policy: { dream: { enabled: true, habits: true, resident: true } },
	onResident: ({ text }) => { block = text; }, // nothing is awaited, so neither can be late
	onDigest: ({ text }) => { digest = text; },
});
export default async function (pi) {
	await memory(pi);
	const message = (content) => content ? [{ role: 'custom', customType: 'memory', content, display: false, timestamp: Date.now() }] : [];
	// The block rarely changes, so it stands before the conversation and stays cached; the digest comes last.
	pi.on('context', (event) => ({ messages: [...message(block), ...event.messages, ...message(digest)] }));
}
```

The person's own words decide what is in it: a habit they said outright as soon as it is in the profile, an inferred one
only once they have said it again since it joined the profile, in a session of a later day, at the version that
counts it ([the rule](dreaming.md#phase-3--habits)). A host that had `resident` on before 0.16.0 sees the inferred
lines that have not been said again leave the block when it upgrades, and come back once they are.

A line said outright ends with the day the person last said it, `(stated 2026-12-30)` in UTC, or with the time as well where
another one is of the same day. A line that applies in this project only has `this project, ` in front, `(this project, inferred)`
too, and the header says that of two lines which contradict each other that one holds, and otherwise the newer stated one. Up to
0.16.1 the labels were `(stated)` and `(inferred)`, under a header without that sentence. Take `text` as it is: a host that takes the block out of what
it stored itself has to know both wordings. Memory does, where the block comes back to it in a person's message.

The block needs all three settings of `policy.dream`: `habits` and `resident` turn it on, and
`enabled` lets dreaming build the profile it shows. With any other setting `onResident` is still
called, with `text` undefined. A host that gives `onDigest` and no `onResident` has no block at all, whatever
`resident` says: the dream then marks no habit as shown and the probe stays idle.

`onResident` runs once per prompt, an empty one included, before `onDigest`:

| Field | Meaning |
|---|---|
| `text` | what a standalone install puts in the system prompt, with its header; undefined when there is no block now, so drop the one placed before |
| `hash` | the text's fingerprint: the same for the same text, in another session or after a restart too |
| `lines` | one entry a line, in order: `id` of the habit record, `line`, and `basis`, `"explicit"` (the person said it outright) or `"inferred"` (from their sessions) |
| `signal` | the same signal as this prompt's digest has |

Each call gives the block as it is to stand now, not what changed, so a host that missed one is right again at
the next prompt. The block is put together at a session's first prompt. Within the session lines only
leave it: one the person forgets, corrects, undoes or, said outright, has since said otherwise is gone at the next prompt. The host's `filter` is asked
about each line on every prompt, and a line it hides comes back when it no longer does. A new
version of the profile and the [probe](dreaming.md#phase-3--habits) show from the next session on. When the
block cannot be read, `text` is undefined for that prompt, because an earlier text may hold a line the
person has just turned down, and `/memory status` counts it.

A prompt waits for both callbacks together, at most 5 seconds in all. One that is late or throws does
not stop the turn or the other callback, and `/memory status` counts both cases for each. With `onResident` and no `onDigest`, the digest still
goes into the system prompt and the block goes to the host.

What the host has to do:

- In a callback that awaits anything, first drop the block placed for the last prompt, and check `signal`
  before placing the new one. If the wait runs out, that prompt goes without a block. Keeping the last
  one would save the prompt cache, but it may hold a line the person has just turned down.
- Place the text it is given, in the same place each time and as it is. The lines handed over are not said
  again in the digest, and count as shown to the agent in that session, whether or not the host placed them.
- Keep it out of the session file, as the `context` handler above does.
- Keep it out of the person's own message. If it is joined to one all the same, memory recognizes the
  block and leaves it out before it reads the message, so a line does not become the person's own words. A wrapper around
  it is the host's to remove, in `normalizePrompt`.
- Tell its users: in a session that showed the block, what they typed is kept in the store until the
  summary of that session is learned from, to tell their words from an echo of the block
  ([dreaming](dreaming.md#phase-3--habits)).

## Filtering what the agent sees

```ts
export default createMemoryEvolution({
	stateDir,
	filter: (memory, use) => memory.kind !== 'fact' || use === 'recall',
});
```

`filter` is called for each active record (not forgotten or conflicted ones, which the agent is
never shown) before recall ranks them, with `use` set to `"digest"`
for the automatic digest and `"recall"` for `memory_recall`; it is not called at all when there is
nothing to search for: an empty prompt, a prompt with no searchable words and no earlier topic in
the session to follow up on (a bare "continue" picks up the previous prompt's topic, and the filter
is then called), a prompt that only switches topic (such as "new topic"), which drops the earlier
one, or a recall query with no searchable words. A record it does not return `true`
for, including when it throws, is treated as absent for that use: it is not shown and does not
take a place another record could have had. The filter must be synchronous: a promise is not
`true`, so each record the filter returns a promise for is hidden (an async filter hides
everything), and the extension then warns once (`host_error`, with
[`onNotice`](#what-memory-tells-the-person)) and says so in `/memory status`. The filter can only remove records; it cannot add or
change one (it receives a frozen copy of each record, the same object again until the store
next changes), and filtering changes nothing in the store.
`/memory explain` reports how many records the filter hid from the last automatic recall as
`hostHiddenRecords`, counted over the active records of the whole store, not only records that
matched the prompt. The field is left out when the prompt gave memory nothing to search for (an
empty prompt, one with no searchable words and no earlier topic in the session to follow up on, or
one that only switches topic),
because the filter was not asked then. `/memory` commands are the user's own view
and are not filtered; a host that does not want the agent's user to see a record should not expose
those commands for that user ([`commands: false`](#doing-without-the-memory-command)).

The filter governs what the agent sees, not what the background learning and dreaming models
read. Those still work over the whole store, and dreaming may merge a hidden record with a
visible one from the same origin into a new record with a new id, which the filter then judges
on its own. A habit dreaming writes from several records is a record of its own the same way, and
the filter judges it without its records. One habit call reads one owner's records: the members
of a store are never sent together or counted together. For learning a host can say more
([below](#what-learning-may-send)). A host that must keep a record away from
every model should keep it in another store.

### What learning may send

```ts
const mayBeShown = (memory) => !memory.content.includes('Falcon');
export default createMemoryEvolution({ stateDir, filter: mayBeShown, learningFilter: mayBeShown });
```

A learning request holds what is being learned from (a statement, a summary, a tool result) and beside it at most
32 records it may correct, chosen by the words they share (never a habit). `learningFilter` is asked about each active record before
such a request, and one it does not return `true` for, including when it throws or returns a promise, is not
in it. With [`beforeRequest`](#asking-before-a-background-call) set it is asked again once that has let the call
go, and the second answer counts. It is an option of its own, not a third `use` of `filter`: what a host's
`filter` answers was never meant for this.

- A record kept out is not corrected by what is learned. Something newer the person said about it becomes a record
  beside it, and the old one stays until the person or the host changes it. A tool result that could only have updated records kept out is
  dropped without a call.
- It is about the records, not about what is being learned from: that goes as it was captured
  ([`normalizePrompt`](#routing-markers-in-messages) and [`learnFrom`](#learning-only-from-a-point-in-time) decide what is captured).
- **It covers learning only.** Dreaming merges records and finds habits in them, and sends any of them without
  asking. A host that keeps records from the background model altogether also leaves dreaming off
  (`policy: { dream: { enabled: false } }`).

## What memory tells the person

Memory now and then says something nobody asked for: that dreaming changed the person's profile or
tidied records, that learning failed or stands paused, that a background call used another model. A
standalone install says it in Pi's UI. A host that does not pass Pi's notifications on would lose it, because
what was said once is not said again. It takes the notices itself instead:

```ts
export default createMemoryEvolution({
	stateDir,
	onNotice: async (notice) => {
		if (notice.kind === 'host_error') { log.error(notice.text); return; }   // our own bug, not the member's news
		await inbox.upsert(notice.id, notice);   // a rejection means: not received
	},
});
```

With `onNotice` none of these goes to Pi's UI, and it makes no difference whether there is one. The replies to a
person's own `/memory` command are not notices and stay where they are.

| Field | Meaning |
|---|---|
| `id` | the same when the same notice is given again, so a host can drop one it already has |
| `kind` | `profile`, `dream`, `learning_failed`, `learning_paused`, `fallback`, `fallback_remote` or `host_error`, below |
| `level` | `"info"` or `"warning"` |
| `text` | the notice for a person to read, in English, with recognized secrets taken out |
| `ids` | for `profile` and `dream`, the records it is about; empty for the others |
| `changes` | for `profile`, each change to the profile, oldest first per place, for a host that words it itself |
| `runId` | for `dream`, the run, which the admin's `undoDream(runId)` takes back |
| `sourceId` | the captured source learning was at, when there is one |

| `kind` | When |
|---|---|
| `profile` | at the first prompt of the next session it applies to, after dreaming changed the person's habits ([being told](dreaming.md#phase-3--habits)) |
| `dream` | when an automatic run that changed records ends |
| `learning_failed` | when learning from a source failed; it tries again by itself. Not for one at rest that fails again: `learning_paused` has told of it. Without a `sourceId`, when another memory operation did, such as opening the store, or when no model has answered about habits in 2 automatic dreams in a row ([dreaming](dreaming.md#phase-3--habits)). Nothing stored is lost |
| `learning_paused` | when some sources have failed often enough to rest longer each time before they are tried again, by themselves: at a session's first prompt, and when more join them during a session |
| `fallback` | when a background call used another model than the session's |
| `fallback_remote` | just before learning or dreaming sends its input from a local model to a hosted one that `fallbackModels` does not list ([recovery](recovery.md)) |
| `host_error` | once per load, when the host's own code is wrong: its `filter`, `learningFilter` or `requestHeaders` returned a promise, or its `learnFrom` gave no usable time. For the host's developer, not for the person |

Each entry of `changes` has `applies` (`"global"`, or a project's path), `version` (missing for a
change made between two versions), `eventIds`, and five lists of record ids: `added`, `removed`,
`moved`, `rebased` (now resting on the person's own words) and `replaced` (of `removed`, those a new habit took the
place of). The text says at most the 3 newest changes per place and counts the rest; `changes` has them all. To take a
version back, call the admin's [`undoProfile(version, { applies })`](#a-members-profile). To take back a change made between
versions, `undo` each of its `eventIds`: there is one for each scope it was filed in, so a host with one
`scope` has one. A habit and the one that took its place come back together, so the event of the other may then
answer that it is already undone.

**Received, or given again.** Nothing waits for `onNotice`: the prompt and the model call go on. A notice is received
when the call returns, or its promise fulfils, within 5 seconds with anything but `false`. One that throws, rejects,
returns `false` or answers later is not, and `/memory status` counts it. Then:

- a `profile` change, a `dream`'s result (the 20 newest runs) and `learning_paused` are given again at the first prompt of the
  next session, until they are received. Within one session they are not repeated. A change or a run the person has
  undone meanwhile is left out;
- the others are given again when they happen again, as they are about that moment. The one about habits comes
  after each further dream without an answer, under the same `id`, until it is received, and then not again before
  habits have been answered once.

What was received is not given again, except that a source which still could not be learned is told of once more after 90 days. A failure or a fallback that goes on happening is told once an hour at most, each
hour under a new `id`; that no call to a model gets through (`auth`, `quota`, `rate_limit`, `provider`) once a day, whichever source finds out. The same notice can still come twice, when two processes start a session together, or when the host's yes came
too late or as the session closed: compare the `id`. A `profile` notice that has gained a newer change since is
another notice, with another `id`.

`onNotice` runs in the middle of a prompt or of background work, so it should hand the notice over and return.
The text of a `profile` notice quotes habits, whatever the host's `filter` hides from the agent: it is for the person,
like the `/memory` commands. It names `/memory` commands unless the host turned them off, and leaves out the line a
standalone install ends with, which names this project's issue tracker.

## Doing without the /memory command

```ts
export default createMemoryEvolution({ stateDir, commands: false });
```

The `/memory` command can correct, forget, import, export and back up, and what it does does not pass through the host. A host
with its own page for all that sets `commands: false`: the command is not registered, and no notice or
`memory_recall` error names it. The `memory_recall` tool stays. The host's page uses the
[admin interface](#managing-a-users-memory-from-the-host). The default is `true`.

Without the command `/memory status` is not there either; the counts this page says it shows are in the admin's
[`status()`](#how-the-memory-is-doing).

## Telling background calls apart

```ts
export default createMemoryEvolution({
	stateDir,
	scope: memberId,
	requestHeaders: (purpose, call) => ({ 'X-Memory-Purpose': purpose, 'X-Memory-Member': call.scope ?? '', 'X-Memory-Session': call.sessionId ?? '' }),
});
```

Learning and dreaming make their own model calls in the background, through the same provider
and credentials as the user's turns. `requestHeaders` adds HTTP headers to those calls only, so a
gateway or billing system can count them separately. It is called once per call, with `purpose`
set to `"learning"` or `"dreaming"` and `call` saying whose call it is: `sessionId`, the Pi session
making it; `scope`, the host's own `scope` when it set one; and for learning `sourceId`, the
captured summary, message or tool result being learned from. Learning can run for a source an
earlier session captured (after a restart); its `sourceId` then names that session, while
`sessionId` is the one making the call. Each attempt is tagged, including a retry or a stand-in
model after a failure. The user's own turns never carry these headers.

A tag only adds a header. Names reserved for credentials, a provider's or gateway's session and
routing, framing or a provider's own protocol are dropped, whatever their case, and named in
`/memory status`: `Authorization`, `Cookie`, `Host`, `Content-Length`, `Content-Type`,
`Transfer-Encoding`, `User-Agent`, `X-API-Key`, `api-key`, `session_id`, `X-Session-Id` and the
others in `RESERVED_HEADERS`, and any name starting with one of `RESERVED_HEADER_PREFIXES`, such as
`anthropic-`, `openai-`, `x-goog-`, `x-vertex-ai-` (Vertex AI's request type, which decides
whether a call is billed pay-as-you-go or against provisioned throughput), `cf-aig-`, `x-amz-`, `x-amzn-`, `amz-sdk-` (the AWS SDK's retry headers, which it signs:
a second field of the same name would break the signature of every Bedrock call), `typesafe-`, `copilot-`,
`x-openrouter-`, `x-opencode-` and `nvcf-` (NVIDIA's `NVCF-POLL-SECONDS`, which decides when a
call answers with a 202 to poll instead of the reply) (`isReservedHeader(name)` tells whether a name
is one).
Protocol names that would decide the call are reserved too: Google's `X-Server-Timeout` (the
server-side deadline), `Idempotency-Key` (a gateway may replay one cached answer for a reused
key) and `X-HTTP-Method-Override` with its spellings `X-HTTP-Method` and `X-Method-Override`
(Google's front end then treats the POST as another method, and every Gemini call fails). So is `HTTP2-Settings`, a connection header HTTP/2 refuses: Bedrock's SDK speaks HTTP/2, and
such a tag would fail every call. A
reserved name is named in status even when its value is not a valid header value. The list was
checked against the headers the provider SDKs of Pi 1.9 set, including Azure OpenAI's `api-key`
and the AWS SDK's `amz-sdk-request` and `amz-sdk-invocation-id`. Tags go out with lower-case names,
so an SDK that sets a header of the same name itself replaces the tag rather than sending it twice; a
later Pi can add one, so a host still keeps to its own prefix. That list is what protects the provider's credentials: the provider SDK sets the API
key and some headers of its own after the tags are added, and a caller's header of the same name
would replace them. The tags are added after Pi has assembled its own headers (Pi's session
headers, the model's headers from `models.json`), and a name already there is left as it was: the
tag is skipped and `/memory status` says so. A host's own prefix such as `X-Memory-` is the safe
choice. A name given twice in different cases is sent once, with the last value.
Entries that are not valid header names or values are dropped (a value must be
plain ASCII, so percent-encode anything else, such as an accented name or Chinese text: the AWS SDK
signs a value as UTF-8 while Node sends Latin-1 one byte a character, so on Bedrock `café` would fail
the call). Spaces and tabs at either end of a value
are trimmed, as fetch trims them: HTTP/2 refuses such a value, and on Bedrock it would fail the call.
A value longer than 1024 characters (`MAX_TAG_VALUE_LENGTH`) is dropped too, and so is any tag that would take one call's tags past 4096 characters, names
and values counted (`MAX_TAGS_LENGTH`), in the order the function returned them: servers refuse a
request with headers that large, and a tag must not make the call fail. `/memory status` names
the tags dropped for length. The function must be synchronous: if it
throws, or returns a promise, the call goes out untagged, so tagging never stops learning; a
promise also raises a warning once and a line in `/memory status`.

The same headers go to whichever provider serves the call, including a fallback model on another
provider, so put no secret in them unless `crossProviderFallback` is off. From Pi 1.8, which has
`pi.appendUsage`, each call is also recorded as a session usage entry of kind `memory-evolution`.
Before Pi 1.8 background calls do not appear in the session's totals at all, and these headers are
the only way a gateway can attribute them.

## Asking before a background call

```ts
export default createMemoryEvolution({
	stateDir,
	beforeRequest: async (model, ctx, call) => {
		if (call.purpose === 'dreaming' && !offPeak()) return false;
		await assertWithinBudget(call.scope, model.provider); // a throw holds the call back too
	},
});
```

Learning and dreaming go through Pi's model registry, which raises none of the events (`before_provider_headers`
and the like) a host may check the user's own turns in. `beforeRequest` is asked before each of their model calls, with the `model` the call would go
to, the session's `ctx`, and `call`: the `purpose`, `"learning"` or `"dreaming"`, and `sessionId`, `scope` and
`sourceId` as for [`requestHeaders`](#telling-background-calls-apart). It may be async and has 30 seconds
(`BEFORE_REQUEST_TIMEOUT_MS`). **The call is not sent when it returns `false`, throws, rejects or does not answer in time**;
anything else lets it go. The user's own turn never waits for it.

It is asked only about a call that could go out now, by the extension's own limits, and before the call is counted. The
one exception is an automatic dream, which is asked about before it begins (below): whether it needs a call, and
whether this hour has one left, is not known yet. A yes is for that one call, which can still come to nothing: a second process may have learned from the source meanwhile. A retry and a
stand-in for a model that failed are calls of their own, asked about with their own `model`.

**A call held back is not a failure.** Nothing in the store changes: no attempt, no failed model, nothing
against the hourly ceiling, and the person is told nothing.

- After it, this process neither asks nor makes background calls for 15 minutes (`REFUSED_PAUSE_MS`), learning
  or dreaming, and tries no other model instead. Then it asks again. The pause is not stored, so a Pi started
  meanwhile asks at once.
- What the person starts, with `/memory evolve` or `/memory dream`, is asked about there and then, pause or not. The
  command says when it was held back; a yes also ends the pause.
- **There is no limit to how often a call may be held back.** What waits to be learned from stays until it is
  learned from, or until [`erase()`](#erasing-a-users-memory). The one exception holds without this option too: when the person or the host
  forgets or corrects a record, a waiting message or summary goes out without the lines that repeat its text or
  [recognisably say it](#what-a-single-forget-keeps-out), so that it is not learned again, and is dropped when nothing else is in it. A
  call that had been sent the text is called off, and the source waits again. Up to 0.16.1 such a source was dropped whole.
- An automatic dream is asked about before it begins. Held back, it has not run and stays due. When a later
  call of a run is held back, the run ends: what it did stays, and the rest waits for the next, which needs nothing new to begin
  ([when it is due](dreaming.md#trigger)).

A host that holds calls back for long should look at [`status()`](#how-the-memory-is-doing): `learning.oldestWaitingAt` is the time of
the oldest source still waiting, and `host.counts` says how often calls were held back and when last.

## Managing a user's memory from the host

```ts
import { openMemoryAdmin } from 'pi-memory-evolution';

const admin = openMemoryAdmin({ stateDir, policy });  // the user's store and policy; no scope (below)
try {
	const records = admin.list();             // JSON-safe objects, newest change first
	const one = admin.get(records[0].id);     // plus evidence, quality and history
	const { eventId } = admin.forget(one.id);
	admin.undo(eventId);
} finally { admin.close(); }
```

The admin interface is for a host's own settings page: the same operations as `/memory`,
returning plain objects instead of text. It runs no model, reads none of the policy files, and
is safe to open beside a running Pi on the same store, the way two Pi processes share one. It
never imports a legacy ledger. A store that does not exist yet is an error (`MemoryAdminError`),
so a mistyped directory is not shown as a user with no memories; pass `create: true` to open an
empty one. `policy` takes the same value as the extension's and is checked the same way (`status()` goes by it); a
relative `stateDir` is resolved against the current directory. A host process outside Pi imports
it by the same name ([below](#importing-the-package)).

| Method | Returns |
|---|---|
| `list({ scope?, include? })` | records; forgotten ones only with `include: "all"` |
| `search(query, limit?)` | the `/memory search` match, dormant records included |
| `get(id)` | one record with `history` (events that changed it, newest first) |
| `preferences()` | the preferences (records about the person rather than the work), not forgotten; habits in the person's profile are among them, but this is not the list of its members (`profile()` is) |
| `profile({ scope? })` | the members of the person's profile, as `/memory profile` lists them ([below](#a-members-profile)) |
| `undoProfile(version?, { scope?, applies? })` | `{ version, applies, eventIds, undone, skipped }`: one version of the profile taken back, as `/memory profile undo` |
| `conflicts()` | conflicted records and the records they contradict |
| `correct(id, content)`, `forget(id)` | `{ eventId, stillSaid, wentAlong }`: `stillSaid` has the `{ id, content }` of the records that may still say it, `wentAlong` of those that went with a member of the profile ([below](#what-a-single-forget-keeps-out)) |
| `pin(id)`, `unpin(id)` | `{ eventId }` |
| `confirm(id)` | `{ eventId }`, or `{ eventId: null }` when it was already confirmed |
| `conflict(id, otherId)` | `{ eventId }`: the user says two records contradict each other |
| `resolve(keepId)` | `{ eventId }`: `keepId` is right; the records it conflicts with are forgotten |
| `clear({ scope? })` | `{ eventIds, forgotten }`: every record forgotten, one event per scope |
| `erase()` | `{ at, memories, events, sources, scrubbed, files }`: the whole memory gone for good ([below](#erasing-a-users-memory)) |
| `status()` | how learning, model calls, dreaming and the host's callbacks are doing, without any text ([below](#how-the-memory-is-doing)) |
| `undo(eventId)` | `{ eventId, skipped }`: reverts one event, including one the automatic loop recorded; `skipped` is empty but for a change to the profile ([below](#a-members-profile)) |
| `exportData()` | every record, the whole history and the state of each source as one object, content filtered as `/memory show` does |
| `export(target?)` | the same object in a private JSON file, as `/memory export` |
| `dreamRuns(limit?)`, `undoDream(runId?)` | dreaming's run log and its undo |
| `disownedSessions()`, `disownSessions(sessions)`, `reownSessions(sessions)` | sessions marked not the person's, as `/memory notmine --session`: no habit counts them; `{ changed, skipped }` |

Each record carries `provenance`, read from its evidence: `stated` (the user said it),
`inferred` (taken from a summary of the work), `observed` (a tool result showed it),
`corrected` (set by hand) or `unknown` (written before evidence was recorded, which does not
mean verified). `quality` gives the numbers recall ranks by: `freshness`, `dormant`, `aging`,
`confirmedAt` and the combined `factor`. Content passes the same secret filter as
`/memory show`. A `stated` record came from the user's own message; when its `evidence.method` is
`model`, a model extracted and worded it from that message, so a page can show that.
`learnedAt` is when the evidence behind the current text was recorded, and `evidence.sourceId`
names the summary, message or tool result it came from. Provenance is where a claim came from and
does not change when the user agrees with it: `userConfirmed` says that, after `confirm`, a
resolved conflict or `/memory feedback <id> accurate`. A `correct` is the user's own text, with
provenance `corrected` and confidence 1, and starts with `userConfirmed` false until the user
confirms that text too. `confirm` records that assessment and nothing more: it does not take a
conflicted record out of its conflict (that is `resolve`) and does not lift a block an undo kept on
its words, so a record brought back by an undo and then confirmed is still not learned again as a
new record.

`quality.confidence` (0 to 1) is how far a record can be believed apart from its age, in the same
order learning uses to decide what may replace what: a hand correction 1, the user's own
statement of a preference or decision and a tool observation of progress 0.9, the user's own
statement of a fact 0.75, a claim inferred from a summary 0.6, no evidence 0.4. The user's
confirmation raises it to at least 0.95, a conflict caps it at 0.5 and feedback that it is wrong
at 0.1. It is for display; recall ranks by `factor`, which counts age as well. Staleness is
`freshness`, `aging` and `dormant`.

A record becomes `conflicted` when learning meets a weaker statement that contradicts a stronger
one (the weaker one is held back), when the user marks two records with `conflict`, or when
feedback says it is wrong. In the stored record, only the conflicted side carries the list: the
held-back record's `conflictsWith` names the one it contradicts, which stays active and stores
nothing. The admin view shows the pair both ways round, so that active record lists the held-back
one too. A record marked wrong by feedback stores no list of its own. Conflicted records are not injected or
recalled. `resolve(keepId)` is the user's answer: the kept record is confirmed and the others are
forgotten, with any other record in the scope that holds the same text, and kept from being
learned again, in one event `undo` reverts as a whole. Marking two records with `conflict` keeps
both texts from being learned again while the answer is open (not a text another active record
still holds); `resolve` (here or through
`/memory resolve`) lifts that for the kept text, unless a record in the scope with other words
still rejects it (an undo or a correction that took those words out of it), other than a record
the same answer rules out. Another conflicted
record holding the kept words is forgotten with the losing side. That holds
for a pinned partner too: pinning keeps a record in every digest, it does not exempt it from the
user's answer. Records from an older release have no `conflictsWith`; resolving one of those
confirms it alone, like `/memory resolve`.

A record may be held back against more than one other (up to eight). Resolving, correcting or
forgetting a record removes it from the lists of the records that named it; those stay conflicted
and wait for their own answer. One whose list is then empty has no partner left: `resolve` on it
confirms it alone. A record that becomes conflicted again later starts a new list, so a partner
from an earlier, settled conflict is never put at stake. That holds for lists this release writes; a
store an older release also writes to can hold a list that release did not keep up to date, so a
host that shares a store with one checks the partners `get` shows before `resolve`. Being taken
off a list does not restart a record's 30-day wait as a conflict. When learning, dreaming or
`/memory versions` replaces a partner with a successor (`supersededBy`), the lists that named it
name the successor instead, in the same event, so the held-back record still waits on the claim
it contradicts and `resolve` settles that claim.

`undo` gives each record of the event its earlier state back and keeps the text the event brought
in, or brought back from forgotten, from being learned again. Text the event itself kept from being
learned (a forget, a correction, a clear, the losing side of a settled conflict) stays that way. Here as everywhere, the
person saying it again lifts that ([below](#what-a-single-forget-keeps-out)).
Text a record already had and kept (a record kept when a conflict was settled, pinned, or only
taken off a list) is not blocked by the undo, except that a record put back in a conflict is
blocked again, as it was while the conflict was open, unless an active record holds the same
words; one an undo takes out of a conflict with its words unchanged has its block lifted, as
`resolve` lifts it, unless the state it gets back already rejected its own words. Each undo keeps
the block changes it made, so undoing an undo (a redo) is its exact inverse: the records get back
the state that undo replaced and its blocks are taken back, exactly as they were. Undoing the redo
in turn ends exactly where the first undo did. Other records may change between an undo and its
redo. A redo always keeps a block a record now rejects. When a record in the undo's scope changed
since the undo (a captured message changes none), a redo that would block again words another active record now
holds, with nothing rejecting them, is refused as "Memory changed since this event" (mark the
record again instead, which handles the twin), and a block the redo leaves with no reason (an
active record holds the words, none rejects them, none is conflicted over them) is lifted. An undo that forgets a record
does not take it off the lists of records held back against it; those lists skip forgotten records,
so `resolve` on such a record confirms it alone, and redoing the undone event makes the list whole
again. A record an undo brings back from a forget, a correction or a clear is shown
and recalled again, but its words stay kept from being learned again as a new record: the undo
brings the record back, not the learning that was stopped.

One admin works on the whole store, every scope in it: `list`, `profile` and `clear` take a scope, but `get`,
`correct`, `forget`, `undo` and the dream calls act on any id they are given. That is the admin a
host with one store per user opens, also when it gives the extension a `scope`
([above](#one-capture-origin-per-user)): records the store learned before the host set its scope
keep their working-directory or `legacy` origin and are still recalled, so only an admin without a
scope lists them and clears them. A `forget` or `clear` there holds for that user in every session,
since with a `scope` a blocked text is blocked in the whole store. A host that keeps several
projects in one store and acts for one of them opens the admin with that scope,
`openMemoryAdmin({ stateDir, scope })`. Then `list`, `search`, `clear` and the session marks see only that scope,
ids and event ids from another scope read as unknown, `profile` lists only habits filed in it, `undoProfile`
refuses a version that also changed records elsewhere, and the store-wide `export`, `exportData`, `status`,
`undoDream` and `erase` throw. `dreamRuns` stays store-wide; it returns run times, counts, cost, models and failure
codes, not record text. Without `scope` nothing changes.

`clear` is `forget` for every record, and a new start: nothing said before it that is still waiting is learned from, and a
conversation from before does not bring the records back, nor what they had replaced. One that begins later may teach
any of it again. `undo` brings the records back, not the learning that was stopped. For a fresh start, `erase()` instead.

A refused operation (an unknown id, a correction that is too short or too long, an undo of a
record that changed since) throws `MemoryAdminError` with a message that can be shown to the
user. `forget` and `clear` retire records; the text stays in history and backups.

The host `filter` does not apply here: this is the host's own view.

### What a single forget keeps out

A `forget` or a `correct` takes the one record, and the exact copies of it in its origin. Others there may say the same in other words. They
stay as they are, and `stillSaid` names them, the closest first: records in use that share most of its words. After a correction
only those that are closer to the old wording than to the new, or say the opposite of it. It is empty when there are none. Show them to the person and let them
choose: some are about something next to it, or say the opposite. One in entirely other words is not found.

On a member of the person's profile they take the records it rests on that say the same too, in every project it holds in
([dreaming](dreaming.md#phase-3--habits)). `wentAlong` names them: tell the person, who named only the one. `undo(eventId)` brings all of them
back, with one event for each scope. An admin opened with a `scope` takes only those of its own, and refuses an undo that
would change records elsewhere.

`forget`, `correct` and the undo of something learned block the text itself, until the person says it again. Conversations still
hold it, though, and the next summary says it again in other words. So in the summaries, and the
[ends of sessions](usage.md#local-storage-and-provenance), the lines that
recognisably say it again are left out: when the summary is filed, and once more before one that waited is sent to
the learning model. So they are in a message of the person's from before the forget that is learned from only after it. The rest
is learned from as always. A line is recognised by the words, numbers and aliases it
shares with the record ([design](design.md#what-a-summary-may-not-teach-again)). No model is asked, so it is **not a guarantee**:

- A line in entirely other words can slip through and be learned.
- A line next to it on the same subject can be left out with it, and so is what is indented under a line that goes. In a
  conversation that began after the forget only a line with most of the record's words is, which can be one about the same
  thing with another name.
- **Only the user brings it back**, by saying it after the forget: in a message that
  is [learned from](usage.md#what-happens-automatically) ("remember", "from now on", "always"), or in passing ("back to npm"), and then the
  summary of that conversation may say it too. A question or a remark on the same subject does not count. A new conversation in which they do not say it does not teach it again.
- After [`clear()`](#managing-a-users-memory-from-the-host) a conversation that begins later may teach all of it again.

A line of the person's profile that they forget, correct or undo leaves the profile at once, and only their saying it
outright again brings it back. For that to hold, **its text stays in the list of habits found so far, which goes to the
model with every call that looks for habits**, until `erase()`. New records that say it are filed under it there. Without
it on the list the model would find the habit in them anew, and it would be written back ([dreaming](dreaming.md#phase-3--habits)).

When nothing said before may come back, move [`learnFrom`](#learning-only-from-a-point-in-time) up to the time of the
forget, which holds for every summary filed from then on, or use [`erase()`](#erasing-a-users-memory).

### Erasing a user's memory

```ts
const { at, memories, scrubbed, files } = admin.erase();   // no undo: ask the user first
```

`erase()` empties the store for good: the records, the history, the profile and the habits under it, the sources
and what is waiting to be learned, dreaming's run log. It cannot be undone, and **asking the user first is the host's part**: there is
no question here, no `/memory` command for it and no tool the agent could call. When it throws, nothing was deleted.

- **It may run beside Pi.** A running Pi notices at its next event. From its next prompt on the digest and the block
  are empty (`onDigest` and `onResident` are given `text: undefined`), and `memory_recall` finds nothing. Learning or
  dreaming that was waiting for its model writes nothing any more, which is not reported as a failure. A
  [notice](#what-memory-tells-the-person) the host has not answered yet is void.
- **Old conversations do not bring it back.** Nothing said before `at` is learned again, whichever conversation is gone on with
  and however often it is compacted: the rules are those of [`learnFrom`](#learning-only-from-a-point-in-time). What the user says
  again afterwards is learned, also what they once had forgotten: the block on it is gone too.
- **What stays** is what model calls cost and which models are resting, or erasing would be a way around the call
  limits; no text, and nothing that tells what a call was about. The time of the erase stays, and `/memory status` and
  [`status()`](#how-the-memory-is-doing) show it. In the store of a standalone install the time its person was told
  about the resident block stays too. So do the hashes, with their times, of the newest 1,000 messages that other extensions or
  programs sent: a conversation from before that is gone on with must still not take their words for the person's.
- **`scrubbed`** says whether the database file is clean too. When it is `false`, another process was reading: the
  records are gone and nothing can read them back through memory, but old text may still be in free parts of the file.
  Whoever opens the store next cleans it, a Pi process or `openMemoryAdmin()`; `/memory status` says so until then.
  A second `erase()` does it as well, but also takes what was learned in the meantime.
- **`files`** lists the paths of the copies in the store's directory: backups, exports and old ledgers. They are files the user
  asked for, so they are left; delete them if the user means those too. Copies written elsewhere are not known here.
- **What it does not reach.** Requests already sent to a model cannot be called back. The conversations themselves, and
  what a host kept of the digest or the block in them, are the host's data.
- **Every process on the store must know about it.** One that runs 0.13.1 or an older release does not notice: it
  writes back what it has in hand and learns from old conversations. Upgrade them all before offering this.

Deleting the directory instead is safe only while no process is using it, and then
[`learnFrom`](#learning-only-from-a-point-in-time) has to be set to that time, or an old conversation brings it back.

### How the memory is doing

```ts
const { learning, calls, host } = openMemoryAdmin({ stateDir, policy }).status();   // the extension's policy
if (learning.paused || learning.lastFailure || host.counts.filterPromise) …
```

`status()` is what `/memory status` says about the store, as plain JSON for a page or for monitoring: numbers, times
(ISO), fixed codes and the host's own header names. It holds no text of a record, a message or an event, no id and no model's name.
`null` stands for never, or none.

| Field | What it says |
|---|---|
| `at` | when this was read |
| `learning.waiting`, `running`, `failed` | sources (a statement, a summary, a tool result) still to be learned from: not tried yet, being learned from now, or failed and tried again by itself |
| `learning.paused` | sources that failed too often or used up their calls or time: they rest, and are tried again by themselves, one call after each rest ([limits](recovery.md)). `/memory status` lists them with the next time, and `/memory evolve <source-id>` tries one at once |
| `learning.oldestWaitingAt` | the time of the oldest source that is `waiting` or `failed`; it stays until that source is learned from, or dropped because the user forgot or corrected all it says |
| `learning.lastLearnedAt` | when a source was last learned from, whether or not that changed a record |
| `learning.lastFailure` | `{ at, code }`: the latest failure of a source that is still not learned from, a `paused` one too. Codes: `timeout`, `rate_limit`, `quota`, `auth`, `invalid_output`, … as in `/memory status` |
| `learning.blocked` | `"legacy_import"` when a standalone Pi's import of old ledgers into this store failed or did not finish: a standalone Pi then learns nothing until `/memory import` repairs it. An embedded extension learns all the same |
| `calls.lastHour`, `perHour` | background model calls of learning and dreaming in the last hour, by every process, and their ceiling |
| `calls.lastDay`, `usdLastDay`, `usdPerDay` | the same for the last 24 hours, what they cost, and the ceiling (`null`: none). A call whose price is not known counts as 0 |
| `dreaming.lastRunAt` | when the last dream run began, a manual one too |
| `erased` | `{ at, scrubbed }` of the last [`erase()`](#erasing-a-users-memory) |
| `host.counts` | what went wrong with the host's own callbacks: `{ n, last }` by kind (below); a kind that never happened is not there |
| `host.droppedHeaders` | names of [request headers](#telling-background-calls-apart) that were not sent, at most 50 of each: `reserved`, already `present` in what Pi or the model sends, `tooLong` |

**Give it the extension's `policy`.** What is `paused` and where the ceilings are is a matter of the policy, which is not in the
store. Without it the defaults apply, and the numbers are not those of the running Pi.

**Is learning stuck?** `oldestWaitingAt` shows it without reading any content. But a source also waits while no Pi
runs for this user, so compare it with when they last used Pi: one that is still waiting hours into a session is stuck, one from the end of their last session is not.

`host.counts` is added up over every process since the store was made or last erased. A running extension
adds what is new when a turn ends and when the session closes, and writes nothing when nothing is. The kinds:

| Kind | Counted once per |
|---|---|
| `normalizePromptFailed` | reading of a message on which `normalizePrompt` threw or gave no string, so the default was used; a message is read several times |
| `filterPromise`, `filterFailed` | record for which `filter` returned a promise or threw, and which was hidden for it |
| `learningFilterPromise`, `learningFilterFailed` | record for which `learningFilter` returned a promise or threw, and each time it was asked: once for a request, twice when `beforeRequest` is set too |
| `beforeRequestRefused`, `beforeRequestFailed`, `beforeRequestTimeout` | background call [not sent](#asking-before-a-background-call), because `beforeRequest` returned `false`, threw or rejected, or did not answer in time |
| `requestHeadersPromise`, `requestHeadersFailed` | background call that went untagged, because `requestHeaders` returned a promise or threw |
| `onDigestTimeout`, `onDigestFailed`, `onResidentTimeout`, `onResidentFailed` | prompt that went on without the callback: it had not finished in time, or it threw or rejected |
| `blockUnread` | prompt whose resident block could not be read, so `onResident` was given none |
| `onNoticeMissed` | notice `onNotice` did not take |
| `learnFromFailed` | time `learnFrom` was asked and threw or gave no usable time, so nothing was kept for learning |

A later release may add fields and kinds, so read the ones you know and leave the rest.

### A member's profile

```ts
const members = admin.profile({ scope });                        // [{ id, content, basis, applies, … }]
admin.forget(members[0].id);                                     // takes this one habit out
const { undone, skipped } = admin.undoProfile(undefined, { scope });  // takes the newest version back, with all it changed
```

`profile()` lists the habits in the person's profile, what they said outright first, then those counted in most
sessions. Each has `id`, `content`, `basis` (`explicit`: said outright, or `inferred`: counted over several
sessions), `applies` (`"global"`, or the path of one project), `except` (when a `"global"` one does not hold in some projects, as the person
turned it down there: their paths; not from an admin bound to one scope), `scope` (where the record is filed), `since` (when it joined),
`version` (the one the profile had there when it joined or last moved), `sessions` (how many it was counted in),
`lastSaidAt` (null when not known) and `probing` (out of the [resident block](#where-the-resident-block-goes) for a while,
still in the profile). An inferred one whose `lastSaidAt` is not on a later day than its `since` is not in the block
yet, as it waits to be said again, unless the person kept it with an undo. With a `scope`, these are the members a session there has, the same as in `/memory profile`;
without, all in the store.

`version` is not a handle to the one habit. A version can bring several, and `undoProfile()` takes all of them back. What the person said
outright often joins between two versions, and so does a habit whose wording no model had checked in time for its version: it then carries the number of the version before it (0 before the first), and undoing
that version takes back the others and leaves it. So to take one habit out, `forget` it. To take back the change that brought it,
find the event in `get(id).history` whose `profile.added` holds its id, and `undo` that event; when it is a version's,
everything filed with it goes back too.

`undoProfile()` takes back the newest version that changed something, or the one given: what it added leaves, what
it removed or moved goes back. Versions are counted per owner and per place, so a number alone may not name one:

- a number that is found in more than one place needs `applies` (`"global"`, or the project's path);
- a store that holds the profiles of several owners needs a `scope` of the one meant. Each host `scope` is an owner; all
  projects of a store without one belong to the same owner.

Without them the call throws rather than guess. A record the person or a later version changed since is left as it
is and returned in `skipped`, as `{ id, why }`. When that is every record of the version, nothing is written, `eventIds` is empty and
the call does not throw; only a version that is not there does. Each of `eventIds` can be undone with `undo`, which
puts the version back. A change made between two versions (a new habit taking the place of an older one, for one)
is an event of its own, whose `profile.version` is the number of the version before it: `undo` takes it back, also with `skipped`, but throws when nothing of it can be undone.

A record that is or was a habit carries `habit` (the records it was counted from, how often and when last) and
`profile` (its entry as stored; a forgotten one may still have it), in every method that returns records. An event of
`get(id).history` that changed the profile has `kind` and `profile`, so a page can tell a version from a correction.

## Importing the package

The npm package holds the extension twice: as TypeScript source, which Pi loads when a person installs
the extension, and compiled to JavaScript with type declarations, which is what the name `pi-memory-evolution`
gives. So a host extension in Pi and a host process outside it import the same files, and neither
needs a TypeScript loader. Plain Node 22.19 or later will do:

```sh
npm install pi-memory-evolution
node --input-type=module -e "import { openMemoryAdmin } from 'pi-memory-evolution'; console.log(typeof openMemoryAdmin)"
```

- **Take it from npm.** The repository holds no compiled files, so in a Git install or a checkout the name cannot be
  imported until `npm ci --ignore-scripts && npm run compile` has run there. A standalone extension installed from Git is not affected.
- Outside Pi, `typebox` must be installed next to it, and for the types `@earendil-works/pi-coding-agent` too. Both are
  peer dependencies, which npm installs by default. A process that runs only the admin interface and needs no types can do
  without Pi: `npm install --legacy-peer-deps pi-memory-evolution typebox`. Inside Pi, Pi supplies both.
- The root entry is the only one, for the extension and the admin interface alike. A deep path such as
  `pi-memory-evolution/src/...` or `pi-memory-evolution/lib/...` cannot be imported.
