import { expect, test } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { launchPyxis } from "./app-under-test";
import { expectNoAxeViolations } from "./axe";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams } from "./doors";
import { seedPlan, seedSource, seedSubjects } from "./seed";
import { animationsSettled } from "./settled";
import { saveShot } from "./shots";

/**
 * Three pairs that share a title: a PDF and a Word file, two PDFs of different length, and two PDFs of one length added
 * on different days. "Dispensa" has a title of its own, and so does a file whose name has nowhere to wrap.
 */
const FILES = [
  { id: "lim-pdf", title: "limiti", kind: "pdf", pages: 12, added: "2026-03-10" },
  { id: "lim-doc", title: "Limiti", kind: "docx", pages: 0, added: "2026-03-10" },
  { id: "ex-short", title: "Esercizi", kind: "pdf", pages: 4, added: "2026-03-10" },
  { id: "ex-long", title: "Esercizi", kind: "pdf", pages: 31, added: "2026-03-10" },
  { id: "th-first", title: "Teoremi", kind: "pdf", pages: 8, added: "2026-03-10" },
  { id: "th-second", title: "Teoremi", kind: "pdf", pages: 8, added: "2026-04-02" },
  { id: "own", title: "Dispensa", kind: "pdf", pages: 20, added: "2026-03-10" },
  { id: "long", title: "Appunti_lezioni_analisi_matematica_uno_definitivo_corretto", kind: "pdf", pages: 9, added: "2026-03-10" },
] as const;

