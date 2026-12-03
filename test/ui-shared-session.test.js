import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fc, check } from './property-helpers.js';
import {
    loadSettings, normalizeSettings, geminiChatIdentity, geminiSessionScope,
    buildGeminiSessionOptions, buildGeminiSharedMacro, registerGeminiSharedMacro,
    rotateGeminiSharedEpoch, geminiSessionRows, injectRequestSettings, endpointFor,
    GEMINI_SESSION_EPOCH_KEY, GEMINI_SHARED_MACRO, GEMINI_SHARED_PROFILE_BODY,
} from '../index.js';

const CLIENT = '12345678-1234-4567-8123-123456789abc';
const NEXT_EPOCH = '87654321-4321-4765-8321-cba987654321';
const sharedSettings = () => {
    const settings = loadSettings({});
    Object.assign(settings.gemini, { clientId: CLIENT, sessionMode: 'shared' });
    return settings;
};
const context = (overrides = {}) => ({
    chatId: 'Chat 1', characterId: 0, characters: [{ avatar: 'Alice.png' }],
    chatMetadata: {}, saveMetadata() {}, ...overrides,
});
const jsonYaml = { parse: JSON.parse, stringify: JSON.stringify };
const macroConfig = (settings, current) => JSON.parse(buildGeminiSharedMacro(settings, current));

test('Shared defaults preserve existing exact-mode retention and remain an explicit opt-in', () => {
    const original = { settingsVersion: 4, gemini: { sessionMode: 'adaptive', sessionTtlMinutes: 75, clientId: CLIENT } };
    const settings = loadSettings({ subscriptions: original });
    assert.equal(settings.gemini.sessionMode, 'adaptive');
    assert.equal(settings.gemini.sessionTtlMinutes, 75);
    assert.equal(settings.gemini.sharedTtlMinutes, 30);
    assert.equal(settings.gemini.sharedMaxTurns, 32);
    assert.equal(buildGeminiSessionOptions(settings, { type: 'normal' }, context()).session_ttl_minutes, 75);
    settings.gemini.sessionMode = 'shared';
    assert.equal(buildGeminiSessionOptions(settings, { type: 'normal' }, context()).session_ttl_minutes, 30);
    settings.gemini.sharedTtlMinutes = 11;
    settings.gemini.sessionMode = 'adaptive';
    assert.equal(buildGeminiSessionOptions(settings, { type: 'normal' }, context()).session_ttl_minutes, 75);
    assert.equal(loadSettings({}).gemini.sessionMode, 'stateless');
});

test('property Shared UI: session limits normalize idempotently with separate defaults', () => {
    check(fc.property(fc.jsonValue(), fc.jsonValue(), fc.jsonValue(), (strictTtl, sharedTtl, maxTurns) => {
        const settings = normalizeSettings({ gemini: {
            sessionMode: 'shared', sessionTtlMinutes: strictTtl,
            sharedTtlMinutes: sharedTtl, sharedMaxTurns: maxTurns,
        } });
        const expectedTtl = (value, fallback) => Number.isInteger(value) && value >= 1 && value <= 10080 ? value : fallback;
        assert.equal(settings.gemini.sessionTtlMinutes, expectedTtl(strictTtl, 360));
        assert.equal(settings.gemini.sharedTtlMinutes, expectedTtl(sharedTtl, 30));
        assert.equal(settings.gemini.sharedMaxTurns,
            Number.isInteger(maxTurns) && maxTurns >= 2 && maxTurns <= 200 ? maxTurns : 32);
        assert.deepEqual(normalizeSettings(structuredClone(settings)), settings);
    }));
});

test('Shared scope is explicit while exact-mode scope shape remains unchanged', () => {
    const settings = sharedSettings();
    const current = context();
    const scope = geminiSessionScope(settings, current);
    assert.deepEqual(scope, {
        session_id: geminiChatIdentity(current, CLIENT), workload: 'narrative', session_epoch: '0', session_mode: 'shared',
    });
    for (const mode of ['adaptive', 'persistent', 'stateless']) {
        settings.gemini.sessionMode = mode;
        const exact = geminiSessionScope(settings, current);
        assert.equal(exact.session_id, scope.session_id);
        assert.equal(Object.hasOwn(exact, 'session_mode'), false);
    }
});

test('Shared main requests reset on swipe/regenerate and never implicitly tag quiet or multiple outputs', () => {
    const settings = sharedSettings();
    for (const type of ['normal', 'swipe', 'regenerate']) {
        const config = buildGeminiSessionOptions(settings, { type }, context());
        assert.equal(config.session_mode, 'shared');
        assert.equal(config.workload, 'narrative');
        assert.equal(config.session_max_turns, 32);
        assert.equal(config.session_reset, type === 'normal' ? undefined : true);
    }
    for (const data of [{ type: 'quiet' }, { type: 'continue' }, { type: 'impersonate' }, {}, { type: 'normal', n: 2 }]) {
        const config = buildGeminiSessionOptions(settings, data, context());
        assert.equal(config.session_mode, 'stateless');
        assert.equal(config.session_id, undefined);
    }
    for (const mode of ['adaptive', 'persistent']) {
        settings.gemini.sessionMode = mode;
        assert.equal(buildGeminiSessionOptions(settings, { type: 'swipe' }, context()).session_reset, undefined);
    }
});

