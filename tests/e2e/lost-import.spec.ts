import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { launchPyxis } from "./app-under-test";
import { killPyxis } from "./app-exit";
import { expectNoAxeViolations } from "./axe";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams, toLibrary } from "./doors";

/** Drops the files on the Library page as the file manager does: real files, through the page's own handlers. */
async function drop(page: Page, paths: string[]) {
  await page.evaluate(() => {
    const probe = document.createElement("input");
    probe.type = "file";
    probe.id = "drop-probe";
    probe.multiple = true;
    document.body.append(probe);
  });
  await page.setInputFiles("#drop-probe", paths);
  await page.evaluate(() => {
    const probe = document.querySelector<HTMLInputElement>("#drop-probe")!;
    const transfer = new DataTransfer();
    for (const file of Array.from(probe.files ?? [])) transfer.items.add(file);
    probe.remove();
    const target = document.querySelector(".px-library-head")!;
    for (const type of ["dragenter", "dragover", "drop"])
      target.dispatchEvent(new DragEvent(type, { dataTransfer: transfer, bubbles: true, cancelable: true }));
  });
}

const titles = async (page: Page) =>
  (await page.evaluate(() => window.pyxis.invoke("sources.list", {}))).map((row) => row.title).sort();

/** Writes one text per name, each different, and starts Pyxis with every file held until `letIn` lets the next one in. */
async function setUp(names: string[]) {
  const userData = mkdtempSync(join(tmpdir(), "pyxis-lost-import-"));
  const paths = names.map((name) => {
    const path = join(userData, `${name}.txt`);
    writeFileSync(path, `Appunti di ${name}. Una serie geometrica converge quando la ragione è minore di uno in modulo.\n`);
    return path;
  });
  const start = (delay: string) =>
    launchPyxis({ userData, env: { PYXIS_E2E_FILE: undefined, PYXIS_E2E_READ_DELAY: delay } });
  const gate = join(userData, "next-file");
  const app = await start(`sources.preview=each:${gate}`);
  const page = await app.firstWindow();
  await page.getByRole("button", { name: "Salta" }).click();
  await fromChiediToExams(page);
  await toLibrary(page);
  /** Lets the next file in and waits for the Library to hold these. The one after it stays held, however slow the machine. */
  const letIn = async (expected: string[]) => {
    writeFileSync(gate, "");
    await expect.poll(() => titles(page), { timeout: 30000 }).toEqual(expected);
  };
  return { userData, paths, start, app, page, letIn };
}

