# v3.5 context reconciliation: phase 1 (offline preview)

Baseline: feature/gemini-shared-profile-bridge at df72f4302128af5ed1514955c968b6ec039e5e51 (3.4.2).

This branch intentionally does not change runtime routing, the UI, existing
session identities or the 180,000-byte per-message safety guard. It is not a
release, and checking it out does not enable oversized AGY requests.

## Contract

- SillyTavern's full assembled prompt is canonical. Native conversation
  history and cache are optimizations, not the authoritative store.
- A verified exact append requires the complete prior message sequence, the
  actual delivered assistant reply, and a new instruction in order.
- A changed preset, dynamic lore, moving post-history instruction, deleted
  message, regenerated reply, incompatible runtime, invalid session or
  observed checkpoint must not silently be treated as an exact append.
- Auxiliary tasks remain isolated full requests in phase 1. Do not claim
  prompt-based supersession is equivalent to physical deletion or native
  role isolation.
- Keep cache lifetime distinct from conversation lifetime; checkpoint steps
  distinct from final generation steps; never use cumulative result usage
  as an active context size. Preserve the existing usage tracker.
- Never increase the per-message guard on the strength of aggregate recall.
- Verify provider-supported native agent task/session use before wiring any
  live transport. Official Antigravity headless interfaces support native
  conversations; Google distinguishes those from prohibited raw inference
  proxy uses. This offline planner makes no claim about deployment compliance.

## Capture and replay

On the SillyTavern host, save a chronological sequence of actual request JSON
bodies as local files outside the repository. Capture the Custom chat
completion request payload in your browser's Network panel, or use an existing
local capture mechanism. Never share keys, session IDs, or narrative text.

For exact append validation, wrap each saved request with the delivered
assistant text (copy the actual response that SillyTavern accepted):

```json
{
  "lane": "narrative-runtime",
  "workload": "chat",
  "request": {
    "model": "example-model",
    "messages": [
      {"role": "system", "content": "example"},
      {"role": "user", "content": "first"}
    ]
  },
  "responseText": "exact delivered reply"
}
```

For auxiliary tasks use workload "extension" and their own explicit lane if
testing separate runtimes. Use the same lane for captures you intend to
compare. Set checkpointObserved, reset, runtimeMatches=false, or
nativeReady=false to simulate the corresponding invalidation. Without a
verified previous response, the audit will not authorize append. A raw request
body is also accepted; it supports comparison but not verified append.

```bash
node --test test/reconciliation.test.js
node scripts/reconcile-captures.mjs /tmp/captures/01.json /tmp/captures/02.json /tmp/captures/03.json
```

The script performs no network access and writes nothing. Output is NDJSON
containing counts and reason codes, not prompts, replies, hashes, session IDs,
or credentials. Only share that output.

Capture a normal turn, an auxiliary call, another normal turn, a world/lore
update, an edit or regeneration, and a MemoryBook hide. Include enough exact
delivered replies to establish the verified append cases.

## Phase 2 gate

Use actual capture reports to decide whether an explicit typed component
manifest is needed. Do not infer which arbitrary system text is stable from
role alone. Before transport work, establish supported task interfaces,
explicit isolation, failure/abort semantics, byte-safe batching, deterministic
rebuild rules, and separate checkpoint vs generation telemetry.

This branch is offline-only. Full host integration and provider behavior
are not verified by these unit tests.


## Phase 2: canonical manifest and transport contract

The real frontend workload is "narrative"; "chat" remains an offline legacy
alias. Both use exact append verification. Auxiliary tasks remain isolated.

The new context-manifest module builds a hash-only ordered manifest. A trusted
caller may supply one explicit {id,kind} descriptor per message, with kinds
static, dynamic, history, task, or unclassified. Without IDs, messages receive
content-occurrence identities and remain unclassified. This is intentionally
conservative: role alone does not identify a dynamic world state or a moving
post-history prompt. Duplicate content retains separate occurrences.

The local patch contract identifies removals, insertions, replacements and
position changes, and reconstructs the full ordered canonical array from a
verified base. Patch application checks base and target integrity. Patches
contain sensitive message data and are not diagnostic or provider payloads.

The transport contract has two choices:
- canonical: submit the complete current request via a direct inference API;
- append-only: append only after exact verified history/reply continuity;
  incompatible changes or checkpoints require a fresh canonical context.

Cache hits/misses are not an input to either decision. No remote mutable
transport is implemented or assumed. AGY documents checkpoint and resume,
not exact in-place message deletion/replacement. The direct API path already
exists in the stable plugin. The manifest does not alter runtime behavior.

