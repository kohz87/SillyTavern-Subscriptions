import test from 'node:test';
import assert from 'node:assert/strict';
import { fc, check } from './property-helpers.js';
import {
    defaultSettings, loadSettings, normalizeSettings, parseEndpointBase, endpointFor,
    buildSubscriptionsBlock, mergeIncludeBody, buildGeminiSessionOptions,
    geminiChatIdentity, geminiSessionScope, GEMINI_SESSION_EPOCH_KEY,
    injectRequestSettings, compareVersions, pluginFetch, geminiSessionRows,
} from '../index.js';
import { extractRequestSettings } from '../lib/settings.js';

const clone = (value) => structuredClone(value);
const providers = ['claude', 'codex', 'gemini'];
// Exercise values as they cross the JSON wire, where -0 and 0 are identical.
const json = fc.jsonValue().map((value) => JSON.parse(JSON.stringify(value)));
const unusualJson = fc.oneof(json, fc.constant({ toString: null, valueOf: null }), fc.constant(['api']), fc.constant(['auto']));
const option = (...values) => fc.oneof(unusualJson, fc.constantFrom(...values));
const jsonYaml = { parse: JSON.parse, stringify: JSON.stringify };
const safeName = fc.array(fc.constantFrom(...'abcXYZ0123456789 :_-'), { minLength: 1, maxLength: 60 })
    .map((letters) => `id:${letters.join('')}`);
