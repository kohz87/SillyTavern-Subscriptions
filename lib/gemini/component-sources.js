// Versioned read-only adapter for the prompt slots actually used by Story
// Suite at 824d555f. Match exact unique text in the final assembled request;
// ambiguous, transformed and unrecognizable slices remain opaque.
// This is correspondence evidence, NOT authenticated source provenance or
// proof that a provider can replace a native context component.
import { contextHash, validateMessages } from './context-sync.js';

export const STORY_SUITE_SLOT_CONTRACT=Object.freeze({
    story_suite_static:'static',
    story_suite_tail_1:'dynamic',
    story_suite_tail_4_people:'dynamic',
    story_suite_tail_5_people_capture:'dynamic',
    story_suite_static_people:'static',
});
const MAX_CANDIDATES=2048,MAX_BYTES=1024*1024,MAX_HITS=4096;
const size=s=>Buffer.byteLength(s,'utf8');

export function storySuiteComponents(extensionPrompts){
    const out=[];
    for(const [key,kind] of Object.entries(STORY_SUITE_SLOT_CONTRACT)){
        const value=extensionPrompts?.[key]?.value;
        if(typeof value==='string'&&value.trim())out.push({id:'story-suite/slot/'+key,kind,text:value});
    }
    return out;
}

// Explicitly supplied book identity (opaque ID for the current bound book),
// never guess a book from the prompt. Use stored entry UID, not array order,
// title, or text hash. Consolidation yields removes/adds based on membership.
export function memoryBookComponents(book,bookIdentity){
    if(typeof bookIdentity!=='string'||!bookIdentity.trim()||bookIdentity.length>512
        ||!book?.entries||typeof book.entries!=='object')throw new Error('Invalid MemoryBooks binding.');
    const entries=Object.values(book.entries);
    if(entries.length>MAX_CANDIDATES)throw new Error('Too many MemoryBooks entries.');
    const prefix='memorybook/'+contextHash(bookIdentity)+'/';
    const seen=new Set(),out=[];
    for(const e of entries){
        if(!e||typeof e.content!=='string'||(e.disable!==undefined&&typeof e.disable!=='boolean'))
            throw new Error('Invalid MemoryBooks entry.');
        if(e.stmemorybooks!==true||e.disable===true||!e.content.trim())continue;
        const uid=e.uid;
        if(!((typeof uid==='string'&&/^[a-zA-Z0-9._-]{1,64}$/.test(uid))
            ||(Number.isSafeInteger(uid)&&uid>=0)))throw new Error('Missing or invalid memory UID.');
        const id=prefix+String(uid);
        if(seen.has(id))throw new Error('Duplicate memory UID.');
        seen.add(id);
        out.push({id,kind:'dynamic',text:e.content});
    }
    return out;
}

/**
 * Match the combined candidates, including duplicates and overlapping
 * occurrences, against plain messages. A match anywhere in history
 * contests a match in an instruction. Every interval in an overlapping
 * cluster is excluded. Unsupported input returns null, not partial matches.
 */
export function bindUniqueInstructionComponents(messages,components){
    validateMessages(messages);
    if(!Array.isArray(components)||components.length>MAX_CANDIDATES
        ||messages.some(m=>typeof m.content!=='string'))return null;
    let inputBytes=0,candidateBytes=0;
    for(const m of messages){inputBytes+=size(m.content);if(inputBytes>MAX_BYTES)return null;}
    const ids=new Set(),intervals=[],counts=new Array(components.length).fill(0);
    for(const [source,c] of components.entries()){
        if(!c||typeof c.id!=='string'||!/^[a-zA-Z0-9._:/-]{1,160}$/.test(c.id)
            ||ids.has(c.id)||!['static','dynamic','history','task','unclassified'].includes(c.kind)
            ||typeof c.text!=='string')throw new Error('Invalid source component.');
        ids.add(c.id);
        const n=size(c.text);candidateBytes+=n;
        if(candidateBytes>MAX_BYTES)return null;
        if(!c.text.trim()||n<32||Buffer.from(c.text,'utf8').toString('utf8')!==c.text)continue;
        for(let messageIndex=0;messageIndex<messages.length;messageIndex++){
            const text=messages[messageIndex].content;
            for(let from=0;;){
                const start=text.indexOf(c.text,from);
                if(start<0)break;
                intervals.push({messageIndex,start,end:start+c.text.length,source,ambiguous:false});
                if(intervals.length>MAX_HITS)return null;
                counts[source]++;
                from=start+1;
            }
        }
    }
    intervals.sort((a,b)=>a.messageIndex-b.messageIndex||a.start-b.start||a.end-b.end);
    for(let first=0;first<intervals.length;){
        let end=intervals[first].end,next=first+1;
        while(next<intervals.length&&intervals[next].messageIndex===intervals[first].messageIndex
            &&intervals[next].start<end){end=Math.max(end,intervals[next].end);next++;}
        if(next-first>1)for(let i=first;i<next;i++)intervals[i].ambiguous=true;
        first=next;
    }
    return intervals.filter(i=>{
        const m=messages[i.messageIndex];
        return !i.ambiguous&&counts[i.source]===1&&['system','developer'].includes(m.role)
            &&Object.keys(m).every(k=>k==='role'||k==='content');
    }).map(i=>({...components[i.source],messageIndex:i.messageIndex,start:i.start,end:i.end}));
}
