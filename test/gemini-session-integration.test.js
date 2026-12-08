// Native AGY session integration without credentials, model calls, or network.
// A real subprocess replays documented stream-json events, while real writers
// and the session registry exercise the persistence/HTTP boundary.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { runAgy, chatWorkspace } from '../lib/gemini/agy.js';
import { isAbortError } from '../lib/common/abort.js';
import { CompletionWriter } from '../lib/common/completion.js';
import { runGeminiChat } from '../lib/gemini/chat.js';
import { GeminiSessionManager, __setGeminiSessionManagerForTests } from '../lib/gemini/session-manager.js';
import { fc, check } from './property-helpers.js';

const SNAPSHOTS = [
    { input_tokens: 23176, output_tokens: 68, thinking_tokens: 63, cache_read_tokens: 0, total_tokens: 23244 },
    { input_tokens: 25504, output_tokens: 124, thinking_tokens: 114, cache_read_tokens: 21127, total_tokens: 25628 },
    { input_tokens: 27820, output_tokens: 163, thinking_tokens: 148, cache_read_tokens: 42533, total_tokens: 27983 },
];
const REPLIES = ['First reply.', 'Second reply.', 'Third reply.'];
// Supplied chat -> extension -> chat -> extension cumulative CLI telemetry.
const SHARED_SNAPSHOTS = [
    { input_tokens: 23187, output_tokens: 93, thinking_tokens: 71, cache_read_tokens: 0, total_tokens: 23280 },
    { input_tokens: 25570, output_tokens: 213, thinking_tokens: 157, cache_read_tokens: 21138, total_tokens: 25783 },
    { input_tokens: 27975, output_tokens: 312, thinking_tokens: 234, cache_read_tokens: 42610, total_tokens: 28287 },
    { input_tokens: 30364, output_tokens: 426, thinking_tokens: 314, cache_read_tokens: 64438, total_tokens: 30790 },
];

const FAKE_CLI = String.raw`
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.2.14'); process.exit(0); }
if (args[0] === 'models') { console.log('gemini-3.1-pro-high\tGemini 3.1 Pro (High)'); process.exit(0); }
const opt = (key) => { const i = args.indexOf(key); return i < 0 ? undefined : args[i + 1]; };
const config = JSON.parse(readFileSync(process.env.FAKE_NATIVE_CONFIG, 'utf8'));
const prompt = readFileSync(0, 'utf8');
const agent = opt('--agent');
const agentMd = readFileSync(join(process.cwd(), '.agents', 'agents', agent, 'agent.md'), 'utf8');
appendFileSync(process.env.FAKE_NATIVE_RUNS, JSON.stringify({ args, prompt, agent, agentMd, pid: process.pid }) + '\n');
if (opt('--log-file')) writeFileSync(opt('--log-file'), config.unknownAgentLog
    ? 'Unrecognized log format\n' : 'I manager.go:1] Starting new conversation (agent=true)\n');
const out = (event) => process.stdout.write(JSON.stringify(event) + '\n');
const requestedId = opt('--conversation');
const id = config.wrongId ? 'wrong-' + randomUUID() : requestedId || 'native-' + randomUUID();
const index = config.turn || 0;
const snapshots = config.snapshots ?? [
    { input_tokens: 23176, output_tokens: 68, thinking_tokens: 63, cache_read_tokens: 0, total_tokens: 23244 },
    { input_tokens: 25504, output_tokens: 124, thinking_tokens: 114, cache_read_tokens: 21127, total_tokens: 25628 },
    { input_tokens: 27820, output_tokens: 163, thinking_tokens: 148, cache_read_tokens: 42533, total_tokens: 27983 },
];
const cumulative = snapshots[index];
const turnUsage = Object.fromEntries(Object.entries(cumulative).map(([key, value]) => [key, value - (snapshots[index - 1]?.[key] || 0)]));
const checkpointUsage = config.beforeCheckpoint ?? null;
const usage = checkpointUsage ? Object.fromEntries(Object.entries(turnUsage).map(([key, value]) => [key, value - (checkpointUsage[key] ?? 0)])) : turnUsage;
const response = config.response ?? ['First reply.', 'Second reply.', 'Third reply.'][index] ?? 'Another reply.';
const step = (step_index, data) => out({ event: 'step_update', step_update: { conversation_id: id, step_index, ...data } });
if (config.emptyError) {
    out({ event: 'result', result: { conversation_id: '', status: 'ERROR', error: 'Original upstream problem' } });
    process.exitCode = 3;
} else {
    out({ event: 'init', conversation_id: id, init: { model: opt('--model'),
        ...(config.omitAgentIdentity ? {} : { agent: config.wrongAgentIdentity ? 'different-agent' : agent }) } });
    if (config.replay) step(1, { state: 'DONE', step_type: 'agent_response', text_delta: 'First reply.', usage: snapshots[0] });
    step(index * 2, { state: 'DONE', step_type: 'user_input' });
    if (config.hang) {
        step(index * 2 + 1, { state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Partial reply.' });
        setInterval(() => {}, 1000);
    } else {
        if (checkpointUsage) step(index * 2 + 1, { state: 'DONE', step_type: 'checkpoint', usage: checkpointUsage, duration_seconds: 15.858636 });
        if (!config.resultOnly) {
            const fragments = config.fragments ?? [response];
            for (let chunk = 0; chunk < fragments.length; chunk++) {
                const done = chunk === fragments.length - 1;
                step(index * 2 + 1 + Number(!!checkpointUsage), { state: done ? 'DONE' : 'ACTIVE', step_type: 'agent_response', text_delta: fragments[chunk], ...(done && !config.omitStepUsage ? { usage } : {}) });
            }
        }
        if (!config.omitResult) out({ event: 'result', result: { conversation_id: id, status: 'SUCCESS', ...(config.omitFinalResponse ? {} : { response: config.finalResponse ?? response }), usage: cumulative } });
        if (config.lateEvent === 'text') step(index * 2 + 2, { state: 'DONE', step_type: 'agent_response', text_delta: config.lateText || 'late', usage });
        if (config.lateEvent === 'checkpoint') step(index * 2 + 2, { state: 'DONE', step_type: 'checkpoint', usage });
        if (config.lateEvent === 'result') out({ event: 'result', result: { conversation_id: id, status: 'SUCCESS', response, usage: cumulative } });
    }
}
`;

const directory = mkdtempSync(join(tmpdir(), 'st-native-gemini-integration-'));
const executable = join(directory, 'agy-native.mjs');
const configFile = join(directory, 'config.json');
const runsFile = join(directory, 'runs.jsonl');
writeFileSync(executable, FAKE_CLI);
const ownedAgentDirectories = new Set();
const envNames = ['ST_SUBSCRIPTIONS_AGY_PATH', 'ST_SUBSCRIPTIONS_AGY_INPUT_TOKENS', 'FAKE_NATIVE_CONFIG', 'FAKE_NATIVE_RUNS'];
const savedEnv = Object.fromEntries(envNames.map((key) => [key, process.env[key]]));
process.env.ST_SUBSCRIPTIONS_AGY_PATH = executable;
delete process.env.ST_SUBSCRIPTIONS_AGY_INPUT_TOKENS;
process.env.FAKE_NATIVE_CONFIG = configFile;
process.env.FAKE_NATIVE_RUNS = runsFile;

