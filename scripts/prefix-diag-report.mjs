#!/usr/bin/env node
// Reads .runtime/gemini-logs/prefix-diag.jsonl (written by lib/gemini/prefix-diag.js) and prints one
// line per request: turn kind, sizes, raw agy usage and, for main-chat turns, whether the request was a
// pure append of the previous one (B2-eligible) and what broke it. Structural data only.
// Usage: node scripts/prefix-diag-report.mjs [--since ISO] [--follow] [--detail]
import { readFileSync, existsSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const file = join(root, '.runtime', 'gemini-logs', 'prefix-diag.jsonl');
const args = process.argv.slice(2);
const since = args.includes('--since') ? Date.parse(args[args.indexOf('--since') + 1]) : 0;
const detail = args.includes('--detail');
const k = (n) => (n == null ? '-' : n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n));

function line(r) {
    const u = r.usage ?? {};
    const head = `${r.at.slice(11, 19)} ${r.turn.padEnd(10)} ${(r.chat ?? '-').slice(0, 6)} n=${r.n} ${k(r.bytes)}B lead=${k(r.leadBytes)}B tail=${k(r.tailBytes)}B | in=${k(u.input)} cached=${k(u.cached)} out=${k(u.output)} think=${k(u.thinking)}`;
    const b2 = r.b2 ? ` [B2 ${r.b2.action}:${r.b2.reason}${r.b2.action !== 'fresh' ? ' #' + r.b2.laneTurns : ''}${r.b2.stepOffset != null ? ' step+' + r.b2.stepOffset : ''}${r.b2.sizeCheck ? ` size ${r.b2.sizeCheck.actual}/${r.b2.sizeCheck.expected}${r.b2.sizeCheck.ok ? '' : ' MISMATCH'}` : ''}]` : '';
    if (!r.vsPrev) return head + b2;
    const v = r.vsPrev;
    let s = `${head}${b2} | +${v.agoS}s ${v.b2 ? 'B2-OK' : 'B2-NO ' + v.reasons.join(',')}`;
    if (detail && v.lead && v.lead.same === false && v.lead.chunks) {
        const c = v.lead.chunks;
        s += `\n    lead: ${k(v.lead.prevBytes)}B->${k(v.lead.bytes)}B first diff at byte ${v.lead.firstDiffAt}; sections removed ${c.removedCount} ${JSON.stringify(c.removed)} added ${c.addedCount} ${JSON.stringify(c.added)} [index, bytes]`;
    }
    if (detail && v.changed?.length) s += '\n    history: ' + v.changed.map((x) => `#${x.i} ${x.role} ${x.kind} ${x.delta}B${x.blockStripOnly ? ' (block strip)' : ''}`).join('; ');
    return s;
}

let seen = 0;
function dump() {
    if (!existsSync(file)) return;
    const rows = readFileSync(file, 'utf8').split('\n').filter(Boolean);
    for (const raw of rows.slice(seen)) {
        try { const r = JSON.parse(raw); if (Date.parse(r.at) >= since) console.log(line(r)); } catch { /* partial line */ }
    }
    seen = rows.length;
}
dump();
if (args.includes('--follow')) setInterval(dump, 2000);
