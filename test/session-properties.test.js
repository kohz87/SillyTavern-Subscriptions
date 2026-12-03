import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureContext, planContext, stableJson } from '../lib/gemini/context-sync.js';
import { GeminiSessionManager, geminiSessionKey } from '../lib/gemini/session-manager.js';
import { fc, check } from './property-helpers.js';

const text = fc.string({ maxLength: 80 }).map((s) => `x${s}`);
const message = fc.record({ role: fc.constantFrom('system', 'developer', 'user'), content: text });
const history = fc.array(message, { minLength: 1, maxLength: 20 });
const identity = { sessionId: 'property-chat', workload: 'narrative', sessionEpoch: 0 };
const agentHash = 'a'.repeat(64);
const append = (messages, reply, content = 'next') => [...messages, { role: 'assistant', content: reply }, { role: 'user', content }];

async function registry(run, options = {}) {
    const directory = mkdtempSync(join(tmpdir(), 'st-session-property-'));
    try { return await run(new GeminiSessionManager({ directory, ...options })); }
    finally { rmSync(directory, { recursive: true, force: true }); }
}

test('property: SES-01 exact append preserves every new instruction and rejects any historical edit', () => {
    check(fc.property(history, text, history, fc.nat(), (messages, reply, tail, index) => {
        const checkpoint = captureContext(messages, reply);
        const next = [...messages, { role: 'assistant', content: `\n${reply}  ` }, ...tail];
        const before = stableJson(next);
        const plan = planContext(next, checkpoint);
        assert.equal(plan.compatible, true);
        assert.deepEqual(plan.deltaMessages, tail);
        const changed = structuredClone(next);
        changed[index % messages.length].content += '\u0000edited';
        assert.equal(planContext(changed, checkpoint).compatible, false);
        const metadata = structuredClone(next);
        metadata[index % messages.length].unknownFutureField = 'changed';
        assert.equal(planContext(metadata, checkpoint).compatible, false);
        assert.equal(stableJson(next), before);
    }));
});

test('property: SES-02 swipes, regenerate, prefill, hiding and reordered history cannot resume', () => {
    check(fc.property(history, text, text, (messages, reply, user) => {
        const checkpoint = captureContext(messages, reply);
        const next = append(messages, reply, user);
        for (const changed of [messages, next.slice(1), [...next, { role: 'assistant', content: 'prefill' }],
            append(messages, `${reply}\u0000changed`, user), [next.at(-1), ...next.slice(0, -1)]]) {
            assert.equal(planContext(changed, checkpoint).compatible, false);
        }
    }));
});

test('property: SES-03 stable key ordering and diagnostics never expose submitted text', () => {
    check(fc.property(history, text, fc.jsonValue(), (messages, reply, metadata) => {
        const marker = 'PRIVATE-PROMPT-MARKER-';
        const input = messages.map((m) => ({ ...m, content: marker + m.content, metadata }));
        const reordered = input.map((m) => ({ metadata: m.metadata, content: m.content, role: m.role }));
        assert.equal(stableJson(input), stableJson(reordered));
        const checkpoint = captureContext(input, marker + reply);
        const next = append(reordered, marker + reply);
        next[0] = { ...next[0], content: 'different' };
        const plan = planContext(next, checkpoint);
        assert.equal(plan.reason, 'history_changed');
        assert.equal(JSON.stringify({ checkpoint, difference: plan.difference }).includes(marker), false);
        assert.ok(plan.difference.changes.length <= 12);
        assert.ok(plan.difference.replyMatchIndices.length <= 4);
    }));
});

test('property: SES-04 changing dynamic context requires rebuild even with the same accepted reply', () => {
    check(fc.property(fc.integer({ min: 1, max: 40000 }), fc.integer({ min: 1, max: 400 }), (size, growth) => {
        const old = [{ role: 'system', content: 'S'.repeat(size) }, { role: 'user', content: 'U'.repeat(size + 3) }];
        const checkpoint = captureContext(old, 'unchanged reply');
        const next = append([{ role: 'system', content: 'S'.repeat(size + growth) }, { role: 'user', content: 'U' }], 'unchanged reply');
        const plan = planContext(next, checkpoint);
        assert.equal(plan.reason, 'history_changed');
        assert.equal(plan.difference.changedCount, 2);
        assert.deepEqual(plan.difference.replyMatchIndices, [2]);
        assert.equal(plan.difference.changes[0].oldChars, size);
    }), { numRuns: 80, examples: [[34180, 313]] });
});

