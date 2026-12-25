# Acceptance lines 1 and 2: the profile on simulated people

`docs/phase3-profile/phase3-profile-spec.md` sets acceptance line 1 for the profile (spec C) on simulated
people: habits taken in within 4 and 6 versions, stopped habits gone, long breaks survived, a habit with an
unusual gap still leaving, a version undone one version later. Line 2 is the resident block with its echo and
the probe. The spec's own simulation is not in the
repository (only its results, `docs/phase3-profile/data/`). This harness rebuilds it and measures the real
code: `MemoryStore` and `runDream`, unchanged, with the model replaced by a stub.

Nothing here ships: `scripts/` is not in the package, and the results live in `docs/phase3-profile/data/`
(`final/` for the runs the lines are judged on, `resident-on/` for the same with the resident block on, its
`again/` with the block as 0.16.0 has it, `t11/`, `f17/` and `f18/` for the ones before them), which its
`.npmignore` keeps out too.

## What is in it

| File | What it does |
|---|---|
| `population.ts` | The simulated people, seeded: bands (sparse / normal / heavy) and groups (train, held-out seeds, held-out personas, stress, stress held-out), as the spec's 方法 section describes them. Only the person's side: which day they work, how many sessions, which of their habits comes up in each. |
| `model.ts` | What the model layer makes of it, drawn once per person: which mentions the summary keeps (.93), which records the habit call cites (.97), echoes (.1, 40% not marked as the assistant's), split habits (.05), misjudged non-habits (.1), wrong merges (.3 a person), noticed tool switches (.9). Held-out personas get the spec's worse model. |
| `reference.ts` | The rules as the spec writes them, straight on that evidence: A (#119: 3 sessions, 7 calendar days, gone after 60 calendar days) and C (3 sessions on 3 data days over 7 calendar days, joins and leaves at versions of 7 data days per clock, leaves after max(14, 2 × the longest of the last 6 gaps) absent data days, replaced at once). The 6 is written here again, not read from the code: these rules are what the code is checked against, and `eval-profile.test.mjs` holds the two together. Cmax is C with the spec's first-draft exit ruler (the longest of all gaps), kept to explain the undo numbers. |
| `drive.ts` | The real code over one person, on a simulated clock: each session captured as Pi captures it (the person's turn, then the compaction summary), dreaming at the end of each working day (`daily`) or only when `dreamDue` says so (`real`), the profile read once dreaming has settled each version (its 7th data day when dreaming runs daily, later under the gates), and every version that changed something undone on a copy of the store once its clock has settled one more. |
| `metrics.ts`, `metrics-probe.ts` | The measures of line 1, under the names of the spec's data files, and of line 2. |
| `bootstrap.ts` | A 95% interval for each of them, drawing whole people again. |
| `lines.ts` | The thresholds of both lines, once. |
| `run.ts` | The runner: reference rules in-process, the real code in worker processes (`worker.ts`). |
| `final.ts` | The tables the lines are judged on, each cell with its interval. |
| `windows.ts` | Two windows of the exit line over the same people: how often a habit still in use is missing, how long a stopped one stays. Reported, not judged. |
| `late.ts` | How many data days later habits come in and leave when dreams run only when `dreamDue` says so. Reported, not judged. |
| `earlier.ts` | For tests: runs something, a dream say, with the clock set some days back, so that a habit joined the profile before its last session. |
| `compare.ts`, `compare-probe.ts` | Spec, reference and real code side by side, against the line. |

The stub model answers each habit call from the decisions drawn in `model.ts`, by the record's text: each
summary line carries its session's id, so the records of one habit in two sessions are told apart the way
rewording tells them apart in real summaries. Background facts go under the summary's context heading,
which files them as facts; the habit call never reads facts. Learning is not simulated: the summaries'
own lines are the records.

The entry check (a second call, before a habit comes in) is answered by `passed.ts`: every session says the
whole line, every claimed replacement is one. So these runs measure the counting rules alone, and give what they
gave before the check existed; the first test of the real code below holds it to reference C with the check on.
`--check part,none` has it misjudge true habits instead: each session it reads says only part of the line, or not
the line, with these chances, drawn alike for the real code and for reference C.

## Running it

```sh
# The reference rules, fast (one to two minutes each for 4 groups × 3 bands × 1000 people):
node scripts/eval-profile/run.ts --rules C --groups train,heldoutPersonas,stress,stressHeldout --users 1000 --out c.json
node scripts/eval-profile/run.ts --rules A --groups train,heldoutPersonas,stress,stressHeldout --users 1000 --out a.json
node scripts/eval-profile/run.ts --rules Cmax --groups train --users 1000 --out cmax.json
# The real code, one store per person in /dev/shm, 4 worker processes (a heavy person takes about 2 minutes):
node scripts/eval-profile/run.ts --rules real --gates daily --groups train --users 40 --workers 4 --out real.json
# The table:
node scripts/eval-profile/compare.ts --refA a.json --refC c.json --real real.json
```

What the lines are judged on is run with `--detail 1`, which adds the intervals (and, for line 2, every lasting
habit rather than the everyday ones alone), and printed by `final.ts`:

```sh
node scripts/eval-profile/run.ts --rules C --detail 1 --groups train,heldoutPersonas,stress --users 1000 --out line1.json
node scripts/eval-profile/run.ts --rules C --detail 1 --groups train --bands heavy --users 11000 --out heavy.json
node scripts/eval-profile/run.ts --rules C --detail 1 --probe 4 --echo .34 --speaker 1 --keep .75 --f18 .59 --groups train,heldoutSeeds,heldoutPersonas --users 1000 --out line2.json
# A second file answers only for the cells whose interval crosses the line in the first:
node scripts/eval-profile/final.ts --line1 line1.json,heavy.json --line2 "echo .34=line2.json"
# The real code for longer than one sitting: people already in the --resume file are not run again.
node scripts/eval-profile/run.ts --rules real --gates real --detail 1 --users 200 --workers 4 --minutes 110 --resume people.jsonl --out gates.json
```

`--again 1` (with `--probe` or `--join-keep`) is the block as the code has it since 0.16.0: an inferred member is
in it only once it was said again after it joined the profile. The report then has `again`: how many of the lasting
habits in the profile the block came to show, and how long that took. The real code always does so, so compare it
with `--again 1`. Without it reference C gives back what was measured before that rule.

`--gaps 5` gives back the exit ruler of the runs before December 21, 2026 (`t11/`, `f17/`, `f18/`, and every
number in the older sections of `RESULTS.md` and `RESULTS-probe.md`).

`npm test` runs `scripts/eval-profile.test.mjs`: one person through the real code, version by version
against reference C, with the block and the probe too.

## How the numbers are read

- **Calibration.** The spec's generator is not published, so this one was fitted to the spec's numbers for
  rule A (#119), whose implementation is not in question: low-frequency habits come up on a working day
  with probability .15 (weekly) and .14 (occasional), habits per session .25–.8 (the spec's "habit p base"),
  and the spread of activity across people per band. Rule C was never fitted.
- **Where a C number differs from the spec, whose is it?** The table's 规则效应之差 column is
  (reference C − reference A) − (spec C − spec A): what C changes over A on these people, less what it
  changed on the spec's. Near 0 while the C column is off, the gap is the simulated people's (the same gap
  shows in A). Recall rows sit at +.02–.03 for sparse and normal and −.02 for heavy in both A and C.
- **Real code against reference C.** Each person driven through the real code is also run through
  reference C, and `agreement` is the share of versions in which the two held exactly the same habits.
- **Recall.** The spec counts a habit as taken in once it passes the entry rule within 4 (6) versions'
  data days: A and C give the same numbers there, though A's 60-day calendar expiry empties sparse
  people's versions. The reference rules report it that way (`recall4v`); the real code can only show the
  version a habit was published in, so its `recall4v` is "published by the 4th version" (`published4v`,
  reported for the reference rules too).
- **Unusual gap.** As in the spec's data, a habit whose person has no 4 more versions after it stopped
  counts as gone (`pausefadeStillInAfter4Versions`); the share among the ones that do is
  `pausefadeMeasurable`. For normal people this cell needs 11,000 of them: the first 1000 read .110 where 11,000
  read .138, and the line is .15. Whoever changes a rule for joining or leaving checks it again on as many.
- **Undo.** The real code undoes the whole version with `/memory profile undo N`'s own call; success is
  nothing left over (no record skipped). The reference rules count a version whole when every record it
  moved still stands where the version put it one version later, as the spec's `batchOk_membershipOnly`.

- **Intervals** (design doc rev 92). The point estimate decides. A cell whose 95% interval crosses its line is run
  again with 3000 people or more, and that run then decides; both are in the tables.
- **The verdict** is reference C's on 1000 people a band: the real code holds the same members as
  reference C in about 99% of the versions, on far fewer people (a heavy person takes about two minutes), so
  reference C is its number with less sampling noise.

`RESULTS.md` has the latest run: notes by hand, then the tables as `compare.ts` printed them. The JSON
behind it is in `docs/phase3-profile/data/t11/`.
