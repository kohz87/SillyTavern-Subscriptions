# v3.6: component synchronization contract (development only)

## Transport boundary (phase 10A)

Official Antigravity documentation, checked 2026-12-08:
- https://antigravity.google/docs/acp/ — load, resume, list, close, prompt, cancel.
- https://antigravity.google/docs/cli/conversations/ — resume, fork, rewind,
  compact. Interactive transcript rewind removes a suffix; it is not
  arbitrary component replacement. Ordinary rewind also reverts files.
- No documented general in-place component mutation endpoint was established.

Do not invent ACP methods, edit AGY conversation storage, automate interactive
rewind for replacements, or send hash-only references expecting the model to
resolve them. Keep the existing 180000-byte per-request guard, 720000-byte
local submitted budget, checkpoint invalidation and exact-append checks.
The compiler below does NOT change native transport or billing.

## Source and placement contract (10B/10C)

The existing context-manifest v1 can reconcile whole messages. ST can merge
several source-owned prompts into a single system message. Component frame v1
extends that primitive using exact spans in canonical messages, a manifest of
segment values, a message-boundary layout, and a canonical reconstruction
digest. A local source may supply an ID, kind, UTF-16 offsets and exact text.
No splitting opaque metadata, multimodal values or surrogate pairs.
Unknown content is an anonymous value, never discarded or reordered.
Hash/revision tracking is inherited from context-manifest; sequence is
monotonic per caller-supplied chat/epoch/model/assembly scope. IDs reinserted
after removal start a new lifetime. Digests are integrity checks, not
authentication. Only trusted local producers should supply spans.

The Story Suite adapter uses five actual prompt slot keys verified in
kohz87/story_suite commit 824d555f: story_suite_static, story_suite_tail_1,
story_suite_tail_4_people, story_suite_tail_5_people_capture,
story_suite_static_people. It accepts the existing ST extensionPrompts
snapshot as an argument, not a new integration event, import or network
request. The MemoryBooks adapter accepts an explicitly bound book identity
and inventory, uses persistent UID and excludes disabled entries. It does
not discover books, activate lore, or write to storage. Combine both
candidate lists before matching, so cross-source overlaps contest each
other. Match exact unique instruction-text occurrences only (>=32 UTF-8
bytes). Repeated, overlapping, transformed and unsupported candidates
stay opaque. This is evidence of correspondence, not definitive runtime
source attribution. The source adapter is not a complete live integration.

## Executable local contract (10C/10D)

```js
const candidates = [
    ...storySuiteComponents(context.extensionPrompts),
    ...memoryBookComponents(explicitBookSnapshot, explicitBookIdentity),
];
const spans = bindUniqueInstructionComponents(messages, candidates);
const current = compileComponentFrame(messages, {
    scope, spans: spans ?? [], previous: previous?.frame ?? null,
});
if (previous) {
    const delta = createComponentDelta(previous, current);
    const applied = applyComponentDelta(previous, delta);
    // applied.messages must equal the entire current canonical request
    // including original ordering, text, message roles and metadata.
}
```

The changed-value patch handles local additions, replacements, removals and
moves, including MemoryBooks consolidation and history hiding. An exact base
frame, matching scope/sequence, target manifest, revision consistency and
full reconstructed canonical hash are required. Never silently apply a
partial patch. Unsupported or oversized local inputs fail closed.
No persistence, model calls, prompt changes, or provider transport.
Frames, values and patches contain sensitive data; do not log or send them
to native AGY. Only describeComponentDelta returns aggregate measurements.

## Status

This branch is a development compiler and adapters, not a released 3.6 UI
or a deployed sync service. No runtime hook or live ownership claim, no
change to production 3.5.2. Native transport integration (10E) remains
blocked on a supported mutation/replacement contract; live validation
(10F) has not been done. The existing snapshot and verified append modes
are unchanged. Do not raise limits based on a successful local patch.

```bash
node --test test/component-frame.test.js test/reconciliation.test.js test/exact-narrative.test.js
```


## Phase 10E: restart recovery within the existing transport

The existing session-manager is already a persistent hash-only checkpoint store.
It commits a ready mapping only after successful completion and writes inflight
before invoking AGY. A new manager reads the same files. Do not introduce a
second database of native history.

The production driver now supplies a read-only local immutable-agent verifier
to session planning. If a compatible checkpoint refers to a missing or changed
agent file, Shared and Adaptive rebuild from the complete current request
before starting AGY, with reason `session_agent_missing_or_changed`. Persistent
returns its normal 409 conflict and leaves the mapping untouched. An existing
agent is reverified by the driver before spawning. Neither check proves the
native conversation still exists, detects external native turns, or establishes
remote context integrity. If remote resumption fails, normal invalidation still
applies; there is no automatic replay after a possible upstream invocation.

Verified narrative append now also requires a fresh indexed DONE agent_response
before retaining a successful turn. A terminal response with only replayed
steps or a new user_input step may still be delivered, but cannot authorize an
exact-history append. Cache read share is not a recovery input.

AGY's documented ACP session loading/resumption reopens a conversation without
replaying it (https://antigravity.google/docs/acp/). The headless stream-json
interface sends successive prompts, not a role-preserving history import
(https://antigravity.google/docs/cli/headless/). No supported lossless
arbitrary-context bootstrap beyond the established Shared guard is demonstrated.
Do not automatically break large prompts into ordinary model turns, change
billing backends, or modify provider storage. The same 180000 and 720000
guards remain unchanged. This recovery change does not activate the component
compiler in production or implement native mutation.

Run:
```bash
node --test test/gemini-session.test.js test/gemini-session-integration.test.js \
  test/gemini-shared-session.test.js test/gemini-shared-pool.test.js \
  test/exact-narrative.test.js test/component-frame.test.js
```
