import test from 'node:test';
import assert from 'node:assert/strict';
import {loadSettings,normalizeSettings,memoryBooksPressureBinding,readPressureMemoryBook,memoryBooksPressurePlan,memoryPressureMessageSnapshot} from '../index.js';
import {auditContextBudget} from '../lib/gemini/context-budget.js';

const current=()=>({chatId:'chat',characterId:0,characters:[{avatar:'private.png'}],
    chatMetadata:{world_info:'current-book',STMemoryBooks:{}},extensionSettings:{STMemoryBooks:{moduleSettings:{manualModeEnabled:false,summaryTierMinimums:{1:2,2:2}}}}});
const settings=()=>{const s=loadSettings({});Object.assign(s.gemini,{sessionMode:'shared',contextMonitor:true,memoryPressure:true,clientId:'12345678-1234-4567-8123-123456789abc'});return s;};
const sys=content=>({role:'system',content});
const user=content=>({role:'user',content});
const big=()=>auditContextBudget([sys('z'.repeat(162000)),user('next')]);
const entry=(content,extra={})=>({stmemorybooks:true,disable:false,content,...extra});
const lore=entries=>({entries});
const a='First memory: the caravan reached the old gate.';
const b='Second memory: the guard returned the lost lantern.';
const c='Third memory: the spring dried up beneath the hill.';

test('pressure binding is explicitly opt-in, requires supported scope and never guesses a book',()=>{
    const s=settings(),ctx=current(),budget=big();
    assert.equal(loadSettings({}).gemini.memoryPressure,false);
    assert.equal(normalizeSettings({gemini:{memoryPressure:'true'}}).gemini.memoryPressure,false);
    assert.equal(memoryBooksPressureBinding(s,ctx,budget).name,'current-book');
    assert.equal(memoryBooksPressureBinding(s,ctx,auditContextBudget([user('short')])),null);
    for(const patch of [{groupId:'g'},{chatMetadata:{}},{extensionSettings:{}},{chatMetadata:{world_info:'book',STMemoryBooks:{narratorMode:{enabled:true}}}},{extensionSettings:{STMemoryBooks:{moduleSettings:{manualModeEnabled:true}}}}])
        assert.equal(memoryBooksPressureBinding(s,{...ctx,...patch},budget),null);
    for(const patch of [{contextMonitor:false},{memoryPressure:false},{sessionMode:'adaptive'},{backend:'api'}])
        assert.equal(memoryBooksPressureBinding({...s,gemini:{...s.gemini,...patch}},ctx,budget),null);
});

test('fresh inventory read uses only current named book, same origin and no fallback',async()=>{
    const doc=lore([entry(a)]);
    let calls=0;
    assert.equal(await readPressureMemoryBook('current-book',{sameOriginHeaders:{'X-CSRF-Token':'csrf'},fetchImpl:async(url,opts)=>{
        calls++;assert.equal(url,'/api/worldinfo/get');assert.equal(opts.method,'POST');
        assert.deepEqual(JSON.parse(opts.body),{name:'current-book'});
        assert.equal(opts.credentials,'same-origin');assert.equal(opts.redirect,'error');
        assert.equal(opts.cache,'no-store');assert.equal(opts.headers['X-CSRF-Token'],'csrf');
        return {ok:true,json:async()=>doc};
    }}),doc);
    await assert.rejects(readPressureMemoryBook('current-book',{fetchImpl:async()=>{calls++;return {ok:false};}}));
    await assert.rejects(readPressureMemoryBook('',{fetchImpl:async()=>{calls++;throw Error('not reached');}}));
    assert.equal(calls,2);
});

test('readiness matches native tier eligibility and saved minimum, counts only proven literal matches',()=>{
    const doc=lore([entry(a),entry(b),entry(c,{disable:true}),
        entry('Legacy arc with no currently matching content.',{stmbArc:true}),
        entry('A second arc with no currently matching content.',{stmbSummary:true,stmbSummaryTier:1}),
        entry('Not a memory',{stmemorybooks:false})]);
    const messages=[sys(a+'\n'+b+'\n'+c),user('next')];
    const before=JSON.stringify({doc,messages});
    const plan=memoryBooksPressurePlan(big(),doc,{summaryTierMinimums:{1:2,2:2}},messages);
    assert.deepEqual(plan.tiers.map(t=>[t.target,t.eligible,t.minimum,t.ready,t.matched,t.matchedBytes]),[
        [1,2,2,true,2,Buffer.byteLength(a+b)], [2,2,2,true,0,0]]);
    assert.equal(plan.recommended,1);
    assert.equal(plan.bytesToBelowWarning,big().sharedProjection.unpartitionedBytes-144000+1);
    assert.equal(JSON.stringify({doc,messages}),before);
    assert.ok(!JSON.stringify(plan).includes(a));
    assert.equal(memoryBooksPressurePlan(big(),doc,{summaryTierMinimums:{1:3}},messages).recommended,null);
});