test('the profile macro resolves current chat and epoch independently on every invocation', () => {
    let settings = sharedSettings();
    let current = context();
    const registrations = [];
    const removals = [];
    const dispose = registerGeminiSharedMacro({
        registerMacro(...args) { registrations.push(args); }, unregisterMacro(name) { removals.push(name); },
    }, () => settings, () => current);
    assert.equal(registrations.length, 1);
    const [name, callback, description] = registrations[0];
    assert.equal(name, GEMINI_SHARED_MACRO);
    assert.equal(typeof description, 'string');
    const first = JSON.parse(callback('ignored ST nonce'));
    assert.equal(first.session_id, geminiSessionScope(settings, current).session_id);
    assert.equal(first.workload, 'extension');
    assert.equal(first.backend, 'subscription');
    assert.equal(first.session_max_turns, 32);
    assert.equal(first.session_reset, undefined);
    current = context({ chatId: 'Chat 2' });
    const second = JSON.parse(callback());
    assert.notEqual(second.session_id, first.session_id);
    current.chatMetadata[GEMINI_SESSION_EPOCH_KEY] = NEXT_EPOCH;
    const reset = JSON.parse(callback());
    assert.equal(reset.session_id, second.session_id);
    assert.equal(reset.session_epoch, NEXT_EPOCH);
    settings = loadSettings({});
    assert.equal(JSON.parse(callback()).session_mode, 'stateless');
    dispose();
    dispose();
    assert.deepEqual(removals, [GEMINI_SHARED_MACRO]);
    assert.equal(JSON.parse(callback()).session_mode, 'stateless', 'a retained old callback must fail closed');
    assert.equal(registerGeminiSharedMacro({}, () => settings, () => current), null);
});

test('inactive or malformed shared profile scopes cannot inherit an old narrative session', () => {
    const settings = sharedSettings();
    const invalidCases = [
        [{ ...settings, enabled: false }, context()],
        [{ ...settings, gemini: { ...settings.gemini, backend: 'api' } }, context()],
        [{ ...settings, gemini: { ...settings.gemini, sessionMode: 'adaptive' } }, context()],
        [{ ...settings, gemini: { ...settings.gemini, sessionMode: 'persistent' } }, context()],
        [{ ...settings, gemini: { ...settings.gemini, clientId: 'not-a-secure-nonce' } }, context()],
        [settings, context({ chatId: undefined })],
        [settings, context({ chatId: 'bad\nidentity' })],
        [settings, context({ chatMetadata: { [GEMINI_SESSION_EPOCH_KEY]: 'bad\nepoch' } })],
        [settings, context({ chatMetadata: { [GEMINI_SESSION_EPOCH_KEY]: null } })],
        [settings, context({ characters: [] })],
        [settings, {}],
    ];
    for (const [candidate, current] of invalidCases) {
        const config = macroConfig(candidate, current);
        assert.equal(config.session_mode, 'stateless');
        assert.equal(config.session_id, undefined);
        assert.equal(config.session_epoch, undefined);
    }
});

const macroName = fc.array(fc.constantFrom('a', 'Z', ' ', ':', '字', '🧪', '"', '\\', '{', '}', '\u2028'), { minLength: 1, maxLength: 60 })
    .map((parts) => `chat:${parts.join('')}`);
test('property Shared UI: macro serialization preserves exact Unicode IDs through later macro passes', () => {
    check(fc.property(macroName, macroName, (chatId, avatar) => {
        const settings = sharedSettings();
        const current = context({ chatId, characters: [{ avatar }] });
        const encoded = buildGeminiSharedMacro(settings, current);
        assert.ok(!encoded.includes('{{'));
        assert.ok(!encoded.includes('}}'));
        const afterAnotherPass = encoded.replace(/\{\{[^}]*\}\}/gu, 'UNEXPECTED-MACRO-EXPANSION');
        const config = JSON.parse(afterAnotherPass);
        assert.equal(config.session_id, geminiChatIdentity(current, CLIENT));
        assert.equal(config.session_id, buildGeminiSessionOptions(settings, { type: 'normal' }, current).session_id);
    }), { examples: [['{{date}}', 'A"\\{{time}}🧪.png'], ['literal\\u007b', '{{unknown}}.png']] });
});

test('the copied saved-preset snippet parses into the intended namespaced settings', () => {
    const settings = sharedSettings();
    settings.gemini.effort = 'high';
    const encoded = buildGeminiSharedMacro(settings, context({ chatId: '{{date}}' }));
    const expanded = GEMINI_SHARED_PROFILE_BODY.replace(`{{${GEMINI_SHARED_MACRO}}}`, encoded);
    assert.equal(expanded.includes(`{{${GEMINI_SHARED_MACRO}}}`), false);
    const flat = JSON.parse(expanded.slice(expanded.indexOf('  gemini: ') + '  gemini: '.length));
    assert.equal(flat.effort, 'high');
    assert.equal(flat.session_mode, 'shared');
    if (process.env.ST_ROOT) {
        const yaml = createRequire(join(process.env.ST_ROOT, 'package.json'))('yaml');
        const body = yaml.parse(expanded);
        assert.equal(body.subscriptions.provider, 'gemini');
        assert.deepEqual(body.subscriptions.gemini, flat);
    }
});

