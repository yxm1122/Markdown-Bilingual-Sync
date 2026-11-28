/** 固定术语/保护内容的既有译后纠错规则，不使用真实网络。 */
import { describe, expect, it } from "vitest";
import { OpenAITranslationProvider } from "../src/translation/openaiProvider";
import type { GlossaryEntry, TranslationRetryInfo } from "../src/translation/types";

async function translate(source: string, outputs: string[], glossary: GlossaryEntry[] = []) {
  const bodies: Array<{ messages: Array<{ content: string }> }> = [];
  const retries: TranslationRetryInfo[] = [];
  const provider = new OpenAITranslationProvider({
    getConfig: () => ({ baseUrl: "https://quality.invalid/v1", model: "mock", apiKey: "placeholder", batchSize: 12, timeoutMs: 1000 }),
    retryDelayMs: 0,
    fetchImpl: (async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)));
      const text = outputs[Math.min(bodies.length - 1, outputs.length - 1)];
      if (bodies.length > 4) throw new Error("unexpected unbounded retry");
      return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify([{ id: "a", text }]) } }] }));
    }) as typeof fetch,
  });
  const result = await provider.translate({ sourceLanguage: "en", targetLanguage: "zh-CN", items: [{ id: "a", text: source, kind: "paragraph", headingPath: [] }], glossary, onRetry: info => retries.push(info) });
  return { result, bodies, retries };
}

describe("quality retry trigger policy", () => {
  it("does not retry a missing glossary target", async () => {
    const { result, bodies, retries } = await translate("Cached documents are available.", ["已暂存的文档可用。", "已缓存的文档可用。"], [{ source: "cache", target: "缓存" }]);
    expect(bodies).toHaveLength(1);
    expect(retries).toEqual([]);
    expect(result[0].text).toBe("已暂存的文档可用。");
  });

  it("does not require a glossary target for a source term only in code or a URL", async () => {
    const { bodies, retries } = await translate("Use `cache` at https://example.invalid/cache.", ["在 https://example.invalid/cache 使用 `cache`。"], [{ source: "cache", target: "缓存" }]);
    expect(bodies).toHaveLength(1);
    expect(retries).toEqual([]);
  });

  it("does not match a source term inside a longer Latin word", async () => {
    const { bodies, retries } = await translate("The blockchain works.", ["链条正常运转。"], [{ source: "block", target: "区块" }]);
    expect(bodies).toHaveLength(1);
    expect(retries).toEqual([]);
  });

  it("checks protected token multiplicity and soft-accepts after one correction", async () => {
    const { result, bodies, retries } = await translate("Use `x` and `x`.", ["使用 `x`。", "使用 `x`。"]);
    expect(bodies).toHaveLength(2);
    expect(retries.map(info => info.reasons)).toEqual([["protected"]]);
    expect(bodies[1].messages[0].content).toContain("`x` (1/2)");
    expect(result[0].text).toBe("使用 `x`。");
  });

  it("coalesces glossary and protected failures into a single protected correction", async () => {
    const { bodies, retries } = await translate("Use `npm install` with the cache.", ["使用安装命令与暂存。", "使用 `npm install` 与缓存。"], [{ source: "cache", target: "缓存" }]);
    expect(bodies).toHaveLength(2);
    expect(retries.map(info => info.reasons)).toEqual([["protected"]]);
    expect(bodies[1].messages[0].content).toContain("protected Markdown");
    expect(bodies[1].messages[0].content).not.toContain("did not use these required glossary targets");
  });

  it("does not add an independent glossary correction budget", async () => {
    const { bodies, retries } = await translate("Use `npm install` with the cache.", ["使用安装命令与缓存。", "使用 `npm install` 与暂存。", "使用 `npm install` 与缓存。"], [{ source: "cache", target: "缓存" }]);
    expect(bodies).toHaveLength(2);
    expect(retries.map(info => info.reasons)).toEqual([["protected"]]);
  });

  it("accepts a missing glossary target without a correction request", async () => {
    const { result, bodies, retries } = await translate("Update the cache.", ["更新暂存。", "更新暂存。"], [{ source: "cache", target: "缓存" }]);
    expect(bodies).toHaveLength(1);
    expect(retries).toEqual([]);
    expect(result[0].text).toBe("更新暂存。");
  });

  it("allows link label and title translation while preserving the destination", async () => {
    const { bodies, retries } = await translate('[Docs](https://example.invalid/path "Documentation")', ['[文档](https://example.invalid/path "使用文档")']);
    expect(bodies).toHaveLength(1);
    expect(retries).toEqual([]);
  });
});
