# Compact dashboard UI (v3.6.0 development branch)

Presentation-only revision of the tested v3.6.0 release. The version is deliberately unchanged until visual acceptance and release. Backend sources, defaults, request settings serialization, session routing, guards, provider calls and prompt assembly are unchanged.

- Put the Gemini budget and current session dashboard ahead of setup.
- Use individual model/workload cards with cache, prompt, turn, route and submitted-byte summary. Full diagnostics remain available under each card; raw copy uses the prior flat rows.
- Group Gemini configuration, session limits, auxiliary profile setup, monitoring and full explanatory help into native disclosures. Connection setup help and inactive provider status details are collapsed. Controls retain IDs and existing handlers. Backend-dependent visibility updates on backend change without altering persisted values.
- Wrap long labels and values; respect the SillyTavern theme. Missing metrics remain unavailable. Budget and session details remain distinct; no cache TTL or provider token capacity inferred.

Run `node --test test/ui-dashboard.test.js test/ui.test.js test/ui-context-budget.test.js test/ui-memory-pressure.test.js test/ui-shared-pool.test.js test/ui-shared-profile-bridge.test.js test/ui-shared-session.test.js` and `node --check index.js`. New rendering tests use a small DOM double. Real SillyTavern dark/light and narrow-drawer layout, keyboard navigation and clipboard fallback need visual host acceptance. Test only the frontend files against the existing v3.6.0 backend before release.
