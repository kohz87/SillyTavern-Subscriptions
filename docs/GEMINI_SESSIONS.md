# Native Gemini sessions

This preview adds optional native Antigravity conversations to the existing
SillyTavern connection. The first request starts an isolated AGY conversation;
compatible follow-ups use its `conversation_id` through the documented
`agy --conversation` interface. A new CLI process can resume the same native
conversation; a permanently running process is not required.

The default is **Stateless**. Native sessions apply to the AGY backend
(`subscription`, or `auto` when it selects AGY). The direct API backend keeps
its normal full-message request behavior.

## Enable it

1. Update both the server plugin and the companion panel to this branch's
   version **3.2.1**. Restart SillyTavern and hard-refresh the browser. A panel
   installed through the extension dialog is a separate git checkout; updating
   the server plugin alone will not update it. The plugin's auto-installed
   panel copy updates on restart when no dialog-installed copy exists.
2. Open a saved character or group chat and select your usual Gemini model.
3. In **Extensions → Subscriptions → Gemini**, set **Native chat sessions**
   to **Adaptive**. Keep the existing CLI backend and AGY login.
4. Enable session diagnostics if you want metadata and usage in the ST server
   log. Use **Current chat session → Refresh** to inspect the native ID,
   last routing decision and token counts.
5. Send a normal message, then a follow-up. After the first complete response
   the panel should show a ready session. A compatible follow-up should keep
   the conversation ID and show `resume` / `append_only`.

If you are testing the feature branch in an existing git checkout, first
check `git status` for local changes, then use the following inside the
server plugin directory:

```bash
git remote add agy-sessions https://github.com/kohz87/SillyTavern-Subscriptions.git
git fetch agy-sessions feature/gemini-native-sessions
git switch -c feature/gemini-native-sessions --track agy-sessions/feature/gemini-native-sessions
npm install
```

If the remote or local branch already exists, use that existing remote or
branch instead of recreating it. Repeat the fetch/switch in the separately
installed panel checkout when applicable; the panel does not need its own
`npm install`. Restart ST afterward. To roll back, return both checkouts to
their previous branch, restart ST and refresh the browser. Selecting
Stateless also disables session reuse immediately without changing branches.

## Choose a mode

| Mode | Compatible next turn | Changed history, runtime, expired or invalid checkpoint |
| --- | --- | --- |
| Stateless | Full assembled prompt in a fresh call | Full assembled prompt in a fresh call |
| Adaptive | Resume native conversation; send only the new suffix | Start a new native conversation from the current full prompt |
| Persistent | Resume native conversation; send only the new suffix | Return a 409 with an instruction to reset or select Adaptive |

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
turn populates it. These details do not change the existing exact-match reuse
policy. No prompt text, reply text or content hashes are printed.

## Separate narrative and extension jobs

The panel identifies a narrative session using a saved random namespace in
the ST user's extension settings, the character avatar or group ID, the
actual chat-file ID, and a saved reset epoch. Different characters, groups,
chat files and normally created branches receive separate identities.
Cloning all account settings into another account also clones the namespace;
do not share that namespace between independent users.

Only normal, swipe and regenerate requests get automatic narrative session
settings. Continue, impersonation, quiet/background jobs, unknown request
types and multiple-completion requests stay stateless. A request without a
reliable saved chat identity also stays stateless.

Connection Manager profiles can bypass the panel's request-settings hook.
They remain stateless unless their caller explicitly includes session
settings. For an auxiliary workload, put a distinct identity in that
profile's **Include Body**, for example:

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
thread. The example is a literal placeholder, not a shared default. A
distinct non-narrative workload and valid session ID are preserved when
the panel hook does run. Two differently named connection profiles alone
do not create isolated native sessions.

An auxiliary caller must still supply compatible history to resume its
session. Repeated standalone extraction prompts will usually rebuild in
Adaptive mode; the proxy does not silently give a stateless extraction job
the previous job's conversational memory. Leaving such jobs stateless is
appropriate. They can run between narrative turns without replacing the
narrative mapping.

## Cache and usage reporting

The panel distinguishes the last HTTP request's OpenAI-compatible usage
from the raw cumulative CLI counters. The CLI's result usage can cover the
entire conversation; adding successive snapshots would overcount it.

The adapter deduplicates completed model/checkpoint usage by step index,
ignores replayed old steps, and uses cumulative differences when complete
per-step measurements are unavailable or disagree. Missing counters,
missing baselines and regressed counters remain unavailable where no
reliable alternative exists. A reported zero cache count is shown as zero.
Thinking is already part of output and is not added a second time.

Native sessions default to treating `input_tokens` as **uncached input**,
matching the resumed-conversation samples used by the regression tests:

