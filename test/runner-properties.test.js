import test from 'node:test';
import assert from 'node:assert/strict';
import { fc, check } from './property-helpers.js';
import { CompletionWriter } from '../lib/common/completion.js';
import { runClaudeChat } from '../lib/claude/chat.js';
import { __setSdkForTesting } from '../lib/claude/sdk-loader.js';
import { CLAUDE_MODELS } from '../lib/claude/models.js';
import { runAppServerTurn } from '../lib/codex/chat.js';
import { STATIC_CODEX_MODELS } from '../lib/codex/models.js';

const wordArb = fc.array(fc.constantFrom('a', 'b', 'c', ' ', '🙂'), { minLength: 1, maxLength: 25 }).map((xs) => xs.join(''));
const piecesArb = fc.array(wordArb, { minLength: 1, maxLength: 8 });

function response() {
    return {
        chunks: [], body: null, statusCode: 200, writableEnded: false, headersSent: false,
        setHeader() {}, flushHeaders() { this.headersSent = true; },
        write(text) { assert.equal(this.writableEnded, false); this.headersSent = true; this.chunks.push(text); return true; },
        end() { this.writableEnded = true; },
        status(code) { this.statusCode = code; return this; },
        json(body) { this.body = body; this.writableEnded = true; },
    };
}

function result(res) {
    const events = res.chunks.join('').split('\n\n').filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]').map((line) => JSON.parse(line.slice(6)));
    return {
        text: res.body?.choices?.[0]?.message?.content ?? events.map((event) => event.choices?.[0]?.delta?.content ?? '').join(''),
        finish: res.body?.choices?.[0]?.finish_reason ?? events.map((event) => event.choices?.[0]?.finish_reason).find(Boolean),
        error: res.body?.error ?? events.find((event) => event.error)?.error,
    };
}

async function quiet(fn) {
    const saved = { log: console.log, warn: console.warn, error: console.error };
    console.log = () => {}; console.warn = () => {}; console.error = () => {};
    try { return await fn(); } finally { Object.assign(console, saved); }
}

const ev = (event) => ({ type: 'stream_event', event });
const start = (model) => ev({ type: 'message_start', message: { id: 'property-message', model } });
const block = (index = 0, type = 'text') => ev({ type: 'content_block_start', index, content_block: { type } });
const delta = (text, index = 0) => ev({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } });
const success = { type: 'result', subtype: 'success', is_error: false, usage: { input_tokens: 5, output_tokens: 3 } };

async function claude(script, { model = 'claude-opus-5-5', account = { apiKeySource: 'oauth', apiProvider: 'firstParty' }, messages = [{ role: 'user', content: 'fixture' }], claude: overrides = {}, stream = true, maxTokens = 1234 } = {}) {
    const previous = process.env.ST_SUBSCRIPTIONS_CLAUDE_ISOLATE_ACCOUNT;
    process.env.ST_SUBSCRIPTIONS_CLAUDE_ISOLATE_ACCOUNT = '0';
    const calls = [];
    __setSdkForTesting({ query({ prompt, options }) {
        const call = { options, prompt, consumed: false }; calls.push(call);
        const iterator = (async function* () {
            for await (const _ of prompt) { call.consumed = true; break; }
            for (const message of script) { if (options.abortController.signal.aborted) return; yield message; }
        })();
        iterator.initializationResult = async () => ({ account });
        return iterator;
    } });
    const res = response();
    const writer = new CompletionWriter({ res, stream, model });
    try {
        await quiet(() => runClaudeChat({ req: { get: () => '' }, messages, model, writer, signal: new AbortController().signal, settings: { showReasoning: true, maxTokens, stops: [], claude: { backend: 'subscription', thinking: 'adaptive', identityMode: false, useResume: false, fastMode: false, ...overrides } } }));
        return { calls, res, writer, ...result(res) };
    } finally {
        __setSdkForTesting(null);
        if (previous === undefined) delete process.env.ST_SUBSCRIPTIONS_CLAUDE_ISOLATE_ACCOUNT;
        else process.env.ST_SUBSCRIPTIONS_CLAUDE_ISOLATE_ACCOUNT = previous;
    }
}

