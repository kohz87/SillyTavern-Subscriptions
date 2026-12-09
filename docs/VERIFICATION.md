# Performance and verification

> **Note:** The native-session modes (Adaptive, Persistent, Shared, Shared Pool), Partitioned Snapshot, the context budget preview, the session benchmarks and the Z3 proof scripts were removed (see CHANGELOG, Unreleased). Sections about them below are historical.

## 3.3.0 Shared-session verification

The complete suite passes **409/409 tests on Node 24.22.3 and Node 18.20.8**,
with zero failures, cancellations or skips; real YAML parsing is enabled.
The Shared preview adds 28 tests to the 381-test 3.2.1 baseline, including
11 generated property groups. Coverage includes alternating narrative/auxiliary
workloads with rewritten prompts, one native conversation ID, the supplied
four cumulative usage snapshots, queue serialization, scope/epoch isolation,
immutable requests, sliding idle expiry, call/byte limits, failed completion,
reset and oversized-input rejection without mutating the previous checkpoint.
UI cases exercise the dynamic preset macro, exact identity escaping, YAML
parsing, reset lifecycle and strict-mode compatibility. No live AGY account
or SillyTavern browser was used.

The finite policy harness now evaluates **96 session decisions** across
Adaptive, Persistent and Shared, plus **128 completion decisions**. It still
discharges 14 scoped obligations and retains the counterexample showing that
append-only history cannot be made equivalent to rewritten history merely by
matching the latest reply. Shared deliberately preserves native task history;
its current-request frame cannot prove semantic isolation or cache savings.
The [Shared proof report](../proofs/results-shared-node24-z3-4.15.4.json)
records source hashes. The historical benchmarks and size measurements below
describe 3.2.1, not the larger Shared preview; they were not rerun or relabeled
as Shared performance measurements.

## 3.2.1 performance baseline

This pass changes Subscriptions only. Its comparison baseline is
`8860a11065fea31e194545186535c570dbf6c47a`, the native-session preview with
context-mismatch diagnostics. Benchmark fixtures are synthetic; no chat text,
credentials or account data is included. No benchmark calls a live model.

## What the targets mean in this patch

| Requested target | Result and evidence |
| --- | --- |
| Make it 100× faster | Exceeded for oversized-history preparation, a former quadratic CPU path. Ordinary requests improve modestly. The session registry improves substantially with many retained scopes. These are measured local stages, not end-to-end AGY latency. |
| Delete half without breaking behavior | Not achieved. UI/settings duplication is reduced, but correctness guards and new production helpers leave the complete runtime slightly larger. All provider and compatibility paths are retained. |
| Turn historical bugs into properties | The available 20-commit history and changelog are mapped to generated contracts, existing integration regressions, superseded behavior and explicit gaps. [The regression map](REGRESSION_PROPERTIES.md) is the coverage claim; it is not a claim to know unrecorded bugs. |
| Prove implicit invariants or find counterexamples | 14 solver obligations pass, including exhaustive checks of the actual finite production policies; one abstract dynamic-context counterexample is retained. Generated tests also found and fixed concrete runtime counterexamples. Other invariants are classified below with their assumptions. |

## Performance mechanism and reproduction

The old AGY folder repeatedly rendered and UTF-8-encoded the surviving
transcript while removing one old turn at a time. Large over-budget histories
therefore repeated almost the same work thousands of times. The new folder
counts each section, builds byte prefix sums, moves start indices, then renders
the selected history once. Byte selection accounts for separators, headings,
Markdown escaping and multibyte text. Current-turn ordering and the existing
drop-oldest policy are preserved.

Adjacent user/system message normalization now batches each run once instead
of copying ever-growing content and segment arrays at every merge. Historical
multipart/image behavior is checked against the old implementation too.

For a saved native session, capacity cannot grow when replacing that same
scope. The registry now reads the requested checkpoint without scanning all
unrelated records. New admissions still prune for capacity and retention;
the current record's expiry is checked on every request. Expired unrelated
records can remain until the next admission. This changes cleanup timing,
not the eligibility of an expired record for reuse.

