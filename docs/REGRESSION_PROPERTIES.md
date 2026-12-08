# Regression properties and invariant audit

> **Note:** The native-session modes (Adaptive, Persistent, Shared, Shared Pool), Partitioned Snapshot, the context budget preview, the session benchmarks and the Z3 proof scripts were removed (see CHANGELOG, Unreleased). Sections about them below are historical.

## 3.3.0 Shared-mode additions

The historical audit below remains scoped to the 3.2.1 baseline. Shared mode
adds 28 tests, including 11 generated property groups, with separate contracts:

| Contract | Evidence | Limit |
| --- | --- | --- |
| Explicit Shared scope joins workloads but separates chats, epochs and exact modes | `test/gemini-shared-session.test.js`, real HTTP tests | Requires correct originating identity; the profile macro uses the chat active at expansion time |
| Every Shared request preserves its complete current snapshot and queued inputs cannot mutate | Shared properties and fake-CLI integration | Native history still contains earlier tasks; framing does not prove semantic isolation |
| One Shared queue serializes work; idle, count and estimated-byte limits rebuild safely | Shared lifecycle properties | One owner process; byte estimate excludes reasoning/provider overhead |
| Oversized task snapshots cannot freeze stale task instructions into the agent | Shared preflight regression plus real fake-CLI test | Rejects requests needing spill before mutating the last checkpoint |
| A dynamic preset macro resolves the current chat/epoch and survives later macro passes | `test/ui-shared-session.test.js`, real YAML parsing | Preset expansion must run; a delayed job's originating chat cannot be inferred |
| Shared controls cannot change exact-mode policy or be enabled by unrelated top-level fields | Settings properties and existing strict suites | Explicit opt-in is required |
| Four supplied CLI snapshots produce per-request cache usage while alternating workloads | `test/gemini-session-integration.test.js` | Fixtures establish accounting, not real cache hits or model output quality |

The current finite proof domain includes all three modes (96 session-action
inputs, 128 completion inputs). See [verification](VERIFICATION.md) and the
[Shared proof report](../proofs/results-shared-node24-z3-4.15.4.json). The
existing append-only-history counterexample still applies to Shared mode.

## Historical audit scope

This audit covers the **20 commits reachable from `8860a11`**, starting with
the repository's combined-provider import `b07463f`, the complete available
CHANGELOG history, and the existing test suites. It cannot reconstruct bugs
fixed in the predecessor projects before that import. A change described as
an improvement is not automatically evidence of a historical defect.

The new tests exercise exported behavior with generated inputs, independent
whole-string oracles, independent lifecycle models, real temporary files,
scripted SDK/app-server protocols and the existing fake CLI/HTTP harnesses.
The original integration tests remain. Passing randomized tests is evidence
over the generated domain; it is **not a formal proof**.

## Running and reproducing a property

```sh
npm test
PBT_RUNS=2000 npm test
PBT_SEED=20261203 PBT_PATH='0:1:2' node --test --test-name-pattern='exact test title' test/common-properties.test.js
python3 scripts/prove-invariants.py --json
```

`test/property-helpers.js` pins the default seed to `20261203` and defaults
to 400 cases per property. `PBT_RUNS`, `PBT_SEED` and `PBT_PATH` override
those values. Use a path with one selected property, since different
properties have different shrink trees. Mock runner properties default to
60 cases; filesystem properties default to 100 except the pure home-order
property. The real subprocess property for late AGY events defaults to 12.
Session filesystem/lifecycle properties set their own smaller budgets.
Explicit minimized examples run in addition to generated cases.

The optional solver dependency is declared in
[`proofs/requirements.txt`](../proofs/requirements.txt). Solver results refer
to the scopes printed by
[`scripts/prove-invariants.py`](../scripts/prove-invariants.py), not to all
JavaScript, a provider's implementation, or cache-hit behavior.

## Coverage legend

- **P**: a generated property of the local implementation. Exact test titles
  are indexed below. C = common, P = provider, R = mocked runner, F =
  filesystem, UH = UI history, UI = UI normalization, FLD = folding.
- **I**: retained executable integration or fixture regression. Real sockets,
  processes, CLI startup and OS behavior remain valuable even when a related
  pure property exists.
- **S**: solver obligation with explicit assumptions. Only the finite session
  policy truth tables are exhaustively checked against actual JavaScript.
- **E**: external or platform-dependent behavior, or a local area without a
  complete generated end-to-end contract. A nearby property does not erase
  this limitation.
- **Superseded**: the historical behavior was intentionally replaced. The
  property protects the current policy, not both contradictory policies.

## Historical bug and change matrix

Each compound CHANGELOG bullet is split into observable contracts. This
includes every `Fixed` bullet across its available revisions, plus fixes
found only in commit messages or existing regression tests.

