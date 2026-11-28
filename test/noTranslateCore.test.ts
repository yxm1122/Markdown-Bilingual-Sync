/** 测试：不翻译标记的持久化、状态推导与同步核心行为。 */
import { describe, expect, it } from "vitest";
import { createDeletedMarker } from "../src/cache/deletedMarker";
import {
  replaceCachedBlock,
  setCachedBlockNoTranslate,
} from "../src/cache/editCache";
import { createSummaryMarker } from "../src/cache/summaryMarker";
import { parseCacheDocument, serializeAnchor } from "../src/markdown/anchors";
import { parseMarkdownDocument } from "../src/markdown/segmenter";
import {
  syncDocument,
  type SyncAnnotationInput,
  type SyncOptions,
} from "../src/sync/sync";
import { MockTranslationProvider } from "../src/translation/mockProvider";
import type {
  TranslationItem,
  TranslationProvider,
} from "../src/translation/types";
import { blockHash } from "../src/util/hash";
import { SOURCE, inspect, makeMd, translate } from "./helpers";

function marked(
  sourceText: string,
  cacheText: string | undefined,
  blockIndex: number,
  noTranslate = true,
) {
  return setCachedBlockNoTranslate({
    md: makeMd(),
    sourceText,
    cacheText,
    blockIndex,
    noTranslate,
  });
}

function statuses(sourceText: string, cacheText: string) {
  return inspect(sourceText, cacheText).alignment.blocks.map(
    (block) => block.status,
  );
}

