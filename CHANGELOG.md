# Changelog

## Unreleased — Gemini append mode; native-session modes removed

- Add the append mode for main-chat Gemini turns on the Antigravity CLI: one conversation per chat, resumed with only the new messages while the earlier prompt is unchanged. Optional restore on reroll and swipe. Both are panel checkboxes; append mode is on by default, restore is off (it copies Antigravity's own conversation files, outside the harness's supported interfaces). Settings saved earlier have restore turned off once.
- Remove the Adaptive, Persistent and Shared session modes, Shared Pool, Verified Narrative Append, Partitioned Snapshot, Stable Core, the context budget preview and MemoryBooks pressure check, their server routes (`/gemini/session`, `/gemini/session/reset`, `/gemini/context-budget`), tests, benchmarks and Z3 proof scripts. They are superseded by the append mode.
- Saved settings and request fields for the removed modes are ignored. `{{subscriptions_gemini_shared}}` in a saved preset still expands, to plain Gemini settings.
- Update both server and UI, restart SillyTavern and refresh the browser.

## 3.6.1 — Compact dashboard and AGY quota

- Put Gemini account quota, input budget and per-lane session cards ahead of configuration. Retain full diagnostics, copyable session metadata and all existing settings under expandable sections.
- Show observed subscription success and successful quota reads with timestamps, without claiming a permanent verified login or available generation capacity.
- Read provider-reported quota groups, fractions and reset times through the official AGY 1.5.22+ `agy usage --json` command. Manual refresh only, sanitized environment, bounded execution, 60-second coalescing/cache, no model prompt, private endpoint or API-key fallback. Treat epoch reset timestamps as absent.
- Keep all v3.6.0 transport policies, prompt assembly, session guards and persisted settings unchanged. Update both server and UI, restart SillyTavern and hard-refresh. See [compact dashboard guide](docs/COMPACT_DASHBOARD.md).
- The user-host AGY 1.5.25 quota response reported zero turns and zero tokens. The user confirmed the subsequent UI/status correction working with AGY 1.5.26. These observations do not constitute a full cross-provider or cross-platform live regression.

## 3.6.0 — Experimental Partitioned Snapshot

- Add optional Subscription-only Shared Pool narrative partitioning. Keep the entire original leading system block in an immutable private agent and send the remaining context as a snapshot. Rebuild on leading-system changes; auxiliary workloads retain independent Snapshot lanes.
- Preserve the 180,000-byte stdin guard and 720,000-byte combined/submission safeguards. No arbitrary native history replacement, silent truncation, or API fallback.
- Introduce local exact component compilation/reconstruction and agent-file recovery checks. Local component deltas do not imply remote incremental synchronization.
- Live user-host generation, cache reuse, rollback and leading-system-triggered rebuilding were demonstrated. Combined live requests above 180 KB and narrative equivalence remain unverified. See [component synchronization contract](docs/COMPONENT_SYNC_V36.md).

## 3.5.x — Context observability and verified append

- 3.5.0: opt-in same-origin pre-submit context budget preview with pressure thresholds, position breakdown and exact-repeat counts.
- 3.5.1: opt-in Verified Narrative Append for an exact compatible history prefix and one new user message; reject unsafe reuse. Explicit API-only canonical transport remains a separate option.
- 3.5.2: advisory MemoryBooks pressure and consolidation readiness for supported ordinary Snapshot requests, with manual handoff only.

## 3.4.2 (preview): Shared profile compatibility

- Fix auxiliary admission when a Connection Manager Custom profile uses a Chat Completion preset saved under another API source. SillyTavern can otherwise omit Custom Include Body before applying the profile's source override.
- Expand the existing explicit Shared macro from the actual request's Include Body or its named saved preset, before preset conversion, using the live chat/epoch. Preserve explicit request overrides, other fields and caller options.
- Only intervene on the configured Subscriptions Gemini/unified Custom endpoint. No automatic opt-in of unrelated or untagged requests; AI Studio and Vertex connections are untouched. Restore the original service on disposal without overwriting later wrappers.
- Keep all 3.4.1 backend code, lane identities, Snapshot framing, usage accounting and retention unchanged. No reset or migration is required simply to update the panel.
- User's live browser workaround confirmed Hydrogen new then resume with a makersuite preset. Permanent bridge regression tests and verification limits: `.codex/VERIFICATION.md` and `docs/GEMINI_SHARED_POOL.md`.

## 3.4.1 (experimental): Shared Snapshot runtime pool

