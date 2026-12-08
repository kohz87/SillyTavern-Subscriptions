import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,chmodSync,readFileSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {prepareStableCoreSnapshot,validateStableCoreSnapshot,loadStableCoreComponents} from '../lib/gemini/stable-core-snapshot.js';
import {GeminiSessionManager} from '../lib/gemini/session-manager.js';
import {partitionedAgentHash,preparePartitionedSnapshot} from '../lib/gemini/partitioned-snapshot.js';
import {foldConversation} from '../lib/common/messages.js';
import {auditContextBudget} from '../lib/gemini/context-budget.js';
const s=content=>({role:'system',content}),u=content=>({role:'user',content}),a=content=>({role:'assistant',content});
const fixed='Fixed narrator instructions. Always preserve player agency.';
const components=[{id:'main',kind:'static',text:fixed}];
const messages=(state,history=[u('previous action'),a('previous reply')],task='current task')=>[s(fixed+'\n\n'+state),...history,u(task)];
const identity={sessionId:'stable-core-test',workload:'narrative',sessionMode:'shared',sessionPool:true,sessionEpoch:'0'};
function fixture(t){const directory=mkdtempSync(join(tmpdir(),'stable-core-runtime-'));t.after(()=>rmSync(directory,{recursive:true,force:true}));return directory;}
const options=(input,extra={})=>({identity,mode:'shared',fingerprint:'runtime',runtimeModel:'gemini-test',runtimeEffort:'medium',
    messages:input,partitionedSnapshot:true,stableCoreComponents:components,verifyResumeAgent:()=>true,...extra});
