// Choose AGY byte-budget partitions with prefix sums, then render once; never
// rebuild the surviving transcript for each discarded history turn.

import {
    AGY_MAX_STDIN_BYTES, AGY_MAX_TOTAL_BYTES, CHAT_AGENT_MD, CHAT_AGENT_NAME, buildChatAgentMd,
} from './agy.js';
import { splitConversation, formatHistoryTurnForFold, formatCurrentTurnForFold } from '../common/messages.js';

const bytes = (text) => Buffer.byteLength(text, 'utf8');
const HISTORY_OPEN = '<conversation_history>\n';
const HISTORY_CLOSE = '\n</conversation_history>';
const HISTORY_WRAPPER_BYTES = bytes(HISTORY_OPEN + HISTORY_CLOSE + '\n\n');
const SAMPLE_NAME = `${CHAT_AGENT_NAME}-000000-0000000000000-0000`;
const AGENT_BYTES = bytes(buildChatAgentMd({ name: SAMPLE_NAME }));
const BASE_AGENT_BYTES = bytes(CHAT_AGENT_MD);
const BASE_NAME_BYTES = bytes(CHAT_AGENT_NAME);
const HEADINGS = ['System_Instructions', 'Earlier_Conversation_History', 'Current_Turn_Context'];
// The agent renderer adds one independent header/body section at a time.
const SECTION_BYTES = HEADINGS.map((heading) => bytes(buildChatAgentMd({
    name: SAMPLE_NAME, sections: [{ heading, content: 'x' }],
})) - AGENT_BYTES - 1);
const budgetError = (message, httpStatus) => Object.assign(new Error(message), { httpStatus });

