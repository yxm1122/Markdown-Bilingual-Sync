/**
 * 命令目标上下文（纯逻辑，不依赖 VS Code API）。
 *
 * 解决的问题：双语预览是 Webview 面板，F1/命令面板在预览中执行时活动编辑器可能是
 * 上一次聚焦的文本编辑器；直接读 `window.activeTextEditor` 会把命令作用到错误文件。
 * 本模块只记录每个预览面板的 active 状态（由 PreviewManager 在 onDidChangeViewState
 * 中推送），由所有面板状态推导“当前预览”，命令再据此解析目标 URI。
 *
 * 关键不变量：
 * - 预览上下文只由 WebviewPanel.active 决定：面板获得 active 即成为当前预览，所有
 *   预览都不 active（例如切到文本编辑器、任务面板或无关 Webview）即清空上下文；
 * - VS Code 的 WebviewPanel.active 表示“面板是所在编辑器组的活动编辑器”，F1/
 *   命令面板等浮层不会改变它，因此不把失活当作临时失焦；
 * - 解析顺序固定为：当前活动预览 > 调用点捕获的活动编辑器 URI；不做“最后打开过”
 *   之类的猜测；
 * - 面板销毁时同步移除状态，关闭当前预览后上下文立即失效。
 */

/** 命令面板 when 条件使用的上下文键：当前是否有 active 的预览。 */
export const PREVIEW_ACTIVE_CONTEXT_KEY = "markdownBilingualSync.previewActive";

/**
 * 预览/编辑器焦点跟踪器。
 *
 * 只保存 URI 字符串（VS Code 的 `Uri.toString()` 稳定可比较），便于在 Node 测试中
 * 直接构造场景，不需要 vscode mock。
 */
export class PreviewCommandContext {
  /** 当前已打开的预览源文件 URI 集合；用于销毁时判断是否仍存在。 */
  private readonly openPreviews = new Set<string>();
  /** 处于 active 的预览 URI，按获得 active 的先后排序（最新在末尾）。 */
  private readonly focusedPreviews: string[] = [];

  /** 记录新创建的预览面板；active 状态由 `trackPreviewFocus` 推送。 */
  trackPreviewOpened(uri: string): void {
    this.openPreviews.add(uri);
  }

  /**
   * 记录预览面板 active 状态变化。
   *
   * @param uri 预览源文件 URI。
   * @param active 面板是否为所在编辑器组的活动编辑器。false 表示该预览不再是当前
   *        预览（切到编辑器、任务面板或其他 Webview 都会触发）；若没有其他 active
   *        预览，命令上下文随即失效。
   */
  trackPreviewFocus(uri: string, active: boolean): void {
    const index = this.focusedPreviews.indexOf(uri);
    if (active) {
      if (index !== -1) {
        this.focusedPreviews.splice(index, 1);
      }
      this.focusedPreviews.push(uri);
      return;
    }
    if (index !== -1) {
      this.focusedPreviews.splice(index, 1);
    }
  }

  /** 记录预览面板销毁；同步清理打开集合与 active 状态。 */
  trackPreviewDisposed(uri: string): void {
    this.openPreviews.delete(uri);
    this.trackPreviewFocus(uri, false);
  }

  /**
   * 记录活动文本编辑器变化。
   *
   * @param uri 活动编辑器文档 URI；undefined 表示焦点不在文本编辑器（仍留在 Webview
   *        或浮层中），此时保留预览上下文。文本编辑器拿到活动编辑器身份时，预览面板
   *        必然已失活，这里立即清空，避免依赖事件顺序。
   */
  trackActiveEditor(uri: string | undefined): void {
    if (uri !== undefined) {
      this.focusedPreviews.length = 0;
    }
  }

  /**
   * 当前 active 的预览源文件；没有时 undefined。
   *
   * @remarks 防御性跳过已关闭面板留下的残留项，保证关闭预览后不返回过期 URI。
   */
  get activePreviewUri(): string | undefined {
    for (let index = this.focusedPreviews.length - 1; index >= 0; index -= 1) {
      const uri = this.focusedPreviews[index];
      if (this.openPreviews.has(uri)) {
        return uri;
      }
    }
    return undefined;
  }

  /** 是否存在可路由的预览上下文（命令面板 when 条件据此显示/隐藏预览命令）。 */
  get isPreviewActive(): boolean {
    return this.activePreviewUri !== undefined;
  }

  /** 当前已打开的预览 URI 列表（快照，便于测试与调试）。 */
  get openPreviewUris(): readonly string[] {
    return [...this.openPreviews];
  }

  /**
   * 解析命令目标。
   *
   * @param editorUri 调用点捕获的活动编辑器 URI（可选）。
   * @returns 当前 active 预览 URI 优先，其次显式传入的编辑器 URI；都没有时 undefined。
   */
  resolveTargetUri(editorUri?: string): string | undefined {
    return this.activePreviewUri ?? editorUri;
  }

  /** 清空全部状态（扩展停用/面板全部关闭时调用）。 */
  clear(): void {
    this.focusedPreviews.length = 0;
    this.openPreviews.clear();
  }
}
