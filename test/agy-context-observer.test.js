import test from 'node:test';
import assert from 'node:assert/strict';
import { createAgyContextObserver } from '../lib/gemini/usage.js';

const step = (step_index, step_type, usage, state = 'DONE', duration_seconds = 1) =>
    ({ event:'step_update', step_update:{ step_index, step_type, usage, state, duration_seconds } });

test('recorded C19 checkpoint separates 503670-token checkpoint from 14432-token generation', () => {
    const t = createAgyContextObserver({ previousStepIndex: 52 });
    const c = { input_tokens:27354,output_tokens:4059,thinking_tokens:1794,cache_read_tokens:476316,total_tokens:31413 };
    const a = { input_tokens:14432,output_tokens:31,thinking_tokens:25,cache_read_tokens:0,total_tokens:14463 };
    t.observe(step(50,'checkpoint',c)); // replay
    t.observe(step(55,'checkpoint',undefined,'ACTIVE'));
    t.observe(step(55,'checkpoint',c,'DONE',15.858636));
    t.observe(step(55,'checkpoint',c,'DONE',15.858636));
    t.observe(step(56,'agent_response',a,'DONE',2.336150207));
    t.observe({ event:'result',result:{usage:{input_tokens:484577,output_tokens:4585,cache_read_tokens:4640993}} });
    const r = t.finish();
    assert.equal(r.checkpointObserved,true);
    assert.equal(r.checkpointCount,1);
    assert.equal(r.latestCheckpoint.promptTokens,503670);
    assert.equal(r.latestGeneration.promptTokens,14432);
    assert.equal(r.latestGeneration.cachedTokens,0);
    assert.equal(r.latestCheckpoint.durationSeconds,15.858636);
    assert.deepEqual(t.finish(),r);
});

test('warm and cold cache do not imply checkpoints; latest missing usage stays unknown', () => {
    const t = createAgyContextObserver({previousStepIndex:100});
    t.observe(step(101,'agent_response',{input_tokens:359393,output_tokens:648,cache_read_tokens:0}));
    assert.equal(t.finish().latestGeneration.promptTokens,359393);
    assert.equal(t.finish().checkpointObserved,false);
    t.observe(step(104,'agent_response',{input_tokens:2511,output_tokens:123,cache_read_tokens:359024}));
    assert.equal(t.finish().latestGeneration.promptTokens,361535);
    assert.equal(t.finish().latestGeneration.uncachedTokens,2511);
    t.observe(step(107,'agent_response',undefined));
    assert.equal(t.finish().latestGeneration.stepIndex,107);
    assert.equal(t.finish().latestGeneration.promptTokens,null);
    assert.equal(t.finish().checkpointObserved,false);
});

test('unknown checkpoint index or missing usage still requires integrity assessment', () => {
    const t = createAgyContextObserver({previousStepIndex:9});
    t.observe(step(9,'checkpoint',undefined));
    assert.equal(t.finish().checkpointObserved,false);
    t.observe(step(undefined,'checkpoint',undefined));
    assert.equal(t.finish().unknownCheckpointIndex,true);
    assert.equal(t.finish().checkpointObserved,true);
    t.observe(step(11,'checkpoint',undefined));
    assert.equal(t.finish().checkpointCount,1);
    assert.equal(t.finish().latestCheckpoint.promptTokens,null);
});
