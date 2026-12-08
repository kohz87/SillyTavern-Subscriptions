// ──────────────────────────────────────────────
// Gemini provider — chat runner
// ──────────────────────────────────────────────
//
// backend = subscription → agy print mode on the Google sign-in only. When
//                          agy's settings.json is set up for API-key billing
//                          (modelProvider, or a GOOGLE_GEMINI_BASE_URL) the
//                          request is refused, and agy always runs with every
//                          Gemini key / base-URL / gateway variable removed.
// backend = api          → direct OpenAI-compatible HTTP with a Gemini key to
//                          Google's OpenAI-compatible endpoint, or to the base
//                          URL that comes from the same place as the key.
// backend = auto         → agy when installed, following agy's own
//                          configuration (including its API-key mode); else
//                          the api backend when a key exists.
//
// agy turns run the isolated chat agent (see agy.js). The CLI takes one text
// prompt on STDIN, which agy caps at 48,000 tokens (192,000 bytes) before
// tail-truncating the end of the conversation. Short chats are folded directly
// into STDIN; longer chats spill <system_instructions> and older history turns
// into a per-run custom agent definition (sent via systemInstruction, which is
// exempt from the per-step STDIN cap) so the recent history and current user
// turn at the end of STDIN are never truncated. Images on the current turn are
// refused on agy (use the api backend); older ones become "[image omitted]".

import { homedir } from 'node:os';
import { isForeignKey } from '../common/keys.js';
import {
    agyLaunchSpec, agyVersion, runAgy, readAntigravitySettings, agyBilling,
    CHAT_AGENT_MD, sessionAgentMatches,
} from './agy.js';
import { resolveGeminiModel, listGeminiModels, geminiCatalog, agyModelId } from './models.js';
import { runOpenAiCompat } from '../common/openai-compat.js';
import { splitConversation } from '../common/messages.js';
import { foldConversationForAgy } from './fold.js';
import { toOpenAiUsage } from '../common/sse.js';
import { abortError } from '../common/abort.js';
import { bearerFromRequest } from '../claude/env.js';
import { envFlag } from '../common/platform.js';
import { getGeminiSessionManager } from './session-manager.js';
import { stableJson } from './context-sync.js';
import { createAgyUsageTracker, mapAgyTurnUsage, createAgyContextObserver } from './usage.js';
import { planContextTransport } from './context-manifest.js';
import { auditContextBudget } from './context-budget.js';
import { completionDiscardReason } from './session-policy.js';
import { observeSubscriptionSuccess } from './account.js';
import { recordPrefixDiag } from './prefix-diag.js';
import { isMainTurn, runAppendTurn } from './append-lane.js';

const TAG = '[subscriptions/gemini]';
const GOOGLE_OPENAI_COMPAT_BASE = 'https://generativelanguage.googleapis.com/v1beta/openai';
const GOOGLE_HOST = 'generativelanguage.googleapis.com';
export { foldConversationForAgy } from './fold.js';

/** Keys that clearly belong to another vendor (SillyTavern's Custom API key field is shared). */
export function isOtherVendorKey(key) {
    return isForeignKey('gemini', key);
}

/**
 * Key + base URL for the direct API backend. The base URL is paired with the
 * key's source, so a key never travels to an endpoint configured for another
 * one:
 *   ST_SUBSCRIPTIONS_GEMINI_BASE_URL          explicit override, any key
 *   GEMINI_API_KEY / GOOGLE_API_KEY (env)     GOOGLE_GEMINI_BASE_URL (env)
 *   agy settings.json env block               GOOGLE_GEMINI_BASE_URL from the same block
 *   Custom API key field / plugin key         Google's endpoint (set the override for anything else)
 * @param {import('express').Request|null} req
 * @param {{ settings?: object|null, env?: Record<string,string|undefined> }} [opts] test seams
 */
