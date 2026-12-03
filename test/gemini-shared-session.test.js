import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GeminiSessionManager, geminiSessionKey } from '../lib/gemini/session-manager.js';
import { contextHash, stableJson } from '../lib/gemini/context-sync.js';
import {
    SHARED_REQUEST_INSTRUCTIONS, SHARED_SESSION_TTL_MS, sharedRequestBytes,
    sharedRequestMessages, validateSharedRequest,
} from '../lib/gemini/shared-context.js';
import { fc, check } from './property-helpers.js';

const identity = { sessionId: 'account/character/chat', workload: 'narrative', sessionEpoch: '0', sessionMode: 'shared' };
const messages = [{ role: 'system', content: 'The gate is open.' }, { role: 'user', content: 'Enter the gate.' }];
const agentHash = 'a'.repeat(64);
const content = fc.string({ maxLength: 80 }).map((s) => `Private snapshot: ${s}`);
const message = fc.record({ role: fc.constantFrom('system', 'developer', 'assistant', 'user', 'tool'), content });
const history = fc.tuple(fc.array(message, { maxLength: 12 }), content)
    .map(([head, text]) => [...head, { role: 'user', content: text }]);

async function registry(run, options = {}) {
    const directory = mkdtempSync(join(tmpdir(), 'st-shared-session-'));
    try { return await run(new GeminiSessionManager({ directory, ...options })); }
    finally { rmSync(directory, { recursive: true, force: true }); }
}

function options(overrides = {}) {
    return { identity, mode: 'shared', messages, fingerprint: 'agy/model/account', ...overrides };
}

async function complete(manager, overrides = {}, response = 'Done.') {
    return manager.withSession(options(overrides), async (lease) => {
        lease.commit({ conversationId: lease.conversationId ?? `conversation-${lease.agentName}`,
            responseText: response, agentHash });
        return lease;
    });
}

function deferred() {
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    return { promise, resolve };
}

test('property: SHARED-01 only explicit Shared mode joins workload labels within an exact chat and epoch', () => {
    check(fc.property(content, content, fc.nat({ max: 100000 }), (sessionId, workload, epoch) => {
        const base = { sessionId, workload, sessionEpoch: epoch };
        const strictKey = geminiSessionKey(base);
        assert.equal(strictKey, contextHash(stableJson({ sessionId, workload, sessionEpoch: String(epoch) })));
        const shared = { ...base, sessionMode: 'shared' };
        assert.equal(geminiSessionKey(shared), geminiSessionKey({ ...shared, workload: `${workload}-aux` }));
        assert.notEqual(strictKey, geminiSessionKey(shared));
        for (const other of [{ ...shared, sessionId: sessionId + 'x' }, { ...shared, sessionEpoch: epoch + 1 },
            { ...base, workload: workload + 'x' }]) assert.notEqual(geminiSessionKey(shared), geminiSessionKey(other));
        assert.throws(() => geminiSessionKey({ ...shared, workload: '' }), /explicit workload/);
    }));
});

test('property: SHARED-02 framed snapshots retain every input message, role and metadata without modifying callers', () => {
    check(fc.property(history, fc.jsonValue(), (generated, metadata) => {
        const original = generated.map((m) => ({ ...m, metadata }));
        const before = stableJson(original);
        const framed = sharedRequestMessages(original);
        assert.deepEqual(framed[0], { role: 'system', content: SHARED_REQUEST_INSTRUCTIONS });
        assert.deepEqual(framed.slice(1), original);
        assert.equal(stableJson(original), before);
        assert.equal(sharedRequestBytes(framed), Buffer.byteLength(stableJson(framed), 'utf8'));
    }));
});

