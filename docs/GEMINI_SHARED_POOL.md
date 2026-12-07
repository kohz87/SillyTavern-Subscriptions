# Shared Snapshot runtime pool (3.4.1+)

This isolated release is based on the working 3.3.0 commit `fffa8329c457a12fab8b3dd87396156b9a497b08`. It does not contain the 3.4.0 Incremental experiment. All Shared requests send the complete framed current snapshot and use the existing per-request input checks, agent handling, usage accounting, 30-minute default idle retention, 32-call default limit, and 720,000-byte accumulated submitted-content guard. There is no additional token-budget reset.

## Enable and verify

Update backend and the actual installed per-user frontend to the same 3.4.1 commit, install dependencies, and run `ST_ROOT=/path/to/SillyTavern npm test` before enabling. In Extensions > Subscriptions > Gemini select Shared under Native chat sessions and enable "Pool Shared sessions by resolved model/runtime". Reset the chat's native sessions once and enable diagnostics. Existing settings retain legacy Shared by default; the pool checkbox is explicitly opt-in. No session migration is attempted. Keep the existing auxiliary preset snippet:

```yaml
subscriptions:
  provider: gemini
  gemini: {{subscriptions_gemini_shared}}
```

The backend derives the lane from its existing **resolved** runtime fingerprint (model ID, explicit effort flag, CLI/version, backend/billing configuration, agent template, environment and usage accounting). It never trusts a caller-selected fingerprint. Aliases resolving to the same runtime share a lane; different runtimes do not overwrite each other. It is intentionally conservative: equivalent provider-side thinking settings represented by different CLI arguments may still occupy separate lanes. Same-runtime auxiliary workloads share the lane regardless of extension name. No new agent process orchestration or provider calls are introduced.

Each lane has an independent agent name, conversation ID, usage counters, expiry, call count, and byte budget. Queues remain serialized across all lanes of one chat/epoch, including legacy Shared, preserving the existing no-parallel-workflow design. Different chats keep their existing independent queues. A failure, expiry, budget rebuild, or abort affects only the selected lane. The existing global 200-record capacity limit still applies, so idle lanes may be evicted under capacity pressure. Model changes do not themselves evict siblings. Checkpoints are private atomic mapping files containing hashes/metadata, not prompt or response text.

## Reset and inspection

Reset session in the panel and the existing history-edit epoch rotation invalidate access to all old lanes through the new epoch. The scoped HTTP inspector accepts the normal Shared identity plus `session_pool: true`, and returns a metadata-only pool with `lanes`. Explicit reset of this pool (including `session_reset: true` on a pooled request) clears all valid lanes and the legacy Shared mapping for the current chat/epoch. It is serialized with generation. Malformed records are not eligible for reuse. Old epochs remain eligible for existing lazy expiry/LRU cleanup, and AGY's own history is not deleted. Finish or cancel queued auxiliary work before switching chats or epochs; the existing macro resolves the active chat when assembled. Reset after changing the signed-in AGY account in the same home.

The diagnostics log includes `model`, `effort`, `workload`, `sessionPool`, `action`, `reason`, `conversationId`, `retained`, `discardReason` and usage. On an A/B/A/C/B/A test using compatible settings and small enough inputs, expect three distinct IDs and resume of each previously retained lane. Refresh session diagnostics to see all current lanes.

```bash
sudo journalctl -u sillytavern --since "30 minutes ago" -o cat \
  | sed -n 's/^.* native session //p' \
  | jq -c '{model,effort,workload,sessionPool,action,reason,conversationId,retained,discardReason,cached:.usage.prompt_tokens_details.cached_tokens}'
```

Local routing does not guarantee provider cache hits, cross-model cache transfer, quota savings, or policy approval. Actual independent cache retention needs a controlled live A/B/A test. This release prioritizes Snapshot stability rather than prompt compression. No changes to Story Suite or to the existing 3.3.0/3.4.0 branches are necessary.

## Tests

`test/gemini-shared-pool.test.js` covers default-limit alternation, runtime/chat/epoch isolation, legacy mode, failure/expiry/call/byte bounds, group reset, serialization, capacity, corrupt metadata, malformed inputs and a deterministic 120-call trace. `test/ui-shared-pool.test.js` covers the actual frontend/macro and request settings contract. Existing fake-CLI and HTTP integration suites gain pool scenarios. Existing tests remain intact except the version assertion and the fake CLI helper accepting an optional model. See the verification checkpoint for tests actually executed.

## 3.4.2: Connection Manager compatibility

The v3.4.1 user-host test established that Carbon resumed but Hydrogen background calls were stateless. The shared `SS_v2_low` preset was saved as `makersuite` even though the AntiGravity Connection Manager profile used Custom. ST 1.18.0 constructs preset generation parameters before applying the profile source override; non-Custom generation omits Custom Include Body, and the profile path bypasses the normal chat settings-ready event.

The user confirmed a browser-only `ChatCompletionService.processRequest` override (Option B) fixed this: Hydrogen first logged `new_session`, then `shared_session`. v3.4.2 installs a narrow equivalent bridge on the live context service, using the existing validated macro builder and reading the current saved chat/epoch on every call. It only expands an explicit macro for the configured Subscriptions Custom Gemini/unified endpoint. The named preset is used only when the request has not explicitly supplied Include Body. AI Studio, Vertex, unrelated endpoints, absent/untagged presets, and already-expanded bodies remain untouched. Disabled/blocked session settings expand stateless, not into another chat's scope. The wrapper is reversible and never retries provider requests.

Keep the existing preset and profile, update both checkouts to v3.4.2, restart ST and hard-refresh to remove the temporary console patch. Do not reset existing lanes just for this frontend-only fix. Verify the configured Subscriptions endpoint matches the profile URL (base, /v1 or /gemini/v1). With diagnostics enabled, the browser reports auxiliary Shared macro expansion; the server should show Hydrogen `sessionPool:true` and resume its original native ID. Check Carbon's existing ID and the pool dashboard, then test an ordinary non-Subscriptions profile unchanged. No changes to Story Suite, preset source, backend routing or pool persistence are needed. See `test/ui-shared-profile-bridge.test.js` for the regression contract. Actual provider cache hits still need measurement.
