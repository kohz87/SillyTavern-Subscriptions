# Checkpoint: 3.4.1 experimental Shared Pool

Base fffa8329c457a12fab8b3dd87396156b9a497b08 (3.3.0). Target feature/gemini-shared-pool, separate from both earlier implementations. Implementation completed on the staged tree bdc85e78c7320ce14bb6f1e356c08f5174278ded; 13 focused checks pass in an in-memory V8 simulation. Complete Node and live gates remain outstanding. Read VERIFICATION.md, TASKS.md, DECISIONS.md and docs/GEMINI_SHARED_POOL.md. Use actual Git status and branch head as source of truth.

Next: fetch the new branch from the fork, run the full tests in an isolated worktree (or on the host before enabling pooling). Fix failures rather than weakening tests. Keep legacy Shared available; do not merge this branch or modify 3.3.0/3.4.0 branches without approval. Preserve any local work. No live provider request has been made here.


## 3.4.2
Branch: feature/gemini-shared-profile-bridge. Parent d00f97e31dd1cd3e4751246a522a75d44897e43a. The user confirmed the temporary processRequest fix on the real host. This release installs the equivalent narrow compatibility bridge in the UI; it leaves every backend source file unchanged. Read the 3.4.2 verification section and pool guide. Resume at the focused host test and live deployment gate. No dashboard or workload-routing expansion in this patch.


## 3.4.3
Branch: feature/gemini-session-intelligence. Parent `df72f4302128af5ed1514955c968b6ec039e5e51`. New implementation/test tree `f3e876a8bf75f3cbfb5f6bb9b3f2649867e90f9e`; 13 focused logic checks passed in simulation; 4 of these also passed on a real Node filesystem with verified blob identity. See the 3.4.3 verification section and docs/GEMINI_SESSION_INTELLIGENCE.md. Resume at host test/real UI acceptance. Keep the existing branches and lane identities. No live provider call or full repository test has been executed here.