test('property: SHARED-03 rewritten prompts and alternating workloads reuse one native ID without borrowing old request text', async () => {
    await check(fc.asyncProperty(fc.array(history, { minLength: 4, maxLength: 8 }), async (requests) => registry(async (manager) => {
        let nativeId;
        let agentName;
        let bytes = 0;
        for (const [index, request] of requests.entries()) {
            const workload = index % 2 ? 'npc-extraction' : 'narrative';
            const scope = { ...identity, workload };
            const lease = await complete(manager, { identity: scope, messages: request });
            assert.equal(lease.action, index === 0 ? 'new' : 'resume');
            assert.equal(lease.reason, index === 0 ? 'new_session' : 'shared_session');
            assert.equal(stableJson(lease.deltaMessages), stableJson(sharedRequestMessages(request)));
            const state = manager.inspect(identity);
            if (index === 0) { nativeId = state.conversationId; agentName = state.agentName; }
            assert.equal(state.conversationId, nativeId);
            assert.equal(state.agentName, agentName);
            assert.equal(state.lastWorkload, workload);
            assert.equal(state.turnCount, index + 1);
            assert.equal(state.contextPolicy, 'request-snapshot');
            bytes += sharedRequestBytes(sharedRequestMessages(request)) + Buffer.byteLength('Done.');
            assert.equal(state.submittedBytes, bytes);
        }
        const contents = readdirSync(manager.directory).map((name) => readFileSync(join(manager.directory, name), 'utf8')).join('');
        assert.equal(contents.includes('Private snapshot:'), false);
        assert.equal(contents.includes(identity.sessionId), false);
        assert.equal(contents.includes('Done.'), false);
        const restarted = new GeminiSessionManager({ directory: manager.directory });
        assert.equal((await complete(restarted, { messages: requests[0] })).conversationId, nativeId);
    })), { numRuns: 40 });
});

test('Shared mode requires matching explicit identity mode and validates limits before provider invocation', async () => registry(async (manager) => {
    for (const override of [
        { identity: { ...identity, sessionMode: undefined } }, { mode: 'adaptive' },
        { maxTurns: 1 }, { maxTurns: 201 }, { maxTurns: '32' }, { contextBudgetBytes: 0 },
        { contextBudgetBytes: 720001 }, { contextBudgetBytes: Infinity }, { resetRequest: 'true' },
    ]) {
        await assert.rejects(manager.withSession(options(override), () => assert.fail('Invalid requests must not call the provider')), { httpStatus: 400 });
    }
    assert.equal(manager.inspect(identity), null);
}));

test('property: SHARED-04 request/reset/workload snapshots cannot mutate while queued and shared calls serialize across managers', async () => {
    await check(fc.asyncProperty(content, content, async (prompt, changed) => registry(async (manager) => {
        const entered = deferred();
        const release = deferred();
        const peer = new GeminiSessionManager({ directory: manager.directory });
        const first = manager.withSession(options(), async (lease) => {
            entered.resolve();
            await release.promise;
            lease.commit({ conversationId: 'one-conversation', responseText: 'First.', agentHash });
        });
        await entered.promise;
        let secondEntered = false;
        const mutableScope = { ...identity, workload: 'extraction' };
        const mutableMessages = [{ role: 'user', content: prompt }];
        const second = peer.withSession(options({ identity: mutableScope, messages: mutableMessages }), async (lease) => {
            secondEntered = true;
            assert.equal(lease.action, 'resume');
            assert.equal(lease.conversationId, 'one-conversation');
            assert.equal(lease.workload, 'extraction');
            assert.deepEqual(lease.deltaMessages.slice(1), [{ role: 'user', content: prompt }]);
            assert.throws(() => { lease.deltaMessages[1].content = 'mutated'; }, TypeError);
            assert.throws(() => { lease.deltaMessages.push({ role: 'user', content: 'mutated' }); }, TypeError);
            lease.commit({ conversationId: 'one-conversation', responseText: 'Second.' });
        });
        mutableScope.workload = 'mutated';
        mutableMessages[0].content = changed;
        await new Promise((r) => setImmediate(r));
        assert.equal(secondEntered, false);
        release.resolve();
        await Promise.all([first, second]);
        assert.equal(manager.inspect(identity).lastWorkload, 'extraction');
    })), { numRuns: 20 });
});

