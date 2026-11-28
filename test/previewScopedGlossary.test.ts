/** 测试：全局/工作区术语只读视图的归一化与可见性偏好。 */
import { describe, expect, it } from "vitest";
import { MAX_TERM_LENGTH } from "../src/glossary/glossary";
import {
  emptyPreviewScopedGlossary,
  hasPreviewScopedGlossaryTerms,
  normalizePreviewScopedGlossary,
  normalizeScopedGlossaryVisible,
  SCOPED_GLOSSARY_VISIBLE_STATE_KEY,
} from "../src/preview/scopedGlossary";

describe("normalizePreviewScopedGlossary", () => {
  it("keeps valid entries in file order and trims whitespace", () => {
    const view = normalizePreviewScopedGlossary({
      global: [{ source: "  API ", target: " 接口 " }],
      workspace: [{ source: "Repo", target: "仓库" }],
      warnings: ["global: bad entry", 42],
    });

    expect(view.global).toEqual([{ source: "API", target: "接口" }]);
    expect(view.workspace).toEqual([{ source: "Repo", target: "仓库" }]);
    expect(view.warnings).toEqual(["global: bad entry"]);
  });

  it("drops malformed entries and never throws on hostile shapes", () => {
    const tooLong = "x".repeat(MAX_TERM_LENGTH + 1);
    const view = normalizePreviewScopedGlossary({
      global: [
        null,
        "text",
        { source: "", target: "a" },
        { source: "a", target: "" },
        { source: tooLong, target: "a" },
        { source: 1, target: "a" },
        { source: "Good", target: "好" },
      ],
      workspace: "not-an-array",
    });

    expect(view.global).toEqual([{ source: "Good", target: "好" }]);
    expect(view.workspace).toEqual([]);
    expect(normalizePreviewScopedGlossary(undefined)).toEqual(
      emptyPreviewScopedGlossary(),
    );
    expect(normalizePreviewScopedGlossary(null)).toEqual(
      emptyPreviewScopedGlossary(),
    );
  });
});

describe("hasPreviewScopedGlossaryTerms", () => {
  it("is true only when at least one scope has entries", () => {
    expect(hasPreviewScopedGlossaryTerms(undefined)).toBe(false);
    expect(hasPreviewScopedGlossaryTerms(emptyPreviewScopedGlossary())).toBe(
      false,
    );
    expect(
      hasPreviewScopedGlossaryTerms({
        global: [],
        workspace: [{ source: "Repo", target: "仓库" }],
        warnings: [],
      }),
    ).toBe(true);
    expect(
      hasPreviewScopedGlossaryTerms({
        global: [{ source: "API", target: "接口" }],
        workspace: [],
        warnings: [],
      }),
    ).toBe(true);
  });
});

describe("normalizeScopedGlossaryVisible", () => {
  it("only accepts booleans and defaults to visible", () => {
    expect(normalizeScopedGlossaryVisible(true)).toBe(true);
    expect(normalizeScopedGlossaryVisible(false)).toBe(false);
    expect(normalizeScopedGlossaryVisible(undefined)).toBe(true);
    expect(normalizeScopedGlossaryVisible("false")).toBe(true);
    expect(normalizeScopedGlossaryVisible(0)).toBe(true);
    expect(normalizeScopedGlossaryVisible(undefined, false)).toBe(false);
  });

  it("uses a stable globalState key", () => {
    expect(SCOPED_GLOSSARY_VISIBLE_STATE_KEY).toBe(
      "markdownBilingualSync.scopedGlossaryVisible",
    );
  });
});
