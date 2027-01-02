import { expect, test } from "@playwright/test";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchPyxis } from "./app-under-test";
import { fromChiediToExams } from "./doors";
import { removeTestFolder } from "./cleanup";
import { saveShot, SHOTS } from "./shots";

const SIZES = [
  { width: 960, height: 640 },
  { width: 1280, height: 720 },
  { width: 1440, height: 900 },
] as const;

// Functions whose axis labels are long and negative: the default curve (-0.337) and ones that need more characters.
const FUNCTIONS = ["sin(x)/x", "0.001234*sin(x)/x - 0.00456", "-12345.6*x^2"];

test("the y-axis labels of the graph start inside the plot's box and end before its axis, at every size and for long negative values", async () => {
  test.setTimeout(180000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-graph-axis-"));
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    for (const size of SIZES) {
      await page.setViewportSize(size);
      await page.evaluate(() => {
        location.hash = "/tools/graph";
      });
      await page.reload();
      await expect(page.locator(".px-graph")).toBeVisible();
      for (const [index, source] of FUNCTIONS.entries()) {
        await page.getByRole("textbox", { name: "Funzione f" }).fill(source);
        // Wait until the plot has drawn the curve.
        await expect(page.locator(".px-graph-panel svg[role=img] polyline").first()).toBeVisible({ timeout: 30000 });
        const report = await page.locator(".px-graph-panel svg[role=img]").first().evaluate((node) => {
          const svg = node as SVGSVGElement;
          const frame = svg.getBoundingClientRect();
          // The y axis is the left edge of the horizontal grid lines: where the plot begins.
          const plotLeft = Math.min(...[...svg.querySelectorAll("line.px-graph-grid")].map((line) => line.getBoundingClientRect().left));
          const labels = [...svg.querySelectorAll("text")]
            .filter((text) => text.getAttribute("text-anchor") === "end")
            .map((text) => ({ text: text.textContent ?? "", box: text.getBoundingClientRect() }));
          return {
            frameLeft: frame.left,
            plotLeft,
            labels: labels.map((label) => ({ text: label.text, left: label.box.left, right: label.box.right })),
          };
        });
        expect(report.labels.length, `${size.width}x${size.height}, ${source}`).toBeGreaterThan(0);
        for (const label of report.labels) {
          const where = `${size.width}x${size.height}, ${source}: "${label.text}"`;
          // The first character is drawn: the label starts inside the svg, so a minus sign is never cut off.
          expect(label.left, `${where} starts left of the plot's box`).toBeGreaterThanOrEqual(report.frameLeft);
          // And it ends before the plot's own left edge, so it does not run over the curve.
          expect(label.right, `${where} runs into the plot`).toBeLessThanOrEqual(report.plotLeft + 0.5);
        }
        await saveShot(page, `graph-axis-${size.width}x${size.height}-${index === 0 ? "default" : `f${index}`}.png`);
      }
    }
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("the picture saved from a graph has the grid, the axes and the numbers in the theme's colours", async () => {
  const userData = mkdtempSync(join(tmpdir(), "pyxis-graph-picture-"));
  const saved = join(userData, "grafico.png");
  const app = await launchPyxis({ userData, env: { PYXIS_E2E_SAVE: saved } });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    for (const theme of ["light", "dark"] as const) {
      await page.evaluate((value) => window.pyxis.setAppearance(value), theme);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await page.evaluate(() => {
        location.hash = "/tools/graph";
      });
      await expect(page.locator(".px-graph-panel svg[role=img] polyline").first()).toBeVisible({ timeout: 30000 });
      await page.getByRole("button", { name: /^Scarica/ }).click();
      await expect.poll(() => existsSync(saved)).toBe(true);
      await expect(page.getByRole("button", { name: /^Scarica/ })).toBeEnabled();
      const picture = readFileSync(saved).toString("base64");
      // How close the picture comes, at each part's place, to the colour the part has on the page (0 is the same).
      const off = await page.evaluate(async (base64) => {
        const image = new Image();
        image.src = `data:image/png;base64,${base64}`;
        await image.decode();
        const canvas = document.createElement("canvas");
        [canvas.width, canvas.height] = [image.width, image.height];
        const context = canvas.getContext("2d", { willReadFrequently: true })!;
        context.drawImage(image, 0, 0);
        const plots = document.querySelector(".px-graph-plots")!.getBoundingClientRect();
        const scale = image.width / plots.width;
        const nearest = (part: Element, colour: string) => {
          const wanted = colour.match(/[\d.]+/g)!.slice(0, 3).map(Number);
          const box = part.getBoundingClientRect();
          const [x, y] = [Math.floor((box.left - plots.left - 1) * scale), Math.floor((box.top - plots.top - 1) * scale)];
          const [width, height] = [Math.ceil((box.width + 2) * scale), Math.ceil((box.height + 2) * scale)];
          const { data } = context.getImageData(x, y, width, height);
          // A line is looked at in every pixel of its length, and the middle of those counts: where it crosses another
          // line, that one would answer for it.
          const along = part.tagName === "line" ? Math.max(width, height) : 1;
          const best = new Array<number>(along).fill(Infinity);
          for (let i = 0; i < data.length; i += 4) {
            const at = along === 1 ? 0 : along === width ? (i / 4) % width : Math.floor(i / 4 / width);
            best[at] = Math.min(best[at]!, Math.max(...wanted.map((value, channel) => Math.abs(value - data[i + channel]!))));
          }
          return best.sort((a, b) => a - b)[Math.floor(along / 2)]!;
        };
        const svg = document.querySelector(".px-graph-panel svg[role=img]")!;
        const worst = (selector: string, property: "stroke" | "fill") =>
          Math.max(...[...svg.querySelectorAll(selector)].map((part) => nearest(part, getComputedStyle(part)[property])));
        // The grid's lines at zero lie under the axes, which are checked on their own.
        const place = (line: Element) => ["x1", "y1", "x2", "y2"].map((name) => line.getAttribute(name)).join();
        const axes = new Set([...svg.querySelectorAll("line.px-graph-axis")].map(place));
        for (const line of svg.querySelectorAll("line.px-graph-grid")) line.toggleAttribute("data-covered", axes.has(place(line)));
        return {
          lines: svg.querySelectorAll("line.px-graph-grid:not([data-covered])").length,
          grid: worst("line.px-graph-grid:not([data-covered])", "stroke"),
          axis: worst("line.px-graph-axis", "stroke"),
          numbers: worst("text", "fill"),
          // Nothing of the picture's making stays on the page.
          left: svg.querySelectorAll("[style]").length,
        };
      }, picture);
      expect(off.lines, theme).toBeGreaterThan(2);
      expect(off.grid, `${theme}: grid`).toBeLessThan(12);
      expect(off.axis, `${theme}: axes`).toBeLessThan(12);
      expect(off.numbers, `${theme}: numbers`).toBeLessThan(40);
      expect(off.left, theme).toBe(0);
      if (SHOTS) copyFileSync(saved, join(SHOTS, `graph-picture-${theme}.png`));
      rmSync(saved);
    }
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("the picture saved from a graph draws the legend with the page's letters and spacing", async () => {
  const userData = mkdtempSync(join(tmpdir(), "pyxis-graph-legend-"));
  const saved = join(userData, "grafico.png");
  const app = await launchPyxis({ userData, env: { PYXIS_E2E_SAVE: saved } });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    for (const theme of ["light", "dark"] as const) {
      await page.evaluate((value) => window.pyxis.setAppearance(value), theme);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await page.evaluate(() => {
        location.hash = "/tools/graph";
      });
      // The second one has a superscript, which is set smaller, and more signs with room around them.
      for (const [index, source] of ["sin(x)/x", "sqrt(x^2+1)"].entries()) {
        await page.getByRole("textbox", { name: "Funzione f" }).fill(source);
        const legend = page.locator(".px-graph-panel header .katex-html").first();
        await expect(legend).toContainText(index ? "x2" : "sin");
        await page.evaluate(() => document.fonts.ready);
        await page.getByRole("button", { name: /^Scarica/ }).click();
        await expect.poll(() => existsSync(saved)).toBe(true);
        await expect(page.getByRole("button", { name: /^Scarica/ })).toBeEnabled();
        const picture = readFileSync(saved).toString("base64");
        const box = (await legend.boundingBox())!;
        const clip = { x: Math.floor(box.x) - 2, y: Math.floor(box.y) - 4, width: Math.ceil(box.width) + 5, height: Math.ceil(box.height) + 9 };
        const screen = (await page.screenshot({ clip })).toString("base64");
        // How wide the legend is drawn and its widest blank run, in the picture and on the page, in the page's pixels.
        const drawn = await page.evaluate(
          async ({ picture, screen, clip }) => {
            const measure = async (base64: string, crop: (image: HTMLImageElement) => [number, number, number]) => {
              const image = new Image();
              image.src = `data:image/png;base64,${base64}`;
              await image.decode();
              const [x, y, scale] = crop(image);
              const canvas = document.createElement("canvas");
              [canvas.width, canvas.height] = [clip.width, clip.height];
              const context = canvas.getContext("2d", { willReadFrequently: true })!;
              context.drawImage(image, x * scale, y * scale, clip.width * scale, clip.height * scale, 0, 0, clip.width, clip.height);
              const { data } = context.getImageData(0, 0, clip.width, clip.height);
              const inked = new Set<number>();
              for (let i = 0; i < data.length; i += 4)
                if (Math.max(...[0, 1, 2].map((c) => Math.abs(data[i + c]! - data[c]!))) > 64) inked.add((i / 4) % clip.width);
              const columns = [...inked].sort((a, b) => a - b);
              return {
                width: columns.at(-1)! - columns[0]! + 1,
                gap: Math.max(...columns.slice(1).map((column, n) => column - columns[n]! - 1)),
              };
            };
            const plots = document.querySelector(".px-graph-plots")!.getBoundingClientRect();
            return {
              picture: await measure(picture, (image) => [clip.x - plots.left, clip.y - plots.top, image.width / plots.width]),
              page: await measure(screen, (image) => [0, 0, image.width / clip.width]),
            };
          },
          { picture, screen, clip },
        );
        if (SHOTS) copyFileSync(saved, join(SHOTS, `graph-legend-${theme}-${index}.png`));
        rmSync(saved);
        const where = `${theme}: ${source}, ${JSON.stringify(drawn)}`;
        // html-to-image writes every font size a little under a whole pixel, so the picture's letters are a hair smaller
        // in boxes as wide as the page's. With the fonts missing the widest gap was about 10 px off.
        expect(Math.abs(drawn.picture.width - drawn.page.width), where).toBeLessThanOrEqual(drawn.page.width * 0.05);
        expect(Math.abs(drawn.picture.gap - drawn.page.gap), where).toBeLessThanOrEqual(3);
      }
    }
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});
