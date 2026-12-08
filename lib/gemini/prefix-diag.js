// B2 phase 1 diagnostic: is each main-chat turn a pure append of the previous one?
// Opt-in and structural only: roles, byte sizes, short hashes and raw agy usage are
// written; prompt and reply text never leave memory. Logging is on while the flag file
// .runtime/gemini-logs/prefix-diag.on exists (no restart needed to switch it).
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { runtimeDir } from '../common/runtime.js';
import { withoutStoryBlocks } from './append-lane.js';

const MAIN_TURNS = new Set(['normal', 'swipe', 'regenerate', 'continue']);
const previousByChat = new Map();   // chat hash -> { texts, roles, response, at } (memory only)
const MAX_CHATS = 16;

const h = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 10);
const bytes = (s) => Buffer.byteLength(String(s), 'utf8');
function textOf(content) {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) return content.map((p) => (typeof p === 'string' ? p : p?.text ?? (p?.type ? `[${p.type}]` : ''))).join('');
    return content == null ? '' : JSON.stringify(content);
}
const chunks = (s) => String(s).split(/\n{2,}/).map((c) => [bytes(c), h(c)]);
function lcpBytes(a, b) {
    const n = Math.min(a.length, b.length);
    let i = 0;
    while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
    return bytes(a.slice(0, i));
}
// Chunks present in one list and not the other (by hash), with their position in their own list.
function chunkDiff(prev, cur) {
    const count = (list) => list.reduce((m, [, k]) => m.set(k, (m.get(k) ?? 0) + 1), new Map());
    const pc = count(prev), cc = count(cur);
    const removed = [], added = [];
    prev.forEach(([b, k], i) => { if ((cc.get(k) ?? 0) > 0) cc.set(k, cc.get(k) - 1); else removed.push([i, b]); });
    cur.forEach(([b, k], i) => { if ((pc.get(k) ?? 0) > 0) pc.set(k, pc.get(k) - 1); else added.push([i, b]); });
    return { removed: removed.slice(0, 12), added: added.slice(0, 12), removedCount: removed.length, addedCount: added.length };
}

function compare(prev, texts, roles) {
    const p = prev.texts.length, c = texts.length;
    const lead = roles[0] === 'system' && prev.roles[0] === 'system'
        ? (prev.texts[0] === texts[0] ? { same: true, bytes: bytes(texts[0]) }
            : { same: false, bytes: bytes(texts[0]), prevBytes: bytes(prev.texts[0]), firstDiffAt: lcpBytes(prev.texts[0], texts[0]),
                chunks: chunkDiff(chunks(prev.texts[0]), chunks(texts[0])) })
        : { same: false, note: 'no leading system message' };
    // History: everything the previous request had before its own last message.
    const changed = [];
    for (let i = 1; i < Math.min(p - 1, c); i++) {
        if (prev.texts[i] === texts[i] && prev.roles[i] === roles[i]) continue;
        const a = prev.texts[i], b = texts[i];
        changed.push({ i, role: roles[i], prevRole: prev.roles[i], delta: bytes(b) - bytes(a), commonPrefix: lcpBytes(a, b),
            kind: a.includes(b) ? 'shortened' : b.includes(a) ? 'extended' : 'rewritten',
            blockStripOnly: withoutStoryBlocks(a) === withoutStoryBlocks(b) });
    }
    const shape = c === p + 2 && roles[p - 1] === 'user' && roles[p] === 'assistant' && roles[c - 1] === 'user';
    let reply = null;
    if (shape && prev.response != null) {
        const sent = texts[p], got = prev.response;
        reply = sent === got ? 'exact' : sent.trim() === got.trim() ? 'whitespace'
            : got.includes(sent) ? `shortened(${bytes(sent) - bytes(got)})` : `changed(${bytes(sent) - bytes(got)})`;
    }
    const b2 = lead.same === true && changed.length === 0 && shape && (reply === 'exact' || reply === 'whitespace');
    const reasons = [];
    if (lead.same !== true) reasons.push('leading-system-changed');
    if (changed.length) reasons.push(`history-changed(${changed.length})`);
    if (!shape) reasons.push(`shape(${p}->${c})`);
    if (reply && !['exact', 'whitespace'].includes(reply)) reasons.push(`reply-${reply}`);
    return { lead, changed: changed.slice(0, 20), changedCount: changed.length, shape, reply, b2, reasons };
}

/** Never throws; never affects the turn. */
export function recordPrefixDiag({ settings, messages, result, model, turnUsage = null, b2 = null }) {
    try {
        const dir = runtimeDir('gemini-logs');
        if (!existsSync(join(dir, 'prefix-diag.on'))) return;
        const g = settings?.gemini ?? {};
        const turn = MAIN_TURNS.has(g.diagTurn) ? g.diagTurn : 'aux';
        const chat = g.diagChat ? h(g.diagChat) : null;
        const texts = (messages ?? []).map((m) => textOf(m?.content));
        const roles = (messages ?? []).map((m) => String(m?.role ?? '?'));
        // Resumed conversations report cumulative counters in result.usage; callers pass the turn's own.
        const u = turnUsage ?? result?.usage ?? {};
        const rec = {
            at: new Date().toISOString(), turn, chat, model: model ?? null, n: texts.length,
            bytes: texts.reduce((s, t) => s + bytes(t), 0), tailBytes: texts.length ? bytes(texts.at(-1)) : 0,
            leadBytes: roles[0] === 'system' ? bytes(texts[0]) : 0, roles: roles.map((r) => r[0]).join(''),
            usage: { input: u.input_tokens ?? null, cached: u.cache_read_tokens ?? null, output: u.output_tokens ?? null, thinking: u.thinking_tokens ?? null },
            replyBytes: typeof result?.response === 'string' ? bytes(result.response) : null,
            ...(b2 ? { b2 } : {}),
        };
        if (turn !== 'aux' && chat) {
            const prev = previousByChat.get(chat);
            if (prev) rec.vsPrev = { agoS: Math.round((Date.now() - prev.at) / 1000), prevTurn: prev.turn, ...compare(prev, texts, roles) };
            previousByChat.delete(chat);
            previousByChat.set(chat, { texts, roles, response: typeof result?.response === 'string' ? result.response : null, at: Date.now(), turn });
            while (previousByChat.size > MAX_CHATS) previousByChat.delete(previousByChat.keys().next().value);
        }
        appendFileSync(join(dir, 'prefix-diag.jsonl'), JSON.stringify(rec) + '\n', { mode: 0o600 });
    } catch { /* diagnostics must never fail a turn */ }
}