Run the expanded offline suite:
```bash
node --test test/reconciliation.test.js test/context-manifest.test.js
```

Phase 2 remains an isolated implementation, not an installed backend change.
The provider-independent manifest can be integrated with a supported inference
API without accumulating copies of previous requests. Antigravity's published
FAQ distinguishes supported native agent interfaces from raw inference proxies:
https://antigravity.google/docs/faq/


The capture analyzer now reports both hypothetical exact-history compatibility
and a separate native transport decision. It will not authorize a native
append without explicit nativeReady=true, runtimeMatches=true, and
checkpointObserved=false. These capture flags are test assertions, not
provider attestations. The optional descriptors array is interpreted locally
and its contents are never printed. Anonymous occurrence IDs do not establish
semantic identity, and a removed explicit ID that later reappears starts a
new revision chain.



## Phase 3 preview: backend boundary and checkpoint diagnostics

- An explicit API backend request may set subscriptions.gemini.canonical_context
  to true. It sends the complete canonical messages array exactly, including
  otherwise filtered empty messages. The upstream API may reject unsupported
  message shapes; this mode does not silently remove them. The setting is
  rejected for Auto or Subscription, never silently converted into paid API
  access. Legacy direct API sanitization remains unchanged when not opted in.
- Native diagnostics now distinguish the latest completed checkpoint from
  the latest completed agent response using per-step usage. Old replayed
  steps are ignored, missing usage is unknown, and cumulative result counters
  are not active context size.
- A newly observed checkpoint prevents retaining an exact-history session
  even when the reply succeeds. Adaptive rebuilds on the next request;
  Persistent requires a reset. Shared Snapshot still sends complete
  requests and retains its existing behavior. No cache miss invalidation.
- The 180 KB AGY safety limit, existing billing checks, frontend and Shared
  Snapshot transport are unchanged. The native subscription transport is not
  extended into a raw inference backend.

Run new offline/mock tests (no provider calls):
```bash
node --test test/reconciliation.test.js test/context-manifest.test.js test/agy-context-observer.test.js test/gemini-canonical-api.test.js
```

The loopback HTTP test checks exact wire content and independent requests
above 180 KB; this is not a measured 40K-token generation or proof that
every upstream accepts those payloads. Run the full native integration suite
after installing development dependencies:
```bash
npm install --ignore-scripts
node --test test/gemini-session-integration.test.js test/gemini-usage.test.js
```


## Phase 4 preview: opt-in UI and live acceptance

The Gemini panel now has an optional "Preserve exact canonical context (API
only)" setting. It is off by default and serializes canonical_context only
when the user explicitly selects API key only. Switching back to Auto or
Subscription omits the flag. The existing Shared Pool selection and native
input limit are unchanged. UI version remains at the baseline while testing
this branch; no production auto-install or version migration is requested.

For one end-to-end live test, run the following on the host from this isolated
worktree after npm install. The probe starts a temporary authenticated loopback
HTTP handler from the actual plugin, sends one synthetic large request to the
official Gemini API, verifies three random markers and requires reported input
of at least 40,000 tokens. It prints only aggregate results. It never uses
AGY, silently falls back, contacts the installed SillyTavern listener or sends
your campaign data. A live API call may be charged separately from your
subscription; run it only if you explicitly choose that billing route.

```bash
read -rsp 'Gemini API key: ' GEMINI_API_KEY; echo
export GEMINI_API_KEY
node scripts/live-canonical-probe.mjs --live gemini-4-hydrogen
unset GEMINI_API_KEY
```

Run the script without --live to see usage without making a provider request.
A missing key or an invalid model argument prevents a request. Actual
provider availability, tokenizer usage, model behavior, and caching are
not established until the live result is returned. This does not resolve
the subscription-only request limit. No live run has been executed by the
author.


## Phase 5: read-only context budget audit

The auditor measures canonical message JSON, text bytes, the exact full
Shared snapshot projection (including wrapper and formatting), and its
remaining headroom below the unchanged 180,000-byte stdin guard. The
projection uses the same production validation function and also checks the
720,000-byte snapshot JSON limit. It is not an active native context
measurement or a token count. No prompt is pruned or deduplicated.

Positional buckets distinguish leading system messages, instructions inside
history, instructions after the last assistant, assistant messages, and the
last and other user messages. These buckets do not identify Story Suite
components. Optional explicit caller descriptors supply component kinds;
otherwise all components remain unclassified. Identical JSON message
occurrences are counted, not treated as safe deletion candidates.

Run locally, with either raw JSON request captures, the existing reconciliation
capture wrapper, or a browser HAR with request bodies:

```bash
node --test test/context-budget.test.js
node scripts/audit-context-budget.mjs /path/to/capture.har
```

