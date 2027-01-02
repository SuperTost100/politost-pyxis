import { expect, test } from "@playwright/test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { importPickedSource } from "./picked-source";
import { launchPyxis } from "./app-under-test";
import { makeBook } from "./book";
import { expectNoAxeViolations } from "./axe";
import { saveShot } from "./shots";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams } from "./doors";

test("selected source text opens a scoped tutor context and Escape dismisses its actions", async () => {
  const userData = mkdtempSync(join(tmpdir(), "pyxis-selection-"));
  const file = join(userData, "notes.ptsb");
  const excerpt = "La forza è il prodotto di massa e accelerazione.";
  writeFileSync(file, makeBook({ id: "sel", chapters: [{ title: "Forze", text: `## p1 | Forza\n${excerpt}\n` }] }));
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    const { sourceId } = await importPickedSource(page, app, file) as { sourceId: string };
    await expect.poll(async () => (await page.evaluate(() => window.pyxis.invoke("sources.list", {})) as Array<{ id: string; status: string }>).find((row) => row.id === sourceId)?.status).toBe("ready");
    await page.evaluate((sourceId) => window.dispatchEvent(new CustomEvent("pyxis:source-viewer", { detail: { sourceId, chapter: 1 } })), sourceId);
    const paragraph = page.locator(".source-viewer-paragraph p");
    await expect(paragraph).toHaveText(excerpt);
    const select = () => paragraph.evaluate((node) => {
      const selection = window.getSelection()!;
      const range = document.createRange();
      range.selectNodeContents(node);
      selection.removeAllRanges();
      selection.addRange(range);
    });
    await select();
    const menu = page.getByRole("group", { name: "Chiedi al tutor" });
    await expect(menu).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await page.evaluate(() => window.getSelection()?.removeAllRanges());
    await select();
    await expect(menu).toBeVisible();
    await expectNoAxeViolations(page);
    await saveShot(page, "selection-menu-it.png");
    // Hosted Linux and Windows lose the menu somewhere after the audit; a scroll, resize or cleared selection closes it by design, so select again.
    await select();
    await expect(menu).toBeVisible();
    await menu.getByRole("button", { name: "Chiedi al tutor" }).click();
    await expect(page).toHaveURL(/#\/ask\//);
    const scope = await page.evaluate(() => window.pyxis.invoke("chats.read", { chatId: window.location.hash.split("/").at(-1)! })) as { sourceIds: string[]; context: { body: string } };
    expect(scope.sourceIds).toEqual([sourceId]);
    expect(scope.context.body).toBe(excerpt);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a selection that scrolls the text while the student drags gets its actions once the drag ends, where it can be seen", async () => {
  const userData = mkdtempSync(join(tmpdir(), "pyxis-selection-drag-"));
  const file = join(userData, "notes.ptsb");
  const words = "La forza è il prodotto di massa e accelerazione, e si misura in newton. ".repeat(4);
  const text = Array.from({ length: 30 }, (_, i) => `## p${i + 1} | Parte ${i + 1}\nParte ${i + 1}: ${words}\n`).join("\n");
  writeFileSync(file, makeBook({ id: "drag", chapters: [{ title: "Forze", text }] }));
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    const { sourceId } = await importPickedSource(page, app, file) as { sourceId: string };
    await expect.poll(async () => (await page.evaluate(() => window.pyxis.invoke("sources.list", {})) as Array<{ id: string; status: string }>).find((row) => row.id === sourceId)?.status).toBe("ready");
    await page.evaluate((sourceId) => window.dispatchEvent(new CustomEvent("pyxis:source-viewer", { detail: { sourceId, chapter: 1 } })), sourceId);
    const paragraphs = page.locator(".source-viewer-paragraph p");
    await expect(paragraphs.nth(5)).toBeVisible();
    const scroller = await paragraphs.first().evaluateHandle((node) => {
      let box = node.parentElement!;
      while (!/auto|scroll/.test(getComputedStyle(box).overflowY)) box = box.parentElement!;
      return box;
    });
    const scrolled = () => scroller.evaluate((box) => box.scrollTop);
    const panel = await scroller.evaluate((box) => {
      const { left, top, right, bottom } = box.getBoundingClientRect();
      return { left, top, right, bottom };
    });
    const menu = page.getByRole("group", { name: "Chiedi al tutor" });
    const inPanel = async () => {
      const box = (await menu.boundingBox())!;
      return box.y >= panel.top && box.y + box.height <= panel.bottom && box.x + box.width > panel.left && box.x < panel.right;
    };
    const selected = () => page.evaluate(() => window.getSelection()!.toString().length);

    // Down to the panel's bottom edge, where the browser scrolls the text: the start of the selection goes out of sight.
    const first = (await paragraphs.first().boundingBox())!;
    await page.mouse.move(first.x + 4, first.y + 8);
    await page.mouse.down();
    await page.mouse.move(first.x + 120, first.y + 60, { steps: 4 });
    await page.mouse.move(first.x + 120, panel.bottom - 6, { steps: 8 });
    await expect.poll(scrolled, { timeout: 15_000 }).toBeGreaterThan(600);
    await page.mouse.up();
    await expect(menu).toBeVisible();
    expect(await selected()).toBeGreaterThan(1000);
    expect(await inPanel()).toBe(true);
    await saveShot(page, "selection-menu-after-drag.png");

    // A scroll with the menu open still closes it, and it does not come back by itself.
    await page.mouse.move(first.x + 120, panel.top + 200);
    await page.mouse.wheel(0, 120);
    await expect(menu).toHaveCount(0);
    await page.mouse.wheel(0, 120);
    await page.waitForTimeout(300);
    await expect(menu).toHaveCount(0);
    // Nor does it after the scrollbar was dragged.
    await page.mouse.move(panel.right - 4, panel.top + 100);
    await page.mouse.down();
    await page.mouse.move(panel.right - 4, panel.top + 200, { steps: 4 });
    await page.mouse.up();
    await page.waitForTimeout(300);
    await expect(menu).toHaveCount(0);
    // A selection made with no pointer after that gets its actions at once.
    await paragraphs.evaluateAll((nodes, top) => {
      const shown = nodes.find((node) => node.getBoundingClientRect().top > top + 60)!;
      window.getSelection()!.selectAllChildren(shown);
    }, panel.top);
    await expect(menu).toBeVisible();

    // Up to the panel's top edge: the end goes out of sight, and a short selection still gets its actions at once.
    await page.mouse.click(first.x + 120, panel.top + 300);
    const from = await scrolled();
    expect(from).toBeGreaterThan(300);
    await page.mouse.move(first.x + 120, panel.bottom - 40);
    await page.mouse.down();
    await page.mouse.move(first.x + 60, panel.bottom - 120, { steps: 4 });
    await expect(menu).toBeVisible();
    await page.mouse.move(first.x + 60, panel.top + 6, { steps: 8 });
    await expect.poll(scrolled, { timeout: 15_000 }).toBeLessThan(from - 200);
    await page.mouse.up();
    await expect(menu).toBeVisible();
    await menu.getByRole("button", { name: "Chiedi al tutor" }).click();
    await expect(page).toHaveURL(/#\/ask\//);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a drag from the source panel that ends outside it selects the panel's text alone, with its actions", async () => {
  const userData = mkdtempSync(join(tmpdir(), "pyxis-selection-outside-"));
  const file = join(userData, "notes.ptsb");
  const words = "La forza è il prodotto di massa e accelerazione, e si misura in newton. ".repeat(4);
  const text = Array.from({ length: 30 }, (_, i) => `## p${i + 1} | Parte ${i + 1}\nParte ${i + 1}: ${words}\n`).join("\n");
  writeFileSync(file, makeBook({ id: "outside", chapters: [{ title: "Forze", text }] }));
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    const { sourceId } = await importPickedSource(page, app, file) as { sourceId: string };
    await expect.poll(async () => (await page.evaluate(() => window.pyxis.invoke("sources.list", {})) as Array<{ id: string; status: string }>).find((row) => row.id === sourceId)?.status).toBe("ready");
    await page.evaluate((sourceId) => window.dispatchEvent(new CustomEvent("pyxis:source-viewer", { detail: { sourceId, chapter: 1 } })), sourceId);
    const paragraphs = page.locator(".source-viewer-paragraph p");
    await expect(paragraphs.nth(5)).toBeVisible();
    const scroller = page.locator(".source-view-page");
    const panel = (await page.locator(".source-panel").boundingBox())!;
    const menu = page.getByRole("group", { name: "Chiedi al tutor" });
    const selection = () =>
      page.evaluate(() => {
        const range = window.getSelection()!.getRangeAt(0);
        const sheet = document.querySelector(".source-view-page")!;
        return { inside: sheet.contains(range.startContainer) && sheet.contains(range.endContainer), text: window.getSelection()!.toString() };
      });
    const select = async (from: { x: number; y: number }, to: { x: number; y: number }, scrollsTo = 0) => {
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(from.x + 20, from.y + 30, { steps: 4 });
      await page.mouse.move(to.x, to.y, { steps: 10 });
      if (scrollsTo) await expect.poll(() => scroller.evaluate((box) => box.scrollTop), { timeout: 15_000 }).toBeGreaterThan(scrollsTo);
      await page.mouse.up();
    };
    const first = (await paragraphs.first().boundingBox())!;
    const start = { x: first.x + 4, y: first.y + 8 };

    // Below the panel, where the page behind shows: the text scrolls on, and the selection runs down from the press.
    await select(start, { x: first.x + 120, y: panel.y + panel.height + 8 }, 300);
    await expect(menu).toBeVisible();
    const below = await selection();
    expect(below.inside).toBe(true);
    expect(below.text).toMatch(/^Parte 1: La forza/);
    expect(below.text).toContain("Parte 4:");

    // Beside it, over the page's own text.
    await page.mouse.click(panel.x + 200, panel.y + 300);
    await expect(menu).toHaveCount(0);
    await scroller.evaluate((box) => box.scrollTo(0, 0));
    await select(start, { x: panel.x - 200, y: start.y + 300 });
    await expect(menu).toBeVisible();
    const beside = await selection();
    expect(beside.inside).toBe(true);
    expect(beside.text).toMatch(/^Parte 1: La forza/);
    expect(beside.text).toContain("Parte 2:");
    // What the actions take is what is highlighted.
    await app.evaluate(({ clipboard }) => clipboard.clear());
    await menu.getByRole("button", { name: "Copia" }).click();
    const plain = (value: string) => value.replace(/\s+/g, " ").trim();
    await expect.poll(async () => plain(await app.evaluate(({ clipboard }) => clipboard.readText()))).toBe(plain(beside.text));

    // The rest of the page is selected as before once the drag is over.
    const heading = page.getByRole("heading", { name: "Esami", level: 1 });
    await heading.dblclick({ position: { x: 40, y: 20 } });
    expect((await page.evaluate(() => window.getSelection()!.toString())).trim()).toBe("Esami");
    await expect(menu).toHaveCount(0);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("over a page scrolled far down, a drag that ends below the source panel's last words still runs from the press to them", async () => {
  const userData = mkdtempSync(join(tmpdir(), "pyxis-selection-end-"));
  const file = join(userData, "dinamica.txt");
  const words = "La forza è il prodotto di massa e accelerazione, e si misura in newton. ".repeat(3);
  writeFileSync(file, Array.from({ length: 12 }, (_, i) => `Parte ${i + 1}: ${words}`).join("\n\n"));
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    await importPickedSource(page, app, file);
    await page.evaluate(() => {
      location.hash = "/exams/library";
    });
    await page.getByText("dinamica", { exact: true }).first().click();
    const scroller = page.locator(".source-view-page");
    await expect(page.locator(".source-viewer-paragraph").first()).toBeVisible({ timeout: 30_000 });
    // The page behind, as long as with many files and scrolled past a window's height: below the panel the pointer is
    // then over the bare document, and the browser takes the selection's end to the top of the text.
    await page.evaluate(() => {
      document.querySelector("main")!.style.paddingBottom = "3000px";
      window.scrollTo(0, 1500);
    });
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(1500);
    const menu = page.getByRole("group", { name: "Chiedi al tutor" });
    const left = () => scroller.evaluate((box) => box.scrollHeight - box.clientHeight - box.scrollTop);
    for (const height of [640, 860]) {
      await page.setViewportSize({ width: 1280, height });
      await page.evaluate(() => window.getSelection()!.removeAllRanges());
      await expect(menu).toHaveCount(0);
      await scroller.evaluate((box) => box.scrollTo(0, box.scrollHeight - box.clientHeight - 200));
      await expect.poll(left).toBeGreaterThan(190);
      const text = (await scroller.boundingBox())!;
      await page.mouse.move(text.x + 150, text.y + 150);
      await page.mouse.down();
      await page.mouse.move(text.x + 200, text.y + 300, { steps: 6 });
      await page.mouse.move(text.x + 200, text.y + text.height - 4, { steps: 6 });
      await expect.poll(left, { timeout: 15_000 }).toBeLessThan(2);
      const start = () =>
        page.evaluate(() => {
          const range = window.getSelection()!.getRangeAt(0);
          return [range.startContainer.textContent, range.startOffset];
        });
      const pressed = await start();
      // Past the last line's end, wherever this computer's letters break it: on Windows a selection that leaves the text
      // from below ends at the pointer's place along the last line, and elsewhere at the line's end.
      await page.mouse.move(text.x + text.width - 30, text.y + text.height + 9, { steps: 4 });
      await page.mouse.up();
      await expect(menu, `${height} px`).toBeVisible();
      const selected = await page.evaluate(() => window.getSelection()!.toString().trim());
      expect(await start(), `${height} px`).toEqual(pressed);
      expect(selected.endsWith(`Parte 12: ${words}`.trim()), `${height} px: ${selected}`).toBe(true);
    }
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});
