import { expect, test, type Locator, type Page } from "@playwright/test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { launchPyxis } from "./app-under-test";
import { expectNoAxeViolations } from "./axe";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams } from "./doors";
import { seedPlan } from "./seed";
import { animationsSettled, atRest, clickSettled } from "./settled";
import { saveShot } from "./shots";

const day = 86_400_000;

function seed(db: DatabaseSync) {
  const now = Date.now();
  const plan = (id: string, title: string, examAt: number | null, status = "ready") => {
    seedPlan(db, { id, title, status, language: "it", target: 0.75, examAt, topics: [{ id: `t-${id}`, title: "Argomento" }] });
    if (examAt)
      db.prepare("INSERT INTO plan_sessions(id,plan_id,date,label,created_at) VALUES(?,?,?,'Scritto',1)").run(`s-${id}`, id, examAt);
  };
  plan("near", "Fisica 1", now + 4 * day);
  plan("far", "Chimica generale", now + 20 * day);
  plan("none", "Inglese", null);
  plan("old", "Informatica", now - 60 * day);
  db.prepare("UPDATE plans SET archived_at = ? WHERE id = 'old'").run(now - 30 * day);
}

const list = (page: Page) => page.getByRole("list", { name: "I tuoi esami" });
const archivedList = (page: Page) => page.getByRole("list", { name: "Esami archiviati" });
const card = (page: Page, title: string) => page.getByRole("listitem").filter({ has: page.getByRole("link", { name: new RegExp(title) }) });
const dots = (page: Page, title: string) => page.getByRole("button", { name: `Altro su ${title}` });

/** The open menu's actions, in order. */
async function actions(page: Page) {
  await expect(page.getByRole("menuitem").first()).toBeVisible();
  return page.getByRole("menuitem").allInnerTexts();
}

async function pick(page: Page, from: Locator, action: string) {
  await atRest(from);
  await from.click();
  await clickSettled(page, page.getByRole("menuitem", { name: action, exact: true }));
}

