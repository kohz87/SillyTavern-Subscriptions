import test from 'node:test';
import assert from 'node:assert/strict';
import { parseAgyQuota, createGeminiQuotaReader, observeSubscriptionSuccess, geminiSubscriptionActivity, QUOTA_REFRESH_MS } from '../lib/gemini/account.js';
import { fetchGeminiAccount, providerReadiness, geminiQuotaCheckTimestamp, mergeGeminiAccountObservation } from '../index.js';

const output = () => JSON.stringify({status:'SUCCESS',num_turns:0,usage:{total_tokens:0},account:'private-user@example.test',
    command:{data:{groups:[{name:'Gemini Models',buckets:[
        {name:'Five Hour Limit Remaining',id:'gemini-5h',window:'5h',remaining_fraction:0,reset_time:'2026-12-08T07:00:00Z',description:'private'},
        {name:'Weekly Limit Remaining',window:'weekly',remaining_fraction:0.875,reset_time:'2026-12-13T07:00:00Z'},
    ]},{name:'New provider group',buckets:[{id:'future-count',remaining_count:12,reset_time:'not a date'}]}]}}});

test('quota parser preserves group/window identity and reported zero, not unknown fractions or private fields',()=>{
    const groups=parseAgyQuota(output());
    assert.equal(groups[0].buckets[0].remainingFraction,0);
    assert.equal(groups[0].buckets[1].remainingFraction,0.875);
    assert.equal(groups[0].buckets[0].resetAt,'2026-12-08T07:00:00.000Z');
    assert.equal(groups[1].name,'New provider group');
    assert.equal(groups[1].buckets[0].remainingFraction,null);
    assert.equal(groups[1].buckets[0].resetAt,null);
    assert.doesNotMatch(JSON.stringify(groups),/private|example\.test|remaining_count/);
    for(const patch of [{status:'ERROR'},{num_turns:1},{usage:{total_tokens:1}},{command:{data:{groups:{}}}}])
        assert.throws(()=>parseAgyQuota(JSON.stringify({...JSON.parse(output()),...patch})));
    assert.throws(()=>parseAgyQuota('not json'));
});

test('quota command requires documented version and Google routing, never invokes prompt fallback',async()=>{
    let version='1.5.21', blocked=false, calls=0, clock=1000;
    const launch={path:'/fake/agy',command:'/fake/agy',args:[]};
    const reader=createGeminiQuotaReader({resolveLaunch:()=>launch,readBilling:()=>({subscriptionBlocked:blocked}),
        readVersion:async()=>version, now:()=>clock, cwd:()=>'/fake/private',
        env:({allowApiKey})=>{assert.equal(allowApiKey,false);return {PATH:'/fake'};},
        run:async(l,args,opts)=>{calls++;assert.deepEqual(l,launch);assert.deepEqual(args,['usage','--json']);
            assert.equal(opts.shell,false);assert.equal(opts.timeout,12000);assert.equal(opts.maxBuffer,256*1024);
            return output();}});
    assert.deepEqual(reader.snapshot(),{available:true,quota:null});
    assert.equal((await reader.refresh()).ok,false);
    assert.equal(calls,0);
    version='1.5.25';clock+=QUOTA_REFRESH_MS;
    const results=await Promise.all([reader.refresh(),reader.refresh(),reader.refresh()]);
    assert.ok(results.every(r=>r.ok));
    assert.equal(calls,1);
    assert.equal((await reader.refresh()).fetchedAt,clock);
    assert.equal(calls,1);
    blocked=true;
    assert.deepEqual(reader.snapshot(),{available:false,quota:null});
    assert.equal((await reader.refresh()).ok,false);
    assert.equal(calls,1);
});

test('quota failures return safe bounded diagnostics and are throttled',async()=>{
    let calls=0;
    const reader=createGeminiQuotaReader({resolveLaunch:()=>({path:'fake',command:'fake',args:[]}),readBilling:()=>({subscriptionBlocked:false}),
        readVersion:async()=> '1.5.25',cwd:()=>'/fake',env:()=>({}),run:async()=>{calls++;throw new Error('SECRET OAuth URL');}});
    const first=await reader.refresh(), second=await reader.refresh();
    assert.equal(first.ok,false);
    assert.doesNotMatch(first.message,/SECRET|OAuth URL/);
    assert.deepEqual(first,second);
    assert.equal(calls,1);
});

test('only a completed explicit subscription generation records historical success',()=>{
    const now=Date.now(), result={complete:true,status:'SUCCESS',response:'private text'};
    const before=geminiSubscriptionActivity().lastSuccessfulAt;
    for(const patch of [{backend:'api'},{backend:'auto'},{allowApiKey:true},{result:{...result,complete:false}},{signal:{aborted:true}}]) {
        observeSubscriptionSuccess({backend:'subscription',allowApiKey:false,result,now,...patch});
        assert.equal(geminiSubscriptionActivity().lastSuccessfulAt,before);
    }
    observeSubscriptionSuccess({backend:'subscription',allowApiKey:false,result,now});
    assert.deepEqual(geminiSubscriptionActivity(),{lastSuccessfulAt:now});
    const provider={cli:{found:true},settings:{overflowOn:false},backends:{subscription:{ready:null},api:{ready:null}},subscriptionActivity:{lastSuccessfulAt:now}};
    assert.equal(providerReadiness('gemini',provider,'subscription').state,'recent success');
    assert.equal(providerReadiness('gemini',{...provider,subscriptionActivity:{lastSuccessfulAt:now-31*60000}},'subscription').state,'sign-in unchecked');
    assert.notEqual(providerReadiness('gemini',{...provider,backends:{subscription:{ready:false}}},'subscription').state,'recent success');
});

