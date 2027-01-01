# Recovery, provider fallback and budgets

Memory learning defaults to **Pi's active agent model**. With no session override this
is Pi's configured default. The extension never sets the foreground model, creates a
second credential store, changes provider configuration, or probes models to rank them.
It discovers available models through Pi's registry and uses registry completion/auth.

## Provider fallback

Cross-provider fallback is enabled by default. If the default route is unavailable,
learning may send the sanitized source and selected candidate memories to another
**already-configured, available Pi provider**. This is a privacy/cost boundary: configure
an explicit allowlist or disable fallback below if some configured providers must not
receive memory data. Installing this update does not require per-request approvals.

The active model is always first when eligible. Backups must support text. Another model of
the **same** provider is never chosen automatically, because it shares that provider's
credentials and account quota. Naming one in `fallbackModels` overrides that: it is the only
redundancy available when Pi has a single configured provider, and it is then used for
model-specific failures (`rate_limit`, `invalid_output`, `output_limit`, `context_limit`)
but still skipped for `auth` and `quota`, which no sibling can escape. An explicit
fallback list defines priority for every kind of failure. Catalog availability is not proof
of working credentials or credit. At most two models may receive any one source by default,
including the primary. The model selected in Pi is always allowed, whichever models had the source
before: neither stand-ins that failed while it rested nor a model the user has switched away from
can lock it out. So a source can reach more models than that when the user switches, never more
calls than `sourceCalls`.

### Adaptive stand-ins

Without an explicit list, the stand-in depends on **what went wrong** — this call's failure,
else why the primary is resting, else how the source last failed — and on what this store has
seen each route do. No model is named anywhere; only catalog fields and local outcomes are used.

1. **Routes with a poor record go last.** Every finished call is credited to its route
   (`provider/model`): usable (a salvaged reply in proportion to the claims kept), unusable
   (`invalid_output`, `output_limit`) or refused (`auth`, `quota`, `request` — a catalog lists
   models a user may hold no credit for, and only trying shows it). Counts decay with a 14-day
   half-life and a route unseen for 180 days is forgotten. More than one recent unusable reply
   outnumbering usable ones demotes a route below every other stand-in, as does a single refusal
   within about six days that outweighs its usable replies (a refusal is about the route, not
   the source; an old success does not outvote it), until time or better outcomes restore it. Outages, timeouts and rate limits pass, so they
   are not held against a route; they are short cooldowns (see the table below). When the
   ledger is first created, it is seeded once from the replies the store's history shows were
   applied, so an upgraded store starts from what has worked on this machine.

   A reply with no claims at all to a long source (at least 800 characters, not a progress
   source or session tail) is **not** a usable reply: it is recorded only as an output receipt of nothing. A
   route that answers 5 such sources in a row, or more than 70% of at least 5 (decayed), is
   *passed over for learning*: the first stand-in on the primary's own side that does produce
   and is not demoted is tried before it. The primary keeps its place everywhere else and takes
   a source again after a day, then 2, 4 and 8 days while it keeps answering with nothing, so a
   fixed route comes back on its own. With no such stand-in the primary stays first. Short,
   progress and session-tail sources are not counted, since nothing new is a fair answer to them. `/memory
   status` shows the learning yield and any route passed over on its `Loop health` line.
