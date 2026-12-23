import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchPyxis, setUp } from "./app-under-test";
import { expectNoAxeViolations } from "./axe";
import { booksSite } from "./books-site";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams, toLibrary } from "./doors";
import { animationsSettled, clickSettled } from "./settled";
import { saveShot } from "./shots";

function seed(userData: string) {
  const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10_000 });
  try {
    const subject = db.prepare("INSERT INTO subjects (id, name, position, created_at) VALUES (?, ?, ?, 1)");
    subject.run("fis", "Fisica 1", 0);
    subject.run("ana", "Analisi 2", 1);
    subject.run("vuota", "Chimica", 2);
    const source = db.prepare(
      "INSERT INTO sources (id, subject_id, kind, title, status, library, created_at, updated_at) VALUES (?, ?, 'pdf', ?, 'ready', 1, ?, 1)",
    );
    source.run("fis-notes", "fis", "Appunti di fisica", 1);
    source.run("ana-notes", "ana", "Appunti di analisi", 2);
  } finally {
    db.close();
  }
}

type Started = { app: ElectronApplication; page: Page; userData: string; site: string };

async function start(env: Record<string, string | undefined> = {}, withSite = true): Promise<Started> {
  const userData = mkdtempSync(join(tmpdir(), "pyxis-library-books-"));
  const site = booksSite();
  const app = await launchPyxis({ userData, env: { PYXIS_E2E_BOOKS: withSite ? site : undefined, ...env } });
  return setUp(app, userData, async () => {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    seed(userData);
    await toLibrary(page);
    await page.reload();
    return { app, page, userData, site };
  });
}
async function finish({ app, userData, site }: Started) {
  await app.close();
  removeTestFolder(userData);
  rmSync(site, { recursive: true, force: true });
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const shelf = (page: Page, subject: string) =>
  page.getByRole("region", { name: new RegExp(`^${escaped(subject)} (\\d+ (file|files)|nessun file|no files)$`) });
const offer = (page: Page, subject = "Fisica 1") =>
  shelf(page, subject).getByRole("group", { name: "C'è un libro PoliTost per questa materia" });
const reader = (page: Page, title: string) => page.getByRole("complementary", { name: title });
const books = (page: Page) =>
  page.evaluate(() => window.pyxis.invoke("sources.list", {})) as Promise<Array<{ id: string; title: string; kind: string; status: string; subject: string | null }>>;

/** Every file under the workspace with its size, so a spec can tell that a read left nothing behind. */
function workspaceFiles(userData: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/pyxis\.db(-wal|-shm)?$/.test(name)) continue;
      // The app log (logs/app*.log) is diagnostics Pyxis writes on every run, not study data a read could leave behind.
      else if (dir === join(userData, "workspace", "logs") && /^app(\.\d+)?\.log$/.test(name)) continue;
      else out.push(`${path}:${statSync(path).size}`);
    }
  };
  walk(join(userData, "workspace"));
  return out.sort();
}

