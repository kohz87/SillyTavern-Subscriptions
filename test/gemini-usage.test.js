import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgyUsageTracker, mapAgyTurnUsage, usageDelta } from '../lib/gemini/usage.js';

// Recorded CLI outputs supplied by the user. The third turn followed a
// separate background conversation; counters still belong to the same main
// conversation, and cache reads can exceed cumulative uncached input.
const first = { input_tokens: 23176, output_tokens: 68, thinking_tokens: 63, cache_read_tokens: 0, total_tokens: 23244 };
const second = { input_tokens: 25504, output_tokens: 124, thinking_tokens: 114, cache_read_tokens: 21127, total_tokens: 25628 };
const third = { input_tokens: 27820, output_tokens: 163, thinking_tokens: 148, cache_read_tokens: 42533, total_tokens: 27983 };
const step = (index, usage, extra = {}) => ({ event: 'step_update', step_update: { step_index: index, state: 'DONE', step_type: 'agent_response', usage, ...extra } });
const result = (usage, status = 'SUCCESS') => ({ event: 'result', result: { status, usage } });

test('recorded AGY cumulative snapshots produce independent warm-turn totals', () => {
    const turn2 = usageDelta(second, first);
    assert.deepEqual(turn2, { input_tokens: 2328, output_tokens: 56, thinking_tokens: 51, cache_read_tokens: 21127, total_tokens: 2384 });
    const turn3 = usageDelta(third, second);
    assert.deepEqual(turn3, { input_tokens: 2316, output_tokens: 39, thinking_tokens: 34, cache_read_tokens: 21406, total_tokens: 2355 });
    assert.deepEqual(mapAgyTurnUsage(turn2), {
        prompt_tokens: 23455, completion_tokens: 56, total_tokens: 23511,
        prompt_tokens_details: { cached_tokens: 21127 },
        completion_tokens_details: { reasoning_tokens: 51 },
    });
    assert.equal(mapAgyTurnUsage(turn3).prompt_tokens, 23722);
    assert.equal(mapAgyTurnUsage(turn3).total_tokens, 23761);
});

test('reasoning is a component of output, never added a second time', () => {
    const mapped = mapAgyTurnUsage(first);
    assert.equal(mapped.completion_tokens, 68);
    assert.equal(mapped.total_tokens, 23244);
    assert.equal(mapped.completion_tokens_details.reasoning_tokens, 63);
    assert.equal(mapped.prompt_tokens_details.cached_tokens, 0);
});

test('inclusive input is an explicit compatibility mode, not a guessed version', () => {
    const raw = { input_tokens: 100, output_tokens: 10, cache_read_tokens: 80 };
    assert.equal(mapAgyTurnUsage(raw, { inputMode: 'inclusive' }).prompt_tokens, 100);
    assert.equal(mapAgyTurnUsage(raw).prompt_tokens, 180);
    assert.equal(mapAgyTurnUsage({ ...raw, cache_read_tokens: 101 }, { inputMode: 'inclusive' }), null);
    assert.throws(() => mapAgyTurnUsage(raw, { inputMode: 'auto' }), TypeError);
});

test('missing or invalid counts are not silently converted into zero usage', () => {
    assert.equal(usageDelta(null), null);
    assert.equal(usageDelta({}), null);
    assert.equal(usageDelta({ ...first, input_tokens: '23176' }), null);
    assert.equal(usageDelta({ ...first, cache_read_tokens: -1 }), null);
    assert.equal(usageDelta({ ...first, output_tokens: Infinity }), null);
    assert.equal(usageDelta({ ...first, thinking_tokens: 0.5 }), null);
    assert.equal(usageDelta(second, {}), null);
    assert.equal(mapAgyTurnUsage({ input_tokens: 3, output_tokens: 2 }), null);
    assert.equal(mapAgyTurnUsage({ input_tokens: 3, output_tokens: 2, cache_read_tokens: 0, thinking_tokens: 4 }), null);
    assert.equal(mapAgyTurnUsage({ input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 2, cache_read_tokens: 1 }), null);
});

test('optional fields remain unknown when absent from a prior snapshot', () => {
    const before = { input_tokens: 10, output_tokens: 2 };
    const after = { input_tokens: 12, output_tokens: 3, cache_read_tokens: 100 };
    assert.deepEqual(usageDelta(after, before), { input_tokens: 2, output_tokens: 1 });
    assert.equal(mapAgyTurnUsage(usageDelta(after, before)), null);
    assert.deepEqual(mapAgyTurnUsage(after, { inputMode: 'inclusive' }), null, 'invalid inclusive totals stay unknown');
    const inclusive = mapAgyTurnUsage(before, { inputMode: 'inclusive' });
    assert.equal(inclusive.prompt_tokens, 10);
    assert.ok(!Object.hasOwn(inclusive, 'prompt_tokens_details'));
});

test('a counter regression invalidates the entire cumulative delta', () => {
    for (const field of ['input_tokens', 'output_tokens', 'thinking_tokens', 'cache_read_tokens', 'total_tokens']) {
        const changed = { ...third, [field]: second[field] - 1 };
        assert.equal(usageDelta(changed, second), null, field);
    }
});

