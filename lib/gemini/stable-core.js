// v3.6.2 phase 1: OFFLINE ONLY. Candidate static sources must be explicitly
// declared. A unique exact match is correspondence, not authenticated origin.
// Never route, persist, append or resume a provider session with this module.
import { contextHash, stableJson } from './context-sync.js';
import { bindUniqueInstructionComponents } from './component-sources.js';
import { compileComponentFrame } from './component-frame.js';
import { preparePartitionedSnapshot, measurePartitionedPayload } from './partitioned-snapshot.js';

const MAX_BYTES=1024*1024, MAX_COMPONENTS=2048;
const ID=/^[a-zA-Z0-9._:/-]{1,160}$/;
const size=text=>Buffer.byteLength(text,'utf8');
const clone=value=>JSON.parse(stableJson(value));
const fail=message=>{throw new Error(message);};
const KINDS=new Set(['static','dynamic','unclassified']);

export const STABLE_CORE_SCOPE_INSTRUCTIONS =
    'The System_Instructions section contains only the fixed leading instruction prefix. ' +
    'Each current request contains all remaining instructions in their current order, complete current history and task. ' +
    'Follow the current remainder rather than obsolete copies in earlier native turns. ' +
    'Complete only the current task and return only its requested output.';

export function validateStableCoreCandidates(components){
    if(!Array.isArray(components)||components.length>MAX_COMPONENTS)fail('Invalid stable-core candidates.');
    let bytes=0;
    const ids=new Set();
    for(const c of components){
        if(!c||typeof c.id!=='string'||!ID.test(c.id)||ids.has(c.id)||!KINDS.has(c.kind)
            ||typeof c.text!=='string'||Buffer.from(c.text,'utf8').toString('utf8')!==c.text)fail('Invalid stable-core candidate.');
        ids.add(c.id);bytes+=size(c.text);
        if(bytes>MAX_BYTES)fail('Stable-core candidates exceed local bound.');
    }
    return components;
}

/** Explicit preset IDs only. All other exported prompts contest matches as
 * unclassified. Raw preset text may be disabled, macro-expanded, overridden
 * or transformed, so even a selected ID is only a hypothesis for this audit.
 * Never infer a stable source from its name, role, or recent byte stability. */
export function stableCorePresetCandidates(preset,staticIds){
    if(!Array.isArray(preset?.prompts)||preset.prompts.length>MAX_COMPONENTS
        ||!Array.isArray(staticIds)||!staticIds.length||new Set(staticIds).size!==staticIds.length
        ||staticIds.some(id=>typeof id!=='string'||!ID.test(id)))fail('Invalid preset or selected IDs.');
    const selected=new Set(staticIds),found=new Set(),ids=new Set(),out=[];
    for(const prompt of preset.prompts){
        if(!prompt||typeof prompt.identifier!=='string'||!ID.test(prompt.identifier)
            ||prompt.identifier.length>150||ids.has(prompt.identifier))fail('Invalid preset prompt identity.');
        ids.add(prompt.identifier);
        const chosen=selected.has(prompt.identifier);
        if(typeof prompt.content!=='string'||!prompt.content.trim()){
            if(chosen)fail('Selected preset prompt has no text.');
            continue;
        }
        // Only a system prompt can be a nominated static candidate.
        if(chosen&&prompt.role!=='system')fail('Selected preset prompt must have system role.');
        if(chosen)found.add(prompt.identifier);
        out.push({id:'preset/'+prompt.identifier,kind:chosen?'static':'unclassified',text:prompt.content});
    }
    if(found.size!==selected.size)fail('Unknown selected preset prompt.');
    return validateStableCoreCandidates(out);
}

/** Actual populated dry-run sources, explicitly exported by the local
 * browser inspector. Still an offline candidate list, not proof of live
 * assembly. Validate the exact row layout; do not reconstruct raw macros.
 * Unselected instruction sources contest matches as unclassified. */
