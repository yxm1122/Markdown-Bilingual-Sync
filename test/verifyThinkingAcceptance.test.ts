import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenAITranslationProvider } from "../src/translation/openaiProvider";
import { observeThinkingResponse } from "../src/translation/reasoningDiagnostics";
import type { ThinkingDiagnostics } from "../src/translation/types";
import { classifyThinkingVerification, formatThinkingDiagnostics } from "../src/util/thinkingDiagnosticsLog";

const reply = () => new Response(JSON.stringify({ choices: [{ message: { content: "OK", reasoning_content: "PRIVATE_REASONING_TEXT" } }], usage: { completion_tokens_details: { reasoning_tokens: 5 } } }), { status: 200 });
afterEach(() => vi.useRealTimers());

describe("production thinking verification acceptance", () => {
 it("does not treat fractional or unsafe token counters as evidence", () => {
  for (const value of [0.5, Number.MAX_SAFE_INTEGER + 1, -1, NaN, Infinity, "5"]) {
   expect(observeThinkingResponse({ usage: { completion_tokens_details: { reasoning_tokens: value } } })).toEqual({ evidence: "unknown" });
  }
 });
 it("keeps a user's disabled intent despite an unsupported vendor switch", () => {
  const diagnostic: ThinkingDiagnostics = { purpose: "brief", requestedMode: "disabled", effectiveMode: "default", requestedEffort: "high", evidence: "observed", reasoningTokens: 2 };
  expect(classifyThinkingVerification(diagnostic)).toBe("observed-disabled");
  const text = formatThinkingDiagnostics({ ...diagnostic, sentEffort: "sk-test-secret-value" });
  expect(text).not.toContain("sk-test-secret-value");
  expect(JSON.parse(text)).not.toHaveProperty("sentEffort");
 });
 it("honors a configured verification timeout above thirty seconds", async () => {
  vi.useFakeTimers();
  const fakeFetch: typeof fetch = async (_input, init) => new Promise<Response>((resolve, reject) => {
   const timer = setTimeout(() => resolve(reply()), 31000);
   init?.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new DOMException("aborted", "AbortError")); }, { once: true });
  });
  const provider = new OpenAITranslationProvider({ getConfig: () => ({ baseUrl: "https://example.test/v1", model: "unit-model", apiKey: "unit-key", batchSize: 1, timeoutMs: 60000, thinkingByPurpose: { brief: "enabled" }, reasoningEffort: "high" }), fetchImpl: fakeFetch });
  const settled = provider.verifyThinking("brief").then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }));
  await vi.advanceTimersByTimeAsync(31001);
  const result = await settled;
  expect(result.ok).toBe(true);
  if (result.ok) { expect(result.value.diagnostics.evidence).toBe("observed"); expect(result.value.latencyMs).toBeGreaterThanOrEqual(31000); }
 });
 it("never returns the configured key or reasoning text in verification metadata", async () => {
  const key = "sensitive-unit-key";
  const events: unknown[] = [];
  const provider = new OpenAITranslationProvider({ getConfig: () => ({ baseUrl: "https://example.test/" + key + "/v1", model: "model-" + key, apiKey: key, batchSize: 1, timeoutMs: 60000, thinkingByPurpose: { brief: "enabled" }, reasoningEffort: "max" }), fetchImpl: async () => reply(), onResponse: info => events.push(info.thinking) });
  const result = await provider.verifyThinking("brief");
  const text = JSON.stringify({ result, events });
  expect(text).not.toContain(key);
  expect(text).not.toContain("PRIVATE_REASONING_TEXT");
  expect(result.diagnostics.sentEffort).toBe("max");
 });
});