async function turn(manager,input,extra={}){
    return manager.withSession(options(input,extra),async lease=>{
        const plan=lease.partitionedSnapshot;
        // A new lease has no provider conversation ID until commit. Keep
        // the incoming ID separate from the ID returned by the fake provider.
        const committedConversationId=lease.conversationId??'native-'+lease.agentName;
        lease.commit({conversationId:committedConversationId,agentHash:partitionedAgentHash(plan,lease.agentName),
            responseText:'Reply',lastStepIndex:(lease.previousStepIndex??-1)+1});
        return {...lease,committedConversationId};
    });
}
test('stable core retains only the exact configured prefix and renders the complete mutable remainder',()=>{
    const input=messages('dynamic lore Ω');
    const plan=validateStableCoreSnapshot(input,{components});
    const rest=[s('\ndynamic lore Ω'),...input.slice(1)];
    assert.equal(plan.coreTextBytes,Buffer.byteLength(fixed+'\n'));
    assert.deepEqual(plan.remainingMessages,rest);
    assert.equal(plan.prompt,foldConversation(rest));
    assert.equal(plan.prefixHash,validateStableCoreSnapshot(messages('different lore',[a('new summary')]),{components}).prefixHash);
    assert.notEqual(preparePartitionedSnapshot(input).prefixHash,preparePartitionedSnapshot(messages('different lore')).prefixHash);
    assert.deepEqual(input,messages('dynamic lore Ω'));
    const preview=auditContextBudget(input,{partitionedSnapshot:true,stableCoreComponents:components}).partitionedProjection;
    assert.equal(preview.partitionVariant,'stable-core');
    assert.equal(preview.unpartitionedBytes,plan.stdinBytes);
    assert.equal(preview.agentBytes,plan.agentBytes);
});
test('property: dynamic state, historical rewriting and changing task never alter configured core identity',()=>{
    const first=validateStableCoreSnapshot(messages('state 0'),{components});
    for(let i=1;i<=100;i++){
        const input=messages('state '+i,[u('old '+i),a('new history '+i)],'task '+i);
        const plan=validateStableCoreSnapshot(input,{components});
        assert.equal(plan.prefixHash,first.prefixHash);
        assert.deepEqual(plan.remainingMessages,[s('\nstate '+i),...input.slice(1)]);
        assert.equal(plan.prompt,foldConversation(plan.remainingMessages));
    }
});
test('runtime variant is isolated, resumes across mutable edits, and persists hashes not text',async t=>{
    const directory=fixture(t),manager=new GeminiSessionManager({directory});
    const before=await turn(manager,messages('lore 1'),{stableCoreComponents:null});
    const first=await turn(manager,messages('lore 1'));
    assert.equal(before.action,'new');
    assert.equal(first.action,'new');
    assert.equal(before.conversationId,null);
    assert.equal(first.conversationId,null);
    assert.notEqual(first.committedConversationId,before.committedConversationId);
    const lanes=manager.inspect(identity).lanes;
    assert.equal(lanes.length,2);
    assert.equal(lanes.find(l=>l.partitionVariant!=='stable-core').conversationId,before.committedConversationId);
    assert.equal(lanes.find(l=>l.partitionVariant==='stable-core').conversationId,first.committedConversationId);
    const restarted=new GeminiSessionManager({directory});
    const next=await turn(restarted,messages('lore 2',[a('consolidated history')]));
    assert.equal(next.action,'resume');
    assert.equal(next.reason,'stable_core_snapshot');
    assert.equal(next.conversationId,first.committedConversationId);
    assert.equal(next.committedConversationId,first.committedConversationId);
    assert.equal(next.partitionVariant,'stable-core');
    const lane=restarted.inspect(identity).lanes.find(l=>l.partitionVariant==='stable-core');
    assert.equal(lane.conversationId,first.committedConversationId);
    assert.equal(lane.submittedBytes,first.submittedRequestBytes+5+next.submittedRequestBytes+5);
    for(const file of readdirSync(directory))assert.ok(!readFileSync(join(directory,file),'utf8').includes(fixed));
});
test('missing core, invalid layout and oversized request fail before reset or provider callback',async t=>{
    const manager=new GeminiSessionManager({directory:fixture(t)});
    await turn(manager,messages('state'));
    const previous=manager.inspect(identity);
    for(const input of [[s('changed fixed rules'),u('task')],messages('state',[],'x'.repeat(190000)),[s(fixed+'\nstate'),{...u('task'),name:'player'}]]){
        await assert.rejects(manager.withSession(options(input,{resetRequest:true}),()=>assert.fail('must not invoke provider')),
            e=>e.httpStatus===400||e.httpStatus===413);
        assert.deepEqual(manager.inspect(identity),previous);
    }
    await assert.rejects(manager.withSession(options(messages('state'),{partitionedSnapshot:false}),()=>assert.fail('must not invoke provider')));
    assert.deepEqual(manager.inspect(identity),previous);
});
test('changed configured core, missing local agent and cumulative byte guard rebuild rather than reusing stale state',async t=>{
    const manager=new GeminiSessionManager({directory:fixture(t)});
    await turn(manager,messages('state'));
    const changed=s(fixed+' extra');
    const candidate=[{id:'main',kind:'static',text:changed.content}];
    const input=[s(changed.content+'\n\nstate'),u('task')];
    const next=await turn(manager,input,{stableCoreComponents:candidate});
    assert.equal(next.action,'new');assert.equal(next.reason,'stable_core_changed');
    const missing=await turn(manager,input,{stableCoreComponents:candidate,verifyResumeAgent:()=>false});
    assert.equal(missing.action,'new');assert.equal(missing.reason,'session_agent_missing_or_changed');
    const plan=validateStableCoreSnapshot(input,{components:candidate});
    const budget=plan.bootstrapBytes+plan.resumeBytes;
    const limited=await turn(manager,input,{stableCoreComponents:candidate,contextBudgetBytes:budget});
    assert.equal(limited.action,'new');assert.equal(limited.reason,'context_budget');
});
test('operator ledger opt-in is explicit, private and fail closed',t=>{
    const path=join(fixture(t),'source.json');
    const capture={request:{messages:[s(fixed),u('task')]},workload:'unknown',
        sourceLedger:{version:1,mode:'st-dry-run',entries:[
            {index:0,identifier:'main',role:'system',textBytes:Buffer.byteLength(fixed)},
            {index:1,identifier:null,role:'user',textBytes:4}]}};
    writeFileSync(path,JSON.stringify(capture),{mode:0o600});
    const env={ST_SUBSCRIPTIONS_STABLE_CORE_LEDGER:path,ST_SUBSCRIPTIONS_STABLE_CORE_IDS:'main'};
    assert.equal(loadStableCoreComponents({}),null);
    assert.deepEqual(loadStableCoreComponents(env),[{id:'ledger/selected/main',kind:'static',text:fixed}]);
    assert.throws(()=>loadStableCoreComponents({...env,ST_SUBSCRIPTIONS_STABLE_CORE_IDS:'unknown'}));
    assert.throws(()=>loadStableCoreComponents({ST_SUBSCRIPTIONS_STABLE_CORE_LEDGER:path}));
    chmodSync(path,0o644);assert.throws(()=>loadStableCoreComponents(env));
});