export function stableCoreLedgerCandidates(capture,staticIds){
    const ledger=capture?.sourceLedger,messages=capture?.request?.messages;
    if(ledger?.version!==1||ledger.mode!=='st-dry-run'||capture.workload!=='unknown'
        ||!Array.isArray(messages)||!messages.length||messages.length>10000
        ||!Array.isArray(ledger.entries)||ledger.entries.length!==messages.length
        ||!Array.isArray(staticIds)||!staticIds.length||new Set(staticIds).size!==staticIds.length
        ||staticIds.some(id=>typeof id!=='string'||id.length>140||!ID.test(id)))fail('Invalid source ledger or selected IDs.');
    const selected=new Set(staticIds),found=new Set(),out=[];
    let textBytes=0;
    for(const [index,row] of ledger.entries.entries()){
        const m=messages[index];
        if(!row||row.index!==index||!m||!['system','developer','user','assistant'].includes(m.role)
            ||row.role!==m.role||typeof m.content!=='string'||Object.keys(m).some(k=>k!=='role'&&k!=='content')
            ||Buffer.from(m.content,'utf8').toString('utf8')!==m.content||row.textBytes!==size(m.content)
            ||!(row.identifier===null||typeof row.identifier==='string'&&row.identifier.length<=140&&ID.test(row.identifier)))fail('Invalid source ledger row.');
        textBytes+=row.textBytes;
        if(textBytes>MAX_BYTES)fail('Source ledger exceeds local bound.');
        const chosen=selected.has(row.identifier);
        if(chosen){
            if(found.has(row.identifier)||m.role!=='system'||!m.content.trim())fail('Ambiguous or unsupported selected source.');
            found.add(row.identifier);
        }
        if(!['system','developer'].includes(m.role)||!m.content.trim())continue;
        out.push({id:chosen?'ledger/selected/'+row.identifier:'ledger/other/'+index,
            kind:chosen?'static':'unclassified',text:m.content});
    }
    if(found.size!==selected.size)fail('Selected source absent from dry-run assembly.');
    return validateStableCoreCandidates(out);
}

/** Local sensitive plan. The exact static prefix can contain complete leading
 * messages or end at a line break inside one squashed system message. All
 * non-whitespace unknown gaps stop promotion. Later static text stays in
 * the mutable remainder; never hoist it across an earlier dynamic component.
 * Source IDs and the original boundary participate in the candidate identity.
 * Exact reconstruction is LOCAL, not role-preserving native import. */
