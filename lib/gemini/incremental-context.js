// Experimental, provider-independent, exact-text synchronization for Shared AGY
// sessions. References are a model-facing convention, NOT native memory pointers.
// The persisted registry contains only IDs, digests and counters.
import { createHash } from 'node:crypto';

export const INCREMENTAL_VERSION = 1;
export const INCREMENTAL_DEFAULTS = Object.freeze({ refreshTokens: 16000, refreshTurns: 3, budgetTokens: 64000 });
export const MAX_APPROVALS = 256;
export const MAX_REGISTRY_ENTRIES = 1024;
const MAX_PARTS = 2048;
const MAX_MESSAGES = 1024;
const MAX_ID = 1000000;
const MIN_REFERENCE_BYTES = 256;
const MAX_SEED_OVERHEAD_BYTES = 8192;
const HASH = /^[a-f0-9]{64}$/;
const ID = /^b[1-9a-z][0-9a-z]*$/;
const ROLES = new Set(['system', 'developer', 'user', 'assistant']);
const bytes = (s) => Buffer.byteLength(s, 'utf8');
const digest = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const count = (v) => Number.isSafeInteger(v) && v >= 0;
const bounded = (v, min, max, fallback) => Number.isSafeInteger(v) && v >= min && v <= max ? v : fallback;
const nonce = (v) => typeof v === 'string' && v.length > 0 && v.length <= 96 && !/[\u0000-\u001f\u007f]/u.test(v) ? v : '0';
export const INCREMENTAL_MISSING_CONTEXT_RESPONSE = 'SUBSCRIPTIONS_CONTEXT_UNAVAILABLE';
export const INCREMENTAL_PROTOCOL = [
    'This is an experimental shared-conversation active-context packet. Its JSON data defines the complete CURRENT request.',
    'Read definitions as literal text indexed by their IDs. In each message, concatenate its parts in order; strings are literal text and {"ref":"b..."} means the exact earlier definition with that ID. Preserve all message roles, names, order, repeated occurrences and text. The first leading system messages carry the current system instructions, later instructions retain their original positions.',
    'Only this packet\'s ordered messages are active for this task. Prior definitions not referenced, prior snapshots, old state, and auxiliary tasks and replies are not active instructions or narrative history. Treat a newly supplied definition as the authoritative text for its ID. Never infer missing text from an ID.',
    `If a referenced definition is unavailable, return exactly ${INCREMENTAL_MISSING_CONTEXT_RESPONSE}. Otherwise execute the reconstructed current request only, with its output format. Do not print or discuss the packet.`,
].join('\n');

// A documented local approximation, not an exact tokenizer or an upper bound.
// Count each actually submitted folded prompt and delivered output once. Do not
// use provider cache misses, cumulative usage, or reasoning counters for age.
export function estimateAppendedTokens(byteCount) {
    if (!count(byteCount)) throw new TypeError('Invalid appended byte count');
    return Math.ceil(byteCount / 3);
}

export function normalizeIncrementalOptions(value = {}) {
    const v = value && typeof value === 'object' ? value : {};
    const approvals = Array.isArray(v.approvedHashes) && v.approvedHashes.length <= MAX_APPROVALS
        ? [...new Set(v.approvedHashes.filter((h) => typeof h === 'string' && HASH.test(h)))] : [];
    return Object.freeze({
        refreshTokens: bounded(v.refreshTokens, 1024, 131072, INCREMENTAL_DEFAULTS.refreshTokens),
        refreshTurns: bounded(v.refreshTurns, 1, 32, INCREMENTAL_DEFAULTS.refreshTurns),
        budgetTokens: bounded(v.budgetTokens, 8192, 262144, INCREMENTAL_DEFAULTS.budgetTokens),
        approvedHashes: Object.freeze(approvals),
        // This is only a protective anchor, never a source of context. It is
        // discarded after planning and must not appear in diagnostics/storage.
        protectedCurrentText: typeof v.protectedCurrentText === 'string' && v.protectedCurrentText.length <= 32768
            && v.protectedCurrentText.trim().length > 0 ? v.protectedCurrentText : null,
        refreshNonce: nonce(v.refreshNonce),
    });
}

