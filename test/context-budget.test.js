import test from 'node:test';
import assert from 'node:assert/strict';
import { auditContextBudget } from '../lib/gemini/context-budget.js';
import { auditBudgetCapture } from '../lib/gemini/context-budget-captures.js';
import { stableJson } from '../lib/gemini/context-sync.js';
import { foldConversationForAgy } from '../lib/gemini/fold.js';
import { sharedRequestMessages, validateSharedRequest } from '../lib/gemini/shared-context.js';

const s=content=>({role:'system',content});
const u=content=>({role:'user',content});
const a=content=>({role:'assistant',content});
const d=(id,kind)=>({id,kind});
const sample=[s('private preset'),u('duplicate'),a('reply'),s('world state'),u('duplicate'),a('next'),s('post history'),u('current')];

test('byte accounting reconciles with canonical JSON and actual complete Shared fold',()=>{
    const messages=[...sample,u('世界😀')];
    const r=auditContextBudget(messages);
    assert.equal(r.canonicalJsonBytes,Buffer.byteLength(stableJson(messages),'utf8'));
    assert.equal(r.sharedProjection.snapshotJsonBytes,Buffer.byteLength(stableJson(sharedRequestMessages(messages)),'utf8'));
    assert.equal(r.sharedProjection.unpartitionedBytes,Buffer.byteLength(foldConversationForAgy(sharedRequestMessages(messages)).prompt,'utf8'));
    for(const groups of [r.byPosition,r.byKind]){
        assert.equal(Object.values(groups).reduce((n,x)=>n+x.messages,0),messages.length);
        assert.equal(Object.values(groups).reduce((n,x)=>n+x.textBytes,0),r.contentTextBytes);
        assert.equal(Object.values(groups).reduce((n,x)=>n+x.jsonBytes,0),r.canonicalJsonBytes-messages.length-1);
    }
    assert.equal(r.sharedProjection.preflight,'accepted');
    assert.equal(r.tokenCount,null);
});

test('position buckets distinguish moving post-history instructions without guessing their origin',()=>{
    const r=auditContextBudget(sample);
    assert.equal(r.byPosition.leading_system.messages,1);
    assert.equal(r.byPosition.in_history_instruction.messages,1);
    assert.equal(r.byPosition.after_last_assistant_instruction.messages,1);
    assert.equal(r.byPosition.assistant.messages,2);
    assert.equal(r.byPosition.other_user.messages,2);
    assert.equal(r.byPosition.last_user.messages,1);
    assert.equal(r.byKind.unclassified.messages,sample.length);
});

test('explicit descriptors measure typed components without leaking their identity or content',()=>{
    const messages=[s('private-preset-secret'),s('private-state-secret'),u('private-task-secret')];
    const descriptors=[d('secret.preset','static'),d('secret.state','dynamic'),d('secret.task','task')];
    const r=auditContextBudget(messages,{descriptors});
    for(const kind of ['static','dynamic','task'])assert.equal(r.byKind[kind].messages,1);
    const output=JSON.stringify(r);
    for(const secret of [...messages.map(m=>m.content),...descriptors.map(d=>d.id)])assert.ok(!output.includes(secret));
    assert.throws(()=>auditContextBudget(messages,{descriptors:[]}));
});

test('duplicates are reported, not removed; different metadata is not an exact duplicate',()=>{
    const messages=[u('same'),u('same'),{...u('same'),name:'different'},u('same')];
    const before=stableJson(messages);
    const r=auditContextBudget(messages);
    assert.equal(r.exactDuplicates.repeatedMessages,2);
    assert.equal(r.exactDuplicates.repeatedJsonBytes,2*Buffer.byteLength(stableJson(messages[0]),'utf8'));
    assert.equal(stableJson(messages),before);
    assert.equal(r.messageCount,4);
});

test('oversized requests report the production preflight decision without trimming',()=>{
    for(const messages of [[s('世界'.repeat(40000)),u('current')],[s('x'.repeat(800000)),u('current')]]){
        const before=stableJson(messages);
        const r=auditContextBudget(messages);
        assert.ok(r.sharedProjection.overLimitBytes>0);
        assert.ok(r.sharedProjection.headroomBytes<0);
        assert.equal(stableJson(messages),before);
        if(r.sharedProjection.snapshotJsonBytes>720000)assert.equal(r.sharedProjection.preflight,'snapshot_json_limit');
        else{
            assert.throws(()=>validateSharedRequest(sharedRequestMessages(messages)),{httpStatus:413});
            assert.equal(r.sharedProjection.preflight,'stdin_limit');
        }
    }
});

test('property: boundary projection agrees with the real Shared validator',()=>{
    for(const n of [0,1,179000,179400,179500,179600,179700,179800,179900,180000,180001,181000,200000]){
        const messages=[s('x'.repeat(n)),u('end')];
        const r=auditContextBudget(messages);
        let accepted=true;
        try{validateSharedRequest(sharedRequestMessages(messages));}catch{accepted=false;}
        assert.equal(r.sharedProjection.preflight==='accepted',accepted,'bytes '+n);
        assert.equal(r.sharedProjection.overLimitBytes,Math.max(0,r.sharedProjection.unpartitionedBytes-180000));
    }
});

test('HAR extracts matching request bodies, not headers, response text, URLs or other providers',()=>{
    const url='http://localhost/api/backends/chat-completions/generate';
    const entry=(body)=>({request:{method:'POST',url,headers:[{name:'Authorization',value:'secret-token'}],postData:{text:JSON.stringify(body)}},response:{content:{text:'secret-response'}}});
    const capture={log:{entries:[
        entry({model:'gemini-4-hydrogen-low',messages:sample,custom_include_body:'private yaml'}),
        entry({model:'claude-opus-5-5-high',messages:sample}),
        {request:{method:'POST',url,postData:{text:'{broken'}}},
        entry({model:'gemini-4-carbon-medium',messages:sample,subscriptions:{gemini:{workload:'secret-custom-workload'}}}),
    ]}};
    const out=auditBudgetCapture(capture);
    assert.equal(out.reports.length,2);
    assert.equal(out.reports[0].entryIndex,0);
    assert.equal(out.reports[0].workload,'unknown');
    assert.equal(out.reports[1].workload,'other');
    assert.equal(out.skippedNonGemini,1);
    assert.equal(out.unreadableRequests,1);
    const encoded=JSON.stringify(out);
    for(const secret of [url,'secret-token','secret-response','private preset','private yaml','secret-custom-workload'])assert.ok(!encoded.includes(secret));
});

test('largest-message list is bounded and image bytes are counted without exposing image data',()=>{
    const messages=Array.from({length:15},(_,i)=>u('x'.repeat(i+1)));
    messages.push({role:'user',content:[{type:'text',text:'look'},{type:'image_url',image_url:{url:'data:image/png;base64,AAAA'}}]});
    const r=auditContextBudget(messages);
    assert.equal(r.largestMessages.length,8);
    assert.equal(r.imageMessages,1);
    assert.ok(r.canonicalJsonBytes>r.contentTextBytes);
    assert.ok(!JSON.stringify(r).includes('base64'));
});
