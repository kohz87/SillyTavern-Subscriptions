// Deliberately narrower than the legacy exact-history mode. An isolated
// narrative lane may append ONE plain text user message after the exact
// previous request and its delivered reply. All other changes rebuild.
// This is a local compatibility check, not evidence of mutable remote context.
import { planContextTransport } from './context-manifest.js';

const plainTextMessage=m=>!!m&&['system','user','assistant'].includes(m.role)
    &&typeof m.content==='string'&&Object.keys(m).every(key=>key==='role'||key==='content');

export function planExactNarrative(messages,previousContext) {
    const decision=planContextTransport(messages,{
        transport:'append-only',workload:'narrative',previousWorkload:'narrative',
        previousContext,hasPrevious:true,nativeReady:true,runtimeMatches:true,checkpointObserved:false,
    });
    if(decision.action!=='append')return decision;
    const delta=decision.messagesToSend;
    if(!messages.every(plainTextMessage)||delta.length!==1||delta[0].role!=='user'
        ||!delta[0].content.trim())return {action:'rebuild',reason:'non_plain_narrative_append',messagesToSend:messages};
    return decision;
}
