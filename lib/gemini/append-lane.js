// B2 append lane: one native agy conversation per main chat. A normal turn whose history is the previous
// request plus the delivered reply resumes that conversation and sends only the per-turn tail (the
// messages after the last reply). Anything else (changed system prompt, edited history, swipe,
// regenerate, continue, long gap, turn or token budget) sends the full request fresh, and a fresh
// main-chat turn becomes the lane's new base. Older replies may come back as a stripped version of the
// text the conversation holds (Story Suite drops <Changes> blocks): tolerated, the conversation keeps
// the full text. On while .runtime/b2-append.on exists. Lanes live in memory: a restart starts fresh.
//
// Reroll/swipe restore (separate switch, .runtime/b2-restore.on): after every accepted turn the lane saves a
// copy of agy's conversation file (~/.gemini/antigravity-cli/conversations/<id>.db, plus its -wal). When a
// later request matches an earlier saved state instead of the current one (a reroll, a swipe, or going back
// to an earlier swipe), that copy is put back and the conversation resumes from there. A restored run must
// show its new user step right after the saved state's last step before any output is let through;
// otherwise it is stopped and the turn is sent fresh. Copies hold story text: 0600, capped, deleted with
// the lane and at startup. With restore on, a conversation replaced by a fresh swipe/reroll is kept as a
// sibling (same system prompt and model, at most ${MAX_SIBLINGS}): going back to its reply resumes it.
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { runtimeDir } from '../common/runtime.js';
import { contentToText } from '../common/messages.js';
import { foldConversationForAgy } from './fold.js';
import { runAgy, chatWorkspace } from './agy.js';
import { createAgyUsageTracker, mapAgyTurnUsage } from './usage.js';

const TAG = '[subscriptions/gemini]';
export const B2_LIMITS = Object.freeze({ maxGapMs: 20 * 60 * 1000, maxTurns: 8, maxPromptTokens: 150_000 });
export const B2_AGENT_PREFIX = 'st-subscriptions-session-b2-';
const MAIN_TURNS = new Set(['normal', 'swipe', 'regenerate', 'continue']);
const lanes = new Map();   // chat key -> lane (insertion order = least recently used first)
const MAX_LANES = 16;
const MAX_CHECKPOINTS = 10;   // a lane holds at most maxTurns + 1 states
const MAX_SIBLINGS = 3;       // conversations replaced by a swipe/reroll, kept while the system prompt holds
const siblings = new Map();   // chat key -> [lane] (oldest first)
const SIZE_SLACK_TOKENS = 4000;
const locks = new Map();
let swept = false;

const sha = (s) => createHash('sha256').update(String(s)).digest('hex');
const bytes = (s) => Buffer.byteLength(String(s), 'utf8');

export function appendLaneEnabled() {
    try { return existsSync(join(runtimeDir(), 'b2-append.on')); } catch { return false; }
}
export function restoreEnabled() {
    try { return existsSync(join(runtimeDir(), 'b2-restore.on')); } catch { return false; }
}
export const isMainTurn = (turn) => MAIN_TURNS.has(turn);
const conversationsDir = () => join(homedir(), '.gemini', 'antigravity-cli', 'conversations');
const checkpointsRoot = () => join(runtimeDir(), 'b2-checkpoints');

/** Leading system run, history up to and including the last assistant message, and the tail after it. */
export function splitForLane(messages) {
    const msgs = (messages ?? []).map((m) => ({ role: String(m?.role ?? ''), text: contentToText(m?.content) ?? '' }));
    let s = 0;
    while (s < msgs.length && msgs[s].role === 'system') s++;
    let lastA = -1;
    for (let i = msgs.length - 1; i >= s; i--) if (msgs[i].role === 'assistant') { lastA = i; break; }
    const tailStart = lastA >= 0 ? lastA + 1 : s;
    return {
        lead: msgs.slice(0, s).map((m) => m.text).join('\n\n'),
        history: msgs.slice(s, tailStart), tail: msgs.slice(tailStart), tailStart,
    };
}