export function discoverGeminiApiCredentials(req, { settings = readAntigravitySettings(), env = process.env } = {}) {
    const pick = (v) => (typeof v === 'string' && v.trim().length > 0 ? v.trim() : null);
    const header = pick(bearerFromRequest(req));
    const candidates = [
        [header && !isOtherVendorKey(header) ? header : null, 'api-key-field'],
        [pick(env.ST_SUBSCRIPTIONS_GEMINI_API_KEY), 'ST_SUBSCRIPTIONS_GEMINI_API_KEY'],
        [pick(env.GEMINI_API_KEY), 'GEMINI_API_KEY'],
        [pick(env.GOOGLE_API_KEY), 'GOOGLE_API_KEY'],
        [pick(settings?.env?.GEMINI_API_KEY), 'antigravity-settings'],
    ];
    const hit = candidates.find(([key]) => key);
    if (!hit) return null;
    const [key, source] = hit;
    let baseUrl = pick(env.ST_SUBSCRIPTIONS_GEMINI_BASE_URL);
    if (!baseUrl) {
        if (source === 'antigravity-settings') baseUrl = pick(settings?.env?.GOOGLE_GEMINI_BASE_URL);
        else if (source === 'GEMINI_API_KEY' || source === 'GOOGLE_API_KEY') baseUrl = pick(env.GOOGLE_GEMINI_BASE_URL);
    }
    return { key, baseUrl: baseUrl || GOOGLE_OPENAI_COMPAT_BASE, source };
}

function mapAgyUsage(u) {
    if (!u) return null;
    return toOpenAiUsage({
        input: Math.max(0, (u.input_tokens ?? 0) - (u.cache_read_tokens ?? 0)),
        output: u.output_tokens ?? 0,
        cacheRead: u.cache_read_tokens ?? 0,
        reasoning: u.thinking_tokens ?? 0,
    });
}

const hasImage = (m) => Array.isArray(m?.content) && m.content.some((p) => p?.type === 'image_url');

function errorType(err) {
    if (err?.httpStatus === 429) return 'rate_limit_error';
    return err?.httpStatus && err.httpStatus < 500 ? 'invalid_request_error' : 'server_error';
}

function inputAccountingMode(fallback) {
    const mode = process.env.ST_SUBSCRIPTIONS_AGY_INPUT_TOKENS;
    if (mode === undefined || mode === '') return fallback;
    if (mode === 'uncached' || mode === 'inclusive') return mode;
    throw Object.assign(new Error('ST_SUBSCRIPTIONS_AGY_INPUT_TOKENS must be "uncached" or "inclusive".'), { httpStatus: 400 });
}

async function sessionFingerprint(resolved, settings, allowApiKey, inputMode) {
    const launch = agyLaunchSpec();
    const billing = agyBilling();
    // Persisted only as a SHA-256 digest by the manager. No credential files
    // or key material are read for session identity. Reset after changing the
    // signed-in account within the same AGY home directory.
    return stableJson({
        format: settings.gemini.sessionMode === 'shared' ? 'agy-shared-request-snapshot-v1' : 'agy-native-session-v1',
        launch,
        version: launch ? await agyVersion(launch) : null,
        home: homedir(),
        backend: settings.gemini.backend,
        model: resolved.agyModel,
        effort: resolved.agyEffort ?? null,
        allowApiKey,
        modelProvider: billing.modelProvider,
        baseUrl: billing.baseUrl,
        settingsBaseUrl: billing.settingsBaseUrl,
        agentTemplate: CHAT_AGENT_MD,
        sandbox: envFlag('ST_SUBSCRIPTIONS_AGY_SANDBOX', true),
        inputMode,
        // Shared tasks may use different local output stops. A matched stop
        // still invalidates the checkpoint; changing the list alone doesn't
        // change the native runtime or require a different conversation.
        stops: settings.gemini.sessionMode === 'shared' && settings.gemini.exactNarrative !== true ? null : settings.stops ?? [],
    });
}

