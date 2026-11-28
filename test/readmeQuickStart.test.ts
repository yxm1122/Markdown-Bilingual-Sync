/** Regressions for the two essential first-use navigation paths. */
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

function quickStart(file: string, heading: string): string {
  const text = readFileSync(path.join(process.cwd(), file), "utf8");
  const section = text.split(heading)[1]?.split(/\r?\n## /)[0];
  expect(section, "Quick Start section is present").toBeTruthy();
  return section ?? "";
}

describe("README quick-start navigation", () => {
  it("explains task-panel languages and Command Palette cache clearing in Chinese", () => {
    const text = quickStart("README.md", "## 快速开始");
    for (const label of ["命令面板", "Ctrl+Shift+P", "打开翻译任务面板", "切换语言",
      "原文语言", "译文语言", "交换方向", "markdownBilingualSync.supportedLanguages",
      "翻译设置与维护…", "清理当前文件译文缓存…", "清除所有译文缓存…", "不可撤销", "请先导出"]) {
      expect(text).toContain(label);
    }
  });
  it("provides the matching language and cache guidance in English", () => {
    const text = quickStart("README.en.md", "## Quick Start");
    for (const label of ["Command Palette", "Ctrl+Shift+P", "Open Translation Tasks Panel",
      "Change Languages", "source language", "target language", "swap direction",
      "markdownBilingualSync.supportedLanguages", "Translation Settings and Maintenance…",
      "Clear the current file translation cache…", "Clear all translation caches…",
      "irreversible", "export any translations"]) {
      expect(text).toContain(label);
    }
  });
});
