// These finite decisions are shared by production and the exhaustive proof
// harness. Input validation and provider/filesystem behavior remain separate.
export function sessionAction({ mode, present, ready, expired, runtimeMatches, contextMatches }) {
    if (present && ready && !expired && runtimeMatches && contextMatches) return 'resume';
    return mode === 'persistent' && present ? 'reject' : 'new';
}

export function completionDiscardReason({ stopped, finalResponseMatches, complete, hasConversationId, prefill, hasResponse, responseMatches }) {
    if (stopped) return 'stop_sequence';
    if (!finalResponseMatches) return 'terminal_response_changed';
    if (!complete) return 'incomplete_result';
    if (!hasConversationId) return 'conversation_id_missing';
    if (prefill) return 'assistant_prefill';
    return hasResponse && responseMatches ? null : 'delivered_response_changed';
}
