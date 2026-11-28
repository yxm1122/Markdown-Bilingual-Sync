/** 测试：真实 media/preview-native.css 在 480/760/900/1100 宽度下导出按钮可见可点击。 */
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";

interface Declaration {
  prop: string;
  value: string;
}

interface CssRule {
  selectors: string[];
  declarations: Declaration[];
  media: string[];
  order: number;
}

interface Specificity {
  id: number;
  classes: number;
  tags: number;
}

interface ElementSpec {
  tag: string;
  classes: string[];
  ancestors: Array<{ tag: string; classes: string[] }>;
}

interface Compound {
  tag?: string;
  classes: string[];
  notClasses: string[];
}

const css = readFileSync(
  path.join(process.cwd(), "media/preview-native.css"),
  "utf8",
).replace(/\/\*[\s\S]*?\*\//g, "");

function matchingBrace(open: number): number {
  let depth = 0;
  for (let index = open; index < css.length; index += 1) {
    if (css[index] === "{") {
      depth += 1;
    } else if (css[index] === "}") {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return css.length - 1;
}

function parseRules(): CssRule[] {
  const rules: CssRule[] = [];
  let order = 0;
  const walk = (start: number, media: string[], endAt: number): void => {
    let index = start;
    while (index < endAt) {
      const open = css.indexOf("{", index);
      if (open < 0 || open >= endAt) {
        return;
      }
      const prelude = css.slice(index, open).trim();
      const close = matchingBrace(open);
      if (prelude.startsWith("@media")) {
        walk(open + 1, [...media, prelude], close);
      } else if (!prelude.startsWith("@")) {
        const declarations: Declaration[] = [];
        for (const chunk of css.slice(open + 1, close).split(";")) {
          const body = chunk.trim();
          const colon = body.indexOf(":");
          if (colon <= 0) {
            continue;
          }
          declarations.push({
            prop: body.slice(0, colon).trim().toLowerCase(),
            value: body.slice(colon + 1).trim(),
          });
        }
        const selectors = prelude
          .split(",")
          .map((selector) => selector.trim())
          .filter(Boolean);
        rules.push({ selectors, declarations, media, order: order++ });
      }
      index = close + 1;
    }
  };
  walk(0, [], css.length);
  return rules;
}

const RULES = parseRules();

function px(value: string): number {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

function mediaMatches(media: string[], width: number): boolean {
  for (const query of media) {
    for (const match of query.matchAll(/\(([^)]*)\)/g)) {
      const condition = match[1].trim();
      const colon = condition.indexOf(":");
      if (colon <= 0) {
        return false;
      }
      const feature = condition.slice(0, colon).trim().toLowerCase();
      const value = condition.slice(colon + 1).trim();
      if (feature === "max-width") {
        if (!(width <= px(value))) {
          return false;
        }
      } else if (feature === "min-width") {
        if (!(width >= px(value))) {
          return false;
        }
      } else {
        // prefers-reduced-motion / hover 等与视口宽度无关，默认不命中。
        return false;
      }
    }
  }
  return true;
}

function parseCompound(part: string): Compound | null {
  if (!part) {
    return null;
  }
  let index = 0;
  let tag: string | undefined;
  const classes: string[] = [];
  const notClasses: string[] = [];
  while (index < part.length) {
    if (part.startsWith(":not(", index)) {
      const end = part.indexOf(")", index);
      if (end < 0) {
        return null;
      }
      const inner = part.slice(index + 5, end).trim();
      const innerCompound = parseCompound(inner);
      if (!innerCompound || innerCompound.tag) {
        return null;
      }
      notClasses.push(...innerCompound.classes, ...innerCompound.notClasses);
      index = end + 1;
      continue;
    }
    if (part[index] === ".") {
      const match = /^\.([A-Za-z0-9_-]+)/.exec(part.slice(index));
      if (!match) {
        return null;
      }
      classes.push(match[1]);
      index += match[0].length;
      continue;
    }
    const tagMatch = /^([A-Za-z][A-Za-z0-9-]*)/.exec(part.slice(index));
    if (tagMatch) {
      tag = tagMatch[1].toLowerCase();
      index += tagMatch[0].length;
      continue;
    }
    return null;
  }
  return { tag, classes, notClasses };
}

function matchesCompound(
  element: { tag: string; classes: string[] },
  compound: Compound,
): boolean {
  if (compound.tag && compound.tag !== element.tag) {
    return false;
  }
  return (
    compound.classes.every((name) => element.classes.includes(name)) &&
    compound.notClasses.every((name) => !element.classes.includes(name))
  );
}

function addSpecificity(base: Specificity, compound: Compound): void {
  base.classes += compound.classes.length + compound.notClasses.length;
  if (compound.tag) {
    base.tags += 1;
  }
}

function selectorSpecificity(
  selector: string,
  element: ElementSpec,
): Specificity | null {
  if (/[>+~]/.test(selector)) {
    return null;
  }
  const parts = selector.trim().split(/\s+/);
  const compounds = parts.map(parseCompound);
  if (compounds.some((compound) => !compound)) {
    return null;
  }
  const lastIndex = compounds.length - 1;
  if (!matchesCompound(element, compounds[lastIndex]!)) {
    return null;
  }
  let depth = 0;
  for (let index = lastIndex - 1; index >= 0; index -= 1) {
    let matched = false;
    while (depth < element.ancestors.length) {
      const ancestor = element.ancestors[depth];
      depth += 1;
      if (matchesCompound(ancestor, compounds[index]!)) {
        matched = true;
        break;
      }
    }
    if (!matched) {
      return null;
    }
  }
  const specificity: Specificity = { id: 0, classes: 0, tags: 0 };
  for (const compound of compounds) {
    addSpecificity(specificity, compound!);
  }
  return specificity;
}

function compareSpecificity(left: Specificity, right: Specificity): number {
  return (
    left.id - right.id ||
    left.classes - right.classes ||
    left.tags - right.tags
  );
}

function computed(
  property: string,
  element: ElementSpec,
  width: number,
): string | undefined {
  let winner:
    | { value: string; specificity: Specificity; order: number }
    | undefined;
  for (const rule of RULES) {
    if (!mediaMatches(rule.media, width)) {
      continue;
    }
    let ruleSpecificity: Specificity | null = null;
    for (const selector of rule.selectors) {
      const specificity = selectorSpecificity(selector, element);
      if (
        specificity &&
        (!ruleSpecificity ||
          compareSpecificity(specificity, ruleSpecificity) > 0)
      ) {
        ruleSpecificity = specificity;
      }
    }
    if (!ruleSpecificity) {
      continue;
    }
    for (const declaration of rule.declarations) {
      if (declaration.prop !== property.toLowerCase()) {
        continue;
      }
      if (
        !winner ||
        compareSpecificity(ruleSpecificity, winner.specificity) > 0 ||
        (compareSpecificity(ruleSpecificity, winner.specificity) === 0 &&
          rule.order >= winner.order)
      ) {
        winner = {
          value: declaration.value,
          specificity: ruleSpecificity,
          order: rule.order,
        };
      }
    }
  }
  return winner?.value;
}

const EXPORT: ElementSpec = {
  tag: "button",
  classes: ["pv-button", "pv-export-action"],
  ancestors: [
    { tag: "div", classes: ["pv-toolbar-actions"] },
    { tag: "header", classes: ["pv-toolbar"] },
    { tag: "div", classes: ["pv-app"] },
  ],
};

const REVIEW: ElementSpec = {
  tag: "button",
  classes: ["pv-button", "pv-review-action"],
  ancestors: EXPORT.ancestors,
};

const MENU_TRIGGER: ElementSpec = {
  tag: "button",
  classes: ["pv-icon-button", "pv-menu-trigger"],
  ancestors: EXPORT.ancestors,
};

const ACTIONS: ElementSpec = {
  tag: "div",
  classes: ["pv-toolbar-actions"],
  ancestors: [
    { tag: "header", classes: ["pv-toolbar"] },
    { tag: "div", classes: ["pv-app"] },
  ],
};

const WIDTHS = [480, 760, 900, 1100];

describe("preview toolbar export reachability under real CSS", () => {
  it.each(WIDTHS)("keeps the export button visible and clickable at %ipx", (width) => {
    const display = computed("display", EXPORT, width) ?? "inline-flex";
    expect(display, `display @ ${width}px`).not.toBe("none");
    expect(
      ["inline-flex", "flex", "inline-block", "block"].includes(display),
      `display @ ${width}px = ${display}`,
    ).toBe(true);
    expect(computed("visibility", EXPORT, width) ?? "visible").not.toBe(
      "hidden",
    );
    expect(computed("pointer-events", EXPORT, width) ?? "auto").not.toBe("none");
    expect(Number(computed("opacity", EXPORT, width) ?? "1")).toBeGreaterThan(0);
    expect(computed("flex-wrap", ACTIONS, width) ?? "nowrap").toBe("wrap");
    expect(computed("display", MENU_TRIGGER, width) ?? "grid").not.toBe("none");
  });

  it("only collapses non-core secondary buttons below 980px", () => {
    expect(computed("display", EXPORT, 900) ?? "inline-flex").not.toBe("none");
    expect(computed("display", REVIEW, 900) ?? "inline-flex").not.toBe("none");
    const hideRule = RULES.find((rule) =>
      rule.selectors.some(
        (selector) =>
          rule.declarations.some(
            (declaration) =>
              declaration.prop === "display" && declaration.value === "none",
          ) && selector.includes(":not("),
      ),
    );
    expect(hideRule).toBeTruthy();
    for (const selector of hideRule!.selectors) {
      if (selector.includes(":not(")) {
        // 导出按钮必须显式排除在“次要按钮收起”规则之外。
        expect(selector).toContain(":not(.pv-export-action)");
      }
    }
  });

  it("keeps the compact toolbar in its original single-row layout", () => {
    // 820/640 的 sameRow 约束依赖操作区仍按内容收缩，而不是强制独占一行。
    for (const width of [820, 640, 900, 1100]) {
      expect(computed("flex", ACTIONS, width), `actions flex @ ${width}px`).toBe(
        "0 1 auto",
      );
    }
    expect(computed("flex-wrap", ACTIONS, 920) ?? "nowrap").toBe("wrap");
  });
});