| ID | Historical failure or contract | Evidence | Generated coverage | Retained integration / boundary |
|---|---|---|---|---|
| H01 | Continue used different wording on the Claude resume and folded paths | `445d2c1` | C15, P29, R04 | `claude.test.js`: `Continue keeps the continued message as the model turn, then asks to continue` |
| H02 | A safeguard refusal was retried through another path or served by a fallback model | `445d2c1`, superseded by `ac21a6c`, hardened in `9097533` | R02, R05, P14, P20, P21 | Claude/Codex/AGY refusal and reroute integrations remain. The earlier retry behavior is intentionally not preserved. |
| H03 | A relay token could be paired with the vendor's endpoint instead of its relay | `908af6c`, generalized by `f932ebd` | P09; P08 covers the corresponding Gemini source-pairing contract | `claude.test.js`: `discoverApiCredentials: exact source attribution and key/base-URL pairing` |
| H04 | An installed panel duplicate could win over a dialog-managed/per-user copy | `40fdc36`, `9097533` | UH04, UI-08 | `http.test.js` keeps marked/unmarked/git/symlink and partial multi-user installation fixtures. Filesystem installation ownership is I, not proved by the version property. |
| H05 | Claude Auto changed to API billing merely because a key existed or the login was not visible | `ee0d5ff`, superseded by `9097533` | P10, UH02 | Current policy is subscription first; `ee0d5ff`'s key-first behavior is intentionally superseded. |
| H06 | Defaults or malformed settings could opt a user into paid API billing | `bd96487`, `9097533`, `20baee0` | UI-01, UI-02, UI-03, UI-11, P10 | Existing settings tests retain legacy migration cases and explicit backend opt-in. |
| H07 | Old installed SDK/CLI did not support newly advertised models and gave no update warning | `eb82e80`, `a333425` | F04; P14 checks catalog aliases | F04 executes the actual loader in an isolated package tree with generated installed/required versions. E: availability of a published binary/model is external. |
| H08 | Native 1M models had duplicate variants; saved dotted/date/`[1m]` IDs and tier aliases drifted | `9097533`, `20baee0` | P14 | Existing Claude catalog tests retain concrete supported models, variant counts and context-window fixtures. |
| H09 | Unsupported thinking/effort combinations caused rejection, and Thinking On failed to force a budget on hybrid 4.6 models | `9097533`, `20baee0` | P15, R06 | Existing thinking-family fixtures cover exact SDK option shapes. E: a future CLI's accepted model parameters can change. |
| H10 | Fast mode, substitution, refusal retry, legacy remapping or compaction could be inherited silently | `9097533`, `20baee0` | P03, R02, R06 | Properties verify flags and local refusal behavior. E: the installed CLI must honor its documented flags. |
| H11 | Claude generated beyond the requested response limit instead of returning `length` | `9097533` | R03 | Covers stream stop reasons and terminal result stop reasons; later output is not consumed. E: Codex/AGY still have no equivalent native output cap. |
| H12 | Complete assistant blocks duplicated text already delivered as deltas, or non-text blocks leaked as text | `9097533` and retained runner regressions | R01, R09, C10 | Claude/Codex original stream integrations retained; snapshot/delta identity depends on the upstream protocol. |
| H13 | Claude account email, real login store, git state, attachment reads or tool settings entered chat context | `9097533`, `20baee0` | P03, P04, R06 | Existing strict-isolation and login-store tests remain. E: local properties verify env/options, not what a closed-source CLI puts in its actual prompt. |
| H14 | Failed account isolation silently exposed the real account store | `20baee0` | P03, P04 | `claude.test.js`: `isolation never silently falls back: no usable login is an actionable error`. E: Keychain availability and refresh are platform-dependent. |
| H15 | Claude sent a prompt before checking an explicit Console/API/provider credential | `20baee0` | P12, R04 | R04 generates plain/history/Continue/instruction shapes and resume/fold choices. **Conditional**: missing `initializationResult()` or missing account metadata is accepted; see limitations. |
| H16 | Case-insensitive environment names bypassed credential scrubbing or shadowed request pins | `20baee0` | P03, P04, P05, P06 | Generated casing exercises the builder on any host. E: Windows process spawning still requires platform acceptance tests. |
| H17 | Shared Custom API keys reached a recognizable wrong vendor or shadowed the correct provider key | `20baee0`; CHANGELOG | P01, P02, P11 | Generic relay tokens are intentionally accepted. This is recognizable-prefix hygiene, not cryptographic key ownership validation. |
| H18 | Codex inherited tools, web search, host context, plugins, MCP or developer instructions | `9097533` | P25, F01, R07, R11 | `codex.test.js` verifies effective config, relaunches, unsafe/sticky MCP names, AGENTS.md rejection and tool events. E: declarations/CLI sandbox behavior remain external. |
| H19 | Subscription Codex could use an API-key account or a non-OpenAI relay endpoint | `9097533`, `20baee0` | P13, P21 | `assertChatgptLogin` and subscription runner integrations test account/read plus auth-file fallback. P13 additionally closes insecure scheme/userinfo cases found in this audit. |
| H20 | A restarting/unverified Codex app-server received a turn | `20baee0` | R08 | Existing `callers during a start wait for the isolation check` and `a server that is restarting never receives a turn` regressions remain. |
| H21 | Codex Auto effort inherited a costly coding preference instead of the selected model's default | `6ac122e` | R07, P15 | R07 generates model/default combinations while changing the inherited coding effort; original explicit-ultra regression retained. |
| H22 | Codex probed the wrapper home before the stock `~/.codex`, causing extra relaunches | `6ac122e` | F02 | Explicit plugin/CODEX_HOME precedence and duplicate removal are generated; actual initialized home remains authoritative. |
| H23 | Codex stop/abort did not interrupt upstream or unsubscribe reliably | `9097533` and retained runner regressions | C13, R10, R08 | Existing tests cover abort during `turn/start`, real mock-process exit, socket errors and watchdogs. |
| H24 | Gemini used the default coding agent, inherited customizations, or silently fell back when a custom agent was unsupported | `9097533` | P05, P23, P24 | `gemini.test.js`: isolated-agent definition/version/fallback/tool/process integrations. E: AGY may still start MCP processes and make title calls; those are not erased by a local property. |
| H25 | Gemini Subscription followed API-key/Vertex/gateway billing configuration | `9097533`, `20baee0` | P05, P06, P07, P08 | Existing `runGeminiChat: the subscription backend refuses agy's API-key mode; auto follows it` integration remains. |
| H26 | Gemini direct API rejected relay IDs that were invalid only as AGY argv | `20baee0` | P17, P18 | The API path retains router prefixes; AGY validates its own narrower ID domain. |
| H27 | AGY error exits, restarts, refusal retries or rate limiting were mistaken for successful completion or ran indefinitely | `9097533` and retained regressions | P20, P22, P24; late-terminal property in session integration | Existing real mock-CLI tests cover each exit/restart/refusal/watchdog path. E: timer scheduling and the CLI's internal retry policy are not formally proved. |
| H28 | AGY's per-user-input cap erased the newest turns/current request | `46fe9ce` | FLD01, FLD02, FLD03, FLD05, FLD06, FLD08 | The >192KB fake-CLI integration remains. Limits are a compatibility policy, not a promise about all future AGY versions. |
| H29 | Embedded single-`#` headings split or dropped custom-agent sections | `46fe9ce` | P23, FLD01, FLD05 | Existing rendered-agent test remains; the external parser's behavior is an assumption. |
| H30 | System/developer instructions at depth or after history became fake user speech or accidental Continue | `9097533`, `46fe9ce` | C14, C15, P29, FLD07, UI-07 | Existing Impersonate/quiet/group/current-instruction fixtures and exact fold differential tests remain. |
| H31 | Continue hid the assistant's own previous turn behind a fake “No response requested” turn | `9097533` | C15, P29, R04 | Common and Claude JSONL implementations are both exercised. |
| H32 | Action/dialogue echoes duplicated prefills, short prefills ate longer words, or genuine continuations were lost | `9097533` | C05–C09 | Existing concrete prefill fixtures remain. This audit added astral-letter and EOF-stop counterexamples. |
| H33 | Client Stop/swipe/disconnect failed to cancel after request-body consumption | `9097533`; CHANGELOG | C13, R10, SES-08 | Existing real HTTP abort/pre-abort/socket-release and AGY process-kill tests are retained. The response-close wiring is an I contract, not established by the abort-helper property alone. |
| H34 | Slow hidden reasoning caused connection timeout, or completed/disconnected responses were written again | `9097533` | C04, C10, C11 | Existing heartbeat tests use real timers/sockets; interval liveness is I/E. |
| H35 | Non-streaming errors lost their text in SillyTavern, or Unicode/control characters broke HTTP status phrases | `9097533`, `20baee0` | C12 | Existing direct HTTP failures and JSON-error-after-flush regressions remain. JSON retains the full original message. |
| H36 | Error classifiers treated token counts, message indices or request IDs as HTTP 401/429 | `9097533` | P19, P20 | Existing deterministic-400/no-retry and transient-429 retry integrations remain. Text heuristics cannot prove the meaning of every future diagnostic. |
| H37 | DNS-rebinding hosts were accepted or a non-loopback listener needed no exact token | `9097533` | P26, P27, P28 | Startup token requirement and CORS remain integration/configuration concerns. Explicit extra hosts are an intentional trust decision. |
| H38 | Shutdown waited indefinitely for open generations/connections | `9097533`; CHANGELOG | C11, C13, R08, R10 cover component cancellation | **I/E gap:** whole-listener graceful/forced shutdown timing is not generated or solver-proved. OS scheduling and subprocess termination require a live acceptance check. |
| H39 | Connect overwrote the user's saved Custom API key or reconnected before setting the endpoint | `9097533`; CHANGELOG | UH01 | Existing jQuery handler fixture retained; property generates prior source/API/key/port combinations. |
| H40 | Include Body JSON/list/YAML settings were overwritten or legacy/unified precedence lost fields | `9097533`; CHANGELOG | UI-02, UI-05, UI-11 | Existing optional SillyTavern YAML integrations remain; a JSON stand-in does not prove every YAML syntax. |
| H41 | Status presented API readiness as subscription readiness or claimed an unverified login was ready | `9097533`, `20baee0` | UH02, UH03 | Existing detailed Claude/Codex/Gemini readiness/keyring/doctor fixtures remain. Real login state is external. |
| H42 | Quota windows/Extra Usage currency were displayed incorrectly | `9097533` | UI helper numeric/version properties do **not** cover these quota conversions | **I/E gap:** existing `recordRateLimitEvent`, per-model-window and currency fixtures retained; upstream quota schemas are not generated end to end. |
| H43 | Expired OAuth refresh raced with the CLI or wrote credentials with broad permissions | `9097533`, `20baee0` | P03/P04 cover the downstream handoff only | **E gap:** locking, crash durability, refresh HTTP and macOS Keychain behavior are not formally proved or fully generated. Existing login-location fixtures remain. |
| H44 | Crashed SDK resume directories retained chat transcripts | `1424d43` | F03, P30 | Existing delayed real filesystem sweep retained. Ownership means a matching sole encoded project marker; it is not a cryptographic provenance proof. |
| H45 | Arbitrary shell-sensitive executable paths were interpreted by a shell | `9097533` | C16 | Existing executable/native launch fixtures remain. Windows shim resolution and Android/Termux binary compatibility require platform testing. |
| H46 | New native sessions reused changed/swiped/hidden history or conflated narrative/auxiliary chats | `d0fc7ad` | SES-01–SES-09, UI-06, UI-07; S POL-01–POL-04 | Existing native CLI and real HTTP session suites retain raw/delivered reply agreement, reset, queue and interruption checks. |
| H47 | Native sessions could report cumulative tokens as one request, double-count completed steps or invent zeros for absent telemetry | `d0fc7ad` | USE-01–USE-08; S USE-01–USE-04 | Existing recorded user snapshots and step-event integration fixtures remain; input accounting convention must still match the installed CLI. |
| H48 | Context mismatch diagnostics could expose text, mislabel moving instructions or break old checkpoints | `8860a11` | SES-01, SES-03, SES-04 | `gemini-context-diagnostics.test.js` retains metadata/content/movement/bounded-report/legacy fixtures. |
| H49 | Live integration harness checked the wrong fictional speaker name | `287cde0` | C01 protects generic stop boundaries, but does not execute this fixture-specific assertion | `test/integration.js` retains the corrected Tobias fixture. This was a harness correction, not a production transformation. |