test('Shared reset waits for all same-scope workloads while unrelated chats and exact sessions remain independent', async () => registry(async (manager) => {
    const entered = deferred();
    const release = deferred();
    const first = manager.withSession(options(), async (lease) => {
        entered.resolve();
        await release.promise;
        lease.commit({ conversationId: 'shared-main', responseText: 'First.', agentHash });
    });
    await entered.promise;
    let resetComplete = false;
    const reset = manager.reset({ ...identity, workload: 'auxiliary' }).then((result) => { resetComplete = true; return result; });
    const other = { ...identity, sessionId: 'another-chat' };
    const exact = { ...identity, sessionMode: undefined };
    await complete(manager, { identity: other });
    await complete(manager, { mode: 'adaptive', identity: exact });
    assert.equal(resetComplete, false);
    release.resolve();
    await first;
    assert.equal((await reset).conversationId, 'shared-main');
    assert.equal(manager.inspect(identity), null);
    assert.equal(manager.inspect(other).state, 'ready');
    assert.equal(manager.inspect(exact).state, 'ready');
}));

test('property: SHARED-05 inactivity is sliding from completed calls and expires exactly at the configured boundary', async () => {
    await check(fc.asyncProperty(fc.integer({ min: 2, max: 300000 }), async (ttl) => {
        let now = 1000;
        await registry(async (manager) => {
            await complete(manager, { retentionMs: ttl });
            assert.equal(manager.inspect(identity).expiresAt, now + ttl);
            now += ttl - 1;
            assert.equal((await complete(manager, { retentionMs: ttl, identity: { ...identity, workload: 'aux' } })).action, 'resume');
            assert.equal(manager.inspect(identity).expiresAt, now + ttl);
            now += ttl;
            assert.equal(manager.inspect(identity).expired, true);
            const next = await complete(manager, { retentionMs: ttl });
            assert.equal(next.action, 'new');
            assert.equal(next.reason, 'expired');
            assert.equal(manager.inspect(identity).turnCount, 1);
        }, { now: () => now });
    }), { numRuns: 40 });
    await registry(async (manager) => {
        await complete(manager);
        assert.equal(manager.inspect(identity).expiresAt, 1000 + SHARED_SESSION_TTL_MS);
    }, { now: () => 1000, retentionMs: 999 });
});

test('property: SHARED-06 explicit reset, runtime changes and call limits rebuild with fresh agents', async () => {
    await check(fc.asyncProperty(fc.integer({ min: 2, max: 8 }), async (maxTurns) => registry(async (manager) => {
        let oldAgent;
        for (let index = 0; index <= maxTurns; index++) {
            const lease = await complete(manager, { maxTurns });
            assert.equal(lease.action, index === 0 || index === maxTurns ? 'new' : 'resume');
            if (index === 0) oldAgent = lease.agentName;
            if (index === maxTurns) {
                assert.equal(lease.reason, 'turn_limit');
                assert.notEqual(lease.agentName, oldAgent);
                assert.equal(manager.inspect(identity).turnCount, 1);
            }
        }
        const reset = await complete(manager, { resetRequest: true, maxTurns });
        assert.equal(reset.action, 'new');
        assert.equal(reset.reason, 'requested_reset');
        const changed = await complete(manager, { fingerprint: 'another-model', maxTurns });
        assert.equal(changed.action, 'new');
        assert.equal(changed.reason, 'runtime_changed');
        assert.notEqual(reset.agentName, changed.agentName);
        assert.equal(changed.previousUsage, null);
        assert.equal(changed.previousStepIndex, null);
    })), { numRuns: 30 });
});

test('property: SHARED-07 byte budget allows an exact boundary, rebuilds before overflow and rejects oversized single snapshots', async () => {
    await check(fc.asyncProperty(content, async (prompt) => registry(async (manager) => {
        const request = [{ role: 'user', content: prompt }];
        const requestBytes = sharedRequestBytes(sharedRequestMessages(request));
        // The second request exactly reaches the budget before its reply.
        const contextBudgetBytes = requestBytes * 2 + Buffer.byteLength('Done.');
        const opts = { messages: request, contextBudgetBytes };
        await complete(manager, opts);
        assert.equal((await complete(manager, opts)).action, 'resume');
        const third = await complete(manager, opts);
        assert.equal(third.action, 'new');
        assert.equal(third.reason, 'context_budget');
        assert.equal(manager.inspect(identity).submittedBytes, requestBytes + Buffer.byteLength('Done.'));
        const before = manager.inspect(identity);
        await assert.rejects(manager.withSession(options({ ...opts, contextBudgetBytes: requestBytes - 1 }), () => assert.fail('Oversized snapshots must not generate')), { httpStatus: 413 });
        assert.deepEqual(manager.inspect(identity), before);
    })), { numRuns: 40 });
});

