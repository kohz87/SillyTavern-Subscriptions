// Plugin-owned checkpoints for native AGY conversation resumption. This module
// never opens AGY's own databases. Retention/reset removes mappings only.

import { randomUUID } from 'node:crypto';
import {
    closeSync, chmodSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync,
    readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { runtimeDir } from '../common/runtime.js';
import { abortError } from '../common/abort.js';
import { captureContext, contextHash, isContextSnapshot, planContext, stableJson, validateMessages } from './context-sync.js';
import { sessionAction } from './session-policy.js';
import { planExactNarrative } from './exact-narrative.js';
import { recordNarrativeCapture } from './narrative-capture.js';
import { validateStableCoreSnapshot } from './stable-core-snapshot.js';
import { PARTITIONED_POLICY, validatePartitionedSnapshot, partitionedAgentHash } from './partitioned-snapshot.js';
import { SHARED_SESSION_TTL_MS, sharedRequestBytes, sharedRequestMessages, sharedSessionLimits, validateSharedRequest } from './shared-context.js';

const VERSION = 1;
const KEY_RE = /^[a-f0-9]{64}$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const AGENT_RE = /^st-subscriptions-session-[a-f0-9]{16}-[a-f0-9]{12}$/;
const USAGE_KEYS = ['input_tokens', 'output_tokens', 'thinking_tokens', 'cache_read_tokens', 'total_tokens'];
const USAGE_SOURCES = new Set(['steps', 'cumulative', 'cumulative-delta', 'unavailable']);
const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_RECORD_BYTES = 2 * 1024 * 1024;

// Shared across manager instances in this server process. Distinct conversations
// can run concurrently; requests/reset for the same identity are serialized.
const queues = new Map();

function error(message, httpStatus = 400, code) {
    return Object.assign(new Error(message), { httpStatus, ...(code ? { code } : {}) });
}

function throwIfAborted(signal) {
    if (signal?.aborted) throw abortError();
}

function waitFor(promise, signal) {
    if (!signal) return promise;
    if (signal.aborted) return Promise.reject(abortError());
    return new Promise((resolveWait, reject) => {
        const abort = () => { cleanup(); reject(abortError()); };
        const cleanup = () => signal.removeEventListener('abort', abort);
        signal.addEventListener('abort', abort, { once: true });
        promise.then((value) => { cleanup(); resolveWait(value); }, (err) => { cleanup(); reject(err); });
    });
}

async function serialized(key, signal, fn) {
    const previous = queues.get(key) ?? Promise.resolve();
    let release;
    const gate = new Promise((r) => { release = r; });
    const tail = previous.catch(() => {}).then(() => gate);
    queues.set(key, tail);
    try {
        await waitFor(previous, signal);
        throwIfAborted(signal);
        return await fn();
    } finally {
        release();
        // If an aborted waiter has a predecessor still working, leave its tail
        // installed until it resolves. A new request must still wait for it.
        void tail.finally(() => { if (queues.get(key) === tail) queues.delete(key); });
    }
}

function identityPart(value, name, limit) {
    if (typeof value !== 'string' || !value.trim() || value.length > limit) {
        throw error(`Gemini sessions require an explicit ${name} (1–${limit} characters).`);
    }
    return value;
}

/** Strict workloads are isolated; explicit Shared mode joins workloads within one chat/epoch. */
export function geminiSessionKey(identity) {
    const sessionId = identityPart(identity?.sessionId, 'session ID', 2048);
    const workload = identityPart(identity?.workload, 'workload', 96);
    const epoch = identity?.sessionEpoch ?? 0;
    if (!(typeof epoch === 'string' && epoch.length <= 128)
        && !(Number.isSafeInteger(epoch) && epoch >= 0)) throw error('Invalid Gemini session reset epoch.');
    return contextHash(stableJson(identity?.sessionMode === 'shared'
        ? { namespace: 'agy-shared-v1', sessionId, sessionEpoch: String(epoch) }
        : { sessionId, workload, sessionEpoch: String(epoch) }));
}

// Pool selection is opt-in and orthogonal to the established Shared Snapshot
// context policy. Only the server's existing runtime fingerprint selects a lane.
function poolEnabled(identity) {
    const value = identity?.sessionPool;
    if (value !== undefined && typeof value !== 'boolean') throw error('Invalid Gemini session pool flag.');
    if (value === true && identity?.sessionMode !== 'shared') throw error('Gemini session pooling requires Shared mode.');
    return value === true;
}

function poolLaneKey(group, signature) {
    return contextHash(stableJson({ namespace: 'agy-shared-pool-v1', group, signature }));
}

function validRuntimeLabel(value) {
    return value === null || (typeof value === 'string' && value.length > 0 && value.length <= 256
        && !/[\u0000-\u001f\u007f]/u.test(value));
}

function usageSnapshot(usage) {
    if (!usage || typeof usage !== 'object') return null;
    const out = {};
    for (const key of USAGE_KEYS) {
        const n = usage[key];
        if (n !== undefined) {
            if (!Number.isSafeInteger(n) || n < 0) throw error(`Invalid AGY usage counter: ${key}.`, 502);
            out[key] = n;
        }
    }
    return Object.keys(out).length ? out : null;
}

function validStepIndex(index) {
    return index === null || (Number.isSafeInteger(index) && index >= 0);
}

function turnUsageSnapshot(usage) {
    if (usage === null || usage === undefined) return null;
    const count = (n) => Number.isSafeInteger(n) && n >= 0;
    if (!usage || typeof usage !== 'object' || !count(usage.prompt_tokens)
        || !count(usage.completion_tokens) || !count(usage.total_tokens)
        || usage.total_tokens !== usage.prompt_tokens + usage.completion_tokens) {
        throw error('Invalid per-turn Gemini usage.', 502);
    }
    const out = { prompt_tokens: usage.prompt_tokens, completion_tokens: usage.completion_tokens, total_tokens: usage.total_tokens };
    const cached = usage.prompt_tokens_details?.cached_tokens;
    if (cached !== undefined) {
        if (!count(cached) || cached > out.prompt_tokens) throw error('Invalid per-turn Gemini cache usage.', 502);
        out.prompt_tokens_details = { cached_tokens: cached };
    }
    const thinking = usage.completion_tokens_details?.reasoning_tokens;
    if (thinking !== undefined) {
        if (!count(thinking) || thinking > out.completion_tokens) throw error('Invalid per-turn Gemini reasoning usage.', 502);
        out.completion_tokens_details = { reasoning_tokens: thinking };
    }
    return out;
}

function positive(value, fallback) {
    return Number.isFinite(value) && value > 0 ? value : fallback;
}

function freezeJson(value) {
    if (value && typeof value === 'object') {
        Object.values(value).forEach(freezeJson);
        Object.freeze(value);
    }
    return value;
}

/**
 * One mapping file per identity. The supported deployment has one SillyTavern
 * server process owning this runtime directory; process-local queues cover all
 * requests to its listener and plugin routes.
 */
export class GeminiSessionManager {
    constructor({ directory, maxSessions = 200, retentionMs = DEFAULT_RETENTION_MS, now = Date.now } = {}) {
        this.directory = resolve(directory ?? runtimeDir('gemini-sessions'));
        this.maxSessions = Math.max(1, Math.floor(positive(maxSessions, 200)));
        this.retentionMs = positive(retentionMs, DEFAULT_RETENTION_MS);
        this.now = now;
    }

    #queueKey(key) { return `${this.directory}:${key}`; }
    #path(key) { return join(this.directory, `${key}.json`); }

    #ensureDirectory() {
        mkdirSync(this.directory, { recursive: true, mode: 0o700 });
        chmodSync(this.directory, 0o700);
    }

    #read(key) {
        const path = this.#path(key);
        try {
            const stat = lstatSync(path);
            if (!stat.isFile() || stat.size > MAX_RECORD_BYTES) return { record: null, invalid: true };
            const r = JSON.parse(readFileSync(path, 'utf8'));
            if (!r || r.version !== VERSION || r.key !== key || !KEY_RE.test(r.fingerprint)
                || !['ready', 'inflight', 'invalid'].includes(r.state) || !AGENT_RE.test(r.agentName)
                || !Number.isFinite(r.createdAt) || !Number.isFinite(r.updatedAt) || !Number.isFinite(r.expiresAt)
                || !Number.isSafeInteger(r.turnCount) || r.turnCount < 0 || !validStepIndex(r.lastStepIndex)
                || (r.conversationId !== null && !ID_RE.test(r.conversationId))
                || (r.agentHash !== null && !KEY_RE.test(r.agentHash))
                || (r.state === 'ready' && (!r.conversationId || !r.agentHash || !isContextSnapshot(r.context)))) {
                return { record: null, invalid: true };
            }
            if (r.mode !== undefined && !['exact', 'shared'].includes(r.mode)) return { record: null, invalid: true };
            if (r.exactNarrative !== undefined && (r.exactNarrative !== true || r.mode !== 'shared'
                || !r.poolGroup || r.lastWorkload !== 'narrative')) return { record: null, invalid: true };
            if (r.partitionedPrefixHash !== undefined && (typeof r.partitionedPrefixHash !== 'string'
                || !KEY_RE.test(r.partitionedPrefixHash) || r.mode !== 'shared' || !r.poolGroup
                || r.lastWorkload !== 'narrative' || r.exactNarrative === true)) return { record: null, invalid: true };
            if (r.stableCoreSnapshot !== undefined && (r.stableCoreSnapshot !== true || r.partitionedPrefixHash === undefined)) return { record: null, invalid: true };
            if (r.mode === 'shared') {
                if (!Number.isSafeInteger(r.submittedBytes) || r.submittedBytes < 0
                    || typeof r.lastWorkload !== 'string' || !r.lastWorkload.trim() || r.lastWorkload.length > 96) {
                    return { record: null, invalid: true };
                }
                sharedSessionLimits({ maxTurns: r.maxTurns ?? null, contextBudgetBytes: r.contextBudgetBytes ?? null });
            }
            if (r.poolGroup !== undefined) {
                if (r.mode !== 'shared' || typeof r.poolGroup !== 'string' || !KEY_RE.test(r.poolGroup)
                    || typeof r.fingerprint !== 'string'
                    || key !== poolLaneKey(r.poolGroup, r.fingerprint)
                    || !validRuntimeLabel(r.runtimeModel) || !validRuntimeLabel(r.runtimeEffort)) {
                    return { record: null, invalid: true };
                }
            } else if (r.runtimeModel !== undefined || r.runtimeEffort !== undefined) {
                return { record: null, invalid: true };
            }
            if (r.usage !== null) {
                if (!r.usage || typeof r.usage !== 'object' || Array.isArray(r.usage)) return { record: null, invalid: true };
                usageSnapshot(r.usage);
            }
            if (!USAGE_SOURCES.has(r.usageSource) || !(r.usageWarning === null
                || typeof r.usageWarning === 'string' && r.usageWarning.length <= 256)) return { record: null, invalid: true };
            turnUsageSnapshot(r.lastUsage);
            return { record: r, invalid: false };
        } catch (err) {
            if (err?.code === 'ENOENT') return { record: null, invalid: false };
            if (err?.code === 'EACCES' || err?.code === 'EPERM') throw err;
            return { record: null, invalid: true };
        }
    }

    #write(key, record) {
        this.#ensureDirectory();
        const text = JSON.stringify(record);
        if (Buffer.byteLength(text) > MAX_RECORD_BYTES) throw error('Gemini session checkpoint is too large.', 413);
        const path = this.#path(key);
        const temp = join(this.directory, `${key}.${randomUUID()}.tmp`);
        let fd;
        try {
            fd = openSync(temp, 'wx', 0o600);
            writeFileSync(fd, text, 'utf8');
            fsyncSync(fd);
            closeSync(fd);
            fd = undefined;
            renameSync(temp, path);
        } finally {
            if (fd !== undefined) closeSync(fd);
            rmSync(temp, { force: true });
        }
    }

    #remove(key) { rmSync(this.#path(key), { force: true }); }

    #entries() {
        if (!existsSync(this.directory)) return [];
        return readdirSync(this.directory).filter((name) => /^[a-f0-9]{64}\.json$/.test(name))
            .map((name) => { const key = name.slice(0, -5); return { key, ...this.#read(key) }; });
    }

    #poolEntries(group) {
        return this.#entries().filter((entry) => entry.record?.poolGroup === group);
    }

    // All pool lanes use the same group queue. Reset cannot race any of them.
    #clearPool(group) {
        const entries = this.#poolEntries(group);
        for (const { key } of entries) this.#remove(key);
        // A pool-wide reset also prevents resurrection via legacy Shared.
        this.#remove(group);
        return entries.length;
    }

    #prune(currentKey, currentGroup = currentKey) {
        const time = this.now();
        // A different group's queued/inflight lanes must never be evicted.
        // The current group owns its lock; its inactive siblings may be
        // expired or evicted under the existing global LRU capacity bound.
        const busy = (entry) => {
            const group = entry.record?.poolGroup ?? entry.key;
            return group !== currentGroup && queues.has(this.#queueKey(group));
        };
        const entries = this.#entries();
        const remaining = [];
        for (const entry of entries) {
            if (entry.key === currentKey || busy(entry)) { remaining.push(entry); continue; }
            if (entry.invalid || !entry.record || entry.record.expiresAt <= time) this.#remove(entry.key);
            else remaining.push(entry);
        }
        // Leave space for a new identity, or retain the existing one's slot.
        const target = remaining.some((entry) => entry.key === currentKey) ? this.maxSessions : this.maxSessions - 1;
        const candidates = remaining.filter((entry) => entry.key !== currentKey && !busy(entry))
            .sort((a, b) => (a.record?.updatedAt ?? 0) - (b.record?.updatedAt ?? 0));
        while (remaining.length > target && candidates.length) {
            const oldest = candidates.shift();
            this.#remove(oldest.key);
            remaining.splice(remaining.indexOf(oldest), 1);
        }
        if (remaining.length > target) throw error('All Gemini session slots are busy. Try again after a turn finishes.', 503, 'gemini_sessions_busy');
    }

    #metadata(r) {
        return {
            mode: r.mode ?? 'exact',
            ...(r.poolGroup ? { poolLane: true, model: r.runtimeModel, effort: r.runtimeEffort } : {}),
            contextPolicy: r.partitionedPrefixHash !== undefined ? PARTITIONED_POLICY
                : r.exactNarrative === true ? 'verified-narrative-append' : r.mode === 'shared' ? 'request-snapshot' : 'exact-history',
            ...(r.mode === 'shared' ? { lastWorkload: r.lastWorkload, submittedBytes: r.submittedBytes,
                maxTurns: r.maxTurns, contextBudgetBytes: r.contextBudgetBytes } : {}),
            ...(r.stableCoreSnapshot === true ? { partitionVariant: 'stable-core' } : {}),
            state: r.state,
            conversationId: r.conversationId,
            agentName: r.agentName,
            agentHash: r.agentHash,
            createdAt: r.createdAt,
            updatedAt: r.updatedAt,
            expiresAt: r.expiresAt,
            turnCount: r.turnCount,
            lastAction: r.lastAction,
            lastReason: r.lastReason,
            lastStepIndex: r.lastStepIndex,
            cumulativeUsage: r.usage,
            lastUsage: r.lastUsage,
            usageSource: r.usageSource,
            usageWarning: r.usageWarning,
        };
    }

    /** Scoped diagnostics only; no identity, prompt, or system text is exposed. */
    inspect(identity) {
        const key = geminiSessionKey(identity);
        if (poolEnabled(identity)) {
            const lanes = this.#poolEntries(key).sort((a, b) => b.record.updatedAt - a.record.updatedAt || a.key.localeCompare(b.key))
                .map(({ record }) => ({ ...this.#metadata(record), expired: record.expiresAt <= this.now() }));
            return lanes.length ? { mode: 'shared', contextPolicy: 'request-snapshot', sessionPool: true, lanes } : null;
        }
        const { record } = this.#read(key);
        if (!record) return null;
        return { ...this.#metadata(record), expired: record.expiresAt <= this.now() };
    }

    /** Serialize reset after any currently running turn; never remove AGY history. */
    async reset(identity, { signal } = {}) {
        const key = geminiSessionKey(identity);
        const pooled = poolEnabled(identity);
        return serialized(this.#queueKey(key), signal, () => {
            if (pooled) {
                const legacy = this.#read(key).record;
                const count = this.#clearPool(key);
                return { reset: count > 0 || !!legacy, count, conversationId: null, agentName: null };
            }
            const { record } = this.#read(key);
            this.#remove(key);
            return { reset: !!record, conversationId: record?.conversationId ?? null, agentName: record?.agentName ?? null };
        });
    }

    /**
     * lease.deltaMessages is the frozen input selected for this request: the
     * full input on new exact sessions, exact deltas on exact resumes, and a
     * complete framed snapshot on every Shared request. commit() stages a
     * checkpoint; it is written only after the callback returns successfully.
     * Throwing, cancellation or returning without a commit invalidates it.
     */
    async withSession({ identity, mode = 'adaptive', fingerprint, messages, signal, retentionMs,
        resetRequest = false, maxTurns, contextBudgetBytes, runtimeModel = null, runtimeEffort = null, exactNarrative = false,
        verifyResumeAgent = null, partitionedSnapshot = false, stableCoreComponents = null }, run) {
        if (!['adaptive', 'persistent', 'shared'].includes(mode)) throw error('Unsupported Gemini session mode.');
        const shared = mode === 'shared';
        if (shared !== (identity?.sessionMode === 'shared')) throw error('Shared Gemini sessions require a matching explicit session mode in their identity.');
        if (shared && typeof resetRequest !== 'boolean') throw error('Shared Gemini session resetRequest must be a boolean.');
        const limits = shared ? sharedSessionLimits({ maxTurns, contextBudgetBytes }) : null;
        if (typeof run !== 'function') throw new TypeError('Gemini session callback is required.');
        if (verifyResumeAgent !== null && typeof verifyResumeAgent !== 'function') {
            throw new TypeError('Gemini resume-agent verifier must be a synchronous function.');
        }
        const group = geminiSessionKey(identity);
        const pooled = poolEnabled(identity);
        const workload = identity.workload;
        if (typeof exactNarrative !== 'boolean' || (exactNarrative && (!shared || !pooled || workload !== 'narrative'))) {
            throw error('Verified narrative append requires an explicit Shared Pool narrative request.');
        }
        if (typeof partitionedSnapshot !== 'boolean' || (partitionedSnapshot
            && (!shared || !pooled || workload !== 'narrative' || exactNarrative || verifyResumeAgent === null))) {
            throw error('Partitioned Snapshot requires an isolated Shared Pool narrative lane and local agent verification; it cannot be combined with Verified Append.');
        }
        const stableCoreSnapshot = stableCoreComponents !== null;
        if (stableCoreSnapshot && (!partitionedSnapshot || !Array.isArray(stableCoreComponents) || !stableCoreComponents.length)) {
            throw error('Stable Core requires explicit Partitioned Snapshot and a nonempty server-owned candidate list.');
        }
        if (typeof fingerprint !== 'string' || !fingerprint || fingerprint.length > 32768) throw error('Gemini session runtime fingerprint is required.');
        // A Snapshot conversation is never eligible for exact-history append,
        // even when model, effort, chat and all other settings are identical.
        const signature = stableCoreSnapshot ? contextHash({ policy: 'stable-core-snapshot-v1', fingerprint })
            : partitionedSnapshot ? contextHash({ policy: 'partitioned-snapshot-v1', fingerprint })
            : exactNarrative ? contextHash({ policy: 'verified-narrative-append-v1', fingerprint }) : contextHash(fingerprint);
        if (pooled && (!validRuntimeLabel(runtimeModel) || !validRuntimeLabel(runtimeEffort))) throw error('Invalid Gemini runtime label.');
        const key = pooled ? poolLaneKey(group, signature) : group;
        validateMessages(messages);
        // Snapshot at request submission, before it waits behind an earlier turn.
        const input = freezeJson(JSON.parse(stableJson(messages)));
        const sharedInput = shared ? freezeJson(sharedRequestMessages(input)) : null;
        const snapshotBytes = shared ? sharedRequestBytes(sharedInput) : 0;
        if (shared && snapshotBytes > limits.contextBudgetBytes) {
            throw error('The current Shared Gemini request exceeds the session input budget. Reduce the prompt or history before retrying.', 413, 'gemini_shared_request_too_large');
        }
        // Ordinary Shared and Verified Append retain their full-stdin
        // preflight. Explicit Partitioned Snapshot instead uses AGY's
        // documented system agent plus the complete remaining input.
        // Both existing byte ceilings and the complete JSON guard remain.
        const partition = partitionedSnapshot
            ? freezeJson(stableCoreSnapshot
                ? validateStableCoreSnapshot(input, { components: stableCoreComponents, contextBudgetBytes: limits.contextBudgetBytes })
                : validatePartitionedSnapshot(input, { contextBudgetBytes: limits.contextBudgetBytes })) : null;
        if (shared && !partition) validateSharedRequest(sharedInput);
        if (exactNarrative) validateSharedRequest(input);
        const ttl = positive(retentionMs, shared ? SHARED_SESSION_TTL_MS : this.retentionMs);
        return serialized(this.#queueKey(group), signal, async () => {
            // Validate the request before any reset. Explicit pool reset is
            // group-wide, even for a previously unseen runtime.
            if (pooled && resetRequest) this.#clearPool(group);
            const read = this.#read(key);
            const wrongGroup = !!read.record && (pooled ? read.record.poolGroup !== group : read.record.poolGroup !== undefined);
            const previous = wrongGroup ? null : read.record;
            const invalid = read.invalid || wrongGroup;
            const expired = !!previous && previous.expiresAt <= this.now();
            let reason = pooled && resetRequest ? 'requested_reset' : invalid ? 'invalid_checkpoint' : 'new_session';
            const fullMessages = partition ? partition.remainingMessages : shared && !exactNarrative ? sharedInput : input;
            const bootstrapBytes = partition ? partition.bootstrapBytes : shared ? sharedRequestBytes(fullMessages) : 0;
            let deltaMessages = fullMessages;
            let requestBytes = bootstrapBytes;
            let contextDiff = null;
            let contextMatches = false;
            if (previous) {
                if (previous.state === 'inflight') reason = 'interrupted_turn';
                else if (previous.state === 'invalid') reason = 'invalidated_turn';
                else if (expired) reason = 'expired';
                else if (previous.fingerprint !== signature) reason = 'runtime_changed';
                else if (shared) {
                    if (previous.mode !== 'shared' || (previous.exactNarrative === true) !== exactNarrative
                        || (previous.partitionedPrefixHash !== undefined) !== partitionedSnapshot
                        || (previous.stableCoreSnapshot === true) !== stableCoreSnapshot) reason = 'mode_changed';
                    else if (!previous.context.resumable) reason = 'previous_continuation';
                    else if (resetRequest) reason = 'requested_reset';
                    else if (previous.turnCount >= limits.maxTurns) reason = 'turn_limit';
                    else if ((exactNarrative || partition) && previous.lastStepIndex === null) reason = 'native_step_unverified';
                    else if (partition) {
                        if (previous.partitionedPrefixHash !== partition.prefixHash) reason = stableCoreSnapshot ? 'stable_core_changed' : 'leading_system_changed';
                        else if (previous.agentHash !== partitionedAgentHash(partition, previous.agentName)) reason = 'session_agent_missing_or_changed';
                        else if (previous.submittedBytes + partition.resumeBytes > limits.contextBudgetBytes) reason = 'context_budget';
                        else {
                            reason = stableCoreSnapshot ? 'stable_core_snapshot' : 'partitioned_snapshot';
                            requestBytes = partition.resumeBytes;
                            contextMatches = true;
                        }
                    }
                    else if (exactNarrative) {
                        const plan = planExactNarrative(input, previous.context);
                        reason = plan.reason;
                        if (plan.action === 'append') {
                            const deltaBytes = sharedRequestBytes(plan.messagesToSend);
                            if (previous.submittedBytes + deltaBytes > limits.contextBudgetBytes) reason = 'context_budget';
                            else {
                                validateSharedRequest(plan.messagesToSend);
                                deltaMessages = Object.freeze(plan.messagesToSend);
                                requestBytes = deltaBytes;
                                contextMatches = true;
                            }
                        }
                    }
                    else if (previous.submittedBytes + requestBytes > limits.contextBudgetBytes) reason = 'context_budget';
                    else { reason = 'shared_session'; contextMatches = true; }
                }
                else {
                    const context = planContext(input, previous.context);
                    reason = context.reason;
                    contextDiff = context.difference ?? null;
                    contextMatches = context.compatible;
                    if (contextMatches) deltaMessages = Object.freeze(context.deltaMessages);
                }
            }
            // The persisted mapping may outlive the local immutable agent.
            // Decide before writing inflight or starting a provider turn.
            // Snapshot/Adaptive can safely rebuild with the COMPLETE current
            // request; Persistent must reject instead of silently resetting.
            // This verifier is a trusted synchronous server dependency, never
            // a client flag or an assertion about the provider's remote state.
            if (contextMatches && previous?.state === 'ready' && !expired
                && previous.fingerprint === signature && verifyResumeAgent !== null
                && verifyResumeAgent(Object.freeze({ name: previous.agentName, hash: previous.agentHash })) !== true) {
                reason = 'session_agent_missing_or_changed';
                contextMatches = false;
                deltaMessages = fullMessages;
                requestBytes = bootstrapBytes;
            }
            const action = sessionAction({ mode, present: !!previous || invalid,
                ready: previous?.state === 'ready', expired,
                runtimeMatches: previous?.fingerprint === signature, contextMatches });
            if (action === 'reject') {
                throw error(`Gemini session cannot resume (${reason}). Reset this chat's session or select Adaptive mode to rebuild it.`, 409, 'gemini_session_context_changed');
            }
            throwIfAborted(signal);
            // Replacing one existing scope cannot increase registry capacity.
            // Avoid reading every unrelated transcript hash list on each turn;
            // lazy retention/capacity pruning is needed when adding a scope.
            if (!previous) this.#prune(key, group);
            const now = this.now();
            const agentName = action === 'resume' ? previous.agentName
                : `st-subscriptions-session-${key.slice(0, 16)}-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
            const pending = {
                version: VERSION, key, state: 'inflight', fingerprint: signature, agentName,
                mode: shared ? 'shared' : 'exact',
                ...(exactNarrative ? { exactNarrative: true } : {}),
                ...(partition ? { partitionedPrefixHash: partition.prefixHash } : {}),
                ...(stableCoreSnapshot ? { stableCoreSnapshot: true } : {}),
                ...(pooled ? { poolGroup: group, runtimeModel, runtimeEffort } : {}),
                ...(shared ? { ...limits, lastWorkload: workload,
                    submittedBytes: (action === 'resume' ? previous.submittedBytes : 0) + requestBytes } : {}),
                agentHash: action === 'resume' ? previous.agentHash : null,
                conversationId: action === 'resume' ? previous.conversationId : null,
                context: null, usage: action === 'resume' ? previous.usage : null,
                lastUsage: null, usageSource: 'unavailable', usageWarning: null,
                lastStepIndex: action === 'resume' ? previous.lastStepIndex : null,
                createdAt: action === 'resume' ? previous.createdAt : now,
                updatedAt: now, expiresAt: now + ttl,
                turnCount: action === 'resume' ? previous.turnCount : 0,
                lastAction: action, lastReason: reason,
            };
            // Persist uncertainty BEFORE AGY can append anything to its history.
            this.#write(key, pending);
            let staged = null;
            let capturedResponseText = null;
            let active = true;
            let discarded = false;
            let discardReason = null;
            const lease = {
                action, reason, agentName, agentHash: pending.agentHash, deltaMessages, contextDiff,
                mode: shared ? 'shared' : 'exact', contextPolicy: partition ? PARTITIONED_POLICY
                    : exactNarrative ? 'verified-narrative-append' : shared ? 'request-snapshot' : 'exact-history',
                ...(partition ? { partitionedSnapshot: partition } : {}),
                ...(stableCoreSnapshot ? { partitionVariant: 'stable-core' } : {}),
                ...(pooled ? { poolLane: true, model: runtimeModel, effort: runtimeEffort } : {}),
                ...(shared ? { workload, submittedRequestBytes: requestBytes } : {}),
                conversationId: pending.conversationId,
                previousUsage: pending.usage ? { ...pending.usage } : null,
                previousStepIndex: pending.lastStepIndex,
                get discardReason() { return discardReason; },
                discard: (why = 'incomplete_turn') => {
                    if (!active) throw error('Gemini session checkpoint has already been closed.', 500);
                    discarded = true;
                    staged = null;
                    discardReason = typeof why === 'string' ? why.slice(0, 128) : 'incomplete_turn';
                },
                commit: ({ conversationId, responseText, usage = null, lastStepIndex = null, agentName: committedAgentName = agentName, agentHash = pending.agentHash,
                    lastUsage = null, usageSource = 'unavailable', usageWarning = null } = {}) => {
                    if (!active || staged || discarded) throw error('Gemini session checkpoint has already been closed.', 500);
                    throwIfAborted(signal);
                    if (typeof conversationId !== 'string' || !ID_RE.test(conversationId)) throw error('AGY returned no valid conversation ID; session cannot be retained.', 502);
                    if (action === 'resume' && conversationId !== previous.conversationId) throw error('AGY returned a different conversation ID while resuming.', 502);
                    if (committedAgentName !== agentName) throw error('AGY session agent identity changed during the turn.', 502);
                    if (typeof agentHash !== 'string' || !KEY_RE.test(agentHash)) throw error('AGY returned no valid session agent hash.', 502);
                    if (action === 'resume' && agentHash !== previous.agentHash) throw error('AGY session agent definition changed during the turn.', 502);
                    if (partition && agentHash !== partitionedAgentHash(partition, agentName))
                        throw error('Partitioned Snapshot agent does not match the current leading system block.', 502);
                    if (lastStepIndex === -1) lastStepIndex = null;
                    if (!validStepIndex(lastStepIndex)) throw error('AGY returned an invalid step index.', 502);
                    if (!USAGE_SOURCES.has(usageSource)) throw error('Invalid Gemini usage source.', 502);
                    if (usageWarning !== null && typeof usageWarning !== 'string') throw error('Invalid Gemini usage warning.', 502);
                    capturedResponseText = responseText;
                    staged = {
                        ...pending, state: 'ready', conversationId, agentHash,
                        context: captureContext(input, responseText), usage: usageSnapshot(usage), lastStepIndex,
                        ...(shared ? { submittedBytes: pending.submittedBytes + Buffer.byteLength(responseText, 'utf8') } : {}),
                        lastUsage: turnUsageSnapshot(lastUsage), usageSource, usageWarning: usageWarning?.slice(0, 256) ?? null,
                        updatedAt: this.now(), expiresAt: this.now() + ttl, turnCount: pending.turnCount + 1,
                    };
                },
            };
            const invalidate = (why) => this.#write(key, {
                ...pending, state: 'invalid', context: null, usage: null,
                lastUsage: null, usageSource: 'unavailable', usageWarning: 'incomplete-result',
                lastReason: why, updatedAt: this.now(), expiresAt: this.now() + ttl,
            });
            try {
                const result = await run(lease);
                throwIfAborted(signal);
                if (staged) {
                    this.#write(key, staged);
                    // Local, opt-in diagnostics only. A committed server reply
                    // is not proof that ST accepted the response unchanged.
                    recordNarrativeCapture({ shared, pooled, workload, lane: key,
                        model: runtimeModel, effort: runtimeEffort, messages: input,
                        responseText: capturedResponseText,
                        reset: resetRequest === true || invalid || expired ||
                            previous?.state === 'invalid' || previous?.state === 'inflight' });
                } else invalidate(discardReason ?? 'uncommitted_turn');
                return result;
            } catch (err) {
                // If recording failure fails, the pre-run marker still prevents
                // reuse. Do not hide the original AGY/request error.
                try { invalidate(signal?.aborted || err?.name === 'AbortError' ? 'aborted_turn' : 'failed_turn'); } catch { /* remains unusable */ }
                throw err;
            } finally {
                active = false;
            }
        });
    }
}

let singleton;
export function getGeminiSessionManager() {
    singleton ??= new GeminiSessionManager();
    return singleton;
}

/** Test seam: integration tests must not write to the plugin's runtime state. */
export function __setGeminiSessionManagerForTests(manager = null) {
    if (manager !== null && !(manager instanceof GeminiSessionManager)) throw new TypeError('Expected a GeminiSessionManager.');
    singleton = manager ?? undefined;
}
