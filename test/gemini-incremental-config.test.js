import test from 'node:test';
import assert from 'node:assert/strict';
import { loadSettings, normalizeSettings, buildGeminiSessionOptions, buildGeminiSharedMacro,
    GEMINI_INCREMENTAL_REFRESH_KEY, geminiIncrementalFields } from '../index.js';
import { extractRequestSettings } from '../lib/settings.js';
const CLIENT='12345678-1234-4567-8123-123456789abc';
const ctx=()=>({chatId:'Chat {{date}}',characterId:0,characters:[{avatar:'Alice.png'}],
    chatMetadata:{[GEMINI_INCREMENTAL_REFRESH_KEY]:'refresh-1'},chat:[{is_user:true,mes:'The latest actual action.'}]});
const settings=()=>{const s=loadSettings({});Object.assign(s.gemini,{clientId:CLIENT,sessionMode:'shared'});return s;};
const parse=(gemini)=>extractRequestSettings({subscriptions:{provider:'gemini',gemini}}).gemini;
test('default shared snapshot does not emit incremental fields; exact and stateless modes unchanged',()=>{
    const s=settings();assert.equal(s.gemini.contextPolicy,'snapshot');
    assert.equal(buildGeminiSessionOptions(s,{type:'normal'},ctx()).context_policy,undefined);
    assert.equal(JSON.parse(buildGeminiSharedMacro(s,ctx())).context_policy,undefined);
    assert.equal(parse({session_mode:'shared'}).incrementalOptions,undefined);
    s.gemini.contextPolicy='incremental';s.gemini.sessionMode='adaptive';
    assert.equal(buildGeminiSessionOptions(s,{type:'normal'},ctx()).context_policy,undefined);
    assert.equal(parse({session_mode:'adaptive',context_policy:'incremental'}).incrementalOptions,undefined);
});
test('macro and narrative join same incremental scope; only narrative sends action anchor and refresh marker',()=>{
    const s=settings();Object.assign(s.gemini,{contextPolicy:'incremental',reusableBlockHashes:['a'.repeat(64)],instructionRefreshTokens:12000,contextBudgetTokens:48000});
    const c=ctx();const main=buildGeminiSessionOptions(s,{type:'normal'},c),aux=JSON.parse(buildGeminiSharedMacro(s,c));
    assert.equal(main.session_id,aux.session_id);assert.equal(main.session_epoch,aux.session_epoch);
    assert.equal(aux.workload,'extension');assert.equal(main.workload,'narrative');
    assert.equal(main.context_policy,'incremental');assert.equal(aux.context_policy,'incremental');
    assert.equal(main.protected_current_text,'The latest actual action.');assert.equal(aux.protected_current_text,undefined);
    assert.equal(main.instruction_refresh_nonce,'refresh-1');assert.equal(aux.instruction_refresh_nonce,undefined);
    const m=parse(main),a=parse(aux);assert.equal(m.incrementalOptions.refreshTokens,12000);assert.equal(a.incrementalOptions.refreshTokens,12000);
    assert.equal(m.incrementalOptions.budgetTokens,a.incrementalOptions.budgetTokens);
    assert.deepEqual(m.incrementalOptions.approvedHashes,['a'.repeat(64)]);assert.deepEqual(a.incrementalOptions.approvedHashes,[]);
    const joined=buildGeminiSessionOptions(s,{type:'quiet'},c,aux);assert.equal(joined.context_policy,'incremental');assert.equal(joined.session_id,main.session_id);
});
test('settings normalization clamps invalid values and action anchor is not sent without approval',()=>{
    const s=settings();Object.assign(s.gemini,{contextPolicy:'incremental',instructionRefreshTurns:0,instructionRefreshTokens:'42',contextBudgetTokens:-3,reusableBlockHashes:['bad']});
    normalizeSettings(s);assert.equal(s.gemini.instructionRefreshTokens,16000);assert.equal(s.gemini.instructionRefreshTurns,3);assert.equal(s.gemini.contextBudgetTokens,64000);
    assert.equal(geminiIncrementalFields(s.gemini,ctx(),{narrative:true}).protected_current_text,undefined);
    assert.deepEqual(normalizeSettings(structuredClone(s)),s);
});
