#!/usr/bin/env node
// Read local captures only. No networking, model calls or writes.
import { readFileSync } from 'node:fs';
import { captureContext, validateMessages, stableJson } from '../lib/gemini/context-sync.js';
import { compareCanonicalMessages, planCanonicalContext, describeCanonicalPlan } from '../lib/gemini/reconciliation-plan.js';

import { buildCanonicalManifest, describeManifestChanges, planContextTransport } from '../lib/gemini/context-manifest.js';

const paths = process.argv.slice(2);
if (!paths.length) {
    console.error('Usage: node scripts/reconcile-captures.mjs capture1.json capture2.json ...');
    process.exit(2);
}
const lanes = new Map();
let index = 0;
for (const path of paths) {
    try {
        const capture = JSON.parse(readFileSync(path, 'utf8'));
        const request = capture.request ?? capture;
        const messages = validateMessages(request.messages);
        const gemini = request.subscriptions?.gemini ?? request.gemini_subscription ?? {};
        const workload = capture.workload ?? gemini.workload ?? 'unspecified';
        // This is an offline grouping hint, NOT a production runtime identity.
        // Supply explicit lane labels when using different models/efforts,
        // accounts, saved chats or epochs.
        const lane = capture.lane ?? (typeof request.model === 'string'
            ? stableJson([request.model, gemini.effort ?? request.reasoning_effort ?? null])
            : null);
        if (typeof lane !== 'string' || !lane.trim()) throw new Error('Explicit lane or request model required.');
        const previous = lanes.get(lane);
        const plan = planCanonicalContext(messages, {
            workload,
            previousWorkload: previous?.workload,
            previousContext: previous?.context ?? null,
            hasPrevious: !!previous,
            nativeReady: capture.nativeReady !== false,
            runtimeMatches: capture.runtimeMatches !== false,
            reset: capture.reset === true || gemini.session_reset === true,
            checkpointObserved: capture.checkpointObserved === true || previous?.checkpointObserved === true,
        });
        const manifest = buildCanonicalManifest(messages, {
            previous: previous?.manifest ?? null,
            descriptors: capture.descriptors ?? null,
        });
        // Offline reports distinguish hypothetical exact compatibility from
        // an actually authorized native transport. No capture is assumed
        // to attest provider state merely because a reply was recorded.
        const nativePlan = planContextTransport(messages, {
            transport: 'append-only', workload, previousWorkload: previous?.workload,
            previousContext: previous?.context ?? null, hasPrevious: !!previous,
            nativeReady: capture.nativeReady === true,
            runtimeMatches: capture.runtimeMatches === true,
            reset: capture.reset === true || gemini.session_reset === true,
            checkpointObserved: capture.checkpointObserved !== false || previous?.checkpointObserved === true,
        });
        const report = {
            capture: ++index,
            ...describeCanonicalPlan(plan, messages),
            comparison: previous ? compareCanonicalMessages(previous.messages, messages) : null,
            manifest: previous ? describeManifestChanges(previous.manifest, manifest) : null,
            nativeTransport: describeCanonicalPlan(nativePlan, messages),
            deliveredReplyProvided: typeof capture.responseText === 'string' && !!capture.responseText.trim(),
        };
        console.log(JSON.stringify(report));
        lanes.set(lane, {
            workload, messages, manifest,
            context: report.deliveredReplyProvided ? captureContext(messages, capture.responseText) : null,
            checkpointObserved: capture.checkpointObserved === true,
        });
    } catch {
        // File contents, names, and malformed fields are never echoed.
        console.error('Capture ' + (index + 1) + ' could not be read or validated.');
        process.exit(1);
    }
}