test("A book about a subject is offered once on its shelf, read before it is added without leaving anything, and a dismissed row stays away", async () => {
  test.setTimeout(180_000);
  const run = await start();
  const { page, userData } = run;
  try {
    // A shelf has the row when a book is named like its subject, empty shelf or not, and no other shelf has it.
    await expect(offer(page)).toBeVisible();
    await expect(offer(page, "Chimica")).toBeVisible();
    await expect(page.getByRole("group", { name: "C'è un libro PoliTost per questa materia" })).toHaveCount(2);
    await expect(shelf(page, "Analisi 2").getByRole("group")).toHaveCount(0);
    await expect(offer(page)).toContainText("Fisica 1, gratuito e scritto per il corso: 2 capitoli");
    await animationsSettled(page);
    await expectNoAxeViolations(page);
    await saveShot(page, "library-books/row-it-light-1280.png", { fullPage: true });
    // Showing the offer downloaded nothing and stored nothing.
    expect((await books(page)).filter((row) => row.kind === "smartbook")).toEqual([]);
    const before = workspaceFiles(userData);

    await offer(page).getByRole("button", { name: "Apri il libro Fisica 1" }).click();
    const panel = reader(page, "Fisica 1");
    await expect(panel).toBeVisible();
    await expect(panel.getByText("Non è ancora nella tua Libreria.")).toBeVisible();
    await expect(panel.getByText("Libro PoliTost · 2 capitoli · gratuito")).toBeVisible();
    await expect(panel.getByText("La velocità media è lo spazio percorso")).toBeVisible({ timeout: 30_000 });
    // The book's text is text: no script runs, and no tag of the book's becomes an element.
    await expect(panel.getByText("e grassetto", { exact: false })).toHaveCount(0);
    expect(await panel.locator("script, b").count()).toBe(0);
    expect(await page.evaluate(() => (window as unknown as { __injected?: boolean }).__injected)).toBeUndefined();
    // Chapters turn with the arrows, as in a book from the Library.
    await panel.getByRole("button", { name: /Capitolo successivo|Prossimo capitolo|Next chapter/ }).click();
    await expect(panel.getByText("La forza risultante è massa per accelerazione.")).toBeVisible();
    await expectNoAxeViolations(page);
    await animationsSettled(page);
    await saveShot(page, "library-books/reader-it-light-1280.png", { fullPage: true });

    // Closed without adding, nothing is left: no source, no file in the workspace.
    await panel.getByRole("button", { name: "Chiudi" }).click();
    await expect(panel).toHaveCount(0);
    expect((await books(page)).filter((row) => row.kind === "smartbook")).toEqual([]);
    expect(workspaceFiles(userData)).toEqual(before);
    await expect(offer(page)).toBeVisible();

    // The row is dismissed for this subject, and stays dismissed when the window reloads.
    await offer(page).getByRole("button", { name: /^Nascondi il libro Fisica 1/ }).click();
    await expect(offer(page)).toHaveCount(0);
    await page.reload();
    await expect(shelf(page, "Fisica 1")).toBeVisible();
    await expect(offer(page)).toHaveCount(0);
    // The subject's menu still has the book, so the dismissal costs nothing.
    await shelf(page, "Fisica 1").getByRole("button", { name: /^Azioni sulla materia Fisica 1/ }).click();
    await clickSettled(page, page.getByRole("menuitem", { name: "Apri il libro PoliTost" }));
    await expect(reader(page, "Fisica 1")).toBeVisible();
  } finally {
    await finish(run);
  }
});

test("Adding from the row shows the download in place and the book lands on the shelf as a PoliTost book", async () => {
  test.setTimeout(180_000);
  const run = await start({ PYXIS_E2E_BOOKS_DELAY: "2500" });
  const { page } = run;
  try {
    await offer(page).getByRole("button", { name: "Aggiungi Fisica 1" }).click();
    // The row says it is working, and the cover is already on the shelf, still downloading.
    await expect(offer(page).getByText("Scarico il libro…")).toBeVisible();
    const pending = shelf(page, "Fisica 1").locator("[data-pending-book]");
    await expect(pending).toBeVisible();
    await expect(pending.getByText("Libro PoliTost")).toBeVisible();
    await saveShot(page, "library-books/adding-it-light-1280.png", { fullPage: true });
    // Then the real cover takes its place, marked as a PoliTost book, and the row is gone.
    const cover = shelf(page, "Fisica 1").locator(".px-cover", { has: page.getByRole("button", { name: "Fisica 1", exact: true }) });
    await expect(cover).toBeVisible({ timeout: 30_000 });
    await expect(cover.getByText("Libro PoliTost")).toBeVisible();
    await expect(pending).toHaveCount(0);
    await expect(offer(page)).toHaveCount(0);
    const added = (await books(page)).filter((row) => row.kind === "smartbook");
    expect(added).toEqual([expect.objectContaining({ title: "Fisica 1", subject: "Fisica 1" })]);
    await expect(page.getByRole("status").filter({ hasText: "è nella Libreria, sullo scaffale di Fisica 1" })).toHaveCount(1);
    await saveShot(page, "library-books/added-it-light-1280.png", { fullPage: true });
  } finally {
    await finish(run);
  }
});

