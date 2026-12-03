import test from 'node:test';
import assert from 'node:assert/strict';

import { extractRequestSettings } from '../lib/settings.js';
import { fc, check } from './property-helpers.js';

test('defaults when nothing is sent', () => {
    const s = extractRequestSettings({});
    assert.equal(s.provider, undefined);
    assert.equal(s.showReasoning, true);
    assert.equal(s.claude.backend, 'subscription');
    assert.equal(s.claude.thinking, 'adaptive');
    assert.equal(s.claude.useResume, true);
    assert.equal(s.claude.fastMode, false);
    assert.equal(s.codex.backend, 'subscription');
    assert.equal(s.codex.serviceTier, 'standard');
    assert.equal(s.codex.reasoningSummary, 'auto');
    assert.equal(s.gemini.backend, 'subscription');
    assert.equal(s.gemini.sessionMode, 'stateless');
    assert.equal(s.gemini.sessionId, undefined);
    assert.equal(s.gemini.workload, 'unspecified');
    assert.equal(s.gemini.sessionEpoch, '0');
    assert.equal(s.gemini.sessionTtlMinutes, 360);
    assert.equal(s.gemini.diagnostics, false);
    assert.deepEqual(s.stops, []);
});

test('Gemini sessions are explicit namespaced options with exact identity preservation', () => {
    const identity = '["account-1","character", "chat-2"]';
    const gemini = extractRequestSettings({ subscriptions: { gemini: {
        session_mode: 'adaptive', session_id: identity, workload: 'narrative',
        session_epoch: 'reset-2', session_ttl_minutes: 60, diagnostics: true,
    } } }).gemini;
    assert.deepEqual(gemini, {
        backend: 'subscription', effort: undefined, sessionMode: 'adaptive', sessionId: identity,
        workload: 'narrative', sessionEpoch: 'reset-2', sessionTtlMinutes: 60, diagnostics: true,
    });
    const topLevel = extractRequestSettings({ session_mode: 'persistent', session_id: 'shared', workload: 'narrative', diagnostics: true }).gemini;
    assert.equal(topLevel.sessionMode, 'stateless');
    assert.equal(topLevel.sessionId, undefined);
    assert.equal(topLevel.diagnostics, false);
});

test('Gemini session validation rejects bad identity and keeps safe defaults', () => {
    for (const id of ['', '  ', true, {}, [], 'x'.repeat(2049), 'bad\nidentity', 'bad\u007fidentity']) {
        assert.equal(extractRequestSettings({ subscriptions: { gemini: { session_mode: 'persistent', session_id: id } } }).gemini.sessionId, undefined);
    }
    const max = 'x'.repeat(2048);
    assert.equal(extractRequestSettings({ subscriptions: { gemini: { session_id: max } } }).gemini.sessionId, max);
    const bad = extractRequestSettings({ subscriptions: { gemini: {
        session_mode: 'PERSISTENT', workload: 'x'.repeat(97), session_epoch: {}, diagnostics: 'true', session_ttl_minutes: 0,
    } } }).gemini;
    assert.equal(bad.sessionMode, 'stateless');
    assert.equal(bad.workload, 'unspecified');
    assert.equal(bad.sessionEpoch, '0');
    assert.equal(bad.diagnostics, false);
    assert.equal(bad.sessionTtlMinutes, 360);
    for (const ttl of [-1, 0, 10081, 1.5, Infinity, NaN, '60', null, true]) {
        assert.equal(extractRequestSettings({ subscriptions: { gemini: { session_ttl_minutes: ttl } } }).gemini.sessionTtlMinutes, 360);
    }
    for (const ttl of [1, 60, 10080]) {
        assert.equal(extractRequestSettings({ subscriptions: { gemini: { session_ttl_minutes: ttl } } }).gemini.sessionTtlMinutes, ttl);
    }
});

test('unified Gemini session settings override legacy fields without losing explicit auxiliary workloads', () => {
    const s = extractRequestSettings({
        gemini_subscription: { session_mode: 'persistent', session_id: 'old', workload: 'npc-extraction', session_epoch: 'legacy' },
        subscriptions: { gemini: { session_mode: 'adaptive', session_id: 'profile-task', session_epoch: 'new' } },
    }).gemini;
    assert.equal(s.sessionMode, 'adaptive');
    assert.equal(s.sessionId, 'profile-task');
    assert.equal(s.workload, 'npc-extraction');
    assert.equal(s.sessionEpoch, 'new');
});

