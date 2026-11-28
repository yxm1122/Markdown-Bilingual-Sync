import { describe, expect, it } from "vitest";
import { setCachedBlockNoTranslate } from "../src/cache/editCache";
import { createMarkdownRuntime } from "../src/markdown/markdown";
import { parseMarkdownDocument } from "../src/markdown/segmenter";
import { checkDocumentConsistency } from "../src/quality/consistency";
import { serializeCacheDocument } from "../src/sync/sync";
import { blockHash } from "../src/util/hash";

describe("source-only block consistency", () => {
  it("does not audit the hidden old translation until the flag is removed", () => {
    const md = createMarkdownRuntime();
    const sourceText = "Use `cache` with the cache.";
    const block = parseMarkdownDocument(sourceText, md).blocks[0];
    const content = "别的内容。";
    const cacheText = serializeCacheDocument(undefined, [{ anchor: { id: "cache_1", kind: block.kind, src: block.hash, dst: blockHash(block.kind, content), mode: "auto" }, content }]);
    const glossary = [{ source: "cache", target: "缓存" }];
    const report = (cacheText: string) => checkDocumentConsistency({ md, sourceText, cacheText, glossary });
    expect(report(cacheText).issues).toHaveLength(2);
    const marked = setCachedBlockNoTranslate({ md, sourceText, cacheText, blockIndex: 0, noTranslate: true });
    const checked = report(marked.text);
    expect(checked.checkedBlocks).toBe(0);
    expect(checked.issues).toEqual([]);
    expect(checked.skippedHumanBlocks).toBe(0);
    const restored = setCachedBlockNoTranslate({ md, sourceText, cacheText: marked.text, blockIndex: 0, noTranslate: false });
    expect(report(restored.text).issues).toHaveLength(2);
  });
});
