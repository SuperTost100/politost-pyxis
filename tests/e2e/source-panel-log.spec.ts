import { expect, test } from "@playwright/test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { launchPyxis } from "./app-under-test";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams } from "./doors";
import { seedSource, seedSubjects } from "./seed";

test("the source panel asks core for a file only while it is open, and refreshes an open panel when the list changes", async () => {
  test.setTimeout(120000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-panel-log-"));
  const log = join(userData, "workspace", "logs", "app.log");
  const errors = () =>
    existsSync(log)
      ? readFileSync(log, "utf8")
          .split("\n")
          .filter((line) => line.includes('"event":"ui.error"'))
      : [];
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10000 });
    seedSubjects(db, [{ id: "s-fis", name: "Fisica" }]);
    seedSource(db, {
      id: "src-a",
      title: "Appunti di fisica",
      document: { id: "doc-a" },
      passages: [{ id: "pa-1", text: "La forza è il prodotto di massa e accelerazione.", section: "1. Dinamica" }],
    });
    db.close();

    // The list loads and updates while no panel is open, as it does at startup and when the reader closes.
    await page.evaluate(() => {
      location.hash = "/exams/library";
    });
    await page.reload();
    const shelfEntry = (title: string) => page.getByRole("button", { name: title, exact: true });
    await expect(shelfEntry("Appunti di fisica")).toBeVisible();
    const panel = page.locator("aside.source-panel");
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("pyxis:source-viewer", { detail: { passageId: "pa-1" } })));
    await expect(panel.getByRole("heading", { name: "Appunti di fisica" })).toBeVisible();

    // An open panel reads the file again when the list changes under it. The new name goes into the database directly,
    // and choosing the file's subject on the shelf refreshes the list, as a rename or a new reading would.
    const edit = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10000 });
    edit.prepare("UPDATE sources SET title = 'La mia fisica' WHERE id = 'src-a'").run();
    edit.close();
    await page.getByRole("combobox", { name: "Materia di Appunti di fisica" }).selectOption({ label: "Fisica" });
    await expect(panel.getByRole("heading", { name: "La mia fisica" })).toBeVisible();

    await panel.getByRole("button", { name: "Chiudi" }).click();
    await expect(panel).toHaveCount(0);
    // The app writes its log in the background, so give the lines the window caused time to land before reading it.
    await page.evaluate(() => new Promise((done) => setTimeout(done, 500)));
    await expect.poll(() => (existsSync(log) ? readFileSync(log, "utf8") : ""), { timeout: 15000 }).toContain('"event":"app.start"');
    expect(errors().filter((line) => line.includes('"request":"sources.panel"'))).toEqual([]);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});