function logAgyTurn(resolved, allowApiKey, folded, session = null) {
    if (folded.droppedHistoryTurns > 0) {
        console.warn(`${TAG} conversation exceeded agy's context ceiling; dropped ${folded.droppedHistoryTurns} oldest history turn(s) so recent history and the current turn stay intact`);
    }
    const effortNote = resolved.agyEffort ? ` --effort ${resolved.agyEffort}` : (resolved.effort ? ` (effort ${resolved.effort})` : '');
    const spillNote = folded.spilledToAgent ? ' (long context partitioned into agent systemInstruction + STDIN)' : '';
    const sessionNote = session ? ` [session ${session.action}: ${session.reason}]` : '';
    console.log(`${TAG} ${resolved.agyModel}${effortNote} via agy${allowApiKey ? ' (agy API-key mode)' : ''}${spillNote}${sessionNote}`);
}

async function runNativeSession({ messages, resolved, settings, writer, signal, allowApiKey }) {
    const config = settings.gemini;
    if (!config.sessionId || !config.workload || config.workload === 'unspecified') {
        throw Object.assign(new Error('Gemini native sessions require an explicit session_id and workload. Enable sessions in the SillyTavern panel for a named chat, or use Stateless mode.'), { httpStatus: 400 });
    }
    const inputMode = inputAccountingMode('uncached');
    const shared = config.sessionMode === 'shared';
    const exactNarrative = config.exactNarrative === true;
    const partitionedSnapshot = config.partitionedSnapshot === true;
    const identity = {
        sessionId: config.sessionId, workload: config.workload, sessionEpoch: config.sessionEpoch ?? '0',
        ...(shared ? { sessionMode: 'shared', ...(config.sessionPool === true ? { sessionPool: true } : {}) } : {}),
    };
    // Read-only audit before the session manager's preflight so oversized
    // requests also produce actionable, text-free diagnostics. An audit error
    // must not change generation, session state, billing, or rejection policy.
    if (shared && config.diagnostics) {
        try {
            console.log(`${TAG} context budget`,JSON.stringify(auditContextBudget(messages,{partitionedSnapshot})));
        } catch {
            console.warn(`${TAG} context budget audit unavailable`);
        }
    }
    const fingerprint = await sessionFingerprint(resolved, settings, allowApiKey, inputMode);
    const finalUsage = await getGeminiSessionManager().withSession({
        identity, mode: config.sessionMode, fingerprint, messages, signal, exactNarrative, partitionedSnapshot,
        verifyResumeAgent: sessionAgentMatches,
        retentionMs: (config.sessionTtlMinutes ?? (shared ? 30 : 360)) * 60 * 1000,
        ...(shared ? { resetRequest: config.sessionReset === true, maxTurns: config.sessionMaxTurns ?? 32 } : {}),
        ...(identity.sessionPool ? { runtimeModel: resolved.agyModel, runtimeEffort: resolved.agyEffort ?? null } : {}),
    }, async (lease) => {
        // The manager snapshots input before queueing. Use that same snapshot
        // for generation and checkpointing, even if the caller mutates its
        // request object while an earlier turn holds this session's lock.
        if (config.diagnostics && lease.contextDiff) {
            console.log(`${TAG} context mismatch`, JSON.stringify({
                reason: lease.reason, ...lease.contextDiff,
            }));
        }
        const folded = lease.partitionedSnapshot ? {
            prompt: lease.partitionedSnapshot.prompt,
            agentSections: lease.partitionedSnapshot.agentSections,
            spilledToAgent: lease.action === 'new', droppedHistoryTurns: 0, contextTruncated: false,
        } : foldConversationForAgy(lease.deltaMessages, { agentName: lease.agentName });
        // A frozen session agent can contain the initial large prompt, but
        // rewriting it mid-conversation changes native history semantics.
        if (exactNarrative && folded.spilledToAgent) {
            throw Object.assign(new Error('Verified narrative append must fit the unchanged Shared input guard.'), { httpStatus: 413 });
        }
        if (lease.action === 'resume' && folded.spilledToAgent) {
            throw Object.assign(new Error('This new Gemini turn exceeds the native session input limit. Reset this chat\'s session to rebuild it with the full current prompt.'), { httpStatus: 409 });
        }
        if (folded.contextTruncated) {
            throw Object.assign(new Error('The assembled prompt exceeds the Gemini native session context limit. Reduce the prompt or history before retrying; a truncated request cannot be retained as a native session.'), { httpStatus: 413 });
        }
        logAgyTurn(resolved, allowApiKey, folded, lease);
        const tracker = createAgyUsageTracker({
            previousUsage: lease.previousUsage,
            previousStepIndex: lease.previousStepIndex,
            resuming: lease.action === 'resume',
            inputMode,
        });
        const contextObserver = createAgyContextObserver({ previousStepIndex: lease.previousStepIndex, inputMode });
        const result = await runAgy({
            prompt: folded.prompt,
            agentSections: lease.action === 'new' ? folded.agentSections : [],
            model: resolved.agyModel,
            effort: resolved.agyEffort,
            allowApiKey,
            signal,
            conversationId: lease.conversationId,
            sessionAgent: { name: lease.agentName, hash: lease.agentHash },
            requireNamedAgent: partitionedSnapshot,
            requireAgentLoadProof: partitionedSnapshot && lease.action === 'new',
            previousStepIndex: lease.previousStepIndex,
            onEvent: (event) => { tracker.observe(event); contextObserver.observe(event); },
            onText: (delta) => writer.pushText(delta),
            onReasoning: settings.showReasoning ? (delta) => writer.pushReasoning(delta) : undefined,
        });
        if (signal?.aborted) throw abortError();
        writer.flushTail();
        const measurement = tracker.finish({ complete: result.complete });
        const contextTelemetry = contextObserver.finish();
        const discardReason = completionDiscardReason({
            stopped: !!(result.stopped || writer.stopMatched),
            finalResponseMatches: result.finalResponseMatches !== false,
            complete: !!result.complete, hasConversationId: !!result.conversationId,
            prefill: !!writer.strippedPrefill || lease.deltaMessages.at(-1)?.role === 'assistant',
            hasResponse: !!result.response?.trim(), responseMatches: writer.text === result.response,
        }) ?? ((!shared || exactNarrative || partitionedSnapshot) && contextTelemetry.checkpointObserved ? 'native_checkpoint_observed' : null)
            // lastStepIndex alone can be inherited from the previous
            // checkpoint, or advance on user_input without a completed reply.
            // A fresh indexed DONE agent_response is required for exact append.
            ?? ((exactNarrative || partitionedSnapshot) && (!contextTelemetry.latestGeneration
                || !Number.isSafeInteger(measurement.lastStepIndex)
                || measurement.lastStepIndex < contextTelemetry.latestGeneration.stepIndex)
                ? 'native_step_unverified' : null);
        if (discardReason) {
            lease.discard(discardReason);
        } else {
            lease.commit({
                conversationId: result.conversationId,
                agentName: result.agentName,
                agentHash: result.agentHash,
                responseText: writer.text,
                usage: measurement.cumulativeUsage,
                lastStepIndex: measurement.lastStepIndex,
                lastUsage: measurement.usage,
                usageSource: measurement.source,
                usageWarning: measurement.warning,
            });
        }
        if (config.diagnostics) {
            // Metadata and counters only: no prompts, replies, account IDs,
            // bearer tokens or API keys enter the diagnostic log.
            console.log(`${TAG} native session`, JSON.stringify({
                mode: config.sessionMode,
                contextPolicy: lease.contextPolicy,
                sessionPool: identity.sessionPool === true, model: resolved.agyModel,
                effort: resolved.agyEffort ?? null, workload: config.workload,
                action: lease.action, reason: lease.reason,
                conversationId: result.conversationId,
                retained: !discardReason, discardReason,
                usage: measurement.usage, usageSource: measurement.source, usageWarning: measurement.warning,
                contextTelemetry,
            }));
        }
        observeSubscriptionSuccess({ backend: settings.gemini.backend, allowApiKey, result, signal });
        return measurement.usage;
    });
    // Commit the checkpoint before signaling a completed HTTP response.
    if (signal?.aborted) throw abortError();
    writer.finish({ usage: finalUsage });
}

