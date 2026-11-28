/** Service/host integration: reversible source-only blocks, guarded writes, and no provider calls. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { SyncService } from "../src/sync/syncService";
import { PreviewManager } from "../src/preview/previewManager";
import { OperationScheduler } from "../src/status/operationScheduler";
import { TranslationTaskMonitor } from "../src/status/taskMonitor";
import { alignDocument } from "../src/markdown/align";
import { parseCacheDocument } from "../src/markdown/anchors";
import { parseMarkdownDocument } from "../src/markdown/segmenter";
import { serializeCacheDocument } from "../src/sync/sync";
import { blockHash } from "../src/util/hash";
import { makeMd } from "./helpers";
import type { CacheStore } from "../src/cache/cacheStore";
import type { GlossaryStore } from "../src/glossary/glossaryStore";
import type { ExportService } from "../src/export/exportService";
import type { AnchorMode } from "../src/markdown/types";
import type { TranslationRequest } from "../src/translation/types";

const state = vi.hoisted(() => ({ source: "Hello world.", panels: [] as unknown[] }));
vi.mock("vscode", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./vscodeStub")>();
  const base = actual.vscodeStub;
  class TestUri extends base.Uri {
    static parse(value: string) { return new TestUri(value.replace(/^file:\/\//, "")); }
  }
  return {
    ...base,
    Uri: TestUri,
    ViewColumn: { Active: -1 },
    workspace: {
      ...base.workspace,
      workspaceFolders: [{ uri: TestUri.file("/project"), name: "project", index: 0 }],
      getWorkspaceFolder: () => ({ uri: TestUri.file("/project"), name: "project", index: 0 }),
      getConfiguration: () => ({ get: (key: string, fallback: unknown) => key === "sourceLanguage" ? "en" : key === "targetLanguage" ? "zh-CN" : fallback }),
      asRelativePath: (uri: { fsPath: string }) => uri.fsPath,
      openTextDocument: async () => ({ uri: TestUri.file("/project/demo.md"), languageId: "markdown", isDirty: false, getText: () => state.source, save: async () => true }),
      fs: { ...base.workspace.fs, readFile: async () => { throw { code: "FileNotFound" }; } },
    },
    window: {
      ...base.window,
      activeColorTheme: { kind: 2 },
      onDidChangeActiveTextEditor: () => ({ dispose() {} }),
      createWebviewPanel: () => {
        const listeners = new Set<() => void>();
        const panel = {
          active: true,
          webview: { html: "", cspSource: "file:", options: {}, onDidReceiveMessage: () => ({ dispose() {} }), postMessage: vi.fn(async () => true), asWebviewUri: (uri: unknown) => uri },
          reveal: vi.fn(),
          onDidChangeViewState: () => ({ dispose() {} }),
          onDidDispose: (callback: () => void) => { listeners.add(callback); return { dispose: () => listeners.delete(callback) }; },
          dispose: () => { for (const callback of [...listeners]) callback(); listeners.clear(); },
        };
        state.panels.push(panel);
        return panel;
      },
    },
  };
});

class MemoryCache {
  text?: string;
  writes = 0;
  getCacheUri() { return vscode.Uri.file("/storage/demo.zh.md"); }
  async read() { return this.text; }
  async write(_uri: vscode.Uri, text: string) { this.text = text; this.writes++; }
}
const md = makeMd();
const uri = () => vscode.Uri.file("/project/demo.md");
function seed(targets: string[], mode: AnchorMode = "auto") {
  const source = parseMarkdownDocument(state.source, md);
  return serializeCacheDocument(undefined, source.blocks.map((block, index) => ({
    anchor: { id: "block_" + index, kind: block.kind, src: block.hash, dst: blockHash(block.kind, targets[index]), mode },
    content: targets[index],
  })));
}
function harness(targets?: string[], mode: AnchorMode = "auto") {
  const store = new MemoryCache();
  if (targets) store.text = seed(targets, mode);
  const requests: TranslationRequest[] = [];
  const review = vi.fn(async () => []);
  const service = new SyncService(
    store as unknown as CacheStore,
    { load: async () => ({ entries: [], warnings: [] }), loadFor: async () => ({ entries: [], warnings: [] }) } as unknown as GlossaryStore,
    { id: "test", label: "Test", supportsReview: true, supportsAnnotations: true, async translate(request) { requests.push(request); return request.items.map(item => ({ id: item.id, text: "译文：" + item.text })); }, review },
    { appendLine: vi.fn() } as unknown as vscode.OutputChannel,
  );
  const aligned = () => alignDocument(parseMarkdownDocument(state.source, md).blocks, parseCacheDocument(store.text ?? "", md)).blocks;
  return { store, requests, review, service, aligned };
}
const managers: PreviewManager[] = [];
const schedulers: OperationScheduler[] = [];
beforeEach(() => { state.source = "Hello world."; state.panels.length = 0; });
afterEach(() => { for (const manager of managers.splice(0)) manager.dispose(); for (const scheduler of schedulers.splice(0)) scheduler.dispose(); });

async function host(service: SyncService) {
  const monitor = new TranslationTaskMonitor();
  const scheduler = new OperationScheduler(monitor, () => 1);
  schedulers.push(scheduler);
  const manager = new PreviewManager(
    { extensionUri: vscode.Uri.file("/extension"), globalState: { get: (_key: string, fallback?: unknown) => fallback, update: async () => undefined } } as unknown as vscode.ExtensionContext,
    service,
    {} as ExportService,
    { appendLine: vi.fn() } as unknown as vscode.OutputChannel,
    monitor,
    scheduler,
  );
  managers.push(manager);
  manager.open(uri());
  const session = [...(manager as unknown as { panels: Map<string, { ready: Promise<void>; onMessage(message: unknown): Promise<void> }> }).panels.values()][0];
  await session.ready;
  return { monitor, session };
}

describe("no-translation service integration", () => {
  it("marks only an untranslated block without calling the provider and restores pending state", async () => {
    const { service, store, aligned, requests } = harness();
    await service.setBlockNoTranslate(uri(), 0, true);
    expect(aligned()[0].status).toBe("skipped");
    expect(aligned()[0].cache?.anchor.noTranslate).toBe(true);
    expect(requests).toHaveLength(0);
    await service.setBlockNoTranslate(uri(), 0, true);
    expect(store.writes).toBe(1);
    await service.setBlockNoTranslate(uri(), 0, false);
    expect(aligned()[0].status).toBe("untranslated");
    expect(aligned()[0].cache).toBeUndefined();
    expect(requests).toHaveLength(0);
    await service.sync(uri(), true);
    expect(requests).toHaveLength(1);
    expect(aligned()[0].status).toBe("translated");
  });

  it("preserves a human translation and its original baseline through sync and unmark", async () => {
    const { service, store, aligned, requests } = harness(["人工译文。"], "human");
    const before = store.text;
    const anchor = { ...aligned()[0].cache!.anchor };
    await service.setBlockNoTranslate(uri(), 0, true);
    state.source = "Hello updated world.";
    await service.sync(uri(), true);
    await service.retranslateAll(uri());
    expect(requests).toHaveLength(0);
    expect(aligned()[0].cache?.block.raw).toBe("人工译文。");
    expect(aligned()[0].cache?.anchor).toMatchObject({ ...anchor, noTranslate: true });
    await service.setBlockNoTranslate(uri(), 0, false);
    expect(aligned()[0].status).toBe("human-stale");
    expect(aligned()[0].cache?.anchor).toEqual(anchor);
    expect(store.text).toBe(before);
  });

  it("never sends a marked block in a full retranslation of mixed content", async () => {
    state.source = "First paragraph.\n\nSecond paragraph.";
    const { service, requests, aligned } = harness(["第一段。", "第二段。"]);
    await service.setBlockNoTranslate(uri(), 0, true);
    await service.retranslateAll(uri());
    expect(requests.flatMap(request => request.items.map(item => item.text))).toEqual(["Second paragraph."]);
    expect(aligned()[0].cache?.anchor.noTranslate).toBe(true);
    expect(aligned()[0].cache?.block.raw).toBe("第一段。");
  });

  it("rejects stale source or cache guards without changing the cache", async () => {
    const { service, store, aligned } = harness(["译文。"]);
    const before = store.text;
    await expect(service.setBlockNoTranslate(uri(), 0, true, { sourceHash: "stale" })).rejects.toThrow();
    await expect(service.setBlockNoTranslate(uri(), 0, true, { cacheId: "another" })).rejects.toThrow();
    await expect(service.setBlockNoTranslate(uri(), 0, true, { cacheDst: "another" })).rejects.toThrow();
    expect(store.text).toBe(before);
    expect(store.writes).toBe(0);
    const current = aligned()[0];
    await service.setBlockNoTranslate(uri(), 0, true, { sourceHash: current.source.hash, cacheId: current.cache!.anchor.id, cacheDst: current.cache!.anchor.dst });
    expect(aligned()[0].status).toBe("skipped");
  });

  it("blocks target writes and AI operations until the explicit flag is cleared", async () => {
    const { service, store, requests, review } = harness(["备份译文。"]);
    await service.setBlockNoTranslate(uri(), 0, true);
    const before = store.text;
    for (const operation of [
      () => service.retranslateBlock(uri(), 0),
      () => service.saveTargetEdit(uri(), 0, "不允许覆盖"),
      () => service.deleteTargetBlock(uri(), 0),
      () => service.backTranslateBlock(uri(), 0),
      () => service.markSynced(uri(), 0),
      () => service.reviewBlock(uri(), 0),
    ]) await expect(operation()).rejects.toThrow(/不翻译|Do not translate/);
    await service.reviewBlocks(uri());
    expect(requests).toHaveLength(0);
    expect(review).toHaveBeenCalledTimes(0);
    expect(store.text).toBe(before);
  });

  it("does not turn a hidden translation into a target-only block when the source is deleted", async () => {
    state.source = "First paragraph.\n\nSecond paragraph.";
    const previous = state.source;
    const { service, store } = harness(["隐藏译文。", "保留译文。"], "human");
    await service.setBlockNoTranslate(uri(), 0, true);
    state.source = "Second paragraph.";
    await service.detachDeletedSourceBlocks(uri(), previous, [0]);
    const cache = parseCacheDocument(store.text ?? "", md);
    expect(cache.targetBlocks).toHaveLength(0);
    expect(cache.blocks).toHaveLength(1);
    expect(cache.blocks[0].block.raw).toBe("保留译文。");
    expect(store.text).not.toContain("隐藏译文");
  });

  it("keeps naturally untranslatable code copied after unmarking", async () => {
    const tick = String.fromCharCode(96);
    state.source = tick.repeat(3) + "js\nconst n = 1;\n" + tick.repeat(3);
    const { service, requests, aligned } = harness();
    await service.setBlockNoTranslate(uri(), 0, true);
    await service.setBlockNoTranslate(uri(), 0, false);
    expect(aligned()[0].status).toBe("copy");
    await service.sync(uri(), true);
    expect(requests).toHaveLength(0);
  });
});

describe("no-translation host message integration", () => {
  it("validates and queues a reversible toggle from the block menu payload", async () => {
    const { service, aligned, requests } = harness(["原有译文。"], "human");
    const { session, monitor } = await host(service);
    let block = aligned()[0];
    await session.onMessage({ type: "setNoTranslate", blockIndex: 0, noTranslate: true, sourceHash: block.source.hash, cacheId: block.cache!.anchor.id, cacheDst: block.cache!.anchor.dst });
    await vi.waitFor(() => { expect(aligned()[0].status).toBe("skipped"); expect(monitor.snapshot().activeCount).toBe(0); });
    block = aligned()[0];
    await session.onMessage({ type: "setNoTranslate", blockIndex: 0, noTranslate: false, sourceHash: block.source.hash, cacheId: block.cache!.anchor.id, cacheDst: block.cache!.anchor.dst });
    await vi.waitFor(() => { expect(aligned()[0].status).toBe("human"); expect(monitor.snapshot().activeCount).toBe(0); });
    expect(aligned()[0].cache?.block.raw).toBe("原有译文。");
    expect(requests).toHaveLength(0);
    expect(monitor.snapshot().finished.every(task => task.operation === "noTranslate")).toBe(true);
  });

  it("rejects malformed values and stale source snapshots without writing", async () => {
    const { service, store, aligned } = harness(["译文。"]);
    const { session } = await host(service);
    const current = aligned()[0];
    for (const message of [
      { type: "setNoTranslate", blockIndex: 0, noTranslate: "true", sourceHash: current.source.hash },
      { type: "setNoTranslate", blockIndex: -1, noTranslate: true, sourceHash: current.source.hash },
      { type: "setNoTranslate", blockIndex: 0, noTranslate: true },
      { type: "setNoTranslate", blockIndex: 0, noTranslate: true, sourceHash: "stale" },
    ]) await session.onMessage(message);
    expect(store.writes).toBe(0);
    expect(aligned()[0].cache?.anchor.noTranslate).not.toBe(true);
  });
});
