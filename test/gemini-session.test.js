import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { captureContext, planContext } from '../lib/gemini/context-sync.js';
import { GeminiSessionManager, geminiSessionKey } from '../lib/gemini/session-manager.js';

const identity = { sessionId: 'st-user-1/character-avatar/chat-file-1', workload: 'narrative', sessionEpoch: 0 };
const fingerprint = 'agent-v1/gemini-model/effort-high/subscription/home-1';
const agentHash = 'a'.repeat(64);
const initial = [{ role: 'system', content: 'World state: the gate is open.' }, { role: 'user', content: 'Enter the gate.' }];
const reply = 'You enter the gate.';
const followup = [...initial, { role: 'assistant', content: reply }, { role: 'user', content: 'Look around.' }];
const reply2 = 'A merchant waits nearby.';
const followup2 = [...followup, { role: 'assistant', content: reply2 }, { role: 'user', content: 'Greet the merchant.' }];
const usage1 = { input_tokens: 23176, output_tokens: 68, thinking_tokens: 63, cache_read_tokens: 0, total_tokens: 23244 };
const usage2 = { input_tokens: 25504, output_tokens: 124, thinking_tokens: 114, cache_read_tokens: 21127, total_tokens: 25628 };
const usage3 = { input_tokens: 27820, output_tokens: 163, thinking_tokens: 148, cache_read_tokens: 42533, total_tokens: 27983 };

