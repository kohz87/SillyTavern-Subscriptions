# Checkpoint - published v3.4.0 preview

- Baseline: `feature/gemini-native-sessions`, verified remote commit `fffa8329c457a12fab8b3dd87396156b9a497b08` (3.3.0).
- Target: `feature/gemini-shared-incremental`. The user authorized remote publication. Implementation commit `531321f162e799bb373caf41898779cf71928bd1` is published on this isolated branch. No access to Codex's uncommitted local changes; preserve any local work.
- Stage: implementation published against the pinned baseline; all 14 new files match the offline package blob hashes, nine baseline files modified with guarded edit anchors, zero deletions. Full repository regression and live verification still pending.
- Last completed work: generic segmentation, bounded registry, ordered active manifest, approved-span refresh, mixed-workload age, soft budget, atomic checkpoint integration, guarded settings/UI patch, candidate inspector, benchmark and documentation.
- Files: new `lib/gemini/incremental-context.js`, three focused test files, `scripts/incremental-candidates.mjs`, `scripts/bench-incremental.mjs`, docs, and guarded edits to `lib/gemini/session-manager.js`, `shared-context.js`, `chat.js`, `lib/settings.js`, `index.js`, version metadata, changelog and version assertion. The delivered package contains all new files and `apply.py` with exact baseline hashes and edit anchors. Source snapshots used for core tests were checked against baseline blob hashes; AGY execution was simulated.
- Actual verification: 26 focused core/session tests passed, including 700 generated segmentation/mutation cases, on Node 22.16.0. See `VERIFICATION.md` and `docs/benchmarks/`. Three config tests supplied but not yet run here. Full baseline suite, real CLI integration, Node 18/24 and updated scoped proofs are not verified in this environment.
- Blockers: local coding connector unavailable (429); container direct GitHub access unavailable; full checkout unavailable; Z3 absent. No provider quota consumed. Real model adherence, native compaction behavior and actual token savings not established.

## Exact next action

1. Inspect actual Git status, branches and worktrees. Preserve existing local work and any Codex changes; do not overwrite a target branch that already exists.
2. Fetch the published `feature/gemini-shared-incremental` branch from the user's fork. If no existing local branch or worktree conflicts, create a separate worktree from the fetched ref. No offline installer is needed for the published branch. If local work exists, inspect and reconcile it; do not run a destructive reset.
3. In that worktree, run `npm install`, `ST_ROOT=<SillyTavern-root> npm test`, and the benchmark. Reconcile every failure, update evidence, test Node 18 and 24, extend and run scoped proof obligations where available. Inspect all changes and commit verified milestones locally. See `TASKS.md`, `DECISIONS.md`, `IMPLEMENTATION_PLAN.md`, and `docs/GEMINI_INCREMENTAL.md`.
4. Only after these gates, run user-host opt-in live A/B acceptance with authorization. Keep Snapshot as default. Do not change Story Suite, main, the baseline branch, or publish remotely without explicit approval.

All stage labels reflect observed evidence, not assumed future results. On resumption, Git and actual source are authoritative; update these records as tasks complete.
