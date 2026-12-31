import { expect, test, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { launchPyxis } from "./app-under-test";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams } from "./doors";
import { answerNextMenu, lastMenuLabels } from "./native-menu";

const STRONGER = "Rispondi di nuovo con il modello più potente";
const ANSWER =
  "Dice che una funzione continua su un intervallo chiuso è limitata, cioè $|f(x)| \\le M$. " +
  "Lo trovi anche su [Wikipedia](https://it.wikipedia.org/wiki/Teorema_di_Weierstrass).";

/** How many times main heard the window's `context-menu` event, which comes only for a right-click the page left alone. */
async function countSystemMenus(app: ElectronApplication) {
  await app.evaluate(({ BrowserWindow }) => {
    const shown = globalThis as unknown as { systemMenus?: number };
    shown.systemMenus = 0;
    BrowserWindow.getAllWindows()[0]!.webContents.on("context-menu", () => {
      shown.systemMenus = (shown.systemMenus ?? 0) + 1;
    });
  });
  return () => app.evaluate(() => (globalThis as unknown as { systemMenus?: number }).systemMenus ?? 0);
}

/** The items of the answer's own menu, once it is open. */
async function answerItems(page: Page) {
  const menu = page.getByRole("region", { name: "Altre azioni" }).getByRole("menu");
  await expect(menu).toBeVisible();
  return menu.getByRole("menuitem").allTextContents();
}

/**
 * A right-click on `target` that the page leaves to the system: no menu of the app opens, and main hears it. The system's
 * menu is answered for the test, since a real one waits for a pick: on a Mac the right-click selects the word under the
 * pointer, so main shows «Copia» even on a link or a formula.
 */
async function leftToSystem(app: ElectronApplication, page: Page, target: Locator, systemMenus: () => Promise<number>) {
  await answerNextMenu(app, null);
  const before = await systemMenus();
  await target.click({ button: "right" });
  await expect.poll(systemMenus).toBe(before + 1);
  await expect(page.getByRole("menu")).toHaveCount(0);
}

test("a right-click on an answer opens its menu, except on selected text, a link or a formula", async () => {
  test.setTimeout(180_000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-answer-menu-"));
  const app = await launchPyxis({ userData, env: { PYXIS_E2E_REPLY: "Una funzione continua su un chiuso ha un massimo." } });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 1280, height: 832 });
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10_000 });
    db.prepare(
      `INSERT INTO chats(id,title,created_at,updated_at) VALUES('c1','Weierstrass',1,2)`,
    ).run();
    db.prepare(`INSERT INTO messages(id,chat_id,role,body,created_at) VALUES('m-q','c1','user','Che cosa dice il teorema?',1)`).run();
    db.prepare(
      `INSERT INTO messages(id,chat_id,role,body,engine_provider,model_id,model_source,created_at)
       VALUES('m-a','c1','assistant',?,'claude','claude-sonnet-5','reported',2)`,
    ).run(ANSWER);
    db.close();
    await page.evaluate(() => {
      location.hash = "/ask/c1";
    });
    await page.reload();
    const answer = page.locator(".px-msg:not(.px-msg-user)").last();
    const words = answer.locator(".px-msg-text p").first();
    await expect(words).toContainText("Dice che una funzione continua");
    const systemMenus = await countSystemMenus(app);

    // On its words, with nothing selected, the answer's own menu opens at the pointer.
    // Measured once it holds still: until the first frame is drawn, every message counts as 240 px tall.
    await words.hover({ trial: true });
    const box = (await words.boundingBox())!;
    await page.mouse.click(box.x + 30, box.y + 8, { button: "right" });
    expect(await answerItems(page)).toEqual([STRONGER]);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menu")).toHaveCount(0);

    // A link and a formula keep the system's menu.
    await leftToSystem(app, page, answer.getByRole("link", { name: "Wikipedia" }), systemMenus);
    await leftToSystem(app, page, answer.locator(".katex").first(), systemMenus);
    await page.evaluate(() => getSelection()!.removeAllRanges());

    // Selected text in the answer keeps the system's menu, whose «Copia» copies it.
    await words.evaluate((element) => getSelection()!.selectAllChildren(element));
    await leftToSystem(app, page, words, systemMenus);
    expect(await lastMenuLabels(app)).toEqual(["Copia"]);
    await page.evaluate(() => getSelection()!.removeAllRanges());

    // On a Mac, Chromium selects the word under the pointer before the page hears the right-click. The answer reads
    // the selection as it was when the pointer was pressed, so its menu still opens, and that word does not stay selected.
    await page.evaluate(() => {
      window.addEventListener(
        "contextmenu",
        (event) => {
          const range = document.caretRangeFromPoint(event.clientX, event.clientY);
          const selection = getSelection();
          if (!range || !selection) return;
          selection.removeAllRanges();
          selection.addRange(range);
          selection.modify("move", "backward", "word");
          selection.modify("extend", "forward", "word");
          (window as unknown as { macWord?: string }).macWord = selection.toString();
        },
        { capture: true },
      );
    });
    // On a Mac, Chromium can drop a right-click sent within milliseconds of the system menu above closing: the page never
    // hears it. Only then is it sent again; once the page heard one, the menu has to open.
    const macWord = () => page.evaluate(() => (window as unknown as { macWord?: string }).macWord?.trim());
    await expect(async () => {
      await page.mouse.click(box.x + 30, box.y + 8, { button: "right" });
      await expect.poll(macWord, { timeout: 1_000 }).toBeTruthy();
    }).toPass({ timeout: 15_000 });
    expect(await answerItems(page)).toEqual([STRONGER]);
    expect(await page.evaluate(() => getSelection()!.toString())).toBe("");
    await page.keyboard.press("Escape");

    // The menu's item answers again with the strongest model.
    await page.mouse.click(box.x + 30, box.y + 8, { button: "right" });
    await page.getByRole("menuitem", { name: STRONGER }).click();
    await expect(page.locator(".px-msg:not(.px-msg-user) .px-msg-text")).toHaveText("Una funzione continua su un chiuso ha un massimo.", {
      timeout: 30_000,
    });
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});
