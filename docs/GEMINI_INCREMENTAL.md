# Shared Incremental (experimental v3.4.0 preview)

## Status and scope

This preview is based on the known 3.3.0 commit `fffa8329c457a12fab8b3dd87396156b9a497b08` and is intended for `feature/gemini-shared-incremental` only. Existing Shared Snapshot is the default. Stateless, Adaptive and Persistent are not intended to change. No changes to Story Suite or other SillyTavern extensions are required. See `.codex/CHECKPOINT.md` and `.codex/VERIFICATION.md` for the exact verified and pending work.

## Before enabling

Fetch the published `feature/gemini-shared-incremental` branch into a separate worktree, run all tests (`npm install`, `ST_ROOT=<SillyTavern-root> npm test`), and check the Node versions and existing CLI regression suite. Do not deploy the preview before these checks. Preserve existing local changes and commits. For live testing, update both plugin and frontend to the reviewed new branch using the user's existing installation procedure. Restart SillyTavern and refresh the browser. Keep the 3.3.0 installation available for rollback. Do not change or reset the original checkout to recover a failed preview.

## Settings

In the Gemini Shared session controls, choose `Incremental (experimental references)` under Shared context policy. Keep your existing auxiliary profile macro:

```yaml
subscriptions:
  provider: gemini
  gemini: {{subscriptions_gemini_shared}}
```

The opted-in auxiliary and normal narrative paths must use matching context policy for the shared scope. The frontend passes policy and limits automatically. Direct clients must supply the same policy and settings, or a policy change can rebuild the shared session. Existing active-chat macro limitations still apply; finish or cancel delayed work before switching chats.

Initial settings:

| Setting | Default |
|---|---:|
| Shared policy | Snapshot (opt in to Incremental) |
| Approved-block refresh distance | 16,000 estimated appended tokens |
| Approved-block refresh narrative age | 3 narrative turns |
| Estimated session context budget | 64,000 tokens |
| Shared completed-call limit | 32 |
| Shared idle expiry | 30 minutes |
| Approved block hashes | none |

The backend accepts `context_policy: incremental`, `instruction_refresh_tokens`, `instruction_refresh_narrative_turns`, `session_context_budget_tokens`, `reusable_block_hashes`, `protected_current_text` and `instruction_refresh_nonce` through the existing `subscriptions.gemini` settings. These are ignored by exact modes. Use the panel for routine configuration. Existing hard byte and stdin guards remain active. The local budget is a heuristic, not a context-window claim.

## How it works

Receive the complete current prompt. Segment exact plain-text messages using stable line boundaries and bounded chunks; fingerprint role, scope, name and exact content. Track committed reusable definitions with short immutable IDs. Send an ordered active manifest of current messages, literal content and references, with new or refreshed definitions. Duplicate occurrences and message order survive local reconstruction. Unsupported structures (including non-string message content or extra message fields) and ambiguous input fall back to existing full snapshots. No additional model call or embedding search is used.

By default only sufficiently large older plain-text user/assistant history is eligible for references. The recent exchange, latest action, unclassified system and task instructions remain literal. Automatic approval based on repetition would be unsafe: stable text can still be a critical rule. To reuse noncritical lore or other genuinely persistent information, approve exact spans after inspecting a local messages export:

```
node scripts/incremental-candidates.mjs messages.json
node scripts/incremental-candidates.mjs messages.json --current-text-file action.txt --preview
```

The input must be an array of the original messages or an object containing `messages`. `--preview` shows limited private text locally; do not share this output unless intended. Use the exact current user's action (without an unintended trailing newline) as the anchor. Approve only candidates marked eligible and independently verified as noncritical, non-state information. Paste the corresponding hashes into the approved blocks field, one per line. Never approve critical behavioral instructions, output contracts, current NPC/world state, or player input. Approvals apply to exact hash matches, not future edits. The anchor is only for protecting the current user action and is not persisted or logged. If action matching is ambiguous, current-user spans remain literal. Current instruction suffix stays literal. No new request-capture feature is included; use a local export or existing debugging facility without logging raw private messages to a shared service.

