/** 测试：按用途独立解析原生 reasoning_effort（与思考预算互不影响）。 */
import { describe, expect, it } from "vitest";
import {
  REASONING_EFFORTS,
  THINKING_BUDGET_BY_STRENGTH,
  normalizeReasoningEffort,
  resolveReasoningEfforts,
} from "../src/translation/thinkingSettings";
import { resolvePurposeReasoningEffort } from "../src/translation/openaiProvider";

type ProviderEffortConfig = Parameters<typeof resolvePurposeReasoningEffort>[0];

describe("resolveReasoningEfforts", () => {
  it("keeps the three purposes independent without cross-talk", () => {
    expect(
      resolveReasoningEfforts({
        explicitByPurpose: {
          translation: "low",
          brief: "xhigh",
          review: "max",
        },
      }),
    ).toEqual({ translation: "low", brief: "xhigh", review: "max" });
  });

  it("accepts every literal gear per purpose, including default", () => {
    for (const effort of REASONING_EFFORTS) {
      expect(
        resolveReasoningEfforts({
          explicitByPurpose: {
            translation: effort,
            brief: effort,
            review: effort,
          },
        }),
      ).toEqual({ translation: effort, brief: effort, review: effort });
    }
  });

  it("falls back to the legacy effort only for keys that are undefined", () => {
    expect(
      resolveReasoningEfforts({
        explicitByPurpose: { brief: undefined, review: "max" },
        legacyEffort: "high",
      }),
    ).toEqual({ translation: "high", brief: "high", review: "max" });
  });

  it("treats an explicit default as authoritative over the legacy effort", () => {
    expect(
      resolveReasoningEfforts({
        explicitByPurpose: { translation: "default", review: "medium" },
        legacyEffort: "high",
      }),
    ).toEqual({ translation: "default", brief: "high", review: "medium" });
  });

  it("normalizes invalid explicit values to default without falling back", () => {
    for (const invalid of ["turbo", "", " ", null, 3, true, {}]) {
      expect(
        resolveReasoningEfforts({
          explicitByPurpose: { translation: invalid },
          legacyEffort: "high",
        }),
      ).toEqual({ translation: "default", brief: "high", review: "high" });
    }
  });

  it("defaults every purpose when no explicit or legacy effort exists", () => {
    expect(resolveReasoningEfforts({})).toEqual({
      translation: "default",
      brief: "default",
      review: "default",
    });
    expect(resolveReasoningEfforts({ legacyEffort: "turbo" })).toEqual({
      translation: "default",
      brief: "default",
      review: "default",
    });
  });

  it("normalizes explicit values with the shared effort normalizer", () => {
    expect(
      resolveReasoningEfforts({
        explicitByPurpose: { translation: " XHIGH ", brief: "Max" },
      }),
    ).toEqual({
      translation: "xhigh",
      brief: "max",
      review: "default",
    });
    expect(normalizeReasoningEffort("turbo")).toBe("default");
  });
});

describe("resolvePurposeReasoningEffort", () => {
  it("shares the same precedence for a single purpose", () => {
    const config: ProviderEffortConfig = {
      reasoningEffort: "high",
      reasoningEffortByPurpose: { brief: "low" },
    };
    expect(resolvePurposeReasoningEffort(config, "translation")).toBe("high");
    expect(resolvePurposeReasoningEffort(config, "brief")).toBe("low");
    expect(resolvePurposeReasoningEffort(config, "review")).toBe("high");
  });

  it("honors an explicit per-purpose default", () => {
    expect(
      resolvePurposeReasoningEffort(
        { reasoningEffort: "max", reasoningEffortByPurpose: { review: "default" } },
        "review",
      ),
    ).toBe("default");
  });

  it("treats invalid explicit values as default instead of the legacy gear", () => {
    const config = {
      reasoningEffort: "high",
      reasoningEffortByPurpose: { translation: "turbo" },
    } as unknown as ProviderEffortConfig;
    expect(resolvePurposeReasoningEffort(config, "translation")).toBe("default");
    expect(resolvePurposeReasoningEffort(config, "brief")).toBe("high");
  });
});

describe("thinking budget independence", () => {
  it("keeps the strength-to-budget table unchanged", () => {
    // 预算实现（强度 -> thinking_budget）与 effort 完全独立，本任务不得改动。
    expect(THINKING_BUDGET_BY_STRENGTH).toEqual({
      default: undefined,
      low: 1024,
      medium: 4096,
      high: 16384,
    });
  });
});