The HAR reader uses only recognized chat POST request bodies. Gemini requests
are recognized by an explicit provider or a Gemini model ID. YAML Include
Body is not parsed; workload labels absent from explicit JSON are unknown.
Response contents and credentials are not part of the report. Captures without
usable requests or with unreadable chat requests exit nonzero and still
report available counts. The report includes byte counts, fixed categories and
the eight largest message indices (zero-based), never content, hashes, IDs,
URLs or credentials. It does not determine exact token counts from bytes.

On the development backend, existing session diagnostics also emit a
"context budget" JSON log before Shared request validation, including rejected
oversized requests. The audit is best effort and does not alter session or
billing decisions. This integration remains untested until the new tests
and a mock/native regression run are completed. No production installation,
API key, model call or frontend update is necessary for offline auditing.


## Phase 6: quota-free memory budget monitoring

Every audit now includes a byte-based severity (normal, warning at 144,000,
high at 162,000, critical at 171,000, blocked above 180,000 or on a failed
Shared preflight). Exact equality at 180,000 bytes is critical, not blocked
if the real preflight accepts. Existing enabled Shared diagnostics receive
these fields in their context budget log; there is no new browser warning,
pruning, model call or change to transport/session policy.

Run using an existing capture, without generating more messages:
```bash
node --test test/context-budget.test.js test/context-budget-monitor.test.js
node scripts/audit-context-budget.mjs --growth-bytes 4000 10.1.1.158.har
```
The 4,000 bytes are an explicit hypothetical NET addition per summary, after
hiding, formatting and other changes; ten messages per summary is the default.
This scenario is not an estimate of the real MemoryBook entry length or a
prediction of when the campaign will hit its limit. Change it using
--growth-bytes and --messages-per-summary. Zero growth reports null for
unreached thresholds.

If a current or archived MemoryBook world-info JSON export is available:
```bash
node scripts/audit-context-budget.mjs --memorybook /path/to/export.json 10.1.1.158.har
```
Only the common entries-object/array format containing content strings and
optional boolean disable is supported. The user identifies the book; no
filename or activation logic is guessed. The report measures stored enabled
and disabled entry bytes, and exact text matches against each captured
request. Enabled does not mean injected. A current consolidated export may
not match an older HAR. Absence of a match does not prove omission.
No quota or new pre-consolidation capture is required.

Optional --components /path/to/components.json accepts a local object:
```json
{"components":[{"source":"narrator","text":"exact local source text"}]}
```
Allowed sources: narrator, memorybook, world_state, npc_state, story_suite,
lorebook, other. Up to 2,048 candidates in total. Only unique exact text
occurrences of at least 32 UTF-8 bytes are counted; overlapping candidates,
duplicate source texts and repeated matches are ambiguous. Unmatched text
remains unattributed. The output contains aggregate counters, not the
source text, hashes or IDs. This is an offline attribution aid, NOT a hook
at the SillyTavern assembly layer and not proof of runtime ownership.
Source exports remain private on the host.

The synthetic regression recreates accumulated summary growth with bounded
recent history and a shorter consolidated memory. It validates budget
arithmetic only, not semantic equivalence of summaries. The single-message
guard is unchanged; no native incremental transport is implemented.


## Phase 7: opt-in pre-submit context monitor (3.5.0 development build)

The Subscriptions panel adds "Preview Shared narrative context budget"
(default off). The existing SillyTavern CHAT_COMPLETION_SETTINGS_READY event
is awaited before the normal narrative POST on the checked ST release.
When explicitly enabled, a scoped Shared narrative Gemini request for the
configured endpoint gets a same-origin JSON POST to
/api/plugins/subscriptions/gemini/context-budget. It sends only the assembled
messages, uses ST request headers, rejects redirects, has a two-second fetch
timeout and a 1 MiB preview body limit. It never falls back to the standalone
listener or calls a provider, persists a prompt, changes generation data
beyond the existing settings injection, or changes the 180,000-byte guard.
The server-side handler uses the existing auditor and returns only counters.
Host auth/CSRF middleware applies. Failure leaves ordinary generation intact.

The gauge is a pre-submit browser-message projection, not a continuous
editor counter or a guarantee of the final listener request. ST conversion
and later hooks can change the assembled messages. Warning toasts fire on
severity transitions, never cancel or automatically consolidate. Deltas
compare the prior measured preview for the same runtime key within this tab.
Chat, epoch, settings and history changes invalidate the baseline. Extension
calls do not overwrite the narrative preview. Session cache read share and
submitted bytes remain separate; actual active context size and exact source
ownership are not inferred.

