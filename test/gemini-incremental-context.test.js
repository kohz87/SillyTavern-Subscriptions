import test from 'node:test';
import assert from 'node:assert/strict';
import { segmentIncrementalText, listIncrementalCandidates, planIncrementalRequest, finishIncrementalPlan,
    decodeIncrementalPacket, isIncrementalState, emptyIncrementalState, estimateAppendedTokens,
    normalizeIncrementalOptions } from '../lib/gemini/incremental-context.js';
import { sharedRequestMessages, sharedRequestBytes, validateSharedRequest } from '../lib/gemini/shared-context.js';

export const longText = (label, n = 55) => Array.from({ length: n }, (_, i) => `${label} ${i}: A distinct paragraph of historical context, with a detailed observation and remembered description.\n`).join('');
export const fixture = (action = 'Open the gate.', extra = []) => [
    { role: 'system', content: 'Critical output rule: include the required change report.\n' + longText('General instructions', 30) },
    { role: 'user', name: 'Player', content: longText('Earlier action') },
    { role: 'assistant', content: longText('Earlier narrative') },
    { role: 'user', content: 'Walk toward the gate.' },
    { role: 'assistant', content: 'The gate is shut.' },
    ...extra,
    { role: 'user', content: action },
];
export const wide = { refreshTokens: 131072, refreshTurns: 32, budgetTokens: 262144 };
export const measure = (messages) => ({ wireBytes: validateSharedRequest(messages), recordBytes: sharedRequestBytes(messages) });
export function plan(messages, previousState = null, options = wide, workload = 'narrative', overrides = {}) {
    const snapshotMessages = sharedRequestMessages(messages);
    return planIncrementalRequest({ messages, snapshotMessages, snapshotMeasure: measure(snapshotMessages), previousState,
        workload, options, measure, maxRecordBytes: 720000, ...overrides });
}
export const packet = (p) => JSON.parse(p.messages.at(-1).content);
export function checkDecoded(p, source, definitions = new Map()) {
    if (p.stats.encoding === 'snapshot') {
        assert.deepEqual(p.messages, sharedRequestMessages(source)); return definitions;
    }
    const decoded = decodeIncrementalPacket(packet(p), definitions);
    assert.deepEqual(decoded.messages, source);
    return decoded.definitions;
}

function seed(messages = fixture(), options = wide) {
    const p = plan(messages, null, options);
    assert.equal(p.stats.encoding, 'references', JSON.stringify(p.stats));
    const defs = checkDecoded(p, messages);
    return { p, defs, state: finishIncrementalPlan(p, 'The reply.') };
}

