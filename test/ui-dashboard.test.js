import test from 'node:test';
import assert from 'node:assert/strict';
import { geminiSessionCards, geminiSessionRows, renderGeminiSession, renderGeminiBudgetPreview, geminiBudgetRows } from '../index.js';
import { auditContextBudget } from '../lib/gemini/context-budget.js';

const pool = { sessionPool: true, lanes: [
    { poolLane: true, model: 'gemini-4-carbon-medium', conversationId: 'carbon', state: 'ready', mode: 'shared',
        contextPolicy: 'partitioned-snapshot', lastWorkload: 'narrative', turnCount: 2, maxTurns: 32,
        submittedBytes: 120000, contextBudgetBytes: 720000, lastAction: 'resume', lastReason: 'partitioned_snapshot',
        lastUsage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 60 } } },
    { poolLane: true, model: 'gemini-4-hydrogen-low', conversationId: 'hydrogen', state: 'ready', mode: 'shared',
        contextPolicy: 'request-snapshot', lastWorkload: 'extension', lastUsage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 0 } } },
    { poolLane: true, model: 'unknown-telemetry', conversationId: 'unknown', state: 'ready', lastUsage: { prompt_tokens: 100 } },
] };

test('compact lane summaries preserve every diagnostic and never turn missing telemetry into zero', () => {
    const before = JSON.stringify(pool);
    const cards = geminiSessionCards(pool);
    assert.equal(cards.length, 3);
    assert.deepEqual(cards.map(c => c.cache), ['60.0%', '0.0%', 'Unavailable']);
    assert.deepEqual(cards.map(c => c.uncached), ['40', '100', 'Unavailable']);
    assert.equal(cards[0].workload, 'narrative');
    assert.equal(cards[0].reason, 'partitioned_snapshot');
    assert.equal(cards[0].limitBytes, 720000);
    assert.notEqual(cards[0].key, cards[1].key);
    const flat = Object.fromEntries(geminiSessionRows(pool));
    cards.forEach((card, i) => card.rows.forEach(([label, value]) => assert.equal(value, flat['Lane ' + (i + 1) + ' · ' + label])));
    assert.equal(JSON.stringify(pool), before);
    assert.deepEqual(geminiSessionCards(null), []);
    assert.equal(geminiSessionCards({ state: 'ready' })[0].title, 'Native conversation');
});

// Small DOM contract double for rendering tests; no browser, network or
// provider calls. Real CSS/theme behavior still requires a visual host check.
class Element {
    constructor(tag) { this.tag = tag; this.children = []; this.dataset = {}; this.attrs = {}; this.open = false; this._text = ''; this.classList = { add: (...names) => { this.className = [this.className, ...names].filter(Boolean).join(' '); } }; }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this._text = ''; this.children = nodes; }
    set textContent(value) { this._text = String(value); this.children = []; }
    get textContent() { return this._text + this.children.map(n => n.textContent).join(' '); }
    get firstElementChild() { return this.children[0]; }
    setAttribute(key,value) { this.attrs[key] = value; }
    addEventListener() {}
    querySelectorAll() { return []; }
}
const all = (root, predicate) => [...(predicate(root) ? [root] : []), ...root.children.flatMap(c => all(c, predicate))];
function withDom(fn) {
    const prior = globalThis.document;
    globalThis.document = { createElement: tag => new Element(tag), createDocumentFragment: () => new Element('fragment') };
    try { fn(); } finally { if (prior === undefined) delete globalThis.document; else globalThis.document = prior; }
}

test('session dashboard groups lanes, preserves expanded details by conversation ID and offers complete copy text', () => withDom(() => {
    const box = new Element('div');
    renderGeminiSession(box, pool, new Set(['lane:carbon']));
    const cards = all(box, n => n.className === 'st-subs-lane-card');
    assert.equal(cards.length, 3);
    const details = all(box, n => n.tag === 'details');
    assert.equal(details.find(n => n.dataset.subsDetailKey === 'lane:carbon').open, true);
    assert.equal(details.find(n => n.dataset.subsDetailKey === 'lane:hydrogen').open, false);
    assert.equal(all(box, n => n.tag === 'textarea')[0].value, geminiSessionRows(pool).map(([k,v]) => k + ': ' + v).join('\n'));
    assert.match(box.textContent, /partitioned_snapshot/);
}));

test('budget dashboard retains raw rows and shows actual single-request pressure rather than cumulative bytes', () => withDom(() => {
    const budget = auditContextBudget([{role:'system',content:'instructions'},{role:'user',content:'task'}]);
    const box = new Element('div');
    renderGeminiBudgetPreview(box,budget,{deltaBytes:0});
    const details = all(box, n => n.dataset.subsDetailKey === 'budget-details')[0];
    assert.equal(details.open,false);
    for (const [label,value] of geminiBudgetRows(budget,0)) {
        assert.ok(details.children.some(n => n.textContent === label + ' ' + value),label);
    }
    const gauge = all(box,n => n.tag === 'progress')[0];
    assert.equal(gauge.max,180000);
    assert.match(box.textContent,/Remaining input headroom/);
}));
