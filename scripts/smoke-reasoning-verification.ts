/** Verify the production probe API with the sole model authorized for live tests. */
import { OpenAITranslationProvider } from "../src/translation/openaiProvider";
import type { ThinkingDiagnostics } from "../src/translation/types";
const MODEL="deepseek-ai/DeepSeek-V3.2";
const ENDPOINT="https://api.siliconflow.cn/v1/chat/completions";
async function main(): Promise<void> {
 const apiKey=process.env.MBS_API_KEY?.trim(); if(!apiKey) throw new Error("MBS_API_KEY unavailable.");
 const captured: { purpose:string; enabled:unknown; effort:unknown; budget:unknown }[]=[];
 const events: ThinkingDiagnostics[]=[];
 let active="translation";
 const provider=new OpenAITranslationProvider({
  getConfig:()=>({baseUrl:"https://api.siliconflow.cn/v1",model:MODEL,apiKey,batchSize:1,timeoutMs:90000,reasoningEffort:"high",thinkingByPurpose:{translation:"disabled",brief:"enabled",review:"enabled"}}),
  fetchImpl:async(input,init)=>{const body=JSON.parse(String(init?.body??"{}")) as Record<string,unknown>;if(String(input)!==ENDPOINT||body.model!==MODEL) throw new Error("Live smoke allowlist rejected dispatch.");captured.push({purpose:active,enabled:body.enable_thinking??null,effort:body.reasoning_effort??null,budget:body.thinking_budget??null});return fetch(input,init);},
  onResponse:info=>{if(info.thinking)events.push(info.thinking);},
 });
 let failed=false;
 for(const purpose of ["translation","brief","review"] as const){
  active=purpose;const before=captured.length;const beforeEvents=events.length;
  try{
   const result=await provider.verifyThinking(purpose);
   const sent=captured.slice(before);const expected=purpose!=="translation";
   const diagnostic=result.diagnostics;
   const event=events[events.length-1];
   const ok=sent.length===1&&sent[0].enabled===expected&&sent[0].effort===(expected?"high":null)&&sent[0].budget===null&&diagnostic.requestedMode===(expected?"enabled":"disabled")&&diagnostic.evidence===(expected?"observed":"not-observed")&&events.length===beforeEvents+1&&event?.purpose===purpose;
   failed||=!ok;
   console.log(JSON.stringify({purpose,model:MODEL,ok,requested:sent,diagnostics:{purpose:diagnostic.purpose,requestedMode:diagnostic.requestedMode,effectiveMode:diagnostic.effectiveMode,requestedEffort:diagnostic.requestedEffort,sentEffort:diagnostic.sentEffort??null,sentEnableThinking:diagnostic.sentEnableThinking??null,sentBudget:diagnostic.sentBudget??null,evidence:diagnostic.evidence,reasoningTokens:diagnostic.reasoningTokens??null,reasoningChars:diagnostic.reasoningChars??null},effortApplied:"unverified",latencyMs:result.latencyMs}));
  }catch(error){failed=true;console.log(JSON.stringify({purpose,model:MODEL,ok:false,error:error instanceof Error?error.name:"UnknownError",timeoutLike:error instanceof Error?/timeout|timed out|超时/i.test(error.message):false,status:typeof (error as {status?:unknown})?.status==="number"?(error as {status:number}).status:null}));}
 }
 if(failed)process.exitCode=1;
}
main().catch(()=>{console.error("Production thinking verification smoke failed before dispatch.");process.exitCode=1;});
