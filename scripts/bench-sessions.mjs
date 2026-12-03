// Offline registry benchmark. No credentials, CLI subprocesses, model calls,
// or real plugin state are used. Run: node scripts/bench-sessions.mjs > result.json
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cpus, platform, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { GeminiSessionManager, geminiSessionKey } from '../lib/gemini/session-manager.js';

export const BASELINE_COMMIT = '8860a11065fea31e194545186535c570dbf6c47a';
const root = fileURLToPath(new URL('../', import.meta.url));
const referenceFiles = ['lib/gemini/session-manager.js', 'lib/gemini/context-sync.js',
    'lib/common/messages.js', 'lib/common/runtime.js', 'lib/common/abort.js'];
const now = 1700000000000;
const fingerprint = 'benchmark/native-session/v1';
const agentHash = 'b'.repeat(64);
const previousReply = 'The checkpoint reply.';
const responseText = 'The resumed reply.';
const delta = { role: 'user', content: 'Continue with one new action.' };
const identity = (index) => ({ sessionId: `benchmark/scope-${index}`, workload: 'narrative', sessionEpoch: 0 });
const digest = (value) => createHash('sha256').update(value).digest('hex');

function integer(value, min, max, name) {
    assert.ok(Number.isInteger(value) && value >= min && value <= max, `${name} must be an integer from ${min} to ${max}`);
    return value;
}

function median(values) {
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

/** Load the exact manager and its complete local dependency closure from git. */
async function loadBaseline(directory) {
    for (const path of referenceFiles) {
        let source;
        try {
            source = execFileSync('git', ['show', `${BASELINE_COMMIT}:${path}`], {
                cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
            });
        } catch (cause) {
            throw new Error(`Benchmark needs git history at ${BASELINE_COMMIT}. Fetch that commit in shallow checkouts.`, { cause });
        }
        mkdirSync(dirname(join(directory, path)), { recursive: true, mode: 0o700 });
        writeFileSync(join(directory, path), source, { mode: 0o600 });
    }
    writeFileSync(join(directory, 'package.json'), '{"type":"module"}\n', { mode: 0o600 });
    return import(pathToFileURL(join(directory, 'lib/gemini/session-manager.js')).href);
}

function messagesFor(count) {
    const history = Array.from({ length: count - 1 }, (_, index) => ({
        role: index % 2 && index < count - 2 ? 'assistant' : 'user',
        content: `Turn ${index}. ` + 'A scene with an observable action. '.repeat(4),
    }));
    return [{ role: 'system', content: '# Rules\n' + 'Static scene context. '.repeat(1600) }, ...history];
}

async function makeTemplate(BaselineManager, directory, messages) {
    const manager = new BaselineManager({ directory, now: () => now });
    await manager.withSession({ identity: identity(0), fingerprint, messages }, (lease) => {
        lease.commit({ conversationId: 'benchmark-template', responseText: previousReply, agentHash,
            usage: { input_tokens: 25000, output_tokens: 50, thinking_tokens: 25, cache_read_tokens: 0, total_tokens: 25050 },
            lastStepIndex: 3 });
    });
    return JSON.parse(readFileSync(join(directory, `${geminiSessionKey(identity(0))}.json`), 'utf8'));
}

// Establish only one checkpoint via withSession. Copy its valid serialized
// record into each identity in O(scopes * recordBytes), rather than repeatedly
// calling a baseline insertion that scans all previously created records.
function makeRegistry(Manager, directory, scopes, template) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const manager = new Manager({ directory, maxSessions: Math.max(200, scopes), now: () => now });
    let active, bytes = 0;
    for (let index = 0; index < scopes; index++) {
        const key = geminiSessionKey(identity(index));
        const record = { ...template, key, agentName: `st-subscriptions-session-${key.slice(0, 16)}-000000000000`,
            conversationId: `benchmark-conversation-${index}` };
        const text = JSON.stringify(record);
        const path = join(directory, `${key}.json`);
        writeFileSync(path, text, { mode: 0o600 });
        bytes += Buffer.byteLength(text);
        if (index === 0) active = { path, text };
    }
    // Every fixture passes the public reader before any measurements begin.
    for (let index = 0; index < scopes; index++) assert.equal(manager.inspect(identity(index))?.state, 'ready');
    return { manager, active, bytes };
}

