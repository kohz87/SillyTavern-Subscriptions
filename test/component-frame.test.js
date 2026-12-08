import test from 'node:test';
import assert from 'node:assert/strict';
import {compileComponentFrame,materializeComponentFrame,createComponentDelta,applyComponentDelta,describeComponentDelta} from '../lib/gemini/component-frame.js';
import {storySuiteComponents,memoryBookComponents,bindUniqueInstructionComponents} from '../lib/gemini/component-sources.js';
import {contextHash} from '../lib/gemini/context-sync.js';

const scope='chat-epoch-model-policy';
const system=content=>({role:'system',content});
const user=content=>({role:'user',content});
const assistant=content=>({role:'assistant',content});
const staticText='Story Suite immutable rules. Preserve each rule and its location.';
const state='The gate has been closed by the caravan master.';
const nextState='The gate is open. The caravan master awaits the traveler.';
const memory='Memory 42: the caravan recovered a lantern from a flooded ditch.';
const arc='Arc 3: the caravan crossed the river and negotiated safe passage.';
const slots=(text=state)=>storySuiteComponents({
    story_suite_static:{value:staticText},story_suite_tail_1:{value:text},
    story_suite_static_people:{value:''},other:{value:'unrecognized extension'},
});
const book=(entries)=>({entries});
const mem=(uid,content,extra={})=>({uid,content,stmemorybooks:true,disable:false,...extra});
function compile(messages,components,previous=null){
    const spans=bindUniqueInstructionComponents(messages,components);
    assert.notEqual(spans,null);
    return compileComponentFrame(messages,{scope,spans,previous:previous?.frame??null});
}
const copy=structuredClone;

test('exact reconstruction preserves merged instructions, whitespace, unicode and opaque metadata',()=>{
    const messages=[system(' Narrator Ω\n'+staticText+'\r\n'+memory+'\n  '),
        user('go'),{role:'assistant',content:'A reply',name:'NPC',custom:{flags:[1,null]}},
        system('post\n'+state+'\n'),user('now')];
    const candidates=[...slots(),...memoryBookComponents(book([mem(42,memory)]),'book-id')];
    const original=copy(messages);
    const compiled=compile(messages,candidates);
    assert.deepEqual(materializeComponentFrame(compiled.frame,compiled.values),original);
    assert.deepEqual(messages,original);
    assert.equal(compiled.frame.manifest.entries.filter(e=>e.id.startsWith('explicit:')).length,3);
    assert.equal(compiled.frame.canonicalDigest,contextHash(messages));
});

test('changed slot replaces only its local value even when its position moves',()=>{
    const a=[system('preset\n'+staticText),user('go'),system(state),user('now')];
    const b=[system('preset\n'+staticText),user('go'),assistant('reply'),system(nextState),user('next')];
    const first=compile(a,slots());
    const second=compile(b,slots(nextState),first);
    const delta=createComponentDelta(first,second);
    const reconstructed=applyComponentDelta(first,delta);
    assert.deepEqual(reconstructed.messages,b);
    const id='explicit:story-suite/slot/story_suite_tail_1';
    const old=first.frame.manifest.entries.find(e=>e.id===id);
    const next=second.frame.manifest.entries.find(e=>e.id===id);
    assert.equal(next.revision,old.revision+1);
    assert.ok(delta.patch.values.some(v=>v.id===id&&v.message.content===nextState));
    assert.ok(!delta.patch.values.some(v=>v.message.content===staticText));
    assert.ok(!JSON.stringify(describeComponentDelta(first,second)).includes(staticText));
});

test('memory consolidation removes old UID, inserts new UID, preserves history and post-history order',()=>{
    const oldBook=book([mem(42,memory)]);
    const newBook=book([mem(42,memory,{disable:true,disabledBySummaryId:99}),mem(99,arc,{stmbSummary:true,stmbSummaryTier:1})]);
    const a=[system(staticText+'\n'+memory),user('early'),assistant('old narration'),system(state),user('next')];
    const b=[system(staticText+'\n'+arc),system(nextState),user('later')];
    const first=compile(a,[...slots(),...memoryBookComponents(oldBook,'book-id')]);
    const second=compile(b,[...slots(nextState),...memoryBookComponents(newBook,'book-id')],first);
    const result=applyComponentDelta(first,createComponentDelta(first,second));
    assert.deepEqual(result.messages,b);
    assert.ok(!JSON.stringify(result.values).includes(memory));
    assert.ok(!JSON.stringify(result.values).includes('old narration'));
    assert.equal(second.frame.manifest.entries.filter(e=>e.id.startsWith('explicit:memorybook/')).length,1);
});

test('ambiguous, transformed, repeated, overlapping and history-only candidates remain opaque',()=>{
    const joined=staticText+' '+state;
    const candidates=[...slots(),{id:'other/full',kind:'dynamic',text:joined}];
    assert.deepEqual(bindUniqueInstructionComponents([system(joined),user(staticText)],candidates),[]);
    assert.deepEqual(bindUniqueInstructionComponents([system(staticText+' '+staticText)],slots()),[]);
    assert.deepEqual(bindUniqueInstructionComponents([system(staticText.toUpperCase()),assistant(state)],slots()),[]);
    assert.deepEqual(bindUniqueInstructionComponents([{...system(staticText),name:'system'}],slots()),[]);
    const messages=[{role:'user',content:[{type:'text',text:'image payload'},{type:'image_url',image_url:{url:'data:image/png;base64,abc'}}]}];
    assert.equal(bindUniqueInstructionComponents(messages,slots()),null);
    const opaque=compileComponentFrame(messages,{scope});
    assert.deepEqual(materializeComponentFrame(opaque.frame,opaque.values),messages);
});

