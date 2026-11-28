/** 测试：术语表 JSONC 注释剥离与带注释的序列化。 */
import { describe, expect, it } from "vitest";
import {
  GLOSSARY_DOC_MARKER,
  ensureGlossaryHeader,
  hasGlossaryHeader,
  serializeDocumentedGlossary,
  serializeGlossaryTemplate,
  serializeMergedGlossary,
  stripJsonComments,
} from "../src/glossary/glossaryComments";
import { parseGlossaryText } from "../src/glossary/glossary";

describe("stripJsonComments", () => {
  it("removes line and block comments but keeps string contents", () => {
    const text = [
      "// leading comment",
      '{ "url": "https://example.com/a//b", "quote": "a\\"//b", /* block */ "n": 1 }',
    ].join("\n");
    const stripped = stripJsonComments(text);
    expect(JSON.parse(stripped)).toEqual({
      url: "https://example.com/a//b",
      quote: 'a"//b',
      n: 1,
    });
  });

  it("keeps comment markers that appear inside strings", () => {
    const stripped = stripJsonComments(
      '{"a": "http://x/y", "b": "/* not a comment */", "c": "line // text"}',
    );
    expect(JSON.parse(stripped)).toEqual({
      a: "http://x/y",
      b: "/* not a comment */",
      c: "line // text",
    });
  });

  it("rejects an unterminated block comment instead of swallowing the tail", () => {
    const stripped = stripJsonComments("[] /*");
    expect(stripped).toContain("/*");
    expect(() => JSON.parse(stripped)).toThrow();
    expect(() => parseGlossaryText("[] /*")).toThrow(/JSON/);
  });

  it("strips a leading BOM and gives comment-only text no valid JSON", () => {
    expect(() => JSON.parse(stripJsonComments("\uFEFF// x"))).toThrow();
  });
});

describe("glossary template and header", () => {
  it("parses as an empty documented glossary", () => {
    const text = serializeGlossaryTemplate();
    expect(hasGlossaryHeader(text)).toBe(true);
    const parsed = parseGlossaryText(text);
    expect(parsed.entries).toEqual([]);
    expect(parsed.warnings).toEqual([]);
  });

  it("documents supported fields, language codes and scope priority", () => {
    const text = serializeGlossaryTemplate();
    expect(text).toContain("source");
    expect(text).toContain("target");
    expect(text).toContain("sourceLanguage");
    expect(text).toContain("targetLanguage");
    expect(text).toContain("translations");
    expect(text).toContain("优先级 / Priority");
    expect(text).toContain("Example");
  });

  it("inserts one header into an existing file without changing its entries", () => {
    const legacy = JSON.stringify([{ source: "API", target: "接口" }], null, 2) + "\n";
    const documented = ensureGlossaryHeader(legacy);
    expect(documented.startsWith("//")).toBe(true);
    expect(documented).toContain(legacy.trim());
    expect(parseGlossaryText(documented).entries).toEqual([
      { source: "API", target: "接口" },
    ]);
    expect(ensureGlossaryHeader(documented)).toBe(documented);
  });

  it("offers a copyable example array that stays valid when uncommented", () => {
    const lines = serializeGlossaryTemplate().split("\n");
    const start = lines.indexOf("// [");
    const end = lines.indexOf("// ]", start + 1);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const example = lines
      .slice(start + 1, end)
      .map((line) => line.replace(/^\/\/ ?/, ""))
      .join("\n");
    const parsed = parseGlossaryText("[" + "\n" + example + "\n" + "]");
    expect(parsed.entries).toEqual([
      { source: "API", target: "接口" },
      { source: "cache", target: "缓存" },
    ]);
    expect(parsed.warnings).toEqual([]);
  });

  it("keeps a BOM in front of the header and creates a valid file for empty input", () => {
    const withBom = ensureGlossaryHeader("\uFEFF[]");
    expect(withBom.charCodeAt(0)).toBe(0xfeff);
    expect(parseGlossaryText(withBom).entries).toEqual([]);
    const fromEmpty = ensureGlossaryHeader("   \n");
    expect(parseGlossaryText(fromEmpty).entries).toEqual([]);
  });
});

describe("serializeMergedGlossary", () => {
  it("replaces only the entries array and preserves user comments and fields", () => {
    const base = [
      "// team glossary",
      "{",
      '  "note": "keep me",',
      '  "entries": [',
      '    { "source": "API", "target": "接口" }',
      "  ]",
      "}",
      "",
    ].join("\n");
    const next = serializeMergedGlossary(base, [
      { source: "API", target: "接口" },
      { source: "cache", target: "缓存" },
    ]);
    expect(next).toContain("// team glossary");
    expect(next).toContain(GLOSSARY_DOC_MARKER);
    expect(next).toContain('"note": "keep me"');
    expect(JSON.parse(stripJsonComments(next))).toEqual({
      note: "keep me",
      entries: [
        { source: "API", target: "接口" },
        { source: "cache", target: "缓存" },
      ],
    });
  });

  it("keeps a bare array format and adds the header when missing", () => {
    const next = serializeMergedGlossary('[\n  {"source": "API", "target": "接口"}\n]\n', [
      { source: "docs", target: "文档" },
    ]);
    expect(next.startsWith("//")).toBe(true);
    expect(parseGlossaryText(next).entries).toEqual([
      { source: "docs", target: "文档" },
    ]);
  });

  it("writes the documented template when the file does not exist yet", () => {
    const next = serializeMergedGlossary(undefined, []);
    expect(next).toBe(serializeGlossaryTemplate());
    expect(parseGlossaryText(next).entries).toEqual([]);
  });

  it("serializes entries with comments for replace mode", () => {
    const next = serializeDocumentedGlossary([{ source: "API", target: "接口" }]);
    expect(next).toContain(GLOSSARY_DOC_MARKER);
    expect(parseGlossaryText(next).entries).toEqual([
      { source: "API", target: "接口" },
    ]);
  });

  it("keeps a BOM and user comments when merging", () => {
    const base =
      "\uFEFF// team notes\n" +
      JSON.stringify({
        entries: [{ source: "API", target: "接口" }],
      }) +
      "\n";
    const next = serializeMergedGlossary(base, [
      { source: "cache", target: "缓存" },
    ]);
    expect(next.charCodeAt(0)).toBe(0xfeff);
    expect(next).toContain("// team notes");
    expect(next).toContain(GLOSSARY_DOC_MARKER);
    expect(parseGlossaryText(next).entries).toEqual([
      { source: "cache", target: "缓存" },
    ]);
  });

  it("updates the last duplicate entries key, matching JSON.parse semantics", () => {
    const base = [
      "{",
      '  "entries": [{ "source": "stale", "target": "旧" }],',
      '  "entries": [{ "source": "API", "target": "接口" }]',
      "}",
    ].join("\n");
    const next = serializeMergedGlossary(base, [
      { source: "cache", target: "缓存" },
    ]);
    expect(parseGlossaryText(next).entries).toEqual([
      { source: "cache", target: "缓存" },
    ]);
  });

  it("recognizes an escaped entries key when splicing", () => {
    const base = '{"e\\u006etries":[{"source":"API","target":"接口"}]}';
    const next = serializeMergedGlossary(base, [
      { source: "docs", target: "文档" },
    ]);
    expect(JSON.parse(stripJsonComments(next)).entries).toEqual([
      { source: "docs", target: "文档" },
    ]);
  });
});
