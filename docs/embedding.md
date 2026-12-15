# Embedding in a host application

Most users install this package as a Pi extension and never read this page. It is for an
application that runs Pi on behalf of its own users and wants each user to keep a memory
store of their own, with settings the application chooses rather than files the agent can
edit.

Without `createMemoryEvolution()` and its options, the extension behaves as before they existed:
the store lives under Pi's agent directory (or `PI_MEMORY_EVOLUTION_DIR`, which a standalone
install can also set, see [usage](usage.md#local-storage-and-provenance)), the optional
`recovery.json`, `locality.json` and `dream.json` files apply, and messages are read as typed.
One change from this release reaches every install, embedded or not: the digest and
`memory_recall` label each record's evidence by its provenance and method (such as
`inferred/local`) instead of its basis (`summary/local`), see [core quality](core-quality.md).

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
against the working directory of the Pi process, which changes with the project the user opens. Deleting a user's
directory erases their memory entirely; `/memory forget` retires a record but keeps it in
history.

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
that learned it. Two things follow from the origin. A forgotten or cleared record is blocked from
being learned again *within its origin*, and an update to a record only reaches records of the
same origin. A host that opens each conversation in its own working directory would therefore
see a forgotten record come back from the next conversation.

`scope` replaces the working directory with one fixed origin for everything this extension
learns, such as the user's account id: a forget then holds wherever the user's sessions run.
With a `scope`, a blocked text is blocked in the whole store, whatever origin it was forgotten
under, and a queued learning input of any origin that repeats it is cancelled, so a forget made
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

The host defaults are the standalone defaults with two exceptions, both off until the host
turns them on: `crossProviderFallback` is `false`, so learning uses only the active model and
`fallbackModels` is ignored, and `dream.enabled` is `false`, so dreaming runs only on a manual
`/memory dream`. A host that wants fallback to approved models only sets
`crossProviderFallback: true` with a `fallbackModels` allowlist
([recovery](recovery.md#optional-configuration)).

An invalid `policy`, `scope` or `normalizePrompt` throws when the extension loads. Pi reports
that on stderr and runs the session without memory, so a host should check its startup output
rather than expect a crash; it never runs with a policy it did not intend. Options that are not an
object, an unknown option, or an `onDigest` or `filter` that is not a function, makes
`createMemoryEvolution` throw as soon as it is called: in the host's own code when it embeds Pi
through the SDK, or while Pi imports a `pi.extensions` file, which Pi reports as a failed load in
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
		// ...any await...
		if (signal.aborted) return; // a newer prompt, a timeout or shutdown came first
		/* place text where the host wants it, without awaiting after the check */
	},
});
```

With `onDigest`, the system prompt is never changed. The callback runs once per prompt, before
the model call: `text` is exactly what would have been appended (undefined when nothing applies,
including for an empty prompt, so the host can drop an earlier digest), `ids` are the full ids of the records it
shows, and `prompt` is the prompt it answers, as memory read it after `normalizePrompt`. When
recall itself fails, the callback still runs, with `text` undefined, no ids and `failed: true`, and
the failure is reported as any other. The callback may be async: its promise is awaited
before the model call, inside Pi's `before_agent_start` event, which Pi awaits as it does for the
system-prompt digest. Every prompt waits for it, so keep it to placing the text and leave slow work
such as network calls out of it. A prompt waits at most 5 seconds: after that the turn goes on
without waiting, and `/memory status` counts the prompts that timed out. The callback itself is
not cancelled, so it can still finish after its turn has started or after the next prompt has
delivered a newer digest. `signal` tells it: it is aborted once the digest is no longer the one to
place, when the wait runs out, the next prompt starts (empty or not) or the session shuts down. A
callback that awaits anything checks it before it places the text, as above. `seq` counts the
digests up by one, starting at 1 each time the extension is loaded (a new session, or a `/reload`
within one), so it orders the digests of one load only; `signal` alone decides whether to place one. Shutdown also ends
the wait at once.

Each line of the digest has an `evidence` label that starts with the record's provenance:
`stated` (the user said it), `inferred` (concluded from a session summary), `observed` (from a
tool result), `corrected` (the user corrected it) or `unknown`, then how it was extracted, as in
`inferred/local` or `stated/model` (the user said it, and a learning model wrote it down). A host
that shows the digest can mark inferred lines from it without a lookup. Where the text goes is up to the host; if the callback throws or its
promise rejects, the turn goes on without memory. `memory_recall` answers as a tool
result and is not affected.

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
everything), and the extension then warns once and says so in
`/memory status`. The filter can only remove records; it cannot add or
change one (it receives a frozen copy of each record, the same object again until the store
next changes), and filtering changes nothing in the store.
`/memory explain` reports how many records the filter hid from the last automatic recall as
`hostHiddenRecords`, counted over the active records of the whole store, not only records that
matched the prompt. The field is left out when the prompt gave memory nothing to search for (an
empty prompt, one with no searchable words and no earlier topic in the session to follow up on, or
one that only switches topic),
because the filter was not asked then. `/memory` commands are the user's own view
and are not filtered; a host that does not want the agent's user to see a record should not expose
those commands for that user.

The filter governs what the agent sees, not what the background learning and dreaming models
read. Those still work over the whole store, and dreaming may merge a hidden record with a
visible one from the same origin into a new record with a new id, which the filter then judges
on its own. A host that must keep a record away from every model should keep it in another
store.

## Loading the package outside Pi

The package ships TypeScript source, which Pi loads directly, also when a host extension
imports `createMemoryEvolution` from it. A host process outside Pi needs a TypeScript loader,
because plain `node` refuses to strip types under `node_modules`: import through
[jiti](https://github.com/unjs/jiti) (the loader Pi itself uses), `tsx`, or the host's bundler,
for example `await createJiti(import.meta.url).import('pi-memory-evolution')`. It needs Node
22.19 or later, like the extension.
