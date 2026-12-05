#!/usr/bin/env node
// Synthetic deterministic benchmark, never calls a provider. Uses the real
// folding and session manager. Each policy receives identical current inputs.
import { performance } from 'node:perf_hooks';
import { mkdtempSync, rmSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GeminiSessionManager } from '../lib/gemini/session-manager.js';
import { foldConversationForAgy } from '../lib/gemini/fold.js';
import { sharedRequestMessages, validateSharedRequest } from '../lib/gemini/shared-context.js';
import { listIncrementalCandidates } from '../lib/gemini/incremental-context.js';
const bytes=(s)=>Buffer.byteLength(s,'utf8');
const detail=(label,n)=>Array.from({length:n},(_,i)=>`${label} ${i}: The old record lists a road, a settlement, a witness and a small historical observation.\n`).join('');
function workload({history, lore, blockLines, auxLines}){
    const calls=[];
    const atlas=detail('Static noncritical atlas facts',lore);
    for(let turn=0;turn<30;turn++){
        const action=`Current unique action ${turn}.`;
        const m=[{role:'system',content:'Follow the current task. Preserve output format. Never decide the player action.'},{role:'system',content:atlas}];
        for(let i=0;i<history;i++){
            m.push({role:'user',content:detail('Past action '+i,blockLines)},
                {role:'assistant',content:detail('Past reply '+i,blockLines)+(i===history-1?' Last known marker '+turn:'')});
        }
        m.push({role:'user',content:detail('Current authoritative state '+turn,8)+'\n'+action});
        calls.push({workload:'narrative',messages:m,action});
        for(let j=0;j<3;j++)calls.push({workload:'extension',messages:[{role:'user',content:detail(`Extract auxiliary ${j} for ${turn}`,auxLines)}]});
    }
    return calls;
}
async function bench(calls,policy){
    const dir=mkdtempSync(join(tmpdir(),'subs-incr-bench-'));const mgr=new GeminiSessionManager({directory:dir});
    let total=0,narrative=0,rebuilds=0,refreshes=0,refs=0,fallbacks=0,peak=0,latency=0,maxWire=0;
    const first=calls[0];
    const approvals=policy==='incremental-approved'?listIncrementalCandidates(first.messages).filter(p=>p.messageIndex===1&&p.approvalEligible).map(p=>p.hash):[];
    try{
        for(let i=0;i<calls.length;i++){
            const c=calls[i],start=performance.now();
            if(policy==='stateless'){
                const f=foldConversationForAgy(c.messages);const n=bytes(f.prompt)+f.agentSections.reduce((a,s)=>a+bytes(s.content),0);total+=n;if(c.workload==='narrative')narrative+=n;maxWire=Math.max(maxWire,n);
            }else{
                await mgr.withSession({identity:{sessionId:'bench/chat',workload:c.workload,sessionMode:'shared'},mode:'shared',fingerprint:'bench',messages:c.messages,
                    incrementalOptions:policy==='snapshot'?null:{approvedHashes:approvals,protectedCurrentText:c.action},maxTurns:32},async lease=>{
                    const n=validateSharedRequest(lease.deltaMessages);total+=n;if(c.workload==='narrative')narrative+=n;maxWire=Math.max(maxWire,n);
                    if(lease.action==='new')rebuilds++;
                    if(lease.incremental){refreshes+=lease.incremental.refreshedBlocks;if(lease.incremental.encoding==='references')refs++;else if(c.workload==='narrative')fallbacks++;}
                    lease.commit({conversationId:lease.conversationId??`bench-${i}`,agentHash:lease.agentHash??'c'.repeat(64),responseText:c.workload==='narrative'?detail('Delivered output '+i,6):'{}'});
                });
                for(const f of readdirSync(dir))peak=Math.max(peak,statSync(join(dir,f)).size);
            }
            latency+=performance.now()-start;
        }
        return {policy,calls:calls.length,wireBytes:total,narrativeWireBytes:narrative,rebuilds,refreshedBlocks:refreshes,referenceRequests:refs,narrativeFallbacks:fallbacks,peakCheckpointBytes:peak,maxWireBytes:maxWire,localMs:Number(latency.toFixed(2))};
    }finally{rmSync(dir,{recursive:true,force:true});}
}
const result={node:process.version,measurement:'Local wire bytes and transaction latency; no provider calls. Generated content only.',scenarios:[]};
for(const [name,params] of [['ordinary',{history:4,lore:12,blockLines:6,auxLines:8}],['large_mutated',{history:8,lore:100,blockLines:18,auxLines:15}],['large_stable',{history:10,lore:150,blockLines:25,auxLines:18}]]){
    const calls=workload(params);const rows=[];
    for(const policy of ['stateless','snapshot','incremental','incremental-approved'])rows.push(await bench(calls,policy));
    const base=rows.find(r=>r.policy==='snapshot');
    for(const r of rows){r.wireReductionVsSnapshotPct=Number((100*(1-r.wireBytes/base.wireBytes)).toFixed(2));r.narrativeReductionVsSnapshotPct=Number((100*(1-r.narrativeWireBytes/base.narrativeWireBytes)).toFixed(2));}
    result.scenarios.push({name,parameters:params,rows});
}
console.log(JSON.stringify(result,null,2));
