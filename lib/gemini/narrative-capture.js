// Opt-in local diagnostics. No provider calls or changes to session policy.
import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

const LIMIT = 64;
const MAX_FILE = 2 * 1024 * 1024;
const HASH = /^[a-f0-9]{64}$/;
const MODEL = /^[a-zA-Z0-9._:/-]{1,160}$/;

function privateDirectory(path) {
    const s = lstatSync(path);
    if (!s.isDirectory() || (s.mode & 0o777) !== 0o700 ||
        (typeof process.getuid === 'function' && s.uid !== process.getuid())) {
        throw new Error('capture directory must be private and owned by server user');
    }
}

// Isolate runs and lanes; the root must already exist and belong to the
// operator. Failed diagnostic writes disable the collector, not generation.
export function createNarrativeCollector({ directory, warn = () => {} } = {}) {
    let run = null, count = 0, disabled = false;
    const lanes = new Map();
    function stop() {
        disabled = true;
        try { warn(); } catch { /* diagnostic failure must not fail a turn */ }
    }
    return function capture(record) {
        if (!directory || disabled || count >= LIMIT) return false;
        let temp = null;
        try {
            if (record?.workload !== 'narrative' || record?.shared !== true || record?.pooled !== true) return false;
            if (!HASH.test(record.lane ?? '')) return false;
            if (!MODEL.test(record.model ?? '') ||
                !Array.isArray(record.messages) || !record.messages.length ||
                typeof record.responseText !== 'string' || !record.responseText.trim() ||
                (record.effort != null && (typeof record.effort !== 'string' || !MODEL.test(record.effort)))) {
                lanes.delete(record.lane);
                return false;
            }
            // Preserve opaque metadata; dropping it biases the eligibility
            // study. Treat the entire capture as sensitive local user data.
            if (!record.messages.every(m => m && typeof m === 'object' &&
                !Array.isArray(m) && typeof m.role === 'string')) {
                lanes.delete(record.lane);
                return false;
            }
            const payload = {
                captureVersion: 1, captureSource: 'server-committed-narrative',
                request: { model: record.model, reasoning_effort: record.effort ?? null, messages: record.messages },
                workload: 'narrative', lane: record.lane, responseText: record.responseText,
                reset: record.reset === true, clientAcceptanceVerified: false,
            };
            const json = JSON.stringify(payload) + '\n';
            if (Buffer.byteLength(json, 'utf8') > MAX_FILE) {
                lanes.delete(record.lane);
                return false;
            }
            if (!isAbsolute(directory)) throw new Error('absolute capture path required');
            privateDirectory(directory);
            if (!run) {
                run = join(directory, 'run-' + Date.now() + '-' + randomUUID());
                mkdirSync(run, { mode: 0o700 });
            }
            privateDirectory(run);
            let lane = lanes.get(record.lane);
            if (!lane) {
                const path = join(run, 'lane-' + record.lane + '-' + randomUUID());
                mkdirSync(path, { mode: 0o700 });
                lane = { path, sequence: 0 };
                lanes.set(record.lane, lane);
            }
            privateDirectory(lane.path);
            const destination = join(lane.path, String(lane.sequence + 1).padStart(6, '0') + '.json');
            temp = join(lane.path, '.' + randomUUID() + '.tmp');
            writeFileSync(temp, json, { mode: 0o600, flag: 'wx' });
            renameSync(temp, destination);
            temp = null;
            lane.sequence++;
            count++;
            return true;
        } catch {
            if (temp) { try { rmSync(temp, { force: true }); } catch {} }
            stop();
            return false;
        }
    };
}

const collector = createNarrativeCollector({
    directory: process.env.ST_SUBSCRIPTIONS_CAPTURE_DIR,
    warn: () => console.warn('[subscriptions/gemini] local capture collector disabled after diagnostic failure'),
});
export function recordNarrativeCapture(record) { return collector(record); }
