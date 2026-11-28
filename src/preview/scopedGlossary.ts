/**
 * 双语预览的「全局 / 工作区术语表」只读视图与可见性偏好。
 *
 * 职责：
 * - 把 GlossaryStore 读到的全局/工作区快照收敛成 Webview 可直接渲染的纯数据；
 * - 对来自用户文件的内容做防御性归一化（模板数据不可信，非法条目丢弃）；
 * - 提供「是否显示该只读区」的持久化键与归一化函数。
 *
 * 数据流：
 * PreviewManager 读取 GlossaryStore（只读）-> normalizePreviewScopedGlossary
 * -> PreviewAssistView.scopedGlossary -> Webview 摘要面板只读区。
 * 可见性：Webview 上行 setScopedGlossaryVisible -> PreviewManager 写 globalState。
 *
 * 关键不变量：
 * - 文档术语表（assist.summary.glossaryText）与本视图完全独立，本模块数据绝不进入
 *   文档简报/术语表的保存 payload；
 * - 全局/工作区条目都只是展示数据，不参与任何写回；
 * - entries 只保留 source/target 非空、长度在限制内的条目；顺序保持文件顺序。
 */
import { MAX_TERM_LENGTH } from "../glossary/glossary";
import type { GlossaryEntry } from "../translation/types";

/** 全局 + 工作区术语表的只读视图；两个作用域都可能为空。 */
export interface PreviewScopedGlossaryView {
  /** 全局术语表条目；同名 source 已由文件解析去重。 */
  global: GlossaryEntry[];
  /** 工作区术语表条目；没有工作区或文件缺失时为空数组。 */
  workspace: GlossaryEntry[];
  /** 术语表文件的可展示告警（解析降级、非法条目等）。 */
  warnings: string[];
}

/** `ExtensionContext.globalState` 中保存「全局/工作区术语只读区是否显示」的键名。 */
export const SCOPED_GLOSSARY_VISIBLE_STATE_KEY =
  "markdownBilingualSync.scopedGlossaryVisible";

/** 空视图；没有可展示内容时用于缺省值。 */
export function emptyPreviewScopedGlossary(): PreviewScopedGlossaryView {
  return { global: [], workspace: [], warnings: [] };
}

/** 归一化单侧条目数组；任何非字符串或超长条目都丢弃。 */
function normalizeEntries(value: unknown): GlossaryEntry[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const entries: GlossaryEntry[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const record = item as Record<string, unknown>;
    const source =
      typeof record.source === "string" ? record.source.trim() : "";
    const target =
      typeof record.target === "string" ? record.target.trim() : "";
    if (
      !source ||
      !target ||
      source.length > MAX_TERM_LENGTH ||
      target.length > MAX_TERM_LENGTH
    ) {
      continue;
    }
    entries.push({ source, target });
  }
  return entries;
}

/**
 * 把未知输入归一化为只读视图。
 * @param value 宿主模型/测试夹具中的原始值，字段可能缺失或类型错误。
 * @returns 结构稳定的视图；不会抛错。
 */
export function normalizePreviewScopedGlossary(
  value: unknown,
): PreviewScopedGlossaryView {
  const record =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const warnings = Array.isArray(record.warnings)
    ? record.warnings.filter(
        (warning): warning is string =>
          typeof warning === "string" && warning.trim().length > 0,
      )
    : [];
  return {
    global: normalizeEntries(record.global),
    workspace: normalizeEntries(record.workspace),
    warnings,
  };
}

/** 视图里是否存在任一条目；为 false 时摘要面板不渲染只读区。 */
export function hasPreviewScopedGlossaryTerms(
  view: PreviewScopedGlossaryView | undefined,
): boolean {
  return Boolean(view && (view.global.length > 0 || view.workspace.length > 0));
}

/**
 * 归一化可见性偏好。
 * @param value globalState 中保存的任意值。
 * @param fallback 输入不是布尔值时的缺省值，默认显示。
 */
export function normalizeScopedGlossaryVisible(
  value: unknown,
  fallback = true,
): boolean {
  return typeof value === "boolean" ? value : fallback;
}
