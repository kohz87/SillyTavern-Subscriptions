#!/usr/bin/env node
// Offline only. Never prints file paths, input text, hashes or credentials.
import { readFileSync } from 'node:fs';
import { auditBudgetCapture } from '../lib/gemini/context-budget-captures.js';
import { readMemoryBookExport, validateSourceComponents, projectMemoryGrowth } from '../lib/gemini/context-budget-monitor.js';

const args=process.argv.slice(2);
if(!args.length||args.includes('--help')){
    console.log('Usage: node scripts/audit-context-budget.mjs [--memorybook export.json] [--components components.json] [--growth-bytes N] [--messages-per-summary N] capture.json [capture.har ...]');
    console.log('Read-only reports. Optional source text matches are not proof of origin; growth scenarios are hypothetical.');
    process.exit(args.length?0:2);
}
const paths=[],components=[];
let memorybookInventory=null,bytesPerSummary,messagesPerSummary=10,explicitMessages=false;
const readJson=path=>JSON.parse(readFileSync(path,'utf8'));
const integer=value=>{
    if(!/^\d+$/.test(value??'')||!Number.isSafeInteger(Number(value)))throw new Error('Invalid integer');
    return Number(value);
};
try{
    const seen=new Set();
    for(let i=0;i<args.length;i++){
        const arg=args[i];
        if(!arg.startsWith('--')){paths.push(arg);continue;}
        if(seen.has(arg)||i+1>=args.length)throw new Error('Invalid option');
        seen.add(arg);
        const value=args[++i];
        if(arg==='--memorybook'){
            const book=readMemoryBookExport(readJson(value));
            memorybookInventory=book.inventory;components.push(...book.components);
        }else if(arg==='--components'){
            components.push(...validateSourceComponents(readJson(value).components));
        }else if(arg==='--growth-bytes')bytesPerSummary=integer(value);
        else if(arg==='--messages-per-summary'){messagesPerSummary=integer(value);explicitMessages=true;}
        else throw new Error('Unknown option');
    }
    if(!paths.length||explicitMessages&&bytesPerSummary===undefined)throw new Error('Missing capture or growth bytes');
    validateSourceComponents(components);
    if(bytesPerSummary!==undefined)projectMemoryGrowth(0,{bytesPerSummary,messagesPerSummary});
}catch{
    console.error(JSON.stringify({error:'invalid_options_or_source_export'}));
    process.exit(2);
}
const growth=bytesPerSummary===undefined?null:{bytesPerSummary,messagesPerSummary};
let failures=0;
for(const [index,path] of paths.entries()){
    try{
        const result=auditBudgetCapture(readJson(path),{components,growth});
        console.log(JSON.stringify({capture:index+1,...result,...(memorybookInventory?{memorybookInventory}:{})}));
        if(!result.reports.length||result.unreadableRequests>0)failures++;
    }catch{
        console.error(JSON.stringify({capture:index+1,error:'unreadable_or_invalid_capture'}));
        failures++;
    }
}
if(failures)process.exitCode=1;
