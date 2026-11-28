/** Live opt-in provider smoke: only the user-authorized model and endpoint. */
import { OpenAITranslationProvider } from "../src/translation/openaiProvider";

const MODEL = "deepseek-ai/DeepSeek-V3.2";
const ENDPOINT = "https://api.siliconflow.cn/v1/chat/completions";
const requests: { purpose: string; thinking: unknown; budget: unknown }[] = [];
let activePurpose = "translation";
let responseHasReasoning = false;

async function main(): Promise<void> {
  const apiKey = process.env.MBS_API_KEY?.trim();
  if (!apiKey) throw new Error("MBS_API_KEY is unavailable.");
  const provider = new OpenAITranslationProvider({
    getConfig: () => ({ baseUrl: "https://api.siliconflow.cn/v1", model: MODEL, apiKey,
      batchSize: 1, timeoutMs: 120000, tokenBudget: 2000,
      thinkingByPurpose: { translation: "disabled", brief: "enabled", review: "enabled" },
      thinkingBudget: 1024,
    }),
    fetchImpl: async (input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (String(input) !== ENDPOINT || body.model !== MODEL) throw new Error("Smoke allowlist rejected dispatch.");
      requests.push({ purpose: activePurpose, thinking: body.enable_thinking, budget: body.thinking_budget ?? null });
      return fetch(input, init);
    },
    onResponse: ({ hasReasoning }) => { responseHasReasoning ||= hasReasoning; },
    onRetry: (info) => { console.log(JSON.stringify({ purpose: activePurpose, stage: "retry", reasons: info.reasons, status: info.status ?? null, detail: info.detail ?? null })); },
    retryDelayMs: 100,
  });
  const cases = process.argv.includes("--review-only") ? ["review"] as const : ["translation", "brief", "review"] as const;
  let failed = false;
  for (const purpose of cases) {
    activePurpose = purpose;
    responseHasReasoning = false;
    const before = requests.length;
    const started = Date.now();
    try {
      let items = 0;
      if (purpose === "translation") {
        const result = await provider.translate({ sourceLanguage: "en", targetLanguage: "zh-CN", glossary: [], items: [{ id: "smoke-translation", kind: "paragraph", headingPath: [], text: "The default port is 8080." }] });
        items = result.length;
        if (items !== 1) throw new Error("Missing translation.");
      } else if (purpose === "brief") {
        const result = await provider.summarize({ sourceLanguage: "en", targetLanguage: "zh-CN", title: "Setup guide", text: "This setup guide explains server configuration. Configure the server port and then start the server. The server reports when it is ready.", glossary: [] });
        items = result.glossary.length;
        if (!result.summary.trim()) throw new Error("Missing brief summary.");
      } else {
        const result = await provider.review({ sourceLanguage: "en", targetLanguage: "zh-CN", glossary: [], items: [{ id: "smoke-review", kind: "paragraph", headingPath: [], sourceText: "The default port is 8080.", targetText: "默认端口是 80。" }] });
        items = result.length;
        if (!result.some(item => item.id === "smoke-review")) throw new Error("Missing numeric review finding.");
      }
      const emitted = requests.slice(before);
      const expected = purpose !== "translation";
      const isolationOk = emitted.length > 0 && emitted.every(item => item.thinking === expected && item.budget === (expected ? 1024 : null));
      const reasoningOk = responseHasReasoning === expected;
      failed ||= !isolationOk || !reasoningOk;
      console.log(JSON.stringify({ purpose, model: MODEL, ok: isolationOk && reasoningOk, requests: emitted, hasReasoning: responseHasReasoning, resultItems: items, latencyMs: Date.now() - started }));
    } catch (error) {
      failed = true;
      console.log(JSON.stringify({ purpose, model: MODEL, ok: false, requests: requests.slice(before), error: error instanceof Error ? error.name : "UnknownError", detail: error instanceof Error ? error.message.replaceAll(apiKey, "[REDACTED]").slice(0, 600) : null, latencyMs: Date.now() - started }));
    }
  }
  if (failed) process.exitCode = 1;
}
main().catch(() => { console.error("Provider smoke test failed before dispatch."); process.exitCode = 1; });