// Story Suite removes the narrator's change block from older replies: a hidden <!-- ... --> comment or a
// bare <Changes>...</Changes> block. Comparing with those (and whitespace runs) removed tolerates exactly
// that strip; any edit to the story text itself still differs.
export function withoutStoryBlocks(text) {
    return String(text ?? '').replace(/<!--[\s\S]*?-->/g, ' ').replace(/<Changes>[\s\S]*?<\/Changes>/gi, ' ').replace(/\s+/g, ' ').trim();
}
// A history entry still matches what the conversation holds:
// - identical text; or
// - an assistant message that differs only by Story Suite's block strip; or
// - the plain form of a user message the conversation received merged with the per-turn state: its
//   exact text followed by a line break (or nothing). Accepted plain forms are pinned on commit.
function entryMatches(sent, held) {
    if (sent.role !== held.role) return false;
    if (sent.text === held.text) return true;
    if (sent.role === 'assistant') return withoutStoryBlocks(sent.text) === withoutStoryBlocks(held.text);
    if (held.origin !== 'tail') return false;
    const plain = sent.text.trimEnd();
    if (!plain || !held.text.startsWith(plain)) return false;
    const rest = held.text.slice(plain.length);
    return rest === '' || /^\s*\n/.test(rest);
}

// Why a conversation state (the lane head or a saved checkpoint) cannot take this request's tail; null if it can.
function stateMismatch(state, parts, limits, tailTokens) {
    if (state.turns >= limits.maxTurns) return 'max-turns';
    if (parts.history.length !== state.native.length) return 'history-length';
    for (let i = 0; i < parts.history.length; i++) {
        if (!entryMatches(parts.history[i], state.native[i])) return `history-changed@${i}`;
    }
    if ((state.lastPromptTokens ?? 0) + (state.lastOutputTokens ?? 0) + tailTokens > limits.maxPromptTokens) return 'budget';
    return null;
}

/**
 * Pure decision. lane: null or { model, effort, lead, lastAt, headId, native: [{ role, text, origin }], turns,
 * lastPromptTokens, lastOutputTokens, checkpoints: [{ id, native, turns, lastPromptTokens, lastOutputTokens, ... }] }.
 * Returns { action: 'resume' | 'restore' | 'fresh', reason, parts, laneable, checkpoint? }.
 */
export function planAppendTurn(lane, { messages, turn, now = Date.now(), model, effort = null, limits = B2_LIMITS, restore = false }) {
    const parts = splitForLane(messages);
    const userTail = parts.tail.length > 0 && parts.tail.at(-1).role === 'user';
    const fresh = (reason) => ({ action: 'fresh', reason, parts, laneable: userTail && turn !== 'continue' });
    if (!userTail) return fresh('no-user-tail');
    const restorable = restore && (turn === 'normal' || turn === 'swipe' || turn === 'regenerate');
    if (turn !== 'normal' && !restorable) return fresh(turn);
    if (!lane) return fresh(turn === 'normal' ? 'no-lane' : turn);
    if (lane.model !== model || (lane.effort ?? null) !== (effort ?? null)) return fresh('model-changed');
    if (now - lane.lastAt > limits.maxGapMs) return fresh('gap');
    if (parts.lead !== lane.lead) return fresh('lead-changed');
    const tailTokens = Math.ceil(parts.tail.reduce((sum, m) => sum + bytes(m.text), 0) / 3);
    let why = turn;
    if (turn === 'normal') {
        why = stateMismatch(lane, parts, limits, tailTokens);
        if (!why) return { action: 'resume', reason: 'append', parts, laneable: true };
    }
    if (restorable) {
        const saved = lane.checkpoints ?? [];
        for (let i = saved.length - 1; i >= 0; i--) {
            if (saved[i].id === lane.headId || !saved[i].files) continue;
            if (!stateMismatch(saved[i], parts, limits, tailTokens)) {
                return { action: 'restore', reason: turn === 'normal' ? 'earlier-state' : turn, parts, laneable: true, checkpoint: saved[i].id };
            }
        }
    }
    return fresh(why);
}