test("files a crash left out of an import are offered at the next start, and go in without picking them again", async () => {
  test.setTimeout(180000);
  const { userData, paths, start, app: first, page: before, letIn } = await setUp(["limiti", "serie", "derivate", "integrali"]);
  let app: ElectronApplication | null = first;
  try {
    await drop(before, paths);
    // Two are in and the third is being read when everything stops.
    await letIn(["limiti"]);
    await letIn(["limiti", "serie"]);
    await killPyxis(app);

    app = await start("sources.importLost=1500");
    let page = await app.firstWindow();
    await expect(page).toHaveURL(/#\/ask$/);
    const line = page.locator(".px-lost");
    await expect(line).toContainText("Pyxis si è chiuso mentre aggiungevi 4 file: 2 non sono entrati in Libreria.");
    // The list opens in place and names what is missing and what got in.
    const list = line.getByRole("listitem");
    await expect(list.first()).not.toBeInViewport();
    await line.getByRole("button", { name: "Vedi quali" }).click();
    await expect(line.getByRole("button", { name: "Nascondi" })).toHaveAttribute("aria-expanded", "true");
    await expect(list.first()).toBeInViewport();
    await expect(list).toHaveText([/^derivate\.txt/, /^integrali\.txt/, "Già in Libreria: limiti.txt, serie.txt"]);
    await expectNoAxeViolations(page, { include: [".px-lost"] });

    // The progress takes the line's place, the keyboard stays in it, and the line leaves when the files are in.
    await line.getByRole("button", { name: "Aggiungi di nuovo" }).press("Enter");
    await expect(line.getByRole("status")).toContainText("1 di 2: derivate.txt");
    await expect(line.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "25");
    await expect(line.getByRole("button", { name: "Ferma" })).toBeFocused();
    // The student goes on writing, with the pointer left on the line.
    await line.hover();
    await page.getByRole("textbox").first().focus();
    await expect(line.getByRole("status")).toContainText("2 di 2: integrali.txt");
    await expect(line.getByRole("status")).toHaveText("2 file aggiunti alla Libreria.");
    await expectNoAxeViolations(page, { include: [".px-lost"] });
    expect(await titles(page)).toEqual(["derivate", "integrali", "limiti", "serie"]);
    // The keyboard stays where the student is writing.
    await expect(page.getByRole("textbox").first()).toBeFocused();
    // It would leave after 6 seconds. The pointer has been on it since before it was over, and holds it until it goes.
    await page.waitForTimeout(7000);
    await expect(line.getByRole("status")).toHaveText("2 file aggiunti alla Libreria.");
    await page.mouse.move(640, 700);
    await expect(line).toHaveCount(0, { timeout: 15000 });
    await app.close();

    // Nothing is left to offer.
    app = await start("");
    page = await app.firstWindow();
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    expect(await page.evaluate(() => window.pyxis.invoke("sources.lostImports", {}))).toEqual([]);
    await expect(page.locator(".px-lost")).toHaveCount(0);
  } finally {
    await app?.close().catch(() => undefined);
    removeTestFolder(userData);
  }
});

test("lost files set aside wait in Attività across restarts, also when one of them is gone", async () => {
  test.setTimeout(180000);
  const { userData, paths, start, app: first, page: before, letIn } = await setUp(["limiti", "serie", "derivate"]);
  let app: ElectronApplication = first;
  let closed = false;
  let db: DatabaseSync | undefined;
  try {
    await drop(before, paths);
    await letIn(["limiti"]);
    // The student agrees to close with files still to add, which counts as cut short too.
    app.on("close", () => {
      closed = true;
    });
    await app.evaluate(({ app, dialog }) => {
      dialog.showMessageBox = (async () => ({ response: 1, checkboxChecked: false })) as typeof dialog.showMessageBox;
      app.quit();
    });
    await expect.poll(() => closed).toBe(true);
    rmSync(paths[2]!);

    app = await start("");
    let page = await app.firstWindow();
    const line = page.locator(".px-lost");
    await expect(line).toContainText("Pyxis si è chiuso mentre aggiungevi 3 file: 2 non sono entrati in Libreria.");
    await line.getByRole("button", { name: "Vedi quali" }).click();
    await expect(line.getByRole("listitem").nth(1)).toHaveText("derivate.txtNon si trova più dove l'avevi scelto.");
    const button = () => page.getByRole("button", { name: /^Attività/ });
    await expect(button()).not.toHaveAccessibleName(/da sistemare/);
    await line.getByRole("button", { name: "Non ora" }).click();
    await expect(line).toHaveCount(0);
    await expect(button()).toHaveAccessibleName(/1 da sistemare/);
    await app.close();

    // Still there at the next start, from another page too, and not on the first screen.
    app = await start("");
    page = await app.firstWindow();
    await expect(button()).toHaveAccessibleName(/1 da sistemare/);
    await expect(page.locator(".px-lost")).toHaveCount(0);
    await page.getByRole("navigation", { name: "Sezioni" }).getByRole("link", { name: "Esami" }).click();
    await button().click();
    const row = page.getByRole("region", { name: "C'è bisogno di te" }).locator(".px-lost-row");
    await expect(row).toContainText("2 file non aggiunti");
    await expect(row).toContainText("Pyxis si è chiuso mentre li aggiungeva alla Libreria.");
    await expectNoAxeViolations(page, { include: [".px-lost-row"] });
    // The file still in its place goes in; the other is named, with a way to try again once it is back.
    await row.getByRole("button", { name: "Aggiungi di nuovo" }).click();
    await expect(row.getByRole("status")).toHaveText("1 file aggiunto alla Libreria. 1 file non è stato aggiunto.");
    await expect(row.getByRole("listitem")).toHaveText("derivate.txtNon si trova più dove l'avevi scelto.");
    expect(await titles(page)).toEqual(["limiti", "serie"]);
    // The student stops the sort of the two that are in: its files wait, and its job is cancelled.
    db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10_000 });
    const sort = db.prepare("SELECT state FROM jobs WHERE kind = 'library-sort'");
    await expect.poll(() => sort.get()?.["state"]).toBe("succeeded");
    db.exec("UPDATE jobs SET state = 'cancelled' WHERE kind = 'library-sort'; UPDATE sources SET subject_sort = 'waiting'");
    writeFileSync(paths[2]!, "La derivata è la pendenza della retta tangente al grafico in un punto.\n");
    await row.getByRole("button", { name: "Riprova" }).press("Enter");
    await expect(row.getByRole("status")).toHaveText("1 file aggiunto alla Libreria.");
    // Trying again looks for the new file's subject only, and leaves the sort the student stopped as it was.
    const sorted = db.prepare(
      `SELECT (SELECT group_concat(title, ', ') FROM (SELECT title FROM sources, json_each(jobs.params_json, '$.sourceIds')
         WHERE sources.id = value ORDER BY title)) AS titles FROM jobs WHERE kind = 'library-sort' ORDER BY jobs.rowid`,
    );
    await expect.poll(() => sorted.all().map((row) => row["titles"])).toEqual(["limiti, serie", "derivate"]);
    // The row would leave after 6 seconds; the keyboard is on it, so it stays until the student closes it.
    await expect(row.getByRole("button", { name: "Chiudi" })).toBeFocused();
    await page.waitForTimeout(7000);
    await expect(row.getByRole("button", { name: "Chiudi" })).toBeFocused();
    expect(await titles(page)).toEqual(["derivate", "limiti", "serie"]);
    expect(await page.evaluate(() => window.pyxis.invoke("sources.lostImports", {}))).toEqual([]);
  } finally {
    if (db?.isOpen) db.close();
    await app.close().catch(() => undefined);
    removeTestFolder(userData);
  }
});

