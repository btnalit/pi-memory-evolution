# Embedding in a host application

Most users install this package as a Pi extension and never read this page. It is for an
application that runs Pi on behalf of its own users and wants each user to keep a memory
store of their own, with settings the application chooses rather than files the agent can
edit.

Nothing here changes the standalone extension. With none of the options below, behavior is
the same as before they existed: the store lives under Pi's agent directory and the optional
`recovery.json`, `locality.json` and `dream.json` files apply.

## Where the store lives

The store directory is chosen in this order:

1. `stateDir` passed to `createMemoryEvolution()`;
2. the `PI_MEMORY_EVOLUTION_DIR` environment variable;
3. `agent-suite/memory-evolution` under Pi's agent directory (the default, see
   [local storage](usage.md#local-storage-and-provenance)).

Pi creates a fresh extension instance for each new, resumed or forked session, so a store
outside a temporary agent directory is what makes memory outlive a session. The directory
holds one SQLite database (WAL mode), safe for several Pi processes at once. Give each user
their own directory: there is no per-user partition inside one database. Pass an absolute
path: a relative one resolves against the working directory of the Pi process, which changes
with the project the user opens. Deleting a user's
directory erases their memory entirely; `/memory forget` retires a record but keeps it in
history.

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

When `policy` is given, even as `{}`, the three policy files are **never read**: the host's
values apply, and every key the host leaves out keeps its built-in default. A file the agent
writes into the store directory therefore cannot reopen fallback, raise budgets or turn
dreaming on, and an invalid file cannot switch memory off. `routing` takes the keys of
`recovery.json` and `locality.json` ([recovery](recovery.md#optional-configuration)); `dream`
takes the keys of `dream.json` ([dreaming](dreaming.md)). The bounds are the same as for the
files. An unknown key or a value out of bounds throws when the extension loads. Pi reports
that on stderr and runs the session without memory, so a host should check its startup output
rather than expect a crash; it never runs with a policy it did not intend.

The policy lock covers the policy files, not the database. An agent that can write to the
store directory can still change `memory.sqlite` itself, so keep the directory outside what
the agent's tools may write, for example outside its working directory and sandbox mounts.

`/memory status` ends with a line saying the policy is set by the host, and its dreaming line
says automatic runs are disabled by the host when the host turned them off. A manual
`/memory dream` still runs, as it does with `enabled: false` in `dream.json`.

Without `policy`, the files are read as before: `recovery.json` and `locality.json` once
when a session opens the store, `dream.json` on every dreaming check.

## Where the digest goes

By default the recall digest for each prompt is appended to the system prompt
([why](design.md#why-the-digest-is-appended-to-systemprompt-not-a-prompt-section)). The digest changes on most
prompts, so a host that relies on prompt caching can take it instead:

```ts
export default createMemoryEvolution({
	stateDir,
	onDigest: ({ text, ids, prompt }) => { /* place text where the host wants it */ },
});
```

With `onDigest`, the system prompt is never changed. The callback runs once per non-empty
prompt, before the model call: `text` is exactly what would have been appended (undefined when
nothing applies, so the host can drop an earlier digest), `ids` are the full ids of the records it
shows, and `prompt` is the prompt it answers. The callback may be async: its promise is awaited
before the model call. Where the text goes is up to the host; if the callback throws or its promise
rejects, the turn goes on without memory. `memory_recall` answers as a tool
result and is not affected.

## Filtering what the agent sees

```ts
export default createMemoryEvolution({
	stateDir,
	filter: (memory, use) => memory.kind !== 'fact' || use === 'recall',
});
```

`filter` is called for each stored record before recall ranks them, with `use` set to `"digest"`
for the automatic digest and `"recall"` for `memory_recall`. A record it does not return `true`
for, including when it throws, is treated as absent for that use: it is not shown and does not
take a place another record could have had. The filter must be synchronous (a promise is not
`true`, so an async filter hides everything). The filter can only remove records; it cannot add or
change one, and filtering changes nothing in the store. `/memory` commands are the user's own view
and are not filtered; a host that does not want the agent's user to see a record should not expose
those commands for that user.

The filter governs what the agent sees, not what the background learning and dreaming models
read. Those still work over the whole store, and dreaming may merge a hidden record with a
visible one from the same origin into a new record with a new id, which the filter then judges
on its own. A host that must keep a record away from every model should keep it in another
store.

## Telling background calls apart

```ts
export default createMemoryEvolution({
	stateDir,
	requestHeaders: (purpose) => ({ 'X-Memory-Purpose': purpose, 'X-Tenant': tenantId }),
});
```

Learning and dreaming make their own model calls in the background, through the same provider
and credentials as the user's turns. `requestHeaders` adds HTTP headers to those calls only, so a
gateway or billing system can count them separately. It is called once per call, with `purpose`
set to `"learning"` or `"dreaming"`. The user's own turns never carry these headers. The headers
are added on top of the provider's own, including any in `models.json`; a name the provider also
sets is overridden. Entries that are not valid header names or values are dropped (a value must be
ASCII or Latin-1, so percent-encode anything else, such as Chinese text), and if the
function throws the call goes out without them, so tagging never stops learning. The same headers
go to whichever provider serves the call, including a fallback model on another provider, so
put no secret in them unless `crossProviderFallback` is off. Each call is
also recorded as a session usage entry of kind `memory-evolution`, as before.

## Managing a user's memory from the host

```ts
import { openMemoryAdmin } from 'pi-memory-evolution';

const admin = openMemoryAdmin({ stateDir });
try {
	const records = admin.list();             // JSON-safe objects, newest change first
	const one = admin.get(records[0].id);     // plus evidence, quality and history
	const { eventId } = admin.forget(one.id);
	admin.undo(eventId);
} finally { admin.close(); }
```

The package ships TypeScript source, which Pi loads directly. A host process outside Pi needs
a TypeScript loader for it, because plain `node` refuses to strip types under `node_modules`:
import through [jiti](https://github.com/unjs/jiti) (the loader Pi itself uses), `tsx`, or the
host's bundler, for example `await createJiti(import.meta.url).import('pi-memory-evolution')`.
It needs Node 22.19 or later, like the extension.

The admin interface is for a host's own settings page: the same operations as `/memory`,
returning plain objects instead of text. It runs no model, reads none of the policy files, and
is safe to open beside a running Pi on the same store, the way two Pi processes share one.

| Method | Returns |
|---|---|
| `list({ scope?, include? })` | records; forgotten ones only with `include: "all"` |
| `search(query, limit?)` | the `/memory search` match, dormant records included |
| `get(id)` | one record with `history` (events that changed it, newest first) |
| `correct(id, content)`, `forget(id)`, `pin(id)`, `unpin(id)` | `{ eventId }` |
| `clear({ scope? })` | `{ eventIds, forgotten }`: every record forgotten, one event per scope |
| `undo(eventId)` | reverts one event, including one the automatic loop recorded |
| `export(target?)` | a private JSON file, as `/memory export` |
| `dreamRuns(limit?)`, `undoDream(runId?)` | dreaming's run log and its undo |

Each record carries `provenance`, read from its evidence: `stated` (the user said it),
`inferred` (taken from a summary of the work), `observed` (a tool result showed it),
`corrected` (set by hand) or `unknown` (written before evidence was recorded, which does not
mean verified). `quality` gives the numbers recall ranks by: `freshness`, `dormant`, `aging`,
`confirmedAt` and the combined `factor`. Content passes the same secret filter as
`/memory show`. A `stated` record came from the user's own message; when its `evidence.method` is
`model`, a model extracted and worded it from that message, so a page can show that.

One admin works on the whole store, every scope in it: `list` and `clear` take a scope, but `get`,
`correct`, `forget`, `undo` and the dream calls act on any id they are given. A host that keeps
several projects in one store and acts for one of them opens the admin with that scope,
`openMemoryAdmin({ stateDir, scope })`. Then `list`, `search` and `clear` see only that scope,
ids and event ids from another scope read as unknown, and the store-wide `export` and `undoDream`
throw. `dreamRuns` stays store-wide; it returns run times, counts, cost, models and failure
codes, not record text. Without `scope` nothing changes.

`clear` is `forget` for every record: it also stops pending learning of those texts and keeps the
same texts from being learned again in that scope. `undo` brings the records back, not the learning
that was stopped. For a fresh start, delete the store directory instead.

A refused operation (an unknown id, a correction that is too short or too long, an undo of a
record that changed since) throws `MemoryAdminError` with a message that can be shown to the
user. `forget` and `clear` retire records; the text stays in history and backups. To erase a
user's memory for good, delete their store directory while no Pi process is using it.

The host `filter` does not apply here: this is the host's own view.
