// v3.6 component synchronization contract. LOCAL ONLY.
// Exact instruction slices can retain semantic identity even when ST merges
// prompts. Opaque messages, gaps, metadata, ordering and whitespace survive.
// Do not send frames or patches to an append-only native conversation.
import { contextHash, stableJson, validateMessages, MAX_CONTEXT_MESSAGES } from './context-sync.js';
import { buildCanonicalManifest, validateManifest, createCanonicalPatch,
    applyCanonicalPatch, describeManifestChanges } from './context-manifest.js';

const HASH=/^[a-f0-9]{64}$/;
const ID=/^[a-zA-Z0-9._:/-]{1,160}$/;
const KINDS=new Set(['static','dynamic','history','task','unclassified']);
const MAX_SPANS=2048;
const MAX_LOCAL_BYTES=1024*1024;
const fail=message=>{throw new Error(message);};
const plain=m=>m&&typeof m.content==='string'
    &&Object.keys(m).every(k=>k==='role'||k==='content');
const count=n=>Number.isSafeInteger(n)&&n>0;
const bytes=v=>Buffer.byteLength(stableJson(v),'utf8');
const copy=v=>JSON.parse(stableJson(v));
const scopeOK=s=>typeof s==='string'&&s.length>0&&s.length<=512;
const frameBody=f=>({version:f.version,scope:f.scope,sequence:f.sequence,
    manifest:f.manifest,layout:f.layout,canonicalDigest:f.canonicalDigest});

export function validateComponentFrame(frame){
    if(!frame||frame.version!==1||!scopeOK(frame.scope)||!count(frame.sequence)
        ||!HASH.test(frame.canonicalDigest??'')||!HASH.test(frame.digest??'')
        ||!Array.isArray(frame.layout)||!frame.layout.length||frame.layout.length>MAX_CONTEXT_MESSAGES
        ||frame.layout.some(n=>!count(n)))fail('Invalid component frame.');
    const manifest=validateManifest(frame.manifest);
    if(frame.layout.reduce((n,k)=>n+k,0)!==manifest.entries.length
        ||contextHash(frameBody(frame))!==frame.digest)fail('Invalid component frame layout or digest.');
    return frame;
}

// Source spans are trusted LOCAL declarations, not inferred roles. Offsets
// are UTF-16 string offsets, with exact slice verification and no splitting
// of surrogate pairs. Other fields on a message make it indivisible.
function boundary(text,i){
    return !(i>0&&i<text.length&&/[\uD800-\uDBFF]/.test(text[i-1])&&/[\uDC00-\uDFFF]/.test(text[i]));
}
function groupSpans(messages,spans){
    if(!Array.isArray(spans)||spans.length>MAX_SPANS)fail('Too many component spans.');
    const seen=new Set(),grouped=new Map();
    for(const s of spans){
        if(!s||typeof s.id!=='string'||!ID.test(s.id)||!KINDS.has(s.kind)||seen.has(s.id)
            ||!Number.isSafeInteger(s.messageIndex)||s.messageIndex<0
            ||!Number.isSafeInteger(s.start)||!Number.isSafeInteger(s.end)
            ||s.start<0||s.end<=s.start||typeof s.text!=='string')fail('Invalid component span.');
        const m=messages[s.messageIndex];
        if(!plain(m)||!['system','developer'].includes(m.role)
            ||s.end>m.content.length||!boundary(m.content,s.start)||!boundary(m.content,s.end)
            ||m.content.slice(s.start,s.end)!==s.text)fail('Component span does not match canonical text.');
        seen.add(s.id);
        if(!grouped.has(s.messageIndex))grouped.set(s.messageIndex,[]);
        grouped.get(s.messageIndex).push(s);
    }
    for(const group of grouped.values()){
        group.sort((a,b)=>a.start-b.start||a.end-b.end);
        for(let i=1;i<group.length;i++)if(group[i].start<group[i-1].end)fail('Overlapping component spans.');
    }
    return grouped;
}

/** Reconstruct complete canonical messages, checking all hashes and boundaries. */
export function materializeComponentFrame(frame,values){
    validateComponentFrame(frame);
    validateMessages(values);
    if(values.length!==frame.manifest.entries.length||bytes(values)>MAX_LOCAL_BYTES
        ||values.some((m,i)=>contextHash(m)!==frame.manifest.entries[i].hash
            ||bytes(m)!==frame.manifest.entries[i].bytes))fail('Component values do not match frame.');
    let offset=0;
    const messages=frame.layout.map(n=>{
        const group=values.slice(offset,offset+n);offset+=n;
        if(n===1)return copy(group[0]);
        if(!group.every(m=>plain(m)&&m.role===group[0].role)
            ||!['system','developer'].includes(group[0].role))fail('Invalid split instruction.');
        return {role:group[0].role,content:group.map(m=>m.content).join('')};
    });
    if(contextHash(messages)!==frame.canonicalDigest)fail('Canonical reconstruction failed.');
    return messages;
}

