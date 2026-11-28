/** 测试：package.json 清单本地化（package.nls）与 l10n bundle 完整性。 */
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

const root = process.cwd();
const manifest = JSON.parse(
  readFileSync(path.join(root, "package.json"), "utf8"),
) as {
  displayName: string;
  description: string;
  l10n?: string;
  contributes: {
    commands: Array<{ command: string; title: string; category?: string }>;
    viewsContainers: { activitybar: Array<{ id: string; title: string }> };
    views: Record<string, Array<{ id: string; name: string }>>;
    configuration: {
      title?: string;
      properties: Record<
        string,
        {
          type?: string;
          description?: string;
          enumDescriptions?: string[];
          enum?: string[];
          default?: unknown;
          order?: number;
          deprecationMessage?: string;
        }
      >;
    };
  };
};
const nlsEn = JSON.parse(
  readFileSync(path.join(root, "package.nls.json"), "utf8"),
) as Record<string, string>;
const nlsZh = JSON.parse(
  readFileSync(path.join(root, "package.nls.zh-cn.json"), "utf8"),
) as Record<string, string>;

/** 深度收集所有 `%key%` 引用，保持出现顺序去重。 */
function collectReferences(value: unknown, references: Set<string>): void {
  if (typeof value === "string") {
    for (const match of value.matchAll(/%([\w.]+)%/g)) {
      references.add(match[1]);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectReferences(item, references);
    return;
  }
  if (value && typeof value === "object") {
    for (const item of Object.values(value)) collectReferences(item, references);
  }
}

const references = new Set<string>();
collectReferences(manifest, references);

describe("package manifest localization", () => {
  it("references every NLS key from both language files", () => {
    expect(references.size).toBeGreaterThan(0);
    for (const key of references) {
      expect(nlsEn[key], `package.nls.json missing ${key}`).toBeTruthy();
      expect(nlsZh[key], `package.nls.zh-cn.json missing ${key}`).toBeTruthy();
    }
  });

  it("keeps en/zh NLS key sets identical and fully used", () => {
    const enKeys = Object.keys(nlsEn).sort();
    const zhKeys = Object.keys(nlsZh).sort();
    expect(zhKeys).toEqual(enKeys);
    const unused = enKeys.filter((key) => !references.has(key));
    expect(unused).toEqual([]);
  });

  it("localizes brand fields, commands, views, setting descriptions and enum descriptions", () => {
    expect(manifest.displayName).toBe("%displayName%");
    expect(manifest.description).toBe("%description%");
    expect(manifest.contributes.configuration.title).toBe(
      "%configuration.title%",
    );
    const taskCommands = manifest.contributes.commands.filter((command) =>
      command.command.startsWith("markdownBilingualSync.task."),
    );
    const regularCommands = manifest.contributes.commands.filter(
      (command) => !command.command.startsWith("markdownBilingualSync.task."),
    );
    expect(regularCommands).toHaveLength(26);
    expect(taskCommands).toHaveLength(7);
    for (const command of regularCommands) {
      expect(command.title).toMatch(/^%command\.[\w]+\.title%$/);
      expect(command.category).toBe("%command.category%");
    }
    for (const command of taskCommands) {
      expect(command.title).toMatch(/^%task\.[\w]+\.title%$/);
      expect(command.category).toBeUndefined();
    }
    const container = manifest.contributes.viewsContainers.activitybar[0];
    expect(container.title).toBe("%viewContainer.tasks.title%");
    const view = manifest.contributes.views["markdownBilingualSyncTasks"][0];
    expect(view.name).toBe("%view.tasks.name%");
    const properties = Object.values(manifest.contributes.configuration.properties);
    expect(properties).toHaveLength(26);
    for (const property of properties) {
      expect(property.description).toMatch(/^%configuration\.[\w]+\.description%$/);
    }
    const provider = manifest.contributes.configuration.properties[
      "markdownBilingualSync.provider"
    ];
    expect(provider.enumDescriptions).toHaveLength(3);
    for (const description of provider.enumDescriptions ?? []) {
      expect(description).toMatch(
        /^%configuration\.provider\.enumDescription\.(mock|openai|http)%$/,
      );
    }
    expect(manifest.l10n).toBe("./l10n");
  });

  it("declares the three independent thinking switches and the strength setting", () => {
    const properties = manifest.contributes.configuration.properties;
    const switches = [
      ["markdownBilingualSync.translationThinking", false],
      ["markdownBilingualSync.briefThinking", true],
      ["markdownBilingualSync.reviewThinking", true],
    ] as const;
    for (const [key, expectedDefault] of switches) {
      expect(properties[key], key).toBeTruthy();
      expect(properties[key].type).toBe("boolean");
      expect(properties[key].default).toBe(expectedDefault);
      expect(properties[key].description).toBe(
        `%configuration.${key.split(".")[1]}.description%`,
      );
    }

    const strength = properties["markdownBilingualSync.thinkingStrength"];
    expect(strength).toBeTruthy();
    expect(strength.type).toBe("string");
    expect(strength.default).toBe("default");
    expect(strength.enum).toEqual(["default", "low", "medium", "high"]);
    expect(strength.enumDescriptions).toHaveLength(4);
    for (const description of strength.enumDescriptions ?? []) {
      expect(description).toMatch(
        /^%configuration\.thinkingStrength\.enumDescription\.(default|low|medium|high)%$/,
      );
    }

    // 旧总开关不再贡献到设置 UI，只在代码中兼容读取，避免与新开关并列成多个主控制。
    for (const legacyKey of [
      "markdownBilingualSync.apiThinkingMode",
      "markdownBilingualSync.apiDisableThinking",
    ]) {
      expect(properties[legacyKey], legacyKey).toBeUndefined();
    }
  });

  it("declares per-purpose native reasoning effort independently from the thinking token budget", () => {
    const properties = manifest.contributes.configuration.properties;

    // 旧统一 reasoningEffort 不再贡献到设置 UI，只在代码中兼容显式旧值。
    expect(properties["markdownBilingualSync.reasoningEffort"]).toBeUndefined();
    expect(nlsEn["configuration.reasoningEffort.description"]).toBeUndefined();

    const purposes = [
      ["translation", 14],
      ["brief", 15],
      ["review", 16],
    ] as const;
    for (const [purpose, order] of purposes) {
      const key = `markdownBilingualSync.${purpose}ReasoningEffort`;
      const effort = properties[key];
      expect(effort, key).toBeTruthy();
      expect(effort.type).toBe("string");
      expect(effort.default).toBe("default");
      expect(effort.enum).toEqual([
        "default",
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ]);
      expect(effort.description).toBe(
        `%configuration.${purpose}ReasoningEffort.description%`,
      );
      expect(effort.order).toBe(order);
      expect(effort.enumDescriptions).toHaveLength(6);
      // 三个用途共享同一组 enumDescriptions，不新增重复文案。
      expect(effort.enumDescriptions).toEqual(
        properties["markdownBilingualSync.translationReasoningEffort"]
          .enumDescriptions,
      );
      for (const description of effort.enumDescriptions ?? []) {
        expect(description).toMatch(
          /^%configuration\.reasoningEffort\.enumDescription\.(default|low|medium|high|xhigh|max)%$/,
        );
      }
    }

    // 预算默认 order 13 保持不变；token 预算与原生 effort 是两个独立设置。
    expect(properties["markdownBilingualSync.thinkingStrength"].order).toBe(13);
    const strength =
      nlsEn["configuration.thinkingStrength.description"] ?? "";
    expect(strength).toMatch(/token budget/i);
    expect(strength).toMatch(/not the model reasoning effort/i);
    expect(
      nlsZh["configuration.thinkingStrength.description"] ?? "",
    ).toMatch(/token 预算/);

    // Chat Completions 使用顶层 flat reasoning_effort，不发送 Responses 的 reasoning 对象。
    for (const purpose of ["translation", "brief", "review"] as const) {
      const effortDescription =
        nlsEn[`configuration.${purpose}ReasoningEffort.description`] ?? "";
      expect(effortDescription).toMatch(/reasoning_effort/);
      expect(effortDescription).toMatch(/Chat Completions/);
      expect(effortDescription).toMatch(/Responses API/);
      expect(
        nlsZh[`configuration.${purpose}ReasoningEffort.description`] ?? "",
      ).toMatch(/reasoning_effort/);
    }
  });

  it("contributes the thinking verification command with localized titles", () => {
    const verify = manifest.contributes.commands.find(
      (command) =>
        command.command === "markdownBilingualSync.verifyThinking",
    );
    expect(verify, "verifyThinking command").toBeTruthy();
    expect(verify?.title).toBe("%command.verifyThinking.title%");
    expect(verify?.category).toBe("%command.category%");
    expect(nlsEn["command.verifyThinking.title"]).toBe(
      "Verify Thinking Mode",
    );
    expect(nlsZh["command.verifyThinking.title"]).toBe("验证思考模式");
  });

  it("provides Chinese translations for the localized brand fields", () => {
    for (const key of [
      "displayName",
      "description",
      "configuration.title",
      "command.category",
    ]) {
      expect(nlsZh[key], `missing zh value for ${key}`).toMatch(
        /[\u4e00-\u9fff]/,
      );
    }
    expect(nlsZh["command.category"]).toBe("Markdown 双语同步");
    expect(nlsEn["command.category"]).toBe("Markdown Bilingual Sync");
  });

  it("provides English defaults and Chinese translations", () => {
    for (const [key, value] of Object.entries(nlsEn)) {
      expect(value, `${key} should not be empty`).toBeTruthy();
      expect(value, `${key} should not contain Chinese`).not.toMatch(
        /[\u4e00-\u9fff]/,
      );
    }
    for (const [key, value] of Object.entries(nlsZh)) {
      expect(value, `${key} should not be empty`).toBeTruthy();
    }
    expect(nlsZh["command.translateFile.title"]).toBe("翻译当前文件");
    expect(nlsEn["command.translateFile.title"]).toBe(
      "Translate Current File",
    );
  });

  it("excludes local agent state from the installable package", () => {
    const exclusions = readFileSync(path.join(root, ".vscodeignore"), "utf8")
      .split("\n")
      .map((line) => line.trim());
    expect(exclusions).toContain(".mnemon/**");
  });

  it("ships both l10n bundles", () => {
    for (const file of ["bundle.l10n.json", "bundle.l10n.zh-cn.json"]) {
      const fullPath = path.join(root, "l10n", file);
      expect(existsSync(fullPath), `${file} missing`).toBe(true);
      const bundle = JSON.parse(readFileSync(fullPath, "utf8")) as Record<
        string,
        string
      >;
      expect(Object.keys(bundle).length).toBeGreaterThan(0);
    }
  });
});
