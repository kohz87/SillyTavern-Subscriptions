import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GeminiSessionManager, geminiSessionKey } from '../lib/gemini/session-manager.js';
import { telemetryUsage } from '../lib/gemini/session-telemetry.js';

const scope = (overrides = {}) => ({ sessionId: 'private-chat', sessionEpoch: 'epoch-1', workload: 'narrative',
    sessionMode: 'shared', sessionPool: true, ...overrides });
const agentHash = 'a'.repeat(64);
const messages = [{ role: 'system', content: 'Private instructions' }, { role: 'user', content: 'Task' }];
const lastUsage = { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120,
    prompt_tokens_details: { cached_tokens: 80 }, completion_tokens_details: { reasoning_tokens: 15 } };
function fixture(t) {
    const directory = mkdtempSync(join(tmpdir(), 'subs-intel-manager-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    let time = 100000, cid = 0;
    const now = () => time;
    const manager = new GeminiSessionManager({ directory, now });
    const call = (model, extra = {}, invoke = null, target = manager) => target.withSession({
        identity: scope(), fingerprint: 'runtime:' + model, mode: 'shared', runtimeModel: model,
        telemetryEffort: 'low', messages, recordTelemetry: true, ...extra,
    }, async lease => {
        if (invoke) await invoke(lease);
        else lease.commit({ conversationId: lease.conversationId ?? 'native-' + ++cid,
            agentHash, responseText: 'Private response', lastUsage, usageSource: 'steps' });
        return lease;
    });
    const lane = (model, identity = scope()) => manager.inspect(identity)?.lanes.find(l => l.model === model);
    const events = (identity = scope(), target = manager) => target.inspectTelemetry(identity).events;
    return { directory, manager, call, lane, events, now, tick: ms => { time += ms; },
        peer: () => new GeminiSessionManager({ directory, now }) };
}

test('INTEL-MANAGER-01 telemetry survives independent rebuilds/restart, tracks per-turn usage and never includes raw prompt', async t => {
    const h = fixture(t);
    await h.call('carbon', { maxTurns: 2 });
    const initial = h.lane('carbon');
    await h.call('hydrogen', { identity: scope({ workload: 'extension' }) });
    const hydrogen = h.lane('hydrogen');
    h.tick(50);
    await h.call('carbon', { maxTurns: 2, messages: [messages[0], { role: 'user', content: 'Different task' }] });
    assert.equal(h.lane('carbon').conversationId, initial.conversationId);
    await h.call('carbon', { maxTurns: 2 });
    assert.equal(h.lane('carbon').lastReason, 'turn_limit');
    assert.notEqual(h.lane('carbon').conversationId, initial.conversationId);
    assert.equal(h.lane('hydrogen').conversationId, hydrogen.conversationId);
    const history = h.events(scope(), h.peer());
    assert.equal(history.length, 4);
    assert.deepEqual(history.map(e => e.action), ['new','new','resume','new']);
    assert.equal(history[3].reason, 'turn_limit');
    assert.equal(history[0].snapshot.unchangedBytes, null);
    assert.equal(history[2].snapshot.unchangedMessages, 1);
    assert.equal(telemetryUsage(history[2].usage).fresh, 20);
    assert.equal(history[2].effort, 'low');
    assert.equal(history[2].laneId, initial.laneId);
    assert.equal(h.events(scope({ sessionEpoch: 'new' })).length, 0);
    assert.equal(h.events(scope({ sessionId: 'different-chat' })).length, 0);
    const journal = readFileSync(join(h.directory, 'telemetry', geminiSessionKey(scope()) + '.json'), 'utf8');
    for (const secret of ['private-chat', 'Private instructions', 'Different task', 'Private response', 'runtime:carbon']) {
        assert.ok(!journal.includes(secret));
    }
});

test('INTEL-MANAGER-02 individual lane reset is scoped, generation-guarded and preserves sibling history', async t => {
    const h = fixture(t);
    await h.call('carbon'); await h.call('hydrogen');
    const a = h.lane('carbon'), b = h.lane('hydrogen');
    const control = { laneId: b.laneId, expectedAgentName: b.agentName, recordTelemetry: true };
    await assert.rejects(h.manager.resetLane(scope({ sessionId: 'different' }), control), { httpStatus: 404 });
    await assert.rejects(h.manager.resetLane(scope({ sessionEpoch: 'different' }), control), { httpStatus: 404 });
    await assert.rejects(h.manager.resetLane(scope({ sessionPool: false }), control), { httpStatus: 400 });
    await assert.rejects(h.manager.resetLane(scope(), { ...control, laneId: '../escape' }), { httpStatus: 400 });
    await h.manager.resetLane(scope(), control);
    assert.equal(h.lane('hydrogen'), undefined);
    assert.equal(h.lane('carbon').conversationId, a.conversationId);
    assert.equal(h.events().at(-1).reason, 'lane_reset');
    await h.call('hydrogen');
    const newB = h.lane('hydrogen');
    assert.notEqual(newB.conversationId, b.conversationId);
    assert.equal(newB.laneId, b.laneId);
    await assert.rejects(h.manager.resetLane(scope(), control), { httpStatus: 409 });
    assert.equal(h.lane('hydrogen').conversationId, newB.conversationId);
    assert.equal((await h.call('carbon')).conversationId, a.conversationId);
});

test('INTEL-MANAGER-03 lane reset queues behind a rebuild and rejects the old generation', async t => {
    const h = fixture(t);
    await h.call('carbon', { maxTurns: 2 });
    await h.call('carbon', { maxTurns: 2 });
    const old = h.lane('carbon');
    let release, entered;
    const gate = new Promise(r => { release = r; });
    const start = new Promise(r => { entered = r; });
    const rebuild = h.call('carbon', { maxTurns: 2 }, async l => {
        assert.equal(l.action, 'new');
        entered(); await gate;
        l.commit({ conversationId: 'rebuilt', agentHash, responseText: 'ok', lastUsage });
    });
    await start;
    const reset = h.manager.resetLane(scope(), { laneId: old.laneId, expectedAgentName: old.agentName });
    // Attach rejection before releasing the queued rebuild.
    const guarded = assert.rejects(reset, { httpStatus: 409 });
    release();
    await Promise.all([rebuild, guarded]);
    assert.equal(h.lane('carbon').conversationId, 'rebuilt');
});

test('INTEL-MANAGER-04 discard/failure events do not fabricate counters, diagnostics off has no side effect', async t => {
    const h = fixture(t);
    await h.call('carbon', { recordTelemetry: false });
    assert.equal(h.events().length, 0);
    const a = h.lane('carbon');
    await h.call('hydrogen', {}, lease => lease.discard('stop_sequence'));
    await assert.rejects(h.call('hydrogen', {}, () => { throw Object.assign(new Error('private provider error'), { httpStatus: 429 }); }), /private provider error/);
    assert.equal(h.events().length, 2);
    assert.equal(h.events()[0].outcome, 'discarded');
    assert.equal(h.events()[0].discardReason, 'stop_sequence');
    assert.equal(h.events()[1].outcome, 'failed');
    assert.equal(h.events()[1].httpStatus, 429);
    assert.equal(h.events()[1].usage, null);
    assert.ok(!JSON.stringify(h.events()).includes('private provider error'));
    assert.equal(h.lane('carbon').conversationId, a.conversationId);
    await h.manager.reset(scope(), { recordTelemetry: true });
    assert.equal(h.manager.inspect(scope()), null);
    assert.equal(h.events().at(-1).reason, 'pool_reset');
});
test('INTEL-MANAGER-05 monitoring I/O failure never changes checkpoint or original error', async t => {
    const h = fixture(t);
    // Prevent creation of the telemetry directory while the registry is writable.
    writeFileSync(join(h.directory, 'telemetry'), 'blocked');
    await h.call('carbon');
    const a = h.lane('carbon');
    assert.equal(a.state, 'ready');
    assert.equal(h.manager.inspectTelemetry(scope()).available, false);
    assert.equal((await h.call('carbon')).conversationId, a.conversationId);
    assert.equal(h.lane('carbon').turnCount, 2);
    const original = new Error('fixture failure');
    await assert.rejects(h.call('hydrogen', {}, () => { throw original }), err => err === original);
    assert.equal(h.lane('carbon').conversationId, a.conversationId);
    await h.manager.resetLane(scope(), { laneId: a.laneId, expectedAgentName: a.agentName, recordTelemetry: true });
    assert.equal(h.lane('carbon'), undefined);
});
