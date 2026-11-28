/**
 * 单块缓存编辑。
 *
 * 职责：在不动其他块的前提下，替换/标记某个译文块的正文或锚点，并返回重新解析后的
 * 缓存文本。所有修改都基于行号直接拼接，不做整篇重新序列化，以保留用户对缓存的
 * 手工排版与 target-only 块。
 *
 * 关键不变量：
 * - 传入的 `anchorLine` 与块 `startLine/endLine` 必须来自同一份 `cacheText` 的解析；
 * - 锚点行位于块之前，替换块正文不会移动锚点行，因此两步（写正文、回填 dst）都能
 *   继续使用同一个 `anchorLine`；
 * - 写回前必须重新解析并确认没有产生未跟踪块、目标块仍可定位、块类型未被改变。
 *
 * 与其他模块的关系：`syncService` 的所有单块操作都经过这里；`anchors` 提供解析与
 * 序列化，`deletedMarker` 提供删除墓碑内容。
 *
 * 本模块还导出 `setCachedBlockNoTranslate`：纯函数地把某个原文块标记/取消“不翻译”，
 * 只做解析、行级拼接与结构校验，不读写文件、不调用 Provider。
 */
import type { MarkdownIt } from "markdown-it";
import { alignDocument } from "../markdown/align";
import { parseCacheDocument, serializeAnchor } from "../markdown/anchors";
import { parseMarkdownDocument } from "../markdown/segmenter";
import type {
  AnchorMode,
  AnchoredBlock,
  BlockAnchor,
  BlockKind,
  CacheDocument,
  MarkdownBlock,
} from "../markdown/types";
import { blockHash, newBlockId, normalizeNewlines } from "../util/hash";
import { normalizeBlockContent } from "../util/text";
import { tError } from "../i18n/errors";

/** 编辑成功后的缓存文本、最终锚点与重新解析得到的块。 */
export interface EditedCache {
  /** 完整缓存文本，可直接交给 `CacheStore.write`。 */
  text: string;
  /** 写入的最终锚点（`dst` 已按实际块哈希修正）。 */
  anchor: BlockAnchor;
  /** 重新解析得到的译文块。 */
  block: MarkdownBlock;
}

/**
 * 拒绝在存在未跟踪内容的缓存上做单块编辑。
 *
 * 未跟踪内容意味着锚点归属不可靠，此时按行号替换可能误伤其他块，因此要求用户先清理。
 */
function assertEditable(cache: CacheDocument): void {
  if (cache.untracked.length > 0) {
    throw new Error(
      tError("cache.untrackedContent"),
    );
  }
}

/** 用序列化后的锚点覆盖指定行；行号越界说明缓存已被外部修改，直接抛错。 */
function replaceAnchorLine(
  lines: string[],
  lineIndex: number,
  anchor: BlockAnchor,
): void {
  if (lineIndex < 0 || lineIndex >= lines.length) {
    throw new Error(tError("cache.anchorLineMissing"));
  }
  lines[lineIndex] = serializeAnchor(anchor);
}

/** `replaceCachedBlock` 的输入；`target` 必须来自当前 `cache`。 */
export interface ReplaceCachedBlockInput {
  cacheText: string;
  cache: CacheDocument;
  target: AnchoredBlock;
  content: string;
  /** 当前原文哈希，写入新锚点的 `src`。 */
  sourceHash: string;
  sourceKind: BlockKind;
  mode: AnchorMode;
  md: MarkdownIt;
}

/**
 * 替换指定缓存块的正文并重写锚点。
 *
 * 流程：
 * 1. 校验缓存可编辑、正文非空；
 * 2. 先写入带旧 `dst` 的锚点与正文；
 * 3. 重新解析，确认正文没有裂成多个块、仍能按 id 找到、类型未变；
 * 4. 用实际解析出的块哈希回填 `dst`，再解析一次确认结果可解析。
 *
 * 不写文件；失败时抛本地化错误，调用方（`SyncService`）负责持久化。
 */
