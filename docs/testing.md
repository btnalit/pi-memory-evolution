# Testing

Run these commands from a Git checkout after `npm ci --ignore-scripts`.
Tests use synthetic data and temporary directories, not production memories.

## Regression and package checks

```bash
npm run check
```

This runs strict TypeScript checking, the `src/**/*.test.ts` regression suite,
`scripts/*.test.mjs` release-policy tests, `check:package` and `check:automation`. Package checking asserts that the Pi manifest points to the current
entry, host APIs remain peer dependencies, all production TypeScript sources are
packed, each with its compiled `lib/` file and declarations, and local documentation links resolve to packaged files. It compiles
`lib/` first, then imports the package by name in plain Node, without type stripping, and type-checks a
small host written in TypeScript (`scripts/fixtures/consumer/`) against the declarations. Test sources,
helper scripts and memory state must not ship in the package.

`check:package` inspects `npm pack --dry-run --json`; it does not publish to npm.

## Recovery and routing regressions

`http-diagnostics.test.ts` and `fallback-http.test.ts` use the real Pi ModelRuntime/Registry
with loopback HTTP responses, not mocks that simply invoke `onResponse`. They verify HTTP
401/403/400/429/503, quota/context/safety codes, Retry-After, Google SDK JSON errors, and
cross-provider fallback with the backup's own authentication. No live provider is contacted.
`scheduler.test.ts` covers bounded correction, per-attempt timeout/late-output rejection,
provider cooldowns, allowlists, shared hard ceilings and persistent source limits.
`reliability-regressions.test.ts` covers empty ledgers, safe v6-marker repair, preserving
zero-claim real imports, schema-6 scheduling migration, and case-sensitive resource identity.

## npm CLI compatibility

All consumers of `npm pack --json` share `scripts/lib/npm-pack.mjs`. npm 10/11
return an array; npm 12 returns a package-name map. The helper accepts both and
rejects invalid, empty, multi-package or mismatched results rather than picking an
arbitrary package. It is development tooling, not part of the runtime tarball.

CI explicitly installs and verifies npm majors **10 and 12** on Node 24, and runs
checks, installation and packaging in both lanes. The ordinary Node 22/24 jobs
also exercise their bundled npm. Node version alone does not define coverage of an
npm major. The pinned setup-node action has no `npm-version` input, so selecting
npm uses an explicit `npm install --global --ignore-scripts` step instead.

For local reproduction without changing the global npm installation:

```bash
npx --yes npm@12 run check
npx --yes npm@12 run test:install
npx --yes npm@10 run check
npx --yes npm@10 run test:install
```

For an older checkout whose pack parser still fails under npm 12, the npm 10
commands are a temporary workaround until you update. `npm run` retains the npx
npm shim on PATH, so nested `execFileSync('npm', ...)` calls use the selected CLI;
the installation test prints the actual Node/Pi/npm versions. Declaring npm in
`engines` can document a requirement, but does not replace compatible parsing or
explicit version testing.

npm 12 also gates dependency lifecycle scripts through its script-allow policy.
This repository installs with `--ignore-scripts`; do not turn on all scripts merely
to make an installation pass. If a future dependency requires postinstall compilation,
review that dependency and update the isolated tests/policy explicitly. Pi's bundled
runtime and currently tested dependencies work with scripts disabled.

## Installation smoke test

```bash
npm run test:install
# Or select another installed Pi executable:
PI_TEST_BINARY=/path/to/pi npm run test:install
```

Requires Pi 0.85+, Node.js 22.19+, npm, Git and `tar`. npm scripts can resolve the
bundled Pi from dev dependencies first; use `PI_TEST_BINARY` to select your installed
host explicitly. The script prints the tested host version. The test:

1. Builds and extracts the actual npm tarball, outside the development checkout.
2. Uses real `pi install`, `pi list` and default package discovery—no explicit `-e`
   entry or memory-extension wrapper. Checks `/memory status`, `/memory learning`
   and `/memory explain`, including schema 7, with no checkout `node_modules`.
