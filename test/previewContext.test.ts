/** 测试：命令目标上下文（活动预览优先、多预览切换、关闭与编辑器切换）。 */
import { describe, expect, it } from "vitest";
import {
  PREVIEW_ACTIVE_CONTEXT_KEY,
  PreviewCommandContext,
} from "../src/commands/previewContext";

const PREVIEW_A = "file:///workspace/a.md";
const PREVIEW_B = "file:///workspace/b.md";
const EDITOR = "file:///workspace/editor.md";

/** 建立一个已打开并聚焦的预览。 */
function focusedPreview(
  context: PreviewCommandContext,
  uri: string,
): PreviewCommandContext {
  context.trackPreviewOpened(uri);
  context.trackPreviewFocus(uri, true);
  return context;
}

describe("preview command context", () => {
  it("exposes the active preview context key used by package.json", () => {
    expect(PREVIEW_ACTIVE_CONTEXT_KEY).toBe("markdownBilingualSync.previewActive");
  });

  it("falls back to the captured editor when no preview is active", () => {
    const context = new PreviewCommandContext();
    expect(context.isPreviewActive).toBe(false);
    expect(context.resolveTargetUri(EDITOR)).toBe(EDITOR);
    expect(context.resolveTargetUri()).toBeUndefined();
  });

  it("prefers the focused preview over the active editor", () => {
    const context = focusedPreview(new PreviewCommandContext(), PREVIEW_A);
    expect(context.isPreviewActive).toBe(true);
    expect(context.resolveTargetUri(EDITOR)).toBe(PREVIEW_A);
  });

  it("clears the preview binding when a text editor gains focus", () => {
    const context = focusedPreview(new PreviewCommandContext(), PREVIEW_A);
    context.trackActiveEditor(EDITOR);
    expect(context.isPreviewActive).toBe(false);
    expect(context.resolveTargetUri(EDITOR)).toBe(EDITOR);
  });

  it("keeps the binding when focus moves to a non-editor surface (undefined editor)", () => {
    const context = focusedPreview(new PreviewCommandContext(), PREVIEW_A);
    // F1/命令面板不会改变 WebviewPanel.active，活动编辑器可能瞬时为 undefined。
    context.trackActiveEditor(undefined);
    expect(context.resolveTargetUri(EDITOR)).toBe(PREVIEW_A);
  });

  it("switches between previews regardless of event order", () => {
    const first = focusedPreview(new PreviewCommandContext(), PREVIEW_A);
    first.trackPreviewOpened(PREVIEW_B);
    first.trackPreviewFocus(PREVIEW_B, true);
    first.trackPreviewFocus(PREVIEW_A, false);
    expect(first.resolveTargetUri(EDITOR)).toBe(PREVIEW_B);

    const second = focusedPreview(new PreviewCommandContext(), PREVIEW_A);
    second.trackPreviewOpened(PREVIEW_B);
    second.trackPreviewFocus(PREVIEW_A, false);
    second.trackPreviewFocus(PREVIEW_B, true);
    expect(second.resolveTargetUri(EDITOR)).toBe(PREVIEW_B);
  });

  it("clears the binding when switching to an unrelated webview", () => {
    const context = focusedPreview(new PreviewCommandContext(), PREVIEW_A);
    // 同组另一个 Webview（非本扩展预览）获得 active：本预览收到 active=false。
    context.trackPreviewFocus(PREVIEW_A, false);
    expect(context.isPreviewActive).toBe(false);
    expect(context.resolveTargetUri()).toBeUndefined();
  });

  it("drops the binding when the active preview closes", () => {
    const context = focusedPreview(new PreviewCommandContext(), PREVIEW_A);
    context.trackPreviewDisposed(PREVIEW_A);
    expect(context.isPreviewActive).toBe(false);
    expect(context.openPreviewUris).toEqual([]);
    expect(context.resolveTargetUri(EDITOR)).toBe(EDITOR);
  });

  it("keeps the active preview when a different preview closes", () => {
    const context = focusedPreview(new PreviewCommandContext(), PREVIEW_A);
    context.trackPreviewOpened(PREVIEW_B);
    context.trackPreviewDisposed(PREVIEW_B);
    expect(context.resolveTargetUri()).toBe(PREVIEW_A);
    expect(context.openPreviewUris).toEqual([PREVIEW_A]);
  });

  it("does not fall back to a preview that is merely open", () => {
    const context = new PreviewCommandContext();
    context.trackPreviewOpened(PREVIEW_B);
    expect(context.isPreviewActive).toBe(false);
    expect(context.resolveTargetUri(EDITOR)).toBe(EDITOR);
  });

  it("clears everything on clear()", () => {
    const context = focusedPreview(new PreviewCommandContext(), PREVIEW_A);
    context.clear();
    expect(context.isPreviewActive).toBe(false);
    expect(context.openPreviewUris).toEqual([]);
  });
});