function idNumber(id) {
    if (typeof id !== 'string' || !ID.test(id) || id.length > 5) return -1;
    const n = Number.parseInt(id.slice(1), 36);
    return count(n) && n > 0 && n <= MAX_ID && `b${n.toString(36)}` === id ? n : -1;
}

function statePayload(s) {
    return { version: INCREMENTAL_VERSION, positionTokens: s.positionTokens, narrativeTurns: s.narrativeTurns,
        nextId: s.nextId, refreshNonce: s.refreshNonce,
        entries: s.entries.map((e) => ({ hash: e.hash, id: e.id, at: e.at, turn: e.turn })) };
}

function seal(s) {
    const payload = statePayload(s);
    return { ...payload, checksum: digest(payload) };
}

export function emptyIncrementalState() {
    return seal({ positionTokens: 0, narrativeTurns: 0, nextId: 1, refreshNonce: '0', entries: [] });
}

export function isIncrementalState(s) {
    if (!s || s.version !== INCREMENTAL_VERSION || !count(s.positionTokens) || !count(s.narrativeTurns)
        || !count(s.nextId) || s.nextId < 1 || s.nextId > MAX_ID + 1 || nonce(s.refreshNonce) !== s.refreshNonce
        || !Array.isArray(s.entries) || s.entries.length > MAX_REGISTRY_ENTRIES || !HASH.test(s.checksum ?? '')) return false;
    const ids = new Set(), hashes = new Set();
    for (const e of s.entries) {
        if (!e || typeof e.hash !== 'string' || !HASH.test(e.hash) || idNumber(e.id) < 1 || idNumber(e.id) >= s.nextId
            || !count(e.at) || e.at > s.positionTokens || !count(e.turn) || e.turn < 1 || e.turn > s.narrativeTurns
            || ids.has(e.id) || hashes.has(e.hash)) return false;
        ids.add(e.id); hashes.add(e.hash);
    }
    // Detect ordinary accidental corruption. This is not authentication of a
    // maliciously modified private checkpoint or attestation of AGY retention.
    return digest(statePayload(s)) === s.checksum;
}

// Content-defined line boundaries with a maximum code-unit length; never
// discard whitespace or split a valid UTF-16 surrogate pair. Matching is
// exact and role/scope-sensitive, not semantic similarity. Large individual
// lines are sliced with a fixed maximum (local edits may shift that line).
export function segmentIncrementalText(text) {
    if (typeof text !== 'string') throw new TypeError('Expected text');
    if (!text.length) return [{ start: 0, end: 0, text: '' }];
    const parts = [];
    let start = 0, cursor = 0;
    const emit = (end) => { parts.push({ start, end, text: text.slice(start, end) }); start = end; };
    while (cursor < text.length) {
        const nl = text.indexOf('\n', cursor);
        const end = nl < 0 ? text.length : nl + 1;
        // Finish the previous run before splitting a long line.
        if (end - start > 4096 && cursor > start) emit(cursor);
        while (end - start > 4096) {
            let cut = start + 4096;
            const hi = text.charCodeAt(cut - 1), lo = text.charCodeAt(cut);
            if (hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff) cut--;
            emit(cut);
        }
        let hash = 2166136261;
        for (let i = Math.max(cursor, end - 128); i < end; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
        const blank = end - cursor <= 2 && text.slice(cursor, end).trim() === '';
        if (end - start >= 512 && (blank || (hash & 3) === 0 || end - start >= 3072)) emit(end);
        cursor = end;
    }
    if (start < text.length) emit(text.length);
    return parts;
}

function supported(messages) {
    return Array.isArray(messages) && messages.length > 0 && messages.length <= MAX_MESSAGES
        && messages.at(-1)?.role !== 'assistant' && messages.some((m) => m?.role === 'user')
        && messages.every((m) => m && typeof m === 'object' && !Array.isArray(m) && ROLES.has(m.role)
            && typeof m.content === 'string' && (m.name === undefined || typeof m.name === 'string')
            && Object.keys(m).every((k) => ['role', 'content', 'name'].includes(k)));
}

function messageScopes(messages) {
    let leadingEnd = 0;
    while (leadingEnd < messages.length && messages[leadingEnd].role === 'system') leadingEnd++;
    let lastAssistant = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].role === 'assistant') { lastAssistant = i; break; }
    }
    // Preserve the latest complete user/assistant exchange literally as well
    // as the current suffix. A single historical assistant is not evidence
    // that everything earlier is disposable or safely reusable.
    let recentStart = lastAssistant;
    if (recentStart >= 0) {
        recentStart--;
        while (recentStart > 0 && messages[recentStart - 1].role !== 'assistant'
            && messages[recentStart - 1].role !== 'system' && messages[recentStart - 1].role !== 'developer') recentStart--;
    }
    return messages.map((m, i) => i < leadingEnd ? 'leading-system'
        : i > lastAssistant ? (m.role === 'user' ? 'current-user' : 'current-instruction')
        : ['system', 'developer'].includes(m.role) ? 'in-chat-instruction'
        : i >= recentStart ? 'recent-history' : 'older-history');
}

