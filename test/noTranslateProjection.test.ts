/** 测试：「不翻译」标记在预览/导出中的当前原文投影（任务 task-12）。 */
import { describe, expect, it } from "vitest";
import {
  replaceCachedBlock,
  setCachedBlockNoTranslate,
} from "../src/cache/editCache";
import { createDeletedMarker } from "../src/cache/deletedMarker";
import { buildExportMarkdown } from "../src/export/exportMarkdown";
import { UI_TEXT } from "../src/i18n";
import { buildPreviewHtml } from "../src/preview/html";
import { buildPreviewModel } from "../src/preview/previewModel";
import { inspect, makeMd, SOURCE, translate } from "./helpers";

const LABELS = {
  sourceLanguage: "en",
  targetLanguage: "zh-CN",
  providerLabel: "Mock",
  fileLabel: "demo.md",
};

/** 在指定原文块上设置/取消“不翻译”标记。 */
function toggleNoTranslate(
  sourceText: string,
  cacheText: string | undefined,
  blockIndex: number,
  noTranslate: boolean,
) {
  return setCachedBlockNoTranslate({
    md: makeMd(),
    sourceText,
    cacheText,
    blockIndex,
    noTranslate,
  });
}

/** 找到某个类型的对齐块（必须带缓存）。 */
function alignedByKind(sourceText: string, cacheText: string, kind: string) {
  return inspect(sourceText, cacheText).alignment.blocks.find(
    (block) => block.source.kind === kind && block.cache,
  )!;
}

function blockView(
  model: ReturnType<typeof buildPreviewModel>,
  blockIndex: number,
) {
  return model.blocks.find((block) => block.blockIndex === blockIndex);
}

function idsIn(html: string): string[] {
  // 只匹配真正的 id 属性，避免把 data-cache-id 之类也算成 DOM id。
  return [...html.matchAll(/\sid="([^"]+)"/g)].map((match) => match[1]);
}

