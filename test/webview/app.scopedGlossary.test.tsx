// @vitest-environment jsdom
/**
 * 测试：摘要面板中的「全局/工作区术语」只读区。
 *
 * 覆盖：只读（无编辑控件）、位于文档术语表之前、无简报/无缓存也显示、
 * 可隐藏且状态经宿主持久化、隐藏后可从工具栏菜单恢复、空数据不渲染。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/preact";
import {
  actions,
  loadHarness,
  resetHarness,
  type WebviewHarness,
} from "./harness";
import { makeBoot, makeModel } from "./fixtures";
import type { PreviewScopedGlossaryView } from "../../src/preview/scopedGlossary";

let harness: WebviewHarness;

beforeAll(async () => {
  harness = await loadHarness();
});

beforeEach(() => {
  resetHarness();
});

afterEach(() => {
  cleanup();
});

const SCOPED: PreviewScopedGlossaryView = {
  global: [{ source: "API", target: "接口" }],
  workspace: [{ source: "Repo", target: "仓库" }],
  warnings: [],
};

function renderPreview(
  model = makeModel({ assist: { scopedGlossary: SCOPED } }),
  bootOverrides: Parameters<typeof makeBoot>[1] = {},
) {
  const result = render(
    <harness.App boot={makeBoot(model, bootOverrides)} text={harness.text} />,
  );
  fireEvent.click(result.container.querySelector(".pv-summary-toggle") as HTMLElement);
  return result;
}

describe("scoped glossary read-only panel", () => {
  it("shows both scopes before the document glossary and offers no editing controls", () => {
    const { container } = renderPreview();
    const text = harness.text.preview;
    const section = container.querySelector(
      "[data-scoped-glossary]",
    ) as HTMLElement;

    expect(section).toBeTruthy();
    expect(
      section.querySelector('[data-scope="global"]')?.textContent,
    ).toContain("API");
    expect(
      section.querySelector('[data-scope="workspace"]')?.textContent,
    ).toContain("仓库");
    const tables = section.querySelectorAll("[data-scoped-glossary-table]");
    expect(tables).toHaveLength(2);

    // 只读：除隐藏按钮外没有任何输入或保存控件。
    expect(section.querySelectorAll("input, textarea, select")).toHaveLength(0);
    expect(section.querySelectorAll("button")).toHaveLength(1);
    expect(
      section.querySelector('button[data-action="toggleScopedGlossary"]'),
    ).toBeTruthy();

    const documentGlossary = container.querySelector(".pv-glossary-section");
    expect(documentGlossary).toBeTruthy();
    expect(
      section.compareDocumentPosition(documentGlossary as Node) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(screen.getByText(text.summary.scopedGlossaryTitle)).toBeTruthy();
  });

  it("stays visible without a document brief or cache", () => {
    const { container } = renderPreview(
      makeModel({
        cacheExists: false,
        summary: { text: "", canGenerate: false },
        assist: { scopedGlossary: SCOPED },
      }),
    );

    expect(container.querySelector("[data-scoped-glossary]")).toBeTruthy();
    expect(screen.getByText("API")).toBeTruthy();
  });

  it("hides itself and asks the host to persist the choice", () => {
    const { container } = renderPreview();

    fireEvent.click(
      container.querySelector(
        'button[data-action="toggleScopedGlossary"]',
      ) as HTMLElement,
    );

    expect(container.querySelector("[data-scoped-glossary]")).toBeNull();
    expect(actions(harness)).toContainEqual({
      type: "setScopedGlossaryVisible",
      visible: false,
    });
  });

  it("starts hidden from persisted state and can be restored from the toolbar menu", () => {
    const { container } = renderPreview(
      makeModel({ assist: { scopedGlossary: SCOPED } }),
      { scopedGlossaryVisible: false },
    );
    const text = harness.text.preview;

    expect(container.querySelector("[data-scoped-glossary]")).toBeNull();
    fireEvent.click(
      container.querySelector(".pv-menu-trigger") as HTMLElement,
    );
    fireEvent.click(screen.getByText(text.summary.scopedGlossaryShow));

    expect(actions(harness)).toContainEqual({
      type: "setScopedGlossaryVisible",
      visible: true,
    });
    expect(container.querySelector("[data-scoped-glossary]")).toBeTruthy();
  });

  it("restores the hidden panel through More → Show in the same session", () => {
    const { container } = renderPreview();
    const text = harness.text.preview;

    fireEvent.click(
      container.querySelector(
        'button[data-action="toggleScopedGlossary"]',
      ) as HTMLElement,
    );
    expect(container.querySelector("[data-scoped-glossary]")).toBeNull();

    fireEvent.click(
      container.querySelector(".pv-menu-trigger") as HTMLElement,
    );
    fireEvent.click(screen.getByText(text.summary.scopedGlossaryShow));

    expect(container.querySelector("[data-scoped-glossary]")).toBeTruthy();
  });

  it("renders nothing when no terms exist", () => {
    const { container } = renderPreview(
      makeModel({
        assist: {
          scopedGlossary: { global: [], workspace: [], warnings: [] },
        },
      }),
    );

    expect(container.querySelector("[data-scoped-glossary]")).toBeNull();
  });
});