test("files lost at two closes in a row are offered and counted once, and go in once", async () => {
  test.setTimeout(180000);
  const { userData, paths, start, app: first, page: before, letIn } = await setUp(["limiti", "serie", "derivate", "integrali"]);
  let app: ElectronApplication = first;
  try {
    await drop(before, paths);
    await letIn(["limiti"]);
    await killPyxis(app);
    // The student picks them all again, and Pyxis closes again.
    app = await start(`sources.preview=each:${join(userData, "next-file")}`);
    let page = await app.firstWindow();
    await expect(page.locator(".px-lost")).toContainText("Pyxis si è chiuso mentre aggiungevi 4 file: 3 non sono entrati in Libreria.");
    await fromChiediToExams(page);
    await toLibrary(page);
    await drop(page, paths);
    await expect.poll(() => page.evaluate(() => window.pyxis.invoke("sources.lostImports", {})).then((all) => all.length)).toBe(2);
    await killPyxis(app);

    app = await start("");
    page = await app.firstWindow();
    const line = page.locator(".px-lost");
    await expect(line).toContainText("Pyxis si è chiuso mentre aggiungevi 4 file: 3 non sono entrati in Libreria.");
    await line.getByRole("button", { name: "Vedi quali" }).click();
    await expect(line.getByRole("listitem")).toHaveText([/^serie\.txt/, /^derivate\.txt/, /^integrali\.txt/, "Già in Libreria: limiti.txt"]);
    await line.getByRole("button", { name: "Aggiungi di nuovo" }).click();
    await expect(line.getByRole("status")).toHaveText("3 file aggiunti alla Libreria.");
    expect(await titles(page)).toEqual(["derivate", "integrali", "limiti", "serie"]);
    expect(await page.evaluate(() => window.pyxis.invoke("sources.lostImports", {}))).toEqual([]);
  } finally {
    await app.close().catch(() => undefined);
    removeTestFolder(userData);
  }
});

test("files of an import set aside can be tried again and closed from the offer that had them, also once the other import is done", async () => {
  test.setTimeout(180000);
  const { userData, paths, start, app: first, page: before } = await setUp(["limiti", "serie", "derivate"]);
  let app: ElectronApplication = first;
  const onRecord = (page: Page) => page.evaluate(() => window.pyxis.invoke("sources.lostImports", {})).then((all) => all.length);
  try {
    await drop(before, paths);
    await expect.poll(() => onRecord(before)).toBe(1);
    await killPyxis(app);
    // The student sets the three aside and picks one of them again, and Pyxis closes again.
    app = await start(`sources.preview=each:${join(userData, "next-file")}`);
    let page = await app.firstWindow();
    await page.locator(".px-lost").getByRole("button", { name: "Non ora" }).click();
    await expect(page.locator(".px-lost")).toHaveCount(0);
    await fromChiediToExams(page);
    await toLibrary(page);
    await drop(page, paths.slice(0, 1));
    await expect.poll(() => onRecord(page)).toBe(2);
    await killPyxis(app);
    for (const path of paths.slice(1)) rmSync(path);

    app = await start("");
    page = await app.firstWindow();
    const line = page.locator(".px-lost");
    await line.getByRole("button", { name: "Aggiungi di nuovo" }).click();
    await expect(line.getByRole("status")).toHaveText("1 file aggiunto alla Libreria. 2 file non sono stati aggiunti.");
    // Only the import set aside is left. Its files stay here, and Attività doesn't offer them as well.
    await expect(line.getByRole("button", { name: "Riprova" })).toBeVisible();
    await expect(page.getByRole("button", { name: /^Attività.*da sistemare/ })).toHaveCount(0);
    writeFileSync(paths[1]!, "Una serie converge quando le somme parziali hanno un limite finito.\n");
    await line.getByRole("button", { name: "Riprova" }).click();
    await expect(line.getByRole("status")).toHaveText("1 file aggiunto alla Libreria. 1 file non è stato aggiunto.");
    expect(await titles(page)).toEqual(["limiti", "serie"]);
    await line.getByRole("button", { name: "Chiudi" }).click();
    await expect(line).toHaveCount(0);
    await expect.poll(() => onRecord(page)).toBe(0);
  } finally {
    await app.close().catch(() => undefined);
    removeTestFolder(userData);
  }
});
