import test from 'node:test';
import assert from 'node:assert/strict';
import { auditContextBudget } from '../lib/gemini/context-budget.js';
import { auditBudgetCapture } from '../lib/gemini/context-budget-captures.js';
import { describeInputBudget, projectMemoryGrowth, readMemoryBookExport, auditSourceMatches } from '../lib/gemini/context-budget-monitor.js';

const s=content=>({role:'system',content});
const a=content=>({role:'assistant',content});
const u=content=>({role:'user',content});
const source=(source,text)=>({source,text});

test('80%, 90%, 95% warning thresholds use actual byte counts and preserve the exact guard boundary',()=>{
    for(const [n,status] of [[0,'normal'],[143999,'normal'],[144000,'warning'],[161999,'warning'],[162000,'high'],[170999,'high'],[171000,'critical'],[180000,'critical'],[180001,'blocked']])
        assert.equal(describeInputBudget(n).severity,status,String(n));
    assert.equal(describeInputBudget(100,'snapshot_json_limit').severity,'blocked');
    assert.equal(describeInputBudget(142933).utilizationPct,79.4);
});

test('growth forecast reproduces warning transitions from the measured baseline under explicit hypothetical growth',()=>{
    const forecast=projectMemoryGrowth(142933,{bytesPerSummary:4000,messagesPerSummary:10});
    assert.equal(forecast.hypothetical,true);
    assert.deepEqual(forecast.warning,{additionalSummaries:1,additionalMessages:10});
    assert.deepEqual(forecast.high,{additionalSummaries:5,additionalMessages:50});
    assert.deepEqual(forecast.critical,{additionalSummaries:8,additionalMessages:80});
    assert.deepEqual(forecast.exceedsStdinLimit,{additionalSummaries:10,additionalMessages:100});
});

test('growth edge cases: zero growth, exact boundary, already blocked, malformed options',()=>{
    const noGrowth=projectMemoryGrowth(180000,{bytesPerSummary:0});
    assert.equal(noGrowth.critical.additionalMessages,0);
    assert.equal(noGrowth.exceedsStdinLimit.additionalMessages,null);
    assert.equal(projectMemoryGrowth(180000,{bytesPerSummary:1}).exceedsStdinLimit.additionalMessages,10);
    assert.equal(projectMemoryGrowth(180001,{bytesPerSummary:0}).exceedsStdinLimit.additionalMessages,0);
    assert.equal(projectMemoryGrowth(142933,{bytesPerSummary:37067}).exceedsStdinLimit.additionalSummaries,2);
    assert.equal(projectMemoryGrowth(142933,{bytesPerSummary:37068}).exceedsStdinLimit.additionalSummaries,1);
    for(const bad of [-1,0.1,NaN,Infinity,'100'])assert.throws(()=>projectMemoryGrowth(1,{bytesPerSummary:bad}));
    assert.throws(()=>projectMemoryGrowth(1,{bytesPerSummary:1,messagesPerSummary:0}));
});

test('inventory measures actual UTF-8 bytes, separates disabled entries, rejects unrecognized formats',()=>{
    const doc={entries:{one:{content:'世界'.repeat(10),disable:false},two:{content:'hidden',disable:true},three:{content:''}}};
    const before=JSON.stringify(doc);
    const result=readMemoryBookExport(doc);
    assert.deepEqual(result.inventory,{entries:3,enabledEntries:2,disabledEntries:1,emptyEntries:1,enabledTextBytes:60,disabledTextBytes:6});
    assert.equal(result.components.length,1);
    assert.equal(result.components[0].source,'memorybook');
    assert.equal(JSON.stringify(doc),before);
    for(const bad of [{},{entries:[{content:1}]},{entries:[{content:'x',disable:'false'}]}])assert.throws(()=>readMemoryBookExport(bad));
});

test('exact matches attribute explicit components inside a merged instruction and leave unmatched text unclassified',()=>{
    const memory='private memory 世界'.repeat(3),preset='private narrator instructions'.repeat(3);
    const messages=[s(preset+'\n'+memory),u('current task')];
    const out=auditSourceMatches(messages,[source('memorybook',memory),source('narrator',preset),source('world_state','old world state not in this capture'.repeat(2))]);
    assert.equal(out.bySource.memorybook.matchedTextBytes,Buffer.byteLength(memory));
    assert.equal(out.bySource.narrator.matchedTextBytes,Buffer.byteLength(preset));
    assert.equal(out.bySource.world_state.unmatched,1);
    assert.equal(out.unattributedTextBytes,Buffer.byteLength('\ncurrent task'));
    const printed=JSON.stringify(out);
    for(const secret of [memory,preset,'private memory','private narrator','old world state'])assert.ok(!printed.includes(secret));
});

