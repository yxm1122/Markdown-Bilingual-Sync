import { OpenAITranslationProvider } from "../src/translation/openaiProvider";
const MODEL="deepseek-ai/DeepSeek-V3.2";
const ENDPOINT="https://api.siliconflow.cn/v1/chat/completions";
async function main():Promise<void>{
 const apiKey=process.env.MBS_API_KEY?.trim();if(!apiKey)throw new Error("MBS_API_KEY unavailable.");
 const expected={translation:"low",brief:"high",review:"max"} as const;
 const sent:Record<string,unknown>[]=[];
 const provider=new OpenAITranslationProvider({getConfig:()=>({baseUrl:"https://api.siliconflow.cn/v1",model:MODEL,apiKey,batchSize:1,timeoutMs:90000,thinkingBudget:4096,thinkingByPurpose:{translation:"enabled",brief:"enabled",review:"enabled"},reasoningEffortByPurpose:expected}),fetchImpl:async(input,init)=>{const body=JSON.parse(String(init?.body??"{}"));if(String(input)!==ENDPOINT||body.model!==MODEL)throw new Error("Live allowlist rejected dispatch.");sent.push({effort:body.reasoning_effort??null,budget:body.thinking_budget??null,enabled:body.enable_thinking??null});return fetch(input,init);}});
 let failed=false;
 for(const purpose of ["translation","brief","review"] as const){try{const result=await provider.verifyThinking(purpose);const wire=sent[sent.length-1];const d=result.diagnostics;const ok=wire.effort===expected[purpose]&&wire.budget===4096&&wire.enabled===true&&d.requestedEffort===expected[purpose]&&d.sentEffort===expected[purpose]&&d.sentBudget===4096&&d.evidence==="observed";failed||=!ok;console.log(JSON.stringify({purpose,model:MODEL,ok,sent:wire,requestedEffort:d.requestedEffort,sentEffort:d.sentEffort,evidence:d.evidence,reasoningTokens:d.reasoningTokens??null,reasoningChars:d.reasoningChars??null,effortApplied:"unverified",latencyMs:result.latencyMs}));}catch(error){failed=true;console.log(JSON.stringify({purpose,model:MODEL,ok:false,error:error instanceof Error?error.name:"UnknownError",timeoutLike:error instanceof Error?/timeout|超时/i.test(error.message):false}));}}
 if(failed)process.exitCode=1;
}
main().catch(()=>{console.error("Per-purpose effort smoke failed before dispatch.");process.exitCode=1;});
