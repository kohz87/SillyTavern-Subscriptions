// Offline-only source attribution and byte-budget forecasts. No model calls,
// no pruning, no persistence, and no inference of provenance from message role.
import { AGY_MAX_STDIN_BYTES } from './agy.js';
import { contentToText } from '../common/messages.js';
import { validateMessages } from './context-sync.js';

const bytes = s => Buffer.byteLength(s,'utf8');
const SOURCES = ['narrator','memorybook','world_state','npc_state','story_suite','lorebook','other'];
const MAX_COMPONENTS = 2048;
const MIN_MATCH_BYTES = 32;
const nonnegative = n => Number.isSafeInteger(n) && n >= 0;
const positive = n => nonnegative(n) && n > 0;
const fail = message => { throw new Error(message); };

export function describeInputBudget(usedBytes,preflight='accepted') {
    if(!nonnegative(usedBytes)) fail('Invalid input byte count.');
    const limit=AGY_MAX_STDIN_BYTES;
    const thresholds={warning:limit*0.8,high:limit*0.9,critical:limit*0.95};
    const severity=preflight!=='accepted'||usedBytes>limit ? 'blocked'
        : usedBytes>=thresholds.critical ? 'critical'
        : usedBytes>=thresholds.high ? 'high'
        : usedBytes>=thresholds.warning ? 'warning' : 'normal';
    return {
        severity,utilizationPct:Math.floor(usedBytes/limit*10000)/100,
        thresholdsBytes:thresholds,
    };
}

/**
 * A constant-addition scenario, not a forecast of actual campaign behavior.
 * No prompt is constructed or submitted. Every future byte must represent
 * net growth AFTER all hiding, formatting, replacement and consolidation.
 * Zero growth means a future unreached threshold is not reachable.
 */
export function projectMemoryGrowth(currentBytes,{bytesPerSummary,messagesPerSummary=10}={}) {
    if(!nonnegative(currentBytes)||!nonnegative(bytesPerSummary)
        ||!positive(messagesPerSummary)||messagesPerSummary>10000) fail('Invalid growth scenario.');
    const limit=AGY_MAX_STDIN_BYTES;
    const until=target=>{
        const summaries=currentBytes>=target ? 0 : bytesPerSummary===0 ? null
            : Math.ceil((target-currentBytes)/bytesPerSummary);
        return {additionalSummaries:summaries,additionalMessages:summaries===null?null:summaries*messagesPerSummary};
    };
    return {
        hypothetical:true,currentBytes,bytesPerSummary,messagesPerSummary,
        warning:until(limit*0.8),high:until(limit*0.9),critical:until(limit*0.95),
        exceedsStdinLimit:until(limit+1),
    };
}

/** Only explicit caller-supplied labels are accepted; never guess ownership. */
export function validateSourceComponents(components) {
    if(!Array.isArray(components)||components.length>MAX_COMPONENTS
        ||components.some(c=>!c||!SOURCES.includes(c.source)||typeof c.text!=='string'))
        fail('Invalid provenance components.');
    return components;
}

/**
 * Read a common SillyTavern world-info JSON export explicitly identified
 * by the caller as MemoryBook. Inventory is not an activation prediction.
 * Unsupported shapes fail closed; disabled/empty entries are not candidates.
 * Returned components are LOCAL sensitive inputs and must not be printed.
 */
export function readMemoryBookExport(doc) {
    const entries=doc?.entries;
    if(!entries||typeof entries!=='object') fail('Expected a world-info export with entries.');
    const list=Array.isArray(entries)?entries:Object.values(entries);
    if(list.length>MAX_COMPONENTS) fail('Too many source entries.');
    const inventory={entries:list.length,enabledEntries:0,disabledEntries:0,emptyEntries:0,enabledTextBytes:0,disabledTextBytes:0};
    const components=[];
    for(const entry of list){
        if(!entry||typeof entry.content!=='string'
            ||(entry.disable!==undefined&&typeof entry.disable!=='boolean')) fail('Unsupported world-info entry.');
        const size=bytes(entry.content);
        if(entry.disable===true){
            inventory.disabledEntries++;inventory.disabledTextBytes+=size;
        }else{
            inventory.enabledEntries++;inventory.enabledTextBytes+=size;
            if(entry.content.trim()) components.push({source:'memorybook',text:entry.content});
        }
        if(!entry.content.trim())inventory.emptyEntries++;
    }
    return {inventory,components};
}