test('property: Shared session controls are opt-in, bounded and cannot relax strict modes', () => {
    check(fc.property(fc.jsonValue(), fc.jsonValue(), fc.jsonValue(), (ttl, turns, reset) => {
        const settings = (mode) => extractRequestSettings({ subscriptions: { gemini: {
            session_mode: mode, session_id: 'chat', workload: 'extension',
            session_ttl_minutes: ttl, session_max_turns: turns, session_reset: reset,
        } } }).gemini;
        const shared = settings('shared');
        const validTtl = Number.isInteger(ttl) && ttl >= 1 && ttl <= 10080;
        const validTurns = Number.isInteger(turns) && turns >= 2 && turns <= 200;
        assert.equal(shared.sessionTtlMinutes, validTtl ? ttl : 30);
        assert.equal(shared.sessionMaxTurns, validTurns ? turns : 32);
        assert.equal(shared.sessionReset, reset === true);
        for (const mode of ['stateless', 'adaptive', 'persistent']) {
            const strict = settings(mode);
            assert.equal(strict.sessionTtlMinutes, validTtl ? ttl : 360);
            assert.equal(Object.hasOwn(strict, 'sessionMaxTurns'), false);
            assert.equal(Object.hasOwn(strict, 'sessionReset'), false);
        }
        const topLevel = extractRequestSettings({ session_mode: 'shared', session_reset: true, session_max_turns: 2 }).gemini;
        assert.equal(topLevel.sessionMode, 'stateless');
        assert.equal(Object.hasOwn(topLevel, 'sessionReset'), false);
    }), { examples: [[30, 32, true], [1, 2, false], [10080, 200, true], [0, 1, 'true'], [10081, 201, 1]] });
});

test('reads the unified subscriptions namespace', () => {
    const s = extractRequestSettings({
        max_tokens: 1234,
        stop: ['\nUser:', '\n{{user}}:'],
        subscriptions: {
            provider: 'codex',
            show_reasoning: false,
            claude: { backend: 'api', effort: 'max', thinking: 'on', thinking_budget: 5000, identity_mode: true, use_resume: false, fast_mode: true },
            codex: { backend: 'subscription', effort: 'ultra', service_tier: 'priority', reasoning_summary: 'detailed' },
            gemini: { backend: 'api', effort: 'low' },
        },
    });
    assert.equal(s.provider, 'codex');
    assert.equal(s.showReasoning, false);
    assert.equal(s.maxTokens, 1234);
    assert.deepEqual(s.stops, ['\nUser:', '\n{{user}}:']);
    assert.equal(s.claude.backend, 'api');
    assert.equal(s.claude.effort, 'max');
    assert.equal(s.claude.thinking, 'on');
    assert.equal(s.claude.thinkingBudget, 5000);
    assert.equal(s.claude.identityMode, true);
    assert.equal(s.claude.useResume, false);
    assert.equal(s.claude.fastMode, true);
    assert.equal(s.codex.backend, 'subscription');
    assert.equal(s.codex.effort, 'ultra');
    assert.equal(s.codex.serviceTier, 'priority');
    assert.equal(s.codex.reasoningSummary, 'detailed');
    assert.equal(s.gemini.backend, 'api');
    assert.equal(s.gemini.effort, 'low');
});

test('legacy namespaces from the old panels still work', () => {
    const s = extractRequestSettings({
        claude_subscription: { effort: 'xhigh', thinking: 'off', show_reasoning: false, identity_mode: true },
        codex_subscription: { effort: 'high', backend: 'cli' },
        gemini_subscription: { effort: 'medium', backend: 'agy' },
    });
    assert.equal(s.claude.effort, 'xhigh');
    assert.equal(s.claude.thinking, 'off');
    assert.equal(s.claude.identityMode, true);
    assert.equal(s.showReasoning, false);
    assert.equal(s.codex.effort, 'high');
    assert.equal(s.codex.backend, 'subscription');
    assert.equal(s.gemini.effort, 'medium');
    assert.equal(s.gemini.backend, 'subscription');
});