test('Shared rejects task-specific agent spills and truncation before generation or invalidating a valid session', async () => registry(async (manager) => {
    const large = [{ role: 'system', content: 'x'.repeat(210000) }, { role: 'user', content: 'Proceed.' }];
    assert.throws(() => validateSharedRequest(sharedRequestMessages(large)), { httpStatus: 413, code: 'gemini_shared_input_limit' });
    await assert.rejects(manager.withSession(options({ messages: large }), () => assert.fail('Shared must never freeze task instructions in an agent')), { httpStatus: 413 });
    assert.equal(manager.inspect(identity), null);
    await complete(manager);
    const before = manager.inspect(identity);
    await assert.rejects(manager.withSession(options({ messages: large }), () => assert.fail('Oversized shared resume must not generate')), { httpStatus: 413 });
    assert.deepEqual(manager.inspect(identity), before);
    const oversized = [{ role: 'system', content: 'x'.repeat(719000) }, { role: 'user', content: 'Proceed.' }];
    await assert.rejects(manager.withSession(options({ messages: oversized }), () => assert.fail('Truncated request must not generate')), { httpStatus: 413 });
    assert.deepEqual(manager.inspect(identity), before);
}));

test('property: SHARED-08 partial, failed, aborted and discarded turns never become reusable across workloads', async () => {
    await check(fc.asyncProperty(fc.constantFrom('discard', 'throw', 'abort', 'uncommitted'), async (outcome) => registry(async (manager) => {
        await complete(manager);
        const controller = new AbortController();
        const call = manager.withSession(options({ identity: { ...identity, workload: 'aux' }, signal: controller.signal }), async (lease) => {
            if (outcome === 'discard') lease.discard('stop_sequence');
            else if (outcome === 'throw') throw new Error('Model failed');
            else if (outcome === 'abort') {
                lease.commit({ conversationId: lease.conversationId, responseText: 'Partial' });
                controller.abort();
            }
        });
        if (outcome === 'throw' || outcome === 'abort') await assert.rejects(call);
        else await call;
        assert.equal(manager.inspect(identity).state, 'invalid');
        const next = await complete(manager);
        assert.equal(next.action, 'new');
        assert.equal(next.reason, 'invalidated_turn');
        assert.equal(next.previousUsage, null);
    })), { numRuns: 24 });
});

test('malformed Shared metadata fails closed and legacy exact records remain readable', async () => registry(async (manager) => {
    await complete(manager);
    const path = join(manager.directory, `${geminiSessionKey(identity)}.json`);
    const valid = JSON.parse(readFileSync(path, 'utf8'));
    for (const patch of [{ submittedBytes: -1 }, { submittedBytes: null }, { maxTurns: null }, { contextBudgetBytes: null }, { mode: 'unknown' }]) {
        writeFileSync(path, JSON.stringify({ ...valid, ...patch }));
        assert.equal(manager.inspect(identity), null);
        const rebuilt = await complete(manager);
        assert.equal(rebuilt.action, 'new');
        assert.equal(rebuilt.reason, 'invalid_checkpoint');
    }
    const exact = { ...identity, sessionMode: undefined };
    await complete(manager, { mode: 'adaptive', identity: exact });
    const exactPath = join(manager.directory, `${geminiSessionKey(exact)}.json`);
    const legacy = JSON.parse(readFileSync(exactPath, 'utf8'));
    delete legacy.mode;
    writeFileSync(exactPath, JSON.stringify(legacy));
    assert.equal(manager.inspect(exact).state, 'ready');
    assert.equal(manager.inspect(exact).contextPolicy, 'exact-history');
}));
