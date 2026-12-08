// Explicit experimental runtime variant of Partitioned Snapshot.
// All source matching and reconstruction are local. This does NOT claim
// exact provider-side history replacement or inference equivalence.
import { lstatSync, readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { planStableCoreProjection, stableCoreLedgerCandidates } from './stable-core.js';

const bad = (message, httpStatus=400, code='gemini_stable_core_unavailable') =>
    Object.assign(new Error(message), {httpStatus,code});

// Read only operator-owned private files. The path and selected IDs are never
// taken from an HTTP request. Partial or malformed opt-in must fail closed.
export function loadStableCoreComponents(env=process.env) {
    const path=env.ST_SUBSCRIPTIONS_STABLE_CORE_LEDGER;
    const ids=env.ST_SUBSCRIPTIONS_STABLE_CORE_IDS;
    if(path===undefined && ids===undefined)return null;
    try {
        if(typeof path!=='string'||!isAbsolute(path)||typeof ids!=='string'||!ids.trim())throw new Error();
        const st=lstatSync(path);
        if(!st.isFile()||st.size>2*1024*1024||st.size<1||
            (st.mode&0o077)!==0||(typeof process.getuid==='function'&&st.uid!==process.getuid()))throw new Error();
        const capture=JSON.parse(readFileSync(path,'utf8'));
        return stableCoreLedgerCandidates(capture,ids.split(',').map(v=>v.trim()));
    }catch{
        throw bad('Stable Core requires a valid private operator-owned dry-run source ledger and explicit source IDs.');
    }
}

// Reuse the exact local reconstruction and all byte projections. Expose only
// the immutable core identity and the complete mutable remainder to the
// session manager. Never fall back to a different policy on matching failure.
export function prepareStableCoreSnapshot(messages,{components,contextBudgetBytes}={}) {
    let plan;
    try{plan=planStableCoreProjection(messages,{components,contextBudgetBytes});}
    catch{throw bad('Stable Core cannot validate the current text-only context against the configured sources.');}
    if(plan.status!=='projected'||!plan.coreHash||!plan.selectedStaticBytes)
        throw bad('Stable Core could not prove a nonempty contiguous configured prefix. Update the local ledger or disable the experimental variant.');
    return {...plan.projection,prefixHash:plan.coreHash,remainingMessages:plan.mutable,
        agentSections:plan.agentSections,leadingCount:plan.baseline.leadingCount,
        coreTextBytes:plan.coreTextBytes,selectedStaticBytes:plan.selectedStaticBytes};
}

export function validateStableCoreSnapshot(messages,options){
    const plan=prepareStableCoreSnapshot(messages,options);
    if(plan.preflight!=='accepted')throw bad('Stable Core exceeds an existing input or cumulative bootstrap guard ('+plan.preflight+'). Nothing was pruned.',413,'gemini_stable_core_input_limit');
    return plan;
}
