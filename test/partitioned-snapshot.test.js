import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {preparePartitionedSnapshot,validatePartitionedSnapshot,partitionedAgentHash} from '../lib/gemini/partitioned-snapshot.js';
import {GeminiSessionManager} from '../lib/gemini/session-manager.js';
import {foldConversation,extractSystemText} from '../lib/common/messages.js';
import {buildChatAgentMd,escapeAgentMarkdownSection} from '../lib/gemini/agy.js';
import {auditContextBudget} from '../lib/gemini/context-budget.js';
import {extractRequestSettings} from '../lib/settings.js';
import {loadSettings,buildGeminiSessionOptions,buildGeminiSharedMacro,injectRequestSettings,geminiBudgetPreviewRequest,
    geminiBudgetMeasurement,geminiBudgetRows,fetchGeminiBudgetPreview,memoryBooksPressurePlan} from '../index.js';

const s=content=>({role:'system',content});
const u=content=>({role:'user',content});
const a=content=>({role:'assistant',content});
const example=[s('# Rule\nKeep the narrator stable. '),s('Memory Ω'),u('Look around.'),a('A gate.'),s('Update the gate state.'),u('Continue.')];
const large=[s('Rules '+ '😀'.repeat(16000)),u('History '+ 'h'.repeat(125000)),a('Past narration'),s('Latest state'),u('New action')];

test('only the original leading system run is partitioned, exact suffix rendering and original message array are preserved',()=>{
    const original=structuredClone(example);
    const plan=validatePartitionedSnapshot(example);
    assert.deepEqual(example,original);
    assert.equal(plan.leadingCount,2);
    assert.deepEqual(plan.remainingMessages,example.slice(2));
    assert.equal(plan.agentSections[1].content,extractSystemText(example));
    assert.equal(plan.prompt,foldConversation(example.slice(2)));
    assert.match(plan.prompt,/<post_history_instructions>\nUpdate the gate state/);
    assert.ok(!plan.prompt.includes('Memory Ω'));
    const name='st-subscriptions-session-'+'1'.repeat(16)+'-'+'2'.repeat(12);
    const md=buildChatAgentMd({name,sections:plan.agentSections});
    assert.equal(plan.agentBytes,Buffer.byteLength(md));
    assert.ok(md.includes(escapeAgentMarkdownSection(plan.agentSections[1].content)));
    assert.equal(plan.combinedBytes,plan.agentBytes+Buffer.byteLength(plan.prompt));
    assert.equal(plan.bootstrapBytes,plan.agentBytes+plan.resumeBytes);
});

test('supported native system placement reduces stdin without increasing either guard',()=>{
    const ordinary=auditContextBudget(large);
    assert.equal(ordinary.sharedProjection.preflight,'stdin_limit');
    const plan=validatePartitionedSnapshot(large);
    assert.ok(ordinary.sharedProjection.unpartitionedBytes>180000);
    assert.equal(plan.stdinLimitBytes,180000);
    assert.equal(plan.combinedLimitBytes,720000);
    assert.ok(plan.stdinBytes<180000);
    assert.ok(plan.combinedBytes<=720000);
    assert.ok(plan.canonicalSnapshotBytes>180000);
    const preview=auditContextBudget(large,{partitionedSnapshot:true});
    assert.equal(preview.partitionedProjection.unpartitionedBytes,plan.stdinBytes);
    assert.equal(preview.partitionedProjection.agentBytes,plan.agentBytes);
    assert.equal(preview.partitionedProjection.preflight,'accepted');
    assert.equal(preview.sharedProjection.preflight,'stdin_limit');
    assert.ok(!JSON.stringify(preview).includes('Past narration'));
});

test('exact stdin UTF-8 boundary and all original combined/JSON/initial-budget guards fail closed',()=>{
    const base=validatePartitionedSnapshot([s('Rules'),u('x')]);
    const size=180000-base.stdinBytes+1;
    const edge=[s('Rules'),u('x'.repeat(size))];
    assert.equal(validatePartitionedSnapshot(edge).stdinBytes,180000);
    assert.throws(()=>validatePartitionedSnapshot([edge[0],u(edge[1].content+'é')]),e=>e.httpStatus===413&&/stdin_limit/.test(e.message));
    assert.throws(()=>validatePartitionedSnapshot([s('A'.repeat(720001)),u('x')]),e=>e.httpStatus===413);
    const valid=validatePartitionedSnapshot(large);
    assert.throws(()=>validatePartitionedSnapshot(large,{contextBudgetBytes:valid.bootstrapBytes-1}),e=>e.httpStatus===413);
    // Markdown escaping contributes to the real agent size, not just text bytes.
    const headings=[s('# Heading\n'.repeat(50000)),u('x')];
    const h=preparePartitionedSnapshot(headings);
    assert.ok(h.agentBytes>Buffer.byteLength(headings[0].content));
    assert.throws(()=>validatePartitionedSnapshot(headings,{contextBudgetBytes:h.bootstrapBytes-1}),e=>e.httpStatus===413);
});

