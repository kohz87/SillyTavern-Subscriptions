import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GeminiSessionManager, geminiSessionKey } from '../lib/gemini/session-manager.js';
import { decodeIncrementalPacket } from '../lib/gemini/incremental-context.js';
import { sharedRequestMessages } from '../lib/gemini/shared-context.js';

const long=(s,n=75)=>Array.from({length:n},(_,i)=>`${s} ${i}: A historical detail and description of a scene, including distinct names and events.\n`).join('');
const narrative=(action='Continue.')=>[{role:'system',content:'Keep current output format.'},{role:'user',content:long('Old user')},
    {role:'assistant',content:long('Old story')},{role:'user',content:'Recent user'},{role:'assistant',content:'Recent reply'},{role:'user',content:action}];
const options={refreshTokens:131072,refreshTurns:32,budgetTokens:262144};
const scope=(workload='narrative',sessionId='account:A/chat:1',epoch='0')=>({sessionId,workload,sessionEpoch:epoch,sessionMode:'shared'});
const hash='a'.repeat(64);
let serial=0;
function harness(t){
    const dir=mkdtempSync(join(tmpdir(),'subscriptions-incremental-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
    let now=1000;const manager=new GeminiSessionManager({directory:dir,now:()=>now});
    return {dir,manager,advance(ms){now+=ms;},path(identity=scope()){return join(dir,geminiSessionKey(identity)+'.json');}};
}
async function call(h,{identity=scope(),messages=narrative(),incrementalOptions=options,...other}={},fn){
    let observed;
    await h.manager.withSession({identity,mode:'shared',fingerprint:'fixture-runtime',messages,incrementalOptions,...other},async lease=>{
        observed=lease;
        if(fn)await fn(lease);
        else lease.commit({conversationId:lease.conversationId??`fixture-${++serial}`,agentHash:lease.agentHash??hash,responseText:'Completed.'});
    });return observed;
}
function decode(lease,source,defs=new Map()){
    if(lease.incremental?.encoding==='references'){
        const p=JSON.parse(lease.deltaMessages.at(-1).content),d=decodeIncrementalPacket(p,defs);
        assert.deepEqual(d.messages,source);return d.definitions;
    }assert.deepEqual(lease.deltaMessages,sharedRequestMessages(source));return defs;
}

test('real session transaction: narrative, extension, narrative, extension retains ID and exact active manifest',async t=>{
    const h=harness(t),a=await call(h);const defs=decode(a,narrative());
    const first=h.manager.inspect(scope());assert.equal(a.action,'new');assert.equal(a.incremental.encoding,'references');
    const ext=[{role:'user',content:'Return only JSON.'}];const b=await call(h,{identity:scope('extension'),messages:ext});decode(b,ext);
    const c=await call(h,{messages:narrative('Next action.')});decode(c,narrative('Next action.'),defs);
    const d=await call(h,{identity:scope('extension'),messages:ext});
    for(const l of [b,c,d]){assert.equal(l.action,'resume');assert.equal(l.conversationId,first.conversationId);}
    assert.equal(c.reason,'incremental_context');assert.ok(c.incremental.avoidedBytes>0);
    const meta=h.manager.inspect(scope());assert.equal(meta.turnCount,4);assert.equal(meta.contextPolicy,'incremental');assert.ok(meta.estimatedContextTokens>first.estimatedContextTokens);
    assert.ok(!readFileSync(h.path(),'utf8').includes('Old story'));
});
test('failure, discard and cancellation invalidate the registry before any subsequent reuse',async t=>{
    const h=harness(t);await call(h);const id=h.manager.inspect(scope()).conversationId;
    await assert.rejects(call(h,{},async()=>{throw new Error('fixture failure');}),/fixture failure/);
    assert.equal(h.manager.inspect(scope()).state,'invalid');assert.equal(h.manager.inspect(scope()).activeReusableBlocks,null);
    const next=await call(h);assert.equal(next.action,'new');assert.equal(next.reason,'invalidated_turn');assert.equal(next.conversationId,null);
    assert.notEqual(h.manager.inspect(scope()).conversationId,id);
    await call(h,{},lease=>lease.discard('stopped'));assert.equal(h.manager.inspect(scope()).state,'invalid');
    const ac=new AbortController();
    await assert.rejects(call(h,{signal:ac.signal},lease=>{lease.commit({conversationId:lease.conversationId??'aborted-id',agentHash:hash,responseText:'ok'});ac.abort();}),{name:'AbortError'});
    assert.equal(h.manager.inspect(scope()).state,'invalid');
});
test('overlap and queuing use the latest committed registry, not an earlier snapshot',async t=>{
    const h=harness(t);let release,started;const gate=new Promise(r=>release=r),entered=new Promise(r=>started=r);
    const a=call(h,{},async l=>{started();await gate;l.commit({conversationId:'queued-id',agentHash:hash,responseText:'first'});});
    await entered;const b=call(h,{messages:narrative('Queued second')});release();
    const [l1,l2]=await Promise.all([a,b]);assert.equal(l1.action,'new');assert.equal(l2.action,'resume');assert.equal(l2.conversationId,'queued-id');
    decode(l2,narrative('Queued second'),decode(l1,narrative()));assert.equal(h.manager.inspect(scope()).turnCount,2);
});
test('token budget reconstruction triggered by extension clears all previous references',async t=>{
    const h=harness(t);const opt={...options,budgetTokens:8192};
    const first=await call(h,{incrementalOptions:opt});decode(first,narrative());
    const old=h.manager.inspect(scope()).conversationId;
    const aux=await call(h,{identity:scope('extension'),messages:[{role:'user',content:long('Large aux',220)}],incrementalOptions:opt});
    assert.equal(aux.action,'new');assert.equal(aux.reason,'incremental_token_budget');
    const next=await call(h,{incrementalOptions:opt});assert.notEqual(h.manager.inspect(scope()).conversationId,old);decode(next,narrative());
    assert.equal(next.incremental.reusedBlocks,0);
});
test('oversized request rejected without disturbing previous retained mapping',async t=>{
    const h=harness(t);await call(h);const old=readFileSync(h.path(),'utf8');
    await assert.rejects(call(h,{messages:[{role:'user',content:'x'.repeat(181000)}]}),e=>e.httpStatus===413);
    assert.equal(readFileSync(h.path(),'utf8'),old);
});
test('checkpoint binding prevents copying valid registry between native sessions',async t=>{
    const h=harness(t);await call(h);const other=scope('narrative','account:B/chat:2');await call(h,{identity:other});
    const a=JSON.parse(readFileSync(h.path(),'utf8')),b=JSON.parse(readFileSync(h.path(other),'utf8'));
    // Make differing registries by adding a second narrative to B.
    await call(h,{identity:other,messages:narrative('Different task')});
    const b2=JSON.parse(readFileSync(h.path(other),'utf8'));a.incrementalState=b2.incrementalState;
    writeFileSync(h.path(),JSON.stringify(a));assert.equal(h.manager.inspect(scope()),null);
    const l=await call(h);assert.equal(l.action,'new');assert.equal(l.reason,'invalid_checkpoint');assert.equal(l.incremental.reusedBlocks,0);
    assert.equal(h.manager.inspect(other).conversationId,b.conversationId);
});
test('snapshot remains unchanged and policy switching rebuilds',async t=>{
    const h=harness(t);const a=await call(h,{incrementalOptions:null});assert.equal(a.contextPolicy,'request-snapshot');assert.equal(a.incremental,undefined);decode(a,narrative());
    const b=await call(h);assert.equal(b.action,'new');assert.equal(b.reason,'context_policy_changed');
    const c=await call(h,{incrementalOptions:null});assert.equal(c.action,'new');assert.equal(c.contextPolicy,'request-snapshot');decode(c,narrative());
});
test('idle expiration, reset, call limit and epoch isolation retain existing boundaries',async t=>{
    const h=harness(t);await call(h,{retentionMs:100,maxTurns:2});h.advance(100);
    const b=await call(h,{retentionMs:100,maxTurns:2});assert.equal(b.reason,'expired');
    const c=await call(h,{retentionMs:100,maxTurns:2});assert.equal(c.action,'resume');
    const d=await call(h,{retentionMs:100,maxTurns:2});assert.equal(d.reason,'turn_limit');
    const e=await call(h,{resetRequest:true});assert.equal(e.reason,'requested_reset');
    const f=await call(h,{identity:scope('narrative','account:A/chat:1','1')});assert.equal(f.action,'new');assert.equal(f.incremental.reusedBlocks,0);
    await h.manager.reset(scope());assert.equal(h.manager.inspect(scope()),null);
});
test('provider cache usage cannot inflate local age',async t=>{
    const h=harness(t);const a=await call(h,{},l=>l.commit({conversationId:'usage',agentHash:hash,responseText:'same',usage:{input_tokens:999999,cache_read_tokens:0},lastUsage:{prompt_tokens:999999,completion_tokens:0,total_tokens:999999,prompt_tokens_details:{cached_tokens:0}}}));
    const s=h.manager.inspect(scope());assert.equal(s.estimatedContextTokens,Math.ceil(a.incremental.submittedBytes/3)+Math.ceil(4/3));
});