Reproduce from a checkout containing the baseline commit:

```bash
npm install --include=dev
npm run bench:fold
npm run bench:sessions
```

`bench:fold` defaults to three measured samples after one warmup and alternates
measurement order. The deliberately slow historical 4 MB case makes the full
benchmark take several minutes. `BENCH_SAMPLES` and `BENCH_WARMUP` are optional
overrides. Each case verifies exact output equality before timing. The
reference loads historical message helpers as well as the historical folder.

`bench:sessions` defaults to seven measured samples after two warmups. It uses
one and 200 retained scopes, each containing 1,000 message hashes. Each
measured turn includes snapshotting, validation, hashing and two real durable
checkpoint writes. Fixture construction, restoration and assertions are
excluded. Every pair checks the action, delta, IDs, usage, returned value and
complete committed checkpoint for equality. These are warm-filesystem-cache
measurements; a different filesystem or CPU will change them.

Measured on Node 24.22.3 / Linux / Intel Xeon Platinum 8573C:

| Local workload | Baseline median | Current median | Speedup |
| --- | ---: | ---: | ---: |
| Ordinary prompt, 59,236 input JSON bytes | 0.116 ms | 0.068 ms | 1.70× |
| Long prompt, 506,976 input JSON bytes | 4.582 ms | 1.390 ms | 3.30× |
| Over-budget history, 1,986,976 bytes | 3,368.351 ms | 5.488 ms | 613.76× |
| 8,002 messages, 4,621,076 bytes | 39,729.049 ms | 13.210 ms | 3,007.49× |
| 6,002 adjacent injected messages, 975,576 bytes | 1,778.768 ms | 8.042 ms | 221.18× |
| Resume with one retained scope / 1,000 hashes | 20.087 ms | 19.690 ms | 1.02× |
| Resume with 200 retained scopes / 1,000 hashes each | 258.724 ms | 10.395 ms | 24.89× |

All five fold cases produce exactly identical output; both registry cases
produce identical resume output and committed checkpoint. Small cases and
filesystem timings are noisy; the raw samples are preserved for inspection.

Raw samples, machine information and source hashes are in
[fold-node24.json](benchmarks/fold-node24.json) and
[sessions-node24.json](benchmarks/sessions-node24.json). These measurements do
not include process startup, networking, provider queueing, model generation
or a cache hit. In particular, optimizing local prompt folding cannot make
remote token generation 100× faster.

## Code-size accounting

The runtime audit includes `index.js`, `plugin.js`, `style.css` and **all**
`lib/**/*.js`, including the newly extracted folder and policy module.
It excludes tests, benchmarks, proof scripts, documentation, dependencies
and screenshots. Physical lines include comments and whitespace on both sides.

| Metric | Baseline | This patch |
| --- | ---: | ---: |
| Runtime files | 40 | 42 |
| Runtime physical lines | 10,303 | 10,335 |
| Runtime bytes | 507,128 | 511,454 |

The overall runtime grows by **32 lines (0.31%)** and **4,326 bytes (0.85%)**.
The UI/settings subset falls from 1,715 to 1,671 lines, a real 44-line local
reduction. Moving the folder into a new file is not counted as deletion.
Tests and proof infrastructure increase the repository size intentionally.
Neither a net reduction nor a 50% reduction is claimed.

## Generated regression coverage

The patch adds **104 property groups**, in addition to the 277 existing
example and integration tests. Default pure checks run 400 generated cases;
expensive filesystem, runner and subprocess checks use smaller explicit
budgets. The differential folding check uses 800. This is randomized testing
with reproducible seeds and shrinking, not a proof of every input.

