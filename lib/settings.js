// ──────────────────────────────────────────────
// Per-request settings extraction
// ──────────────────────────────────────────────
//
// The companion UI extension injects a `subscriptions` object into the request
// body via SillyTavern's `custom_include_body` channel — the only per-request
// path ST's backend forwards unconditionally for Custom sources. Layout:
//
//   subscriptions:
//     provider: claude | codex | gemini      (optional — normally inferred from the model id)
//     show_reasoning: true
//     claude:  { backend, effort, thinking, thinking_budget, identity_mode, use_resume, fast_mode }
//     codex:   { backend, effort, service_tier, reasoning_summary, verbosity }
//     gemini:  { backend, effort, session_mode, session_id, workload, session_epoch,
//                session_ttl_minutes, session_max_turns, session_reset, diagnostics }
//
// The legacy namespaces of the three predecessor plugins (`claude_subscription`,
// `codex_subscription`, `gemini_subscription`) are still honoured so an old
// companion panel keeps working during migration. Direct API users can also
// send the standard OpenAI `reasoning_effort` and (GPT-5 family) `verbosity`
// fields. Claude fast mode draws Extra Usage credits, so it is read ONLY from
// the subscriptions / claude_subscription namespaces — never from a generic
// top-level field another client might send.

import { extractStops } from './common/stops.js';

export const PROVIDERS = ['claude', 'codex', 'gemini'];

export const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const CLAUDE_THINKING = ['off', 'adaptive', 'on'];
// 'ultra' stays accepted for old saved panels; the Codex runner maps it down.
export const CODEX_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
export const CODEX_SUMMARIES = ['auto', 'concise', 'detailed', 'none'];
export const CODEX_SERVICE_TIERS = ['standard', 'priority', 'ultrafast'];
export const CODEX_VERBOSITY = ['low', 'medium', 'high'];
export const GEMINI_EFFORTS = ['low', 'medium', 'high'];
export const GEMINI_SESSION_MODES = ['stateless', 'adaptive', 'persistent', 'shared'];
export const GEMINI_SESSION_TTL_MINUTES = 360;
export const GEMINI_SHARED_TTL_MINUTES = 30;
export const GEMINI_SHARED_MAX_TURNS = 32;

const oneOf = (list, value, fallback) => (list.includes(value) ? value : fallback);
const lower = (v) => (typeof v === 'string' ? v.trim().toLowerCase() : v);
const bool = (...candidates) => {
    for (const c of candidates) if (typeof c === 'boolean') return c;
    return undefined;
};
const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
// Preserve exact identities: trimming or truncating them could join unrelated
// chats. Invalid/missing identities never become a shared default session.
const sessionString = (value, maxLength) => typeof value === 'string'
    && value.trim().length > 0 && value.length <= maxLength && !/[\u0000-\u001f\u007f]/u.test(value)
    ? value : undefined;
const sessionTtl = (value, mode) => Number.isInteger(value) && value >= 1 && value <= 10080
    ? value : mode === 'shared' ? GEMINI_SHARED_TTL_MINUTES : GEMINI_SESSION_TTL_MINUTES;
const sharedMaxTurns = (value) => Number.isInteger(value) && value >= 2 && value <= 200
    ? value : GEMINI_SHARED_MAX_TURNS;
const positiveInt = (...values) => {
    const value = values.find((candidate) => Number.isFinite(candidate) && candidate >= 1);
    return value === undefined ? undefined : Math.floor(value);
};
const preferredOption = (allowed, preferred, fallback) => oneOf(allowed, preferred) ?? oneOf(allowed, fallback);

/** Legacy backend vocabularies → the unified one. Default: subscription. */
function normalizeBackend(value) {
    // Only strings name backends. JSON objects can shadow toString/valueOf;
    // coercing them must not turn malformed settings into a request failure.
    const v = typeof value === 'string' ? value.toLowerCase() : '';
    if (v === 'auto') return 'auto';
    if (['api', 'direct', 'key'].includes(v)) return 'api';
    return 'subscription'; // includes legacy cli/agy/codex/sdk/oauth and unknown values
}

/**
 * @param {object} body OpenAI chat completions request body
 * @returns {{
 *   provider: string|undefined,
 *   showReasoning: boolean,
 *   reasoningEffort: string|undefined,
 *   maxTokens: number|undefined,
 *   stops: string[],
 *   temperature: number|undefined,
 *   topP: number|undefined,
 *   claude: object, codex: object, gemini: object,
 * }}
 */
