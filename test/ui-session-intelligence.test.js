import test from 'node:test';
import assert from 'node:assert/strict';
import { geminiTurnMetrics, summarizeGeminiHistory, estimateGeminiLaneCalls,
    geminiLaneResetBody, pluginFetch, installGeminiSharedProfileBridge, loadSettings, GEMINI_SHARED_PROFILE_BODY } from '../index.js';

const laneId = 'a'.repeat(64);
const lane = { laneId, agentName: 'st-subscriptions-session-' + 'a'.repeat(16) + '-' + 'b'.repeat(12),
    conversationId: 'native-A', state: 'ready', maxTurns: 32, turnCount: 3, submittedBytes: 387956, contextBudgetBytes: 720000 };
const usage = (prompt, cached, completion = 20, reasoning = 15) => ({ prompt_tokens: prompt,
    prompt_tokens_details: { cached_tokens: cached }, completion_tokens: completion,
    completion_tokens_details: { reasoning_tokens: reasoning } });
const retained = (overrides = {}) => ({ laneId, conversationId: 'native-A', outcome: 'retained',
    action: 'resume', usage: usage(100, 80), requestBytes: 130000, responseBytes: 6000, ...overrides });

test('INTEL-UI-01 weighted cache share and fresh totals use only measured per-turn pairs', () => {
    const events = [retained({ action: 'new', usage: usage(100, 0) }), retained({ usage: usage(300, 240) }),
        retained({ usage: { prompt_tokens: 999999 } }), { ...retained(), outcome: 'failed' },
        { ...retained(), outcome: 'reset', action: null }, retained({ laneId: 'b'.repeat(64), usage: usage(1000, 1000) })];
    const s = summarizeGeminiHistory(events, laneId);
    assert.equal(s.retained, 3);
    assert.equal(s.measured, 2);
    assert.equal(s.fresh, 160);
    assert.equal(s.cached, 240);
    assert.equal(s.cacheRate, 0.6);
    assert.equal(s.meanFresh, 80);
    assert.equal(s.resumeShare, 0.75);
    assert.equal(s.failed, 1);
    assert.equal(s.resets, 1);
    assert.equal(s.reasoning, 30);
    assert.equal(s.visible, 10);
    assert.equal(summarizeGeminiHistory([]).fresh, null);
    assert.equal(geminiTurnMetrics(usage(100, 101)).fresh, null);
    assert.equal(geminiTurnMetrics(usage(100, 0)).fresh, 100);
});
test('INTEL-UI-02 forecast uses only current generation recent measured bytes and respects both limits', () => {
    const events = [retained({ conversationId: 'old', requestBytes: 1, responseBytes: 1 }),
        retained(), retained(), retained({ outcome: 'failed', requestBytes: 1, responseBytes: 1 })];
    const e = estimateGeminiLaneCalls(lane, events);
    assert.equal(e.samples, 2);
    assert.equal(e.growth, 136000);
    assert.equal(e.bytes, 332044);
    assert.equal(e.calls, 29);
    assert.equal(e.estimated, 2);
    assert.equal(estimateGeminiLaneCalls({ ...lane, turnCount: 31 }, events).estimated, 1);
    assert.equal(estimateGeminiLaneCalls({ ...lane, expired: true }, events).estimated, 0);
    assert.equal(estimateGeminiLaneCalls(lane, []).estimated, null);
});
test('INTEL-UI-03 reset includes exact scope and expected generation; no retry of an ambiguous mutation', async () => {
    const scope = { session_id: 'chat', session_epoch: 'epoch', workload: 'narrative', session_mode: 'shared', session_pool: true };
    const body = geminiLaneResetBody(scope, lane, true);
    assert.equal(body.expected_agent_name, lane.agentName);
    assert.equal(body.lane_id, laneId);
    assert.equal(body.session_epoch, 'epoch');
    assert.equal(geminiLaneResetBody({ ...scope, session_pool: false }, lane), null);
    assert.equal(geminiLaneResetBody(scope, { ...lane, agentName: null }), null);
    let calls = 0;
    await assert.rejects(pluginFetch('/gemini/session/reset', '/gemini/session/reset', loadSettings({}), 1000, {
        body, fallback: false, fetchImpl: async () => { calls++; return { ok: false, status: 409 }; },
    }), /HTTP 409/);
    assert.equal(calls, 1);
});
test('INTEL-UI-04 auxiliary refresh is observational, captures the admitting scope, leaves original promise untouched', async () => {
    const s = loadSettings({});
    Object.assign(s.gemini, { clientId: '12345678-1234-4567-8123-123456789abc', sessionMode: 'shared', sharedPool: true });
    const c = { chatId: 'old-chat', characterId: 0, characters: [{ avatar: 'Alice.png' }], chatMetadata: {},
        getPresetManager: () => ({ getCompletionPresetByName: () => ({ custom_include_body: GEMINI_SHARED_PROFILE_BODY }) }) };
    let resolve;
    const answer = new Promise(r => { resolve = r; });
    const calls = [];
    const service = { processRequest: () => answer };
    const dispose = installGeminiSharedProfileBridge(service, () => s, () => c, scope => calls.push(scope));
    const request = { chat_completion_source: 'custom', custom_url: s.endpointBase + '/gemini/v1', stream: false };
    assert.equal(service.processRequest(request, { presetName: 'fixture' }), answer);
    assert.equal(calls.length, 0);
    c.chatId = 'new-chat';
    resolve({ content: 'ok' });
    await answer; await Promise.resolve();
    assert.equal(calls.length, 1);
    assert.ok(calls[0].session_id.includes('old-chat'));
    await service.processRequest({ ...request, stream: true }, { presetName: 'fixture' });
    await Promise.resolve();
    assert.equal(calls.length, 1);
    await service.processRequest({ ...request, chat_completion_source: 'makersuite' }, { presetName: 'fixture' });
    await Promise.resolve();
    assert.equal(calls.length, 1);
    dispose();
});
