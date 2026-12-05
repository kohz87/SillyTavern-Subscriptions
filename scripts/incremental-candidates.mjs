#!/usr/bin/env node
// Run locally. Without --preview, prints only indices, scope, hashes and sizes.
import { readFileSync } from 'node:fs';
import { listIncrementalCandidates } from '../lib/gemini/incremental-context.js';
const args = process.argv.slice(2);
const inputPath = args[0];
if (!inputPath || inputPath.startsWith('--')) {
    console.error('Usage: node scripts/incremental-candidates.mjs messages.json [--current-text-file action.txt] [--preview]');
    process.exit(2);
}
const anchorIndex = args.indexOf('--current-text-file');
if (anchorIndex >= 0 && !args[anchorIndex+1]) throw new Error('Missing current-text file');
const doc = JSON.parse(readFileSync(inputPath, 'utf8'));
const messages = Array.isArray(doc) ? doc : doc.messages;
const candidates = listIncrementalCandidates(messages, {
    protectedCurrentText: anchorIndex < 0 ? null : readFileSync(args[anchorIndex+1], 'utf8'), preview: args.includes('--preview'),
});
if (!candidates) { console.error('Unsupported message structure; Incremental will use a snapshot.'); process.exit(1); }
console.log(JSON.stringify(candidates,null,2));