3. Verifies repeated installation does not duplicate the package setting, then
   removes it and confirms the command disappears while records/history remain.
4. Creates a local Git origin from the packed files, without the compiled ones, which a repository does not hold, and the real lockfile. A
   fixture-only Git URL rewrite redirects an `.invalid` URL to this origin; only
   `file` transport is permitted. No GitHub access is needed.
5. Exercises the native Git installer and its real npm dependency step, updates to
   a new commit, switches from an old pinned tag back to the default branch, and
   verifies source switching and removal preserve schema-7 state.
6. Serves the actual tarball through a loopback npm registry, with a fresh cache,
   then checks native `pi install npm:pi-memory-evolution`, repeat installation,
   normal loading and removal. No host peer packages are served or installed.
7. Intentionally installs local and npm copies together, reproduces the host's
   duplicate `memory_recall` failure, removes the unwanted source through the CLI,
   and verifies startup and unchanged memory/history. This is configuration recovery,
   not silently choosing which installed version should win.

The test whitelists child environment variables, gives Pi a fresh agent directory
and HOME, disables startup network operations, and uses private npm caches/config with
lifecycle scripts, audit and update notifications disabled. npm is offline for Git
installation; only the npm fixture uses the loopback registry. Explicit Git updates
need `PI_OFFLINE=0` (otherwise Pi silently skips them), but file-only Git transport
and offline npm still prevent public network access. No real credentials are copied.
Only diagnostic slash commands are submitted; a model turn is a test failure.
Temporary files and child Pi processes are cleaned up.

This checks Pi's package-management and extension-loading path, **not** public
GitHub/public-registry availability, npm publication, every platform or the
behavior of dependency lifecycle scripts. There is no project-specific installer:
users install with Pi's native package manager. These tests are maintenance checks,
not an extra installation step for users.

## Real host with a simulated model

```bash
npm run test:pi
# PI_TEST_BINARY=/path/to/pi is also supported here.
```

This uses actual Pi processes with a loopback fake provider, testing active-model
and auth plumbing, background usage entries in the session totals (Pi 1.8+ hosts; none
on older ones), automatic replacement, fresh cross-directory sessions,
contextual follow-ups (including right after a real compaction), unknown-topic barriers, bilingual aliases, provenance,
feedback, forget and the read-only recall tool without approval dialogs.

It executes real Git commits in temporary repositories and intentionally failed
pushes with no remote. Long tool streams verify that early work evidence still
nominates old pending states. Persisted failures, malformed model output, startup
recovery and the real 15-second timer are also exercised; only synthetic retry due
times are accelerated.

A second script, `scripts/test-pi-host.mjs`, runs with the same command and plays the part of an
[embedding host](embedding.md). Its extension imports the package by name, from a copy that holds the compiled files only, and calls `createMemoryEvolution()` with its own
store, scope, policy, prompt normalizer, `onDigest`, `onResident`, `filter`, `learningFilter`, `requestHeaders`, `beforeRequest`, `onNotice`, `learnFrom` and
`commands: false`, and places the digest and the resident block in messages of the model call. The script checks what the model receives, that the system prompt stays the
same, that a forget and an undo made through `openMemoryAdmin()` in another process hold in
the running Pi, that the host's page lists the profile, takes a version back, exports and reads the status, that a notice the host did not take comes again in the next session, that Pi lists no `memory` command when the host wants none, and that an old conversation gone on with after `learnFrom`, and compacted twice, brings nothing back from before it, nor does one gone on with in the running Pi whose memory another process erased, that a record forgotten there is left out of the next compaction summary that is learned from, and that a background call the host does not let out reaches no model, is not asked about again for a while, and is learned from once it may go. A new host option adds its own steps there.

These are real-host integration tests, **not live-provider semantic accuracy tests**.

