# Changelog

All notable changes to pi-memory-evolution are documented here.

## [0.12.2](https://github.com/btnalit/pi-memory-evolution/compare/v0.12.1...v0.12.2) (2026-12-13)


### Bug Fixes

* **learning:** give heading-filed drafts aliases and let one-language sources reach bilingual records ([#98](https://github.com/btnalit/pi-memory-evolution/issues/98)) ([5b6eab3](https://github.com/btnalit/pi-memory-evolution/commit/5b6eab3cfdb37c48bedd2e227eda70e504cfafb2))

## [0.12.1](https://github.com/btnalit/pi-memory-evolution/compare/v0.12.0...v0.12.1) (2026-12-12)


### Bug Fixes

* **memory:** skip empty-section placeholders in compaction summaries ([#92](https://github.com/btnalit/pi-memory-evolution/issues/92)) ([e2a3c38](https://github.com/btnalit/pi-memory-evolution/commit/e2a3c3891cf386ebb74ce6556478fcd427bd3426))

## [0.12.0](https://github.com/btnalit/pi-memory-evolution/compare/v0.11.0...v0.12.0) (2026-12-09)


### Features

* **learning:** output receipts, a loop-health line, and closing stale conflicts ([#90](https://github.com/btnalit/pi-memory-evolution/issues/90)) ([7f9bbbf](https://github.com/btnalit/pi-memory-evolution/commit/7f9bbbf885e80ad82e15cbee4779325cf334592f))


### Bug Fixes

* **recall:** find records for short Chinese and English questions ([#89](https://github.com/btnalit/pi-memory-evolution/issues/89)) ([2b0c3fb](https://github.com/btnalit/pi-memory-evolution/commit/2b0c3fb2fae4339221ccc162d82002e5e58c586e))

## [0.11.0](https://github.com/btnalit/pi-memory-evolution/compare/v0.10.0...v0.11.0) (2026-12-09)


### Features

* learn from sessions that end without compacting ([#87](https://github.com/btnalit/pi-memory-evolution/issues/87)) ([cfde6b4](https://github.com/btnalit/pi-memory-evolution/commit/cfde6b4d451628bc4d2bc5be52172be324107fc8))


### Bug Fixes

* **dream:** while more groups wait than one run handles, the next automatic run may come after a quarter of minHours (6 h by default) instead of a full day. Closes [#86](https://github.com/btnalit/pi-memory-evolution/issues/86). ([cfde6b4](https://github.com/btnalit/pi-memory-evolution/commit/cfde6b4d451628bc4d2bc5be52172be324107fc8))
* **recall:** a hyphenated name matches in any case, memory_recall returns up to 5 claims within 3072 bytes, and aging or dormant records carry age and stale labels ([cfde6b4](https://github.com/btnalit/pi-memory-evolution/commit/cfde6b4d451628bc4d2bc5be52172be324107fc8))

## [0.10.0](https://github.com/btnalit/pi-memory-evolution/compare/v0.9.0...v0.10.0) (2026-12-09)


### Features

* entity links complete a half-answered question in recall ([#83](https://github.com/btnalit/pi-memory-evolution/issues/83)) ([1d4cc5e](https://github.com/btnalit/pi-memory-evolution/commit/1d4cc5e214f6894e34499850643f47414e29d17b))
* label recalled memories captured on an inactive /tree branch ([#82](https://github.com/btnalit/pi-memory-evolution/issues/82)) ([ca3292c](https://github.com/btnalit/pi-memory-evolution/commit/ca3292cd59d3f7e0c9cb1eebcde5dd051eb8f7d3))

## [0.9.0](https://github.com/btnalit/pi-memory-evolution/compare/v0.8.0...v0.9.0) (2026-12-09)


### Features

* Chinese recall bigrams, scoped one-off guard and digest packing ([#79](https://github.com/btnalit/pi-memory-evolution/issues/79)) ([968eba1](https://github.com/btnalit/pi-memory-evolution/commit/968eba126c9ad0cae7f7e1920632144d0727a116))


### Bug Fixes

* a waiting progress update follows a replaced target instead of being cancelled ([#76](https://github.com/btnalit/pi-memory-evolution/issues/76)) ([537d890](https://github.com/btnalit/pi-memory-evolution/commit/537d89024f7cf000bf199c38e09b964ead55a1b9))
* learn retried prompts once at agent_settled, cache recall segmentation, locality-aware fallback ([#78](https://github.com/btnalit/pi-memory-evolution/issues/78)) ([8f5df12](https://github.com/btnalit/pi-memory-evolution/commit/8f5df12e27651ccdf0881dd2b8d757f9a62bdd46))
* **learning:** a reproach of a broken arrangement is learned, and English follows the same steering rules as Chinese ([#81](https://github.com/btnalit/pi-memory-evolution/issues/81)) ([6b8f723](https://github.com/btnalit/pi-memory-evolution/commit/6b8f723cc950049db7f54d15cbdb2d2bd1740a44))
* redact a password labelled 密匙 or joined to its colon by 是/为/is, and re-redact stored records ([#80](https://github.com/btnalit/pi-memory-evolution/issues/80)) ([ef5a31e](https://github.com/btnalit/pi-memory-evolution/commit/ef5a31ef01056a867d0dbcce48dccc8eca5b59ec))

## [0.8.0](https://github.com/btnalit/pi-memory-evolution/compare/v0.7.0...v0.8.0) (2026-12-08)


### Features

* dreaming tidies related memories while Pi is idle, with per-group undo ([#74](https://github.com/btnalit/pi-memory-evolution/issues/74)) ([34a1044](https://github.com/btnalit/pi-memory-evolution/commit/34a1044ce738a2e1c311fc35afcf3e0e274992f5))

## [0.7.0](https://github.com/btnalit/pi-memory-evolution/compare/v0.6.1...v0.7.0) (2026-12-08)


### Features

* a later compaction summary supersedes its earlier versions' state drafts ([#70](https://github.com/btnalit/pi-memory-evolution/issues/70)) ([9c2f4b3](https://github.com/btnalit/pi-memory-evolution/commit/9c2f4b33d6f4007f5d8b07785a83c3292af0af50))


### Documentation

* dreaming design and delivery plan ([#68](https://github.com/btnalit/pi-memory-evolution/issues/68)) ([b1d4516](https://github.com/btnalit/pi-memory-evolution/commit/b1d4516d18a2f46520626901bf9f4a5177cf2dc5))

## [0.6.1](https://github.com/btnalit/pi-memory-evolution/compare/v0.6.0...v0.6.1) (2026-12-08)


### Bug Fixes

* a progress source's addition is set aside instead of failing its reply ([#65](https://github.com/btnalit/pi-memory-evolution/issues/65)) ([798ad00](https://github.com/btnalit/pi-memory-evolution/commit/798ad0015483c3d566f40b7bd4bd6ff98cce9ee1))
* re-redaction keeps the observations beside a credential in progress evidence ([#66](https://github.com/btnalit/pi-memory-evolution/issues/66)) ([2f1bbb1](https://github.com/btnalit/pi-memory-evolution/commit/2f1bbb1d192bcc8fc6591a2b33d9fa2484fdc88f))

## [0.6.0](https://github.com/btnalit/pi-memory-evolution/compare/v0.5.0...v0.6.0) (2026-12-08)


### Features

* stand-ins for the user's model adapt to the failure and to what has worked here ([#64](https://github.com/btnalit/pi-memory-evolution/issues/64)) ([72170af](https://github.com/btnalit/pi-memory-evolution/commit/72170af5b19a6c1e7d8f6efa36c9f3b555f1c5a1))


### Bug Fixes

* /memory commands say why they were refused, in one warning ([#60](https://github.com/btnalit/pi-memory-evolution/issues/60)) ([087e8be](https://github.com/btnalit/pi-memory-evolution/commit/087e8becc7c9e92f7275e465b9c87a90d226a6d2))
* a summary bullet that only introduces a list is not a claim ([#61](https://github.com/btnalit/pi-memory-evolution/issues/61)) ([7fe536c](https://github.com/btnalit/pi-memory-evolution/commit/7fe536c5a594d25ddd2026d858d23c8fb79d11e2))
* one broken claim no longer discards a sound learning reply ([#63](https://github.com/btnalit/pi-memory-evolution/issues/63)) ([62cafbb](https://github.com/btnalit/pi-memory-evolution/commit/62cafbbf9fd910be8d1b70e036aafa258b02bcea))
* redact unlabelled pasted tokens and re-redact stores written before ([#59](https://github.com/btnalit/pi-memory-evolution/issues/59)) ([f5f009e](https://github.com/btnalit/pi-memory-evolution/commit/f5f009ee945953012b390b8183fd9026d447056f))
* 发布/release/publish are one recall concept; 最近 is not a topic ([#62](https://github.com/btnalit/pi-memory-evolution/issues/62)) ([8156f6f](https://github.com/btnalit/pi-memory-evolution/commit/8156f6f2456cae6ec4136133c450eab28505c3bb))


### Documentation

* npm publication now uses trusted publishing (OIDC) ([#57](https://github.com/btnalit/pi-memory-evolution/issues/57)) ([397b6cb](https://github.com/btnalit/pi-memory-evolution/commit/397b6cb7fd2630f592ccef5ede1c07ece97b48f0))

## [0.5.0](https://github.com/btnalit/pi-memory-evolution/compare/v0.4.3...v0.5.0) (2026-12-08)


### Features

* /memory export and /memory backup ([#55](https://github.com/btnalit/pi-memory-evolution/issues/55)) ([2700a22](https://github.com/btnalit/pi-memory-evolution/commit/2700a22a2ef837b78711929c540341d7689c1951))
* count background learning in Pi's session usage totals ([#53](https://github.com/btnalit/pi-memory-evolution/issues/53)) ([76db568](https://github.com/btnalit/pi-memory-evolution/commit/76db5684bdb8975f05baf700be61571aef43223d))


### Bug Fixes

* vague follow-ups after compaction keep the topic of the summarized turns ([#54](https://github.com/btnalit/pi-memory-evolution/issues/54)) ([fd00b8e](https://github.com/btnalit/pi-memory-evolution/commit/fd00b8ec64539d102ce07bc0486887a90ee26049))


### Automation

* bump actions/setup-node from 7.1.0 to 7.2.0 in the actions-minor-patch group across 1 directory ([#48](https://github.com/btnalit/pi-memory-evolution/issues/48)) ([ef5b789](https://github.com/btnalit/pi-memory-evolution/commit/ef5b789bed6db7f6ecdd05fb49cfca26604bd6df))
* keep the documented minimum Pi host tested and group host updates ([#51](https://github.com/btnalit/pi-memory-evolution/issues/51)) ([e94e14b](https://github.com/btnalit/pi-memory-evolution/commit/e94e14b7832fdf18a2a94caeafed9a5a2ea506ca))


### Documentation

* record why origins stay exact cwd scopes, and the bar for changing that ([#56](https://github.com/btnalit/pi-memory-evolution/issues/56)) ([ddc1596](https://github.com/btnalit/pi-memory-evolution/commit/ddc1596ac2ae922e36c25291c9391171260358a4))


### Maintenance

* **deps-dev:** bump typebox from 1.4.7 to 1.4.8 in the development-minor-patch group across 1 directory ([#52](https://github.com/btnalit/pi-memory-evolution/issues/52)) ([b556e9f](https://github.com/btnalit/pi-memory-evolution/commit/b556e9f8351234a038fd48f2dfbc61a7f72dcbaf))
* **deps-dev:** move the development Pi host to 1.8.0 and clear the audit gate ([#49](https://github.com/btnalit/pi-memory-evolution/issues/49)) ([452bd77](https://github.com/btnalit/pi-memory-evolution/commit/452bd7769689213a6028aee21875160eaa7c1804))

## [0.4.3](https://github.com/btnalit/pi-memory-evolution/compare/v0.4.2...v0.4.3) (2026-10-23)


### Bug Fixes

* adapt before_agent_start prompt extraction and child process detection for modern Pi ([#42](https://github.com/btnalit/pi-memory-evolution/issues/42)) ([4d78bcd](https://github.com/btnalit/pi-memory-evolution/commit/4d78bcd8297c25c2991a9ca71871eef93c228676))

## [0.4.2](https://github.com/btnalit/pi-memory-evolution/compare/v0.4.1...v0.4.2) (2026-09-18)


### Bug Fixes

* a stack-frame line is one that carries a location, not any line that opens with "at" ([#36](https://github.com/btnalit/pi-memory-evolution/issues/36)) ([684d6f0](https://github.com/btnalit/pi-memory-evolution/commit/684d6f0f8c7cc68af9d8ce52f1ac1338725616a2))


### Automation

* wait up to five minutes for npm to show a published version, not eighteen seconds ([#34](https://github.com/btnalit/pi-memory-evolution/issues/34)) ([72461e6](https://github.com/btnalit/pi-memory-evolution/commit/72461e6fa99ff7811494b99bec740aa5039d594c))


### Maintenance

* **deps-dev:** bump the development-minor-patch group across 1 directory with 3 updates ([#33](https://github.com/btnalit/pi-memory-evolution/issues/33)) ([7d39c05](https://github.com/btnalit/pi-memory-evolution/commit/7d39c053859aaed1aa62f4c683b88fca51347a57))

## [0.4.1](https://github.com/btnalit/pi-memory-evolution/compare/v0.4.0...v0.4.1) (2026-09-18)


### Bug Fixes

* recall from ordinary task prompts, and close the seams the 2026-09-17 review found ([#31](https://github.com/btnalit/pi-memory-evolution/issues/31)) ([9b34b18](https://github.com/btnalit/pi-memory-evolution/commit/9b34b18cdfb8d8892f16362f6c8ea1a788704ba2))

## [0.4.0](https://github.com/btnalit/pi-memory-evolution/compare/v0.3.2...v0.4.0) (2026-09-10)


### Features

* confirm memories from evidence already in hand, and let every kind go dormant ([#28](https://github.com/btnalit/pi-memory-evolution/issues/28)) ([150bdbd](https://github.com/btnalit/pi-memory-evolution/commit/150bdbd82a86b57eb43d1197251411d2bba35b3c))

## [0.3.2](https://github.com/btnalit/pi-memory-evolution/compare/v0.3.1...v0.3.2) (2026-09-10)


### Bug Fixes

* apply the candidate cap after the containment filter, not before ([#26](https://github.com/btnalit/pi-memory-evolution/issues/26)) ([58cccac](https://github.com/btnalit/pi-memory-evolution/commit/58cccac3ee9367a3c9c386ac9d0686198493a926))

## [0.3.1](https://github.com/btnalit/pi-memory-evolution/compare/v0.3.0...v0.3.1) (2026-09-10)


### Bug Fixes

* let a model correct a broken output contract instead of losing the source ([#24](https://github.com/btnalit/pi-memory-evolution/issues/24)) ([97cde15](https://github.com/btnalit/pi-memory-evolution/commit/97cde1593d466993ec37ca0de81c0fcba09ef2cc))

## [0.3.0](https://github.com/btnalit/pi-memory-evolution/compare/v0.2.7...v0.3.0) (2026-09-10)


### Features

* let the host choose which records the model may replace ([#23](https://github.com/btnalit/pi-memory-evolution/issues/23)) ([5d4c868](https://github.com/btnalit/pi-memory-evolution/commit/5d4c868da2348e3ac1e205fc4166e2beaffbc2e1))


### Bug Fixes

* give the answer the model's own ceiling instead of one we invented ([#21](https://github.com/btnalit/pi-memory-evolution/issues/21)) ([3eba18a](https://github.com/btnalit/pi-memory-evolution/commit/3eba18a5f49136e5c9581c46b92f54cdee6ee6aa))

## [0.2.7](https://github.com/btnalit/pi-memory-evolution/compare/v0.2.6...v0.2.7) (2026-09-09)


### Bug Fixes

* unblock an unenforceable cost ceiling and remove the duplication behind three drift bugs ([#19](https://github.com/btnalit/pi-memory-evolution/issues/19)) ([875cd82](https://github.com/btnalit/pi-memory-evolution/commit/875cd821859d73b02ad9ba9cda2c21ff772b772f))

## [0.2.6](https://github.com/btnalit/pi-memory-evolution/compare/v0.2.5...v0.2.6) (2026-09-09)


### Bug Fixes

* reach an allowlisted sibling model and give claims real headroom ([#16](https://github.com/btnalit/pi-memory-evolution/issues/16)) ([ffc47d1](https://github.com/btnalit/pi-memory-evolution/commit/ffc47d148355d5cbf2d77bb5edd1d0111947b7e1))

## [0.2.5](https://github.com/btnalit/pi-memory-evolution/compare/v0.2.4...v0.2.5) (2026-09-09)


### Bug Fixes

* recover memory jobs with bounded cross-provider fallback ([#14](https://github.com/btnalit/pi-memory-evolution/issues/14)) ([76cfa6f](https://github.com/btnalit/pi-memory-evolution/commit/76cfa6fcd257866d6ed98a5b6a9fd14cc1b914a7))

## [0.2.4](https://github.com/btnalit/pi-memory-evolution/compare/v0.2.3...v0.2.4) (2026-09-09)


### Bug Fixes

* correct the schema marker in docs and state the promise up front ([#12](https://github.com/btnalit/pi-memory-evolution/issues/12)) ([2a651c4](https://github.com/btnalit/pi-memory-evolution/commit/2a651c484af606ab66b0381b8a73afc11a660585))

## [0.2.3](https://github.com/btnalit/pi-memory-evolution/compare/v0.2.2...v0.2.3) (2026-09-09)


### Bug Fixes

* select the model's final answer and diagnose output failures ([#10](https://github.com/btnalit/pi-memory-evolution/issues/10)) ([c7b3e7d](https://github.com/btnalit/pi-memory-evolution/commit/c7b3e7dbbd6d73324fcbf473d9cfa118da19ee30))

## [0.2.2](https://github.com/btnalit/pi-memory-evolution/compare/v0.2.1...v0.2.2) (2026-09-08)


### Bug Fixes

* support npm 12 pack output and gate CLI compatibility ([#7](https://github.com/btnalit/pi-memory-evolution/issues/7)) ([4fde298](https://github.com/btnalit/pi-memory-evolution/commit/4fde29844b6d2c9e9497a656f75d8655e812d4c6))


### Maintenance

* **deps-dev:** bump the development-minor-patch group across 1 directory with 3 updates ([#9](https://github.com/btnalit/pi-memory-evolution/issues/9)) ([03ef2be](https://github.com/btnalit/pi-memory-evolution/commit/03ef2beed637cfaa5c9dae22b26060c6f330d754))
* **deps-dev:** bump typescript from 5.9.3 to 7.0.2 ([#5](https://github.com/btnalit/pi-memory-evolution/issues/5)) ([dc97e2c](https://github.com/btnalit/pi-memory-evolution/commit/dc97e2c3306a0c1b07c34675d1eebaa7c73aaa8d))

## [0.2.1](https://github.com/btnalit/pi-memory-evolution/compare/v0.2.0...v0.2.1) (2026-09-08)


### Automation

* gate changes and automate verified npm releases ([#2](https://github.com/btnalit/pi-memory-evolution/issues/2)) ([87f9245](https://github.com/btnalit/pi-memory-evolution/commit/87f9245ef799870723ef1f6478eb623d2a37a958))

## [0.2.0] - 2026-09-08

### Changed

- Rewrite the README as a concise Chinese project introduction and installation guide; move detailed operation/migration behavior to `docs/usage.md`
- Declare public npm distribution alongside native Pi Git/local installation
- Replace print-only package inspection with runtime-source, peer-dependency and documentation-link assertions
- Separate operation/project-based progress nomination from answer retrieval; pending states naming a bare repository remain eligible without per-path top-2 or answer deduplication
- Preserve important commit/push/test observations ahead of late inspection; retain completed operations before error/aborted responses without claiming whole-task completion
- Expand bounded active-user context scanning to 4096 entries/messages and collapse repeated topic-less continuations while preserving reset/unknown-topic barriers
- Capture natural requirement/preference/priority declarations without requiring a remember keyword; mixed statement/work sources are serialized separately instead of discarding progress
- Exclude internal memory lookups/owned-state observations from progress evidence; include operation-resource hints and explicit observation omissions
- Evidence-aware self-ranking after lexical gates, with separate host-assigned source weights, type-specific gradual freshness decay and non-cumulative explicit feedback
- Schema 2/3/4 → 5 transactionally adds feedback receipts without rewriting old memories/history or inventing evidence
- Withhold weaker proposed replacements and quarantine new conflicting variants instead of overwriting stronger user/tool evidence; fresh tool progress can still supersede prior manually corrected states
- Short named-attribute queries cannot substitute another subject/attribute after the right answer is suppressed; query-only Chinese `多少` cleanup and numeric-value handling
- General conversational query planning: separate asking/remembering phrases from the subject, retain current focus across multi-hop user follow-ups, and stop inheritance on explicit/unknown/reset topics
- Evidence-based IDF for unseen terms, mandatory literal resource constraints, focused-context gates, bounded length normalization, and reduced weight for quoted questions rather than their answers
- Track redundant facets per origin and evidence kind so a project-state replay note cannot hide a preference/fact answering the same question
- Increase model deadline from 30 to 120 seconds and output cap from 2048 to 8192 tokens (bounded by model capability); allow up to 64 KB of validated result JSON without relaxing claim limits
- Replaced signal/maturity/speak/proposal/approval/plan machinery with direct automatic memory evolution
- Reuse Pi 0.85's active model and public `modelRegistry.complete`, including provider authentication
- Store claims, sources, jobs and actual before/after history in transactional SQLite (built-in Bun/Node APIs)
- One-time, read-only JSONL migration; unknown origins retain a visible `legacy` label, originals preserved
- Topic-based recall across sessions and directories, including existing legacy claims without adoption
- Capture origin is provenance and a conservative write safeguard, no longer a recall eligibility filter
- Raw summaries never provide a lifecycle-bypassing fallback
- Require Node 22.19+ for Node development/runtime, matching Pi 0.85's engine requirement; support the standalone Pi Bun binary

### Added

- Isolated real-Pi installation smoke tests for packed artifacts, Git install/update/old-pin transitions, and native npm install through a loopback registry; verify idempotent registration and memory/history preservation on removal
- `docs/testing.md` describing installation, fake-model integration and live-provider validation boundaries
- `/memory learning` capture/nomination diagnostics and persistent changed-record outcomes in status, distinguishing processed jobs from actual learning
- Long-task, interruption/cancel-recovery, operation-resource, natural-intent and mixed-authority regressions; real-Pi commit/failed-push followed by 12 diagnostics, plus read-only historical replay
- Host-assigned evidence basis/method/source/date, bounded evidence and aging labels in injection, separate quality factors in show/explain, lifecycle exclusion diagnostics
- `/memory feedback <id> useful|unhelpful|accurate|incorrect` and narrow exact-ID user feedback statements, without paid learning calls; replay/late-event protection, quarantine/undo, unchanged evidence clock
- Read-only `memory_recall` tool for a second explicit-topic lookup during a task, bounded to 3 claims / 2048 bytes with no query persistence in the memory database
- Core-quality regressions and real Pi tool/feedback/provider-payload round trips with a loopback fake model
- `/memory explain [query]`: bounded transient recall diagnostics, normalized focus/context, candidate rejection reasons and last automatic injection counts; no query/body history persisted
- Multi-domain Chinese/English natural-question regressions, learned-alias paraphrases, multi-hop attribute refinement, unknown-topic barriers, quoted-question distractors and real-Pi provider-payload validation
- Automatic startup and 15-second timer recovery across origins, with persisted 1m/5m/15m/1h backoff and a five-failure per-source cap plus pause warning
- Safe fixed-code failure diagnostics, attempt/failure counts, last failure and next retry times in `/memory status`; manual evolve remains an optional one-off override
- Transactional schema 2/3 → 4 migration preserving memory/history, automatically discovering old failures without inventing missing diagnostics
- Recovery regressions for durable scheduling, cancellations, concurrent leases, backlog draining, migration and real-Pi timer-driven retries with a loopback fake model
- Background consolidation after compaction or explicit user corrections, with bounded output/deadline and shutdown cancellation
- Source idempotency, job leases, stale-result guards, exact-content suppression, and indexed/cached reads
- Direct history/undo/search/status/evolve/adopt commands; no owner approval required
- Strict typechecking, reproducible development dependencies, real multi-process tests and an optional real-Pi loopback-model test (local commands, not an installed CI workflow)
- Current-branch installation/update, source deduplication, bounded retry behavior, command limits and storage recovery documentation
- Paginated current/all/legacy memory browsing and provenance in `/memory show`
- Follow-up regression cases and mixed lifecycle sequence testing
- Bounded active-user context for vague follow-ups, without assistant/tool/digest feedback
- Origin/source labels in injected claims; global list/search/history/retry and an optional `list here` view
- Real-Pi tests that restart in another directory to verify cross-session recall, topic changes and forget
- Word/concept retrieval with query coverage, document-frequency weighting, weak-result cutoffs and literal path handling
- Bounded bilingual `searchTerms`, validated/persisted/undoable without refreshing evidence dates
- Tool-backed completed-work observations that may only replace host-nominated existing project states
- Schema 2 → 3 marker upgrade preserving existing records/history; older builds require a matching backup for rollback
- Real-Pi bilingual/alias and temporary Git commit + failed-push tests, with no live model charges

### Fixed

- Natural recall questions failing or selecting the memory implementation because generic asking words diluted the actual topic
- Recall questions containing `remember` accidentally triggering a paid learning call; explicit learning instructions remain supported
- Unknown single-character subjects and Chinese question-particle cleanup accidentally becoming topic-less continuations or spurious query fragments
- Failed jobs remaining stuck until manual retry, and missing durable failure reasons/times
- Synchronize leases with longer deadlines (150 seconds by default); recover expired jobs with bounded backoff and release shutdown-cancelled work without consuming failure budgets
- False approval/verification, ineffective thresholds and dropped deferred proposals: obsolete workflow removed
- Cross-process lost updates and partial JSONL writes: transactional database replaces multi-file mutation
- Parent-summary recall bypass, correction/backfill invalidation and repeated startup scans
- CJK byte-budget overflow, truncated trust guidance, literal identifier corruption and timestamp string ordering
- Common credential leaks, pending-source replay after suppression, async error handling and provider timeout handling
- Control-character normalization and multiline quoted/YAML credential redaction
- Nested/mixed Markdown fences, recursive glob preservation and sibling progress headings
- Colon-ambiguous scoped IDs, implicit wildcard recall and same-batch cross-kind duplicates
- Pending repeats surviving forget, unchanged legacy children lost on correction, and suppression history lost on adoption
- Invalid before/after undo pairings, indexed identity/hash mismatches, malformed source jobs and DDL on unsupported schemas
- Model-switch provenance, poisoned background queues, UI errors misreporting committed changes and post-shutdown reopening
- English and long-sentence matching excerpts, unreachable legacy pages and smoke-test startup/cleanup failures
- Pin/unpin, adoption and undo making old project-state evidence appear fresh
- Cwd-restricted recall that contradicted the intended cross-session memory behavior
- Weak matches such as `有没有问题` selecting `没有 CI`, and context-free continuation pulling arbitrary recent claims
- Recall deduplication hiding distinct same-text facts from different origins
- Weak secondary results promoted by CJK fragments, path-component words and insufficient relevance coverage
- Current-cwd tie preference; source labels are not authority or verification weights
- Common Chinese/English memory-boundary questions missing the actual user preference
- Ordinary completed work not reaching evolution, leaving tracked project progress stale until compaction
- Corrections retaining search aliases from old content, and forgetting a target leaving queued progress observers eligible

## Legacy 0.1 history

The phase entries below are historical implementation notes, **not current behavior or
current safety guarantees**. Approval, shadow mode, thresholds, raw-summary recall and
execution plans described here were removed in 0.2. Legacy document paths refer to the
files as they existed then; see Git history or the `v0.1.0` tag for those versions.

## [P11] - 2026-09-03

### Added

- Bounded structural extraction from labeled compaction-summary sections
- Provisional `fact`, `preference`, `decision` and `project_state` records
- Idempotent startup hydration for summaries created before the extractor
- Regression coverage for section boundaries, deduplication, limits and sensitive bullets

### Safety

- Extraction is deterministic and offline; it never infers facts from unlabeled prose
- Extracted records remain provisional until explicitly confirmed by the owner

## [P10] - 2026-09-03

### Added

- Local `recent` / `durable` / `pinned` memory layers
- Deterministic lexical + layer-authority retrieval fused with Reciprocal Rank Fusion
- Append-only `memory-actions.jsonl` lifecycle projection
- Explicit `/memory` commands for list, confirm, correct, forget, pin, conflict and resolve
- Fail-closed exclusion of forgotten, conflicted and expired memories

### Changed

- Compaction summaries enter the recent/provisional layer by default

## [P9] - 2026-09-03

### Added

- Durable `memories.jsonl` storage for successful Pi compaction summaries
- Prompt-relevant cross-session retrieval using Latin-word and CJK-bigram matching
- Continuation-prompt fallback to the most recent durable context
- Runtime digest injection of selected durable memories
- Basic redaction of common API keys, tokens, passwords and secrets before persistence
- Deduplication by source compaction entry id and malformed-record tolerance

### Changed

- `session_compact` now persists the actual `compactionEntry.summary` while continuing to enable signal collection
- `before_agent_start` now uses the raw user prompt to select relevant durable memories
The format is based on [Keep a Changelog](https://keepachangelog.com/), grouped by phase.

## [P8] - 2026-08-13

### Added

- Evidence contribution derived as `weight × relevance` (replaces hardcoded 0) and read into maturity scoring
- Configurable speak-gate thresholds (`thresholds.json`): speakThreshold / priorityQueueThreshold / dailyDigestThreshold / suggestionLimit / strategicLimit, defaulting to Hermes values
- Real-environment drill evidence: current pi session verified to emit agent_end signals and maturation runs in real time
- Real pi compact fix: rpc sessions now compact successfully via multi-message accumulation (10+ alternating turns), firing a real session_compact event
- Compact-drill configuration reverted: the temporary `compaction.keepRecentTokens=2000` setting (drill aid) was removed — multi-message accumulation is the actual fix (25K-token sessions compact under the default 20000 budget)

### Changed

- `evaluateCandidate` accepts optional thresholds (defaults unchanged)
- Evidence strength now sums the contribution field

### Fixed

- Contribution field was a hardcoded 0 in evidence records (P2 gap)
- Feedback collection (P1 gap): real pi `turn_end.message` carries the assistant reply, not the user input, so correction keywords were never extracted in production; feedback is now collected from user-role messages in the `agent_end` batch (verified in a real rpc session)

## [P7] - 2026-08-13

### Added

- Approval identity recording: `approvedBy`/`approvedAt` now carry the deciding role (`assistant`/`user`) or `expiry` for auto-rejected proposals
- Verified signal word-boundary matching: `unverified`/`未验证通过`/`not verified` no longer trigger a verified transition
- Negated verification guard (`未验证通过`/`未验证完成`/`未通过验证`/`not verified`/`not verification passed`/`never verified`)
- Shadow calibration observation guide in `docs/design.md`

### Changed

- `transitionProposal` accepts an optional approval identity payload (approved/rejected only)
- Auto-approval journal lines now include the deciding role

### Fixed

- `unverified P-xxx` previously advanced implemented proposals to verified (substring match on `verified`); now stays implemented

## [P6] - 2026-08-13

### Added

- Word-boundary approval matching: `approved`/`token`/`okay` no longer trigger approval decisions
- Negated approval guard (`不执行`/`不批准`/`不同意`/`不可以` now reject instead of approve)
- Evidence carry: matured candidates and execution plans now include real collected evidence records
- Execution plan archive: terminal proposals move plans to `executions/archive/`, purged after 90 days
- Verified signal trigger: implemented proposals advance to verified via agent message with a verification keyword

### Fixed

- Residual false-approval vector: tool results can no longer trigger approval decisions (role whitelist)

## [P5] - 2026-08-13

### Added

- Proposal lifecycle state machine (pending_user_approval → approved/rejected → implemented → verified, with failed/rollback_required paths)
- Auto-approval channel: proposals surface in the runtime digest; the agent approves/rejects by referencing the proposal id; 24h expiry auto-rejects
- Record-first evolution executor: approved proposals produce markdown execution plans in `executions/`

### Changed

- Proposal approval moved from `ui.confirm()` to the auto-approval channel

## [P4] - 2026-08-13

### Added

- Speak gate consuming matured candidates: priority/speak scoring, risk dampeners, daily quotas, traceable decisions
- Proposal queue: approved candidates written as proposals

## [P3] - 2026-08-13

### Added

- Runtime digest injection into every session (`before_agent_start`), <2KB, expiry-stamped, advisory-only

## [P2] - 2026-08-07

### Added

- Memory evaluation using the Hermes maturation formula (evidence-driven, "time is not evidence")
- Agenda engine: state machine, unmatched-signal clustering, maturation pipeline
- Shadow mode: evaluation writes candidates and journal only, never triggers user-visible actions

## [P1] - 2026-08-05

### Added

- Signal collection: session stats, projection notices, user feedback → `signals.jsonl`
- Evolution journal (`evolution_journal.md`)
- Compaction-gated collection trigger and subagent-process skip

## [P0] - 2026-08-04

### Added

- Extension skeleton with capability probing and version-decoupling adapter layer
- `before_agent_start` lifecycle hook placeholder
- node:test suites
