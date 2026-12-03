import test from 'node:test';
import assert from 'node:assert/strict';
import { usageDelta, mapAgyTurnUsage, createAgyUsageTracker } from '../lib/gemini/usage.js';
import { fc, check } from './property-helpers.js';

const counters = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'thinking_tokens', 'total_tokens'];
const usage = fc.tuple(...Array.from({ length: 4 }, () => fc.nat({ max: 1000000 }))).map(([input, output, cache, thought]) => ({
    input_tokens: input, output_tokens: output, cache_read_tokens: cache, thinking_tokens: Math.min(thought, output), total_tokens: input + output,
}));
const add = (a, b) => Object.fromEntries(counters.map((key) => [key, a[key] + b[key]]));
const result = (u) => ({ event: 'result', result: { status: 'SUCCESS', usage: u } });
const step = (index, u, state = 'DONE') => ({ event: 'step_update', step_update: { step_index: index, state, step_type: 'agent_response', usage: u } });

test('property: USE-01 cumulative deltas conserve every counter and telescope across arbitrary turns', () => {
    check(fc.property(usage, fc.array(usage, { minLength: 1, maxLength: 30 }), (baseline, turns) => {
        let cumulative = baseline;
        let summed = Object.fromEntries(counters.map((key) => [key, 0]));
        for (const turn of turns) {
            const next = add(cumulative, turn);
            const delta = usageDelta(next, cumulative);
            assert.deepEqual(delta, turn);
            cumulative = next;
            summed = add(summed, delta);
        }
        assert.deepEqual(usageDelta(cumulative, baseline), summed);
    }));
});

test('property: USE-02 OpenAI accounting counts cache once and reasoning within completion tokens', () => {
    check(fc.property(usage, (raw) => {
        const mapped = mapAgyTurnUsage(raw);
        assert.equal(mapped.prompt_tokens, raw.input_tokens + raw.cache_read_tokens);
        assert.equal(mapped.completion_tokens, raw.output_tokens);
        assert.equal(mapped.total_tokens, mapped.prompt_tokens + mapped.completion_tokens);
        assert.equal(mapped.prompt_tokens_details.cached_tokens, raw.cache_read_tokens);
        assert.equal(mapped.completion_tokens_details.reasoning_tokens, raw.thinking_tokens);
        const inclusive = mapAgyTurnUsage({ ...raw, input_tokens: raw.input_tokens + raw.cache_read_tokens }, { inputMode: 'inclusive' });
        assert.deepEqual(inclusive, mapped);
    }));
});

test('property: USE-03 regressed, missing and unsafe measurements remain unknown instead of fabricated zero', () => {
    check(fc.property(usage, fc.constantFrom(...counters), (raw, key) => {
        const before = { ...raw, [key]: raw[key] + 1 };
        assert.equal(usageDelta(raw, before), null);
        assert.equal(mapAgyTurnUsage({ ...raw, input_tokens: Number.MAX_SAFE_INTEGER, cache_read_tokens: Math.max(1, raw.cache_read_tokens) }), null);
        assert.equal(mapAgyTurnUsage({ ...raw, thinking_tokens: raw.output_tokens + 1 }), null);
        const missing = { ...raw }; delete missing.cache_read_tokens;
        assert.equal(mapAgyTurnUsage(missing), null);
        const noThought = { ...raw }; delete noThought.thinking_tokens;
        assert.equal(mapAgyTurnUsage(noThought).completion_tokens_details, undefined);
        const invalid = { ...raw, [key]: -1 };
        assert.equal(usageDelta(invalid), null);
    }), { examples: [[{ input_tokens: 0, output_tokens: 0, cache_read_tokens: 1, thinking_tokens: 0, total_tokens: 0 }, 'cache_read_tokens']] });
});

test('property: USE-04 replayed and repeated DONE events never count the same step twice', () => {
    check(fc.property(usage, fc.array(usage, { minLength: 1, maxLength: 20 }), fc.nat({ max: 5 }), (baseline, turns, repeats) => {
        const tracker = createAgyUsageTracker({ previousUsage: baseline, previousStepIndex: 7, resuming: true });
        tracker.observe(step(7, baseline));
        let cumulative = baseline;
        turns.forEach((turn, index) => {
            tracker.observe(step(index + 8, turn, 'ACTIVE'));
            for (let repeat = 0; repeat <= repeats; repeat++) tracker.observe(step(index + 8, turn));
            cumulative = add(cumulative, turn);
        });
        tracker.observe(result(cumulative));
        const finished = tracker.finish();
        assert.equal(finished.source, 'steps');
        assert.deepEqual(finished.turnUsage, usageDelta(cumulative, baseline));
        assert.deepEqual(tracker.finish(), finished);
        assert.equal(finished.lastStepIndex, turns.length + 7);
    }));
});

test('property: USE-05 a caller cannot mutate the cumulative baseline after tracker creation', () => {
    check(fc.property(usage, usage, (original, turn) => {
        const baseline = { ...original };
        const tracker = createAgyUsageTracker({ previousUsage: baseline, previousStepIndex: 3, resuming: true });
        for (const key of counters) baseline[key] = 0;
        tracker.observe(result(add(original, turn)));
        assert.deepEqual(tracker.finish().turnUsage, turn);
    }));
});

test('property: USE-06 an unknown null step boundary is equivalent to a fresh tracker', () => {
    check(fc.property(usage, (raw) => {
        const plain = createAgyUsageTracker();
        const nullable = createAgyUsageTracker({ previousStepIndex: null });
        plain.observe(result(raw)); nullable.observe(result(raw));
        assert.deepEqual(nullable.finish(), plain.finish());
        const resumed = createAgyUsageTracker({ previousStepIndex: null, resuming: true });
        resumed.observe(result(raw));
        assert.equal(resumed.finish().usage, null);
        assert.equal(resumed.finish().warning, 'usage-baseline-missing');
    }));
});

test('property: USE-07 incomplete or failed terminal results never expose completed-turn usage', () => {
    check(fc.property(usage, fc.constantFrom('ERROR', 'CANCELLED', 'RUNNING', undefined), (raw, status) => {
        const tracker = createAgyUsageTracker();
        tracker.observe(step(0, raw)); tracker.observe(result(raw));
        assert.equal(tracker.finish({ complete: false }).usage, null);
        tracker.observe({ event: 'result', result: { status, usage: raw } });
        assert.equal(tracker.finish().usage, null);
    }));
});

test('property: USE-08 disagreement favors valid cumulative delta; reset counters can fall back to complete steps', () => {
    check(fc.property(usage, usage, (baseline, turn) => {
        const tracker = createAgyUsageTracker({ previousUsage: baseline, previousStepIndex: 2, resuming: true });
        tracker.observe(step(3, { ...turn, input_tokens: turn.input_tokens + 1 }));
        tracker.observe(result(add(baseline, turn)));
        assert.equal(tracker.finish().warning, 'step-usage-disagrees');
        assert.deepEqual(tracker.finish().turnUsage, turn);
        const resetBaseline = { ...baseline, input_tokens: baseline.input_tokens + 1 };
        const reset = createAgyUsageTracker({ previousUsage: resetBaseline, previousStepIndex: 2, resuming: true });
        reset.observe(step(3, turn));
        reset.observe(result({ ...baseline, input_tokens: 0 }));
        assert.equal(reset.finish().source, 'steps');
        assert.equal(reset.finish().warning, 'cumulative-counters-regressed');
        assert.deepEqual(reset.finish().turnUsage, turn);
    }));
});
