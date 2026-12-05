# Verification log

## Baseline and environment

Remote baseline: `fffa8329c457a12fab8b3dd87396156b9a497b08`, tree `57ebb57cfe3a078f11ef487e33cceaf7072a2414`. Previously reported v3.3.0 results (409 tests, 14 scoped Z3 obligations) are historical, not rerun. Current Node: 22.16.0. Local repository connector returned 429; container cannot clone GitHub. No live provider calls, credentials, quota, or remote writes during the original offline preparation.

## Executed

The focused QA mirror used the baseline session manager and shared context, fold, context sync, session policy, runtime, abort and common messages source verified by Git blob hash. Patched manager and shared-context were verified against the guarded transformation. AGY process boundary was simulated using the corresponding baseline pure constants/templates; this is not an execution of the real AGY CLI or full repository.

```
node --test test/gemini-incremental-context.test.js test/gemini-incremental-session.test.js
```

26 tests passed, zero failures or skips, including 500 generated segmentation round trips and 200 generated mutation reconstruction cases. See `docs/benchmarks/incremental-focused-node22.txt` for actual test output. Tests cover ordered duplicates, meaningful whitespace, Unicode, scoped hashes, current action protection, mutation/removal, approved refresh, auxiliary distance, checkpoint binding/corruption, policy changes, cancellation, queue, session limits and reset.

```
node scripts/bench-incremental.mjs
```

Three synthetic scenarios, each 120 requests (30 narrative and 90 auxiliary) per policy. Measured against Shared Snapshot, history-only Incremental reduced all-call wire bytes 17.85%, 39.51%, 36.61%; narrative wire bytes 27.21%, 45.56%, 40.56%. With approved synthetic noncritical lore spans: all-call reductions 25.10%, 48.70%, 34.11%; narrative reductions 38.26%, 56.15%, 37.79%. Includes seed, refresh, rebuild and fallback overhead. See `docs/benchmarks/incremental-node22.json`. The approved policy is not always cheaper; refresh costs can dominate. Local byte results are not provider token, latency, billing or quota measurements.

## Integration preflight

Inspected exact baseline source blobs and required edit anchors via GitHub. The guarded installer validates all modified baseline blobs before writing a separate worktree. Existing version test assertion is updated only for the new version. New files checked for syntax. The installer itself has not run against a complete real checkout here. Three added frontend/settings contract tests are supplied and will run when applying on a host.

## Remote publication

With explicit user approval, published the prepared preview in implementation commit `531321f162e799bb373caf41898779cf71928bd1` (tree `ce8a5e013ad8dc173fcbf017ea1eec0e60429862`) on `feature/gemini-shared-incremental`. Checked the pinned baseline blob IDs and unique edit anchors; verified all 14 new file blobs against the original package and compared the complete Git tree (nine modified baseline files, no deletions). This is a publication/integrity check, not a new execution of the test suite. No live AGY quota consumed.

## Remaining gates

- Check out the published preview in an isolated worktree; run full modified-source syntax checks and all focused/config tests on the complete repository.
- Existing `npm test` regression suite on supported Node 18 and 24, plus full mocked CLI integration. Do not silently skip or weaken old tests.
- Extend scoped proof coverage, run proof harness if Z3 available; no new formal proof count is claimed. Local reconstruction tests do not prove model interpretation or native retention.
- Live acceptance across normal, long mixed, failure/reset/rollback and semantic scenarios. The 3,000-5,000 fresh-token target has not been demonstrated. Do not infer it from wire-byte reduction or cache ratios.