function fixture(t, options = {}) {
    const directory = mkdtempSync(join(tmpdir(), 'subscriptions-gemini-session-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    return new GeminiSessionManager({ directory, ...options });
}

function options(overrides = {}) {
    return { identity, mode: 'adaptive', fingerprint, messages: initial, ...overrides };
}

async function establish(manager, overrides = {}, commit = {}) {
    return manager.withSession(options(overrides), async (lease) => {
        lease.commit({ conversationId: 'conv-main', responseText: reply, usage: usage1, lastStepIndex: 3, agentHash, ...commit });
        return lease;
    });
}

function deferred() {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
}

test('context reuse requires the full accepted request and delivered assistant reply', () => {
    const checkpoint = captureContext(initial, reply);
    const plan = planContext(followup, checkpoint);
    assert.equal(plan.compatible, true);
    assert.equal(plan.reason, 'append_only');
    assert.deepEqual(plan.deltaMessages, [{ role: 'user', content: 'Look around.' }]);
    assert.equal(JSON.stringify(checkpoint).includes('gate'), false);
    // The current folder trims the history response, so ST's outer whitespace
    // cleanup does not force a fresh session; content changes still do.
    const whitespace = [...initial, { role: 'assistant', content: `\n${reply}  ` }, followup.at(-1)];
    assert.equal(planContext(whitespace, checkpoint).compatible, true);
    assert.equal(planContext([...initial, { role: 'assistant', content: `${reply} Extra sentence.` }, followup.at(-1)], checkpoint).reason, 'assistant_changed');
});

test('mutated or shortened ST context never resumes through an approximate prefix', () => {
    const checkpoint = captureContext(initial, reply);
    const cases = [
        ['world-state update', [{ ...initial[0], content: 'World state: the gate is closed.' }, ...followup.slice(1)]],
        ['edited user', [initial[0], { ...initial[1], content: 'Leave the gate.' }, ...followup.slice(2)]],
        ['hidden/summary history', [initial[0], { role: 'system', content: 'Memory: already inside.' }, followup.at(-1)]],
        ['swipe', [...initial, { role: 'assistant', content: 'You stayed outside.' }, followup.at(-1)]],
        ['regenerate', initial],
        ['continue', [...initial, { role: 'assistant', content: reply }]],
        ['new assistant prefill', [...followup, { role: 'assistant', content: 'You' }]],
        ['new unknown history field', [{ ...initial[0], name: 'Different character' }, ...followup.slice(1)]],
    ];
    for (const [label, messages] of cases) assert.equal(planContext(messages, checkpoint).compatible, false, label);
});

test('new post-history instructions remain in delta messages', () => {
    const checkpoint = captureContext(initial, reply);
    const messages = [...initial, { role: 'assistant', content: reply }, { role: 'system', content: 'New scene note.' }, followup.at(-1)];
    assert.deepEqual(planContext(messages, checkpoint).deltaMessages, messages.slice(3));
    const prefill = captureContext([...initial, { role: 'assistant', content: 'You' }], ' enter.');
    assert.equal(prefill.resumable, false);
    assert.equal(planContext(followup, prefill).reason, 'previous_continuation');
});

test('successful native sessions survive manager restart and retain cumulative counters/step index', async (t) => {
    const manager = fixture(t);
    const first = await establish(manager);
    assert.equal(first.action, 'new');
    assert.equal(first.previousUsage, null);
    assert.match(first.agentName, /^st-subscriptions-session-/);
    const resumed = await manager.withSession(options({ messages: followup }), async (lease) => {
        assert.equal(lease.action, 'resume');
        assert.equal(lease.conversationId, 'conv-main');
        assert.equal(lease.agentName, first.agentName);
        assert.equal(lease.agentHash, agentHash);
        assert.equal(lease.previousStepIndex, 3);
        assert.deepEqual(lease.previousUsage, usage1);
        assert.deepEqual(lease.deltaMessages, [followup.at(-1)]);
        lease.commit({ conversationId: 'conv-main', responseText: reply2, usage: usage2, lastStepIndex: 6 });
        return 'done';
    });
    assert.equal(resumed, 'done');
    const restarted = new GeminiSessionManager({ directory: manager.directory });
    await restarted.withSession(options({ messages: followup2 }), async (lease) => {
        assert.equal(lease.action, 'resume');
        assert.equal(lease.previousStepIndex, 6);
        assert.deepEqual(lease.previousUsage, usage2);
        lease.commit({ conversationId: 'conv-main', responseText: 'The merchant waves.', usage: usage3, lastStepIndex: 9 });
    });
    assert.equal(restarted.inspect(identity).turnCount, 3);
    assert.deepEqual(restarted.inspect(identity).cumulativeUsage, usage3);
});

test('mapping files contain hashes/counters only and use private permissions', async (t) => {
    const manager = fixture(t);
    await establish(manager);
    const files = readdirSync(manager.directory);
    assert.deepEqual(files, [`${geminiSessionKey(identity)}.json`]);
    const path = join(manager.directory, files[0]);
    const stored = readFileSync(path, 'utf8');
    for (const secret of ['World state', 'Enter the gate', reply, identity.sessionId, fingerprint]) assert.equal(stored.includes(secret), false, secret);
    if (process.platform !== 'win32') {
        assert.equal(statSync(path).mode & 0o777, 0o600);
        assert.equal(statSync(manager.directory).mode & 0o777, 0o700);
    }
});

test('explicit chat/workload/epoch identities are isolated and filenames cannot traverse', async (t) => {
    const manager = fixture(t);
    const others = [
        { ...identity, sessionId: 'another-st-user/same-character/same-chat' },
        { ...identity, workload: 'npc-state' },
        { ...identity, sessionEpoch: 1 },
        { ...identity, sessionId: '../../outside/path' },
    ];
    await establish(manager);
    for (const other of others) {
        assert.notEqual(geminiSessionKey(other), geminiSessionKey(identity));
        await manager.withSession(options({ identity: other, messages: followup }), async (lease) => {
            assert.equal(lease.action, 'new');
            assert.equal(lease.conversationId, null);
            lease.commit({ conversationId: `conv-${others.indexOf(other)}`, responseText: reply2, agentHash });
        });
    }
    assert.equal(readdirSync(manager.directory).length, 5);
    assert.throws(() => geminiSessionKey({ workload: 'narrative' }), /explicit session ID/);
    assert.throws(() => geminiSessionKey({ sessionId: 'chat' }), /explicit workload/);
});

test('adaptive rebuilds changed context with a fresh agent identity; persistent fails closed until reset', async (t) => {
    const manager = fixture(t);
    const original = await establish(manager);
    const changed = [{ ...initial[0], content: 'New world state.' }, ...followup.slice(1)];
    let called = false;
    await assert.rejects(manager.withSession(options({ messages: changed, mode: 'persistent' }), async () => { called = true; }), { httpStatus: 409 });
    assert.equal(called, false);
    assert.equal(manager.inspect(identity).conversationId, 'conv-main');
    const fresh = await establish(manager, { messages: changed }, { conversationId: 'conv-new', responseText: reply2 });
    assert.equal(fresh.action, 'new');
    assert.equal(fresh.reason, 'history_changed');
    assert.notEqual(fresh.agentName, original.agentName);
    assert.equal(fresh.previousUsage, null);
    const reset = await manager.reset(identity);
    assert.equal(reset.conversationId, 'conv-new');
    assert.equal(manager.inspect(identity), null);
    assert.equal((await establish(manager, { mode: 'persistent' })).action, 'new');
});

test('runtime changes, expiry, and interrupted checkpoints prevent resumption', async (t) => {
    let now = 1000;
    const manager = fixture(t, { now: () => now, retentionMs: 100 });
    await establish(manager);
    await manager.withSession(options({ messages: followup, fingerprint: 'another-model' }), async (lease) => {
        assert.equal(lease.reason, 'runtime_changed');
    });
    await establish(manager);
    now = 1101;
    await manager.withSession(options({ messages: followup }), async (lease) => {
        assert.equal(lease.action, 'new');
        assert.equal(lease.reason, 'expired');
    });
    await establish(manager);
    const path = join(manager.directory, `${geminiSessionKey(identity)}.json`);
    const crashed = JSON.parse(readFileSync(path, 'utf8'));
    crashed.state = 'inflight';
    crashed.context = null;
    writeFileSync(path, JSON.stringify(crashed));
    const restarted = new GeminiSessionManager({ directory: manager.directory, now: () => now });
    await restarted.withSession(options({ messages: followup }), async (lease) => {
        assert.equal(lease.action, 'new');
        assert.equal(lease.reason, 'interrupted_turn');
    });
});

test('partial output, aborts, thrown errors, and discarded completions do not retain sessions', async (t) => {
    const manager = fixture(t);
    await establish(manager);
    await assert.rejects(manager.withSession(options({ messages: followup }), async () => { throw new Error('upstream failed after text'); }), /upstream failed/);
    assert.equal(manager.inspect(identity).state, 'invalid');
    assert.equal(manager.inspect(identity).lastReason, 'failed_turn');
    await establish(manager);
    await manager.withSession(options({ messages: followup }), async () => {});
    assert.equal(manager.inspect(identity).state, 'invalid');
    const controller = new AbortController();
    await assert.rejects(manager.withSession(options({ signal: controller.signal }), async (lease) => {
        lease.commit({ conversationId: 'conv-aborted', responseText: reply, usage: usage1, agentHash });
        controller.abort();
    }), { name: 'AbortError' });
    assert.equal(manager.inspect(identity).state, 'invalid');
    assert.equal(manager.inspect(identity).lastReason, 'aborted_turn');
    await manager.withSession(options(), async (lease) => {
        lease.commit({ conversationId: 'conv-truncated', responseText: reply, agentHash });
        lease.discard('stop_sequence');
        assert.equal(lease.discardReason, 'stop_sequence');
    });
    assert.equal(manager.inspect(identity).state, 'invalid');
    assert.equal(manager.inspect(identity).lastReason, 'stop_sequence');
});

test('same-session requests serialize, including across manager instances', async (t) => {
    const manager = fixture(t);
    const secondManager = new GeminiSessionManager({ directory: manager.directory });
    const entered = deferred();
    const release = deferred();
    let secondEntered = false;
    const first = manager.withSession(options(), async (lease) => {
        assert.equal(manager.inspect(identity).state, 'inflight');
        entered.resolve();
        await release.promise;
        lease.commit({ conversationId: 'conv-main', responseText: reply, agentHash });
    });
    await entered.promise;
    const second = secondManager.withSession(options({ messages: followup }), async (lease) => {
        secondEntered = true;
        assert.equal(lease.action, 'resume');
        lease.commit({ conversationId: 'conv-main', responseText: reply2 });
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(secondEntered, false);
    release.resolve();
    await Promise.all([first, second]);
    assert.equal(secondEntered, true);
});

test('an aborted queued request neither invalidates its predecessor nor releases later requests early', async (t) => {
    const manager = fixture(t);
    const entered = deferred();
    const release = deferred();
    let thirdEntered = false;
    const first = manager.withSession(options(), async (lease) => {
        entered.resolve();
        await release.promise;
        lease.commit({ conversationId: 'conv-main', responseText: reply, agentHash });
    });
    await entered.promise;
    const controller = new AbortController();
    const second = manager.withSession(options({ messages: followup, signal: controller.signal }), async () => assert.fail('aborted waiter ran'));
    controller.abort();
    await assert.rejects(second, { name: 'AbortError' });
    const third = manager.withSession(options({ messages: followup }), async (lease) => {
        thirdEntered = true;
        assert.equal(lease.action, 'resume');
        lease.commit({ conversationId: 'conv-main', responseText: reply2 });
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(thirdEntered, false);
    release.resolve();
    await Promise.all([first, third]);
});

test('independent workload executes while narrative is waiting, and reset waits for its own active turn', async (t) => {
    const manager = fixture(t);
    const entered = deferred();
    const release = deferred();
    const first = manager.withSession(options(), async (lease) => {
        entered.resolve();
        await release.promise;
        lease.commit({ conversationId: 'conv-main', responseText: reply, agentHash });
    });
    await entered.promise;
    await establish(manager, { identity: { ...identity, workload: 'memory' } }, { conversationId: 'conv-memory' });
    let resetDone = false;
    const reset = manager.reset(identity).then((r) => { resetDone = true; return r; });
    await new Promise((r) => setImmediate(r));
    assert.equal(resetDone, false);
    release.resolve();
    await first;
    assert.equal((await reset).conversationId, 'conv-main');
    assert.equal(manager.inspect(identity), null);
    assert.equal(manager.inspect({ ...identity, workload: 'memory' }).conversationId, 'conv-memory');
});

test('malformed records rebuild without storing message text or selecting an arbitrary conversation', async (t) => {
    const manager = fixture(t);
    await establish(manager);
    const path = join(manager.directory, `${geminiSessionKey(identity)}.json`);
    writeFileSync(path, '{not-json');
    const lease = await establish(manager);
    assert.equal(lease.action, 'new');
    assert.equal(lease.reason, 'invalid_checkpoint');
    await assert.rejects(manager.withSession(options({ messages: followup }), async (next) => {
        next.commit({ conversationId: 'some-other-conversation', responseText: reply2 });
    }), /different conversation ID/);
    assert.equal(manager.inspect(identity).state, 'invalid');
    await assert.rejects(establish(manager, {}, { usage: { cache_read_tokens: -1 } }), /Invalid AGY usage/);
    assert.equal(manager.inspect(identity).state, 'invalid');
});

test('retention bounds mappings without deleting unrelated files or active identities', async (t) => {
    let now = 1000;
    const manager = fixture(t, { maxSessions: 2, now: () => now });
    await establish(manager);
    now++;
    const other = { ...identity, workload: 'world-state' };
    await establish(manager, { identity: other });
    writeFileSync(join(manager.directory, 'unrelated.txt'), 'leave alone');
    now++;
    await establish(manager, { identity: { ...identity, workload: 'npc-state' } });
    assert.equal(manager.inspect(identity), null);
    assert.equal(manager.inspect(other).conversationId, 'conv-main');
    assert.equal(readFileSync(join(manager.directory, 'unrelated.txt'), 'utf8'), 'leave alone');
    assert.equal(readdirSync(manager.directory).filter((f) => f.endsWith('.json')).length, 2);
});

test('null cumulative usage and a known step index remain valid for per-step accounting', async (t) => {
    const manager = fixture(t);
    await establish(manager, {}, { usage: null, lastStepIndex: 7 });
    await manager.withSession(options({ messages: followup }), async (lease) => {
        assert.equal(lease.action, 'resume');
        assert.equal(lease.previousUsage, null);
        assert.equal(lease.previousStepIndex, 7);
    });
});

test('diagnostics preserve measured per-turn usage independently of cumulative usage', async (t) => {
    const manager = fixture(t);
    await establish(manager);
    const lastUsage = {
        prompt_tokens: 23455, completion_tokens: 56, total_tokens: 23511,
        prompt_tokens_details: { cached_tokens: 21127, ignored: 'not retained' },
        completion_tokens_details: { reasoning_tokens: 51 }, ignored: 'not retained',
    };
    await manager.withSession(options({ messages: followup }), async (lease) => {
        lease.commit({ conversationId: 'conv-main', responseText: reply2, usage: usage2,
            lastUsage, usageSource: 'cumulative-delta', usageWarning: 'step-usage-disagrees', lastStepIndex: -1 });
    });
    const metadata = manager.inspect(identity);
    assert.deepEqual(metadata.cumulativeUsage, usage2);
    assert.equal(metadata.lastUsage.prompt_tokens, 23455);
    assert.equal(metadata.lastUsage.prompt_tokens_details.cached_tokens, 21127);
    assert.equal(metadata.lastUsage.ignored, undefined);
    assert.equal(metadata.lastUsage.prompt_tokens_details.ignored, undefined);
    assert.equal(metadata.usageSource, 'cumulative-delta');
    assert.equal(metadata.usageWarning, 'step-usage-disagrees');
    assert.equal(metadata.lastStepIndex, null);
});


test('restart preflight rebuilds missing agent before native invocation and sends the complete request', async t => {
    const manager = fixture(t);
    await establish(manager);
    const before = manager.inspect(identity);
    const restarted = new GeminiSessionManager({ directory: manager.directory });
    let checks = 0;
    await restarted.withSession(options({ messages: followup, verifyResumeAgent: candidate => {
        checks++;
        assert.deepEqual(candidate, { name: before.agentName, hash: before.agentHash });
        assert.ok(Object.isFrozen(candidate));
        return false;
    } }), async lease => {
        assert.equal(lease.action, 'new');
        assert.equal(lease.reason, 'session_agent_missing_or_changed');
        assert.deepEqual(lease.deltaMessages, followup);
        assert.equal(lease.conversationId, null);
        assert.equal(lease.previousUsage, null);
        assert.equal(lease.previousStepIndex, null);
        assert.notEqual(lease.agentName, before.agentName);
        lease.commit({ conversationId: 'new-native-id', responseText: reply2, agentHash, lastStepIndex: 1 });
    });
    assert.equal(checks, 1);
    assert.equal(restarted.inspect(identity).conversationId, 'new-native-id');
    assert.equal(restarted.inspect(identity).turnCount, 1);
});

test('Persistent refuses a missing agent without provider invocation or checkpoint mutation', async t => {
    const manager = fixture(t);
    await establish(manager);
    const path = join(manager.directory, `${geminiSessionKey(identity)}.json`);
    const original = readFileSync(path, 'utf8');
    await assert.rejects(manager.withSession(options({
        mode: 'persistent', messages: followup, verifyResumeAgent: () => false,
    }), async () => assert.fail('Must not invoke provider')), error =>
        error.httpStatus === 409 && /session_agent_missing_or_changed/.test(error.message));
    assert.equal(readFileSync(path, 'utf8'), original);
});

test('a valid local agent preserves cold-cache or restart reuse; incompatible requests never call verifier', async t => {
    const manager = fixture(t);
    await establish(manager, {}, { usage: { ...usage1, cache_read_tokens: 0 } });
    const restarted = new GeminiSessionManager({ directory: manager.directory });
    await restarted.withSession(options({ messages: followup, verifyResumeAgent: () => true }), async lease => {
        assert.equal(lease.action, 'resume');
        assert.equal(lease.reason, 'append_only');
        assert.deepEqual(lease.deltaMessages, [followup.at(-1)]);
        lease.commit({ conversationId: 'conv-main', responseText: reply2, agentHash, lastStepIndex: 6 });
    });
    await restarted.withSession(options({ messages: [{ role: 'user', content: 'Different history' }],
        verifyResumeAgent: () => assert.fail('No compatible resume to verify') }), async lease => {
        assert.equal(lease.action, 'new');
    });
});
