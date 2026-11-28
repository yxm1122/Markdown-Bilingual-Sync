/** 测试：思考证据解析与诊断组装（纯函数，不联网、不写缓存）。 */
import { describe, expect, it } from "vitest";
import {
  buildThinkingDiagnostics,
  inspectResponseMetadata,
  observeThinkingResponse,
} from "../src/translation/reasoningDiagnostics";

/** 构造最小 Chat Completions 响应对象；字段存在性与类型都可控。 */
function responseBody(
  options: {
    reasoningContent?: unknown;
    reasoning?: unknown;
    reasoningTokens?: unknown;
    content?: string;
  } = {},
): unknown {
  const message: Record<string, unknown> = {
    role: "assistant",
    content: options.content ?? "OK",
  };
  if ("reasoningContent" in options) {
    message.reasoning_content = options.reasoningContent;
  }
  if ("reasoning" in options) {
    message.reasoning = options.reasoning;
  }
  const body: Record<string, unknown> = { choices: [{ message }] };
  if ("reasoningTokens" in options) {
    body.usage = {
      completion_tokens_details: {
        reasoning_tokens: options.reasoningTokens,
      },
    };
  }
  return body;
}

describe("observeThinkingResponse", () => {
  it("returns unknown when the response has no thinking metadata", () => {
    expect(observeThinkingResponse(responseBody())).toEqual({
      evidence: "unknown",
    });
    expect(observeThinkingResponse(undefined)).toEqual({ evidence: "unknown" });
    expect(observeThinkingResponse({ choices: [] })).toEqual({
      evidence: "unknown",
    });
    expect(observeThinkingResponse("not an object")).toEqual({
      evidence: "unknown",
    });
  });

  it("marks observed only for non-empty reasoning content", () => {
    const secret = "先分析原文，再决定译法。";
    const observation = observeThinkingResponse(
      responseBody({ reasoningContent: secret }),
    );
    expect(observation.evidence).toBe("observed");
    expect(observation.reasoningChars).toBe(secret.length);
    // 只保留字符长度，绝不复制思考正文。
    expect(JSON.stringify(observation)).not.toContain(secret);
    expect(observation).not.toHaveProperty("reasoningContent");
  });

  it("marks observed for a positive reasoning token count", () => {
    expect(
      observeThinkingResponse(responseBody({ reasoningTokens: 12 })),
    ).toEqual({ evidence: "observed", reasoningTokens: 12 });
  });

  it("marks not-observed for explicit empty reasoning and zero tokens", () => {
    expect(
      observeThinkingResponse(responseBody({ reasoningContent: "" })),
    ).toEqual({ evidence: "not-observed", reasoningChars: 0 });
    expect(
      observeThinkingResponse(responseBody({ reasoningContent: "   " })),
    ).toEqual({ evidence: "not-observed", reasoningChars: 0 });
    expect(
      observeThinkingResponse(responseBody({ reasoningTokens: 0 })),
    ).toEqual({ evidence: "not-observed", reasoningTokens: 0 });
  });

  it("does not treat invalid token values as evidence", () => {
    for (const invalid of [
      -5,
      0.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 1,
      "12",
      null,
      true,
    ]) {
      const observation = observeThinkingResponse(
        responseBody({ reasoningTokens: invalid }),
      );
      expect(observation.evidence).toBe("unknown");
      expect(observation).not.toHaveProperty("reasoningTokens");
    }
    // 内容仍是有效证据：非空 reasoning 优先于无效 token。
    const mixed = observeThinkingResponse(
      responseBody({ reasoningContent: "思考中", reasoningTokens: 0.5 }),
    );
    expect(mixed.evidence).toBe("observed");
    expect(mixed).not.toHaveProperty("reasoningTokens");
    expect(mixed.reasoningChars).toBe("思考中".length);
  });

  it("reads reasoning fields from the choice level too", () => {
    const choiceLevel = {
      choices: [
        {
          message: { role: "assistant", content: "OK" },
          reasoning_content: "choice-level thinking",
        },
      ],
    };
    expect(observeThinkingResponse(choiceLevel)).toEqual({
      evidence: "observed",
      reasoningChars: "choice-level thinking".length,
    });
  });

  it("ignores non-string reasoning fields instead of guessing", () => {
    expect(observeThinkingResponse(responseBody({ reasoningContent: null }))).toEqual({
      evidence: "unknown",
    });
  });
});