export function extractRequestSettings(body) {
    body = body ?? {};
    const ns = obj(body.subscriptions);
    const [claudeNs, codexNs, geminiNs] = PROVIDERS.map((provider) => ({
        ...obj(body[`${provider}_subscription`]), ...obj(ns[provider]),
    }));

    const genericEffort = typeof body.reasoning_effort === 'string'
        ? body.reasoning_effort
        : (typeof body.reasoning?.effort === 'string' ? body.reasoning.effort : undefined);

    const showReasoning = bool(ns.show_reasoning, claudeNs.show_reasoning, codexNs.show_reasoning, geminiNs.show_reasoning) ?? true;
    const geminiSessionMode = oneOf(GEMINI_SESSION_MODES, geminiNs.session_mode, 'stateless');

    return {
        provider: oneOf(PROVIDERS, typeof ns.provider === 'string' ? ns.provider.toLowerCase() : undefined),
        showReasoning,
        reasoningEffort: genericEffort,
        maxTokens: positiveInt(body.max_tokens, body.max_completion_tokens),
        stops: extractStops(body),
        temperature: Number.isFinite(body.temperature) ? body.temperature : undefined,
        topP: Number.isFinite(body.top_p) ? body.top_p : undefined,
        claude: {
            backend: normalizeBackend(claudeNs.backend),
            effort: preferredOption(CLAUDE_EFFORTS, claudeNs.effort, genericEffort),
            thinking: oneOf(CLAUDE_THINKING, claudeNs.thinking, 'adaptive'),
            thinkingBudget: positiveInt(claudeNs.thinking_budget),
            identityMode: claudeNs.identity_mode === true,
            useResume: claudeNs.use_resume !== false,
            // Extra Usage credits — opt-in through the panel's namespace only.
            fastMode: bool(claudeNs.fast_mode, claudeNs.fastMode) ?? false,
        },
        codex: {
            backend: normalizeBackend(codexNs.backend),
            effort: preferredOption(CODEX_EFFORTS, codexNs.effort, genericEffort),
            serviceTier: oneOf(CODEX_SERVICE_TIERS, codexNs.service_tier, 'standard'),
            reasoningSummary: oneOf(CODEX_SUMMARIES, codexNs.reasoning_summary, 'auto'),
            // undefined = not chosen ('auto' / nothing sent); the runner picks its own default.
            verbosity: preferredOption(CODEX_VERBOSITY, lower(codexNs.verbosity), lower(body.verbosity)),
        },
        gemini: {
            backend: normalizeBackend(geminiNs.backend),
            ...(geminiNs.canonical_context === true ? { canonicalContext: true } : {}),
            // Preserve explicit intent even when its scope is incompatible:
            // the runner rejects it instead of silently selecting another path.
            ...(geminiNs.partitioned_snapshot === true ? { partitionedSnapshot: true } : {}),
            effort: preferredOption(GEMINI_EFFORTS, geminiNs.effort, genericEffort),
            sessionMode: geminiSessionMode,
            sessionId: sessionString(geminiNs.session_id, 2048),
            workload: sessionString(geminiNs.workload, 96) ?? 'unspecified',
            sessionEpoch: sessionString(geminiNs.session_epoch, 96) ?? '0',
            sessionTtlMinutes: sessionTtl(geminiNs.session_ttl_minutes, geminiSessionMode),
            ...(geminiSessionMode === 'shared' ? {
                sessionMaxTurns: sharedMaxTurns(geminiNs.session_max_turns),
                sessionReset: geminiNs.session_reset === true,
                ...(geminiNs.session_pool === true ? { sessionPool: true } : {}),
                ...(geminiNs.exact_narrative === true && geminiNs.session_pool === true && geminiNs.workload === 'narrative'
                    ? { exactNarrative: true } : {}),
            } : {}),
            diagnostics: bool(geminiNs.diagnostics) ?? false,
            // Append mode (lib/gemini/append-lane.js): off unless the request asks for it.
            ...(geminiNs.append_mode === true ? { appendMode: true, ...(geminiNs.append_restore === true ? { appendRestore: true } : {}) } : {}),
            // Main-chat turn kind and chat identity: the append lane key and diagnostic labels (lib/gemini/prefix-diag.js).
            ...(sessionString(geminiNs.diag_turn, 32) ? { diagTurn: sessionString(geminiNs.diag_turn, 32) } : {}),
            ...(sessionString(geminiNs.diag_chat, 2048) ? { diagChat: sessionString(geminiNs.diag_chat, 2048) } : {}),
        },
    };
}