describe("skip flag preview projection", () => {
  it("projects the current source for a block with a human translation backup", async () => {
    const initial = await translate();
    const state = inspect(SOURCE, initial.cacheText);
    const paragraph = state.alignment.blocks.find(
      (block) => block.source.kind === "paragraph" && block.cache,
    )!;
    const human = replaceCachedBlock({
      cacheText: initial.cacheText,
      cache: state.cache,
      target: paragraph.cache!,
      content: "人工旧译文。",
      sourceHash: paragraph.source.hash,
      sourceKind: paragraph.source.kind,
      mode: "human",
      md: state.md,
    });
    const marked = toggleNoTranslate(
      SOURCE,
      human.text,
      paragraph.source.index,
      true,
    );

    const model = buildPreviewModel({
      sourceText: SOURCE,
      cacheText: marked.text,
      ...LABELS,
    });
    const view = blockView(model, paragraph.source.index)!;

    expect(marked.changed).toBe(true);
    expect(marked.noTranslate).toBe(true);
    expect(view.status).toBe("skipped");
    expect(view.statusLabel).toBe(UI_TEXT.preview.statusLabels.skipped);
    expect(view.noTranslate).toBe(true);
    expect(view.canToggleNoTranslate).toBe(true);
    expect(view.human).toBe(false);
    expect(view.stale).toBe(false);
    expect(view.targetRaw).toBe("First paragraph.");
    expect(view.targetHtml).toContain("First paragraph.");
    expect(view.targetHtml).not.toContain("人工旧译文");
    expect(view.canRetranslate).toBe(false);
    expect(view.canMarkSynced).toBe(false);
    expect(view.canEditTarget).toBe(false);
    expect(view.canBackTranslate).toBe(false);
    expect(model.counts).toEqual({
      total: 4,
      translated: 2,
      stale: 0,
      human: 0,
      untranslated: 0,
      copy: 2,
      pendingAnnotations: 0,
    });

    const exported = buildExportMarkdown({
      md: makeMd(),
      sourceText: SOURCE,
      cacheText: marked.text,
    });
    expect(exported.text).toContain("First paragraph.");
    expect(exported.text).not.toContain("人工旧译文");
    expect(exported.stats.copied).toBe(2);
    expect(exported.stats.translated).toBe(2);
    expect(exported.stats.human).toBe(0);
    expect(exported.warnings.join("\n")).not.toContain("译文锁定");
  });

  it("uses the source text changed after the mark in preview and export", async () => {
    const initial = await translate();
    const paragraph = alignedByKind(SOURCE, initial.cacheText, "paragraph");
    expect(paragraph.cache!.block.raw).toContain("First 段落");
    const marked = toggleNoTranslate(
      SOURCE,
      initial.cacheText,
      paragraph.source.index,
      true,
    );

    const changed = SOURCE.replace(
      "First paragraph.",
      "First paragraph revised after mark.",
    );
    const model = buildPreviewModel({
      sourceText: changed,
      cacheText: marked.text,
      ...LABELS,
    });
    const view = blockView(model, paragraph.source.index)!;

    expect(view.status).toBe("skipped");
    expect(view.stale).toBe(false);
    expect(view.targetRaw).toBe("First paragraph revised after mark.");
    expect(view.targetHtml).toContain("First paragraph revised after mark.");
    expect(view.targetHtml).not.toContain("First 段落");

    const exported = buildExportMarkdown({
      md: makeMd(),
      sourceText: changed,
      cacheText: marked.text,
    });
    expect(exported.text).toContain("First paragraph revised after mark.");
    expect(exported.text).not.toContain("First 段落");
    expect(exported.stats.stale).toBe(0);
    expect(exported.warnings.join("\n")).not.toContain("过期");
  });

  it("does not leak a deleted backup while marked, and keeps it on undo", async () => {
    const initial = await translate();
    const state = inspect(SOURCE, initial.cacheText);
    const paragraph = state.alignment.blocks.find(
      (block) => block.source.kind === "paragraph" && block.cache,
    )!;
    const deleted = replaceCachedBlock({
      cacheText: initial.cacheText,
      cache: state.cache,
      target: paragraph.cache!,
      content: createDeletedMarker({
        mode: "auto",
        content: paragraph.cache!.block.raw,
      }),
      sourceHash: paragraph.source.hash,
      sourceKind: paragraph.source.kind,
      mode: "deleted",
      md: state.md,
    });
    const marked = toggleNoTranslate(
      SOURCE,
      deleted.text,
      paragraph.source.index,
      true,
    );

    const model = buildPreviewModel({
      sourceText: SOURCE,
      cacheText: marked.text,
      ...LABELS,
    });
    const view = blockView(model, paragraph.source.index)!;
    expect(view.status).toBe("skipped");
    expect(view.targetRaw).toBe("First paragraph.");
    expect(view.targetHtml).toContain("First paragraph.");
    expect(model.counts.human).toBe(0);

    const exported = buildExportMarkdown({
      md: makeMd(),
      sourceText: SOURCE,
      cacheText: marked.text,
    });
    expect(exported.text).toContain("First paragraph.");
    expect(exported.stats.deleted).toBe(0);
    expect(exported.warnings.join("\n")).not.toContain("译文已删除");

    const undone = toggleNoTranslate(
      SOURCE,
      marked.text,
      paragraph.source.index,
      false,
    );
    expect(undone.text).toBe(deleted.text);
    const restored = buildPreviewModel({
      sourceText: SOURCE,
      cacheText: undone.text,
      ...LABELS,
    });
    const restoredView = blockView(restored, paragraph.source.index)!;
    expect(restoredView.status).toBe("deleted");
    expect(restoredView.human).toBe(true);
    expect(restoredView.targetRaw).toBe("");
    expect(restoredView.canToggleNoTranslate).toBe(true);
    const restoredExport = buildExportMarkdown({
      md: makeMd(),
      sourceText: SOURCE,
      cacheText: undone.text,
    });
    expect(restoredExport.stats.deleted).toBe(1);
  });

  it("restores the cached translation after the flag is removed", async () => {
    const initial = await translate();
    const state = inspect(SOURCE, initial.cacheText);
    const paragraph = state.alignment.blocks.find(
      (block) => block.source.kind === "paragraph" && block.cache,
    )!;
    const edited = replaceCachedBlock({
      cacheText: initial.cacheText,
      cache: state.cache,
      target: paragraph.cache!,
      content: "人工旧译文。",
      sourceHash: paragraph.source.hash,
      sourceKind: paragraph.source.kind,
      mode: "human",
      md: state.md,
    });
    const marked = toggleNoTranslate(
      SOURCE,
      edited.text,
      paragraph.source.index,
      true,
    );
    const undone = toggleNoTranslate(
      SOURCE,
      marked.text,
      paragraph.source.index,
      false,
    );

    expect(undone.text).toBe(edited.text);
    const model = buildPreviewModel({
      sourceText: SOURCE,
      cacheText: undone.text,
      ...LABELS,
    });
    const view = blockView(model, paragraph.source.index)!;
    expect(view.status).toBe("human");
    expect(view.noTranslate).toBeFalsy();
    expect(view.human).toBe(true);
    expect(view.stale).toBe(false);
    expect(view.targetRaw).toBe("人工旧译文。");
    expect(view.targetHtml).toContain("人工旧译文");
    expect(view.canEditTarget).toBe(true);
    expect(view.canBackTranslate).toBe(true);
    expect(model.counts.human).toBe(1);
    expect(model.counts.copy).toBe(1);

    const exported = buildExportMarkdown({
      md: makeMd(),
      sourceText: SOURCE,
      cacheText: undone.text,
    });
    expect(exported.text).toContain("人工旧译文");
    expect(exported.text).not.toContain("First paragraph.");
  });

  it("creates a copy backup when the mark happens before any cache", async () => {
    const state = inspect(SOURCE, "");
    const paragraph = state.alignment.blocks.find(
      (block) => block.source.kind === "paragraph",
    )!;
    const marked = toggleNoTranslate(
      SOURCE,
      undefined,
      paragraph.source.index,
      true,
    );

    expect(marked.text).toContain("noTranslate");
    const model = buildPreviewModel({
      sourceText: SOURCE,
      cacheText: marked.text,
      ...LABELS,
    });
    const view = blockView(model, paragraph.source.index)!;
    expect(view.status).toBe("skipped");
    expect(view.targetRaw).toBe("First paragraph.");
    expect(view.targetHtml).toContain("First paragraph.");
    expect(model.counts.copy).toBe(2);
    expect(model.counts.untranslated).toBe(2);
    expect(model.counts.human).toBe(0);

    const exported = buildExportMarkdown({
      md: makeMd(),
      sourceText: SOURCE,
      cacheText: marked.text,
    });
    expect(exported.text).toContain("First paragraph.");
    expect(exported.stats.translated).toBe(0);
    expect(exported.stats.human).toBe(0);
  });
});