Documentation-only quick-start/screenshot commits (`a58a9f3`, `6fa0ae4`)
introduce no executable regression contract. The `.gitattributes` part of
`287cde0` is repository configuration. The relay-brand removal in `f932ebd`
is covered by H03 and the provider-source pairing properties.

## New minimized counterexamples found during this work

| Counterexample | Previous behavior | Current contract and regression |
|---|---|---|
| Stops `['abc', 'b']`, text `abc`, chunks `['a','b','c']` | Returned `a`; the same text in one chunk returned empty | Earliest whole-string start wins; defer a later full match while earlier starts need lookahead. C01/C02/C04. |
| Prefill `foobar`, output `foo`, stop `foo`, then EOF | Text was removed but `stopMatched` remained false | EOF propagates scanner termination. C09. |
| Prefill `The`, output `The𝔞ter`; or prefill `𝔄`, output `𝔄bc` | Removed a genuine word prefix because `charAt` split astral letters | Inspect complete Unicode code points and wait for a dangling high surrogate. C07. |
| Subscription `openai_base_url='http://api.openai.com/v1'` or `ftp://chatgpt.com` | Allowed an unencrypted/non-HTTPS route based only on hostname | Subscription guard requires HTTPS and no userinfo; explicit API relays remain unchanged. P13. |
| API env has `GEMINI_API_KEY`, `GOOGLE_API_KEY` and `google_api_key` | Removed only one Google spelling | Every Google-key case variant is removed when Gemini key wins. P06. |
| Host `127.999.999.999` | Counted as a loopback IPv4 address | Strict IPv4 syntax and octet range, then 127/8. P28. This input proves a classification bug; no exploit claim is needed. |
| Codex delta `a`, `cyberPolicy` refusal, delta `a`, completion | Delivered `aa` before the error; tool/reroute signals had the same gap | Terminal local failure suppresses later text/reasoning/usage while retaining interrupt finalization. R11; R12 preserves genuine retryable diagnostics. |
| One user message `x`, STDIN cap 128, combined cap 100 | Could return 671 rendered bytes without reporting truncation | Return a bounded prompt or reject an impossible capacity with 413. FLD02; malformed capacities get 400 in FLD04. |
| Agent template budgeted with a 47-byte sample name, then emitted with a 54-byte native name | Exact-limit spill could exceed the combined cap by seven bytes | Count the actual immutable agent name. FLD03. |
| Repeated settings load for `https://box.example/v1/v1` | Removed another `/v1` on each reload | Normalization is idempotent. UI-01. |
| Backend `['api']` or `{toString:null,valueOf:null}` | Array coercion could opt into API; malformed objects could throw | Enum inputs must be strings. UI-03. |
| `max_tokens=0.5` or thinking budget `0.5` | Accepted a positive value then floored it to zero | Only positive resulting integer budgets survive; otherwise use the valid fallback/unset value. UI-04. |
| Status endpoint returns 401/403 | Tried a secondary listener route despite authorization denial | Authorization denial stops fallback; origin credentials remain at their origin. UI-09. |
| Malformed settings-version/date metadata with null coercion methods | Threw during normalization/rendering | Validate values before formatting. UI-01/UI-10. |
| `lastStepIndex=null` | JavaScript `null >= 0` incorrectly treated it as a known resume boundary | Null means unknown, equivalent to a fresh tracker absent other resume evidence. USE-06. |
| Caller mutates the baseline object after creating a usage tracker | Later cumulative deltas used the mutated baseline | Snapshot baseline on construction. USE-05. |
| Caller mutates request history or lease-exposed messages after session preparation | Could alter what a later checkpoint described | Freeze/snapshot the prepared request and lease-visible context. SES-06. |
| AGY reports terminal SUCCESS then another text/checkpoint/result event | Could retain a checkpoint or usage for a transcript that continued changing | Late activity invalidates completion evidence. Real fake-CLI property in `gemini-session-integration.test.js`. |
| TTL boundary crosses between separate clock reads during one routing decision | Action could rebuild or reject while its explanation still said `append_only` | Sample the decision clock once. SES-10. This was caught and fixed during review of this patch. |
| Same accepted assistant reply, but an earlier world-state instruction changes | Reusing the native transcript would retain the old instruction | Rebuild in Adaptive or reject in Persistent. SES-04 and solver SAT witness CTX-02. |

