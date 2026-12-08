// Scoped session controls over real HTTP; no AGY process or model is started.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { buildApp } from '../lib/listener.js';
import { mountStRoutes } from '../plugin.js';
import { GeminiSessionManager, __setGeminiSessionManagerForTests } from '../lib/gemini/session-manager.js';

const identity = { sessionId: 'private-st-user/character/chat', workload: 'narrative', sessionEpoch: 'epoch-1' };
const messages = [{ role: 'system', content: 'Private system instructions.' }, { role: 'user', content: 'Private user prompt.' }];
const responseText = 'Private assistant response.';
const fingerprint = 'private-runtime-fingerprint';
const bodyFor = (scope = identity) => ({
    session_id: scope.sessionId, workload: scope.workload, session_epoch: scope.sessionEpoch,
    ...(scope.sessionMode ? { session_mode: scope.sessionMode } : {}),
});

async function establish(manager, scope = identity, conversationId = 'conv-main') {
    await manager.withSession({ identity: scope, mode: scope.sessionMode ?? 'adaptive', fingerprint, messages }, async (lease) => {
        lease.commit({
            conversationId, responseText, agentHash: 'a'.repeat(64), lastStepIndex: 3,
            usage: { input_tokens: 25, output_tokens: 5, cache_read_tokens: 40, total_tokens: 30 },
            lastUsage: { prompt_tokens: 65, completion_tokens: 5, total_tokens: 70, prompt_tokens_details: { cached_tokens: 40 } },
            usageSource: 'cumulative',
        });
    });
}

async function withApi(fn, app = buildApp()) {
    const directory = mkdtempSync(join(tmpdir(), 'subscriptions-gemini-http-'));
    const manager = new GeminiSessionManager({ directory });
    __setGeminiSessionManagerForTests(manager);
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const request = (path, { method = 'POST', body = bodyFor(), headers = {} } = {}) => fetch(`${base}${path}`, {
        method, headers: { 'Content-Type': 'application/json', ...headers },
        ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.timeout(5000),
    });
    try {
        return await fn({ request, manager });
    } finally {
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
        __setGeminiSessionManagerForTests();
        rmSync(directory, { recursive: true, force: true });
    }
}

test('session HTTP API requires a complete bounded identity and never lists all sessions', async () => {
    await withApi(async ({ request }) => {
        for (const body of [
            {}, { session_id: identity.sessionId }, { workload: 'narrative' }, [],
            { ...bodyFor(), session_id: 'x'.repeat(2049) },
            { ...bodyFor(), workload: 'x'.repeat(97) },
            { ...bodyFor(), session_epoch: '\n' },
            { ...bodyFor(), session_mode: 'SHARED' },
            { ...bodyFor(), session_mode: { mode: 'shared' } },
        ]) {
            const res = await request('/gemini/session', { body });
            assert.equal(res.status, 400);
            assert.equal((await res.json()).error.type, 'invalid_request_error');
        }
        const res = await request('/gemini/session');
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.deepEqual(await res.json(), { session: null });
    });
});

test('inspection exposes only metadata for the exact chat, workload and epoch', async () => {
    await withApi(async ({ request, manager }) => {
        const otherWorkload = { ...identity, workload: 'npc-state' };
        await establish(manager);
        await establish(manager, otherWorkload, 'conv-npc');
        const res = await request('/gemini/session');
        assert.equal(res.status, 200);
        const result = await res.json();
        assert.equal(result.session.conversationId, 'conv-main');
        assert.equal(result.session.state, 'ready');
        assert.equal(result.session.turnCount, 1);
        assert.equal(result.session.lastUsage.prompt_tokens_details.cached_tokens, 40);
        assert.equal(result.session.cumulativeUsage.cache_read_tokens, 40);
        const serialized = JSON.stringify(result);
        for (const secret of [identity.sessionId, fingerprint, responseText, ...messages.map((m) => m.content)]) {
            assert.equal(serialized.includes(secret), false, 'inspection cannot expose transcript or identity text');
        }
        for (const field of ['key', 'fingerprint', 'context', 'messages', 'messageHashes', 'replyHash']) {
            assert.equal(Object.hasOwn(result.session, field), false, field);
        }
        for (const scope of [
            { ...identity, sessionId: 'different-user/character/chat' },
            { ...identity, sessionEpoch: 'different-epoch' },
            { ...identity, workload: 'other-workload' },
        ]) assert.deepEqual(await (await request('/gemini/session', { body: bodyFor(scope) })).json(), { session: null });
        assert.equal((await (await request('/gemini/session', { body: bodyFor(otherWorkload) })).json()).session.conversationId, 'conv-npc');
    });
});

