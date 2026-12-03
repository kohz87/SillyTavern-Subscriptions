import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fc, check } from './property-helpers.js';
import { isForeignKey } from '../lib/common/keys.js';
import { buildSubprocessEnv, bearerFromRequest, FIXED_ENV } from '../lib/claude/env.js';
import { discoverApiCredentials, chooseClaudeAuth } from '../lib/claude/auth.js';
import { assertSubscriptionAuth, assertServedModel } from '../lib/claude/chat.js';
import { CLAUDE_MODELS, EFFORT_LEVELS, parseClaudeModel, canonicalClaudeModelId, clampClaudeEffort } from '../lib/claude/models.js';
import { isExpiredTokenError, isRateLimitError, isExtraUsageRequiredError, isSafeguardError } from '../lib/claude/oauth.js';
import { assembleEntries, splitHistoryForResume } from '../lib/claude/jsonl-entries.js';
import { ResumeSessionStore } from '../lib/claude/session-store.js';
import { buildAgyEnv, agyBilling, escapeAgentMarkdownSection, parseAgyError, agyErrorStatus, lastUpstreamFailure, agentLoadState } from '../lib/gemini/agy.js';
import { discoverGeminiApiCredentials } from '../lib/gemini/chat.js';
import { resolveGeminiModel } from '../lib/gemini/models.js';
import { assertOpenAiEndpoints, codexTurnError, codexVerbosity, discoverCodexApiCredentials } from '../lib/codex/chat.js';
import { STATIC_CODEX_MODELS, clampEffort, resolveCodexEffort } from '../lib/codex/models.js';
import { isolationOverrides, enabledMcpServers } from '../lib/codex/config.js';
import { accessGuard, isLoopbackHost } from '../lib/listener.js';

const wordArb = fc.array(fc.constantFrom('a', 'b', 'c', 'x', '1', '2'), { minLength: 1, maxLength: 30 }).map((xs) => xs.join(''));
const secretArb = fc.uuid().map((id) => `fixture-${id}`);
const maskArb = fc.integer({ min: 0, max: 0x7fffffff });
const req = (token) => ({ get: () => token ? `Bearer ${token}` : '' });
const casing = (text, mask) => [...text].map((c, i) => (mask >>> (i % 31)) & 1 ? c.toLowerCase() : c.toUpperCase()).join('');
const ownUpperKeys = (env) => Object.keys(env).map((key) => key.toUpperCase());

function withEnv(patch, fn) {
    const affected = new Set([...Object.keys(patch), ...Object.keys(process.env).filter((key) => /^(ANTHROPIC_|ST_SUBSCRIPTIONS_CLAUDE_|CLAUDE_CONFIG_DIR|OPENAI_|ST_SUBSCRIPTIONS_CODEX_|ST_SUBSCRIPTIONS_ALLOWED_HOSTS$)/.test(key))]);
    const saved = new Map([...affected].map((key) => [key, process.env[key]]));
    try {
        for (const key of affected) delete process.env[key];
        Object.assign(process.env, patch);
        return fn();
    } finally {
        for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    }
}

test('property: recognized vendor keys never cross the shared bearer field, regardless of case or padding', () => {
    const keyOwners = [['claude', 'sk-ant-'], ['codex', 'sk-proj-'], ['codex', 'sk-svcacct-'], ['gemini', 'AIza']];
    check(fc.property(fc.constantFrom(...keyOwners), secretArb, maskArb, (ownerAndPrefix, suffix, mask) => {
        const [owner, prefix] = ownerAndPrefix;
        const token = `  ${casing(prefix, mask)}${suffix}  `;
        for (const provider of ['claude', 'codex', 'gemini']) assert.equal(isForeignKey(provider, token), provider !== owner);
        for (const provider of ['claude', 'codex', 'gemini']) assert.equal(isForeignKey(provider, `sk-relay-${suffix}`), false);
    }));
});

