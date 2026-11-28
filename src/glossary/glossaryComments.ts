/**
 * 术语表文件注释与 JSONC 预处理（纯逻辑）。
 *
 * 职责：
 * - 生成全局/工作区术语表的文件头注释：结构、生效字段、语言码、规则与优先级；
 * - 新建、打开、合并、整体替换术语表时把注释写进真实文件；
 * - 合并只替换 entries 数组内容，头注释、其他顶层字段与用户自己写的注释原样保留；
 * - 提供行注释与块注释的剥离，让术语表解析把 JSONC 当作严格 JSON 读取。
 *
 * 关键不变量：
 * - 注释、示例与空行都不是术语：剥离注释后剩下的 JSON 决定有效条目；
 * - 头注释带稳定标记，重复调用幂等，不会叠加多份说明；
 * - 给已有文件补注释时只追加文件头，不重排、不删除任何既有条目，BOM 原样保留；
 * - 合并定位数组时跳过 BOM，按 JSON.parse 规则解码键，同名 entries 取最后一个；
 * - 只额外支持注释，不支持尾随逗号；未闭合块注释会让 JSON.parse 失败。
 *
 * 外部依赖：仅 translation/types 的 GlossaryEntry；不做 I/O，也不读取配置。
 */
import type { GlossaryEntry } from "../translation/types";

/** 头注释的稳定标记；文件已带该标记时不再重复插入说明。 */
export const GLOSSARY_DOC_MARKER = "mbs-glossary-format:1";

/** 条目数组在文本中的区间：start 指向首个左方括号，end 指向对应右方括号之后。 */
interface ArraySpan {
  start: number;
  end: number;
}

/** 头注释里的填写示例，与实际条目使用同一序列化规则。 */
const EXAMPLE_ENTRIES: readonly GlossaryEntry[] = [
  { source: "API", target: "接口" },
  { source: "cache", target: "缓存" },
];

/** 文件头注释：结构、生效字段、语言码、规则、优先级与填写示例。 */
const HEADER_LINES: readonly string[] = [
  "// ===== Markdown Bilingual Sync 术语表 / Glossary =====",
  "// " + GLOSSARY_DOC_MARKER,
  "//",
  "// 本文件支持 JSONC：行注释、块注释与空行都会被忽略，永远不会成为术语。",
  "// This file is JSONC: line comments, block comments and blank lines are ignored and never become terms.",
  "//",
  "// 结构 / Structure",
  "// - 顶层可以是数组，也可以用 entries 字段包装成对象；合并写入时其他顶层字段原样保留。",
  "//   Top level: an array, or an object wrapping an entries array; other top-level fields are preserved on merge.",
  "// - 每条术语只有 source 与 target 两个生效字段 / only source and target take effect:",
  "//     source：原文术语，必填、非空、不超过 200 字符。",
  "//     target：译文术语，必填、非空、不超过 200 字符。",
  "//     source / target: required, non-empty, at most 200 characters each.",
  "// - term、translations、note、language 等其他字段不会被读取，也不会成为术语。",
  "//   Other fields such as term, translations, note or language are ignored and never become terms.",
  "// - 语言码：术语表不记录语言码，也不按语言码保存多套译法。原文与译文语言由设置",
  "//   markdownBilingualSync.sourceLanguage 与 markdownBilingualSync.targetLanguage 决定。",
  "//   Language codes: the glossary stores no language codes and keeps no per-language variants;",
  "//   languages come from markdownBilingualSync.sourceLanguage and markdownBilingualSync.targetLanguage.",
  "//",
  "// 规则 / Rules",
  "// - 一个 source 对应一个 target；不要在 target 里写斜杠、顿号或 or 之类的并列译法。",
  "//   One source maps to one target; do not put alternatives (a slash, a comma, or or) in one target.",
  "// - 最多 1000 条；source 不区分大小写去重，同一个 source 只保留最后一条。",
  "//   Up to 1000 entries; duplicate sources are matched case-insensitively and the last one wins.",
  "// - 术语只用于提示词与纯文本替换，不参与 Markdown 结构解析。",
  "//   Terms feed prompts and plain-text replacement; they never change Markdown structure.",
  "//",
  "// 优先级 / Priority",
  "// 全局 glossary.json → 工作区 .mbs-glossary.json → 文档术语表（在文档简报中维护）。",
  "// global glossary.json → workspace .mbs-glossary.json → document glossary (maintained in the document brief).",
  "// 同一个 source 以更靠后的来源为准：工作区覆盖全局，文档术语表覆盖工作区。",
  "// For the same source the later scope wins: workspace overrides global, document overrides workspace.",
  "//",
  "// 语法 / Syntax：除注释外仍是严格 JSON，不支持尾随逗号。",
  "// Beyond comments the file stays strict JSON; trailing commas are not supported.",
  "//",
  "// 示例 / Example（下面是完整数组：取消注释并替换文件末尾的 [] 即可使用）：",
  "// Example (a complete array: uncomment it and replace the [] at the end of the file):",
  ...JSON.stringify(EXAMPLE_ENTRIES, null, 2)
    .split("\n")
    .map((line) => "// " + line),
];