describe("inspectResponseMetadata", () => {
  it("returns unknown for invalid or non-object JSON", () => {
    expect(inspectResponseMetadata("not json")).toEqual({
      hasReasoning: false,
      observation: { evidence: "unknown" },
    });
    expect(inspectResponseMetadata("[]")).toEqual({
      hasReasoning: false,
      observation: { evidence: "unknown" },
    });
  });

  it("keeps usage compatibility and maps hasReasoning to observed", () => {
    const usage = {
      prompt_tokens: 1,
      completion_tokens: 2,
      completion_tokens_details: { reasoning_tokens: 7 },
    };
    const body = JSON.stringify({
      choices: [{ message: { content: "OK", reasoning_content: "思考" } }],
      usage,
    });
    const meta = inspectResponseMetadata(body);
    expect(meta.hasReasoning).toBe(true);
    expect(meta.usage).toEqual(usage);
    expect(meta.observation.evidence).toBe("observed");

    const unknown = inspectResponseMetadata(
      JSON.stringify({ choices: [{ message: { content: "OK" } }] }),
    );
    expect(unknown.hasReasoning).toBe(false);
    expect(unknown.observation.evidence).toBe("unknown");
    expect(unknown).not.toHaveProperty("usage");
  });
});

describe("buildThinkingDiagnostics", () => {
  it("maps sent fields for the translation purpose", () => {
    const diagnostics = buildThinkingDiagnostics({
      purpose: "translation",
      requestedMode: "enabled",
      effectiveMode: "enabled",
      requestedEffort: "xhigh",
      sent: {
        enable_thinking: true,
        thinking_budget: 1024,
        reasoning_effort: "xhigh",
      },
      observation: {
        evidence: "observed",
        reasoningTokens: 42,
        reasoningChars: 9,
      },
    });
    expect(diagnostics).toEqual({
      purpose: "translation",
      requestedMode: "enabled",
      effectiveMode: "enabled",
      requestedEffort: "xhigh",
      sentEffort: "xhigh",
      sentEnableThinking: true,
      sentBudget: 1024,
      evidence: "observed",
      reasoningTokens: 42,
      reasoningChars: 9,
    });
  });

  it("omits unsent fields and defaults evidence to unknown", () => {
    const diagnostics = buildThinkingDiagnostics({
      purpose: "brief",
      requestedMode: "disabled",
      effectiveMode: "disabled",
      requestedEffort: "max",
      sent: { enable_thinking: false },
    });
    expect(diagnostics).toEqual({
      purpose: "brief",
      requestedMode: "disabled",
      effectiveMode: "disabled",
      requestedEffort: "max",
      sentEnableThinking: false,
      evidence: "unknown",
    });
    expect(diagnostics).not.toHaveProperty("sentEffort");
    expect(diagnostics).not.toHaveProperty("sentBudget");
    expect(diagnostics).not.toHaveProperty("reasoningTokens");
    expect(diagnostics).not.toHaveProperty("reasoningChars");
  });

  it("keeps not-observed evidence distinct from unknown", () => {
    const diagnostics = buildThinkingDiagnostics({
      purpose: "review",
      requestedMode: "enabled",
      effectiveMode: "default",
      requestedEffort: "high",
      sent: { reasoning_effort: "high" },
      observation: { evidence: "not-observed", reasoningTokens: 0 },
    });
    expect(diagnostics.evidence).toBe("not-observed");
    expect(diagnostics.reasoningTokens).toBe(0);
    expect(diagnostics).not.toHaveProperty("sentEnableThinking");
  });

  it("never carries reasoning text through the diagnostics object", () => {
    const secret = "这段思考正文不得出现在任何诊断里。";
    const diagnostics = buildThinkingDiagnostics({
      purpose: "translation",
      requestedMode: "enabled",
      effectiveMode: "enabled",
      requestedEffort: "medium",
      sent: { enable_thinking: true, reasoning_effort: "medium" },
      observation: {
        evidence: "observed",
        reasoningChars: secret.length,
      },
    });
    expect(JSON.stringify(diagnostics)).not.toContain(secret);
    expect(Object.keys(diagnostics)).not.toContain("reasoningContent");
  });
});
