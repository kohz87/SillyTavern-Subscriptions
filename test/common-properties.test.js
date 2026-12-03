import test from 'node:test';
import assert from 'node:assert/strict';
import { fc, check } from './property-helpers.js';
import { StopScanner, extractStops } from '../lib/common/stops.js';
import { CompletionWriter } from '../lib/common/completion.js';
import { onAbort, abortError, isAbortError } from '../lib/common/abort.js';
import { foldConversation, splitConversation } from '../lib/common/messages.js';
import { launchSpec } from '../lib/common/exec.js';

const textArb = fc.array(fc.constantFrom('a', 'b', 'c', 'x', ' ', '\n', 'é', '🙂', '𐐀'), { maxLength: 70 }).map((x) => x.join(''));
const wordArb = fc.array(fc.constantFrom('a', 'b', 'c', 'x'), { minLength: 1, maxLength: 25 }).map((x) => x.join(''));
const stopArb = fc.array(fc.constantFrom('a', 'b', 'c', '\n', '🙂'), { minLength: 1, maxLength: 8 }).map((x) => x.join(''));
const stopsArb = fc.array(stopArb, { maxLength: 8 });
const cutsArb = fc.array(fc.nat({ max: 400 }), { maxLength: 35 });

// Deliberately cuts UTF-16 pairs as well as words and stop sequences. The
// oracle sees one whole string and knows nothing about the scanner algorithm.
function chunks(text, cuts) {
    const offsets = [0, ...cuts.map((n) => n % (text.length + 1)), text.length].sort((a, b) => a - b);
    return offsets.slice(1).map((end, i) => text.slice(offsets[i], end));
}

function stoppedPrefix(text, stops) {
    const hits = stops.map((stop) => text.indexOf(stop)).filter((i) => i >= 0);
    const end = hits.length ? Math.min(...hits) : text.length;
    return { text: text.slice(0, end), matched: hits.length > 0 };
}

function response() {
    const out = { chunks: [], headers: {}, payload: null, ends: 0, badWrites: 0 };
    const res = {
        out, writableEnded: false, destroyed: false, headersSent: false, statusCode: 200,
        guard() { if (this.writableEnded || this.destroyed) { out.badWrites++; throw new Error('write after close'); } },
        setHeader(k, v) { this.guard(); out.headers[k] = v; },
        flushHeaders() { this.guard(); this.headersSent = true; },
        write(s) { this.guard(); out.chunks.push(s); this.headersSent = true; return true; },
        end(s) { this.guard(); if (s !== undefined) out.chunks.push(s); out.ends++; this.writableEnded = true; },
        status(code) { this.guard(); this.statusCode = code; return this; },
        json(payload) { this.guard(); out.payload = payload; this.end(); },
    };
    return res;
}

function streamPayloads(res) {
    return res.out.chunks.join('').split('\n\n').filter((line) => line.startsWith('data: ') && line !== 'data: [DONE]').map((line) => JSON.parse(line.slice(6)));
}

test('property: stop output equals the earliest whole-string match for every chunk partition', () => {
    check(fc.property(textArb, stopsArb, cutsArb, (text, stops, cuts) => {
        const scanner = new StopScanner(stops);
        let output = '';
        for (const chunk of chunks(text, cuts)) output += scanner.feed(chunk).emit;
        output += scanner.flush();
        const expected = stoppedPrefix(text, stops);
        assert.equal(output, expected.text);
        assert.equal(scanner.matched, expected.matched);
        assert.equal(scanner.flush(), '');
        if (expected.matched) assert.deepEqual(scanner.feed('must never escape'), { emit: '', matched: true });
    }), { examples: [['abc', ['abc', 'b'], [1, 2]], ['ab', ['abc', 'b'], [1]], ['🙂abc', ['🙂a', 'a'], [1, 2, 3]]] });
});