Run in the isolated development checkout:
```bash
node --test test/context-budget.test.js test/context-budget-monitor.test.js \
  test/ui-context-budget.test.js test/gemini-session-http.test.js
```
All of these are local tests, not paid inference. The new UI and backend must
be deployed together after verification; the branch version is 3.5.0 so the
existing version-gated auto-installer can update its managed UI on restart.
Do not deploy until the regression tests pass. Existing manually cloned UIs
must be updated independently. No live browser test has been executed.


## Phase 8: verified narrative append (3.5.1 development build)

Opt-in checkbox in Shared Pool: "Verified narrative append (experimental)".
Default off. The normal narrative lane uses a separately salted runtime
identity and the already-existing exact-history reconciliation planner.
Auxiliary profiles retain their existing complete Snapshot behavior, even
on the same model. The old Snapshot narrative lane cannot be reused as an
exact-history lane; turning this on starts a separate lane.

The previous complete ordered message array and delivered reply must
match the stored checkpoint (using the existing outer-whitespace reply
normalization), with a known native step boundary and exactly one new
plain text user message. For this deliberately narrow path all messages must have only
role/content fields and string content; tools, images, extra metadata,
moving instructions, edited replies, hidden history and changed state
cause a full rebuild. The native step observer invalidates exact reuse on
any observed checkpoint; failed or incomplete results still invalidate.
A ready local mapping is not a guarantee of remote semantic retention.

The complete current prompt must independently pass the unchanged Shared
180,000-byte stdin preflight and 720,000-byte canonical JSON guard even
when the planned append is tiny. The exact lane never spills to the
agent. Actual submitted message JSON plus delivered reply bytes counts
against the existing cumulative session limit. No paid API route,
automatic summarization, instruction rewriting, or arbitrary remote
mutation is added. The existing 32-call and idle limits apply.

The full request comparison happens at the actual backend boundary;
no pre-merge provenance is invented from an assembled system block.
The checked SillyTavern release's CHAT_COMPLETION_PROMPT_READY event
already follows system-message squashing; precise extension source IDs
remain future integration work. Moving post-history instructions and
MemoryBook hiding may make almost every real narrative turn incompatible.
This option is experimental, not a guaranteed performance improvement.
Keep Snapshot mode for dynamic prompts until comparative evidence exists.

Run offline:
```bash
node --test test/exact-narrative.test.js test/ui-shared-pool.test.js \
  test/gemini-session.test.js test/gemini-session-integration.test.js \
  test/ui-context-budget.test.js test/ui.test.js
```
No real model calls are made. Run full regressions before deployment.


## Phase 9: MemoryBooks context-pressure handoff (3.5.2)

MemoryBooks 9.5.0, upstream commit 31c10e7, already has message/token
summary triggers, tier minimums, native consolidation and receipt recovery.
Do not fork those mechanisms. Opt-in "Check MemoryBooks consolidation under
context pressure" alongside the existing preview. At warning (144 KB) or
above, or a blocked preflight, read the current single-character automatic
chat-bound world_info book using ST's same-origin read-only endpoint.
Never guess a book, read global books, or resolve group/manual/narrator-cast
topologies. No background polling; one bounded read per pressured preview,
not awaited by generation. Scope changes discard results. No prompt or
book text is persisted, logged or forwarded to a provider by this check.

Count enabled stmemorybooks entries by their upstream source-tier
eligibility and saved minimum. Count literal matching text only when it is
at least 32 UTF-8 bytes, occurs once in the plain-text request in a system
or developer message, and has no overlapping match from another enabled
entry in that book. Repeated occurrences can contest another match.
Matches are not proof of activation or source ownership; macro/regex
transforms and other lorebooks can invalidate the inference. Bounded
inventory (2048 entries, 1 MiB enabled text), bounded request text and
4096 occurrence limit. Multimodal/oversized matches are unavailable,
never treated as zero. The result is aggregate counts/bytes only.

Suggest the ready tier with most matching source bytes, never claim
that those bytes will be saved. A user-clicked Review in Memory Books
opens its existing main popup (verified menu id); user selects
Consolidate Memories, reviews sources and replacement, and explicitly
approves disabling successfully consolidated originals. No automatic
summary, hide, disable, save, generation, or routing change. The check
cannot guarantee that a chosen consolidation will shrink the request or
bring it under the guard. A fresh normal narrative preview is necessary
to measure the result. Static prompt semantics and the 180 KB guard
remain unchanged.

Offline regression:
```bash
node --test test/ui-memory-pressure.test.js test/ui-context-budget.test.js \
  test/ui.test.js test/ui-shared-pool.test.js test/exact-narrative.test.js
```
