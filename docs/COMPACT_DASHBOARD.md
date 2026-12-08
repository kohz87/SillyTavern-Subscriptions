# Compact dashboard UI (v3.6.0 development branch)

Presentation-only revision of the tested v3.6.0 release. The version is deliberately unchanged until visual acceptance and release. Backend sources, defaults, request settings serialization, session routing, guards, provider calls and prompt assembly are unchanged.

- Put the Gemini budget and current session dashboard ahead of setup.
- Use individual model/workload cards with cache, prompt, turn, route and submitted-byte summary. Full diagnostics remain available under each card; raw copy uses the prior flat rows.
- Group Gemini configuration, session limits, auxiliary profile setup, monitoring and full explanatory help into native disclosures. Connection setup help and inactive provider status details are collapsed. Controls retain IDs and existing handlers. Backend-dependent visibility updates on backend change without altering persisted values.
- Wrap long labels and values; respect the SillyTavern theme. Missing metrics remain unavailable. Budget and session details remain distinct; no cache TTL or provider token capacity inferred.

Run `node --test test/ui-dashboard.test.js test/ui.test.js test/ui-context-budget.test.js test/ui-memory-pressure.test.js test/ui-shared-pool.test.js test/ui-shared-profile-bridge.test.js test/ui-shared-session.test.js` and `node --check index.js`. New rendering tests use a small DOM double. Real SillyTavern dark/light and narrow-drawer layout, keyboard navigation and clipboard fallback need visual host acceptance. Test only the frontend files against the existing v3.6.0 backend before release.

## Observed subscription activity and quota

The backend records a process-local timestamp only after a completed explicit Subscription-only AGY generation. This historical evidence does not change the authentication readiness contract or billing policy; it is not proof of the current signed-in account. It resets on server restart. The panel labels recent successful generation, and the time remains visible in the account card.

The separate Subscription & quota card reads cached metadata on opening and generation completion. Refresh quota explicitly calls the documented AGY 1.5.22+ `agy usage --json` command (https://antigravity.google/docs/cli/commands/usage/). No print-mode fallback, model prompt, direct provider endpoint, or credential extraction. It is unavailable when API-key/relay routing is configured. The server uses the existing sanitized subprocess environment, bounds execution time and output, coalesces concurrent checks and caches results/failures for 60 seconds. The ST-mounted POST uses host authentication/CSRF; it does not use the standalone listener.

The parser expects the observed SUCCESS command.data.groups[].buckets[] envelope and shows provider group/window names, remaining_fraction and reset_time. Missing fractions and count-only limits remain unavailable until their schema is verified. No token-based quota estimates or AI-credit balance. Switching Google accounts in the same CLI home may leave the provider's own quota cache stale; refresh after 60 seconds or restart ST to clear plugin-local observations. A manual check on a signed-out CLI may require signing in at the host; no automatic quota checks are made. Live validation on AGY 1.5.25 is still required.

Run `node --test test/gemini-account.test.js test/ui-dashboard.test.js test/ui.test.js test/http.test.js`. This revision now changes the server as well as the frontend. The version remains 3.6.0 during branch acceptance; install both halves before testing.

User-host AGY 1.5.25 returned the expected two-group usage envelope with zero turns and all token counters zero. The 100% third-party five-hour bucket used the Unix epoch as its reset placeholder. Normalize nonpositive reset timestamps to missing, without changing the reported fraction. A sanitized fixture preserves the observed schema; live browser rendering still needs acceptance.

Explicit global Status & quota refresh now retrieves AGY quota for Gemini/All scope with the Subscription backend, in addition to the existing dedicated button. Automatic status reads still do not invoke the quota command. Valid recent quota telemetry supports the `quota checked` badge (even if a limit is exhausted); subscription readiness remains null. The general status section includes the cached quota data, and parallel status/quota responses are merged after completion. This does not require a narrative turn.
