// @vitest-environment jsdom
/** Translation direction uses language-tag badges only, without repeated names/roles. */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/preact";
import { loadHarness, resetHarness, type WebviewHarness } from "./harness";
import { makeBoot, makeModel } from "./fixtures";

let harness: WebviewHarness;
beforeAll(async () => { harness = await loadHarness(); });
beforeEach(() => { resetHarness(); });
afterEach(() => { cleanup(); document.documentElement.lang = ""; });

function renderWithLanguages(sourceLanguage: string, targetLanguage: string): HTMLElement {
  const { container } = render(
    <harness.App
      boot={makeBoot(makeModel({ sourceLanguage, targetLanguage }))}
      text={harness.text}
    />,
  );
  return container.querySelector<HTMLElement>(".pv-langbar")!;
}

function codes(bar: HTMLElement): string[] {
  return Array.from(bar.querySelectorAll(".pv-lang-code"), (node) => node.textContent ?? "");
}

describe("preview language direction", () => {
  it("shows only language tags and an arrow while retaining accessible roles", () => {
    document.documentElement.lang = "zh-cn";
    const bar = renderWithLanguages("en", "zh-CN");
    expect(bar.getAttribute("role")).toBe("group");
    expect(codes(bar)).toEqual(["en", "zh-CN"]);
    expect(bar.textContent?.replace(/\s+/g, " ").trim()).toBe("en→zh-CN");
    expect(bar.querySelector(".pv-lang-name, .pv-lang-role")).toBeNull();
    expect(bar.getAttribute("aria-label")).toBe(
      `${harness.text.preview.panes.source} en → ${harness.text.preview.panes.target} zh-CN`,
    );
    expect(bar.title).toBe(bar.getAttribute("aria-label"));
  });

  it("keeps tag-only labels regardless of display language and keeps provider secondary", () => {
    document.documentElement.lang = "en";
    const bar = renderWithLanguages("en", "zh-CN");
    expect(codes(bar)).toEqual(["en", "zh-CN"]);
    expect(bar.querySelectorAll(".pv-lang-side")).toHaveLength(2);
    expect(bar.querySelector(".pv-lang-name, .pv-lang-role")).toBeNull();
    expect(screen.getByText("Mock Provider")).toBeTruthy();
    expect(document.querySelector(".pv-provider")?.closest(".pv-langbar")).toBeNull();
  });

  it("preserves full BCP-47 labels for other language pairs", () => {
    const bar = renderWithLanguages("ja-JP", "zh-Hans-CN");
    expect(codes(bar)).toEqual(["ja-JP", "zh-Hans-CN"]);
    expect(bar.querySelector(".pv-lang-name, .pv-lang-role")).toBeNull();
    expect(bar.querySelector(".pv-lang-arrow")?.textContent?.trim()).toBe("→");
  });

  it("retains compact tags and main translation actions in a narrow viewport", () => {
    const previousWidth = window.innerWidth;
    window.innerWidth = 480;
    try {
      const bar = renderWithLanguages("en", "zh-CN");
      const toolbar = document.querySelector(".pv-toolbar")!;
      expect(toolbar.contains(bar)).toBe(true);
      expect(toolbar.contains(screen.getByRole("button", {
        name: harness.text.preview.toolbar.sync,
      }))).toBe(true);
      expect(codes(bar)).toEqual(["en", "zh-CN"]);
      expect(bar.querySelector(".pv-lang-name, .pv-lang-role")).toBeNull();
    } finally { window.innerWidth = previousWidth; }
  });
});
