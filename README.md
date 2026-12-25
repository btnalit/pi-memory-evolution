# pi-memory-evolution

[![CI](https://github.com/btnalit/pi-memory-evolution/actions/workflows/ci.yml/badge.svg)](https://github.com/btnalit/pi-memory-evolution/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/pi-memory-evolution)](https://www.npmjs.com/package/pi-memory-evolution)
[![MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

English · [简体中文](README.cn.md)

Persistent, evidence-aware memory for [Pi](https://pi.dev). Keep useful preferences,
project context and work progress across sessions—without repeatedly asking the
assistant to remember them.

![Memory learning, context injection and cross-session recall](assets/overview.png)

## Features

- **Learn and update automatically.** Capture requirements, corrections and compaction
  summaries; a session that ends without compacting leaves its last stretch of work to learn
  from. Update tracked project states from tool observations. A session's newer
  compaction summary supersedes the outdated progress notes of its earlier versions. Every
  record keeps provenance and history, with gradual decay and evidence-aware ranking.
- **Dream while idle.** About once a day, when Pi is idle and learning has nothing to do,
  the extension tidies its records:
  - free deterministic cleanup of duplicates, contained restatements and label fragments;
  - then a few model calls that merge related records into what still holds, retire the
    superseded ones and date relative wording;
  - last, one call that finds your habits: something you said in 3 or more sessions, on 3 or more
    days over a week or more, becomes one preference, counted by the host from the sessions and the
    days you worked, never by the model. Before a new one comes in, another call checks its wording
    against what you said in each session. A rule you state outright ("from now on…") comes in at the
    next run, once two answers agree that it is one; so habits take at most four answers a run. A model that
    gives none is backed up by one other. One you stop leaves again by itself. The next session tells you what changed and how to undo it.

    Habits are on by default from 0.13.0, and some will be wrong: in
    [two runs of 240 simulated days with a real model](https://github.com/btnalit/pi-memory-evolution/blob/main/scripts/eval-model/RESULTS-line4.md),
    a few of those kept were not what the person had said, or still there after the person had
    stopped. `/memory profile` lists yours;
    [see, fix and report a wrong one](docs/usage.md#when-a-habit-is-wrong). `"habits": false` in
    `dream.json` turns them off.

    From 0.16.0 the ones that apply where you work also stand in front of every session, as a few
    labelled lines: what you said outright at once, one inferred from your sessions only after you
    say it again. That is on before it is proven: its echo test failed with a real model on the first
    design, and the fix has been checked in code and simulation only.
    [What it stores and how to turn it off](docs/usage.md#the-lines-in-front-of-every-session).

  Every change is validated against the records it came from, and one command undoes a whole
  run.
- **Inject relevant context.** Select memories by the current topic and recent user
  context. Filter weak or stale matches; no relevant match means no unrelated filler.
  When the matches answer only part of a question, one record that shares a name with them
  and answers the rest is added: a service's database record brings that database's port.
- **Recall across sessions.** Find background from another session or directory.
  A read-only `memory_recall` tool lets the assistant look up missing context mid-task.

Learning defaults to Pi's active model and existing authentication. Quota/rate limits
or repeated failures can use an available model from another configured provider, without
changing the foreground model. [Fallback and budgets](docs/recovery.md) are configurable;
no separate API key, embedding service or vector database is required.

## Install

Requires **Pi 0.85+** with a working model. npm-based Pi requires **Node.js 22.19+**.

```bash
pi install npm:pi-memory-evolution
```

Or install the Git default branch, with Git and npm available locally:

```bash
pi install https://github.com/btnalit/pi-memory-evolution
```

Choose **one** source, then run these commands inside Pi:

```text
/reload
/memory status
```

`SQLite ok (schema 7)` confirms storage initialization. Continue using Pi normally;
learning and recall run automatically.

## Use

Describe your requirements in a conversation:

```text
Our priorities for atlas-service are automatic backups and reliable recovery.
```

Later, in a fresh session sharing the same memory store:

```text
What do you remember about atlas-service's priorities?
```

Learning is asynchronous and selective—not every message becomes a memory.

| Command | Purpose |
| --- | --- |
| `/memory list` | Browse memories |
| `/memory search <topic>` | Search relevant claims |
| `/memory show <id>` | Inspect content and evidence |
| `/memory learning` | Inspect capture and actual update results |
| `/memory explain` | Explain the last automatic injection |
| `/memory correct <id> <text>` | Correct a record |
| `/memory forget <id> [<id> ...]` | Suppress records from recall; the reply lists others about the same thing |
| `/memory dream [preview\|undo]` | Tidy now, preview what would change, or undo the last run |
| `/memory backup` | Exact private copy of the database, while Pi runs |
| `/memory export` | Readable JSON of every record and its history |

See the [usage guide](docs/usage.md) for all commands, migration and troubleshooting.

## Update or uninstall

For the npm installation:

```bash
pi update npm:pi-memory-evolution
pi remove npm:pi-memory-evolution
```

For Git, substitute the repository URL used during installation. Reload or restart
Pi afterward. Uninstalling does not delete memory data. Before a schema-changing
upgrade, run `/memory backup` (or stop Pi processes sharing the database and copy the state
directory).

## Data and limits

Local SQLite state lives in `~/.pi/agent/agent-suite/memory-evolution/`.
`PI_CODING_AGENT_DIR` changes that prefix; different working directories share the
same store by default. Applications that run Pi for their own users can give each user a
store and lock its policy: see [embedding](docs/embedding.md).

Learning sends filtered source content to the active model, or an allowed fallback provider,
and consumes that provider's quota. On Pi 1.8+ that usage appears in Pi's own session totals
(footer cost, `/session`). Cross-provider fallback is enabled by default; restrict
its allowlist or disable it in [recovery configuration](docs/recovery.md). A local model
(Ollama, LM Studio, a LAN server) falls back to other local models first, gets a longer
timeout, and warns once before sending work to a hosted model you have not listed.
Memories are historical evidence, not independently verified facts. Matching and
secret filtering are imperfect; verify important claims. See [privacy and storage](docs/usage.md#local-storage-and-provenance).

## Development

```bash
npm ci --ignore-scripts
npm run check
npm run test:install
npm run test:pi
npm run build
```

CI checks types, regressions, package contents, installation and fake-model host
integration. Builds produce an installable npm archive and checksums, not a separate
compiled runtime. Release PRs automate versions and changelogs; merging a verified
release PR triggers npm publication. Dependency updates arrive as gated PRs.

See [testing](docs/testing.md) and [release automation](docs/releasing.md).

## Documentation

[Usage](docs/usage.md) · [Architecture](docs/design.md) · [Memory quality](docs/core-quality.md) · [Changelog](CHANGELOG.md)

## License

[MIT](LICENSE)