## Invariants and the strength of evidence

| Domain | Invariant | Evidence / scope |
|---|---|---|
| Stop scanning | Output is the prefix before the earliest complete stop in the full string, independent of chunking; after a match no further text escapes | C01/C04. Hand argument: with maximum stop length L, starts before `buffer.length-(L-1)` have all necessary lookahead; retain at most L−1 UTF-16 units until a decision or EOF. This scanner was not translated to the solver. |
| Completion transport | JSON and SSE agree on visible output; terminal/disconnected responses are never written again; reasoning snapshots do not duplicate deltas | C04/C10/C11 plus real socket fixtures. No liveness proof for arbitrary event-loop stalls. |
| Prefill | Strip a confirmed echo once at a word boundary; preserve genuine continuations and longer words | C05–C09 including Unicode splits. The case comparison deliberately uses equal-length UTF-16 comparisons; it is not full Unicode linguistic case folding. |
| Prompt structure | Preserve role/content order, preserve the continued assistant turn, and keep post-history instructions ahead of the actual final user turn | C14/C15/P29, FLD01/FLD07. Exact equivalence is generated against the frozen historical formatter over the declared input domain. |
| Folding capacity | Rendered UTF-8 STDIN and combined agent/prompt bytes remain within the budgeted template's limits or the request fails | FLD01–FLD08; S FOLD-01 proves the integer concatenation-size recurrence under fixed rendering assumptions. Native sessions pass their actual agent name. Stateless spills retain the historical sample-name estimate, so unusually long PID/counter names can exceed that soft estimate by a few bytes. |
| Billing | Subscription credentials do not intentionally follow an API/relay path; obvious foreign shared keys are ignored; explicit key/base pairings survive precedence | P01–P13, R04, UH02. CLI credential metadata, server identity and future vendor formats remain assumptions. |
| Isolation | The subprocess receives fixed no-tool/isolation options and no inherited recognized billing secrets | P03–P07/P23–P25, R06/R07. This proves neither the entire subprocess environment is secret-free nor that external binaries honor every switch. |
| Routing and UI | Normalized state is idempotent; valid provider options round-trip to server settings; invalid non-string backends cannot opt into API billing | UI-01–UI-04/UI-11 and existing router precedence fixtures. |
| Connection/UI ownership | Connect preserves saved keys and connects once; only a newer disposable panel instance takes over | UH01/UH04; filesystem installer fixtures separately test ownership. |
| Session reuse | Resume only an exact compatible, unexpired ready checkpoint; Persistent fails closed on an existing mismatch | SES-01–SES-10; S POL-01–POL-03 cover all 64 actual policy inputs. Hash collision resistance and a single process owning each runtime directory are assumptions. |
| Checkpoint commit | Require all completion gates: native ID, successful complete terminal response, exact delivered response, no stop/prefill transformation | S POL-04 covers all 128 actual Boolean combinations; native CLI/HTTP tests cover the composition. |
| Lifecycle | Ready implies a validated successful completion; failure/reset cannot produce ready state | SES-07, S LIFE-01–LIFE-03 are an inductive abstract state model. Persistence order and filesystem durability are assumptions, not proved JavaScript. |
| Queueing | Same identity serializes; cancellation removes only its waiter; different workload identities can proceed independently | SES-05/SES-08 and native HTTP tests. No cross-process locking guarantee. |
| Retention | Registry admission/replacement cannot exceed the configured mapping bound | SES-09, S LIFE-04 under fixed capacity, initial bound and no external writers. AGY history/agent retention is a different responsibility. |
| Usage | Counts are nonnegative safe integers; valid monotone cumulative deltas telescope; cache is counted once; thinking is part of output; repeated step IDs do not duplicate usage | USE-01–USE-08; S USE-01–USE-04 are integer/map abstractions with bounded arithmetic. No inferred cache hit, tariff, bill or currency saving. |
| Diagnostics | Reports expose bounded categories/hashes/counters rather than submitted prompt or reply text | SES-03 and diagnostics fixtures. Hashes are not encryption or proof against guessing predictable text. |
| Auth/status | Unknown remains distinguishable from false; deep probing does not start unrelated providers | UH02/UH03, UI-09/UI-10 and retained status fixtures. A displayed status is not proof of eventual provider authorization. |
| Cleanup | Only old, matching single-project resume directories are selected; SDK store append/delete calls do not mutate injected replay data | F03/P30. Encoded path markers can collide, so “matching marker” must not be overstated as cryptographically proven ownership. |
| Platform/process | JavaScript paths remain literal argv; explicit Codex home precedence and numeric SDK-version warnings are stable | C16/F02/F04. Native executable ABI, keyrings, signals and shutdown timing require platform tests. |

