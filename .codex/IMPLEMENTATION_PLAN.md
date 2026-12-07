# 3.4.1 Shared Snapshot runtime pool

Rebuild from the verified 3.3.0 commit `fffa8329c457a12fab8b3dd87396156b9a497b08`, not 3.4.0. Preserve both existing branches. Keep all snapshot framing, input validation, native execution, cache accounting and bounded retention. Add only an opt-in per-runtime lane router, group serialization/reset, scoped diagnostics, settings wiring and regression tests. Test real host behavior before making pooling the default or reintroducing any context compression. See docs/GEMINI_SHARED_POOL.md.
