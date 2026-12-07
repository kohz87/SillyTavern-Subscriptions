import test from 'node:test';
import assert from 'node:assert/strict';
import { captureContext, stableJson } from '../lib/gemini/context-sync.js';
import { planCanonicalContext } from '../lib/gemini/reconciliation-plan.js';
import { buildCanonicalManifest, validateManifest, diffCanonicalManifests,
    createCanonicalPatch, applyCanonicalPatch, describeManifestChanges,
    planContextTransport } from '../lib/gemini/context-manifest.js';

const s = content => ({ role: 'system', content });
const u = content => ({ role: 'user', content });
const a = content => ({ role: 'assistant', content });
const d = (id, kind) => ({ id, kind });

test('real narrative workload label and legacy alias authorize verified append', () => {
    const prior = [s('preset'), u('first')];
    const context = captureContext(prior, 'reply');
    for (const previousWorkload of ['chat', 'narrative']) {
        const result = planCanonicalContext([...prior, a('reply'), u('second')], {
            workload: 'narrative', previousWorkload, previousContext: context,
        });
        assert.equal(result.action, 'append');
    }
});

test('typed state replacement, lore removal, post-history movement and history addition reconstruct exactly', () => {
    const old = [s('preset'), s('world rev1'), s('lore'), u('first'), s('post v1')];
    const next = [s('preset'), s('world rev2'), u('first'), a('reply'), u('second'), s('post v2')];
    const p = buildCanonicalManifest(old, { descriptors: [
        d('preset','static'), d('world','dynamic'), d('lore','dynamic'),
        d('u1','history'), d('post','task'),
    ] });
    const q = buildCanonicalManifest(next, { previous: p, descriptors: [
        d('preset','static'), d('world','dynamic'), d('u1','history'),
        d('a1','history'), d('u2','history'), d('post','task'),
    ] });
    const delta = diffCanonicalManifests(p, q);
    assert.deepEqual(delta.removed, ['explicit:lore']);
    assert.deepEqual(delta.replaced, ['explicit:world','explicit:post']);
    assert.deepEqual(delta.inserted, ['explicit:a1','explicit:u2']);
    assert.deepEqual(delta.retained, ['explicit:preset','explicit:u1']);
    assert.deepEqual(delta.moved, ['explicit:u1','explicit:post']);
    assert.deepEqual(q.entries.map(e => e.revision), [1,2,1,1,1,2]);
    assert.deepEqual(applyCanonicalPatch(p, old, createCanonicalPatch(p,q,next)), next);
});

test('anonymous messages preserve duplicates and never guess dynamic component identities', () => {
    const old = [s('same'), s('same'), u('first')];
    const next = [s('same'), s('changed'), u('first'), s('same')];
    const p = buildCanonicalManifest(old);
    const q = buildCanonicalManifest(next, { previous: p });
    assert.ok(q.entries.every(e => e.kind === 'unclassified'));
    assert.equal(new Set(q.entries.map(e => e.id)).size, next.length);
    const delta = diffCanonicalManifests(p,q);
    assert.equal(delta.replaced.length, 0);
    assert.equal(delta.inserted.length, 1);
    assert.equal(delta.retained.length, 3);
    assert.deepEqual(applyCanonicalPatch(p,old,createCanonicalPatch(p,q,next)),next);
});

test('missing, duplicated, malformed descriptors and corrupted manifests are rejected', () => {
    const messages = [s('x'), u('y')];
    assert.throws(() => buildCanonicalManifest(messages,{descriptors:[]}));
    assert.throws(() => buildCanonicalManifest(messages,{descriptors:[d('a','static'),d('a','task')]}));
    assert.throws(() => buildCanonicalManifest(messages,{descriptors:[d('bad id','static'),null]}));
    const m = buildCanonicalManifest(messages);
    const broken = JSON.parse(JSON.stringify(m));
    broken.entries[0].revision++;
    assert.throws(() => validateManifest(broken));
});

test('patch rejects missing, extra or modified values and incorrect base', () => {
    const old = [s('old'),u('first')], next = [s('new'),u('first')];
    const p = buildCanonicalManifest(old), q = buildCanonicalManifest(next,{previous:p});
    const patch = createCanonicalPatch(p,q,next);
    assert.throws(() => applyCanonicalPatch(p,old,{...patch,values:[]}));
    assert.throws(() => applyCanonicalPatch(p,old,{...patch,values:[...patch.values,...patch.values]}));
    assert.throws(() => applyCanonicalPatch(p,old,{...patch,values:[{...patch.values[0],message:s('tampered')}]}));
    assert.throws(() => applyCanonicalPatch(p,[s('different'),u('first')],patch));
    assert.throws(() => applyCanonicalPatch(p,old,{...patch,baseDigest:q.digest}));
});