| Area | Property groups | What is varied |
| --- | ---: | --- |
| Shared completion/message handling | 16 | Stop overlaps, chunk partitions, JSON/SSE equivalence, Unicode prefill boundaries, cancellation and terminal writes |
| Provider/security contracts | 30 | Credentials, endpoint guards, model routing, usage, CLI isolation, listener origins and replay history |
| Mock provider runners | 12 | Refusal forms, model substitutions, late events, retries, stops and cancellation |
| Filesystem/configuration | 4 | TOML shapes, home precedence, cleanup ownership and SDK version ordering |
| Prompt folding/normalization | 8 | Unicode, images, role sequences, custom budgets, exact old/new equivalence and actual native agent names |
| Native context/session registry | 10 | Edits, hidden history, dynamic injections, lifecycle traces, immutable leases, reset, queues, capacity and expiry boundaries |
| Native usage | 8 | Counter deltas, missing telemetry, replay, resets, duplicate steps, arithmetic conservation and baseline mutation |
| UI/settings | 15 | Malformed settings, billing defaults, route stability, credentials, fallback, session identities and migrations |
| Real fake-CLI subprocess integration | 1 | Activity after a terminal result never creates a reusable checkpoint |

The implementation also retains the original end-to-end local HTTP and
fake-CLI tests. Those tests use real parsing, writers and persistence; their
provider subprocess is a fixture, not Google or another live provider.

Run all coverage with `npm test`, or generated checks with
`npm run test:properties`. Override `PBT_SEED` and `PBT_RUNS` to explore another
sample. A failure reports its seed, path and minimized example; set `PBT_PATH`
while selecting that one test to replay it:

```bash
PBT_SEED=20261203 PBT_RUNS=2000 node --test test/session-properties.test.js
# Replace the path below with the exact value reported by a failing run:
PBT_SEED=20261203 PBT_PATH='0:1:2' node --test --test-name-pattern='SES-01' test/session-properties.test.js
```

The dependency `fast-check@4.11.0` is development-only. An installation that
omits development dependencies can run the plugin, but must install them
before running these tests. A shallow/archive checkout lacking the historical
commit skips only the differential reference checks; independent invariants
still execute. Benchmarks require the baseline and fail clearly if absent.

## Formal checks and their limits

Install the optional pinned solver and run:

```bash
python3 -m pip install -r proofs/requirements.txt
npm run prove
python3 scripts/prove-invariants.py --json
```

Python/Z3 is development tooling, not a plugin runtime dependency. The saved
[3.2.1 proof results](../proofs/results-node24-z3-4.15.4.json) include the solver
version, source hashes and each obligation's scope. A proof asks the solver
for a counterexample to the claimed implication; `unsat` discharges that
obligation under its stated assumptions. Timeout/`unknown` fails the command.

| Obligation | Status | Boundary of the claim |
| --- | --- | --- |
| Resume iff the stored scope is ready, unexpired, same runtime and eligible context | Actual finite policy proved | The original 64 combinations cover two exact modes; 3.3.0 extends this to 96 across three modes. Callers establish exact-history compatibility or Shared snapshot/reset/limit eligibility; this finite function does not prove those checks or model behavior. |
| Persistent divergence rejects; rebuild occurs only when permitted | Actual finite policy proved | Same exhaustive domain; malformed API inputs are handled outside this decision function |
| Retention requires every completion gate | Actual finite policy proved | All 128 Boolean inputs to production `completionDiscardReason`; actual response/ID/agent validity also depends on runtime validation |
| Uncached input + cache + output conserves token totals; thinking is within output | Integer abstraction proved | Counters are nonnegative safe integers, cache is known and thinking does not exceed output; no claim about provider measurement accuracy |
| Cumulative differences telescope; repeated same step is idempotent | Integer/map abstraction proved | Monotone counters and validated indices; counter resets remain explicitly unknown or use independent complete-step measurements |
| Only validated success creates ready state; failure/reset cannot create ready state | Lifecycle induction proved | Abstract state model, guarded transitions, one owner process and successful persistence of the pre-call inflight marker |
| New admission/replacement stays within the fixed registry capacity | Integer abstraction proved | Initial count is within the same fixed maximum, no external filesystem writers, and admission refuses when all possible victims are busy |
| Prefix-sum section accounting agrees with joining separators | Integer induction proved | Correct per-section UTF-8/escaping/header counts; JavaScript correspondence is checked by differential/generated tests |
| Appending cannot remove obsolete prior context | Unbounded string model proved | Native history is append-only; no claim that prose telling a model to disregard old state is semantically equivalent to deletion |

