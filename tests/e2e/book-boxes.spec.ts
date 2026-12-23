import { expect, test, type Page } from "@playwright/test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { launchPyxis, setUp } from "./app-under-test";
import { expectNoAxeViolations } from "./axe";
import { BOXES_CHAPTER, BOXES_REPLY } from "./book";
import { booksSite } from "./books-site";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams, toLibrary } from "./doors";
import { seedLessonBeforeParts } from "./lesson-before-parts";
import { answerNextMenu } from "./native-menu";
import { seedPlan } from "./seed";
import { animationsSettled } from "./settled";
import { saveShot, SHOTS } from "./shots";

const NAMES = [
  "Definizione 1.1",
  "Teorema 1.2",
  "Dimostrazione",
  "Esempio 1.3",
  "Errore tipico 1.4",
  "Osservazione 1.5",
  "Corollario",
];

/** A picture of each box in both themes, when pictures are kept. */
async function shoot(page: Page, where: string, boxes: string) {
  if (!SHOTS) return;
  for (const theme of ["light", "dark"] as const) {
    await page.evaluate((value) => window.pyxis.setAppearance(value), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    for (const name of boxes.split("|")) {
      await page.getByRole("group", { name, exact: true }).first().evaluate((box) => box.scrollIntoView({ block: "start" }));
      await animationsSettled(page);
      await saveShot(page, `${where}-${name.toLowerCase().replace(/\W+/g, "-")}-${theme}.png`);
    }
  }
}

test("A book's boxes are panels, side rules and a warning with name, number and title, before and after the book is added, and in a chat, its PDF and a lesson", async () => {
  test.setTimeout(180_000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-book-boxes-"));
  const site = booksSite([{ title: "Limiti di funzioni", text: BOXES_CHAPTER }]);
  const saved = join(userData, "export.bin");
  const app = await launchPyxis({ userData, env: { PYXIS_E2E_BOOKS: site, PYXIS_E2E_SAVE: saved } });
  try {
    const page = await setUp(app, userData, async () => {
      const first = await app.firstWindow();
      await first.emulateMedia({ reducedMotion: "reduce" });
      await first.setViewportSize({ width: 1280, height: 900 });
      await first.getByRole("button", { name: "Salta" }).click();
      await fromChiediToExams(first);
      const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10_000 });
      try {
        db.prepare("INSERT INTO subjects (id, name, position, created_at) VALUES ('fis', 'Fisica 1', 0, 1)").run();
        db.prepare("INSERT INTO sources (id, subject_id, kind, title, status, library, created_at, updated_at) VALUES ('notes', 'fis', 'pdf', 'Appunti', 'ready', 1, 1, 1)").run();
        db.prepare("INSERT INTO chats (id, title, created_at, updated_at) VALUES ('boxes', 'Teorema del confronto', 1, 2)").run();
        const message = db.prepare("INSERT INTO messages (id, chat_id, role, body, created_at) VALUES (?, 'boxes', ?, ?, ?)");
        message.run("boxes-q", "user", "Che cosa dice il teorema del confronto?", 1);
        message.run("boxes-a", "assistant", BOXES_REPLY, 2);
        seedPlan(db, { id: "boxes-plan", title: "Analisi", language: "it", topics: [{ id: "boxes-topic", title: "Limiti" }] });
        seedLessonBeforeParts(db, "boxes-plan", ["boxes-topic"], { markdown: BOXES_REPLY, wording: "balanced", finished: true });
      } finally {
        db.close();
      }
      await toLibrary(first);
      await first.reload();
      return first;
    });

    await page.getByRole("button", { name: "Apri il libro Fisica 1" }).click();
    const reader = page.getByRole("complementary", { name: "Fisica 1" });
    const boxes = reader.locator(".px-box");
    const check = async () => {
      await expect(boxes.locator(".px-box-name")).toHaveText(NAMES, { timeout: 30_000 });
      const theorem = reader.getByRole("group", { name: "Teorema 1.2" });
      await expect(theorem.locator(".px-box-title")).toHaveText("Teorema del confronto, o dei due carabinieri");
      // The statement is in italic and its formulas are not; a definition's text is upright, its defined term bold.
      await expect(theorem.locator(".px-box-body > p").first()).toHaveCSS("font-style", "italic");
      await expect(theorem.locator(".px-box-body .katex").first()).toHaveCSS("font-style", "normal");
      const definition = reader.getByRole("group", { name: "Definizione 1.1" });
      await expect(definition.locator(".px-box-body > p").first()).toHaveCSS("font-style", "normal");
      await expect(definition.locator(".px-box-body strong")).toHaveText("tende a");
      await expect(reader.getByRole("group", { name: "Esempio 1.3" }).locator("ol > li")).toHaveCount(3);
      // Only the warning has an icon, and a box ends where the book ends it.
      await expect(boxes.locator("svg.px-box-icon")).toHaveCount(1);
      await expect(reader.getByRole("group", { name: "Errore tipico 1.4" }).locator("svg.px-box-icon")).toBeVisible();
      await expect(boxes.filter({ hasText: "Dopo i riquadri" })).toHaveCount(0);
      // A formula wider than its box scrolls inside it, so no box is wider than the page it is on.
      const sheet = reader.locator(".source-viewer-chapter");
      expect(await sheet.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
    };
    await check();
    // The proof's formula is wider than its box, so the keyboard can reach it and scroll it.
    const wide = reader.getByRole("group", { name: "Dimostrazione" }).locator(".katex-display");
    await wide.focus();
    await page.keyboard.press("ArrowRight");
    await expect.poll(() => wide.evaluate((node) => node.scrollLeft)).toBeGreaterThan(0);
    await expectNoAxeViolations(page);
    await wide.blur();
    await shoot(page, "reader", "Definizione 1.1|Teorema 1.2|Esempio 1.3|Errore tipico 1.4");

    // From the Library the text comes from the database, whose passages leave the numbers out.
    await reader.getByRole("button", { name: "Aggiungi alla Libreria" }).click();
    await expect(reader.getByText("È nella tua Libreria", { exact: false })).toBeVisible({ timeout: 30_000 });
    await page.reload();
    await page.getByRole("button", { name: "Fisica 1", exact: true }).first().click();
    await check();

    await page.evaluate(() => {
      location.hash = "/ask/boxes";
    });
    const quoted = page.locator(".px-markdown .px-box");
    await expect(quoted.locator(".px-box-name")).toHaveText(["Teorema", "Dimostrazione", "Errore tipico"]);
    await expect(page.locator(".px-markdown blockquote:not(.px-box)")).toHaveText("Una citazione qualunque resta una citazione.");
    await expectNoAxeViolations(page);
    await shoot(page, "chat", "Teorema");

    rmSync(saved, { force: true });
    await answerNextMenu(app, "Esporta come PDF");
    await page.getByRole("button", { name: "Azioni per Teorema del confronto" }).click();
    await expect.poll(() => readFileSync(saved, { flag: "a+" }).subarray(0, 5).toString(), { timeout: 30_000 }).toBe("%PDF-");
    if (SHOTS) {
      mkdirSync(SHOTS, { recursive: true });
      copyFileSync(saved, join(SHOTS, "chat-print.pdf"));
    }

    await page.evaluate(() => {
      location.hash = "/plans/boxes-plan/lesson/boxes-topic";
    });
    await expect(page.locator(".px-smart .px-box-name")).toHaveText(["Teorema", "Dimostrazione", "Errore tipico"], { timeout: 30_000 });
    await shoot(page, "lesson", "Teorema");
  } finally {
    await app.close();
    removeTestFolder(userData);
    rmSync(site, { recursive: true, force: true });
  }
});
