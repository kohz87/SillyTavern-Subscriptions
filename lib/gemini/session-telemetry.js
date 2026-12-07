// Bounded, opt-in metadata journal. Never opens AGY history or changes routing.
// A single SillyTavern process owns the same directory as the session registry.
import { randomUUID } from 'node:crypto';
import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync,
    readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const TELEMETRY_EVENTS = 128;
export const TELEMETRY_SCOPES = 64;
export const TELEMETRY_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_BYTES = 256 * 1024;
const KEY = /^[a-f0-9]{64}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;
const REASONS = new Set(['new_session', 'shared_session', 'requested_reset', 'invalid_checkpoint',
    'interrupted_turn', 'invalidated_turn', 'expired', 'runtime_changed', 'mode_changed',
    'previous_continuation', 'turn_limit', 'context_budget', 'failed_turn', 'aborted_turn',
    'uncommitted_turn', 'stop_sequence', 'terminal_response_changed', 'incomplete_result',
    'conversation_id_missing', 'assistant_prefill', 'delivered_response_changed', 'lane_reset', 'pool_reset']);
const ROLES = ['system', 'developer', 'user', 'assistant', 'tool', 'function', 'other'];
const count = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
const label = (v, re) => typeof v === 'string' && re.test(v) ? v : null;
const oneOf = (v, values) => values.includes(v) ? v : null;
const reason = v => v == null ? null : REASONS.has(v) ? v : 'other';

export function telemetryUsage(usage) {
    const prompt = count(usage?.prompt_tokens);
    const completion = count(usage?.completion_tokens);
    const c = count(usage?.prompt_tokens_details?.cached_tokens);
    const r = count(usage?.completion_tokens_details?.reasoning_tokens);
    const cached = prompt !== null && c !== null && c <= prompt ? c : null;
    const reasoning = completion !== null && r !== null && r <= completion ? r : null;
    return { prompt, cached, fresh: cached === null ? null : prompt - cached, completion, reasoning,
        visible: reasoning === null ? null : completion - reasoning };
}

// Compare exact message hashes already computed by the checkpoint. Byte totals
// describe serialized individual messages, not tokens, wire framing or provider
// cache eligibility. No text/hash list is written into the journal.
export function measureSnapshot(input, previous, current, serialize) {
    const comparable = Array.isArray(previous?.messageHashes) && Array.isArray(current?.messageHashes);
    const roles = Object.fromEntries(ROLES.map(role => [role, 0]));
    let messageBytes = 0, unchangedBytes = 0, unchangedMessages = 0;
    for (const [i, message] of input.entries()) {
        const bytes = Buffer.byteLength(serialize(message), 'utf8');
        const role = ROLES.includes(message.role) ? message.role : 'other';
        roles[role] += bytes;
        messageBytes += bytes;
        if (comparable && previous.messageHashes[i] === current.messageHashes[i]) {
            unchangedBytes += bytes;
            unchangedMessages++;
        }
    }
    return { messageCount: input.length, messageBytes, unchangedBytes: comparable ? unchangedBytes : null,
        unchangedMessages: comparable ? unchangedMessages : null, roles };
}