describe("skip flag footnote and identifier projection", () => {
  const FOOTNOTE_SOURCE = [
    "# Notes",
    "",
    "Text with a footnote.[^1]",
    "",
    "[^1]: Footnote body.",
    "",
  ].join("\n");

  it("renders projected headings and footnotes without duplicating DOM ids", async () => {
    const initial = await translate(FOOTNOTE_SOURCE);
    const state = inspect(FOOTNOTE_SOURCE, initial.cacheText);
    const heading = state.alignment.blocks.find(
      (block) => block.source.kind === "heading",
    )!;
    const footnote = state.alignment.blocks.find(
      (block) => block.source.kind === "footnote",
    )!;
    expect(footnote).toBeTruthy();
    const marked = toggleNoTranslate(
      FOOTNOTE_SOURCE,
      initial.cacheText,
      heading.source.index,
      true,
    );
    const markedBoth = toggleNoTranslate(
      FOOTNOTE_SOURCE,
      marked.text,
      footnote.source.index,
      true,
    );

    const model = buildPreviewModel({
      sourceText: FOOTNOTE_SOURCE,
      cacheText: markedBoth.text,
      ...LABELS,
    });
    const headingView = blockView(model, heading.source.index)!;
    expect(headingView.targetHtml).toContain("tgt-");
    expect(headingView.targetHtml).not.toContain("src-");
    expect(headingView.targetHtml).toContain("Notes");
    expect(model.targetFootnotesHtml).toContain("Footnote body.");
    expect(model.targetFootnotesHtml).not.toContain("脚注 body.");
    expect(model.sourceFootnotesHtml).toContain("Footnote body.");

    const html = buildPreviewHtml({
      model,
      layout: "split",
      nonce: "test-nonce",
      csp: "default-src 'none'",
      cssHref: "preview.css",
      scriptHref: "preview.js",
      katexHref: "katex.css",
    });
    const allIds = idsIn(html);
    expect(allIds.length).toBeGreaterThan(0);
    expect(new Set(allIds).size).toBe(allIds.length);
  });

  it("marks virtual blocks as not toggleable and real blocks as toggleable", async () => {
    const initial = await translate();
    const state = inspect(SOURCE, initial.cacheText);
    const heading = state.alignment.blocks.find(
      (block) => block.source.kind === "heading",
    )!;
    const paragraph = state.alignment.blocks.find(
      (block) => block.source.kind === "paragraph",
    )!;
    const standaloneAnchor = "<!-- mbs:" + JSON.stringify({
      id: "standalone-1",
      kind: "paragraph",
      src: "t-" + heading.source.hash,
      dst: "paragraph-" + heading.source.hash,
      mode: "target",
    }) + " -->";
    const model = buildPreviewModel({
      sourceText: SOURCE,
      cacheText:
        initial.cacheText +
        "\n\n" +
        standaloneAnchor +
        "\n\n独立译文。\n",
      ...LABELS,
      pendingSource: {
        edits: new Map(),
        deletions: new Set([paragraph.source.index]),
        insertions: [
          {
            id: "pending-1",
            afterIndex: heading.source.index,
            text: "## Inserted heading",
          },
        ],
      },
    });

    const pending = model.blocks.find(
      (block) => block.pendingInsertId === "pending-1",
    )!;
    const standalone = model.blocks.find(
      (block) => block.standaloneTargetId === "standalone-1",
    )!;
    expect(pending.canToggleNoTranslate).toBe(false);
    expect(standalone.canToggleNoTranslate).toBe(false);
    expect(
      blockView(model, paragraph.source.index)!.canToggleNoTranslate,
    ).toBe(false);
    expect(
      blockView(model, heading.source.index)!.canToggleNoTranslate,
    ).toBe(true);
  });

  it("exposes toggle eligibility before any cache exists", () => {
    const model = buildPreviewModel({ sourceText: SOURCE, ...LABELS });
    expect(model.blocks.length).toBeGreaterThan(0);
    expect(
      model.blocks.every((block) => block.canToggleNoTranslate === true),
    ).toBe(true);
  });
});