The first four obligations operate on truth tables obtained by **executing
the actual production policy functions**. The remaining ten prove explicit
mathematical abstractions. They are not verification of the complete
JavaScript program. Generated and integration tests connect those abstractions
to implementation behavior, without converting that evidence into a proof.

### Other implicit contracts and counterexamples

| Contract | Evidence or counterexample | Remaining assumption |
| --- | --- | --- |
| Same chat/workload/epoch serializes; other workloads can proceed | Generated canceled-waiter traces and integration tests | Process-local queues require one server process per runtime directory |
| A checkpoint describes exactly the prepared request | Deep-frozen submitted snapshot, generated alias-mutation tests and queued-request integration | No external client appends to that native conversation |
| Submitted histories cannot change silently | Exact stable-JSON message hashes; generated edit/reorder/metadata cases | SHA-256 collision resistance is assumed, not formally proved |
| Mapping diagnostics reveal no prompt text | Synthetic secret-marker and diagnostic bound properties | AGY itself owns its transcript; spilled immutable agent files can contain prompt text |
| Budgeted native payload uses the real agent name | Generated UTF-8 and exact-boundary cases | Stateless spilled agents preserve the historical sample-name estimate; an unusually long PID/counter name can exceed that soft estimate by a few bytes. It is not an exact actual-name bound for that route. |
| Stop output is independent of stream chunking | Earliest whole-string-match oracle over arbitrary partitions; overlapping stops fixed | Stream contents are strings in the provider's accepted protocol |
| No output after terminal refusal, tool attempt or reroute | Generated notification sequences; Codex late-delta counterexample fixed | External provider event meanings remain as documented by its protocol |
| Subscription routing rejects evidence of key billing | Generated environment/configuration/account-gate checks | Legacy Claude SDKs without `initializationResult()` or account metadata do not provide positive OAuth attestation; absence of contrary evidence is not proof of credential type |
| Cancellation stops upstream work and shutdown stays bounded | Local fake-CLI/process and runner regressions | No live test on every operating system or installed CLI; provider-side execution after disconnect is external |
| Safe atomic mapping replacement survives a crash | Pre-run marker, restart/invalidation tests and rename protocol | OS/filesystem durability and hostile external file writers are not formally verified |
| Same conversation guarantees cache hits | **Not an invariant** | Provider cache policy, model, prompt prefix, time and native processing can change measured reuse |
| Same accepted reply makes changed prompt history resumable | **Counterexample retained** | Replacing `World state: open` with `World state: closed` changes history even when the answer stays `OK` |

The last counterexample is why dynamically rewritten prompts still rebuild in
Adaptive mode or require reset in Persistent mode. This pass improves local
work and correctness; it does not silently change that synchronization policy.

## Verification record

The complete suite passes on Node **24.22.3** and **18.20.8**, including optional
YAML cases supplied through `ST_ROOT`: **381 passed, zero failed, canceled or
skipped** on each. The 277-test baseline passed before changes. The eight fold
properties additionally passed 5,000 cases each (40,000 generated cases).

The Node 18 compatibility gate found a watchdog-test fixture with no referenced
transport handle. Its simulated stalled server now keeps a test-only handle
until cleanup, with a five-second test timeout. Runtime watchdogs remain
unreferenced so they do not keep SillyTavern alive during shutdown.

The proof command returns **14 proved obligations and one satisfiable
counterexample** with Z3 4.15.4. Whitespace checks also pass. These results
establish offline behavior for the tested revision; a live AGY/SillyTavern run
on the user's host is still needed to measure real cache reuse and overall
response time. No live provider quota was used during this pass.
