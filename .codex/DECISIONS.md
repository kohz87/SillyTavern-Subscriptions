# Decisions

- 3.3.0 Snapshot is the baseline; no Incremental protocol or 64k token budget.
- Shared Pool is explicitly opt-in; the legacy Shared strategy is unchanged for existing settings. Same macro, no Story Suite changes.
- Group key uses existing Shared chat/epoch identity. Lane key hashes group and the existing server-derived runtime fingerprint. Do not expose the fingerprint, infer model cache transfer, or trust caller-selected lanes.
- Existing snapshot validation, limits and accounting remain per lane. Serialize across the group including legacy Shared; different chats retain independent queues. Existing global capacity/LRU applies.
- Panel reset/history revisions rotate the epoch. Pool request/control reset clears current group mappings, including legacy Shared. Old native history is not deleted.
- Keep model/effort and per-lane telemetry in scoped metadata only. No prompt or response text in the registry.
- No automatic migrations of existing sessions. Do not infer live provider cache savings from session identity.
- New branch feature/gemini-shared-pool; preserve main, feature/gemini-native-sessions and feature/gemini-shared-incremental.


## 3.4.2
Fix request admission before expanding observability. The live profile can have Custom source while its saved preset uses makersuite. Wrap the live context's ChatCompletionService.processRequest only, with explicit opt-in marker and configured endpoint matching; never implicitly use another preset, overwrite an explicit body, or affect other providers. Use the existing validated macro builder and guarded live context. Preserve caller args, promise, and disposal semantics. No backend, reset, billing policy, or provider-session changes.