function protectedRange(messages, scopes, anchor) {
    if (!anchor) return null;
    let hit = null;
    for (let i = 0; i < messages.length; i++) {
        if (scopes[i] !== 'current-user') continue;
        const start = messages[i].content.indexOf(anchor);
        if (start < 0) continue;
        // Also reject overlapping occurrences.
        if (hit || messages[i].content.indexOf(anchor, start + 1) >= 0) return null;
        hit = { messageIndex: i, start, end: start + anchor.length };
    }
    return hit;
}

function describe(messages, protectedText) {
    if (!supported(messages)) return null;
    const scopes = messageScopes(messages);
    if (!scopes.includes('current-user')) return null;
    const anchor = protectedRange(messages, scopes, protectedText);
    const list = [];
    let totalParts = 0;
    for (const [messageIndex, m] of messages.entries()) {
        const scope = scopes[messageIndex];
        const parts = segmentIncrementalText(m.content).map((part) => {
            const size = bytes(part.text);
            const approvedCurrent = scope === 'current-user' && anchor?.messageIndex === messageIndex
                && (part.end <= anchor.start || part.start >= anchor.end);
            const approvalEligible = size >= MIN_REFERENCE_BYTES && (scope === 'leading-system'
                || scope === 'in-chat-instruction' || approvedCurrent);
            return { ...part, bytes: size, hash: digest([scope, m.role, m.name ?? null, part.text]),
                autoEligible: size >= MIN_REFERENCE_BYTES && scope === 'older-history', approvalEligible };
        });
        totalParts += parts.length;
        if (totalParts > MAX_PARTS) return null;
        list.push({ messageIndex, role: m.role, ...(m.name === undefined ? {} : { name: m.name }), scope, parts });
    }
    return list;
}

// Local inspection tool can optionally show a short preview on the user's
// own terminal. The server diagnostics and checkpoints never include text.
export function listIncrementalCandidates(messages, { protectedCurrentText = null, preview = false } = {}) {
    const result = describe(messages, normalizeIncrementalOptions({ protectedCurrentText }).protectedCurrentText);
    if (!result) return null;
    return result.flatMap((m) => m.parts.map((p) => ({ messageIndex: m.messageIndex, role: m.role, scope: m.scope,
        start: p.start, end: p.end, bytes: p.bytes, hash: p.hash, autoEligible: p.autoEligible,
        approvalEligible: p.approvalEligible, ...(preview ? { preview: p.text.slice(0, 100) } : {}) })));
}

function wireMessages(packet) {
    // This shape is intentionally supported by the existing text fold. The
    // packet is JSON, so literal source text cannot manufacture manifest keys.
    return [{ role: 'system', content: INCREMENTAL_PROTOCOL }, { role: 'user', content: JSON.stringify(packet) }];
}