### Remaining limits that must not be represented as proofs

1. **Claude's preflight gate is conditional.** `runQuery()` calls
   `initializationResult()` only if the SDK handle provides it, and
   `assertSubscriptionAuth()` accepts absent account/source/provider metadata.
   Known API/provider evidence is rejected before a gated prompt is released.
   Missing evidence is not a positive proof of OAuth. This audit preserves
   compatibility and documents the weaker guarantee; it does not silently
   change all older SDK behavior.
2. **Cache hits and service terms are external.** Reusing a native conversation
   makes caching possible; no local test can promise a hit, a quota discount,
   price, or compliance with a provider's current terms. Dynamic world state
   can require rebuilding even when the previous reply matches exactly.
3. **CLI isolation is conditional on the CLI.** Title calls, local time,
   residual tool declarations, internal refusal retries, login-profile notes,
   and MCP-process startup are not removed by claiming a test passed.
4. **Credentials and lifecycle have OS boundaries.** This work does not prove
   atomic OAuth refresh across all crashes, macOS Keychain updates, Windows
   tree-kill behavior, Android binary support, or bounded shutdown under an
   arbitrarily stalled runtime. Whole-listener shutdown and quota-schema
   conversion still have explicit generated-coverage gaps in H38/H42/H43.
5. **The catalog is finite.** Exact model/default fixtures describe the local
   catalog and observed protocol, not every future provider model. Unknown
   key formats and generic relay tokens cannot be assigned a vendor by their
   spelling alone.