export function replaceCachedBlock(input: ReplaceCachedBlockInput): EditedCache {
  assertEditable(input.cache);
  const content = normalizeBlockContent(input.content);
  if (!content.trim()) {
    throw new Error(tError("cache.emptyTarget"));
  }

  const lines = normalizeNewlines(input.cacheText).split("\n");
  const draftAnchor: BlockAnchor = {
    id: input.target.anchor.id,
    kind: input.sourceKind,
    src: input.sourceHash,
    dst: input.target.anchor.dst,
    mode: input.mode,
    // 单块写回不得顺手丢掉“不翻译”标记；正文/模式的变更只影响取消后的备份内容。
    ...(input.target.anchor.noTranslate === true ? { noTranslate: true } : {}),
  };
  replaceAnchorLine(lines, input.target.anchorLine, draftAnchor);
  // 替换块覆盖的行；内容行数可变，但锚点位于其上方，行号不受影响。
  lines.splice(
    input.target.block.startLine,
    input.target.block.endLine - input.target.block.startLine,
    ...content.split("\n"),
  );

  const draftText = lines.join("\n");
  const draft = parseCacheDocument(draftText, input.md);
  // 正常译文应当仍是一个带锚点的块；出现未跟踪块通常意味着译文里混入了空行或块结构。
  if (draft.untracked.length > 0) {
    throw new Error(
      tError("cache.targetMultiBlock"),
    );
  }
  const draftBlock = draft.blocks.find(
    (item) => item.anchor.id === input.target.anchor.id,
  );
  if (!draftBlock) {
    throw new Error(tError("cache.targetMissing"));
  }
  // 墓碑内容会被解析成普通块，类型可能与原文不同，因此仅对删除模式放行。
  if (
    draftBlock.block.kind !== input.sourceKind &&
    input.mode !== "deleted"
  ) {
    throw new Error(
      tError("cache.kindChanged", { from: input.sourceKind, to: draftBlock.block.kind }),
    );
  }

  // dst 必须等于实际解析出的块哈希，否则下次读取会被误判为“人工改写”。
  const finalAnchor: BlockAnchor = {
    ...draftAnchor,
    dst: draftBlock.block.hash,
  };
  replaceAnchorLine(lines, input.target.anchorLine, finalAnchor);
  const finalText = lines.join("\n");
  const final = parseCacheDocument(finalText, input.md);
  const finalBlock = final.blocks.find(
    (item) => item.anchor.id === finalAnchor.id,
  );
  if (!finalBlock) {
    throw new Error(tError("cache.unparsable"));
  }
  return { text: finalText, anchor: finalAnchor, block: finalBlock.block };
}

/** `markCachedBlockSynced` 的输入；`target` 必须来自当前 `cache`。 */
export interface MarkSyncedInput {
  cacheText: string;
  cache: CacheDocument;
  target: AnchoredBlock;
  sourceHash: string;
  md: MarkdownIt;
}

/**
 * 把缓存块标记为“已与当前原文同步”的人工译文。
 *
 * 仅改写锚点：`src` 更新为当前原文哈希、`dst` 取当前块哈希、`mode` 置为 `human`，
 * 正文保持不变。用于人工确认旧译文仍然适用于新原文，从而解除 `stale` 状态并锁定块。
 * 失败条件：缓存含未跟踪内容、锚点行失效、写回后无法重新解析。
 */
export function markCachedBlockSynced(input: MarkSyncedInput): EditedCache {
  assertEditable(input.cache);
  const lines = normalizeNewlines(input.cacheText).split("\n");
  const anchor: BlockAnchor = {
    ...input.target.anchor,
    src: input.sourceHash,
    dst: input.target.block.hash,
    mode: "human",
  };
  replaceAnchorLine(lines, input.target.anchorLine, anchor);
  const text = lines.join("\n");
  const final = parseCacheDocument(text, input.md);
  const finalBlock = final.blocks.find((item) => item.anchor.id === anchor.id);
  if (!finalBlock) {
    throw new Error(tError("cache.markSyncedUnparsable"));
  }
  return { text, anchor, block: finalBlock.block };
}

// ---- 标记为不翻译 ----