/**
 * Exact source-text matches against the captured text projection, not proof
 * of runtime origin. Count only a unique occurrence of a unique candidate
 * with no overlapping match. Reject short candidates as weak evidence.
 * No content, hashes, names, positions within text or source IDs are emitted.
 */
export function auditSourceMatches(messages,components) {
    validateMessages(messages);
    validateSourceComponents(components);
    const texts=messages.map(m=>contentToText(m.content));
    const frequencies=new Map();
    for(const c of components)frequencies.set(c.text,(frequencies.get(c.text)??0)+1);
    const bySource=Object.fromEntries(SOURCES.map(s=>[s,{
        candidates:0,candidateTextBytes:0,matched:0,matchedTextBytes:0,ambiguous:0,unmatched:0,tooShort:0,
    }]));
    const intervals=[];
    const repeatedNeedles=new Set();
    for(const c of components){
        const count=bySource[c.source],size=bytes(c.text);
        count.candidates++;count.candidateTextBytes+=size;
        if(size<MIN_MATCH_BYTES||!c.text.trim()){count.tooShort++;continue;}
        // A malformed UTF-16 fragment could match half a surrogate pair.
        // Do not claim attribution for bytes that cannot be encoded intact.
        if(Buffer.from(c.text,'utf8').toString('utf8')!==c.text){count.ambiguous++;continue;}
        let found=null,multiple=false;
        for(let index=0;index<texts.length;index++){
            const start=texts[index].indexOf(c.text);
            if(start<0)continue;
            if(found||texts[index].indexOf(c.text,start+1)>=0){multiple=true;break;}
            found={index,start,end:start+c.text.length,count,size,ambiguous:frequencies.get(c.text)>1};
        }
        if(multiple){count.ambiguous++;repeatedNeedles.add(c.text);continue;}
        if(!found){count.unmatched++;continue;}
        intervals.push(found);
    }
    // Mark every connected overlap group. Do not silently award contested
    // bytes to whichever candidate happened to be listed first.
    intervals.sort((a,b)=>a.index-b.index||a.start-b.start||a.end-b.end);
    let groupStart=0,groupEnd=0;
    for(let i=0;i<=intervals.length;i++){
        const row=intervals[i];
        const overlap=i>groupStart&&row&&row.index===intervals[groupStart].index&&row.start<groupEnd;
        if(overlap){groupEnd=Math.max(groupEnd,row.end);continue;}
        if(i-groupStart>1)for(let j=groupStart;j<i;j++)intervals[j].ambiguous=true;
        groupStart=i;groupEnd=row?.end??0;
    }
    let matchedTextBytes=0;
    for(const row of intervals){
        // A repeated candidate can also contest a unique candidate's range.
        // Search for an overlapping occurrence without allocating all matches.
        for(const needle of repeatedNeedles){
            if(row.ambiguous)break;
            const hit=texts[row.index].indexOf(needle,Math.max(0,row.start-needle.length+1));
            if(hit>=0&&hit<row.end)row.ambiguous=true;
        }
        if(row.ambiguous){row.count.ambiguous++;continue;}
        row.count.matched++;row.count.matchedTextBytes+=row.size;
        matchedTextBytes+=row.size;
    }
    return {
        method:'unique_exact_text_match',
        minimumMatchBytes:MIN_MATCH_BYTES,
        bySource,matchedTextBytes,
        unattributedTextBytes:texts.reduce((n,t)=>n+bytes(t),0)-matchedTextBytes,
    };
}