## Exact property index

The identifiers below are documentation aliases for exact executable test
titles. They are not additional tests or proof obligations. `SES-*`,
`USE-*`, and `UI-*` already appear in their executable titles.

### [common-properties.test.js](../test/common-properties.test.js)

| ID | Exact test title |
|---|---|
| C01 | `property: stop output equals the earliest whole-string match for every chunk partition` |
| C02 | `property: unresolved stop lookahead holds fewer than the longest stop UTF-16 units` |
| C03 | `property: stop normalization preserves valid input order, is bounded and idempotent` |
| C04 | `property: JSON and SSE completion text agree with the stop oracle, including EOF` |
| C05 | `property: decorated prefill echoes strip once at word boundaries under arbitrary chunking` |
| C06 | `property: a prefill that is only the beginning of a longer word is preserved` |
| C07 | `property: Unicode word boundaries preserve astral letters even when a surrogate pair is split` |
| C08 | `property: a genuine continuation survives a shared prefill prefix and arbitrary splits` |
| C09 | `property: a stop inside an incomplete prefill still sets the stop flag at EOF` |
| C10 | `property: complete reasoning blocks do not duplicate preceding deltas and hidden reasoning stays hidden` |
| C11 | `property: completion terminal states absorb all subsequent writes and repeated completion` |
| C12 | `property: HTTP reason phrases are bounded printable ASCII while JSON keeps the full error` |
| C13 | `property: abort subscriptions fire at most once and unsubscribe also cancels queued pre-aborts` |
| C14 | `property: post-history instructions precede the actual final user turn` |
| C15 | `property: Continue keeps the real assistant turn and trailing system jobs stay instructions` |
| C16 | `property: JavaScript CLI paths with shell metacharacters remain a single literal argv item` |