test('property: unresolved stop lookahead holds fewer than the longest stop UTF-16 units', () => {
    check(fc.property(textArb, stopsArb, cutsArb, (text, stops, cuts) => {
        const scanner = new StopScanner(stops);
        const bound = Math.max(1, ...stops.map((s) => s.length)) - 1;
        let read = 0;
        let emitted = 0;
        for (const chunk of chunks(text, cuts)) {
            read += chunk.length;
            const result = scanner.feed(chunk);
            emitted += result.emit.length;
            if (!result.matched) assert.ok(read - emitted <= bound);
        }
    }));
});

test('property: stop normalization preserves valid input order, is bounded and idempotent', () => {
    const values = fc.array(fc.oneof(textArb, fc.integer(), fc.constant(null), fc.constant(false)), { maxLength: 50 });
    check(fc.property(values, (stop) => {
        const result = extractStops({ stop });
        assert.ok(result.length <= 16);
        assert.ok(result.every((s) => typeof s === 'string' && s.length > 0));
        assert.deepEqual(result, stop.filter((s) => typeof s === 'string' && s.length > 0).slice(0, 16));
        assert.deepEqual(extractStops({ stop: result }), result);
        for (const s of result) assert.deepEqual(extractStops({ stop: s }), [s]);
    }));
});

test('property: JSON and SSE completion text agree with the stop oracle, including EOF', () => {
    check(fc.property(textArb, stopsArb, cutsArb, (text, stops, cuts) => {
        const expected = stoppedPrefix(text, stops);
        for (const stream of [false, true]) {
            const res = response();
            const writer = new CompletionWriter({ res, stream, model: 'test-model', stops });
            for (const chunk of chunks(text, cuts)) writer.pushText(chunk);
            writer.flushTail();
            assert.equal(writer.stopMatched, expected.matched);
            writer.finish();
            assert.equal(writer.text, expected.text);
            if (stream) {
                const events = streamPayloads(res);
                assert.equal(events.map((event) => event.choices?.[0]?.delta?.content ?? '').join(''), expected.text);
                assert.equal(events.filter((event) => event.choices?.[0]?.finish_reason !== null).length, 1);
                assert.equal(res.out.chunks.filter((s) => s === 'data: [DONE]\n\n').length, 1);
            } else assert.equal(res.out.payload.choices[0].message.content, expected.text);
            assert.equal(res.out.ends, 1);
            assert.equal(res.out.badWrites, 0);
        }
    }), { examples: [['abc', ['abc', 'b'], [1, 2]], ['ab', ['abc', 'b'], [1]]] });
});

test('property: decorated prefill echoes strip once at word boundaries under arbitrary chunking', () => {
    check(fc.property(wordArb, textArb, cutsArb, fc.constantFrom('', '*', '"', ' _“'), fc.boolean(), (prefill, suffix, cuts, decoration, upper) => {
        const writer = new CompletionWriter({ res: response(), stream: false, model: 'm' });
        writer.setPrefill(`${decoration}${prefill}`);
        const continuation = ` ${suffix}`;
        const echo = decoration + (upper ? prefill.toUpperCase() : prefill) + continuation;
        for (const chunk of chunks(echo, cuts)) writer.pushText(chunk);
        writer.flushTail();
        assert.equal(writer.text, continuation);
        assert.equal(writer.strippedPrefill, true);
    }));
});

test('property: a prefill that is only the beginning of a longer word is preserved', () => {
    check(fc.property(wordArb, wordArb, cutsArb, (prefill, suffix, cuts) => {
        const writer = new CompletionWriter({ res: response(), stream: false, model: 'm' });
        writer.setPrefill(prefill);
        for (const chunk of chunks(prefill + suffix, cuts)) writer.pushText(chunk);
        writer.flushTail();
        assert.equal(writer.text, prefill + suffix);
        assert.equal(writer.strippedPrefill, false);
    }));
});

