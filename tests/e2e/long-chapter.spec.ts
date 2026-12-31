import { expect, test, type Page } from "@playwright/test";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchPyxis, setUp } from "./app-under-test";
import { booksSite } from "./books-site";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams, toLibrary } from "./doors";
import { saveShot } from "./shots";

const PARAGRAPHS = 8;
const BLOCKS = 36;

/**
 * A chapter as long as the longest of a PoliTost book: about 94,000 characters in 8 paragraphs, with some 1,000 formulas
 * and a box every few blocks. The text is made up. Each block says which one it is, so a test can tell what is drawn.
 */
function longChapter(): string {
  const block = (p: number, b: number) => {
    const at = `${p}.${b}`;
    const text =
      `Blocco ${at}. Un corpo di massa $m_{${b}}$ si muove lungo l'asse $x$ con velocità $v_{${b}}(t)$, e la forza che agisce su di lui ` +
      "cambia da un punto all'altro della traiettoria. Il lavoro che compie si trova sommando i contributi dei singoli tratti, uno dopo l'altro.";
    const formula = `$$\nL_{${b}} = \\int_{x_A}^{x_B} \\vec{F}_{${b}} \\cdot d\\vec{s} = \\frac{1}{2} m v_B^2 - \\frac{1}{2} m v_A^2\n$$`;
    return b % 4 === 0
      ? `:::theorem{id="${at}" title="Risultato ${at}"}\n${text}\n\n${formula}\n:::`
      : b % 4 === 2
        ? `${text}\n\n${formula}`
        : text;
  };
  return Array.from({ length: PARAGRAPHS }, (_, p) =>
    [`## p${p + 1} | Parte ${p + 1}`, ...Array.from({ length: BLOCKS }, (_, b) => block(p + 1, b + 1))].join("\n\n"),
  ).join("\n\n");
}

const EXPECTED = Array.from({ length: PARAGRAPHS * BLOCKS }, (_, n) => `${Math.floor(n / BLOCKS) + 1}.${(n % BLOCKS) + 1}`);

async function start() {
  const userData = mkdtempSync(join(tmpdir(), "pyxis-long-chapter-"));
  const site = booksSite([{ title: "Moti", text: "## p1 | Moti\nIl moto di un punto." }, { title: "Energia", text: longChapter() }]);
  const app = await launchPyxis({ userData, env: { PYXIS_E2E_BOOKS: site } });
  const page = await setUp(app, userData, async () => {
    const first = await app.firstWindow();
    await first.emulateMedia({ reducedMotion: "reduce" });
    await first.setViewportSize({ width: 1280, height: 900 });
    await first.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(first);
    const { sourceId } = await first.evaluate(() => window.pyxis.invoke("sources.importBook", { id: "fisica-1" }));
    await expect
      .poll(async () => (await first.evaluate(() => window.pyxis.invoke("sources.list", {}))).find((book) => book.id === sourceId)?.status, { timeout: 30_000 })
      .toBe("ready");
    await toLibrary(first);
    await first.reload();
    // The page listens for a citation only once it is drawn.
    await expect(first.getByRole("button", { name: /^Fisica 1/ }).first()).toBeVisible({ timeout: 30_000 });
    return first;
  });
  return {
    page,
    userData,
    finish: async () => {
      await app.close();
      removeTestFolder(userData);
      rmSync(site, { recursive: true, force: true });
    },
  };
}

/** Slows the page's scripts, so a chapter is still being drawn while the test does something. */
async function slowly(page: Page, rate: number) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate });
}

const drawn = (page: Page) =>
  page.locator(".source-viewer-chapter").evaluate((sheet) => [...(sheet.textContent ?? "").matchAll(/Blocco (\d+\.\d+)\./g)].map((match) => match[1]));
const sheet = (page: Page) => page.locator(".source-viewer-chapter");
const whole = (page: Page) => expect(page.locator(".source-viewer-chapter:not([aria-busy])")).toHaveCount(1, { timeout: 60_000 });