### [provider-properties.test.js](../test/provider-properties.test.js)

| ID | Exact test title |
|---|---|
| P01 | `property: recognized vendor keys never cross the shared bearer field, regardless of case or padding` |
| P02 | `property: bearer placeholders stay absent under case changes and genuine tokens are trimmed` |
| P03 | `property: Claude subprocess pins win over mixed-case inherited credentials and isolation overrides` |
| P04 | `property: Claude API credentials hide the OAuth store and never inherit a second billing credential` |
| P05 | `property: Gemini subscription environments remove all billing routes and secrets but keep host plumbing` |
| P06 | `property: Gemini API key precedence removes every case variant of GOOGLE_API_KEY` |
| P07 | `property: configured Gemini key billing blocks subscription routing regardless of key visibility` |
| P08 | `property: Gemini API credentials stay paired with their source and explicit overrides take precedence` |
| P09 | `property: Claude relay tokens retain their relay URL and genuine vendor keys avoid unrelated settings relays` |
| P10 | `property: Claude Auto always starts on subscription and subscription mode never arms API overflow` |
| P11 | `property: explicit foreign key fields do not shadow provider-specific API credentials` |
| P12 | `property: explicit non-subscription Claude credentials are rejected before use` |
| P13 | `property: subscription endpoint routing accepts only HTTPS OpenAI hosts without userinfo` |
| P14 | `property: model aliases preserve requested Claude identity and concrete substitutions fail closed` |
| P15 | `property: effort clamping selects supported levels without increasing a valid request` |
| P16 | `property: Codex verbosity emits only supported enum values` |
| P17 | `property: direct Gemini API relay IDs are preserved while CLI-invalid argv IDs are rejected` |
| P18 | `property: Gemini effort overrides select an available live variant or report an unavailable level` |
| P19 | `property: status classifiers ignore numeric IDs and recognize explicit HTTP status context` |
| P20 | `property: known refusal and 1M-credit classifications survive casing and surrounding diagnostics` |
| P21 | `property: Codex refusals are terminal regardless of the diagnostic text or error-code representation` |
| P22 | `property: AGY structured errors round-trip and the latest logged failure determines retry diagnostics` |
| P23 | `property: escaped embedded markdown cannot create a new single-hash AGY agent section` |
| P24 | `property: AGY fallback detection takes precedence over an agent-loaded line` |
| P25 | `property: Codex isolation emits literal safe MCP names, disables every named server and cannot inject config` |
| P26 | `property: non-loopback listener authorization requires exact nonempty token equality` |
| P27 | `property: loopback listener rejects unapproved foreign and misleading hostname suffixes` |
| P28 | `property: loopback IPv4 recognition accepts exactly valid 127/8 octets` |
| P29 | `property: Claude replay chains preserve nonempty turns, real assistant history and unique parent links` |
| P30 | `property: resume stores isolate session IDs and SDK maintenance calls do not mutate replay history` |

### [runner-properties.test.js](../test/runner-properties.test.js)

| ID | Exact test title |
|---|---|
| R01 | `property: Claude runner emits text deltas once and excludes non-text block payloads` |
| R02 | `property: every Claude refusal form ends one query without later text, retry or model fallback` |
| R03 | `property: Claude max-token termination prevents continuation and reports length` |
| R04 | `property: known bad Claude initialization credentials keep all prompt shapes behind the gate` |
| R05 | `property: Claude concrete served-model substitutions fail before the first visible delta` |
| R06 | `property: Claude thinking families, fast-mode opt-in and no-tool options survive request combinations` |
| R07 | `property: Codex Auto effort explicitly uses each model default despite inherited coding effort` |
| R08 | `property: Codex restarting servers and pre-aborted requests never start a thread` |
| R09 | `property: Codex streamed items are not duplicated by completion snapshots` |
| R10 | `property: Codex abort at any visible chunk stops later output and interrupts at most once` |
| R11 | `property: Codex terminal refusal, tool and reroute signals suppress all later output while awaiting completion` |
| R12 | `property: Codex retryable nonterminal diagnostics still allow the successful reply` |

### [filesystem-properties.test.js](../test/filesystem-properties.test.js)

