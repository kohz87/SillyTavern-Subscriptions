// B2 append lane tests. Pure planner cases, then a turn sequence through a fake agy that records each
// invocation (args + stdin) and keeps per-conversation step counters, like agy's resumed conversations.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { planAppendTurn, splitForLane, runAppendTurn, _laneFor, _resetLanes, _checkpointsRoot, _siblingsFor, B2_LIMITS, B2_AGENT_PREFIX } from '../lib/gemini/append-lane.js';
import { runtimeDir } from '../lib/common/runtime.js';
import { chatWorkspace } from '../lib/gemini/agy.js';
import { runGeminiChat } from '../lib/gemini/chat.js';
import { extractRequestSettings } from '../lib/settings.js';
import { loadSettings, injectRequestSettings, createGeminiSessionNonce, DEFAULT_BASE } from '../index.js';

const SYS = { role: 'system', content: 'Narrator rules.\n\nLore: the harbor.' };
const turn1 = [SYS, { role: 'user', content: 'Hi.' }, { role: 'assistant', content: 'Greetings.\n\n<Changes>\n+ met\n</Changes>' },
    { role: 'user', content: 'Look around.\n\n[STATE 1]' }];
// What ST sends next: previous user message without the injected state, the delivered reply, a new tail.
const next = (prev, reply, user, state, { strip } = {}) => {
    const plainPrev = prev.slice(0, -1).map((m) => (strip && m.role === 'assistant' && m.content.includes(strip) ? { ...m, content: m.content.split(strip)[0].trimEnd() } : m));
    const lastUser = prev.at(-1).content.split('\n\n[STATE')[0];
    return [...plainPrev, { role: 'user', content: lastUser }, { role: 'assistant', content: reply }, { role: 'user', content: user + '\n\n[STATE ' + state + ']' }];
};
const laneFrom = (messages, reply, extra = {}) => {
    const p = splitForLane(messages);
    return {
        model: 'm', effort: null, lead: p.lead, turns: 0, lastAt: Date.now(), lastPromptTokens: 1000, lastOutputTokens: 100,
        native: [...p.history.map((x) => ({ ...x, origin: 'base' })), ...p.tail.map((x) => ({ ...x, origin: 'tail' })), { role: 'assistant', text: reply, origin: 'reply' }],
        ...extra,
    };
};

test('B2 planner: a normal turn that appends the delivered reply resumes', () => {
    const lane = laneFrom(turn1, 'Reply one.');
    const t2 = next(turn1, 'Reply one.', 'Walk on.', 2);
    const plan = planAppendTurn(lane, { messages: t2, turn: 'normal', model: 'm' });
    assert.equal(plan.action, 'resume');
    assert.deepEqual(plan.parts.tail.map((m) => m.text), ['Walk on.\n\n[STATE 2]']);
});

test('B2 planner: an older reply stripped of its <Changes> block is tolerated', () => {
    const lane = laneFrom(turn1, 'Reply one.');
    const t2 = next(turn1, 'Reply one.', 'Walk on.', 2, { strip: '<Changes>' });
    assert.equal(planAppendTurn(lane, { messages: t2, turn: 'normal', model: 'm' }).action, 'resume');
});

test('B2 planner: hand edits to a reply or to the previous message start fresh', () => {
    const lane = laneFrom(turn1, 'The tide rose. The gulls cried.');
    const t2 = next(turn1, 'The tide rose. The gulls cried.', 'Walk on.', 2);
    const trimmedReply = t2.map((m, i) => (i === 4 ? { ...m, content: 'The tide rose.' } : m));
    assert.equal(planAppendTurn(lane, { messages: trimmedReply, turn: 'normal', model: 'm' }).reason, 'history-changed@3', 'a trimmed reply is an edit');
    const cutUser = t2.map((m, i) => (i === 3 ? { ...m, content: 'Look' } : m));
    assert.equal(planAppendTurn(lane, { messages: cutUser, turn: 'normal', model: 'm' }).reason, 'history-changed@2', 'a truncated message is an edit');
    const hiddenComment = laneFrom(turn1, 'The tide rose.\n<!-- STORY_SUITE_V2\n+ tide\n-->');
    const t2b = next(turn1, 'The tide rose.', 'Walk on.', 2);
    assert.equal(planAppendTurn(hiddenComment, { messages: t2b, turn: 'normal', model: 'm' }).action, 'resume', 'a hidden comment block strip is tolerated');
});

