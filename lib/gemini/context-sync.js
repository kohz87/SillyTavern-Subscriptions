// Conservative synchronization between SillyTavern's assembled prompt and an
// AGY-owned conversation. Only hashes are retained; AGY owns its transcript.

import { createHash } from 'node:crypto';
import { contentToText } from '../common/messages.js';

const HASH_RE = /^[a-f0-9]{64}$/;
export const MAX_CONTEXT_MESSAGES = 10000;

function invalid(message) {
    return Object.assign(new Error(message), { httpStatus: 400 });
}

/** Stable JSON, including otherwise unknown request fields conservatively. */
export function stableJson(value, depth = 0) {
    if (depth > 100) throw invalid('Gemini session context is nested too deeply.');
    if (value === null || typeof value !== 'object') {
        if (typeof value === 'number' && !Number.isFinite(value)) throw invalid('Gemini session context contains a non-finite number.');
        if (['function', 'symbol', 'bigint'].includes(typeof value)) throw invalid('Gemini session context must contain JSON values.');
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) return `[${value.map((v) => stableJson(v, depth + 1) ?? 'null').join(',')}]`;
    return `{${Object.keys(value).sort().filter((key) => value[key] !== undefined)
        .map((key) => `${JSON.stringify(key)}:${stableJson(value[key], depth + 1)}`).join(',')}}`;
}

export function contextHash(value) {
    return createHash('sha256').update(typeof value === 'string' ? value : stableJson(value)).digest('hex');
}

export function validateMessages(messages) {
    if (!Array.isArray(messages) || messages.length === 0 || messages.length > MAX_CONTEXT_MESSAGES) {
        throw invalid(`Gemini sessions require between 1 and ${MAX_CONTEXT_MESSAGES} messages.`);
    }
    if (messages.some((m) => !m || typeof m !== 'object' || Array.isArray(m) || typeof m.role !== 'string')) {
        throw invalid('Gemini session messages must be message objects with a role.');
    }
    return messages;
}

function isTextAssistant(message) {
    if (message?.role !== 'assistant' || message.tool_calls?.length || message.function_call) return false;
    if (typeof message.content === 'string') return true;
    return Array.isArray(message.content) && message.content.every((p) => p?.type === 'text' && typeof p.text === 'string');
}

const SAFE_ROLES = new Set(['system', 'developer', 'user', 'assistant', 'tool', 'function', 'other']);

// Keep only hashed content, standard role labels and text lengths. Never
// store additional prompt text or expose arbitrary metadata in diagnostics.
function messageDetail(message) {
    return {
        role: SAFE_ROLES.has(message.role) ? message.role : 'other',
        contentHash: contextHash({ content: message.content }),
        textChars: contentToText(message.content).length,
    };
}

function isMessageDetail(value) {
    return !!value && SAFE_ROLES.has(value.role)
        && typeof value.contentHash === 'string' && HASH_RE.test(value.contentHash)
        && Number.isSafeInteger(value.textChars) && value.textChars >= 0;
}

function describeContextDifference(messages, previous) {
    const hashes = messages.map((m) => contextHash(stableJson(m)));
    const positions = new Map();
    hashes.forEach((hash, index) => { if (!positions.has(hash)) positions.set(hash, index); });
    const changes = [];
    let changedCount = 0;
    for (const [index, oldHash] of previous.messageHashes.entries()) {
        if (hashes[index] === oldHash) continue;
        changedCount++;
        if (changes.length >= 12) continue;
        const old = previous.messageDetails?.[index];
        const next = messages[index] ? messageDetail(messages[index]) : null;
        const matchedAt = positions.get(oldHash) ?? null;
        const kind = matchedAt !== null ? 'message_found_elsewhere'
            : !next ? 'missing_message'
            : !old ? 'unknown_previous'
            : old.role !== next.role ? 'role_changed'
            : old.contentHash === next.contentHash && old.role !== 'other' ? 'metadata_changed'
            : 'content_changed';
        changes.push({ index, kind, matchedAt, oldRole: old?.role ?? null,
            newRole: next?.role ?? null, oldChars: old?.textChars ?? null,
            newChars: next?.textChars ?? null });
    }
    const replyMatchIndices = [];
    for (let i = 0; i < messages.length && replyMatchIndices.length < 4; i++) {
        const m = messages[i];
        if (isTextAssistant(m) && contextHash(contentToText(m.content).trim()) === previous.replyHash) replyMatchIndices.push(i);
    }
    return { previousCount: previous.messageHashes.length, currentCount: messages.length,
        expectedReplyIndex: previous.messageHashes.length, replyMatchIndices, changedCount, changes,
        previousDetailsAvailable: !!previous.messageDetails };
}

