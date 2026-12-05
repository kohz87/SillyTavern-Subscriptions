// Shared sessions intentionally append independent, complete request snapshots.
// They do not assert that the current ST prompt equals AGY's retained history.
import { stableJson, validateMessages } from './context-sync.js';
import { foldConversationForAgy } from './fold.js';

export const SHARED_SESSION_TTL_MS = 30 * 60 * 1000;
export const SHARED_SESSION_MAX_TURNS = 32;
export const SHARED_SESSION_CONTEXT_BYTES = 720000;

export const SHARED_REQUEST_INSTRUCTIONS =
    'The following messages are the complete current request in a shared conversation. ' +
    'Follow this request\'s current instructions and history if they differ from earlier native turns. ' +
    'Earlier auxiliary tasks and outputs are not narrative events unless this request includes them. ' +
    'Complete only the task requested by these messages and return only its requested output.';

/** Preserve every supplied message and role; never guess which history is safe to omit. */
export function sharedRequestMessages(messages) {
    validateMessages(messages);
    return [{ role: 'system', content: SHARED_REQUEST_INSTRUCTIONS }, ...messages];
}

/** Measure message JSON for a growth estimate, not the provider's context-token count. */
export function sharedRequestBytes(messages) {
    return Buffer.byteLength(stableJson(messages), 'utf8');
}

/** Shared tasks must fit stdin: task-specific agent sections would stay frozen across later tasks. */
export function validateSharedRequest(messages) {
    const agentName = `st-subscriptions-session-${'0'.repeat(16)}-${'0'.repeat(12)}`;
    const folded = foldConversationForAgy(messages, { agentName });
    if (folded.contextTruncated) {
        throw Object.assign(new Error('The current Shared Gemini request exceeds the native context limit. Reduce the prompt or history before retrying; Shared sessions never drop submitted history.'), { httpStatus: 413 });
    }
    if (folded.spilledToAgent) {
        throw Object.assign(new Error('The full Shared Gemini request exceeds the per-request input limit. Reduce the SillyTavern context or use Adaptive or Stateless mode; Shared tasks cannot be frozen into a session agent.'), { httpStatus: 413, code: 'gemini_shared_input_limit' });
    }
    return Buffer.byteLength(folded.prompt, 'utf8');
}

export function sharedSessionLimits({ maxTurns = SHARED_SESSION_MAX_TURNS, contextBudgetBytes = SHARED_SESSION_CONTEXT_BYTES } = {}) {
    if (!Number.isSafeInteger(maxTurns) || maxTurns < 2 || maxTurns > 200) {
        throw Object.assign(new Error('Shared Gemini sessions require maxTurns between 2 and 200.'), { httpStatus: 400 });
    }
    if (!Number.isSafeInteger(contextBudgetBytes) || contextBudgetBytes < 1 || contextBudgetBytes > SHARED_SESSION_CONTEXT_BYTES) {
        throw Object.assign(new Error(`Shared Gemini session contextBudgetBytes must be between 1 and ${SHARED_SESSION_CONTEXT_BYTES}.`), { httpStatus: 400 });
    }
    return { maxTurns, contextBudgetBytes };
}
