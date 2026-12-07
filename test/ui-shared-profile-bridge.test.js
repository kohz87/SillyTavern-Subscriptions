import test from 'node:test';
import assert from 'node:assert/strict';
import {
    loadSettings, buildGeminiSharedMacro, prepareGeminiSharedProfileRequest,
    installGeminiSharedProfileBridge, geminiSessionScope, rotateGeminiSharedEpoch,
    GEMINI_SHARED_PROFILE_BODY,
} from '../index.js';
import { extractRequestSettings } from '../lib/settings.js';

const marker = '{{subscriptions_gemini_shared}}';
const presetBody = GEMINI_SHARED_PROFILE_BODY + '\ncustom_field: keep-me';
const profile = {
    model: 'gemini-4-hydrogen-low', chat_completion_source: 'custom',
    custom_url: 'http://127.0.0.1:8901/gemini/v1/', messages: [{ role: 'user', content: 'fixture' }],
};
const options = { presetName: 'SS_v2_low' };
const fixture = () => {
    const settings = loadSettings({});
    Object.assign(settings.gemini, {
        clientId: '12345678-1234-4567-8123-123456789abc', sessionMode: 'shared', sharedPool: true,
    });
    const preset = Object.freeze({ chat_completion_source: 'makersuite', custom_include_body: presetBody });
    const context = {
        chatId: 'Pool chat', characterId: 0, characters: [{ avatar: 'Alice.png' }],
        chatMetadata: {}, saveMetadata() {},
        getPresetManager(api) {
            assert.equal(api, 'openai');
            return { getCompletionPresetByName: name => name === 'SS_v2_low' ? preset : undefined };
        },
    };
    return { settings, context, preset };
};
const config = request => JSON.parse(request.custom_include_body.match(/^  gemini: (.*)$/m)[1]);
const parsed = request => extractRequestSettings({ subscriptions: { gemini: config(request) } }).gemini;

test('BRIDGE-01 makersuite preset on Custom profile retains opted-in body before source conversion', () => {
    const { settings, context, preset } = fixture();
    // Mirrors ST 1.18.0 custom-request.js: generate parameters using the
    // named preset, then apply request/profile overrides. Non-Custom preset
    // generation does not copy custom_include_body.
    const assemble = request => ({
        ...(preset.chat_completion_source === 'custom' ? { custom_include_body: preset.custom_include_body } : {}),
        ...request,
    });
    assert.equal(assemble(profile).custom_include_body, undefined);
    const next = prepareGeminiSharedProfileRequest(profile, options, settings, context);
    assert.notEqual(next, profile);
    assert.equal(next.messages, profile.messages);
    assert.equal(profile.custom_include_body, undefined);
    assert.equal(preset.custom_include_body, presetBody);
    assert.equal(assemble(next).custom_include_body, presetBody.replace(marker, () => buildGeminiSharedMacro(settings, context)));
    const scope = geminiSessionScope(settings, context);
    const got = parsed(assemble(next));
    assert.equal(got.sessionMode, 'shared');
    assert.equal(got.sessionPool, true);
    assert.equal(got.sessionId, scope.session_id);
    assert.equal(got.sessionEpoch, scope.session_epoch);
    assert.equal(got.workload, 'extension');
    assert.ok(next.custom_include_body.endsWith('\ncustom_field: keep-me'));
});

test('BRIDGE-02 only configured Gemini/unified Custom endpoints are admitted', () => {
    const { settings, context } = fixture();
    for (const url of [
        'http://127.0.0.1:8901', 'http://127.0.0.1:8901/v1',
        'http://127.0.0.1:8901/gemini/v1/', 'http://127.0.0.1:8901/v1/',
    ]) {
        assert.equal(parsed(prepareGeminiSharedProfileRequest({ ...profile, custom_url: url }, options, settings, context)).sessionPool, true);
    }
    for (const url of [
        undefined, '', 'https://generativelanguage.googleapis.com/v1',
        'https://aiplatform.googleapis.com/v1', 'http://127.0.0.1:89011/v1',
        'http://127.0.0.1:8901/claude/v1', 'http://127.0.0.1:8901/codex/v1',
        'http://127.0.0.1:8901/other/v1', 'http://user@127.0.0.1:8901/v1',
        'http://127.0.0.1:8901/v1?other=true', 'http://127.0.0.1:8901/v1#fragment',
    ]) {
        const request = { ...profile, custom_url: url, custom_include_body: presetBody };
        assert.equal(prepareGeminiSharedProfileRequest(request, options, settings, context), request);
    }
    for (const source of ['makersuite', 'vertexai', 'openai']) {
        const request = { ...profile, chat_completion_source: source, custom_include_body: presetBody };
        assert.equal(prepareGeminiSharedProfileRequest(request, options, settings, context), request);
    }
    settings.endpointBase = 'https://proxy.example/st/subscriptions';
    const request = { ...profile, custom_url: settings.endpointBase + '/gemini/v1' };
    assert.equal(parsed(prepareGeminiSharedProfileRequest(request, options, settings, context)).sessionPool, true);
    assert.equal(prepareGeminiSharedProfileRequest(profile, options, settings, context), profile);
});

