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
path: a relative one, like the environment variable, is resolved once when the extension loads,
against the working directory of the Pi process, which changes with the project the user opens. Deleting a user's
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
files. An unknown key or a value out of bounds throws when the extension loads.

Each key the host leaves out keeps its built-in default, so `policy: {}` keeps
`crossProviderFallback: true`: set it explicitly. `crossProviderFallback: false` turns off every
fallback, `fallbackModels` included, and learning uses only the active model. A host that wants
fallback to approved models only sets `crossProviderFallback: true` with a `fallbackModels`
allowlist ([recovery](recovery.md#optional-configuration)). Pi reports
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

## Loading the package outside Pi

The package ships TypeScript source, which Pi loads directly, also when a host extension
imports `createMemoryEvolution` from it. A host process outside Pi needs a TypeScript loader,
because plain `node` refuses to strip types under `node_modules`: import through
[jiti](https://github.com/unjs/jiti) (the loader Pi itself uses), `tsx`, or the host's bundler,
for example `await createJiti(import.meta.url).import('pi-memory-evolution')`. It needs Node
22.19 or later, like the extension.
