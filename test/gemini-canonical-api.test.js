// Local HTTP only. No provider credentials or real inference calls.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { runGeminiChat } from '../lib/gemini/chat.js';
import { CompletionWriter } from '../lib/common/completion.js';
import { extractRequestSettings } from '../lib/settings.js';

function writerFor(stream = false) {
    const res = {
        writableEnded:false, destroyed:false, statusCode:200, body:null, chunks:[],
        setHeader(){}, flushHeaders(){},
        write(value){ this.chunks.push(String(value)); return true; },
        end(){ this.writableEnded=true; },
        status(code){ this.statusCode=code; return this; },
        json(body){ this.body=body; this.writableEnded=true; },
    };
    return { res, writer:new CompletionWriter({res,stream,model:'gemini-4-hydrogen-low'}) };
}
const settingsFor = backend => extractRequestSettings({
    subscriptions:{gemini:{backend,canonical_context:true}},
});

test('explicit canonical API forwards each full ordered request once, including >180KB and changes', async () => {
    const seen = [];
    const sockets = new Set();
    const server = http.createServer(async (req,res) => {
        const pieces = [];
        for await (const piece of req) pieces.push(piece);
        seen.push(JSON.parse(Buffer.concat(pieces).toString('utf8')));
        res.writeHead(200,{'Content-Type':'application/json'});
        res.end(JSON.stringify({choices:[{message:{content:'reply'},finish_reason:'stop'}]}));
    });
    server.on('connection',s=>{sockets.add(s);s.on('close',()=>sockets.delete(s));});
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
    const env = {ST_SUBSCRIPTIONS_GEMINI_API_KEY:'local-test-key', ST_SUBSCRIPTIONS_GEMINI_BASE_URL:'http://127.0.0.1:'+server.address().port+'/v1'};
    const before = Object.fromEntries(Object.keys(env).map(k=>[k,process.env[k]]));
    Object.assign(process.env,env);
    try {
        const preset = {role:'system',content:'世界'.repeat(40000)};
        const a = [preset,{role:'system',content:'state A'},{role:'user',content:'history'},{role:'assistant',content:'previous reply'},{role:'system',content:'post A'},{role:'user',content:'current'}];
        const b = [preset,{role:'system',content:'state B'},{role:'user',content:''},{role:'system',content:'post B'},{role:'user',content:'next'}];
        for (const messages of [a,b]) {
            assert.ok(Buffer.byteLength(JSON.stringify(messages),'utf8')>180000);
            const out = writerFor();
            await runGeminiChat({req:null,messages,model:'gemini-4-hydrogen-low',settings:settingsFor('api'),writer:out.writer});
            assert.equal(out.res.statusCode,200);
            assert.equal(out.writer.text,'reply');
        }
        assert.equal(seen.length,2);
        assert.deepEqual(seen[0].messages,a);
        assert.deepEqual(seen[1].messages,b);
        assert.ok(!JSON.stringify(seen[1].messages).includes('state A'));
        const ac=new AbortController();
        ac.abort();
        const cancelled=writerFor();
        await runGeminiChat({req:null,messages:a,model:'gemini-4-hydrogen-low',settings:settingsFor('api'),writer:cancelled.writer,signal:ac.signal});
        assert.equal(seen.length,2);
    } finally {
        for(const [k,v] of Object.entries(before)){if(v===undefined)delete process.env[k];else process.env[k]=v;}
        for(const s of sockets)s.destroy();
        await new Promise(resolve=>server.close(resolve));
    }
});

test('canonical context never falls back from subscription or auto to a paid API',async()=>{
    for(const backend of ['subscription','auto']){
        const out=writerFor();
        await runGeminiChat({req:null,messages:[{role:'user',content:'hi'}],model:'gemini-4-hydrogen-low',settings:settingsFor(backend),writer:out.writer});
        assert.equal(out.res.statusCode,400);
        assert.match(out.res.body.error.message,/explicit API backend/);
    }
    assert.equal(settingsFor('api').gemini.canonicalContext,true);
    assert.equal(extractRequestSettings({}).gemini.canonicalContext,undefined);
});