test('BRIDGE-03 explicit overrides win, no named preset means no implicit opt-in, already expanded body is untouched', () => {
    const { settings, context } = fixture();
    for (const body of ['', null, 12, 'top_k: 20', '{"subscriptions":{"gemini":{"session_mode":"stateless"}}}']) {
        const request = { ...profile, custom_include_body: body };
        assert.equal(prepareGeminiSharedProfileRequest(request, options, settings, context), request);
    }
    for (const opts of [undefined, {}, { presetName: '' }, { presetName: 'missing' }]) {
        assert.equal(prepareGeminiSharedProfileRequest(profile, opts, settings, context), profile);
    }
    const request = { ...profile, custom_include_body: presetBody + '\nother: "{{date}}"' };
    const prepared = prepareGeminiSharedProfileRequest(request, undefined, settings, context);
    assert.equal(parsed(prepared).sessionPool, true);
    assert.ok(prepared.custom_include_body.endsWith('\nother: "{{date}}"'));
    assert.equal(prepareGeminiSharedProfileRequest(prepared, options, settings, context), prepared);
});

test('BRIDGE-04 the live chat/epoch/settings are resolved for each request; disabled or unsafe scopes are stateless', () => {
    const { settings, context } = fixture();
    const prepare = () => parsed(prepareGeminiSharedProfileRequest(profile, options, settings, context));
    const first = prepare();
    const epoch = '87654321-4321-4765-8321-cba987654321';
    assert.equal(rotateGeminiSharedEpoch(settings, context, () => epoch).epoch, epoch);
    assert.equal(prepare().sessionEpoch, epoch);
    context.chatId = 'Another chat {{date}}';
    assert.notEqual(prepare().sessionId, first.sessionId);
    assert.ok(prepare().sessionId.includes('{{date}}'));
    settings.gemini.sharedPool = false;
    assert.equal(prepare().sessionMode, 'shared');
    assert.equal(prepare().sessionPool, undefined);
    settings.gemini.sharedPool = true;
    settings.enabled = false;
    assert.equal(prepare().sessionMode, 'stateless');
    assert.equal(prepare().sessionId, undefined);
    settings.enabled = true;
    settings.gemini.backend = 'api';
    assert.equal(prepare().sessionMode, 'stateless');
    settings.gemini.backend = 'subscription';
    context.chatMetadata.subscriptions_gemini_session_epoch = null;
    assert.equal(prepare().sessionMode, 'stateless');
    assert.equal(prepare().sessionPool, undefined);
});

test('BRIDGE-05 installation uses live service and preserves this, args, promise, errors, and disposal', async () => {
    const { settings, context } = fixture();
    const seen = [];
    const answer = Promise.resolve({ content: 'ok' });
    const original = function (...args) {
        seen.push({ receiver: this, args });
        return answer;
    };
    const service = { processRequest: original };
    const dispose = installGeminiSharedProfileBridge(service, () => settings, () => context);
    const signal = new AbortController().signal;
    assert.equal(service.processRequest(profile, options, true, signal), answer);
    assert.equal(seen[0].receiver, service);
    assert.equal(seen[0].args[1], options);
    assert.equal(seen[0].args[2], true);
    assert.equal(seen[0].args[3], signal);
    assert.equal(parsed(seen[0].args[0]).sessionPool, true);
    context.chatId = 'Second chat';
    await service.processRequest(profile, options, false, signal);
    assert.notEqual(parsed(seen[0].args[0]).sessionId, parsed(seen[1].args[0]).sessionId);
    dispose();
    dispose();
    assert.equal(service.processRequest, original);
    const error = new Error('provider error');
    const rejecting = { processRequest() { return Promise.reject(error); } };
    const stop = installGeminiSharedProfileBridge(rejecting, () => settings, () => context);
    await assert.rejects(rejecting.processRequest(profile, options), err => err === error);
    stop();
    assert.equal(installGeminiSharedProfileBridge({}, () => settings, () => context), null);
});

test('BRIDGE-06 disposing after another wrapper does not clobber it and old hook is inert', () => {
    const { settings, context } = fixture();
    const original = request => request;
    const service = { processRequest: original };
    const dispose = installGeminiSharedProfileBridge(service, () => settings, () => context);
    const retained = service.processRequest;
    const later = (...args) => retained(...args);
    service.processRequest = later;
    dispose();
    assert.equal(service.processRequest, later);
    assert.equal(service.processRequest(profile, options), profile);
});

test('BRIDGE-07 malformed preset lookup or disabled installation cannot borrow active chat identity', () => {
    const { settings, context } = fixture();
    const service = { processRequest: request => request };
    context.getPresetManager = () => { throw new Error('lookup failed'); };
    const dispose = installGeminiSharedProfileBridge(service, () => settings, () => context);
    assert.equal(service.processRequest(profile, options), profile);
    dispose();
    assert.equal(service.processRequest(profile, options), profile);
});