function removeAgent(name) {
    if (typeof name !== 'string' || !name.startsWith(B2_AGENT_PREFIX)) return;
    try { rmSync(join(chatWorkspace(), '.agents', 'agents', name), { recursive: true, force: true }); } catch { /* gone */ }
}
// Lanes do not survive a restart, so neither should their agents or saved conversation copies.
function sweepOnce() {
    if (swept) return;
    swept = true;
    try {
        for (const entry of readdirSync(join(chatWorkspace(), '.agents', 'agents'))) if (entry.startsWith(B2_AGENT_PREFIX)) removeAgent(entry);
    } catch { /* no agents yet */ }
    try { rmSync(checkpointsRoot(), { recursive: true, force: true }); } catch { /* none */ }
}
function laneDir(key, lane) { return join(checkpointsRoot(), key.slice(0, 16), String(lane.conversationId)); }
function retireLane(key, lane) {
    removeAgent(lane.agentName);
    try { rmSync(laneDir(key, lane), { recursive: true, force: true }); } catch { /* gone */ }
}
function dropLane(key) {
    const lane = lanes.get(key);
    if (lane) retireLane(key, lane);
    for (const sibling of siblings.get(key) ?? []) retireLane(key, sibling);
    siblings.delete(key);
    lanes.delete(key);
}
// Keep the current lane as a sibling instead of dropping it, when the new one shares its prompt and model.
function shelveLane(key, next) {
    const lane = lanes.get(key);
    lanes.delete(key);
    if (!lane) return;
    if (!restoreEnabled() || lane.lead !== next.lead || lane.model !== next.model || (lane.effort ?? null) !== (next.effort ?? null)) {
        retireLane(key, lane);
        for (const sibling of siblings.get(key) ?? []) retireLane(key, sibling);
        siblings.delete(key);
        return;
    }
    const kept = (siblings.get(key) ?? []).filter((s) => s.lead === next.lead);
    kept.push(lane);
    while (kept.length > MAX_SIBLINGS) retireLane(key, kept.shift());
    siblings.set(key, kept);
}
const SIDE_FILES = ['-wal'];   // -shm is only an index of the -wal; SQLite rebuilds it
function copyPrivate(from, to) {
    copyFileSync(from, to);
    chmodSync(to, 0o600);
}
// Save the lane head's conversation file as a checkpoint. Best effort: no copy, no restore for that state.
function saveCheckpoint(lane, key) {
    lane.headId = null;
    if (!restoreEnabled()) return;
    try {
        const source = join(conversationsDir(), `${lane.conversationId}.db`);
        if (!existsSync(source)) return;
        const dir = laneDir(key, lane);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const id = (lane.nextCheckpoint = (lane.nextCheckpoint ?? 0) + 1);
        const files = { db: join(dir, `${id}.db`) };
        copyPrivate(source, files.db);
        for (const side of SIDE_FILES) {
            if (existsSync(source + side)) { files[side] = files.db + side; copyPrivate(source + side, files[side]); }
        }
        lane.checkpoints ??= [];
        lane.checkpoints.push({
            id, files, native: structuredClone(lane.native), turns: lane.turns, cumulativeUsage: lane.cumulativeUsage,
            lastStepIndex: lane.lastStepIndex, lastPromptTokens: lane.lastPromptTokens, lastOutputTokens: lane.lastOutputTokens,
        });
        lane.headId = id;
        while (lane.checkpoints.length > MAX_CHECKPOINTS) {
            const old = lane.checkpoints.shift();
            for (const f of Object.values(old.files)) rmSync(f, { force: true });
        }
    } catch { /* a state without a copy just cannot be restored */ }
}
// Put a checkpoint's files back in place of the conversation's current files.
function restoreCheckpoint(lane, saved) {
    const target = join(conversationsDir(), `${lane.conversationId}.db`);
    copyFileSync(saved.files.db, target);
    for (const side of SIDE_FILES) {
        if (saved.files[side]) copyFileSync(saved.files[side], target + side);
        else rmSync(target + side, { force: true });
    }
    rmSync(target + '-shm', { force: true });
    Object.assign(lane, {
        native: structuredClone(saved.native), turns: saved.turns, cumulativeUsage: saved.cumulativeUsage,
        lastStepIndex: saved.lastStepIndex, lastPromptTokens: saved.lastPromptTokens, lastOutputTokens: saved.lastOutputTokens,
        headId: saved.id,
    });
}
function withLock(key, fn) {
    const run = (locks.get(key) ?? Promise.resolve()).then(fn, fn);
    locks.set(key, run.catch(() => {}));
    return run;
}
const promptTokens = (u) => (u ? (u.input_tokens ?? 0) + (u.cache_read_tokens ?? 0) : 0);

/** Test hook: current lane for a chat identity (read-only copy) and a reset. */
export function _laneFor(chat) { const l = lanes.get(sha(chat)); return l ? structuredClone(l) : null; }
export function _resetLanes() { for (const key of new Set([...lanes.keys(), ...siblings.keys()])) dropLane(key); swept = false; }
export function _siblingsFor(chat) { return (siblings.get(sha(chat)) ?? []).map((l) => l.conversationId); }
export const _checkpointsRoot = checkpointsRoot;

/**
 * Run one main-chat turn through the lane. Streams through writer and flushes its tail.
 * Returns { result, usage (OpenAI|null), turnUsage (raw|null), b2: { action, reason, laneTurns } }.
 */