test('B2 planner: fresh on changed system prompt, edited user message, swipe, continue, gap, turns, budget, model', () => {
    const lane = laneFrom(turn1, 'Reply one.');
    const t2 = next(turn1, 'Reply one.', 'Walk on.', 2);
    const plan = (messages, opts = {}, l = lane) => planAppendTurn(l, { messages, turn: 'normal', model: 'm', ...opts });
    assert.equal(plan([{ role: 'system', content: 'Narrator rules.\n\nLore: the harbor. Memory added.' }, ...t2.slice(1)]).reason, 'lead-changed');
    const edited = t2.map((m, i) => (i === 1 ? { ...m, content: 'Hi' } : m));
    assert.equal(plan(edited).reason, 'history-changed@0', 'an original user message must be byte-identical');
    const swipe = planAppendTurn(lane, { messages: t2, turn: 'swipe', model: 'm' });
    assert.equal(swipe.reason, 'swipe');
    assert.equal(swipe.laneable, true, 'a swipe becomes the new lane base');
    const cont = planAppendTurn(lane, { messages: [...t2.slice(0, -1), { role: 'assistant', content: 'Reply one. And' }], turn: 'continue', model: 'm' });
    assert.equal(cont.laneable, false);
    assert.equal(plan(t2, { now: Date.now() + B2_LIMITS.maxGapMs + 1000 }).reason, 'gap');
    assert.equal(plan(t2, {}, { ...lane, turns: B2_LIMITS.maxTurns }).reason, 'max-turns');
    assert.equal(plan(t2, {}, { ...lane, lastPromptTokens: B2_LIMITS.maxPromptTokens }).reason, 'budget');
    assert.equal(plan(t2, { model: 'other' }).reason, 'model-changed');
    assert.equal(plan(t2, {}, null).reason, 'no-lane');
    const wrongReply = next(turn1, 'A different reply.', 'Walk on.', 2);
    assert.match(plan(wrongReply).reason, /^history-changed@/);
});

