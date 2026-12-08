import test from 'node:test';
import assert from 'node:assert/strict';
import { planStableCoreProjection, auditStableCoreProjection, stableCorePresetCandidates } from '../lib/gemini/stable-core.js';
import { preparePartitionedSnapshot } from '../lib/gemini/partitioned-snapshot.js';
import { auditBudgetCapture } from '../lib/gemini/context-budget-captures.js';
import { contextHash } from '../lib/gemini/context-sync.js';

const s=content=>({role:'system',content});
const u=content=>({role:'user',content});
const a=content=>({role:'assistant',content});
const rules='Approved narrator instructions with exact whitespace. Keep the current task.';
const more='Another nominated rule block for maintaining narrative continuity.';
const memory='A changing memory about the caravan and the missing lantern.';
const opaque='Unknown instruction source with possible mutable content.';
const candidate=(id,kind,text)=>({id,kind,text});
const components=[candidate('preset/main','static',rules),candidate('preset/extra','static',more),candidate('memory/1','dynamic',memory)];
const sample=[s(rules+'\r\n'+memory+'\n'+more),u('Action'),a('Narration'),s('Updated state'),u('Next')];

test('split squashed leading message only at exact ordered prefix; reconstruct every current byte',()=>{
    const before=structuredClone(sample);
    const plan=planStableCoreProjection(sample,{components});
    assert.equal(plan.status,'projected');
    assert.deepEqual(plan.core,[s(rules+'\r\n')]);
    assert.deepEqual(plan.mutable,[s(memory+'\n'+more),...sample.slice(1)]);
    assert.deepEqual(plan.split,{messageIndex:0,offset:rules.length+2});
    assert.equal(plan.selectedStaticBytes,Buffer.byteLength(rules));
    assert.equal(plan.counts.matchedStaticTextBytes,Buffer.byteLength(rules+more));
    assert.equal(plan.counts.matchedDynamicTextBytes,Buffer.byteLength(memory));
    assert.equal(plan.counts.leadingTextBytes,Buffer.byteLength(sample[0].content));
    assert.equal(plan.coreTextBytes+Buffer.byteLength(plan.mutable[0].content),plan.counts.leadingTextBytes);
    assert.ok(plan.projection.prompt.includes(memory));
    assert.ok(plan.projection.prompt.includes(more));
    assert.ok(!plan.projection.prompt.includes(rules));
    assert.ok(plan.agentSections[1].content.includes(rules));
    assert.equal(plan.baseline.stdinBytes,preparePartitionedSnapshot(sample).stdinBytes);
    assert.deepEqual(sample,before);
    assert.equal(contextHash([s(plan.core[0].content+plan.mutable[0].content),...plan.mutable.slice(1)]),contextHash(sample));
});

test('unknown prefixes, overlaps, repeats, later matches and missing line separators cannot authorize promotion',()=>{
    const cases=[
        [s(opaque+'\n'+rules),u('Next')],
        [s(rules+' '+memory),u('Next')],
        [s(rules+'\n'+rules),u('Next')],
        [s(memory),u('Next'),s(rules),u('Again')],
        [s(rules),u(rules)],
        [s(rules+'\n'+memory),u('Next')],
    ];
    for(const [i,m] of cases.entries()){
        const extra=i===5?[candidate('other/overlap','unclassified',rules+'\n'+memory)]:[];
        const p=planStableCoreProjection(m,{components:[...components,...extra]});
        assert.equal(p.reason,'no_verified_static_prefix','case '+i);
    }
    const p=planStableCoreProjection([s(rules),s(opaque),s(more),u('Next')],{components});
    assert.deepEqual(p.core,[s(rules)]);
    assert.deepEqual(p.mutable,[s(opaque),s(more),u('Next')]);
});

test('candidate identity follows exact static bytes, source IDs and original boundary, not mutable state',()=>{
    const first=planStableCoreProjection(sample,{components});
    for(let i=0;i<80;i++){
        const change=memory+' revision '+i+' Ω';
        const m=[s(rules+'\r\n'+change+'\n'+more),u('Next '+i)];
        const cs=[...components.slice(0,2),candidate('memory/1','dynamic',change)];
        const p=planStableCoreProjection(m,{components:cs});
        assert.equal(p.coreHash,first.coreHash);
        assert.ok(p.projection.prompt.includes(change));
        assert.notEqual(p.projection.prompt,first.projection.prompt);
    }
    const changed=rules+' Changed rule.';
    assert.notEqual(planStableCoreProjection([s(changed+'\r\n'+memory),u('Next')],{components:[candidate('preset/main','static',changed)]}).coreHash,first.coreHash);
    assert.notEqual(planStableCoreProjection(sample,{components:[candidate('preset/renamed','static',rules)]}).coreHash,first.coreHash);
    assert.notEqual(planStableCoreProjection([s(rules+'\r\n'),s(memory),u('Next')],{components}).coreHash,first.coreHash);
});