test('property: SES-05 session keys isolate identity, workload and reset epoch without path traversal', () => {
    check(fc.property(text, text, fc.nat({ max: 10000 }), (sessionId, workload, epoch) => {
        const scope = { sessionId, workload, sessionEpoch: epoch };
        const key = geminiSessionKey(scope);
        assert.match(key, /^[a-f0-9]{64}$/);
        assert.equal(key, geminiSessionKey({ ...scope, sessionEpoch: String(epoch) }));
        for (const other of [{ ...scope, sessionId: sessionId + 'x' }, { ...scope, workload: workload + 'x' }, { ...scope, sessionEpoch: epoch + 1 }]) {
            assert.notEqual(key, geminiSessionKey(other));
        }
    }));
});

test('property: SES-06 leased history cannot be mutated after preparation or through caller aliases', async () => {
    await check(fc.asyncProperty(history, text, async (generated, reply) => registry(async (manager) => {
        const messages = structuredClone(generated);
        const original = structuredClone(messages);
        await manager.withSession({ identity, messages, fingerprint: 'runtime' }, async (lease) => {
            assert.throws(() => { lease.deltaMessages[0].content = 'changed'; }, TypeError);
            assert.throws(() => { lease.deltaMessages.push({ role: 'user', content: 'changed' }); }, TypeError);
            messages[0].content = 'external mutation';
            lease.commit({ conversationId: 'conv-immutable', responseText: reply, agentHash });
        });
        await manager.withSession({ identity, messages: append(original, reply), fingerprint: 'runtime' }, async (lease) => {
            assert.equal(lease.action, 'resume');
            assert.throws(() => { lease.deltaMessages[0].content = 'changed'; }, TypeError);
            lease.commit({ conversationId: 'conv-immutable', responseText: 'done', agentHash });
        });
    })), { numRuns: 40 });
});

const command = fc.record({
    kind: fc.constantFrom('turn', 'turn', 'restart', 'reset', 'expire', 'runtime'),
    request: fc.constantFrom('append', 'edit', 'regenerate', 'prefill'),
    mode: fc.constantFrom('adaptive', 'persistent'),
    outcome: fc.constantFrom('success', 'success', 'fail', 'abort', 'discard'),
});
test('property: SES-10 expiry and routing reason use one decision-time clock sample', async () => {
    await check(fc.asyncProperty(fc.constantFrom('adaptive', 'persistent'), fc.integer({ min: 10, max: 10000 }), async (mode, ttl) => {
        let clock = () => 1000;
        await registry(async (manager) => {
            const messages = [{ role: 'user', content: 'initial' }];
            await manager.withSession({ identity, messages, fingerprint: 'r' }, async (lease) => {
                lease.commit({ conversationId: 'conv-clock', responseText: 'reply', agentHash });
            });
            let tick = 1000 + ttl - 1;
            clock = () => tick++;
            await manager.withSession({ identity, mode, messages: append(messages, 'reply'), fingerprint: 'r' }, async (lease) => {
                assert.equal(lease.action, 'resume');
                assert.equal(lease.reason, 'append_only');
                lease.commit({ conversationId: 'conv-clock', responseText: 'next reply', agentHash });
            });
        }, { now: () => clock(), retentionMs: ttl });
    }), { numRuns: 30 });
});
test('property: SES-07 generated lifecycle traces match an independent checkpoint model', async () => {
    await check(fc.asyncProperty(fc.array(command, { minLength: 1, maxLength: 25 }), async (commands) => {
        let now = 1000;
        await registry(async (initialManager) => {
            let manager = initialManager, state = null, saved = null, runtime = 'r', turn = 0;
            for (const cmd of commands) {
                now++;
                if (cmd.kind === 'restart') { manager = new GeminiSessionManager({ directory: manager.directory, now: () => now, retentionMs: 50 }); continue; }
                if (cmd.kind === 'reset') { await manager.reset(identity); state = null; continue; }
                if (cmd.kind === 'expire') { now += 100; continue; }
                if (cmd.kind === 'runtime') { runtime += 'r'; continue; }
                turn++;
                let messages = saved ? append(saved.messages, saved.reply, `new-${turn}`) : [{ role: 'user', content: `first-${turn}` }];
                if (cmd.request === 'edit') messages[0] = { ...messages[0], content: `edited-${turn}` };
                if (cmd.request === 'regenerate' && saved) messages = structuredClone(saved.messages);
                if (cmd.request === 'prefill') messages = [...messages, { role: 'assistant', content: 'prefix' }];
                const compatible = state === 'ready' && saved && saved.expires > now && saved.runtime === runtime
                    && saved.resumable && cmd.request === 'append';
                const reject = cmd.mode === 'persistent' && state !== null && !compatible;
                let called = false;
                const controller = new AbortController();
                const promise = manager.withSession({ identity, messages, fingerprint: runtime, mode: cmd.mode, signal: controller.signal }, async (lease) => {
                    called = true;
                    assert.equal(lease.action, compatible ? 'resume' : 'new');
                    assert.equal(manager.inspect(identity).state, 'inflight');
                    const cid = compatible ? saved.cid : `conv-${turn}`;
                    if (cmd.outcome === 'discard') { lease.discard('generated-discard'); return; }
                    lease.commit({ conversationId: cid, responseText: `reply-${turn}`, agentHash });
                    if (cmd.outcome === 'fail') throw new Error('generated failure');
                    if (cmd.outcome === 'abort') { controller.abort(); return; }
                    saved = { messages: structuredClone(messages), reply: `reply-${turn}`, runtime, cid,
                        resumable: messages.at(-1).role !== 'assistant', expires: now + 50 };
                });
                if (reject) { await assert.rejects(promise, { httpStatus: 409 }); assert.equal(called, false); }
                else {
                    if (cmd.outcome === 'fail') await assert.rejects(promise, /generated failure/);
                    else if (cmd.outcome === 'abort') await assert.rejects(promise, { name: 'AbortError' });
                    else await promise;
                    state = cmd.outcome === 'success' ? 'ready' : 'invalid';
                    assert.equal(manager.inspect(identity).state, state);
                }
            }
        }, { now: () => now, retentionMs: 50 });
    }), { numRuns: 60 });
});

