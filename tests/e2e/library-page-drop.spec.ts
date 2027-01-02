import { expect, test, type Page } from "@playwright/test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchPyxis } from "./app-under-test";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams, toLibrary } from "./doors";
import { saveShot } from "./shots";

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
    // So does one dropped on the blank part under a short Library, which belongs to the window and not to the page's box.
    const blank = join(userData, "derivate.txt");
    writeFileSync(blank, "La derivata è la pendenza della retta tangente al grafico in un punto.\n");
    expect(await page.evaluate(() => document.querySelector(".px-library")!.getBoundingClientRect().bottom)).toBeLessThan(
      await page.evaluate(() => innerHeight),
    );
    await drop(page, "body", [blank]);
    await expect(result).toContainText("1 file importato");
    await result.getByRole("button", { name: "Fatto" }).click();
    await expect(dialog).toHaveCount(0);
    // A file dropped on the dialog's own zone is imported once, by the zone.
    await page.getByRole("button", { name: "Aggiungi fonti" }).click();
    await expect(dialog.locator(".px-library-upload")).toBeVisible();
    await drop(page, ".px-library-upload", [other]);
    await expect(result).toContainText("1 file importato");
    expect((await page.evaluate(() => window.pyxis.invoke("sources.list", {}))).map((row) => row.title).sort()).toEqual([
      "derivate",
      "limiti",
      "serie",
    ]);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a damaged file is not counted as imported, and the result says it could not be read", async () => {
  test.setTimeout(120000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-library-damaged-"));
  const alone = join(userData, "rotto.docx");
  const damaged = join(userData, "guasto.docx");
  const note = join(userData, "limiti.txt");
  writeFileSync(alone, "Questo non è un documento Word.\n");
  writeFileSync(damaged, "Neanche questo è un documento Word.\n");
  writeFileSync(note, "Il limite di una funzione descrive dove tende f(x) quando x si avvicina a un punto.\n");
  const app = await launchPyxis({ userData, env: { PYXIS_E2E_FILE: undefined } });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    await toLibrary(page);
    const dialog = page.getByRole("dialog", { name: "Aggiungi fonti" });
    const result = dialog.getByRole("status", { name: "Risultato dell'importazione" });
    const failed = result.locator("li.is-failed");

    await drop(page, ".px-library-head", [alone]);
    await expect(failed).toHaveText(/^rotto\.docx · \S/);
    // Nothing came in: no line counts it and no tick stands over its failure.
    await expect(result).not.toContainText("importat");
    await expect(result).not.toContainText("Nessun file nuovo");
    await expect(result.locator("p svg")).toHaveCount(0);
    await saveShot(page, "import-damaged-alone.png");
    await result.getByRole("button", { name: "Fatto" }).click();

    await drop(page, "body", [note, damaged]);
    await expect(failed).toHaveText(/^guasto\.docx · \S/);
    await expect(result).toContainText("1 file importato.");
    await expect(result).not.toContainText("2 file importati");
    await saveShot(page, "import-damaged-and-good.png");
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

test("quitting while files are being added asks first, and staying adds them all", async () => {
  test.setTimeout(120000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-library-quit-"));
  const files = (prefix: string) =>
    Array.from({ length: 20 }, (_, index) => {
      const path = join(userData, `${prefix}-${index}.txt`);
      writeFileSync(path, `Appunti ${prefix} ${index}. Una serie geometrica converge quando la ragione è minore di uno.\n`.repeat(4000));
      return path;
    });
  const app = await launchPyxis({ userData, env: { PYXIS_E2E_FILE: undefined } });
  let closed = false;
  app.on("close", () => {
    closed = true;
  });
  /** Answers main's question with `response` and keeps what it asked. */
  const answer = (response: number) =>
    app.evaluate(({ dialog }, response) => {
      const seen = globalThis as unknown as { asked?: string[] };
      seen.asked ??= [];
      dialog.showMessageBox = (async (...args: unknown[]) => {
        seen.asked!.push((args.at(-1) as { message: string }).message);
        return { response, checkboxChecked: false };
      }) as typeof dialog.showMessageBox;
    }, response);
  const asked = () => app.evaluate(() => (globalThis as unknown as { asked?: string[] }).asked ?? []);
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    await toLibrary(page);
    await answer(0);
    const dialog = page.getByRole("dialog", { name: "Aggiungi fonti" });
    const progress = dialog.locator(".px-library-progress");
    await drop(page, ".px-library-head", files("primo"));
    await expect(progress).toBeVisible();
    // Quitting and closing the window both ask, and "Continua ad aggiungere" leaves the import running to its end.
    await app.evaluate(({ app }) => app.quit());
    await expect.poll(async () => (await asked()).length).toBe(1);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find((window) => window.isVisible() || window.webContents.getURL().includes("index.html"))!.close());
    await expect.poll(async () => (await asked()).length).toBe(2);
    expect((await asked())[0]).toMatch(/^Pyxis sta ancora aggiungendo \d+ fonti$/);
    const result = dialog.getByRole("status", { name: "Risultato dell'importazione" });
    await expect(result).toContainText("20 file importati", { timeout: 60000 });
    expect((await page.evaluate(() => window.pyxis.invoke("sources.list", {}))).length).toBe(20);
    await result.getByRole("button", { name: "Fatto" }).click();
    // "Chiudi lo stesso" closes the app.
    await answer(1);
    await drop(page, ".px-library-head", files("secondo"));
    await expect(progress).toBeVisible();
    await app.evaluate(({ app }) => app.quit());
    await expect.poll(() => closed).toBe(true);
  } finally {
    if (!closed) {
      // The question must not hold the close of a test that failed in the middle of an import.
      await answer(1);
      await app.close();
    }
    removeTestFolder(userData);
  }
});

