#!/usr/bin/env node
// End-to-end acceptance through an isolated, real Subscriptions HTTP handler.
// No calls by default. One explicitly authorized direct API generation only.
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import { performance } from 'node:perf_hooks';

const args = process.argv.slice(2);
const live = args[0] === '--live';
const model = args[1] ?? 'gemini-4-hydrogen';
if (!live || args.length > 2 || !/^gemini-[a-z0-9.-]+$/i.test(model)) {
    console.log('Usage: GEMINI_API_KEY=<key> node scripts/live-canonical-probe.mjs --live [gemini-model]');
    console.log('One direct API generation may be billed. No subscription access, no automatic fallback.');
    process.exit(live ? 2 : 0);
}
const apiKey = process.env.GEMINI_API_KEY?.trim();
if (!apiKey) {
    console.error('Explicit GEMINI_API_KEY is required; no request was sent.');
    process.exit(2);
}
// Select only the official direct endpoint and the explicitly supplied key.
// Changes affect this disposable script process, not the installed server.
process.env.ST_SUBSCRIPTIONS_GEMINI_API_KEY = apiKey;
process.env.ST_SUBSCRIPTIONS_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai';
const { buildApp } = await import('../lib/listener.js');
const auth = randomBytes(32).toString('hex');
const app = buildApp({bindHost:'127.0.0.1'});
const sockets = new Set();
const server = http.createServer((req,res) => {
    if (req.headers['x-probe-token'] !== auth) {
        res.writeHead(403);res.end();return;
    }
    app(req,res);
});
server.on('connection',socket=>{sockets.add(socket);socket.on('close',()=>sockets.delete(socket));});

const values = Array.from({length:3},()=>randomBytes(12).toString('hex'));
const records = Array.from({length:4000},(_,i)=>
    'Record '+String(i+1).padStart(5,'0')+': The archive contains a neutral sample of paper, stone, glass, and wood. No external action is needed.');
const [first,middle,last] = values;
const messages = [
    {role:'system',content:'This is a synthetic context integrity test. Return exactly the three marker values requested by the final message, separated by commas. Do not include any other text.'},
    {role:'user',content:['START_MARKER='+first,...records.slice(0,2000),'MIDDLE_MARKER='+middle,...records.slice(2000),'END_MARKER='+last].join('\n')},
    {role:'user',content:'Return the values of START_MARKER,MIDDLE_MARKER,END_MARKER in that order, separated by commas.'},
];
const request = {
    model,messages,stream:false,max_tokens:1024,
    subscriptions:{provider:'gemini',show_reasoning:false,gemini:{backend:'api',canonical_context:true}},
};
const byteCount = Buffer.byteLength(JSON.stringify(messages),'utf8');
let result;
try {
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    const start = performance.now();
    const response = await fetch('http://127.0.0.1:'+server.address().port+'/gemini/v1/chat/completions',{
        method:'POST',headers:{'Content-Type':'application/json','X-Probe-Token':auth},
        body:JSON.stringify(request),signal:AbortSignal.timeout(310000),
    });
    const body = await response.json();
    const promptTokens = body.usage?.prompt_tokens;
    const cachedTokens = body.usage?.prompt_tokens_details?.cached_tokens;
    const content = body.choices?.[0]?.message?.content;
    const markersExact = typeof content === 'string' && content.trim() === values.join(',');
    const enough = Number.isSafeInteger(promptTokens) && promptTokens >= 40000;
    result = {
        httpStatus:response.status,model,canonicalBytes:byteCount,
        promptTokens:promptTokens ?? null,cachedTokens:cachedTokens ?? null,
        completionTokens:body.usage?.completion_tokens ?? null,
        markersExact,finishReason:body.choices?.[0]?.finish_reason ?? null,
        elapsedMs:Math.round(performance.now()-start),
        pass:response.ok && markersExact && enough,
    };
    console.log(JSON.stringify(result,null,2));
    if (!result.pass) process.exitCode=1;
} catch(error) {
    // Do not echo response bodies, prompts or credentials.
    console.error(JSON.stringify({pass:false,errorType:error?.name ?? 'Error',canonicalBytes:byteCount}));
    process.exitCode=1;
} finally {
    for(const socket of sockets) socket.destroy();
    if(server.listening) await new Promise(resolve=>server.close(resolve));
}