test('unknown metadata and malformed UTF-16 are never projected; actual guard accounts for larger mutable stdin',()=>{
    const huge='M'.repeat(175000);
    const m=[s(rules+'\n'+huge),u('x'.repeat(7000))];
    const p=planStableCoreProjection(m,{components});
    assert.equal(p.status,'projected');
    assert.equal(p.baseline.preflight,'accepted');
    assert.equal(p.projection.preflight,'stdin_limit');
    const report=auditStableCoreProjection(m,{components});
    assert.equal(report.reason,'guard_rejected');
    assert.ok(report.candidate.headroomBytes<0);
    assert.equal(auditStableCoreProjection([s(rules),{...u('Next'),name:'name'}],{components}).status,'unavailable');
    assert.equal(auditStableCoreProjection([s(rules+'\ud800'),u('Next')],{components}).status,'unavailable');
    assert.equal(auditStableCoreProjection(sample,{components:[...components,components[0]]}).status,'unavailable');
});

test('preset declarations are explicit, all other text contests matches, and raw preset labels never prove stability',()=>{
    const preset={prompts:[
        {identifier:'main',role:'system',content:rules},
        {identifier:'other',role:'system',content:more},
        {identifier:'empty',role:'system',content:''},
    ]};
    const c=stableCorePresetCandidates(preset,['main']);
    assert.deepEqual(c,[candidate('preset/main','static',rules),candidate('preset/other','unclassified',more)]);
    assert.throws(()=>stableCorePresetCandidates(preset,[]));
    assert.throws(()=>stableCorePresetCandidates(preset,['missing']));
    assert.throws(()=>stableCorePresetCandidates(preset,['empty']));
    assert.throws(()=>stableCorePresetCandidates({prompts:[{identifier:'main',role:'assistant',content:rules}]},['main']));
    const p=planStableCoreProjection([s(more+'\n'+rules),u('Next')],{components:c});
    assert.equal(p.reason,'no_verified_static_prefix');
});

test('capture audit is optional, reports only aggregate metadata and never treats a projection as transport approval',()=>{
    const capture={model:'gemini-4-carbon-medium',messages:sample};
    const ordinary=auditBudgetCapture(capture).reports[0];
    assert.equal(ordinary.stableCore,undefined);
    const measured=auditBudgetCapture(capture,{stableCore:components}).reports[0];
    assert.equal(measured.stableCore.status,'projected');
    assert.equal(measured.stableCore.candidate.preflight,'accepted');
    assert.equal(measured.stableCore.additionalStdinBytes,measured.stableCore.candidate.stdinBytes-measured.stableCore.baseline.stdinBytes);
    for(const secret of [rules,more,memory,'preset/main','memory/1',contextHash(sample)])
        assert.ok(!JSON.stringify(measured).includes(secret));
    assert.deepEqual({...measured,stableCore:undefined},{...ordinary,stableCore:undefined});
});


test('opaque gap separators allow a line-boundary split without freezing unknown text',()=>{
    for(const separator of ['\n','\r\n','\n\n  ','\r\n\t']){
        const text=rules+separator+opaque;
        const messages=[s(text),u('Next')];
        const unknown=planStableCoreProjection(messages,{components});
        const known=planStableCoreProjection(messages,{components:[...components,candidate('state/opaque','dynamic',opaque)]});
        const cut=rules.length+separator.indexOf('\n')+1;
        assert.equal(unknown.status,'projected');
        assert.equal(known.status,'projected');
        assert.deepEqual(unknown.core,[s(text.slice(0,cut))]);
        assert.deepEqual(unknown.mutable,[s(text.slice(cut)),u('Next')]);
        assert.deepEqual(unknown.core,known.core);
        assert.deepEqual(unknown.mutable,known.mutable);
        assert.equal(unknown.coreHash,known.coreHash);
        assert.equal(unknown.selectedStaticBytes,Buffer.byteLength(rules));
        assert.ok(!unknown.agentSections[1].content.includes(opaque));
        assert.equal(contextHash([s(unknown.core[0].content+unknown.mutable[0].content),u('Next')]),contextHash(messages));
    }
    for(const separator of ['',' ','\t','\r']){
        const p=planStableCoreProjection([s(rules+separator+opaque),u('Next')],{components});
        assert.equal(p.reason,'no_verified_static_prefix');
    }
    // A newline inside the next declared source cannot justify splitting it.
    const next='\n'+opaque;
    const boundary=planStableCoreProjection([s(rules+next),u('Next')],{
        components:[...components,candidate('state/next','dynamic',next)],
    });
    assert.equal(boundary.reason,'no_verified_static_prefix');
    // A newline within the approved source cannot justify cutting it either.
    const entire=rules+'\n  ';
    assert.equal(planStableCoreProjection([s(entire+opaque),u('Next')],{
        components:[candidate('preset/main','static',entire)],
    }).reason,'no_verified_static_prefix');
});