test('property: Claude runner emits text deltas once and excludes non-text block payloads', async () => {
    await check(fc.asyncProperty(piecesArb, fc.boolean(), async (pieces, stream) => {
        const text = pieces.join('');
        const model = 'claude-opus-5-5';
        const output = await claude([start(model), block(), ...pieces.map((part) => delta(part)), block(1, 'tool_use'), delta('MUST_NOT_ESCAPE', 1), { type: 'assistant', message: { id: 'property-message', model, content: [{ type: 'text', text }, { type: 'tool_use', text: 'MUST_NOT_ESCAPE' }] } }, success], { stream });
        assert.equal(output.calls.length, 1);
        assert.equal(output.text, text);
        assert.equal(output.error, undefined);
    }), { numRuns: 60 });
});

test('property: every Claude refusal form ends one query without later text, retry or model fallback', async () => {
    await check(fc.asyncProperty(wordArb, fc.constantFrom('system', 'stream', 'assistant', 'result'), async (prefix, form) => {
        const model = 'claude-opus-5-5';
        const refusal = {
            system: { type: 'system', subtype: 'model_refusal_fallback', content: 'declined' },
            stream: ev({ type: 'message_delta', delta: { stop_reason: 'refusal' } }),
            assistant: { type: 'assistant', message: { id: 'refusal', model, stop_reason: 'refusal', content: [{ type: 'text', text: 'declined' }] } },
            result: { type: 'result', subtype: 'error_during_execution', is_error: true, stop_reason: 'refusal', result: 'declined' },
        }[form];
        const output = await claude([start(model), block(), delta(prefix), refusal, delta('MUST_NOT_ESCAPE'), success]);
        assert.equal(output.calls.length, 1);
        assert.equal(output.text, prefix);
        assert.ok(output.error);
        assert.equal(output.finish, undefined);
    }), { numRuns: 60 });
});

test('property: Claude max-token termination prevents continuation and reports length', async () => {
    await check(fc.asyncProperty(wordArb, fc.boolean(), fc.integer({ min: 1, max: 100000 }), async (prefix, resultForm, maxTokens) => {
        const end = resultForm ? { ...success, stop_reason: 'max_tokens' } : ev({ type: 'message_delta', delta: { stop_reason: 'max_tokens' } });
        const output = await claude([start('claude-opus-5-5'), block(), delta(prefix), end, delta('MUST_NOT_ESCAPE'), success], { maxTokens });
        assert.equal(output.calls.length, 1);
        assert.equal(output.calls[0].options.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, String(maxTokens));
        assert.equal(output.text, prefix);
        assert.equal(output.finish, 'length');
    }), { numRuns: 60 });
});

test('property: known bad Claude initialization credentials keep all prompt shapes behind the gate', async () => {
    await check(fc.asyncProperty(wordArb, fc.boolean(), fc.constantFrom('plain', 'history', 'continue', 'instruction'), fc.constantFrom('console', 'environment', '/login managed key'), async (text, useResume, shape, source) => {
        const base = [{ role: 'user', content: `question ${text}` }];
        const messages = shape === 'plain' ? base : [...base, { role: 'assistant', content: `reply ${text}` }, ...(shape === 'history' ? [{ role: 'user', content: 'next' }] : shape === 'instruction' ? [{ role: 'system', content: 'summarize' }] : [])];
        const output = await claude([start('claude-opus-5-5'), block(), delta('MUST_NOT_ESCAPE'), success], { account: { apiKeySource: source, apiProvider: 'firstParty' }, messages, claude: { useResume } });
        assert.equal(output.calls.length, 1);
        assert.equal(output.calls[0].consumed, false);
        assert.equal(typeof output.calls[0].prompt[Symbol.asyncIterator], 'function');
        assert.equal(output.text, '');
        assert.ok(output.error.message.includes('Billing guard'));
    }), { numRuns: 60 });
});

test('property: Claude concrete served-model substitutions fail before the first visible delta', async () => {
    await check(fc.asyncProperty(fc.integer({ min: 0, max: CLAUDE_MODELS.length - 1 }), fc.integer({ min: 1, max: CLAUDE_MODELS.length - 1 }), async (index, offset) => {
        const requested = CLAUDE_MODELS[index].id;
        const served = CLAUDE_MODELS[(index + offset) % CLAUDE_MODELS.length].id;
        const output = await claude([start(served), block(), delta('MUST_NOT_ESCAPE'), success], { model: requested });
        assert.equal(output.calls.length, 1);
        assert.equal(output.text, '');
        assert.ok(output.error.message.includes('Model substitution refused'));
    }), { numRuns: 60 });
});

