// Experimental Shared Pool narrative transport. The ONLY context moved to a
// custom agent is the original contiguous leading system-message run.
// The agent is immutable for its native conversation. This is a different
// transport representation, not exact remote message import or replacement.
import { AGY_MAX_STDIN_BYTES, AGY_MAX_TOTAL_BYTES, buildChatAgentMd } from './agy.js';
import { foldConversation } from '../common/messages.js';
import { contextHash, validateMessages } from './context-sync.js';
import { sharedRequestMessages, sharedRequestBytes, sharedSessionLimits } from './shared-context.js';

export const PARTITIONED_POLICY='partitioned-snapshot';
const SAMPLE_NAME=`st-subscriptions-session-${'0'.repeat(16)}-${'0'.repeat(12)}`;
export const PARTITIONED_SCOPE_INSTRUCTIONS =
    'The System_Instructions section contains the leading system instructions for this conversation. ' +
    'Each current request supplies the complete remaining conversation history, later instructions, and task. ' +
    'Use that current history and current instructions, rather than obsolete copies in earlier native turns. ' +
    'Complete only the current task and return only its requested output.';
const bytes=s=>Buffer.byteLength(s,'utf8');
const bad=(message,status=400,code='gemini_partitioned_input_unsupported')=>Object.assign(new Error(message),{httpStatus:status,code});
const roles=new Set(['system','developer','user','assistant']);

export function partitionedAgentHash(plan,name){
    return contextHash(buildChatAgentMd({name,sections:plan.agentSections}));
}

/** No pruning, no provider call, no source inference; preserve all suffix messages. */
export function preparePartitionedSnapshot(messages,{contextBudgetBytes}={}){
    validateMessages(messages);
    const limits=sharedSessionLimits({contextBudgetBytes});
    // Restrict the experimental mode to the plain textual narrative contract.
    // The current generic folder cannot represent arbitrary metadata or images.
    if(messages.some(m=>!roles.has(m.role)||typeof m.content!=='string'
        ||Object.keys(m).some(k=>k!=='role'&&k!=='content')
        ||Buffer.from(m.content,'utf8').toString('utf8')!==m.content)
        ||!messages.some(m=>m.role==='user'&&m.content.trim())
        ||!['user','system','developer'].includes(messages.at(-1).role)
        ||!messages.at(-1).content.trim()){
        throw bad('Partitioned Snapshot requires plain text narrative messages without assistant prefill or extra metadata.');
    }
    let leadingCount=0;
    while(leadingCount<messages.length&&messages[leadingCount].role==='system')leadingCount++;
    const leading=messages.slice(0,leadingCount);
    const leadingText=leading.map(m=>m.content).filter(t=>t.trim()).join('\n\n');
    if(!leadingText)throw bad('Partitioned Snapshot requires a nonempty original leading system block.');
    const remainingMessages=messages.slice(leadingCount);
    const agentSections=[
        {heading:'Snapshot_Scope',content:PARTITIONED_SCOPE_INSTRUCTIONS},
        {heading:'System_Instructions',content:leadingText},
    ];
    // foldConversation renders an unbounded current prompt, without the
    // truncation or history-to-agent spill branches of the generic folder.
    // After removing the entire original leading system run, no later
    // system message is hoisted; their existing relative positions survive.
    return {prefixHash:contextHash(leading),leadingCount,remainingMessages,agentSections,
        ...measurePartitionedPayload(messages,remainingMessages,agentSections,{contextBudgetBytes:limits.contextBudgetBytes})};
}

/** Pure byte projection shared with the offline stable-core planner. This
 * does not validate or authorize a new partition or native session. */
export function measurePartitionedPayload(messages,remainingMessages,agentSections,{contextBudgetBytes}={}){
    const limits=sharedSessionLimits({contextBudgetBytes});
    const prompt=foldConversation(remainingMessages);
    const stdinBytes=bytes(prompt);
    const agentBytes=bytes(buildChatAgentMd({name:SAMPLE_NAME,sections:agentSections}));
    const combinedBytes=agentBytes+stdinBytes;
    const canonicalSnapshotBytes=sharedRequestBytes(sharedRequestMessages(messages));
    const resumeBytes=Math.max(stdinBytes,sharedRequestBytes(remainingMessages));
    const bootstrapBytes=agentBytes+resumeBytes;
    let preflight='accepted';
    if(canonicalSnapshotBytes>limits.contextBudgetBytes)preflight='snapshot_json_limit';
    else if(stdinBytes>AGY_MAX_STDIN_BYTES)preflight='stdin_limit';
    else if(combinedBytes>AGY_MAX_TOTAL_BYTES)preflight='native_context_limit';
    else if(bootstrapBytes>limits.contextBudgetBytes)preflight='session_input_budget';
    return {prompt,stdinBytes,agentBytes,combinedBytes,canonicalSnapshotBytes,resumeBytes,bootstrapBytes,preflight,
        stdinLimitBytes:AGY_MAX_STDIN_BYTES,combinedLimitBytes:AGY_MAX_TOTAL_BYTES,
        snapshotJsonLimitBytes:limits.contextBudgetBytes};
}

export function validatePartitionedSnapshot(messages,options){
    const plan=preparePartitionedSnapshot(messages,options);
    if(plan.preflight!=='accepted'){
        throw bad('Partitioned Snapshot exceeds an existing input or combined context guard ('+plan.preflight+'). Reduce the current context; nothing was pruned.',413,'gemini_partitioned_input_limit');
    }
    return plan;
}