test("A long chapter shows its first page and draws the rest a little at a time, until all of it is there", async () => {
  test.setTimeout(120_000);
  const { page, finish } = await start();
  try {
    await page.getByRole("button", { name: /^Fisica 1/ }).first().click();
    await expect(sheet(page)).toContainText("Il moto di un punto.");
    // The characters each turn of the page adds to the sheet. A count, not a time, so the computer's speed is no matter.
    await page.evaluate(() => {
      const seen = window as unknown as { added: number[] };
      seen.added = [];
      new MutationObserver((records) => {
        let characters = 0;
        for (const record of records)
          for (const node of record.addedNodes) if (node.parentElement?.closest(".source-viewer-chapter") || (node instanceof Element && node.querySelector(".source-viewer-paragraph"))) characters += node.textContent?.length ?? 0;
        if (characters) seen.added.push(characters);
      }).observe(document.body, { childList: true, subtree: true });
    });
    await page.getByRole("button", { name: "Capitolo successivo" }).click();
    await expect(sheet(page)).toContainText("Blocco 1.1.");
    await whole(page);
    // Every block, once and in order, and every formula.
    expect(await drawn(page)).toEqual(EXPECTED);
    await expect(sheet(page).locator(".katex-display")).toHaveCount((PARAGRAPHS * BLOCKS) / 2);
    await expect(sheet(page).locator(".px-box")).toHaveCount((PARAGRAPHS * BLOCKS) / 4);
    const { added, total } = await page.evaluate(() => ({
      added: (window as unknown as { added: number[] }).added,
      total: document.querySelector(".source-viewer-chapter")!.textContent!.length,
    }));
    expect(added.length).toBeGreaterThan(20);
    expect(Math.max(...added)).toBeLessThan(total / 10);
    // It opens at its start, and the end can be found and reached.
    expect(await page.locator(".source-view-page").evaluate((node) => node.scrollTop)).toBe(0);
    expect(await page.evaluate((text) => (window as unknown as { find: (text: string) => boolean }).find(text), `Blocco ${PARAGRAPHS}.${BLOCKS}.`)).toBe(true);
    await sheet(page).getByText(`Blocco ${PARAGRAPHS}.${BLOCKS}.`).scrollIntoViewIfNeeded();
    await expect(sheet(page).getByText(`Blocco ${PARAGRAPHS}.${BLOCKS}.`)).toBeInViewport();
    // The chapter before, already read, opens at its start too, not where this one was left.
    await page.getByRole("button", { name: "Capitolo precedente" }).click();
    await page.getByRole("button", { name: "Capitolo successivo" }).click();
    await expect(sheet(page).getByText("Blocco 1.1.")).toBeInViewport();
    await whole(page);
  } finally {
    await finish();
  }
});

test("A citation deep in a long chapter opens in view and stays where it is while the text around it is drawn", async () => {
  test.setTimeout(180_000);
  const { page, userData, finish } = await start();
  try {
    const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10_000 });
    let passageId: string;
    try {
      passageId = (db.prepare("SELECT id FROM passages WHERE text LIKE '%Blocco 5.16.%'").get() as { id: string }).id;
    } finally {
      db.close();
    }
    await slowly(page, 2);
    const open = () => page.evaluate((id) => window.dispatchEvent(new CustomEvent("pyxis:source-viewer", { detail: { passageId: id } })), passageId);
    // Where the first line in view is, at every frame until the chapter is whole. The line is the same all along.
    const watch = () =>
      page.evaluate(
        () =>
          new Promise<{ line: string; moved: number; frames: number; grown: number }>((resolve) => {
            const scroller = document.querySelector(".source-view-page")!;
            const paper = document.querySelector(".source-viewer-chapter")!;
            const top = scroller.getBoundingClientRect().top;
            const line = [...paper.querySelectorAll("p")].find((p) => p.getBoundingClientRect().bottom > top + 1)!;
            const at = line.getBoundingClientRect().top;
            const height = paper.getBoundingClientRect().height;
            let moved = 0;
            let frames = 0;
            const frame = () => {
              moved = Math.max(moved, Math.abs(line.getBoundingClientRect().top - at));
              frames += 1;
              if (paper.hasAttribute("aria-busy")) return void requestAnimationFrame(frame);
              resolve({ line: line.textContent!.slice(0, 40), moved, frames, grown: paper.getBoundingClientRect().height - height });
            };
            requestAnimationFrame(frame);
          }),
      );
    await open();
    const cited = page.locator(".source-viewer-paragraph.is-current");
    await expect(cited).toContainText("Blocco 5.16.", { timeout: 30_000 });
    await expect(cited).toBeInViewport();
    await page.evaluate(() => document.fonts.ready);
    const still = await watch();
    // Text was drawn meanwhile, and the line did not move by a pixel that shows.
    expect(still.frames).toBeGreaterThan(3);
    expect(still.grown).toBeGreaterThan(5_000);
    expect(still.moved).toBeLessThanOrEqual(1);
    await expect(cited).toBeInViewport();
    expect(await drawn(page)).toEqual(EXPECTED);
    await saveShot(page, "long-chapter/cited.png");

    // The same from the very top of what is drawn, where a browser does not hold the scroll by itself.
    await page.keyboard.press("Escape");
    await expect(page.locator(".source-panel")).toHaveCount(0);
    await open();
    await expect(cited).toBeInViewport({ timeout: 30_000 });
    await page.locator(".source-view-page").evaluate((node) => {
      node.scrollTop = 0;
    });
    const top = await watch();
    expect(top.grown).toBeGreaterThan(5_000);
    expect(top.moved).toBeLessThanOrEqual(1);
    expect(await drawn(page)).toEqual(EXPECTED);
  } finally {
    await finish();
  }
});