test('reset removes only the supplied mapping, and GET cannot mutate it', async () => {
    await withApi(async ({ request, manager }) => {
        const other = { ...identity, workload: 'npc-state' };
        await establish(manager);
        await establish(manager, other, 'conv-npc');
        for (const path of ['/gemini/session', '/gemini/session/reset']) {
            assert.equal((await request(`${path}?session_id=${encodeURIComponent(identity.sessionId)}&workload=narrative&session_epoch=epoch-1`, { method: 'GET' })).status, 404);
            assert.equal(manager.inspect(identity).conversationId, 'conv-main');
        }
        const res = await request('/gemini/session/reset');
        assert.equal(res.status, 200);
        assert.equal(res.headers.get('cache-control'), 'no-store');
        assert.deepEqual(await res.json(), { session: null });
        assert.equal(manager.inspect(identity), null);
        assert.equal(manager.inspect(other).conversationId, 'conv-npc');
    });
});

test('Shared HTTP inspection and reset join explicit workloads but isolate strict modes, chats and epochs', async () => {
    await withApi(async ({ request, manager }) => {
        const shared = { ...identity, sessionMode: 'shared' };
        const extension = { ...shared, workload: 'extension' };
        await establish(manager, identity, 'strict-narrative');
        await establish(manager, shared, 'shared-chat');
        const { session } = await (await request('/gemini/session', { body: bodyFor(extension) })).json();
        assert.equal(session.conversationId, 'shared-chat');
        assert.equal(session.mode, 'shared');
        assert.equal(session.contextPolicy, 'request-snapshot');
        assert.equal(manager.inspect(identity).conversationId, 'strict-narrative');
        for (const other of [
            { ...shared, sessionId: 'another-chat' },
            { ...shared, sessionEpoch: 'after-reset' },
        ]) assert.deepEqual(await (await request('/gemini/session', { body: bodyFor(other) })).json(), { session: null });
        const res = await request('/gemini/session/reset', { body: bodyFor(extension) });
        assert.equal(res.status, 200);
        assert.deepEqual(await res.json(), { session: null });
        assert.equal(manager.inspect(shared), null);
        assert.equal(manager.inspect(identity).conversationId, 'strict-narrative');
    });
});

test('invalidated turns remain safe metadata with their discard reason', async () => {
    await withApi(async ({ request, manager }) => {
        await establish(manager);
        const followup = [...messages, { role: 'assistant', content: responseText }, { role: 'user', content: 'Another private prompt.' }];
        await manager.withSession({ identity, fingerprint, messages: followup }, async (lease) => lease.discard('stopped_output'));
        const { session } = await (await request('/gemini/session')).json();
        assert.equal(session.state, 'invalid');
        assert.equal(session.lastReason, 'stopped_output');
        assert.equal(session.conversationId, 'conv-main');
        assert.equal(session.cumulativeUsage, null);
        assert.equal(session.lastUsage, null);
        assert.equal(session.usageSource, 'unavailable');
        assert.equal(session.usageWarning, 'incomplete-result');
        assert.equal(JSON.stringify(session).includes('private prompt'), false);
        assert.equal(Object.hasOwn(session, 'context'), false);
    });
});