test('tracker counts each completed step once and includes checkpoint usage', () => {
    const tracker = createAgyUsageTracker({ previousUsage: first, previousStepIndex: 4 });
    const answer = { input_tokens: 2300, output_tokens: 54, thinking_tokens: 51, cache_read_tokens: 21127, total_tokens: 2354 };
    const checkpoint = { input_tokens: 28, output_tokens: 2, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 30 };
    tracker.observe(step(3, first)); // old transcript replay
    tracker.observe(step(6, answer, { state: 'ACTIVE' }));
    tracker.observe(step(6, answer));
    tracker.observe(step(6, answer));
    tracker.observe(step(7, checkpoint, { step_type: 'checkpoint' }));
    tracker.observe(result(second));
    const out = tracker.finish();
    assert.equal(out.source, 'steps');
    assert.equal(out.warning, null);
    assert.equal(out.lastStepIndex, 7);
    assert.deepEqual(out.turnUsage, usageDelta(second, first));
    assert.deepEqual(out.cumulativeUsage, second);
    assert.equal(out.usage.prompt_tokens, 23455);
    assert.deepEqual(tracker.finish(), out, 'reading totals twice does not consume or add usage');
});

test('corrected DONE usage replaces an earlier snapshot for the same step', () => {
    const tracker = createAgyUsageTracker();
    tracker.observe(step(1, { ...first, output_tokens: 1, thinking_tokens: 1 }));
    tracker.observe(step(1, first));
    tracker.observe(result(first));
    assert.equal(tracker.finish().usage.completion_tokens, 68);
    assert.equal(tracker.finish().source, 'steps');
});

test('cumulative fallback reports only the current turn when step metadata is omitted', () => {
    const tracker = createAgyUsageTracker({ previousUsage: second, previousStepIndex: 7 });
    tracker.observe(step(9, undefined));
    tracker.observe(result(third));
    const out = tracker.finish();
    assert.equal(out.source, 'cumulative-delta');
    assert.equal(out.usage.prompt_tokens, 23722);
    assert.equal(out.usage.completion_tokens, 39);
    assert.equal(out.usage.prompt_tokens_details.cached_tokens, 21406);
});

test('incomplete or failed runs never claim a complete successful usage result', () => {
    const tracker = createAgyUsageTracker();
    tracker.observe(step(1, first));
    assert.equal(tracker.finish().usage, null);
    assert.equal(tracker.finish().warning, 'incomplete-result');
    tracker.observe(result(first, 'ERROR'));
    assert.equal(tracker.finish().usage, null);
    tracker.observe(result(first));
    assert.equal(tracker.finish({ complete: false }).usage, null);
});

test('a resumed run without its baseline never publishes the full session as one request', () => {
    const tracker = createAgyUsageTracker({ resuming: true });
    tracker.observe(result(third));
    assert.equal(tracker.finish().usage, null);
    assert.equal(tracker.finish().warning, 'usage-baseline-missing');
});

test('known step boundary permits per-step accounting when final cumulative usage is missing', () => {
    const tracker = createAgyUsageTracker({ resuming: true, previousStepIndex: 7 });
    tracker.observe(step(9, usageDelta(third, second)));
    tracker.observe(result(undefined));
    const out = tracker.finish();
    assert.equal(out.source, 'steps');
    assert.equal(out.usage.prompt_tokens_details.cached_tokens, 21406);
    assert.equal(out.cumulativeUsage, null);
});

test('regressed cumulative counters fall back to separately measured completed steps', () => {
    const tracker = createAgyUsageTracker({ previousUsage: second, previousStepIndex: 7 });
    tracker.observe(step(9, usageDelta(third, second)));
    tracker.observe(result(first));
    const out = tracker.finish();
    assert.equal(out.source, 'steps');
    assert.equal(out.warning, 'cumulative-counters-regressed');
    assert.equal(out.usage.completion_tokens, 39);
});

test('disagreement uses the complete cumulative delta, not partial per-step totals', () => {
    const tracker = createAgyUsageTracker({ previousUsage: first, previousStepIndex: 4 });
    tracker.observe(step(6, { input_tokens: 1000, output_tokens: 10, cache_read_tokens: 10000 }));
    tracker.observe(result(second));
    const out = tracker.finish();
    assert.equal(out.source, 'cumulative-delta');
    assert.equal(out.warning, 'step-usage-disagrees');
    assert.equal(out.usage.prompt_tokens, 23455);
});

test('unindexed usage is not double-counted as a distinct model call', () => {
    const tracker = createAgyUsageTracker();
    tracker.observe(step(undefined, first));
    tracker.observe(step(undefined, first));
    tracker.observe(result(first));
    assert.equal(tracker.finish().source, 'cumulative');
    assert.equal(tracker.finish().usage.prompt_tokens, 23176);
});

test('entirely absent cache telemetry stays unavailable in uncached-input mode', () => {
    const tracker = createAgyUsageTracker();
    tracker.observe(result({ input_tokens: 3, output_tokens: 1 }));
    assert.equal(tracker.finish().usage, null);
    assert.equal(tracker.finish().warning, 'usage-accounting-unknown');
});
