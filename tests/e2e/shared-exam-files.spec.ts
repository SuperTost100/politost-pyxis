import { expect, test, type ElectronApplication, type Locator, type Page } from "@playwright/test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { docxOf } from "../../src/core/sources/test-office";
import { launchPyxis } from "./app-under-test";
import { expectNoAxeViolations } from "./axe";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams } from "./doors";
import { importPickedSource } from "./picked-source";
import { seedPlan, seedSubjects } from "./seed";
import { animationsSettled, clickSettled } from "./settled";
import { SHOTS, saveShot } from "./shots";

// Two things a student meets after opening a classmate's exam: files that didn't come or are still to be read (#671), and
// files that only this exam has (#672). One classmate's exam, made in the app itself, serves both.

const paragraph = (n: number) =>
  `Paragrafo ${n}. Il lavoro di una forza costante lungo uno spostamento rettilineo è il prodotto dello spostamento per la componente della forza nella sua direzione, ed è uno scalare. Se la forza varia lungo la traiettoria, si divide il percorso in tratti così brevi da poterla considerare costante e si sommano i contributi.`;
const HANDOUT = Array.from({ length: 60 }, (_, n) => paragraph(n + 1));
const NOTES = "Prima esperienza. Il periodo di un pendolo si misura su venti oscillazioni.\n\nOgni misura va scritta con la sua incertezza.";
const FILES = { disp: "Dispensa di meccanica.docx", eserc: "Esercizi svolti.docx", lab: "Appunti di laboratorio.txt" };

let folder: string;
/** The exam as the classmate sends it, without its files, and with the ones named in `along`. */
let exam: (along: Array<keyof typeof FILES>) => string;
const at = (name: keyof typeof FILES) => join(folder, FILES[name]);

const invokePlans = (page: Page) => page.evaluate(() => window.pyxis.invoke("plans.list", {}));

test.beforeAll(async () => {
  test.setTimeout(120_000);
  folder = mkdtempSync(join(tmpdir(), "pyxis-classmate-files-"));
  writeFileSync(at("disp"), docxOf(HANDOUT));
  writeFileSync(at("lab"), NOTES);
  writeFileSync(at("eserc"), docxOf(Array.from({ length: 40 }, (_, n) => `Esercizio ${n + 1}. ${paragraph(n + 1)}`)));
  const userData = mkdtempSync(join(tmpdir(), "pyxis-classmate-"));
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    const ids: string[] = [];
    for (const name of ["disp", "eserc", "lab"] as const) {
      const { sourceId } = await importPickedSource(page, app, at(name));
      ids.push(sourceId);
      await expect
        .poll(() => page.evaluate(async (id) => (await window.pyxis.invoke("sources.panel", { sourceId: id }))?.status, sourceId), { timeout: 30_000 })
        .toBe("ready");
    }
    const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"));
    seedPlan(db, { id: "fisica", title: "Fisica 1", topics: [{ id: "lavoro", title: "Lavoro ed energia" }], sourceIds: ids });
    const passages = (id: string) => db.prepare("SELECT id FROM passages WHERE source_id = ? ORDER BY rowid").all(id).map((row) => row["id"]);
    const cite = db.prepare("INSERT INTO topic_passages(topic_id, passage_id) VALUES('lavoro', ?)");
    const handout = passages(ids[0]!) as string[];
    // Two that touch, and two further on with text left out before each.
    expect(handout.length).toBeGreaterThan(9);
    for (const index of [0, 1, 5, 8]) cite.run(handout[index]!);
    cite.run((passages(ids[1]!) as string[])[2]!);
    db.close();
    const file = (embed: boolean) => page.evaluate((embed) => window.pyxis.invoke("plans.export", { planId: "fisica", embed }), embed);
    const [bare, full] = [await file(false), await file(true)];
    exam = (along) =>
      JSON.stringify({
        ...bare,
        sources: bare.sources!.map((source) =>
          along.some((name) => FILES[name].startsWith(source.title)) ? { ...source, data: full.sources!.find((one) => one.id === source.id)!.data } : source,
        ),
      });
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});
test.afterAll(() => rmSync(folder, { recursive: true, force: true }));

