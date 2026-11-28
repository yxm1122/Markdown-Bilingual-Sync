/** 测试：思考诊断日志白名单格式化与验证结论（util/thinkingDiagnosticsLog）。 */
import { describe, expect, it } from "vitest";
import {
  THINKING_LOG_FIELD_ORDER,
  classifyThinkingVerification,
  classifyThinkingVerifyFailure,
  formatThinkingDiagnostics,
  formatThinkingLogLine,
  formatThinkingVerifyLine,
  safeEndpointForLog,
  thinkingVerificationNeedsWarning,
} from "../src/util/thinkingDiagnosticsLog";

/** 完整诊断样本（字段顺序与线上真实对象一致）。 */
const fullDiagnostics = {
  purpose: "translation",
  requestedMode: "enabled",
  effectiveMode: "enabled",
  requestedEffort: "xhigh",
  sentEffort: "xhigh",
  sentEnableThinking: true,
  sentBudget: 4096,
  evidence: "observed",
  reasoningTokens: 123,
  reasoningChars: 456,
};

describe("formatThinkingDiagnostics", () => {
  it("emits stable single-line JSON in the whitelist order", () => {
    const line = formatThinkingDiagnostics(fullDiagnostics as never);
    expect(line).not.toContain("\n");
    expect(line).toBe(
      '{"purpose":"translation","requestedMode":"enabled","effectiveMode":"enabled","requestedEffort":"xhigh","sentEffort":"xhigh","sentEnableThinking":true,"sentBudget":4096,"evidence":"observed","reasoningTokens":123,"reasoningChars":456}',
    );
    expect(JSON.parse(line)).toEqual({
      purpose: "translation",
      requestedMode: "enabled",
      effectiveMode: "enabled",
      requestedEffort: "xhigh",
      sentEffort: "xhigh",
      sentEnableThinking: true,
      sentBudget: 4096,
      evidence: "observed",
      reasoningTokens: 123,
      reasoningChars: 456,
    });
    expect(Object.keys(JSON.parse(line))).toEqual([...THINKING_LOG_FIELD_ORDER]);
  });

  it("never echoes prompts, raw usage, reasoning text or keys", () => {
    const dirty = {
      ...fullDiagnostics,
      prompt: "SECRET-PROMPT-CONTENT",
      apiKey: "sk-live-secret",
      usage: { completion_tokens: 999, prompt_tokens: 888 },
      reasoning: "raw chain of thought text",
      reasoning_content: "raw reasoning content",
      sourceText: "document body",
    };
    const line = formatThinkingDiagnostics(dirty as never);
    expect(line).not.toMatch(
      /SECRET-PROMPT-CONTENT|sk-live-secret|raw chain|raw reasoning|document body|prompt_tokens/,
    );
    expect(line).not.toMatch(/prompt|usage|reasoning_content/);
  });

  it("omits absent optional fields", () => {
    const parsed = JSON.parse(
      formatThinkingDiagnostics({
        purpose: "brief",
        requestedMode: "disabled",
        effectiveMode: "disabled",
        requestedEffort: "default",
        evidence: "unknown",
      } as never),
    );
    expect(parsed).toEqual({
      purpose: "brief",
      requestedMode: "disabled",
      effectiveMode: "disabled",
      requestedEffort: "default",
      evidence: "unknown",
    });
  });

  it("normalizes invalid enums, counts and effort values instead of echoing them", () => {
    const parsed = JSON.parse(
      formatThinkingDiagnostics({
        purpose: "evil\npurpose",
        requestedMode: " ENABLED ",
        effectiveMode: "weird",
        requestedEffort: "MAX ",
        sentEffort: "sk-live-secret",
        sentEnableThinking: "yes",
        sentBudget: -5,
        evidence: "Evidence",
        reasoningTokens: Number.NaN,
        reasoningChars: 3.9,
      } as never),
    );
    expect(parsed.purpose).toBe("unknown");
    expect(parsed.requestedMode).toBe("enabled");
    expect(parsed.effectiveMode).toBe("unknown");
    expect(parsed.requestedEffort).toBe("max");
    // sentEffort 只允许实际发送的五个 effort，任意字符串必须省略。
    expect(parsed.sentEffort).toBeUndefined();
    expect(parsed.sentEnableThinking).toBeUndefined();
    expect(parsed.sentBudget).toBeUndefined();
    expect(parsed.evidence).toBe("unknown");
    expect(parsed.reasoningTokens).toBeUndefined();
    expect(parsed.reasoningChars).toBe(3);
  });

  it("drops sentEffort values outside low/medium/high/xhigh/max", () => {
    for (const rejected of ["default", "none", "HIGHEST", "xhigh;", "max\nlow"]) {
      const parsed = JSON.parse(
        formatThinkingDiagnostics({
          ...fullDiagnostics,
          sentEffort: rejected,
        } as never),
      );
      expect(parsed.sentEffort, rejected).toBeUndefined();
    }
    for (const accepted of ["low", "medium", "high", "xhigh", "max"]) {
      const parsed = JSON.parse(
        formatThinkingDiagnostics({
          ...fullDiagnostics,
          sentEffort: accepted,
        } as never),
      );
      expect(parsed.sentEffort, accepted).toBe(accepted);
    }
  });

  it("treats non-object input as fully unknown", () => {
    for (const value of [undefined, null, "text", 42]) {
      const parsed = JSON.parse(formatThinkingDiagnostics(value as never));
      expect(parsed).toEqual({
        purpose: "unknown",
        requestedMode: "unknown",
        effectiveMode: "unknown",
        requestedEffort: "unknown",
        evidence: "unknown",
      });
    }
  });

  it("prefixes log lines with the stable [thinking] marker", () => {
    expect(formatThinkingLogLine(fullDiagnostics as never)).toBe(
      `[thinking] ${formatThinkingDiagnostics(fullDiagnostics as never)}`,
    );
  });
});

