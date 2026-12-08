# v3.7.0-alpha.2: Stable Core runtime experiment

Explicit server opt-in for the existing Partitioned Snapshot selection.
The normal partitioned policy is unchanged when both environment variables
are absent. Only Subscription-only Shared Pool narrative requests use this
variant; auxiliary requests and other policies remain unchanged. New lane
signature; no borrowing from ordinary Partitioned Snapshot or Verified Append.

Before enabling: run the offline projection across representative captures.
All current instructions outside the exact configured contiguous prefix are
resent as a complete snapshot. No canonical messages are omitted locally.
The existing snapshot framing is not remote history replacement. Obsolete
native turns may still affect output; live fidelity and cache gains are unproven.

Install a private copy of the operator's dry-run ledger:

    install -d -m 700 ~/.local/state/sillytavern-subscriptions
    install -m 600 /tmp/stable-core-dry-run.json ~/.local/state/sillytavern-subscriptions/stable-core-ledger.json

In the actual SillyTavern server startup environment set BOTH:

    ST_SUBSCRIPTIONS_STABLE_CORE_LEDGER=/home/raven/.local/state/sillytavern-subscriptions/stable-core-ledger.json
    ST_SUBSCRIPTIONS_STABLE_CORE_IDS=main,story_suite_static_people

Adjust paths to match the server account. The ledger contains private data;
never commit it. Only nominate static sources explicitly. The planner may
freeze less than the nominated set if later sources are not contiguous.
If the configured prefix cannot be matched, the request fails closed before
state mutation. Refresh and revalidate the ledger or disable the variant.
No automatic fallback, no increased limits, no provider retries.
The 180000-byte STDIN guard, combined and 720000-byte cumulative session
budget, immutable agent verification, checkpoint boundaries, and turn/TTL
limits remain. A changing core rebuilds; dynamic remainder changes alone
do not. Capture and preview use the actual partition; the backend reports
partitionVariant: stable-core and resume reason stable_core_snapshot.
The frontend retains the Partitioned Snapshot family label.

Test without live inference:

    env -u ST_SUBSCRIPTIONS_CAPTURE_DIR -u ST_SUBSCRIPTIONS_STABLE_CORE_LEDGER -u ST_SUBSCRIPTIONS_STABLE_CORE_IDS node --test test/stable-core-runtime.test.js test/stable-core.test.js test/stable-core-source-ledger.test.js test/partitioned-snapshot.test.js test/gemini-session.test.js test/gemini-shared-pool.test.js test/narrative-capture.test.js

To disable: remove BOTH Stable Core environment variables and restart
SillyTavern. Normal Partitioned Snapshot is restored. No session wipe needed.