const settingsArb = fc.record({
    enabled: option(true, false), showReasoning: option(true, false), scope: option('all', ...providers),
    endpointBase: fc.oneof(unusualJson, fc.constant('https://box.example/v1/v1')),
    settingsVersion: unusualJson, notices: unusualJson,
    claude: fc.oneof(unusualJson, fc.record({
        backend: option('subscription', 'api', 'auto'), effort: option('auto', 'low', 'medium', 'high', 'xhigh', 'max'),
        thinking: option('adaptive', 'on', 'off'), identityMode: option(true, false), useResume: option(true, false), fastMode: option(true, false),
    })),
    codex: fc.oneof(unusualJson, fc.record({
        backend: option('subscription', 'api', 'auto'), effort: option('auto', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'),
        serviceTier: option('standard', 'priority', 'ultrafast'), reasoningSummary: option('auto', 'concise', 'detailed', 'none'),
        verbosity: option('default', 'low', 'medium', 'high'),
    })),
    gemini: fc.oneof(unusualJson, fc.record({ backend: option('subscription', 'api', 'auto'), effort: option('auto', 'low', 'medium', 'high') })),
});
const context = (chatId, avatar, clientId = '12345678-1234-4234-8234-123456789abc') => ({
    settings: { ...clone(defaultSettings), gemini: { ...defaultSettings.gemini, clientId, sessionMode: 'adaptive' } },
    chat: { chatId, characterId: 0, characters: [{ avatar }], chatMetadata: {} },
});

test('property UI-01: imported JSON settings normalize idempotently without changing routing on reload', () => {
    check(fc.property(settingsArb, (input) => {
        const settings = normalizeSettings(clone(input));
        const once = clone(settings);
        assert.deepEqual(normalizeSettings(settings), once);
        const root = { subscriptions: settings };
        const loaded = clone(loadSettings(root));
        assert.deepEqual(loadSettings(root), loaded);
        for (const provider of providers) assert.ok(['subscription', 'auto', 'api'].includes(loaded[provider].backend));
    }));
    // Previously: /v1/v1 -> /v1 -> empty path on successive loadSettings calls.
    const base = parseEndpointBase('https://box.example/v1/v1');
    const root = { subscriptions: { endpointBase: base, settingsVersion: 4 } };
    assert.equal(endpointFor(loadSettings(root)), 'https://box.example/v1/v1');
    assert.equal(endpointFor(loadSettings(root)), 'https://box.example/v1/v1');
});

test('property UI-02: normalization and request serialization agree on every provider field', () => {
    check(fc.property(settingsArb, fc.boolean(), (input, includeReasoning) => {
        const original = clone(input);
        const raw = buildSubscriptionsBlock(input, { include_reasoning: includeReasoning });
        const normalized = normalizeSettings(clone(input));
        assert.deepEqual(raw, buildSubscriptionsBlock(normalized, { include_reasoning: includeReasoning }));
        assert.deepEqual(clone(input), original, 'request injection must not rewrite saved settings');
        const server = extractRequestSettings({ subscriptions: raw });
        for (const provider of providers) {
            assert.equal(server[provider].backend, normalized[provider].backend);
            assert.equal(server[provider].effort, normalized[provider].effort === 'auto' ? undefined : normalized[provider].effort);
        }
        for (const key of ['thinking', 'identityMode', 'fastMode', 'useResume']) assert.equal(server.claude[key], normalized.claude[key]);
        for (const key of ['serviceTier', 'reasoningSummary']) assert.equal(server.codex[key], normalized.codex[key]);
        assert.equal(server.codex.verbosity, normalized.codex.verbosity === 'default' ? undefined : normalized.codex.verbosity);
        assert.equal(server.showReasoning, normalized.showReasoning && includeReasoning);
    }));
});

test('property UI-03: arbitrary non-string backend/provider values cannot opt into billing or crash', () => {
    check(fc.property(unusualJson, (value) => {
        if (typeof value === 'string') return;
        const body = { subscriptions: { provider: value } };
        for (const provider of providers) body.subscriptions[provider] = { backend: value };
        const result = extractRequestSettings(body);
        assert.equal(result.provider, undefined);
        for (const provider of providers) assert.equal(result[provider].backend, 'subscription');
    }));
});

test('property UI-04: positive token budgets never turn into zero after integer normalization', () => {
    check(fc.property(fc.double({ noNaN: true, noDefaultInfinity: true }), fc.integer({ min: 1, max: 1000000 }), (value, fallback) => {
        const result = extractRequestSettings({ max_tokens: value, max_completion_tokens: fallback,
            subscriptions: { claude: { thinking_budget: value } } });
        assert.ok(Number.isInteger(result.maxTokens) && result.maxTokens >= 1);
        assert.equal(result.maxTokens, value >= 1 ? Math.floor(value) : fallback);
        assert.ok(result.claude.thinkingBudget === undefined || result.claude.thinkingBudget >= 1);
    }));
    assert.equal(extractRequestSettings({ max_tokens: 0.5, max_completion_tokens: 17 }).maxTokens, 17);
    assert.equal(extractRequestSettings({ subscriptions: { claude: { thinking_budget: 0.5 } } }).claude.thinkingBudget, undefined);
});

test('property UI-05: structural Include Body merge preserves all unrelated object/list values', () => {
    check(fc.property(fc.dictionary(safeName, json, { maxKeys: 10 }), fc.boolean(), settingsArb, (fields, list, settings) => {
        const block = buildSubscriptionsBlock(settings);
        const source = list ? [{ ...fields, subscriptions: { old: true } }, { gemini_subscription: { old: true } }] : { ...fields, subscriptions: { old: true } };
        const merged = JSON.parse(mergeIncludeBody(JSON.stringify(source), block, jsonYaml));
        const body = Array.isArray(merged) ? Object.assign({}, ...merged) : merged;
        assert.deepEqual(body, { ...fields, subscriptions: block });
        const again = JSON.parse(mergeIncludeBody(JSON.stringify(merged), block, jsonYaml));
        assert.deepEqual(Array.isArray(again) ? Object.assign({}, ...again) : again, body);
    }));
});

test('property UI-06: chat/group/reset identities remain separate and input metadata remains unchanged', () => {
    check(fc.property(safeName, safeName, safeName, (chatId, avatar, suffix) => {
        const { settings, chat } = context(chatId, avatar);
        const before = clone(chat);
        const identity = geminiChatIdentity(chat, settings.gemini.clientId);
        assert.notEqual(identity, geminiChatIdentity({ ...chat, chatId: chatId + suffix }, settings.gemini.clientId));
        assert.notEqual(identity, geminiChatIdentity({ ...chat, groupId: avatar }, settings.gemini.clientId));
        const old = geminiSessionScope(settings, chat);
        const reset = geminiSessionScope(settings, { ...chat, chatMetadata: { [GEMINI_SESSION_EPOCH_KEY]: suffix } });
        assert.equal(reset.session_id, old.session_id);
        assert.notEqual(reset.session_epoch, old.session_epoch);
        assert.deepEqual(chat, before);
    }));
});

test('property UI-07: unrelated connections and non-narrative request types cannot inherit narrative sessions', () => {
    check(fc.property(safeName, fc.string(), fc.constantFrom('quiet', 'continue', 'impersonate', '', 'unknown'), (id, text, type) => {
        const { settings, chat } = context(id, 'character.png');
        assert.equal(buildGeminiSessionOptions(settings, { type }, chat).session_mode, 'stateless');
        const data = { chat_completion_source: 'custom', custom_url: 'https://other.example/v1', custom_include_body: text, type: 'normal' };
        const before = clone(data);
        assert.equal(injectRequestSettings(data, settings, chat, jsonYaml), false);
        assert.deepEqual(data, before);
        const auxiliary = buildGeminiSessionOptions(settings, { type }, chat, {
            session_mode: 'adaptive', session_id: id, workload: 'npc-state', session_epoch: '0',
        });
        assert.equal(auxiliary.session_id, id);
        assert.equal(auxiliary.workload, 'npc-state');
    }));
});

test('property UI-08: dotted numeric version ordering is antisymmetric and ignores trailing zeroes', () => {
    const version = fc.array(fc.integer({ min: 0, max: 10000 }), { minLength: 1, maxLength: 6 });
    check(fc.property(version, version, (a, b) => {
        assert.equal(compareVersions(a.join('.'), b.join('.')) + compareVersions(b.join('.'), a.join('.')), 0);
        assert.equal(compareVersions(a.join('.'), [...a, 0, 0].join('.')), 0);
    }));
});

test('property UI-09: fallback is bounded, never bypasses auth denial, and never forwards same-origin credentials', async () => {
    await check(fc.asyncProperty(fc.constantFrom(200, 401, 403, 404, 500), fc.boolean(), safeName, async (status, post, token) => {
        const calls = [];
        const fetchImpl = async (url, request) => {
            calls.push({ url, request });
            const code = calls.length === 1 ? status : 200;
            return { ok: code === 200, status: code, json: async () => ({ ok: true }) };
        };
        const call = pluginFetch('/gemini/session', '/gemini/session', defaultSettings, 10, {
            ...(post ? { body: { session_id: 'test', workload: 'narrative' } } : {}),
            sameOriginHeaders: { 'X-CSRF-Token': token, Authorization: `Bearer ${token}` }, fetchImpl,
        });
        if ([401, 403].includes(status)) await assert.rejects(call, new RegExp(`HTTP ${status}`));
        else assert.deepEqual(await call, { ok: true });
        assert.equal(calls.length, status === 200 || [401, 403].includes(status) ? 1 : 2);
        assert.equal(calls[0].request.headers['X-CSRF-Token'], token);
        if (calls.length === 2) {
            assert.equal(calls[1].request.headers.Authorization, undefined);
            assert.equal(calls[1].request.headers['X-CSRF-Token'], undefined);
            assert.notEqual(calls[0].request.signal, calls[1].request.signal);
        }
    }), { numRuns: 100 });
});

test('property UI-10: malformed diagnostic metadata never coerces objects into dates', () => {
    check(fc.property(unusualJson, (value) => {
        const rows = geminiSessionRows({ createdAt: value, updatedAt: value, expiresAt: value });
        assert.ok(rows.every(([label, text]) => typeof label === 'string' && typeof text === 'string'));
    }));
});

test('property UI-11: unified settings override legacy fields without discarding unrelated legacy options', () => {
    const fields = fc.dictionary(fc.constantFrom('backend', 'effort', 'thinking', 'thinking_budget', 'identity_mode',
        'use_resume', 'fast_mode', 'service_tier', 'reasoning_summary', 'verbosity', 'session_id', 'workload'), unusualJson);
    check(fc.property(fc.constantFrom(...providers), fields, fields, (provider, legacy, current) => {
        const split = extractRequestSettings({ [`${provider}_subscription`]: legacy, subscriptions: { [provider]: current } });
        const merged = extractRequestSettings({ subscriptions: { [provider]: { ...legacy, ...current } } });
        assert.deepEqual(split, merged);
    }));
});
