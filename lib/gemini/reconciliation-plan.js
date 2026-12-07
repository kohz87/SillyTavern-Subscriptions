// Offline reconciliation planner. No provider invocation, IO or runtime state.
// Only an exact verified prefix and delivered assistant reply authorize append.
import { contextHash, stableJson, validateMessages, planContext } from './context-sync.js';

const bytes = (value) => Buffer.byteLength(stableJson(value), 'utf8');
const narrative = (workload) => workload === 'narrative' || workload === 'chat';

/** Compare exact ordered messages, including duplicates and unknown metadata. */
export function compareCanonicalMessages(previous, current) {
    validateMessages(previous);
    validateMessages(current);
    const old = previous.map(contextHash);
    const next = current.map(contextHash);
    const limit = Math.min(old.length, next.length);
    let prefix = 0;
    while (prefix < limit && old[prefix] === next[prefix]) prefix++;
    let suffix = 0;
    while (suffix < limit - prefix && old[old.length - 1 - suffix] === next[next.length - 1 - suffix]) suffix++;
    const remaining = new Map();
    for (const hash of old) remaining.set(hash, (remaining.get(hash) ?? 0) + 1);
    let matchingOccurrences = 0;
    for (const hash of next) {
        const count = remaining.get(hash) ?? 0;
        if (count > 0) {
            matchingOccurrences++;
            remaining.set(hash, count - 1);
        }
    }
    return {
        previousCount: old.length, currentCount: next.length,
        previousBytes: bytes(previous), currentBytes: bytes(current),
        exactPrefix: prefix, exactSuffix: suffix, matchingOccurrences,
        removedOccurrences: old.length - matchingOccurrences,
        addedOccurrences: next.length - matchingOccurrences,
    };
}

/**
 * Deliberately conservative first contract. An append decision is a LOCAL
 * exact-history decision, not a claim that any native provider retained it.
 * Unclassified/auxiliary workloads remain isolated full requests.
 * No hash references are sent to a model; no stale message is deemed deleted
 * by telling a model to ignore it.
 */
export function planCanonicalContext(messages, {
    workload, previousWorkload, previousContext = null,
    hasPrevious = previousContext !== null,
    nativeReady = true, runtimeMatches = true,
    reset = false, checkpointObserved = false,
} = {}) {
    validateMessages(messages);
    const full = (action, reason) => ({ action, reason, messagesToSend: messages });
    if (!narrative(workload)) return full('isolated-task', 'unclassified_or_auxiliary_workload');
    if (reset) return full('rebuild', 'requested_reset');
    if (!hasPrevious) return full('bootstrap', 'new_context');
    if (!nativeReady) return full('rebuild', 'native_session_unverified');
    if (!runtimeMatches) return full('rebuild', 'runtime_changed');
    if (checkpointObserved) return full('rebuild', 'native_checkpoint_observed');
    if (!narrative(previousWorkload)) return full('rebuild', 'workload_changed');
    if (!previousContext) return full('rebuild', 'previous_reply_unverified');
    const decision = planContext(messages, previousContext);
    return decision.compatible
        ? { action: 'append', reason: decision.reason, messagesToSend: decision.deltaMessages }
        : full('rebuild', decision.reason);
}

/** Safe to share: counts and enums only. Never returns prompt/reply text. */
export function describeCanonicalPlan(plan, messages) {
    return {
        action: plan.action, reason: plan.reason,
        canonicalMessages: messages.length, canonicalBytes: bytes(messages),
        plannedMessages: plan.messagesToSend.length,
        plannedBytes: bytes(plan.messagesToSend),
    };
}