/** 空模板数组：给新文件一个可以照着填的位置，注释行本身不会成为术语。 */
const TEMPLATE_ARRAY_LINES: readonly string[] = [
  "[",
  "  // 在这里按上面的示例添加条目 / add entries here following the examples above",
  "]",
];

/** 组合文件头注释，供所有写文件的路径复用。 */
function glossaryHeader(): string {
  return HEADER_LINES.join("\n");
}

/** 判断文本是否已带格式说明，避免重复插入。 */
export function hasGlossaryHeader(text: string): boolean {
  return text.includes(GLOSSARY_DOC_MARKER);
}

/** 空术语表模板：头注释加空数组。 */
export function serializeGlossaryTemplate(): string {
  return glossaryHeader() + "\n" + TEMPLATE_ARRAY_LINES.join("\n") + "\n";
}

/** 带注释地序列化术语条目；空表沿用模板以保留填写位置。 */
export function serializeDocumentedGlossary(entries: readonly GlossaryEntry[]): string {
  if (entries.length === 0) {
    return serializeGlossaryTemplate();
  }
  return glossaryHeader() + "\n" + JSON.stringify(entries, null, 2) + "\n";
}

/**
 * 给缺少说明的文件补上头注释；已有标记时原样返回。
 * 只追加文件头文本，不解析也不改写既有条目。
 */
export function ensureGlossaryHeader(text: string): string {
  if (hasGlossaryHeader(text)) {
    return text;
  }
  const hasBom = text.charCodeAt(0) === 0xfeff;
  const body = hasBom ? text.slice(1) : text;
  const bom = hasBom ? "\uFEFF" : "";
  if (!body.trim()) {
    return bom + glossaryHeader() + "\n[]\n";
  }
  return bom + glossaryHeader() + "\n" + body;
}

/**
 * 合并写入时保留文件格式：只替换 entries 数组的内容，头注释、其他顶层字段与
 * 用户自己写的注释原样保留；无法定位数组时按解析结果重写并补说明。
 */
export function serializeMergedGlossary(
  baseText: string | undefined,
  entries: readonly GlossaryEntry[],
): string {
  const text = baseText ?? "";
  if (!text.trim()) {
    return serializeDocumentedGlossary(entries);
  }
  const span = findEntriesArraySpan(text);
  if (span) {
    const next = ensureGlossaryHeader(replaceArraySpan(text, span, entries));
    // 极端结构（如重复 entries 键）可能让拼接结果不按预期生效；
    // 此时按解析结果整体重写，保证“写入成功”与“解析出的条目”一致。
    if (parsedEntriesEqual(next, entries)) {
      return next;
    }
  }
  return serializeFromParsed(text, entries) ?? serializeDocumentedGlossary(entries);
}