- Rebuilt directly from 3.3.0; no 3.4.0 Incremental references, token-estimate budget, or registry.
- Opt-in Shared Pool routes compatible requests by the existing resolved-runtime fingerprint within each saved chat/epoch. Alternating models no longer replace one another's local session mapping.
- Independent native conversation, agent, usage counters, expiry, call limit and submitted-byte budget per lane. Chat-wide serialization and reset semantics are preserved.
- Existing Shared mode remains the default strategy and the auxiliary profile macro is unchanged. Pool diagnostics expose per-lane model/effort and usage without prompt text.
- See `docs/GEMINI_SHARED_POOL.md` for migration, testing, and limitations. Real provider cache retention is not guaranteed.

## 3.3.0 — experimental Shared Gemini sessions (preview)

- Add an explicit Shared mode for chat and opted-in extension tasks to use one
  native AGY conversation across rewritten prompts. Each request sends its full
  current snapshot; earlier native tasks remain in history. Adaptive/Persistent
  retain their exact-history rules, and Stateless remains the default.
- Register `{{subscriptions_gemini_shared}}` for auxiliary Connection Manager
  presets. The panel provides a copyable Include Body snippet that resolves
  the current saved chat and reset epoch per request, without changing the
  calling extension. A selected preset and preset inclusion are required.
- Serialize joined workloads. Add independent 30-minute sliding inactivity,
  configurable 32-call default, and a 720,000-byte submitted-content estimate
  that rebuilds before the next append exceeds the budget. The idle timeout
  is not AGY's cache TTL; the byte meter is not native context size.
- Rotate Shared epochs for observed edit/delete/swipe events, reset explicitly
  on swipe/regenerate, and preserve failure/stop/cancellation safeguards.
- Reject Shared snapshots needing agent spill or truncation before changing
  the retained session. The 180,000-byte stdin budget includes task framing.
- Show Shared mode, context policy, last workload, limits and per-request
  cached/uncached usage. The agent honors requested output formats such as JSON.
- Add 28 regression tests, including 11 generated property groups, plus the
  supplied four-call telemetry fixture. Extend finite routing checks to all
  96 inputs across three modes; the completion domain stays at 128 inputs.

Update both server and panel. The agent-template change causes a one-time
Adaptive rebuild or Persistent reset. Finish/cancel background jobs before
switching chats: the macro binds when the request is assembled and cannot
infer an earlier payload's originating chat. Live cache hits, output quality
and the exact extension profile path require the host acceptance test in
[the session guide](docs/GEMINI_SESSIONS.md).

## 3.2.1 — performance and generated regression checks (preview)

**Performance and maintenance**

- Replace repeated full-history rendering during AGY budget selection with
  exact per-section byte accounting and prefix sums. Default prompt output is
  compared against the historical implementation; actual native agent names
  are now included in the byte budget.
- Resume existing native sessions without scanning every unrelated checkpoint.
  Retention and capacity cleanup runs when admitting a new scope; the current
  scope's expiry is still checked on every turn.
- Share provider field normalization/serialization and bounded UI metadata
  fallback. Keep every provider, compatibility route and diagnostic.
- Add seeded, shrinking property tests, historical bug coverage, reproducible
  CPU/registry benchmarks and optional Z3 proofs with explicit assumptions.
  See [verification](docs/VERIFICATION.md) for results and limitations.

**Fixed counterexamples**

- Overlapping stop markers now produce the same prefix across arbitrary stream
  chunking. EOF stop matches propagate to the writer; astral Unicode letters
  no longer cause false prefill stripping at a word boundary.
- Non-string settings cannot select API billing or crash normalization; repeated
  loading keeps saved listener routes stable; fractional budgets cannot become
  zero. Authentication denial stops metadata fallback on both GET and POST.
- Codex subscription endpoint guards require HTTPS. Output after terminal
  refusal, tool or model-reroute signals is suppressed during cancellation.
- Mixed-case AGY credential aliases cannot leave a conflicting Google API key
  behind. Malformed IPv4 addresses are no longer treated as loopback.
- Usage trackers snapshot their cumulative baseline and distinguish a null
  step boundary from an existing conversation. Leased context is immutable.
- Events after AGY's terminal result invalidate the reusable checkpoint.
  Invalid or impossible custom prompt budgets are rejected explicitly.

Dynamic prompt rewrites still require a rebuild in Adaptive mode or reset in
Persistent mode. This release does not promise cache hits or change AGY's
native conversation semantics. Live provider/OS acceptance remains separate
from offline automated verification.

## 3.2.0 — native Gemini sessions (preview)

**New**

- Opt-in Adaptive and Persistent sessions use AGY's native `--conversation`
  interface with a stable isolated agent. Stateless remains the default.
- Saved character/group chats and explicitly named auxiliary workloads have
  independent identities. Queues serialize one session's turns; different
  workloads can run concurrently.
- Exact context checks rebuild changed history in Adaptive mode and return
  a reset instruction in Persistent mode. Partial, stopped, transformed or
  failed replies cannot become reusable checkpoints.
