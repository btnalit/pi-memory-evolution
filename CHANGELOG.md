# Changelog

All notable changes to pi-memory-evolution are documented here.

## [0.16.2](https://github.com/btnalit/pi-memory-evolution/compare/v0.16.1...v0.16.2) (2027-01-02)


### Bug Fixes

* **learning:** a change the word list does not know is made by what the person typed ([#191](https://github.com/btnalit/pi-memory-evolution/issues/191)) ([03af90e](https://github.com/btnalit/pi-memory-evolution/commit/03af90ee38d073934c2711b933990b8b4185d8bb))
* **memory:** a change reaches what it changes, however it is said and however often it is on record ([#184](https://github.com/btnalit/pi-memory-evolution/issues/184)) ([2d26dc7](https://github.com/btnalit/pi-memory-evolution/commit/2d26dc7929277f7dd7f5f7146d5768fb46daf64a))
* **memory:** a change said beside something else retires the old rule, and one of two rules in a message outlives the other ([#192](https://github.com/btnalit/pi-memory-evolution/issues/192)) ([8d4abf0](https://github.com/btnalit/pi-memory-evolution/commit/8d4abf0073515f289df0db2fc95fba3c88c4deef))
* **memory:** what the person does in one project stays there, and a correction counts as said ([#193](https://github.com/btnalit/pi-memory-evolution/issues/193)) ([21af1c1](https://github.com/btnalit/pi-memory-evolution/commit/21af1c132da5bec49390145e3124661ee1851ff0))
* **memory:** what the person said last holds, in the same words and however late it is learned ([#182](https://github.com/btnalit/pi-memory-evolution/issues/182)) ([ff478f1](https://github.com/btnalit/pi-memory-evolution/commit/ff478f1bbb3eb9f9bf14365df46935ba7bd706a7))
* **memory:** what the person turns down goes in every wording, and with each value it had ([#190](https://github.com/btnalit/pi-memory-evolution/issues/190)) ([06bf83c](https://github.com/btnalit/pi-memory-evolution/commit/06bf83ca202af34c76b125ea7349cfc61ea87575))
* **memory:** what was forgotten or taken back stays so when its successor is said again or asked for once ([#194](https://github.com/btnalit/pi-memory-evolution/issues/194)) ([b53c03d](https://github.com/btnalit/pi-memory-evolution/commit/b53c03d610495f3690eef6f87a7b877f1d039b37))
* **profile:** the newer of two things said outright can be told apart in the resident block ([#188](https://github.com/btnalit/pi-memory-evolution/issues/188)) ([f2f4046](https://github.com/btnalit/pi-memory-evolution/commit/f2f404696d85781694cce30c3d44b067879b8440))
* **recovery:** nothing waiting to be learned is given up for good ([#186](https://github.com/btnalit/pi-memory-evolution/issues/186)) ([61e2efb](https://github.com/btnalit/pi-memory-evolution/commit/61e2efb8d2d4098200e9fe9f21ef8965aa45f25f))
* **speaker:** a message an extension sent is still not the person's after Pi restarts ([#187](https://github.com/btnalit/pi-memory-evolution/issues/187)) ([acfa457](https://github.com/btnalit/pi-memory-evolution/commit/acfa457d3884931847308c52c09ed24201f66ac3))


### Automation

* run the checks on macOS too, without requiring them ([#185](https://github.com/btnalit/pi-memory-evolution/issues/185)) ([69f53d5](https://github.com/btnalit/pi-memory-evolution/commit/69f53d554e3854aeaf1c87ac3e313bec76c5d181))
* run the macOS checks once a day on their own, so a missing machine does not mark main as failed ([#189](https://github.com/btnalit/pi-memory-evolution/issues/189)) ([ff54073](https://github.com/btnalit/pi-memory-evolution/commit/ff54073ea47919be9d88c457281f79bcf896b8f5))

## [0.16.1](https://github.com/btnalit/pi-memory-evolution/compare/v0.16.0...v0.16.1) (2027-01-01)


### Bug Fixes

* **profile:** check a stated rule again when the person says it again ([#181](https://github.com/btnalit/pi-memory-evolution/issues/181)) ([c7d00da](https://github.com/btnalit/pi-memory-evolution/commit/c7d00dadf1feea585512941fc680855178e2b22f))


### Automation

* bump googleapis/release-please-action from 5.0.3 to 5.0.4 in the actions-minor-patch group ([#178](https://github.com/btnalit/pi-memory-evolution/issues/178)) ([b5d79f6](https://github.com/btnalit/pi-memory-evolution/commit/b5d79f61605886d0e9c36830c3f29c3aad5aeb8f))


### Maintenance

* **deps-dev:** bump the development-minor-patch group with 2 updates ([#179](https://github.com/btnalit/pi-memory-evolution/issues/179)) ([14be01c](https://github.com/btnalit/pi-memory-evolution/commit/14be01cfdd82ea922d0dcc4cc12fe4b0a506b1e7))

## [0.16.0](https://github.com/btnalit/pi-memory-evolution/compare/v0.15.0...v0.16.0) (2026-12-25)


### ⚠ BREAKING CHANGES

* **profile:** the resident block is on by default. The habits that apply where you work now stand in front of every session, as at most 20 lines and 3 KB in the system prompt: one you said outright at once, one inferred from your sessions once you say it again after it joined your profile. It is on before it is proven: its echo test failed with a real model on the first design, the fix is checked in code and simulation only, and how much it helps was not measured. For sessions that showed the lines, what you typed is kept, with the secrets it recognizes taken out, until their summary is learned from, and a sentence of yours that backs a habit stays with it as a quote. `"resident": false` in `dream.json` turns it off and leaves habits on. If a line made the agent do the wrong thing, `/memory forget <id>` takes it out, and please [report it](https://github.com/btnalit/pi-memory-evolution/issues/new?template=habit.yml). [Read more](https://github.com/btnalit/pi-memory-evolution/blob/main/docs/usage.md#the-lines-in-front-of-every-session).

### Features

* **command:** list what else says a record that was forgotten or corrected ([84fd96b](https://github.com/btnalit/pi-memory-evolution/commit/84fd96bd52161f31a79da0a4ca7896dd7b2df1d5))
* **profile:** the resident block is on by default (behaviour change) ([#149](https://github.com/btnalit/pi-memory-evolution/issues/149)) ([13784d4](https://github.com/btnalit/pi-memory-evolution/commit/13784d42b22c49a3a75eb9450bb867375f6ab8a4))


### Bug Fixes

* **dream:** count where a line was said through merges, duplicates and undos ([7881155](https://github.com/btnalit/pi-memory-evolution/commit/78811558f6ea82661286b08eca087be1c095b3fa))
* **dream:** do not make a new habit wait a version when a model brings no answer ([#174](https://github.com/btnalit/pi-memory-evolution/issues/174)) ([f06f3a0](https://github.com/btnalit/pi-memory-evolution/commit/f06f3a0f7180ea6d2706f5e37393207d47f77c51))
* **dream:** keep a habit whose records may say it in another language ([7881155](https://github.com/btnalit/pi-memory-evolution/commit/78811558f6ea82661286b08eca087be1c095b3fa))
* **profile:** a rule you state outright is asked about by itself, and joins your profile at the next dream once two answers agree that it is one ([e4b4cbf](https://github.com/btnalit/pi-memory-evolution/commit/e4b4cbf1477a8d9e0f054b52f59c546550bcc676))
* **profile:** new habits are inferred only from sessions known to be yours: those from before this upgrade no longer count towards a new one, and habits already in your profile stay ([e4b4cbf](https://github.com/btnalit/pi-memory-evolution/commit/e4b4cbf1477a8d9e0f054b52f59c546550bcc676))
* **recall:** read a path the same in bold type, with a slash at its end or a Chinese mark behind it ([84fd96b](https://github.com/btnalit/pi-memory-evolution/commit/84fd96bd52161f31a79da0a4ca7896dd7b2df1d5))

## [0.15.0](https://github.com/btnalit/pi-memory-evolution/compare/v0.14.0...v0.15.0) (2026-12-25)


### Features

* **host:** give each digest line with its record ([#169](https://github.com/btnalit/pi-memory-evolution/issues/169)) ([71037cc](https://github.com/btnalit/pi-memory-evolution/commit/71037cc00d7443a5f7e3b3e0fa96ba11c6fc21ef))


### Bug Fixes

* **dream:** date a turned-down habit by the person's own act ([#170](https://github.com/btnalit/pi-memory-evolution/issues/170)) ([5235b11](https://github.com/btnalit/pi-memory-evolution/commit/5235b11c2f0e5c736adba58395343ad92a42db4c))
* **learning:** keep what the person forgot or corrected out of later summaries ([#167](https://github.com/btnalit/pi-memory-evolution/issues/167)) ([61e63d7](https://github.com/btnalit/pi-memory-evolution/commit/61e63d7793a65b2711381b44a4bea6a87d135584))


### Automation

* **release:** wait longer for npm to show a published version ([#171](https://github.com/btnalit/pi-memory-evolution/issues/171)) ([391cc9b](https://github.com/btnalit/pi-memory-evolution/commit/391cc9b6eb9278f5fc2c1f1b3343d5406fe4b72c))

## [0.14.0](https://github.com/btnalit/pi-memory-evolution/compare/v0.13.1...v0.14.0) (2026-12-24)


### Features

* **admin:** erase a user's memory for good, beside running Pi processes (`erase()`) ([#159](https://github.com/btnalit/pi-memory-evolution/issues/159)) ([5d7ed48](https://github.com/btnalit/pi-memory-evolution/commit/5d7ed487a116c0f1e33853f502d509fb61638eac))
* **admin:** how the memory is doing, as plain JSON (`status()`) ([#162](https://github.com/btnalit/pi-memory-evolution/issues/162)) ([3db3855](https://github.com/btnalit/pi-memory-evolution/commit/3db38557516fc9239c375ba1bea507f55b854ba8))
* **admin:** the person's profile and the export as an object for a host's own page ([#157](https://github.com/btnalit/pi-memory-evolution/issues/157)) ([f791fc2](https://github.com/btnalit/pi-memory-evolution/commit/f791fc2fe66e8147429255196c81fdcb000e2896))
* **host:** choose what learning may send, and ask before each background model call (`learningFilter`, `beforeRequest`) ([#166](https://github.com/btnalit/pi-memory-evolution/issues/166)) ([54f7b78](https://github.com/btnalit/pi-memory-evolution/commit/54f7b782ae16f57ee934c8a3bed0b0bdfea6326a))
* **host:** give a host what memory tells the person, and let it do without /memory ([#156](https://github.com/btnalit/pi-memory-evolution/issues/156)) ([3b39eed](https://github.com/btnalit/pi-memory-evolution/commit/3b39eed66665fa18917f378c4cbba4ade0852c53))
* **host:** hand the resident block to a host that keeps its system prompt ([#154](https://github.com/btnalit/pi-memory-evolution/issues/154)) ([479ab56](https://github.com/btnalit/pi-memory-evolution/commit/479ab56939f8e7708fc812dc9fe2602f312f8cb7))
* **host:** learn only from what is said after a time the host gives (`learnFrom`) ([#158](https://github.com/btnalit/pi-memory-evolution/issues/158)) ([786c27d](https://github.com/btnalit/pi-memory-evolution/commit/786c27df4a643a1f067e037b42afce3dfbe66de3))


### Bug Fixes

* **dream:** a record forgotten or corrected during a run is not sent in its later merge calls ([#161](https://github.com/btnalit/pi-memory-evolution/issues/161)) ([8d67951](https://github.com/btnalit/pi-memory-evolution/commit/8d679516f2892010da97eeed7768e12426348e47))
* **dream:** a source that holds what the person forgot or corrected is not quoted any more ([#163](https://github.com/btnalit/pi-memory-evolution/issues/163)) ([850583e](https://github.com/btnalit/pi-memory-evolution/commit/850583ef597f09ddf1c341617e35c2d63e4e3731))
* **memory:** a forgotten profile line comes back when the rule is said again, and a merge under way writes nothing forgotten back ([#165](https://github.com/btnalit/pi-memory-evolution/issues/165)) ([0a74133](https://github.com/btnalit/pi-memory-evolution/commit/0a7413369d1d2deeb1e44e10c956bbd667f42b37))
* **routing:** ask a stand-in when no model answers about habits, and say so when none does ([#160](https://github.com/btnalit/pi-memory-evolution/issues/160)) ([3049a56](https://github.com/btnalit/pi-memory-evolution/commit/3049a563127c4180f84c8ea18d2f689f11c43285))


### Build

* ship the package compiled too, with type declarations ([#164](https://github.com/btnalit/pi-memory-evolution/issues/164)) ([38a5d85](https://github.com/btnalit/pi-memory-evolution/commit/38a5d8507a2472bba4aceef260336268f8b478dd))

## [0.13.1](https://github.com/btnalit/pi-memory-evolution/compare/v0.13.0...v0.13.1) (2026-12-23)


### Bug Fixes

* **commands:** a change by hand prints the command that takes it back ([#148](https://github.com/btnalit/pi-memory-evolution/issues/148)) ([87f0add](https://github.com/btnalit/pi-memory-evolution/commit/87f0adde968dbce573897328d9bab8b7296bf568))
* **dream:** free tidying keeps records about something else ([#150](https://github.com/btnalit/pi-memory-evolution/issues/150)) ([b44e0c4](https://github.com/btnalit/pi-memory-evolution/commit/b44e0c4b6368fd38b4e8978bc6cf501a70344b0f))
* **recall:** a name written as one word or two is the same name ([#152](https://github.com/btnalit/pi-memory-evolution/issues/152)) ([ed8c70e](https://github.com/btnalit/pi-memory-evolution/commit/ed8c70e1d38166d6532919194d2802ce60bfe12a))
* **recall:** find a name in any case, and do not take MySQL for PostgreSQL ([#146](https://github.com/btnalit/pi-memory-evolution/issues/146)) ([fdc8c84](https://github.com/btnalit/pi-memory-evolution/commit/fdc8c844b2ed687192b308c8e491abcf87323a21))
* **store:** an export leaves out the person's turns that wait to be learned from ([#151](https://github.com/btnalit/pi-memory-evolution/issues/151)) ([f2e815d](https://github.com/btnalit/pi-memory-evolution/commit/f2e815dc0d600e0594213e49c7474470cc240980))

## [0.13.0](https://github.com/btnalit/pi-memory-evolution/compare/v0.12.2...v0.13.0) (2026-12-23)


### ⚠ BREAKING CHANGES

* **profile:** habits are on by default. Dreaming now also finds what you keep saying across sessions and keeps it as a preference, with at most two more model calls a run. Some will be wrong: in two simulated runs 5 of 32 and 1 of 13 were. A notice at the start of a session says what came in or left; `/memory profile` lists them, `/memory forget <id>` takes one out, `/memory profile undo` takes back a version, and `"habits": false` in `dream.json` turns them off. Nothing is sent for you: [report a wrong one](https://github.com/btnalit/pi-memory-evolution/issues/new?template=habit.yml), and [read more](https://github.com/btnalit/pi-memory-evolution/blob/main/docs/usage.md#when-a-habit-is-wrong).
* **recall:** a dormant project state answers a direct question about it (behaviour change) ([#108](https://github.com/btnalit/pi-memory-evolution/issues/108))

### Features

* **dream:** habits are timed by data days: first-day sessions, per-project clocks, exit line ([#121](https://github.com/btnalit/pi-memory-evolution/issues/121)) ([aba69e2](https://github.com/btnalit/pi-memory-evolution/commit/aba69e222f92e2e98596fa414c398de91875b151))
* **dream:** Phase 3 foundation: where records were said ([#119](https://github.com/btnalit/pi-memory-evolution/issues/119)) ([8b99b2f](https://github.com/btnalit/pi-memory-evolution/commit/8b99b2fa0cf2c78a18c48d4b42fc2df9b1249d4e))
* **dream:** the person's profile: habits join and leave at versions settled every 7 data days ([#122](https://github.com/btnalit/pi-memory-evolution/issues/122)) ([0db52cd](https://github.com/btnalit/pi-memory-evolution/commit/0db52cd631462b6ef51db9903a99835ee4c42ced))
* **dream:** undo a version of the profile, record by record, as an anchor (T6) ([#123](https://github.com/btnalit/pi-memory-evolution/issues/123)) ([09b84ed](https://github.com/btnalit/pi-memory-evolution/commit/09b84ed62407438169cb886b46fc544fc2f5ddb6))
* host digest delivery and host filter ([#94](https://github.com/btnalit/pi-memory-evolution/issues/94)) ([0fe5b2a](https://github.com/btnalit/pi-memory-evolution/commit/0fe5b2a83b115c76b0812331a22b1ef61936032e))
* host embedding options (store directory, host-set policy) ([#93](https://github.com/btnalit/pi-memory-evolution/issues/93)) ([aed49ec](https://github.com/btnalit/pi-memory-evolution/commit/aed49ecebf2b69fee2a0ee12161f4d580a759bd4))
* host request headers for background model calls ([#96](https://github.com/btnalit/pi-memory-evolution/issues/96)) ([908656f](https://github.com/btnalit/pi-memory-evolution/commit/908656fa8565c54676ca7e24d81afe5e7664aea7))
* **learning:** only a person's own words are user statements; mark sessions nobody typed in ([#118](https://github.com/btnalit/pi-memory-evolution/issues/118)) ([9221d4d](https://github.com/btnalit/pi-memory-evolution/commit/9221d4d67b57e6d3b25c83c2be3d8bed97f6154a))
* **memory:** /memory notmine for records filed as your words that you did not write ([#120](https://github.com/btnalit/pi-memory-evolution/issues/120)) ([2633b42](https://github.com/btnalit/pi-memory-evolution/commit/2633b42197d2470aa8ffb840bfddfa83d8901485))
* **profile:** a habit's wording is checked before it comes in, and stands from then on ([#139](https://github.com/btnalit/pi-memory-evolution/issues/139)) ([1e0bd80](https://github.com/btnalit/pi-memory-evolution/commit/1e0bd800e6212aeedac36fc4eb7f6ef1c9c56010))
* **profile:** F17, the person's own words checked before a summary counts where the resident block was shown ([#132](https://github.com/btnalit/pi-memory-evolution/issues/132)) ([3906cbf](https://github.com/btnalit/pi-memory-evolution/commit/3906cbf15b3fe9517ad48798b58979e853dc8513))
* **profile:** F18, a member that would leave only because F17 set its sessions aside goes out on probe instead ([#133](https://github.com/btnalit/pi-memory-evolution/issues/133)) ([f6902c2](https://github.com/btnalit/pi-memory-evolution/commit/f6902c26903f8e2672d408d99abf21894e9ca967))
* **profile:** habits are on by default (behaviour change) ([#145](https://github.com/btnalit/pi-memory-evolution/issues/145)) ([e340a50](https://github.com/btnalit/pi-memory-evolution/commit/e340a50c5d3f9b8224d37fd7e70df59551ee7585))
* **profile:** habits the person says outright join at once (T5, F9) ([#126](https://github.com/btnalit/pi-memory-evolution/issues/126)) ([c2b7a6f](https://github.com/btnalit/pi-memory-evolution/commit/c2b7a6f928b8e552a138ff020850177ba5856ece))
* **profile:** PR-8, one test for the resident block, a failed probe check still fixes it, version notice and acceptance line 2 (F13, F14, F15, T9, T11) ([#130](https://github.com/btnalit/pi-memory-evolution/issues/130)) ([f1db74a](https://github.com/btnalit/pi-memory-evolution/commit/f1db74a40db135f90e76cba4b933ebce1c5cb72f))
* **profile:** the exit line looks at the last 6 gaps, not 5; acceptance lines 1 and 2, final ([#137](https://github.com/btnalit/pi-memory-evolution/issues/137)) ([ce65f39](https://github.com/btnalit/pi-memory-evolution/commit/ce65f39c31fef757d8432fab8217bffab15f7d5f))
* **profile:** the probe takes a long-shown inferred line out of the resident block until the person says it again (T8, F11, F12) ([#129](https://github.com/btnalit/pi-memory-evolution/issues/129)) ([1de264f](https://github.com/btnalit/pi-memory-evolution/commit/1de264ff71b0801ae7761bfd347d8dd67272e175))
* **profile:** the resident block puts the profile into the system prompt, off by default (T7, F10) ([#128](https://github.com/btnalit/pi-memory-evolution/issues/128)) ([9ea8398](https://github.com/btnalit/pi-memory-evolution/commit/9ea8398502d417c9be65d145732d5e997dcf58a2))
* **profile:** the words that lay a line down must speak of it ([#140](https://github.com/btnalit/pi-memory-evolution/issues/140)) ([022671c](https://github.com/btnalit/pi-memory-evolution/commit/022671c33ef916e8c8c3838ccb4438894c03aa20))
* **recall:** a dormant project state answers a direct question about it (behaviour change) ([#108](https://github.com/btnalit/pi-memory-evolution/issues/108)) ([1018b5b](https://github.com/btnalit/pi-memory-evolution/commit/1018b5b465420bdd0d27c0127afc998f5d3075d3))
* structured admin interface for hosts ([#95](https://github.com/btnalit/pi-memory-evolution/issues/95)) ([f1f1608](https://github.com/btnalit/pi-memory-evolution/commit/f1f1608e322aa67a467a4bbc606b8095fc916622))


### Bug Fixes

* **admin:** list the preferences as preferences(), not profile() ([#143](https://github.com/btnalit/pi-memory-evolution/issues/143)) ([72a0075](https://github.com/btnalit/pi-memory-evolution/commit/72a00751bc1dfbadfbcf41e62bf8e93df99712f7))
* **digest:** standalone installs keep the 0.12 evidence labels ([#110](https://github.com/btnalit/pi-memory-evolution/issues/110)) ([52c1748](https://github.com/btnalit/pi-memory-evolution/commit/52c17486ef9f17b69eedc8c951ef4dd943c4fb4b))
* document that undo and resolve no longer leave words blocked without reason ([#113](https://github.com/btnalit/pi-memory-evolution/issues/113)) ([e3c4421](https://github.com/btnalit/pi-memory-evolution/commit/e3c4421eb902864fc990a7d0f071ddfdec989069))
* **dream:** a carried-out replacement retires the older pattern only once it is written (review F6) ([#124](https://github.com/btnalit/pi-memory-evolution/issues/124)) ([5d5b37b](https://github.com/btnalit/pi-memory-evolution/commit/5d5b37b76998e85dd71f32def9f993d9c2cf68b8))
* **dream:** a rewrite keeps its record's ids; an all-rejected reply is an answer ([#106](https://github.com/btnalit/pi-memory-evolution/issues/106)) ([54e7300](https://github.com/btnalit/pi-memory-evolution/commit/54e73003f0cef4f5493f8242aa977be39cbc55c7))
* **dream:** a state never becomes a preference or a decision ([#138](https://github.com/btnalit/pi-memory-evolution/issues/138)) ([c730d60](https://github.com/btnalit/pi-memory-evolution/commit/c730d60b451ec88f0b005cd40c5d26a75a0dc72d))
* **dream:** don't resend a group already judged tidy when one record joins it ([#107](https://github.com/btnalit/pi-memory-evolution/issues/107)) ([89cf135](https://github.com/btnalit/pi-memory-evolution/commit/89cf135dee061c84b7f533839c478852354535e2))
* **dream:** reject a merge that drops a number or id one of its records stated ([#103](https://github.com/btnalit/pi-memory-evolution/issues/103)) ([25ba5bb](https://github.com/btnalit/pi-memory-evolution/commit/25ba5bb8a9d1b5bf6e62470f7c96639743d8fe29))
* **evolve:** wait for learning this process already started ([#104](https://github.com/btnalit/pi-memory-evolution/issues/104)) ([89da9b6](https://github.com/btnalit/pi-memory-evolution/commit/89da9b62b670c72451e507a803ac98ebabc1ca2e))
* keep a versioned file name as one critical token ([#112](https://github.com/btnalit/pi-memory-evolution/issues/112)) ([0f5d1af](https://github.com/btnalit/pi-memory-evolution/commit/0f5d1af802cd820a6e374a19055a0f8507f81311))
* keep the newest state of what a revived answer names in view ([#115](https://github.com/btnalit/pi-memory-evolution/issues/115)) ([f290c5d](https://github.com/btnalit/pi-memory-evolution/commit/f290c5d4b34c6077cf680b0bed645a0a622f8a2a))
* lead with the newest of records a question cannot tell apart, and stop a weaker source confirming what it disputed ([#116](https://github.com/btnalit/pi-memory-evolution/issues/116)) ([4ed132f](https://github.com/btnalit/pi-memory-evolution/commit/4ed132f9194214778187acc903c207ae9f19e064))
* **learning:** ask every project state for the status tag dreaming reads ([#117](https://github.com/btnalit/pi-memory-evolution/issues/117)) ([1a9f053](https://github.com/btnalit/pi-memory-evolution/commit/1a9f053725fafa016a0d68b3f75fe70cb59cf526))
* list revived project states newest first ([#111](https://github.com/btnalit/pi-memory-evolution/issues/111)) ([4512952](https://github.com/btnalit/pi-memory-evolution/commit/451295218b34f52d75e7da3e67f16b711e21b955))
* **memory:** compare numbers, not surrounding CJK prose, in critical-token checks ([#102](https://github.com/btnalit/pi-memory-evolution/issues/102)) ([2a9e901](https://github.com/btnalit/pi-memory-evolution/commit/2a9e9019f57c216b780a1ea6fa5fc81c242e0bf4))
* **profile:** a habit said in several projects keeps every place when its cites are cut; agreement compares where each habit applies (F8) ([#127](https://github.com/btnalit/pi-memory-evolution/issues/127)) ([5915b9d](https://github.com/btnalit/pi-memory-evolution/commit/5915b9d7629f62bc7fef343b6631a26b573c0012))
* **recall:** find a record when the question is asked politely ([#144](https://github.com/btnalit/pi-memory-evolution/issues/144)) ([7d6daa9](https://github.com/btnalit/pi-memory-evolution/commit/7d6daa9eea36acb88ffcdedabd3505745d43705a))
* **tokens:** single digits, signs, thousands separators and id spellings ([#105](https://github.com/btnalit/pi-memory-evolution/issues/105)) ([51ec97a](https://github.com/btnalit/pi-memory-evolution/commit/51ec97a125e58967802f43f61a970685f9aa3011))


### Automation

* bump googleapis/release-please-action from 5.0.0 to 5.0.2 in the actions-minor-patch group ([#100](https://github.com/btnalit/pi-memory-evolution/issues/100)) ([017da87](https://github.com/btnalit/pi-memory-evolution/commit/017da872f050ba7073f6305b69d5c7a356947413))
* bump googleapis/release-please-action from 5.0.2 to 5.0.3 in the actions-minor-patch group ([#134](https://github.com/btnalit/pi-memory-evolution/issues/134)) ([af596a4](https://github.com/btnalit/pi-memory-evolution/commit/af596a4529e0e4818947c41673ad6ceb7e5ae13a))


### Documentation

* open the admin without scope when each user has their own store ([#114](https://github.com/btnalit/pi-memory-evolution/issues/114)) ([85ce43b](https://github.com/btnalit/pi-memory-evolution/commit/85ce43beee6d7fd7aa0b8b70c8601cfcc838c335))
* **profile:** both runs of acceptance line 4, not passed ([#142](https://github.com/btnalit/pi-memory-evolution/issues/142)) ([93b689e](https://github.com/btnalit/pi-memory-evolution/commit/93b689ee6cd7799759ea58c45d053164253147d5))


### Maintenance

* **deps-dev:** bump the development-minor-patch group with 3 updates ([#101](https://github.com/btnalit/pi-memory-evolution/issues/101)) ([9303f49](https://github.com/btnalit/pi-memory-evolution/commit/9303f495744eb91c53317ca3554f61953b13ac3e))
* **deps-dev:** bump the development-minor-patch group with 3 updates ([#135](https://github.com/btnalit/pi-memory-evolution/issues/135)) ([2db08f6](https://github.com/btnalit/pi-memory-evolution/commit/2db08f690199ed4ef2c3655debb9efbb13cb8278))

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
