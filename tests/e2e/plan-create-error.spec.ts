import { expect, test } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { launchPyxis } from "./app-under-test";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams } from "./doors";
import { seedSource } from "./seed";
import { saveShot } from "./shots";

test("an exam that cannot start says why where the student is looking", async () => {
  test.setTimeout(120000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-create-error-"));
  // No recorded reply: nothing can answer, as on a computer with no AI tool.
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10_000 });
    try {
      for (let n = 1; n <= 6; n++)
        seedSource(db, {
          id: `s${n}`,
          title: `Dispensa ${n}`,
          document: { id: `d${n}` },
          passages: [{ id: `p${n}`, text: "La velocità è lo spazio diviso il tempo.", section: "1. Cinematica" }],
        });
    } finally {
      db.close();
    }
    await page.reload();
    await page.evaluate(() => {
      location.hash = "/plans/new";
    });
    await page.getByRole("textbox", { name: "Nome dell'esame", exact: true }).fill("Fisica generale");
    await page.getByRole("button", { name: "Non ho ancora la data" }).click();
    await page.getByRole("button", { name: "Continua", exact: true }).click();
    await page.getByRole("button", { name: "Dalla tua libreria", exact: true }).click();
    const picker = page.getByRole("dialog", { name: "Aggiungi dalla libreria" });
    for (const box of await picker.getByRole("checkbox").all()) await box.check();
    await picker.getByRole("button", { name: "Aggiungi 6 fonti", exact: true }).click();
    await expect(picker).toHaveCount(0);

    const create = page.getByRole("button", { name: "Crea l'esame", exact: true });
    const notice = page.locator(".px-plan-wizard .px-notice");
    // Twice: the same refusal again brings the message back into view.
    for (const press of [1, 2]) {
      await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
      expect(await page.evaluate(() => scrollY), `press ${press}: the page scrolls`).toBeGreaterThan(0);
      await create.click();
      await expect(notice).toContainText("Nessuno strumento AI è collegato");
      // A screen reader still hears it, as a status.
      await expect(notice).toHaveRole("status");
      await expect(notice, `press ${press}`).toBeInViewport({ ratio: 1 });
    }
    await saveShot(page, "plan-create-error.png");
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});
