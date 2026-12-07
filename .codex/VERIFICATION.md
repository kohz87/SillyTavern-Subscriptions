# Verification, 3.4.1

Baseline commit fffa8329c457a12fab8b3dd87396156b9a497b08, baseline tree 57ebb57cfe3a078f11ef487e33cceaf7072a2414. Original code pulled from the authenticated GitHub connector. Direct clone failed (GitHub DNS unavailable); the local coding connector returned 429. No complete Node checkout, no live model requests.

Executed against the exact staged GitHub tree bdc85e78c7320ce14bb6f1e356c08f5174278ded:

- V8 parsed all ten modified/new JavaScript files after lowering ESM imports/exports to test-harness function scope. The unchanged agy.js module uses an export form not supported by this lowering; its existing agent template/constants were extracted for the fold fixture.
- 13/13 focused checks executed in a V8 test harness with the staged production session manager, context synchronization, Shared framing, fold logic, browser helpers and request settings. The harness used in-memory filesystem/path primitives, deterministic distinct hash/UUID, UTF-8 Buffer, URL, and node:test/assert shims. This is a logic simulation, NOT an actual Node filesystem, cryptographic, Express, or AGY process test.
- POOL-01 through POOL-10 passed: default-limit alternating models, runtime/chat/epoch separation, legacy compatibility, failure/discard/expiry/call/byte bounds, reset, queue ordering, capacity protection, corrupt metadata, bad flag/label rejection, deterministic 120-call trace.
- POOL-UI-01 through POOL-UI-03 passed: opt-in main/macro/backend setting propagation, epoch rotation and non-Shared modes, per-lane display and unknown cache telemetry.

The new normal Node test files and added mocked CLI/HTTP cases must be executed on a complete checkout. Prior 3.3.0 regression results are historical, not rerun. No formal-proof, live provider cache retention, latency or quota savings claims.

Host gate:

```bash
npm install
ST_ROOT="$HOME/SillyTavern" npm test
```

Focused gate: `node --test test/gemini-shared-pool.test.js test/ui-shared-pool.test.js test/gemini-session-integration.test.js test/gemini-session-http.test.js`. Run full suite on supported Node 18/24. After pass, enable pool, reset chat epoch and verify actual provider IDs, counters, failure and reset on A/B/A/C/B/A.


## 3.4.2 compatibility-only patch

Parent: `d00f97e31dd1cd3e4751246a522a75d44897e43a`. User-host evidence: the panel showed one retained Carbon lane, two completed calls, and 27,039 cached tokens on the second call. Seven Hydrogen calls had no native-session suffix and no pool checkpoint. The user's actual `SS_v2_low` preset had source `makersuite`, contained the macro, and its macro expansion returned pooled Shared settings. The browser-only Option B processRequest override produced `[session new: new_session]` followed by `[session resume: shared_session]` for Hydrogen. This validates the request-admission diagnosis and temporary workaround, not yet the deployed permanent bridge or provider cache-hit ratio.

Executed on exact staged tree `1f89970db32f2531f6a7250127896f76309a1baa`: 7/7 BRIDGE cases and 3/3 existing POOL-UI cases passed in a V8 harness with ESM lowered and URL/AbortController/node:test/assert/clone shims. This tests the real staged frontend helpers and backend request settings parser, with a modeled ST preset conversion. Additionally, 3/3 focused Node 22.16.0 smoke cases passed on copied bridge functions with a mock macro/context: actual WHATWG URL validation, preset source ordering, actual promise/AbortSignal and hook disposal. Neither is a complete ST integration run.

Direct checkout still blocked by GitHub DNS resolution; local coding agent returned HTTP 429. No live provider calls were made. Full repository Node tests, real browser deployment, and independent provider cache counters remain host gates. The previously reported `test/gemini.test.js:457` rate-limit/watchdog assertion is outside this frontend-only patch and remains unresolved; do not mark the full suite green.

Suggested focused host gate (from plugin checkout after updating):
```bash
node --test test/ui-shared-profile-bridge.test.js test/ui-shared-pool.test.js
```

The backend and native checkpoint format are unchanged. No session reset is required to install v3.4.2. Do not modify Story Suite or change preset API source merely to join a pool.


## 3.4.3 Session Intelligence preview

Parent: `df72f4302128af5ed1514955c968b6ec039e5e51` (user live-validated 3.4.2). The user reported two ready retained lanes, Carbon with three calls and Hydrogen with six calls; both retained their native IDs and reported last-request cache reads. Live conversation identifiers are intentionally omitted. This validates the baseline, not the new dashboard.

Staged implementation/test tree: `f3e876a8bf75f3cbfb5f6bb9b3f2649867e90f9e`.

Executed:
- All 11 modified/new JS files parsed in a V8 syntax harness after removing ESM import/export syntax for parsing.
- All 13 focused new test cases (4 INTEL-STORE, 5 INTEL-MANAGER, 4 INTEL-UI) passed against exact staged source in an in-memory V8 harness with lowered ESM and filesystem, hash/UUID, Buffer, URL, AbortSignal, node:test/assert shims. This verifies logic, not actual filesystem/HTTP/browser/AGY integration.
- All 4 INTEL-STORE tests also passed in actual Node 22.16.0 on a real filesystem. The copied source and test had Git blob IDs 71bbfb69cd353464608c6871414485355e306abf and f46380e4838fca4f82de8face38e31131aea1421, exactly matching the staged tree. No provider calls.
- Added a real HTTP regression to the existing Express suite (scoped history and lane-reset generation guard); not executed here.

Blockers: direct git access failed DNS; the Windows coding connector returned 429. The complete Node repository, Express integration, old regression suite, actual browser DOM/refresh, watchdog subprocess tests and host acceptance remain outstanding. Do not report them as passed. The reported watchdog failure has not been reproduced; this release splits its two assertions and allows fake-process startup time while preserving expected 429/503 behavior.

Host gate: `node --test test/gemini-session-telemetry.test.js test/gemini-session-intelligence.test.js test/ui-session-intelligence.test.js test/ui-shared-pool.test.js test/ui-shared-profile-bridge.test.js test/gemini-session-http.test.js`, followed by `ST_ROOT="$HOME/SillyTavern" npm test -- --test-concurrency=1`. Verify both actual installed frontend/backend versions and observe cache histories without resetting working lanes just to upgrade.
