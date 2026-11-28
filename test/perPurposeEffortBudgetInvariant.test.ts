import { describe, expect, it } from "vitest";
import manifest from "../package.json";
import { OpenAITranslationProvider, type OpenAIProviderConfig } from "../src/translation/openaiProvider";
import { normalizeThinkingBudget, thinkingBudgetForStrength, thinkingRequestFields } from "../src/translation/thinkingSettings";

function fixture(overrides: Partial<OpenAIProviderConfig> = {}) {
 const sent: Record<string, unknown>[] = [];
 const provider = new OpenAITranslationProvider({ getConfig: () => ({ baseUrl: "https://example.test/v1", model: "unit-model", apiKey: "unit-key", batchSize: 1, timeoutMs: 60000, thinkingBudget: 4096, thinkingByPurpose: { translation: "enabled", brief: "enabled", review: "enabled" }, ...overrides }), fetchImpl: async (_url, init) => { sent.push(JSON.parse(String(init?.body))); return new Response(JSON.stringify({ choices: [{ message: { content: "OK", reasoning_content: "private response text" } }], usage: { completion_tokens_details: { reasoning_tokens: 5 } } }), { status: 200 }); } });
 return { provider, sent };
}

describe("per-purpose native effort preserves shared reasoning budget", () => {
 it("keeps the existing token budget setting schema unchanged", () => {
  expect(manifest.contributes.configuration.properties["markdownBilingualSync.thinkingStrength"]).toEqual({ type: "string", scope: "application", enum: ["default", "low", "medium", "high"], enumDescriptions: ["%configuration.thinkingStrength.enumDescription.default%", "%configuration.thinkingStrength.enumDescription.low%", "%configuration.thinkingStrength.enumDescription.medium%", "%configuration.thinkingStrength.enumDescription.high%"], default: "default", description: "%configuration.thinkingStrength.description%", order: 13 });
  expect(["default", "low", "medium", "high"].map(thinkingBudgetForStrength)).toEqual([undefined, 1024, 4096, 16384]);
  expect(normalizeThinkingBudget(1)).toBe(128); expect(normalizeThinkingBudget(1000000)).toBe(32768);
  expect(thinkingRequestFields("enabled", 4096)).toEqual({ enable_thinking: true, thinking_budget: 4096 });
  expect(thinkingRequestFields("disabled", 4096)).toEqual({ enable_thinking: false }); expect(thinkingRequestFields("default", 4096)).toEqual({});
 });
 it("sends three independent effort levels with the same existing 4096 budget", async () => {
  const { provider, sent } = fixture({ reasoningEffort: "medium", reasoningEffortByPurpose: { translation: "low", brief: "xhigh", review: "max" } });
  const requested: string[] = [];
  for (const purpose of ["translation", "brief", "review"] as const) requested.push((await provider.verifyThinking(purpose)).diagnostics.requestedEffort);
  expect(requested).toEqual(["low", "xhigh", "max"]);
  expect(sent.map(body => body.reasoning_effort)).toEqual(["low", "xhigh", "max"]);
  expect(sent.map(body => body.thinking_budget)).toEqual([4096, 4096, 4096]);
 });
 it("allows explicit default to suppress legacy effort without suppressing the budget", async () => {
  const { provider, sent } = fixture({ reasoningEffort: "max", reasoningEffortByPurpose: { brief: "default" } });
  const result = await provider.verifyThinking("brief");
  expect(result.diagnostics.requestedEffort).toBe("default"); expect(result.diagnostics.sentEffort).toBeUndefined();
  expect(sent[0]).not.toHaveProperty("reasoning_effort"); expect(sent[0].thinking_budget).toBe(4096);
  await provider.verifyThinking("translation"); expect(sent[1].reasoning_effort).toBe("max");
 });
 it("retains the original off-switch omission for both effort and budget", async () => {
  const { provider, sent } = fixture({ thinkingByPurpose: { translation: "disabled", brief: "enabled", review: "disabled" }, reasoningEffortByPurpose: { translation: "max", brief: "high", review: "xhigh" } });
  for (const purpose of ["translation", "brief", "review"] as const) await provider.verifyThinking(purpose);
  for (const index of [0, 2]) { expect(sent[index].enable_thinking).toBe(false); expect(sent[index]).not.toHaveProperty("reasoning_effort"); expect(sent[index]).not.toHaveProperty("thinking_budget"); }
  expect(sent[1].reasoning_effort).toBe("high"); expect(sent[1].thinking_budget).toBe(4096);
 });
});
