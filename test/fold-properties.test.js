import test from 'node:test';
import assert from 'node:assert/strict';
import { fc, check } from './property-helpers.js';
import { foldConversationForAgy } from '../lib/gemini/fold.js';
import { partitionConversation, splitConversation, foldConversation } from '../lib/common/messages.js';
import { CHAT_AGENT_NAME, buildChatAgentMd } from '../lib/gemini/agy.js';
import { loadBaselineFold, loadBaselineMessageHelpers } from '../scripts/bench-fold.mjs';

const reference = loadBaselineFold({ optional: true });
const referenceMessages = loadBaselineMessageHelpers({ optional: true });
const sampleName = `${CHAT_AGENT_NAME}-000000-0000000000000-0000`;
const byteSize = (text) => Buffer.byteLength(text, 'utf8');
const text = fc.array(fc.constantFrom('x', ' ', '\n', '\r', '\t', '#', '文', 'é', '😀', '\u2028', '\ud800', '\udfff'), { maxLength: 100 }).map((parts) => parts.join(''));
const content = fc.oneof(text, text.map((t) => [{ type: 'text', text: t }]), fc.tuple(text, text).map(([a, b]) => [{ type: 'text', text: a }, { type: 'text', text: b }]));
const message = fc.record({ role: fc.constantFrom('system', 'developer', 'user', 'assistant', 'tool'), content });
const messages = fc.array(message, { minLength: 1, maxLength: 50 });
const limits = fc.record({ maxStdinBytes: fc.integer({ min: 128, max: 2500 }), spare: fc.integer({ min: 2048, max: 8192 }) })
    .map(({ maxStdinBytes, spare }) => ({ maxStdinBytes, maxTotalBytes: maxStdinBytes + spare }));

test('property: folded output is byte-for-byte equivalent to the historical implementation', {
    skip: reference ? false : `baseline git history unavailable (${sampleName})`,
}, () => {
    check(fc.property(messages, limits, fc.constantFrom('User', '人😀', '# Speaker', ' \t#\nSpeaker'), (input, limits, userLabel) => {
        const opts = { ...limits, userLabel };
        assert.deepEqual(foldConversationForAgy(input, opts), reference(input, opts));
    }), { numRuns: 800 });
});

test('property: every positive budget returns bounded output or rejects an impossible capacity', () => {
    check(fc.property(messages, fc.integer({ min: 1, max: 3000 }), fc.integer({ min: 1, max: 5000 }), (input, maxStdinBytes, maxTotalBytes) => {
        let folded;
        try { folded = foldConversationForAgy(input, { maxStdinBytes, maxTotalBytes }); }
        catch (error) { assert.equal(error.httpStatus, 413); return; }
        const agent = buildChatAgentMd({ name: folded.spilledToAgent ? sampleName : CHAT_AGENT_NAME, sections: folded.agentSections });
        assert.ok(byteSize(folded.prompt) <= maxStdinBytes);
        assert.ok(byteSize(agent) + byteSize(folded.prompt) <= maxTotalBytes);
    }));
});

test('property: actual native agent names are included in the exact combined byte budget', () => {
    check(fc.property(messages, text, fc.integer({ min: 1, max: 3000 }), fc.integer({ min: 1, max: 6000 }), (input, suffix, maxStdinBytes, maxTotalBytes) => {
        const agentName = `st-subscriptions-session-${suffix}`;
        let folded;
        try { folded = foldConversationForAgy(input, { agentName, maxStdinBytes, maxTotalBytes }); }
        catch (error) { assert.equal(error.httpStatus, 413); return; }
        const agent = buildChatAgentMd({ name: agentName, sections: folded.agentSections });
        assert.ok(byteSize(folded.prompt) <= maxStdinBytes);
        assert.ok(byteSize(agent) + byteSize(folded.prompt) <= maxTotalBytes);
    }));
    // Native names are seven bytes longer than the old spill-agent estimate.
    // Fill the old estimate exactly to demonstrate the otherwise silent overrun.
    const agentName = 'st-subscriptions-session-0000000000000000-000000000000';
    const maxStdinBytes = 128, maxTotalBytes = 3000;
    const user = { role: 'user', content: 'x' };
    const fixedBytes = byteSize(buildChatAgentMd({ name: sampleName, sections: [{ heading: 'System_Instructions', content: 'x' }] })) - 1
        + byteSize(foldConversation([user]));
    const input = [{ role: 'system', content: 'x'.repeat(maxTotalBytes - fixedBytes) }, user];
    const estimated = foldConversationForAgy(input, { maxStdinBytes, maxTotalBytes });
    assert.equal(byteSize(buildChatAgentMd({ name: agentName, sections: estimated.agentSections })) + byteSize(estimated.prompt), maxTotalBytes + 7);
    const actual = foldConversationForAgy(input, { agentName, maxStdinBytes, maxTotalBytes });
    assert.ok(byteSize(buildChatAgentMd({ name: agentName, sections: actual.agentSections })) + byteSize(actual.prompt) <= maxTotalBytes);
});

