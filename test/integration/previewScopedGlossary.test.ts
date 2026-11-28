/** 集成测试：PreviewManager 的全局/工作区术语只读读取、降级、缓存失效与可见性持久化。 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { PreviewManager } from "../../src/preview/previewManager";
import { SCOPED_GLOSSARY_VISIBLE_STATE_KEY } from "../../src/preview/scopedGlossary";
import { TranslationTaskMonitor } from "../../src/status/taskMonitor";
import type { SyncService } from "../../src/sync/syncService";
import type { ExportService } from "../../src/export/exportService";
import type { OperationScheduler } from "../../src/status/operationScheduler";

const host = vi.hoisted(() => ({
  files: new Map<string, string>(),
  gates: new Map<
    string,
    { promise: Promise<Uint8Array>; resolveText(text: string): void }
  >(),
  watchers: [] as Array<{
    onChange: Array<() => void>;
    onCreate: Array<() => void>;
    onDelete: Array<() => void>;
  }>,
  textChangeListeners: [] as Array<
    (event: { document: { uri: { fsPath: string } } }) => void
  >,
  saveListeners: [] as Array<
    (document: { uri: { fsPath: string } }) => void
  >,
  reads: [] as string[],
  folder: "/workspace" as string | undefined,
  storedVisible: undefined as unknown,
  stateUpdates: [] as Array<{ key: string; value: unknown }>,
}));

vi.mock("vscode", async () => {
  const { vscodeStub: base } = await import("../vscodeStub");
  const { Uri } = base;

  const readFile = async (uri: { fsPath: string }): Promise<Uint8Array> => {
    const key = uri.fsPath;
    host.reads.push(key);
    const gate = host.gates.get(key);
    if (gate) {
      host.gates.delete(key);
      return gate.promise;
    }
    const text = host.files.get(key);
    if (text === undefined) {
      throw new base.FileSystemError("FileNotFound", key);
    }
    return new TextEncoder().encode(text);
  };

  return {
    ...base,
    Uri,
    ViewColumn: { Active: -1 },
    commands: {
      ...base.commands,
      executeCommand: vi.fn(async () => undefined),
    },
    window: {
      ...base.window,
      onDidChangeActiveTextEditor: () => ({ dispose() {} }),
    },
    workspace: {
      ...base.workspace,
      workspaceFolders: undefined,
      getWorkspaceFolder: (uri: { fsPath: string }) =>
        host.folder !== undefined && uri.fsPath.startsWith(host.folder)
          ? { uri: Uri.file(host.folder), name: "workspace", index: 0 }
          : undefined,
      createFileSystemWatcher: () => {
        const record = {
          onChange: [] as Array<() => void>,
          onCreate: [] as Array<() => void>,
          onDelete: [] as Array<() => void>,
        };
        host.watchers.push(record);
        return {
          onDidChange: (callback: () => void) => {
            record.onChange.push(callback);
            return { dispose() {} };
          },
          onDidCreate: (callback: () => void) => {
            record.onCreate.push(callback);
            return { dispose() {} };
          },
          onDidDelete: (callback: () => void) => {
            record.onDelete.push(callback);
            return { dispose() {} };
          },
          dispose() {},
        };
      },
      onDidChangeTextDocument: (
        callback: (event: { document: { uri: { fsPath: string } } }) => void,
      ) => {
        host.textChangeListeners.push(callback);
        return { dispose() {} };
      },
      onDidSaveTextDocument: (
        callback: (document: { uri: { fsPath: string } }) => void,
      ) => {
        host.saveListeners.push(callback);
        return { dispose() {} };
      },
      fs: { ...base.workspace.fs, readFile },
    },
  };
});

const GLOBAL_FILE = "/globalStorage/glossary.json";
const WORKSPACE_FILE = "/workspace/.mbs-glossary.json";
const SOURCE = "/workspace/doc.md";

function globalState() {
  return {
    get: (key: string) =>
      key === SCOPED_GLOSSARY_VISIBLE_STATE_KEY
        ? host.storedVisible
        : undefined,
    update: async (key: string, value: unknown) => {
      host.stateUpdates.push({ key, value });
      host.storedVisible = value;
    },
  };
}

const managers: PreviewManager[] = [];

function manager(): PreviewManager {
  const instance = new PreviewManager(
    {
      extensionUri: vscode.Uri.file("/extension"),
      globalStorageUri: vscode.Uri.file("/globalStorage"),
      globalState: globalState(),
    } as unknown as vscode.ExtensionContext,
    {
      getAssistSettings: () => ({
        stableTranslation: true,
        summaryContext: true,
      }),
      providerLabel: "Mock",
      loadPreviewState: () => new Promise(() => {}),
    } as unknown as SyncService,
    {} as ExportService,
    { appendLine: vi.fn() } as unknown as vscode.OutputChannel,
    new TranslationTaskMonitor(),
    {} as OperationScheduler,
  );
  managers.push(instance);
  return instance;
}

function source(): never {
  return vscode.Uri.file(SOURCE) as unknown as never;
}

function fireGlossaryChange(): void {
  for (const watcher of host.watchers) {
    for (const callback of watcher.onChange) {
      callback();
    }
  }
}

async function waitForReads(count: number): Promise<void> {
  for (let attempt = 0; attempt < 50 && host.reads.length < count; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function resetHost(): void {
  host.files.clear();
  host.gates.clear();
  host.watchers.length = 0;
  host.textChangeListeners.length = 0;
  host.saveListeners.length = 0;
  host.reads.length = 0;
  host.folder = "/workspace";
  host.storedVisible = undefined;
  host.stateUpdates.length = 0;
}

afterEach(() => {
  for (const instance of managers.splice(0)) {
    instance.dispose();
  }
  resetHost();
});

describe("preview scoped glossary host integration", () => {
  it("reads global and workspace entries as separate scopes", async () => {
    host.files.set(
      GLOBAL_FILE,
      JSON.stringify([{ source: "API", target: "接口" }]),
    );
    host.files.set(
      WORKSPACE_FILE,
      JSON.stringify([{ source: "Repo", target: "仓库" }]),
    );
    const view = await manager().loadScopedGlossaryFor(source());

    expect(view.global).toEqual([{ source: "API", target: "接口" }]);
    expect(view.workspace).toEqual([{ source: "Repo", target: "仓库" }]);
    expect(view.warnings).toEqual([]);
  });

  it("still shows the healthy scope when the global glossary file is invalid", async () => {
    host.files.set(GLOBAL_FILE, "{oops");
    host.files.set(
      WORKSPACE_FILE,
      JSON.stringify([{ source: "Repo", target: "仓库" }]),
    );
    const view = await manager().loadScopedGlossaryFor(source());

    expect(view.global).toEqual([]);
    expect(view.workspace).toEqual([{ source: "Repo", target: "仓库" }]);
    expect(view.warnings.length).toBeGreaterThan(0);
  });

  it("keeps the global scope when the workspace glossary file is invalid", async () => {
    host.files.set(
      GLOBAL_FILE,
      JSON.stringify([{ source: "API", target: "接口" }]),
    );
    host.files.set(WORKSPACE_FILE, "not json");
    const view = await manager().loadScopedGlossaryFor(source());

    expect(view.global).toEqual([{ source: "API", target: "接口" }]);
    expect(view.workspace).toEqual([]);
    expect(view.warnings.length).toBeGreaterThan(0);
  });

  it("does not borrow another workspace glossary for a file outside any workspace", async () => {
    host.folder = undefined;
    host.files.set(
      GLOBAL_FILE,
      JSON.stringify([{ source: "API", target: "接口" }]),
    );
    host.files.set(
      WORKSPACE_FILE,
      JSON.stringify([{ source: "Repo", target: "仓库" }]),
    );
    const view = await manager().loadScopedGlossaryFor(
      vscode.Uri.file("/outside/doc.md") as unknown as never,
    );

    expect(view.global).toEqual([{ source: "API", target: "接口" }]);
    expect(view.workspace).toEqual([]);
    expect(host.reads).not.toContain(WORKSPACE_FILE);
  });

  it("never revives a stale snapshot when an in-flight read finishes after invalidation", async () => {
    host.files.set(
      GLOBAL_FILE,
      JSON.stringify([{ source: "Old", target: "旧" }]),
    );
    let resolveGate: (value: Uint8Array) => void = () => undefined;
    const promise = new Promise<Uint8Array>((resolve) => {
      resolveGate = resolve;
    });
    host.gates.set(GLOBAL_FILE, {
      promise,
      resolveText: (text) => resolveGate(new TextEncoder().encode(text)),
    });
    const instance = manager();

    const stale = instance.loadScopedGlossaryFor(source());
    await waitForReads(1);

    // 术语表在旧读取返回之前变化：缓存与读取代数一起失效。
    host.files.set(
      GLOBAL_FILE,
      JSON.stringify([{ source: "New", target: "新" }]),
    );
    fireGlossaryChange();
    resolveGate(
      new TextEncoder().encode(JSON.stringify([{ source: "Old", target: "旧" }])),
    );

    const staleView = await stale;
    expect(staleView.global).toEqual([{ source: "Old", target: "旧" }]);

    // 失效后再次读取必须重新读盘，不能命中被旧读取写入的缓存。
    const fresh = await instance.loadScopedGlossaryFor(source());
    expect(fresh.global).toEqual([{ source: "New", target: "新" }]);

    const readsBefore = host.reads.length;
    const cached = await instance.loadScopedGlossaryFor(source());
    expect(cached.global).toEqual([{ source: "New", target: "新" }]);
    expect(host.reads.length).toBe(readsBefore);
  });

  it("reloads the glossary after the file watcher fires", async () => {
    host.files.set(
      GLOBAL_FILE,
      JSON.stringify([{ source: "API", target: "接口" }]),
    );
    const instance = manager();
    await instance.loadScopedGlossaryFor(source());

    host.files.set(
      GLOBAL_FILE,
      JSON.stringify([{ source: "API2", target: "接口2" }]),
    );
    fireGlossaryChange();

    const view = await instance.loadScopedGlossaryFor(source());
    expect(view.global).toEqual([{ source: "API2", target: "接口2" }]);
  });

  it("persists the read-only panel visibility globally", async () => {
    const instance = manager();
    expect(instance.scopedGlossaryVisible).toBe(true);

    await instance.setScopedGlossaryVisible(false);
    expect(instance.scopedGlossaryVisible).toBe(false);
    expect(host.stateUpdates).toContainEqual({
      key: SCOPED_GLOSSARY_VISIBLE_STATE_KEY,
      value: false,
    });

    const restored = manager();
    expect(restored.scopedGlossaryVisible).toBe(false);

    host.storedVisible = "not-a-boolean";
    expect(manager().scopedGlossaryVisible).toBe(true);
  });
});
