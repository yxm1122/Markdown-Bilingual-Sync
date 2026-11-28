/** Host-level regression: initial panel.active exists before the view-state listener. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as vscode from "vscode";
import { PreviewManager } from "../../src/preview/previewManager";
import { TranslationTaskMonitor } from "../../src/status/taskMonitor";
import type { SyncService } from "../../src/sync/syncService";
import type { ExportService } from "../../src/export/exportService";
import type { OperationScheduler } from "../../src/status/operationScheduler";

type Editor = { document: { uri: { toString(): string } } } | undefined;
type Panel = {
  active: boolean;
  fireActive(active: boolean): void;
  dispose(): void;
};
const host = vi.hoisted(() => ({
  initialActive: true,
  panels: [] as Panel[],
  editors: new Set<(editor: Editor) => void>(),
  executeCommand: vi.fn(async () => undefined),
}));

vi.mock("vscode", async () => {
  const { vscodeStub: base } = await import("../vscodeStub");
  class TestUri extends base.Uri {
    static parse(value: string): TestUri {
      return new TestUri(value.startsWith("file://") ? value.slice(7) : value);
    }
  }
  return {
    ...base,
    Uri: TestUri,
    ViewColumn: { Active: -1 },
    commands: { ...base.commands, executeCommand: host.executeCommand },
    window: {
      ...base.window,
      onDidChangeActiveTextEditor: (callback: (editor: Editor) => void) => {
        host.editors.add(callback);
        return { dispose: () => host.editors.delete(callback) };
      },
      createWebviewPanel: () => {
        for (const previous of host.panels) previous.fireActive(false);
        const stateListeners = new Set<(event: { webviewPanel: Panel }) => void>();
        const disposeListeners = new Set<() => void>();
        const panel = {
          active: host.initialActive,
          webview: {
            html: "", cspSource: "file:", options: {},
            onDidReceiveMessage: () => ({ dispose() {} }),
            postMessage: vi.fn(async () => true),
            asWebviewUri: (uri: unknown) => uri,
          },
          reveal: vi.fn(),
          onDidChangeViewState(callback: (event: { webviewPanel: Panel }) => void) {
            stateListeners.add(callback);
            return { dispose: () => stateListeners.delete(callback) };
          },
          onDidDispose(callback: () => void) {
            disposeListeners.add(callback);
            return { dispose: () => disposeListeners.delete(callback) };
          },
          fireActive(active: boolean) {
            panel.active = active;
            for (const callback of stateListeners) callback({ webviewPanel: panel });
          },
          dispose() {
            panel.active = false;
            for (const callback of [...disposeListeners]) callback();
            disposeListeners.clear();
            stateListeners.clear();
          },
        };
        host.panels.push(panel);
        return panel;
      },
    },
  };
});

const managers: PreviewManager[] = [];
function manager(): PreviewManager {
  const instance = new PreviewManager(
    {
      extensionUri: vscode.Uri.file("/extension"),
      globalState: { get: () => undefined, update: async () => undefined },
    } as unknown as vscode.ExtensionContext,
    {
      getAssistSettings: () => ({ stableTranslation: true, summaryContext: true }),
      // Rendering is deliberately pending: these tests isolate host focus event wiring.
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

beforeEach(() => {
  host.initialActive = true;
  host.panels.length = 0;
  host.editors.clear();
  host.executeCommand.mockClear();
});
afterEach(() => {
  for (const instance of managers.splice(0)) instance.dispose();
});

describe("PreviewManager command context wiring", () => {
  it("captures initial active state without needing a subsequent focus event", () => {
    const instance = manager();
    const uri = vscode.Uri.file("/workspace/first.md");
    instance.open(uri);
    expect(instance.activePreviewUri?.toString()).toBe(uri.toString());
    expect(instance.resolveTargetUri()?.toString()).toBe(uri.toString());
    expect(host.executeCommand).toHaveBeenLastCalledWith(
      "setContext", "markdownBilingualSync.previewActive", true,
    );
  });

  it("does not bind a panel that was created inactive", () => {
    host.initialActive = false;
    const instance = manager();
    instance.open(vscode.Uri.file("/workspace/background.md"));
    expect(instance.activePreviewUri).toBeUndefined();
  });

  it("follows two preview panels and clears when an unrelated webview becomes active", () => {
    const instance = manager();
    const a = vscode.Uri.file("/workspace/a.md");
    const b = vscode.Uri.file("/workspace/b.md");
    instance.open(a);
    instance.open(b);
    expect(instance.activePreviewUri?.toString()).toBe(b.toString());
    host.panels[1]!.fireActive(false);
    host.panels[0]!.fireActive(true);
    expect(instance.activePreviewUri?.toString()).toBe(a.toString());
    host.panels[0]!.fireActive(false);
    expect(instance.activePreviewUri).toBeUndefined();
  });

  it("keeps F1 context while the panel stays active and clears a closed panel", () => {
    const instance = manager();
    const uri = vscode.Uri.file("/workspace/command.md");
    instance.open(uri);
    for (const callback of host.editors) callback(undefined);
    expect(instance.activePreviewUri?.toString()).toBe(uri.toString());
    instance.close(uri);
    expect(instance.activePreviewUri).toBeUndefined();
  });
});
