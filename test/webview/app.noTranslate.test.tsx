// @vitest-environment jsdom
/**
 * 预览「不翻译」开关：三点菜单动态标签、上行消息、禁用态、覆盖性入口守卫与批量跳过。
 *
 * 菜单交互按真实浏览器顺序（mousedown → click）触发，键盘/关闭行为与既有菜单测试一致。
 * 宿主模型字段 noTranslate / canToggleNoTranslate 缺失的旧夹具视为不可切换。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/preact";
import {
  actions,
  loadHarness,
  postHostMessage,
  resetHarness,
  type WebviewHarness,
} from "./harness";
import { makeBlock, makeBoot, makeModel } from "./fixtures";
import type { PreviewBlockView } from "../../src/preview/previewModel";
import type { BootData } from "../../src/webview/preview/types";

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

function text() {
  return harness.text.preview;
}

/** 普通持久化原文块：允许切换「不翻译」，并带完整缓存定位信息。 */
function toggleableBlock(
  overrides: Partial<PreviewBlockView> = {},
): PreviewBlockView {
  return makeBlock({
    canToggleNoTranslate: true,
    cacheDst: "dst-0",
    ...overrides,
  });
}

/** 已标记为「不翻译」的块：状态与能力字段由宿主模型给出。 */
function markedBlock(
  overrides: Partial<PreviewBlockView> = {},
): PreviewBlockView {
  return makeBlock({
    canToggleNoTranslate: true,
    noTranslate: true,
    status: "skipped",
    cacheDst: "dst-0",
    canRetranslate: false,
    canMarkSynced: false,
    canEditTarget: false,
    canBackTranslate: false,
    // 宿主把译文栏投影为当前原文；旧译文仍留在缓存里作为恢复备份。
    targetHtml: "<p>Hello world.</p>",
    targetRaw: "Hello world.",
    ...overrides,
  });
}

function renderBoot(boot: BootData): HTMLElement {
  const { container } = render(<harness.App boot={boot} text={harness.text} />);
  return container as HTMLElement;
}

function renderBlocks(
  blocks: PreviewBlockView[],
  layout?: BootData["state"]["layout"],
): HTMLElement {
  return renderBoot(makeBoot(makeModel({ blocks }), { layout }));
}

/** 模拟真实浏览器的一次按下：mousedown 后紧跟 click。 */
function pressTrigger(element: HTMLElement): void {
  fireEvent.mouseDown(element);
  fireEvent.click(element);
}

function blockTriggers(container: HTMLElement): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(".pv-block-head .pv-menu-trigger"),
  );
}

function openBlockMenu(container: HTMLElement, index = 0): void {
  pressTrigger(blockTriggers(container)[index]!);
  expect(screen.getByRole("menu")).toBeTruthy();
}

function menuItem(name: string): HTMLButtonElement {
  return screen.getByRole("menuitem", { name }) as HTMLButtonElement;
}

function queryMenuItem(name: string): HTMLButtonElement | null {
  return screen.queryByRole("menuitem", { name }) as HTMLButtonElement | null;
}

function expectNoToggleEntries(container: HTMLElement, index = 0): void {
  openBlockMenu(container, index);
  expect(queryMenuItem(text().actions.markNoTranslate)).toBeNull();
  expect(queryMenuItem(text().actions.cancelNoTranslate)).toBeNull();
}

function setNoTranslateMessages() {
  return actions(harness).filter(
    (message) => message.type === "setNoTranslate",
  );
}

