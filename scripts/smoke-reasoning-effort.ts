/** Native effort probe. Only the user-authorized model and endpoint; never logs reasoning text. */
export {};
const MODEL = "deepseek-ai/DeepSeek-V3.2";
const URL = "https://api.siliconflow.cn/v1/chat/completions";
const efforts = ["default", "low", "medium", "high", "xhigh", "max"] as const;
async function main(): Promise<void> {
  const key = process.env.MBS_API_KEY?.trim();
  if (!key) throw new Error("MBS_API_KEY is unavailable.");
  const cases = [{ enabled: false, effort: "default" }, ...efforts.map(effort => ({ enabled: true, effort }))];
  let failed = false;
  for (const item of cases) {
    const started = Date.now();
    try {
      const fields = { enable_thinking: item.enabled, ...(item.enabled && item.effort !== "default" ? { reasoning_effort: item.effort } : {}) };
      const response = await fetch(URL, { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + key }, body: JSON.stringify({ model: MODEL, stream: false, max_tokens: 64, ...fields, messages: [{ role: "user", content: "Reply with exactly OK and no other final-answer text." }] }), signal: AbortSignal.timeout(90000) });
      if (!response.ok) { failed = true; console.log(JSON.stringify({ model: MODEL, requested: fields, status: response.status, ok: false, effortApplied: "unverified", latencyMs: Date.now()-started })); await response.body?.cancel(); continue; }
      const result = await response.json() as { model?: string; choices?: { message?: { content?: string; reasoning_content?: string }; finish_reason?: string }[]; usage?: { completion_tokens_details?: { reasoning_tokens?: unknown } } };
      const choice = result.choices?.[0];
      const text = choice?.message?.reasoning_content;
      const rawTokens = result.usage?.completion_tokens_details?.reasoning_tokens;
      const tokens = typeof rawTokens === "number" && Number.isFinite(rawTokens) && rawTokens >= 0 ? rawTokens : null;
      const observed = Boolean(text?.trim()) || (tokens !== null && tokens > 0);
      const ok = choice?.message?.content?.trim() === "OK" && result.model === MODEL && observed === item.enabled;
      failed ||= !ok;
      console.log(JSON.stringify({ model: MODEL, requested: fields, status: response.status, ok, observedThinking: observed, reasoningTokens: tokens, reasoningChars: typeof text === "string" ? text.length : null, finishReason: choice?.finish_reason ?? null, effortApplied: "unverified", latencyMs: Date.now()-started }));
    } catch(error) { failed = true; console.log(JSON.stringify({ model: MODEL, enabled: item.enabled, requestedEffort: item.effort, ok:false, error: error instanceof Error ? error.name : "UnknownError", latencyMs:Date.now()-started })); }
  }
  if (failed) process.exitCode = 1;
}
main().catch(() => { console.error("Effort probe failed before dispatch."); process.exitCode=1; });