/** Opens a new profile and adds the classmate's exam to it. */
async function open(along: Array<keyof typeof FILES>, env: Record<string, string> = {}) {
  const userData = mkdtempSync(join(tmpdir(), "pyxis-shared-exam-"));
  const app = await launchPyxis({ userData, env });
  const page = await app.firstWindow();
  // Wide enough for the reader beside the list: Windows runners open the window at 1024px, where it covers the list.
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByRole("button", { name: "Salta" }).click();
  await fromChiediToExams(page);
  const planId = await page.evaluate(async (file) => (await window.pyxis.invoke("plans.import", JSON.parse(file))).planId, exam(along));
  const db = () => new DatabaseSync(join(userData, "workspace", "pyxis.db"));
  const close = async () => {
    await app.close();
    removeTestFolder(userData);
  };
  await toMaterial(page, planId);
  return { app, page, planId, db, close };
}
async function toMaterial(page: Page, planId: string) {
  await page.evaluate((id) => {
    location.hash = `/plans/${id}/sources`;
  }, planId);
  await expect(page.getByRole("heading", { level: 1, name: /^(Materiale|Material)$/ })).toBeVisible();
}
const pick = (app: ElectronApplication, path: string) =>
  app.evaluate(({ dialog }, selected) => {
    delete process.env.PYXIS_E2E_FILE;
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [selected] });
  }, path);
const rowOf = (page: Page, name: string) => page.locator(".px-source-row", { hasText: name });
const reader = (page: Page) => page.locator("aside.source-panel");
const labels = (page: Page) => page.getByRole("menuitem").allInnerTexts();

/** Both ways to the same actions: the three dots and a right-click. */
async function sameMenu(page: Page, row: Locator, expected: string[]) {
  await row.locator('[aria-haspopup="menu"]').click();
  await expect(page.getByRole("menuitem").first()).toBeVisible();
  expect(await labels(page)).toEqual(expected);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menuitem")).toHaveCount(0);
  await row.click({ button: "right", position: { x: 200, y: 30 } });
  await expect(page.getByRole("menuitem").first()).toBeVisible();
  expect(await labels(page)).toEqual(expected);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menuitem")).toHaveCount(0);
}

/** Pictures of the page for review: both themes, wide and narrow. */
async function shoot(page: Page, name: string, widths = [1280, 640]) {
  if (!SHOTS) return;
  for (const width of widths)
    for (const theme of ["dark", "light"] as const) {
      await page.setViewportSize({ width, height: 800 });
      await page.evaluate((source) => window.pyxis.setAppearance(source), theme);
      await animationsSettled(page);
      await saveShot(page, `${name}-${width}-${theme}.png`);
    }
  await page.setViewportSize({ width: 1280, height: 800 });
}

