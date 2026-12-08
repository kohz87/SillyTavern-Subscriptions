import test from 'node:test';
import assert from 'node:assert/strict';
import {snapshotPromptSources,buildDryRunSourceCapture,summarizeDryRunSourceCapture,inspectPromptSources} from '../scripts/inspect-prompt-sources.js';
import {stableCoreLedgerCandidates,auditStableCoreProjection} from '../lib/gemini/stable-core.js';
const text='Resolved narrator instructions for the present character. No raw macro.';
const memory='World information about the caravan lantern from the current assembly.';
const task='Continue the story.';
const leaves=[
    {identifier:'main',role:'system',content:text,tokens:12},
    {identifier:'worldInfoAfter',role:'system',content:memory,tokens:10},
    {identifier:'chatHistory-0',role:'user',content:task},
    {identifier:'empty',role:'system',content:''},
];
const rows=()=>snapshotPromptSources({flatten:()=>structuredClone(leaves)});
const messages=()=>leaves.filter(m=>m.content).map(({role,content})=>({role,content}));
const capture=()=>buildDryRunSourceCapture(rows(),messages(),'gemini-4-carbon-medium');
test('capture uses actual populated source IDs and resolved text, not raw presets',()=>{
    const c=capture(),summary=summarizeDryRunSourceCapture(c);
    assert.equal(c.workload,'unknown');
    assert.equal(summary.firstNonblankSource,'main');
    assert.deepEqual(summary.leadingSources.map(e=>e.identifier),['main','worldInfoAfter']);
    assert.equal(summary.leadingTextBytes,Buffer.byteLength(text+memory));
    assert.ok(!JSON.stringify(summary).includes(text));
    assert.ok(!JSON.stringify(summary).includes(memory));
    assert.ok(!JSON.stringify(summary).includes(task));
    const candidates=stableCoreLedgerCandidates(c,['main']);
    assert.deepEqual(candidates.map(x=>x.kind),['static','unclassified']);
    assert.equal(candidates[0].text,text);
    const report=auditStableCoreProjection(c.request.messages,{components:candidates});
    assert.equal(report.status,'projected');
    assert.equal(report.coreTextBytes,Buffer.byteLength(text));
});
test('final event disagreement, metadata, squashing and stale ledger rows fail closed',()=>{
    for(const change of [
        ms=>ms[0].content+=' changed',
        ms=>ms[0].role='developer',
        ms=>ms[0].name='named',
        ms=>ms.splice(0,2,{role:'system',content:text+'\n'+memory}),
        ms=>ms.push({role:'system',content:'late instruction'}),
    ]){
        const ms=messages();change(ms);
        assert.throws(()=>buildDryRunSourceCapture(rows(),ms,'gemini-4-carbon-medium'));
    }
    assert.throws(()=>snapshotPromptSources({flatten:()=>[{role:'system',content:text,name:'x'}]}));
    assert.throws(()=>snapshotPromptSources({flatten:()=>[{role:'system',content:[{type:'text',text}]}]}));
    for(const change of [
        c=>c.sourceLedger.entries[0].textBytes++,
        c=>c.sourceLedger.entries[1].identifier='main',
        c=>c.sourceLedger.entries.reverse(),
        c=>c.workload='narrative',
        c=>c.request.messages[0].content+=' ',
    ]){
        const c=capture();change(c);
        assert.throws(()=>stableCoreLedgerCandidates(c,['main']));
    }
    assert.throws(()=>stableCoreLedgerCandidates(capture(),['absent']));
    assert.throws(()=>stableCoreLedgerCandidates(capture(),['chatHistory-0']));
});
function fixture(change=null){
    const listeners=new Set();
    const events={on:(event,fn)=>listeners.add(fn),removeListener:(event,fn)=>listeners.delete(fn)};
    const context={mainApi:'openai',characterId:0,groupId:null,getCurrentChatId:()=> 'chat',
        chatCompletionSettings:{chat_completion_source:'custom'},eventSource:events,
        eventTypes:{CHAT_COMPLETION_PROMPT_READY:'ready'}};
    const pm={messages:null,async tryGenerate(){
        pm.messages={flatten:()=>structuredClone(leaves)};
        const data={dryRun:true,chat:messages()};
        for(const fn of listeners)fn(data);
        if(change)change({data,pm,context,listeners});
    }};
    let saved=null;
    const deps={getContext:()=>context,loadOpenAI:async()=>({promptManager:pm,getChatCompletionModel:()=> 'gemini-4-carbon-medium'}),
        saveCapture:c=>{saved=c;}};
    return {deps,listeners,getSaved:()=>saved};
}
test('manual dry-run inspection removes temporary listener and exports text only with explicit download',async()=>{
    const f=fixture();
    const report=await inspectPromptSources({},f.deps);
    assert.equal(report.firstNonblankSource,'main');
    assert.equal(f.listeners.size,0);
    assert.equal(f.getSaved(),null);
    await inspectPromptSources({download:true},f.deps);
    assert.equal(f.listeners.size,0);
    assert.deepEqual(f.getSaved(),capture());
});
test('late mutation, second event or chat switch invalidates temporary observation',async()=>{
    for(const change of [
        ({data})=>{data.chat[0].content+=' changed';},
        ({data,listeners})=>{for(const fn of listeners)fn(data);},
        ({context})=>{context.getCurrentChatId=()=> 'other';},
    ]){
        const f=fixture(change);
        await assert.rejects(inspectPromptSources({download:true},f.deps));
        assert.equal(f.listeners.size,0);
        assert.equal(f.getSaved(),null);
    }
});