/**
 * Compile the original ordered request into a verified frame and its local
 * values. Gaps stay anonymous, never invent semantic identities for them.
 * Scope is caller-supplied (chat/epoch/model/assembly policy). Sequence
 * prevents a patch from replaying after a later identical-looking frame.
 * A removed ID reinserted later begins a new lifetime (manifest v1).
 */
export function compileComponentFrame(messages,{scope,spans=[],previous=null}={}){
    validateMessages(messages);
    if(!scopeOK(scope)||bytes(messages)>MAX_LOCAL_BYTES)fail('Unsupported local component input.');
    if(previous!==null&&validateComponentFrame(previous).scope!==scope)fail('Component scope mismatch.');
    const grouped=groupSpans(messages,spans);
    const values=[],descriptors=[],layout=[];
    function push(value,descriptor=null){
        values.push(value);descriptors.push(descriptor);
        if(values.length>MAX_CONTEXT_MESSAGES)fail('Too many component values.');
    }
    for(const [index,message] of messages.entries()){
        const group=grouped.get(index);
        if(!group){push(copy(message));layout.push(1);continue;}
        let cursor=0;
        const start=values.length;
        for(const span of group){
            if(span.start>cursor)push({role:message.role,content:message.content.slice(cursor,span.start)});
            push({role:message.role,content:span.text},{id:span.id,kind:span.kind});
            cursor=span.end;
        }
        if(cursor<message.content.length)push({role:message.role,content:message.content.slice(cursor)});
        layout.push(values.length-start);
    }
    const manifest=buildCanonicalManifest(values,{descriptors,previous:previous?.manifest??null});
    const sequence=previous?previous.sequence+1:1;
    if(!count(sequence))fail('Component sequence overflow.');
    const body={version:1,scope,sequence,manifest,layout,canonicalDigest:contextHash(messages)};
    const frame={...body,digest:contextHash(body)};
    materializeComponentFrame(frame,values);
    return {frame,values};
}

function nextFrame(previous,current){
    validateComponentFrame(previous);validateComponentFrame(current);
    if(previous.scope!==current.scope||current.sequence!==previous.sequence+1)fail('Component scope or sequence mismatch.');
}
function verifyRevisions(previous,target,values){
    const descriptors=target.manifest.entries.map(e=>e.id.startsWith('explicit:')
        ?{id:e.id.slice(9),kind:e.kind}:null);
    const computed=buildCanonicalManifest(values,{descriptors,previous:previous.manifest});
    if(computed.digest!==target.manifest.digest)fail('Component revision mismatch.');
}

/** Local delta. Sensitive changed content only, plus target layout/manifest. */
export function createComponentDelta(previous,current){
    materializeComponentFrame(previous.frame,previous.values);
    materializeComponentFrame(current.frame,current.values);
    nextFrame(previous.frame,current.frame);
    verifyRevisions(previous.frame,current.frame,current.values);
    return {version:1,baseDigest:previous.frame.digest,target:copy(current.frame),
        patch:copy(createCanonicalPatch(previous.frame.manifest,current.frame.manifest,current.values))};
}

export function applyComponentDelta(previous,delta){
    materializeComponentFrame(previous.frame,previous.values);
    if(!delta||delta.version!==1||delta.baseDigest!==previous.frame.digest)fail('Component delta base mismatch.');
    const target=validateComponentFrame(delta.target);
    nextFrame(previous.frame,target);
    if(delta.patch?.target?.digest!==target.manifest.digest)fail('Delta target mismatch.');
    const values=applyCanonicalPatch(previous.frame.manifest,previous.values,delta.patch);
    verifyRevisions(previous.frame,target,values);
    const messages=materializeComponentFrame(target,values);
    return {frame:copy(target),values,messages};
}

// Aggregate local compiler result, not provider token or wire savings.
export function describeComponentDelta(previous,current){
    materializeComponentFrame(previous.frame,previous.values);
    const messages=materializeComponentFrame(current.frame,current.values);
    nextFrame(previous.frame,current.frame);
    verifyRevisions(previous.frame,current.frame,current.values);
    const changes=describeManifestChanges(previous.frame.manifest,current.frame.manifest);
    return {...changes,canonicalBytes:bytes(messages),
        changedValueBytes:changes.currentBytes-changes.retainedBytes};
}