test("a refused link is said in the add dialog only, and goes when the dialog closes", async () => {
  test.setTimeout(120000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-library-link-"));
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    await toLibrary(page);
    await page.getByRole("button", { name: "Aggiungi fonti" }).click();
    const dialog = page.getByRole("dialog", { name: "Aggiungi fonti" });
    await dialog.getByText("Link", { exact: true }).click();
    await dialog.locator("#source-link").fill("http://127.0.0.1/x");
    await dialog.getByRole("button", { name: "Anteprima" }).click();
    const refusal = page.getByText("Non si possono salvare link a questo computer o a una rete privata.");
    await expect(dialog.getByText("Non si possono salvare link a questo computer o a una rete privata.")).toBeVisible();
    await expect(refusal).toHaveCount(1);
    await dialog.getByRole("button", { name: "Chiudi", exact: true }).last().click();
    await expect(dialog).toHaveCount(0);
    await expect(refusal).toHaveCount(0);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("quitting while core still writes down the picked files asks first too", async () => {
  test.setTimeout(120000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-library-quit-picked-"));
  const file = join(userData, "limiti.txt");
  writeFileSync(file, "Appunti sui limiti. Una successione converge quando ha un limite finito.\n");
  const gate = join(userData, "recorded");
  const app = await launchPyxis({
    userData,
    env: { PYXIS_E2E_FILE: file, PYXIS_E2E_READ_DELAY: `sources.importBegin=until:${gate}` },
  });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    await toLibrary(page);
    await app.evaluate(({ dialog, ipcMain }) => {
      const seen = globalThis as unknown as { asked: string[]; answer: number; left: number };
      seen.asked = [];
      seen.left = 0;
      ipcMain.on("sources:importing", (_event, left: number) => {
        seen.left = left;
      });
      seen.answer = 0;
      dialog.showMessageBox = (async (...args: unknown[]) => {
        seen.asked.push((args.at(-1) as { message: string }).message);
        return { response: seen.answer, checkboxChecked: false };
      }) as typeof dialog.showMessageBox;
    });
    await page.getByRole("button", { name: "Aggiungi fonti", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Aggiungi fonti" });
    await dialog.getByRole("button", { name: "Scegli i file", exact: true }).click();
    // Core has not answered yet, and main already knows a file is on its way in.
    await expect.poll(() => app.evaluate(() => (globalThis as unknown as { left: number }).left)).toBe(1);
    await app.evaluate(({ app }) => app.quit());
    await expect
      .poll(() => app.evaluate(() => (globalThis as unknown as { asked: string[] }).asked))
      .toEqual(["Pyxis sta ancora aggiungendo una fonte"]);
    writeFileSync(gate, "");
    await expect.poll(() => page.evaluate(async () => (await window.pyxis.invoke("sources.list", {})).length)).toBe(1);
  } finally {
    // The question must not hold the close of a test that failed before the file was in.
    await app
      .evaluate(() => {
        (globalThis as unknown as { answer: number }).answer = 1;
      })
      .catch(() => undefined);
    await app.close().catch(() => undefined);
    removeTestFolder(userData);
  }
});