test('transport decisions are identical with warm, cold or unknown cache', () => {
    const old = [s('preset'),u('first')];
    const next = [...old,a('reply'),u('second')];
    const state = { workload:'narrative', previousWorkload:'narrative',
        previousContext:captureContext(old,'reply'), nativeReady:true,
        runtimeMatches:true, checkpointObserved:false };
    for (const cache of ['warm','cold','unknown']) {
        const append = planContextTransport(next,{...state,transport:'append-only',cache});
        assert.equal(append.action,'append');
        assert.deepEqual(append.messagesToSend,[u('second')]);
        assert.deepEqual(planContextTransport(next,{...state,cache}).messagesToSend,next);
        for (const invalid of [{nativeReady:false},{checkpointObserved:true},{runtimeMatches:false}])
            assert.equal(planContextTransport(next,{...state,...invalid,transport:'append-only',cache}).action,'rebuild');
    }
    assert.throws(() => planContextTransport(next,{transport:'mutable'}));
});

test('moving instructions and hiding history are not safe remote append', () => {
    const old = [s('preset'),u('old'),a('earlier'),u('first'),s('post')];
    const context = captureContext(old,'reply');
    const state = { workload:'narrative', previousWorkload:'narrative',
        previousContext:context, transport:'append-only', nativeReady:true,
        runtimeMatches:true, checkpointObserved:false };
    for (const next of [
        [s('preset'),u('old'),a('earlier'),u('first'),a('reply'),u('next'),s('post')],
        [s('preset'),u('first'),a('reply'),u('next'),s('post')],
        [s('preset'),u('first'),a('different'),u('next'),s('post')],
    ]) {
        const decision = planContextTransport(next,state);
        assert.equal(decision.action,'rebuild');
        assert.deepEqual(decision.messagesToSend,next);
    }
});

test('property: exact ordered local reconstruction across insertion, removal, mutation and reorder', () => {
    for (let seed = 1; seed <= 100; seed++) {
        const old = Array.from({length: 12},(_,i)=>({role:i%2?'user':'assistant',content:'item '+(i%4),extra:i%3}));
        const next = old.filter((_,i)=>(i+seed)%5!==0)
            .map((m,i)=>(i+seed)%3===0?{...m,content:m.content+' updated'}:m);
        if(seed%2) next.reverse();
        next.splice(seed%next.length,0,s('new '+seed));
        const p = buildCanonicalManifest(old), q = buildCanonicalManifest(next,{previous:p});
        const patch = createCanonicalPatch(p,q,next);
        assert.equal(stableJson(applyCanonicalPatch(p,old,patch)),stableJson(next));
        const report = describeManifestChanges(p,q);
        assert.equal(report.retained+report.inserted+report.replaced,next.length);
        assert.equal(report.retained+report.removed+report.replaced,old.length);
    }
});

test('large Unicode canonical request remains complete; no character or byte limit is silently applied', () => {
    const messages = [s('世界'.repeat(40000)),u('current')];
    const manifest = buildCanonicalManifest(messages);
    assert.ok(manifest.entries[0].bytes > 180000);
    const result = planContextTransport(messages);
    assert.deepEqual(result.messagesToSend,messages);
    assert.equal(result.action,'full');
    const report = describeManifestChanges(manifest,manifest);
    assert.equal(report.retainedBytes,report.currentBytes);
    assert.ok(!JSON.stringify(report).includes('世界'));
});

test('append-only transport requires positive session and runtime verification', () => {
    const old = [s('preset'),u('first')], next = [...old,a('reply'),u('second')];
    const state = { transport:'append-only', workload:'narrative', previousWorkload:'narrative',
        previousContext:captureContext(old,'reply'), nativeReady:true,
        runtimeMatches:true, checkpointObserved:false };
    for (const field of ['nativeReady','runtimeMatches','checkpointObserved']) {
        const unknown = {...state};
        delete unknown[field];
        assert.equal(planContextTransport(next,unknown).action,'rebuild');
    }
    assert.equal(planContextTransport(next,state).action,'append');
});
