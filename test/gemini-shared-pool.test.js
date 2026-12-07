// Real filesystem and session-manager regression tests. No provider calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GeminiSessionManager } from '../lib/gemini/session-manager.js';
import { sharedRequestMessages, sharedRequestBytes } from '../lib/gemini/shared-context.js';

const group = (overrides = {}) => ({
    sessionId: 'private-test-chat', workload: 'narrative', sessionEpoch: 'epoch-1',
    sessionMode: 'shared', sessionPool: true, ...overrides,
});
const runtime = (model, effort = 'high') => ({
    fingerprint: JSON.stringify({ model, effort, runtime: 'fixture' }),
    runtimeModel: model, runtimeEffort: effort,
});
const messages = [{ role: 'system', content: 'Private current instructions.' }, { role: 'user', content: 'Current task.' }];
const agentHash = 'a'.repeat(64);

function fixture(t, options = {}) {
    const directory = mkdtempSync(join(tmpdir(), 'subscriptions-pool-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    let clock = 100000, nextId = 0;
    const now = () => clock;
    const manager = new GeminiSessionManager({ directory, now, ...options });
    const peer = () => new GeminiSessionManager({ directory, now, ...options });
    const tick = (ms) => { clock += ms; };
    const call = (model, overrides = {}, fn = null, target = manager) =>
        target.withSession({ identity: group(), mode: 'shared', messages, ...runtime(model), ...overrides }, async (lease) => {
            if (fn) await fn(lease);
            else lease.commit({ conversationId: lease.conversationId ?? 'native-' + ++nextId,
                agentHash, responseText: 'Completed.', usage: { input_tokens: 100 + nextId, cache_read_tokens: 20 + nextId },
                lastStepIndex: (lease.previousStepIndex ?? -1) + 1,
                lastUsage: { prompt_tokens: 120, completion_tokens: 2, total_tokens: 122,
                    prompt_tokens_details: { cached_tokens: 20 } }, usageSource: 'steps' });
            return lease;
        });
    const lane = (model, effort = 'high', scope = group(), target = manager) =>
        target.inspect(scope)?.lanes.find((l) => l.model === model && l.effort === effort);
    return { manager, peer, directory, call, lane, tick };
}

test('POOL-01 A/B/A/C/B/A retains independent native IDs, agents and usage under default limits', async t => {
    const h = fixture(t);
    const first = new Map();
    const counts = new Map();
    for (const [index, model] of ['carbon', 'argon', 'carbon', 'hydrogen', 'argon', 'carbon'].entries()) {
        const input = [{ role: 'system', content: 'Current state ' + index }, { role: 'user', content: 'Task ' + index }];
        const prior = h.lane(model);
        const lease = await h.call(model, { identity: group({ workload: index % 2 ? 'extension' : 'narrative' }), messages: input });
        const current = h.lane(model);
        const count = (counts.get(model) ?? 0) + 1;
        counts.set(model, count);
        assert.equal(lease.action, count === 1 ? 'new' : 'resume');
        assert.equal(lease.reason, count === 1 ? 'new_session' : 'shared_session');
        assert.deepEqual(lease.deltaMessages, sharedRequestMessages(input));
        assert.equal(current.contextPolicy, 'request-snapshot');
        assert.equal(current.turnCount, count);
        assert.equal(current.expiresAt - current.updatedAt, 30 * 60 * 1000);
        assert.equal(current.maxTurns, 32);
        assert.equal(current.contextBudgetBytes, 720000);
        if (!first.has(model)) first.set(model, current);
        else {
            assert.equal(lease.conversationId, first.get(model).conversationId);
            assert.equal(lease.agentName, first.get(model).agentName);
            assert.deepEqual(lease.previousUsage, prior.cumulativeUsage);
            assert.equal(lease.previousStepIndex, prior.lastStepIndex);
        }
        assert.equal(current.submittedBytes, (prior?.submittedBytes ?? 0) + sharedRequestBytes(sharedRequestMessages(input)) + Buffer.byteLength('Completed.'));
    }
    const pool = h.manager.inspect(group({ workload: 'another-extension' }));
    assert.equal(pool.lanes.length, 3);
    assert.equal(new Set(pool.lanes.map(l => l.conversationId)).size, 3);
    assert.equal(new Set(pool.lanes.map(l => l.agentName)).size, 3);
    const restarted = h.peer();
    const resume = await h.call('carbon', {}, null, restarted);
    assert.equal(resume.conversationId, first.get('carbon').conversationId);
    assert.equal(h.lane('carbon').turnCount, 4);
    const files = readdirSync(h.directory).map(name => readFileSync(join(h.directory, name), 'utf8')).join('');
    for (const secret of [group().sessionId, 'Current state 0', 'Task 0', 'Completed.', runtime('carbon').fingerprint]) {
        assert.ok(!files.includes(secret), 'checkpoint must not contain raw identity, prompt, output or fingerprint');
        assert.ok(!JSON.stringify(pool).includes(secret), 'diagnostics must not contain raw identity, prompt, output or fingerprint');
    }
});

test('POOL-02 same model different effort, runtime configuration, chat and epoch stay isolated', async t => {
    const h = fixture(t);
    await h.call('carbon');
    const original = h.lane('carbon');
    await h.call('carbon', runtime('carbon', 'low'));
    const low = h.lane('carbon', 'low');
    assert.notEqual(low.conversationId, original.conversationId);
    await h.call('carbon', { ...runtime('carbon'), fingerprint: 'different-backend-or-cli-version' });
    assert.equal(h.manager.inspect(group()).lanes.length, 3);
    const otherChat = group({ sessionId: 'other-chat' });
    const otherEpoch = group({ sessionEpoch: 'epoch-2' });
    await h.call('carbon', { identity: otherChat });
    await h.call('carbon', { identity: otherEpoch });
    assert.equal(h.manager.inspect(otherChat).lanes.length, 1);
    assert.equal(h.manager.inspect(otherEpoch).lanes.length, 1);
    assert.equal((await h.call('carbon')).conversationId, original.conversationId);
    assert.equal((await h.call('carbon', runtime('carbon', 'low'))).conversationId, low.conversationId);
});

test('POOL-03 legacy Shared is unchanged and cannot consume pooled lane state', async t => {
    const h = fixture(t);
    const legacy = group({ sessionPool: undefined });
    await h.call('carbon', { identity: legacy });
    const before = h.manager.inspect(legacy);
    await h.call('carbon');
    const pooled = h.lane('carbon');
    assert.notEqual(before.conversationId, pooled.conversationId);
    assert.equal((await h.call('carbon', { identity: legacy })).conversationId, before.conversationId);
    const switched = await h.call('argon', { identity: legacy });
    assert.equal(switched.reason, 'runtime_changed');
    assert.equal(switched.action, 'new');
    assert.equal((await h.call('carbon')).conversationId, pooled.conversationId);
});

test('POOL-04 failure, discarded result, idle expiry and call budget affect only their lane', async t => {
    const h = fixture(t);
    await h.call('carbon');
    const a = h.lane('carbon').conversationId;
    await h.call('argon');
    await assert.rejects(h.call('argon', {}, async () => { throw new Error('failed fixture'); }), /failed fixture/);
    assert.equal(h.lane('argon').state, 'invalid');
    assert.equal((await h.call('carbon')).conversationId, a);
    assert.equal((await h.call('argon')).reason, 'invalidated_turn');
    await h.call('argon', {}, l => l.discard('stop_sequence'));
    assert.equal(h.lane('argon').state, 'invalid');
    await h.call('argon', { retentionMs: 100, maxTurns: 2 });
    h.tick(100);
    assert.equal((await h.call('argon', { retentionMs: 100, maxTurns: 2 })).reason, 'expired');
    assert.equal((await h.call('argon', { retentionMs: 100, maxTurns: 2 })).action, 'resume');
    assert.equal((await h.call('argon', { retentionMs: 100, maxTurns: 2 })).reason, 'turn_limit');
    assert.equal((await h.call('carbon')).conversationId, a);
    const bytes = sharedRequestBytes(sharedRequestMessages(messages));
    await h.call('hydrogen', { contextBudgetBytes: bytes + 20 });
    assert.equal((await h.call('hydrogen', { contextBudgetBytes: bytes + 20 })).reason, 'context_budget');
    assert.equal((await h.call('carbon')).conversationId, a);
});

test('POOL-05 explicit group reset clears all lanes, preserves other chats, rejects oversized reset before mutation', async t => {
    const h = fixture(t);
    const other = group({ sessionId: 'unrelated' });
    await h.call('carbon'); await h.call('argon');
    await h.call('carbon', { identity: group({ sessionPool: undefined }) });
    await h.call('carbon', { identity: other });
    const before = h.manager.inspect(group());
    await assert.rejects(h.call('carbon', { resetRequest: true, contextBudgetBytes: 1 }), { httpStatus: 413 });
    assert.deepEqual(h.manager.inspect(group()), before);
    const reset = await h.call('hydrogen', { resetRequest: true });
    assert.equal(reset.reason, 'requested_reset');
    assert.equal(reset.action, 'new');
    assert.equal(h.manager.inspect(group()).lanes.length, 1);
    assert.equal(h.manager.inspect(group({ sessionPool: undefined })), null);
    assert.equal(h.manager.inspect(other).lanes.length, 1);
    await h.call('carbon');
    const result = await h.manager.reset(group());
    assert.equal(result.count, 2);
    assert.equal(h.manager.inspect(group()), null);
    assert.equal(h.manager.inspect(other).lanes.length, 1);
});

test('POOL-06 group queue serializes mixed runtimes across manager instances and orders reset', async t => {
    const h = fixture(t);
    let release, entered;
    const gate = new Promise(r => { release = r; });
    const started = new Promise(r => { entered = r; });
    let secondStarted = false;
    const first = h.call('carbon', {}, async l => {
        entered(); await gate;
        l.commit({ conversationId: 'first', agentHash, responseText: 'ok' });
    });
    await started;
    const other = h.call('argon', {}, l => {
        secondStarted = true; l.commit({ conversationId: 'second', agentHash, responseText: 'ok' });
    }, h.peer());
    const reset = h.peer().reset(group());
    await Promise.resolve(); await Promise.resolve();
    assert.equal(secondStarted, false);
    release();
    await Promise.all([first, other, reset]);
    assert.equal(secondStarted, true);
    assert.equal(h.manager.inspect(group()), null);
});

test('POOL-07 capacity pruning cannot evict an inflight pool in a different chat', async t => {
    const h = fixture(t, { maxSessions: 2 });
    await h.call('carbon'); await h.call('argon');
    let release, entered;
    const gate = new Promise(r => { release = r; });
    const started = new Promise(r => { entered = r; });
    const active = h.call('carbon', {}, async l => {
        entered(); await gate;
        l.commit({ conversationId: l.conversationId, agentHash, responseText: 'ok' });
    });
    await started;
    try {
        await assert.rejects(h.call('hydrogen', { identity: group({ sessionId: 'unrelated' }) }), { httpStatus: 503 });
        assert.equal(h.manager.inspect(group()).lanes.length, 2);
    } finally { release(); await active; }
    h.tick(1);
    await h.call('hydrogen');
    assert.equal(h.manager.inspect(group()).lanes.length, 2);
    assert.ok(h.lane('hydrogen'));
});

test('POOL-08 corrupt group binding fails closed without invalidating a sibling', async t => {
    const h = fixture(t);
    await h.call('carbon'); await h.call('argon');
    const carbon = h.lane('carbon');
    const argon = h.lane('argon');
    const path = readdirSync(h.directory).map(name => join(h.directory, name))
        .find(p => JSON.parse(readFileSync(p, 'utf8')).runtimeModel === 'argon');
    const record = JSON.parse(readFileSync(path, 'utf8'));
    record.poolGroup = 'b'.repeat(64);
    writeFileSync(path, JSON.stringify(record));
    assert.equal(h.manager.inspect(group()).lanes.length, 1);
    const rebuilt = await h.call('argon');
    assert.equal(rebuilt.action, 'new');
    assert.equal(rebuilt.reason, 'invalid_checkpoint');
    assert.notEqual(h.lane('argon').conversationId, argon.conversationId);
    assert.equal((await h.call('carbon')).conversationId, carbon.conversationId);
});

test('POOL-09 malformed pool flags and runtime labels are rejected before provider work', async t => {
    const h = fixture(t);
    for (const overrides of [{ identity: group({ sessionPool: 'true' }) },
        { identity: group({ sessionMode: undefined }), mode: 'adaptive' }, { runtimeModel: 'bad\nlabel' },
        { runtimeEffort: {} }]) {
        await assert.rejects(h.call('carbon', overrides, () => assert.fail('provider must not run')), { httpStatus: 400 });
    }
    assert.equal(h.manager.inspect(group()), null);
});

test('property: POOL-10 deterministic mixed model/workload traces retain each lane until its own limit', async t => {
    const h = fixture(t);
    let seed = 0x12345678;
    const rand = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
    const oracle = new Map();
    const models = ['carbon', 'argon', 'hydrogen'];
    for (let i = 0; i < 120; i++) {
        const model = models[(rand() >>> 16) % models.length];
        const workload = rand() & 1 ? 'narrative' : 'extension';
        const previous = oracle.get(model);
        const lease = await h.call(model, { identity: group({ workload }) });
        const state = h.lane(model);
        const resume = previous && previous.turnCount < 32;
        assert.equal(lease.action, resume ? 'resume' : 'new');
        assert.equal(state.turnCount, resume ? previous.turnCount + 1 : 1);
        if (resume) assert.equal(state.conversationId, previous.conversationId);
        else if (previous) { assert.equal(lease.reason, 'turn_limit'); assert.notEqual(state.conversationId, previous.conversationId); }
        oracle.set(model, state);
        for (const [otherModel, expected] of oracle) assert.equal(h.lane(otherModel).conversationId, expected.conversationId);
    }
});
