// Same-origin SillyTavern route only. No provider, session manager, or
// filesystem operations; no prompt text is returned or logged.
import { auditContextBudget } from './context-budget.js';

export const CONTEXT_PREVIEW_MAX_BYTES = 1024 * 1024;

export function handleGeminiContextPreview(req,res) {
    res.setHeader('Cache-Control','no-store');
    const error=(status,code)=>res.status(status).json({error:{code,message:'Context preview unavailable.'}});
    try {
        const body=req.body;
        if(!body||typeof body!=='object'||Array.isArray(body)
            ||Object.keys(body).some(k=>k!=='messages'&&k!=='partitionedSnapshot')
            ||(body.partitionedSnapshot!==undefined&&typeof body.partitionedSnapshot!=='boolean')
            ||!Array.isArray(body.messages))return error(400,'invalid_context_preview');
        if(Buffer.byteLength(JSON.stringify(body),'utf8')>CONTEXT_PREVIEW_MAX_BYTES)return error(413,'context_preview_too_large');
        return res.json({budget:auditContextBudget(body.messages,{partitionedSnapshot:body.partitionedSnapshot===true})});
    }catch{
        return error(400,'invalid_context_preview');
    }
}