test("Each exam's card has a menu on its dots, a right-click and the keyboard, and its actions work from the list", async () => {
  test.setTimeout(120_000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-exam-card-menu-"));
  const saved = join(userData, "exam.ics");
  let db: DatabaseSync | undefined;
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    await page.evaluate(() => window.pyxis.invoke("plans.list", {}));
    db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10_000 });
    seed(db);
    await page.reload();
    await expect(list(page).getByRole("link")).toHaveCount(3);

    // The dots: every action of the exam, with the calendar only for a date ahead.
    const all = ["Apri", "Impostazioni dell'esame", "Aggiungi al calendario", "Condividi l'esame", "Archivia", "Elimina l'esame…"];
    await dots(page, "Fisica 1").click();
    expect(await actions(page)).toEqual(all);
    for (const theme of ["light", "dark"] as const) {
      await page.evaluate((value) => window.pyxis.setAppearance(value), theme);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await animationsSettled(page);
      await saveShot(page, `exams/card-menu-${theme}.png`);
      await expectNoAxeViolations(page);
      // The card with its menu open is filled in the colour an empty ring is drawn in, so its rings take another.
      const track = (title: string) =>
        card(page, title).evaluate((node) => {
          const fill = getComputedStyle(node.querySelector(".px-exams-row")!).backgroundColor;
          return { fill, ring: getComputedStyle(node.querySelector(".px-rings-track")!).stroke };
        });
      const open = await track("Fisica 1");
      expect(open.ring, theme).not.toBe((await track("Inglese")).ring);
      expect(open.ring, theme).not.toBe(open.fill);
    }
    await page.evaluate(() => window.pyxis.setAppearance("light"));
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menuitem")).toHaveCount(0);
    await expect(dots(page, "Fisica 1"), "Escape gives the focus back to the dots").toBeFocused();

    // A right-click anywhere on the card, and the keyboard on its link, open the same menu; the exam stays closed.
    await card(page, "Inglese").click({ button: "right", position: { x: 300, y: 40 } });
    expect(await actions(page), "no date, so no calendar").toEqual(all.filter((item) => item !== "Aggiungi al calendario"));
    await saveShot(page, "exams/card-right-click-light.png");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menuitem")).toHaveCount(0);
    await list(page).getByRole("link", { name: /Fisica 1/ }).focus();
    await page.keyboard.press("Shift+F10");
    expect(await actions(page)).toEqual(all);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menuitem")).toHaveCount(0);
    await expect(page).toHaveURL(/#\/exams$/);

    // The card still opens the exam, and so does Apri; Impostazioni goes to its settings.
    await card(page, "Fisica 1").click({ position: { x: 300, y: 40 } });
    await expect(page).toHaveURL(/#\/plans\/near$/);
    await page.goBack();
    await pick(page, dots(page, "Fisica 1"), "Apri");
    await expect(page).toHaveURL(/#\/plans\/near$/);
    await page.goBack();
    await pick(page, dots(page, "Fisica 1"), "Impostazioni dell'esame");
    await expect(page).toHaveURL(/#\/plans\/near\/settings$/);
    await page.goBack();

    // The calendar file of this exam alone.
    await app.evaluate(({ dialog }, filePath) => {
      dialog.showSaveDialog = () => Promise.resolve({ canceled: false, filePath });
    }, saved);
    await pick(page, dots(page, "Fisica 1"), "Aggiungi al calendario");
    await expect.poll(() => existsSync(saved) && readFileSync(saved, "utf8")).toContain("Fisica 1");
    expect(readFileSync(saved, "utf8")).not.toContain("Chimica");

    // Condividi opens the exam page's own dialog here, and closing it gives the focus back.
    await pick(page, dots(page, "Fisica 1"), "Condividi l'esame");
    const share = page.getByRole("dialog", { name: "Condividi l'esame" });
    await expect(share).toBeVisible();
    for (const theme of ["dark", "light"] as const) {
      await page.evaluate((value) => window.pyxis.setAppearance(value), theme);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await animationsSettled(page);
      await saveShot(page, `exams/card-share-${theme}.png`);
    }
    await page.keyboard.press("Escape");
    await expect(share).toHaveCount(0);
    await expect(dots(page, "Fisica 1")).toBeFocused();

    // The exam's own page opens it under the same name.
    await card(page, "Fisica 1").click({ position: { x: 300, y: 40 } });
    await pick(page, page.getByRole("button", { name: "Altro sull'esame" }), "Condividi l'esame");
    await expect(share).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(share).toHaveCount(0);
    await page.goBack();

    // Archivia moves it out of the list; the focus goes to the card that took its place.
    await pick(page, dots(page, "Fisica 1"), "Archivia");
    await expect(page.getByText("«Fisica 1» ora è tra gli archiviati.")).toBeVisible();
    await expect(list(page).getByRole("link")).toHaveCount(2);
    await expect(dots(page, "Chimica generale")).toBeFocused();
    expect(db.prepare("SELECT archived_at IS NOT NULL AS gone FROM plans WHERE id = 'near'").get()).toEqual({ gone: 1 });

    // Archived, it can be opened, restored or deleted.
    await page.getByRole("button", { name: "Archiviati" }).click();
    await expect(archivedList(page).getByRole("link")).toHaveCount(2);
    await atRest(dots(page, "Fisica 1"));
    await dots(page, "Fisica 1").click();
    expect(await actions(page)).toEqual(["Apri", "Ripristina l'esame", "Elimina l'esame…"]);
    for (const theme of ["dark", "light"] as const) {
      await page.evaluate((value) => window.pyxis.setAppearance(value), theme);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await animationsSettled(page);
      await saveShot(page, `exams/card-menu-archived-${theme}.png`);
    }
    await clickSettled(page, page.getByRole("menuitem", { name: "Ripristina l'esame" }));
    await expect(page.getByText("«Fisica 1» è di nuovo tra i tuoi esami.")).toBeVisible();
    await expect(list(page).getByRole("link")).toHaveCount(3);
    await expect(dots(page, "Fisica 1"), "the focus follows the card to its list").toBeFocused();

    // Elimina asks first, as in the settings: Annulla changes nothing, Archivia invece archives, the red button deletes.
    const ask = page.getByRole("dialog", { name: /^Eliminare .*Chimica generale/ });
    await pick(page, dots(page, "Chimica generale"), "Elimina l'esame…");
    await expect(ask).toBeVisible();
    await animationsSettled(page);
    await saveShot(page, "exams/card-delete-light.png");
    await clickSettled(page, ask.getByRole("button", { name: "Annulla" }));
    await expect(ask).toHaveCount(0);
    await expect(dots(page, "Chimica generale")).toBeFocused();
    await pick(page, dots(page, "Chimica generale"), "Elimina l'esame…");
    await clickSettled(page, ask.getByRole("button", { name: "Archivia invece" }));
    await expect(archivedList(page).getByRole("link", { name: /Chimica generale/ })).toBeVisible();
    await expect(dots(page, "Chimica generale"), "the focus follows the card once the dialog has closed").toBeFocused();
    await pick(page, dots(page, "Inglese"), "Elimina l'esame…");
    await clickSettled(page, page.getByRole("dialog").getByRole("button", { name: "Elimina l'esame", exact: true }));
    await expect(list(page).getByRole("link")).toHaveCount(1);
    await expect(dots(page, "Fisica 1"), "the focus goes to the card beside it").toBeFocused();
    expect(db.prepare("SELECT id FROM plans WHERE id IN ('far','none') ORDER BY id").all()).toEqual([{ id: "far" }]);

    // An exam still being built can't be archived, so its question doesn't offer it.
    db.prepare("UPDATE plans SET status = 'building' WHERE id = 'near'").run();
    await page.reload();
    await pick(page, dots(page, "Fisica 1"), "Elimina l'esame…");
    const building = page.getByRole("dialog", { name: /^Eliminare .*Fisica 1/ });
    await expect(building.getByRole("button", { name: "Elimina l'esame", exact: true })).toBeVisible();
    await expect(building.getByRole("button", { name: "Archivia invece" })).toHaveCount(0);
    await expect(building).not.toContainText(/archivi/i);
  } finally {
    if (db?.isOpen) db.close();
    await app.close();
    removeTestFolder(userData);
  }
});

test("The question before deleting an exam opens only while the page that asked for it is still open", async () => {
  test.setTimeout(120_000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-exam-delete-left-"));
  // The counts the question shows are held back until this file exists, so the test leaves before they are in.
  const release = join(userData, "release");
  let db: DatabaseSync | undefined;
  const app = await launchPyxis({ userData, env: { PYXIS_E2E_READ_DELAY: `plans.footprint=until:${release}` } });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    await page.evaluate(() => window.pyxis.invoke("plans.list", {}));
    db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10_000 });
    seed(db);
    await page.reload();

    const go = (hash: string) =>
      page.evaluate((value) => {
        location.hash = value;
      }, hash);
    const answered = async () => {
      writeFileSync(release, "");
      // Answered after the held request, so by now that one is back too.
      await page.evaluate(() => window.pyxis.invoke("plans.footprint", { planId: "near" }));
      await page.waitForTimeout(500);
      rmSync(release);
    };

    // From a card in Esami.
    await pick(page, dots(page, "Fisica 1"), "Elimina l'esame…");
    await go("/plans/far");
    await expect(page.getByRole("heading", { level: 1, name: "Chimica generale" })).toBeVisible();
    await answered();
    await expect(page.getByRole("dialog")).toHaveCount(0);

    // From the exam's settings.
    await go("/plans/near/settings");
    await clickSettled(page, page.getByRole("button", { name: "Elimina l'esame…", exact: true }));
    await go("/exams");
    await expect(list(page).getByRole("link")).toHaveCount(3);
    await answered();
    await expect(page.getByRole("dialog")).toHaveCount(0);

    // Staying, the same button asks.
    await go("/plans/near/settings");
    await clickSettled(page, page.getByRole("button", { name: "Elimina l'esame…", exact: true }));
    writeFileSync(release, "");
    await expect(page.getByRole("dialog", { name: /^Eliminare .*Fisica 1/ })).toBeVisible();
  } finally {
    if (db?.isOpen) db.close();
    await app.close();
    removeTestFolder(userData);
  }
});