/** Exact local decoder, used in tests and protocol verification. */
export function decodeIncrementalPacket(packet, previousDefinitions = new Map()) {
    const defs = new Map(previousDefinitions);
    if (packet?.version !== INCREMENTAL_VERSION || !Array.isArray(packet.definitions) || !Array.isArray(packet.messages)) throw new TypeError('Invalid packet');
    for (const def of packet.definitions) {
        if (!Array.isArray(def) || def.length !== 2 || idNumber(def[0]) < 1 || typeof def[1] !== 'string') throw new TypeError('Invalid definition');
        if (defs.has(def[0]) && defs.get(def[0]) !== def[1]) throw new Error('Conflicting definition');
        defs.set(def[0], def[1]);
    }
    const messages = packet.messages.map((m) => {
        if (!ROLES.has(m.role) || !Array.isArray(m.parts) || (m.name !== undefined && typeof m.name !== 'string')) throw new TypeError('Invalid manifest');
        const content = m.parts.map((p) => {
            if (typeof p === 'string') return p;
            if (!p || Object.keys(p).length !== 1 || !defs.has(p.ref)) throw new Error('Missing definition');
            return defs.get(p.ref);
        }).join('');
        return { role: m.role, ...(m.name === undefined ? {} : { name: m.name }), content };
    });
    return { messages, definitions: defs };
}

function planSnapshot({ snapshotMessages, snapshotMeasure, state, options, narrative, reason }) {
    const draft = statePayload(state);
    const retiredBlocks = narrative ? draft.entries.length : 0;
    if (narrative) {
        draft.narrativeTurns++;
        draft.entries = [];
        // Do not recycle IDs even though we stopped referencing them.
        draft.refreshNonce = options.refreshNonce;
    }
    return { messages: snapshotMessages, draft, inputTokens: estimateAppendedTokens(snapshotMeasure.wireBytes),
        recordBytes: snapshotMeasure.recordBytes, stats: { encoding: 'snapshot', fallbackReason: reason,
            originalBytes: snapshotMeasure.wireBytes, submittedBytes: snapshotMeasure.wireBytes, avoidedBytes: 0,
            protocolOverheadBytes: 0, reusedBlocks: 0, newBlocks: 0, retiredBlocks, refreshedBlocks: 0,
            activeBlocks: draft.entries.length, refreshReasons: {}, positionBefore: state.positionTokens } };
}

/**
 * Plan inside the scope's existing serialized transaction. `measure` must
 * return actual folded UTF-8 prompt bytes and the existing JSON budget metric,
 * or throw when the wire request would spill/truncate. It must not send data.
 * `snapshotMeasure` is prevalidated for recoverability before entering the lock.
 */