test('property: SES-08 aborted waiters never release an active predecessor or reorder surviving requests', async () => {
    await check(fc.asyncProperty(fc.array(fc.boolean(), { minLength: 1, maxLength: 8 }), async (canceled) => registry(async (manager) => {
        let release, entered;
        const gate = new Promise((r) => { release = r; });
        const started = new Promise((r) => { entered = r; });
        const order = [];
        const opts = { identity, messages: [{ role: 'user', content: 'hi' }], fingerprint: 'runtime' };
        const first = manager.withSession(opts, async () => { order.push(-1); entered(); await gate; });
        await started;
        const controllers = canceled.map(() => new AbortController());
        const waiting = controllers.map((controller, i) => manager.withSession({ ...opts, signal: controller.signal }, async () => { order.push(i); }));
        const settled = Promise.allSettled(waiting);
        canceled.forEach((cancel, i) => { if (cancel) controllers[i].abort(); });
        await new Promise((r) => setImmediate(r));
        assert.deepEqual(order, [-1]);
        release();
        await first;
        const results = await settled;
        assert.deepEqual(order, [-1, ...canceled.flatMap((cancel, i) => cancel ? [] : [i])]);
        results.forEach((result, i) => assert.equal(result.status, canceled[i] ? 'rejected' : 'fulfilled'));
    })), { numRuns: 40 });
});

test('property: SES-09 registry admission and replacement stay within configured capacity', async () => {
    await check(fc.asyncProperty(fc.integer({ min: 1, max: 6 }), fc.array(fc.nat({ max: 12 }), { minLength: 1, maxLength: 25 }), async (maxSessions, scopes) => registry(async (manager) => {
        for (const id of scopes) {
            const scoped = { ...identity, sessionId: `chat-${id}` };
            await manager.withSession({ identity: scoped, messages: [{ role: 'user', content: 'request' }], fingerprint: 'runtime' }, async (lease) => {
                lease.commit({ conversationId: `conv-${id}`, responseText: 'reply', agentHash });
            });
            assert.ok(readdirSync(manager.directory).filter((file) => /^[a-f0-9]{64}\.json$/.test(file)).length <= maxSessions);
            assert.equal(manager.inspect(scoped).state, 'ready');
        }
    }, { maxSessions })), { numRuns: 40 });
});