test('unsupported metadata, roles, image parts, missing system block and assistant prefill are rejected rather than dropped',()=>{
    for(const messages of [[u('no leading system')],[s(''),u('next')],[s('rules'),a('prefill')],
        [s('rules'),{...u('next'),name:'Player'}],[s('rules'),{role:'tool',content:'tool result'},u('next')],
        [s('rules'),{role:'user',content:[{type:'text',text:'next'}]}],
        [s('rules'),u('bad\ud800')],[s('rules'),u('')]]){
        assert.throws(()=>validatePartitionedSnapshot(messages),e=>e.httpStatus===400);
    }
});

test('property: prefix mutations or different boundaries change identity, suffix edits do not',()=>{
    const first=preparePartitionedSnapshot(example);
    for(let i=0;i<100;i++){
        const suffix=[...example.slice(2),s('state '+i),u('user '+i)];
        const next=validatePartitionedSnapshot([...example.slice(0,2),...suffix]);
        assert.equal(next.prefixHash,first.prefixHash);
        assert.equal(next.prompt,foldConversation(suffix));
        const changed=validatePartitionedSnapshot([s(example[0].content+i),example[1],...suffix]);
        assert.notEqual(changed.prefixHash,first.prefixHash);
    }
    assert.notEqual(validatePartitionedSnapshot([s(extractSystemText(example)),...example.slice(2)]).prefixHash,first.prefixHash);
});

function registry(t,options={}){
    const directory=mkdtempSync(join(tmpdir(),'partitioned-snapshot-'));
    t.after(()=>rmSync(directory,{recursive:true,force:true}));
    return new GeminiSessionManager({directory,...options});
}
const identity={sessionId:'campaign',sessionMode:'shared',sessionPool:true,sessionEpoch:'0',workload:'narrative'};
const options=(messages,extra={})=>({identity,mode:'shared',fingerprint:'runtime',messages,partitionedSnapshot:true,
    verifyResumeAgent:()=>true,runtimeModel:'carbon',...extra});
async function turn(manager,messages,extra={}){
    return manager.withSession(options(messages,extra),async lease=>{
        const hash=partitionedAgentHash(lease.partitionedSnapshot,lease.agentName);
        lease.commit({conversationId:lease.conversationId??'native-'+lease.agentName,responseText:'Reply',
            agentHash:hash,lastStepIndex:(lease.previousStepIndex??-1)+1});
        return lease;
    });
}
const lane=manager=>manager.inspect(identity).lanes.find(l=>l.contextPolicy==='partitioned-snapshot');

test('restart and expiry reconstruct the same current partition; no plaintext in the session mapping',async t=>{
    let now=1;
    const manager=registry(t,{now:()=>now});
    const first=await turn(manager,large,{retentionMs:100});
    assert.equal(first.action,'new');
    assert.equal(first.submittedRequestBytes,first.partitionedSnapshot.bootstrapBytes);
    assert.equal(lane(manager).submittedBytes,first.submittedRequestBytes+5);
    const restarted=new GeminiSessionManager({directory:manager.directory,now:()=>now});
    now=50;
    const next=await turn(restarted,[...large.slice(0,-1),u('Next')],{retentionMs:100});
    assert.equal(next.action,'resume');
    assert.equal(next.reason,'partitioned_snapshot');
    assert.equal(next.submittedRequestBytes,next.partitionedSnapshot.resumeBytes);
    assert.equal(next.conversationId,lane(manager).conversationId);
    assert.ok(!readFileSync(join(manager.directory,readdirSync(manager.directory)[0]),'utf8').includes('Past narration'));
    now=151;
    const expired=await turn(restarted,large,{retentionMs:100});
    assert.equal(expired.action,'new');
    assert.equal(expired.reason,'expired');
    assert.equal(expired.submittedRequestBytes,expired.partitionedSnapshot.bootstrapBytes);
});

test('changed prefix, missing agent, byte budget and oversized reset preserve full fresh bootstrap or fail before mutation',async t=>{
    const manager=registry(t);
    await turn(manager,large);
    const changed=[s(large[0].content+' new memory'),...large.slice(1)];
    const rebuild=await turn(manager,changed);
    assert.equal(rebuild.action,'new');
    assert.equal(rebuild.reason,'leading_system_changed');
    const recovered=await turn(manager,changed,{verifyResumeAgent:()=>false});
    assert.equal(recovered.action,'new');
    assert.equal(recovered.reason,'session_agent_missing_or_changed');
    assert.equal(recovered.submittedRequestBytes,recovered.partitionedSnapshot.bootstrapBytes);
    const plan=validatePartitionedSnapshot(changed);
    const limit=plan.bootstrapBytes+plan.resumeBytes; // prior reply adds 5, so next resume must rebuild
    const limited=await turn(manager,changed,{contextBudgetBytes:limit});
    assert.equal(limited.action,'new');
    assert.equal(limited.reason,'context_budget');
    const before=manager.inspect(identity);
    await assert.rejects(manager.withSession(options([s('Rules'),u('x'.repeat(190000))],{resetRequest:true}),()=>assert.fail('Must not invoke')),e=>e.httpStatus===413);
    assert.deepEqual(manager.inspect(identity),before);
});