test("Adding from the reader keeps it open and says where the book went, without downloading it a second time", async () => {
  test.setTimeout(180_000);
  const run = await start();
  const { page, site } = run;
  try {
    await offer(page).getByRole("button", { name: "Apri il libro Fisica 1" }).click();
    const panel = reader(page, "Fisica 1");
    await expect(panel.getByText("La velocità media è lo spazio percorso")).toBeVisible({ timeout: 30_000 });
    // The package leaves the site: an add that had to download it again would fail.
    rmSync(join(site, "books"), { recursive: true, force: true });
    await panel.getByRole("button", { name: "Aggiungi alla Libreria" }).click();
    await expect(panel.getByText("È nella tua Libreria, sullo scaffale di Fisica 1.")).toBeVisible({ timeout: 30_000 });
    await expect(panel.getByRole("button", { name: "Aggiungi alla Libreria" })).toHaveCount(0);
    await expect(panel.getByText("La velocità media è lo spazio percorso")).toBeVisible();
    // A chapter not read before the add still opens, from the package the book arrived in, with the site empty.
    await panel.getByRole("button", { name: /Capitolo successivo|Prossimo capitolo|Next chapter/ }).click();
    await expect(panel.getByText("La forza risultante è massa per accelerazione.")).toBeVisible();
    await expect(offer(page)).toHaveCount(0);
    await expect(shelf(page, "Fisica 1").getByRole("button", { name: "Fisica 1", exact: true })).toBeVisible();
    await saveShot(page, "library-books/reader-added-it-light-1280.png", { fullPage: true });
  } finally {
    await finish(run);
  }
});

test("Closing the reader after adding the book from it puts the focus on the book's new cover", async () => {
  test.setTimeout(180_000);
  const run = await start();
  const { page } = run;
  try {
    const opener = offer(page).getByRole("button", { name: "Apri il libro Fisica 1" });
    await opener.focus();
    await page.keyboard.press("Enter");
    const panel = reader(page, "Fisica 1");
    await expect(panel.getByText("La velocità media è lo spazio percorso")).toBeVisible({ timeout: 30_000 });
    await panel.getByRole("button", { name: "Aggiungi alla Libreria" }).click();
    await expect(panel.getByText("È nella tua Libreria, sullo scaffale di Fisica 1.")).toBeVisible({ timeout: 30_000 });
    // The row that opened the reader is gone; the book's cover took its place.
    await expect(offer(page)).toHaveCount(0);
    const cover = shelf(page, "Fisica 1").getByRole("button", { name: "Fisica 1", exact: true });
    await expect(cover).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0);
    await expect(cover).toBeFocused();
    await saveShot(page, "library-books/reader-closed-focus-it-light-1280.png");
  } finally {
    await finish(run);
  }
});

