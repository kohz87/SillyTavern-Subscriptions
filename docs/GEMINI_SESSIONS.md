# Native Gemini sessions

Version **3.3.0** adds an experimental **Shared** mode alongside Stateless,
Adaptive and Persistent. Native sessions start an isolated Antigravity
conversation and pass its `conversation_id` to subsequent documented
`agy --conversation` calls. Each request can use a new CLI process; a
permanently running process is not required.

The default remains **Stateless**. Native sessions apply to the AGY backend
(`subscription`, or `auto` when it selects AGY). The direct API backend keeps
its normal full-message request behavior.

## Install or update the preview

Update **both the server plugin and the companion panel to 3.3.0**, then
restart SillyTavern and hard-refresh the browser. A panel installed through
the extension dialog is a separate git checkout; updating the server plugin
alone will not update it. The plugin's auto-installed panel copy updates on
restart when no dialog-installed copy exists.

The isolated agent now honors the requested output format, including JSON,
instead of asking for prose only. Its template fingerprint changes once on
this upgrade: an existing Adaptive session rebuilds, and an existing Persistent
session needs Reset. Newly created Shared scopes use the updated agent.

The preview remains on `feature/gemini-native-sessions` in the
[fork](https://github.com/kohz87/SillyTavern-Subscriptions), with review in
[draft PR #1](https://github.com/kohz87/SillyTavern-Subscriptions/pull/1).
For an existing git checkout, first check `git status` for local changes,
then use the following inside the server plugin directory:

```bash
git remote add agy-sessions https://github.com/kohz87/SillyTavern-Subscriptions.git
git fetch agy-sessions feature/gemini-native-sessions
git switch -c feature/gemini-native-sessions --track agy-sessions/feature/gemini-native-sessions
npm install
```

If the remote or local branch already exists, use that existing remote or
branch instead of recreating it. For a checkout already tracking this
branch, fetch its remote and use `git pull --ff-only` after checking for local
changes. Repeat the update in a separately installed panel checkout when
applicable; the panel does not need its own `npm install`. Restart ST afterward.

To roll back, return both checkouts to their previous branch, restart ST and
refresh the browser. Selecting Stateless disables session reuse for newly
assembled panel requests without changing branches.

## Choose a mode

| Mode | What a follow-up sends | Reuse policy |
| --- | --- | --- |
| Stateless | Full assembled prompt in a fresh call | No retained mapping |
| Adaptive | Only the new suffix when history matches | Exact history resumes; a mismatch, runtime change, expired or invalid checkpoint starts a new conversation |
| Persistent | Only the new suffix when history matches | Exact history resumes; an incompatible existing checkpoint returns a 409 asking for reset or Adaptive |
| Shared (experimental) | Full current assembled prompt, with a task frame, on every request | Explicit workloads in the same chat and reset epoch reuse one conversation until a reset, limit, expiry, runtime change or invalid checkpoint requires a new one |

Shared has its own mapping namespace. Switching between Shared and an exact
mode does not attach one mode to the other's native conversation. Different
names for Connection Manager profiles alone do not establish either sharing
or separation; the session settings carried by their requests do.

## Shared: chat and extension jobs in one conversation

### Set up the main chat

1. Open a saved character or group chat and select the usual Gemini model.
2. In **Extensions → Subscriptions → Gemini**, select **Shared** under
   **Native chat sessions**. Keep the AGY subscription backend and existing
   AGY login.
3. Leave Shared idle retention at **30 minutes** and the request limit at
   **32** for the initial test, or choose the bounds described below.
4. Enable session diagnostics. Use **Current chat session → Refresh** to
   inspect its ID, mode, context policy, last workload, routing decision,
   request count and usage.
5. Send a normal message. After a complete successful response, the mapping
   should be ready, with mode `shared` and context policy `request-snapshot`.

The normal narrative request receives the current chat's Shared scope from
the panel. **Do not put the auxiliary macro below in the main chat profile.**
It labels requests as extension work and is intended for the auxiliary
profile's saved preset.

### Join an auxiliary Connection Manager profile

In the auxiliary profile's saved **Chat Completion preset**, put this in
**Include Body**:

```yaml
subscriptions:
  provider: gemini
  gemini: {{subscriptions_gemini_shared}}
```

Select that saved preset in the extension's Connection Manager profile. Use
the same Subscriptions endpoint and Gemini model as the main chat, and keep
the extension's preset inclusion enabled (`includePreset: true`, the service
default). The macro supplies the panel's Gemini backend, effort and Shared
session settings. Different models or other runtime settings can force a
new conversation, so verify both profiles' effective settings.

Subscriptions registers this macro with SillyTavern. When the profile's
request is assembled, the macro resolves the **current account/chat identity
and reset epoch** and labels the workload `extension`. Main narrative and
extension requests then use the same Shared mapping and queue. The macro
does not contain a fixed AGY conversation ID; chat changes and resets require
no copied ID or replacement Include Body text. When Shared is disabled,
Subscriptions is disabled, the backend is incompatible, or a reliable saved
chat identity is unavailable, its session configuration is stateless.

This path requires actual macro expansion. Connection Manager's profile
service bypasses `CHAT_COMPLETION_SETTINGS_READY`. In particular, ST 1.18.0
can omit Include Body when the named preset is saved under a non-Custom
source, even if the connection profile uses Custom. The v3.4.2 profile
bridge explicitly expands the Shared macro before preset conversion on
the configured Subscriptions Gemini/unified Custom endpoint, using the
named preset only if Include Body is not explicitly overridden. See
[the pool guide](GEMINI_SHARED_POOL.md). A missing preset or
`includePreset: false` does not opt in automatically. Direct request paths
that bypass the profile service still require explicit session settings. **Verify that your profile expands the macro and reaches AGY**; an
arbitrary extension call does not join Shared automatically. A direct caller
would need to supply the equivalent explicit session fields itself.

**Finish or cancel background jobs before switching chats.** The macro binds
to the saved chat active when Include Body is expanded. An extension can
capture input from chat A, wait, then send it after the user switches to chat
B; that delayed request would bind to B. Subscriptions cannot infer the
originating chat from the prompt. Supporting that workflow requires the
caller to preserve and send explicit originating session fields instead of
using the current-chat macro.

### What Shared preserves, and what it changes

Each request sends the **full current assembled message list** with a frame
asking AGY to follow that request's current instructions and history, complete
only the requested task, and avoid treating auxiliary outputs as narrative
events unless included in the current request. It does not guess which
mutable world-state blocks, older assistant text or temporary injections
can be omitted.

The plugin intentionally skips exact-history matching in Shared mode.
Changes to the assembled prompt can therefore retain the same native ID.
This differs from Adaptive and Persistent, which require an exact
append-only history match and send only a new suffix.

**Earlier task inputs and outputs remain in AGY's native conversation.** The
frame cannot erase them or guarantee semantic isolation between narrative
and extraction jobs. A later request can supersede old instructions in its
current prompt, but model output may still be influenced by earlier tasks.
Check narrative consistency and extraction accuracy during the live test.
Use a reset or separate sessions when retaining that context is undesirable.

Sending full snapshots also repeats prompt content and grows native history
faster than sending small CLI follow-ups. Reusing a conversation makes native
cache reuse possible; it does not guarantee the cache savings, latency or
token volume of the supplied small-follow-up CLI experiment.

### Shared limits and rebuilds

| Control | Default or limit | Behavior |
| --- | --- | --- |
| Sliding idle retention | 30 minutes; configurable from 1 to 10,080 | A successful turn refreshes expiry. The next request after expiry starts a new conversation. This is plugin policy, independent of provider cache lifetime. |
| Requests per native conversation | 32; configurable from 2 to 200 | Narrative and extension calls count together. After the limit, the next request starts a new conversation. |
| Estimated accumulated submitted bytes | 720,000 bytes | Counts serialized framed message JSON plus delivered response text. The next request starts a new conversation if adding its input would exceed this budget. |
| Per-request stdin | 180,000 UTF-8 bytes, including framing and formatting | A snapshot requiring agent spill or context truncation is rejected with 413 before changing the mapping or invoking AGY. Reduce the assembled prompt or use another mode. |

The accumulated byte meter is a transport-size estimate, **not a measured
provider context-token count**. It does not include every internal AGY
instruction, tool or thinking token. A response can carry the estimate over
the budget; the following request then rebuilds. The request-count and byte
limits bound growth conservatively without claiming to know provider cache
expiry or the exact remaining model context.

Shared always uses the base isolated agent. It never writes a task snapshot
into a retained agent definition or rewrites that definition between tasks.
A rejected oversized request leaves the previous valid mapping intact.

Model/runtime changes, failed or incomplete turns, manual reset, and explicit
swipe/regenerate requests also require a new conversation. In Shared mode,
the panel rotates the saved epoch for SillyTavern's edit, delete and swipe
events. Normal assistant completion/render events do not rotate it. These
events cannot detect a third-party extension that silently rewrites chat
data; use **Reset session** after such a change when old native context must
not carry forward.

## Adaptive and Persistent: exact history matching

Select **Adaptive** for a conservative first test. Send a normal message and
then a follow-up. A compatible follow-up should keep the conversation ID and
show `resume` / `append_only`.

Compatibility requires the **entire previous submitted message list**, the
assistant reply delivered to ST, and a new instruction, in that order.
Submitted messages are compared exactly, including their metadata. Outer
whitespace on the newly delivered assistant answer is normalized to match
the existing transcript formatter.

Edits, swipes, regenerated replies, hidden/deleted messages, summaries,
changed cards, or rewritten/relocated injected notes can all invalidate that
match. Adaptive rebuilds preserve the current ST prompt. Persistent exposes
the conflict instead of carrying obsolete native history forward. There is
no supported rewind implemented here and no editing of AGY's internal files.

**Dynamic presets can rebuild often.** For example, an Author's Note that
moves relative to earlier messages, a new world-state block inserted near
the start of every request, or an always-present assistant prefill prevents
an exact append-only match. A new conversation ID on those turns is expected.
Session support does not guarantee a particular cache-hit rate.

### Diagnose repeated history changes

Enable session diagnostics, keep Adaptive selected, and inspect the ST server
log for `[subscriptions/gemini] context mismatch`. This reports the old/new
message counts, expected position of the previous assistant reply, positions
where its exact text is found, and up to 12 changed message indices. The
`kind` field distinguishes content changes, metadata-only changes, role
changes, missing messages and exact matches found elsewhere. Indices are
zero-based; a match elsewhere can be a duplicate, not necessarily movement.
Character counts measure text length, not tokens. Checkpoints written before
this diagnostic update omit old role/length information; one successful new
turn populates it. These details do not relax the exact-match policy.
No prompt text, reply text or content hashes are printed.

### Separate auxiliary sessions in exact modes

For an independently maintained auxiliary workload, put a distinct identity
in that profile's **Include Body**, for example:

```yaml
subscriptions:
  gemini:
    backend: subscription
    session_mode: adaptive
    session_id: "my-user:my-story:npc-tracker"
    workload: "npc-state"
    session_epoch: "0"
    session_ttl_minutes: 360
    diagnostics: true
```

Use a unique ID per user, story and independently maintained auxiliary
thread. This is a literal placeholder, not a shared default. A distinct
non-narrative workload and valid session ID are preserved when the panel
hook runs. Such a caller must still supply compatible history to resume its
own session. Repeated standalone extraction prompts will usually rebuild
in Adaptive mode. Leaving those jobs stateless is also appropriate; they
can run between narrative turns without replacing the narrative mapping.

## Identity and request routing

The panel derives a narrative identity from a saved random namespace in the
ST user's extension settings, the character avatar or group ID, the actual
chat-file ID, and a saved reset epoch. Different characters, groups, chat
files and normally created branches receive separate identities. Cloning
all account settings into another account also clones the namespace; do
not share that namespace between independent users.

Only normal, swipe and regenerate requests get automatic narrative session
settings. Continue, impersonation, quiet/background jobs, unknown request
types and multiple-completion requests stay stateless unless they carry
valid explicit auxiliary settings. A request without a reliable saved chat
identity also stays stateless. Shared's auxiliary macro is one explicit
way to supply those settings; it is not a blanket interception of background
traffic.

In exact modes, the workload is part of the mapping identity and keeps
auxiliary jobs separate. In Shared, explicit workload tags within one
account/chat/reset epoch join a single mapping. The last workload is still
reported in diagnostics. Requests for that Shared scope are serialized,
including simultaneous narrative and extension calls; different chat
scopes can proceed concurrently.

## Cache and usage reporting

The panel distinguishes the last HTTP request's OpenAI-compatible usage
from raw cumulative CLI counters. The CLI's result usage can cover the
entire conversation; adding successive snapshots would overcount it.

The adapter deduplicates completed model/checkpoint usage by step index,
ignores replayed old steps, and uses cumulative differences when complete
per-step measurements are unavailable or disagree. Missing counters,
missing baselines and regressed counters remain unavailable where no
reliable alternative exists. A reported zero cache count is shown as zero.
Thinking is already part of output and is not added a second time.

Native sessions default to treating `input_tokens` as **uncached input**.
For the supplied chat → extension → chat → extension CLI test, subtracting
successive cumulative snapshots gives:

| Request | Uncached input | Cached input | OpenAI prompt tokens | Output including thinking | Thinking |
| --- | ---: | ---: | ---: | ---: | ---: |
| Chat 1 | 23,187 | 0 | 23,187 | 93 | 71 |
| Extension 1 | 2,383 | 21,138 | 23,521 | 120 | 86 |
| Chat 2 | 2,405 | 21,472 | 23,877 | 99 | 77 |
| Extension 2 | 2,389 | 21,828 | 24,217 | 114 | 80 |

All four supplied results used one conversation ID. For example, the last
request's cache reads are `64,438 - 42,610 = 21,828`, not the cumulative
64,438 shown by the final CLI result. These values are regression fixtures
from the user's CLI experiment, **not a live run of version 3.3.0**, proof of
task isolation, or a promised 90% cache-hit rate for assembled ST prompts.

The earlier exact-session fixture, where the background job used a separate
conversation, remains useful for checking accounting:

| Request | Uncached input | Cached input | OpenAI prompt tokens | Output including thinking | Thinking |
| --- | ---: | ---: | ---: | ---: | ---: |
| Initial | 23,176 | 0 | 23,176 | 68 | 63 |
| Resume 1 | 2,328 | 21,127 | 23,455 | 56 | 51 |
| Resume 2, after a separate background job | 2,316 | 21,406 | 23,722 | 39 | 34 |

If your CLI reports input **including** cache reads, set
`ST_SUBSCRIPTIONS_AGY_INPUT_TOKENS=inclusive` before starting ST. The explicit
`uncached` option adds cache reads to input for OpenAI prompt totals. There
is no guessed version cutoff or auto-detection based on cache exceeding
input. Stateless calls retain the pre-existing mapper unless this override
is set. Raw cumulative metadata remains unchanged in either mode.

Shared diagnostics identify `mode: shared`, `contextPolicy: request-snapshot`,
the last workload, conversation ID, request count, last-request usage and
cumulative counters. Normal reuse reports `resume` / `shared_session`.
Reasons such as `expired`, `runtime_changed`, `turn_limit` and `context_budget`
explain automatic rebuilds. Exact modes report `exact-history` instead.

For history and broader metrics, find the panel's native conversation ID in
your existing AGY Lens installation. This plugin does not embed Lens or
copy native transcripts into its metadata panel. Keep connector-managed
conversations read-only in other AGY clients: an external turn changes the
native history without updating the plugin's checkpoint.

## Reset, retention and deployment

**Reset session** rotates the current chat's saved epoch. Requests using the
old epoch can finish, but cannot attach their old conversation to the new
scope. The next supported request creates a new conversation. Shared's main
chat and auxiliary macro both read the new epoch. Explicit manually written
identities must be updated or reset separately. Reset after changing the
signed-in Google account within the same AGY home.

Idle retention defaults to **30 minutes in Shared** and **360 minutes in
Adaptive/Persistent**, accepting integers from 1 to 10,080. The registry holds
up to 200 scopes. Expired/old mappings are pruned when a new scope is admitted.
Updating an existing scope reads only that checkpoint and still checks its
expiry on every turn; unrelated expired mappings can remain until the next
admission. Retention is independent of AGY's cache expiry. Persistent reports
an expired current mapping as a conflict.

The plugin writes hashed-context checkpoints and metadata under
`.runtime/gemini-sessions/`, with private file permissions and atomic
replacement. It does not persist raw prompts or replies in that registry.
An in-flight marker prevents a half-finished turn from being resumed after
a process restart.

**Retention and reset do not erase chat content from other stores.** AGY
keeps its own history. Immutable per-session agents under
`.runtime/gemini-cwd/.agents/agents/st-subscriptions-session-*/` are retained
beyond mapping expiry. Exact-mode agents can contain spilled initial
prompts/history for long chats; Shared agents do not contain task snapshots.
These agents are not swept by the existing temporary-agent cleanup. Do not
treat mapping retention as transcript deletion.

Run **one ST server process per plugin runtime directory**. Queues protect
same-session requests inside that process; shared-filesystem multi-process
locking is not implemented.

In exact modes, oversized initial prompts that would require dropping
context are rejected. A resumed suffix too large for stdin asks for a reset,
because its frozen agent definition cannot be rewritten safely. Shared
rejects any full snapshot requiring agent spill before changing the mapping.
A complete successful terminal result and matching delivered text are
required before reuse in either case; stops, aborts, changed output or missing
IDs invalidate the mapping.

## Live acceptance checks

Automated tests exercise fake CLI subprocesses, real CompletionWriter JSON
and SSE responses, private checkpoints and HTTP routes. They cannot establish
how a particular AGY account, model, ST preset or extension behaves in
production.

### Shared: chat → extension → chat → extension

1. Install both 3.3.0 components, open a disposable saved chat, select Shared,
   and configure the auxiliary profile's saved preset with the macro above.
   Keep model/runtime settings the same and enable diagnostics.
2. Send a normal **chat** request and note its native conversation ID.
3. Run the **extension** task through the configured profile, then refresh
   session details. Verify workload `extension`, `resume` / `shared_session`,
   and the **same conversation ID**. A separate ID or no retained turn means
   the profile has not joined the expected scope; check preset inclusion,
   macro expansion, endpoint and model.
4. Send another **chat** request, then run the **extension** again. Confirm all
   four successful requests share exactly one ID and the count advances to
   four, if each extension action makes one request. An extension that makes
   several internal calls increments the count for each call. Compare
   last-request cache reads and cumulative deltas in the panel and Lens.
   Cache reads may still be zero on a successful resume.
5. Inspect both narrative replies and extraction outputs. Confirm the
   extension's instructions/results have not become unintended story events,
   and that updated ST state is respected. ID reuse alone does not establish
   correct output semantics.
6. Test **Reset session**, editing/deleting a message, and swipe/regenerate.
   The next request should use a new conversation. Test Stop separately:
   partial output must not leave a ready reusable mapping.
7. In this disposable chat, temporarily set the request limit to 2. After two
   completed requests, the third should rebuild with `turn_limit`. Restore
   the intended limit. To test expiry, set idle retention to 1 minute, wait
   until after expiry, and verify the next request rebuilds; then restore it.
8. Check that an oversized Shared snapshot returns 413 without changing the
   prior mapping. The submitted-byte estimate should trigger `context_budget`
   on a subsequent request when its bound is reached. Changing the model
   should rebuild with `runtime_changed`.

### Adaptive and Persistent

1. Use a test chat in Adaptive. A normal compatible follow-up should retain
   its ID and report `append_only`.
2. Run a stateless background task or a separately configured auxiliary
   exact session, then continue the narrative. It should not replace the
   narrative mapping.
3. Edit an earlier submitted message or injected state. Adaptive should
   start a new ID; the equivalent existing-checkpoint conflict in Persistent
   should ask for reset before generation.
4. Test Stop and Reset. If ordinary follow-ups repeatedly rebuild, inspect
   the mismatch diagnostics and the actual assembled prompt for moving
   injections or assistant prefills.

This implementation keeps requests on AGY's documented CLI and preserves
the existing backend and isolation checks. Whether a particular third-party
usage complies with provider terms requires separate confirmation; the
choice of interface alone does not establish that.

## References

- [AGY headless mode](https://antigravity.google/docs/cli/headless): native
  conversation resumption, stream events and cumulative result counters.
- [SillyTavern 1.19.1 custom request service](https://github.com/SillyTavern/SillyTavern/blob/82b64a45c34facbc98ff4b9f33c067d3ccab6a17/public/scripts/custom-request.js):
  profile preset conversion and direct request paths.
- [SillyTavern 1.19.1 generation assembly](https://github.com/SillyTavern/SillyTavern/blob/82b64a45c34facbc98ff4b9f33c067d3ccab6a17/public/scripts/openai.js):
  Include Body macro expansion and the separate settings-ready event.
- [SillyTavern 1.19.1 extension context](https://github.com/SillyTavern/SillyTavern/blob/82b64a45c34facbc98ff4b9f33c067d3ccab6a17/public/scripts/st-context.js):
  chat identity, metadata saving and macro registration APIs.
- [SillyTavern macro implementation](https://github.com/SillyTavern/SillyTavern/blob/c96a1d0c6a8fccf458591829146f9df4acea4d9f/public/scripts/macros.js):
  registration and substitution ordering. Macro output escapes braces inside
  JSON strings so chat names containing macros do not change the scope.
- [SillyTavern chat actions](https://github.com/SillyTavern/SillyTavern/blob/c96a1d0c6a8fccf458591829146f9df4acea4d9f/public/script.js):
  edit, delete and swipe event emission.
- [Session integration tests](../test/gemini-session-integration.test.js) and
  [Shared session properties](../test/gemini-shared-session.test.js):
  executable contracts and supplied telemetry fixtures.