test('property: malformed budget overrides are rejected before folding', () => {
    const bad = fc.oneof(fc.integer({ max: 0 }), fc.constantFrom(NaN, Infinity, -Infinity, 1.5, '1000', null, {}, []));
    check(fc.property(bad, fc.constantFrom('maxStdinBytes', 'maxTotalBytes'), (value, key) => {
        assert.throws(() => foldConversationForAgy([{ role: 'user', content: 'x' }], { [key]: value }), (error) => error.httpStatus === 400);
    }));
    // Minimized counterexample: the old implementation silently returned 671
    // bytes despite a 100-byte total budget, without setting contextTruncated.
    assert.throws(() => foldConversationForAgy([{ role: 'user', content: 'x' }], { maxStdinBytes: 128, maxTotalBytes: 100 }), (error) => error.httpStatus === 413);
    for (const agentName of ['', ' \n\t', null, 12, {}, []]) {
        assert.throws(() => foldConversationForAgy([{ role: 'user', content: 'x' }], { agentName }), (error) => error.httpStatus === 400);
    }
});

test('property: Unicode, headings and multipart content obey stdin and combined byte budgets', () => {
    check(fc.property(messages, limits, (input, opts) => {
        const before = JSON.stringify(input);
        const folded = foldConversationForAgy(input, opts);
        const agent = buildChatAgentMd({ name: folded.spilledToAgent ? sampleName : CHAT_AGENT_NAME, sections: folded.agentSections });
        assert.ok(byteSize(folded.prompt) <= opts.maxStdinBytes);
        assert.ok(byteSize(agent) + byteSize(folded.prompt) <= opts.maxTotalBytes);
        assert.equal(JSON.stringify(input), before, 'folding must not mutate caller messages');
        assert.equal(folded.spilledToAgent, folded.agentSections.length > 0);
        if (folded.droppedHistoryTurns) assert.equal(folded.contextTruncated, true);
    }));
});

test('property: fitting prompts preserve the shared formatter exactly', () => {
    check(fc.property(messages, (input) => {
        const expected = foldConversation(input);
        const folded = foldConversationForAgy(input, { maxStdinBytes: 100000, maxTotalBytes: 200000 });
        assert.equal(folded.prompt, expected);
        assert.deepEqual(folded.agentSections, []);
        assert.equal(folded.contextTruncated, false);
    }));
});

test('property: batched adjacent user and system merges preserve historical text and image semantics', {
    skip: referenceMessages ? false : 'baseline message-helper git history unavailable',
}, () => {
    const part = fc.oneof(
        text.map((text) => ({ type: 'text', text })),
        fc.constantFrom('https://example.test/one.png', 'data:image/png;base64,YQ==').map((url) => ({ type: 'image_url', image_url: { url } })),
        fc.constant({ type: 'text', text: 12 }), fc.constant({ type: 'unknown', data: 'ignored' }), fc.constant(null),
    );
    const multipart = fc.oneof(text, fc.array(part, { maxLength: 8 }), fc.constant(null));
    const input = fc.array(fc.oneof(
        fc.record({ role: fc.constantFrom('user', 'user', 'system', 'developer', 'assistant', 'tool'), content: multipart }),
        fc.record({ role: fc.constant('user'), content: multipart, fromSystem: fc.boolean(), segments: fc.constant([{ text: 'caller-owned', fromSystem: true }]) }),
        fc.constant(null), fc.constant({ role: 12, content: 'ignored' }),
    ), { maxLength: 80 });
    const freeze = (value) => {
        if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
        Object.freeze(value);
        for (const child of Object.values(value)) freeze(child);
    };
    check(fc.property(input, (messages) => {
        freeze(messages);
        assert.deepEqual(partitionConversation(messages), referenceMessages.partitionConversation(messages));
        assert.deepEqual(splitConversation(messages), referenceMessages.splitConversation(messages));
        assert.equal(foldConversation(messages), referenceMessages.foldConversation(messages));
    }), { numRuns: 800 });
});

test('property: history trimming removes only a prefix and keeps the current turn at the end', () => {
    check(fc.property(
        fc.integer({ min: 1, max: 150 }), fc.integer({ min: 1, max: 500 }), limits,
        (count, width, opts) => {
            const input = [
                { role: 'system', content: '# Rules\nKeep chronological history.' },
                ...Array.from({ length: count }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `OLD_${i}_BEGIN ${'文'.repeat(width)} OLD_${i}_END` })),
                { role: 'user', content: 'LATEST_USER_TURN' },
            ];
            const folded = foldConversationForAgy(input, opts);
            const combined = folded.agentSections.map((s) => s.content).join('\n') + '\n' + folded.prompt;
            const kept = [...combined.matchAll(/OLD_(\d+)_BEGIN/g)].map((m) => Number(m[1]));
            if (kept.length) assert.deepEqual(kept, Array.from({ length: count - kept[0] }, (_, i) => i + kept[0]));
            assert.equal(new Set(kept).size, kept.length);
            assert.match(folded.prompt, /LATEST_USER_TURN/);
            assert.ok(combined.lastIndexOf('LATEST_USER_TURN') > combined.lastIndexOf('OLD_'));
        },
    ));
});