test('ready-event injection preserves an explicitly expanded Shared auxiliary profile', () => {
    const settings = sharedSettings();
    const current = context();
    const manual = macroConfig(settings, current);
    const request = {
        type: 'quiet', chat_completion_source: 'custom', custom_url: endpointFor(settings),
        custom_include_body: JSON.stringify({ subscriptions: { provider: 'gemini', gemini: manual }, top_k: 20 }),
    };
    assert.equal(injectRequestSettings(request, settings, current, jsonYaml), true);
    const injected = JSON.parse(request.custom_include_body);
    assert.equal(injected.top_k, 20);
    assert.deepEqual(injected.subscriptions.gemini, manual);
    const strictManual = { session_mode: 'persistent', session_id: 'npc:separate', workload: 'npc-extraction', session_epoch: '0', session_ttl_minutes: 15, diagnostics: true };
    assert.deepEqual(buildGeminiSessionOptions(settings, { type: 'quiet' }, current, strictManual), strictManual);
    assert.equal(buildGeminiSessionOptions(settings, { type: 'quiet' }, current, {
        session_mode: 'shared', workload: 'extension',
    }).session_mode, 'stateless');
});

test('explicit history revisions rotate Shared scope before the next auxiliary request', () => {
    const settings = sharedSettings();
    const current = context();
    const old = macroConfig(settings, current);
    const changed = rotateGeminiSharedEpoch(settings, current, () => NEXT_EPOCH);
    assert.equal(changed.blocked, false);
    const next = macroConfig(settings, current);
    assert.equal(next.session_id, old.session_id);
    assert.notEqual(next.session_epoch, old.session_epoch);
    assert.equal(next.session_epoch, NEXT_EPOCH);
    assert.equal(buildGeminiSessionOptions(settings, { type: 'normal' }, current).session_epoch, NEXT_EPOCH);
    const original = structuredClone(current.chatMetadata);
    for (const override of [{ sessionMode: 'adaptive' }, { sessionMode: 'persistent' }, { backend: 'api' }]) {
        assert.equal(rotateGeminiSharedEpoch({ ...settings, gemini: { ...settings.gemini, ...override } }, current, () => CLIENT), null);
        assert.deepEqual(current.chatMetadata, original);
    }
    assert.equal(rotateGeminiSharedEpoch({ ...settings, enabled: false }, current, () => CLIENT), null);
});

test('history revision cannot silently retain the old session when reset prerequisites fail', () => {
    const settings = sharedSettings();
    for (const createNonce of [() => null, () => 'weak-id', () => { throw new Error('crypto unavailable'); }]) {
        const current = context({ chatMetadata: { [GEMINI_SESSION_EPOCH_KEY]: CLIENT } });
        const result = rotateGeminiSharedEpoch(settings, current, createNonce);
        assert.equal(result.blocked, true);
        assert.equal(geminiSessionScope(settings, current), null);
        assert.equal(macroConfig(settings, current).session_mode, 'stateless');
    }
    const noMetadata = context({ chatMetadata: undefined });
    assert.equal(rotateGeminiSharedEpoch(settings, noMetadata, () => NEXT_EPOCH).blocked, true);
    const noSaving = context({ saveMetadata: undefined });
    assert.equal(rotateGeminiSharedEpoch(settings, noSaving, () => NEXT_EPOCH).blocked, true);
    assert.equal(geminiSessionScope(settings, noSaving), null);
});

test('Shared metadata distinguishes snapshot policy and unknown versus reported uncached usage', () => {
    const rows = Object.fromEntries(geminiSessionRows({
        mode: 'shared', contextPolicy: 'request-snapshot', lastWorkload: 'extension',
        submittedBytes: 12000, maxTurns: 32, contextBudgetBytes: 720000,
        lastUsage: { prompt_tokens: 23521, completion_tokens: 120, prompt_tokens_details: { cached_tokens: 21138 } },
    }));
    assert.equal(rows['Session mode'], 'Shared (experimental)');
    assert.equal(rows['Context policy'], 'request-snapshot');
    assert.equal(rows['Last workload'], 'extension');
    assert.equal(rows['Submitted bytes (estimate)'], (12000).toLocaleString());
    assert.equal(rows['Last request uncached prompt tokens'], (2383).toLocaleString());
    const missing = Object.fromEntries(geminiSessionRows({ lastUsage: { prompt_tokens: 100, completion_tokens: 1 } }));
    assert.equal(missing['Last request uncached prompt tokens'], 'Unavailable');
    const zero = Object.fromEntries(geminiSessionRows({ lastUsage: { prompt_tokens: 100, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 100 } } }));
    assert.equal(zero['Last request uncached prompt tokens'], '0');
});