| ID | Exact test title |
|---|---|
| F01 | `property: Codex TOML scan recognizes equivalent table, dotted and inline provider/MCP declarations` |
| F02 | `property: Codex explicit home precedence is stable and the stock home precedes wrapper guesses` |
| F03 | `property: stale-resume cleanup deletes only old single-project directories matching its ownership marker` |
| F04 | `property: SDK update warnings track numeric installed/required versions, not lexical ordering` |

### [ui-history-properties.test.js](../test/ui-history-properties.test.js)

| ID | Exact test title |
|---|---|
| UH01 | `property: Connect preserves arbitrary saved credentials and reconnects once after updating the endpoint` |
| UH02 | `property: provider readiness respects the selected billing backend and preserves unknown status` |
| UH03 | `property: deep status never starts Codex outside its selected scope` |
| UH04 | `property: only a newer disposable panel takes over an existing instance` |

### [fold-properties.test.js](../test/fold-properties.test.js)

| ID | Exact test title |
|---|---|
| FLD01 | `property: folded output is byte-for-byte equivalent to the historical implementation` |
| FLD02 | `property: every positive budget returns bounded output or rejects an impossible capacity` |
| FLD03 | `property: actual native agent names are included in the exact combined byte budget` |
| FLD04 | `property: malformed budget overrides are rejected before folding` |
| FLD05 | `property: Unicode, headings and multipart content obey stdin and combined byte budgets` |
| FLD06 | `property: fitting prompts preserve the shared formatter exactly` |
| FLD07 | `property: batched adjacent user and system merges preserve historical text and image semantics` |
| FLD08 | `property: history trimming removes only a prefix and keeps the current turn at the end` |

### [ui-properties.test.js](../test/ui-properties.test.js)

| ID | Exact test title |
|---|---|
| UI-01 | `property UI-01: imported JSON settings normalize idempotently without changing routing on reload` |
| UI-02 | `property UI-02: normalization and request serialization agree on every provider field` |
| UI-03 | `property UI-03: arbitrary non-string backend/provider values cannot opt into billing or crash` |
| UI-04 | `property UI-04: positive token budgets never turn into zero after integer normalization` |
| UI-05 | `property UI-05: structural Include Body merge preserves all unrelated object/list values` |
| UI-06 | `property UI-06: chat/group/reset identities remain separate and input metadata remains unchanged` |
| UI-07 | `property UI-07: unrelated connections and non-narrative request types cannot inherit narrative sessions` |
| UI-08 | `property UI-08: dotted numeric version ordering is antisymmetric and ignores trailing zeroes` |
| UI-09 | `property UI-09: fallback is bounded, never bypasses auth denial, and never forwards same-origin credentials` |
| UI-10 | `property UI-10: malformed diagnostic metadata never coerces objects into dates` |
| UI-11 | `property UI-11: unified settings override legacy fields without discarding unrelated legacy options` |

### [session-properties.test.js](../test/session-properties.test.js)

| ID | Exact test title |
|---|---|
| SES-01 | `property: SES-01 exact append preserves every new instruction and rejects any historical edit` |
| SES-02 | `property: SES-02 swipes, regenerate, prefill, hiding and reordered history cannot resume` |
| SES-03 | `property: SES-03 stable key ordering and diagnostics never expose submitted text` |
| SES-04 | `property: SES-04 changing dynamic context requires rebuild even with the same accepted reply` |
| SES-05 | `property: SES-05 session keys isolate identity, workload and reset epoch without path traversal` |
| SES-06 | `property: SES-06 leased history cannot be mutated after preparation or through caller aliases` |
| SES-10 | `property: SES-10 expiry and routing reason use one decision-time clock sample` |
| SES-07 | `property: SES-07 generated lifecycle traces match an independent checkpoint model` |
| SES-08 | `property: SES-08 aborted waiters never release an active predecessor or reorder surviving requests` |
| SES-09 | `property: SES-09 registry admission and replacement stay within configured capacity` |

### [usage-properties.test.js](../test/usage-properties.test.js)

| ID | Exact test title |
|---|---|
| USE-01 | `property: USE-01 cumulative deltas conserve every counter and telescope across arbitrary turns` |
| USE-02 | `property: USE-02 OpenAI accounting counts cache once and reasoning within completion tokens` |
| USE-03 | `property: USE-03 regressed, missing and unsafe measurements remain unknown instead of fabricated zero` |
| USE-04 | `property: USE-04 replayed and repeated DONE events never count the same step twice` |
| USE-05 | `property: USE-05 a caller cannot mutate the cumulative baseline after tracker creation` |
| USE-06 | `property: USE-06 an unknown null step boundary is equivalent to a fresh tracker` |
| USE-07 | `property: USE-07 incomplete or failed terminal results never expose completed-turn usage` |
| USE-08 | `property: USE-08 disagreement favors valid cumulative delta; reset counters can fall back to complete steps` |
