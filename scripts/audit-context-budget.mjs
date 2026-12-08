#!/usr/bin/env node
// Offline only. Never prints file paths, input text, hashes or credentials.
import { readFileSync } from 'node:fs';
import { auditBudgetCapture } from '../lib/gemini/context-budget-captures.js';
import { readMemoryBookExport, validateSourceComponents, projectMemoryGrowth } from '../lib/gemini/context-budget-monitor.js';
import { validateStableCoreCandidates, stableCorePresetCandidates, stableCoreLedgerCandidates } from '../lib/gemini/stable-core.js';
import { memoryBookComponents } from '../lib/gemini/component-sources.js';

const args=process.argv.slice(2);
if(!args.length||args.includes('--help')){
    console.log('Usage: node scripts/audit-context-budget.mjs [--memorybook export.json] [--components components.json] [--growth-bytes N] [--messages-per-summary N] [--stable-core components.json | --stable-preset preset.json --static-ids id,id | --stable-ledger --static-ids id,id] capture.json [capture.har ...]');
    console.log('Read-only reports. Optional source text matches are not proof of origin; growth scenarios are hypothetical. Stable-core projection is not a runtime policy.');
    process.exit(args.length?0:2);
}
const paths=[],components=[];
let memorybookInventory=null,bytesPerSummary,messagesPerSummary=10,explicitMessages=false;
let stableCore=null,stablePreset=null,staticIds=null,bookDoc=null,useStableLedger=false;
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
        if(arg==='--stable-ledger'){
            if(seen.has(arg))throw new Error('Duplicate option');
            seen.add(arg);useStableLedger=true;continue;
        }
        if(seen.has(arg)||i+1>=args.length)throw new Error('Invalid option');
        seen.add(arg);
        const value=args[++i];
        if(arg==='--memorybook'){
            bookDoc=readJson(value);
            const book=readMemoryBookExport(bookDoc);
            memorybookInventory=book.inventory;components.push(...book.components);
        }else if(arg==='--components'){
            components.push(...validateSourceComponents(readJson(value).components));
        }else if(arg==='--stable-core')stableCore=validateStableCoreCandidates(readJson(value).components);
        else if(arg==='--stable-preset')stablePreset=readJson(value);
        else if(arg==='--static-ids')staticIds=value.split(',').map(v=>v.trim());
        else if(arg==='--growth-bytes')bytesPerSummary=integer(value);
        else if(arg==='--messages-per-summary'){messagesPerSummary=integer(value);explicitMessages=true;}
        else throw new Error('Unknown option');
    }
    if(!paths.length||explicitMessages&&bytesPerSummary===undefined)throw new Error('Missing capture or growth bytes');
    validateSourceComponents(components);
    if(useStableLedger){
        if(stablePreset!==null||stableCore!==null||staticIds===null||bookDoc!==null)throw new Error('Select the dry-run ledger alone');
    }else if(stablePreset!==null){
        if(stableCore!==null||staticIds===null)throw new Error('Select exactly one candidate source');
        stableCore=stableCorePresetCandidates(stablePreset,staticIds);
    }else if(staticIds!==null)throw new Error('Static IDs require a preset or ledger');
    if(stableCore!==null&&bookDoc!==null)stableCore=validateStableCoreCandidates([...stableCore,...memoryBookComponents(bookDoc,'offline-bound-book')]);
    if(bytesPerSummary!==undefined)projectMemoryGrowth(0,{bytesPerSummary,messagesPerSummary});
}catch{
    console.error(JSON.stringify({error:'invalid_options_or_source_export'}));
    process.exit(2);
}
const growth=bytesPerSummary===undefined?null:{bytesPerSummary,messagesPerSummary};
let failures=0;
for(const [index,path] of paths.entries()){
    try{
        const capture=readJson(path);
        const selected=useStableLedger?stableCoreLedgerCandidates(capture,staticIds):stableCore;
        const result=auditBudgetCapture(capture,{components,growth,stableCore:selected});
        if(useStableLedger)result.assembly='st-dry-run';
        console.log(JSON.stringify({capture:index+1,...result,...(memorybookInventory?{memorybookInventory}:{})}));
        if(!result.reports.length||result.unreadableRequests>0)failures++;
    }catch{
        console.error(JSON.stringify({capture:index+1,error:'unreadable_or_invalid_capture'}));
        failures++;
    }
}
if(failures)process.exitCode=1;
