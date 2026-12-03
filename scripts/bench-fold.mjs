// Offline elapsed-time benchmark: no CLI subprocesses, network, credentials or model
// calls. The reference is the actual pre-optimization implementation in git.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { cpus, platform } from 'node:os';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { foldConversationForAgy } from '../lib/gemini/fold.js';
import { AGY_MAX_STDIN_BYTES, AGY_MAX_TOTAL_BYTES, CHAT_AGENT_MD, CHAT_AGENT_NAME, buildChatAgentMd } from '../lib/gemini/agy.js';

export const BASELINE_COMMIT = '8860a11065fea31e194545186535c570dbf6c47a';
const root = fileURLToPath(new URL('../', import.meta.url));

function baselineSource(path, { optional = false } = {}) {
    try {
        return execFileSync('git', ['show', `${BASELINE_COMMIT}:${path}`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
        if (optional) return null;
        throw new Error(`Benchmark needs git history at ${BASELINE_COMMIT}. Fetch that commit in shallow checkouts.`, { cause: error });
    }
}

/** Only the fixed, repository-owned baseline is executed, never request data. */
export function loadBaselineMessageHelpers(opts) {
    const source = baselineSource('lib/common/messages.js', opts);
    if (source === null) return null;
    assert.doesNotMatch(source, /^import /m, 'Baseline message helpers must be standalone');
    const names = 'partitionConversation, splitConversation, foldConversation, formatHistoryTurnForFold, formatCurrentTurnForFold';
    return new Function(`'use strict';\n${source.replace(/^export /gm, '')}\nreturn {${names}};`)();
}

export function loadBaselineFold(opts) {
    const source = baselineSource('lib/gemini/chat.js', opts);
    const helpers = loadBaselineMessageHelpers(opts);
    if (source === null || helpers === null) return null;
    const start = source.indexOf('const utf8Bytes =');
    const end = source.indexOf('/** Keys that clearly belong', start);
    assert.ok(start >= 0 && end > start, 'Expected baseline folder not found');
    const body = source.slice(start, end).replace('export function foldConversationForAgy', 'function foldConversationForAgy');
    const bindings = { Buffer, ...helpers, AGY_MAX_STDIN_BYTES, AGY_MAX_TOTAL_BYTES, CHAT_AGENT_MD, CHAT_AGENT_NAME, buildChatAgentMd };
    return new Function(...Object.keys(bindings), `'use strict';\n${body}\nreturn foldConversationForAgy;`)(...Object.values(bindings));
}

export function benchmarkConversation(turns, chars, systemChars = 34000) {
    return [
        { role: 'system', content: '# Rules\n' + 'Static context. '.repeat(Math.ceil(systemChars / 16)).slice(0, systemChars) },
        ...Array.from({ length: turns }, (_, i) => ({
            role: i % 2 ? 'assistant' : 'user',
            content: `TURN_${i}_START ` + 'Scene text. '.repeat(Math.ceil(chars / 12)).slice(0, chars) + ` TURN_${i}_END`,
        })),
        { role: 'user', content: 'CURRENT_START ' + 'Continue the scene. '.repeat(60) + ' CURRENT_END' },
    ];
}

function median(values) {
    const a = [...values].sort((x, y) => x - y);
    return a.length % 2 ? a[a.length >> 1] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2;
}

function timed(fn, messages, iterations) {
    const start = performance.now();
    for (let i = 0; i < iterations; i++) fn(messages);
    return (performance.now() - start) / iterations;
}

export function runFoldBenchmark({ samples = 3, warmup = 1 } = {}) {
    assert.ok(Number.isInteger(samples) && samples >= 1 && samples <= 100);
    assert.ok(Number.isInteger(warmup) && warmup >= 0 && warmup <= 20);
    const reference = loadBaselineFold();
    const cases = [
        { name: 'ordinary-60kb', turns: 48, chars: 900, system: 12000, iterations: 50 },
        { name: 'long-500kb', turns: 200, chars: 2300, system: 34000, iterations: 10 },
        { name: 'over-limit-2mb', turns: 1800, chars: 1024, system: 34000, iterations: 1 },
        { name: 'many-turns-4mb', turns: 8000, chars: 512, system: 34000, iterations: 1 },
        { name: 'adjacent-injections-1mb', turns: 6000, chars: 100, system: 12000, iterations: 1, adjacent: true },
    ];
    const results = cases.map((entry) => {
        const messages = benchmarkConversation(entry.turns, entry.chars, entry.system);
        if (entry.adjacent) for (let i = 1; i < messages.length - 1; i++) messages[i].role = ['user', 'system', 'user', 'developer'][(i - 1) % 4];
        const expected = reference(messages);
        const actual = foldConversationForAgy(messages);
        assert.deepEqual(actual, expected, `${entry.name}: output must match before timing`);
        for (let i = 0; i < warmup; i++) { reference(messages); foldConversationForAgy(messages); }
        const before = [], after = [];
        for (let i = 0; i < samples; i++) {
            // Alternate order to reduce consistent warm-cache/thermal bias.
            if (i % 2) {
                after.push(timed(foldConversationForAgy, messages, entry.iterations));
                before.push(timed(reference, messages, entry.iterations));
            } else {
                before.push(timed(reference, messages, entry.iterations));
                after.push(timed(foldConversationForAgy, messages, entry.iterations));
            }
        }
        const beforeMs = median(before), afterMs = median(after);
        const result = {
            name: entry.name, input_messages: messages.length, adjacent_injections: !!entry.adjacent,
            input_bytes: Buffer.byteLength(JSON.stringify(messages)),
            dropped_history_turns: actual.droppedHistoryTurns,
            identical_output: true, iterations_per_sample: entry.iterations,
            before_median_ms: beforeMs, after_median_ms: afterMs,
            speedup: beforeMs / afterMs, before_samples_ms: before, after_samples_ms: after,
        };
        console.error(`${entry.name}: ${beforeMs.toFixed(3)} → ${afterMs.toFixed(3)} ms (${result.speedup.toFixed(1)}x)`);
        return result;
    });
    return {
        baseline_commit: BASELINE_COMMIT,
        scope: 'Elapsed local prompt preparation time in foldConversationForAgy only; no AGY/model latency measured',
        current_source_sha256: Object.fromEntries(['lib/gemini/fold.js', 'lib/common/messages.js', 'lib/gemini/agy.js']
            .map((path) => [path, createHash('sha256').update(readFileSync(resolve(root, path))).digest('hex')])),
        node: process.version, platform: platform(), cpu: cpus()[0]?.model,
        samples, warmup, results,
    };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    // Default full benchmark takes roughly 3–4 minutes: the deliberately
    // quadratic baseline alone spends ~40 seconds per many-turns sample.
    const result = runFoldBenchmark({ samples: Number(process.env.BENCH_SAMPLES ?? 3), warmup: Number(process.env.BENCH_WARMUP ?? 1) });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}