test("A second Escape while the reader is closing leaves the focus where the first one put it", async () => {
  test.setTimeout(180_000);
  const run = await start();
  const { page } = run;
  try {
    const opener = offer(page).getByRole("button", { name: "Apri il libro Fisica 1" });
    await opener.focus();
    await page.keyboard.press("Enter");
    const panel = reader(page, "Fisica 1");
    await expect(panel.getByText("La velocità media è lo spazio percorso")).toBeVisible({ timeout: 30_000 });
    await panel.getByRole("button", { name: "Aggiungi alla Libreria" }).click();
    await expect(panel.getByText("È nella tua Libreria, sullo scaffale di Fisica 1.")).toBeVisible({ timeout: 30_000 });
    const cover = shelf(page, "Fisica 1").getByRole("button", { name: "Fisica 1", exact: true });
    await expect(cover).toBeVisible();
    // Both keys arrive in the same instant, so the second finds the reader still leaving. The Library's heading cannot
    // take the focus, so what a second close does to it is read from the calls to `focus`.
    await page.evaluate(() => {
      const calls: string[] = [];
      const focus = HTMLElement.prototype.focus;
      HTMLElement.prototype.focus = function (...args) {
        calls.push(this.tagName);
        return focus.apply(this, args);
      };
      (window as unknown as { focusCalls: string[] }).focusCalls = calls;
      const target = document.activeElement ?? document.body;
      for (let i = 0; i < 2; i += 1) target.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    await expect(panel).toHaveCount(0);
    await expect(cover).toBeFocused();
    expect(await page.evaluate(() => (window as unknown as { focusCalls: string[] }).focusCalls)).not.toContain("H1");
    // The reader opens and closes again after that.
    await cover.click();
    await expect(reader(page, "Fisica 1")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(reader(page, "Fisica 1")).toHaveCount(0);
    await expect(cover).toBeFocused();
  } finally {
    await finish(run);
  }
});

test("A focus the student chose elsewhere stays put when the book from the reader arrives", async () => {
  test.setTimeout(180_000);
  // Core answers the add four seconds late, so the add is pending long enough to move the focus meanwhile.
  const run = await start({ PYXIS_E2E_READ_DELAY: "sources.importBook=4000" });
  const { page } = run;
  try {
    await offer(page).getByRole("button", { name: "Apri il libro Fisica 1" }).click();
    const panel = reader(page, "Fisica 1");
    await expect(panel.getByText("La velocità media è lo spazio percorso")).toBeVisible({ timeout: 30_000 });
    const add = panel.getByRole("button", { name: "Aggiungi alla Libreria" });
    await add.click();
    await expect(panel.getByRole("button", { name: "Scarico…" })).toBeDisabled();
    const chosen = page.getByRole("button", { name: "Collega una cartella" });
    await chosen.focus();
    await expect(chosen).toBeFocused();
    await expect(panel.getByText("È nella tua Libreria, sullo scaffale di Fisica 1.")).toBeVisible({ timeout: 30_000 });
    await expect(chosen).toBeFocused();
  } finally {
    await finish(run);
  }
});

test("A focus the student chose elsewhere stays put when the book added from its row arrives, and one left on the row goes to the cover", async () => {
  test.setTimeout(180_000);
  const run = await start({ PYXIS_E2E_READ_DELAY: "sources.importBook=3000" });
  const { page } = run;
  try {
    const cover = shelf(page, "Fisica 1").locator(".px-cover", { has: page.getByRole("button", { name: "Fisica 1", exact: true }) });
    // Chimica's book: added with the focus left where the add put it, which is lost once the row has gone.
    const chemistry = offer(page, "Chimica").getByRole("button", { name: "Aggiungi Chimica di base" });
    await chemistry.focus();
    await page.keyboard.press("Enter");
    await expect(shelf(page, "Chimica").getByRole("button", { name: "Chimica di base", exact: true })).toBeFocused({ timeout: 30_000 });
    // Fisica 1's book: the student moves on to another control while it downloads, and keeps it.
    await offer(page).getByRole("button", { name: "Aggiungi Fisica 1" }).focus();
    await page.keyboard.press("Enter");
    await expect(offer(page).getByText("Scarico il libro…")).toBeVisible();
    const chosen = page.getByRole("button", { name: "Collega una cartella" });
    await chosen.focus();
    await expect(chosen).toBeFocused();
    await expect(cover).toBeVisible({ timeout: 30_000 });
    await expect(chosen).toBeFocused();
  } finally {
    await finish(run);
  }
});

test("A free book cannot be added from the list before the subjects have been read, so it lands on its shelf", async () => {
  test.setTimeout(180_000);
  // The subjects take a while to come: the list can be open before they are there.
  const run = await start({ PYXIS_E2E_READ_DELAY: "subjects.list=4000" });
  const { page } = run;
  try {
    await page.getByRole("button", { name: "Altro sulla Libreria" }).click();
    await clickSettled(page, page.getByRole("menuitem", { name: "Libri PoliTost gratuiti", exact: true }));
    const dialog = page.getByRole("dialog", { name: "Libri PoliTost gratuiti" });
    const add = dialog.getByRole("button", { name: "Aggiungi Fisica 1" });
    await expect(add).toBeVisible({ timeout: 30_000 });
    await expect(add).toBeDisabled();
    await expect(add).toBeEnabled({ timeout: 30_000 });
    await add.click();
    await expect.poll(async () => (await books(page)).filter((row) => row.kind === "smartbook").map((row) => row.subject), { timeout: 30_000 }).toEqual(["Fisica 1"]);
  } finally {
    await finish(run);
  }
});

test("A file's menu reopened with the mouse takes every quick arrow press", async () => {
  test.setTimeout(120_000);
  const run = await start({}, false);
  const { page } = run;
  try {
    const dots = page.getByRole("button", { name: /^Azioni per Appunti di fisica$/ });
    const items = page.getByRole("menuitem");
    const point = async () => {
      const box = (await dots.boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.up();
    };
    await expect(dots).toBeVisible();
    await point();
    await expect(items).toHaveCount(7);
    await page.keyboard.press("Escape");
    await expect(items).toHaveCount(0);
    // Click, Escape, click again, then three presses with no pause: the third item, however often it was reopened.
    for (const closes of [1, 3]) {
      for (let i = 0; i < closes; i += 1) {
        await point();
        await expect(items.first()).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(items).toHaveCount(0);
      }
      await point();
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("ArrowDown");
      await expect(items.nth(2)).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(items).toHaveCount(0);
    }
    // Eight presses at once end where eight presses with a pause between them end.
    const focused = () => page.evaluate(() => document.activeElement?.textContent?.trim());
    await point();
    let seen: string | undefined;
    for (let i = 0; i < 8; i += 1) {
      await page.keyboard.press("ArrowDown");
      // Each press is answered before the next: the focus is on an item other than the one before.
      await expect.poll(focused).not.toBe(seen);
      seen = await focused();
    }
    const slow = seen;
    await page.keyboard.press("Escape");
    await expect(items).toHaveCount(0);
    await point();
    for (let i = 0; i < 8; i += 1) await page.keyboard.press("ArrowDown");
    await expect.poll(focused).toBe(slow);
  } finally {
    await finish(run);
  }
});

test("The full list opens any book it does not have in the reader and adds it, and the offer is gone when offline", async () => {
  test.setTimeout(180_000);
  const run = await start();
  const { page } = run;
  try {
    await page.getByRole("button", { name: "Altro sulla Libreria" }).click();
    await clickSettled(page, page.getByRole("menuitem", { name: "Libri PoliTost gratuiti", exact: true }));
    const dialog = page.getByRole("dialog", { name: "Libri PoliTost gratuiti" });
    await expect(dialog.getByText("Chimica di base")).toBeVisible({ timeout: 30_000 });
    await expect(dialog.getByRole("button", { name: "Apri Chimica di base" })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Aggiungi Chimica di base" })).toBeVisible();
    await saveShot(page, "library-books/list-it-light-1280.png", { fullPage: true });
    await clickSettled(page, dialog.getByRole("button", { name: "Apri Chimica di base" }));
    await expect(dialog).toHaveCount(0);
    const panel = reader(page, "Chimica di base");
    await expect(panel.getByText("L'atomo ha un nucleo.")).toBeVisible({ timeout: 30_000 });
    // Its subject is Chimica, which the student has an empty shelf for: the add goes there.
    await panel.getByRole("button", { name: "Aggiungi alla Libreria" }).click();
    await expect(panel.getByText("È nella tua Libreria, sullo scaffale di Chimica.")).toBeVisible({ timeout: 30_000 });
    await panel.getByRole("button", { name: "Chiudi" }).click();
    // The list closed when the book opened; it says the book is in the Library when it opens again.
    await expect(dialog).toHaveCount(0);
    await page.getByRole("button", { name: "Altro sulla Libreria" }).click();
    await clickSettled(page, page.getByRole("menuitem", { name: "Libri PoliTost gratuiti", exact: true }));
    await expect(page.getByRole("dialog", { name: "Libri PoliTost gratuiti" }).getByText("Nella tua libreria", { exact: true })).toBeVisible();
  } finally {
    await finish(run);
  }
});

test("Offline, no offer shows and nothing looks broken; the list says it could not be read", async () => {
  test.setTimeout(120_000);
  const run = await start({}, false);
  const { page } = run;
  try {
    await expect(shelf(page, "Fisica 1")).toBeVisible();
    await expect(offer(page)).toHaveCount(0);
    await expect(page.getByRole("alert")).toHaveCount(0);
    await page.getByRole("button", { name: "Altro sulla Libreria" }).click();
    await clickSettled(page, page.getByRole("menuitem", { name: "Libri PoliTost gratuiti", exact: true }));
    const dialog = page.getByRole("dialog", { name: "Libri PoliTost gratuiti" });
    await expect(dialog.getByText("Non sono riuscito a raggiungere books.politost.it")).toBeVisible({ timeout: 30_000 });
    await expect(dialog.getByRole("button", { name: "Riprova" })).toBeVisible();
  } finally {
    await finish(run);
  }
});

test("A formula of several lines stays in the step of the list that mentions it, inside the reader's width", async () => {
  test.setTimeout(120_000);
  const run = await start();
  const { page } = run;
  try {
    await page.evaluate(() => window.pyxis.invoke("sources.importBook", { id: "chimica" }));
    await page.reload();
    await page.getByRole("button", { name: /Chimica di base/ }).first().click();
    const chapter = page.locator(".source-viewer-chapter");
    const steps = chapter.locator("ol > li");
    // The two formulas where the book states them, and the one of the second step.
    await expect(chapter.locator(".katex-display")).toHaveCount(3);
    for (const width of [1280, 960]) {
      await page.setViewportSize({ width, height: 800 });
      await animationsSettled(page);
      await saveShot(page, `library-books/list-formula-${width}.png`);
      const overflow = await page.locator(".source-view-page").evaluate((element) => element.scrollWidth - element.clientWidth);
      expect(overflow, `${width} wide`).toBeLessThanOrEqual(1);
    }
    await expect(chapter.locator("ol")).toHaveCount(1);
    await expect(steps).toHaveCount(3);
    await expect(steps.nth(1).locator(".katex-display")).toBeVisible();
    await expect(steps.nth(1)).toContainText("confronta");
    await expect(steps.nth(2)).toContainText("Scrivi l'energia");
  } finally {
    await finish(run);
  }
});

test("A book opened while it is still being read says so, and shows its text once the read ends", async () => {
  test.setTimeout(120_000);
  const run = await start();
  const { page, userData } = run;
  try {
    const { sourceId } = await page.evaluate(() => window.pyxis.invoke("sources.importBook", { id: "chimica" }));
    const ready = async (id: string) => (await books(page)).find((book) => book.id === id)?.status;
    await expect.poll(() => ready(sourceId), { timeout: 30_000 }).toBe("ready");
    // The book as it is midway through its read: listed, with no text yet.
    const inDb = (work: (db: DatabaseSync) => void) => {
      const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10_000 });
      try {
        work(db);
      } finally {
        db.close();
      }
    };
    inDb((db) => {
      db.prepare("UPDATE passages SET locator_json = json_set(locator_json, '$.chapter', 99) WHERE source_id = ?").run(sourceId);
      db.prepare("UPDATE sources SET status = 'extracting' WHERE id = ?").run(sourceId);
    });
    await page.reload();
    await page.getByRole("button", { name: /Chimica di base/ }).first().click();
    const panel = reader(page, "Chimica di base");
    await expect(panel.getByText("Sto ancora leggendo il file")).toBeVisible();
    await animationsSettled(page);
    await saveShot(page, "library-books/still-reading.png");
    await expect(panel.getByText("Non ho letto testo qui.")).toHaveCount(0);
    // The read ends. Another book's import stands in for the job that says so.
    inDb((db) => {
      db.prepare("UPDATE passages SET locator_json = json_set(locator_json, '$.chapter', 1) WHERE source_id = ?").run(sourceId);
      db.prepare("UPDATE sources SET status = 'ready' WHERE id = ?").run(sourceId);
    });
    await page.evaluate(() => window.pyxis.invoke("sources.importBook", { id: "fisica-1" }));
    await expect(panel.getByText("L'atomo ha un nucleo.")).toBeVisible();
    await expect(panel.getByText("Sto ancora leggendo il file")).toHaveCount(0);
  } finally {
    await finish(run);
  }
});

test("A book's box is drawn with its name and title in the reader, for a book just added and for one stored with its marks", async () => {
  test.setTimeout(120_000);
  const run = await start();
  const { page, userData } = run;
  try {
    const { sourceId } = await page.evaluate(() => window.pyxis.invoke("sources.importBook", { id: "fisica-1" }));
    const chapter = page.locator(".source-viewer-chapter");
    const read = async () => {
      await page.reload();
      await page.getByRole("button", { name: /Fisica 1/ }).first().click();
      await page.getByRole("button", { name: "Capitolo successivo" }).click();
      const box = chapter.locator("blockquote");
      await expect(box).toHaveCount(1);
      await expect(box.locator("strong")).toHaveText("Errore tipico 2.1");
      await expect(box.locator(".katex")).toHaveCount(2);
      await expect(box).toContainText("La massa non è il peso.");
      await expect(box).not.toContainText("vincoli");
      await expect(chapter).toContainText("Poi si passa ai vincoli.");
      await expect(chapter).not.toContainText(":::");
    };
    await read();
    // A copy of the book added before Pyxis knew the boxes holds the book's own lines.
    const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10_000 });
    const changed = db
      .prepare("UPDATE passages SET text = ? WHERE source_id = ? AND text LIKE '%La massa non è il peso.%'")
      .run('La forza.\n\n:::mistake{id="2.1" title="confondere $m$ e $P$"}\nLa massa non è il peso.\n:::\n\nPoi si passa ai vincoli.', sourceId);
    db.close();
    expect(changed.changes).toBe(1);
    await read();
  } finally {
    await finish(run);
  }
});