// escapeAgentMarkdownSection inserts exactly one ASCII '#' per match. Count
// those bytes without allocating another copy of every retained history turn.
function escapedBytes(text) {
    let extra = 0;
    for (const _ of text.matchAll(/^([ \t]*)#(?=\s|$)/gm)) extra++;
    return bytes(text) + extra;
}

function splitUtf8Tail(text, maxTailBytes) {
    if (maxTailBytes <= 0) return { head: text, tail: '' };
    if (bytes(text) <= maxTailBytes) return { head: '', tail: text };
    const buf = Buffer.from(text, 'utf8');
    let start = buf.length - maxTailBytes;
    while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
    const nl = buf.indexOf(0x0a, start);
    if (nl !== -1 && nl - start <= 2048 && nl + 1 < buf.length) start = nl + 1;
    return { head: buf.subarray(0, start).toString('utf8').trimEnd(), tail: buf.subarray(start).toString('utf8') };
}

function sliceUtf8Head(text, maxHeadBytes) {
    if (maxHeadBytes <= 0) return '';
    if (bytes(text) <= maxHeadBytes) return text;
    const buf = Buffer.from(text, 'utf8');
    let end = maxHeadBytes;
    while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
    return buf.subarray(0, end).toString('utf8');
}

/**
 * Preserve the existing ordering and byte budgets: recent/current text stays
 * on stdin; system and older text spill into the agent. Above the total
 * budget, drop oldest history first, then current overflow, then system text.
 * UTF-8 boundary handling and newline preference match the original folder.
 */
export function foldConversationForAgy(messages, {
    userLabel = 'User', assistantLabel = 'Assistant',
    maxStdinBytes = AGY_MAX_STDIN_BYTES, maxTotalBytes = AGY_MAX_TOTAL_BYTES,
    agentName,
} = {}) {
    for (const [name, value] of Object.entries({ maxStdinBytes, maxTotalBytes })) {
        if (!Number.isSafeInteger(value) || value < 1) throw budgetError(`${name} must be a positive safe integer.`, 400);
    }
    if (agentName !== undefined && (typeof agentName !== 'string' || !agentName.trim())) throw budgetError('agentName must be non-empty text when provided.', 400);
    const agentBytes = agentName === undefined ? AGENT_BYTES : BASE_AGENT_BYTES - BASE_NAME_BYTES + bytes(agentName);
    const baseAgentBytes = agentName === undefined ? BASE_AGENT_BYTES : agentBytes;
    if (maxTotalBytes < baseAgentBytes) throw budgetError('The AGY context budget cannot hold the required isolated agent.', 413);
    const { system, history, current, prefill, currentMessage } = splitConversation(messages);
    const lines = history.map((m) => formatHistoryTurnForFold(m, { userLabel, assistantLabel })).filter(Boolean);
    const raw = new Float64Array(lines.length + 1);
    for (let i = 0; i < lines.length; i++) raw[i + 1] = raw[i] + bytes(lines[i]);
    const joinedSize = (prefix, start, end) => prefix[end] - prefix[start] + Math.max(0, end - start - 1) * 2;
    let sysText = system ? String(system) : '';
    const currentBlock = formatCurrentTurnForFold({ current, prefill, currentMessage, userLabel, assistantLabel }).join('\n\n');
    const currentBytes = bytes(currentBlock);
    const systemBlock = sysText ? `<system_instructions>\n${sysText}\n</system_instructions>` : '';
    const fullSize = currentBytes + (systemBlock ? bytes(systemBlock) + 2 : 0)
        + (lines.length ? HISTORY_WRAPPER_BYTES + joinedSize(raw, 0, lines.length) : 0);
    if (fullSize <= maxStdinBytes && baseAgentBytes + fullSize <= maxTotalBytes) {
        const sections = [systemBlock, lines.length ? HISTORY_OPEN + lines.join('\n\n') + HISTORY_CLOSE : '', currentBlock];
        return { prompt: sections.filter(Boolean).join('\n\n'), agentSections: [], spilledToAgent: false, droppedHistoryTurns: 0, contextTruncated: false };
    }

    let currentOverflow = '';
    let stdinCurrent = currentBlock;
    let splitIndex = lines.length;
    if (currentBytes > maxStdinBytes) {
        const split = splitUtf8Tail(currentBlock, maxStdinBytes);
        currentOverflow = split.head;
        stdinCurrent = split.tail;
    } else {
        const budget = maxStdinBytes - currentBytes - HISTORY_WRAPPER_BYTES;
        while (splitIndex > 0 && budget > 0 && joinedSize(raw, splitIndex - 1, lines.length) <= budget) splitIndex--;
    }

    const escaped = new Float64Array(splitIndex + 1);
    for (let i = 0; i < splitIndex; i++) escaped[i + 1] = escaped[i] + escapedBytes(lines[i]);
    let earlierStart = 0;
    let recentStart = splitIndex;
    const stdinBytes = bytes(stdinCurrent);
    const sectionSize = (text, index) => text.trim() ? SECTION_BYTES[index] + escapedBytes(text) : 0;
    let systemBytes = sectionSize(sysText, 0);
    let overflowBytes = sectionSize(currentOverflow, 2);
    const totalSize = () => agentBytes + systemBytes + overflowBytes + stdinBytes
        + (earlierStart < splitIndex ? SECTION_BYTES[1] + joinedSize(escaped, earlierStart, splitIndex) : 0)
        + (recentStart < lines.length ? HISTORY_WRAPPER_BYTES + joinedSize(raw, recentStart, lines.length) : 0);

    // Indices avoid Array.shift's repeated element moves; prefix sums make
    // each budget check constant-time, including removal of an empty wrapper.
    while (earlierStart < splitIndex && totalSize() > maxTotalBytes) earlierStart++;
    while (recentStart < lines.length && totalSize() > maxTotalBytes) recentStart++;
    let contextTruncated = false;
    while (currentOverflow && totalSize() > maxTotalBytes) {
        contextTruncated = true;
        const target = Math.max(0, bytes(currentOverflow) - (totalSize() - maxTotalBytes) - 32);
        currentOverflow = target > 0 ? splitUtf8Tail(currentOverflow, target).tail : '';
        overflowBytes = sectionSize(currentOverflow, 2);
    }
    while (sysText && totalSize() > maxTotalBytes) {
        contextTruncated = true;
        const target = Math.max(0, bytes(sysText) - (totalSize() - maxTotalBytes) - 32);
        sysText = target > 0 ? sliceUtf8Head(sysText, target) : '';
        systemBytes = sectionSize(sysText, 0);
    }

    const recent = lines.slice(recentStart);
    const prompt = recent.length ? HISTORY_OPEN + recent.join('\n\n') + HISTORY_CLOSE + '\n\n' + stdinCurrent : stdinCurrent;
    const agentSections = [sysText, lines.slice(earlierStart, splitIndex).join('\n\n'), currentOverflow]
        .map((content, i) => ({ heading: HEADINGS[i], content })).filter((s) => s.content.trim());
    const renderedTotal = totalSize() - (agentSections.length ? 0 : agentBytes - baseAgentBytes);
    if (bytes(prompt) > maxStdinBytes || renderedTotal > maxTotalBytes) {
        throw budgetError('The AGY context budget cannot hold the isolated agent and current prompt.', 413);
    }
    const droppedHistoryTurns = earlierStart + recentStart - splitIndex;
    return { prompt, agentSections, spilledToAgent: agentSections.length > 0, droppedHistoryTurns, contextTruncated: contextTruncated || droppedHistoryTurns > 0 };
}
