import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, rmSync, mkdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionTelemetry, TELEMETRY_EVENTS, TELEMETRY_SCOPES, TELEMETRY_AGE_MS,
    telemetryUsage, measureSnapshot } from '../lib/gemini/session-telemetry.js';

const A = 'a'.repeat(64), B = 'b'.repeat(64);
function fixture(t) {
    const directory = mkdtempSync(join(tmpdir(), 'subs-telemetry-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    let clock = 10 * TELEMETRY_AGE_MS;
    const now = () => clock;
    return { directory, now, tick: ms => { clock += ms; }, store: new SessionTelemetry(directory, now) };
}
const usage = { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 80 },
    completion_tokens_details: { reasoning_tokens: 15 } };
const event = (at, overrides = {}) => ({ at, outcome: 'retained', action: 'resume', reason: 'shared_session',
    laneId: A, conversationId: 'native-1', model: 'gemini-4-carbon-medium', effort: 'medium',
    workload: 'narrative', usage, requestBytes: 4000, responseBytes: 500, ...overrides });

test('INTEL-STORE-01 unknown counters stay unknown, valid zero is known, impossible splits are rejected', () => {
    assert.deepEqual(telemetryUsage(usage), { prompt: 100, cached: 80, fresh: 20, completion: 20, reasoning: 15, visible: 5 });
    assert.deepEqual(telemetryUsage({ prompt_tokens: 100, completion_tokens: 20 }), { prompt: 100, cached: null, fresh: null, completion: 20, reasoning: null, visible: null });
    assert.equal(telemetryUsage({ ...usage, prompt_tokens_details: { cached_tokens: 101 } }).fresh, null);
    assert.equal(telemetryUsage({ ...usage, completion_tokens_details: { reasoning_tokens: 21 } }).visible, null);
    assert.equal(telemetryUsage({ ...usage, prompt_tokens_details: { cached_tokens: 0 } }).fresh, 100);
});
test('INTEL-STORE-02 snapshot comparison counts exact UTF-8 bytes at matching positions only', () => {
    const input = [{ role: 'system', content: 'A\u00e9\u706b' }, { role: 'user', content: 'changed' }, { role: 'assistant', content: 'reply' }];
    const current = { messageHashes: ['same','new','moved'] }, previous = { messageHashes: ['same','moved','old'] };
    const measured = measureSnapshot(input, previous, current, JSON.stringify);
    assert.equal(measured.unchangedMessages, 1);
    assert.equal(measured.unchangedBytes, Buffer.byteLength(JSON.stringify(input[0]), 'utf8'));
    assert.equal(measured.messageBytes, input.reduce((n, m) => n + Buffer.byteLength(JSON.stringify(m)), 0));
    assert.equal(measured.roles.system, measured.unchangedBytes);
    assert.equal(Object.values(measured.roles).reduce((a,b) => a+b, 0), measured.messageBytes);
    assert.equal(measureSnapshot(input, null, current, JSON.stringify).unchangedBytes, null);
});
test('INTEL-STORE-03 journal is private, scope-local, restart-safe and bounded by event count and age', t => {
    const h = fixture(t);
    assert.equal(h.store.inspect(A).available, true);
    assert.equal(h.store.inspect(A).events.length, 0);
    for (let i = 0; i < TELEMETRY_EVENTS + 5; i++) {
        assert.equal(h.store.append(A, event(h.now(), { conversationId: 'native-' + i, prompt: 'secret prompt', error: 'secret error',
            reason: 'private failure details', workload: 'secret workload', fingerprint: 'secret runtime' })), true);
        h.tick(1);
    }
    assert.equal(h.store.append(B, event(h.now(), { conversationId: 'other' })), true);
    const restarted = new SessionTelemetry(h.directory, h.now);
    const history = restarted.inspect(A).events;
    assert.equal(history.length, TELEMETRY_EVENTS);
    assert.equal(history[0].conversationId, 'native-5');
    assert.equal(history.at(-1).conversationId, 'native-' + (TELEMETRY_EVENTS + 4));
    assert.equal(history[0].reason, 'other');
    assert.equal(history[0].workload, 'other');
    assert.equal(restarted.inspect(B).events.length, 1);
    assert.ok(!readFileSync(join(h.directory, A + '.json'), 'utf8').includes('secret'));
    if (process.platform !== 'win32') assert.equal(statSync(join(h.directory, A + '.json')).mode & 0o077, 0);
    h.tick(TELEMETRY_AGE_MS + 1);
    assert.deepEqual(restarted.inspect(A).events, []);
    assert.deepEqual(restarted.inspect(B).events, []);
});
test('INTEL-STORE-04 scope cap and failed/corrupt storage fail closed without throwing', t => {
    const h = fixture(t);
    for (let i = 0; i < TELEMETRY_SCOPES + 3; i++) {
        const scope = i.toString(16).padStart(64, '0');
        assert.equal(h.store.append(scope, event(h.now())), true);
    }
    assert.equal(readdirSync(h.directory).filter(n => n.endsWith('.json')).length, TELEMETRY_SCOPES);
    assert.equal(h.store.inspect((TELEMETRY_SCOPES + 2).toString(16).padStart(64, '0')).events.length, 1);
    writeFileSync(join(h.directory, A + '.json'), '{broken');
    assert.equal(h.store.inspect(A).available, false);
    assert.equal(h.store.append(A, event(h.now())), false);
    assert.equal(h.store.inspect('../escape').available, false);
    assert.equal(h.store.append('../escape', event(h.now())), false);
    const blocked = join(h.directory, 'not-a-directory');
    writeFileSync(blocked, 'file');
    assert.equal(new SessionTelemetry(blocked, h.now).append(A, event(h.now())), false);
});