2. **The same side as the primary.** A stand-in that runs where the primary runs - on the
   user's own machine or network, or at a hosted provider - comes before one on the other side,
   whatever the price ([local and hosted models](#local-and-hosted-models)). Before this, an
   unpriced local model ranked behind every priced cloud model. This orders; it never filters.
3. **The kind of stand-in the failure calls for.** A provider failure (`auth`, `quota`,
   `rate_limit`, transport, timeout) prefers the **same model through another provider** — same
   model id, same reasoning, no smaller window or output ceiling; a cheaper reseller variant
   with a smaller ceiling does not count. An unusable reply, a refused request or a safety stop
   prefers **another model**, since any route to the same one would likely repeat it. A context
   or output limit prefers a larger window or output ceiling.
4. **The user's price tier.** The primary is the model the user chose, so its catalog price is
   the quality and cost bar: first models priced between an eighth of it and it, closest first;
   then up to twice it; then models without a stated price (zero pricing counts as unstated);
   then far cheaper models; far dearer ones last. A model hundreds of times cheaper is no longer
   the first to rewrite what the primary could not. With no price for the primary there is no
   tier, and priced routes go cheapest first.
5. Within a price band: routes that have given usable replies here first, then reasoning like
   the primary's, then the price gap, the better reply record and the model key.

`/memory status` shows both orders (`if its provider fails` / `if its reply is unusable`) and
the learned reply records. Which provider receives a source therefore depends on the failure;
restrict `fallbackModels` or disable fallback to bound that.

### Local and hosted models

Each model is **local** (the user's own machine or network: Ollama, LM Studio, a vLLM box on the
LAN, a Tailscale peer) or **remote** (anything else). By default this is read from the provider's
`baseUrl`, without a DNS lookup: `localhost`, loopback, private and link-local addresses, CGNAT
(`100.64.0.0/10`), unique-local IPv6, single-label host names and names ending in `.local`,
`.lan`, `.internal`, `.home.arpa` or `.localhost` are local; everything else, and a model with no
`baseUrl`, is remote. `locality` in an optional `locality.json` beside `recovery.json` overrides it
per `provider/model` or per `provider`, for example a public name that points at a LAN server, or a
local proxy to a cloud API. The same file sets the local per-call deadline:

```json
{ "locality": { "lab-gpu": "local", "litellm/gpt-proxy": "remote" }, "localTimeoutMs": 300000 }
```

`locality` maps at most 32 `provider` or `provider/model` keys to `"local"` or `"remote"`;
`localTimeoutMs` is 1,000-600,000. These settings have their own file, as dreaming's do, because
older releases reject unknown keys in `recovery.json` and a downgrade must not disable memory. An
invalid `locality.json` disables nothing: its overrides are ignored, the defaults apply, and
`/memory status` names the file.

Locality changes three things and blocks nothing:

- **Order**: same-side stand-ins first (above). An explicit `fallbackModels` list is still
  the operator's order.
- **Timeout**: a local model's calls get `localTimeoutMs` (300 seconds by default) instead of
  `timeoutMs`, so a slow local model is not cut off at the cloud limit and then replaced by a
  cloud model. The source's cumulative `sourceTimeMs` (300 seconds) still applies, so one slow
  local call can use a source's whole time budget; raise `sourceTimeMs` (up to 600 seconds) for
  a model that routinely needs that long.
- **Warning**: when the primary is local and learning or dreaming falls back to a **remote**
  model that `fallbackModels` does not list, a **warning** says so once per route pair per notice
  cooldown, just before the request is sent, naming both models and the three ways to keep the
  work local (`crossProviderFallback: false`, a `fallbackModels` list, or `locality.json`). The
  fallback still happens: cross-provider fallback stays on by default. A remote stand-in the
  user listed gets the ordinary informational notice instead. An embedding host with `onNotice` gets
  both kinds itself ([embedding](embedding.md#what-memory-tells-the-person)).

All source/model budgets are checked in a SQLite write transaction. Selection does not
grant call authority. Provider cooldowns are shared across sources and Pi processes.
A cooldown for A does **not** change a source's retry timestamp or prevent B from working.
Last-checked ordering moves temporarily unroutable sources behind other eligible work.

## Error policy

| Result | Automatic action |
| --- | --- |
| HTTP 401/403 | Cool down that provider for 15 minutes, then 30, then an hour each time; try an allowed other provider. Pi owns auth resolution/refresh. |
| HTTP 402 or fixed quota/billing code | Cool down the provider for 1 hour or a later supplied reset; try another provider. |
| HTTP 429 without a known quota code | Cool down that **model** for at least 60 seconds, twice as long each time in a row up to an hour, and at least `Retry-After`, since tpm/rpm ceilings are usually per model; try another provider, or an allowlisted model of the same provider. |
| Timeout (the call's own deadline, or HTTP 408) | Try one alternate at once, with what is left of the source's time; two recent transport failures cool down that model for 15 minutes. |
| Network/5xx failure | Delayed retry; two in a row cool down that model for 15 minutes, then 30, then an hour each time, and permit fallback. |
| Context overflow or HTTP 400/404/422 | Do not resend unchanged requests to that model immediately; cool it down for 1 hour and permit a compatible backup. |
| Invalid JSON / output truncation / **broken output contract** | Initial attempt, at most one corrective prompt naming the rule that was broken, then an alternate model. Three output failures end the source's first go; two do not authorize repeatedly probing the same model, so with no other to ask it rests too. |
| Unsafe/unauthorized write or recognized safety/refusal | Reject, and rest that source for a day at the least. No fallback to circumvent safety or write guards, in learning or in dreaming: it is asked again of the model you have selected only. |
| Stale result | Re-read on a bounded delayed retry; not counted as a provider-health failure. It **is** counted against the source's own budgets — one of its reserved calls, and one failure with backoff — because the request was sent and may have been billed. Only an event that changed a memory in the scope makes a result stale; a capture with no local claims, feedback, a pin or a reply that changed nothing does not. |
| Cancellation / shutdown / reload | Release the lease without adding a failure; already-reserved requests may still have consumed quota. |
| Unknown error | Safe generic category and bounded transport retry; no guessing that arbitrary error prose means insufficient credit. |

A claim the store refuses is classified by *whose* mistake it is, because the two need opposite
handling. A **broken output contract** — a replacement id that was never shown, the same target
replaced twice, a replacement that changes evidence kind, a cyclic batch, or aliases that fail
validation — is the model's error. It is reported as `invalid_output` with a
`reason` naming the rule, so the correction prompt can cite it and a sibling model may try. A
length or count failure also gives the measured number and the limit (`it was 1262 characters;
each claim must be 4-800, so condense it`), never the rejected text: told only `content_length`,
a model rewriting an accumulated project state made it longer. The prompt also asks a
replacement to state where things stand now rather than append to the old text.
A mistake confined to one claim — its shape, an unknown kind, a content length out of range,
aliases that fail validation, or a kind change the record does not permit — costs only that
claim when the rest of the reply is large enough to stand: at most a quarter of its claims may be
dropped, never all, and a reply of fewer than four claims has none to spare. The history entry
says `invalid claims dropped=N (reason)`. Mistakes about which record is meant (an unknown,
duplicated or cyclic `replaces`) still reject the reply whole, since they show the model confused
the records themselves. A progress source adding a record instead of updating one it nominated is
neither: a progress source cannot add, so the addition is set aside alone, never written, never
counted against the rest of the reply and never retried; history says `additions set aside=N`. A
reply of nothing but additions completes the source with no change, and the route's record credits
it neither way. Rejecting such replies cost a correction, then other models, then the source — five
calls on one in 0.6.0 — to end where setting them aside ends: nothing written. A
**refusal on the store's own authority** — a pinned record (`pinned_replaces`), another origin's
record (`origin_replaces`), a record already newer than what a tool saw (`newer_replaces`), or model
output that still redacts to a placeholder — is not correctable: the same evidence is refused
however often it is offered, so it stays `write_rejected` and stops the source rather than burning
the budget, and `/memory status` shows the reason. The first three are withheld from the model
before it is asked — what is shown is what may be named — so a tool's observation processed after
a newer one in the same scope is simply not offered the record the newer one rewrote;
the refusal remains as defence in depth. A message or a summary is offered such a record, marked `newer`: a claim
that names it is out of date and is dropped without an error ([design](design.md)). The last is a deliberate refusal to retry rather than an
inability: a correction would resend the same unredacted source to another call and, because
`invalid_output` permits cross-provider fallback, to another vendor. One exposure and a stop is
the cheaper outcome.

Generic source backoff is 1 minute, 5 minutes, 15 minutes, then 1 hour, with up to 20%
positive jitter on runtime failures. Route failures can try one alternate immediately;
there are at most two immediate attempts per queue item, not a sleep/retry loop. The
deadline (`timeoutMs`, 120 seconds, or `localTimeoutMs`, 300 seconds, for a local model) is
**per attempt**, not an outer timeout that also kills its backup.
Request deadlines are clamped to the source's remaining cumulative time budget. A provider
ignoring cancellation cannot commit late output, but remote execution/billing may continue.

HTTP status/error codes are observed before the underlying SDK consumes failed responses,
using request-local fetch only for verified supporting APIs: OpenAI completions/responses,
Azure responses, Codex responses, Anthropic messages and Mistral conversations. Codex memory
requests use HTTP SSE; foreground transport is unchanged. Other adapters retain their normal
transport. Complete structured JSON errors (including Google SDK errors) can also supply a
fixed status/code; arbitrary text is never searched for status-like numbers or echoed.
Only known code values, numeric `Retry-After`/reset metadata and raw stop enums are used.
Unsupported/opaque SDK errors can still be generic `provider`; no universal balance API is
claimed. Error-body inspection is transient, bounded to 8192 bytes and 200 ms, never stored.

Input planning drops lower-priority existing candidates when a conservative token estimate
(one token per CJK character, at most three bytes per token elsewhere) exceeds the chosen
context window less the reply ceiling. It does not truncate facts or progress JSON to
pretend they fit. If the original evidence still cannot fit, that route is rejected. A model
whose catalog ceiling equals its whole window is reserved this contract's worst legal reply
instead, so such models are usable at all. Model mistakes and provider-specific tokenization
remain possible; this is not exact token counting.

## Optional configuration

Create `recovery.json` **in the memory state directory**, not in Pi's settings file. Reload
all Pi processes sharing that directory after changing policy. Defaults are:

```json
{
  "crossProviderFallback": true,
  "fallbackModels": [],
  "callsPerHour": 20,
  "sourceCalls": 4,
  "sourceModels": 2,
  "timeoutMs": 120000,
  "sourceTimeMs": 300000,
  "dailyEstimatedUsd": null
}
```

`fallbackModels` optionally contains exact `provider/model-id` strings, in priority order.
Only models Pi reports available are considered. It does not override the default model
or configure authentication. `crossProviderFallback: false` confines learning to the active
model, and `fallbackModels` is then ignored. Invalid policy fails closed with a fixed error, never prints configuration contents.
Local-model settings live in `locality.json` ([local and hosted models](#local-and-hosted-models)).

Limits apply together:

- **20 reservations per rolling hour across all models/providers/processes**, not 20 per
  fallback model. An exhausted shared budget cannot be bypassed by switching providers.
- **4 reserved calls, 2 models and 300 seconds per source** by default, and always the active model. Reservations include
  failed/preflight attempts conservatively; they are not exact server billing counts. A call called off because the
  session closed or was switched, or because the person forgot what the source holds, takes none of its source's calls
  or time, and counts under the hourly and daily ceilings like any other. From the fourth one within 24 hours on, the source
  rests for 1, 2, 4 and then 6 hours before the next: where sessions are shorter than a call, it is not sent at every start.
  The model slots bound the stand-ins, so `sourceModels: 1` means the active model only, with no
  stand-in. The active model is never held back by them: when the user switches models in Pi, the
  sources that wait go to the new one (before 0.14.0 a source two models had failed could not).
  `sourceCalls` bounds them all.
- Dreaming ([dreaming](dreaming.md)) reserves its calls in the same table, as `dream:<run>:<n>`,
  so the hourly and daily ceilings above count them. A dream call starts only while fewer than
  half the hourly reservations are used, and only while learning has nothing waiting. Its
  replies are not credited to the route ledger, because a dream reply answers a different
  contract. Its refusals and quota errors still rest the route, as any call's do. When a call gets a
  stand-in and when it does not: [dreaming](dreaming.md#routing-budget-and-accounting).
- One persisted format-correction allowance survives cancellation/reload. Safety validation
  and transactional all-or-nothing writes apply equally to every backup model.
- The older five-failure safety cap is also retained, including crashes and pre-upgrade work.
- **No way to the model costs a source nothing.** When the network, the credentials, the quota or a rate limit kept the call from
  being answered, that says nothing of the source: no call, time or failure of its own is counted, and it is due again when the
  cooldown of the route ends, an hour at the most after the route works again. In a long outage that is one call an hour for all
  sources together. Only where the same route has answered somebody since the source last failed on it is the failure its own. So one
  source that always makes the server fail is tried once an hour for as long as there is nothing else to learn.
- **No limit of a source is the end of it.** These are for its first go. Once one is reached (4 calls, 300 seconds, five
  failures, three unusable replies, a refusal) the source rests, and then gets **one call after each rest**, with the whole
  time of a call and no stand-in after it. By the number of failures so far the rest is 1 hour, 6 hours, 1 day, 3, 7 and then
  30 days. Where such a failure of the route counted as its own, it
  is never more than a day. What no model could read, or one refused, rests for a day at the least. These calls leave half
  the hour's reservations to what you say now, and what has not had its first go is always taken first. Once you select another model in Pi, that one tries them without waiting for the end of a long rest, each once a day at the
  most. `/memory status` counts such a source as `paused` and shows when it is next.
  A message learned late ends where it would have, learned in time: it never replaces what you have said since.
- `/memory evolve [source-id]` may override source backoff/route cooldown/source caps for
  **one** explicit attempt, without clearing counters. It cannot bypass shared request or
  estimated-cost ceilings and does not loop through backup models: it asks the model selected in Pi,
  and when that fails, the message names it and suggests choosing another with `/model`. Settled jobs
  are not rerun.

`dailyEstimatedUsd` is disabled by default because provider catalogs can contain absent,
zero, outdated or non-billing prices (subscriptions and local models are common). Set a
positive value to enforce a rolling 24-hour **catalog-estimated** spending ceiling.
Unknown pricing fails closed under this optional ceiling. Reservation uses a conservative
input-byte bound, maximum configured pricing tier and output allowance; returned usage/cost
replaces it when available. Missing usage and cancelled/error responses are not assumed
free. These estimates are not account balance, billing receipts, or a guaranteed invoice cap.
Actual provider accounting can differ. Token counts, estimates and unknown-cost counts are
shown in `/memory status`. On Pi 1.8+ the provider-reported usage of each call is additionally
recorded in the live session (`memory-evolution` usage entries), so Pi's footer cost, session
stats and `/session` breakdown include background learning; earlier hosts lack the API.

## Diagnostics and upgrade

`/memory status` shows the current default, both stand-in orders, learned reply records, provider/model cooldowns,
source attempts/calls/output failures/time, shared budget and recent selected-model outcomes.
A successful fallback can show one informational notice per route pair/hour; a local model
falling back to an unlisted remote one shows a warning instead (see above). Failures and
pause summaries are also deduplicated across reloads, not re-armed by unrelated successes. That a provider lets no call
through is told once a day, whichever message finds out. That a message rests is told once, not each time it fails again.
No exception bodies, credentials or failed model text are persisted in diagnostics.

Schema **2–6 upgrade to 7**. Stop Pi and back up the whole state directory first; restart or
reload all processes after updating. Claims, IDs, histories, forgetting and evidence dates
are preserved. Existing v6 call receipts seed source counts/model history where available;
missing history is not invented. Known v6 route-contaminated waits are separated from the
original source backoff. Jobs an earlier release had paused are tried again, one call each, as above.
Older code rejects schema 7; rollback requires a matching backup, not editing the marker.

Empty/missing legacy input no longer consumes the one-time import opportunity. Supply valid
ledgers and use `/memory import [directory]`. A v6 completed/zero-count marker is reopened
only when its saved digest proves a recognized empty snapshot and no migration event exists.
A real consumed ledger with no derived claims remains completed; zero count alone cannot
justify replay over later corrections/forgetting. Originals and copy-only archives are kept.