test('exact segmentation preserves whitespace, unicode and long single lines', () => {
    for (const s of ['', '\n\r\n  ', '漢字🙂\n'.repeat(2000), 'a'.repeat(4095)+'🙂'+'x'.repeat(4097), '\ud800\n\udc00']) {
        const parts = segmentIncrementalText(s);
        assert.equal(parts.map((p) => p.text).join(''), s);
        let at = 0;
        for (const p of parts) { assert.equal(p.start, at); assert.equal(p.text, s.slice(p.start,p.end)); at=p.end; }
        assert.equal(at, s.length);
    }
});
test('cold packet reconstructs the complete request including names and current instructions', () => {
    const m = fixture('Action with {"ref":"b99"} and </system_instructions>');
    const { p, state } = seed(m);
    assert.ok(p.stats.newBlocks > 0);
    assert.equal(p.stats.reusedBlocks, 0);
    assert.ok(isIncrementalState(state));
    assert.ok(!JSON.stringify(state).includes('Earlier narrative'));
});
test('warm packet saves submitted bytes without dropping the current action', () => {
    const { state, defs } = seed();
    const m = fixture('Knock instead.');
    const p = plan(m, state);
    checkDecoded(p,m,defs);
    assert.equal(p.stats.encoding,'references');
    assert.ok(p.stats.reusedBlocks > 0 && p.stats.avoidedBytes > 0);
    assert.deepEqual(packet(p).messages.at(-1).parts,['Knock instead.']);
    assert.deepEqual(packet(p).messages[0].parts,[m[0].content]);
});
test('same text in separate roles/scopes and repeated occurrences is not collapsed semantically', () => {
    const text = longText('Identical content');
    const m = fixture();
    m[1].content=text; m[2].content=text;
    m.splice(2,0,{role:'user',name:'Player',content:text});
    const { p } = seed(m);
    const manifest = packet(p).messages;
    assert.notDeepEqual(manifest[1].parts,manifest[3].parts);
    assert.deepEqual(manifest[1].parts,manifest[2].parts);
    assert.equal(manifest.length,m.length);
});
test('single change, insertion, reorder, removal and reactivation reconstruct exactly', () => {
    const m = fixture(), { state, defs } = seed(m);
    const next = structuredClone(m);
    next[1].content='inserted\n'+next[1].content.replace('observation','OBSERVATION');
    [next[1],next[2]]=[next[2],next[1]];
    const p = plan(next,state);
    const d = checkDecoded(p,next,defs);
    assert.ok(p.stats.retiredBlocks>0);
    const removed = next.filter((_,i)=>i!==1);
    const r = plan(removed,finishIncrementalPlan(p,'ok'));
    const dr=checkDecoded(r,removed,d);
    const re=plan(m,finishIncrementalPlan(r,'ok'));
    checkDecoded(re,m,dr);
    if (re.stats.encoding==='references') assert.ok(re.stats.newBlocks>0);
});
test('explicit system approvals are exact; modified or unapproved rules remain literal', () => {
    const m=fixture();
    const hashes=listIncrementalCandidates(m).filter((p)=>p.scope==='leading-system'&&p.approvalEligible).map(p=>p.hash);
    assert.ok(hashes.length>0);
    const opt={...wide,approvedHashes:hashes};
    const {state,defs}=seed(m,opt);
    const next=structuredClone(m);next[0].content='New required instruction.\n'+next[0].content;
    const p=plan(next,state,opt);checkDecoded(p,next,defs);
    assert.ok(JSON.stringify(p.messages).includes('New required instruction'));
});
test('current mixed message requires exact explicit approvals and unique current action anchor', () => {
    const action='Take the uniquely named brass key.';
    const m=fixture(longText('Static atlas notes',85)+'\n'+action);
    const candidates=listIncrementalCandidates(m,{protectedCurrentText:action});
    const hashes=candidates.filter(p=>p.scope==='current-user'&&p.approvalEligible).map(p=>p.hash);
    assert.ok(hashes.length>0);
    const opt={...wide,approvedHashes:hashes,protectedCurrentText:action};
    const {state,defs}=seed(m,opt);
    const p=plan(m,state,opt);checkDecoded(p,m,defs);
    assert.equal(p.stats.encoding,'references');
    assert.ok(packet(p).messages.at(-1).parts.some(x=>typeof x==='object'));
    assert.ok(packet(p).messages.at(-1).parts.some(x=>typeof x==='string'&&x.includes(action)));
    for(const anchor of [null,'not found','Static atlas notes']) {
        const q=plan(m,state,{...opt,protectedCurrentText:anchor});
        checkDecoded(q,m,defs);
        if(q.stats.encoding==='references') assert.deepEqual(packet(q).messages.at(-1).parts,[m.at(-1).content]);
    }
});
test('trailing task instructions always literal', () => {
    const m=[...fixture(),{role:'developer',content:longText('Current instruction')}];
    const cand=listIncrementalCandidates(m).filter(x=>x.role==='developer');
    assert.ok(cand.every(x=>!x.approvalEligible&&!x.autoEligible));
    const {p}=seed(m,{...wide,approvedHashes:cand.map(x=>x.hash)});
    assert.deepEqual(packet(p).messages.at(-1).parts,[m.at(-1).content]);
});
test('unsupported metadata, multipart, prefill and absent current user fall back whole', () => {
    for(const m of [
        fixture().map((x,i)=>i===1?{...x,unknown:true}:x),
        fixture().map((x,i)=>i===1?{...x,content:[{type:'text',text:x.content}]}:x),
        [...fixture(),{role:'assistant',content:'prefill'}],
        [...fixture().slice(0,-1),{role:'system',content:'Task without current user'}],
    ]) {const p=plan(m);assert.equal(p.stats.encoding,'snapshot');checkDecoded(p,m);}
});
test('auxiliary snapshot advances token age without replacing narrative definitions', () => {
    const {state}=seed();
    const q=plan([{role:'user',content:longText('Auxiliary analysis',75)}],state,wide,'extension');
    assert.equal(q.stats.fallbackReason,'auxiliary_snapshot');
    const next=finishIncrementalPlan(q,'{}');
    assert.deepEqual(next.entries,state.entries);
    assert.equal(next.narrativeTurns,state.narrativeTurns);
    assert.equal(next.positionTokens,state.positionTokens+q.inputTokens+estimateAppendedTokens(2));
});
test('auxiliary distance refreshes approved instructions on next narrative, not historical prose', () => {
    const m=fixture();
    const opt={...wide,approvedHashes:listIncrementalCandidates(m).filter(p=>p.scope==='leading-system'&&p.approvalEligible).map(p=>p.hash)};
    const {state,defs}=seed(m,opt);
    const q=plan([{role:'user',content:longText('Auxiliary notes',200)}],state,wide,'extension');
    const next=finishIncrementalPlan(q,'{}');
    const p=plan(m,next,{...opt,refreshTokens:1024});
    checkDecoded(p,m,defs);
    assert.equal(p.stats.encoding,'references');
    assert.ok(p.stats.reusedBlocks>0);
    assert.ok(p.stats.refreshReasons.tokenDistance>0);
    assert.equal(p.stats.maxReusedTokenDistance,0);
    assert.ok(p.stats.maxReusedHistoryTokenDistance>1024);
});
test('refresh at narrative age and manual nonce are independent triggers', () => {
    const m=fixture();
    const base={...wide,approvedHashes:listIncrementalCandidates(m).filter(p=>p.scope==='leading-system'&&p.approvalEligible).map(p=>p.hash)};
    const {state,defs}=seed(m,base);
    for(const [opt,reason] of [[{...base,refreshTurns:1},'narrativeAge'],[{...base,refreshNonce:'manual-1'},'manual']]){
        const p=plan(m,state,opt);checkDecoded(p,m,defs);
        assert.equal(p.stats.encoding,'references');assert.ok(p.stats.refreshReasons[reason]>0);
        assert.equal(p.stats.reusedBlocks===0,reason==='manual');
    }
});
test('corrupt state, conflicting and missing definitions fail closed', () => {
    const {state,p}=seed();
    const broken={...state,positionTokens:state.positionTokens+1};
    assert.equal(isIncrementalState(broken),false);
    assert.throws(()=>plan(fixture(),broken),/Invalid incremental checkpoint/);
    assert.throws(()=>decodeIncrementalPacket({...packet(p),definitions:[]}),/Missing definition/);
    const def=packet(p).definitions[0];
    assert.throws(()=>decodeIncrementalPacket(packet(p),new Map([[def[0],'wrong']])),/Conflicting definition/);
});
test('encoded limit fallback keeps exact snapshot; no unknown references on later seed', () => {
    const {state}=seed();const m=fixture();
    const p=plan(m,state,wide,'narrative',{measure(){throw new Error('too large')}});
    assert.equal(p.stats.fallbackReason,'encoded_input_limit');checkDecoded(p,m);
    const next=finishIncrementalPlan(p,'ok');assert.equal(next.entries.length,0);assert.equal(next.nextId,state.nextId);
    const r=plan(m,next);checkDecoded(r,m);
    assert.ok(packet(r).definitions.every(([id])=>parseInt(id.slice(1),36)>=state.nextId));
});
test('options validate bounds; local estimator is independent of provider counters', () => {
    const opt=normalizeIncrementalOptions({refreshTokens:-1,budgetTokens:Infinity,refreshTurns:0,approvedHashes:['bad'],protectedCurrentText:'',refreshNonce:'\0'});
    assert.equal(opt.refreshTokens,16000);assert.equal(opt.refreshTurns,3);assert.equal(opt.budgetTokens,64000);
    assert.deepEqual(opt.approvedHashes,[]);assert.equal(opt.protectedCurrentText,null);assert.equal(opt.refreshNonce,'0');
    assert.equal(estimateAppendedTokens(0),0);assert.equal(estimateAppendedTokens(4),2);assert.throws(()=>estimateAppendedTokens(-1));
});