/** 按块类型生成结构合法的假译文；仅在需要确认“是否发送给 Provider”时使用。 */
function translateItem(item: TranslationItem): string {
  if (item.kind === "heading") {
    return item.text.replace(/^(#{1,6}\s+)/, "$1译 ");
  }
  if (item.kind === "list") {
    return item.text
      .split("\n")
      .map((line) =>
        line.replace(/^(\s*(?:[-*+]|\d+[.)])\s+)/, "$1译 "),
      )
      .join("\n");
  }
  return "译 " + item.text;
}

function spyProvider() {
  const requests: TranslationItem[][] = [];
  const provider: TranslationProvider = {
    id: "spy",
    label: "Spy",
    async translate(request) {
      requests.push(request.items.map((item) => ({ ...item })));
      return request.items.map((item) => ({
        id: item.id,
        text: translateItem(item),
      }));
    },
  };
  return { provider, requests };
}

function options(
  provider: TranslationProvider,
  sourceText: string,
  extra: Partial<SyncOptions> = {},
): SyncOptions {
  return {
    md: makeMd(),
    sourceText,
    provider,
    sourceLanguage: "en",
    targetLanguage: "zh-CN",
    retranslateStale: false,
    ...extra,
  };
}

describe("setCachedBlockNoTranslate", () => {
  it("creates a copy entry with the flag when no cache exists yet", () => {
    const sourceText = "# H\n\nFirst.\n\nSecond.\n";
    const result = marked(sourceText, undefined, 1);

    expect(result.changed).toBe(true);
    expect(result.noTranslate).toBe(true);
    const parsed = parseCacheDocument(result.text, makeMd());
    expect(parsed.untracked).toHaveLength(0);
    expect(parsed.blocks).toHaveLength(1);
    const entry = parsed.blocks[0];
    const source = parseMarkdownDocument(sourceText, makeMd()).blocks[1];
    expect(entry.anchor.mode).toBe("copy");
    expect(entry.anchor.noTranslate).toBe(true);
    expect(entry.anchor.src).toBe(source.hash);
    expect(entry.block.raw).toBe("First.");
    expect(statuses(sourceText, result.text)).toEqual([
      "untranslated",
      "skipped",
      "untranslated",
    ]);
  });

  it("only changes the flag on a cached block and is idempotent", async () => {
    const initial = await translate();
    const before = inspect(SOURCE, initial.cacheText);
    const paragraph = before.alignment.blocks[1];

    const first = marked(SOURCE, initial.cacheText, paragraph.source.index);
    expect(first.changed).toBe(true);
    const after = inspect(SOURCE, first.text);
    const entry = after.cache.blocks.find(
      (item) => item.anchor.id === paragraph.cache!.anchor.id,
    );
    expect(entry).toBeTruthy();
    expect(entry!.anchor.mode).toBe(paragraph.cache!.anchor.mode);
    expect(entry!.anchor.src).toBe(paragraph.cache!.anchor.src);
    expect(entry!.anchor.dst).toBe(paragraph.cache!.anchor.dst);
    expect(entry!.anchor.noTranslate).toBe(true);
    expect(entry!.block.raw).toBe(paragraph.cache!.block.raw);
    expect(after.alignment.blocks[1].status).toBe("skipped");
    expect(after.alignment.blocks[1].human).toBe(false);
    expect(after.alignment.blocks[1].stale).toBe(false);

    const second = marked(SOURCE, first.text, paragraph.source.index);
    expect(second.changed).toBe(false);
    expect(second.text).toBe(first.text);
    expect(second.noTranslate).toBe(true);
  });

  it("restores a human translation exactly when unmarked", async () => {
    const initial = await translate();
    const before = inspect(SOURCE, initial.cacheText);
    const paragraph = before.alignment.blocks[1];
    const human = replaceCachedBlock({
      cacheText: initial.cacheText,
      cache: before.cache,
      target: paragraph.cache!,
      content: "人工译文。",
      sourceHash: paragraph.source.hash,
      sourceKind: paragraph.source.kind,
      mode: "human",
      md: before.md,
    });

    const flag = marked(SOURCE, human.text, paragraph.source.index);
    expect(statuses(SOURCE, flag.text)[1]).toBe("skipped");

    const restored = marked(SOURCE, flag.text, paragraph.source.index, false);
    expect(restored.changed).toBe(true);
    expect(restored.text).toBe(human.text);
    const view = inspect(SOURCE, restored.text);
    expect(view.alignment.blocks[1].status).toBe("human");
    expect(view.alignment.blocks[1].cache!.block.raw).toBe("人工译文。");
    expect(view.alignment.blocks[1].cache!.anchor.noTranslate).toBeUndefined();
  });

  it("restores a deleted tombstone backup when unmarked", async () => {
    const initial = await translate();
    const before = inspect(SOURCE, initial.cacheText);
    const paragraph = before.alignment.blocks[1];
    const deleted = replaceCachedBlock({
      cacheText: initial.cacheText,
      cache: before.cache,
      target: paragraph.cache!,
      content: createDeletedMarker({
        mode: "auto",
        content: paragraph.cache!.block.raw,
      }),
      sourceHash: paragraph.source.hash,
      sourceKind: paragraph.source.kind,
      mode: "deleted",
      md: before.md,
    });

    const flag = marked(SOURCE, deleted.text, paragraph.source.index);
    expect(flag.changed).toBe(true);
    expect(statuses(SOURCE, flag.text)[1]).toBe("skipped");
    expect(flag.text).toContain("mbs-deleted:");

    const synced = await syncDocument(
      options(new MockTranslationProvider(), SOURCE, {
        cacheText: flag.text,
        retranslateAll: true,
        retranslateStale: true,
      }),
    );
    expect(statuses(SOURCE, synced.cacheText)[1]).toBe("skipped");
    expect(synced.cacheText).toContain("mbs-deleted:");
    expect(inspect(SOURCE, synced.cacheText).alignment.blocks[1].cache!.anchor.mode).toBe(
      "deleted",
    );

    const restored = marked(
      SOURCE,
      synced.cacheText,
      paragraph.source.index,
      false,
    );
    expect(statuses(SOURCE, restored.text)[1]).toBe("deleted");
    expect(inspect(SOURCE, restored.text).alignment.blocks[1].human).toBe(true);
  });

  it("removes a copy placeholder for an untranslated translatable block", async () => {
    const cacheOne = await translate("# H\n\nA.\n\nC.\n");
    const sourceTwo = "# H\n\nA.\n\nB.\n\nC.\n";

    const flag = marked(sourceTwo, cacheOne.cacheText, 2);
    expect(flag.changed).toBe(true);
    expect(statuses(sourceTwo, flag.text)).toEqual([
      "translated",
      "translated",
      "skipped",
      "translated",
    ]);
    expect(parseCacheDocument(flag.text, makeMd()).blocks).toHaveLength(4);

    const cancel = marked(sourceTwo, flag.text, 2, false);
    expect(cancel.changed).toBe(true);
    expect(cancel.text).toBe(cacheOne.cacheText);
    expect(statuses(sourceTwo, cancel.text)).toEqual([
      "translated",
      "translated",
      "untranslated",
      "translated",
    ]);

    const synced = await syncDocument(
      options(new MockTranslationProvider(), sourceTwo, {
        cacheText: cancel.text,
      }),
    );
    expect(synced.translatedCount).toBe(1);
    expect(statuses(sourceTwo, synced.cacheText)).toEqual([
      "translated",
      "translated",
      "translated",
      "translated",
    ]);
  });

  it("keeps the natural copy of a non-translatable block", async () => {
    const initial = await translate();
    const code = inspect(SOURCE, initial.cacheText).alignment.blocks[3];
    expect(code.status).toBe("copy");

    const flag = marked(SOURCE, initial.cacheText, code.source.index);
    expect(flag.changed).toBe(true);
    expect(statuses(SOURCE, flag.text)[3]).toBe("skipped");

    const cancel = marked(SOURCE, flag.text, code.source.index, false);
    expect(cancel.changed).toBe(true);
    expect(cancel.text).toBe(initial.cacheText);
    expect(statuses(SOURCE, cancel.text)[3]).toBe("copy");
  });

  it("preserves frontmatter, summary and target-only blocks when inserting", () => {
    const sourceText =
      "---\ntitle: demo\n---\n\nAlpha.\n\nNew paragraph.\n\nBeta.\n";
    const source = parseMarkdownDocument(sourceText, makeMd());
    const alpha = source.blocks[0];
    const beta = source.blocks[2];
    const summary = createSummaryMarker({
      text: "摘要正文",
      sourceHash: "abc",
      updatedAt: "2024-01-01T00:00:00.000Z",
    });
    const alphaAnchor = serializeAnchor({
      id: "alpha",
      kind: "paragraph",
      src: alpha.hash,
      dst: blockHash("paragraph", "甲译文。"),
      mode: "human",
    });
    const betaAnchor = serializeAnchor({
      id: "beta",
      kind: "paragraph",
      src: beta.hash,
      dst: blockHash("paragraph", "乙译文。"),
      mode: "human",
    });
    const targetAnchor = serializeAnchor({
      id: "target-one",
      kind: "paragraph",
      src: "start",
      dst: blockHash("paragraph", "目标译文。"),
      mode: "target",
    });
    const cacheText = [
      "---",
      "title: demo",
      "---",
      "",
      summary,
      "",
      alphaAnchor,
      "",
      "甲译文。",
      "",
      targetAnchor,
      "",
      "目标译文。",
      "",
      betaAnchor,
      "",
      "乙译文。",
      "",
    ].join("\n");

    const result = marked(sourceText, cacheText, 1);
    expect(result.changed).toBe(true);
    const parsed = parseCacheDocument(result.text, makeMd());
    expect(parsed.untracked).toHaveLength(0);
    expect(parsed.frontmatter?.raw).toBe("---\ntitle: demo\n---");
    expect(result.text.startsWith("---\ntitle: demo\n---")).toBe(true);
    expect(parsed.summary?.text).toBe("摘要正文");
    expect(parsed.targetBlocks).toHaveLength(1);
    expect(parsed.targetBlocks[0].block.raw).toBe("目标译文。");
    expect(parsed.blocks.map((block) => block.anchor.id)).toEqual([
      "alpha",
      expect.any(String),
      "beta",
    ]);
    expect(parsed.blocks[1].anchor.mode).toBe("copy");
    expect(parsed.blocks[1].anchor.noTranslate).toBe(true);
    expect(parsed.blocks[1].block.raw).toBe("New paragraph.");
    expect(statuses(sourceText, result.text)).toEqual([
      "human",
      "skipped",
      "human",
    ]);

    const cancel = marked(sourceText, result.text, 1, false);
    expect(cancel.text).toBe(cacheText);
  });

  it("rejects untracked caches and invalid block indexes", async () => {
    const initial = await translate();
    const loose = initial.cacheText + "\n\nLoose paragraph.\n";
    expect(() => marked(SOURCE, loose, 1)).toThrow(/未加锚点/);
    expect(() => marked(SOURCE, initial.cacheText, 9)).toThrow(/定位/);
    expect(() => marked(SOURCE, initial.cacheText, -1)).toThrow(/定位/);
    const noop = marked(SOURCE, undefined, 1, false);
    expect(noop.changed).toBe(false);
    expect(noop.text).toBe("");
  });
});

describe("sync with noTranslate flag", () => {
  it("never sends a flagged block to the provider", async () => {
    const initial = await translate();
    const before = inspect(SOURCE, initial.cacheText);
    const paragraph = before.alignment.blocks[1];
    const flag = marked(SOURCE, initial.cacheText, paragraph.source.index);
    const flaggedId = inspect(SOURCE, flag.text).alignment.blocks[1].cache!.anchor.id;

    const spy = spyProvider();
    const full = await syncDocument(
      options(spy.provider, SOURCE, {
        cacheText: flag.text,
        retranslateAll: true,
        retranslateStale: true,
      }),
    );
    const sent = spy.requests.flat().map((item) => item.id);
    expect(sent.length).toBeGreaterThan(0);
    expect(sent).not.toContain(flaggedId);
    const fullView = inspect(SOURCE, full.cacheText);
    expect(fullView.alignment.blocks[1].status).toBe("skipped");
    expect(fullView.alignment.blocks[1].cache!.anchor.mode).toBe(
      paragraph.cache!.anchor.mode,
    );
    expect(fullView.alignment.blocks[1].cache!.block.raw).toBe(
      paragraph.cache!.block.raw,
    );

    const selectiveSpy = spyProvider();
    const selective = await syncDocument(
      options(selectiveSpy.provider, SOURCE, {
        cacheText: flag.text,
        retranslateAll: true,
        retranslateStale: true,
        onlySourceIndexes: new Set([paragraph.source.index]),
        includeHuman: true,
      }),
    );
    expect(selectiveSpy.requests).toHaveLength(0);
    expect(statuses(SOURCE, selective.cacheText)).toEqual([
      "translated",
      "skipped",
      "translated",
      "copy",
    ]);
  });

  it("keeps the flag and backup when the source changes", async () => {
    const initial = await translate();
    const before = inspect(SOURCE, initial.cacheText);
    const paragraph = before.alignment.blocks[1];
    const flag = marked(SOURCE, initial.cacheText, paragraph.source.index);
    const flaggedId = inspect(SOURCE, flag.text).alignment.blocks[1].cache!.anchor.id;
    const changed = SOURCE.replace(
      "First paragraph.",
      "First paragraph changed.",
    );

    const spy = spyProvider();
    const synced = await syncDocument(
      options(spy.provider, changed, {
        cacheText: flag.text,
        retranslateAll: true,
        retranslateStale: true,
      }),
    );
    expect(spy.requests.flat().map((item) => item.id)).not.toContain(flaggedId);
    const after = inspect(changed, synced.cacheText);
    const entry = after.alignment.blocks[1];
    expect(entry.status).toBe("skipped");
    expect(entry.stale).toBe(false);
    expect(entry.cache!.anchor.src).toBe(paragraph.cache!.anchor.src);
    expect(entry.cache!.anchor.dst).toBe(paragraph.cache!.anchor.dst);
    expect(entry.cache!.block.raw).toBe(paragraph.cache!.block.raw);
    expect(synced.cacheText).not.toContain("First paragraph changed.");

    const restored = marked(
      changed,
      synced.cacheText,
      paragraph.source.index,
      false,
    );
    const translated = await syncDocument(
      options(new MockTranslationProvider(), changed, {
        cacheText: restored.text,
        retranslateStale: true,
      }),
    );
    expect(translated.translatedCount).toBe(1);
    expect(statuses(changed, translated.cacheText)[1]).toBe("translated");
  });

  it("does not let pending annotations wake a flagged block", async () => {
    const initial = await translate();
    const before = inspect(SOURCE, initial.cacheText);
    const paragraph = before.alignment.blocks[1];
    const flag = marked(SOURCE, initial.cacheText, paragraph.source.index);
    const flaggedId = inspect(SOURCE, flag.text).alignment.blocks[1].cache!.anchor.id;
    const annotation: SyncAnnotationInput = {
      id: "ann-1",
      blockId: flaggedId,
      sourceIndex: paragraph.source.index,
      sourceHash: paragraph.source.hash,
      kind: "note",
      text: "请调整语气",
      pending: true,
    };

    const spy = spyProvider();
    const result = await syncDocument(
      options(spy.provider, SOURCE, {
        cacheText: flag.text,
        retranslateAll: true,
        retranslateStale: true,
        onlySourceIndexes: new Set([paragraph.source.index]),
        includeHuman: true,
        annotations: [annotation],
      }),
    );
    expect(spy.requests).toHaveLength(0);
    expect(result.annotationOutcomes).toHaveLength(0);
    expect(inspect(SOURCE, result.cacheText).alignment.blocks[1].status).toBe(
      "skipped",
    );
    expect(result.cacheText).toContain('"noTranslate":true');
  });

  it("preserves hand-edited dst evidence across a full retranslation", async () => {
    const initial = await translate();
    const before = inspect(SOURCE, initial.cacheText);
    const paragraph = before.alignment.blocks[1];
    const handEdited = paragraph.cache!.block.raw + "（手改）";
    const editedText = initial.cacheText.replace(
      paragraph.cache!.block.raw,
      handEdited,
    );
    expect(inspect(SOURCE, editedText).alignment.blocks[1].human).toBe(true);

    const flag = marked(SOURCE, editedText, paragraph.source.index);
    const spy = spyProvider();
    const synced = await syncDocument(
      options(spy.provider, SOURCE, {
        cacheText: flag.text,
        retranslateAll: true,
        retranslateStale: true,
      }),
    );
    const entry = inspect(SOURCE, synced.cacheText).alignment.blocks[1];
    expect(entry.status).toBe("skipped");
    expect(entry.cache!.block.raw).toBe(handEdited);
    expect(entry.cache!.anchor.dst).toBe(paragraph.cache!.anchor.dst);
    expect(entry.cache!.anchor.dst).not.toBe(entry.cache!.block.hash);
    expect(spy.requests.flat().map((item) => item.id)).not.toContain(
      entry.cache!.anchor.id,
    );

    const restored = marked(SOURCE, synced.cacheText, paragraph.source.index, false);
    const view = inspect(SOURCE, restored.text).alignment.blocks[1];
    expect(view.human).toBe(true);
    expect(view.cache!.block.raw).toBe(handEdited);
  });

  it("keeps the flag through partial sync snapshots", async () => {
    const initial = await translate();
    const before = inspect(SOURCE, initial.cacheText);
    const paragraph = before.alignment.blocks[1];
    const flag = marked(SOURCE, initial.cacheText, paragraph.source.index);
    const commits: string[] = [];
    const partial: TranslationProvider = {
      id: "partial",
      label: "Partial",
      async translate(request, _signal, _progress, onChunk) {
        const first = request.items[0];
        await onChunk?.(
          [{ id: first.id, text: translateItem(first) }],
          1,
          request.items.length,
        );
        throw new Error("后续批次失败");
      },
    };

    const result = await syncDocument(
      options(partial, SOURCE, {
        cacheText: flag.text,
        retranslateAll: true,
        allowPartial: true,
        onCacheCommit: async (cacheText) => {
          commits.push(cacheText);
        },
      }),
    );
    expect(result.partial).toBe(true);
    expect(commits.length).toBeGreaterThan(0);
    for (const cacheText of commits) {
      expect(cacheText).toContain('"noTranslate":true');
      expect(statuses(SOURCE, cacheText)[1]).toBe("skipped");
    }
    expect(statuses(SOURCE, result.cacheText)[1]).toBe("skipped");
    expect(result.cacheText).toContain('"noTranslate":true');
  });

  it("retranslates normally after the flag is cancelled", async () => {
    const initial = await translate();
    const before = inspect(SOURCE, initial.cacheText);
    const paragraph = before.alignment.blocks[1];
    const flag = marked(SOURCE, initial.cacheText, paragraph.source.index);
    const restored = marked(SOURCE, flag.text, paragraph.source.index, false);
    expect(restored.text).toBe(initial.cacheText);

    const spy = spyProvider();
    const result = await syncDocument(
      options(spy.provider, SOURCE, {
        cacheText: restored.text,
        retranslateAll: true,
      }),
    );
    expect(spy.requests.flat()).toHaveLength(3);
    expect(result.cacheText).not.toContain("noTranslate");
    expect(statuses(SOURCE, result.cacheText)).toEqual([
      "translated",
      "translated",
      "translated",
      "copy",
    ]);
  });
});
describe("noTranslate edge coverage", () => {
  it("creates a flagged copy for an uncached non-translatable block", () => {
    const sourceText = "# H\n\nText.\n\n~~~ts\nconst value = 1;\n~~~\n";
    const source = parseMarkdownDocument(sourceText, makeMd());
    const code = source.blocks.find((block) => block.kind === "code")!;
    const flag = marked(sourceText, undefined, code.index);
    expect(flag.changed).toBe(true);
    const entry = parseCacheDocument(flag.text, makeMd()).blocks[0];
    expect(entry.anchor.mode).toBe("copy");
    expect(entry.anchor.noTranslate).toBe(true);
    expect(statuses(sourceText, flag.text)[code.index]).toBe("skipped");

    // 非翻译块没有“待翻译”可恢复，取消后保留天然 copy。
    const cancel = marked(sourceText, flag.text, code.index, false);
    expect(cancel.changed).toBe(true);
    expect(parseCacheDocument(cancel.text, makeMd()).blocks[0].anchor.mode).toBe(
      "copy",
    );
    expect(statuses(sourceText, cancel.text)[code.index]).toBe("copy");
  });

  it("keeps the flag when another single-block edit writes content", async () => {
    const initial = await translate();
    const before = inspect(SOURCE, initial.cacheText);
    const paragraph = before.alignment.blocks[1];
    const flag = marked(SOURCE, initial.cacheText, paragraph.source.index);
    const flagged = inspect(SOURCE, flag.text);
    const target = flagged.cache.blocks.find(
      (item) => item.anchor.id === paragraph.cache!.anchor.id,
    )!;

    const replaced = replaceCachedBlock({
      cacheText: flag.text,
      cache: flagged.cache,
      target,
      content: "新的备份译文。",
      sourceHash: paragraph.source.hash,
      sourceKind: paragraph.source.kind,
      mode: "auto",
      md: flagged.md,
    });
    const entry = inspect(SOURCE, replaced.text).cache.blocks.find(
      (item) => item.anchor.id === target.anchor.id,
    )!;
    expect(entry.anchor.noTranslate).toBe(true);
    expect(entry.block.raw).toBe("新的备份译文。");
    expect(statuses(SOURCE, replaced.text)[1]).toBe("skipped");
  });

  it("keeps a flagged copied block's old content when the source changes", async () => {
    const initial = await translate();
    const code = inspect(SOURCE, initial.cacheText).alignment.blocks[3];
    const flag = marked(SOURCE, initial.cacheText, code.source.index);
    const changed = SOURCE.replace("const value = 1;", "const value = 2;");
    const synced = await syncDocument(
      options(new MockTranslationProvider(), changed, {
        cacheText: flag.text,
      }),
    );
    expect(synced.copiedCount).toBe(0);
    const entry = inspect(changed, synced.cacheText).alignment.blocks[3];
    expect(entry.status).toBe("skipped");
    expect(entry.cache!.block.raw).toBe(code.cache!.block.raw);
    expect(synced.cacheText).not.toContain("const value = 2;");

    const cancel = marked(changed, synced.cacheText, code.source.index, false);
    expect(statuses(changed, cancel.text)[3]).toBe("copy-stale");
    const recopied = await syncDocument(
      options(new MockTranslationProvider(), changed, {
        cacheText: cancel.text,
      }),
    );
    expect(recopied.copiedCount).toBe(1);
    expect(recopied.cacheText).toContain("const value = 2;");
  });
});

