# Session Intelligence (3.4.3 preview)

## Foundation

This branch is based on the live-validated 3.4.2 Shared Profile Bridge commit `df72f4302128af5ed1514955c968b6ec039e5e51`. It keeps the runtime fingerprint, pool key, native agent, Snapshot framing, usage accounting, queue ordering, 30-minute default idle retention, 32-call default and 720,000 submitted-byte guard unchanged. No prompt compression, concurrent lane execution, model calls for monitoring, new billing routes or workload splitting are introduced. No migration or reset is required solely to install the release.

## Dashboard

Enable Shared mode, the runtime pool checkbox, and **Enable session diagnostics and bounded pool history (metadata only)**. Refresh Current chat session. The panel shows:

- Ready, invalid or expired lanes with resolved model, effective effort where known, last request fresh/cache tokens and reasoning/non-reasoning completion.
- Completed calls and submitted-byte budget for each native conversation; the original checkpoint details remain expandable.
- Weighted cache share over measured retained requests, measured sample counts, mean fresh input per measured call, new/resume routes, discarded/failed calls and resets. Missing usage is not zero. These are reported per-turn counters, not the CLI's cumulative totals or a provider quota meter. Reasoning/non-reasoning splits are derived only from known completion and reasoning counters.
- Recent token-usage trends per lane across native conversation rebuilds, and a bounded timeline of admitted request outcomes and reasons.
- Exact serialized message bytes by role, plus same-position identical-message bytes compared with the previous available checkpoint for that lane. This reuses the checkpoint's hashes and records only numbers. It is **not** an estimate of tokenizer savings, KV-cache reuse, transmitted wire bytes or removable instructions; it never modifies the request.
- Estimated completed calls left: minimum of the exact remaining call allowance and remaining submitted-byte allowance divided by mean request plus response bytes of the most recent three retained calls in this generation. Rounded down, unavailable without samples. Future call sizes, idle expiry, provider errors and reset can change it. The actual admission guard remains the existing 3.4.2 rule.
- Export metadata as a JSON file on explicit click. No story text, raw chat identity or runtime fingerprint is added to the journal.

The existing inspected panel refreshes after nonstreaming Connection Manager calls whose explicit macro is expanded by the 3.4.2 bridge, with a 250 ms debounce. Normal narrative completion continues to refresh the panel. Scope changes and disposal guard against stale asynchronous updates. Streaming auxiliary functions and direct calls that bypass the bridge require manual refresh; no polling or extra model requests are introduced.

## Storage and lifecycle

Recording is opt-in through the existing Gemini diagnostics setting and limited to pooled Shared requests. The journal lives in `.runtime/gemini-sessions/telemetry/`, separate from the native checkpoint files. Each group uses its existing hashed chat/epoch key. Records are limited to 128 events per scope, 64 scope files, 256 KiB per finalized file, with a seven-day logical history window. Old data is filtered on inspection, aged events dropped on the next append for that scope, and older scope files lazily evicted under capacity pressure. This is not a scheduled secure-deletion policy; stale files can remain on disk until cleanup. Files are atomically replaced with private permissions under the supported single-process deployment. Corrupt/unavailable storage is reported as unavailable; it cannot invalidate a valid native checkpoint or mask the original provider error. Back up or remove the telemetry directory while the server is stopped if its local history is no longer wanted.

History survives ordinary reconstruction of a lane, process restart, and selected-lane reset within the same chat/epoch. Full panel Reset and history edits rotate the existing epoch; old-epoch history is not shown in the new scope. Scope files use lazy capacity cleanup. The timeline records admitted retained/discarded/failed turns and explicit recorded resets, not every preflight rejection, idle expiration, queue cancellation, external API call, or capacity eviction. Failed/discarded usage remains unavailable, so aggregate usage excludes those calls and does not represent all account consumption. No historical events are backfilled from AGY.

The server prints explicit `[session stateless: no_session_scope]` or `[session stateless: stateless_config]` suffixes for stateless AGY requests. This makes accidental bypass easier to see, but a caller without a reliable scope cannot be attributed to a chat's telemetry. Stateless can be intentional.

## Reset one lane

Choose **Reset this lane** on its card and confirm. The request supplies the existing chat/epoch, opaque lane ID and expected agent name; the server validates scope membership and serializes with the group's existing queue. If a different native generation has replaced the lane in the meantime, reset returns 409. Other model/runtime lanes and AGY's native history are not removed. The UI uses the same-origin route, does not retry a mutation via another origin, and reports an unconfirmed reset after a timeout. A queued operation may still finish; refresh before retrying.

## Update and verify

Update backend and the actual installed frontend checkout to the same v3.4.3 branch, preserving existing settings and runtime directories. Check for uncommitted work first. The existing auxiliary Include Body remains:

```yaml
subscriptions:
  provider: gemini
  gemini: {{subscriptions_gemini_shared}}
```

Focused tests from the backend checkout:

```bash
node --test test/gemini-session-telemetry.test.js test/gemini-session-intelligence.test.js test/ui-session-intelligence.test.js test/ui-shared-pool.test.js test/ui-shared-profile-bridge.test.js test/gemini-session-http.test.js
ST_ROOT="$HOME/SillyTavern" npm test -- --test-concurrency=1
```

The previous combined rate-limit/watchdog fixture has been separated into explicit 429 and 503 tests. The fake 503 subprocess gets more startup allowance; production timeout behavior and expected statuses are unchanged. A successful host run is required to confirm the old timing failure is resolved.

After restart and hard refresh, leave existing lanes alone. Run ordinary narrative and auxiliary tasks, verify the existing conversation IDs while within normal bounds, observe independent token histories, then test a chosen lane reset when convenient. Check that the sibling resumes, the reset lane starts fresh, and history retains both generations. The cache forecast and redundancy numbers are observational, not a reason to bypass guardrails. See the verification checkpoint for actual test coverage and pending gates.