async function runViaAgy({ messages, model, settings, writer, signal, allowApiKey }) {
    const { currentMessage } = splitConversation(messages);
    if (hasImage(currentMessage)) {
        throw Object.assign(new Error('Images are not supported through the Antigravity CLI (agy) backend. Switch the Gemini backend to "API" to send images, or remove the image.'), { httpStatus: 400 });
    }
    const omitted = (messages ?? []).filter(hasImage).length;
    if (omitted) console.warn(`${TAG} agy takes text only: ${omitted} earlier message(s) with images sent as "[image omitted]"`);

    await listGeminiModels({ live: false });
    const resolved = resolveGeminiModel(model, settings.gemini.effort, geminiCatalog());
    if (['adaptive', 'persistent', 'shared'].includes(settings.gemini.sessionMode)) {
        return runNativeSession({ messages, resolved, settings, writer, signal, allowApiKey });
    }
    // Append mode (lib/gemini/append-lane.js): main-chat turns only, when the panel turns it on.
    if (settings.gemini.appendMode === true && settings.gemini.diagChat && isMainTurn(settings.gemini.diagTurn)) {
        const run = await runAppendTurn({
            messages, resolved, allowApiKey, signal, writer, chat: settings.gemini.diagChat,
            turn: settings.gemini.diagTurn, showReasoning: settings.showReasoning, restore: settings.gemini.appendRestore === true,
        });
        if (signal?.aborted) throw abortError();
        observeSubscriptionSuccess({ backend: settings.gemini.backend, allowApiKey, result: run.result, signal });
        recordPrefixDiag({ settings, messages, result: run.result, model: resolved.agyModel, turnUsage: run.turnUsage, b2: run.b2 });
        writer.finish({ usage: run.usage });
        return;
    }
    const folded = foldConversationForAgy(messages);
    const inputMode = inputAccountingMode(null);
    logAgyTurn(resolved, allowApiKey, folded);

    const result = await runAgy({
        prompt: folded.prompt,
        agentSections: folded.agentSections,
        model: resolved.agyModel,
        effort: resolved.agyEffort,
        allowApiKey,
        signal,
        onText: (delta) => writer.pushText(delta),
        onReasoning: settings.showReasoning ? (delta) => writer.pushReasoning(delta) : undefined,
    });
    if (signal?.aborted) throw abortError();
    writer.flushTail();
    observeSubscriptionSuccess({ backend: settings.gemini.backend, allowApiKey, result, signal });
    recordPrefixDiag({ settings, messages, result, model: resolved.agyModel });
    writer.finish({ usage: inputMode ? mapAgyTurnUsage(result?.usage, { inputMode }) : mapAgyUsage(result?.usage) });
}

