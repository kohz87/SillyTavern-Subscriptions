# Task ledger

| ID | Status | Acceptance / current evidence |
|---|---|---|
| I01 | VERIFIED (scoped) | Exact segmentation, role-aware registry, ordered manifest, local decoding. Focused and generated cases pass. |
| I02 | VERIFIED (scoped) | Approved-span refresh, retained history, mixed-workload local position accounting. Focused tests pass. |
| I03 | VERIFIED (scoped) | Atomic shared transaction, queue, isolation, lifecycle and budgets tested with real baseline manager/folder and simulated AGY. |
| I04 | IMPLEMENTED | Backend/UI settings, macro routing, metadata diagnostics and manual marker. Guarded patch and 3 config tests supplied; full source execution pending. |
| I05 | VERIFIED (scoped) | 26 core/session tests and 3 synthetic 120-call scenarios measured. Full regressions/proofs not included in this status. |
| I06 | IMPLEMENTED | Guarded installer and persistent recovery records prepared; source integrated and published. Verify on actual host. |
| I07 | BLOCKED | Full baseline and CLI regression tests, Node 18/24, updated formal verification. Full checkout and dependencies unavailable here. |
| I08 | PENDING | Actual host model-quality, formatting, cache, fresh-token and latency A/B acceptance. Requires authorization and provider access. |
| I09 | VERIFIED (publication only) | User authorized publication; implementation commit `531321f162e799bb373caf41898779cf71928bd1` published and all 14 new file hashes verified. Local checkout and regression gates remain pending. |

Do not mark all work VERIFIED on the basis of the scoped tests. Each pending gate needs actual evidence and a recorded command/result.