test('generic reasoning_effort feeds every provider where valid', () => {
    const s = extractRequestSettings({ reasoning_effort: 'high' });
    assert.equal(s.claude.effort, 'high');
    assert.equal(s.codex.effort, 'high');
    assert.equal(s.gemini.effort, 'high');
    const t = extractRequestSettings({ reasoning_effort: 'ultra' });
    assert.equal(t.claude.effort, undefined);
    assert.equal(t.codex.effort, 'ultra');
    assert.equal(t.gemini.effort, undefined);
});

test('invalid values fall back instead of erroring', () => {
    const s = extractRequestSettings({ subscriptions: { provider: 'bing', claude: { effort: 'turbo', thinking: 'maybe', backend: 'cloud' }, codex: { service_tier: 'warp' } } });
    assert.equal(s.provider, undefined);
    assert.equal(s.claude.effort, undefined);
    assert.equal(s.claude.thinking, 'adaptive');
    assert.equal(s.claude.backend, 'subscription');
    assert.equal(s.codex.serviceTier, 'standard');
});

test('codex verbosity: namespace first, then the top-level OpenAI field, validated', () => {
    assert.equal(extractRequestSettings({}).codex.verbosity, undefined);
    assert.equal(extractRequestSettings({ verbosity: 'high' }).codex.verbosity, 'high');
    assert.equal(extractRequestSettings({ verbosity: 'HIGH' }).codex.verbosity, 'high');
    assert.equal(extractRequestSettings({ verbosity: 'high', subscriptions: { codex: { verbosity: 'low' } } }).codex.verbosity, 'low');
    // 'auto' (ST's default) and junk mean "not chosen" — the runner picks.
    assert.equal(extractRequestSettings({ verbosity: 'auto' }).codex.verbosity, undefined);
    assert.equal(extractRequestSettings({ subscriptions: { codex: { verbosity: 'auto' } }, verbosity: 'medium' }).codex.verbosity, 'medium');
    assert.equal(extractRequestSettings({ subscriptions: { codex: { verbosity: 'loud' } } }).codex.verbosity, undefined);
    assert.equal(extractRequestSettings({ codex_subscription: { verbosity: 'medium' } }).codex.verbosity, 'medium');
});

test('claude fast mode (Extra Usage) is read only from the subscriptions / legacy namespaces', () => {
    assert.equal(extractRequestSettings({ fast_mode: true }).claude.fastMode, false);
    assert.equal(extractRequestSettings({ fastMode: true }).claude.fastMode, false);
    assert.equal(extractRequestSettings({ subscriptions: { claude: { fast_mode: true } } }).claude.fastMode, true);
    assert.equal(extractRequestSettings({ subscriptions: { claude: { fastMode: true } } }).claude.fastMode, true);
    assert.equal(extractRequestSettings({ claude_subscription: { fast_mode: true } }).claude.fastMode, true);
    assert.equal(extractRequestSettings({ subscriptions: { claude: { fast_mode: 'yes' } } }).claude.fastMode, false);
});

test('nothing a request sends can opt into key billing by accident', () => {
    for (const backend of [undefined, '', 'cloud', 'relay', 'overflow', 1, true, null]) {
        const s = extractRequestSettings({ subscriptions: { claude: { backend }, codex: { backend }, gemini: { backend } } });
        assert.equal(s.claude.backend, 'subscription');
        assert.equal(s.codex.backend, 'subscription');
        assert.equal(s.gemini.backend, 'subscription');
    }
    // Top-level fields never select a backend.
    const t = extractRequestSettings({ backend: 'api', claude: { backend: 'api' } });
    assert.equal(t.claude.backend, 'subscription');
});

test('settings module no longer exports the unused BACKENDS list', async () => {
    const mod = await import('../lib/settings.js');
    assert.equal('BACKENDS' in mod, false);
    assert.equal(mod.CODEX_EFFORTS.includes('ultra'), true, 'ultra kept for old saved panels');
});
