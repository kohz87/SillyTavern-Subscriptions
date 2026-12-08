import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNarrativeCollector } from '../lib/gemini/narrative-capture.js';

const base = { shared:true, pooled:true, workload:'narrative', lane:'a'.repeat(64), model:'gemini-test', effort:'medium', messages:[{role:'system',content:'world'}, {role:'user',content:'start'}], responseText:'first' };
function root(t) { const p=mkdtempSync(join(tmpdir(),'capture-test-')); t.after(()=>rmSync(p,{recursive:true,force:true})); return p; }
const paths = p => readdirSync(p).flatMap(r=>readdirSync(join(p,r)).map(l=>join(p,r,l)));

test('disabled and non-narrative writes nothing',t=>{
    const p=root(t);
    assert.equal(createNarrativeCollector()(base),false);
    const c=createNarrativeCollector({directory:p});
    assert.equal(c({...base,workload:'extension'}),false);
    assert.equal(c({...base,pooled:false}),false);
    assert.deepEqual(readdirSync(p),[]);
});
test('exact capture is private, ordered, and excludes unrelated metadata',t=>{
    const p=root(t); const c=createNarrativeCollector({directory:p});
    assert.equal(c({...base,secret:'not copied'}),true);
    assert.equal(c({...base,responseText:'second',reset:true}),true);
    const [lane]=paths(p); const names=readdirSync(lane).sort();
    assert.deepEqual(names,['000001.json','000002.json']);
    assert.equal(lstatSync(lane).mode&0o777,0o700);
    const file=join(lane,names[0]);
    assert.equal(lstatSync(file).mode&0o777,0o600);
    const first=JSON.parse(readFileSync(file,'utf8'));
    assert.deepEqual(first.request.messages,base.messages);
    assert.equal(first.responseText,'first');
    assert.equal(first.clientAcceptanceVerified,false);
    assert.equal(first.secret,undefined);
    assert.equal(JSON.parse(readFileSync(join(lane,names[1]),'utf8')).reset,true);
});
test('separate lane identities, exact metadata preservation and malformed input boundaries',t=>{
    const p=root(t); const c=createNarrativeCollector({directory:p});
    assert(c(base)); assert(c({...base,lane:'b'.repeat(64)}));
    const metadata=[{role:'user',content:'x',name:'metadata',unknown:{revision:2}}];
    assert(c({...base,messages:metadata}));
    const lane=paths(p).find(p=>p.includes('lane-'+'a'.repeat(64)));
    assert.deepEqual(JSON.parse(readFileSync(join(lane,'000002.json'),'utf8')).request.messages,metadata);
    assert.equal(c({...base,messages:[null]}),false);
    assert(c(base)); assert.equal(paths(p).length,3);
});
test('nonprivate directory fails closed and subsequent attempts do not write',t=>{
    const p=root(t); chmodSync(p,0o755); let warnings=0;
    const c=createNarrativeCollector({directory:p,warn:()=>warnings++});
    assert.equal(c(base),false); chmodSync(p,0o700);
    assert.equal(c(base),false); assert.equal(warnings,1); assert.deepEqual(readdirSync(p),[]);
});
test('capture count and single-file size are bounded',t=>{
    const p=root(t); const c=createNarrativeCollector({directory:p});
    assert.equal(c({...base,responseText:'x'.repeat(2*1024*1024)}),false);
    for(let i=0;i<64;i++) assert(c(base));
    assert.equal(c(base),false); assert.equal(readdirSync(paths(p)[0]).length,64);
});
test('session manager captures only successful Shared Pool narrative commits',t=>{
    const p=root(t), state=root(t);
    const managerURL=new URL('../lib/gemini/session-manager.js',import.meta.url).href;
    const program=`
        import assert from 'node:assert/strict';
        import { GeminiSessionManager } from ${JSON.stringify(managerURL)};
        const manager=new GeminiSessionManager({directory:process.env.TEST_CAPTURE_STATE});
        const identity={sessionId:'capture-test',workload:'narrative',sessionEpoch:'0',sessionMode:'shared',sessionPool:true};
        const first=[{role:'system',content:'world'},{role:'user',content:'start'}];
        const opts={identity,mode:'shared',fingerprint:'capture-test',runtimeModel:'gemini-test',runtimeEffort:'medium',exactNarrative:true};
        async function turn(messages,response,extra={}){
            return manager.withSession({...opts,messages,...extra},async lease=>{
                lease.commit({conversationId:lease.conversationId??'native-'+lease.agentName,responseText:response,
                    agentHash:'a'.repeat(64),lastStepIndex:(lease.previousStepIndex??-1)+1});
            });
        }
        await turn(first,'first');
        await assert.rejects(manager.withSession({...opts,messages:first},async()=>{throw new Error('synthetic failure');}));
        await turn(first,'extension reply',{identity:{...identity,workload:'extension'},exactNarrative:false});
        await turn(first,'second');
    `;
    execFileSync(process.execPath,['--input-type=module','-e',program],{
        env:{...process.env,ST_SUBSCRIPTIONS_CAPTURE_DIR:p,TEST_CAPTURE_STATE:state},
        stdio:'pipe',timeout:30000,
    });
    const [lane]=paths(p);
    assert.equal(paths(p).length,1);
    assert.deepEqual(readdirSync(lane).sort(),['000001.json','000002.json']);
    const first=JSON.parse(readFileSync(join(lane,'000001.json'),'utf8'));
    const second=JSON.parse(readFileSync(join(lane,'000002.json'),'utf8'));
    assert.deepEqual(first.request.messages,base.messages);
    assert.equal(first.responseText,'first');
    assert.equal(second.responseText,'second');
    assert.equal(second.reset,true);
});
