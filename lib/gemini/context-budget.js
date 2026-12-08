// Read-only context measurement. No prompt mutation, provider calls, storage,
// tokenization claims, or automatic deduplication.
import { contentToText, foldConversation } from '../common/messages.js';
import { AGY_MAX_STDIN_BYTES } from './agy.js';
import { sharedRequestMessages, sharedRequestBytes, sharedSessionLimits, validateSharedRequest } from './shared-context.js';
import { buildCanonicalManifest } from './context-manifest.js';
import { describeInputBudget } from './context-budget-monitor.js';
import { preparePartitionedSnapshot, PARTITIONED_POLICY } from './partitioned-snapshot.js';
import { prepareStableCoreSnapshot } from './stable-core-snapshot.js';

const bytes = value => Buffer.byteLength(value, 'utf8');
const ROLES = new Set(['system','developer','user','assistant','tool','function']);
const POSITIONS = ['leading_system','in_history_instruction','after_last_assistant_instruction',
    'assistant','last_user','other_user','other'];
const KINDS = ['static','dynamic','history','task','unclassified'];
const counters = keys => Object.fromEntries(keys.map(key => [key,{messages:0,textBytes:0,jsonBytes:0}]));
function add(counter, row) {
    counter.messages++;
    counter.textBytes += row.textBytes;
    counter.jsonBytes += row.jsonBytes;
}
const roleOf = m => ROLES.has(m.role) ? m.role : 'other';

/**
 * Descriptors, if present, are trusted caller-provided labels aligned with
 * messages. Positional groups are deliberately not Story Suite source IDs.
 * The Shared projection measures a complete snapshot, not a native delta
 * or active provider context. Token counts require provider telemetry.
 */
export function auditContextBudget(messages, { descriptors = null, partitionedSnapshot = false, stableCoreComponents = null } = {}) {
    const manifest = buildCanonicalManifest(messages,{descriptors});
    let leadingEnd = 0, lastAssistant = -1, lastUser = -1;
    while (leadingEnd < messages.length && messages[leadingEnd].role === 'system') leadingEnd++;
    for (let i=0;i<messages.length;i++) {
        if(messages[i].role === 'assistant') lastAssistant=i;
        if(messages[i].role === 'user') lastUser=i;
    }
    const byPosition = counters(POSITIONS), byKind = counters(KINDS);
    const seen = new Set();
    let repeatedMessages = 0, repeatedJsonBytes = 0, imageMessages = 0;
    const rows = manifest.entries.map((entry,index)=>{
        const message=messages[index],role=roleOf(message);
        const position = index < leadingEnd ? 'leading_system'
            : role === 'system' || role === 'developer'
                ? lastAssistant >= 0 && index > lastAssistant ? 'after_last_assistant_instruction' : 'in_history_instruction'
                : role === 'assistant' ? 'assistant'
                : role === 'user' ? index === lastUser ? 'last_user' : 'other_user'
                : 'other';
        const row = {index,role,position,kind:entry.kind,textBytes:bytes(contentToText(message.content)),jsonBytes:entry.bytes};
        add(byPosition[position],row);
        add(byKind[entry.kind],row);
        if(seen.has(entry.hash)) { repeatedMessages++; repeatedJsonBytes+=entry.bytes; }
        else seen.add(entry.hash);
        if(Array.isArray(message.content)&&message.content.some(p=>p?.type==='image_url')) imageMessages++;
        return row;
    });
    // Reuse the same wrapper and full-text formatting as the production fold.
    // Measuring the unpartitioned string, not the already size-limited stdin,
    // exposes how far the request exceeds the guard without dropping content.
    const shared = sharedRequestMessages(messages);
    const unpartitionedBytes = bytes(foldConversation(shared));
    const snapshotJsonBytes = sharedRequestBytes(shared);
    const {contextBudgetBytes} = sharedSessionLimits();
    let preflight = 'accepted';
    if(snapshotJsonBytes > contextBudgetBytes) preflight = 'snapshot_json_limit';
    else {
        try { validateSharedRequest(shared); }
        catch(error) {
            if(error?.code==='gemini_shared_input_limit') preflight='stdin_limit';
            else if(error?.httpStatus===413) preflight='native_context_limit';
            else throw error;
        }
    }
    const messageJsonBytes = rows.reduce((n,row)=>n+row.jsonBytes,0);
    const partition = partitionedSnapshot ? (stableCoreComponents === null
        ? preparePartitionedSnapshot(messages) : prepareStableCoreSnapshot(messages,{components:stableCoreComponents})) : null;
    return {
        messageCount:rows.length,
        canonicalJsonBytes:messageJsonBytes+rows.length+1, // brackets + commas
        contentTextBytes:rows.reduce((n,row)=>n+row.textBytes,0),
        byPosition,byKind,
        largestMessages:rows.sort((a,b)=>b.jsonBytes-a.jsonBytes||a.index-b.index).slice(0,8),
        exactDuplicates:{repeatedMessages,repeatedJsonBytes},
        imageMessages,
        sharedProjection:{
            snapshotJsonBytes,unpartitionedBytes,
            stdinLimitBytes:AGY_MAX_STDIN_BYTES,
            headroomBytes:AGY_MAX_STDIN_BYTES-unpartitionedBytes,
            overLimitBytes:Math.max(0,unpartitionedBytes-AGY_MAX_STDIN_BYTES),
            snapshotJsonLimitBytes:contextBudgetBytes,
            preflight,
            budgetStatus:describeInputBudget(unpartitionedBytes,preflight),
        },
        ...(partition ? {partitionedProjection:{
            contextPolicy:PARTITIONED_POLICY,
            ...(stableCoreComponents !== null ? {partitionVariant:'stable-core'} : {}),
            unpartitionedBytes:partition.stdinBytes, // common gauge schema; actual folded stdin
            stdinLimitBytes:partition.stdinLimitBytes,
            headroomBytes:partition.stdinLimitBytes-partition.stdinBytes,
            overLimitBytes:Math.max(0,partition.stdinBytes-partition.stdinLimitBytes),
            agentBytes:partition.agentBytes,combinedBytes:partition.combinedBytes,
            combinedLimitBytes:partition.combinedLimitBytes,
            bootstrapBytes:partition.bootstrapBytes,resumeBytes:partition.resumeBytes,
            preflight:partition.preflight,budgetStatus:describeInputBudget(partition.stdinBytes,partition.preflight),
        }} : {}),
        tokenCount:null,
    };
}