test('partitioned policy cannot borrow a snapshot lane or combine exact append',async t=>{
    const manager=registry(t);
    const base={identity,mode:'shared',fingerprint:'runtime',messages:example,runtimeModel:'carbon'};
    await manager.withSession(base,async lease=>lease.commit({conversationId:'snapshot-native',agentHash:'a'.repeat(64),responseText:'Reply',lastStepIndex:1}));
    const first=await turn(manager,example);
    assert.equal(first.action,'new');
    assert.equal(manager.inspect(identity).lanes.length,2);
    for(const extra of [{exactNarrative:true},{identity:{...identity,workload:'extension'}},{identity:{...identity,sessionPool:false}},{verifyResumeAgent:null}]){
        await assert.rejects(manager.withSession(options(example,extra),()=>assert.fail('must reject')));
    }
    assert.equal(manager.inspect(identity).lanes.length,2);
});

test('panel opt-in is narrative-only; backend preserves explicit invalid intent for rejection',()=>{
    const settings=loadSettings({});
    const context={chatId:'private-chat',characterId:0,characters:[{avatar:'private.png'}],chatMetadata:{}};
    const g=settings.gemini;
    assert.equal(g.partitionedSnapshot,false);
    Object.assign(g,{sessionMode:'shared',sharedPool:true,partitionedSnapshot:true,clientId:'12345678-1234-4567-8123-123456789abc'});
    const opts=buildGeminiSessionOptions(settings,{type:'normal'},context);
    assert.equal(opts.partitioned_snapshot,true);
    const parse=gemini=>extractRequestSettings({subscriptions:{gemini}}).gemini;
    assert.equal(parse({...opts,backend:'subscription'}).partitionedSnapshot,true);
    assert.equal(parse({...opts,backend:'api'}).partitionedSnapshot,true);
    assert.equal(parse({...opts,partitioned_snapshot:'true'}).partitionedSnapshot,undefined);
    const macro=JSON.parse(buildGeminiSharedMacro(settings,context));
    assert.equal(macro.partitioned_snapshot,undefined);
    assert.equal(buildGeminiSessionOptions(settings,{type:'normal'},context,{...macro,partitioned_snapshot:true}).partitioned_snapshot,undefined);
    for(const type of ['quiet','continue','impersonate'])assert.equal(buildGeminiSessionOptions(settings,{type},context).partitioned_snapshot,undefined);
    g.exactNarrative=true;
    assert.equal(buildGeminiSessionOptions(settings,{type:'normal'},context).partitioned_snapshot,undefined);
    g.exactNarrative=false;g.backend='auto';
    assert.equal(buildGeminiSessionOptions(settings,{type:'normal'},context).partitioned_snapshot,undefined);
});

test('preview selects matching partitioned measurements, refuses old backend reports, and does not misattribute agent memory reductions',async()=>{
    const settings=loadSettings({});
    Object.assign(settings.gemini,{backend:'subscription',sessionMode:'shared',sharedPool:true,partitionedSnapshot:true,contextMonitor:true,
        clientId:'12345678-1234-4567-8123-123456789abc'});
    const context={chatId:'private-chat',characterId:0,characters:[{avatar:'private.png'}],chatMetadata:{}};
    const data={type:'normal',chat_completion_source:'custom',custom_url:settings.endpointBase+'/gemini/v1',model:'gemini-4-carbon-medium',messages:large};
    const yaml={parse:JSON.parse,stringify:JSON.stringify};
    assert.equal(injectRequestSettings(data,settings,context,yaml),true);
    const req=geminiBudgetPreviewRequest(data,settings,context,yaml);
    assert.equal(req.body.partitionedSnapshot,true);
    const report=auditContextBudget(large,{partitionedSnapshot:true});
    const got=await fetchGeminiBudgetPreview(req,{fetchImpl:async()=>({ok:true,json:async()=>({budget:report})})});
    assert.equal(geminiBudgetMeasurement(got).bytes,report.partitionedProjection.unpartitionedBytes);
    assert.ok(Object.hasOwn(Object.fromEntries(geminiBudgetRows(got)),'Combined agent + stdin'));
    assert.equal(memoryBooksPressurePlan(got,{entries:[]},{},large),null);
    await assert.rejects(fetchGeminiBudgetPreview(req,{fetchImpl:async()=>({ok:true,json:async()=>({budget:auditContextBudget(large)})})}));
});