test('standalone session controls require remote-listener credentials and reject foreign browser origins', async () => {
    await withApi(async ({ request, manager }) => {
        await establish(manager);
        for (const headers of [{}, { 'X-Subscriptions-Token': 'wrong' }]) {
            assert.equal((await request('/gemini/session/reset', { headers })).status, 401);
            assert.equal(manager.inspect(identity).conversationId, 'conv-main');
        }
        const token = { 'X-Subscriptions-Token': 'http-test-token' };
        for (const path of ['/gemini/session', '/gemini/session/reset']) {
            const res = await request(path, { headers: { ...token, Origin: 'https://unrelated.example' } });
            assert.equal(res.status, 403);
            assert.equal(res.headers.get('access-control-allow-origin'), null);
        }
        assert.equal(manager.inspect(identity).conversationId, 'conv-main');
        const res = await request('/gemini/session', { headers: token });
        assert.equal(res.status, 200);
        assert.equal((await res.json()).session.conversationId, 'conv-main');
    }, buildApp({ bindHost: '0.0.0.0', token: 'http-test-token' }));
});

test('loopback browser preflight explicitly permits JSON POST and the listener token header', async () => {
    await withApi(async ({ request }) => {
        for (const path of ['/gemini/session', '/gemini/session/reset']) {
            const res = await request(path, { method: 'OPTIONS', headers: {
                Origin: 'http://localhost:8000',
                'Access-Control-Request-Method': 'POST',
                'Access-Control-Request-Headers': 'Content-Type, X-Subscriptions-Token',
            } });
            assert.equal(res.status, 204);
            assert.equal(res.headers.get('access-control-allow-origin'), 'http://localhost:8000');
            assert.match(res.headers.get('vary'), /Origin/);
            assert.match(res.headers.get('access-control-allow-methods'), /POST/);
            assert.match(res.headers.get('access-control-allow-headers'), /X-Subscriptions-Token/i);
        }
        assert.equal((await request('/gemini/session/reset', { method: 'OPTIONS', headers: { Origin: 'https://unrelated.example' } })).status, 403);
    }, buildApp({ bindHost: '0.0.0.0', token: 'http-test-token' }));
});

test('ST-mounted session controls preserve host middleware and work with a remote same-origin browser', async () => {
    const app = express();
    app.use(express.json());
    // ST supplies its authentication/CSRF middleware before the plugin router.
    // Exercise that boundary without starting a SillyTavern installation.
    app.use((req, res, next) => req.headers['x-csrf-token'] === 'st-test-token' ? next() : res.sendStatus(403));
    const router = express.Router();
    mountStRoutes(router);
    app.use('/api/plugins/subscriptions', router);
    await withApi(async ({ request, manager }) => {
        await establish(manager);
        const path = '/api/plugins/subscriptions/gemini/session';
        const headers = { Host: 'st.example.test', Origin: 'https://st.example.test' };
        assert.equal((await request(`${path}/reset`, { headers })).status, 403);
        assert.equal(manager.inspect(identity).conversationId, 'conv-main');
        headers['X-CSRF-Token'] = 'st-test-token';
        const res = await request(path, { headers });
        assert.equal(res.status, 200);
        assert.equal((await res.json()).session.conversationId, 'conv-main');
        assert.equal((await request(`${path}/reset`, { headers })).status, 200);
        assert.equal(manager.inspect(identity), null);
    }, app);
});