test("Sources that share a title say what tells them apart wherever they are listed, and their titles stay as stored", async () => {
  test.setTimeout(120_000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-twin-titles-"));
  let db: DatabaseSync | undefined;
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    await page.evaluate(() => window.pyxis.invoke("plans.list", {}));
    db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10_000 });
    seedSubjects(db, [{ id: "ana", name: "Analisi 1" }]);
    for (const file of FILES) {
      seedSource(db, {
        id: file.id,
        title: file.title,
        kind: file.kind,
        subjectId: "ana",
        document: { id: `d-${file.id}` },
        passages: [{ id: `p-${file.id}`, text: "Il limite di una successione.", locator: file.pages ? { page: file.pages } : undefined }],
      });
      db.prepare("UPDATE sources SET created_at = ? WHERE id = ?").run(new Date(`${file.added}T10:00:00`).getTime(), file.id);
    }
    seedPlan(db, {
      id: "exam",
      title: "Analisi 1",
      subjectId: "ana",
      language: "it",
      topics: [{ id: "t", title: "Limiti" }],
      sourceIds: ["lim-pdf", "lim-doc", "own", "long"],
    });
    // The files that came with an imported exam, which the Library does not list. Nothing tells the last two apart.
    const imported = [
      { id: "imp-short", title: "Temi", page: 4 },
      { id: "imp-long", title: "Temi", page: 31 },
      { id: "imp-a", title: "Schemi", page: 2 },
      { id: "imp-b", title: "Schemi", page: 2 },
    ];
    for (const { id, title, page: last } of imported)
      seedSource(db, {
        id,
        title,
        kind: "pdf",
        library: 0,
        document: { id: `d-${id}` },
        passages: [{ id: `p-${id}`, text: "Testo.", locator: { page: last } }],
      });
    seedPlan(db, { id: "imp", title: "Importato", language: "it", topics: [{ id: "ti", title: "Temi" }], sourceIds: imported.map(({ id }) => id) });
    const go = async (route: string) => {
      await page.evaluate((hash) => {
        location.hash = hash;
      }, route);
      await page.reload();
    };

    await go("/exams/library");
    await expect(page.getByText("Dispensa").first()).toBeVisible();
    // The type alone when it is enough, then the pages, then the day.
    const marks = page.locator(".px-cover-sub");
    await expect(marks).toHaveCount(6);
    expect((await marks.allInnerTexts()).sort()).toEqual([
      "PDF",
      "PDF · 10 mar 2026",
      "PDF · 2 apr 2026",
      "PDF · 31 pagine",
      "PDF · 4 pagine",
      "Word",
    ]);
    for (const theme of ["light", "dark"] as const) {
      await page.evaluate((value) => window.pyxis.setAppearance(value), theme);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await animationsSettled(page);
      await saveShot(page, `twins/library-${theme}.png`);
      await expectNoAxeViolations(page);
    }
    await page.evaluate(() => window.pyxis.setAppearance("light"));

    // A name with nowhere to wrap breaks inside its cover, on the shelf and in the exam's Materiale.
    const spill = (selector: string) =>
      page.locator(selector).filter({ hasText: "Appunti_lezioni" }).evaluate((caption) => {
        const button = caption.parentElement!;
        return caption.getBoundingClientRect().right - button.getBoundingClientRect().right;
      });
    expect(await spill(".px-cover-caption")).toBeLessThanOrEqual(0);
    await go("/plans/exam");
    await expect(page.locator(".px-exam-cov-caption")).toHaveCount(4);
    expect(await spill(".px-exam-cov-caption")).toBeLessThanOrEqual(0);
    await animationsSettled(page);
    await saveShot(page, "twins/exam-covers-light.png");

    // An imported exam says it of its own files, in Materiale, in its settings and on its page.
    await go("/plans/imp");
    await expect(page.locator(".px-exam-cov-sub")).toHaveCount(4);
    const importedMarks = await page.locator(".px-exam-cov-sub").allInnerTexts();
    expect(importedMarks.sort()).toEqual(["PDF · 31 pagine", "PDF · 4 pagine", "PDF · n. 1", "PDF · n. 2"]);
    await go("/plans/imp/sources");
    await expect(page.getByText(/^PDF · 31 pagine · /)).toBeVisible();
    await saveShot(page, "twins/imported-sources-light.png");
    await go("/plans/imp/settings");
    await expect(page.locator(".px-set-sources li").filter({ hasText: "PDF · n. 2 · " })).toHaveCount(1);
    await go("/exams/library");
    await expect(page.getByText("Dispensa").first()).toBeVisible();

    // Search, the exam's own material and the picker that adds to it say the same.
    // The shortcut works from when the page knows that no exam simulation is running, which is when its button shows.
    await expect(page.locator(".px-side-search")).toBeVisible();
    await page.keyboard.press("ControlOrMeta+k");
    await page.keyboard.type("limiti");
    const found = page.getByRole("dialog").getByRole("option", { name: /limiti/i });
    await expect(found.filter({ hasText: "PDF" }).first()).toBeVisible();
    await expect(found.filter({ hasText: "Word" }).first()).toBeVisible();
    await saveShot(page, "twins/search-light.png");
    await page.keyboard.press("Escape");

    await go("/plans/exam/settings");
    // A row that shows the type on its line of details needs nothing after the title.
    const rows = page.locator(".px-set-sources li");
    await expect(rows.filter({ hasText: "Word" })).toContainText(/^Limiti ?Word · /);
    await expect(rows.filter({ hasText: /^limiti/ })).toContainText(/^limiti ?PDF · /);
    await rows.first().scrollIntoViewIfNeeded();
    await saveShot(page, "twins/exam-settings-light.png");
    await page.getByRole("button", { name: "Aggiungi fonti" }).click();
    const picker = page.getByRole("dialog", { name: "Aggiungi fonti" });
    // The type column says what the type alone doesn't tell, and a screen reader hears the same on the checkbox.
    for (const mark of ["PDF · 4 pagine", "PDF · 31 pagine", "PDF · 10 mar 2026", "PDF · 2 apr 2026"])
      await expect(picker.getByRole("cell", { name: mark, exact: true })).toBeVisible();
    await expect(picker.getByRole("checkbox", { name: "Esercizi · PDF · 31 pagine" })).toBeVisible();
    await animationsSettled(page);
    await saveShot(page, "twins/add-sources-light.png");

    await page.keyboard.press("Escape");

    // Nothing was renamed.
    expect(db.prepare("SELECT id, title FROM sources WHERE library = 1 ORDER BY rowid").all()).toEqual(FILES.map(({ id, title }) => ({ id, title })));

    // The sources of an answer: two Library files and one attached to the chat, which the Library does not list.
    seedSource(db, {
      id: "lim-chat",
      title: "limiti",
      kind: "text",
      library: 0,
      document: { id: "d-lim-chat" },
      passages: [{ id: "p-lim-chat", text: "I limiti notevoli." }],
    });
    db.prepare("INSERT INTO chats(id,title,created_at,updated_at) VALUES('twins','Il limite di una successione',1,2)").run();
    const message = db.prepare("INSERT INTO messages(id,chat_id,role,body,grounding,created_at) VALUES(?,'twins',?,?,?,?)");
    message.run("q", "user", "Che cos'è il limite di una successione?", null, 1);
    message.run("a", "assistant", "È il valore a cui i termini si avvicinano [P1], come nella definizione [P2] e nei limiti notevoli [P3]. Il teorema è a parte [P4].", "sources", 2);
    const cite = db.prepare("INSERT INTO message_passages(message_id,passage_id,label) VALUES('a',?,?)");
    ["p-lim-pdf", "p-lim-doc", "p-lim-chat", "p-own"].forEach((id, index) => cite.run(id, `P${index + 1}`));
    await go("/ask/twins");
    await page.getByRole("button", { name: /^4 fonti/ }).click();
    const cited = page.getByRole("list", { name: "Fonti" }).locator(":scope > li");
    await expect(cited).toHaveText([/^limiti · PDF/, /^Limiti · Word/, /^limiti · Testo/, /^Dispensa(?! ·)/]);
    for (const theme of ["light", "dark"] as const) {
      await page.evaluate((value) => window.pyxis.setAppearance(value), theme);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      await animationsSettled(page);
      await saveShot(page, `twins/chat-sources-${theme}.png`);
      await expectNoAxeViolations(page);
    }
  } finally {
    if (db?.isOpen) db.close();
    await app.close();
    removeTestFolder(userData);
  }
});