test('property: Claude thinking families, fast-mode opt-in and no-tool options survive request combinations', async () => {
    await check(fc.asyncProperty(fc.constantFrom(...CLAUDE_MODELS), fc.constantFrom('on', 'off', 'adaptive'), fc.boolean(), async (model, thinking, fastMode) => {
        const output = await claude([start(model.id), block(), delta('reply'), success], { model: model.id, claude: { thinking, fastMode } });
        const options = output.calls[0].options;
        assert.deepEqual(options.tools, []);
        assert.equal(options.permissionMode, 'dontAsk');
        assert.equal(options.persistSession, false);
        assert.equal(options.env.CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK, fastMode ? '1' : undefined);
        if (model.thinking === 'always') assert.equal(options.thinking.type, 'adaptive');
        else if (thinking === 'off') assert.equal(options.thinking.type, 'disabled');
        else if (model.thinking === 'adaptive') assert.equal(options.thinking.type, 'adaptive');
        if (model.thinking === 'hybrid' && thinking === 'on') {
            assert.equal(options.thinking.type, 'enabled');
            assert.equal(options.env.CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING, '1');
        }
    }), { numRuns: 60 });
});

class ScriptedServer {
    constructor(script, { ready = true, servedModel = null, inheritedEffort = 'ultra' } = {}) {
        this.ready = ready; this.script = script; this.servedModel = servedModel;
        this.effectiveConfig = { model_reasoning_effort: inheritedEffort };
        this.calls = []; this.listeners = new Set();
    }
    async request(method, params) {
        this.calls.push({ method, params });
        if (method === 'thread/start') return { thread: { id: 'thread' }, model: this.servedModel ?? params.model, modelProvider: 'openai', instructionSources: [] };
        if (method === 'turn/start') {
            setImmediate(() => this.script(this));
            return { turn: { id: 'turn', status: 'inProgress' } };
        }
        return {};
    }
    subscribeThread(_id, listener) { this.listeners.add(listener); return () => this.listeners.delete(listener); }
    emit(method, params = {}) { for (const listener of this.listeners) listener({ method, params: { threadId: 'thread', turnId: 'turn', ...params } }); }
    complete() { this.emit('turn/completed', { turn: { id: 'turn', status: 'completed' } }); }
}

async function codex(server, model, { signal, effort } = {}) {
    const res = response();
    const writer = new CompletionWriter({ res, stream: true, model });
    let error;
    try {
        await quiet(() => runAppServerTurn({ server, messages: [{ role: 'user', content: 'fixture' }], model, modelProvider: 'openai', writer, signal, timing: { interruptGraceMs: 20 }, settings: { showReasoning: true, stops: [], codex: { backend: 'subscription', serviceTier: 'standard', reasoningSummary: 'auto', effort } } }));
    } catch (caught) { error = caught; }
    const delivered = result(res);
    return { res, writer, ...delivered, error: error ?? delivered.error };
}

test('property: Codex Auto effort explicitly uses each model default despite inherited coding effort', async () => {
    await check(fc.asyncProperty(fc.constantFrom(...STATIC_CODEX_MODELS), fc.constantFrom('low', 'medium', 'high', 'xhigh', 'max', 'ultra'), async (model, inheritedEffort) => {
        const server = new ScriptedServer((s) => s.complete(), { inheritedEffort });
        const output = await codex(server, model.id);
        assert.equal(output.error, undefined);
        assert.equal(server.calls.find((call) => call.method === 'turn/start').params.effort, model.defaultEffort);
        assert.equal(server.calls.filter((call) => call.method === 'thread/unsubscribe').length, 1);
        assert.equal(server.listeners.size, 0);
        const options = server.calls.find((call) => call.method === 'thread/start').params;
        assert.equal(options.ephemeral, true); assert.equal(options.approvalPolicy, 'never'); assert.equal(options.sandbox, 'read-only'); assert.equal(options.developerInstructions, '');
    }), { numRuns: 60 });
});

test('property: Codex restarting servers and pre-aborted requests never start a thread', async () => {
    await check(fc.asyncProperty(fc.boolean(), fc.constantFrom(...STATIC_CODEX_MODELS), async (aborted, model) => {
        const controller = new AbortController(); if (aborted) controller.abort();
        const server = new ScriptedServer((s) => s.complete(), { ready: false });
        await codex(server, model.id, { signal: controller.signal });
        assert.deepEqual(server.calls, []);
        assert.equal(server.listeners.size, 0);
    }), { numRuns: 60 });
});

