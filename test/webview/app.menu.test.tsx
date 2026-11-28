// @vitest-environment jsdom
/**
 * 预览三点菜单：同触发器再次点击关闭、不同触发器切换、外部/Esc 关闭与焦点回退。
 *
 * 真实浏览器里一次点击会产生 mousedown → mouseup → click；这里显式按该顺序触发，
 * 才能覆盖“mousedown 先关、click 又开”的回归。
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/preact";
import { actions, loadHarness, resetHarness, type WebviewHarness } from "./harness";
import { makeBoot, makeModel } from "./fixtures";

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

/** 工具栏“更多操作”按钮。 */
function toolbarTrigger(): HTMLElement {
  return screen.getByTitle(harness.text.preview.toolbar.moreActions) as HTMLElement;
}

/** 每个块头部的三点按钮（与工具栏触发器同为 .pv-menu-trigger）。 */
function blockTriggers(container: HTMLElement): HTMLElement[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>(".pv-block-head .pv-menu-trigger"),
  );
}

/** 模拟真实浏览器的一次按下：mousedown 后紧跟 click。 */
function pressTrigger(element: HTMLElement): void {
  fireEvent.mouseDown(element);
  fireEvent.click(element);
}

function renderApp(): HTMLElement {
  const { container } = render(<harness.App boot={makeBoot(makeModel())} text={harness.text} />);
  return container as HTMLElement;
}

describe("preview context menu", () => {
  it("closes when the same toolbar trigger is pressed again", () => {
    renderApp();
    const trigger = toolbarTrigger();

    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    pressTrigger(trigger);
    expect(screen.queryByRole("menu")).toBeTruthy();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    pressTrigger(trigger);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
  });

  it("switches between block triggers without reopening from scratch", () => {
    const container = renderApp();
    const triggers = blockTriggers(container);
    expect(triggers).toHaveLength(2);

    pressTrigger(triggers[0]!);
    expect(screen.getAllByRole("menu")).toHaveLength(1);
    expect(triggers[0]!.getAttribute("aria-expanded")).toBe("true");

    pressTrigger(triggers[1]!);
    expect(screen.getAllByRole("menu")).toHaveLength(1);
    expect(triggers[0]!.getAttribute("aria-expanded")).toBe("false");
    expect(triggers[1]!.getAttribute("aria-expanded")).toBe("true");
  });

  it("switches from the toolbar trigger to a block trigger", () => {
    const container = renderApp();
    const toolbar = toolbarTrigger();
    const block = blockTriggers(container)[0]!;

    pressTrigger(toolbar);
    expect(toolbar.getAttribute("aria-expanded")).toBe("true");

    pressTrigger(block);
    expect(screen.getAllByRole("menu")).toHaveLength(1);
    expect(toolbar.getAttribute("aria-expanded")).toBe("false");
    expect(block.getAttribute("aria-expanded")).toBe("true");
  });

  it("closes on an outside mousedown and stays closed", () => {
    renderApp();
    pressTrigger(toolbarTrigger());
    expect(screen.getByRole("menu")).toBeTruthy();

    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(toolbarTrigger().getAttribute("aria-expanded")).toBe("false");
  });

  it("keeps the menu open for a mousedown inside it and runs the item", () => {
    renderApp();
    pressTrigger(toolbarTrigger());
    const item = screen.getByRole("menuitem", {
      name: harness.text.preview.toolbar.refresh,
    });

    fireEvent.mouseDown(item);
    expect(screen.getByRole("menu")).toBeTruthy();

    fireEvent.click(item);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(actions(harness)).toContainEqual({ type: "refresh" });
  });

  it("returns focus to the trigger after Escape", () => {
    renderApp();
    const trigger = toolbarTrigger();
    pressTrigger(trigger);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});
