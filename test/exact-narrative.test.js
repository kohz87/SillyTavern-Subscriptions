import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GeminiSessionManager } from '../lib/gemini/session-manager.js';
import { captureContext } from '../lib/gemini/context-sync.js';
import { planExactNarrative } from '../lib/gemini/exact-narrative.js';
import { sharedRequestBytes, sharedRequestMessages } from '../lib/gemini/shared-context.js';

const s=content=>({role:'system',content});
const u=content=>({role:'user',content});
const a=content=>({role:'assistant',content});
const identity={sessionId:'campaign',workload:'narrative',sessionEpoch:'e1',sessionMode:'shared',sessionPool:true};
const opts={identity,mode:'shared',fingerprint:'runtime',exactNarrative:true,runtimeModel:'gemini-test'};
const first=[s('preset '.repeat(6000)),u('enter')],reply='You enter.';
const next=[...first,a(reply),u('look')];
function fixture(t){
    const directory=mkdtempSync(join(tmpdir(),'subscriptions-exact-narrative-'));
    t.after(()=>rmSync(directory,{recursive:true,force:true}));
    return new GeminiSessionManager({directory});
}
function turn(manager,messages,response,extra={}){
    return manager.withSession({...opts,messages,...extra},async lease=>{
        const conversationId=lease.conversationId??'native-'+lease.agentName;
        lease.commit({conversationId,responseText:response,agentHash:'a'.repeat(64),lastStepIndex:(lease.previousStepIndex??-1)+1});
        return {action:lease.action,reason:lease.reason,delta:lease.deltaMessages,conversationId,
            bytes:lease.submittedRequestBytes,policy:lease.contextPolicy};
    });
}
const lane=(manager,policy='verified-narrative-append')=>manager.inspect(identity)?.lanes.find(l=>l.contextPolicy===policy);

test('exact narrative planner permits one verified user append and rejects changes or nonplain deltas',()=>{
    const c=captureContext(first,reply);
    const plan=planExactNarrative(next,c);
    assert.equal(plan.action,'append');
    assert.deepEqual(plan.messagesToSend,[u('look')]);
    for(const messages of [
        [s('changed'),...next.slice(1)],
        [first[0],a(reply),u('look')],
        [...first,a('edited'),u('look')],
        [...first,a(reply),s('new instructions'),u('look')],
        [...first,a(reply),u('look'),u('again')],
        [...first,{...a(reply),name:'changed'},u('look')],
        [...first,a(reply),{role:'user',content:[{type:'text',text:'look'}]}],
        [...first,a(reply),u('')],
        [...first,a(reply)],
    ]){
        const decision=planExactNarrative(messages,c);
        assert.equal(decision.action,'rebuild');
        assert.deepEqual(decision.messagesToSend,messages);
    }
});

test('verified narrative submits only new text on compatible turns; counts actual submitted JSON and preserves isolated extension lane',async t=>{
    const manager=fixture(t);
    const one=await turn(manager,first,reply);
    assert.equal(one.action,'new');
    assert.deepEqual(one.delta,first);
    const extension=await turn(manager,[u('extract')],'{}',{identity:{...identity,workload:'extension'},exactNarrative:false});
    assert.notEqual(extension.conversationId,one.conversationId);
    assert.deepEqual(extension.delta,sharedRequestMessages([u('extract')]));
    const two=await turn(manager,next,'A room.');
    assert.equal(two.action,'resume');
    assert.equal(two.reason,'append_only');
    assert.equal(two.conversationId,one.conversationId);
    assert.deepEqual(two.delta,[u('look')]);
    assert.equal(two.bytes,sharedRequestBytes([u('look')]));
    assert.equal(lane(manager).submittedBytes,one.bytes+Buffer.byteLength(reply)+two.bytes+Buffer.byteLength('A room.'));
    assert.equal(lane(manager,'request-snapshot').conversationId,extension.conversationId);
    assert.ok(two.bytes<sharedRequestBytes(sharedRequestMessages(next))/100);
    const restarted=new GeminiSessionManager({directory:manager.directory});
    const three=await turn(restarted,[...next,a('A room.'),u('continue')],'Next.');
    assert.equal(three.action,'resume');
    assert.equal(three.conversationId,one.conversationId);
});

