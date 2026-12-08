#!/usr/bin/env node
// Offline replay: no network calls, provider calls, writes or prompt logging.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { captureContext, stableJson, validateMessages } from '../lib/gemini/context-sync.js';
import { planExactNarrative } from '../lib/gemini/exact-narrative.js';
import { compareCanonicalMessages } from '../lib/gemini/reconciliation-plan.js';
import { sharedRequestMessages, sharedRequestBytes, validateSharedRequest, sharedSessionLimits } from '../lib/gemini/shared-context.js';
const limits=sharedSessionLimits();
const narrative=w=>w==='narrative'||w==='chat';

export function replay(captures) {
    let previous=null, epoch=null;
    const epochs=[], reports=[], reasons=Object.create(null);
    let eligible=0, comparable=0, unknown=0, fullBytes=0, plannedBytes=0;
    function closeEpoch(){if(epoch)epochs.push(epoch.turns);epoch=null;}
    function report(row){reports.push(row);reasons[row.reason]=(reasons[row.reason]||0)+1;}
    for(const [index,capture] of captures.entries()){
        const request=capture.request??capture;
        const gemini=request.subscriptions?.gemini??request.gemini_subscription??{};
        const workload=capture.workload??gemini.workload??'unspecified';
        if(capture.sourceLedger?.mode==='st-dry-run'||!narrative(workload)){
            report({capture:index+1,action:'excluded',reason:capture.sourceLedger?.mode==='st-dry-run'?'dry_run_not_live':'non_narrative_or_unknown'});
            closeEpoch();previous=null;continue;
        }
        const messages=validateMessages(request.messages);
        if(typeof request.model!=='string'||!request.model.trim())throw new Error('Missing model');
        const runtime=stableJson([capture.lane??null,request.model,gemini.effort??request.reasoning_effort??null]);
        const bytes=sharedRequestBytes(messages);
        const comparison=previous?compareCanonicalMessages(previous.messages,messages):null;
        let action='bootstrap',reason='new_context',submit=bytes,isComparable=false;
        try{
            const shared=sharedRequestMessages(messages);
            if(sharedRequestBytes(shared)>limits.contextBudgetBytes)throw new Error('context_budget');
            validateSharedRequest(shared);
            validateSharedRequest(messages);
        }catch(error){
            report({capture:index+1,action:'blocked',reason:error?.code==='gemini_shared_input_limit'?'full_stdin_guard':'full_request_guard',canonicalBytes:bytes});
            closeEpoch();previous=null;continue;
        }
        if(previous){
            if(capture.reset===true||gemini.session_reset===true){
                action='rebuild';reason='requested_reset';isComparable=true;
            }else if(runtime!==previous.runtime||capture.runtimeMatches===false){
                action='rebuild';reason='runtime_changed';isComparable=true;
            }else if(capture.nativeReady===false||capture.checkpointObserved===true||previous.checkpointObserved){
                action='rebuild';reason='native_boundary_incompatible';isComparable=true;
            }else if(!previous.context||!epoch){
                action='rebuild';reason=previous.context?'epoch_unavailable':'previous_reply_missing';unknown++;
            }else{
                isComparable=true;
                const plan=planExactNarrative(messages,previous.context);
                action=plan.action;reason=plan.reason;
                if(action==='append'){
                    const delta=sharedRequestBytes(plan.messagesToSend);
                    if(epoch.turns>=limits.maxTurns){action='rebuild';reason='turn_limit';}
                    else if(epoch.budgetBytes+delta>limits.contextBudgetBytes){action='rebuild';reason='context_budget';}
                    else{
                        try{validateSharedRequest(plan.messagesToSend);submit=delta;}
                        catch{action='rebuild';reason='delta_guard';}
                    }
                }
            }
        }
        if(isComparable){comparable++;if(action==='append')eligible++;}
        if(action!=='append'){closeEpoch();epoch={turns:0,budgetBytes:0,submittedJsonBytes:0};}
        const replyProvided=typeof capture.responseText==='string'&&!!capture.responseText.trim();
        epoch.turns++;
        epoch.submittedJsonBytes+=submit;
        // The production guard includes delivered reply bytes in its
        // cumulative budget. They are not client-transmitted request bytes.
        epoch.budgetBytes+=submit+(replyProvided?Buffer.byteLength(capture.responseText,'utf8'):0);
        fullBytes+=bytes;plannedBytes+=submit;
        report({capture:index+1,action,reason,canonicalBytes:bytes,plannedJsonBytes:submit,
            exactPrefixMessages:comparison?.exactPrefix??null,epochTurns:epoch.turns,
            epochSubmittedJsonBytes:epoch.submittedJsonBytes,epochBudgetBytes:epoch.budgetBytes,
            deliveredReplyProvided:replyProvided});
        previous={runtime,messages,context:replyProvided?captureContext(messages,capture.responseText):null,
            checkpointObserved:capture.checkpointObserved===true};
    }
    closeEpoch();
    return {reports,summary:{mode:'offline_hypothetical_exact_append',nativeTransportAuthorized:false,
        captures:captures.length,comparableTransitions:comparable,appendEligibleTransitions:eligible,
        unknownTransitions:unknown,appendEligibilityPct:comparable?+(100*eligible/comparable).toFixed(2):null,
        projectedEpochLengths:epochs,reasons,fullCanonicalJsonBytes:fullBytes,
        plannedCanonicalJsonBytes:plannedBytes,
        projectedJsonByteReductionPct:fullBytes?+(100*(1-plannedBytes/fullBytes)).toFixed(2):null,
        caveat:'Same-chat ordered successful captures required. Native identity, expiry, provider state, actual submitted transport bytes and token usage are not established by this replay.'}};
}
const args=process.argv.slice(2);
if(args.length===1&&args[0]==='--self-test'){
    const m=(role,content)=>({role,content});
    const a=[m('system','world'),m('user','start')];
    const b=[...a,m('assistant','first'),m('user','next')];
    const c=[m('system','updated'),...b.slice(1),m('assistant','second'),m('user','again')];
    const wrap=(messages,responseText,extra={})=>({request:{model:'gemini-test',messages},workload:'narrative',responseText,...extra});
    const out=replay([wrap(a,'first'),wrap(b,'second'),wrap(c,'third')]);
    assert.deepEqual(out.reports.map(x=>x.action),['bootstrap','append','rebuild']);
    assert.deepEqual(out.summary.projectedEpochLengths,[2,1]);
    assert.equal(out.summary.appendEligibilityPct,50);
    assert.equal(out.summary.nativeTransportAuthorized,false);
    assert.equal(out.reports[1].epochBudgetBytes,out.reports[1].epochSubmittedJsonBytes+Buffer.byteLength('firstsecond'));
    const absent=replay([wrap(a,undefined),wrap(b,'second')]);
    assert.equal(absent.summary.unknownTransitions,1);
    assert.equal(absent.summary.appendEligibilityPct,null);
    const dry=replay([wrap(a,'first',{sourceLedger:{mode:'st-dry-run'}})]);
    assert.equal(dry.reports[0].action,'excluded');
    assert.equal(dry.summary.comparableTransitions,0);
    const mixed=replay([wrap(a,'first'),wrap(a,'aux',{workload:'extension'}),wrap(b,'second')]);
    assert.deepEqual(mixed.reports.map(x=>x.action),['bootstrap','excluded','bootstrap']);
    assert.equal(mixed.summary.comparableTransitions,0);
    console.log('Shadow replay self-tests passed (4 scenarios).');
}else if(args[0]==='--same-chat'&&args.length>=3){
    try{
        const captures=args.slice(1).map(p=>JSON.parse(readFileSync(p,'utf8')));
        console.log(JSON.stringify(replay(captures),null,2));
    }catch{console.error('Shadow replay failed: invalid capture or incompatible checkout. No captured text printed.');process.exitCode=1;}
}else{
    console.error('Usage: node scripts/shadow-replay.mjs --self-test\n       node scripts/shadow-replay.mjs --same-chat capture1.json capture2.json ...');
    process.exitCode=2;
}