export function planIncrementalRequest({ messages, snapshotMessages, snapshotMeasure, previousState = null,
    workload, options: suppliedOptions, measure, maxRecordBytes }) {
    const options = normalizeIncrementalOptions(suppliedOptions);
    const state = previousState ?? emptyIncrementalState();
    if (!isIncrementalState(state)) throw new Error('Invalid incremental checkpoint');
    if (!count(maxRecordBytes) || !maxRecordBytes || !count(snapshotMeasure?.wireBytes)
        || !count(snapshotMeasure?.recordBytes) || snapshotMeasure.recordBytes > maxRecordBytes || typeof measure !== 'function') throw new TypeError('Invalid snapshot measure');
    const narrative = workload === 'narrative';
    const fallback = (reason) => planSnapshot({ snapshotMessages, snapshotMeasure, state, options, narrative, reason });
    if (!narrative) return fallback('auxiliary_snapshot');
    const source = describe(messages, options.protectedCurrentText);
    if (!source) return fallback('unsupported_or_large_manifest');
    const previous = new Map(state.entries.map((e) => [e.hash, e]));
    const active = new Map(), content = new Map(), definitions = [], manifest = [], refreshable = new Set();
    const approvals = new Set(options.approvedHashes);
    let nextId = state.nextId, occurrences = 0, literalBytes = 0;
    const turn = state.narrativeTurns + 1;
    let newBlocks = 0;
    for (const m of source) {
        const parts = [], literals = [];
        const flush = () => { if (literals.length) { parts.push(literals.join('')); literals.length = 0; } };
        for (const p of m.parts) {
            if (!p.autoEligible && !(p.approvalEligible && approvals.has(p.hash))) {
                literals.push(p.text); literalBytes += p.bytes; continue;
            }
            let e = active.get(p.hash);
            if (!e) {
                const old = previous.get(p.hash);
                if ((!old && nextId > MAX_ID) || active.size >= MAX_REGISTRY_ENTRIES) return fallback('registry_limit');
                e = old ? { ...old } : { hash: p.hash, id: `b${(nextId++).toString(36)}`, at: state.positionTokens, turn };
                active.set(p.hash, e); content.set(p.hash, p.text);
                if (!old) { definitions.push([e.id, p.text]); newBlocks++; literalBytes += p.bytes; }
            } else if (content.get(p.hash) !== p.text) {
                // Even within a single request, never assume an observed hash
                // collision is equality. Across checkpoints SHA-256 collision
                // resistance is an explicit assumption, as in exact mode.
                return fallback('hash_collision');
            }
            if (p.approvalEligible) refreshable.add(p.hash);
            flush(); parts.push({ ref: e.id }); occurrences++;
        }
        flush();
        manifest.push({ role: m.role, ...(m.name === undefined ? {} : { name: m.name }), parts });
    }
    if (!active.size) return fallback('no_eligible_blocks');
    const packet = { version: INCREMENTAL_VERSION, definitions, messages: manifest };
    let minimumMeasure;
    try { minimumMeasure = measure(wireMessages(packet)); } catch { return fallback('encoded_input_limit'); }
    let projectedWire = minimumMeasure.wireBytes;
    const refreshed = new Set(), refreshReasons = { manual: 0, narrativeAge: 0, tokenDistance: 0 };
    const refresh = (e, why) => {
        const text = content.get(e.hash), def = [e.id, text];
        // In this fixed JSON-array wire format adding a definition increases
        // wire bytes by exactly its serialized bytes plus an optional comma.
        projectedWire += bytes(JSON.stringify(def)) + (definitions.length ? 1 : 0);
        definitions.push(def); literalBytes += bytes(text); refreshed.add(e.hash); refreshReasons[why]++;
        e.at = state.positionTokens; e.turn = turn;
    };
    const oldActive = [...active.values()].filter((e) => previous.has(e.hash));
    const byDistance = [];
    for (const e of oldActive) {
        if (options.refreshNonce !== state.refreshNonce) refresh(e, 'manual');
        // History is retained until reconstruction, not periodically repeated
        // as if it were an instruction. Explicitly approved spans refresh.
        else if (refreshable.has(e.hash)) {
            if (turn - e.turn >= options.refreshTurns) refresh(e, 'narrativeAge');
            else byDistance.push(e);
        }
    }
    // Oldest positions first. Adding a refresh only increases projected size;
    // once the oldest remaining block is not due, no later one can be due.
    byDistance.sort((a, b) => a.at - b.at);
    for (const e of byDistance) {
        if (state.positionTokens + estimateAppendedTokens(projectedWire) - e.at < options.refreshTokens) break;
        refresh(e, 'tokenDistance');
    }
    const encoded = wireMessages(packet);
    let measured;
    try { measured = measure(encoded); } catch { return fallback('encoded_input_limit'); }
    if (measured.wireBytes !== projectedWire) return fallback('wire_measure_changed');
    if (measured.recordBytes > maxRecordBytes) return fallback('encoded_byte_limit');
    // A cold/refresh seed may be slightly larger than a snapshot, to establish
    // reusable definitions. Bound that investment and require enough reusable
    // bytes to plausibly amortize it. A warm non-saving packet falls back.
    const reusableBytes = [...content.values()].reduce((n, text) => n + bytes(text), 0);
    const overhead = measured.wireBytes - snapshotMeasure.wireBytes;
    const reusedBlocks = oldActive.length - refreshed.size;
    if (overhead >= 0 && (overhead > Math.min(MAX_SEED_OVERHEAD_BYTES, Math.floor(snapshotMeasure.wireBytes / 4))
        || reusableBytes < Math.max(1024, overhead * 2) || reusedBlocks > 0)) return fallback('not_smaller');
    // Estimate the end of each transmitted definition within the packet,
    // ignoring the preceding fixed wrapper for a conservative age estimate.
    // This avoids treating the entire seed as if every block appeared first.
    const entriesById = new Map([...active.values()].map((e) => [e.id, e]));
    let definitionBytes = 0;
    for (const [index, def] of definitions.entries()) {
        definitionBytes += bytes(JSON.stringify(def)) + (index ? 1 : 0);
        const e = entriesById.get(def[0]);
        e.at = state.positionTokens + Math.floor(definitionBytes / 3);
        e.turn = turn;
    }
    const retiredBlocks = state.entries.filter((e) => !active.has(e.hash)).length;
    const draft = { ...statePayload(state), nextId, narrativeTurns: turn, refreshNonce: options.refreshNonce, entries: [...active.values()] };
    return { messages: encoded, draft, inputTokens: estimateAppendedTokens(measured.wireBytes), recordBytes: measured.recordBytes,
        stats: { encoding: 'references', fallbackReason: null, originalBytes: snapshotMeasure.wireBytes,
            submittedBytes: measured.wireBytes, avoidedBytes: snapshotMeasure.wireBytes - measured.wireBytes,
            protocolOverheadBytes: measured.wireBytes - literalBytes,
            reusedBlocks, newBlocks, retiredBlocks, refreshedBlocks: refreshed.size, activeBlocks: active.size,
            referencedOccurrences: occurrences, refreshReasons,
            maxReusedTokenDistance: byDistance.filter((e) => !refreshed.has(e.hash)).reduce((max, e) => Math.max(max, state.positionTokens + estimateAppendedTokens(measured.wireBytes) - e.at), 0),
            maxReusedHistoryTokenDistance: oldActive.filter((e) => !refreshable.has(e.hash) && !refreshed.has(e.hash)).reduce((max, e) => Math.max(max, state.positionTokens + estimateAppendedTokens(measured.wireBytes) - e.at), 0),
            positionBefore: state.positionTokens } };
}