describe("block no-translate menu", () => {
  it("marks a source block and sends the full cache context", () => {
    const container = renderBlocks([toggleableBlock()]);
    openBlockMenu(container);

    const item = menuItem(text().actions.markNoTranslate);
    expect(item.disabled).toBe(false);
    fireEvent.click(item);

    expect(screen.queryByRole("menu")).toBeNull();
    // 只发宿主 mutation，不触发翻译/重译请求。
    expect(actions(harness).map((message) => message.type)).toEqual([
      "setNoTranslate",
    ]);
    expect(setNoTranslateMessages()).toEqual([
      {
        type: "setNoTranslate",
        blockIndex: 0,
        noTranslate: true,
        sourceHash: "source-hash-0",
        cacheId: "cache-0",
        cacheDst: "dst-0",
      },
    ]);
  });

  it("shows the cancel label for a marked block and sends noTranslate false", () => {
    const container = renderBlocks([markedBlock()]);
    openBlockMenu(container);

    const item = menuItem(text().actions.cancelNoTranslate);
    expect(item.disabled).toBe(false);
    fireEvent.click(item);

    expect(setNoTranslateMessages()).toEqual([
      {
        type: "setNoTranslate",
        blockIndex: 0,
        noTranslate: false,
        sourceHash: "source-hash-0",
        cacheId: "cache-0",
        cacheDst: "dst-0",
      },
    ]);
  });

  it("offers the toggle in both split-pane cell menus", () => {
    const container = renderBlocks([toggleableBlock()], "split");
    const sourceTrigger = container.querySelector(
      '.pv-split-pane[data-pane="source"] .pv-cell[data-key="0"] .pv-menu-trigger',
    ) as HTMLElement;
    const targetTrigger = container.querySelector(
      '.pv-split-pane[data-pane="target"] .pv-cell[data-key="0"] .pv-menu-trigger',
    ) as HTMLElement;

    pressTrigger(sourceTrigger);
    expect(menuItem(text().actions.markNoTranslate)).toBeTruthy();

    pressTrigger(targetTrigger);
    expect(screen.getAllByRole("menu")).toHaveLength(1);
    fireEvent.click(menuItem(text().actions.markNoTranslate));
    expect(setNoTranslateMessages()).toHaveLength(1);
  });

  it("hides the toggle for virtual and deleted blocks", () => {
    const pending = makeBlock({
      key: "pending:1",
      blockIndex: -1000,
      status: "untranslated",
      sourceHash: "",
      cacheId: undefined,
      cacheDst: undefined,
      pendingInsertId: "pending:1",
      hasCache: false,
      canRetranslate: false,
      canEditTarget: false,
      canBackTranslate: false,
    });
    const pendingContainer = renderBlocks([pending]);
    expectNoToggleEntries(pendingContainer);
    cleanup();

    const standalone = makeBlock({
      key: "standalone:1",
      blockIndex: -3000,
      standaloneTargetId: "standalone:1",
      human: true,
      status: "human",
      sourceHash: "",
      canToggleNoTranslate: false,
    });
    const standaloneContainer = renderBlocks([standalone]);
    expectNoToggleEntries(standaloneContainer);
    cleanup();

    const deleted = makeBlock({
      sourceDeleted: true,
      canToggleNoTranslate: false,
    });
    const deletedContainer = renderBlocks([deleted]);
    expectNoToggleEntries(deletedContainer);
  });

  it("disables the toggle while tasks are running", () => {
    const container = renderBlocks([toggleableBlock()]);
    postHostMessage({ type: "taskActivity", running: 1, queued: 0 });

    openBlockMenu(container);
    const item = menuItem(text().actions.markNoTranslate);
    expect(item.disabled).toBe(true);
    fireEvent.click(item);
    expect(setNoTranslateMessages()).toHaveLength(0);
  });

  it("disables the toggle for a block with pending source edits", () => {
    const container = renderBlocks([
      toggleableBlock({ sourcePending: true }),
    ]);
    openBlockMenu(container);

    const item = menuItem(text().actions.markNoTranslate);
    expect(item.disabled).toBe(true);
    fireEvent.click(item);
    expect(setNoTranslateMessages()).toHaveLength(0);
  });

  it("hides overwrite entries but keeps source editing and block deletion", () => {
    const container = renderBlocks([
      markedBlock({
        canRetranslate: true,
        canMarkSynced: true,
        canEditTarget: true,
        canBackTranslate: true,
      }),
    ]);
    openBlockMenu(container);

    expect(queryMenuItem(text().actions.retranslate)).toBeNull();
    expect(queryMenuItem(text().actions.editTarget)).toBeNull();
    expect(queryMenuItem(text().actions.backTranslate)).toBeNull();
    expect(queryMenuItem(text().actions.markSynced)).toBeNull();
    expect(queryMenuItem(text().actions.deleteTranslation)).toBeNull();
    expect(menuItem(text().actions.cancelNoTranslate)).toBeTruthy();

    fireEvent.click(menuItem(text().actions.editSource));
    const block = container.querySelector(".pv-block") as HTMLElement;
    const textarea = within(block).getByRole("textbox");
    fireEvent.keyDown(textarea, { key: "Escape" });

    openBlockMenu(container);
    fireEvent.click(menuItem(text().actions.deleteBlock));
    expect(actions(harness)).toContainEqual({
      type: "deleteSourceBlock",
      blockIndex: 0,
    });
  });

  it("keeps keyboard focus movement and Escape focus return", () => {
    const container = renderBlocks([toggleableBlock()]);
    const trigger = blockTriggers(container)[0]!;

    pressTrigger(trigger);
    const firstItem = document.activeElement as HTMLButtonElement;
    expect(firstItem.getAttribute("role")).toBe("menuitem");

    fireEvent.keyDown(document, { key: "ArrowDown" });
    const secondItem = document.activeElement as HTMLButtonElement;
    expect(secondItem.getAttribute("role")).toBe("menuitem");
    expect(secondItem).not.toBe(firstItem);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});

describe("no-translate block rendering", () => {
  it("shows the skipped status label and the current source in the target pane", () => {
    const container = renderBlocks([markedBlock()]);
    const block = container.querySelector(".pv-block") as HTMLElement;

    expect(
      block.querySelector(".pv-block-head .pv-status strong")?.textContent,
    ).toBe(text().statusLabels.skipped);
    expect(block.querySelector(".pv-pane-target")?.textContent).toContain(
      "Hello world.",
    );

    fireEvent.click(
      block.querySelector(".pv-pane-target .pv-md") as HTMLElement,
    );
    expect(within(block).queryByRole("textbox")).toBeNull();
  });
});

describe("no-translate bulk filtering", () => {
  function enterSelection(container: HTMLElement): void {
    fireEvent.click(
      screen.getByTitle(harness.text.preview.toolbar.selectBlocksTitle),
    );
    expect(container.querySelector(".pv-selection-bar")).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", {
        name: harness.text.preview.selection.selectAll,
      }),
    );
  }

  function bulkButton(label: string): HTMLButtonElement {
    return screen.getByTitle(label) as HTMLButtonElement;
  }

  function bulkCount(label: string): string | null {
    return bulkButton(label).querySelector(".pv-bulk-count")?.textContent ?? null;
  }

  it("excludes marked blocks from batch counts and payloads", () => {
    const container = renderBlocks([
      toggleableBlock({
        key: "0",
        blockIndex: 0,
        sourceHash: "source-hash-0",
        cacheId: "cache-0",
      }),
      markedBlock({ key: "1", blockIndex: 1, sourceHash: "source-hash-1", cacheId: "cache-1" }),
    ]);
    enterSelection(container);

    expect(screen.getByText("已选 2 块")).toBeTruthy();
    expect(bulkCount(text().selection.retranslate)).toBe("1");
    expect(bulkCount(text().selection.review)).toBe("1");
    expect(bulkCount(text().selection.backTranslate)).toBe("1");
    expect(bulkCount(text().selection.deleteTranslation)).toBe("1");

    fireEvent.click(bulkButton(text().selection.retranslate));
    expect(actions(harness)).toContainEqual({
      type: "retranslateBlocks",
      blocks: [
        {
          blockIndex: 0,
          sourceHash: "source-hash-0",
          cacheId: "cache-0",
          cacheDst: "dst-0",
          human: false,
        },
      ],
    });
  });

  it("disables overwrite batch actions when only marked blocks are selected", () => {
    const container = renderBlocks([
      markedBlock({
        canRetranslate: true,
        canMarkSynced: true,
        canEditTarget: true,
        canBackTranslate: true,
      }),
    ]);
    enterSelection(container);
    expect(screen.getByText("已选 1 块")).toBeTruthy();

    for (const label of [
      text().selection.retranslate,
      text().selection.review,
      text().selection.backTranslate,
      text().selection.markSynced,
      text().selection.deleteTranslation,
    ]) {
      expect(bulkButton(label).disabled).toBe(true);
    }

    fireEvent.click(bulkButton(text().selection.retranslate));
    fireEvent.click(bulkButton(text().selection.deleteTranslation));
    expect(
      actions(harness).some(
        (message) =>
          message.type === "retranslateBlocks" ||
          message.type === "deleteTargetBlocks",
      ),
    ).toBe(false);
  });
});