export function planStableCoreProjection(messages,{components=[],contextBudgetBytes}={}){
    validateStableCoreCandidates(components);
    // Reuse the current supported text-only contract and full baseline guards.
    const baseline=preparePartitionedSnapshot(messages,{contextBudgetBytes});
    const spans=bindUniqueInstructionComponents(messages,components);
    if(spans===null)return {status:'unavailable',reason:'component_matching_unsupported',baseline};
    const compiled=compileComponentFrame(messages,{scope:'offline-stable-core-v1',spans});
    const counts={leadingTextBytes:0,matchedStaticTextBytes:0,matchedDynamicTextBytes:0,
        matchedOtherTextBytes:0,unclassifiedTextBytes:0};
    for(const m of messages.slice(0,baseline.leadingCount))counts.leadingTextBytes+=size(m.content);
    for(const s of spans){
        if(s.messageIndex>=baseline.leadingCount)continue;
        const key=s.kind==='static'?'matchedStaticTextBytes':s.kind==='dynamic'?'matchedDynamicTextBytes':'matchedOtherTextBytes';
        counts[key]+=size(s.text);
    }
    counts.unclassifiedTextBytes=counts.leadingTextBytes-counts.matchedStaticTextBytes-counts.matchedDynamicTextBytes-counts.matchedOtherTextBytes;

    let offset=0,fullMessages=0,split=null,selectedStaticBytes=0;
    const core=[],sourceIds=[];
    for(let i=0;i<baseline.leadingCount;i++){
        const m=messages[i],n=compiled.frame.layout[i];
        let prefix='',staticBytes=0,lastStaticEnd=0;
        const localIds=[];
        for(let j=0;j<n;j++){
            const value=compiled.values[offset+j], entry=compiled.frame.manifest.entries[offset+j];
            if(entry.kind==='static'&&entry.id.startsWith('explicit:')){
                prefix+=value.content;staticBytes+=size(value.content);localIds.push(entry.id);
                lastStaticEnd=prefix.length;
            }else if(entry.id.startsWith('anonymous:')){
                // An anonymous gap may contain BOTH the separator and the
                // unknown instruction text. Consider only its leading
                // whitespace; never consume any of its nonblank content.
                const whitespace=value.content.match(/^\s*/u)[0];
                prefix+=whitespace;
                if(whitespace.length!==value.content.length)break;
            }else break;
        }
        offset+=n;
        if(prefix===m.content){
            core.push(clone(m));fullMessages++;
            selectedStaticBytes+=staticBytes;sourceIds.push(...localIds);
            continue;
        }
        // Do not split a sentence, a declared component, or unknown nonblank
        // content. Use the first LF boundary after the complete last static
        // component (or its own terminal LF), leaving subsequent indentation
        // and blank lines mutable. This is independent of whether the next
        // instruction was matched as a source or remains opaque.
        const cut=prefix[lastStaticEnd-1]==='\n'
            ?lastStaticEnd:prefix.indexOf('\n',lastStaticEnd)+1;
        if(staticBytes>0&&cut>=lastStaticEnd){
            prefix=prefix.slice(0,cut);
            core.push({role:'system',content:prefix});
            selectedStaticBytes+=staticBytes;sourceIds.push(...localIds);
            split={messageIndex:i,offset:prefix.length};
        }
        break;
    }
    if(!selectedStaticBytes)return {status:'unavailable',reason:'no_verified_static_prefix',baseline,counts};
    const mutable=split
        ?[{role:'system',content:messages[split.messageIndex].content.slice(split.offset)},...clone(messages.slice(split.messageIndex+1))]
        :clone(messages.slice(fullMessages));
    const reconstructed=split
        ?[...core.slice(0,-1),{role:'system',content:core.at(-1).content+mutable[0].content},...mutable.slice(1)]
        :[...core,...mutable];
    if(contextHash(reconstructed)!==compiled.frame.canonicalDigest)fail('Stable-core reconstruction failed.');
    const leadingText=core.map(m=>m.content).filter(t=>t.trim()).join('\n\n');
    const agentSections=[
        {heading:'Snapshot_Scope',content:STABLE_CORE_SCOPE_INSTRUCTIONS},
        {heading:'System_Instructions',content:leadingText},
    ];
    const projection=measurePartitionedPayload(messages,mutable,agentSections,{contextBudgetBytes});
    const coreTextBytes=core.reduce((n,m)=>n+size(m.content),0);
    return {status:'projected',reason:projection.preflight==='accepted'?'candidate_only':'guard_rejected',
        baseline,counts,core,mutable,split,agentSections,projection,
        coreHash:contextHash({policy:'stable-core-projection-v1',core,sourceIds,boundary:split?'split':'whole'}),
        coreTextBytes,selectedStaticBytes};
}

function measurement(p){
    return {stdinBytes:p.stdinBytes,agentBytes:p.agentBytes,combinedBytes:p.combinedBytes,
        bootstrapBytes:p.bootstrapBytes,resumeBytes:p.resumeBytes,stdinLimitBytes:p.stdinLimitBytes,
        combinedLimitBytes:p.combinedLimitBytes,headroomBytes:p.stdinLimitBytes-p.stdinBytes,preflight:p.preflight};
}

/** Aggregate-only report. No source names, text, IDs, hashes, offsets,
 * native-session authorization or token/cache estimate leaves the planner. */
export function auditStableCoreProjection(messages,options={}){
    let plan;
    try{plan=planStableCoreProjection(messages,options);}
    catch{return {status:'unavailable',reason:'unsupported_or_invalid_input',method:'explicit_unique_prefix_projection'};}
    const result={status:plan.status,reason:plan.reason,method:'explicit_unique_prefix_projection',
        baseline:measurement(plan.baseline),...(plan.counts?{leading:plan.counts}:{})};
    if(plan.status==='projected')Object.assign(result,{
        candidate:measurement(plan.projection),coreTextBytes:plan.coreTextBytes,
        selectedStaticTextBytes:plan.selectedStaticBytes,
        mutableLeadingTextBytes:plan.counts.leadingTextBytes-plan.coreTextBytes,
        additionalStdinBytes:plan.projection.stdinBytes-plan.baseline.stdinBytes,
        splitLeadingMessage:plan.split!==null,
    });
    return result;
}