test('overlaps, wrong offsets, duplicate IDs and surrogate-splitting spans fail closed',()=>{
    const messages=[system('😀'+staticText)];
    const span={id:'slot/test',kind:'static',messageIndex:0,start:2,end:messages[0].content.length,text:staticText};
    const bad=[{...span,start:1,text:messages[0].content.slice(1)},{...span,text:'wrong'},{...span,messageIndex:1}];
    for(const s of bad)assert.throws(()=>compileComponentFrame(messages,{scope,spans:[s]}));
    assert.throws(()=>compileComponentFrame(messages,{scope,spans:[span,span]}));
    assert.throws(()=>compileComponentFrame(messages,{scope,spans:[span,{...span,id:'slot/other'}]}));
    assert.throws(()=>memoryBookComponents(book([mem(1,memory),mem('1',arc)]),'book'));
});

test('stale bases, cross-chat frames, tampered target/layout/values and replay fail closed',()=>{
    const first=compile([system('prefix '+staticText),system(state),user('a')],slots());
    const second=compile([system('prefix '+staticText),system(nextState),user('b')],slots(nextState),first);
    const delta=createComponentDelta(first,second);
    const other=compileComponentFrame([system(staticText)],{scope:'other'});
    assert.throws(()=>applyComponentDelta(other,delta));
    assert.throws(()=>applyComponentDelta(second,delta));
    assert.throws(()=>compileComponentFrame([system(staticText)],{scope:'other',previous:first.frame}));
    for(const alter of [
        d=>d.target.layout.reverse(),
        d=>d.target.canonicalDigest='0'.repeat(64),
        d=>d.patch.values[0].message.content='tampered',
        d=>d.patch.values.pop(),
        d=>d.patch.values.push(copy(d.patch.values[0])),
        d=>d.target.sequence++,
    ]){
        const bad=copy(delta);alter(bad);
        assert.notDeepEqual(bad,delta);
        assert.throws(()=>applyComponentDelta(first,bad));
    }
    const third=compile([system(staticText),system(state),user('a')],slots(),second);
    assert.notEqual(third.frame.digest,first.frame.digest);
    assert.throws(()=>applyComponentDelta(third,delta));
});

test('deterministic property: varied source edits, moves, inserts, removal and opaque gaps reconstruct exactly',()=>{
    let seed=127;
    const rnd=n=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed%n;};
    let previous=null;
    for(let i=0;i<300;i++){
        const changing=state+' revision '+rnd(13);
        const candidates=[...slots(changing),...memoryBookComponents(book([mem(42,memory,{disable:rnd(3)===0}),mem(99,arc,{disable:rnd(4)===0})]),'book')];
        const history=Array.from({length:rnd(7)},(_,j)=>j%2?assistant('reply '+j):user('action '+j));
        const instruction=[...candidates].sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
        if(rnd(2))instruction.reverse();
        const text=instruction.map(x=>x.text).join(rnd(2)?'\r\n':'\n\n');
        const messages=[system('preset '+rnd(5)+'\n'+text),...history,system('post '+rnd(3)),user('turn '+i)];
        const current=compile(messages,candidates,previous);
        assert.deepEqual(materializeComponentFrame(current.frame,current.values),messages);
        if(previous){
            const applied=applyComponentDelta(previous,createComponentDelta(previous,current));
            assert.deepEqual(applied.messages,messages);
            assert.deepEqual(applied.frame,current.frame);
        }
        previous=current;
    }
});

test('bounded unsupported matching and inventories never produce partial claimed spans',()=>{
    const huge='x'.repeat(1024*1024+1);
    assert.equal(bindUniqueInstructionComponents([system(huge)],slots()),null);
    assert.equal(bindUniqueInstructionComponents([system('x'.repeat(5000))],[{id:'repeat',kind:'dynamic',text:'x'.repeat(32)}]),null);
    assert.throws(()=>compileComponentFrame([system(huge)],{scope}));
    assert.throws(()=>memoryBookComponents(book([mem(undefined,memory)]),'book'));
});


test('local patch owns its target snapshot and reports actual reconstructed canonical bytes',()=>{
    const a=[system('prefix '+staticText),system(state),user('a')];
    const b=[system('prefix '+staticText),system(nextState),user('b')];
    const first=compile(a,slots());
    const second=compile(b,slots(nextState),first);
    const delta=createComponentDelta(first,second);
    const report=describeComponentDelta(first,second);
    assert.equal(report.canonicalBytes,Buffer.byteLength(JSON.stringify(b)));
    second.frame.manifest.entries[0].hash='0'.repeat(64);
    second.values[0].content='corrupted';
    assert.deepEqual(applyComponentDelta(first,delta).messages,b);
});