All appended wire input, including auxiliary snapshots and model-facing protocol, plus delivered output contribute to local age (`ceil(UTF8 bytes / 3)` per input/output). This is not a tokenizer, guaranteed upper bound, native retained-token count, nor the provider's uncached input. Approved instruction/knowledge spans refresh when distance or narrative age reaches the configured threshold; older narrative history remains reusable until reconstruction. Newly active, changed or reactivated eligible text gets a definition. Manual refresh resubmits applicable reusable blocks next narrative. Rebuild before projected estimated budget, existing byte/call limit, idle expiry, policy/runtime change, reset or invalidation. A legitimate request over the soft estimate can initialize once if it passes hard limits. Auxiliary calls remain complete snapshots and cannot overwrite the narrative registry; reconstruction clears it.

Registry changes are staged under the existing shared lock. Only successful delivered responses commit the checkpoint. IDs are not recycled within a native generation; inactive definitions are not referenced. Registry and checkpoint sizes are bounded; raw prompt contents are not stored in the new registry. Exact local decoding is testable. Model interpretation of references is probabilistic. Prior AGY history is not erased; native compaction can remove definitions. An explicit missing-reference response (`SUBSCRIPTIONS_CONTEXT_UNAVAILABLE`) invalidates the session; a streamed response may already have been delivered. No silent retry is attempted. Use Snapshot/reset on incorrect output or suspected loss. An incorrect answer need not contain the sentinel.

## Observe

Use the existing session diagnostics. For example:

```
sudo journalctl -f -o cat | grep --line-buffered 'native session'
```

In Incremental mode, look for `contextPolicy: incremental`, `workload`, `action`, `reason`, `conversationId`, `incremental.encoding`, `incremental.originalBytes`, `incremental.submittedBytes`, `incremental.avoidedBytes`, `incremental.reusedBlocks`, `incremental.refreshedBlocks`, `incremental.fallbackReason`, `incremental.projectedTokens`, and `incremental.budgetTokens`. Cold definition seeds and refreshes may cost extra; fallback is expected for some requests. Provider cache telemetry stays separate. For inclusive per-request prompt usage, fresh input = prompt_tokens - cached_tokens. Do not subtract cache twice from native CLI input counters or interpret cumulative usage as current input size. No raw prompt text is added to diagnostic records.

## Verification and live acceptance

Run `node scripts/bench-incremental.mjs` for the synthetic benchmark. The offline results under `docs/benchmarks/` measure local wire bytes and transaction time only. They do not establish AGY latency or cost. The full repository regression/proof gates are pending in the preparation environment.

With authorization, use copies of the same representative chat/state for Snapshot and Incremental. Start fresh mappings and keep model, preset, extensions, limits and actions comparable. Record fresh and cached usage, locally submitted bytes, response time, rebuild/fallback/refresh reasons, required response syntax and resulting authoritative state. Test at least 100 mixed requests including rebuilds. Include changing inventory and NPC values, removed lore, modified history, new user action, repeated text, mandatory Changes blocks and auxiliary JSON following narrative. Test cancellation, failures, swipe, rollback, model change, chat switch and idle expiry. Verify the newest state remains authoritative and no old event or auxiliary instruction contaminates narrative. Confirm old references are never carried across a new session. Compare aggregate fresh input over the entire workload, not the best cache-hit percentage. Do not optimize at the expense of correctness. The 3k-5k fresh-token goal is unverified and not a hard requirement.

## Rollback

Switch Shared context policy to Snapshot and reset the current chat session if needed. This returns to full-snapshot submission on a new native conversation and leaves previous AGY history alone. If the preview itself causes problems, restore both plugin and frontend to your unchanged `feature/gemini-native-sessions` 3.3.0 installation using your normal Git update procedure. Restart SillyTavern and hard-refresh the browser. Do not destroy the separate worktree or its checkpoint records; retain it for investigation. The preview is published on its own experimental branch; no merge to the baseline or main is included.
