import test from 'node:test';
import assert from 'node:assert/strict';
import { fc, check } from './property-helpers.js';
import { connect, loadSettings, endpointFor, providerReadiness, shouldDeepProbe, duplicateDecision } from '../index.js';

test('property: Connect preserves arbitrary saved credentials and reconnects once after updating the endpoint', () => {
    check(fc.property(fc.string(), fc.boolean(), fc.boolean(), fc.integer({ min: 1, max: 65535 }), (key, main, custom, port) => {
        const state = { '#main_api': main ? 'openai' : 'other', '#chat_completion_source': custom ? 'custom' : 'other', '#custom_api_url_text': 'https://old.invalid/v1', '#api_key_custom': key };
        const requests = []; const touched = [];
        const $ = (selector) => {
            touched.push(selector);
            const handle = {
                val(value) { if (value === undefined) return state[selector]; state[selector] = value; return handle; },
                trigger(event) {
                    if ((selector === '#chat_completion_source' && event === 'change') || (selector === '#api_button_openai' && event === 'click')) requests.push(state['#custom_api_url_text']);
                    return handle;
                },
            };
            return handle;
        };
        const settings = loadSettings({}); settings.endpointBase = `http://127.0.0.1:${port}`;
        connect(settings, $, { success() {}, error(message) { assert.fail(message); } });
        assert.equal(state['#api_key_custom'], key);
        assert.ok(!touched.some((selector) => selector.includes('api_key')));
        assert.deepEqual(requests, [endpointFor(settings)]);
        assert.equal(state['#main_api'], 'openai');
        assert.equal(state['#chat_completion_source'], 'custom');
    }));
});

test('property: provider readiness respects the selected billing backend and preserves unknown status', () => {
    check(fc.property(fc.constantFrom('claude', 'codex', 'gemini'), fc.constantFrom(true, false, null), fc.constantFrom(true, false, null), (provider, subscription, api) => {
        const status = { available: true, cli: { found: true }, backends: { subscription: { ready: subscription }, api: { ready: api } } };
        const sub = providerReadiness(provider, status, 'subscription');
        const key = providerReadiness(provider, status, 'api');
        assert.equal(sub.tone === 'ok', subscription === true);
        assert.equal(sub.tone === 'unknown', subscription === null);
        assert.equal(key.tone === 'ok', api === true);
        assert.equal(key.tone === 'unknown', api === null);
        if (provider === 'claude') assert.equal(providerReadiness(provider, status, 'auto').tone, sub.tone);
    }));
});

test('property: deep status never starts Codex outside its selected scope', () => {
    check(fc.property(fc.constantFrom('claude', 'gemini'), fc.boolean(), fc.boolean(), fc.boolean(), (scope, running, cli, loggedIn) => {
        const status = { providers: { codex: { appServer: { running }, cli: { found: cli }, login: { loggedIn } } } };
        assert.equal(shouldDeepProbe({ scope, codex: { backend: 'auto' } }, status), false);
        if (running) assert.equal(shouldDeepProbe({ scope: 'codex', codex: { backend: 'subscription' } }, status), true);
    }));
});

test('property: only a newer disposable panel takes over an existing instance', () => {
    const version = fc.tuple(fc.integer({ min: 0, max: 100 }), fc.integer({ min: 0, max: 100 }), fc.integer({ min: 0, max: 100 }));
    check(fc.property(version, version, fc.boolean(), (existing, current, disposable) => {
        const rank = (v) => v[0] * 101 * 101 + v[1] * 101 + v[2];
        const result = duplicateDecision({ version: existing.join('.'), ...(disposable ? { dispose() {} } : {}) }, current.join('.'));
        assert.equal(result.action, rank(current) > rank(existing) && disposable ? 'takeover' : 'dormant');
        assert.equal(result.warn, rank(current) !== rank(existing));
        assert.deepEqual(duplicateDecision(undefined, current.join('.')), { action: 'boot', warn: false });
    }));
});
