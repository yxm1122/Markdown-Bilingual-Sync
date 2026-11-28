/** 测试：预览模型携带全局/工作区术语只读快照且与文档术语表分离。 */
import { describe, expect, it } from "vitest";
import { buildPreviewModel } from "../src/preview/previewModel";

const LABELS = {
  sourceLanguage: "en",
  targetLanguage: "zh-CN",
  providerLabel: "Mock",
  fileLabel: "demo.md",
};

function build(assist?: Parameters<typeof buildPreviewModel>[0]["assist"]) {
  return buildPreviewModel({
    sourceText: "Hello world.\n",
    ...LABELS,
    ...(assist ? { assist } : {}),
  });
}

describe("preview model scoped glossary", () => {
  it("exposes global and workspace entries separately from the document glossary", () => {
    const model = build({
      stableTranslation: true,
      summaryContext: true,
      summary: {
        text: "Summary",
        stale: false,
        tokens: 2,
        brief: {},
        briefTokens: 0,
        briefFilledCount: 0,
        canGenerate: true,
        glossaryText: "table => 表格",
        glossaryCount: 1,
      },
      scopedGlossary: {
        global: [{ source: "API", target: "接口" }],
        workspace: [{ source: "Repo", target: "仓库" }],
        warnings: [],
      },
    });

    expect(model.assist.scopedGlossary?.global).toEqual([
      { source: "API", target: "接口" },
    ]);
    expect(model.assist.scopedGlossary?.workspace).toEqual([
      { source: "Repo", target: "仓库" },
    ]);
    // 用户术语只用于展示，文档术语表 payload 不受影响。
    expect(model.assist.summary.glossaryText).toBe("table => 表格");
    expect(model.assist.summary.glossaryCount).toBe(1);
  });

  it("normalizes hostile scoped glossary data", () => {
    const model = build({
      stableTranslation: true,
      summaryContext: true,
      summary: {
        text: "",
        stale: false,
        tokens: 0,
        brief: {},
        briefTokens: 0,
        briefFilledCount: 0,
        canGenerate: false,
      },
      scopedGlossary: {
        global: [{ source: "  API ", target: " 接口 " }, { source: "", target: "x" }],
        workspace: [],
        warnings: ["ignored"],
      },
    });

    expect(model.assist.scopedGlossary).toEqual({
      global: [{ source: "API", target: "接口" }],
      workspace: [],
      warnings: ["ignored"],
    });
  });

  it("defaults to an empty scoped glossary when the host omits it", () => {
    const model = build();

    expect(model.assist.scopedGlossary).toEqual({
      global: [],
      workspace: [],
      warnings: [],
    });
  });
});
