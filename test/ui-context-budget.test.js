import test from 'node:test';
import assert from 'node:assert/strict';
import {loadSettings,normalizeSettings,injectRequestSettings,geminiBudgetScopeKey,geminiBudgetPreviewRequest,
    fetchGeminiBudgetPreview,geminiBudgetMeasurement,geminiBudgetRows,geminiBudgetTrend,geminiSessionRows,
    GEMINI_BUDGET_PREVIEW_MAX_BYTES} from '../index.js';
import {auditContextBudget} from '../lib/gemini/context-budget.js';

const yaml={parse:JSON.parse,stringify:JSON.stringify};
const current=()=>({chatId:'private-chat',characterId:0,characters:[{avatar:'private.png'}],chatMetadata:{}});
const settings=()=>{const s=loadSettings({});Object.assign(s.gemini,{sessionMode:'shared',
    clientId:'12345678-1234-4567-8123-123456789abc',contextMonitor:true});return s;};
const data=s=>({type:'normal',chat_completion_source:'custom',custom_url:s.endpointBase+'/gemini/v1',model:'gemini-4-hydrogen-low',
    messages:[{role:'system',content:'private instructions'},{role:'user',content:'private input'}]});

test('preview requires explicit opt-in, a saved scope and an injected Shared narrative Gemini request',()=>{
    const s=settings(),c=current(),request=data(s);
    assert.equal(loadSettings({}).gemini.contextMonitor,false);
    assert.equal(normalizeSettings({gemini:{contextMonitor:'true'}}).gemini.contextMonitor,false);
    assert.equal(geminiBudgetPreviewRequest(request,s,c,yaml),null);
    assert.equal(injectRequestSettings(request,s,c,yaml),true);
    const before=JSON.stringify(request);
    const preview=geminiBudgetPreviewRequest(request,s,c,yaml);
    assert.equal(preview.scopeKey,geminiBudgetScopeKey(s,c));
    assert.deepEqual(preview.body,{messages:request.messages});
    assert.equal(JSON.stringify(request),before);
    for(const patch of [{type:'quiet'},{model:'claude-opus'},{custom_url:'https://other.example/v1'},
        {custom_url:s.endpointBase+'/claude/v1'},{messages:[]},{chat_completion_source:'openai'}])
        assert.equal(geminiBudgetPreviewRequest({...request,...patch},s,c,yaml),null);
    for(const patch of [{contextMonitor:false},{backend:'api'},{sessionMode:'adaptive'}])
        assert.equal(geminiBudgetPreviewRequest(request,{...s,gemini:{...s.gemini,...patch}},c,yaml),null);
    assert.equal(geminiBudgetPreviewRequest(request,s,{...c,chatId:'different-chat'},yaml),null);
    const altered=JSON.parse(request.custom_include_body);
    altered.subscriptions.gemini.workload='extension';
    assert.equal(geminiBudgetPreviewRequest({...request,custom_include_body:JSON.stringify(altered)},s,c,yaml),null);
});

test('preview HTTP posts only messages to the same-origin route and never falls back',async()=>{
    const s=settings(),c=current(),r=data(s);
    injectRequestSettings(r,s,c,yaml);
    const request=geminiBudgetPreviewRequest(r,s,c,yaml);
    const expected=auditContextBudget(r.messages);
    let calls=0;
    const result=await fetchGeminiBudgetPreview(request,{sameOriginHeaders:{'X-CSRF-Token':'csrf'},
        fetchImpl:async(url,options)=>{
            calls++;
            assert.equal(url,'/api/plugins/subscriptions/gemini/context-budget');
            assert.equal(options.method,'POST');
            assert.equal(options.credentials,'same-origin');
            assert.equal(options.redirect,'error');
            assert.equal(options.headers['X-CSRF-Token'],'csrf');
            assert.deepEqual(JSON.parse(options.body),{messages:r.messages});
            return {ok:true,json:async()=>({budget:expected})};
        }});
    assert.equal(calls,1);
    assert.deepEqual(result,expected);
    await assert.rejects(fetchGeminiBudgetPreview(request,{fetchImpl:async()=>{calls++;return {ok:false,status:404};}}));
    assert.equal(calls,2);
    await assert.rejects(fetchGeminiBudgetPreview({body:{messages:[{role:'user',content:'x'.repeat(GEMINI_BUDGET_PREVIEW_MAX_BYTES)}]}},
        {fetchImpl:async()=>{calls++;throw Error('not reached');}}));
    assert.equal(calls,2);
    await assert.rejects(fetchGeminiBudgetPreview(request,{fetchImpl:async()=>({ok:true,json:async()=>({budget:{}})})}));
});

test('budget rows distinguish projected input, history, cache and missing native context',()=>{
    const report=auditContextBudget(data(settings()).messages);
    const measured=geminiBudgetMeasurement(report);
    assert.equal(measured.limit,180000);
    const rows=Object.fromEntries(geminiBudgetRows(report,-500));
    assert.equal(rows['Change from previous preview'],'-0.50 KB');
    assert.equal(rows['MemoryBook / extension ownership'],'Not measured');
    assert.equal(rows['Active native context size'],'Not measured by preview');
    assert.deepEqual(geminiBudgetRows({}),[]);
    assert.equal(geminiBudgetMeasurement({...report,sharedProjection:{...report.sharedProjection,headroomBytes:99}}),null);
    const hit=Object.fromEntries(geminiSessionRows({lastUsage:{prompt_tokens:100,prompt_tokens_details:{cached_tokens:80}}}));
    assert.equal(hit['Last request cache read share'],'80.0%');
    const missing=Object.fromEntries(geminiSessionRows({lastUsage:{prompt_tokens:100}}));
    assert.equal(missing['Last request cache read share'],'Unavailable');
    const zero=Object.fromEntries(geminiSessionRows({lastUsage:{prompt_tokens:100,prompt_tokens_details:{cached_tokens:0}}}));
    assert.equal(zero['Last request cache read share'],'0.0%');
});

test('growth comparisons do not mix chat scopes, epochs, or models',()=>{
    const s=settings(),c=current(),r=data(s);
    injectRequestSettings(r,s,c,yaml);
    const original=geminiBudgetPreviewRequest(r,s,c,yaml);
    const report=auditContextBudget(r.messages);
    const first=geminiBudgetTrend(null,report,original.key);
    assert.equal(first.deltaBytes,null);
    const larger=auditContextBudget([...r.messages,{role:'user',content:'extra'}]);
    assert.equal(geminiBudgetTrend(first,larger,original.key).deltaBytes,
        larger.sharedProjection.unpartitionedBytes-report.sharedProjection.unpartitionedBytes);
    const different=geminiBudgetPreviewRequest({...r,model:'gemini-4-carbon'},s,c,yaml);
    assert.equal(geminiBudgetTrend(first,larger,different.key).deltaBytes,null);
    const next={...c,chatMetadata:{subscriptions_gemini_session_epoch:'new-epoch'}};
    const nextRequest=data(s);
    injectRequestSettings(nextRequest,s,next,yaml);
    assert.notEqual(geminiBudgetPreviewRequest(nextRequest,s,next,yaml).key,original.key);
    assert.equal(geminiBudgetTrend(first,report,original.key).severityChanged,false);
    assert.equal(geminiBudgetTrend(first,auditContextBudget([{role:'user',content:'x'.repeat(200000)}]),original.key).severityChanged,true);
});
