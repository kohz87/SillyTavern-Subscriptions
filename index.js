// ──────────────────────────────────────────────
// Subscriptions — UI extension for the `subscriptions` server plugin
// ──────────────────────────────────────────────
//
// This file is the UI EXTENSION (loaded in the browser). The SERVER plugin
// entry is plugin.js. Keeping the extension at the repo root with manifest.json
// makes the repo installable straight from SillyTavern's "Install extension"
// dialog, AND the server plugin auto-installs these same files. When two
// copies load, a window guard keeps exactly one active: a newer copy takes
// over from an older one, and a warning names both folders.
//
// SillyTavern loads extension scripts as ES modules (type="module"), so the
// pure helpers below are exported for the unit tests (test/ui.test.js). The
// browser boot only runs when SillyTavern's global API is present. Everything
// is built on SillyTavern.getContext() / SillyTavern.libs — no relative
// imports — so the file works unchanged from ANY install location.
//
// What it does:
//   • One-click Connect: points SillyTavern's Custom (OpenAI-compatible)
//     source at the plugin's local endpoint and connects exactly once. It
//     never touches the Custom API key field (Custom is keyless in ST, and
//     the api/auto backends read a real key from there). A "scope" picker
//     chooses whether the model list shows every subscription or just one.
//   • Per-provider settings (Claude effort/thinking/identity/resume/fast mode,
//     Codex effort/service tier/reasoning summary/verbosity, Gemini effort,
//     and a subscription / auto / API backend switch for each) injected per
//     request as a `subscriptions` object merged into `custom_include_body`.
//     The merge is structural (SillyTavern's own YAML parser), so JSON, flow,
//     list and commented Include Body texts keep working; plain text is only
//     the fallback when the parser is missing or the text does not parse.
//   • Status & quota panel with per-backend readiness badges: same-origin
//     plugin route first (works from remote browsers), direct listener
//     fallback. Shallow check on first open, deep check on the refresh button.
//
// Injection only fires when the active connection points at this plugin's
// listener, so other Custom endpoints are untouched. The defaults are
// subscription-only for every provider; nothing here ever enables key billing.

export const UI_VERSION = '3.6.1';
export const SETTINGS_VERSION = 5;
export const DEFAULT_BASE = 'http://127.0.0.1:8901';

const MODULE = 'subscriptions';
const PLUGIN_ROUTE = '/api/plugins/subscriptions';
const TAG = '[subscriptions]';
const SELF_URL = import.meta.url;

export const PROVIDER_KEYS = ['claude', 'codex', 'gemini'];
export const SCOPES = ['all', 'claude', 'codex', 'gemini'];
export const BACKENDS = ['subscription', 'auto', 'api'];
export const CLAUDE_EFFORTS = ['auto', 'low', 'medium', 'high', 'xhigh', 'max'];
export const CLAUDE_THINKING = ['adaptive', 'on', 'off'];
// 'ultra' is gone from the picker: for roleplay it is the same as max (the
// server maps it down). Saved 'ultra' values migrate to 'max'.
export const CODEX_EFFORTS = ['auto', 'low', 'medium', 'high', 'xhigh', 'max'];
export const CODEX_TIERS = ['standard', 'priority', 'ultrafast'];
export const CODEX_SUMMARIES = ['auto', 'concise', 'detailed', 'none'];
export const CODEX_VERBOSITY = ['default', 'low', 'medium', 'high'];
export const GEMINI_EFFORTS = ['auto', 'low', 'medium', 'high'];
export const GEMINI_SESSION_MODES = ['stateless', 'adaptive', 'persistent', 'shared'];
export const GEMINI_SESSION_TTL_MINUTES = 360;
export const GEMINI_SHARED_TTL_MINUTES = 30;
export const GEMINI_SHARED_MAX_TURNS = 32;
export const GEMINI_SESSION_EPOCH_KEY = 'subscriptions_gemini_session_epoch';
export const GEMINI_SHARED_MACRO = 'subscriptions_gemini_shared';
export const GEMINI_SHARED_PROFILE_BODY = `subscriptions:\n  provider: gemini\n  gemini: {{${GEMINI_SHARED_MACRO}}}`;

// One-time panel notices (dismissible, persisted until dismissed).
export const NOTICE_IDS = ['customKeyPlaceholder', 'fastModeCost'];

export const defaultSettings = {
    enabled: true,
    endpointBase: DEFAULT_BASE,
    scope: 'all',
    showReasoning: true,
    claude: { backend: 'subscription', effort: 'auto', thinking: 'adaptive', identityMode: false, useResume: true, fastMode: false },
    codex: { backend: 'subscription', effort: 'auto', serviceTier: 'standard', reasoningSummary: 'auto', verbosity: 'default' },
    gemini: {
        backend: 'subscription', effort: 'auto', sessionMode: 'stateless', canonicalContext: false, contextMonitor: false, memoryPressure: false,
        sessionTtlMinutes: GEMINI_SESSION_TTL_MINUTES, diagnostics: false, clientId: '',
        sharedTtlMinutes: GEMINI_SHARED_TTL_MINUTES, sharedMaxTurns: GEMINI_SHARED_MAX_TURNS, sharedPool: false, exactNarrative: false, partitionedSnapshot: false,
        appendMode: true, appendRestore: true,
    },
    notices: [],
    settingsVersion: SETTINGS_VERSION,
};

// ── Small pure helpers ──

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const oneOf = (list, value, fallback) => (list.includes(value) ? value : fallback);
const asBool = (value, fallback) => (typeof value === 'boolean' ? value : fallback);
const clone = (v) => JSON.parse(JSON.stringify(v));
const str = (v) => (typeof v === 'string' && v.trim() ? v : undefined);
const triState = (v) => (v === true ? true : (v === false ? false : null));
const sessionString = (v, maxLength) => typeof v === 'string' && v.trim().length > 0
    && v.length <= maxLength && !/[\u0000-\u001f\u007f]/u.test(v) ? v : undefined;
const sessionTtl = (v, fallback = GEMINI_SESSION_TTL_MINUTES) => Number.isInteger(v) && v >= 1 && v <= 10080 ? v : fallback;
const sharedTtl = (v) => sessionTtl(v, GEMINI_SHARED_TTL_MINUTES);
const sharedMaxTurns = (v) => Number.isInteger(v) && v >= 2 && v <= 200 ? v : GEMINI_SHARED_MAX_TURNS;
const sessionNonce = (v) => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(v) ? v : undefined;

