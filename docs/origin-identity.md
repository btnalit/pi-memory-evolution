# Origin identity: design note

Status: **not implemented.** This note records the problem, the options and the bar a change
must clear. Nothing here describes current behavior beyond the first section.

## What an origin is today

Every source and claim carries `scope`, the canonical (realpath) cwd it was captured in, or the
fixed opaque label a host sets for each of its users ([embedding](embedding.md#one-capture-origin-per-user)). It is
**not** a recall boundary: automatic recall and `memory_recall` search the whole database. It is
a **write-authority** boundary, deliberately:

- a source is shown, and may replace, only active claims of its own scope
  (`memory-store.ts`, candidate selection; refusal `origin_replaces`);
- progress observations nominate only project states of the current scope
  (`progress-targets.ts`, reason `other-origin`);
- duplicate removal, suppression hashes (`blocked`) and `conflict` work within one scope (one
  exception: when a host fixes the scope, a blocked text is blocked in every scope; see
  [embedding](embedding.md#one-capture-origin-per-user));
- exact-ID `correct`/`forget` work from anywhere, but touch duplicates only in the record's scope.

The rule is exact string equality. It never guesses which project a fact belongs to, and one
scope may legitimately cover several projects (a monorepo root, a home directory).

## Where exact equality costs something

These are one project, but different scopes. Learning in one cannot update the others' records,
so stale project states accumulate side by side until they go dormant or are corrected by ID:

1. **Subdirectories.** Pi started in `repo/` and later in `repo/packages/api`.
2. **Git worktrees.** `repo/` and `../repo-feature` (or `/tmp/wt-x`) share one repository.
3. **Clones and moves.** The same repository checked out at two paths, or a directory renamed.
4. **Symlinked paths** are already handled: scopes are realpaths.

## Why it is not inferred automatically

A shared repository is a filesystem fact at capture time, but write authority is used long after
capture, and the fact does not stay true or stay sufficient:

- **Removed worktrees and moved clones.** A scope recorded last month may no longer exist;
  identity computed later cannot be checked, and identity stored at capture can go stale.
- **Submodules and nested repositories.** The nearest `.git` and the superproject disagree about
  what "the repository" is; either answer is wrong for some facts.
- **`GIT_DIR` / `GIT_WORK_TREE` overrides and bare repositories** decouple the working directory
  from the repository the user means.
- **Monorepos.** One repository, many projects: widening authority to the repository lets a
  progress note about one package retire the state of another unless the model identifies the
  subject correctly, which is the guess this boundary exists to avoid.
- **Mixed trust.** A worktree checked out from an untrusted branch would gain authority over
  records learned in the trusted checkout.
- **Remote URLs** identify a project across machines, but forks, mirrors and renamed remotes
  make them neither unique nor stable.

## Options

| Option | What changes | Main risk |
| --- | --- | --- |
| A. Canonicalize scope to the Git top level at capture | New records get the repository root as scope | Splits continuity with every existing record; monorepo widening; submodule ambiguity |
| B. Store a repository identity on new sources/claims; treat equal identities as one authority family | Candidate selection, `origin_replaces` and nomination compare families | Schema change and migration; stale identities after moves; widened authority in monorepos and untrusted worktrees |
| C. Explicit user-declared origin aliases (`/memory link-origin <path>`) | Authority widens only where the user said so | New command and state; still needs a story for moved/removed paths |
| D. Keep exact scopes (current) | Nothing | Stale side-by-side states across subdirectories/worktrees until dormancy or manual correction |

If a change is made, C is the conservative first step: it widens authority only by explicit
user action, needs no inference, and is reversible. B should follow only with evidence that C is
too much friction.

## Bar for implementing

- Evidence from real stores that cross-scope duplicates of one project's state are common
  enough to matter (count project states whose scopes share a Git common directory).
- Tests for every case above: subdirectory, worktree, removed worktree, moved clone, submodule,
  monorepo package boundary and a scope that no longer exists.
- No change to recall, which is already global; only write authority may move.
- A migration that leaves existing records' scopes and IDs untouched.
