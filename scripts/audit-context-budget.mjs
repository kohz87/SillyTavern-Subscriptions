#!/usr/bin/env node
// Offline only. Never prints file paths, input text, hashes or credentials.
import { readFileSync } from 'node:fs';
import { auditBudgetCapture } from '../lib/gemini/context-budget-captures.js';

const paths=process.argv.slice(2);
if(!paths.length || paths.includes('--help')) {
    console.log('Usage: node scripts/audit-context-budget.mjs capture.json [capture.har ...]');
    console.log('Read-only Gemini request budget report; no provider calls or file writes.');
    process.exit(paths.length ? 0 : 2);
}
let failures=0;
for(const [index,path] of paths.entries()) {
    try {
        const result=auditBudgetCapture(JSON.parse(readFileSync(path,'utf8')));
        console.log(JSON.stringify({capture:index+1,...result}));
        if(!result.reports.length || result.unreadableRequests>0) failures++;
    } catch {
        console.error(JSON.stringify({capture:index+1,error:'unreadable_or_invalid_capture'}));
        failures++;
    }
}
if(failures) process.exitCode=1;
