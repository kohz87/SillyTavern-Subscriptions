// Local capture parsing: inspect only Gemini chat request bodies.
import { auditContextBudget } from './context-budget.js';

function isGemini(request) {
    const provider=request?.subscriptions?.provider;
    if(typeof provider==='string') return provider.toLowerCase()==='gemini';
    return typeof request?.model==='string' && /^(?:google\/)?gemini[-.]/i.test(request.model);
}
const workload = value => value==='narrative'||value==='chat' ? 'narrative'
    : value==='extension' ? 'extension' : typeof value==='string'&&value!=='unspecified' ? 'other' : 'unknown';

function report(request,descriptors,workloadHint) {
    return {
        workload:workload(workloadHint ?? request.subscriptions?.gemini?.workload ?? request.gemini_subscription?.workload),
        ...auditContextBudget(request.messages,{descriptors}),
    };
}

/**
 * Accept a saved JSON request, {request,descriptors,workload}, or a browser HAR.
 * Never inspect HAR response content, authorization headers, or URLs beyond
 * checking the endpoint path. Do not parse arbitrary YAML or infer its labels.
 */
export function auditBudgetCapture(capture) {
    if(Array.isArray(capture?.log?.entries)) {
        const reports=[];
        let skipped=0, unreadable=0;
        for (const [entryIndex,entry] of capture.log.entries.entries()) {
            const r=entry?.request;
            if(r?.method!=='POST'||typeof r.url!=='string') continue;
            let path;
            try {path=new URL(r.url).pathname;} catch {continue;}
            if(!['/api/backends/chat-completions/generate','/v1/chat/completions','/gemini/v1/chat/completions'].includes(path)) continue;
            try {
                if(typeof r.postData?.text!=='string') {unreadable++;continue;}
                const body=JSON.parse(r.postData.text);
                if(!isGemini(body)) {skipped++;continue;}
                reports.push({entryIndex,...report(body,null)});
            } catch {unreadable++;}
        }
        return {source:'har',reports,skippedNonGemini:skipped,unreadableRequests:unreadable};
    }
    const request=capture?.request??capture;
    if(!isGemini(request)) throw new Error('Expected a Gemini request.');
    return {source:'json',reports:[report(request,capture?.descriptors??null,capture?.workload)],skippedNonGemini:0,unreadableRequests:0};
}