/** 防御性回退：解析结构后保留 entries 包装与其他顶层字段。 */
function serializeFromParsed(
  text: string,
  entries: readonly GlossaryEntry[],
): string | undefined {
  try {
    const parsed: unknown = JSON.parse(stripJsonComments(text));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      if (Array.isArray(record.entries)) {
        return ensureGlossaryHeader(
          JSON.stringify({ ...record, entries }, null, 2) + "\n",
        );
      }
    }
  } catch {
    // 结构校验已在上游完成；这里只做防御性回退。
  }
  return undefined;
}

/** 判断值是否为普通 JSON 对象（排除 null 与数组）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** 从解析结果取出条目数组：顶层数组或 entries 包装。 */
function parsedGlossaryEntries(parsed: unknown): unknown[] | undefined {
  if (Array.isArray(parsed)) {
    return parsed;
  }
  if (isRecord(parsed) && Array.isArray(parsed.entries)) {
    return parsed.entries;
  }
  return undefined;
}

/**
 * 校验拼接后文本解析出的条目是否与预期逐项一致。
 * 用于发现重复键等让 JSON.parse 实际生效值与写入值不一致的结构。
 */
function parsedEntriesEqual(
  text: string,
  entries: readonly GlossaryEntry[],
): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripJsonComments(text));
  } catch {
    return false;
  }
  const actual = parsedGlossaryEntries(parsed);
  if (!actual || actual.length !== entries.length) {
    return false;
  }
  return actual.every((item, index) => {
    const expected = entries[index];
    return (
      isRecord(item) &&
      item.source === expected.source &&
      item.target === expected.target
    );
  });
}

/** 用序列化结果替换数组区间；缩进跟随数组所在行的前导空白。 */
function replaceArraySpan(
  text: string,
  span: ArraySpan,
  entries: readonly GlossaryEntry[],
): string {
  const lineStart = text.lastIndexOf("\n", span.start - 1) + 1;
  const leading = /^[ \t]*/.exec(text.slice(lineStart, span.start));
  const baseIndent = leading ? leading[0] : "";
  const serialized =
    entries.length === 0
      ? "[]"
      : indentLines(JSON.stringify(entries, null, 2), baseIndent);
  return text.slice(0, span.start) + serialized + text.slice(span.end);
}

/** 除首行外逐行缩进，保证括号闭合位置与所在层级一致。 */
function indentLines(json: string, baseIndent: string): string {
  if (!baseIndent) {
    return json;
  }
  return json
    .split("\n")
    .map((line, index) => (index === 0 || !line ? line : baseIndent + line))
    .join("\n");
}

/**
 * 定位顶层数组，或顶层对象里名字为 entries 的数组区间。
 *
 * - 起始位置跳过 BOM，避免带 BOM 的文件落进 fallback 而丢掉注释；
 * - 键按 JSON.parse 规则解码，支持 \u 转义写法；
 * - 同名 entries 属性以最后一个为准，与 JSON.parse 的实际生效值一致。
 */
function findEntriesArraySpan(text: string): ArraySpan | undefined {
  const n = text.length;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  i = skipTrivia(text, i);
  if (i >= n) {
    return undefined;
  }
  if (text[i] === "[") {
    const end = findMatchingBracket(text, i);
    return end < 0 ? undefined : { start: i, end: end + 1 };
  }
  if (text[i] !== "{") {
    return undefined;
  }
  i += 1;
  let found: ArraySpan | undefined;
  for (;;) {
    i = skipTrivia(text, i);
    if (i >= n || text[i] === "}") {
      return found;
    }
    if (text[i] !== "\"") {
      return found;
    }
    const keyEnd = readJsonStringEnd(text, i);
    if (keyEnd < 0) {
      return found;
    }
    const key = decodeJsonKey(text.slice(i, keyEnd));
    i = skipTrivia(text, keyEnd);
    if (text[i] !== ":") {
      return found;
    }
    i = skipTrivia(text, i + 1);
    const valueStart = i;
    const valueEnd = findValueEnd(text, i);
    if (valueEnd < 0) {
      return found;
    }
    if (key === "entries" && text[valueStart] === "[") {
      // JSON.parse 对同名属性取最后一个，因此以最后的 entries 数组为准。
      found = { start: valueStart, end: valueEnd };
    }
    i = skipTrivia(text, valueEnd);
    if (text[i] === ",") {
      i += 1;
      continue;
    }
    return found;
  }
}