/** Validate stored data before trusting it as an exact history checkpoint. */
export function isContextSnapshot(value) {
    return !!value && value.version === 1 && Array.isArray(value.messageHashes)
        && value.messageHashes.length > 0 && value.messageHashes.length <= MAX_CONTEXT_MESSAGES
        && value.messageHashes.every((s) => typeof s === 'string' && HASH_RE.test(s))
        && (value.messageDetails === undefined || (Array.isArray(value.messageDetails)
            && value.messageDetails.length === value.messageHashes.length
            && value.messageDetails.every(isMessageDetail)))
        && typeof value.replyHash === 'string' && HASH_RE.test(value.replyHash)
        && typeof value.resumable === 'boolean';
}

/**
 * Record the request accepted by AGY and the final assistant text delivered to
 * ST. Whitespace around the generated reply is ignored, matching the existing
 * history folder's trim(); every submitted history field is otherwise exact.
 * A prefill/continue request cannot be resumed with this append-only strategy.
 */
export function captureContext(messages, responseText) {
    validateMessages(messages);
    if (typeof responseText !== 'string') throw invalid('Gemini session reply must be text.');
    return {
        version: 1,
        messageHashes: messages.map((message) => contextHash(stableJson(message))),
        messageDetails: messages.map(messageDetail),
        replyHash: contextHash(responseText.trim()),
        resumable: messages.at(-1)?.role !== 'assistant' && responseText.trim().length > 0,
    };
}

/**
 * Reuse requires the complete previous request, its delivered assistant reply,
 * and at least one new instruction, in that order. A matching short prefix is
 * insufficient: hiding, a swipe, rewritten state, or a summary starts over.
 */
export function planContext(messages, previousContext) {
    validateMessages(messages);
    const incompatible = (reason) => ({ compatible: false, reason, deltaMessages: messages,
        ...(['history_changed', 'history_shortened_or_regenerated', 'assistant_changed'].includes(reason)
            ? { difference: describeContextDifference(messages, previousContext) } : {}) });
    if (!isContextSnapshot(previousContext)) return incompatible('missing_context');
    if (!previousContext.resumable) return incompatible('previous_continuation');
    if (messages.at(-1)?.role === 'assistant') return incompatible('assistant_prefill');
    const count = previousContext.messageHashes.length;
    if (messages.length < count + 2) return incompatible('history_shortened_or_regenerated');
    for (let i = 0; i < count; i++) {
        if (contextHash(stableJson(messages[i])) !== previousContext.messageHashes[i]) return incompatible('history_changed');
    }
    const reply = messages[count];
    if (!isTextAssistant(reply) || contextHash(contentToText(reply.content).trim()) !== previousContext.replyHash) {
        return incompatible('assistant_changed');
    }
    const deltaMessages = messages.slice(count + 1);
    const last = deltaMessages.at(-1);
    if (!['user', 'system', 'developer', 'tool'].includes(last?.role)
        || !deltaMessages.some((m) => ['user', 'system', 'developer', 'tool'].includes(m.role) && contentToText(m.content).trim())) {
        return incompatible('no_new_instruction');
    }
    return { compatible: true, reason: 'append_only', deltaMessages };
}