test('property: Codex streamed items are not duplicated by completion snapshots', async () => {
    await check(fc.asyncProperty(piecesArb, async (pieces) => {
        const server = new ScriptedServer((s) => {
            s.emit('item/started', { item: { id: 'answer', type: 'agentMessage', phase: 'final_answer' } });
            for (const delta of pieces) s.emit('item/agentMessage/delta', { itemId: 'answer', delta });
            s.emit('item/completed', { item: { id: 'answer', type: 'agentMessage', text: pieces.join('') } });
            s.complete();
        });
        const output = await codex(server, 'gpt-5.5');
        assert.equal(output.text, pieces.join(''));
        assert.equal(server.listeners.size, 0);
    }), { numRuns: 60 });
});

test('property: Codex abort at any visible chunk stops later output and interrupts at most once', async () => {
    await check(fc.asyncProperty(piecesArb, fc.nat({ max: 100 }), async (pieces, at) => {
        const index = at % pieces.length;
        const controller = new AbortController();
        const server = new ScriptedServer((s) => {
            pieces.forEach((delta, i) => { s.emit('item/agentMessage/delta', { itemId: 'answer', delta }); if (i === index) controller.abort(); });
            s.complete();
        });
        const output = await codex(server, 'gpt-5.5', { signal: controller.signal });
        assert.equal(output.writer.text, pieces.slice(0, index + 1).join(''));
        assert.equal(server.calls.filter((call) => call.method === 'turn/interrupt').length, 1);
        assert.equal(server.calls.filter((call) => call.method === 'turn/start').length, 1);
        assert.equal(server.listeners.size, 0);
    }), { numRuns: 60 });
});

test('property: Codex terminal refusal, tool and reroute signals suppress all later output while awaiting completion', async () => {
    await check(fc.asyncProperty(wordArb, wordArb, fc.constantFrom('refusal', 'tool', 'reroute'), async (prefix, after, kind) => {
        const server = new ScriptedServer((s) => {
            s.emit('item/agentMessage/delta', { itemId: 'answer', delta: prefix });
            s.emit('item/reasoning/textDelta', { delta: 'initial' });
            if (kind === 'refusal') s.emit('error', { error: { message: 'declined', codexErrorInfo: 'cyberPolicy' }, willRetry: true });
            if (kind === 'tool') s.emit('item/started', { item: { type: 'commandExecution', id: 'tool' } });
            if (kind === 'reroute') s.emit('model/rerouted', { fromModel: 'gpt-5.5', toModel: 'gpt-5.4-mini', reason: 'unavailable' });
            s.emit('item/agentMessage/delta', { itemId: 'answer', delta: after });
            s.emit('item/reasoning/textDelta', { delta: 'MUST_NOT_ESCAPE' });
            s.emit('item/completed', { item: { id: 'new-answer', type: 'agentMessage', text: 'MUST_NOT_ESCAPE' } });
            s.complete();
        });
        const output = await codex(server, 'gpt-5.5');
        assert.equal(output.text, prefix);
        assert.equal(output.writer.reasoning, 'initial');
        assert.ok(output.error);
        assert.equal(server.calls.filter((call) => call.method === 'turn/start').length, 1);
        assert.equal(server.calls.filter((call) => call.method === 'turn/interrupt').length, 1);
        assert.equal(server.listeners.size, 0);
    }), { numRuns: 60, examples: [['a', 'a', 'refusal']] });
});

test('property: Codex retryable nonterminal diagnostics still allow the successful reply', async () => {
    await check(fc.asyncProperty(piecesArb, async (pieces) => {
        const server = new ScriptedServer((s) => {
            s.emit('error', { error: { message: 'try again', codexErrorInfo: 'rateLimitExceeded' }, willRetry: true });
            for (const delta of pieces) s.emit('item/agentMessage/delta', { itemId: 'answer', delta });
            s.complete();
        });
        const output = await codex(server, 'gpt-5.5');
        assert.equal(output.error, undefined);
        assert.equal(output.text, pieces.join(''));
        assert.equal(output.finish, 'stop');
        assert.equal(server.calls.filter((call) => call.method === 'turn/interrupt').length, 0);
    }), { numRuns: 60 });
});
