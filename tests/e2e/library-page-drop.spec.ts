import { expect, test, type Page } from "@playwright/test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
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

test("a file dropped on the Library page that waited for the OCR data still shows its result once it is added again", async () => {
  test.setTimeout(180000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-library-drop-ocr-"));
  // A local server stands in for GitHub with the pinned files the fixtures task downloaded, and holds them back until the
  // file has been refused, so the drop finds the data still on its way.
  const dir = process.env.PYXIS_TESSDATA_DIR ?? join(process.cwd(), ".tmp", "tessdata-fast");
  const held: Array<() => void> = [];
  let open = false;
  const server = createServer((request, response: ServerResponse) => {
    const name = /^\/(eng|ita)\.traineddata$/.exec(request.url ?? "")?.[0].slice(1);
    const send = () =>
      name && existsSync(join(dir, name))
        ? response.writeHead(200, { "content-type": "application/octet-stream" }).end(readFileSync(join(dir, name)))
        : response.writeHead(404).end();
    if (open) send();
    else held.push(send);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  const app = await launchPyxis({ userData, env: { PYXIS_E2E_FILE: undefined, PYXIS_E2E_OCR_BASE: base } });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    await toLibrary(page);
    await drop(page, ".px-library-head", [join(process.cwd(), "tests/fixtures/figure-plot.png")]);
    const dialog = page.getByRole("dialog", { name: "Aggiungi fonti" });
    // The file was refused: the dialog shows the download under way where the result would be.
    await expect(dialog.getByRole("group", { name: "Scarico i dati di lettura delle scansioni" })).toBeVisible();
    await expect(dialog.getByRole("status", { name: "Risultato dell'importazione" })).toHaveCount(0);
    open = true;
    for (const send of held.splice(0)) send();
    await dialog.getByRole("button", { name: "Aggiungi di nuovo il file" }).click({ timeout: 120000 });
    // The second try is still the drop's: the dialog stays and says how it went, as it does for a drop that went in first.
    const result = dialog.getByRole("status", { name: "Risultato dell'importazione" });
    await expect(result).toContainText("1 file importato");
    expect(await page.evaluate(() => window.pyxis.invoke("sources.list", {}))).toHaveLength(1);
  } finally {
    await app.close();
    server.closeAllConnections();
    server.close();
    removeTestFolder(userData);
  }
});