// ── Fake agy ──
const FAKE = String.raw`
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('1.5.26'); process.exit(0); }
if (args[0] === 'models') { console.log('gemini-3.8-flash-high\tGemini 3.8 Flash (High)'); process.exit(0); }
const opt = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const prompt = readFileSync(0, 'utf8');
const conv = opt('--conversation') ?? 'conv-' + randomUUID().slice(0, 8);
// Like agy: the conversation lives in ~/.gemini/antigravity-cli/conversations/<id>.db (+ -wal, -shm).
// FAKE_B2_SHADOW=1 keeps the real state elsewhere, as if agy ignored a restored file.
const convDir = join(process.env.HOME, '.gemini', 'antigravity-cli', 'conversations');
mkdirSync(convDir, { recursive: true });
const dbFile = join(convDir, conv + '.db');
const stateFile = process.env.FAKE_B2_SHADOW === '1' ? join(process.env.FAKE_B2_DIR, conv + '.shadow') : dbFile;
const empty = { steps: -1, turns: 0, cum: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 } };
const st = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : existsSync(dbFile) ? JSON.parse(readFileSync(dbFile, 'utf8')) : empty;
const log = opt('--log-file');
if (log) writeFileSync(log, 'I conversation_manager.go:983] Starting new conversation (agent=true, agentView=false)\n');
const resumed = !!opt('--conversation');
st.turns += 1;
const callNo = existsSync(process.env.FAKE_B2_LOG) ? readFileSync(process.env.FAKE_B2_LOG, 'utf8').split('\n').length : 1;
const reply = process.env.FAKE_B2_FAIL_RESUME === '1' && resumed ? null : 'Reply ' + st.turns + ' in ' + conv + ' (call ' + callNo + ')';
appendFileSync(process.env.FAKE_B2_LOG, JSON.stringify({ args, prompt, conv, agent: opt('--agent') }) + '\n');
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
if (!reply) { process.stderr.write('error: conversation not found\n'); process.exitCode = 2; }
else {
    const usage = { input_tokens: 100 + prompt.length % 50, output_tokens: 20, thinking_tokens: 5, cache_read_tokens: st.turns > 1 ? 1000 : 0, total_tokens: 0 };
    usage.total_tokens = usage.input_tokens + usage.output_tokens;
    for (const k of Object.keys(st.cum)) st.cum[k] += usage[k];
    out({ event: 'init', conversation_id: conv, init: { model: opt('--model'), agent: opt('--agent') } });
    // agy 1.5.26 layout: a fresh turn is user_input + agent_response; a resume adds a system message between them.
    out({ event: 'step_update', step_update: { conversation_id: conv, step_index: ++st.steps, state: 'DONE', step_type: 'user_input' } });
    if (resumed) out({ event: 'step_update', step_update: { conversation_id: conv, step_index: ++st.steps, state: 'DONE', step_type: 'system_message' } });
    const idx = ++st.steps;
    out({ event: 'step_update', step_update: { conversation_id: conv, step_index: idx, state: 'ACTIVE', step_type: 'agent_response', thinking_delta: 'hmm', text_delta: reply } });
    out({ event: 'step_update', step_update: { conversation_id: conv, step_index: idx, state: 'DONE', step_type: 'agent_response', usage } });
    out({ event: 'result', result: { conversation_id: conv, status: 'SUCCESS', response: reply, usage: st.cum, num_turns: st.turns } });
    writeFileSync(stateFile, JSON.stringify(st));
    if (stateFile !== dbFile) writeFileSync(dbFile, JSON.stringify(st));
    writeFileSync(dbFile + '-wal', 'wal ' + st.turns);
    writeFileSync(dbFile + '-shm', 'shm');
}
`;

