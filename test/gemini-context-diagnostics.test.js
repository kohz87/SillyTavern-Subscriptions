import test from 'node:test';
import assert from 'node:assert/strict';
import { captureContext, planContext, isContextSnapshot } from '../lib/gemini/context-sync.js';

const initial = [{role:'system',content:'private system instructions'}, {role:'user',content:'private dialogue'}];
const reply = 'private response';
const followup = [...initial, {role:'assistant',content:reply}, {role:'user',content:'next'}];

test('diagnostics: ordinary append unchanged', () => {
    const checkpoint = captureContext(initial, reply);
    assert.equal(planContext(followup, checkpoint).compatible, true);
    assert.equal(planContext(followup, checkpoint).difference, undefined);
});
test('diagnostics: content and metadata changes remain rejected and are separately identified', () => {
    const checkpoint = captureContext(initial, reply);
    const changed = [{...initial[0],content:'updated private system'}, {...initial[1],name:'private metadata'}, ...followup.slice(2)];
    const plan = planContext(changed, checkpoint);
    assert.equal(plan.reason, 'history_changed');
    assert.equal(plan.compatible, false);
    assert.equal(plan.difference.changedCount, 2);
    assert.deepEqual(plan.difference.changes.map(c=>c.kind), ['content_changed','metadata_changed']);
    assert.equal(JSON.stringify(plan.difference).includes('private'), false);
    assert.equal(JSON.stringify(checkpoint).includes('private'), false);
});
test('diagnostics: moving instructions diagnosed without allowing reuse', () => {
    const note = {role:'system',content:'private note'};
    const checkpoint = captureContext([...initial,note], reply);
    const current = [...followup,note];
    const plan = planContext(current, checkpoint);
    assert.equal(plan.reason, 'history_changed');
    assert.equal(plan.difference.changes[0].kind, 'message_found_elsewhere');
    assert.equal(plan.difference.changes[0].matchedAt, 4);
    assert.deepEqual(plan.difference.replyMatchIndices,[2]);
});
test('diagnostics: legacy checkpoint remains supported and can locate moved messages', () => {
    const note = {role:'system',content:'private note'};
    const checkpoint = captureContext([...initial,note], reply);
    delete checkpoint.messageDetails;
    assert.equal(isContextSnapshot(checkpoint),true);
    const plan = planContext([...followup,note],checkpoint);
    assert.equal(plan.difference.previousDetailsAvailable,false);
    assert.equal(plan.difference.changes[0].matchedAt,4);
});
test('diagnostics: bounded report, no unknown role text disclosure, checkpoint stays below 2MiB', () => {
    const messages = Array.from({length:10000},()=>({role:'private role',content:'secret'}));
    const cp = captureContext(messages, reply);
    assert.ok(Buffer.byteLength(JSON.stringify(cp)) < 2*1024*1024);
    assert.ok(!JSON.stringify(cp).includes('private'));
    const plan = planContext([{role:'user',content:'different'}], cp);
    assert.equal(plan.difference.changedCount,10000);
    assert.equal(plan.difference.changes.length,12);
    assert.ok(!JSON.stringify(plan.difference).includes('private'));
});
