// Manual browser-only source inspection for SillyTavern 1.18.0.
// Nothing runs on import. No permanent hooks, settings writes or provider
// generation requests. ST's own dry run can execute tokenizers/extension
// handlers; it is not a live narrative assembly. Raw text is only downloaded
// on explicit request, and never logged or sent by this module.
const MAX_MESSAGES=10000, MAX_BYTES=1024*1024;
const ID=/^[a-zA-Z0-9._:/-]{1,140}$/;
const ROLES=new Set(['system','developer','user','assistant']);
const GEMINI=/^(?:(?:google\/|models\/))?gemini[-.]/i;
const size=text=>new TextEncoder().encode(text).length;
const fail=()=>{throw new Error('Source inspection unavailable: unsupported or changed prompt assembly.');};

function plain(m){
    return m&&ROLES.has(m.role)&&typeof m.content==='string'
        &&Object.keys(m).every(k=>k==='role'||k==='content');
}

/** Copy the populated pre-squash MessageCollection, before later listeners
 * can alter it. Match ChatCompletion.getChat's nonempty-message admission.
 * Do not call getters which regenerate macros or source text. */
export function snapshotPromptSources(root){
    if(typeof root?.flatten!=='function')fail();
    const flat=root.flatten();
    if(!Array.isArray(flat)||flat.length>MAX_MESSAGES)fail();
    const rows=[];
    let bytes=0;
    for(const leaf of flat){
        if(!leaf||typeof leaf!=='object')fail();
        if(!leaf.content&&!leaf.tool_calls)continue;
        if(!ROLES.has(leaf.role)||typeof leaf.content!=='string'||leaf.name
            ||leaf.tool_calls||leaf.signature||leaf.reasoning||leaf.function_call)fail();
        bytes+=size(leaf.content);
        if(bytes>MAX_BYTES)fail();
        rows.push({identifier:typeof leaf.identifier==='string'&&ID.test(leaf.identifier)?leaf.identifier:null,
            role:leaf.role,content:leaf.content});
    }
    if(!rows.length)fail();
    return rows;
}

/** Exact one-to-one verification against the final dry-run event array.
 * Any later insertion, rewrite, role/metadata change or squashing rejects
 * the ledger. Source IDs are local ST evidence, not authenticated claims. */
export function buildDryRunSourceCapture(rows,messages,model){
    if(!Array.isArray(rows)||!Array.isArray(messages)||!rows.length
        ||rows.length!==messages.length||rows.length>MAX_MESSAGES
        ||typeof model!=='string'||!GEMINI.test(model))fail();
    const wire=[],entries=[];
    let bytes=0;
    for(const [index,row] of rows.entries()){
        const m=messages[index];
        if(!row||!plain(m)||m.role!==row.role||m.content!==row.content
            ||!(row.identifier===null||typeof row.identifier==='string'&&ID.test(row.identifier)))fail();
        const n=size(m.content);bytes+=n;
        if(bytes>MAX_BYTES)fail();
        wire.push({role:m.role,content:m.content});
        entries.push({index,identifier:row.identifier,role:m.role,textBytes:n});
    }
    return {request:{model,messages:wire},workload:'unknown',
        sourceLedger:{version:1,mode:'st-dry-run',entries}};
}

export function summarizeDryRunSourceCapture(capture){
    const entries=capture.sourceLedger.entries;
    let leadingCount=0;
    while(entries[leadingCount]?.role==='system')leadingCount++;
    const leading=entries.slice(0,leadingCount);
    const nonblankLeading=leading.filter(e=>capture.request.messages[e.index].content.trim());
    return {mode:'st-dry-run',messageCount:entries.length,leadingCount,
        leadingTextBytes:leading.reduce((n,e)=>n+e.textBytes,0),
        firstNonblankSource:nonblankLeading[0]?.identifier??null,
        leadingSources:leading.map(e=>({...e})),
        laterInstructions:entries.filter(e=>e.index>=leadingCount&&['system','developer'].includes(e.role)).map(e=>({...e})),
        caveat:'Dry-run assembly, not a live narrative request; foreground extension interceptors may be absent.'};
}

function downloadCapture(capture){
    const url=URL.createObjectURL(new Blob([JSON.stringify(capture)],{type:'application/json'}));
    const a=document.createElement('a');
    a.href=url;a.download='stable-core-dry-run.json';
    document.body.append(a);
    try{a.click();}finally{a.remove();setTimeout(()=>URL.revokeObjectURL(url),1000);}
}

let busy=false;
const chatKey=c=>JSON.stringify([c.getCurrentChatId?.(),c.characterId,c.groupId]);
/** Explicitly invoke ST's native Prompt Manager dry run. On ST 1.18.0
 * tryGenerate calls Generate('normal',{},true), which returns before
 * sendOpenAIRequest. Keep the event object until all awaited listeners
 * finish, then verify it against the snapshot. Reject concurrent events. */
export async function inspectPromptSources({download=false}={},{
    getContext=()=>globalThis.SillyTavern.getContext(),
    loadOpenAI=()=>import('/scripts/openai.js'),
    saveCapture=downloadCapture,
}={}){
    if(busy||typeof download!=='boolean')fail();
    busy=true;
    try{
        const c=getContext(),key=chatKey(c),chatId=c.getCurrentChatId?.();
        if(c.mainApi!=='openai'||c.chatCompletionSettings?.chat_completion_source!=='custom'
            ||chatId==null||chatId===''||c.characterId==null
            ||(c.groupId!=null&&c.groupId!==''))fail();
        const {promptManager:pm,getChatCompletionModel}=await loadOpenAI();
        const model=getChatCompletionModel?.(c.chatCompletionSettings);
        const event=c.eventTypes?.CHAT_COMPLETION_PROMPT_READY,events=c.eventSource;
        if(chatKey(getContext())!==key||!GEMINI.test(model??'')||typeof pm?.tryGenerate!=='function'
            ||!event||typeof events?.on!=='function'||typeof events.removeListener!=='function')fail();
        const before=pm.messages;
        let count=0,observation=null;
        const listener=data=>{
            count++;
            if(count!==1||data?.dryRun!==true||!pm.messages||pm.messages===before)return;
            try{observation={data,rows:snapshotPromptSources(pm.messages)};}catch{/* fail closed after dry run */}
        };
        events.on(event,listener);
        try{await pm.tryGenerate();}
        finally{events.removeListener(event,listener);}
        const current=getContext();
        if(count!==1||!observation||chatKey(current)!==key||current.mainApi!=='openai'
            ||current.chatCompletionSettings?.chat_completion_source!=='custom'
            ||getChatCompletionModel(current.chatCompletionSettings)!==model)fail();
        const capture=buildDryRunSourceCapture(observation.rows,observation.data.chat,model);
        const summary=summarizeDryRunSourceCapture(capture);
        if(download)saveCapture(capture);
        return summary;
    }finally{busy=false;}
}