`npm run` puts the development host from `node_modules/.bin` on PATH first. To reproduce
the CI lane for the oldest supported host, install it outside the checkout and select it:

```bash
npm install --prefix /tmp/pi-min --ignore-scripts @earendil-works/pi-coding-agent@0.85.1
PI_TEST_BINARY=/tmp/pi-min/node_modules/.bin/pi npm run test:install
PI_TEST_BINARY=/tmp/pi-min/node_modules/.bin/pi npm run test:pi
```

Do the same for any other version. Do not swap the development dependency for an older Pi instead: the sources are
type-checked and compiled against it, and before 1.8 its extension types have no `appendUsage`, so both fail.

## Stores of other releases

```bash
npm run test:downgrade   # DOWNGRADE_VERSION=0.15.0 for another release than 0.12.2
npm run test:upgrade     # UPGRADE_VERSION=0.8.0 likewise; only a release before 0.13.0, which kept no sessions
```

Both download the old release from the npm registry and run its code on a temporary store. The first lets it read and
edit a store this one wrote; the second lets it write a store and dream over it, goes on from there for weeks with the
current code, and holds the sessions each record counts against what was really said.

## Orders of what a person does

```bash
npm run test:orders                                          # three acts, on three kinds of records and the profile; five to seven minutes
npm run test:orders -- --kind fact --order "say:A, say:B, say:A"
npm run test:orders -- --kind profile --order "say:A, say:A@2, line, undo"                    # @2, @3: in a second or third project
npm run test:orders -- --depth 4 --acts say:A,late:A,pass:B,talk:A,sum:A,sum:B,undo,forget   # before a release, and with other sets of acts
```

What a person says, says in passing, changes, forgets, corrects and undoes about one thing, and what is learned late or from a summary, in
every order of up to three acts, three times: in the same words each time, in other words, and in other words in summaries without
the headings Pi writes; one set of acts has the same words said, forgotten and taken back in another project, which must change
nothing here, and those of the profile are played in up to three projects, each of which has to show what was said last there (a line under one is filed as a draft before a model reads it, so one thing may be on record twice; the reader that
stands in for a model changes only the newest of what it is shown, unless the request tells it to change both, and says nothing of a line that
may not change what stands, unless it is asked for the draft, or for what the person may have changed there). The rules say what memory must hold in
the end (`scripts/eval-orders/orders.ts` and `profile.ts`, no model is asked), and an order that ends otherwise fails the lane of
its own that CI runs this in. `npm test` plays those of two. Run it after any change to what learning, forgetting or undoing
does, and with `--depth 4` on a few `--acts`: longer orders found what those of three
had not.

## Live-provider validation

A live-provider run must use Pi's actual selected model/auth, synthetic fixtures and
an isolated memory state directory. Check actual records and transaction history,
not just an assistant acknowledgement or a job marked `done`. Inspect outgoing
provider context for recall, and retain unverified portions of composite states.

Use explicit time/call budgets and preserve failures. Do not replay production
transcripts, copy credentials, or hand-edit production claims to make a test pass.
`--offline` disables Pi startup probes, not model requests. Background learning can
consume provider quota and is not included in foreground session token totals.

There is no paid live-provider command in the repository's automatic checks.
A single successful live scenario does not establish multi-day reliability or full
product acceptance. Historical design/review documents describe their own tested
revisions; see [progress pipeline](progress-pipeline.md), [core quality](core-quality.md)
and [quality validation](quality-validation.md) for context.

GitHub Actions runs these checks and the Pi-dependent scripts before the required
Quality gate passes, on Linux. A workflow of its own runs `npm run check` and
`npm run test:pi` on macOS once a day. The install/host scripts remain separate local commands, not
part of `npm run check`. Release verification uses the same CI workflow on the exact
tagged commit. See [CI and releases](releasing.md) for branch protection, dependency
updates, publication credentials and retry behavior.
