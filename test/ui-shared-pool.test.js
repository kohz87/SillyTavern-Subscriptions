import test from 'node:test';
import assert from 'node:assert/strict';
import { loadSettings, geminiSessionScope, buildGeminiSharedMacro, buildGeminiSessionOptions,
    injectRequestSettings, geminiSessionRows, rotateGeminiSharedEpoch } from '../index.js';
import { extractRequestSettings } from '../lib/settings.js';

const context = () => ({ chatId: 'Pool chat', characterId: 0, characters: [{ avatar: 'Alice.png' }],
    chatMetadata: {}, saveMetadata() {} });
const settings = () => {
    const s = loadSettings({});
    Object.assign(s.gemini, { clientId: '12345678-1234-4567-8123-123456789abc', sessionMode: 'shared' });
    return s;
};
const yaml = { parse: JSON.parse, stringify: JSON.stringify };
const parse = (gemini) => extractRequestSettings({ subscriptions: { gemini } }).gemini;

test('POOL-UI-01 opt-in propagates through normal chat, macro and backend parsing with unchanged legacy default', () => {
    const s = settings(), c = context();
    assert.equal(s.gemini.sharedPool, false);
    assert.equal(geminiSessionScope(s, c).session_pool, undefined);
    assert.equal(JSON.parse(buildGeminiSharedMacro(s, c)).session_pool, undefined);
    s.gemini.sharedPool = true;
    const main = buildGeminiSessionOptions(s, { type: 'normal' }, c);
    const macro = JSON.parse(buildGeminiSharedMacro(s, c));
    for (const config of [main, macro, buildGeminiSessionOptions(s, { type: 'normal' }, c, macro)]) {
        assert.equal(config.session_pool, true);
        assert.equal(config.session_id, main.session_id);
        assert.equal(config.session_epoch, main.session_epoch);
        assert.equal(parse(config).sessionPool, true);
        assert.equal(parse(config).sessionMode, 'shared');
    }
    assert.equal(macro.workload, 'extension');
    assert.equal(main.workload, 'narrative');
    assert.equal(buildGeminiSessionOptions(s, { type: 'normal' }, c, { ...macro, session_pool: false }).session_pool, undefined);
    const request = { type: 'normal', chat_completion_source: 'custom', custom_url: s.endpointBase + '/gemini/v1',
        custom_include_body: JSON.stringify({ subscriptions: { gemini: macro } }) };
    assert.equal(injectRequestSettings(request, s, c, yaml), true);
    assert.equal(JSON.parse(request.custom_include_body).subscriptions.gemini.session_pool, true);
});

test('POOL-UI-02 quiet requests and non-Shared modes do not enter the pool; reset rotates every lane', () => {
    const s = settings(), c = context();
    s.gemini.sharedPool = true;
    const before = JSON.parse(buildGeminiSharedMacro(s, c));
    for (const type of ['quiet', 'continue', 'impersonate']) assert.equal(buildGeminiSessionOptions(s, { type }, c).session_pool, undefined);
    const next = '87654321-4321-4765-8321-cba987654321';
    assert.equal(rotateGeminiSharedEpoch(s, c, () => next).epoch, next);
    const after = JSON.parse(buildGeminiSharedMacro(s, c));
    assert.equal(after.session_pool, true);
    assert.notEqual(before.session_epoch, after.session_epoch);
    assert.equal(after.session_id, before.session_id);
    for (const mode of ['adaptive', 'persistent', 'stateless']) {
        s.gemini.sessionMode = mode;
        assert.equal(geminiSessionScope(s, c).session_pool, undefined);
        assert.equal(JSON.parse(buildGeminiSharedMacro(s, c)).session_pool, undefined);
        assert.equal(parse({ session_mode: mode, session_pool: true }).sessionPool, undefined);
    }
    for (const value of ['true', 1, {}, false, null]) assert.equal(parse({ session_mode: 'shared', session_pool: value }).sessionPool, undefined);
});

test('POOL-UI-03 pool diagnostics distinguish model lanes and do not invent cache telemetry', () => {
    const rows = geminiSessionRows({ sessionPool: true, lanes: [
        { poolLane: true, model: 'carbon', effort: 'high', mode: 'shared', conversationId: 'a', state: 'ready',
            lastUsage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 90 } } },
        { poolLane: true, model: 'argon', effort: 'low', mode: 'shared', conversationId: 'b', state: 'ready' },
    ] });
    const values = Object.fromEntries(rows);
    assert.equal(values['Lane 1 · Model'], 'carbon');
    assert.equal(values['Lane 2 · Model'], 'argon');
    assert.equal(values['Lane 1 · Native conversation'], 'a');
    assert.equal(values['Lane 2 · Native conversation'], 'b');
    assert.equal(values['Lane 1 · Last request cache read tokens'], '90');
    assert.equal(values['Lane 2 · CLI totals: cache read tokens'], 'Unavailable');
});


test('verified narrative append is opt-in and never propagates through auxiliary macros',()=>{
    const s=settings(),c=context();
    assert.equal(s.gemini.exactNarrative,false);
    s.gemini.exactNarrative=true;
    assert.equal(buildGeminiSessionOptions(s,{type:'normal'},c).exact_narrative,undefined);
    s.gemini.sharedPool=true;
    const main=buildGeminiSessionOptions(s,{type:'normal'},c);
    assert.equal(main.exact_narrative,true);
    assert.equal(parse(main).exactNarrative,true);
    const macro=JSON.parse(buildGeminiSharedMacro(s,c));
    assert.equal(macro.exact_narrative,undefined);
    assert.equal(buildGeminiSessionOptions(s,{type:'normal'},c,{...macro,exact_narrative:true}).exact_narrative,undefined);
    for(const workload of ['extension','unspecified','other'])assert.equal(parse({...main,workload}).exactNarrative,undefined);
    assert.equal(parse({...main,session_pool:false}).exactNarrative,undefined);
    assert.equal(parse({...main,exact_narrative:'true'}).exactNarrative,undefined);
    for(const type of ['quiet','continue','impersonate'])assert.equal(buildGeminiSessionOptions(s,{type},c).exact_narrative,undefined);
    assert.equal(buildGeminiSessionOptions(s,{type:'regenerate'},c).session_reset,true);
});
