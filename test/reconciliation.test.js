import test from 'node:test';
import assert from 'node:assert/strict';
import { captureContext } from '../lib/gemini/context-sync.js';
import { compareCanonicalMessages, planCanonicalContext, describeCanonicalPlan } from '../lib/gemini/reconciliation-plan.js';

const s = (content) => ({ role: 'system', content });
const u = (content) => ({ role: 'user', content });
const a = (content) => ({ role: 'assistant', content });
const old = [s('preset'), u('first')];
const context = captureContext(old, 'accepted reply');
const next = [...old, a('accepted reply'), u('second')];
const run = (messages = next, overrides = {}) => planCanonicalContext(messages, {
    workload: 'chat', previousWorkload: 'chat', previousContext: context, ...overrides,
});

test('exact append transmits only new messages, not the already delivered reply', () => {
    const result = run();
    assert.equal(result.action, 'append');
    assert.deepEqual(result.messagesToSend, [u('second')]);
});

test('new session sends entire canonical prompt', () => {
    const result = planCanonicalContext(old, { workload: 'chat' });
    assert.equal(result.action, 'bootstrap');
    assert.equal(result.messagesToSend, old);
});

test('unverified or incompatible states fail closed', () => {
    for (const overrides of [
        { previousContext: null, hasPrevious: true },
        { nativeReady: false }, { reset: true }, { runtimeMatches: false },
        { checkpointObserved: true }, { previousWorkload: 'extension' },
    ]) {
        const result = run(next, overrides);
        assert.equal(result.action, 'rebuild');
        assert.equal(result.messagesToSend, next);
    }
    for (const messages of [
        [s('changed preset'), ...next.slice(1)],
        next.slice(1),
        [...old, a('regenerated reply'), u('second')],
        [...next.slice(0, -1), a('prefill')],
    ]) assert.equal(run(messages).action, 'rebuild');
});

test('post-history instructions moving or changing do not authorize append', () => {
    const previous = [s('preset'), u('first'), s('post history: v1')];
    const current = [s('preset'), u('first'), a('accepted reply'), u('second'), s('post history: v2')];
    assert.equal(run(current, { previousContext: captureContext(previous, 'accepted reply') }).action, 'rebuild');
});

test('extension and unknown workloads never enter narrative append', () => {
    for (const workload of ['extension', 'unspecified', undefined]) {
        const result = run(next, { workload });
        assert.equal(result.action, 'isolated-task');
        assert.equal(result.messagesToSend, next);
    }
});

test('comparison counts exact occurrences, including repeated messages', () => {
    const result = compareCanonicalMessages([u('x'), u('x'), u('y')], [u('x'), u('y'), u('z')]);
    assert.deepEqual([result.exactPrefix, result.exactSuffix, result.matchingOccurrences,
        result.removedOccurrences, result.addedOccurrences], [1, 0, 2, 1, 1]);
    const identical = compareCanonicalMessages(old, old);
    assert.equal(identical.exactPrefix, old.length);
    assert.equal(identical.exactSuffix, 0);
});

test('property: mutations of any verified prefix message cannot authorize append', () => {
    for (let count = 1; count <= 40; count++) {
        const prior = Array.from({ length: count }, (_, i) => u('turn ' + i));
        const cp = captureContext(prior, 'reply');
        const appended = [...prior, a('reply'), u('new')];
        assert.equal(run(appended, { previousContext: cp }).action, 'append');
        for (let i = 0; i < count; i++) {
            const changed = appended.map((m, j) => i === j ? { ...m, content: m.content + ' changed' } : m);
            assert.equal(run(changed, { previousContext: cp }).action, 'rebuild');
        }
    }
});

test('report contains no input or output content', () => {
    const report = JSON.stringify(describeCanonicalPlan(run(), next));
    assert.equal(report.includes('accepted reply'), false);
    assert.equal(report.includes('preset'), false);
    assert.equal(report.includes('second'), false);
});