const dir = mkdtempSync(join(tmpdir(), 'st-subs-b2-'));
const fake = join(dir, 'agy.mjs');
writeFileSync(fake, FAKE);
const logFile = join(dir, 'calls.jsonl');
const saved = { ...process.env };
function env(extra = {}) {
    for (const k of Object.keys(process.env)) if (/^(GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_GEMINI_BASE_URL|ST_SUBSCRIPTIONS_|FAKE_B2_)/i.test(k)) delete process.env[k];
    mkdirSync(join(dir, 'home'), { recursive: true });
    Object.assign(process.env, { HOME: join(dir, 'home'), USERPROFILE: join(dir, 'home'), ST_SUBSCRIPTIONS_AGY_PATH: fake, FAKE_B2_DIR: dir, FAKE_B2_LOG: logFile, ...extra });
}
test.after(() => {
    _resetLanes();
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, saved);
    rmSync(dir, { recursive: true, force: true });
});
function writer() {
    return { text: '', reasoning: '', stopMatched: false, strippedPrefill: false,
        pushText(d) { this.text += d; return false; }, pushReasoning(d) { this.reasoning += d; }, flushTail() {} };
}
const calls = () => (existsSync(logFile) ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const resolved = { agyModel: 'gemini-3.8-flash-high', agyEffort: null };
let restoreOn = false; // the panel's "Restore on reroll and swipe" setting
async function turn(messages, kind = 'normal', chat = 'chat-1') {
    const w = writer();
    const out = await runAppendTurn({ messages, resolved, writer: w, chat, turn: kind, restore: restoreOn, log: () => {} });
    return { ...out, w, call: calls().at(-1) };
}
const b2Agents = () => readdirSync(join(chatWorkspace(), '.agents', 'agents')).filter((n) => n.startsWith(B2_AGENT_PREFIX));

test('B2 lane: fresh, resume with only the tail, strip tolerated, swipe rebases, system change rebuilds', async () => {
    env();
    _resetLanes();
    rmSync(logFile, { force: true });
    const r1 = await turn(turn1);
    assert.equal(r1.b2.action, 'fresh');
    assert.equal(r1.b2.kept, true);
    assert.ok(!r1.call.args.includes('--conversation'), 'first turn starts a conversation');
    assert.match(r1.call.prompt, /Narrator rules/);
    const conv1 = r1.call.conv;
    assert.equal(b2Agents().length, 1);

    const t2 = next(turn1, r1.w.text, 'Walk on.', 2);
    const r2 = await turn(t2);
    assert.equal(r2.b2.action, 'resume');
    assert.equal(r2.call.args[r2.call.args.indexOf('--conversation') + 1], conv1);
    assert.match(r2.call.prompt, /Walk on\.[\s\S]*STATE 2/);
    assert.doesNotMatch(r2.call.prompt, /Narrator rules|Greetings|Look around/, 'only the tail is sent');
    assert.equal(r2.usage.prompt_tokens, r2.turnUsage.input_tokens + r2.turnUsage.cache_read_tokens, 'per-turn usage, not cumulative');
    assert.equal(r2.turnUsage.cache_read_tokens, 1000);

    const t3 = next(t2, r2.w.text, 'Rest.', 3, { strip: '<Changes>' });
    const r3 = await turn(t3);
    assert.equal(r3.b2.action, 'resume', 'older reply losing its <Changes> block is tolerated');
    assert.equal(r3.b2.laneTurns, 2);

    const swipe = await turn(t3, 'swipe');
    assert.equal(swipe.b2.action, 'fresh');
    assert.ok(!swipe.call.args.includes('--conversation'));
    const conv2 = swipe.call.conv;
    assert.notEqual(conv2, conv1);
    assert.equal(b2Agents().length, 1, 'the replaced lane agent is deleted');

    const t4 = next(t3, swipe.w.text, 'Go north.', 4);
    const r4 = await turn(t4);
    assert.equal(r4.b2.action, 'resume');
    assert.equal(r4.call.args[r4.call.args.indexOf('--conversation') + 1], conv2, 'the swipe became the new base');

    const t5 = next(t4, r4.w.text, 'Sleep.', 5);
    t5[0] = { role: 'system', content: SYS.content + '\n\nMemory: a new summary.' };
    const r5 = await turn(t5);
    assert.equal(r5.b2.action, 'fresh');
    assert.equal(r5.b2.reason, 'lead-changed');
    assert.ok(!r5.call.args.includes('--conversation'));
});

test('B2 lane: a resume that fails before any output falls back to a fresh request', async () => {
    env();
    _resetLanes();
    rmSync(logFile, { force: true });
    const r1 = await turn(turn1, 'normal', 'chat-2');
    env({ FAKE_B2_FAIL_RESUME: '1' });
    const r2 = await turn(next(turn1, r1.w.text, 'Walk on.', 2), 'normal', 'chat-2');
    assert.equal(r2.b2.action, 'fresh');
    assert.equal(r2.b2.reason, 'resume-failed');
    assert.equal(calls().length, 3, 'one failed resume, then one fresh request');
    assert.ok(_laneFor('chat-2'), 'the fresh request became the new lane');
});

test('B2 lane: continue never keeps a lane', async () => {
    env();
    _resetLanes();
    const r1 = await turn(turn1, 'normal', 'chat-3');
    const cont = [...turn1, { role: 'assistant', content: r1.w.text.slice(0, 5) }];
    const r2 = await turn(cont, 'continue', 'chat-3');
    assert.equal(r2.b2.action, 'fresh');
    assert.equal(_laneFor('chat-3'), null);
});

// ── Reroll / swipe restore ──
const convFile = (conv) => join(process.env.HOME, '.gemini', 'antigravity-cli', 'conversations', conv + '.db');
const cpFiles = () => { try { return readdirSync(_checkpointsRoot(), { recursive: true }).filter((f) => String(f).endsWith('.db')); } catch { return []; } };
const argOf = (call, name) => (call.args.includes(name) ? call.args[call.args.indexOf(name) + 1] : null);

test('B2 planner: with restore on, a reroll matching a saved state restores it; without, it is fresh', () => {
    const p1 = splitForLane(turn1);
    const base = { model: 'm', effort: null, lead: p1.lead, lastAt: Date.now() };
    const s0 = { id: 1, files: { db: 'x' }, turns: 0, lastPromptTokens: 10, lastOutputTokens: 5,
        native: [...p1.history.map((x) => ({ ...x, origin: 'base' })), ...p1.tail.map((x) => ({ ...x, origin: 'tail' })), { role: 'assistant', text: 'R1', origin: 'reply' }] };
    const t2 = next(turn1, 'R1', 'Walk on.', 2);
    const p2 = splitForLane(t2);
    const s1 = { ...s0, id: 2, turns: 1, native: [...s0.native, ...p2.tail.map((x) => ({ ...x, origin: 'tail' })), { role: 'assistant', text: 'R2', origin: 'reply' }] };
    const lane = { ...base, ...s1, headId: 2, checkpoints: [s0, s1] };
    // Reroll of turn 2: the request is the state before R2 plus the same tail.
    const plan = planAppendTurn(lane, { messages: t2, turn: 'normal', model: 'm', restore: true });
    assert.equal(plan.action, 'restore');
    assert.equal(plan.checkpoint, 1);
    assert.equal(planAppendTurn(lane, { messages: t2, turn: 'swipe', model: 'm', restore: true }).reason, 'swipe');
    assert.equal(planAppendTurn(lane, { messages: t2, turn: 'swipe', model: 'm', restore: true }).action, 'restore');
    assert.equal(planAppendTurn(lane, { messages: t2, turn: 'normal', model: 'm' }).action, 'fresh', 'restore is off by default');
    const noFiles = { ...lane, checkpoints: [{ ...s0, files: null }, s1] };
    assert.equal(planAppendTurn(noFiles, { messages: t2, turn: 'normal', model: 'm', restore: true }).action, 'fresh', 'a state without a saved copy cannot be restored');
    assert.equal(planAppendTurn(lane, { messages: t2, turn: 'continue', model: 'm', restore: true }).action, 'fresh');
});

test('B2 restore: reroll, swipe and going back to an earlier reply resume the matching saved state', async () => {
    env();
    _resetLanes();
    rmSync(logFile, { force: true });
    restoreOn = true;
    try {
        const chat = 'chat-r';
        const r1 = await turn(turn1, 'normal', chat);
        const conv = r1.call.conv;
        assert.equal(cpFiles().length, 1, 'the first state is saved');
        const t2 = next(turn1, r1.w.text, 'Walk on.', 2);
        const r2a = await turn(t2, 'normal', chat);
        assert.equal(r2a.b2.action, 'resume');
        assert.ok(r2a.w.text.startsWith('Reply 2 in ' + conv + ' '));
        // Reroll (delete + send): same request again.
        const r2b = await turn(t2, 'normal', chat);
        assert.equal(r2b.b2.action, 'restore');
        assert.notEqual(r2b.w.text, r2a.w.text);
        assert.equal(argOf(r2b.call, '--conversation'), conv);
        assert.doesNotMatch(r2b.call.prompt, /Narrator rules|Look around/, 'only the tail is sent');
        assert.ok(r2b.w.text.startsWith('Reply 2 in ' + conv + ' '), 'the conversation continued from before the discarded reply');
        assert.equal(r2b.b2.stepOffset, 1);
        assert.equal(existsSync(convFile(conv) + '-shm'), true, 'agy wrote a fresh index');
        // Swipe of the same turn.
        const r2c = await turn(t2, 'swipe', chat);
        assert.equal(r2c.b2.action, 'restore');
        assert.ok(r2c.w.text.startsWith('Reply 2 in ' + conv + ' '));
        // Keep the first version (r2a) and go on: the state after r2a is restored.
        const t3 = next(t2, r2a.w.text, 'Rest.', 3);
        const r3 = await turn(t3, 'normal', chat);
        assert.equal(r3.b2.action, 'restore');
        assert.ok(r3.w.text.startsWith('Reply 3 in ' + conv + ' '));
        // Normal append afterwards.
        const t4 = next(t3, r3.w.text, 'Sleep.', 4);
        const r4 = await turn(t4, 'normal', chat);
        assert.equal(r4.b2.action, 'resume');
        assert.ok(r4.w.text.startsWith('Reply 4 in ' + conv + ' '));
        const lane = _laneFor(chat);
        assert.ok(lane.checkpoints.length >= 5);
        // A changed system prompt replaces the lane and deletes its copies.
        const t5 = next(t4, r4.w.text, 'Wake.', 5);
        t5[0] = { role: 'system', content: SYS.content + ' New memory.' };
        const r5 = await turn(t5, 'normal', chat);
        assert.equal(r5.b2.action, 'fresh');
        assert.equal(cpFiles().length, 1, 'only the new lane\'s first state remains');
    } finally {
        restoreOn = false;
    }
});

test('B2 restore: when agy does not honour the restored file, the run is stopped before output and sent fresh', async () => {
    env({ FAKE_B2_SHADOW: '1' });
    _resetLanes();
    rmSync(logFile, { force: true });
    restoreOn = true;
    try {
        const chat = 'chat-s';
        const r1 = await turn(turn1, 'normal', chat);
        const t2 = next(turn1, r1.w.text, 'Walk on.', 2);
        await turn(t2, 'normal', chat);
        const before = calls().length;
        const r2b = await turn(t2, 'normal', chat);
        assert.equal(r2b.b2.action, 'fresh');
        assert.equal(r2b.b2.reason, 'restore-unverified');
        assert.equal(calls().length, before + 2, 'one stopped restore, then one fresh request');
        assert.equal(r2b.w.reasoning, 'hmm', 'nothing from the stopped run reached the client');
        assert.equal(argOf(r2b.call, '--conversation'), null);
    } finally {
        restoreOn = false;
    }
});

test('B2 restore: going back to an earlier swipe of a first reply resumes that swipe\'s own conversation', async () => {
    env();
    _resetLanes();
    rmSync(logFile, { force: true });
    restoreOn = true;
    try {
        const chat = 'chat-sib';
        const a = await turn(turn1, 'normal', chat);           // first reply: conversation A
        const b = await turn(turn1, 'swipe', chat);            // swipe: conversation B (fresh, A kept)
        const c = await turn(turn1, 'swipe', chat);            // swipe: conversation C (fresh, A and B kept)
        assert.equal(c.b2.action, 'fresh');
        assert.deepEqual(_siblingsFor(chat), [a.call.conv, b.call.conv]);
        assert.equal(b2Agents().length, 3, 'kept conversations keep their agents');
        // Keep the first version and go on.
        const t2 = next(turn1, a.w.text, 'Walk on.', 2);
        const r = await turn(t2, 'normal', chat);
        assert.equal(r.b2.action, 'resume');
        assert.equal(r.b2.sibling, true);
        assert.equal(argOf(r.call, '--conversation'), a.call.conv);
        assert.doesNotMatch(r.call.prompt, /Narrator rules|Look around/, 'only the tail is sent');
        assert.deepEqual(_siblingsFor(chat), [b.call.conv, c.call.conv]);
        // A changed system prompt drops every kept conversation.
        const t3 = next(t2, r.w.text, 'Rest.', 3);
        t3[0] = { role: 'system', content: SYS.content + ' New memory.' };
        await turn(t3, 'normal', chat);
        assert.deepEqual(_siblingsFor(chat), []);
        assert.equal(b2Agents().length, 1);
    } finally {
        restoreOn = false;
    }
});

test('B2 restore off: a swipe replaces the conversation and keeps nothing', async () => {
    env();
    _resetLanes();
    const chat = 'chat-nosib';
    await turn(turn1, 'normal', chat);
    await turn(turn1, 'swipe', chat);
    assert.deepEqual(_siblingsFor(chat), []);
    assert.equal(b2Agents().filter((n) => n.includes('-')).length >= 1, true);
});

// ── End to end: panel settings → request body → server settings → runGeminiChat → fake agy ──
const jsonYaml = { parse: (s) => JSON.parse(s), stringify: (o) => JSON.stringify(o) };
const stContext = { chatId: 'Chat e2e', characterId: 0, characters: [{ avatar: 'hero.png' }] };
function panel(gemini = {}) {
    const root = {};
    const s = loadSettings(root);
    s.enabled = true;
    s.gemini.clientId = createGeminiSessionNonce(stContext);
    Object.assign(s.gemini, gemini);
    return s;
}
async function stTurn(s, messages, type = 'normal', includeBody = '') {
    const data = { chat_completion_source: 'custom', custom_url: DEFAULT_BASE + '/v1', custom_include_body: includeBody, type, messages };
    assert.equal(injectRequestSettings(data, s, stContext, jsonYaml), true);
    const body = { model: 'gemini-3.8-flash-high', messages, ...JSON.parse(data.custom_include_body) };
    const settings = extractRequestSettings(body);
    const w = { ...writer(), finish(x) { this.done = x; }, fail(e) { this.err = e; } };
    await runGeminiChat({ req: null, messages, model: body.model, settings, writer: w });
    assert.equal(w.err, undefined, String(w.err?.message ?? ''));
    return { w, settings, call: calls().at(-1) };
}

test('end to end: with Append mode on, turn 2 resumes the same agy conversation and sends only the tail', async () => {
    env();
    _resetLanes();
    rmSync(logFile, { force: true });
    const s = panel();
    assert.equal(s.gemini.appendMode, true, 'append mode defaults on');
    assert.equal(s.gemini.appendRestore, false, 'restore defaults off');
    s.gemini.appendRestore = true;
    const a = await stTurn(s, turn1);
    assert.equal(a.settings.gemini.appendMode, true);
    assert.equal(a.settings.gemini.appendRestore, true);
    assert.equal(argOf(a.call, '--conversation'), null);
    const t2 = next(turn1, a.w.text, 'Walk on.', 2);
    const b = await stTurn(s, t2);
    assert.equal(argOf(b.call, '--conversation'), a.call.conv, 'turn 2 resumes turn 1');
    assert.ok(!b.call.prompt.includes('Narrator rules.'), 'the system prompt is not resent');
    assert.ok(b.call.prompt.includes('Walk on.'));
    assert.ok(cpFiles().length >= 1, 'restore saved a copy');
});

test('end to end: with Append mode off, or on the API backend, every turn is a fresh request', async () => {
    env();
    _resetLanes();
    rmSync(logFile, { force: true });
    const s = panel({ appendMode: false });
    const a = await stTurn(s, turn1);
    assert.equal(a.settings.gemini.appendMode, undefined);
    const b = await stTurn(s, next(turn1, a.w.text, 'Walk on.', 2));
    assert.equal(argOf(b.call, '--conversation'), null);
    assert.ok(b.call.prompt.includes('Narrator rules.'));
    const api = panel({ backend: 'api' });
    const data = { chat_completion_source: 'custom', custom_url: DEFAULT_BASE, custom_include_body: '', type: 'normal', messages: turn1 };
    injectRequestSettings(data, api, stContext, jsonYaml);
    assert.equal(JSON.parse(data.custom_include_body).subscriptions.gemini.append_mode, undefined);
});

test('end to end: Append mode on, restore off saves nothing', async () => {
    env();
    _resetLanes();
    rmSync(logFile, { force: true });
    rmSync(_checkpointsRoot(), { recursive: true, force: true });
    const s = panel({ appendRestore: false });
    const a = await stTurn(s, turn1);
    assert.equal(a.settings.gemini.appendRestore, undefined);
    const b = await stTurn(s, next(turn1, a.w.text, 'Walk on.', 2));
    assert.equal(argOf(b.call, '--conversation'), a.call.conv);
    assert.equal(cpFiles().length, 0);
});
