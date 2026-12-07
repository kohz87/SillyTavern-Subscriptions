# Checkpoint: 3.4.1 experimental Shared Pool

Base fffa8329c457a12fab8b3dd87396156b9a497b08 (3.3.0). Target feature/gemini-shared-pool, separate from both earlier implementations. Implementation completed on the staged tree bdc85e78c7320ce14bb6f1e356c08f5174278ded; 13 focused checks pass in an in-memory V8 simulation. Complete Node and live gates remain outstanding. Read VERIFICATION.md, TASKS.md, DECISIONS.md and docs/GEMINI_SHARED_POOL.md. Use actual Git status and branch head as source of truth.

Next: fetch the new branch from the fork, run the full tests in an isolated worktree (or on the host before enabling pooling). Fix failures rather than weakening tests. Keep legacy Shared available; do not merge this branch or modify 3.3.0/3.4.0 branches without approval. Preserve any local work. No live provider request has been made here.