function configure(value = {}) { writeFileSync(configFile, JSON.stringify(value)); }
function runs() {
    return existsSync(runsFile) ? readFileSync(runsFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
}
function agent() {
    const name = `st-subscriptions-session-test-${randomUUID()}`;
    ownedAgentDirectories.add(join(chatWorkspace(), '.agents', 'agents', name));
    return { name };
}
const cliOptions = () => ({ model: 'gemini-3.1-pro-high', prompt: 'User: hi', timeoutMs: 5000, firstOutputMs: 2000, idleMs: 2000 });

test('property: activity after a terminal AGY result never creates a reusable checkpoint', async () => {
    const manager = isolatedRegistry();
    await check(fc.asyncProperty(fc.constantFrom('text', 'checkpoint', 'result'), fc.string({ minLength: 1, maxLength: 16 }), async (lateEvent, lateText) => {
        const identity = { sessionId: randomUUID(), workload: 'narrative', sessionEpoch: '0' };
        configure({ lateEvent, lateText });
        const out = await chat(INITIAL_MESSAGES, settingsFor(identity));
        assert.equal(out.res.statusCode, 200);
        assert.equal(manager.inspect(identity).state, 'invalid');
        assert.ok(!out.res.body.usage);
    }), { numRuns: 12, examples: [['text', 'late'], ['checkpoint', 'x'], ['result', 'x']] });
});

test.after(() => {
    for (const run of runs()) if (run.agent.startsWith('st-subscriptions-session-')) {
        ownedAgentDirectories.add(join(chatWorkspace(), '.agents', 'agents', run.agent));
    }
    for (const path of ownedAgentDirectories) rmSync(path, { recursive: true, force: true });
    __setGeminiSessionManagerForTests(null);
    for (const [key, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(directory, { recursive: true, force: true });
});

test('native driver resumes the same conversation and immutable spilled agent, ignoring replayed text', async () => {
    configure();
    const sessionAgent = agent();
    let firstText = '';
    const first = await runAgy({ ...cliOptions(), sessionAgent, agentSections: [{ heading: 'System', content: 'Frozen instructions.' }], onText: (text) => { firstText += text; return false; } });
    assert.equal(first.complete, true);
    assert.equal(first.stopped, false);
    assert.match(first.conversationId, /^native-/);
    assert.match(first.agentHash, /^[a-f0-9]{64}$/);
    assert.equal(first.lastStepIndex, 1);
    assert.equal(firstText, REPLIES[0]);
    const firstRun = runs().at(-1);
    assert.ok(!firstRun.args.includes('--conversation'));

    configure({ turn: 1, replay: true });
    const events = [];
    let resumedText = '';
    const resumed = await runAgy({
        ...cliOptions(), prompt: 'User: next', conversationId: first.conversationId,
        sessionAgent: { name: first.agentName, hash: first.agentHash }, previousStepIndex: first.lastStepIndex,
        agentSections: [{ heading: 'System', content: 'Must never replace frozen instructions.' }],
        onEvent: (event) => events.push(event), onText: (text) => { resumedText += text; return false; },
    });
    const secondRun = runs().at(-1);
    assert.equal(resumed.complete, true);
    assert.equal(resumed.conversationId, first.conversationId);
    assert.equal(resumed.agentHash, first.agentHash);
    assert.equal(resumed.lastStepIndex, 3);
    assert.equal(resumedText, REPLIES[1]);
    assert.equal(secondRun.args[secondRun.args.indexOf('--conversation') + 1], first.conversationId);
    assert.equal(secondRun.agentMd, firstRun.agentMd);
    assert.equal(secondRun.prompt, 'User: next');
    assert.ok(events.some((event) => event.event === 'result'));
});

test('native driver refuses a changed agent before spawning a resumed conversation', async () => {
    configure();
    const sessionAgent = agent();
    const first = await runAgy({ ...cliOptions(), sessionAgent, onText: () => false });
    const before = runs().length;
    writeFileSync(join(chatWorkspace(), '.agents', 'agents', sessionAgent.name, 'agent.md'), 'changed');
    await assert.rejects(runAgy({ ...cliOptions(), sessionAgent: { name: sessionAgent.name, hash: first.agentHash }, conversationId: first.conversationId, onText: () => false }), (error) => error.httpStatus === 409 && /missing or changed/.test(error.message));
    assert.equal(runs().length, before);
});

test('native driver rejects an unexpected resumed conversation ID before sending text', async () => {
    configure();
    const first = await runAgy({ ...cliOptions(), sessionAgent: agent(), onText: () => false });
    configure({ turn: 1, wrongId: true });
    let text = '';
    await assert.rejects(runAgy({
        ...cliOptions(), sessionAgent: { name: first.agentName, hash: first.agentHash },
        conversationId: first.conversationId, previousStepIndex: first.lastStepIndex,
        onText: (delta) => { text += delta; return false; },
    }), (error) => error.httpStatus === 409 && /conversation ID/.test(error.message));
    assert.equal(text, '');
});

test('native driver marks streamed and final-only stop matches incomplete', async () => {
    for (const resultOnly of [false, true]) {
        configure({ resultOnly });
        const result = await runAgy({ ...cliOptions(), sessionAgent: agent(), onText: () => true });
        assert.equal(result.stopped, true);
        assert.equal(result.complete, false);
    }
});

test('native driver rejects cancellation after partial output', async () => {
    configure({ hang: true });
    const controller = new AbortController();
    let text = '';
    await assert.rejects(runAgy({ ...cliOptions(), sessionAgent: agent(), signal: controller.signal, onText: (delta) => { text += delta; controller.abort(); return false; } }), isAbortError);
    assert.equal(text, 'Partial reply.');
});

test('native driver requires a terminal SUCCESS for a complete checkpoint', async () => {
    configure({ omitResult: true });
    const result = await runAgy({ ...cliOptions(), sessionAgent: agent(), onText: () => false });
    assert.equal(result.response, REPLIES[0]);
    assert.equal(result.complete, false);
});

test('native driver detects a terminal reply that disagrees with streamed text', async () => {
    configure({ finalResponse: 'The native transcript contains something different.' });
    let delivered = '';
    const result = await runAgy({ ...cliOptions(), sessionAgent: agent(), onText: (text) => { delivered += text; return false; } });
    assert.equal(delivered, REPLIES[0]);
    assert.equal(result.finalResponseMatches, false);
    assert.equal(result.complete, false);
});

test('native driver requires the terminal response field even after streamed text and SUCCESS', async () => {
    configure({ omitFinalResponse: true });
    let delivered = '';
    const result = await runAgy({ ...cliOptions(), sessionAgent: agent(), onText: (text) => { delivered += text; return false; } });
    assert.equal(delivered, REPLIES[0]);
    assert.equal(result.status, 'SUCCESS');
    assert.deepEqual(result.usage, SNAPSHOTS[0]);
    assert.equal(result.complete, false);
});

test('native driver accepts matching incremental text including Unicode and the final newline', async () => {
    const response = 'Café 👋\n';
    configure({ response, fragments: ['Caf', 'é ', '👋', '\n'] });
    let delivered = '';
    const result = await runAgy({ ...cliOptions(), sessionAgent: agent(), onText: (text) => { delivered += text; return false; } });
    assert.equal(delivered, response);
    assert.equal(result.response, response);
    assert.equal(result.finalResponseMatches, true);
    assert.equal(result.complete, true);
});

test('native driver preserves the upstream error when a failure has no conversation ID', async () => {
    configure({ emptyError: true });
    await assert.rejects(runAgy({ ...cliOptions(), sessionAgent: agent(), onText: () => false }), (error) => {
        assert.match(error.message, /Original upstream problem/);
        assert.notEqual(error.httpStatus, 409);
        return true;
    });
});

function responseWriter({ stream = false, stops = [] } = {}) {
    const res = {
        chunks: [], headers: {}, statusCode: 200, body: null, writableEnded: false,
        setHeader(key, value) { this.headers[key] = value; },
        flushHeaders() {},
        write(value) { this.chunks.push(String(value)); return true; },
        end() { this.writableEnded = true; },
        status(value) { this.statusCode = value; return this; },
        json(value) { this.body = value; this.writableEnded = true; },
    };
    const writer = new CompletionWriter({ res, stream, model: 'gemini-3.1-pro-high', stops });
    return { res, writer };
}

function streamPayloads(res) {
    return res.chunks.join('').split('\n\n').filter((chunk) => chunk.startsWith('data: ')).map((chunk) => {
        const data = chunk.slice(6);
        return data === '[DONE]' ? data : JSON.parse(data);
    });
}

const INITIAL_MESSAGES = [{ role: 'system', content: 'Stay in character.' }, { role: 'user', content: 'What about record 500?' }];
function settingsFor(identity, extra = {}) {
    return {
        stops: [], showReasoning: true,
        gemini: { backend: 'auto', sessionMode: 'adaptive', sessionId: identity.sessionId, workload: identity.workload, sessionEpoch: identity.sessionEpoch, sessionTtlMinutes: 360, ...extra },
    };
}

function isolatedRegistry() {
    const manager = new GeminiSessionManager({ directory: mkdtempSync(join(directory, 'registry-')) });
    __setGeminiSessionManagerForTests(manager);
    return manager;
}

async function chat(messages, settings, options = {}) {
    const out = responseWriter(options);
    if (options.prefill) out.writer.setPrefill(options.prefill);
    await runGeminiChat({ messages, model: options.model ?? 'gemini-3.1-pro-high', settings, writer: out.writer, signal: options.signal });
    return out;
}

test('native chat returns per-turn JSON/SSE usage and resumes across an unrelated workload', async () => {
    const manager = isolatedRegistry();
    const identity = { sessionId: randomUUID(), workload: 'narrative', sessionEpoch: '0' };
    const settings = settingsFor(identity);
    configure();
    const first = await chat(INITIAL_MESSAGES, settings);
    assert.equal(first.res.statusCode, 200);
    assert.equal(first.res.body.choices[0].message.content, REPLIES[0]);
    assert.deepEqual(first.res.body.usage, {
        prompt_tokens: 23176, completion_tokens: 68, total_tokens: 23244,
        prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 63 },
    });
    const firstState = manager.inspect(identity);
    assert.equal(firstState.state, 'ready');
    assert.deepEqual(firstState.cumulativeUsage, SNAPSHOTS[0]);
    const firstRun = runs().at(-1);

    const backgroundIdentity = { ...identity, workload: 'background:extract' };
    configure({ response: '["Alice","Bob","Charlie"]' });
    const background = await chat([{ role: 'user', content: 'Extract these NPC names into JSON: Alice, Bob, Charlie.' }], settingsFor(backgroundIdentity));
    assert.equal(background.res.statusCode, 200);
    assert.notEqual(manager.inspect(backgroundIdentity).conversationId, firstState.conversationId);
    assert.equal(manager.inspect(identity).conversationId, firstState.conversationId);

    const secondMessages = [...INITIAL_MESSAGES, { role: 'assistant', content: REPLIES[0] }, { role: 'user', content: 'What about record 501?' }];
    configure({ turn: 1, replay: true });
    const second = await chat(secondMessages, settings, { stream: true });
    const payloads = streamPayloads(second.res);
    assert.equal(payloads.at(-1), '[DONE]');
    assert.equal(payloads.map((entry) => entry?.choices?.[0]?.delta?.content ?? '').join(''), REPLIES[1]);
    assert.deepEqual(payloads.find((entry) => entry?.usage)?.usage, {
        prompt_tokens: 23455, completion_tokens: 56, total_tokens: 23511,
        prompt_tokens_details: { cached_tokens: 21127 }, completion_tokens_details: { reasoning_tokens: 51 },
    });
    const resumedRun = runs().at(-1);
    assert.equal(resumedRun.args[resumedRun.args.indexOf('--conversation') + 1], firstState.conversationId);
    assert.equal(resumedRun.agentMd, firstRun.agentMd);
    assert.match(resumedRun.prompt, /record 501/);
    assert.doesNotMatch(resumedRun.prompt, /record 500|Stay in character|First reply/);
    assert.deepEqual(manager.inspect(identity).cumulativeUsage, SNAPSHOTS[1]);

    const thirdMessages = [...secondMessages, { role: 'assistant', content: REPLIES[1] }, { role: 'user', content: 'What about record 502?' }];
    configure({ turn: 2, omitStepUsage: true });
    const third = await chat(thirdMessages, settings);
    assert.equal(third.res.statusCode, 200);
    assert.deepEqual(third.res.body.usage, {
        prompt_tokens: 23722, completion_tokens: 39, total_tokens: 23761,
        prompt_tokens_details: { cached_tokens: 21406 }, completion_tokens_details: { reasoning_tokens: 34 },
    });
    const thirdState = manager.inspect(identity);
    assert.equal(thirdState.conversationId, firstState.conversationId);
    assert.equal(thirdState.turnCount, 3);
    assert.deepEqual(thirdState.cumulativeUsage, SNAPSHOTS[2]);
});

test('Shared chat -> extension -> rewritten chat -> extension keeps one native ID and per-request cache accounting', async () => {
    const manager = isolatedRegistry();
    const identity = { sessionId: randomUUID(), workload: 'narrative', sessionEpoch: '0', sessionMode: 'shared' };
    const requests = [
        { workload: 'narrative', messages: INITIAL_MESSAGES, response: 'The door opens.' },
        { workload: 'extension', messages: [{ role: 'system', content: 'Return only JSON.' }, { role: 'user', content: 'Extract names: Alice, Bob, Charlie.' }], response: '["Alice","Bob","Charlie"]' },
        { workload: 'narrative', messages: [
            { role: 'system', content: 'Current world state: the door is closed again.' },
            { role: 'user', content: 'The previous temporary injection is gone.' },
            { role: 'assistant', content: 'Earlier edited reply.' },
            { role: 'user', content: 'Now inspect record 501.' },
        ], response: 'Record 501 describes the room.' },
        { workload: 'extension', messages: [{ role: 'system', content: 'Return only JSON.' }, { role: 'user', content: 'Extract the current room from this passage: a blue room.' }], response: '{"room":"blue"}' },
    ];
    const expectedUsage = [
        { prompt_tokens: 23187, completion_tokens: 93, total_tokens: 23280, prompt_tokens_details: { cached_tokens: 0 }, completion_tokens_details: { reasoning_tokens: 71 } },
        { prompt_tokens: 23521, completion_tokens: 120, total_tokens: 23641, prompt_tokens_details: { cached_tokens: 21138 }, completion_tokens_details: { reasoning_tokens: 86 } },
        { prompt_tokens: 23877, completion_tokens: 99, total_tokens: 23976, prompt_tokens_details: { cached_tokens: 21472 }, completion_tokens_details: { reasoning_tokens: 77 } },
        { prompt_tokens: 24217, completion_tokens: 114, total_tokens: 24331, prompt_tokens_details: { cached_tokens: 21828 }, completion_tokens_details: { reasoning_tokens: 80 } },
    ];
    let nativeId;
    let agentMd;
    for (const [turn, request] of requests.entries()) {
        configure({ snapshots: SHARED_SNAPSHOTS, turn, response: request.response, replay: turn > 0, omitStepUsage: turn === 2 });
        const settings = settingsFor({ ...identity, workload: request.workload }, {
            sessionMode: 'shared', sessionTtlMinutes: 30, sessionMaxTurns: 32,
        });
        // These are local output controls, not a different native runtime.
        settings.stops = request.workload === 'narrative' ? ['<story-end>'] : ['<json-end>'];
        const out = await chat(request.messages, settings, { stream: turn % 2 === 1, stops: settings.stops });
        assert.equal(out.res.statusCode, 200);
        const usage = out.res.body?.usage ?? streamPayloads(out.res).find((entry) => entry?.usage)?.usage;
        assert.deepEqual(usage, expectedUsage[turn]);
        assert.equal(out.writer.text, request.response);
        const state = manager.inspect(identity);
        assert.equal(state.state, 'ready');
        assert.equal(state.mode, 'shared');
        assert.equal(state.contextPolicy, 'request-snapshot');
        assert.equal(state.lastWorkload, request.workload);
        assert.equal(state.turnCount, turn + 1);
        assert.equal(state.lastAction, turn ? 'resume' : 'new');
        assert.equal(state.lastReason, turn ? 'shared_session' : 'new_session');
        assert.deepEqual(state.cumulativeUsage, SHARED_SNAPSHOTS[turn]);
        const run = runs().at(-1);
        for (const message of request.messages) assert.ok(run.prompt.includes(message.content), 'the entire current task reaches AGY');
        assert.match(run.prompt, /Earlier auxiliary tasks and outputs are not narrative events/);
        if (turn === 0) { nativeId = state.conversationId; agentMd = run.agentMd; }
        else {
            assert.equal(state.conversationId, nativeId);
            assert.equal(run.args[run.args.indexOf('--conversation') + 1], nativeId);
            assert.equal(run.agentMd, agentMd);
        }
        assert.doesNotMatch(run.agentMd, /Stay in character|Extract names|door is closed|current room/);
        assert.equal(manager.inspect({ ...identity, workload: 'another-extension' }).conversationId, nativeId);
        assert.equal(manager.inspect({ ...identity, sessionMode: undefined }), null);
    }
});

test('Shared explicit regeneration and runtime changes rebuild; oversized snapshots leave the last session intact', async () => {
    const manager = isolatedRegistry();
    const identity = { sessionId: randomUUID(), workload: 'narrative', sessionEpoch: '0', sessionMode: 'shared' };
    const settings = settingsFor(identity, { sessionMode: 'shared', sessionTtlMinutes: 30, sessionMaxTurns: 32 });
    configure();
    await chat(INITIAL_MESSAGES, settings);
    const initial = manager.inspect(identity);
    const beforeRuns = runs().length;
    const oversized = await chat([{ role: 'system', content: 'x'.repeat(185000) }, ...INITIAL_MESSAGES], settings);
    assert.equal(oversized.res.statusCode, 413);
    assert.match(oversized.res.body.error.message, /per-request input limit/);
    assert.equal(runs().length, beforeRuns);
    assert.deepEqual(manager.inspect(identity), initial);

    configure();
    await chat(INITIAL_MESSAGES, { ...settings, gemini: { ...settings.gemini, sessionReset: true } });
    const reset = manager.inspect(identity);
    assert.notEqual(reset.conversationId, initial.conversationId);
    assert.equal(reset.lastReason, 'requested_reset');
    assert.ok(!runs().at(-1).args.includes('--conversation'));

    configure();
    await chat(INITIAL_MESSAGES, { ...settings, gemini: { ...settings.gemini, effort: 'low' } });
    const changed = manager.inspect(identity);
    assert.notEqual(changed.conversationId, reset.conversationId);
    assert.equal(changed.lastReason, 'runtime_changed');
    assert.equal(changed.turnCount, 1);
});

test('adaptive native chat rebuilds when history changes; persistent mode returns a conflict before spawning', async () => {
    const manager = isolatedRegistry();
    const identity = { sessionId: randomUUID(), workload: 'narrative', sessionEpoch: '0' };
    configure();
    await chat(INITIAL_MESSAGES, settingsFor(identity));
    const beforeState = manager.inspect(identity);
    const edited = [
        { ...INITIAL_MESSAGES[0], content: 'A newly edited character definition.' },
        INITIAL_MESSAGES[1], { role: 'assistant', content: REPLIES[0] }, { role: 'user', content: 'Next?' },
    ];
    const beforeRuns = runs().length;
    const conflict = await chat(edited, settingsFor(identity, { sessionMode: 'persistent' }));
    assert.equal(conflict.res.statusCode, 409);
    assert.match(conflict.res.body.error.message, /cannot resume/);
    assert.equal(runs().length, beforeRuns);
    assert.equal(manager.inspect(identity).conversationId, beforeState.conversationId);

    configure();
    const rebuilt = await chat(edited, settingsFor(identity));
    assert.equal(rebuilt.res.statusCode, 200);
    const rebuiltState = manager.inspect(identity);
    assert.notEqual(rebuiltState.conversationId, beforeState.conversationId);
    assert.notEqual(rebuiltState.agentName, beforeState.agentName);
    assert.ok(!runs().at(-1).args.includes('--conversation'));
    assert.match(runs().at(-1).prompt, /newly edited character definition/);
});

test('a server stop invalidates the native checkpoint and the next turn starts a new conversation', async () => {
    const manager = isolatedRegistry();
    const identity = { sessionId: randomUUID(), workload: 'narrative', sessionEpoch: '0' };
    const settings = settingsFor(identity);
    configure();
    await chat(INITIAL_MESSAGES, settings);
    const firstId = manager.inspect(identity).conversationId;
    const next = [...INITIAL_MESSAGES, { role: 'assistant', content: REPLIES[0] }, { role: 'user', content: 'Next?' }];
    configure({ turn: 1, response: 'Visible<STOP>hidden from ST' });
    const stopped = await chat(next, settings, { stream: true, stops: ['<STOP>'] });
    assert.equal(stopped.writer.text, 'Visible');
    assert.equal(stopped.writer.stopMatched, true);
    assert.notEqual(manager.inspect(identity)?.state, 'ready');
    assert.ok(!streamPayloads(stopped.res).some((entry) => entry?.usage), 'interrupted turn must not report conversation usage as completed usage');

    configure();
    const afterStop = [...next, { role: 'assistant', content: 'Visible' }, { role: 'user', content: 'Continue after the stop.' }];
    const fresh = await chat(afterStop, settings);
    assert.equal(fresh.res.statusCode, 200);
    assert.notEqual(manager.inspect(identity).conversationId, firstId);
    assert.ok(!runs().at(-1).args.includes('--conversation'));
});

test('a stripped prefill and a missing terminal result never create reusable native checkpoints', async () => {
    const manager = isolatedRegistry();
    for (const scenario of ['prefill', 'missing-result']) {
        const identity = { sessionId: randomUUID(), workload: 'narrative', sessionEpoch: '0' };
        const prefilling = scenario === 'prefill';
        const messages = prefilling ? [...INITIAL_MESSAGES, { role: 'assistant', content: 'First reply.' }] : INITIAL_MESSAGES;
        configure(prefilling ? { response: 'First reply. Additional text.' } : { omitResult: true });
        const out = await chat(messages, settingsFor(identity), prefilling ? { prefill: 'First reply.' } : {});
        assert.equal(out.res.statusCode, 200);
        assert.notEqual(manager.inspect(identity)?.state, 'ready');
        if (prefilling) {
            assert.equal(out.writer.strippedPrefill, true);
            assert.equal(out.writer.text, ' Additional text.');
        }
    }
});

test('cancelling a native chat after partial text invalidates its checkpoint', async () => {
    const manager = isolatedRegistry();
    const identity = { sessionId: randomUUID(), workload: 'narrative', sessionEpoch: '0' };
    configure({ hang: true });
    const controller = new AbortController();
    const out = responseWriter({ stream: true });
    const pushText = out.writer.pushText.bind(out.writer);
    out.writer.pushText = (text) => { const stop = pushText(text); controller.abort(); return stop; };
    await runGeminiChat({ messages: INITIAL_MESSAGES, model: 'gemini-3.1-pro-high', settings: settingsFor(identity), writer: out.writer, signal: controller.signal });
    assert.equal(out.writer.text, 'Partial reply.');
    assert.notEqual(manager.inspect(identity)?.state, 'ready');
});

test('native chat requires explicit session and workload identity before starting AGY', async () => {
    isolatedRegistry();
    configure();
    const before = runs().length;
    for (const identity of [{ sessionId: 'chat', workload: 'unspecified' }, { workload: 'narrative' }]) {
        const out = await chat(INITIAL_MESSAGES, settingsFor(identity));
        assert.equal(out.res.statusCode, 400);
        assert.ok(out.res.body.error);
    }
    assert.equal(runs().length, before);
});

test('native chat refuses context that would be truncated before creating an AGY conversation', async () => {
    isolatedRegistry();
    const identity = { sessionId: randomUUID(), workload: 'narrative', sessionEpoch: '0' };
    configure();
    const before = runs().length;
    const out = await chat([{ role: 'user', content: 'x'.repeat(800000) }], settingsFor(identity));
    assert.equal(out.res.statusCode, 413);
    assert.equal(runs().length, before);
});

test('a terminal reply mismatch is delivered without retaining an incorrect native transcript', async () => {
    const manager = isolatedRegistry();
    const identity = { sessionId: randomUUID(), workload: 'narrative', sessionEpoch: '0' };
    configure({ finalResponse: 'The native transcript contains something different.' });
    const out = await chat(INITIAL_MESSAGES, settingsFor(identity));
    assert.equal(out.res.body.choices[0].message.content, REPLIES[0]);
    assert.notEqual(manager.inspect(identity)?.state, 'ready');
    assert.equal(manager.inspect(identity)?.lastReason, 'terminal_response_changed');
    assert.equal(out.res.body.usage, undefined);
});

test('a SUCCESS without terminal response text is delivered but never retained as a native checkpoint', async () => {
    const manager = isolatedRegistry();
    const identity = { sessionId: randomUUID(), workload: 'narrative', sessionEpoch: '0' };
    configure({ omitFinalResponse: true });
    const out = await chat(INITIAL_MESSAGES, settingsFor(identity));
    assert.equal(out.res.statusCode, 200);
    assert.equal(out.res.body.choices[0].message.content, REPLIES[0]);
    assert.notEqual(manager.inspect(identity)?.state, 'ready');
    assert.equal(manager.inspect(identity)?.lastReason, 'incomplete_result');
    assert.equal(out.res.body.usage, undefined);

    const stateless = await chat(INITIAL_MESSAGES, settingsFor(identity, { sessionMode: 'stateless' }));
    assert.equal(stateless.res.statusCode, 200);
    assert.equal(stateless.res.body.choices[0].message.content, REPLIES[0]);
    assert.ok(!runs().at(-1).args.includes('--conversation'));
});

test('stateless routing keeps full prompts and legacy usage without altering a saved native session', async () => {
    const manager = isolatedRegistry();
    const identity = { sessionId: randomUUID(), workload: 'narrative', sessionEpoch: '0' };
    configure();
    await chat(INITIAL_MESSAGES, settingsFor(identity));
    const saved = manager.inspect(identity);
    const messages = [...INITIAL_MESSAGES, { role: 'assistant', content: REPLIES[0] }, { role: 'user', content: 'Next?' }];
    for (let index = 0; index < 2; index++) {
        configure();
        const out = await chat(messages, settingsFor(identity, { sessionMode: 'stateless' }));
        const run = runs().at(-1);
        assert.equal(out.res.statusCode, 200);
        assert.ok(!run.args.includes('--conversation'));
        assert.equal(run.agent, 'st-subscriptions-chat');
        assert.match(run.prompt, /Stay in character/);
        assert.match(run.prompt, /record 500/);
        assert.match(run.prompt, /First reply/);
        assert.deepEqual(out.res.body.usage, {
            prompt_tokens: 23176, completion_tokens: 68, total_tokens: 23244,
            completion_tokens_details: { reasoning_tokens: 63 },
        });
    }
    assert.deepEqual(manager.inspect(identity), saved);
});

test('a queued request folds the same immutable snapshot that the session registry checkpoints', async () => {
    const manager = isolatedRegistry();
    const identity = { sessionId: randomUUID(), workload: 'narrative', sessionEpoch: '0' };
    const withSession = manager.withSession.bind(manager);
    let unblock;
    const gate = new Promise((resolve) => { unblock = resolve; });
    let entered;
    const holding = new Promise((resolve) => { entered = resolve; });
    const blocker = withSession({ identity, fingerprint: 'blocker', messages: INITIAL_MESSAGES }, async () => {
        entered();
        await gate;
    });
    await holding;

    let submitted;
    const snapshotTaken = new Promise((resolve) => { submitted = resolve; });
    manager.withSession = (options, callback) => {
        const pending = withSession(options, callback);
        submitted(); // withSession snapshots synchronously before its first queue wait.
        return pending;
    };
    configure();
    const requestMessages = INITIAL_MESSAGES.map((message) => ({ ...message }));
    const pendingChat = chat(requestMessages, settingsFor(identity));
    await snapshotTaken;
    requestMessages[1].content = 'MUTATED while the request was waiting';
    unblock();
    await blocker;
    const result = await pendingChat;
    assert.equal(result.res.statusCode, 200);
    assert.match(runs().at(-1).prompt, /record 500/);
    assert.doesNotMatch(runs().at(-1).prompt, /MUTATED/);
    const savedId = manager.inspect(identity).conversationId;

    configure({ turn: 1 });
    const continued = [...INITIAL_MESSAGES, { role: 'assistant', content: REPLIES[0] }, { role: 'user', content: 'Next?' }];
    const resumed = await chat(continued, settingsFor(identity));
    assert.equal(resumed.res.statusCode, 200);
    assert.equal(manager.inspect(identity).conversationId, savedId);
    assert.equal(runs().at(-1).args[runs().at(-1).args.indexOf('--conversation') + 1], savedId);
});


test('Shared Pool real CLI fixture alternates three resolved models and retains independent cache counters', async () => {
    const manager = isolatedRegistry();
    const identity = { sessionId: randomUUID(), workload: 'narrative', sessionEpoch: '0', sessionMode: 'shared', sessionPool: true };
    const first = new Map(), turns = new Map();
    const models = ['gemini-3.1-pro-high', 'gemini-3.8-flash-low', 'gemini-3.1-pro-high', 'gemini-3.7-flash-medium', 'gemini-3.8-flash-low', 'gemini-3.1-pro-high'];
    for (const [i, model] of models.entries()) {
        const turn = turns.get(model) ?? 0;
        turns.set(model, turn + 1);
        const input = [{ role: 'system', content: 'State ' + i }, { role: 'user', content: 'Task ' + i }];
        configure({ turn, response: 'Result ' + i, omitStepUsage: true });
        const out = await chat(input, settingsFor({ ...identity, workload: i % 2 ? 'extension' : 'narrative' },
            { sessionMode: 'shared', sessionPool: true, sessionTtlMinutes: 30, sessionMaxTurns: 32 }), { model });
        assert.equal(out.res.statusCode, 200);
        const lane = manager.inspect(identity).lanes.find(l => l.model === model);
        assert.equal(lane.turnCount, turn + 1);
        assert.equal(lane.contextPolicy, 'request-snapshot');
        assert.equal(lane.lastAction, turn ? 'resume' : 'new');
        assert.deepEqual(lane.cumulativeUsage, SNAPSHOTS[turn]);
        assert.equal(out.res.body.usage.prompt_tokens_details.cached_tokens, SNAPSHOTS[turn].cache_read_tokens - (SNAPSHOTS[turn - 1]?.cache_read_tokens ?? 0));
        const run = runs().at(-1);
        assert.equal(run.args[run.args.indexOf('--model') + 1], model);
        assert.ok(run.prompt.includes('State ' + i));
        assert.ok(run.prompt.includes('Task ' + i));
        if (!turn) {
            assert.ok(!run.args.includes('--conversation'));
            first.set(model, lane);
        } else {
            assert.equal(lane.conversationId, first.get(model).conversationId);
            assert.equal(run.args[run.args.indexOf('--conversation') + 1], first.get(model).conversationId);
            assert.equal(lane.agentName, first.get(model).agentName);
        }
    }
    assert.equal(manager.inspect(identity).lanes.length, 3);
    assert.equal(new Set([...first.values()].map(l => l.conversationId)).size, 3);
});


test('completed checkpoint returns the reply but invalidates exact-history reuse, not Shared Snapshot', async () => {
    const manager = isolatedRegistry();
    const checkpoint = { input_tokens: 10000, output_tokens: 30, thinking_tokens: 29, cache_read_tokens: 0, total_tokens: 10030 };
    const exact = { sessionId: randomUUID(), workload: 'narrative', sessionEpoch: '0' };
    configure({ beforeCheckpoint: checkpoint });
    const first = await chat(INITIAL_MESSAGES, settingsFor(exact));
    assert.equal(first.res.statusCode, 200);
    assert.equal(first.writer.text, REPLIES[0]);
    assert.equal(first.res.body.usage.prompt_tokens, SNAPSHOTS[0].input_tokens);
    assert.equal(manager.inspect(exact).state, 'invalid');
    assert.equal(manager.inspect(exact).lastReason, 'native_checkpoint_observed');
    configure();
    const next = [...INITIAL_MESSAGES, { role: 'assistant', content: REPLIES[0] }, { role: 'user', content: 'Continue.' }];
    const second = await chat(next, settingsFor(exact));
    assert.equal(second.res.statusCode, 200);
    assert.ok(!runs().at(-1).args.includes('--conversation'));
    assert.equal(manager.inspect(exact).state, 'ready');

    const shared = { sessionId: randomUUID(), workload: 'narrative', sessionEpoch: '0', sessionMode: 'shared' };
    configure({ beforeCheckpoint: checkpoint });
    const snapshot = await chat(INITIAL_MESSAGES, settingsFor(shared, { sessionMode: 'shared' }));
    assert.equal(snapshot.res.statusCode, 200);
    assert.equal(manager.inspect(shared).state, 'ready', 'complete snapshot does not rely on exact old history');
});


test('opt-in pooled verified narrative uses only a compatible new user turn and invalidates after a native checkpoint', async()=>{
    const manager=isolatedRegistry();
    const identity={sessionId:randomUUID(),workload:'narrative',sessionEpoch:'0',sessionMode:'shared',sessionPool:true};
    const settings=settingsFor(identity,{sessionMode:'shared',sessionPool:true,exactNarrative:true});
    const lane=()=>manager.inspect(identity).lanes.find(l=>l.contextPolicy==='verified-narrative-append');
    configure();
    const first=await chat(INITIAL_MESSAGES,settings);
    assert.equal(first.res.statusCode,200);
    const before=lane();
    assert.equal(before.state,'ready');
    assert.doesNotMatch(runs().at(-1).prompt,/Earlier auxiliary tasks and outputs/);
    const next=[...INITIAL_MESSAGES,{role:'assistant',content:REPLIES[0]},{role:'user',content:'Check record 501.'}];
    configure({turn:1,replay:true});
    const second=await chat(next,settings);
    assert.equal(second.res.statusCode,200);
    assert.equal(lane().conversationId,before.conversationId);
    assert.equal(lane().lastReason,'append_only');
    assert.match(runs().at(-1).prompt,/record 501/);
    assert.doesNotMatch(runs().at(-1).prompt,/record 500|Stay in character|First reply/);
    const checkpoint={input_tokens:10000,output_tokens:30,thinking_tokens:29,cache_read_tokens:0,total_tokens:10030};
    configure({turn:2,beforeCheckpoint:checkpoint});
    const third=await chat([...next,{role:'assistant',content:REPLIES[1]},{role:'user',content:'Next.'}],settings);
    assert.equal(third.res.statusCode,200);
    assert.equal(lane().state,'invalid');
    assert.equal(lane().lastReason,'native_checkpoint_observed');
});


test('restarted Shared Pool rebuilds only its missing agent lane before provider work', async () => {
    const manager = isolatedRegistry();
    const identity = { sessionId: randomUUID(), workload: 'narrative', sessionEpoch: '0',
        sessionMode: 'shared', sessionPool: true };
    const settings = settingsFor(identity, { sessionMode: 'shared', sessionPool: true });
    configure();
    assert.equal((await chat(INITIAL_MESSAGES, settings)).res.statusCode, 200);
    const before = manager.inspect(identity).lanes[0];
    const siblingIdentity = { ...identity, workload: 'extension' };
    configure({ response: 'Extraction result.' });
    assert.equal((await chat([{ role: 'user', content: 'Extract names.' }],
        settingsFor(siblingIdentity, { sessionMode: 'shared', sessionPool: true }),
        { model: 'gemini-3.8-flash-low' })).res.statusCode, 200);
    const sibling = manager.inspect(identity).lanes.find(l => l.conversationId !== before.conversationId);
    assert.ok(sibling);
    rmSync(join(chatWorkspace(), '.agents', 'agents', before.agentName, 'agent.md'));
    const restarted = new GeminiSessionManager({ directory: manager.directory });
    __setGeminiSessionManagerForTests(restarted);
    const next = [...INITIAL_MESSAGES, { role: 'assistant', content: REPLIES[0] },
        { role: 'user', content: 'Continue after restart.' }];
    const count = runs().length;
    configure();
    const result = await chat(next, settings);
    assert.equal(result.res.statusCode, 200);
    assert.equal(runs().length, count + 1, 'no failed resume or extra inference');
    const run = runs().at(-1);
    assert.ok(!run.args.includes('--conversation'));
    assert.match(run.prompt, /Stay in character/);
    assert.match(run.prompt, /First reply/);
    assert.match(run.prompt, /Continue after restart/);
    const lanes = restarted.inspect(identity).lanes;
    const after = lanes.find(l => l.model === before.model);
    assert.notEqual(after.conversationId, before.conversationId);
    assert.equal(after.lastReason, 'session_agent_missing_or_changed');
    assert.equal(after.turnCount, 1);
    assert.equal(lanes.find(l => l.conversationId === sibling.conversationId).turnCount, sibling.turnCount);
});

test('verified narrative result-only success without fresh DONE generation is delivered but cannot authorize reuse', async () => {
    const manager = isolatedRegistry();
    const identity = { sessionId: randomUUID(), workload: 'narrative', sessionEpoch: '0',
        sessionMode: 'shared', sessionPool: true };
    const settings = settingsFor(identity, { sessionMode: 'shared', sessionPool: true, exactNarrative: true });
    configure();
    assert.equal((await chat(INITIAL_MESSAGES, settings)).res.statusCode, 200);
    const before = manager.inspect(identity).lanes[0];
    const next = [...INITIAL_MESSAGES, { role: 'assistant', content: REPLIES[0] },
        { role: 'user', content: 'Continue.' }];
    configure({ turn: 1, resultOnly: true, replay: true });
    const second = await chat(next, settings);
    assert.equal(second.res.statusCode, 200);
    assert.equal(second.writer.text, REPLIES[1]);
    assert.equal(manager.inspect(identity).lanes[0].state, 'invalid');
    assert.equal(manager.inspect(identity).lanes[0].lastReason, 'native_step_unverified');
    configure();
    const third = await chat([...next, { role: 'assistant', content: REPLIES[1] },
        { role: 'user', content: 'Rebuild.' }], settings);
    assert.equal(third.res.statusCode, 200);
    assert.notEqual(manager.inspect(identity).lanes[0].conversationId, before.conversationId);
    assert.ok(!runs().at(-1).args.includes('--conversation'));
});


test('verified narrative rebuild with a modified agent never sends only the compatible suffix', async () => {
    const manager = isolatedRegistry();
    const identity = { sessionId: randomUUID(), workload: 'narrative', sessionEpoch: '0',
        sessionMode: 'shared', sessionPool: true };
    const settings = settingsFor(identity, { sessionMode: 'shared', sessionPool: true, exactNarrative: true });
    configure();
    assert.equal((await chat(INITIAL_MESSAGES, settings)).res.statusCode, 200);
    const before = manager.inspect(identity).lanes[0];
    const agentFile = join(chatWorkspace(), '.agents', 'agents', before.agentName, 'agent.md');
    writeFileSync(agentFile, 'Modified immutable agent.');
    const next = [...INITIAL_MESSAGES, { role: 'assistant', content: REPLIES[0] },
        { role: 'user', content: 'Fresh complete request.' }];
    configure();
    const count = runs().length;
    const out = await chat(next, settings);
    assert.equal(out.res.statusCode, 200);
    assert.equal(runs().length, count + 1);
    const run = runs().at(-1);
    assert.ok(!run.args.includes('--conversation'));
    assert.match(run.prompt, /Stay in character/);
    assert.match(run.prompt, /First reply/);
    assert.match(run.prompt, /Fresh complete request/);
    assert.doesNotMatch(run.prompt, /Earlier auxiliary tasks and outputs/);
    assert.equal(readFileSync(agentFile, 'utf8'), 'Modified immutable agent.');
    const after = manager.inspect(identity).lanes[0];
    assert.notEqual(after.agentName, before.agentName);
    assert.notEqual(after.conversationId, before.conversationId);
    assert.equal(after.lastReason, 'session_agent_missing_or_changed');
    assert.equal(after.turnCount, 1);
    assert.ok(after.submittedBytes > Buffer.byteLength(next.at(-1).content, 'utf8'));
});


// Keep the subscription fixture independent of a developer's real agy
// settings.json. HOME/USERPROFILE are restored even on assertion failure.
async function withSubscriptionFixture(run) {
    const home=mkdtempSync(join(directory,'subscription-home-'));
    const previous={HOME:process.env.HOME,USERPROFILE:process.env.USERPROFILE};
    process.env.HOME=home;
    process.env.USERPROFILE=home;
    try { return await run(); }
    finally {
        for(const [key,value] of Object.entries(previous)){
            if(value===undefined)delete process.env[key];else process.env[key]=value;
        }
    }
}

test('partitioned narrative bootstraps a large canonical request, retains the exact agent, rebuilds on memory changes', async()=>{
    await withSubscriptionFixture(async()=>{
        const manager=isolatedRegistry();
        const identity={sessionId:randomUUID(),workload:'narrative',sessionEpoch:'0',sessionMode:'shared',sessionPool:true};
        const settings=settingsFor(identity,{backend:'subscription',sessionMode:'shared',sessionPool:true,partitionedSnapshot:true});
        const lane=()=>manager.inspect(identity).lanes.find(l=>l.contextPolicy==='partitioned-snapshot');
        const leading='Stable rule: alpha. '+'a'.repeat(65000)+' Old memory marker.';
        const history='History marker. '+'h'.repeat(125000);
        const first=[{role:'system',content:leading},{role:'user',content:history},{role:'assistant',content:'Previous narration.'},
            {role:'system',content:'Current post-history marker.'},{role:'user',content:'New turn.'}];
        configure();
        assert.equal((await chat(first,settings)).res.statusCode,200);
        const before=lane(), firstRun=runs().at(-1);
        assert.equal(before.state,'ready');
        assert.match(firstRun.agentMd,/Stable rule: alpha/);
        assert.match(firstRun.agentMd,/Old memory marker/);
        assert.doesNotMatch(firstRun.agentMd,/History marker|Current post-history marker|New turn/);
        assert.doesNotMatch(firstRun.prompt,/Stable rule: alpha|Old memory marker/);
        assert.match(firstRun.prompt,/History marker/);
        assert.match(firstRun.prompt,/<post_history_instructions>\nCurrent post-history marker/);
        assert.match(firstRun.prompt,/User: New turn/);
        assert.ok(Buffer.byteLength(firstRun.prompt)<=180000);
        assert.ok(Buffer.byteLength(firstRun.agentMd)+Buffer.byteLength(firstRun.prompt)<=720000);
        const second=[...first,{role:'assistant',content:REPLIES[0]},{role:'system',content:'Changed current state.'},{role:'user',content:'Next turn.'}];
        configure({turn:1,replay:true});
        assert.equal((await chat(second,settings)).res.statusCode,200);
        assert.equal(lane().conversationId,before.conversationId);
        assert.equal(lane().lastReason,'partitioned_snapshot');
        assert.equal(runs().at(-1).agentMd,firstRun.agentMd);
        assert.match(runs().at(-1).prompt,/Changed current state/);
        assert.doesNotMatch(runs().at(-1).prompt,/Stable rule: alpha/);
        // Same-runtime auxiliary work must not borrow the partitioned agent.
        const aux={...identity,workload:'extension'};
        configure({response:'Extracted.'});
        assert.equal((await chat([{role:'user',content:'Extract names.'}],settingsFor(aux,{backend:'subscription',sessionMode:'shared',sessionPool:true}))).res.statusCode,200);
        const sibling=manager.inspect(identity).lanes.find(l=>l.contextPolicy==='request-snapshot');
        assert.ok(sibling);
        assert.doesNotMatch(runs().at(-1).agentMd,/Old memory marker/);
        const consolidated=[{role:'system',content:leading.replace('Old memory marker.','New arc marker.')},
            {role:'user',content:'Recent user action.'},{role:'assistant',content:REPLIES[1]},
            {role:'system',content:'Revised current state.'},{role:'user',content:'After consolidation.'}];
        configure();
        assert.equal((await chat(consolidated,settings)).res.statusCode,200);
        const after=lane(), rebuilt=runs().at(-1);
        assert.notEqual(after.conversationId,before.conversationId);
        assert.equal(after.lastReason,'leading_system_changed');
        assert.equal(after.turnCount,1);
        assert.match(rebuilt.agentMd,/New arc marker/);
        assert.doesNotMatch(rebuilt.agentMd,/Old memory marker/);
        assert.doesNotMatch(rebuilt.prompt,/Old memory marker|History marker/);
        assert.match(rebuilt.prompt,/Revised current state/);
        assert.equal(manager.inspect(identity).lanes.find(l=>l.conversationId===sibling.conversationId).turnCount,sibling.turnCount);
    });
});

test('partitioned agent identity and positive bootstrap load evidence are mandatory, with no automatic retry', async()=>{
    await withSubscriptionFixture(async()=>{
        for(const fixture of [{wrongAgentIdentity:true},{omitAgentIdentity:true},{unknownAgentLog:true}]){
            const manager=isolatedRegistry();
            const identity={sessionId:randomUUID(),workload:'narrative',sessionEpoch:'0',sessionMode:'shared',sessionPool:true};
            const settings=settingsFor(identity,{backend:'subscription',sessionMode:'shared',sessionPool:true,partitionedSnapshot:true});
            configure(fixture);
            const count=runs().length;
            const result=await chat(INITIAL_MESSAGES,settings);
            assert.equal(result.res.statusCode,502);
            assert.equal(runs().length,count+1);
            assert.equal(manager.inspect(identity).lanes[0].state,'invalid');
            assert.equal(result.writer.text,'');
        }
    });
});

test('explicit partitioned intent rejects incompatible billing/mode before invoking any provider',async()=>{
    const identity={sessionId:randomUUID(),workload:'narrative',sessionEpoch:'0'};
    const count=runs().length;
    for(const patch of [{backend:'auto'},{backend:'api'},{sessionMode:'adaptive'},{sessionPool:false},
        {workload:'extension'},{exactNarrative:true}]){
        const result=await chat(INITIAL_MESSAGES,settingsFor(identity,{backend:'subscription',sessionMode:'shared',
            sessionPool:true,partitionedSnapshot:true,...patch}));
        assert.equal(result.res.statusCode,400);
    }
    assert.equal(runs().length,count);
});