test("each row and the reader say which file didn't come and which is still to be read", async () => {
  test.setTimeout(120_000);
  // No local job runs, so the file that came stays in the queue.
  const { app, page, planId, db, close } = await open(["eserc"], { PYXIS_E2E_LOCAL_JOBS: "0" });
  try {
    const [disp, eserc, lab] = [rowOf(page, "Dispensa di meccanica"), rowOf(page, "Esercizi svolti"), rowOf(page, "Appunti di laboratorio")];
    await expect(disp).toContainText("File non arrivato");
    await expect(disp).toContainText("Solo i brani citati");
    await expect(lab).toContainText("Nessun brano citato");
    await expect(lab).toContainText("File non arrivato");
    await expect(eserc).toContainText("In attesa");
    await expect(eserc).toContainText("Word · per ora solo il brano citato");
    await expect(page.locator(".px-exam-sub")).not.toContainText("Pronta");
    await expect(page.locator(".px-exam-sub")).not.toContainText("Estratto");
    await sameMenu(page, disp, ["Aggiungi il file…", "Dettagli della fonte", "Rimuovi dall'esame"]);
    await sameMenu(page, eserc, ["Dettagli della fonte", "Aggiungi alla Libreria", "Rimuovi dall'esame"]);
    await expectNoAxeViolations(page);
    await shoot(page, "list");

    // A file that isn't the one the exam was made from: the row says so and offers another try.
    await pick(app, at("lab"));
    await disp.locator('[aria-haspopup="menu"]').click();
    await clickSettled(page, page.getByRole("menuitem", { name: "Aggiungi il file…" }));
    await expect(disp.getByRole("alert")).toContainText("Non è il file da cui è stato creato l'esame.");
    await expect(disp).toContainText("File non arrivato");
    await expectNoAxeViolations(page);
    await shoot(page, "wrong-file");

    // Nothing cited and no file: the panel says it and offers the file.
    await lab.getByRole("button", { name: "Appunti di laboratorio", exact: true }).click();
    await expect(reader(page).getByRole("heading", { name: "Questo file non è arrivato con l'esame" })).toBeVisible();
    await expect(reader(page).getByRole("button", { name: "Aggiungi il file…" })).toBeVisible();
    await animationsSettled(page);
    await expectNoAxeViolations(page);
    await shoot(page, "reader-nothing-cited");

    // A citation far down the text: the line over it is in view, and stays there however the text scrolls.
    const passages = db();
    const cited = passages
      .prepare("SELECT p.id, p.text FROM topic_passages tp JOIN passages p ON p.id = tp.passage_id JOIN sources s ON s.id = p.source_id WHERE s.title LIKE 'Dispensa%' ORDER BY p.rowid")
      .all() as Array<{ id: string; text: string }>;
    passages.close();
    await page.evaluate((passageId) => window.dispatchEvent(new CustomEvent("pyxis:source-viewer", { detail: { passageId } })), cited.at(-1)!.id);
    const line = reader(page).getByText("Questo file non è arrivato con l'esame: ne hai solo i brani che l'esame cita.");
    await expect(reader(page).locator(".is-current")).toBeInViewport();
    await expect(line).toBeInViewport({ ratio: 1 });
    const text = reader(page).locator(".source-view-page");
    expect(await text.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
    await text.evaluate((node) => node.scrollTo(0, node.scrollHeight));
    await expect(line).toBeInViewport({ ratio: 1 });
    // The two passages that touch are one text; the file goes on without the exam before each of the others.
    await expect(reader(page).locator(".source-gap")).toHaveCount(2);
    await animationsSettled(page);
    await expectNoAxeViolations(page);
    await reader(page).locator(".source-gap").last().evaluate((node) => node.scrollIntoView({ block: "center" }));
    await shoot(page, "reader-passages");

    await eserc.getByRole("button", { name: "Esercizi svolti", exact: true }).click();
    await expect(reader(page)).toContainText("Sto leggendo il resto del file: per ora vedi solo il brano che l'esame cita.");
    await expect(reader(page)).toContainText("Esercizio");
    await animationsSettled(page);
    await expectNoAxeViolations(page);
    await shoot(page, "reader-waiting");
    await page.keyboard.press("Escape");

    // The details of a file that didn't come offer nothing that needs the file.
    await disp.locator('[aria-haspopup="menu"]').click();
    await clickSettled(page, page.getByRole("menuitem", { name: "Dettagli della fonte" }));
    const details = page.getByRole("dialog", { name: "Dispensa di meccanica" });
    await expect(details).toContainText("File non arrivato");
    await expect(details.getByRole("button", { name: "Aggiungi alla Libreria" })).toHaveCount(0);
    await animationsSettled(page);
    await shoot(page, "details-missing", [1280]);
    await details.getByRole("button", { name: "Chiudi" }).click();

    // The exam's settings tell the same.
    await page.evaluate((id) => {
      location.hash = `/plans/${id}/settings`;
    }, planId);
    await expect(page.locator(".px-set-sources")).toContainText("Solo i brani citati");
    await expect(page.locator(".px-set-sources")).toContainText("File non arrivato");
    await expect(page.locator(".px-set-sources")).toContainText("In attesa");
  } finally {
    await close();
  }
});

test("adding the file from the reader brings its whole text around the paragraph being read", async () => {
  test.setTimeout(120_000);
  const { app, page, db, close } = await open([]);
  try {
    const passages = db();
    const cited = passages
      .prepare("SELECT p.id FROM topic_passages tp JOIN passages p ON p.id = tp.passage_id JOIN sources s ON s.id = p.source_id WHERE s.title LIKE 'Dispensa%' ORDER BY p.rowid")
      .all() as Array<{ id: string }>;
    passages.close();
    await page.evaluate((passageId) => window.dispatchEvent(new CustomEvent("pyxis:source-viewer", { detail: { passageId } })), cited[2]!.id);
    const marked = reader(page).locator(".is-current");
    await expect(marked).toBeInViewport();
    await animationsSettled(page);
    const words = (await marked.innerText()).slice(0, 60);
    const top = () => marked.evaluate((node) => node.getBoundingClientRect().top);
    const before = await top();
    await pick(app, at("disp"));
    // Where the cited paragraph is in each frame as it is painted, and how much of the text is drawn when it arrives. An
    // intersection entry is made at the end of a frame, after the scroll is set, so it never sees a place that isn't shown.
    await marked.evaluate((node) => {
      const seen = { moved: 0, frames: 0, arrived: 0, stop: false };
      (window as unknown as { seen: typeof seen }).seen = seen;
      const start = node.getBoundingClientRect().top;
      const scroller = document.querySelector(".source-view-page")!;
      const next = () =>
        requestAnimationFrame(() => {
          const observer = new IntersectionObserver((entries) => {
            observer.disconnect();
            const at = entries[0]!;
            if (at.boundingClientRect.height > 0) {
              seen.moved = Math.max(seen.moved, Math.abs(at.boundingClientRect.top - start));
              seen.frames += 1;
            }
            if (!seen.arrived && !scroller.querySelector(".source-gap")) seen.arrived = scroller.querySelector(".source-viewer-chapter")!.textContent!.length;
            if (!seen.stop) next();
          });
          observer.observe(scroller.querySelector(".is-current")!);
        });
      next();
    });
    await reader(page).getByRole("button", { name: "Aggiungi il file", exact: true }).click();
    await expect(reader(page).locator(".source-fixed-note-line")).toHaveCount(0, { timeout: 30_000 });
    await expect(reader(page)).toContainText("Paragrafo 1.");
    await expect(reader(page)).toContainText("Paragrafo 60.");
    await expect(reader(page).locator(".source-viewer-chapter:not([aria-busy])")).toHaveCount(1);
    await expect(reader(page).locator(".source-gap")).toHaveCount(0);
    await expect(marked).toHaveCount(1);
    expect((await marked.innerText()).slice(0, 60)).toBe(words);
    await animationsSettled(page);
    expect(Math.abs((await top()) - before)).toBeLessThan(3);
    const { seen, whole } = await page.evaluate(() => {
      const { seen } = window as unknown as { seen: { moved: number; frames: number; arrived: number; stop: boolean } };
      seen.stop = true;
      return { seen, whole: document.querySelector(".source-viewer-chapter")!.textContent!.length };
    });
    // It never moved on the way, and the text came a little at a time, from what was being read.
    expect(seen.frames).toBeGreaterThan(5);
    expect(seen.moved).toBeLessThan(3);
    expect(seen.arrived).toBeGreaterThan(0);
    expect(seen.arrived).toBeLessThan(whole * 0.8);
    await expect(reader(page).locator(".source-view-page")).toBeFocused();
    await shoot(page, "reader-whole");
    await expect(rowOf(page, "Dispensa di meccanica")).toContainText("Pronta");
    await expect(rowOf(page, "Dispensa di meccanica")).toContainText("solo in questo esame");

    // The one the exam doesn't cite, added from the empty panel.
    await rowOf(page, "Appunti di laboratorio").getByRole("button", { name: "Appunti di laboratorio", exact: true }).click();
    await pick(app, at("lab"));
    await reader(page).getByRole("button", { name: "Aggiungi il file…" }).click();
    await expect(reader(page)).toContainText("Ogni misura va scritta con la sua incertezza.", { timeout: 30_000 });
    await expect(reader(page).locator(".source-view-page")).toBeFocused();
    await expect(rowOf(page, "Appunti di laboratorio")).toContainText("Pronta");
  } finally {
    await close();
  }
});

const inLibrary = (page: Page) => page.evaluate(async () => (await window.pyxis.invoke("sources.list", {})).map((source) => source.title).sort());

test("a file only the exam has goes into the Library from its menu and its details, and stays when the exam is deleted", async () => {
  test.setTimeout(150_000);
  const { app, page, planId, db, close } = await open(["disp", "eserc", "lab"]);
  try {
    const names = ["Appunti di laboratorio", "Dispensa di meccanica", "Esercizi svolti"];
    const [lab, disp, eserc] = names.map((name) => rowOf(page, name)) as [Locator, Locator, Locator];
    for (const row of [lab, disp, eserc]) await expect(row).toContainText("solo in questo esame", { timeout: 30_000 });
    for (const row of [lab, disp, eserc]) await expect(row).toContainText("Pronta", { timeout: 30_000 });
    const seeded = db();
    seedSubjects(seeded, [{ id: "fisica", name: "Fisica" }]);
    seeded.prepare("UPDATE plans SET subject_id = 'fisica' WHERE id = ?").run(planId);
    seeded.close();
    expect(await inLibrary(page)).toEqual([]);
    await sameMenu(page, disp, ["Dettagli della fonte", "Aggiungi alla Libreria", "Rimuovi dall'esame"]);

    await disp.locator('[aria-haspopup="menu"]').click();
    await clickSettled(page, page.getByRole("menuitem", { name: "Aggiungi alla Libreria" }));
    await expect(disp.getByRole("status")).toContainText("Aggiunta alla Libreria, in Fisica");
    await expect(disp).not.toContainText("solo in questo esame");
    expect(await inLibrary(page)).toEqual(["Dispensa di meccanica"]);
    const undo = disp.getByRole("button", { name: "Annulla" });
    await undo.focus();
    await animationsSettled(page);
    await expectNoAxeViolations(page);
    await shoot(page, "added");
    await page.keyboard.press("Enter");
    // The same link, still with the focus, puts it back.
    await expect(disp.getByRole("status")).toContainText("Tolta dalla Libreria");
    await expect(disp.getByRole("button", { name: "Ripristina" })).toBeFocused();
    await expect.poll(() => inLibrary(page)).toEqual([]);
    await shoot(page, "undone", [1280]);
    await page.keyboard.press("Enter");
    await expect(disp.getByRole("status")).toContainText("Aggiunta alla Libreria");
    await expect.poll(() => inLibrary(page)).toEqual(["Dispensa di meccanica"]);
    await sameMenu(page, disp, ["Dettagli della fonte", "Rimuovi dall'esame"]);

    // From the details, with the way back.
    await eserc.locator('[aria-haspopup="menu"]').click();
    await clickSettled(page, page.getByRole("menuitem", { name: "Dettagli della fonte" }));
    const details = page.getByRole("dialog", { name: "Esercizi svolti" });
    await animationsSettled(page);
    await shoot(page, "details", [1280]);
    await details.getByRole("button", { name: "Aggiungi alla Libreria" }).click();
    await expect(details).toContainText("Aggiunta alla Libreria, in Fisica");
    await expect(details.getByRole("button", { name: "Annulla" })).toBeFocused();
    await animationsSettled(page);
    await expectNoAxeViolations(page);
    await shoot(page, "details-added", [1280]);
    await page.keyboard.press("Enter");
    await expect(details.getByRole("button", { name: "Aggiungi alla Libreria" })).toBeFocused();
    await expect.poll(() => inLibrary(page)).toEqual(["Dispensa di meccanica"]);
    // The focus follows on a slow computer too, where the button and the note are drawn later.
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 12 });
    for (let round = 0; round < 3; round += 1) {
      await page.keyboard.press("Enter");
      await expect(details.getByRole("button", { name: "Annulla" })).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(details.getByRole("button", { name: "Aggiungi alla Libreria" })).toBeFocused();
    }
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
    await cdp.detach();
    await expect.poll(() => inLibrary(page)).toEqual(["Dispensa di meccanica"]);
    await details.getByRole("button", { name: "Chiudi" }).click();

    // The Library has these notes already: the exam goes on with that copy, and there is no second one.
    const own = await page.evaluate(async (id) => (await window.pyxis.invoke("plans.read", { planId: id }))!.sources.map((source) => source.id), planId);
    const { sourceId } = await importPickedSource(page, app, at("lab"));
    if (!own.includes(sourceId)) {
      await expect.poll(async () => (await page.evaluate(async (id) => (await window.pyxis.invoke("sources.panel", { sourceId: id }))?.status, sourceId)), { timeout: 30_000 }).toBe("ready");
      await page.reload();
      await expect(lab).not.toContainText("solo in questo esame");
      await lab.locator('[aria-haspopup="menu"]').click();
      await clickSettled(page, page.getByRole("menuitem", { name: "Aggiungi alla Libreria" }));
      await expect(lab.getByRole("status")).toContainText("Era già in Libreria: l'esame ora usa quella copia.");
      await expect(lab.locator('[aria-haspopup="menu"]')).toBeFocused();
      await shoot(page, "already", [1280]);
    }
    expect(await inLibrary(page)).toEqual(["Appunti di laboratorio", "Dispensa di meccanica"]);

    // One file is left that only this exam has. The box to keep it is ticked, and the focus is on Annulla.
    await page.evaluate((id) => {
      location.hash = `/plans/${id}/settings`;
    }, planId);
    const remove = page.getByRole("button", { name: /^Elimina l'esame/ });
    await remove.click();
    const dialog = page.getByRole("dialog", { name: "Eliminare «Fisica 1»?" });
    const keep = dialog.getByRole("checkbox", { name: "Tieni nella Libreria il file che hai solo in questo esame" });
    await expect(keep).toBeChecked();
    await expect(dialog.getByRole("button", { name: "Annulla" })).toBeFocused();
    const goes = dialog.getByText("1 file che hai solo in questo esame", { exact: true });
    await expect(goes).toBeHidden();
    await animationsSettled(page);
    await expectNoAxeViolations(page, { include: ["dialog"] });
    await shoot(page, "delete");
    await keep.uncheck();
    await expect(goes).toBeVisible();
    await animationsSettled(page);
    await shoot(page, "delete-unticked", [1280]);
    await keep.check();
    await dialog.getByRole("button", { name: "Elimina l'esame", exact: true }).click();
    await expect.poll(async () => (await invokePlans(page)).length).toBe(0);
    expect(await inLibrary(page)).toEqual(names);
    await page.evaluate(() => {
      location.hash = "/exams/library";
    });
    await expect(page.getByText("Esercizi svolti")).toBeVisible();
  } finally {
    await close();
  }
});

test("without the tick the files go with the exam, and an exam with no such files asks nothing about them", async () => {
  test.setTimeout(120_000);
  const { page, planId, close } = await open(["disp", "lab"]);
  try {
    await expect(rowOf(page, "Dispensa di meccanica")).toContainText("Pronta", { timeout: 30_000 });
    await expect(rowOf(page, "Appunti di laboratorio")).toContainText("Pronta", { timeout: 30_000 });
    const ask = async () => {
      await page.evaluate((id) => {
        location.hash = `/plans/${id}/settings`;
      }, planId);
      await page.getByRole("button", { name: /^Elimina l'esame/ }).click();
      return page.getByRole("dialog", { name: "Eliminare «Fisica 1»?" });
    };
    let dialog = await ask();
    // The file that didn't come has nothing to keep, so it isn't counted.
    const keep = dialog.getByRole("checkbox", { name: "Tieni nella Libreria i 2 file che hai solo in questo esame" });
    await expect(keep).toBeChecked();
    await dialog.getByRole("button", { name: "Annulla" }).click();
    await expect(dialog).toHaveCount(0);

    // An exam with only files that didn't come.
    const other = await page.evaluate(async (file) => (await window.pyxis.invoke("plans.import", JSON.parse(file))).planId, exam([]).replace("Fisica 1", "Fisica 2"));
    await page.evaluate((id) => {
      location.hash = `/plans/${id}/settings`;
    }, other);
    await page.getByRole("button", { name: /^Elimina l'esame/ }).click();
    const second = page.getByRole("dialog", { name: "Eliminare «Fisica 2»?" });
    await expect(second).toBeVisible();
    await expect(second.getByRole("checkbox")).toHaveCount(0);
    await second.getByRole("button", { name: "Annulla" }).click();
    await expect(second).toHaveCount(0);

    dialog = await ask();
    await dialog.getByRole("checkbox").uncheck();
    await dialog.getByRole("button", { name: "Elimina l'esame", exact: true }).click();
    await expect.poll(async () => (await invokePlans(page)).length).toBe(1);
    expect(await inLibrary(page)).toEqual([]);
  } finally {
    await close();
  }
});

test("the reader says why a file picked from its menu wasn't taken, and drops it once the file is here", async () => {
  test.setTimeout(120_000);
  // No local job runs, so a file that is taken stays in the queue and its line stays up.
  const { app, page, close } = await open([], { PYXIS_E2E_LOCAL_JOBS: "0" });
  try {
    const [disp, eserc] = [rowOf(page, "Dispensa di meccanica"), rowOf(page, "Esercizi svolti")];
    const line = reader(page).locator(".source-fixed-note-line");
    const fromMenu = async (of: Locator) => {
      // The menu chosen from before is gone, so there is one «Aggiungi il file…» to click.
      await expect(page.getByRole("menuitem")).toHaveCount(0);
      await of.locator('[aria-haspopup="menu"]').click();
      await clickSettled(page, page.getByRole("menuitem", { name: "Aggiungi il file…" }));
    };
    const readerHead = reader(page).locator(".source-viewer-row");

    await disp.getByRole("button", { name: "Dispensa di meccanica", exact: true }).click();
    await expect(line).toContainText("Questo file non è arrivato con l'esame");
    await pick(app, at("lab"));
    await fromMenu(readerHead);
    await expect(line).toContainText("Non è il file da cui è stato creato l'esame.");
    // Given from the row instead, beside the reader: the line is about the reading now.
    await pick(app, at("disp"));
    await fromMenu(disp);
    await expect(line).toContainText("Sto leggendo il resto del file");
    await expect(line).not.toContainText("Non è il file");

    // Wrong from the line's own link, then right from the reader's menu.
    await eserc.getByRole("button", { name: "Esercizi svolti", exact: true }).click();
    await expect(reader(page).getByRole("heading", { name: "Esercizi svolti" })).toBeVisible();
    await pick(app, at("lab"));
    await reader(page).getByRole("button", { name: "Aggiungi il file", exact: true }).click();
    await expect(line).toContainText("Non è il file da cui è stato creato l'esame.");
    await pick(app, at("eserc"));
    await fromMenu(readerHead);
    await expect(line).toContainText("Sto leggendo il resto del file");
    await expect(line).not.toContainText("Non è il file");
  } finally {
    await close();
  }
});

test("a file asked for while the reader is still opening it goes to that file, not to the one shown before", async () => {
  // The reader's own request is answered only when this file exists.
  const release = join(folder, "answer-reader");
  writeFileSync(release, "");
  const { app, page, close } = await open([], { PYXIS_E2E_LOCAL_JOBS: "0", PYXIS_E2E_READ_DELAY: `sources.panel=until:${release}` });
  try {
    const [disp, eserc] = [rowOf(page, "Dispensa di meccanica"), rowOf(page, "Esercizi svolti")];
    await disp.getByRole("button", { name: "Dispensa di meccanica", exact: true }).click();
    await expect(reader(page).locator(".source-fixed-note-line")).toContainText("Questo file non è arrivato con l'esame");
    rmSync(release);
    await eserc.getByRole("button", { name: "Esercizi svolti", exact: true }).click();
    await expect(reader(page).locator(".source-fixed-note-line")).toHaveCount(0);
    await pick(app, at("eserc"));
    await reader(page).locator('.source-viewer-row [aria-haspopup="menu"]').click();
    await clickSettled(page, page.getByRole("menuitem", { name: "Aggiungi il file…" }));
    await expect(eserc).not.toContainText("File non arrivato");
    await expect(disp).toContainText("File non arrivato");
    await expect(page.getByText("Non è il file da cui è stato creato l'esame.")).toHaveCount(0);
  } finally {
    writeFileSync(release, "");
    await close();
  }
});

test("a file that reaches the Library after the student has moved on changes neither the panel nor the reader", async () => {
  test.setTimeout(150_000);
  // Putting a file into the Library is answered only when this file exists, so the test moves on first.
  const release = join(folder, "answer-to-library");
  const { app, page, planId, close } = await open(["disp", "eserc", "lab"], { PYXIS_E2E_READ_DELAY: `plans.toLibrary=until:${release}` });
  try {
    const [lab, disp, eserc] = ["Appunti di laboratorio", "Dispensa di meccanica", "Esercizi svolti"].map((name) => rowOf(page, name)) as [Locator, Locator, Locator];
    for (const row of [lab, disp, eserc]) await expect(row).toContainText("Pronta", { timeout: 30_000 });
    const ofExam = () => page.evaluate(async (id) => (await window.pyxis.invoke("plans.read", { planId: id }))!.sources.map((source) => source.id), planId);
    // Two of them are in the Library already, so adding them merges the exam's copy into the Library's.
    const own = await ofExam();
    for (const name of ["lab", "eserc"] as const) {
      const { sourceId } = await importPickedSource(page, app, at(name));
      expect(own).not.toContain(sourceId);
      await expect
        .poll(() => page.evaluate(async (id) => (await window.pyxis.invoke("sources.panel", { sourceId: id }))?.status, sourceId), { timeout: 30_000 })
        .toBe("ready");
    }
    await page.reload();
    await expect(lab).not.toContainText("solo in questo esame");
    const answer = async (done: () => Promise<void>) => {
      writeFileSync(release, "");
      await done();
      // What the reply does next in the window, after the lists are read again.
      await page.waitForTimeout(500);
      rmSync(release);
    };
    /** Waits until the exam no longer has its own copy of that file. */
    const merged = (copy: string) => async () => void (await expect.poll(ofExam).not.toContain(copy));
    const idOf = (row: Locator) => row.getAttribute("data-source-id") as Promise<string>;
    const detailsOf = async (row: Locator, name: string) => {
      await row.locator('[aria-haspopup="menu"]').click();
      await clickSettled(page, page.getByRole("menuitem", { name: "Dettagli della fonte" }));
      return page.getByRole("dialog", { name });
    };

    // The details of one file, closed before the answer, and another's opened.
    let details = await detailsOf(disp, "Dispensa di meccanica");
    await details.getByRole("button", { name: "Aggiungi alla Libreria" }).click();
    await details.getByRole("button", { name: "Chiudi" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    details = await detailsOf(eserc, "Esercizi svolti");
    await expect(details.getByRole("button", { name: "Aggiungi alla Libreria" })).toBeVisible();
    await answer(async () => void (await expect(disp).not.toContainText("solo in questo esame")));
    await expect(details).not.toContainText("Aggiunta alla Libreria");
    await expect(details.getByRole("button", { name: "Aggiungi alla Libreria" })).toBeVisible();
    await details.getByRole("button", { name: "Chiudi" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);

    // A merge answered after the details are closed: they stay closed.
    details = await detailsOf(lab, "Appunti di laboratorio");
    const labCopy = await idOf(lab);
    await details.getByRole("button", { name: "Aggiungi alla Libreria" }).click();
    await details.getByRole("button", { name: "Chiudi" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await answer(merged(labCopy));
    await expect(page.getByRole("dialog")).toHaveCount(0);

    // A merge asked from the reader, which shows another file when the answer comes.
    const esercCopy = await idOf(eserc);
    await eserc.getByRole("button", { name: "Esercizi svolti", exact: true }).click();
    await reader(page).locator('.source-viewer-row [aria-haspopup="menu"]').click();
    await clickSettled(page, page.getByRole("menuitem", { name: "Aggiungi alla Libreria" }));
    await disp.getByRole("button", { name: "Dispensa di meccanica", exact: true }).click();
    const title = reader(page).locator(".source-viewer-title");
    await expect(title).toContainText("Dispensa di meccanica");
    // Taken out of the exam meanwhile: the question stays open until the merge is over, and then what it became goes.
    await expect(page.getByRole("menuitem")).toHaveCount(0);
    await eserc.locator('[aria-haspopup="menu"]').click();
    await clickSettled(page, page.getByRole("menuitem", { name: "Rimuovi dall'esame" }));
    const question = page.getByRole("dialog");
    await question.getByRole("button", { name: "Rimuovi dall'esame" }).click();
    await page.waitForTimeout(300);
    await expect(question).toBeVisible();
    await answer(merged(esercCopy));
    await expect(question).toHaveCount(0);
    await expect(eserc).toHaveCount(0);
    await expect.poll(async () => (await ofExam()).length).toBe(2);
    await expect(title).toContainText("Dispensa di meccanica");
  } finally {
    await close();
  }
});

/** A paragraph long enough to be stored in several passages. */
const LONG = Array.from({ length: 40 }, (_, n) => `Frase ${n + 1}: il lavoro di una forza costante lungo uno spostamento è uno scalare.`).join(" ");

test("a paragraph cited from its middle keeps the words being read in place when the rest of it arrives", async () => {
  test.setTimeout(150_000);
  const made = mkdtempSync(join(tmpdir(), "pyxis-long-paragraph-"));
  const file = join(made, "Capitolo lungo.docx");
  writeFileSync(file, docxOf([...HANDOUT.slice(0, 6), LONG, ...HANDOUT.slice(6, 12)]));
  let shared: string;
  const maker = await launchPyxis({ userData: join(made, "maker") });
  try {
    const page = await maker.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    const { sourceId } = await importPickedSource(page, maker, file);
    await expect
      .poll(() => page.evaluate(async (id) => (await window.pyxis.invoke("sources.panel", { sourceId: id }))?.status, sourceId), { timeout: 30_000 })
      .toBe("ready");
    const db = new DatabaseSync(join(made, "maker", "workspace", "pyxis.db"));
    seedPlan(db, { id: "lungo", title: "Paragrafo lungo", topics: [{ id: "t", title: "Lavoro" }], sourceIds: [sourceId] });
    const passage = db.prepare("SELECT id, text FROM passages WHERE source_id = ? AND text LIKE '%Frase 20:%'").get(sourceId) as { id: string; text: string };
    // The premise: what the exam cites starts partway through the paragraph.
    expect(passage.text).toMatch(/^(?!Frase 1:)/);
    expect(passage.text).not.toContain("Paragrafo");
    db.prepare("INSERT INTO topic_passages(topic_id, passage_id) VALUES('t', ?)").run(passage.id);
    db.close();
    shared = JSON.stringify(await page.evaluate(() => window.pyxis.invoke("plans.export", { planId: "lungo", embed: false })));
  } finally {
    await maker.close();
  }
  const app = await launchPyxis({ userData: join(made, "taker") });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    const planId = await page.evaluate(async (json) => (await window.pyxis.invoke("plans.import", JSON.parse(json))).planId, shared);
    const db = new DatabaseSync(join(made, "taker", "workspace", "pyxis.db"));
    const cited = (db.prepare("SELECT p.id FROM topic_passages tp JOIN passages p ON p.id = tp.passage_id").get() as { id: string }).id;
    db.close();
    await toMaterial(page, planId);
    await page.evaluate((passageId) => window.dispatchEvent(new CustomEvent("pyxis:source-viewer", { detail: { passageId } })), cited);
    const marked = reader(page).locator(".is-current");
    await expect(marked).toBeInViewport();
    await animationsSettled(page);
    const words = (await marked.locator("p").first().innerText()).slice(0, 40);
    expect(words).not.toContain("Frase 1:");
    /** Where on the screen those words are, wherever in their paragraph. */
    const top = () =>
      marked.locator("p").first().evaluate((block, words) => {
        const node = block.firstChild!;
        const from = node.textContent!.indexOf(words);
        const range = document.createRange();
        range.setStart(node, from);
        range.setEnd(node, from + words.length);
        return range.getBoundingClientRect().top;
      }, words);
    const before = await top();
    await pick(app, file);
    await reader(page).getByRole("button", { name: "Aggiungi il file", exact: true }).click();
    await expect(reader(page).locator(".source-fixed-note-line")).toHaveCount(0, { timeout: 30_000 });
    await expect(reader(page).locator(".source-viewer-chapter:not([aria-busy])")).toContainText("Frase 1:");
    await animationsSettled(page);
    expect(Math.abs((await top()) - before)).toBeLessThan(3);
  } finally {
    await app.close();
    removeTestFolder(made);
  }
});