test('Shared Pool session HTTP inspection and reset are scoped to the chat and epoch', async () => {
    await withApi(async ({ request, manager }) => {
        const scope = { ...identity, sessionMode: 'shared', sessionPool: true };
        for (const [model, cid] of [['carbon','pool-carbon'], ['argon','pool-argon']]) {
            await manager.withSession({ identity: scope, mode: 'shared', fingerprint: model, runtimeModel: model, messages }, async l => {
                l.commit({ conversationId: cid, agentHash: 'a'.repeat(64), responseText });
            });
        }
        await establish(manager, { ...identity, sessionId: 'other-chat' }, 'other');
        const body = { ...bodyFor(scope), session_pool: true };
        const res = await request('/gemini/session', { body });
        assert.equal(res.status, 200);
        const pool = (await res.json()).session;
        assert.equal(pool.sessionPool, true);
        assert.equal(pool.lanes.length, 2);
        assert.deepEqual(pool.lanes.map(l => l.model).sort(), ['argon','carbon']);
        assert.deepEqual(await (await request('/gemini/session', { body: { ...body, session_epoch: 'other' } })).json(), { session: null });
        for (const invalid of [{ ...body, session_pool: 'true' }, { ...body, session_mode: 'adaptive' }])
            assert.equal((await request('/gemini/session', { body: invalid })).status, 400);
        const reset = await request('/gemini/session/reset', { body });
        assert.deepEqual(await reset.json(), { session: null });
        assert.equal(manager.inspect(scope), null);
        assert.equal(manager.inspect({ ...identity, sessionId: 'other-chat' }).conversationId, 'other');
    });
});

test('same-origin Shared preview measures the exact supplied text projection without touching session state', async()=>{
    const app=express();
    app.use(express.json({limit:'2mb'}));
    app.use((req,res,next)=>req.headers['x-csrf-token']==='st-test-token'?next():res.sendStatus(403));
    const router=express.Router();
    mountStRoutes(router);
    app.use('/api/plugins/subscriptions',router);
    await withApi(async({request,manager})=>{
        const path='/api/plugins/subscriptions/gemini/context-budget';
        const headers={'x-csrf-token':'st-test-token'};
        await establish(manager);
        const before=manager.inspect(identity);
        assert.equal((await request(path,{body:{messages}})).status,403);
        const res=await request(path,{headers,body:{messages}});
        assert.equal(res.status,200);
        assert.equal(res.headers.get('cache-control'),'no-store');
        const result=await res.json();
        assert.equal(result.budget.sharedProjection.preflight,'accepted');
        assert.equal(result.budget.sharedProjection.stdinLimitBytes,180000);
        for(const m of messages)assert.ok(!JSON.stringify(result).includes(m.content));
        const oversized=await request(path,{headers,body:{messages:[{role:'user',content:'x'.repeat(200000)}]}});
        assert.equal(oversized.status,200);
        assert.equal((await oversized.json()).budget.sharedProjection.budgetStatus.severity,'blocked');
        const partitioned=await request(path,{headers,body:{messages:[{role:'system',content:'private rules '+ 'x'.repeat(60000)},
            {role:'user',content:'private input '+ 'y'.repeat(125000)}],partitionedSnapshot:true}});
        assert.equal(partitioned.status,200);
        const p=(await partitioned.json()).budget;
        assert.equal(p.sharedProjection.preflight,'stdin_limit');
        assert.equal(p.partitionedProjection.preflight,'accepted');
        assert.ok(p.partitionedProjection.unpartitionedBytes<180000);
        assert.ok(!JSON.stringify(p).includes('private rules'));
        for(const body of [{messages:[]},{messages:[{content:'secret'}]},{messages,api_key:'secret'},{messages,partitionedSnapshot:'true'}]){
            const bad=await request(path,{headers,body});
            assert.equal(bad.status,400);
            assert.ok(!(await bad.text()).includes('secret'));
        }
        assert.equal((await request(path,{headers,body:{messages:[{role:'user',content:'x'.repeat(1100000)}]}})).status,413);
        assert.deepEqual(manager.inspect(identity),before);
    },app);
});

test('prompt preview is not exposed on the standalone listener',async()=>{
    await withApi(async({request})=>{
        assert.equal((await request('/gemini/context-budget',{body:{messages}})).status,404);
    });
});