// Whitelist on both write AND read. Never echo arbitrary error text, prompt,
// caller workload names, runtime fingerprints, paths or credential fields.
function sanitize(event) {
    if (!event || typeof event !== 'object') return null;
    const at = count(event.at);
    const outcome = oneOf(event.outcome, ['retained', 'discarded', 'failed', 'reset']);
    if (at === null || outcome === null) return null;
    const m = event.snapshot;
    const snapshot = m && count(m.messageCount) !== null && count(m.messageBytes) !== null
        ? { messageCount: m.messageCount, messageBytes: m.messageBytes,
            unchangedBytes: count(m.unchangedBytes) !== null && m.unchangedBytes <= m.messageBytes ? m.unchangedBytes : null,
            unchangedMessages: count(m.unchangedMessages) !== null && m.unchangedMessages <= m.messageCount ? m.unchangedMessages : null,
            roles: Object.fromEntries(ROLES.map(role => [role, count(m.roles?.[role])])) } : null;
    const usage = telemetryUsage(event.usage);
    return {
        at, outcome, action: oneOf(event.action, ['new', 'resume']),
        reason: reason(event.reason), discardReason: reason(event.discardReason),
        laneId: label(event.laneId, KEY), conversationId: label(event.conversationId, ID),
        model: label(event.model, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
        effort: oneOf(event.effort, ['low', 'medium', 'high']),
        workload: oneOf(event.workload, ['narrative', 'extension']) ?? 'other',
        durationMs: count(event.durationMs), requestBytes: count(event.requestBytes),
        responseBytes: count(event.responseBytes), submittedBytes: count(event.submittedBytes),
        httpStatus: Number.isInteger(event.httpStatus) && event.httpStatus >= 400 && event.httpStatus <= 599 ? event.httpStatus : null,
        usageSource: oneOf(event.usageSource, ['steps', 'cumulative', 'cumulative-delta', 'unavailable']),
        // Use the same normalized wire shape on disk and when reading it.
        usage: usage.prompt === null && usage.completion === null ? null : {
            prompt_tokens: usage.prompt, completion_tokens: usage.completion,
            prompt_tokens_details: { cached_tokens: usage.cached },
            completion_tokens_details: { reasoning_tokens: usage.reasoning },
        },
        snapshot,
    };
}

export class SessionTelemetry {
    constructor(directory, now = Date.now) {
        this.directory = directory;
        this.now = now;
    }
    #path(scope) {
        if (typeof scope !== 'string' || !KEY.test(scope)) throw new TypeError('Invalid telemetry scope');
        return join(this.directory, scope + '.json');
    }
    #read(scope) {
        const path = this.#path(scope);
        let stat;
        try { stat = lstatSync(path); } catch (err) {
            if (err.code === 'ENOENT') return [];
            throw err;
        }
        if (!stat.isFile() || stat.size > MAX_BYTES) throw new Error('Invalid telemetry file');
        const data = JSON.parse(readFileSync(path, 'utf8'));
        if (data?.version !== 1 || !Array.isArray(data.events) || data.events.length > TELEMETRY_EVENTS) throw new Error('Invalid telemetry record');
        const cutoff = this.now() - TELEMETRY_AGE_MS;
        return data.events.map(sanitize).filter(event => event && event.at >= cutoff && event.at <= this.now());
    }
    inspect(scope) {
        try { return { available: true, maxEvents: TELEMETRY_EVENTS, maxAgeMs: TELEMETRY_AGE_MS, events: this.#read(scope) }; }
        catch { return { available: false, maxEvents: TELEMETRY_EVENTS, maxAgeMs: TELEMETRY_AGE_MS, events: [] }; }
    }
    #ensureDirectory() {
        mkdirSync(this.directory, { recursive: true, mode: 0o700 });
        if (!lstatSync(this.directory).isDirectory()) throw new Error('Invalid telemetry directory');
        chmodSync(this.directory, 0o700);
    }
    #prune(scope) {
        const files = readdirSync(this.directory).filter(name => /^[a-f0-9]{64}\.json$/.test(name))
            .map(name => ({ name, stat: lstatSync(join(this.directory, name)) }))
            .filter(entry => entry.stat.isFile())
            .sort((a, b) => a.stat.mtimeMs - b.stat.mtimeMs || a.name.localeCompare(b.name));
        const current = scope + '.json';
        const target = files.some(entry => entry.name === current) ? TELEMETRY_SCOPES : TELEMETRY_SCOPES - 1;
        while (files.length > target) {
            const i = files.findIndex(entry => entry.name !== current);
            if (i < 0) break;
            rmSync(join(this.directory, files.splice(i, 1)[0].name), { force: true });
        }
    }
    append(scope, event) {
        // Never throw into generation/reset, including on a full disk.
        let temp, fd;
        try {
            const path = this.#path(scope);
            const row = sanitize(event);
            if (!row) return false;
            const events = [...this.#read(scope), row].slice(-TELEMETRY_EVENTS);
            const text = JSON.stringify({ version: 1, events });
            if (Buffer.byteLength(text, 'utf8') > MAX_BYTES) return false;
            this.#ensureDirectory();
            this.#prune(scope);
            temp = join(this.directory, scope + '.' + randomUUID() + '.tmp');
            fd = openSync(temp, 'wx', 0o600);
            writeFileSync(fd, text, 'utf8');
            fsyncSync(fd);
            closeSync(fd);
            fd = undefined;
            renameSync(temp, path);
            return true;
        } catch { return false; }
        finally {
            if (fd !== undefined) try { closeSync(fd); } catch { /* best effort */ }
            if (temp) try { rmSync(temp, { force: true }); } catch { /* best effort */ }
        }
    }
}