test('moving post-history, memory consolidation and edited replies rebuild the complete current prompt',async t=>{
    const manager=fixture(t),post=s('current state'),base=[...first.slice(0,1),post,first[1]];
    const one=await turn(manager,base,reply);
    const moved=[first[0],first[1],a(reply),post,u('look')];
    const two=await turn(manager,moved,'A room.');
    assert.equal(two.action,'new');
    assert.equal(two.reason,'history_changed');
    assert.deepEqual(two.delta,moved);
    assert.notEqual(two.conversationId,one.conversationId);
    const consolidated=[s('summary'),u('go')];
    const three=await turn(manager,consolidated,'Next.');
    assert.equal(three.action,'new');
    assert.deepEqual(three.delta,consolidated);
    const edited=[...consolidated,a('Changed.'),u('continue')];
    assert.equal((await turn(manager,edited,'Done.')).reason,'assistant_changed');
});

test('full current request still must fit original Shared guard even if a candidate delta is tiny',async t=>{
    const manager=fixture(t);
    const large=[s('x'.repeat(179000)),u('start')];
    // Make a valid initial request close to the guard. The delivered reply
    // makes the canonical followup oversized, despite its tiny new input.
    const response='r'.repeat(3000);
    await turn(manager,large,response);
    const before=manager.inspect(identity);
    await assert.rejects(turn(manager,[...large,a(response),u('next')],'done'),{httpStatus:413});
    assert.deepEqual(manager.inspect(identity),before);
});

test('exact narrative never attaches to old Snapshot, and group reset clears both policies',async t=>{
    const manager=fixture(t);
    const snapshot=await turn(manager,first,reply,{exactNarrative:false});
    const exact=await turn(manager,next,'A room.');
    assert.equal(exact.action,'new');
    assert.notEqual(exact.conversationId,snapshot.conversationId);
    assert.deepEqual(exact.delta,next);
    assert.equal(manager.inspect(identity).lanes.length,2);
    const reset=await turn(manager,next,'Reset.',{resetRequest:true});
    assert.equal(reset.action,'new');
    assert.equal(reset.reason,'requested_reset');
    assert.equal(manager.inspect(identity).lanes.length,1);
    for(const extra of [{identity:{...identity,workload:'extension'}},{identity:{...identity,sessionPool:false}},{exactNarrative:'true'}])
        await assert.rejects(turn(manager,first,reply,extra),{httpStatus:400});
});

test('turn and cumulative byte limits still apply to actual submissions; rebuild is full and resets counters',async t=>{
    const manager=fixture(t);
    const config={maxTurns:2};
    await turn(manager,first,reply,config);
    await turn(manager,next,'A room.',config);
    const third=[...next,a('A room.'),u('continue')];
    const result=await turn(manager,third,'Next.',config);
    assert.equal(result.reason,'turn_limit');
    assert.deepEqual(result.delta,third);
    assert.equal(lane(manager).turnCount,1);
    // Outer response whitespace is normalized by the existing reply hash,
    // but submitted bytes count the delivered text before normalization.
    const small=[s('preset'),u('a')],response=' '.repeat(2000)+'ok';
    const extra={identity:{...identity,sessionEpoch:'e2'},contextBudgetBytes:1000};
    const before=await turn(manager,small,response,extra);
    const updated=[...small,a('ok'),u('next')];
    assert.ok(sharedRequestBytes(sharedRequestMessages(updated))<extra.contextBudgetBytes);
    const rebuilt=await turn(manager,updated,'Done.',extra);
    assert.equal(rebuilt.reason,'context_budget');
    assert.equal(rebuilt.action,'new');
    assert.deepEqual(rebuilt.delta,updated);
    assert.notEqual(rebuilt.conversationId,before.conversationId);
    await assert.rejects(turn(manager,updated,'done',{...extra,contextBudgetBytes:100}),{httpStatus:413});
});

test('a ready mapping without a native step boundary cannot authorize append',async t=>{
    const manager=fixture(t);
    await manager.withSession({...opts,messages:first},async lease=>{
        lease.commit({conversationId:'unverified-step',responseText:reply,agentHash:'a'.repeat(64)});
    });
    const result=await turn(manager,next,'Done.');
    assert.equal(result.reason,'native_step_unverified');
    assert.equal(result.action,'new');
    assert.deepEqual(result.delta,next);
});