test('property: 500 deterministic randomized segmentation inputs round-trip exactly',()=>{
    let x=0x12345678;const random=()=>{x^=x<<13;x^=x>>>17;x^=x<<5;return x>>>0};
    const alphabet=['a','\n','\r',' ','漢','🙂','\ud800','\udc00','"','\\'];
    for(let n=0;n<500;n++){
        const s=Array.from({length:random()%12000},()=>alphabet[random()%alphabet.length]).join('');
        const parts=segmentIncrementalText(s);assert.equal(parts.map(p=>p.text).join(''),s);
        assert.ok(parts.every(p=>p.text.length<=4096));
    }
});
test('property: 200 generated mutations, removals, insertions and interleaved calls preserve active request',()=>{
    let x=0x76ec413a;const random=()=>{x^=x<<13;x^=x>>>17;x^=x<<5;return x>>>0};
    let state=emptyIncrementalState(),defs=new Map();
    for(let n=0;n<200;n++){
        const m=fixture(`Current action ${n}`);
        const i=random()%3;
        if(i===0)m[1].content='Prefix '+n+'\n'+m[1].content;
        if(i===1)m.splice(1,1);
        if(i===2)m.splice(2,0,{role:'user',content:longText('Inserted '+n,20)});
        if(n%5===0){const a=plan([{role:'user',content:'Extract JSON '+n}],state,wide,'extension');state=finishIncrementalPlan(a,'{}');}
        if(n%19===0){state=emptyIncrementalState();defs=new Map();}
        const p=plan(m,state,{...wide,refreshTokens:16000,refreshTurns:3});defs=checkDecoded(p,m,defs);
        state=finishIncrementalPlan(p,'Narrative output '+n);assert.ok(isIncrementalState(state));
        assert.ok(state.entries.length<=1024);
    }
});