test('property: Unicode word boundaries preserve astral letters even when a surrogate pair is split', () => {
    check(fc.property(wordArb, fc.constantFrom('𝔄', '𝔞', '𐐀', '𐐨', '𝟘'), fc.constantFrom('before', 'after'), cutsArb, (word, letter, placement, cuts) => {
        const prefill = placement === 'before' ? letter : word;
        const text = placement === 'before' ? letter + word : word + letter;
        const writer = new CompletionWriter({ res: response(), stream: false, model: 'm' });
        writer.setPrefill(prefill);
        for (const chunk of chunks(text, [...cuts, prefill.length + 1])) writer.pushText(chunk);
        writer.flushTail();
        assert.equal(writer.text, text);
        assert.equal(writer.strippedPrefill, false);
    }), { examples: [['The', '𝔞', 'after', []], ['bc', '𝔄', 'before', []]] });
});

test('property: a genuine continuation survives a shared prefill prefix and arbitrary splits', () => {
    check(fc.property(wordArb, textArb, cutsArb, (word, rest, cuts) => {
        const writer = new CompletionWriter({ res: response(), stream: false, model: 'm' });
        writer.setPrefill(`AA${word}`);
        const text = `AAZ${rest}`;
        for (const chunk of chunks(text, cuts)) writer.pushText(chunk);
        writer.flushTail();
        assert.equal(writer.text, text);
        assert.equal(writer.strippedPrefill, false);
    }));
});

test('property: a stop inside an incomplete prefill still sets the stop flag at EOF', () => {
    check(fc.property(wordArb, cutsArb, (prefix, cuts) => {
        const writer = new CompletionWriter({ res: response(), stream: false, model: 'm', stops: [prefix] });
        writer.setPrefill(`${prefix}Z`);
        for (const chunk of chunks(prefix, cuts)) writer.pushText(chunk);
        writer.flushTail();
        assert.equal(writer.text, '');
        assert.equal(writer.stopMatched, true);
        assert.equal(writer.finishReason, 'stop');
    }), { examples: [['foo', []]] });
});

test('property: complete reasoning blocks do not duplicate preceding deltas and hidden reasoning stays hidden', () => {
    check(fc.property(wordArb, cutsArb, fc.boolean(), (reasoning, cuts, showReasoning) => {
        const res = response();
        const writer = new CompletionWriter({ res, stream: true, model: 'm', showReasoning });
        for (const chunk of chunks(reasoning, cuts)) writer.pushReasoning(chunk);
        writer.pushReasoning(reasoning, { isDelta: false });
        writer.finish();
        const expected = showReasoning ? reasoning : '';
        assert.equal(writer.reasoning, expected);
        assert.equal(streamPayloads(res).map((event) => event.choices?.[0]?.delta?.reasoning_content ?? '').join(''), expected);
    }));
});

test('property: completion terminal states absorb all subsequent writes and repeated completion', () => {
    check(fc.property(fc.boolean(), fc.constantFrom('finish', 'fail', 'disconnect', 'ended'), fc.array(fc.constantFrom('text', 'reasoning', 'flush', 'finish', 'fail', 'heartbeat'), { maxLength: 35 }), (stream, terminal, actions) => {
        const res = response();
        const writer = new CompletionWriter({ res, stream, model: 'm' });
        writer.pushText('before');
        if (terminal === 'disconnect') res.destroyed = true;
        else if (terminal === 'ended') res.writableEnded = true;
        else if (terminal === 'finish') writer.finish();
        else writer.fail(new Error('failed'));
        const before = JSON.stringify(res.out);
        for (const action of actions) {
            if (action === 'text') writer.pushText('after');
            if (action === 'reasoning') writer.pushReasoning('after');
            if (action === 'flush') writer.flushTail();
            if (action === 'finish') writer.finish();
            if (action === 'fail') writer.fail(new Error('again'));
            if (action === 'heartbeat') writer.startHeartbeat();
        }
        writer.finish();
        assert.equal(JSON.stringify(res.out), before);
        assert.equal(res.out.badWrites, 0);
    }));
});

