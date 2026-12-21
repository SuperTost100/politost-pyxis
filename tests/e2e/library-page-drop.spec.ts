import { expect, test, type Page } from "@playwright/test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchPyxis } from "./app-under-test";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams, toLibrary } from "./doors";

/** Drops the files on `selector` as Finder does: real files, through the page's own handlers. */
async function drop(page: Page, selector: string, paths: string[]) {
  await page.evaluate(() => {
    const probe = document.createElement("input");
    probe.type = "file";
    probe.id = "drop-probe";
    probe.multiple = true;
    document.body.append(probe);
  });
  await page.setInputFiles("#drop-probe", paths);
  await page.evaluate((selector) => {
    const probe = document.querySelector<HTMLInputElement>("#drop-probe")!;
    const transfer = new DataTransfer();
    for (const file of Array.from(probe.files ?? [])) transfer.items.add(file);
    probe.remove();
    const target = document.querySelector(selector)!;
    for (const type of ["dragenter", "dragover", "drop"])
      target.dispatchEvent(new DragEvent(type, { dataTransfer: transfer, bubbles: true, cancelable: true }));
  }, selector);
}

test("a file dropped on the Library page imports with the same result the add dialog shows", async () => {
  test.setTimeout(120000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-library-drop-"));
  const note = join(userData, "limiti.txt");
  const other = join(userData, "serie.txt");
  writeFileSync(note, "Il limite di una funzione descrive dove tende f(x) quando x si avvicina a un punto.\n");
  writeFileSync(other, "Una serie geometrica converge quando la ragione è minore di uno in modulo.\n");
  const app = await launchPyxis({ userData, env: { PYXIS_E2E_FILE: undefined } });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    await toLibrary(page);
    // One file dropped anywhere on the page: the add dialog shows the import and says how it went, even for one clean file.
    await drop(page, ".px-library-head", [note]);
    const dialog = page.getByRole("dialog", { name: "Aggiungi fonti" });
    const result = dialog.getByRole("status", { name: "Risultato dell'importazione" });
    await expect(result).toBeVisible();
    await expect(result).toContainText("1 file importato");
    await expect
      .poll(async () => (await page.evaluate(() => window.pyxis.invoke("sources.list", {}))).map((row) => row.title))
      .toEqual(["limiti"]);
    await result.getByRole("button", { name: "Fatto" }).click();
    await expect(dialog).toHaveCount(0);
    // A file dropped on the dialog's own zone is imported once, by the zone.
    await page.getByRole("button", { name: "Aggiungi fonti" }).click();
    await expect(dialog.locator(".px-library-upload")).toBeVisible();
    await drop(page, ".px-library-upload", [other]);
    await expect(result).toContainText("1 file importato");
    expect((await page.evaluate(() => window.pyxis.invoke("sources.list", {}))).map((row) => row.title).sort()).toEqual([
      "limiti",
      "serie",
    ]);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});