/** 按 JSON 规则解码对象键（支持 \u 转义写法）；失败返回 undefined。 */
function decodeJsonKey(raw: string): string | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** 找出从 index 开始的一个 JSON 值的结束位置（不含）。 */
function findValueEnd(text: string, index: number): number {
  const ch = text[index];
  if (ch === "[" || ch === "{") {
    const close = findMatchingBracket(text, index);
    return close < 0 ? -1 : close + 1;
  }
  if (ch === "\"") {
    return readJsonStringEnd(text, index);
  }
  const n = text.length;
  let i = index;
  while (i < n) {
    const current = text[i];
    if (
      current === "," ||
      current === "}" ||
      current === "]" ||
      current === " " ||
      current === "\t" ||
      current === "\n" ||
      current === "\r"
    ) {
      break;
    }
    if (current === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
      break;
    }
    i += 1;
  }
  return i;
}

/** 从 index 处的左括号找到匹配的右括号位置；找不到返回 -1。 */
function findMatchingBracket(text: string, index: number): number {
  const open = text[index];
  const close = open === "[" ? "]" : "}";
  const n = text.length;
  let depth = 0;
  let i = index;
  while (i < n) {
    const ch = text[i];
    if (ch === "\"") {
      const end = readJsonStringEnd(text, i);
      if (end < 0) {
        return -1;
      }
      i = end;
      continue;
    }
    if (ch === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
      i = skipTrivia(text, i);
      continue;
    }
    if (ch === open) {
      depth += 1;
    } else if (ch === close) {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
    i += 1;
  }
  return -1;
}

/** 从引号处读到字符串结束（含右引号）的位置；未闭合返回 -1。 */
function readJsonStringEnd(text: string, index: number): number {
  const n = text.length;
  let i = index + 1;
  while (i < n) {
    const ch = text[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "\"") {
      return i + 1;
    }
    i += 1;
  }
  return -1;
}

/** 跳过空白、行注释与块注释，返回下一个有效字符的位置。 */
function skipTrivia(text: string, index: number): number {
  const n = text.length;
  let i = index;
  while (i < n) {
    const ch = text[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < n && text[i] !== "\n" && text[i] !== "\r") {
        i += 1;
      }
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < n && !(text[i] === "*" && text[i + 1] === "/")) {
        i += 1;
      }
      i = Math.min(i + 2, n);
      continue;
    }
    break;
  }
  return i;
}

/**
 * 剥离行注释与块注释，把 JSONC 还原成严格 JSON。
 * 字符串内的斜杠、转义与 BOM 都按 JSON 语义处理；注释被替换成空格，
 * 避免把相邻 token 粘成另一个合法值。未闭合块注释会保留起始标记，
 * 让 JSON.parse 失败而不是静默吞掉文件尾部。
 */
export function stripJsonComments(text: string): string {
  const n = text.length;
  let result = "";
  let i = 0;
  let inString = false;
  while (i < n) {
    const ch = text[i];
    if (inString) {
      result += ch;
      if (ch === "\\") {
        if (i + 1 < n) {
          result += text[i + 1];
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }
      if (ch === "\"") {
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === "\"") {
      inString = true;
      result += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < n && text[i] !== "\n" && text[i] !== "\r") {
        i += 1;
      }
      result += " ";
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      let close = i + 2;
      while (close < n && !(text[close] === "*" && text[close + 1] === "/")) {
        close += 1;
      }
      if (close >= n) {
        // 未闭合块注释是语法错误：保留起始标记，让严格 JSON.parse 失败并走上层本地化错误，
        // 而不是静默吞掉文件尾部。
        result += "/*";
        i = n;
        continue;
      }
      i = close + 2;
      result += " ";
      continue;
    }
    result += ch;
    i += 1;
  }
  return result.charCodeAt(0) === 0xfeff ? result.slice(1) : result;
}