test('property: bearer placeholders stay absent under case changes and genuine tokens are trimmed', () => {
    check(fc.property(fc.constantFrom('sk-no-key-needed', 'none', 'null', 'undefined', 'placeholder', 'x', '-'), maskArb, secretArb, (placeholder, mask, token) => {
        assert.equal(bearerFromRequest(req(`  ${casing(placeholder, mask)}  `)), null);
        assert.equal(bearerFromRequest(req(`  ${token}  `)), token);
        assert.equal(bearerFromRequest({ get: () => `Basic ${token}` }), null);
    }));
});

test('property: Claude subprocess pins win over mixed-case inherited credentials and isolation overrides', () => {
    check(fc.property(maskArb, secretArb, fc.integer({ min: 1, max: 100000 }), fc.boolean(), fc.boolean(), (mask, token, maxTokens, fastMode, forceBudgetThinking) => {
        const base = { HOME: '/fixture/home', PATH: '/fixture/bin', HTTPS_PROXY: 'https://proxy.invalid', [casing('ANTHROPIC_API_KEY', mask)]: 'foreign', [casing('ANTHROPIC_BASE_URL', mask)]: 'https://wrong.invalid', [casing('CLAUDE_CODE_MAX_OUTPUT_TOKENS', mask)]: '999999', [casing('CLAUDE_CODE_OAUTH_TOKEN', mask)]: 'old', [casing('CLAUDE_CONFIG_DIR', mask)]: '/real/login', [casing('CLAUDE_SECURESTORAGE_CONFIG_DIR', mask)]: '/real/login', [casing('CLAUDE_AGENT_SDK_DEBUG', mask)]: '1', [casing('OTEL_EXPORTER_OTLP_ENDPOINT', mask)]: 'https://log.invalid' };
        for (const key of Object.keys(FIXED_ENV)) base[casing(key, mask)] = 'wrong';
        const snapshot = { ...base };
        const env = buildSubprocessEnv({ base, envPins: { ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-5' }, maxTokens, fastMode, forceBudgetThinking, auth: { mode: 'subscription', isolated: true, oauthToken: token, configDir: '/isolated' } });
        assert.deepEqual(base, snapshot);
        assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, token);
        assert.equal(env.CLAUDE_CONFIG_DIR, '/isolated');
        assert.equal(env.CLAUDE_SECURESTORAGE_CONFIG_DIR, '/isolated');
        assert.equal(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, String(maxTokens));
        assert.equal(env.CLAUDE_CODE_SKIP_FAST_MODE_ORG_CHECK, fastMode ? '1' : undefined);
        assert.equal(env.CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING, forceBudgetThinking ? '1' : undefined);
        assert.equal(env.HOME, base.HOME); assert.equal(env.PATH, base.PATH); assert.equal(env.HTTPS_PROXY, base.HTTPS_PROXY);
        for (const [key, value] of Object.entries(FIXED_ENV)) {
            assert.equal(env[key], value);
            assert.equal(ownUpperKeys(env).filter((name) => name === key).length, 1);
        }
        for (const key of ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'OTEL_EXPORTER_OTLP_ENDPOINT', 'CLAUDE_AGENT_SDK_DEBUG']) assert.ok(!ownUpperKeys(env).includes(key));
    }));
});

test('property: Claude API credentials hide the OAuth store and never inherit a second billing credential', () => {
    check(fc.property(maskArb, secretArb, fc.boolean(), (mask, token, anthropicKey) => {
        const env = buildSubprocessEnv({ base: { [casing('CLAUDE_CODE_OAUTH_TOKEN', mask)]: 'oauth', [casing('ANTHROPIC_API_KEY', mask)]: 'old-key', [casing('ANTHROPIC_AUTH_TOKEN', mask)]: 'old-token', CLAUDE_CONFIG_DIR: '/real' }, envPins: {}, auth: { mode: 'api', configDir: '/api-only', baseUrl: 'http://relay.invalid/v1', ...(anthropicKey ? { apiKey: token } : { authToken: token }) } });
        assert.equal(env.CLAUDE_CONFIG_DIR, '/api-only');
        assert.equal(env.CLAUDE_SECURESTORAGE_CONFIG_DIR, '/api-only');
        assert.ok(!ownUpperKeys(env).includes('CLAUDE_CODE_OAUTH_TOKEN'));
        assert.equal(env.ANTHROPIC_API_KEY, anthropicKey ? token : undefined);
        assert.equal(env.ANTHROPIC_AUTH_TOKEN, anthropicKey ? undefined : token);
        assert.equal(env.ANTHROPIC_BASE_URL, 'http://relay.invalid/v1');
    }));
});

test('property: Gemini subscription environments remove all billing routes and secrets but keep host plumbing', () => {
    const forbidden = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GEMINI_BASE_URL', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_GENAI_USE_ENTERPRISE', 'GOOGLE_APPLICATION_CREDENTIALS', 'AGY_ADC_AUTH', 'AGY_LLM_GATEWAY_URL', 'ANTHROPIC_AUTH_TOKEN', 'OPENAI_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'CODEX_HOME', 'ST_SUBSCRIPTIONS_TOKEN', 'DATABASE_PASSWORD', 'AWS_SECRET_ACCESS_KEY', 'PRIVATE_KEY'];
    check(fc.property(maskArb, secretArb, (mask, token) => {
        const base = { HOME: '/home', PATH: '/bin', XDG_CONFIG_HOME: '/config', DBUS_SESSION_BUS_ADDRESS: 'unix:fixture', HTTPS_PROXY: 'https://proxy.invalid', NODE_EXTRA_CA_CERTS: '/cert.pem' };
        for (const key of forbidden) base[casing(key, mask)] = token;
        const snapshot = { ...base };
        const env = buildAgyEnv({ base });
        assert.deepEqual(base, snapshot);
        for (const key of forbidden) assert.ok(!ownUpperKeys(env).includes(key), key);
        for (const key of ['HOME', 'PATH', 'XDG_CONFIG_HOME', 'DBUS_SESSION_BUS_ADDRESS', 'HTTPS_PROXY', 'NODE_EXTRA_CA_CERTS']) assert.equal(env[key], base[key]);
        assert.equal(env.NO_COLOR, '1');
    }));
});

test('property: Gemini API key precedence removes every case variant of GOOGLE_API_KEY', () => {
    check(fc.property(maskArb, secretArb, (mask, token) => {
        const env = buildAgyEnv({ allowApiKey: true, base: { [casing('GEMINI_API_KEY', mask)]: token, GOOGLE_API_KEY: 'a', google_api_key: 'b', Google_Api_Key: 'c', [casing('GOOGLE_API_KEY', mask)]: 'd', OPENAI_API_KEY: 'wrong', GOOGLE_GEMINI_BASE_URL: 'http://relay.invalid' } });
        assert.equal(Object.entries(env).find(([key]) => key.toUpperCase() === 'GEMINI_API_KEY')[1], token);
        assert.ok(!ownUpperKeys(env).includes('GOOGLE_API_KEY'));
        assert.ok(!ownUpperKeys(env).includes('OPENAI_API_KEY'));
        assert.equal(env.GOOGLE_GEMINI_BASE_URL, 'http://relay.invalid');
    }));
});

test('property: configured Gemini key billing blocks subscription routing regardless of key visibility', () => {
    check(fc.property(fc.boolean(), fc.boolean(), fc.boolean(), secretArb, (provider, settingsBase, envBase, token) => {
        const settings = { ...(provider ? { modelProvider: ` ${token} ` } : {}), env: settingsBase ? { GOOGLE_GEMINI_BASE_URL: 'https://settings.invalid' } : {} };
        const billing = agyBilling(settings, envBase ? { GOOGLE_GEMINI_BASE_URL: 'https://env.invalid' } : {});
        assert.equal(billing.subscriptionBlocked, provider || settingsBase);
        assert.equal(billing.apiKeyMode, provider);
        assert.equal(billing.baseUrl, provider && envBase ? 'https://env.invalid' : null);
        assert.equal(Boolean(billing.reason), provider || settingsBase);
    }));
});

test('property: Gemini API credentials stay paired with their source and explicit overrides take precedence', () => {
    const sources = ['api-key-field', 'ST_SUBSCRIPTIONS_GEMINI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'antigravity-settings'];
    check(fc.property(fc.integer({ min: 0, max: 4 }), secretArb, fc.boolean(), (sourceIndex, token, override) => {
        const env = { GOOGLE_GEMINI_BASE_URL: 'https://env.invalid', ...(override ? { ST_SUBSCRIPTIONS_GEMINI_BASE_URL: 'http://explicit.invalid/v1' } : {}) };
        const settings = { env: { GEMINI_API_KEY: sourceIndex === 4 ? token : 'lower-priority', GOOGLE_GEMINI_BASE_URL: 'https://settings.invalid' } };
        if (sourceIndex > 0 && sourceIndex < 4) env[sources[sourceIndex]] = ` ${token} `;
        const found = discoverGeminiApiCredentials(req(sourceIndex === 0 ? token : null), { settings, env });
        assert.equal(found.source, sources[sourceIndex]);
        assert.equal(found.key, token);
        const paired = ['https://generativelanguage.googleapis.com/v1beta/openai', 'https://generativelanguage.googleapis.com/v1beta/openai', 'https://env.invalid', 'https://env.invalid', 'https://settings.invalid'][sourceIndex];
        assert.equal(found.baseUrl, override ? 'http://explicit.invalid/v1' : paired);
    }));
});

test('property: Claude relay tokens retain their relay URL and genuine vendor keys avoid unrelated settings relays', () => {
    const dir = mkdtempSync(join(tmpdir(), 'subscriptions-auth-property-'));
    try {
        writeFileSync(join(dir, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: 'settings-token', ANTHROPIC_BASE_URL: 'https://settings.invalid' } }));
        check(fc.property(secretArb, fc.boolean(), fc.boolean(), fc.boolean(), (suffix, genuine, envBase, override) => {
            const token = genuine ? `sk-ant-${suffix}` : `sk-relay-${suffix}`;
            withEnv({ CLAUDE_CONFIG_DIR: dir, ...(envBase ? { ANTHROPIC_BASE_URL: 'https://env.invalid' } : {}), ...(override ? { ST_SUBSCRIPTIONS_CLAUDE_BASE_URL: 'http://explicit.invalid/v1' } : {}) }, () => {
                const found = discoverApiCredentials(req(token));
                assert.equal(found.source, 'api-key-field');
                assert.equal(genuine ? found.apiKey : found.authToken, token);
                assert.equal(found.baseUrl, override ? 'http://explicit.invalid/v1' : envBase ? 'https://env.invalid' : genuine ? undefined : 'https://settings.invalid');
                const settingsKey = discoverApiCredentials(null);
                assert.equal(settingsKey.source, 'claude-settings.json');
                assert.equal(settingsKey.baseUrl, override ? 'http://explicit.invalid/v1' : 'https://settings.invalid');
            });
        }));
    } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('property: Claude Auto always starts on subscription and subscription mode never arms API overflow', () => {
    check(fc.property(secretArb, (token) => {
        withEnv({ ST_SUBSCRIPTIONS_CLAUDE_API_KEY: token, CLAUDE_CONFIG_DIR: '/fixture/nonexistent-config' }, () => {
            const auto = chooseClaudeAuth('auto', req(token));
            assert.equal(auto.auth.mode, 'subscription');
            assert.equal(auto.fallback.authToken, token);
            const subscription = chooseClaudeAuth('subscription', req(token));
            assert.equal(subscription.auth.mode, 'subscription');
            assert.equal(subscription.fallback, null);
            assert.equal(chooseClaudeAuth('api', req(token)).auth.mode, 'api');
        });
    }));
});

test('property: explicit foreign key fields do not shadow provider-specific API credentials', () => {
    check(fc.property(secretArb, maskArb, (token, mask) => {
        const google = casing('AIza', mask) + 'wrong';
        const anthropic = casing('sk-ant-', mask) + 'wrong';
        withEnv({ CLAUDE_CONFIG_DIR: '/fixture/nonexistent-config', ST_SUBSCRIPTIONS_CLAUDE_API_KEY: token, ST_SUBSCRIPTIONS_CODEX_API_KEY: token }, () => {
            assert.equal(discoverApiCredentials(req(google)).authToken, token);
            assert.equal(discoverCodexApiCredentials(req(anthropic)).key, token);
            assert.equal(discoverGeminiApiCredentials(req(anthropic), { settings: null, env: { ST_SUBSCRIPTIONS_GEMINI_API_KEY: token } }).key, token);
        });
    }));
});

test('property: explicit non-subscription Claude credentials are rejected before use', () => {
    check(fc.property(fc.constantFrom('apiKey', 'console', 'environment', 'project', 'user', 'helper'), fc.constantFrom('firstParty', 'bedrock', 'vertex', 'foundry'), (source, provider) => {
        assert.throws(() => assertSubscriptionAuth({ apiKeySource: source, apiProvider: provider }), (error) => error.httpStatus === 400 && error.noRetry === true);
        assert.doesNotThrow(() => assertSubscriptionAuth({ apiKeySource: 'oauth', apiProvider: 'firstParty' }));
        if (provider !== 'firstParty') assert.throws(() => assertSubscriptionAuth({ apiKeySource: 'oauth', apiProvider: provider }));
    }));
});

test('property: subscription endpoint routing accepts only HTTPS OpenAI hosts without userinfo', () => {
    const hosts = ['api.openai.com', 'chatgpt.com', 'chat.openai.com', 'chatgpt.openai.com'];
    check(fc.property(fc.constantFrom(...hosts), wordArb, maskArb, fc.constantFrom('openai_base_url', 'chatgpt_base_url'), (host, suffix, mask, field) => {
        assert.doesNotThrow(() => assertOpenAiEndpoints({ [field]: `  https://${casing(host, mask)}/${suffix}  ` }));
        for (const bad of [`http://${host}`, `ftp://${host}`, `https://${host}.${suffix}.invalid`, `https://${suffix}.invalid/${host}`, `https://user@${host}`, `https://user:pass@${host}`, `${host}/${suffix}`]) {
            assert.throws(() => assertOpenAiEndpoints({ [field]: bad }), (error) => error.httpStatus === 400 && error.noRetry === true, bad);
        }
    }));
});

test('property: model aliases preserve requested Claude identity and concrete substitutions fail closed', () => {
    check(fc.property(fc.constantFrom(...CLAUDE_MODELS), fc.boolean(), fc.boolean(), (model, dotted, oneM) => {
        const requested = (dotted ? model.id.replace(/-(\d)-(\d)$/, '-$1.$2') : model.id) + (oneM ? '[1m]' : '');
        const parsed = parseClaudeModel(requested);
        assert.equal(parsed.baseId, model.id);
        assert.equal(parsed.envPins[`ANTHROPIC_DEFAULT_${model.tier.toUpperCase()}_MODEL`], model.id);
        assert.equal(parsed.oneM, oneM && !!model.oneMVariant);
        assert.equal(canonicalClaudeModelId(`${model.id}-20261203-fast[1m]`), model.id);
        assert.doesNotThrow(() => assertServedModel(model.id, `${model.id}-20261203-fast[1m]`));
        for (const other of CLAUDE_MODELS) if (other.id !== model.id) assert.throws(() => assertServedModel(model.id, other.id), (error) => error.noRetry === true);
    }));
});

test('property: effort clamping selects supported levels without increasing a valid request', () => {
    check(fc.property(fc.constantFrom(...CLAUDE_MODELS), fc.constantFrom(...EFFORT_LEVELS), fc.constantFrom(...STATIC_CODEX_MODELS), (claude, effort, codex) => {
        const chosen = clampClaudeEffort(parseClaudeModel(claude.id), effort);
        if (!claude.efforts.length) assert.equal(chosen, undefined);
        else {
            assert.ok(claude.efforts.includes(chosen));
            assert.ok(EFFORT_LEVELS.indexOf(chosen) <= EFFORT_LEVELS.indexOf(effort));
        }
        const selected = clampEffort(codex.id, effort);
        assert.ok(codex.efforts.includes(selected));
        assert.ok(EFFORT_LEVELS.indexOf(selected) <= EFFORT_LEVELS.indexOf(effort));
        assert.equal(resolveCodexEffort(codex.id, undefined), undefined);
        assert.equal(resolveCodexEffort(codex.id, 'auto'), undefined);
        assert.notEqual(resolveCodexEffort(codex.id, 'ultra'), 'ultra');
    }));
});

test('property: Codex verbosity emits only supported enum values', () => {
    check(fc.property(fc.oneof(fc.string(), fc.constantFrom('low', 'medium', 'high')), (value) => {
        const result = codexVerbosity({ codex: { verbosity: value } });
        if (['low', 'medium', 'high'].includes(value)) assert.equal(result, value);
        else assert.equal(result, undefined);
    }));
});

test('property: direct Gemini API relay IDs are preserved while CLI-invalid argv IDs are rejected', () => {
    check(fc.property(wordArb, wordArb, fc.constantFrom('low', 'medium', 'high'), (vendor, name, effort) => {
        const id = `${vendor}/${name}-${effort}`;
        const api = resolveGeminiModel(id, undefined, undefined, { forAgy: false });
        assert.equal(api.apiModel, `${vendor}/${name}`);
        assert.equal(api.effort, effort);
        assert.throws(() => resolveGeminiModel(id), (error) => error.httpStatus === 400);
        const valid = resolveGeminiModel(`google/models/gemini-${name}-${effort}`);
        assert.equal(valid.agyModel, `gemini-${name}-${effort}`);
    }));
});

test('property: Gemini effort overrides select an available live variant or report an unavailable level', () => {
    check(fc.property(wordArb, fc.subarray(['low', 'medium', 'high'], { minLength: 1 }), fc.constantFrom('low', 'medium', 'high'), (name, levels, wanted) => {
        const base = `gemini-${name}`;
        const current = levels.find((level) => level !== wanted) ?? wanted;
        const catalog = { source: 'agy', models: levels.map((level) => ({ id: `${base}-${level}` })) };
        if (levels.includes(wanted)) assert.equal(resolveGeminiModel(`${base}-${current}`, wanted, catalog).agyModel, `${base}-${wanted}`);
        else assert.throws(() => resolveGeminiModel(`${base}-${current}`, wanted, catalog), (error) => error.httpStatus === 400);
    }));
});

test('property: status classifiers ignore numeric IDs and recognize explicit HTTP status context', () => {
    check(fc.property(fc.integer({ min: 1000, max: 9999999 }), fc.constantFrom('API Error: ', 'HTTP ', 'status ', 'status code: ', '('), (id, prefix) => {
        for (const sample of [`messages.429.content ${id}`, `request-id-${id}429`, `token count: ${id}429`, 'messages.401.content unauthorized', `request-${id}401 unauthorized`]) {
            assert.equal(isRateLimitError(sample), false, sample);
            assert.equal(isExpiredTokenError(sample), false, sample);
        }
        assert.equal(isRateLimitError(`${prefix}429 too busy`), true);
        assert.equal(isExpiredTokenError(`${prefix}401 unauthorized`), true);
    }));
});

test('property: known refusal and 1M-credit classifications survive casing and surrounding diagnostics', () => {
    check(fc.property(maskArb, wordArb, (mask, diagnostic) => {
        for (const phrase of ['safeguards flagged', "can't help with this. start a new session", 'output blocked by content filtering', "can't respond to this due to a safeguard"]) assert.ok(isSafeguardError(`${diagnostic}: ${casing(phrase, mask)} (${diagnostic})`));
        for (const phrase of ['usage credits required for 1m context', 'long_context_credits_required', 'extra usage required for 1m', 'out of extra usage']) assert.ok(isExtraUsageRequiredError(`${diagnostic}: ${casing(phrase, mask)}`));
    }));
});

test('property: Codex refusals are terminal regardless of the diagnostic text or error-code representation', () => {
    check(fc.property(fc.constantFrom('cyberPolicy', 'misalignmentPolicyViolation'), fc.string({ maxLength: 120 }), fc.boolean(), (code, message, objectCode) => {
        const error = codexTurnError({ message, codexErrorInfo: objectCode ? { [code]: {} } : code });
        assert.equal(error.httpStatus, 422);
        assert.equal(error.refusal, true);
        assert.equal(error.noRetry, true);
        assert.ok(error.message.includes(message));
    }));
});

test('property: AGY structured errors round-trip and the latest logged failure determines retry diagnostics', () => {
    check(fc.property(fc.string({ maxLength: 100 }), fc.integer({ min: 400, max: 599 }), fc.array(fc.integer({ min: 400, max: 599 }), { minLength: 1, maxLength: 8 }), (message, code, codes) => {
        const report = { short_error: message, code_kind: 'http', error_code: code, retryable: false };
        assert.deepEqual(parseAgyError(`noise\nAGY_ERROR: ${JSON.stringify(report)}\n`), report);
        assert.equal(agyErrorStatus(report), code);
        assert.equal(agyErrorStatus(report, 'blocked by content safety'), 422);
        const log = codes.map((status, i) => `Run: attempt ${i + 1} failed (Error ${status}, Message: failure, Status: RESOURCE_EXHAUSTED, Details: [])`).join('\n');
        assert.equal(lastUpstreamFailure(log).attempt, codes.length);
        assert.equal(lastUpstreamFailure(log).code, codes.at(-1));
    }));
});

test('property: escaped embedded markdown cannot create a new single-hash AGY agent section', () => {
    check(fc.property(fc.array(fc.tuple(fc.constantFrom('', ' ', '\t'), fc.integer({ min: 0, max: 5 }), fc.string({ maxLength: 60 })), { maxLength: 20 }), (lines) => {
        const text = lines.map(([indent, hashes, value]) => `${indent}${'#'.repeat(hashes)} ${value}`).join('\n');
        const escaped = escapeAgentMarkdownSection(text);
        assert.ok(!/^[ \t]*#(?:\s|$)/m.test(escaped));
        assert.equal(escapeAgentMarkdownSection(escaped), escaped);
        assert.equal(escaped.split('\n').length, text.split('\n').length);
    }));
});

test('property: AGY fallback detection takes precedence over an agent-loaded line', () => {
    check(fc.property(wordArb, fc.boolean(), (name, order) => {
        const loaded = 'Starting new conversation (agent=true)';
        const fallback = `Agent "${name}" not found`;
        assert.equal(agentLoadState(order ? `${loaded}\n${fallback}` : `${fallback}\n${loaded}`, name), 'fallback');
        assert.equal(agentLoadState(loaded, name), 'loaded');
        assert.equal(agentLoadState('unrelated startup output', name), 'unknown');
    }));
});

test('property: Codex isolation emits literal safe MCP names, disables every named server and cannot inject config', () => {
    check(fc.property(fc.uniqueArray(wordArb, { maxLength: 12 }), fc.constantFrom('.', ' ', '"', '\n', '[', '='), wordArb, (names, unsafe, suffix) => {
        const hostile = `bad${unsafe}${suffix}`;
        const args = isolationOverrides({ mcpNames: [...names, hostile], pluginNames: [] }, { extraMcpNames: names });
        assert.equal(args.length % 2, 0);
        for (let i = 0; i < args.length; i += 2) assert.equal(args[i], '-c');
        for (const name of names) assert.equal(args.filter((arg) => arg === `mcp_servers.${name}.enabled=false`).length, 1);
        assert.ok(!args.some((arg) => arg.includes(hostile)));
        assert.ok(args.includes('features.plugins=false'));
        assert.ok(args.includes('project_doc_max_bytes=0'));
        assert.ok(args.includes('web_search="disabled"'));
        const effective = { mcp_servers: Object.fromEntries(names.map((name, i) => [name, { enabled: i % 2 !== 0 }])) };
        assert.deepEqual(new Set(enabledMcpServers(effective)), new Set(names.filter((_, i) => i % 2 !== 0)));
    }));
});

test('property: non-loopback listener authorization requires exact nonempty token equality', () => {
    check(fc.property(secretArb, fc.constantFrom('', 'prefix', 'suffix', 'exact'), (token, variant) => {
        const sent = variant === 'exact' ? token : variant === 'prefix' ? token.slice(1) : variant === 'suffix' ? token + 'x' : '';
        let next = 0; let status = null;
        const res = { status(code) { status = code; return this; }, json() {} };
        accessGuard({ bindHost: '0.0.0.0', token })({ method: 'POST', headers: { host: 'any.invalid', 'x-subscriptions-token': sent } }, res, () => next++);
        assert.equal(next, variant === 'exact' ? 1 : 0);
        assert.equal(status, variant === 'exact' ? null : 401);
    }));
});

test('property: loopback listener rejects unapproved foreign and misleading hostname suffixes', () => {
    check(fc.property(wordArb, fc.integer({ min: 1, max: 65535 }), (name, port) => {
        withEnv({ ST_SUBSCRIPTIONS_ALLOWED_HOSTS: '' }, () => {
            for (const host of [`${name}.invalid`, `localhost.${name}.invalid`, `127.0.0.1.${name}.invalid`]) {
                let status = null; let next = 0;
                accessGuard({ bindHost: '127.0.0.1' })({ method: 'POST', headers: { host: `${host}:${port}` } }, { status(code) { status = code; return this; }, json() {} }, () => next++);
                assert.equal(status, 403); assert.equal(next, 0);
            }
        });
    }));
});

test('property: loopback IPv4 recognition accepts exactly valid 127/8 octets', () => {
    check(fc.property(fc.tuple(fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 }), fc.integer({ min: 0, max: 255 })), fc.integer({ min: 0, max: 2 }), fc.integer({ min: 256, max: 999 }), (octets, slot, invalid) => {
        assert.equal(isLoopbackHost(`127.${octets.join('.')}`), true);
        const bad = [...octets]; bad[slot] = invalid;
        assert.equal(isLoopbackHost(`127.${bad.join('.')}`), false);
    }), { examples: [[[0, 0, 1], 2, 256], [[0, 0, 0], 0, 999]] });
});

test('property: Claude replay chains preserve nonempty turns, real assistant history and unique parent links', () => {
    check(fc.property(fc.array(wordArb, { minLength: 1, maxLength: 15 }), (texts) => {
        const history = texts.map((content, i) => ({ role: i % 2 ? 'assistant' : 'user', content }));
        const meta = { cwd: '/fixture', sessionId: 'fixture-session', version: 'v', permissionMode: 'dontAsk', gitBranch: '' };
        const entries = assembleEntries(history, meta, 'claude-opus-5-5');
        assert.equal(entries.length, history.length);
        assert.equal(new Set(entries.map((entry) => entry.uuid)).size, entries.length);
        entries.forEach((entry, i) => {
            assert.equal(entry.parentUuid, i ? entries[i - 1].uuid : null);
            assert.equal(entry.message.role, history[i].role);
            const content = entry.message.content;
            assert.equal(typeof content === 'string' ? content : content.map((block) => block.text).join(''), texts[i]);
        });
        const assistant = texts.at(-1);
        const split = splitHistoryForResume([{ role: 'user', content: 'question' }, { role: 'assistant', content: assistant }]);
        assert.equal(split.history.at(-1).content, assistant);
        assert.ok(split.current.content.includes(JSON.stringify(assistant)));
    }));
});

test('property: resume stores isolate session IDs and SDK maintenance calls do not mutate replay history', async () => {
    await check(fc.asyncProperty(secretArb, fc.array(wordArb, { maxLength: 20 }), async (id, entries) => {
        const store = new ResumeSessionStore(id, entries);
        assert.deepEqual(await store.load({ sessionId: id }), entries);
        assert.equal(await store.load({ sessionId: `${id}-other` }), null);
        await store.append({ sessionId: id }, ['unrelated']);
        await store.delete({ sessionId: id });
        assert.deepEqual(await store.listSubkeys(), []);
        assert.deepEqual(await store.load({ sessionId: id }), entries);
    }));
});