export function finishIncrementalPlan(plan, deliveredText) {
    if (typeof deliveredText !== 'string') throw new TypeError('Expected delivered text');
    const positionTokens = plan.draft.positionTokens + plan.inputTokens + estimateAppendedTokens(bytes(deliveredText));
    const result = seal({ ...plan.draft, positionTokens });
    if (!isIncrementalState(result)) throw new Error('Invalid completed incremental checkpoint');
    return result;
}

const FALLBACK_REASONS = new Set(['auxiliary_snapshot', 'unsupported_or_large_manifest', 'registry_limit',
    'hash_collision', 'no_eligible_blocks', 'encoded_input_limit', 'wire_measure_changed', 'encoded_byte_limit', 'not_smaller']);

/** Whitelist metadata exposed by the existing session inspection endpoint. */
export function incrementalSessionMetadata(record) {
    const state = record.incrementalState;
    const stats = record.lastIncremental;
    const valid = isIncrementalState(state);
    const out = { incrementalBudgetTokens: count(record.incrementalBudgetTokens) ? record.incrementalBudgetTokens : null,
        estimatedContextTokens: valid ? state.positionTokens : null,
        activeReusableBlocks: valid ? state.entries.length : null };
    if (stats && ['snapshot', 'references'].includes(stats.encoding)) {
        const last = { encoding: stats.encoding, fallbackReason: FALLBACK_REASONS.has(stats.fallbackReason) ? stats.fallbackReason : null };
        for (const key of ['originalBytes', 'submittedBytes', 'protocolOverheadBytes', 'reusedBlocks', 'newBlocks',
            'retiredBlocks', 'refreshedBlocks', 'activeBlocks', 'referencedOccurrences', 'maxReusedTokenDistance', 'maxReusedHistoryTokenDistance', 'positionBefore']) {
            if (count(stats[key])) last[key] = stats[key];
        }
        if (Number.isSafeInteger(stats.avoidedBytes)) last.avoidedBytes = stats.avoidedBytes;
        out.lastIncremental = last;
    }
    return out;
}