/** setCachedBlockNoTranslate 的输入。 */
export interface SetCachedBlockNoTranslateInput {
  /** 与切块、缓存解析共享的 markdown-it 实例。 */
  md: MarkdownIt;
  /** 当前原文文本。 */
  sourceText: string;
  /** 当前缓存文本；缺省或空串视为尚未生成缓存。 */
  cacheText?: string;
  /** 原文块序号（MarkdownBlock.index，不含 frontmatter）。 */
  blockIndex: number;
  /** true 表示标记为不翻译；false 表示取消标记。 */
  noTranslate: boolean;
}

/**
 * setCachedBlockNoTranslate 的结果。
 *
 * 只返回新的缓存文本，不伪造 anchor / block 字段；调用方（SyncService）负责持久化。
 */
export interface SetCachedBlockNoTranslateResult {
  /** 完整缓存文本，可直接交给 CacheStore.write。 */
  text: string;
  /** text 是否真的发生变化；重复标记/取消时为 false。 */
  changed: boolean;
  /** 该块处理后的最终标记状态，供宿主回显。 */
  noTranslate: boolean;
}

/** 空缓存文档；与 sync 中“无缓存文本”的表示保持一致。 */
function emptyCacheDocument(): CacheDocument {
  return {
    blocks: [],
    targetBlocks: [],
    untracked: [],
    orphanAnchors: [],
    cleanedText: "",
    warnings: [],
    frontmatter: undefined,
  };
}

/** 解析编辑后的缓存并确认结构仍然可信：无未跟踪块，且锚点出现/消失符合预期。 */
function assertParsedAfterEdit(
  text: string,
  md: MarkdownIt,
  expect: { anchorId: string; present: boolean },
): void {
  const parsed = parseCacheDocument(text, md);
  if (parsed.untracked.length > 0) {
    throw new Error(tError("cache.untrackedContent"));
  }
  const found = parsed.blocks.some((item) => item.anchor.id === expect.anchorId);
  if (found !== expect.present) {
    throw new Error(tError("cache.unparsable"));
  }
}

/** 新条目的唯一 id：避免与缓存中已有锚点（含 target 与孤儿）重复。 */
function uniqueAnchorId(cache: CacheDocument): string {
  const used = new Set<string>();
  for (const item of cache.blocks) {
    used.add(item.anchor.id);
  }
  for (const item of cache.targetBlocks) {
    used.add(item.anchor.id);
  }
  for (const anchor of cache.orphanAnchors) {
    used.add(anchor.id);
  }
  let id = newBlockId();
  while (used.has(id)) {
    id = newBlockId();
  }
  return id;
}

/** 按原文顺序找到该块之后最近的已缓存原文块；没有后继时返回 undefined。 */
function nextCachedBlock(
  alignment: ReturnType<typeof alignDocument>,
  blockIndex: number,
): AnchoredBlock | undefined {
  for (const item of alignment.blocks) {
    if (item.source.index <= blockIndex) {
      continue;
    }
    if (item.cache) {
      return item.cache;
    }
  }
  return undefined;
}