| Request | Uncached input for this request | Cached input for this request | OpenAI prompt tokens | Output including thinking | Thinking |
| --- | ---: | ---: | ---: | ---: | ---: |
| Initial | 23,176 | 0 | 23,176 | 68 | 63 |
| Resume 1 | 2,328 | 21,127 | 23,455 | 56 | 51 |
| Resume 2, after a separate background job | 2,316 | 21,406 | 23,722 | 39 | 34 |

For the final row, cumulative cache reads increased from 21,127 to 42,533:
the request used **21,406** cached tokens. The examples describe supplied
telemetry fixtures, not a promised cache rate or a live run of this branch.

If your CLI reports input **including** cache reads, set
`ST_SUBSCRIPTIONS_AGY_INPUT_TOKENS=inclusive` before starting ST. The explicit
`uncached` option adds cache reads to input for OpenAI prompt totals. There
is no guessed version cutoff or auto-detection based on cache exceeding
input. Stateless calls retain the pre-existing mapper unless this override
is set. Raw cumulative metadata remains unchanged in either mode.

For history and broader metrics, find the panel's native conversation ID in
your existing AGY Lens installation. This plugin does not embed Lens or
copy native transcripts into its metadata panel. Keep connector-managed
conversations read-only in other AGY clients: an external turn changes the
native history without updating the plugin's checkpoint.

## Reset, retention and deployment

**Reset session** rotates the current chat's saved epoch. Requests using the
old epoch can finish, but cannot attach their old conversation to the new
scope. The next supported narrative request creates a new conversation.
Reset after changing the signed-in Google account within the same AGY home.

Idle mapping retention defaults to **360 minutes** and accepts integers
from 1 to 10,080. The registry holds up to 200 scopes. Expired/old mappings
are pruned when a new scope is admitted. Updating an existing scope reads
only that checkpoint and still checks its expiry on every turn; unrelated
expired mappings can remain until the next admission. This retention value
is independent of AGY's cache expiry. Persistent mode reports an expired
current mapping as a conflict.

The plugin writes hashed-context checkpoints and metadata under
`.runtime/gemini-sessions/`, with private file permissions and atomic
replacement. It does not persist raw prompts or replies in that registry.
An in-flight marker prevents a half-finished turn from being resumed after
a process restart.

**Retention and reset do not erase chat content from other stores.** AGY
keeps its own history. Immutable per-session agents under
`.runtime/gemini-cwd/.agents/agents/st-subscriptions-session-*/` can contain
spilled initial prompts/history for long chats, and are retained beyond
mapping expiry. They are not swept by the existing temporary-agent cleanup.
Do not treat mapping retention as transcript deletion.

Run **one ST server process per plugin runtime directory**. Queues protect
same-session requests inside that process; shared-filesystem multi-process
locking is not implemented. Independent workloads can proceed concurrently.

Oversized initial prompts that would require dropping context are rejected
in session mode. A resumed suffix too large for stdin asks for a reset,
because its frozen agent definition cannot be rewritten safely. A complete
successful terminal result and matching delivered text are required before
reuse; stops, aborts, changed output or missing IDs invalidate the mapping.

## Live acceptance check

Automated tests exercise fake CLI subprocesses, real CompletionWriter JSON
and SSE responses, private checkpoints and HTTP routes. They cannot establish
how a particular AGY account, model or ST preset behaves in production.
After installing the preview:

1. Use a test chat in Adaptive mode. Send a reasonably sized prompt and note
   the conversation ID, last action and last-request usage in the panel.
2. Send an ordinary follow-up. Verify the ID stays the same and the action is
   `resume`. Check the reported cache-read count in the panel and Lens. A
   zero remains possible even when resumption succeeds.
3. Run a separate extraction/summary job through its own profile or a normal
   stateless background call, then continue the narrative. Confirm that job
   did not replace the narrative ID.
4. Edit an earlier message or injected state. Adaptive should create a new
   ID. With Persistent selected, the equivalent conflict should ask for a
   reset before generation instead.
5. Test Stop, swipe/regenerate and Reset. Confirm partial replies are not
   retained as ready sessions, and Reset produces a new ID on the next turn.
6. If a normal follow-up repeatedly rebuilds, inspect the reported reason and
   the actual assembled ST prompt for moving injections or assistant prefills.

This implementation keeps requests on AGY's documented CLI and preserves
the existing backend and isolation checks. Whether a particular third-party
usage complies with provider terms requires separate confirmation; the
choice of interface alone does not establish that.

## References

- [AGY headless mode](https://antigravity.google/docs/cli/headless): native
  conversation resumption, stream events and cumulative result counters.
- [SillyTavern source](https://github.com/SillyTavern/SillyTavern): the
  extension context, settings-ready event, chat IDs and metadata-save APIs.
- [Session integration tests](../test/gemini-session-integration.test.js):
  executable contract fixtures, including the supplied cumulative counters.