async function runViaDirectApi({ messages, model, settings, writer, signal, creds }) {
    const resolved = resolveGeminiModel(model, settings.gemini.effort, undefined, { forAgy: false });
    const extraBody = {};
    if (resolved.effort) extraBody.reasoning_effort = resolved.effort;
    if (settings.maxTokens) extraBody.max_tokens = settings.maxTokens;
    if (settings.temperature !== undefined) extraBody.temperature = settings.temperature;
    if (settings.topP !== undefined) extraBody.top_p = settings.topP;
    if (settings.stops.length) extraBody.stop = settings.stops.slice(0, 4);
    let host = creds.baseUrl;
    try { host = new URL(creds.baseUrl).host; } catch { /* not a URL */ }
    // Google's endpoint knows bare ids only; other endpoints get the id as routed (google/… kept).
    const apiModel = host === GOOGLE_HOST ? agyModelId(resolved.apiModel) : resolved.apiModel;
    console.log(`${TAG} ${apiModel} via direct API (${creds.source} → ${host}${resolved.effort ? `, effort ${resolved.effort}` : ''})`);
    // An explicit canonical request is never folded, pruned or appended to a
    // previous provider conversation. The API itself may reject unsupported
    // message shapes; preserve that error instead of silently changing input.
    const canonical = settings.gemini.canonicalContext === true;
    const outbound = canonical ? planContextTransport(messages).messagesToSend : messages;
    await runOpenAiCompat({ baseUrl: creds.baseUrl, apiKey: creds.key, model: apiModel, messages: outbound,
        extraBody, writer, signal, tag: TAG, preserveMessages: canonical });
}

