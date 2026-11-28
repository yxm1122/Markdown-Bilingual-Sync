/** 测试：package.json 菜单贡献——精简右键、命令面板聚合与预览上下文命令。 */
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

interface MenuEntry {
  command: string;
  when?: string;
}

interface Manifest {
  contributes: {
    commands: Array<{ command: string; title: string; category?: string }>;
    menus: Record<string, MenuEntry[]>;
  };
}

const root = process.cwd();
const manifest = JSON.parse(
  readFileSync(path.join(root, "package.json"), "utf8"),
) as Manifest;
const nlsEn = JSON.parse(
  readFileSync(path.join(root, "package.nls.json"), "utf8"),
) as Record<string, string>;
const nlsZh = JSON.parse(
  readFileSync(path.join(root, "package.nls.zh-cn.json"), "utf8"),
) as Record<string, string>;

const palette = manifest.contributes.menus.commandPalette ?? [];
const byCommand = new Map(palette.map((entry) => [entry.command, entry]));

/** 右键菜单/标题栏只保留打开预览时使用的 Markdown/Skill 条件。 */
const SUPPORTED_WHEN = "(editorLangId == markdown || editorLangId == skill)";
const PREVIEW_WHEN_PATTERN = /markdownBilingualSync\.previewActive/;

const VISIBLE_PALETTE = [
  "markdownBilingualSync.openPreview",
  "markdownBilingualSync.openTaskPanel",
  "markdownBilingualSync.task.openOutput",
  "markdownBilingualSync.translationSettings",
  "markdownBilingualSync.manageGlossaries",
  "markdownBilingualSync.batchOperations",
  "markdownBilingualSync.verifyThinking",
];

const PREVIEW_PALETTE = [
  "markdownBilingualSync.syncFile",
  "markdownBilingualSync.retranslateStale",
  "markdownBilingualSync.retranslateAll",
  "markdownBilingualSync.exportTranslation",
  "markdownBilingualSync.importTranslation",
  "markdownBilingualSync.refreshPreview",
  "markdownBilingualSync.editTranslation",
  "markdownBilingualSync.openCacheFolder",
  "markdownBilingualSync.clearCache",
  "markdownBilingualSync.openPreviewSource",
];

describe("editor menus", () => {
  it("keeps only Open Preview in the editor context menu", () => {
    const entries = manifest.contributes.menus["editor/context"] ?? [];
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      command: "markdownBilingualSync.openPreview",
      when: SUPPORTED_WHEN,
    });
  });

  it("keeps the editor title entry for Markdown/Skill only", () => {
    const entries = manifest.contributes.menus["editor/title"] ?? [];
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      command: "markdownBilingualSync.openPreview",
      when: SUPPORTED_WHEN,
    });
  });

  it("keeps the task view title icons unchanged", () => {
    const entries = manifest.contributes.menus["view/title"] ?? [];
    expect(entries).toHaveLength(4);
    for (const entry of entries) {
      expect(entry.when).toContain("view == markdownBilingualSync.tasksView");
    }
  });
});

describe("command palette", () => {
  it("lists every contributed command exactly once", () => {
    const ids = manifest.contributes.commands.map((command) => command.command);
    expect(new Set(ids).size).toBe(ids.length);
    expect(palette).toHaveLength(ids.length);
    expect(new Set(palette.map((entry) => entry.command)).size).toBe(ids.length);
    for (const id of ids) {
      expect(byCommand.has(id), `palette missing ${id}`).toBe(true);
    }
  });

  it("keeps exactly the seven aggregate entries visible without a preview", () => {
    const plain = palette.filter(
      (entry) =>
        entry.when === undefined ||
        (!entry.when.includes("previewActive") &&
          entry.when.includes("editorLangId")),
    );
    expect(plain.map((entry) => entry.command).sort()).toEqual(
      [...VISIBLE_PALETTE].sort(),
    );
    const openPreview = byCommand.get("markdownBilingualSync.openPreview");
    expect(openPreview?.when).toBe(SUPPORTED_WHEN);
    for (const id of [
      "markdownBilingualSync.openTaskPanel",
      "markdownBilingualSync.task.openOutput",
      "markdownBilingualSync.translationSettings",
      "markdownBilingualSync.manageGlossaries",
      "markdownBilingualSync.batchOperations",
    ]) {
      expect(byCommand.get(id)?.when, `${id} should be unconditional`).toBeUndefined();
    }
  });

  it("shows the preview document commands only when a preview is active", () => {
    for (const id of PREVIEW_PALETTE) {
      const entry = byCommand.get(id);
      expect(entry, `palette missing ${id}`).toBeDefined();
      expect(entry?.when, `${id} needs a preview context`).toMatch(
        PREVIEW_WHEN_PATTERN,
      );
    }
  });

  it("hides the remaining legacy commands instead of omitting them", () => {
    const visible = new Set([...VISIBLE_PALETTE, ...PREVIEW_PALETTE]);
    const hidden = palette.filter((entry) => entry.when === "false");
    expect(hidden).toHaveLength(
      manifest.contributes.commands.length - visible.size,
    );
    for (const entry of hidden) {
      expect(visible.has(entry.command), `${entry.command} should be visible`).toBe(
        false,
      );
    }
  });

  it("localizes the aggregate and log entries in both languages", () => {
    const expected: Array<[string, string, string]> = [
      ["command.translationSettings.title", "Translation Settings and Maintenance…", "翻译设置与维护…"],
      ["command.manageGlossaries.title", "Manage Glossaries…", "管理术语表…"],
      ["command.batchOperations.title", "Batch Operations…", "批量操作…"],
      ["command.openPreviewSource.title", "Open Source File of Preview", "打开预览对应的源文件"],
      ["task.openOutput.title", "View Extension Logs", "查看插件日志"],
    ];
    for (const [key, en, zh] of expected) {
      expect(nlsEn[key]).toBe(en);
      expect(nlsZh[key]).toBe(zh);
    }
    expect(
      manifest.contributes.commands.find(
        (command) => command.command === "markdownBilingualSync.task.openOutput",
      )?.title,
    ).toBe("%task.openOutput.title%");
  });
});