test('duplicate, repeated, overlapping and history-only matches cannot authorize a recommendation',()=>{
    const long=a+' '+b;
    const doc=lore([entry(a),entry(long),entry(b,{stmemorybooks:false}),entry(c)]);
    const messages=[sys(long+'\n'+a),{role:'assistant',content:c},user('next')];
    const plan=memoryBooksPressurePlan(big(),doc,{summaryTierMinimums:{1:1}},messages);
    assert.equal(plan.tiers[0].matched,0);
    assert.equal(plan.recommended,null);
    const duplicated=memoryBooksPressurePlan(big(),lore([entry(a),entry(a)]),{summaryTierMinimums:{1:1}},[sys(a)]);
    assert.equal(duplicated.tiers[0].matched,0);
    const history=memoryBooksPressurePlan(big(),lore([entry(a)]),{summaryTierMinimums:{1:1}},[sys(a),user(a)]);
    assert.equal(history.tiers[0].matched,0);
});

test('unsupported inventories and text matching limits fail closed without false zero telemetry',()=>{
    const budget=big();
    for(const doc of [{},lore([entry(3)]),lore([entry(a,{disable:'false'})]),lore([entry(a,{stmemorybooks:false})]),lore([entry('x'.repeat(1024*1024+1))])])
        assert.equal(memoryBooksPressurePlan(budget,doc,{},[sys(a)]),null);
    const unsupported=memoryBooksPressurePlan(budget,lore([entry(a)]),{summaryTierMinimums:{1:1}},[{role:'system',content:[{type:'text',text:a}]}]);
    assert.equal(unsupported.matchingAvailable,false);
    assert.equal(unsupported.tiers[0].matchedBytes,null);
    assert.equal(unsupported.recommended,null);
    const repeated='x'.repeat(32);
    const bounded=memoryBooksPressurePlan(budget,lore([entry(repeated)]),{summaryTierMinimums:{1:1}},[sys('x'.repeat(5000))]);
    assert.equal(bounded.matchingAvailable,false);
    assert.equal(bounded.tiers[0].matched,null);
    const normal=auditContextBudget([sys(a)]);
    assert.equal(memoryBooksPressurePlan(normal,lore([entry(a)]),{},[sys(a)]),null);
});

test('UTF-8 matched bytes and threshold edges are exact',()=>{
    const text='記憶の物語 '.repeat(10)+'finished';
    const book=lore([entry(text)]);
    const minimum={summaryTierMinimums:{1:1}};
    const budget=big();
    const report=memoryBooksPressurePlan(budget,book,minimum,[sys(text)]);
    assert.equal(report.tiers[0].matchedBytes,Buffer.byteLength(text));
    for(const bytes of [144000,180000,180001]){
        const measured={sharedProjection:{unpartitionedBytes:bytes,stdinLimitBytes:180000,headroomBytes:180000-bytes,
            budgetStatus:{severity:bytes>180000?'blocked':bytes===144000?'warning':'critical',utilizationPct:bytes/1800}}};
        const plan=memoryBooksPressurePlan(measured,book,minimum,[sys(text)]);
        assert.equal(plan.bytesToBelowWarning,bytes-144000+1);
        assert.equal(plan.bytesOverGuard,Math.max(0,bytes-180000));
    }
});


test('source text snapshot is independent of later ready-event mutations',()=>{
    const original=[sys(a),user('next')];
    const snapshot=memoryPressureMessageSnapshot(original);
    original[0].content=b;
    original.push(sys(c));
    assert.deepEqual(snapshot,[sys(a),user('next')]);
    assert.equal(memoryPressureMessageSnapshot([{role:'user',content:[{type:'text',text:a}]}]),null);
    assert.equal(memoryPressureMessageSnapshot([sys('x'.repeat(1024*1024+1))]),null);
    assert.equal(memoryPressureMessageSnapshot(Array.from({length:4097},()=>sys(''))),null);
    const plan=memoryBooksPressurePlan(big(),lore([entry(a),entry(b)]),{summaryTierMinimums:{1:1}},snapshot);
    assert.equal(plan.tiers[0].matchedBytes,Buffer.byteLength(a));
});
test('a non-stdin preflight rejection is not presented as an ordinary byte overage',()=>{
    const budget={sharedProjection:{unpartitionedBytes:100000,stdinLimitBytes:180000,headroomBytes:80000,
        budgetStatus:{severity:'blocked',utilizationPct:55.55}}};
    const report=memoryBooksPressurePlan(budget,lore([entry(a)]),{},[sys(a)]);
    assert.equal(report.blockedByOtherGuard,true);
    assert.equal(report.bytesOverGuard,0);
    assert.equal(report.bytesToBelowWarning,0);
});