test('account fetch is same-origin and quota refresh is explicit POST, no fallback',async()=>{
    for(const refresh of [false,true]){
        let calls=0;
        const result=await fetchGeminiAccount(refresh,{sameOriginHeaders:{'X-CSRF-Token':'fixture'},
            fetchImpl:async(url,opts)=>{calls++;assert.equal(url,'/api/plugins/subscriptions/gemini/'+(refresh?'quota':'account'));
                assert.equal(opts.method,refresh?'POST':'GET');assert.equal(opts.credentials,'same-origin');
                assert.equal(opts.redirect,'error');assert.equal(opts.headers['X-CSRF-Token'],'fixture');
                assert.equal(opts.body,refresh?'{}':undefined);
                return {ok:true,json:async()=>({available:true,activity:{lastSuccessfulAt:null},quota:null})};}});
        assert.equal(result.available,true);assert.equal(calls,1);
    }
    let calls=0;
    await assert.rejects(fetchGeminiAccount(true,{fetchImpl:async()=>{calls++;return {ok:false,status:403};}}));
    assert.equal(calls,1);
});


test('AGY 1.5.25 live response shape preserves both quota groups and normalizes epoch reset sentinel',()=>{
    // Sanitized shape of the user-host December 8 CLI response, with
    // synthetic non-boundary fractions and dates; no account-specific data.
    const groups=parseAgyQuota(JSON.stringify({
        conversation_id:'',status:'SUCCESS',response:'quota table',duration_seconds:0,
        num_turns:0,usage:{input_tokens:0,output_tokens:0,thinking_tokens:0,cache_read_tokens:0,total_tokens:0},
        command:{name:'usage',data:{description:'Within each group, models share limits.',groups:[
            {name:'Gemini Models',description:'Models within this group',buckets:[
                {id:'gemini-weekly',name:'Weekly Limit Remaining',window:'weekly',remaining_fraction:0.0125,reset_time:'2030-01-06T01:00:00Z'},
                {id:'gemini-5h',name:'Five Hour Limit Remaining',window:'5h',remaining_fraction:0.719,reset_time:'2030-01-01T07:30:00Z'}
            ]},
            {name:'Claude and GPT models',buckets:[
                {id:'3p-weekly',name:'Weekly Limit Remaining',window:'weekly',remaining_fraction:0.574,reset_time:'2030-01-03T01:00:00Z'},
                {id:'3p-5h',name:'Five Hour Limit Remaining',window:'5h',remaining_fraction:1,reset_time:'1970-01-01T00:00:00Z'}
            ]}
        ]}}
    }));
    assert.deepEqual(groups.map(g=>g.name),['Gemini Models','Claude and GPT models']);
    assert.deepEqual(groups.map(g=>g.buckets.map(b=>b.remainingFraction)),[[0.0125,0.719],[0.574,1]]);
    assert.equal(groups[0].buckets[0].resetAt,'2030-01-06T01:00:00.000Z');
    assert.equal(groups[1].buckets[1].resetAt,null);
});


test('recent real quota evidence updates subscription badge without a generation or changing readiness',()=>{
    const now=Date.now();
    const provider={cli:{found:true},settings:{overflowOn:false},backends:{subscription:{ready:null},api:{ready:null}}};
    const quota={ok:true,fetchedAt:now,groups:parseAgyQuota(output())};
    const account={available:true,activity:{lastSuccessfulAt:null},quota};
    const observed=mergeGeminiAccountObservation(provider,account);
    assert.equal(geminiQuotaCheckTimestamp(quota),now);
    assert.equal(providerReadiness('gemini',observed,'subscription').state,'quota checked');
    assert.equal(observed.backends.subscription.ready,null);
    assert.equal(provider.subscriptionQuota,undefined);
    assert.equal(providerReadiness('gemini',observed,'api').state,'key not visible');
    assert.equal(providerReadiness('gemini',{...observed,settings:{overflowOn:true}},'subscription').state,'sign-in unchecked');
    for(const q of [{...quota,ok:false},{...quota,fetchedAt:now-31*60000},{...quota,fetchedAt:now+60000},
        {...quota,groups:[]},{...quota,groups:[{name:'unknown',buckets:[{remainingFraction:null}]}]}]){
        assert.equal(providerReadiness('gemini',{...observed,subscriptionQuota:q},'subscription').state,'sign-in unchecked');
    }
    const zero={...quota,groups:[{name:'exhausted',buckets:[{remainingFraction:0}]}]};
    assert.equal(providerReadiness('gemini',{...observed,subscriptionQuota:zero},'subscription').state,'quota checked');
    const blocked={...provider,backends:{subscription:{ready:false}}};
    assert.equal(mergeGeminiAccountObservation(blocked,account),blocked);
    assert.equal(providerReadiness('gemini',mergeGeminiAccountObservation(observed,{available:false}),'subscription').state,'sign-in unchecked');
});