async function measuredTurn(fixture, messages) {
    // Restore the same ready checkpoint outside timing; measured work includes
    // both actual durable writes, but not fixture construction or assertions.
    writeFileSync(fixture.active.path, fixture.active.text);
    const start = performance.now();
    const output = await fixture.manager.withSession({ identity: identity(0), fingerprint, messages }, (lease) => {
        const result = { action: lease.action, reason: lease.reason, conversationId: lease.conversationId,
            agentName: lease.agentName, agentHash: lease.agentHash, deltaMessages: lease.deltaMessages,
            previousUsage: lease.previousUsage, previousStepIndex: lease.previousStepIndex, responseText };
        lease.commit({ conversationId: lease.conversationId, responseText, agentHash,
            usage: { input_tokens: 26000, output_tokens: 100, thinking_tokens: 50, cache_read_tokens: 24000, total_tokens: 26100 },
            lastStepIndex: 6 });
        return result;
    });
    const elapsed = performance.now() - start;
    const record = JSON.parse(readFileSync(fixture.active.path, 'utf8'));
    assert.equal(output.action, 'resume');
    assert.equal(output.reason, 'append_only');
    assert.deepEqual(output.deltaMessages, [delta]);
    assert.equal(record.state, 'ready');
    assert.equal(record.turnCount, 2);
    return { elapsed, output, record };
}

export async function runSessionBenchmark({ scopes = 200, messages = 1000, samples = 7, warmup = 2 } = {}) {
    integer(scopes, 1, 2000, 'scopes');
    integer(messages, 2, 9998, 'messages');
    integer(samples, 1, 100, 'samples');
    integer(warmup, 0, 20, 'warmup');
    const directory = mkdtempSync(join(tmpdir(), 'subscriptions-session-benchmark-'));
    try {
        const reference = await loadBaseline(join(directory, 'baseline-source'));
        const initial = messagesFor(messages);
        const followup = [...initial, { role: 'assistant', content: previousReply }, delta];
        const template = await makeTemplate(reference.GeminiSessionManager, join(directory, 'seed'), initial);
        const results = [];
        for (const count of new Set([1, scopes])) {
            const before = makeRegistry(reference.GeminiSessionManager, join(directory, `before-${count}`), count, template);
            const after = makeRegistry(GeminiSessionManager, join(directory, `after-${count}`), count, template);
            assert.equal(before.bytes, after.bytes);
            const beforeSamples = [], afterSamples = [];
            let outputDigest;
            for (let round = -warmup; round < samples; round++) {
                let oldTurn, newTurn;
                if (Math.abs(round) % 2) {
                    newTurn = await measuredTurn(after, followup);
                    oldTurn = await measuredTurn(before, followup);
                } else {
                    oldTurn = await measuredTurn(before, followup);
                    newTurn = await measuredTurn(after, followup);
                }
                assert.deepEqual(newTurn.output, oldTurn.output, 'resume decision, delta, identity and output must agree');
                assert.deepEqual(newTurn.record, oldTurn.record, 'committed checkpoint must agree');
                outputDigest = digest(JSON.stringify({ output: newTurn.output, record: newTurn.record }));
                if (round >= 0) {
                    beforeSamples.push(oldTurn.elapsed);
                    afterSamples.push(newTurn.elapsed);
                }
            }
            const beforeMs = median(beforeSamples), afterMs = median(afterSamples);
            const result = { name: count === 1 ? 'single-scope' : 'populated-registry', registry_scopes: count,
                message_hashes_per_checkpoint: messages, request_messages: followup.length,
                request_json_bytes: Buffer.byteLength(JSON.stringify(followup)), registry_bytes: before.bytes,
                identical_resume_output: true, identical_committed_checkpoint: true, output_sha256: outputDigest,
                before_median_ms: beforeMs, after_median_ms: afterMs, speedup: beforeMs / afterMs,
                before_samples_ms: beforeSamples, after_samples_ms: afterSamples };
            results.push(result);
            console.error(`${count} scope(s), ${messages} hashes each: ${beforeMs.toFixed(3)} → ${afterMs.toFixed(3)} ms (${result.speedup.toFixed(2)}x)`);
        }
        return { baseline_commit: BASELINE_COMMIT,
            scope: 'Wall-clock registry resume and commit, including hashing and two fsync writes; no AGY/model latency measured',
            conditions: 'Private temporary directories, prevalidated warm filesystem cache, synthetic identical-size histories; setup, restore and assertions excluded',
            node: process.version, platform: platform(), cpu: cpus()[0]?.model, samples, warmup,
            current_source_sha256: Object.fromEntries([...referenceFiles, 'lib/gemini/session-policy.js']
                .map((path) => [path, digest(readFileSync(join(root, path)))])), results };
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const result = await runSessionBenchmark({ scopes: Number(process.env.BENCH_SCOPES ?? 200),
        messages: Number(process.env.BENCH_MESSAGES ?? 1000), samples: Number(process.env.BENCH_SAMPLES ?? 7),
        warmup: Number(process.env.BENCH_WARMUP ?? 2) });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}
