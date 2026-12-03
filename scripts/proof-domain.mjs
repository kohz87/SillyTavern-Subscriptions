// Enumerate the actual production decisions, not a rewritten implementation.
import { sessionAction, completionDiscardReason } from '../lib/gemini/session-policy.js';

function assignments(fields) {
    return Array.from({ length: 2 ** fields.length }, (_, mask) => Object.fromEntries(fields.map((key, bit) => [key, !!(mask & (2 ** bit))])));
}
const actionFields = ['present', 'ready', 'expired', 'runtimeMatches', 'contextMatches'];
const completionFields = ['stopped', 'finalResponseMatches', 'complete', 'hasConversationId', 'prefill', 'hasResponse', 'responseMatches'];
const actions = ['adaptive', 'persistent', 'shared'].flatMap((mode) => assignments(actionFields).map((args) => ({ mode, ...args, result: sessionAction({ mode, ...args }) })));
const completions = assignments(completionFields).map((args) => ({ ...args, result: completionDiscardReason(args) }));
process.stdout.write(JSON.stringify({ actionFields, completionFields, actions, completions }));