export async function runAppendTurn({ messages, resolved, allowApiKey = false, signal, writer, chat, turn, showReasoning = true, log = console.log }) {
    sweepOnce();
    const key = sha(chat);
    const model = resolved.agyModel;
    const effort = resolved.agyEffort ?? null;
    const onText = (delta) => writer.pushText(delta);
    const onReasoning = showReasoning ? (delta) => writer.pushReasoning(delta) : undefined;
    const accepted = (result) => !!(result.complete && result.conversationId && !result.stopped && !writer.stopMatched
        && !writer.strippedPrefill && writer.text === result.response);

    async function fresh(plan) {
        const name = `${B2_AGENT_PREFIX}${key.slice(0, 16)}-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
        const folded = foldConversationForAgy(messages, { agentName: name });
        const laneable = plan.laneable && !folded.contextTruncated;
        const tracker = createAgyUsageTracker({ resuming: false, inputMode: 'uncached' });
        let result;
        try {
            result = await runAgy({
                prompt: folded.prompt, agentSections: folded.agentSections, model, effort, allowApiKey, signal,
                ...(laneable ? { sessionAgent: { name } } : {}),
                onEvent: (event) => tracker.observe(event), onText, onReasoning,
            });
        } catch (err) {
            if (laneable) removeAgent(name);
            throw err;
        }
        writer.flushTail();
        const measurement = tracker.finish({ complete: result.complete });
        if (laneable && accepted(result) && result.agentHash) {
            shelveLane(key, { lead: plan.parts.lead, model, effort });
            while (lanes.size >= MAX_LANES) dropLane(lanes.keys().next().value);
            lanes.set(key, {
                conversationId: result.conversationId, agentName: result.agentName, agentHash: result.agentHash, model, effort,
                lead: plan.parts.lead,
                native: [...plan.parts.history.map((m) => ({ ...m, origin: 'base' })), ...plan.parts.tail.map((m) => ({ ...m, origin: 'tail' })),
                    { role: 'assistant', text: result.response, origin: 'reply' }],
                turns: 0, lastAt: Date.now(), cumulativeUsage: measurement.cumulativeUsage, lastStepIndex: measurement.lastStepIndex,
                lastPromptTokens: promptTokens(measurement.turnUsage), lastOutputTokens: measurement.turnUsage?.output_tokens ?? 0,
                checkpoints: [], headId: null,
            });
            saveCheckpoint(lanes.get(key), key);
        } else {
            if (laneable) removeAgent(name);
            dropLane(key);
        }
        const usage = measurement.usage ?? mapAgyTurnUsage(result.usage, { inputMode: 'uncached' });
        return { result, usage, turnUsage: measurement.turnUsage ?? result.usage ?? null,
            b2: { action: 'fresh', reason: plan.reason, laneTurns: 0, kept: lanes.has(key), saved: !!lanes.get(key)?.headId, siblings: siblings.get(key)?.length ?? 0 } };
    }

    async function resume(plan, lane) {
        const tailMessages = messages.slice(plan.parts.tailStart);
        const folded = foldConversationForAgy(tailMessages, { agentName: lane.agentName });
        if (folded.spilledToAgent || folded.contextTruncated) throw Object.assign(new Error('B2 tail exceeds the input guard'), { b2Fallback: true });
        let saved = null;
        if (plan.action === 'restore') {
            saved = lane.checkpoints.find((c) => c.id === plan.checkpoint);
            restoreCheckpoint(lane, saved);
        }
        // A restored conversation must continue right after the saved state: its new user step comes
        // first, at the next index. Anything else (agy kept the newer state somewhere) stops the run
        // before any text or thinking reaches the client.
        const baseStep = lane.lastStepIndex;
        const expectedUserStep = baseStep + 1;
        let verified = !saved;
        let firstUserStep = null;
        const guard = (event) => {
            if (event?.event !== 'step_update' || !event.step_update) return;
            const step = event.step_update;
            if (step.step_type === 'user_input' && step.step_index > lane.lastStepIndex && firstUserStep === null) {
                firstUserStep = step.step_index;
                if (saved && step.step_index !== expectedUserStep) throw Object.assign(new Error('restored conversation did not continue from the saved state'), { b2Guard: true });
                verified = true;
            }
            const output = step.text_delta || step.thinking_delta || step.reasoning_delta;
            if (!verified && output) throw Object.assign(new Error('restored conversation produced output before its user step'), { b2Guard: true });
        };
        const tracker = createAgyUsageTracker({ previousUsage: lane.cumulativeUsage, previousStepIndex: lane.lastStepIndex, resuming: true, inputMode: 'uncached' });
        let guardTripped = null;
        let result;
        try {
            result = await runAgy({
                prompt: folded.prompt, agentSections: [], model, effort, allowApiKey, signal,
                conversationId: lane.conversationId, sessionAgent: { name: lane.agentName, hash: lane.agentHash },
                previousStepIndex: lane.lastStepIndex, onText, onReasoning,
                onEvent: (event) => {
                    try { guard(event); } catch (err) { guardTripped = err; throw err; }
                    tracker.observe(event);
                },
            });
        } catch (err) {
            throw guardTripped ?? err;
        }
        writer.flushTail();
        const measurement = tracker.finish({ complete: result.complete });
        // A restored turn's prompt should be the saved state's prompt plus its reply plus this tail.
        let sizeCheck = null;
        if (saved && measurement.turnUsage) {
            const expected = (saved.lastPromptTokens ?? 0) + (saved.lastOutputTokens ?? 0) + Math.ceil(plan.parts.tail.reduce((s, m) => s + bytes(m.text), 0) / 4);
            sizeCheck = { expected, actual: promptTokens(measurement.turnUsage), ok: promptTokens(measurement.turnUsage) <= expected + SIZE_SLACK_TOKENS };
        }
        if (accepted(result) && result.conversationId === lane.conversationId && (!sizeCheck || sizeCheck.ok)) {
            // Pin accepted plain user forms: from now on that message must stay byte-identical.
            plan.parts.history.forEach((m, i) => { if (m.role === 'user' && lane.native[i].origin === 'tail') lane.native[i] = { ...m, origin: 'base' }; });
            lanes.delete(key);
            lanes.set(key, lane);
            lane.native.push(...plan.parts.tail.map((m) => ({ ...m, origin: 'tail' })), { role: 'assistant', text: result.response, origin: 'reply' });
            lane.turns += 1;
            lane.lastAt = Date.now();
            lane.cumulativeUsage = measurement.cumulativeUsage;
            lane.lastStepIndex = measurement.lastStepIndex;
            lane.lastPromptTokens = promptTokens(measurement.turnUsage);
            lane.lastOutputTokens = measurement.turnUsage?.output_tokens ?? 0;
            saveCheckpoint(lane, key);
        } else {
            if (sizeCheck && !sizeCheck.ok) log(`${TAG} B2 restored turn was larger than its saved state allows (${sizeCheck.actual} > ${sizeCheck.expected} tokens); lane dropped`);
            dropLane(key);
        }
        return {
            result, usage: measurement.usage, turnUsage: measurement.turnUsage,
            b2: { action: plan.action, reason: plan.reason, laneTurns: lane.turns, kept: lanes.has(key), saved: !!lane.headId,
                ...(plan.sibling ? { sibling: true } : {}),
                stepOffset: firstUserStep === null ? null : firstUserStep - baseStep,
                ...(sizeCheck ? { sizeCheck } : {}) },
        };
    }

    return withLock(key, async () => {
        let lane = lanes.get(key) ?? null;
        const restore = restoreEnabled();
        let plan = planAppendTurn(lane, { messages, turn, model, effort, restore });
        // Not the current conversation: maybe one a swipe/reroll replaced (newest first).
        if (plan.action === 'fresh' && restore && turn !== 'continue') {
            const kept = siblings.get(key) ?? [];
            for (let i = kept.length - 1; i >= 0; i--) {
                const candidate = planAppendTurn(kept[i], { messages, turn, model, effort, restore });
                if (candidate.action === 'fresh') continue;
                const [chosen] = kept.splice(i, 1);
                if (lane) shelveLane(key, chosen);
                lanes.set(key, chosen);
                lane = chosen;
                plan = { ...candidate, sibling: true };
                break;
            }
        }
        if (plan.action === 'resume' || plan.action === 'restore') {
            try {
                const out = await resume(plan, lane);
                log(`${TAG} B2 ${plan.action} (turn ${out.b2.laneTurns} in lane)${out.b2.kept ? '' : ' - lane dropped'}`);
                return out;
            } catch (err) {
                dropLane(key);
                if (signal?.aborted || writer.text || writer.reasoning) throw err;
                const reason = err.b2Guard ? 'restore-unverified' : `${plan.action}-failed`;
                log(`${TAG} B2 ${plan.action} failed before output (${err.message}); sending fresh`);
                return fresh({ ...plan, action: 'fresh', reason, laneable: true });
            }
        }
        const out = await fresh(plan);
        log(`${TAG} B2 fresh (${plan.reason})${out.b2.kept ? ', new lane' : ''}`);
        return out;
    });
}