/** 把新条目插到后继块锚点之前；没有后继时追加到缓存末尾。 */
function insertEntry(
  cacheText: string,
  next: AnchoredBlock | undefined,
  anchor: BlockAnchor,
  content: string,
): string {
  const entryLines = [serializeAnchor(anchor), "", ...content.split("\n")];
  const lines = normalizeNewlines(cacheText).split("\n");
  if (next) {
    // 后继锚点前已有空行分隔；条目内部再补一行空行，保持“锚点 + 空行 + 正文”。
    lines.splice(next.anchorLine, 0, ...entryLines, "");
    return lines.join("\n");
  }
  while (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  if (lines.length > 0) {
    lines.push("");
  }
  lines.push(...entryLines);
  return lines.join("\n") + "\n";
}

/** 移除一个条目：锚点行、正文行与紧随其后的分隔空行；其他块保持原样。 */
function removeEntry(cacheText: string, target: AnchoredBlock): string {
  const lines = normalizeNewlines(cacheText).split("\n");
  let end = target.block.endLine;
  while (end < lines.length && lines[end].trim() === "") {
    end += 1;
  }
  lines.splice(target.anchorLine, end - target.anchorLine);
  return lines.join("\n");
}

/**
 * 标记/取消某个原文块的“不翻译”状态。纯函数：只 parse + align + 行级拼接，
 * 不读写文件、不调用 Provider、不触发整文同步。
 *
 * 标记：
 * - 已有缓存：只给锚点加 noTranslate: true，保留 mode / 正文 / src / dst（含手改证据）；
 * - 尚未缓存：仅为该块插入一条 copy + flag 条目（src 取当前原文哈希），位置在后继
 *   原文块的锚点之前，没有后继则追加到末尾；不触碰其他块、target-only、摘要与 frontmatter。
 *
 * 取消：
 * - 已有 auto / human / deleted 备份：只移除 flag，恢复原译文与锁定/墓碑状态；
 * - 由标记创建的 copy + flag（source 可翻译）：移除该条目，恢复“待翻译”；
 * - source 本身不可翻译的天然 copy：只移除 flag，仍保持 copy。
 *
 * 幂等：目标状态已成立时返回 changed: false 且 text 与输入完全一致。结构异常
 * （未跟踪块、写回后无法定位）会抛本地化错误，调用方不得写盘。
 */
export function setCachedBlockNoTranslate(
  input: SetCachedBlockNoTranslateInput,
): SetCachedBlockNoTranslateResult {
  const cacheText = input.cacheText ?? "";
  const source = parseMarkdownDocument(input.sourceText, input.md);
  const sourceBlock = source.blocks.find(
    (block) => block.index === input.blockIndex,
  );
  if (!sourceBlock) {
    throw new Error(tError("cache.targetMissing"));
  }
  const cache = cacheText
    ? parseCacheDocument(cacheText, input.md)
    : emptyCacheDocument();
  assertEditable(cache);
  const alignment = alignDocument(source.blocks, cache);
  const aligned = alignment.blocks.find(
    (item) => item.source.index === input.blockIndex,
  );
  const target = aligned?.cache;

  if (!input.noTranslate) {
    if (!target || target.anchor.noTranslate !== true) {
      return { text: cacheText, changed: false, noTranslate: false };
    }
    if (target.anchor.mode === "copy" && sourceBlock.translatable) {
      // 该条目由“标记为不翻译”创建，取消后应回到待翻译，而不是残留一份 copy。
      const text = removeEntry(cacheText, target);
      assertParsedAfterEdit(text, input.md, {
        anchorId: target.anchor.id,
        present: false,
      });
      return { text, changed: true, noTranslate: false };
    }
    const { noTranslate: _ignored, ...anchor } = target.anchor;
    const lines = normalizeNewlines(cacheText).split("\n");
    replaceAnchorLine(lines, target.anchorLine, anchor);
    const text = lines.join("\n");
    assertParsedAfterEdit(text, input.md, {
      anchorId: anchor.id,
      present: true,
    });
    return { text, changed: true, noTranslate: false };
  }

  if (target) {
    if (target.anchor.noTranslate === true) {
      return { text: cacheText, changed: false, noTranslate: true };
    }
    const anchor: BlockAnchor = { ...target.anchor, noTranslate: true };
    const lines = normalizeNewlines(cacheText).split("\n");
    replaceAnchorLine(lines, target.anchorLine, anchor);
    const text = lines.join("\n");
    assertParsedAfterEdit(text, input.md, {
      anchorId: anchor.id,
      present: true,
    });
    return { text, changed: true, noTranslate: true };
  }

  // 尚未缓存：只创建这一块的 copy 备份与 flag，不调用整文同步。
  const anchor: BlockAnchor = {
    id: uniqueAnchorId(cache),
    kind: sourceBlock.kind,
    src: sourceBlock.hash,
    dst: blockHash(sourceBlock.kind, sourceBlock.raw),
    mode: "copy",
    noTranslate: true,
  };
  const text = insertEntry(
    cacheText,
    nextCachedBlock(alignment, input.blockIndex),
    anchor,
    sourceBlock.raw,
  );
  assertParsedAfterEdit(text, input.md, {
    anchorId: anchor.id,
    present: true,
  });
  return { text, changed: true, noTranslate: true };
}
