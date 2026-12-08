# Incremental Context Engine: alpha.1 (offline diagnostics)

Based on the v3.6.2 stable-core experiment. No transport or narrator-prompt change.
The feature is disabled unless the server process inherits an absolute
ST_SUBSCRIPTIONS_CAPTURE_DIR path. The operator must first create a private
directory owned by the server account (0700). Never put captures in a served
directory or commit them to Git.

    install -d -m 700 /tmp/captures
    node scripts/shadow-replay.mjs --self-test
    env -u ST_SUBSCRIPTIONS_CAPTURE_DIR node --test test/narrative-capture.test.js test/gemini-session.test.js test/gemini-shared-pool.test.js test/exact-narrative.test.js test/partitioned-snapshot.test.js

Only successful Shared Pool narrative commits are captured. No additional model
requests are issued. Enable capture in the actual server startup environment,
not merely in the development shell. The code writes at most 64 files per
server process, each at most 2 MiB including the trailing newline, with 0600
permissions in 0700 per-process and per-lane directories. Disk failure disables
the collector without failing the turn. Captures contain complete prompt messages
(including arbitrary message metadata) and server-returned assistant text.
They may contain secrets supplied as prompt content; never share raw files.
Authentication headers and unrelated request settings are not copied.

Inspect only names and counts:

    find /tmp/captures -type f -name '*.json' | sort

Replay one ordered lane at a time, after at least two successful narrative turns:

    node scripts/shadow-replay.mjs --same-chat /tmp/captures/run-.../lane-.../*.json

Do not combine chats, models, policy lanes, process runs or unrelated captures.
Remove the capture environment variable and restart the server to disable it.
Remove the private files when no longer needed.

The replay is hypothetical, uses default Shared limits, checks the full guard,
and verifies the exact previous request plus the server-returned reply and
one new user message. It does not attest provider state, client acceptance,
actual cache usage or exact inference equivalence. It never authorizes native
append. JSON-byte reductions are not token or subscription-quota reductions.
Dry-run and auxiliary requests are excluded. The next canonical request is
necessary to establish compatibility with the returned reply.