- The Gemini panel shows the current native conversation ID, routing reason,
  last-request cache/usage and cumulative CLI counters, with Refresh and
  Reset controls. Reset epochs survive chat metadata saves.
- Cumulative AGY usage is converted to per-request usage; completed step
  events are deduplicated and replayed steps excluded. Native sessions use
  uncached-input accounting by default. Optional
  `ST_SUBSCRIPTIONS_AGY_INPUT_TOKENS=uncached|inclusive` handles other telemetry
  conventions without inventing a CLI-version cutoff.

**Preview limits**

- Automated coverage uses a fake AGY CLI and real HTTP/CompletionWriter
  paths. A live AGY/SillyTavern acceptance run remains necessary.
- Dynamic prompts may rebuild frequently. Continue/impersonate/quiet jobs
  stay stateless unless separately configured by their caller.
- Retention bounds the plugin's mapping registry; it does not delete AGY's
  own history or immutable session agent files. One ST server process must
  own each runtime directory. See [the session guide](docs/GEMINI_SESSIONS.md).

## 3.1.0

Update: restart SillyTavern (it pulls the code), then run `npm install` inside
`plugins/SillyTavern-Subscriptions` once and restart again. The panel updates
through Extensions → Manage extensions. Gemini now needs agy 1.2.11+
(`agy update`); keep the Codex CLI current (`npm i -g @openai/codex@latest`).

**New**
- Claude Opus 5.5, Sonnet 5.5 and Sonnet 5 (bundled Claude Code CLI 2.1.285).
- Fable, Opus 4.7+ and Sonnet 5+ use their full 1M context without a separate "(1M context)" entry; old saved `[1m]` ids keep working.
- Codex verbosity setting (default medium). Codex effort "Auto" now sends the model's own default instead of inheriting the coding effort from your Codex config (which could be xhigh/ultra).
- Status panel shows the Claude CLI version, readiness per selected backend, per-model weekly caps and Extra Usage in real currency.

**Fixed**
- Stop / swipe / regenerate now really cancels the generation on all three providers (it used to run to the end and use quota).
- Impersonate, quiet prompts (Summarize, captions, /gen), group nudges and Author's Note depth no longer turn into "continue the last message".
- Continue shows the model its own message instead of a fake "No response requested." turn.
- Claude replies stop at SillyTavern's max response length (finish reason "length") instead of the CLI quietly generating up to four times as much.
- Claude no longer sees your account email or git status, runs from a plugin-owned folder, and never reads `@file` text in a chat from disk.
- Codex roleplay turns no longer get a shell or web search, and your AGENTS.md, skills and environment details stay out of the prompt.
- Gemini turns run a tool-less plugin agent: your GEMINI.md, skills, rules, hooks and MCP servers no longer reach the model.
- A refused or rerouted reply is always an error — no silent retry and no answer from another model (Claude, Codex and Gemini).
- "Subscription only" never bills a key: Claude checks the CLI's credential before every request (a stored Console key or another provider is refused), Codex refuses an API-key login or a relay base URL, Gemini refuses an agy set up for API-key billing, and Claude Auto no longer switches to the key just because one exists.
- The shared Custom API key field is never sent to the wrong vendor (an `sk-ant-` key never reaches OpenAI, and so on).
- Non-streaming errors now show the plugin's message in SillyTavern instead of just "Bad Request".
- Connect no longer overwrites your saved Custom API key.
- Panel settings survive JSON or list-style Include Body text.
- Prefill echo stripping works for `*action*` and `"dialogue"` prefills and no longer eats words after short prefills.
- Error classifiers no longer mistake numbers in messages for HTTP 429/401.
- The listener rejects DNS-rebinding requests, and needs a token if bound beyond localhost.
- SillyTavern shutdown no longer waits for running generations.

**Known issues**
- The Claude CLI still adds a short note (working directory inside the plugin, platform, shell, OS, model name, date); it cannot be removed without breaking subscription login.
- Claude on macOS: the plugin cannot refresh a Keychain login, so an expired one asks you to run `claude` once — or use `claude setup-token` for a long-lived token.
- Max response length is not enforced on the Codex app-server and agy paths (no output cap there).
- Claude does not run natively on Termux (no Android build of Claude Code); use proot-distro.
- Codex refuses to run while its home contains a non-empty AGENTS.md (see Troubleshooting).
- agy still titles each conversation with a second small model call, starts your MCP servers (the model cannot reach them), adds your local time, and re-asks a safety-blocked prompt once internally before the plugin stops it (the reply is discarded as a refusal).
- Codex still declares its patch and ask-user tools to the model; the read-only sandbox and the plugin's guards neutralise them.