/**
 * @param {object} args
 * @param {import('express').Request} args.req
 * @param {object[]} args.messages
 * @param {string} args.model requested model id
 * @param {object} args.settings from extractRequestSettings()
 * @param {import('../common/completion.js').CompletionWriter} args.writer
 * @param {AbortSignal} [args.signal] aborted when the client disconnects or the plugin stops
 */
export async function runGeminiChat({ req, messages, model, settings, writer, signal }) {
    const backend = settings.gemini.backend;
    const cliAvailable = !!agyLaunchSpec();
    try {
        if (settings.gemini.partitionedSnapshot === true && (backend !== 'subscription'
            || settings.gemini.sessionMode !== 'shared' || settings.gemini.sessionPool !== true
            || settings.gemini.workload !== 'narrative' || settings.gemini.exactNarrative === true)) {
            throw Object.assign(new Error('Partitioned Snapshot requires explicit Subscription-only Shared Pool narrative mode, without Verified Append.'), { httpStatus: 400 });
        }
        if (settings.gemini.canonicalContext === true && backend !== 'api') {
            throw Object.assign(new Error('Canonical Gemini context requires explicit API backend selection. No automatic backend or billing fallback.'), { httpStatus: 400 });
        }
        if (backend === 'api') {
            const creds = discoverGeminiApiCredentials(req);
            if (!creds) throw Object.assign(new Error('Gemini backend "API" selected but no key found: set GEMINI_API_KEY (plus GOOGLE_GEMINI_BASE_URL for a compatible endpoint), or paste the key into SillyTavern\'s Custom API key field (plus ST_SUBSCRIPTIONS_GEMINI_BASE_URL for a non-Google endpoint).'), { httpStatus: 400 });
            return await runViaDirectApi({ messages, model, settings, writer, signal, creds });
        }
        if (backend === 'subscription') {
            if (!cliAvailable) throw Object.assign(new Error('Antigravity CLI (agy) not found: install it from https://antigravity.google/cli and sign in by running `agy` once, or switch the Gemini backend to "API".'), { httpStatus: 400 });
            const billing = agyBilling();
            if (billing.subscriptionBlocked) throw Object.assign(new Error(billing.reason), { httpStatus: 400 });
            return await runViaAgy({ messages, model, settings, writer, signal, allowApiKey: false });
        }
        // auto: agy as it is configured; the API backend only without agy.
        if (cliAvailable) return await runViaAgy({ messages, model, settings, writer, signal, allowApiKey: agyBilling().apiKeyMode });
        const creds = discoverGeminiApiCredentials(req);
        if (creds) return await runViaDirectApi({ messages, model, settings, writer, signal, creds });
        throw Object.assign(new Error('Neither the Antigravity CLI (agy) nor a Gemini API key is available. Install agy and sign in, or set GEMINI_API_KEY.'), { httpStatus: 400 });
    } catch (err) {
        // Client gone or plugin stopping: nothing to send; the listener ends the response.
        if (signal?.aborted) return;
        console.error(`${TAG} request failed:`, err instanceof Error ? err.message : err);
        writer.fail(err, { status: err?.httpStatus ?? 500, type: errorType(err) });
    }
}