describe("thinking verification verdicts", () => {
  const withEvidence = (evidence: string, extra: Record<string, unknown> = {}) =>
    ({ ...fullDiagnostics, evidence, ...extra }) as never;

  it("classifies observed, not-observed and unknown for requested pipelines", () => {
    expect(classifyThinkingVerification(withEvidence("observed"))).toBe(
      "observed-enabled",
    );
    expect(classifyThinkingVerification(withEvidence("not-observed"))).toBe(
      "not-observed-enabled",
    );
    expect(classifyThinkingVerification(withEvidence("unknown"))).toBe(
      "unknown-enabled",
    );
  });

  it("treats requested-disabled with default effective mode as disabled intent", () => {
    // 官方主机可能把 vendor 字段降级为 effective=default；用户关闭意图必须仍然生效。
    const verdict = classifyThinkingVerification(
      withEvidence("observed", {
        requestedMode: "disabled",
        effectiveMode: "default",
        sentEnableThinking: false,
      }),
    );
    expect(verdict).toBe("observed-disabled");
    expect(thinkingVerificationNeedsWarning(verdict)).toBe(true);
    expect(
      classifyThinkingVerification(
        withEvidence("unknown", {
          requestedMode: "disabled",
          effectiveMode: "default",
        }),
      ),
    ).toBe("unknown-disabled");
  });

  it("uses sentEnableThinking===false as a disabled request even if mode says default", () => {
    expect(
      classifyThinkingVerification(
        withEvidence("observed", {
          requestedMode: "default",
          effectiveMode: "default",
          sentEnableThinking: false,
        }),
      ),
    ).toBe("observed-disabled");
  });

  it("warns for observed-while-disabled and unconfirmed enabled evidence", () => {
    expect(thinkingVerificationNeedsWarning("observed-disabled")).toBe(true);
    expect(thinkingVerificationNeedsWarning("not-observed-enabled")).toBe(true);
    expect(thinkingVerificationNeedsWarning("unknown-enabled")).toBe(true);
    expect(thinkingVerificationNeedsWarning("observed-enabled")).toBe(false);
    expect(thinkingVerificationNeedsWarning("not-observed-disabled")).toBe(false);
    expect(thinkingVerificationNeedsWarning("unknown-disabled")).toBe(false);
  });
});

describe("probe failure classification", () => {
  it("maps failures to fixed categories without echoing error text", () => {
    expect(
      classifyThinkingVerifyFailure(
        Object.assign(new Error("Unauthorized sk-live-secret"), {
          status: 401,
        }),
      ),
    ).toBe("auth");
    expect(
      classifyThinkingVerifyFailure(Object.assign(new Error("slow down"), { status: 429 })),
    ).toBe("rate-limit");
    expect(
      classifyThinkingVerifyFailure(Object.assign(new Error("boom"), { status: 503 })),
    ).toBe("server");
    expect(
      classifyThinkingVerifyFailure(Object.assign(new Error("missing"), { status: 404 })),
    ).toBe("client");
    const abort = new Error("The operation was aborted");
    abort.name = "AbortError";
    expect(classifyThinkingVerifyFailure(abort)).toBe("cancelled");
    expect(
      classifyThinkingVerifyFailure(new Error("request timed out after 30s")),
    ).toBe("timeout");
    expect(classifyThinkingVerifyFailure(new Error("fetch failed"))).toBe(
      "network",
    );
    expect(classifyThinkingVerifyFailure(new Error("odd failure"))).toBe(
      "unknown",
    );
    expect(classifyThinkingVerifyFailure("not an error")).toBe("unknown");
  });
});

describe("safe verification output", () => {
  it("keeps the verify line single-line and strips keys from endpoint and model", () => {
    const line = formatThinkingVerifyLine({
      model: "deepseek\nchat",
      endpoint:
        "https://user:pass@api.example.com:8443/v1/chat/completions?api_key=sk-secret#fragment",
      latencyMs: 42.9,
      diagnostics: { ...fullDiagnostics, purpose: "review" },
    } as never);
    expect(line.startsWith("[thinking-verify] purpose=review")).toBe(true);
    expect(line).toContain("latencyMs=42");
    expect(line).toContain("verdict=observed-enabled");
    expect(line.split("\n")).toHaveLength(1);
    // 只保留 origin：path/query/userinfo 不进入日志。
    expect(line).toContain("endpoint=https://api.example.com:8443");
    expect(line).not.toMatch(/sk-secret|user:pass|\/v1\/chat|api_key/);
  });

  it("redacts endpoints to origin and never echoes unparseable values", () => {
    expect(
      safeEndpointForLog("https://api.example.com/v1?key=sk-secret"),
    ).toBe("https://api.example.com");
    expect(safeEndpointForLog("http://127.0.0.1:11434/v1")).toBe(
      "http://127.0.0.1:11434",
    );
    expect(safeEndpointForLog("not a url?key=sk-secret")).toBe(
      "(unparsed-endpoint)",
    );
    expect(safeEndpointForLog(undefined)).toBe("(unknown-endpoint)");
  });
});