// One provider-field contract serves persisted settings and request injection.
// Keep it in this standalone panel file: auto-installed panels have no imports.
const BOOLEANS = [false, true];
const PROVIDER_FIELDS = Object.fromEntries(Object.entries({
    claude: { backend: BACKENDS, effort: CLAUDE_EFFORTS, thinking: CLAUDE_THINKING, identityMode: BOOLEANS, useResume: BOOLEANS, fastMode: BOOLEANS },
    codex: { backend: BACKENDS, effort: CODEX_EFFORTS, serviceTier: CODEX_TIERS, reasoningSummary: CODEX_SUMMARIES, verbosity: CODEX_VERBOSITY },
    gemini: { backend: BACKENDS, effort: GEMINI_EFFORTS },
}).map(([provider, fields]) => [provider, Object.entries(fields).map(([key, allowed]) => ({
    key, allowed, fallback: defaultSettings[provider][key],
    wireKey: key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`),
}))]));

function providerSettings(provider, value, wire = false) {
    const source = isPlainObject(value) ? value : {};
    const result = {};
    for (const { key, wireKey, allowed, fallback } of PROVIDER_FIELDS[provider]) {
        const raw = provider === 'codex' && key === 'effort' && source[key] === 'ultra' ? 'max' : source[key];
        const normalized = oneOf(allowed, raw, fallback);
        if (wire && ((key === 'effort' && normalized === 'auto') || (key === 'verbosity' && normalized === 'default'))) continue;
        result[wire ? wireKey : key] = normalized;
    }
    return result;
}

function addNotice(s, id) {
    if (!s.notices.includes(id)) s.notices.push(id);
}

/** Numeric dotted-version compare: 1 when a > b, -1 when a < b, 0 when equal or unparseable. */
export function compareVersions(a, b) {
    const pa = String(a ?? '').split('.').map((n) => parseInt(n, 10));
    const pb = String(b ?? '').split('.').map((n) => parseInt(n, 10));
    if (pa.some(Number.isNaN) || pb.some(Number.isNaN)) return 0;
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const x = pa[i] ?? 0;
        const y = pb[i] ?? 0;
        if (x !== y) return x > y ? 1 : -1;
    }
    return 0;
}

// ── Settings: load, validate, migrate ──

/** Pull settings from the three predecessor panels on first run. */
export function migrateLegacy(target, root) {
    const claude = root?.claude_max;
    if (isPlainObject(claude)) {
        if (CLAUDE_EFFORTS.includes(claude.effort)) target.claude.effort = claude.effort;
        if (CLAUDE_THINKING.includes(claude.thinking)) target.claude.thinking = claude.thinking;
        if (typeof claude.showReasoning === 'boolean') target.showReasoning = claude.showReasoning;
        if (typeof claude.identityMode === 'boolean') target.claude.identityMode = claude.identityMode;
        if (typeof claude.useResume === 'boolean') target.claude.useResume = claude.useResume;
        // A prior explicit opt-in, carried over — but fast mode draws Extra
        // Usage credits, so the panel says so once.
        if (claude.fastMode === true) {
            target.claude.fastMode = true;
            addNotice(target, 'fastModeCost');
        }
    }
    const codex = root?.codex_max;
    if (isPlainObject(codex)) {
        if (codex.effort === 'ultra') target.codex.effort = 'max';
        else if (CODEX_EFFORTS.includes(codex.effort)) target.codex.effort = codex.effort;
        if (codex.backend === 'api') target.codex.backend = 'api';
    }
    const gemini = root?.gemini_antigravity;
    if (isPlainObject(gemini)) {
        if (GEMINI_EFFORTS.includes(gemini.effort)) target.gemini.effort = gemini.effort;
        if (gemini.backend === 'api') target.gemini.backend = 'api';
    }
}

export function normalizeUrl(url) {
    return String(url ?? '').trim().replace(/\/+$/, '');
}

/**
 * Listener base URL from user input: http(s) only, no credentials, query or
 * fragment; a pasted /v1, /claude/v1 … suffix is stripped. Empty → default.
 * @returns {string|null} null when the value is not a usable base URL
 */
export function parseEndpointBase(value, { stripRoute = true } = {}) {
    let raw;
    try { raw = normalizeUrl(value); } catch { return null; }
    if (stripRoute) raw = raw.replace(/\/(claude|codex|gemini)?\/?v1$/i, '');
    if (!raw) return DEFAULT_BASE;
    let u;
    try { u = new URL(raw); } catch { return null; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password || u.search || u.hash) return null;
    return raw;
}

/**
 * Validate every persisted field in place: a hand-edited or imported
 * settings.json can carry null sub-objects, unknown enum strings or
 * non-boolean flags. Backends always fall back to 'subscription'.
 */
export function normalizeSettings(s) {
    for (const p of PROVIDER_KEYS) {
        if (!isPlainObject(s[p])) s[p] = clone(defaultSettings[p]);
        Object.assign(s[p], providerSettings(p, s[p]));
    }
    s.enabled = asBool(s.enabled, true);
    s.showReasoning = asBool(s.showReasoning, true);
    s.scope = oneOf(SCOPES, s.scope, 'all');
    // The input control strips a pasted API route once. A saved base may
    // legitimately end in /v1; reloading must never strip it again.
    s.endpointBase = parseEndpointBase(s.endpointBase, { stripRoute: false }) ?? DEFAULT_BASE;

    const g = s.gemini;
    g.sessionMode = oneOf(GEMINI_SESSION_MODES, g.sessionMode, 'stateless');
    g.sessionTtlMinutes = sessionTtl(g.sessionTtlMinutes);
    g.sharedTtlMinutes = sharedTtl(g.sharedTtlMinutes);
    g.sharedMaxTurns = sharedMaxTurns(g.sharedMaxTurns);
    g.sharedPool = asBool(g.sharedPool, false);
    g.exactNarrative = asBool(g.exactNarrative, false);
    g.partitionedSnapshot = !g.exactNarrative && asBool(g.partitionedSnapshot, false);
    g.diagnostics = asBool(g.diagnostics, false);
    g.canonicalContext = asBool(g.canonicalContext, false);
    g.contextMonitor = asBool(g.contextMonitor, false);
    g.memoryPressure = asBool(g.memoryPressure, false);
    g.appendMode = asBool(g.appendMode, true);
    g.appendRestore = asBool(g.appendRestore, true);
    g.clientId = sessionNonce(g.clientId) ?? '';

    s.notices = Array.isArray(s.notices) ? [...new Set(s.notices.filter((n) => NOTICE_IDS.includes(n)))] : [];
    const v = typeof s.settingsVersion === 'string' ? Number(s.settingsVersion) : s.settingsVersion;
    s.settingsVersion = Number.isInteger(v) && v > 0 ? v : 1;
    return s;
}

/** One-shot migrations keyed on settingsVersion (never lowered). */
export function upgradeSettings(s) {
    // 3.0.1: the shipped default became "subscription" (overflow to a key is opt-in).
    if (s.settingsVersion < 2) {
        for (const p of PROVIDER_KEYS) if (s[p].backend === 'auto') s[p].backend = 'subscription';
    }
    // 3.1.0: Connect used to write a placeholder into the Custom API key field,
    // and the fast-mode toggle did not say it bills Extra Usage.
    if (s.settingsVersion < 3) {
        addNotice(s, 'customKeyPlaceholder');
        if (s.claude.fastMode) addNotice(s, 'fastModeCost');
    }
    s.settingsVersion = Math.max(s.settingsVersion, SETTINGS_VERSION);
    return s;
}

/**
 * The validated settings object inside `root` (SillyTavern's extension_settings),
 * created from the defaults plus the predecessor panels on first run.
 */
export function loadSettings(root) {
    let s = root[MODULE];
    if (!isPlainObject(s)) {
        s = clone(defaultSettings);
        root[MODULE] = s;
        migrateLegacy(s, root);
    }
    normalizeSettings(s);
    upgradeSettings(s);
    return s;
}

// ── Endpoint helpers ──

export function endpointFor(settings) {
    const base = normalizeUrl(settings.endpointBase) || DEFAULT_BASE;
    return settings.scope && settings.scope !== 'all' ? `${base}/${settings.scope}/v1` : `${base}/v1`;
}

export function isOurEndpoint(customUrl, settings) {
    const a = normalizeUrl(customUrl).toLowerCase();
    const base = (normalizeUrl(settings.endpointBase) || DEFAULT_BASE).toLowerCase();
    return a !== '' && (a === base || a.startsWith(base + '/'));
}

// ── One-click connect (same selector path as ST's /api-url command) ──

/**
 * Point ST's Custom source at the listener and connect ONCE. The Custom API
 * key field is never written: Custom is keyless in SillyTavern, and a
 * placeholder there would replace (deactivate) the user's real saved key.
 * @param {object} settings
 * @param {Function} [$] jQuery (injectable for tests)
 * @param {object} [toast] toastr (injectable for tests)
 */
export function connect(settings, $ = globalThis.jQuery ?? globalThis.$, toast = globalThis.toastr) {
    try {
        const endpoint = endpointFor(settings);
        if ($('#main_api').val() !== 'openai') $('#main_api').val('openai').trigger('change');
        const wasCustom = $('#chat_completion_source').val() === 'custom';
        // The endpoint MUST be set before the source change: ST's change
        // handler reconnects immediately with whatever URL is current.
        $('#custom_api_url_text').val(endpoint).trigger('input');
        if (wasCustom) $('#api_button_openai').trigger('click');
        else $('#chat_completion_source').val('custom').trigger('change'); // ST's handler reconnects once
        toast?.success?.(`Connecting to ${endpoint} — the model list will populate in a moment.`, 'Subscriptions');
    } catch (err) {
        console.error(`${TAG} connect failed`, err);
        toast?.error?.(String(err), 'Subscriptions');
    }
}

// ── Per-request injection (CHAT_COMPLETION_SETTINGS_READY) ──

/**
 * The per-request `subscriptions` object. Every value is re-validated here, so
 * nothing from persisted settings reaches the request unchecked.
 * @param {object} s panel settings
 * @param {object} [data] ST's generate_data (include_reasoning = "Request model reasoning")
 */
export function buildSubscriptionsBlock(s, data = {}, geminiSession = null) {
    const block = {
        // ST drops streamed reasoning while "Request model reasoning" is off,
        // so don't ask the server to stream any.
        show_reasoning: s?.showReasoning !== false && data?.include_reasoning !== false,
    };
    for (const provider of PROVIDER_KEYS) block[provider] = providerSettings(provider, s?.[provider], true);
    Object.assign(block.gemini, geminiSession);
    if (block.gemini.backend === 'api' && s?.gemini?.canonicalContext === true) block.gemini.canonical_context = true;
    return block;
}

/** Account settings persist this nonce; no hostname, username or transcript is sent. */
export function createGeminiSessionNonce(context, cryptoApi = globalThis.crypto) {
    try {
        if (typeof cryptoApi?.randomUUID === 'function') return sessionNonce(cryptoApi.randomUUID()) ?? null;
        // getRandomValues is also available on HTTP installations where randomUUID
        // and subtle.digest may not be. Never fall back to a weak/truncated hash.
        if (typeof cryptoApi?.getRandomValues === 'function') {
            const bytes = cryptoApi.getRandomValues(new Uint8Array(16));
            bytes[6] = (bytes[6] & 0x0f) | 0x40;
            bytes[8] = (bytes[8] & 0x3f) | 0x80;
            const h = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
            return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
        }
        return typeof context?.uuidv4 === 'function' ? sessionNonce(context.uuidv4()) ?? null : null;
    } catch { return null; }
}

/**
 * Exact identity of an ST chat: per-account nonce + character avatar/group +
 * actual chat file id. Character array indexes, display names and timestamps
 * are deliberately not substitutes for a missing chat identity.
 */
export function geminiChatIdentity(context, clientId) {
    if (!sessionNonce(clientId)) return null;
    const chatId = sessionString(context?.chatId, 2048);
    if (!chatId) return null;
    const group = context?.groupId;
    const isGroup = group !== null && group !== undefined && group !== '';
    let owner;
    if (isGroup) {
        owner = typeof group === 'number' && Number.isSafeInteger(group) && group >= 0
            ? String(group) : sessionString(group, 2048);
    } else {
        owner = sessionString(context?.characters?.[context?.characterId]?.avatar, 2048);
    }
    if (!owner) return null;
    const identity = JSON.stringify(['st-gemini-v1', clientId, isGroup ? 'group' : 'character', owner, chatId]);
    return identity.length <= 2048 ? identity : null;
}

export function geminiSessionScope(settings, context) {
    const identity = geminiChatIdentity(context, settings?.gemini?.clientId);
    const rawEpoch = context?.chatMetadata?.[GEMINI_SESSION_EPOCH_KEY];
    const epoch = rawEpoch === undefined ? '0' : sessionString(rawEpoch, 96);
    return identity && epoch ? {
        session_id: identity, workload: 'narrative', session_epoch: epoch,
        ...(settings?.gemini?.sessionMode === 'shared' ? { session_mode: 'shared',
            ...(settings.gemini.sharedPool === true ? { session_pool: true } : {}) } : {}),
    } : null;
}

/**
 * A saved auxiliary preset opts in through this macro. The profile bridge
 * expands it before Connection Manager preset conversion, which can bypass
 * the main ready event. Read the current chat on EVERY expansion.
 */
export function buildGeminiSharedMacro(settings, context) {
    const g = isPlainObject(settings?.gemini) ? settings.gemini : {};
    const scope = geminiSessionScope(settings, context);
    const enabled = settings?.enabled === true && g.sessionMode === 'shared'
        && ['subscription', 'auto'].includes(g.backend) && scope;
    const config = {
        ...providerSettings('gemini', g, true),
        ...(g.backend === 'api' && g.canonicalContext === true ? { canonical_context: true } : {}),
        ...(enabled ? {
            ...scope, workload: 'extension', session_ttl_minutes: sharedTtl(g.sharedTtlMinutes),
            session_max_turns: sharedMaxTurns(g.sharedMaxTurns), diagnostics: g.diagnostics === true,
        } : { session_mode: 'stateless', workload: 'unspecified' }),
    };
    // Older ST macro engines run built-ins AFTER extension macros. Escape
    // braces inside JSON strings so a chat named "{{date}}" cannot be expanded
    // a second time and acquire a different identity. JSON.parse restores the
    // exact original strings; structural braces must remain valid JSON.
    return JSON.stringify(config).replace(/"(?:\\.|[^"\\])*"/gu,
        (token) => token.replace(/[{}]/gu, (brace) => brace === '{' ? '\\u007b' : '\\u007d'));
}

/** Returns a disposal callback; both legacy and current ST engines use this API. */
export function registerGeminiSharedMacro(context, getSettings, getContext) {
    if (typeof context?.registerMacro !== 'function' || typeof context?.unregisterMacro !== 'function') return null;
    let disposed = false;
    context.registerMacro(GEMINI_SHARED_MACRO, () => disposed
        ? '{"session_mode":"stateless","workload":"unspecified"}'
        : buildGeminiSharedMacro(getSettings(), getContext()),
    'Subscriptions Shared session settings for the current saved chat');
    return () => {
        if (disposed) return;
        disposed = true;
        context.unregisterMacro(GEMINI_SHARED_MACRO);
    };
}

/**
 * Connection Manager may build generation parameters from a saved preset's
 * source (e.g. makersuite) before applying the profile's actual Custom
 * source/URL. Recover the explicitly opted-in Include Body before that
 * conversion. Never inherit a different active preset or attach an untagged
 * auxiliary task. Only the configured Subscriptions Gemini/unified endpoint
 * is eligible, and only our exact marker is expanded.
 */
export function prepareGeminiSharedProfileRequest(data, options, settings, context) {
    if (!isPlainObject(data) || data.chat_completion_source !== 'custom'
        || typeof data.custom_url !== 'string' || !data.custom_url.trim()) return data;
    const base = parseEndpointBase(settings?.endpointBase, { stripRoute: false });
    const target = parseEndpointBase(data.custom_url, { stripRoute: false });
    if (!base || !target) return data;
    const allowed = [base, base + '/v1', base + '/gemini/v1'];
    // Compare canonical URLs, not a prefix or a case-folded path.
    if (!allowed.some(url => new URL(url).href === new URL(target).href)) return data;

    let body = data.custom_include_body;
    // Even an explicit empty/null override wins over a named preset.
    if (body === undefined) {
        const name = options?.presetName;
        if (typeof name !== 'string' || !name.trim()) return data;
        body = context?.getPresetManager?.('openai')?.getCompletionPresetByName?.(name)?.custom_include_body;
    }
    const marker = '{{' + GEMINI_SHARED_MACRO + '}}';
    if (typeof body !== 'string' || !body.includes(marker)) return data;
    const expanded = buildGeminiSharedMacro(settings, context);
    return { ...data, custom_include_body: body.replaceAll(marker, () => expanded) };
}

/**
 * Install on the live ST context's service, not a separately imported copy.
 * Preserve receiver, optional arguments, return value, cancellation and the
 * original provider error. Disposing our wrapper must not remove later hooks.
 */
export function installGeminiSharedProfileBridge(service, getSettings, getContext) {
    const original = service?.processRequest;
    if (typeof original !== 'function' || typeof getSettings !== 'function' || typeof getContext !== 'function') return null;
    let disposed = false;
    function wrapped(...args) {
        if (!disposed && args[0]?.chat_completion_source === 'custom') {
            try {
                const settings = getSettings();
                const next = prepareGeminiSharedProfileRequest(args[0], args[1], settings, getContext());
                if (next !== args[0]) {
                    args[0] = next;
                    if (settings.gemini?.diagnostics === true) console.log(TAG + ' auxiliary Shared macro expanded');
                }
            } catch {
                // Do not print preset content, prompt, identity or credentials.
                console.warn(TAG + ' could not expand auxiliary Shared macro; forwarding original request');
            }
        }
        return Reflect.apply(original, this, args);
    }
    service.processRequest = wrapped;
    return () => {
        if (disposed) return;
        disposed = true;
        if (service.processRequest === wrapped) service.processRequest = original;
    };
}

/** Rotate synchronously so an immediately following auxiliary task sees the reset. */
export function rotateGeminiSharedEpoch(settings, context, nonceFactory = createGeminiSessionNonce) {
    const g = settings?.gemini;
    if (settings?.enabled !== true || g?.sessionMode !== 'shared' || !['subscription', 'auto'].includes(g.backend)) return null;
    const identity = geminiChatIdentity(context, g.clientId);
    if (!identity) return null;
    let epoch;
    try { epoch = sessionNonce(nonceFactory(context)); } catch { /* fail closed below */ }
    if (!epoch || !isPlainObject(context.chatMetadata) || typeof context.saveMetadata !== 'function') {
        // An invalid epoch makes helpers refuse resumption. The boot guard also
        // blocks this identity when metadata is absent and cannot hold the marker.
        if (isPlainObject(context.chatMetadata)) context.chatMetadata[GEMINI_SESSION_EPOCH_KEY] = null;
        return { identity, blocked: true };
    }
    context.chatMetadata[GEMINI_SESSION_EPOCH_KEY] = epoch;
    return { identity, epoch, blocked: false };
}

/** Read the original per-request Include Body before replacing our namespaces. */
export function readGeminiSessionConfig(text, yaml) {
    try {
        const source = String(text ?? '').trim();
        if (!source) return null;
        const doc = typeof yaml?.parse === 'function'
            ? yaml.parse(source, { uniqueKeys: false, logLevel: 'error' }) : JSON.parse(source);
        const body = Array.isArray(doc)
            ? Object.assign({}, ...doc.filter(isPlainObject)) : (isPlainObject(doc) ? doc : {});
        const unified = isPlainObject(body.subscriptions?.gemini) ? body.subscriptions.gemini : {};
        const legacy = isPlainObject(body.gemini_subscription) ? body.gemini_subscription : {};
        const config = { ...legacy, ...unified };
        return Object.keys(config).some((k) => k.startsWith('session_') || k === 'workload' || k === 'diagnostics') ? config : null;
    } catch { return null; }
}

/**
 * Only ST's normal narrative request kinds receive the current chat identity.
 * Quiet/impersonation/continue/unknown requests cannot accidentally resume it.
 * Explicit auxiliary workloads keep their own namespace, except Shared mode
 * where they deliberately join the same scope. Saved profile requests that
 * bypass this event can opt in through the registered Include Body macro.
 */
export function buildGeminiSessionOptions(settings, data = {}, context = {}, manual = null) {
    const g = isPlainObject(settings?.gemini) ? settings.gemini : {};
    const mode = oneOf(GEMINI_SESSION_MODES, g.sessionMode, 'stateless');
    const base = {
        session_mode: 'stateless', workload: 'unspecified',
        session_ttl_minutes: mode === 'shared' ? sharedTtl(g.sharedTtlMinutes) : sessionTtl(g.sessionTtlMinutes),
        diagnostics: g.diagnostics === true,
    };
    if (manual) {
        const workload = sessionString(manual.workload, 96);
        const id = sessionString(manual.session_id, 2048);
        if (workload && workload !== 'narrative' && workload !== 'unspecified'
            && id && GEMINI_SESSION_MODES.includes(manual.session_mode)) {
            return {
                session_mode: manual.session_mode, session_id: id, workload,
                session_epoch: sessionString(manual.session_epoch, 96) ?? '0',
                session_ttl_minutes: manual.session_mode === 'shared'
                    ? sharedTtl(manual.session_ttl_minutes ?? g.sharedTtlMinutes)
                    : sessionTtl(manual.session_ttl_minutes ?? g.sessionTtlMinutes),
                diagnostics: asBool(manual.diagnostics, base.diagnostics),
                ...(manual.session_mode === 'shared' ? {
                    session_max_turns: sharedMaxTurns(manual.session_max_turns ?? g.sharedMaxTurns),
                    ...((manual.session_pool === undefined ? g.sharedPool : manual.session_pool) === true ? { session_pool: true } : {}),
                    ...(manual.session_reset === true ? { session_reset: true } : {}),
                } : {}),
            };
        }
        // An incomplete auxiliary configuration must not borrow the narrative
        // identity just because an extension happened to request type=normal.
        if ((manual.workload !== undefined && manual.workload !== 'narrative')
            || (manual.session_id !== undefined && manual.workload === undefined)) return base;
    }
    if (!['normal', 'swipe', 'regenerate'].includes(data.type) || (data.n !== undefined && data.n !== 1)) return base;
    const scope = geminiSessionScope(settings, context);
    if (mode === 'stateless' || g.backend === 'api' || !scope) return base;
    return {
        ...base, session_mode: mode, ...scope,
        ...(mode === 'shared' ? {
            session_max_turns: sharedMaxTurns(g.sharedMaxTurns),
            ...(g.sharedPool === true && g.exactNarrative === true ? { exact_narrative: true } : {}),
            ...(g.sharedPool === true && g.exactNarrative !== true && g.partitionedSnapshot === true
                && g.backend === 'subscription' ? { partitioned_snapshot: true } : {}),
            ...(['swipe', 'regenerate'].includes(data.type) ? { session_reset: true } : {}),
        } : {}),
    };
}

/** Shared by the ready-event hook and tests; does not touch other connections. */
export function injectRequestSettings(data, settings, context, yaml) {
    if (!settings?.enabled || !data || data.chat_completion_source !== 'custom'
        || !isOurEndpoint(data.custom_url, settings)) return false;
    const manual = readGeminiSessionConfig(data.custom_include_body, yaml);
    const session = buildGeminiSessionOptions(settings, data, context, manual);
    // Main-chat turn kind + chat identity: the append mode's lane key (hashed server-side) and the diagnostic labels.
    if (!manual && ['normal', 'swipe', 'regenerate', 'continue'].includes(data.type)) {
        const g = settings?.gemini ?? {};
        const chatIdentity = geminiChatIdentity(context, g.clientId);
        if (chatIdentity) {
            Object.assign(session, { diag_turn: data.type, diag_chat: chatIdentity });
            if (g.appendMode === true && g.backend !== 'api') Object.assign(session, { append_mode: true, ...(g.appendRestore === true ? { append_restore: true } : {}) });
        }
    }
    data.custom_include_body = mergeIncludeBody(data.custom_include_body, buildSubscriptionsBlock(settings, data, session), yaml);
    return true;
}

export const STALE_KEYS = ['subscriptions', 'claude_subscription', 'codex_subscription', 'gemini_subscription'];

/** Text fallback: drop column-0 blocks this panel (or a predecessor) injected earlier. */
export function stripBlocks(text) {
    let out = String(text ?? '');
    for (const key of STALE_KEYS) {
        out = out.replace(new RegExp(`^${key}:[\\s\\S]*?(?=^\\S|\\s*$(?![\\s\\S]))`, 'm'), '');
    }
    return out.replace(/\n{3,}/g, '\n\n').trim();
}

function scrubStale(o) {
    if (isPlainObject(o)) for (const key of STALE_KEYS) delete o[key];
    return o;
}

/**
 * Merge `{ subscriptions: block }` into the user's Include Body text.
 *
 * SillyTavern parses custom_include_body with its YAML library and silently
 * drops the WHOLE body when it does not parse — so a naive text append breaks
 * JSON/flow bodies (`{"top_k": 20}`), list bodies (`- top_k: 20`) and bodies
 * with column-0 comments inside an old block. Parse → merge → re-serialise
 * instead (mirroring ST's own merge: objects are assigned, list items are
 * assigned in order). Re-serialising drops comments, but only in this
 * per-request copy; the saved setting is untouched.
 *
 * Fallback (no parser, or the text does not parse): strip old blocks and
 * append the block as JSON, which is valid YAML and quotes every value.
 * @param {string} text the user's Include Body (macros already substituted)
 * @param {object} block buildSubscriptionsBlock() output
 * @param {{ parse: Function, stringify: Function }} [yaml] SillyTavern.libs.yaml
 */
export function mergeIncludeBody(text, block, yaml) {
    const src = String(text ?? '').trim();
    if (yaml && typeof yaml.parse === 'function' && typeof yaml.stringify === 'function') {
        try {
            const doc = src ? yaml.parse(src, { uniqueKeys: false, logLevel: 'error' }) : null;
            let out;
            if (Array.isArray(doc)) {
                doc.forEach(scrubStale);
                doc.push({ subscriptions: block });
                out = doc;
            } else if (isPlainObject(doc)) {
                scrubStale(doc);
                doc.subscriptions = block;
                out = doc;
            } else {
                // Empty, comment-only or a bare scalar — ST ignores those anyway.
                out = { subscriptions: block };
            }
            return String(yaml.stringify(out, { lineWidth: 0 })).trim();
        } catch { /* fall through to the text path */ }
    }
    const cleaned = stripBlocks(src);
    return (cleaned ? cleaned + '\n' : '') + 'subscriptions: ' + JSON.stringify(block);
}

// ── Status interpretation (per-backend readiness) ──

export const BACKEND_SHORT = { subscription: 'subscription', auto: 'auto', api: 'API' };

/** Claude's SDK + CLI (needed by every Claude backend). */
function claudeRuntime(c) {
    if (typeof c?.available === 'boolean') return c.available;
    return c?.sdk === 'loaded' && !!c?.cli?.path;
}

/** Non-OpenAI provider the Codex CLI config routes to (used only by Auto). */
export function codexRelay(c) {
    const mp = c?.config?.modelProvider;
    return typeof mp === 'string' && mp && mp !== 'openai' ? mp : null;
}

/** API-key / relay routing configured in agy's own settings.json. */
export function geminiRelay(c) {
    const s = c?.settings ?? {};
    // The plugin's own verdict (the same rule its Subscription backend enforces) wins.
    if (typeof s.overflowOn === 'boolean') return s.overflowOn ? (s.baseUrl || s.modelProvider || 'relay') : null;
    if (typeof s.modelProvider === 'string' && s.modelProvider && s.modelProvider !== 'google') return s.modelProvider;
    if (typeof s.baseUrl === 'string' && s.baseUrl) return s.baseUrl;
    return null;
}

/**
 * Readiness of the subscription backend: `backends.subscription` from the
 * status contract, else derived from a pre-3.1.0 plugin's fields.
 * @returns {{ ready: true|false|null, message?: string }}
 */
export function subscriptionInfo(provider, c) {
    const b = c?.backends?.subscription;
    if (isPlainObject(b)) return { ready: triState(b.ready), message: str(b.message) };
    if (provider === 'claude') {
        if (!claudeRuntime(c)) return { ready: false };
        const present = c?.credential?.present;
        return { ready: present === true ? true : (present === 'unknown' ? null : false) };
    }
    if (provider === 'codex') return { ready: !!(c?.cli?.found && c?.login?.loggedIn) };
    return { ready: !!c?.cli?.found && !geminiRelay(c) };
}

/**
 * Readiness of the API backend. null = cannot tell: status cannot see a key
 * kept only in SillyTavern's Custom API key field (the chat path can).
 * @returns {{ ready: true|false|null, source?: string, baseUrl?: string, message?: string }}
 */
export function apiInfo(c) {
    const b = c?.backends?.api;
    if (isPlainObject(b)) return { ready: triState(b.ready), source: str(b.source), baseUrl: str(b.baseUrl), message: str(b.message) };
    if (c?.api?.available) return { ready: true, source: str(c.api.source), baseUrl: str(c.api.baseUrl) };
    return { ready: null };
}

const KEY_NOT_VISIBLE = 'Status cannot see a key kept only in SillyTavern\'s Custom API key field — the first chat will tell.';

function subscriptionProblem(provider, c, sub) {
    if (provider === 'claude') {
        // Not sub.message here: with the runtime missing it still describes the login ("max login").
        if (!claudeRuntime(c)) return ['err', 'unavailable', str(c?.message) ?? 'The Agent SDK or its bundled Claude CLI is missing — reinstall the plugin dependencies (without --omit=optional).'];
        return ['warn', 'needs login', sub.message ?? 'Run `claude auth login` on the SillyTavern host (on a headless machine: `claude setup-token`).'];
    }
    if (provider === 'codex') {
        if (!c?.cli?.found) return ['err', 'CLI not found', sub.message ?? 'Install the Codex CLI (`npm i -g @openai/codex`) and run `codex login`.'];
        return ['warn', 'needs ChatGPT login', sub.message ?? 'Run `codex login` with your ChatGPT account on the SillyTavern host.'];
    }
    if (!c?.cli?.found) return ['err', 'agy not found', sub.message ?? 'Install the Antigravity CLI (agy) and sign in by running it once.'];
    if (geminiRelay(c)) {
        return ['err', 'relay configured', sub.message ?? 'agy\'s settings.json routes it to an API key or relay, which Subscription refuses. Choose Auto or API to allow that, or remove the routing to use your Google sign-in.'];
    }
    return ['warn', 'not ready', sub.message];
}

/**
 * Badge state for the backend the user selected (not the provider-level
 * `ok`, which can be true with only an API key while Subscription needs a login).
 * @returns {{ tone: 'ok'|'warn'|'err'|'unknown', state: string, text: string, detail?: string }}
 */
/** A successful quota read is evidence of account access, not proof of a
 * current login or that any remaining limit permits a generation. */
export function geminiQuotaCheckTimestamp(quota) {
    const at = quota?.fetchedAt;
    if (quota?.ok !== true || !Number.isSafeInteger(at) || at <= 0 || !Array.isArray(quota.groups)) return null;
    return quota.groups.some(group => Array.isArray(group?.buckets) && group.buckets.some(bucket =>
        typeof bucket?.remainingFraction === 'number' && Number.isFinite(bucket.remainingFraction)
        && bucket.remainingFraction >= 0 && bucket.remainingFraction <= 1)) ? at : null;
}

export function mergeGeminiAccountObservation(provider, account) {
    if (!isPlainObject(provider) || subscriptionInfo('gemini', provider).ready !== null || !isPlainObject(account)) return provider;
    return {
        ...provider,
        subscriptionActivity: account.available === true ? account.activity : { lastSuccessfulAt: null },
        subscriptionQuota: account.available === true ? account.quota ?? null : null,
    };
}

export function providerReadiness(provider, c, backend) {
    const b = BACKENDS.includes(backend) ? backend : 'subscription';
    const result = (tone, state, detail) => ({ tone, state, text: `${state} · ${BACKEND_SHORT[b]}`, detail: detail || undefined });
    if (!isPlainObject(c)) return result('err', 'unavailable', 'No status for this provider.');
    const sub = subscriptionInfo(provider, c);
    const api = apiInfo(c);
    const notReady = () => result(...subscriptionProblem(provider, c, sub));
    const viaKey = () => {
        if (api.ready === true) return result('ok', b === 'api' ? 'ready' : 'ready (API key)', api.source ? `API key from ${api.source}` : undefined);
        if (api.ready === false) return result('warn', 'no API key', api.message);
        return result('unknown', 'key not visible', api.message ?? KEY_NOT_VISIBLE);
    };

    if (b === 'api') {
        if (provider === 'claude' && !claudeRuntime(c)) return notReady();
        return viaKey();
    }
    if (b === 'auto' && provider === 'codex') {
        // Auto runs the CLI exactly as configured, else a key.
        if (sub.ready === true || (c.cli?.found && c.login?.loggedIn)) return result('ok', 'ready');
        const relay = codexRelay(c);
        if (c.cli?.found && relay) return result('ok', 'ready', `Auto runs the Codex CLI with its configured provider "${relay}".`);
        if (c.cli?.found && c.login?.apiKeyLogin) return result('ok', 'ready (API key)', 'Auto runs the Codex CLI with its API-key login, which bills per token.');
        return api.ready === false ? notReady() : viaKey();
    }
    if (b === 'auto' && provider === 'gemini') {
        // Auto runs agy as configured (including its own routing), else a key.
        if (c.cli?.found && geminiRelay(c)) return result('ok', 'ready', 'Auto runs agy as configured, including its API-key/relay routing.');
        // An agy the plugin cannot run safely (e.g. too old to isolate) is not ready under Auto either.
        if (c.cli?.found && sub.ready === false) return notReady();
        if (c.cli?.found) return sub.ready === null
            ? result('unknown', 'sign-in unchecked', sub.message ?? 'Whether agy is signed in shows on the first chat.')
            : result('ok', 'ready');
        return api.ready === false ? notReady() : viaKey();
    }
    // Subscription — and Claude Auto, which always starts on the subscription
    // (the key is only overflow when the usage window is exhausted).
    if (sub.ready === true) return result('ok', 'ready', b === 'auto' && api.ready === true ? 'API key armed for overflow only.' : undefined);
    if (sub.ready === null && provider === 'gemini' && b === 'subscription' && c.cli?.found && !geminiRelay(c)) {
        const now = Date.now();
        const recent = at => Number.isSafeInteger(at) && at > 0 && at <= now && now - at <= 30 * 60 * 1000;
        const turnAt = c.subscriptionActivity?.lastSuccessfulAt;
        const quotaAt = geminiQuotaCheckTimestamp(c.subscriptionQuota);
        if (recent(quotaAt) && (!recent(turnAt) || quotaAt >= turnAt)) {
            return result('ok', 'quota checked', 'Quota received from AGY: ' + sessionDate(quotaAt) + '. Account-access evidence, not a guarantee of current login or generation availability.');
        }
        if (recent(turnAt)) {
            return result('ok', 'recent success', 'Last successful subscription generation: ' + sessionDate(turnAt) + '. Historical evidence, not a current login check.');
        }
    }
    if (sub.ready === null) return result('unknown', provider === 'gemini' ? 'sign-in unchecked' : 'login unverified',sub.message ?? 'The login cannot be checked from here (e.g. it is in the macOS Keychain) — the first chat will tell.');
    return notReady();
}

/**
 * Deep status (Codex account + rate limits) starts a resident `codex
 * app-server`. Only ask for it when Codex can be in use: the scope includes
 * Codex AND the last status shows a Codex CLI the selected backend would run
 * (logged in, or a relay provider for Auto/API) — or the app-server already runs.
 */
export function shouldDeepProbe(settings, status) {
    if (settings?.scope !== 'all' && settings?.scope !== 'codex') return false;
    const c = status?.providers?.codex;
    if (!isPlainObject(c)) return true; // nothing known yet — the explicit button checks everything
    if (c.appServer?.running) return true;
    if (!c.cli?.found) return false;
    // ready null = the login sits where only an account read can check it (OS keyring).
    const sub = subscriptionInfo('codex', c).ready;
    if (sub === true || sub === null || c.login?.loggedIn) return true;
    return !!codexRelay(c) && settings?.codex?.backend !== 'subscription';
}

// ── Quota formatting ──

const WINDOW_LABELS = {
    five_hour: '5-hour window',
    seven_day: '7-day (all models)',
    seven_day_opus: '7-day (Opus)',
    seven_day_sonnet: '7-day (Sonnet)',
    seven_day_fable: '7-day (Fable)',
    seven_day_oauth_apps: '7-day (apps)',
    seven_day_overage_included: '7-day incl. overage',
    cinder_cove: 'one-time credit',
    primary: '5-hour window',
    secondary: 'Weekly window',
};

function prettyModelName(slug) {
    return String(slug)
        .replace(/(\d)_(?=\d)/g, '$1.')
        .split('_')
        .filter(Boolean)
        .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' ');
}

/** Human label for a quota window (known type, server label, or seven_day_<model>). */
export function windowLabel(w) {
    const type = String(w?.type ?? '');
    if (Object.prototype.hasOwnProperty.call(WINDOW_LABELS, type)) return WINDOW_LABELS[type];
    if (str(w?.label)) return w.label.trim();
    const m = type.match(/^seven_day_([a-z0-9_]+)$/i);
    if (m) return `7-day (${prettyModelName(m[1])})`;
    return type || 'window';
}

/** Currency amount with 2 decimals (Extra Usage amounts are currency units, e.g. dollars). */
export function formatMoney(amount, currency = 'USD') {
    const n = Number(amount);
    if (amount === null || amount === undefined || !Number.isFinite(n)) return '–';
    const code = typeof currency === 'string' && /^[A-Za-z]{3}$/.test(currency) ? currency.toUpperCase() : null;
    if (code) {
        try {
            return new Intl.NumberFormat(undefined, { style: 'currency', currency: code, minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n);
        } catch { /* fall through */ }
    }
    return `${n.toFixed(2)}${str(currency) ? ` ${currency}` : ''}`;
}

export function extraUsageText(extra) {
    const currency = extra?.currency ?? 'USD';
    const used = formatMoney(extra?.usedCredits ?? 0, currency);
    const limit = Number(extra?.monthlyLimit);
    return Number.isFinite(limit) && limit > 0 ? `${used} of ${formatMoney(limit, currency)} this month` : `${used} used this month`;
}

// ── Duplicate-copy guard ──

/**
 * What a copy should do when another copy already claimed the window flag.
 * A 3.1.0+ copy stores { version, url, dispose }; older ones stored `true`.
 * @returns {{ action: 'boot'|'takeover'|'dormant', warn: boolean }}
 */
export function duplicateDecision(existing, selfVersion) {
    if (!existing) return { action: 'boot', warn: false };
    if (!isPlainObject(existing)) return { action: 'dormant', warn: true };
    const cmp = compareVersions(selfVersion, existing.version);
    if (cmp > 0 && typeof existing.dispose === 'function') return { action: 'takeover', warn: true };
    return { action: 'dormant', warn: cmp !== 0 || String(existing.version) !== String(selfVersion) };
}

/** '/scripts/extensions/third-party/<folder>' from a script URL. */
export function extensionFolder(url) {
    try {
        return new URL(url).pathname.replace(/\/[^/]*$/, '') || String(url);
    } catch {
        return String(url ?? 'unknown location');
    }
}

// ══════════════════════════════════════════════
// Browser side
// ══════════════════════════════════════════════

function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
}

function row(label, valueText, tone) {
    const r = el('div', 'st-subs-status-row');
    r.append(el('span', null, label));
    r.append(el('span', ['ok', 'warn', 'err'].includes(tone) ? `st-subs-tag-${tone}` : null, valueText));
    return r;
}

// Native disclosures keep advanced information keyboard-accessible without
// introducing extra settings or changing the request lifecycle.
function disclosure(title, key = '', open = false) {
    const details = el('details', 'st-subs-disclosure');
    details.open = open;
    if (key) details.dataset.subsDetailKey = key;
    details.append(el('summary', 'st-subs-disclosure-title', title));
    return details;
}

function expandedDetails(box) {
    return new Set(Array.from(box.querySelectorAll('details[data-subs-detail-key][open]'),
        node => node.dataset.subsDetailKey));
}

function metric(label, value) {
    const tile = el('div', 'st-subs-metric');
    tile.append(el('span', 'st-subs-metric-label', label), el('strong', 'st-subs-metric-value', value));
    return tile;
}

function budgetMeter(label, value, limit, tone) {
    const gauge = el('progress', 'st-subs-context-progress');
    gauge.max = limit;
    gauge.value = Math.max(0, Math.min(limit, value));
    gauge.setAttribute('aria-label', label);
    if (tone) gauge.classList.add('st-subs-meter-' + tone);
    return gauge;
}

function section(title) {
    const sec = el('div', 'st-subs-status-section');
    sec.append(el('b', null, title));
    return sec;
}

function quotaRows(windows) {
    const frag = document.createDocumentFragment();
    for (const w of windows ?? []) {
        const pct = typeof w.utilization === 'number' && Number.isFinite(w.utilization) ? Math.round(w.utilization * 100) : null;
        const label = windowLabel(w);
        const r = el('div', 'st-subs-quota-row');
        r.append(el('span', null, label));
        const bar = el('div', 'st-subs-quota-bar');
        bar.setAttribute('role', 'meter');
        bar.setAttribute('aria-label', label);
        bar.setAttribute('aria-valuemin', '0');
        bar.setAttribute('aria-valuemax', '100');
        if (pct !== null) bar.setAttribute('aria-valuenow', String(Math.min(100, pct)));
        const fill = el('div', 'st-subs-quota-fill');
        fill.style.width = `${Math.min(100, pct ?? 0)}%`;
        if ((pct ?? 0) >= 90) fill.classList.add('critical');
        else if ((pct ?? 0) >= 70) fill.classList.add('warning');
        bar.append(fill);
        const resets = w.resetsAt ? ` · resets ${new Date(w.resetsAt).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}` : '';
        r.append(bar, el('span', null, pct !== null ? `${pct}%${resets}` : `–${resets}`));
        frag.append(r);
    }
    return frag;
}

function apiKeyRow(c) {
    const api = apiInfo(c);
    if (api.ready === true) return row('API key', `${api.source ?? 'found'}${api.baseUrl ? ` → ${api.baseUrl}` : ''}`, 'ok');
    if (api.ready === false) return row('API key', api.message ?? 'none');
    return row('API key', api.message ?? 'none found here (a key kept only in SillyTavern\'s Custom API key field is not visible to status)');
}

function backendRows(provider, c, backend) {
    const frag = document.createDocumentFragment();
    const r = providerReadiness(provider, c, backend);
    frag.append(row('Selected backend', `${BACKEND_SHORT[backend] ?? backend}: ${r.state}`, r.tone));
    // The provider's own Note usually says the same thing — show "Why" only without one.
    if (r.tone !== 'ok' && r.detail && !c?.message) frag.append(row('Why', r.detail, r.tone));
    return frag;
}

function claudeSection(c, quota, backend) {
    c = isPlainObject(c) ? c : {};
    const sec = section('Claude (Anthropic Pro/Max)');
    sec.append(row('Agent SDK', c.sdk === 'loaded' ? `loaded (${c.sdkVersion ?? '?'})` : 'unavailable', c.sdk === 'loaded' ? 'ok' : 'err'));
    const cli = c.cli ?? {};
    sec.append(row('Claude CLI', cli.path ? `${cli.source ?? 'found'}${cli.version ? ` · v${cli.version}` : ''}` : 'not found', cli.path ? 'ok' : 'err'));
    const cred = c.credential ?? {};
    if (cred.present === true) {
        sec.append(row('Login', `${cred.subscriptionType ?? 'unknown plan'}${cred.rateLimitTier ? ` (${cred.rateLimitTier})` : ''}${cred.expired ? ' · token expired (refreshed on the next chat)' : ''}`, cred.expired ? 'warn' : 'ok'));
    } else if (cred.present === 'unknown') {
        sec.append(row('Login', 'stored where status cannot read it (e.g. macOS Keychain) — the first chat will tell'));
    } else {
        sec.append(row('Login', 'not logged in — run `claude auth login` (headless: `claude setup-token`)', 'err'));
    }
    sec.append(apiKeyRow(c));
    sec.append(backendRows('claude', c, backend));
    if (c.message) sec.append(row('Note', c.message, 'warn'));
    const q = quota?.claude;
    if (quota?.fetchError) sec.append(row('Quota', `unavailable (${quota.fetchError})`, 'warn'));
    else if (q && q.ok === false) sec.append(row('Quota', q.message ?? 'unavailable', cred.present === false ? undefined : 'warn'));
    else if (q?.windows?.length) sec.append(quotaRows(q.windows));
    if (q?.extraUsage?.isEnabled) sec.append(row('Extra Usage', extraUsageText(q.extraUsage)));
    if (q?.live?.isUsingOverage === true) sec.append(row('Billing now', 'Extra Usage — your plan window is used up', 'warn'));
    return sec;
}

function codexSection(c, quota, backend) {
    c = isPlainObject(c) ? c : {};
    const sec = section('Codex (ChatGPT Plus/Pro)');
    sec.append(row('Codex CLI', c.cli?.found ? `v${c.cli.version ?? '?'} (${c.cli.source})` : 'not found', c.cli?.found ? 'ok' : 'err'));
    if (c.home) sec.append(row('Codex home', c.home));
    const login = c.login ?? {};
    const sub = subscriptionInfo('codex', c);
    sec.append(row('ChatGPT login', login.loggedIn ? `${login.mode ?? 'logged in'}${c.account?.planType ? ` · ${c.account.planType}` : ''}` : 'not logged in (codex login)', sub.ready === true ? 'ok' : (login.loggedIn ? 'warn' : 'err')));
    const relay = codexRelay(c);
    if (relay) {
        sec.append(row('Routing', `relay provider "${relay}" in the CLI config — ${backend === 'auto' ? 'used by Auto' : 'used only with Auto'}`, backend === 'auto' ? 'warn' : undefined));
    } else {
        sec.append(row('Routing', 'openai (subscription)', 'ok'));
    }
    sec.append(apiKeyRow(c));
    sec.append(backendRows('codex', c, backend));
    sec.append(row('Isolation', `${c.config?.mcpServersDisabled ?? 0} MCP servers / ${c.config?.pluginsDisabled ?? 0} plugins disabled for roleplay`));
    if (c.message) sec.append(row('Note', c.message, 'warn'));
    const rl = quota?.codex ?? c.rateLimits;
    if (rl?.windows?.length) sec.append(quotaRows(rl.windows));
    if (rl?.planType) sec.append(row('Plan', rl.planType));
    return sec;
}

function geminiSection(c, backend) {
    c = isPlainObject(c) ? c : {};
    const sec = section('Gemini (Google Antigravity)');
    sec.append(row('Antigravity CLI', c.cli?.found ? `v${c.cli.version ?? '?'} (${c.cli.source})` : 'not found', c.cli?.found ? 'ok' : 'err'));
    const routing = c.settings?.routing ?? c.settings?.billing ?? 'unknown';
    const relay = geminiRelay(c);
    if (relay && backend === 'subscription') {
        sec.append(row('Routing', `${routing} — Subscription refuses this; choose Auto or API, or remove the routing from agy's settings.json`, 'err'));
    } else {
        sec.append(row('Routing', routing, relay ? 'warn' : 'ok'));
    }
    sec.append(apiKeyRow(c));
    sec.append(backendRows('gemini', c, backend));
    if (c.message) sec.append(row('Note', c.message, 'warn'));
    if (backend === 'subscription' && c.cli?.found && !relay && subscriptionInfo('gemini', c).ready !== false) {
        const quota = el('div', 'st-subs-account-panel');
        renderGeminiAccount(quota, { available: true, activity: c.subscriptionActivity, quota: c.subscriptionQuota });
        sec.append(quota);
    }
    return sec;
}

/** Read cached server observations or explicitly refresh the supported quota
 * command. Never use the standalone listener or a different origin. */
export async function fetchGeminiAccount(refreshQuota = false, { sameOriginHeaders, fetchImpl = globalThis.fetch } = {}) {
    const response = await fetchImpl(PLUGIN_ROUTE + (refreshQuota ? '/gemini/quota' : '/gemini/account'), {
        ...(refreshQuota ? { method: 'POST', body: '{}', headers: { ...sameOriginHeaders, 'Content-Type': 'application/json' } } : { method: 'GET', headers: sameOriginHeaders }),
        credentials: 'same-origin', cache: 'no-store', redirect: 'error', signal: timeoutSignal(refreshQuota ? 25000 : 3000),
    });
    if (!response.ok) throw new Error('Gemini account information unavailable.');
    const account = await response.json();
    if (!isPlainObject(account) || typeof account.available !== 'boolean') throw new Error('Invalid Gemini account information.');
    return account;
}

export function renderGeminiAccount(box, account) {
    box.replaceChildren();
    if (account?.available !== true) {
        box.textContent = 'Subscription account information unavailable. Check the CLI and Google sign-in routing.';
        return;
    }
    const at = account.activity?.lastSuccessfulAt;
    const validAt = Number.isSafeInteger(at) && at > 0 && at <= Date.now();
    box.append(row('Last successful subscription turn', validAt ? sessionDate(at) : 'Not observed since server start', validAt ? 'ok' : undefined));
    const quota = account.quota;
    if (!quota) {
        box.append(makeHelp('Use Refresh quota or the Status & quota refresh button to retrieve subscription limits from AGY. No model generation is needed.'));
        return;
    }
    box.append(row('Quota last checked', sessionDate(quota.fetchedAt)));
    if (quota.ok !== true || !Array.isArray(quota.groups)) {
        box.append(el('div', 'st-subs-help', quota.message ?? 'Quota unavailable.'));
        return;
    }
    if (!quota.groups.length) box.append(makeHelp('No quota groups reported by AGY.'));
    for (const group of quota.groups) {
        if (typeof group?.name !== 'string' || !Array.isArray(group.buckets)) continue;
        const panel = el('div', 'st-subs-lane-card st-subs-quota-card');
        panel.append(el('strong', 'st-subs-lane-model', group.name));
        if (!group.buckets.length) panel.append(makeHelp('No limits reported for this group.'));
        for (const bucket of group.buckets) {
            const fraction = bucket?.remainingFraction;
            const known = typeof fraction === 'number' && Number.isFinite(fraction) && fraction >= 0 && fraction <= 1;
            const title = typeof bucket?.name === 'string' ? bucket.name : 'Quota limit';
            const tone = !known ? undefined : fraction <= 0.1 ? 'err' : fraction <= 0.2 ? 'warn' : 'ok';
            panel.append(row(title, known ? (fraction * 100).toFixed(1) + '% remaining' : 'Unavailable', tone));
            if (known) panel.append(budgetMeter(title + ' remaining', fraction, 1, tone));
            panel.append(row('Resets', bucket?.resetAt == null ? 'Not reported' : sessionDate(bucket.resetAt)));
        }
        box.append(panel);
    }
    box.append(makeHelp('Provider-reported quota groups, not token usage or cache statistics. Snapshot only; refresh after account changes. AI credit balance is not included.'));
}

function renderStatus(box, status, quota, settings, expanded = expandedDetails(box)) {
    const p = status?.providers ?? {};
    const frag = document.createDocumentFragment();
    const up = !!status?.listener?.running;
    frag.append(row('Plugin', `v${status?.version ?? '?'} · panel v${UI_VERSION} · ${status?.platform ?? '?'} · node ${status?.node ?? '?'}${up ? ` · :${status.listener.port}` : ' · listener DOWN'}`, up ? 'ok' : 'err'));
    const providers = [
        ['claude', 'Claude', () => claudeSection(p.claude, quota, settings.claude.backend)],
        ['codex', 'Codex', () => codexSection(p.codex, quota, settings.codex.backend)],
        ['gemini', 'Gemini', () => geminiSection(p.gemini, settings.gemini.backend)],
    ];
    // Show the selected provider first; still retain every provider's details.
    providers.sort((a, b) => Number(b[0] === settings.scope) - Number(a[0] === settings.scope));
    for (const [provider, label, render] of providers) {
        const readiness = providerReadiness(provider, p[provider], settings[provider].backend);
        const key = 'provider:' + provider;
        const details = disclosure(label + ' · ' + readiness.text, key, expanded.has(key));
        details.firstElementChild.classList.add('st-subs-tag-' + readiness.tone);
        details.append(render());
        frag.append(details);
    }
    box.replaceChildren(frag);
}

function setBadge(provider, tone, text, detail) {
    const b = document.getElementById(`st_subs_badge_${provider}`);
    if (!b) return;
    b.className = `st-subs-badge ${tone}`;
    b.textContent = text;
    b.title = detail ?? '';
}

function errorText(err) {
    return err instanceof Error ? err.message : String(err);
}

function timeoutSignal(ms) {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
    const ac = new AbortController();
    setTimeout(() => ac.abort(), ms);
    return ac.signal;
}

/** Shared bounded fallback. Authentication failures never try another origin. */
export async function pluginFetch(routePath, listenerPath, settings, timeoutMs = 20000, { body, sameOriginHeaders, fetchImpl = globalThis.fetch } = {}) {
    const base = normalizeUrl(settings.endpointBase) || DEFAULT_BASE;
    const request = body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) };
    const headers = body === undefined ? {} : { 'Content-Type': 'application/json' };
    const errors = [];
    for (const [url, label, requestHeaders] of [
        [`${PLUGIN_ROUTE}${routePath}`, 'plugin route', { ...sameOriginHeaders, ...headers }],
        [`${base}${listenerPath}`, `listener ${base}`, headers],
    ]) {
        try {
            const res = await fetchImpl(url, { ...request, headers: requestHeaders, signal: timeoutSignal(timeoutMs) });
            if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
            return await res.json();
        } catch (err) {
            errors.push(`${label}: ${errorText(err)}`);
            if (err?.status === 401 || err?.status === 403) break;
        }
    }
    throw new Error(errors.join('; '));
}

/** Use ST's CSRF headers only on the same-origin route, never on a listener URL. */
function fetchGeminiSession(scope, settings, context) {
    return pluginFetch('/gemini/session', '/gemini/session', settings, 15000, {
        body: scope, sameOriginHeaders: context.getRequestHeaders?.(),
    });
}

const sessionCount = (value) => Number.isFinite(value) && value >= 0 ? value.toLocaleString() : 'Unavailable';
const sessionText = (value) => typeof value === 'string' && value ? value : 'Unavailable';
const sessionDate = (value) => {
    if (typeof value !== 'number' && typeof value !== 'string') return 'Unavailable';
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date.toLocaleString() : 'Unavailable';
};

/** Metadata only. Missing cache telemetry must not be presented as a zero hit. */
export function geminiSessionRows(session) {
    if (!isPlainObject(session)) return [];
    if (session.sessionPool === true && Array.isArray(session.lanes)) {
        const hasExact = session.lanes.some(lane => lane?.contextPolicy === 'verified-narrative-append');
        const hasPartition = session.lanes.some(lane => lane?.contextPolicy === 'partitioned-snapshot');
        const rows = [['Session mode', hasPartition ? 'Shared Pool (Partitioned Narrative + Snapshot lanes)'
            : hasExact ? 'Shared Pool (Snapshot + Verified Narrative)' : 'Shared Pool (Snapshot)'], ['Retained lanes', sessionCount(session.lanes.length)]];
        for (const [index, lane] of session.lanes.entries()) {
            if (!isPlainObject(lane) || lane.poolLane !== true) continue;
            const prefix = `Lane ${index + 1}`;
            rows.push([`${prefix} · Model`, sessionText(lane.model)], [`${prefix} · Effort`, sessionText(lane.effort)]);
            // The server returns ordinary per-session metadata, not nested pools.
            const { lanes, sessionPool, ...metadata } = lane;
            for (const [label, value] of geminiSessionRows(metadata)) rows.push([`${prefix} · ${label}`, value]);
        }
        return rows;
    }
    const rows = [
        ['Native conversation', sessionText(session.conversationId)],
        ['State', session.expired ? 'Expired (reset, or rebuild in Adaptive/Shared mode)' : sessionText(session.state ?? session.status)],
        ['Completed turns', sessionCount(session.turnCount ?? session.turns)],
        ['Last action', sessionText(session.lastAction)],
        ['Last reason', sessionText(session.lastReason)],
        ['Created', sessionDate(session.createdAt)],
        ['Updated', sessionDate(session.updatedAt)],
        ['Retention expires', sessionDate(session.expiresAt)],
    ];
    if (session.mode) rows.push(['Session mode', session.mode === 'shared' ? 'Shared (experimental)'
        : session.mode === 'exact' ? 'Exact history' : sessionText(session.mode)]);
    if (session.contextPolicy) rows.push(['Context policy', sessionText(session.contextPolicy)]);
    if (session.lastWorkload) rows.push(['Last workload', sessionText(session.lastWorkload)]);
    if (session.mode === 'shared') {
        rows.push(['Submitted bytes (estimate)', sessionCount(session.submittedBytes)]);
        rows.push(['Rebuild after completed calls', sessionCount(session.maxTurns)]);
        rows.push(['Submitted byte budget', sessionCount(session.contextBudgetBytes)]);
    }
    const totals = session.cumulativeUsage ?? session.usage;
    for (const [key, label] of [
        ['input_tokens', 'CLI totals: input tokens'], ['cache_read_tokens', 'CLI totals: cache read tokens'],
        ['output_tokens', 'CLI totals: output tokens'], ['thinking_tokens', 'CLI totals: thinking tokens'],
    ]) rows.push([label, sessionCount(totals?.[key])]);
    if (isPlainObject(session.lastUsage)) {
        rows.push(['Last request prompt tokens', sessionCount(session.lastUsage.prompt_tokens)]);
        rows.push(['Last request cache read tokens', sessionCount(session.lastUsage.prompt_tokens_details?.cached_tokens)]);
        const prompt = session.lastUsage.prompt_tokens;
        const cached = session.lastUsage.prompt_tokens_details?.cached_tokens;
        const uncached = Number.isSafeInteger(prompt) && Number.isSafeInteger(cached) && cached >= 0 && cached <= prompt
            ? prompt - cached : undefined;
        rows.push(['Last request uncached prompt tokens', sessionCount(uncached)]);
        rows.push(['Last request cache read share', uncached !== undefined && prompt > 0 ? (100 * cached / prompt).toFixed(1) + '%' : 'Unavailable']);
        rows.push(['Last request completion tokens', sessionCount(session.lastUsage.completion_tokens)]);
        rows.push(['Last request reasoning tokens', sessionCount(session.lastUsage.completion_tokens_details?.reasoning_tokens)]);
    }
    if (session.usageSource) rows.push(['Usage source', sessionText(session.usageSource)]);
    if (session.usageWarning) rows.push(['Usage note', sessionText(session.usageWarning)]);
    return rows;
}

/** Presentation only: reuse the existing diagnostic rows, including missing
 * values. No estimation of native context size or cache lifetime. */
export function geminiSessionCards(session) {
    if (!isPlainObject(session)) return [];
    const lanes = session.sessionPool === true && Array.isArray(session.lanes)
        ? session.lanes.filter(lane => isPlainObject(lane) && lane.poolLane === true) : [session];
    return lanes.map((lane, index) => {
        const { lanes: nested, sessionPool, ...metadata } = lane;
        const rows = geminiSessionRows(metadata);
        if (session.sessionPool === true) rows.unshift(['Model', sessionText(lane.model)], ['Effort', sessionText(lane.effort)]);
        const values = Object.fromEntries(rows);
        return {
            key: sessionText(lane.conversationId) !== 'Unavailable' ? 'lane:' + lane.conversationId : 'lane-index:' + index,
            title: typeof lane.model === 'string' && lane.model ? lane.model : 'Native conversation',
            state: values.State,
            policy: values['Context policy'] ?? 'Unavailable',
            workload: values['Last workload'] ?? 'Unavailable',
            cache: values['Last request cache read share'] ?? 'Unavailable',
            prompt: values['Last request prompt tokens'] ?? 'Unavailable',
            cached: values['Last request cache read tokens'] ?? 'Unavailable',
            uncached: values['Last request uncached prompt tokens'] ?? 'Unavailable',
            turns: values['Completed turns'],
            maxTurns: values['Rebuild after completed calls'],
            action: values['Last action'],
            reason: values['Last reason'],
            submittedBytes: lane.submittedBytes,
            limitBytes: lane.contextBudgetBytes,
            rows,
        };
    });
}

export function renderGeminiSession(box, session, expanded = expandedDetails(box)) {
    box.replaceChildren();
    const cards = geminiSessionCards(session);
    if (session?.sessionPool === true) {
        const summary = geminiSessionRows(session).slice(0, 2);
        for (const [label, value] of summary) box.append(row(label, value));
    }
    if (!cards.length) {
        box.append(el('p', 'st-subs-help', 'No retained lanes.'));
        return;
    }
    const grid = el('div', 'st-subs-lane-grid');
    for (const card of cards) {
        const panel = el('div', 'st-subs-lane-card');
        const header = el('div', 'st-subs-lane-heading');
        header.append(el('strong', 'st-subs-lane-model', card.title),
            el('span', card.state === 'ready' ? 'st-subs-tag-ok' : null, card.state));
        panel.append(header);
        panel.append(el('div', 'st-subs-lane-subtitle', [card.workload, card.policy]
            .filter(value => value !== 'Unavailable').join(' · ')));
        const metrics = el('div', 'st-subs-metric-grid');
        metrics.append(metric('Cache read share', card.cache), metric('Prompt tokens', card.prompt),
            metric('Cached tokens', card.cached), metric('Uncached tokens', card.uncached));
        panel.append(metrics);
        panel.append(row('Completed calls', card.maxTurns === undefined ? card.turns : card.turns + ' / ' + card.maxTurns));
        panel.append(row('Last action', card.action), row('Reason', card.reason));
        if (Number.isSafeInteger(card.submittedBytes) && card.submittedBytes >= 0
            && Number.isSafeInteger(card.limitBytes) && card.limitBytes > 0) {
            panel.append(row('Submitted bytes (estimate)', sessionCount(card.submittedBytes) + ' / ' + sessionCount(card.limitBytes)));
            panel.append(budgetMeter('Estimated cumulative submission budget', card.submittedBytes, card.limitBytes));
        }
        const details = disclosure('Full lane diagnostics', card.key, expanded.has(card.key));
        for (const [label, value] of card.rows) details.append(row(label, value));
        panel.append(details);
        grid.append(panel);
    }
    box.append(grid);
    // Keep the previous flat diagnostic format available for troubleshooting.
    const copy = disclosure('Copy raw session diagnostics', 'session-copy', expanded.has('session-copy'));
    const raw = el('textarea', 'text_pole st-subs-raw-diagnostics');
    raw.readOnly = true;
    raw.rows = 6;
    raw.value = geminiSessionRows(session).map(([label, value]) => label + ': ' + value).join('\n');
    raw.setAttribute('aria-label', 'Raw session diagnostics');
    const button = makeButton('st-subs-session-button', 'Copy diagnostics', 'Copy current session diagnostics');
    button.addEventListener('click', async () => {
        try {
            await globalThis.navigator.clipboard.writeText(raw.value);
            globalThis.toastr?.success?.('Copied session diagnostics.', 'Subscriptions');
        } catch {
            raw.focus();
            raw.select();
            globalThis.toastr?.info?.('Diagnostics selected. Use Copy to copy the text.', 'Subscriptions');
        }
    });
    copy.append(raw, button);
    box.append(copy);
}

// Context preview is opt-in, same-origin and narrative-only. Never send a
// user's prompt to the standalone listener as a diagnostic fallback.
export const GEMINI_BUDGET_PREVIEW_MAX_BYTES = 1024 * 1024;

export function geminiBudgetScopeKey(settings, context) {
    const g = settings?.gemini;
    if (settings?.enabled !== true || g?.contextMonitor !== true || g.sessionMode !== 'shared'
        || !['subscription','auto'].includes(g.backend)) return null;
    const scope = geminiSessionScope(settings, context);
    return scope ? JSON.stringify([scope.session_id, scope.session_epoch, scope.session_pool === true,
        settings.endpointBase, g.backend, g.effort, g.exactNarrative === true,
        g.sharedPool === true && g.exactNarrative !== true && g.partitionedSnapshot === true && g.backend === 'subscription']) : null;
}

/** Inspect the already-injected ready-event request; do not modify it. */
export function geminiBudgetPreviewRequest(data, settings, context, yaml) {
    const scopeKey = geminiBudgetScopeKey(settings, context);
    if (!scopeKey || !data || data.chat_completion_source !== 'custom'
        || !['normal','swipe','regenerate'].includes(data.type)
        || !Array.isArray(data.messages) || data.messages.length === 0) return null;
    const model = typeof data.model === 'string' ? data.model.trim() : '';
    if (!/^(?:gemini|google\/gemini|models\/gemini)/i.test(model)) return null;
    const base = parseEndpointBase(settings.endpointBase, { stripRoute: false });
    const target = parseEndpointBase(data.custom_url, { stripRoute: false });
    if (!base || !target || ![base, base + '/v1', base + '/gemini/v1']
        .some(url => new URL(url).href === new URL(target).href)) return null;
    const actual = readGeminiSessionConfig(data.custom_include_body, yaml);
    const scope = geminiSessionScope(settings, context);
    if (actual?.session_mode !== 'shared' || actual.workload !== 'narrative'
        || actual.session_id !== scope.session_id || actual.session_epoch !== scope.session_epoch
        || !['subscription','auto'].includes(actual.backend)) return null;
    const partitioned=actual.partitioned_snapshot===true&&actual.session_pool===true
        &&actual.exact_narrative!==true&&actual.backend==='subscription';
    return { scopeKey, key: JSON.stringify([scopeKey,model]), body:{messages:data.messages,
        ...(partitioned?{partitionedSnapshot:true}:{})} };
}

export async function fetchGeminiBudgetPreview(request, { sameOriginHeaders, fetchImpl = globalThis.fetch } = {}) {
    const body = JSON.stringify(request.body);
    if (new TextEncoder().encode(body).length > GEMINI_BUDGET_PREVIEW_MAX_BYTES) throw new Error('Preview input too large.');
    const response = await fetchImpl(PLUGIN_ROUTE + '/gemini/context-budget', {
        method:'POST', body, headers:{ ...sameOriginHeaders, 'Content-Type':'application/json' },
        credentials:'same-origin', cache:'no-store', redirect:'error', signal:timeoutSignal(2000),
    });
    if (!response.ok) throw new Error('Context preview unavailable.');
    const result = await response.json();
    if (!geminiBudgetMeasurement(result?.budget)
        ||(request.body.partitionedSnapshot===true)!==(result?.budget?.partitionedProjection?.contextPolicy==='partitioned-snapshot'))
        throw new Error('Invalid or incompatible context preview.');
    return result.budget;
}

const budgetCount = value => Number.isSafeInteger(value) && value >= 0;
const budgetSeverities = ['normal','warning','high','critical','blocked'];

/** Validate all values used by the gauge; missing data is never a zero. */
export function geminiBudgetMeasurement(budget) {
    const p=budget?.partitionedProjection??budget?.sharedProjection, status=p?.budgetStatus;
    if(budget?.partitionedProjection&&(p.contextPolicy!=='partitioned-snapshot'
        ||!budgetCount(p.agentBytes)||!budgetCount(p.combinedBytes)||!budgetCount(p.combinedLimitBytes)
        ||p.combinedLimitBytes===0||p.combinedBytes!==p.agentBytes+p.unpartitionedBytes))return null;
    if (!budgetCount(p?.unpartitionedBytes) || !budgetCount(p?.stdinLimitBytes) || !p.stdinLimitBytes
        || !budgetSeverities.includes(status?.severity)
        || !Number.isFinite(status.utilizationPct) || status.utilizationPct < 0
        || p.headroomBytes !== p.stdinLimitBytes-p.unpartitionedBytes) return null;
    return {bytes:p.unpartitionedBytes,limit:p.stdinLimitBytes,headroom:p.headroomBytes,
        severity:status.severity,percent:p.unpartitionedBytes/p.stdinLimitBytes*100};
}

/** A comparison is valid only with the prior measured request in this runtime. */
export function geminiBudgetTrend(previous, current, key) {
    const measured=geminiBudgetMeasurement(current);
    if(!measured)return null;
    const comparable=previous?.key===key&&budgetCount(previous.bytes)&&budgetSeverities.includes(previous.severity);
    return {key,bytes:measured.bytes,severity:measured.severity,
        deltaBytes:comparable?measured.bytes-previous.bytes:null,
        severityChanged:!comparable||previous.severity!==measured.severity};
}

export function geminiBudgetRows(budget, deltaBytes=null) {
    const measured=geminiBudgetMeasurement(budget);
    if(!measured)return [];
    const kb=n=>budgetCount(n)?(n/1000).toFixed(2)+' KB':'Unavailable';
    const total=(...positions)=>{
        const values=positions.map(p=>budget.byPosition?.[p]?.textBytes);
        return values.every(budgetCount)?kb(values.reduce((a,b)=>a+b,0)):'Unavailable';
    };
    const partition=budget.partitionedProjection;
    return [
        [partition?'Projected partitioned stdin':'Projected Shared input',kb(measured.bytes)+' / '+kb(measured.limit)],
        ...(partition?[
            ['Ordinary full-snapshot input (reference)',kb(budget.sharedProjection?.unpartitionedBytes)],
            ['Immutable agent size',kb(partition.agentBytes)],
            ['Combined agent + stdin',kb(partition.combinedBytes)+' / '+kb(partition.combinedLimitBytes)],
            ['Partitioned preflight',sessionText(partition.preflight)],
        ]:[]),
        [measured.headroom>=0?'Remaining input headroom':'Over input guard',kb(Math.abs(measured.headroom))],
        ['Change from previous preview',Number.isSafeInteger(deltaBytes)?(deltaBytes>0?'+':deltaBytes<0?'-':'')+kb(Math.abs(deltaBytes)):'Unavailable'],
        ['Leading system text',total('leading_system')],
        ['Later instruction text',total('in_history_instruction','after_last_assistant_instruction')],
        ['Assistant history text',total('assistant')],
        ['User message text',total('other_user','last_user')],
        ['Exact repeated messages',sessionCount(budget.exactDuplicates?.repeatedMessages)],
        ['MemoryBook / extension ownership','Not measured'],
        ['Active native context size','Not measured by preview'],
    ];
}

export function renderGeminiBudgetPreview(box,budget,trend,expanded=expandedDetails(box)) {
    const measured=geminiBudgetMeasurement(budget);
    if(!measured){box.textContent='Context preview unavailable.';return;}
    box.replaceChildren();
    const tone=measured.severity==='normal'?'ok':measured.severity==='blocked'?'err':'warn';
    box.append(row('Pre-submit preview',measured.severity.toUpperCase()+' · '+measured.percent.toFixed(1)+'%',tone));
    box.append(budgetMeter('Projected Shared input budget',measured.bytes,measured.limit,tone));
    const rows=geminiBudgetRows(budget,trend?.deltaBytes);
    const values=Object.fromEntries(rows);
    const metrics=el('div','st-subs-metric-grid');
    const headroom=measured.headroom>=0?'Remaining input headroom':'Over input guard';
    metrics.append(metric(budget.partitionedProjection?'Partitioned stdin':'Shared input',rows[0][1]),
        metric(headroom,values[headroom]));
    box.append(metrics);
    box.append(row('Change from previous preview',values['Change from previous preview']));
    if(budget.partitionedProjection){
        box.append(row('Immutable agent size',values['Immutable agent size']),
            row('Combined agent + stdin',values['Combined agent + stdin']),
            row('Partitioned preflight',values['Partitioned preflight'],
                budget.partitionedProjection.preflight==='accepted'?'ok':'err'));
    }
    const details=disclosure('Full prompt breakdown','budget-details',expanded.has('budget-details'));
    for(const [label,value] of rows)details.append(row(label,value));
    box.append(details);
}

// MemoryBooks 9.5.0 (31c10e7) interoperability. Only inspect the
// explicitly chat-bound book in supported automatic single-character mode.
// No import from MemoryBooks, no metadata writes, no commands or model calls.
// Inventory counts follow its source-tier eligibility, not WI activation.
const MEMORY_TIERS = ['Memory','Arc','Chapter','Book','Legend','Series','Epic'];
const MEMORY_PRESSURE_MAX_ENTRIES=2048;
const MEMORY_PRESSURE_MAX_TEXT_BYTES=1024*1024;
const MEMORY_PRESSURE_MAX_OCCURRENCES=4096;
const MEMORY_PRESSURE_MAX_MESSAGES=4096;
const memoryBytes = text => new TextEncoder().encode(text).length;

export function memoryBooksPressureBinding(settings,context,budget) {
    const measured=geminiBudgetMeasurement(budget);
    const m=context?.extensionSettings?.STMemoryBooks?.moduleSettings;
    const meta=context?.chatMetadata;
    if(!measured||budget?.partitionedProjection||measured.severity==='normal'||settings?.gemini?.memoryPressure!==true
        ||!geminiBudgetScopeKey(settings,context)||!isPlainObject(m)||m.manualModeEnabled
        ||(context.groupId!==null&&context.groupId!==undefined&&context.groupId!=='')
        ||meta?.STMemoryBooks?.narratorMode?.enabled===true)return null;
    const name=meta?.world_info;
    if(typeof name!=='string'||!name.trim()||name.length>512)return null;
    return {name,moduleSettings:m};
}

export async function readPressureMemoryBook(name,{sameOriginHeaders,fetchImpl=globalThis.fetch}={}) {
    if(typeof name!=='string'||!name.trim()||name.length>512)throw new Error('Invalid Memory Book binding.');
    // ST's loadWorldInfo can return a cached book. Read via its same-origin
    // read-only endpoint instead, so a just-consolidated book is not stale.
    const response=await fetchImpl('/api/worldinfo/get',{
        method:'POST',body:JSON.stringify({name}),
        headers:{...sameOriginHeaders,'Content-Type':'application/json'},
        credentials:'same-origin',cache:'no-store',redirect:'error',signal:timeoutSignal(2000),
    });
    if(!response.ok)throw new Error('Memory Book unavailable.');
    return response.json();
}

function memoryTier(entry) {
    if(entry.stmbSummary===true){
        const raw=Number(entry.stmbSummaryTier);
        const tier=Number.isFinite(raw)?Math.trunc(raw):0;
        return tier>0?tier:1;
    }
    return entry.stmbArc===true||String(entry.type||'').toLowerCase()==='arc'?1:0;
}

function memoryTierMinimum(settings,target) {
    const value=settings?.summaryTierMinimums?.[target];
    if(value===undefined)return 5;
    const n=Number(value);
    return Number.isFinite(n)?Math.max(1,Math.trunc(n)):5;
}

// Literal matches are evidence of overlap, NOT attribution. A source may
// appear in another book, quoted in history, macro-expanded or transformed.
// Count a unique occurrence only in instruction messages and exclude every
// overlap group, including intervals belonging to repeated sources.
// Bound both input work and occurrence count. Never return text or IDs.
export function memoryPressureMessageSnapshot(messages) {
    if(!Array.isArray(messages)||messages.length>MEMORY_PRESSURE_MAX_MESSAGES
        ||messages.some(m=>typeof m?.content!=='string'))return null;
    let bytes=0;
    for(const m of messages){
        bytes+=memoryBytes(m.content);
        if(bytes>MEMORY_PRESSURE_MAX_TEXT_BYTES)return null;
    }
    return messages.map(m=>({role:m.role,content:m.content}));
}

function pressureMatches(messages,rows) {
    if(!Array.isArray(messages)||messages.length>MEMORY_PRESSURE_MAX_MESSAGES
        ||messages.some(m=>typeof m?.content!=='string'))return null;
    let textBytes=0;
    for(const m of messages) {
        textBytes+=memoryBytes(m.content);
        if(textBytes>MEMORY_PRESSURE_MAX_TEXT_BYTES)return null;
    }
    const intervals=[];
    const counts=new Array(rows.length).fill(0);
    for(let source=0;source<rows.length;source++){
        const {text,bytes}=rows[source];
        if(bytes<32||!text.trim()||/[\uD800-\uDFFF]/u.test(text))continue;
        for(let index=0;index<messages.length;index++){
            const content=messages[index].content;
            for(let from=0;;){
                const start=content.indexOf(text,from);
                if(start<0)break;
                counts[source]++;
                intervals.push({index,start,end:start+text.length,source,ambiguous:false});
                if(intervals.length>MEMORY_PRESSURE_MAX_OCCURRENCES)return null;
                from=start+1;
            }
        }
    }
    intervals.sort((a,b)=>a.index-b.index||a.start-b.start||a.end-b.end);
    for(let first=0;first<intervals.length;){
        let end=intervals[first].end, next=first+1;
        while(next<intervals.length&&intervals[next].index===intervals[first].index&&intervals[next].start<end){
            end=Math.max(end,intervals[next].end);next++;
        }
        if(next-first>1)for(let i=first;i<next;i++)intervals[i].ambiguous=true;
        first=next;
    }
    return new Set(intervals.filter(row=>!row.ambiguous&&counts[row.source]===1
        &&['system','developer'].includes(messages[row.index].role)).map(row=>row.source));
}

export function memoryBooksPressurePlan(budget,doc,moduleSettings,messages) {
    const measured=geminiBudgetMeasurement(budget);
    if(!measured||budget?.partitionedProjection||measured.severity==='normal')return null;
    const source=doc?.entries;
    if(!source||typeof source!=='object')return null;
    const entries=Array.isArray(source)?source:Object.values(source);
    if(entries.length>MEMORY_PRESSURE_MAX_ENTRIES)return null;
    const rows=[];
    let allBytes=0, taggedEntries=0;
    const tiers=MEMORY_TIERS.slice(1).map((label,i)=>({target:i+1,label,source:MEMORY_TIERS[i],
        minimum:memoryTierMinimum(moduleSettings,i+1),eligible:0,eligibleBytes:0,matched:0,matchedBytes:0}));
    for(const entry of entries){
        if(!isPlainObject(entry)||typeof entry.content!=='string'
            ||(entry.disable!==undefined&&typeof entry.disable!=='boolean'))return null;
        if(entry.stmemorybooks===true)taggedEntries++;
        if(entry.disable)continue;
        const bytes=memoryBytes(entry.content);
        allBytes+=bytes;
        if(allBytes>MEMORY_PRESSURE_MAX_TEXT_BYTES)return null;
        const tier=entry.stmemorybooks===true?tiers[memoryTier(entry)]:null;
        if(tier){tier.eligible++;tier.eligibleBytes+=bytes;}
        // Non-memory entries also contest a literal match in the same book.
        rows.push({text:entry.content,bytes,tier});
    }
    if(!taggedEntries)return null;
    const matches=pressureMatches(messages,rows);
    if(matches)for(const index of matches){
        const {tier,bytes}=rows[index];
        if(tier){tier.matched++;tier.matchedBytes+=bytes;}
    }
    const reported=tiers.filter(t=>t.eligible>0).map(t=>({...t,ready:t.eligible>=t.minimum,
        matched:matches===null?null:t.matched,matchedBytes:matches===null?null:t.matchedBytes}));
    // Suggest a tier only if the native minimum is satisfied AND literal
    // text overlap with this request is supported. No assumed savings.
    const recommended=reported.filter(t=>t.ready&&t.matchedBytes>0)
        .sort((a,b)=>b.matchedBytes-a.matchedBytes||a.target-b.target)[0]?.target??null;
    return {tiers:reported,matchingAvailable:matches!==null,recommended,
        bytesToBelowWarning:Math.max(0,measured.bytes-Math.ceil(measured.limit*0.8)+1),
        bytesOverGuard:Math.max(0,measured.bytes-measured.limit),
        blockedByOtherGuard:measured.severity==='blocked'&&measured.bytes<=measured.limit};
}

function renderMemoryBooksPressure(box,plan,onReview) {
    box.replaceChildren();
    if(!plan){
        box.textContent='No supported MemoryBooks inventory found for this preview.';
        return;
    }
    const kb=n=>(n/1000).toFixed(2)+' KB';
    box.append(el('b',null,'MemoryBooks consolidation readiness'));
    box.append(row('Reduction to below 80% input threshold',kb(plan.bytesToBelowWarning)));
    if(plan.bytesOverGuard>0)box.append(row('Over the input guard',kb(plan.bytesOverGuard),'err'));
    if(plan.blockedByOtherGuard)box.append(makeHelp('Another backend preflight constraint blocked this request. The stdin byte reduction alone may not resolve it.'));
    for(const tier of plan.tiers){
        box.append(row(tier.source+' → '+tier.label,tier.eligible+' eligible / '+tier.minimum+' minimum',tier.ready?'ok':null));
        box.append(row('Enabled source text',kb(tier.eligibleBytes)));
        box.append(row('Unique exact instruction-text matches',tier.matched===null?'Unavailable':tier.matched+' · '+kb(tier.matchedBytes)));
    }
    const choice=plan.tiers.find(t=>t.target===plan.recommended);
    box.append(makeHelp(choice
        ? 'Review '+choice.source+' → '+choice.label+' consolidation. The matching source text is not a guaranteed byte saving; review the replacement and disable only the successfully consolidated originals in Memory Books.'
        : 'No ready tier has supported exact instruction-text overlap. Do not consolidate blindly to solve this preview. Review other context sources or inspect memories manually.'));
    box.append(makeHelp('Read-only inventory and literal overlap at preview time, not an activation report. Actual context, source selection and savings can differ. Consolidation uses inference and requires your approval.'));
    if(plan.tiers.some(t=>t.ready)){
        const button=makeButton('st-subs-session-button','Review in Memory Books','Open the native Memory Books menu; choose Consolidate Memories');
        button.addEventListener('click',onReview);
        box.append(button);
    }
}

// ── Settings UI helpers ──

function makeSelectRow(labelText, id, values, current, onChange, labels = {}) {
    const label = el('label', 'st-subs-label', labelText);
    label.htmlFor = id;
    const select = document.createElement('select');
    select.id = id;
    select.classList.add('text_pole');
    for (const v of values) {
        const opt = document.createElement('option');
        opt.value = v;
        opt.textContent = labels[v] ?? v;
        if (v === current) opt.selected = true;
        select.append(opt);
    }
    select.addEventListener('change', () => onChange(select.value));
    return [label, select];
}

function makeCheckboxRow(labelText, id, checked, onChange) {
    const wrap = el('label', 'checkbox_label');
    wrap.htmlFor = id;
    const box = document.createElement('input');
    box.id = id;
    box.type = 'checkbox';
    box.checked = checked;
    box.addEventListener('change', () => onChange(box.checked));
    wrap.append(box, el('span', null, labelText));
    return wrap;
}

function makeHelp(text) {
    return el('small', 'st-subs-help', text);
}

function makeButton(cls, text, ariaLabel) {
    const b = el('div', `menu_button ${cls}`, text);
    b.setAttribute('role', 'button');
    b.tabIndex = 0;
    if (ariaLabel) b.setAttribute('aria-label', ariaLabel);
    // ST's keyboard layer already turns Enter into a click on .menu_button; add Space.
    b.addEventListener('keydown', (e) => {
        if (e.key === ' ' || e.key === 'Spacebar') {
            e.preventDefault();
            b.click();
        }
    });
    return b;
}

function makeDrawer(parent, title, provider) {
    const drawer = el('div', 'inline-drawer st-subs-provider');
    const toggle = el('div', 'inline-drawer-toggle inline-drawer-header');
    toggle.append(el('b', null, title));
    const badge = el('span', 'st-subs-badge', '…');
    badge.id = `st_subs_badge_${provider}`;
    toggle.append(badge);
    toggle.append(el('div', 'inline-drawer-icon fa-solid fa-circle-chevron-down down'));
    const content = el('div', 'inline-drawer-content');
    drawer.append(toggle, content);
    parent.append(drawer);
    return content;
}

const CLAUDE_BACKEND_LABELS = {
    subscription: 'Subscription only (your Claude login) — default',
    auto: 'Auto (subscription first; API key only when the usage window is exhausted)',
    api: 'API key only (pay per token)',
};

const NOTICE_TEXT = {
    customKeyPlaceholder:
        'Earlier versions of this panel wrote a placeholder key ("sk-no-key-needed") into SillyTavern\'s Custom API key ' +
        'whenever you clicked Connect, which made it the active Custom key. If you keep a real key there (for an API ' +
        'backend here, or for another Custom endpoint), re-select it in SillyTavern\'s API key manager. Connect no longer ' +
        'touches the key field.',
    fastModeCost:
        'Claude Fast mode is ON. It only works on Opus 4.8, Opus 5 and Opus 5.5, and it draws Extra Usage credits, which ' +
        'are billed separately from your plan. Turn it off in the Claude section if you did not mean to pay for it.',
};

// ── Boot ──

/** Folder of another loaded copy (pre-3.1.0 copies only leave a `true` flag behind). */
function otherCopyFolder() {
    for (const s of document.querySelectorAll('script[src]')) {
        if (s.src !== SELF_URL && /\/scripts\/extensions\/[^?#]*subscriptions[^/?#]*\/index\.js(?:[?#]|$)/i.test(s.src)) return extensionFolder(s.src);
    }
    return null;
}

function boot() {
    const existing = window.__stSubscriptionsUiLoaded;
    const decision = duplicateDecision(existing, UI_VERSION);
    const toast = globalThis.toastr;
    const here = extensionFolder(SELF_URL);

    if (decision.action === 'dormant') {
        const folder = isPlainObject(existing) ? null : otherCopyFolder();
        const other = isPlainObject(existing)
            ? `v${existing.version ?? '?'} at ${extensionFolder(existing.url)}`
            : `an older copy (before 3.1.0)${folder ? ` at ${folder}` : ''}`;
        console.log(`${TAG} another copy of the Subscriptions panel is already active (${other}) — this one (v${UI_VERSION} at ${here}) stays dormant`);
        if (decision.warn) {
            toast?.warning?.(
                `Two copies of the Subscriptions panel are installed: ${other} is active, and v${UI_VERSION} at ${here} is not. ` +
                'Remove the folder you don\'t want (Extensions → Manage extensions) and reload the page.',
                'Subscriptions', { timeOut: 20000 },
            );
        }
        return;
    }
    if (decision.action === 'takeover') {
        try {
            existing.dispose();
        } catch (err) {
            console.error(`${TAG} could not deactivate the older copy — this one stays dormant`, err);
            return;
        }
        console.warn(`${TAG} replaced the older copy v${existing.version} at ${extensionFolder(existing.url)} with v${UI_VERSION} at ${here}`);
        toast?.warning?.(
            `Two copies of the Subscriptions panel are installed: v${existing.version} at ${extensionFolder(existing.url)} and ` +
            `v${UI_VERSION} at ${here}. The newer one is active — remove the older folder to stop this warning.`,
            'Subscriptions', { timeOut: 20000 },
        );
    }

    const self = { version: UI_VERSION, url: SELF_URL, dispose: null };
    window.__stSubscriptionsUiLoaded = self;

    const ctx = globalThis.SillyTavern.getContext();
    const { eventSource, eventTypes, extensionSettings, saveSettingsDebounced } = ctx;
    if (!eventTypes?.CHAT_COMPLETION_SETTINGS_READY || typeof eventSource?.on !== 'function') {
        console.error(`${TAG} this SillyTavern has no CHAT_COMPLETION_SETTINGS_READY event — the panel cannot inject settings`);
        toast?.error?.('This SillyTavern version is too old for the Subscriptions panel (1.12.0 or newer is needed).', 'Subscriptions');
        return;
    }

    const getSettings = () => loadSettings(extensionSettings);
    const yamlLib = () => globalThis.SillyTavern?.libs?.yaml;

    let disposed = false;
    let statusGen = 0;
    let statusBusy = false;
    let lastStatus = null;
    let lastQuota = null;
    let sessionGen = 0;
    let sessionInspected = false;
    let sessionResetBusy = false;
    let accountInFlight = null;
    let accountInspected = false;
    let budgetGen = 0;
    let lastBudgetPreview = null;
    const sharedBlockedScopes = new Set();
    let disposeSharedMacro = null;
    let disposeSharedProfileBridge = null;

    function currentGeminiContext() {
        const current = globalThis.SillyTavern.getContext();
        const settings = getSettings();
        if (settings.gemini.sessionMode !== 'shared'
            || !sharedBlockedScopes.has(geminiChatIdentity(current, settings.gemini.clientId))) return current;
        return { ...current, chatMetadata: { ...current.chatMetadata, [GEMINI_SESSION_EPOCH_KEY]: null } };
    }

    function invalidateBudgetPreview(message = 'No narrative preview for the current configuration.') {
        ++budgetGen;
        lastBudgetPreview = null;
        const box = document.getElementById('st_subs_gemini_context_budget');
        if (box) {
            box.removeAttribute('aria-busy');
            box.textContent = message;
        }
    }

    async function previewNarrativeBudget(data, settings, current) {
        const request=geminiBudgetPreviewRequest(data,settings,current,yamlLib());
        if(!request)return;
        const box=document.getElementById('st_subs_gemini_context_budget');
        if(!box)return;
        const gen=++budgetGen;
        const scopeKey=request.scopeKey;
        // Copy the exact browser text at the time the preview body is
        // serialized, before another ready-event handler can change it.
        let memoryMessages=settings.gemini.memoryPressure===true&&request.body.partitionedSnapshot!==true
            ? memoryPressureMessageSnapshot(request.body.messages):null;
        const stillCurrent=()=>!disposed&&gen===budgetGen
            &&geminiBudgetScopeKey(getSettings(),currentGeminiContext())===scopeKey;
        const expanded = expandedDetails(box);
        box.textContent='Measuring assembled narrative input…';
        box.setAttribute('aria-busy','true');
        try {
            const budget=await fetchGeminiBudgetPreview(request,{sameOriginHeaders:current.getRequestHeaders?.()});
            if(!stillCurrent())return;
            const trend=geminiBudgetTrend(lastBudgetPreview,budget,request.key);
            renderGeminiBudgetPreview(box,budget,trend,expanded);
            lastBudgetPreview=trend;
            // Do not await the optional book read in the generation path.
            // The current prompt is used only for this ephemeral match.
            if(settings.gemini.memoryPressure===true&&trend.severity!=='normal'&&!budget.partitionedProjection){
                const pressureBox=el('div','st-subs-session-box','Checking MemoryBooks consolidation readiness…');
                box.append(pressureBox);
                const binding=memoryBooksPressureBinding(settings,current,budget);
                if(!binding)pressureBox.textContent='MemoryBooks pressure check unavailable: only automatic single-character chat-bound books are supported.';
                else{
                    const valid=()=>stillCurrent()&&document.getElementById('st_subs_gemini_context_budget')===box
                        &&memoryBooksPressureBinding(getSettings(),currentGeminiContext(),budget)?.name===binding.name;
                    void (async()=>{
                        try{
                            const book=await readPressureMemoryBook(binding.name,{sameOriginHeaders:current.getRequestHeaders?.()});
                            if(!valid())return;
                            const fresh=memoryBooksPressureBinding(getSettings(),currentGeminiContext(),budget);
                            const plan=memoryBooksPressurePlan(budget,book,fresh.moduleSettings,memoryMessages);
                            if(!valid())return;
                            renderMemoryBooksPressure(pressureBox,plan,()=>{
                                if(!valid())return;
                                // Verified native menu handler in MemoryBooks 9.5.0.
                                // User click opens settings only, not a consolidation job.
                                const menu=document.getElementById('stmb-menu-item');
                                if(menu)menu.click();
                                else toast?.info?.('Open Memory Books, then Consolidate Memories.','Subscriptions');
                            });
                        }catch{
                            if(valid())pressureBox.textContent='MemoryBooks inventory unavailable. Review consolidation in Memory Books manually.';
                        }finally{
                            memoryMessages=null;
                        }
                    })();
                }
            }
            if(trend.severityChanged&&trend.severity!=='normal'){
                const m=geminiBudgetMeasurement(budget);
                toast?.warning?.((budget.partitionedProjection?'Partitioned stdin preview: ':'Shared context preview: ')+m.percent.toFixed(1)+'% of the input guard. '
                    +(m.severity==='blocked'?'The final backend request may be rejected.':'Check remaining headroom before more context accumulates.'),'Subscriptions');
            }
        } catch {
            if(stillCurrent())box.textContent='Context preview unavailable. The existing backend input guard remains active.';
        } finally {
            if(gen===budgetGen)box.removeAttribute('aria-busy');
        }
    }

    async function onSettingsReady(data) {
        try {
            if (disposed) return;
            const settings = getSettings();
            const current=currentGeminiContext();
            const injected=injectRequestSettings(data, settings, current, yamlLib());
            // This awaited event runs before ST submits the request. The
            // optional preview must never cancel, rewrite, reroute or retry it.
            if(injected)await previewNarrativeBudget(data,settings,current);
        } catch {
            console.warn(TAG+' settings injection or context preview unavailable');
        }
    }

    function currentGeminiScope() {
        return geminiSessionScope(getSettings(), currentGeminiContext());
    }

    async function refreshGeminiSession() {
        const box = document.getElementById('st_subs_gemini_session');
        if (!box || disposed) return;
        sessionInspected = true;
        const gen = ++sessionGen;
        const settings = getSettings();
        const current = currentGeminiContext();
        const scope = geminiSessionScope(settings, current);
        box.removeAttribute('aria-busy');
        if (!settings.enabled || settings.gemini.sessionMode === 'stateless') {
            box.textContent = 'Session reuse is off. Choose Adaptive, Persistent or Shared to keep a native Antigravity conversation for this chat.';
            return;
        }
        if (settings.gemini.backend === 'api') {
            box.textContent = 'Native sessions apply to the Antigravity CLI backend. The API backend sends the full chat normally.';
            return;
        }
        if (!scope) {
            box.textContent = 'A reliable saved chat identity is unavailable. Requests stay stateless. Open a character or group chat; if the problem persists, save the chat and reload.';
            return;
        }
        const expanded = expandedDetails(box);
        box.textContent = 'Checking this chat’s native session…';
        box.setAttribute('aria-busy', 'true');
        try {
            const result = await fetchGeminiSession(scope, settings, current);
            if (gen !== sessionGen || disposed || JSON.stringify(currentGeminiScope()) !== JSON.stringify(scope)) return;
            box.replaceChildren();
            if (!result?.session) {
                box.textContent = 'No retained native session for this chat. The next supported request will start one.';
                return;
            }
            renderGeminiSession(box, result.session, expanded);
        } catch (err) {
            if (gen !== sessionGen || disposed || JSON.stringify(currentGeminiScope()) !== JSON.stringify(scope)) return;
            box.textContent = `Session details unavailable: ${errorText(err)}`;
        } finally {
            if (gen === sessionGen) box.removeAttribute('aria-busy');
        }
    }

    async function resetGeminiSession() {
        if (disposed || sessionResetBusy) return;
        const current = globalThis.SillyTavern.getContext();
        const settings = getSettings();
        const identity = geminiChatIdentity(current, settings.gemini.clientId);
        const epoch = createGeminiSessionNonce(current);
        if (!identity || !epoch || !isPlainObject(current.chatMetadata) || typeof current.saveMetadata !== 'function') {
            toast?.error?.('Cannot reset without a saved chat identity and metadata support. Open and save a character or group chat first.', 'Subscriptions');
            return;
        }
        sessionResetBusy = true;
        ++sessionGen;
        const reset = document.getElementById('st_subs_gemini_session_reset');
        reset?.setAttribute('aria-disabled', 'true');
        // A new epoch is independent of the old mapping. A request already in
        // flight can finish, but cannot reattach its conversation after reset.
        current.chatMetadata[GEMINI_SESSION_EPOCH_KEY] = epoch;
        invalidateBudgetPreview('Session reset. Awaiting the next narrative preview.');
        sharedBlockedScopes.delete(identity);
        try {
            await current.saveMetadata();
            if (disposed) return;
            const active = globalThis.SillyTavern.getContext();
            if (geminiChatIdentity(active, settings.gemini.clientId) !== identity) {
                toast?.warning?.('The chat changed while its reset was being saved. Reopen the original chat and check the session before continuing.', 'Subscriptions');
                return;
            }
            toast?.success?.('The next supported requests will start fresh native sessions for this chat. Existing Antigravity history is retained by the CLI.', 'Subscriptions');
            await refreshGeminiSession();
        } catch (err) {
            // Keep the new epoch in memory: reverting it could resume an old
            // conversation after the user explicitly requested a reset.
            toast?.error?.(`The session was reset in this tab, but chat metadata could not be saved: ${errorText(err)}. Save the chat before reloading.`, 'Subscriptions');
        } finally {
            sessionResetBusy = false;
            reset?.setAttribute('aria-disabled', 'false');
        }
    }

    function onChatChanged() {
        invalidateBudgetPreview('Chat changed. Awaiting the next narrative preview.');
        ++sessionGen;
        const box = document.getElementById('st_subs_gemini_session');
        if (box) {
            box.removeAttribute('aria-busy');
            box.textContent = 'Current chat changed. Refresh to inspect its native session.';
        }
        if (sessionInspected) void refreshGeminiSession();
    }

    function onSharedHistoryChanged(reason) {
        if (disposed) return;
        const current = globalThis.SillyTavern.getContext();
        const change = rotateGeminiSharedEpoch(getSettings(), current);
        if (!change) return;
        invalidateBudgetPreview('History changed. Awaiting the next narrative preview.');
        ++sessionGen;
        const box = document.getElementById('st_subs_gemini_session');
        box?.removeAttribute('aria-busy');
        if (change.blocked) {
            const firstFailure = !sharedBlockedScopes.has(change.identity);
            sharedBlockedScopes.add(change.identity);
            if (box) box.textContent = 'Shared session reuse is blocked after a history change. Save the chat and use Reset session before continuing.';
            if (firstFailure) toast?.error?.('Cannot safely reset Shared history: secure session IDs or saved chat metadata are unavailable. Requests will stay stateless. Save the chat, then use Reset session.', 'Subscriptions');
            return;
        }
        sharedBlockedScopes.delete(change.identity);
        if (box) box.textContent = `Shared session reset: ${reason}. The next supported request will start a new native conversation.`;
        // The epoch was changed before saving so a same-tick profile expansion
        // cannot attach to the old conversation. A failed save must not undo it.
        try {
            Promise.resolve(current.saveMetadata()).catch((err) => {
                if (!disposed) toast?.error?.(`Shared session reset in this tab, but metadata could not be saved: ${errorText(err)}. Save the chat before reloading.`, 'Subscriptions');
            });
        } catch (err) {
            toast?.error?.(`Shared session reset in this tab, but metadata could not be saved: ${errorText(err)}. Save the chat before reloading.`, 'Subscriptions');
        }
    }

    async function refreshGeminiAccount({ quota = false } = {}) {
        const box = document.getElementById('st_subs_gemini_account');
        const button = document.getElementById('st_subs_gemini_quota_refresh');
        if (!box || disposed || getSettings().gemini.backend !== 'subscription') return;
        // If the user clicks refresh while the cheap cached read is pending,
        // wait for it and perform the requested quota check instead of dropping it.
        if (accountInFlight) {
            const pending = accountInFlight;
            if (!quota || pending.quota) return pending.promise;
            await pending.promise;
            return refreshGeminiAccount({ quota: true });
        }
        accountInspected = true;
        button?.setAttribute('aria-disabled', 'true');
        box.setAttribute('aria-busy', 'true');
        if (quota) box.textContent = 'Checking subscription quota…';
        const promise = (async () => {
            try {
                const account = await fetchGeminiAccount(quota, { sameOriginHeaders: globalThis.SillyTavern.getContext().getRequestHeaders?.() });
                if (disposed || getSettings().gemini.backend !== 'subscription') return;
                renderGeminiAccount(box, account);
                const provider = lastStatus?.providers?.gemini;
                if (provider) {
                    lastStatus.providers.gemini = mergeGeminiAccountObservation(provider, account);
                    rerender();
                }
                return account;
            } catch {
                if (!disposed && getSettings().gemini.backend === 'subscription') box.textContent = 'Account details unavailable. Update the server plugin or try refreshing.';
            }
        })();
        accountInFlight = { quota, promise };
        try { return await promise; }
        finally {
            if (accountInFlight?.promise === promise) {
                accountInFlight = null;
                button?.setAttribute('aria-disabled', 'false');
                box.removeAttribute('aria-busy');
            }
        }
    }

    function onGenerationEnded() {
        if (sessionInspected && getSettings().gemini.sessionMode !== 'stateless') void refreshGeminiSession();
        if (accountInspected) void refreshGeminiAccount();
    }

    function renderBadges(settings) {
        if (!lastStatus) return;
        for (const p of PROVIDER_KEYS) {
            const r = providerReadiness(p, lastStatus.providers?.[p], settings[p].backend);
            setBadge(p, r.tone, r.text, r.detail);
        }
    }

    /** Re-render from the last status (e.g. after a backend change). */
    function rerender() {
        const settings = getSettings();
        const box = document.getElementById('st_subs_status');
        if (box && lastStatus && !statusBusy) renderStatus(box, lastStatus, lastQuota, settings);
        renderBadges(settings);
    }

    function setRefreshBusy(busy) {
        statusBusy = busy;
        const btn = document.getElementById('st_subs_status_refresh');
        if (!btn) return;
        btn.classList.toggle('st-subs-busy', busy);
        btn.setAttribute('aria-disabled', busy ? 'true' : 'false');
        btn.querySelector('i')?.classList.toggle('fa-spin', busy);
    }

    async function refreshStatus({ deep = false, refreshGeminiQuota = false } = {}) {
        const box = document.getElementById('st_subs_status');
        if (!box || disposed) return;
        const gen = ++statusGen;
        const settings = getSettings();
        const query = deep ? '?deep=1' : '';
        setRefreshBusy(true);
        box.setAttribute('aria-busy', 'true');
        const expanded = expandedDetails(box);
        box.textContent = deep ? 'Checking (including Codex account and rate limits)…' : 'Checking…';
        try {
            const [status, quota, account] = await Promise.all([
                pluginFetch(`/status${query}`, `/status${query}`, settings, deep ? 30000 : 15000),
                pluginFetch(`/quota${query}`, `/v1/usage/quota${query}`, settings, 20000).catch((err) => ({ fetchError: errorText(err) })),
                refreshGeminiQuota && settings.gemini.backend === 'subscription'
                    && ['all', 'gemini'].includes(settings.scope) ? refreshGeminiAccount({ quota: true }) : null,
            ]);
            if (gen !== statusGen || disposed) return; // a newer refresh owns the box
            // /status may finish before the explicit quota lookup. Merge the
            // result of that lookup, not the older parallel status snapshot.
            if (status?.providers?.gemini && account && getSettings().gemini.backend === 'subscription') {
                status.providers.gemini = mergeGeminiAccountObservation(status.providers.gemini, account);
            }
            lastStatus = status;
            lastQuota = quota;
            renderStatus(box, status, quota, getSettings(), expanded);
            renderBadges(getSettings());
        } catch (err) {
            if (gen !== statusGen || disposed) return;
            box.replaceChildren(el('span', 'st-subs-tag-err', `Offline (${errorText(err)}). Is the server plugin running? Check the SillyTavern console for [subscriptions] lines.`));
            for (const p of PROVIDER_KEYS) setBadge(p, 'err', 'offline', errorText(err));
        } finally {
            if (gen === statusGen) {
                setRefreshBusy(false);
                box.removeAttribute('aria-busy');
            }
        }
    }

    function addExtensionSettings(settings) {
        const container = document.getElementById('extensions_settings') ?? document.body;
        const drawer = el('div', 'inline-drawer st-subs-root');
        container.append(drawer);

        const toggle = el('div', 'inline-drawer-toggle inline-drawer-header');
        toggle.append(el('b', null, 'Subscriptions (Claude Max · Codex · Gemini)'));
        toggle.append(el('div', 'inline-drawer-icon fa-solid fa-circle-chevron-down down'));
        const content = el('div', 'inline-drawer-content');
        drawer.append(toggle, content);
        // First open: one shallow check so the badges don't sit at "…" (no Codex app-server start).
        toggle.addEventListener('click', () => { if (!lastStatus && !statusBusy) refreshStatus({ deep: false }); }, { once: true });

        // Legacy panels still loaded?
        const legacy = [];
        if (window.__claudeMaxUiLoaded) legacy.push('Claude Max');
        if (window.__codexMaxUiLoaded) legacy.push('Codex Max');
        if (window.__geminiAntigravityUiLoaded) legacy.push('Gemini Antigravity');
        if (legacy.length) {
            content.append(el('div', 'st-subs-notice', `Old panel(s) still installed: ${legacy.join(', ')}. This panel replaces them — remove their extensions (Extensions → Manage) to avoid duplicate settings.`));
        }

        // One-time notices
        const notices = el('div', 'st-subs-notices');
        content.append(notices);
        const renderNotices = () => {
            notices.replaceChildren();
            for (const id of settings.notices) {
                const n = el('div', 'st-subs-notice', NOTICE_TEXT[id]);
                n.setAttribute('role', 'note');
                const dismiss = makeButton('st-subs-notice-dismiss', 'Got it', 'Dismiss this notice');
                dismiss.addEventListener('click', () => {
                    settings.notices = settings.notices.filter((x) => x !== id);
                    saveSettingsDebounced();
                    renderNotices();
                });
                n.append(dismiss);
                notices.append(n);
            }
        };
        renderNotices();

        // Connect + scope
        const connectBtn = makeButton('st-subs-connect', 'Connect');
        connectBtn.addEventListener('click', () => connect(getSettings()));
        const [scopeLabel, scopeSelect] = makeSelectRow('Connect to', 'stSubsScope', SCOPES, settings.scope, (v) => {
            settings.scope = oneOf(SCOPES, v, 'all');
            saveSettingsDebounced();
            endpointPreview.textContent = `Endpoint: ${endpointFor(settings)}`;
        }, { all: 'All subscriptions (one model list)', claude: 'Claude only', codex: 'Codex / ChatGPT only', gemini: 'Gemini / Antigravity only' });
        content.append(scopeLabel, scopeSelect, connectBtn);
        const endpointPreview = makeHelp(`Endpoint: ${endpointFor(settings)}`);
        content.append(endpointPreview);
        const connectionDetails = disclosure('Connection options & help');
        connectionDetails.append(makeHelp(
            'One click does the whole setup: switches the API to Chat Completion → Custom (OpenAI-compatible), fills in the ' +
            'endpoint and connects. No API key is needed, and Connect never changes SillyTavern\'s Custom API key field. Then ' +
            'pick any model from the normal model dropdown — claude-* goes to your Claude subscription, gpt-* to ChatGPT/Codex, ' +
            'gemini-* to Antigravity. "All subscriptions" lists every provider that is usable on this machine; pick a single ' +
            'provider if you prefer a shorter list.',
        ));

        const endpointLabel = el('label', 'st-subs-label', 'Listener base URL (advanced)');
        endpointLabel.htmlFor = 'stSubsEndpoint';
        const endpointInput = document.createElement('input');
        endpointInput.type = 'text';
        endpointInput.id = 'stSubsEndpoint';
        endpointInput.classList.add('text_pole');
        endpointInput.value = settings.endpointBase;
        endpointInput.setAttribute('aria-describedby', 'stSubsEndpointHelp');
        const endpointHelp = makeHelp('Only change this if you set ST_SUBSCRIPTIONS_PORT / _HOST. Enter just the origin (http://host:port); /v1 or /claude/v1 is added automatically.');
        endpointHelp.id = 'stSubsEndpointHelp';
        endpointInput.addEventListener('input', () => {
            const parsed = parseEndpointBase(endpointInput.value);
            endpointInput.classList.toggle('st-subs-invalid', parsed === null);
            endpointInput.setAttribute('aria-invalid', parsed === null ? 'true' : 'false');
            if (parsed === null) return; // keep the last valid value
            settings.endpointBase = parsed;
            invalidateBudgetPreview();
            saveSettingsDebounced();
            endpointPreview.textContent = `Endpoint: ${endpointFor(settings)}`;
        });
        connectionDetails.append(endpointLabel, endpointInput, endpointHelp);

        content.append(makeCheckboxRow('Enabled (inject these settings into requests to the proxy)', 'stSubsEnabled', settings.enabled, (v) => { settings.enabled = v; invalidateBudgetPreview(); saveSettingsDebounced(); if (sessionInspected) void refreshGeminiSession(); }));
        connectionDetails.append(makeCheckboxRow('Show reasoning (collapsible thinking box, all providers)', 'stSubsShowReasoning', settings.showReasoning, (v) => { settings.showReasoning = v; saveSettingsDebounced(); }));
        connectionDetails.append(makeHelp(
            'Display toggle only — it does not change whether a model thinks. ON: thinking summaries stream into SillyTavern\'s ' +
            'collapsible reasoning box. SillyTavern also needs "Request model reasoning" turned on (AI Response Configuration); ' +
            'while that is off, no thinking is streamed at all. Claude and Codex stream summaries; Antigravity\'s CLI never ' +
            'exposes Gemini\'s thoughts.',
        ));

        content.append(connectionDetails);

        const onBackendChange = () => { saveSettingsDebounced(); rerender(); };

        // ── Claude ──
        const claude = makeDrawer(content, 'Claude — Anthropic Pro/Max', 'claude');
        {
            const [l, s] = makeSelectRow('Backend', 'stSubsClaudeBackend', BACKENDS, settings.claude.backend, (v) => { settings.claude.backend = oneOf(BACKENDS, v, 'subscription'); onBackendChange(); }, CLAUDE_BACKEND_LABELS);
            claude.append(l, s);
            claude.append(makeHelp(
                'Subscription only (default) bills your Claude Pro/Max login and never an API key — before each request the ' +
                'plugin checks that the CLI really uses that login. If Extra Usage is enabled on your Claude account, requests ' +
                'past your plan window (and Fast mode / the 4.6 "(1M context)" entries) are billed as Extra Usage; turn it off ' +
                'in your Claude account settings if you do not want that. Log in on the SillyTavern host with ' +
                '`claude auth login` (on a headless machine: `claude setup-token`). Auto always starts on the subscription and ' +
                'moves a request to the API key only when your plan\'s usage window is exhausted or rate limiting persists after ' +
                'retries — never just because a key exists or no login was found. API bills an Anthropic key or a compatible ' +
                'relay token from SillyTavern\'s Custom API key field, ST_SUBSCRIPTIONS_CLAUDE_API_KEY, ANTHROPIC_API_KEY / ' +
                'ANTHROPIC_AUTH_TOKEN or ~/.claude/settings.json (set ANTHROPIC_BASE_URL or ST_SUBSCRIPTIONS_CLAUDE_BASE_URL ' +
                'for a relay).',
            ));
            const [el2, es] = makeSelectRow('Reasoning effort', 'stSubsClaudeEffort', CLAUDE_EFFORTS, settings.claude.effort, (v) => { settings.claude.effort = oneOf(CLAUDE_EFFORTS, v, 'auto'); saveSettingsDebounced(); }, { auto: 'Auto (model default)', xhigh: 'xhigh (deeper)', max: 'max (deepest)' });
            claude.append(el2, es);
            claude.append(makeHelp(
                'How hard Claude reasons before replying — low is fastest, max thinks longest (slower replies, more quota). ' +
                'Auto uses the model\'s own default: medium on Opus 5.5 and Sonnet 5.5, xhigh on Opus 4.7, high on most others. ' +
                'A level the model does not support steps down automatically (xhigh → high on the 4.6 models); Opus 4.5, ' +
                'Sonnet 4.5 and Haiku 4.5 take no effort setting.',
            ));
            const [tl, ts] = makeSelectRow('Thinking mode', 'stSubsClaudeThinking', CLAUDE_THINKING, settings.claude.thinking, (v) => { settings.claude.thinking = oneOf(CLAUDE_THINKING, v, 'adaptive'); saveSettingsDebounced(); }, { adaptive: 'Adaptive (model decides — recommended)', on: 'On (fixed budget on the 4.x models)', off: 'Off (ignored by always-thinking models)' });
            claude.append(tl, ts);
            claude.append(makeHelp('Fable 5 / 5.1, Opus 5.5 and Sonnet 5.5 always think, so Off is ignored there; Off works on every other model. On forces a fixed thinking budget where a model allows one (Opus/Sonnet 4.6 and the 4.5 models); on newer models it behaves like Adaptive. Thinking counts toward the max response length.'));
            claude.append(makeHelp(
                'Context: Fable, Opus 4.7 and newer, and Sonnet 5 and newer have a 1M-token window built in, so each is listed ' +
                'once (older saved "[1m]" ids still work). Only Opus 4.6 and Sonnet 4.6 keep a separate "(1M context)" entry, ' +
                'which may draw Extra Usage credits; if your plan has none for 1M, the request runs at 200k and 1M is tried ' +
                'again after an hour.',
            ));
            claude.append(makeCheckboxRow('Session resume (real multi-turn context + prompt caching)', 'stSubsClaudeResume', settings.claude.useResume, (v) => { settings.claude.useResume = v; saveSettingsDebounced(); }));
            claude.append(makeHelp('ON (recommended): the chat is replayed as a genuine multi-turn Claude session — better who-said-what tracking and working prompt caching. OFF flattens the chat into one text block (troubleshooting only).'));
            claude.append(makeCheckboxRow('Identity mode (tell the model which Claude it is)', 'stSubsClaudeIdentity', settings.claude.identityMode, (v) => { settings.claude.identityMode = v; saveSettingsDebounced(); }));
            claude.append(makeHelp(
                'OFF (recommended): your system prompt, after the Claude CLI\'s fixed one-line agent identity and its short ' +
                'environment note (working directory — a plugin folder, platform, shell, OS, model name, date), which no ' +
                'subscription setting removes. ON: also adds one line ' +
                'naming the exact model (e.g. Claude Opus 5.5), so a character can answer "which model are you?". ON adds no ' +
                'Claude Code preamble and no details about this machine.',
            ));
            claude.append(makeCheckboxRow('Fast mode (Opus 4.8 / 5 / 5.5 only — draws Extra Usage credits)', 'stSubsClaudeFast', settings.claude.fastMode, (v) => {
                settings.claude.fastMode = v;
                if (!v && settings.notices.includes('fastModeCost')) {
                    settings.notices = settings.notices.filter((x) => x !== 'fastModeCost');
                    renderNotices();
                }
                saveSettingsDebounced();
            }));
            claude.append(makeHelp(
                'Faster output on Opus 4.8, Opus 5 and Opus 5.5; ignored on every other model. It bills Extra Usage credits, ' +
                'which are charged separately from your plan\'s usage window, so it needs Extra Usage enabled on your account. ' +
                'The server log shows whether it was applied.',
            ));
            claude.append(makeHelp('A safety refusal is shown as an error. The plugin never retries it and never switches to a different model.'));
        }

        // ── Codex ──
        const codex = makeDrawer(content, 'Codex — ChatGPT Plus/Pro', 'codex');
        {
            const [l, s] = makeSelectRow('Backend', 'stSubsCodexBackend', BACKENDS, settings.codex.backend, (v) => { settings.codex.backend = oneOf(BACKENDS, v, 'subscription'); onBackendChange(); }, { subscription: 'Subscription only (ChatGPT login, provider openai) — default', auto: 'Auto (follow the Codex CLI config, including any provider you switched it to)', api: 'API key only (pay per token)' });
            codex.append(l, s);
            codex.append(makeHelp(
                'Runs through the Codex CLI\'s app-server with a clean system prompt (no coding preamble, no MCP servers, no ' +
                'tools). Subscription needs `codex login` with your ChatGPT account on the SillyTavern host and never bills an ' +
                'API key. Auto runs the CLI exactly as configured (including a relay provider set in config.toml) and uses an API ' +
                'key only when the CLI is missing or not logged in. API uses OPENAI_API_KEY (+ OPENAI_BASE_URL for a compatible ' +
                'relay) or the Custom API key field directly.',
            ));
            const [el2, es] = makeSelectRow('Reasoning effort', 'stSubsCodexEffort', CODEX_EFFORTS, settings.codex.effort, (v) => { settings.codex.effort = oneOf(CODEX_EFFORTS, v, 'auto'); saveSettingsDebounced(); }, { auto: 'Auto (model default)', max: 'max (deepest)' });
            codex.append(el2, es);
            codex.append(makeHelp('Auto sends the default of the chosen model (e.g. medium for GPT-5.5) — the model_reasoning_effort in your Codex CLI config (a coding setting) is not used. Clamped to what the chosen model supports (the model list is read live from your account). A saved "ultra" setting is treated as max — for roleplay they are the same.'));
            const [stl, sts] = makeSelectRow('Service tier', 'stSubsCodexTier', CODEX_TIERS, settings.codex.serviceTier, (v) => { settings.codex.serviceTier = oneOf(CODEX_TIERS, v, 'standard'); saveSettingsDebounced(); }, { standard: 'Standard', priority: 'Fast (priority — 2× speed, more usage)', ultrafast: 'Ultrafast (where offered)' });
            codex.append(stl, sts);
            const [rl, rs] = makeSelectRow('Reasoning summary', 'stSubsCodexSummary', CODEX_SUMMARIES, settings.codex.reasoningSummary, (v) => { settings.codex.reasoningSummary = oneOf(CODEX_SUMMARIES, v, 'auto'); saveSettingsDebounced(); }, { auto: 'Auto', concise: 'Concise', detailed: 'Detailed', none: 'None' });
            codex.append(rl, rs);
            codex.append(makeHelp('How much of the model\'s reasoning is summarised into the thoughts box.'));
            const [vl, vs] = makeSelectRow('Verbosity', 'stSubsCodexVerbosity', CODEX_VERBOSITY, settings.codex.verbosity, (v) => { settings.codex.verbosity = oneOf(CODEX_VERBOSITY, v, 'default'); saveSettingsDebounced(); }, { default: 'Default', low: 'Low (terse)', medium: 'Medium', high: 'High (longer replies)' });
            codex.append(vl, vs);
            codex.append(makeHelp('How long GPT\'s replies tend to be. Default follows SillyTavern\'s own Verbosity setting (AI Response Configuration) when it is not Auto, otherwise medium.'));
        }

        // ── Gemini ──
        const gemini = makeDrawer(content, 'Gemini — Google Antigravity', 'gemini');
        {
            const accountPanel = el('div', 'st-subs-account-panel');
            const accountHeader = el('div', 'st-subs-session-controls');
            accountHeader.append(el('h4', 'st-subs-dashboard-heading', 'Subscription & quota'));
            const quotaRefresh = makeButton('st-subs-session-button', 'Refresh quota', 'Refresh Antigravity subscription quota');
            quotaRefresh.id = 'st_subs_gemini_quota_refresh';
            quotaRefresh.setAttribute('aria-disabled', 'false');
            quotaRefresh.addEventListener('click', () => { void refreshGeminiAccount({ quota: true }); });
            accountHeader.append(quotaRefresh);
            const accountBox = el('div', 'st-subs-session-box', 'Open Gemini to inspect the last successful turn. Refresh quota to check current limits.');
            accountBox.id = 'st_subs_gemini_account';
            accountBox.setAttribute('aria-live', 'polite');
            accountPanel.append(accountHeader, accountBox);
            gemini.append(accountPanel);
            const config = disclosure('Gemini configuration');
            const configTitle = config.firstElementChild;
            const limits = disclosure('Session limits');
            const profile = disclosure('Auxiliary Connection Manager setup');
            const monitoring = disclosure('Monitoring options');
            const guidance = disclosure('How these settings work');
            const [l, s] = makeSelectRow('Backend', 'stSubsGeminiBackend', BACKENDS, settings.gemini.backend, (v) => { settings.gemini.backend = oneOf(BACKENDS, v, 'subscription'); invalidateBudgetPreview(); updateSessionControls(); onBackendChange(); if (sessionInspected) void refreshGeminiSession(); if (settings.gemini.backend === 'subscription') void refreshGeminiAccount(); }, { subscription: 'Antigravity CLI only (agy sign-in) — default', auto: 'Auto (agy as configured, else API key)', api: 'API key only (pay per token)' });
            config.append(l, s, makeHelp('Subscription uses the Google sign-in. Auto may use a configured paid relay/key; API is pay per token.'));
            guidance.append(makeHelp(
                'Subscription runs agy on your Google sign-in. If agy\'s own settings.json routes it to a Gemini API key or a ' +
                'relay (modelProvider / GOOGLE_GEMINI_BASE_URL), Subscription refuses the request — choose Auto (runs agy as ' +
                'configured) or API to allow that. Each agy turn runs a plugin-owned, tool-less agent: your GEMINI.md, skills, ' +
                'rules and MCP servers never reach the model. Images are not supported on the agy path (use API). API sends the ' +
                'chat straight to Google\'s OpenAI-compatible Gemini endpoint with GEMINI_API_KEY (or to GOOGLE_GEMINI_BASE_URL ' +
                'for a compatible relay); a key typed into SillyTavern\'s Custom API key field goes to Google unless ' +
                'ST_SUBSCRIPTIONS_GEMINI_BASE_URL is set.',
            ));
            const [el2, es] = makeSelectRow('Reasoning effort', 'stSubsGeminiEffort', GEMINI_EFFORTS, settings.gemini.effort, (v) => { settings.gemini.effort = oneOf(GEMINI_EFFORTS, v, 'auto'); invalidateBudgetPreview(); saveSettingsDebounced(); }, { auto: 'Auto (from the model name, e.g. …-high)', low: 'Low (fastest)', medium: 'Medium', high: 'High (deepest)' });
            config.append(el2, es);
            guidance.append(makeHelp('Antigravity encodes effort in the model id (gemini-3.8-flash-high). Setting it here overrides that suffix where the model offers the level — Gemini 3.1 Pro has High and Low only; an unavailable level is rejected with the list of real ones.'));

            const canonicalControls = el('div', 'st-subs-control-group');
            canonicalControls.append(makeCheckboxRow('Preserve exact canonical context (API only)', 'stSubsGeminiCanonicalContext', settings.gemini.canonicalContext === true, (v) => {
                settings.gemini.canonicalContext = v;
                saveSettingsDebounced();
            }));
            canonicalControls.append(makeHelp('Applies only when Backend is explicitly API key only. Sends the entire current ordered message array without local pruning or filtering, never accumulates previous snapshots, and relies on provider caching. Does not select an API backend, alter billing, or raise the Antigravity CLI limit.'));

            config.append(canonicalControls);

            const appendControls = el('div', 'st-subs-control-group');
            const restoreRow = makeCheckboxRow('Restore on reroll and swipe', 'stSubsGeminiAppendRestore', settings.gemini.appendRestore === true, (v) => {
                settings.gemini.appendRestore = v;
                saveSettingsDebounced();
            });
            appendControls.append(makeCheckboxRow('Append mode for the main chat', 'stSubsGeminiAppendMode', settings.gemini.appendMode === true, (v) => {
                settings.gemini.appendMode = v;
                restoreRow.hidden = !v;
                saveSettingsDebounced();
            }));
            appendControls.append(makeHelp('Keeps one Antigravity conversation per chat and sends only the new part of each turn while the earlier prompt is unchanged, so most of it is read from cache. A changed system prompt (for example a new memory), an edited message, a long pause or a long conversation starts a fresh one automatically.'));
            restoreRow.hidden = settings.gemini.appendMode !== true;
            appendControls.append(restoreRow, makeHelp('Saves the conversation after each reply (a private copy in the plugin\'s .runtime folder), so a reroll, a swipe or going back to an earlier swipe continues from the matching point instead of resending everything.'));
            config.append(appendControls);

            const [sessionLabel, sessionSelect] = makeSelectRow('Native chat sessions', 'stSubsGeminiSessionMode', GEMINI_SESSION_MODES, settings.gemini.sessionMode, (v) => {
                settings.gemini.sessionMode = oneOf(GEMINI_SESSION_MODES, v, 'stateless');
                invalidateBudgetPreview();
                updateSessionControls();
                saveSettingsDebounced();
                void refreshGeminiSession();
            }, { stateless: 'Off (fresh conversation per request) — default', adaptive: 'Adaptive (resume compatible turns; rebuild when context changes)', persistent: 'Persistent (reject incompatible context until reset)', shared: 'Shared (experimental: chat and opted-in extension tasks)' });
            config.append(sessionLabel, sessionSelect);
            guidance.append(makeHelp(
                'Adaptive reuses this chat’s native Antigravity conversation when the previous context still matches; edits, swipes, ' +
                'changed prompts or trimmed history can require a fresh conversation. Persistent stops on an incompatible change, ' +
                'so reset the session when you want to rebuild it. Cache reuse is controlled by Antigravity and is not guaranteed.',
            ));
            guidance.append(makeHelp(
                'Each saved character or group chat has its own session. Continue, impersonation and quiet/background generations ' +
                'stay stateless unless the caller explicitly supplies session settings. Shared mode lets auxiliary Connection Manager ' +
                'profiles join the current chat using the opt-in preset snippet below.',
            ));
            const ttlLabel = el('label', 'st-subs-label', 'Idle session retention (minutes)');
            ttlLabel.htmlFor = 'stSubsGeminiSessionTtl';
            const ttlInput = document.createElement('input');
            ttlInput.id = 'stSubsGeminiSessionTtl';
            ttlInput.className = 'text_pole';
            ttlInput.type = 'number';
            ttlInput.min = '1';
            ttlInput.max = '10080';
            ttlInput.step = '1';
            ttlInput.value = String(settings.gemini.sessionMode === 'shared' ? settings.gemini.sharedTtlMinutes : settings.gemini.sessionTtlMinutes);
            ttlInput.addEventListener('change', () => {
                const value = ttlInput.valueAsNumber;
                const valid = Number.isInteger(value) && value >= 1 && value <= 10080;
                ttlInput.classList.toggle('st-subs-invalid', !valid);
                ttlInput.setAttribute('aria-invalid', valid ? 'false' : 'true');
                if (!valid) return;
                settings.gemini[settings.gemini.sessionMode === 'shared' ? 'sharedTtlMinutes' : 'sessionTtlMinutes'] = value;
                saveSettingsDebounced();
            });
            limits.append(ttlLabel, ttlInput, makeHelp('1–10,080 minutes. Shared defaults to 30; Adaptive/Persistent retain their separate setting (default 360). Each completed call refreshes the idle timeout. This is the plugin’s mapping lifetime, not Antigravity’s cache lifetime, and does not delete CLI history.'));

            const sharedControls = el('div', 'st-subs-shared-controls');
            guidance.append(makeHelp(
                'Shared sends the complete current request into a retained native conversation, even when assembled prompts change. ' +
                'Requests in that chat/epoch run one at a time, including pooled lanes. Earlier prompts and auxiliary replies remain in native history; ' +
                'current snapshots cannot erase them. Explicit edits, deletions, swipes and regeneration start a fresh conversation. ' +
                'A request must fit the CLI input limit (about 180,000 UTF-8 bytes); larger snapshots are rejected before generation. ' +
                'Shared can reuse native cached history while resending the current prompt, so cache savings vary.',
            ));
            sharedControls.append(makeCheckboxRow('Pool Shared sessions by resolved model/runtime', 'stSubsGeminiSharedPool', settings.gemini.sharedPool === true, (v) => {
                settings.gemini.sharedPool = v;
                updateSessionControls();
                invalidateBudgetPreview();
                saveSettingsDebounced();
                void refreshGeminiSession();
            }));
            guidance.append(makeHelp('Opt-in: keep one independent Snapshot session per compatible runtime within this saved chat. Compatible chat and auxiliary tasks share a lane. Other models, efforts and runtime settings get separate lanes. The existing single-conversation Shared mode remains available. Switching strategies does not migrate old sessions; reset the chat to start fresh.'));
            const exactNarrativeControl = makeCheckboxRow('Verified narrative append (experimental)', 'stSubsGeminiExactNarrative', settings.gemini.exactNarrative === true, (v) => {
                settings.gemini.exactNarrative = v;
                if (v) settings.gemini.partitionedSnapshot = false;
                updateSessionControls();
                invalidateBudgetPreview();
                saveSettingsDebounced();
                void refreshGeminiSession();
            });
            const exactGroup = el('div', 'st-subs-control-group');
            exactGroup.append(exactNarrativeControl, makeHelp('Requires Shared Pool. Main chat gets a separate exact-history lane. Only an unchanged complete prefix, verified previous reply and one new plain text user message can resume. Edited, hidden or moved prompts rebuild; auxiliary lanes remain Snapshot. The complete current prompt must still fit the existing 180 KB guard. This may reduce repeated bytes on compatible turns, but frequent dynamic state changes can reduce cache reuse.'));
            sharedControls.append(exactGroup);
            const partitionedSnapshotControl = makeCheckboxRow('Partitioned Snapshot narrative (experimental)', 'stSubsGeminiPartitionedSnapshot', settings.gemini.partitionedSnapshot === true, (v) => {
                settings.gemini.partitionedSnapshot = v;
                updateSessionControls();
                invalidateBudgetPreview();
                saveSettingsDebounced();
                void refreshGeminiSession();
            });
            const partitionGroup = el('div', 'st-subs-control-group');
            partitionGroup.append(partitionedSnapshotControl, makeHelp('Subscription-only Shared Pool, mutually exclusive with Verified Append. Moves the original leading system block into an immutable private session agent. Later instructions, all history and the current message stay in the stdin snapshot. Any leading change rebuilds the narrative agent. Existing stdin and combined guards still apply. Custom-agent placement changes the provider representation; live narrative equivalence is not guaranteed. The MemoryBooks pressure handoff applies only to ordinary snapshots.'));
            sharedControls.append(partitionGroup);
            const maxTurnsLabel = el('label', 'st-subs-label', 'Shared calls before rebuilding');
            maxTurnsLabel.htmlFor = 'stSubsGeminiSharedMaxTurns';
            const maxTurnsInput = document.createElement('input');
            maxTurnsInput.id = 'stSubsGeminiSharedMaxTurns';
            maxTurnsInput.className = 'text_pole';
            maxTurnsInput.type = 'number';
            maxTurnsInput.min = '2';
            maxTurnsInput.max = '200';
            maxTurnsInput.step = '1';
            maxTurnsInput.value = String(settings.gemini.sharedMaxTurns);
            maxTurnsInput.addEventListener('change', () => {
                const value = maxTurnsInput.valueAsNumber;
                const valid = Number.isInteger(value) && value >= 2 && value <= 200;
                maxTurnsInput.classList.toggle('st-subs-invalid', !valid);
                maxTurnsInput.setAttribute('aria-invalid', valid ? 'false' : 'true');
                if (!valid) return;
                settings.gemini.sharedMaxTurns = value;
                saveSettingsDebounced();
            });
            const sharedLimits = el('div', 'st-subs-control-group');
            sharedLimits.append(maxTurnsLabel, maxTurnsInput, makeHelp('2–200 completed calls per session (per lane with pooling); default 32, counting compatible chat and extension requests together. The session also rebuilds before estimated submitted content exceeds 720,000 bytes. This bounds accumulated history; it is not a measurement of native context or cache size.'));
            limits.append(sharedLimits);
            profile.append(makeHelp(
                'Use the same Subscriptions endpoint. With pooling enabled, different Gemini models and runtime settings get independent sessions; otherwise use the same model and effort. The compatibility bridge also supports a preset saved under another API source. In the auxiliary profile’s saved Chat Completion ' +
                'preset, add this to Custom API → Include Body, save the preset, and select it in that profile. ' +
                'The extension must include the preset when making requests (the Connection Manager default). ' +
                'Keep the main chat’s preset unchanged. The macro reads the current saved chat and reset epoch on each call; ' +
                'switching chats or resetting requires no recopy. Requests made without a preset do not join automatically. ' +
                'Finish or cancel background jobs before switching chats; the macro uses the chat active when its request is assembled.',
            ));
            const profileBody = document.createElement('textarea');
            profileBody.className = 'text_pole';
            profileBody.rows = 3;
            profileBody.readOnly = true;
            profileBody.value = GEMINI_SHARED_PROFILE_BODY;
            profileBody.setAttribute('aria-label', 'Shared auxiliary profile Include Body snippet');
            const copyProfile = makeButton('st-subs-session-button', 'Copy profile snippet', 'Copy the Shared session Include Body snippet');
            copyProfile.addEventListener('click', async () => {
                try {
                    if (typeof globalThis.navigator?.clipboard?.writeText !== 'function') throw new Error('Clipboard unavailable');
                    await globalThis.navigator.clipboard.writeText(GEMINI_SHARED_PROFILE_BODY);
                    toast?.success?.('Copied. Add this to the auxiliary profile’s saved preset Include Body.', 'Subscriptions');
                } catch {
                    profileBody.focus();
                    profileBody.select();
                    toast?.info?.('The snippet is selected. Copy it and paste into the auxiliary profile’s saved preset Include Body.', 'Subscriptions');
                }
            });
            profile.append(profileBody, copyProfile);
            if (!disposeSharedProfileBridge) profile.append(makeHelp('The Shared profile compatibility bridge is unavailable on this SillyTavern version. Check the auxiliary request actually includes expanded session settings; main chat Shared mode is still available.'));
            if (!disposeSharedMacro && !disposeSharedProfileBridge) profile.append(makeHelp('The Shared profile macro could not be registered. Update SillyTavern before using the auxiliary snippet.'));
            config.append(sharedControls, limits, profile, monitoring, guidance);
            function updateSessionControls() {
                const shared = settings.gemini.sessionMode === 'shared';
                sharedControls.hidden = !shared;
                sharedLimits.hidden = !shared;
                profile.hidden = !shared;
                limits.hidden = settings.gemini.sessionMode === 'stateless' || settings.gemini.backend === 'api';
                canonicalControls.hidden = settings.gemini.backend !== 'api';
                appendControls.hidden = settings.gemini.backend === 'api';
                accountPanel.hidden = settings.gemini.backend !== 'subscription';
                exactGroup.hidden = !settings.gemini.sharedPool
                    || (settings.gemini.backend === 'subscription' && settings.gemini.partitionedSnapshot === true);
                partitionGroup.hidden = !settings.gemini.sharedPool || settings.gemini.exactNarrative === true
                    || settings.gemini.backend !== 'subscription';
                const g = settings.gemini;
                const strategy = g.backend === 'api' ? 'API' : shared && g.sharedPool
                    ? (g.backend === 'subscription' && g.partitionedSnapshot ? 'Partitioned pool' : g.exactNarrative ? 'Verified append pool' : 'Shared pool')
                    : g.sessionMode;
                configTitle.textContent = 'Gemini configuration · ' + BACKEND_SHORT[g.backend] + ' / ' + strategy;
                ttlInput.value = String(shared ? settings.gemini.sharedTtlMinutes : settings.gemini.sessionTtlMinutes);
                ttlLabel.textContent = shared ? 'Shared idle session retention (minutes)' : 'Idle session retention (minutes)';
                ttlInput.classList.remove('st-subs-invalid');
                ttlInput.setAttribute('aria-invalid', 'false');
            }
            updateSessionControls();
            monitoring.append(makeCheckboxRow('Enable session diagnostics (metadata only)', 'stSubsGeminiDiagnostics', settings.gemini.diagnostics, (v) => {
                settings.gemini.diagnostics = v;
                saveSettingsDebounced();
            }));

            monitoring.append(makeCheckboxRow('Preview Shared narrative context budget', 'stSubsGeminiContextMonitor', settings.gemini.contextMonitor, (v) => {
                settings.gemini.contextMonitor=v;
                invalidateBudgetPreview(v?'Awaiting the next supported narrative request.':'Context preview is off.');
                saveSettingsDebounced();
            }));
            monitoring.append(makeHelp('Opt-in, zero model calls. Before a normal Shared narrative request, measure its assembled browser messages on this SillyTavern server using the same folding rules as the backend. Adds one same-origin POST (up to a two-second timeout); no standalone fallback, saved prompt, or generation changes. The final backend request may differ. Warnings do not block generation.'));
            monitoring.append(makeCheckboxRow('Check MemoryBooks consolidation under context pressure', 'stSubsGeminiMemoryPressure', settings.gemini.memoryPressure, (v) => {
                settings.gemini.memoryPressure=v;
                invalidateBudgetPreview('Awaiting the next supported narrative request.');
                saveSettingsDebounced();
            }));
            monitoring.append(makeHelp('Requires the context preview. At 80% or above (or blocked), inspect the automatic single-character chat-bound Memory Book via the same-origin read-only world-info endpoint. No extra model call, prompt mutation, automatic consolidation, or memory write. Group, manual and narrator-cast books are not inferred.'));
            const budgetBox=el('div','st-subs-session-box',settings.gemini.contextMonitor?'Awaiting the next supported narrative request.':'Context preview is off.');
            budgetBox.id='st_subs_gemini_context_budget';
            budgetBox.setAttribute('aria-live','polite');
            gemini.append(el('h4','st-subs-dashboard-heading','Narrative input budget'),budgetBox);
            const budgetHelp = disclosure('About the input budget');
            budgetHelp.append(makeHelp('Last measured preview, not a live counter while editing. Changes compare consecutive previews for the same chat, epoch, and model in this tab. Cached tokens and submitted session bytes appear separately below. Neither is the 180 KB single-message budget.'));

            gemini.append(budgetHelp);

            const sessionHeader = el('div', 'st-subs-session-controls');
            sessionHeader.append(el('h4', 'st-subs-dashboard-heading', 'Current chat sessions'));
            const sessionRefresh = makeButton('st-subs-session-button', 'Refresh', 'Refresh the current Gemini session');
            sessionRefresh.addEventListener('click', () => { void refreshGeminiSession(); });
            const sessionReset = makeButton('st-subs-session-button', 'Reset session', 'Reset all native session lanes for the current chat');
            sessionReset.id = 'st_subs_gemini_session_reset';
            sessionReset.setAttribute('aria-disabled', 'false');
            sessionReset.addEventListener('click', () => { void resetGeminiSession(); });
            sessionHeader.append(sessionRefresh, sessionReset);
            const sessionBox = el('div', 'st-subs-session-box', 'Refresh to inspect this chat’s native conversation, usage counters and last routing decision.');
            sessionBox.id = 'st_subs_gemini_session';
            sessionBox.setAttribute('aria-live', 'polite');
            const sessionHelp = disclosure('About session telemetry');
            sessionHelp.append(makeHelp('Only session metadata is shown here. Missing usage is marked Unavailable; zero cache reads means a reported zero. CLI totals and last-request usage can use different accounting scopes. Use the native conversation ID to find its history in Antigravity or agy-lens.'));
            gemini.append(sessionHeader, sessionBox, sessionHelp, config);
            gemini.previousElementSibling?.addEventListener('click', () => { if (!sessionInspected) void refreshGeminiSession(); void refreshGeminiAccount(); });
        }

        // ── Status & quota ──
        const statusHeader = el('div', 'st-subs-status-header');
        statusHeader.append(el('b', null, 'Status & quota'));
        const statusRefresh = makeButton('st-subs-status-refresh', undefined, 'Refresh status');
        statusRefresh.id = 'st_subs_status_refresh';
        statusRefresh.title = 'Refresh status and quota for the selected subscription providers';
        statusRefresh.setAttribute('aria-disabled', 'false');
        statusRefresh.append(el('i', 'fa-solid fa-rotate'));
        statusRefresh.addEventListener('click', () => {
            if (statusBusy) return;
            const current = getSettings();
            refreshStatus({ deep: shouldDeepProbe(current, lastStatus), refreshGeminiQuota: true });
        });
        statusHeader.append(statusRefresh);
        const statusBox = el('div', 'st-subs-status-box', 'Press refresh to check the three subscriptions.');
        statusBox.id = 'st_subs_status';
        statusBox.setAttribute('aria-live', 'polite');
        content.append(statusHeader, statusBox);

        content.append(el('small', 'st-subs-hint',
            'Leave SillyTavern\'s native "Reasoning Effort" dropdown on Auto — the per-provider effort above replaces it. ' +
            'Temperature/Top-P only apply on Gemini\'s API backend (the CLIs expose no sampling controls).'));

        return drawer;
    }

    const before = JSON.stringify(extensionSettings[MODULE] ?? null);
    const settings = getSettings();
    if (!settings.gemini.clientId) settings.gemini.clientId = createGeminiSessionNonce(ctx) ?? '';
    if (JSON.stringify(settings) !== before) saveSettingsDebounced();

    try { disposeSharedMacro = registerGeminiSharedMacro(ctx, getSettings, currentGeminiContext); }
    catch (err) { console.error(`${TAG} Shared profile macro could not be registered`, err); }
    try { disposeSharedProfileBridge = installGeminiSharedProfileBridge(ctx.ChatCompletionService, getSettings, currentGeminiContext); }
    catch { console.warn(TAG + ' Shared profile bridge could not be installed'); }

    const drawer = addExtensionSettings(settings);
    eventSource.on(eventTypes.CHAT_COMPLETION_SETTINGS_READY, onSettingsReady);
    if (eventTypes.CHAT_CHANGED) eventSource.on(eventTypes.CHAT_CHANGED, onChatChanged);
    if (eventTypes.GENERATION_ENDED) eventSource.on(eventTypes.GENERATION_ENDED, onGenerationEnded);
    const sharedHistoryHandlers = [
        [eventTypes.MESSAGE_EDITED, 'message edited'],
        [eventTypes.MESSAGE_DELETED, 'message deleted'],
        [eventTypes.MESSAGE_SWIPED, 'swipe changed'],
    ].filter(([type]) => type).map(([type, reason]) => [type, () => onSharedHistoryChanged(reason)]);
    for (const [type, handler] of sharedHistoryHandlers) eventSource.on(type, handler);

    self.dispose = () => {
        disposed = true;
        ++budgetGen;
        lastBudgetPreview=null;
        try { eventSource.removeListener?.(eventTypes.CHAT_COMPLETION_SETTINGS_READY, onSettingsReady); } catch { /* ignore */ }
        try { if (eventTypes.CHAT_CHANGED) eventSource.removeListener?.(eventTypes.CHAT_CHANGED, onChatChanged); } catch { /* ignore */ }
        try { if (eventTypes.GENERATION_ENDED) eventSource.removeListener?.(eventTypes.GENERATION_ENDED, onGenerationEnded); } catch { /* ignore */ }
        for (const [type, handler] of sharedHistoryHandlers) {
            try { eventSource.removeListener?.(type, handler); } catch { /* ignore */ }
        }
        try { disposeSharedProfileBridge?.(); } catch { /* ignore */ }
        try { disposeSharedMacro?.(); } catch { /* ignore */ }
        drawer.remove();
    };
    console.log(`${TAG} UI extension v${UI_VERSION} loaded from ${here}`);
}

if (typeof window !== 'undefined' && typeof globalThis.SillyTavern?.getContext === 'function') {
    try {
        boot();
    } catch (err) {
        console.error(`${TAG} UI extension failed to start`, err);
    }
}
