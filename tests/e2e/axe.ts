import AxeBuilder from "@axe-core/playwright";
import { expect, type Page } from "@playwright/test";
import type { Result } from "axe-core";
import { animationsSettled } from "./settled";

/**
 * Runs axe in this page (legacy mode: the default opens a second page to collect results, which an Electron app
 * can't) and returns its violations, or only those inside the `include` selectors and tags.
 *
 * The formula keyboard's keys are skipped by `label-content-name-mismatch` only. A key draws its symbol with KaTeX,
 * whose text nodes sit side by side with nothing between them (the `y` and `x` of a fraction read as "yx"), so no
 * name a person would say or hear can contain that text. Every key keeps its spoken name.
 *
 * The check waits until no finite animation or transition is running. Axe blends a text's colour with its opacity and
 * background as they are at that moment, so a button whose colours are half way through a 150 ms transition (just
 * enabled, just hovered, in a dialog that is still zooming in) fails `color-contrast` on a slow runner, although it
 * passes once it is at rest. Looping animations are not waited for.
 */
export async function axeViolations(
  page: Page,
  options: { include?: string[]; tags?: string[] } = {},
): Promise<Result[]> {
  await animationsSettled(page);
  let builder = new AxeBuilder({ page }).setLegacyMode(true);
  for (const selector of options.include ?? []) builder = builder.include(selector);
  if (options.tags) builder = builder.withTags(options.tags);
  const { violations } = await builder.analyze();
  return violations
    .map((violation) =>
      violation.id === "label-content-name-mismatch"
        ? { ...violation, nodes: violation.nodes.filter((node) => !/class="[^"]*\bpx-formula-key\b/.test(node.html)) }
        : violation,
    )
    .filter((violation) => violation.nodes.length > 0);
}

/** Runs axe on the page, or only inside the `include` selectors, and fails naming each rule and the elements it flagged. */
export async function expectNoAxeViolations(
  page: Page,
  options: { include?: string[]; tags?: string[] } = {},
) {
  const violations = await axeViolations(page, options);
  expect(
    violations.map(
      (v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(" | ")}`,
    ),
  ).toEqual([]);
}

/**
 * The buttons on screen that cannot be used and whose label is under 4.5:1. Axe leaves disabled controls out of
 * `color-contrast`, as WCAG does, while the app keeps them readable (docs/design-system/controls.md, "States"). Icon
 * buttons have no label to read.
 */
export async function faintDisabledButtons(page: Page): Promise<string[]> {
  await animationsSettled(page);
  return page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d", { willReadFrequently: true })!;
    // Colours are laid over each other as the page does, so a mix or a see-through fill is measured as it is seen.
    const luminance = (layers: string[]) => {
      context.clearRect(0, 0, 1, 1);
      for (const layer of layers) {
        context.fillStyle = layer;
        context.fillRect(0, 0, 1, 1);
      }
      const [r, g, b] = [...context.getImageData(0, 0, 1, 1).data].map((channel) => {
        const value = channel / 255;
        return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    return [...document.querySelectorAll<HTMLButtonElement>("button.ant-btn:disabled")]
      .filter((button) => button.innerText.trim() && button.checkVisibility() && button.getClientRects().length)
      .flatMap((button) => {
        const grounds: string[] = [];
        for (let node: Element | null = button; node; node = node.parentElement)
          grounds.unshift(getComputedStyle(node).backgroundColor);
        const style = getComputedStyle(button);
        const [light, dark] = [luminance([...grounds, style.color]), luminance(grounds)].sort((a, b) => b - a);
        const ratio = (light! + 0.05) / (dark! + 0.05);
        const name = button.innerText.trim().slice(0, 40);
        return Number(style.opacity) < 1
          ? [`"${name}" is faded to ${style.opacity}`]
          : ratio < 4.5
            ? [`"${name}" is ${ratio.toFixed(2)}:1`]
            : [];
      });
  });
}
