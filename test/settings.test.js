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
    assert.deepEqual(s.gemini, { backend: 'subscription', effort: undefined });
    assert.deepEqual(s.stops, []);
});

test('Gemini append mode and main-chat labels are read from the panel namespace only', () => {
    const identity = '["st-gemini-v1","client","character","Alice.png","chat-2"]';
    const gemini = extractRequestSettings({ subscriptions: { gemini: {
        append_mode: true, append_restore: true, diag_turn: 'swipe', diag_chat: identity,
    } } }).gemini;
    assert.deepEqual(gemini, {
        backend: 'subscription', effort: undefined, appendMode: true, appendRestore: true, diagTurn: 'swipe', diagChat: identity,
    });
    assert.equal(extractRequestSettings({ subscriptions: { gemini: { append_restore: true } } }).gemini.appendRestore, undefined,
        'restore needs the append mode');
    for (const v of ['true', 1, {}, null, false]) {
        assert.equal(extractRequestSettings({ subscriptions: { gemini: { append_mode: v } } }).gemini.appendMode, undefined, String(v));
    }
    const topLevel = extractRequestSettings({ append_mode: true, diag_chat: identity }).gemini;
    assert.equal(topLevel.appendMode, undefined);
    assert.equal(topLevel.diagChat, undefined);
    const control = (code) => 'bad' + String.fromCharCode(code) + 'identity';
    for (const id of ['', '  ', true, {}, [], 'x'.repeat(2049), control(10), control(127)]) {
        assert.equal(extractRequestSettings({ subscriptions: { gemini: { diag_chat: id } } }).gemini.diagChat, undefined);
    }
});

test('session fields of the removed native-session modes are ignored', () => {
    const old = extractRequestSettings({ subscriptions: { gemini: {
        session_mode: 'shared', session_id: 'chat', workload: 'extension', session_epoch: '2', session_ttl_minutes: 60,
        session_max_turns: 4, session_reset: true, session_pool: true, exact_narrative: true, partitioned_snapshot: true, diagnostics: true,
    } } }).gemini;
    assert.deepEqual(old, { backend: 'subscription', effort: undefined });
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