test('duplicate, repeated, overlapping, short and missing source matches are not counted as proven attribution',()=>{
    const same='unique phrase from several source exports'.repeat(2);
    const parent='prefix '+same+' suffix';
    const other='a second repeated source phrase with enough bytes';
    const messages=[s(parent),a(other),u(other)];
    const out=auditSourceMatches(messages,[source('memorybook',same),source('lorebook',same),source('narrator',parent),source('world_state',other),source('npc_state','short'),source('other','not present in the supplied messages'.repeat(2))]);
    for(const kind of ['memorybook','lorebook','narrator','world_state'])assert.equal(out.bySource[kind].ambiguous,1);
    assert.equal(out.bySource.npc_state.tooShort,1);
    assert.equal(out.bySource.other.unmatched,1);
    assert.equal(out.matchedTextBytes,0);
});

test('overlap groups are order independent; adjacent components are not overlaps',()=>{
    const x='A'.repeat(40),y='B'.repeat(40),z='C'.repeat(40);
    const components=[source('narrator',x+y),source('world_state',y+z),source('npc_state',z)];
    const left=auditSourceMatches([s(x+y+z)],components);
    const right=auditSourceMatches([s(x+y+z)],[...components].reverse());
    assert.deepEqual(left,right);
    assert.equal(left.matchedTextBytes,0);
    assert.equal(auditSourceMatches([s(x+y)],[source('narrator',x),source('memorybook',y)]).matchedTextBytes,80);
});

test('synthetic accumulated summaries exceed the guard and hypothetical consolidation fits without changing recent history',()=>{
    // Reproduce the shape of the reported failure, not the actual campaign.
    const recent=Array.from({length:6},(_,i)=>[u('turn '+i),a('r'.repeat(11500))]).flat();
    const fixed='n'.repeat(44933),post=s('p'.repeat(21076));
    const summaries=Array.from({length:10},(_,i)=>'summary '+i+' '+ 'm'.repeat(6000));
    const long=[s(fixed+'\n'+summaries.join('\n')),...recent,post,u('current')];
    const short=[s(fixed+'\n'+'c'.repeat(10000)),...recent,post,u('current')];
    const before=auditContextBudget(long),after=auditContextBudget(short);
    assert.equal(before.sharedProjection.budgetStatus.severity,'blocked');
    assert.equal(after.sharedProjection.preflight,'accepted');
    assert.equal(before.byPosition.assistant.textBytes,after.byPosition.assistant.textBytes);
    assert.equal(before.byPosition.last_user.textBytes,after.byPosition.last_user.textBytes);
    assert.deepEqual(long.slice(1),short.slice(1));
});

test('capture analysis optionally adds forecasts and source matches, with no default source data or network use',()=>{
    const memory='the captured memory entry as exported from a local book';
    const capture={model:'gemini-4-hydrogen-low',messages:[s(memory),u('current')]};
    const baseline=auditBudgetCapture(capture).reports[0];
    assert.equal(baseline.sourceMatches,undefined);
    assert.equal(baseline.growthScenario,undefined);
    const out=auditBudgetCapture(capture,{components:[source('memorybook',memory)],growth:{bytesPerSummary:4000}}).reports[0];
    assert.equal(out.sourceMatches.bySource.memorybook.matched,1);
    assert.equal(out.growthScenario.currentBytes,out.sharedProjection.unpartitionedBytes);
    assert.ok(!JSON.stringify(out).includes(memory));
    assert.equal(out.sharedProjection.stdinLimitBytes,180000);
});

test('repeated source occurrences also make overlapping unique candidates ambiguous',()=>{
    const repeated='r'.repeat(40);
    const parent='unique prefix '+repeated+' unique suffix';
    const out=auditSourceMatches([s(parent),u(repeated)],[source('memorybook',repeated),source('narrator',parent)]);
    assert.equal(out.bySource.memorybook.ambiguous,1);
    assert.equal(out.bySource.narrator.ambiguous,1);
    assert.equal(out.matchedTextBytes,0);
});
