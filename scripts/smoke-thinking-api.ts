/** Small opt-in network smoke test; never logs credentials or reasoning text. */
export {};
const MODEL = "deepseek-ai/DeepSeek-V3.2";
const ENDPOINT = "https://api.siliconflow.cn/v1/chat/completions";

async function main(): Promise<void> {
  const key = process.env.MBS_API_KEY?.trim();
  if (!key) throw new Error("MBS_API_KEY is not available to this process.");
  const cases = [
    { name: "disabled", enable_thinking: false },
    { name: "low", enable_thinking: true, thinking_budget: 1024 },
    { name: "medium", enable_thinking: true, thinking_budget: 4096 },
    { name: "high", enable_thinking: true, thinking_budget: 16384 },
  ];
  let failed = false;
  for (const testCase of cases) {
    const started = Date.now();
    try {
      const { name, ...thinking } = testCase;
      const response = await fetch(ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
        body: JSON.stringify({ model: MODEL, stream: false, max_tokens: 64,
          ...thinking, messages: [{ role: "user", content: "Reply with exactly OK, no other final-answer text." }] }),
        signal: AbortSignal.timeout(90000),
      });
      if (!response.ok) {
        failed = true;
        console.log(JSON.stringify({ test: name, model: MODEL, ...thinking, status: response.status, ok: false, latencyMs: Date.now() - started }));
        await response.body?.cancel();
        continue;
      }
      const result = await response.json() as { model?: string; choices?: { message?: { content?: string; reasoning_content?: string }; finish_reason?: string }[]; usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } };
      const choice = result.choices?.[0];
      const ok = choice?.message?.content?.trim() === "OK";
      failed ||= !ok;
      console.log(JSON.stringify({ test: name, requestedModel: MODEL, responseModel: result.model, ...thinking, status: response.status, ok, hasReasoning: Boolean(choice?.message?.reasoning_content?.trim()), finishReason: choice?.finish_reason, usage: result.usage, latencyMs: Date.now() - started }));
    } catch (error) {
      failed = true;
      console.log(JSON.stringify({ test: testCase.name, model: MODEL, ok: false, error: error instanceof Error ? error.name : "UnknownError", latencyMs: Date.now() - started }));
    }
  }
  if (failed) process.exitCode = 1;
}
main().catch(() => { console.error("Thinking smoke test failed before dispatch."); process.exitCode = 1; });