test('property: HTTP reason phrases are bounded printable ASCII while JSON keeps the full error', () => {
    check(fc.property(fc.string({ maxLength: 600 }), fc.constantFrom(400, 401, 403, 422, 429, 500, 502, 504), (message, status) => {
        const res = response();
        const writer = new CompletionWriter({ res, stream: false, model: 'm' });
        writer.fail(new Error(message), { status });
        assert.equal(res.out.payload.error.message, message);
        assert.equal(res.statusCode, status);
        assert.ok(/^[\x20-\x7e]{0,300}$/.test(res.statusMessage ?? ''));
        assert.equal(res.out.badWrites, 0);
    }), { examples: [['bad\r\nInjected: value ☃ \u0000'.repeat(40), 400]] });
});

test('property: abort subscriptions fire at most once and unsubscribe also cancels queued pre-aborts', async () => {
    await check(fc.asyncProperty(fc.boolean(), fc.boolean(), fc.nat({ max: 10 }), async (preAborted, unsubscribe, repeats) => {
        const controller = new AbortController();
        if (preAborted) controller.abort();
        let calls = 0;
        const off = onAbort(controller.signal, () => calls++);
        if (unsubscribe) off();
        for (let i = 0; i <= repeats; i++) controller.abort();
        await Promise.resolve();
        assert.equal(calls, unsubscribe ? 0 : 1);
        off();
        assert.ok(isAbortError(abortError('cancel')));
        assert.equal(isAbortError(new Error('cancel')), false);
    }));
});

test('property: post-history instructions precede the actual final user turn', () => {
    check(fc.property(textArb, textArb, fc.array(textArb, { minLength: 1, maxLength: 6 }), (history, current, notes) => {
        const user = `CURRENT_BEGIN${current}CURRENT_END`;
        const messages = [{ role: 'system', content: 'SYSTEM_SENTINEL' }, { role: 'user', content: `HISTORY${history}` }, { role: 'assistant', content: 'ASSISTANT_SENTINEL' }, { role: 'user', content: user }, ...notes.map((note, i) => ({ role: 'system', content: `NOTE_${i}_${note}_END` }))];
        const folded = foldConversation(messages, { includeSystem: true });
        const finalUser = folded.indexOf(`User: ${user}`);
        assert.ok(finalUser >= 0);
        for (let i = 0; i < notes.length; i++) assert.ok(folded.indexOf(`NOTE_${i}_`) < finalUser);
        assert.ok(finalUser < folded.indexOf('Reply as Assistant only'));
        assert.equal(splitConversation(messages).prefill, null);
    }));
});

test('property: Continue keeps the real assistant turn and trailing system jobs stay instructions', () => {
    check(fc.property(wordArb, textArb, (assistant, instruction) => {
        const messages = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: assistant }];
        const continued = splitConversation(messages);
        assert.equal(continued.prefill, assistant);
        assert.ok(continued.history.some((message) => message.role === 'assistant' && message.content === assistant));
        const job = splitConversation([...messages, { role: 'system', content: `JOB${instruction}` }]);
        assert.equal(job.prefill, null);
        assert.ok(job.current.includes(`JOB${instruction}`));
        assert.ok(!job.current.includes('[Continue your last message'));
    }));
});

test('property: JavaScript CLI paths with shell metacharacters remain a single literal argv item', () => {
    check(fc.property(fc.array(fc.constantFrom('a', ' ', ';', '&', '|', '$', '`', '(', ')', '"', "'", '🙂'), { maxLength: 60 }).map((xs) => xs.join('')), (name) => {
        const path = `/fixture/${name}.js`;
        const launch = launchSpec(path, 'property');
        assert.equal(launch.command, process.execPath);
        assert.deepEqual(launch.args, [path]);
        assert.ok(!launch.shell);
    }));
});
