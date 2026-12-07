# Tasks

- VERIFIED (source checks): base commit and untouched 3.3.0 Snapshot code.
- IMPLEMENTED / simulated checks passed: runtime pool, group locking/reset and pruning, metadata, frontend and request settings.
- IMPLEMENTED / simulated checks passed: 10 manager cases (including 120-call trace), 3 frontend/settings cases.
- IMPLEMENTED / pending execution: real fake-CLI and HTTP pool tests added to existing suites.
- PENDING: complete Node regression suite and actual filesystem, process, HTTP and SillyTavern integration on supported Node versions.
- PENDING: user-host A/B/A/C/B/A cache acceptance using ordinary workloads, verify provider counters and independent CIDs. Do not run live AGY without user authorization.
- PENDING: evaluate longer retention/capacity behavior on real workload, then decide whether pool becomes default. Incremental remains excluded.
