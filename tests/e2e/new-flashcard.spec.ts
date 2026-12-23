import { expect, test, type Locator, type Page } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { launchPyxis } from "./app-under-test";
import { removeTestFolder } from "./cleanup";
import { seedPlan, seedSource, seedSubjects } from "./seed";
import { animationsSettled, clickSettled } from "./settled";
import { SHOTS, saveShot } from "./shots";

/** The cards in the workspace, oldest first. */
function cards(userData: string) {
  const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10_000 });
  try {
    return db
      .prepare(
        `SELECT c.front, c.back, s.name AS subject, c.plan_id, c.topic_id, c.passage_id, c.prompt_template
         FROM cards c LEFT JOIN subjects s ON s.id = c.subject_id ORDER BY c.created_at, c.rowid`,
      )
      .all() as Array<Record<string, string | null>>;
  } finally {
    db.close();
  }
}

async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  await page.mouse.move(1, 1);
  await animationsSettled(page);
  await saveShot(page, `new-flashcard/${name}.png`);
}

/**
 * The question before the dialog closes, in the one dialog over it: named by its title, the sentence as its description,
 * then the two buttons together on one line under it, the safe one first and focused.
 */
async function expectCloseQuestion(page: Page, title: string, text: RegExp, safe: string, leave: string): Promise<Locator> {
  const question = page.getByRole("dialog", { name: title });
  await expect(question).toBeVisible();
  await expect(question).toHaveAccessibleDescription(text);
  const keep = question.getByRole("button", { name: safe, exact: true });
  const go = question.getByRole("button", { name: leave, exact: true });
  await expect(keep).toBeFocused();
  await animationsSettled(page);
  const said = (await question.getByText(text).boundingBox())!;
  const a = (await keep.boundingBox())!;
  const b = (await go.boundingBox())!;
  expect(Math.abs(a.y - b.y), "the two buttons share a line").toBeLessThan(1);
  expect(a.x + a.width, "the safe one comes first").toBeLessThan(b.x);
  expect(said.y + said.height, "the sentence is above the buttons").toBeLessThanOrEqual(a.y);
  return question;
}

async function toFlashcards(page: Page) {
  await page
    .getByRole("navigation", { name: "Sezioni" })
    .getByRole("link", { name: /^Flashcard\b/ })
    .click();
  await expect(page).toHaveURL(/#\/flashcards$/);
}

test("a flashcard written by hand from the empty Flashcard page, with no exam, lesson, map or AI tool", async () => {
  test.setTimeout(120_000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-new-flashcard-hand-"));
  // No recorded replies: no AI tool is set up.
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await expect(page).toHaveURL(/#\/ask$/);
    await toFlashcards(page);

    // The empty page says where flashcards come from now, and its one button writes the first.
    await expect(page.getByText(/^Qui troverai le tue flashcard, divise per materia/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Apri le mappe" })).toHaveCount(0);
    const newButton = page.getByRole("button", { name: "Nuova flashcard", exact: true });
    await expect(newButton).toHaveClass(/px-btn-primary/);
    await shot(page, "1-empty");
    await newButton.click();

    const dialog = page.getByRole("dialog", { name: "Nuova flashcard" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("radio", { name: "Scrivila tu" })).toHaveAttribute("aria-checked", "true");
    // With no subject at all it starts on "Nuova materia…", its name field focused, and no exam to choose.
    await expect(dialog.getByRole("combobox", { name: "Materia" })).toHaveValue("\u0000new");
    const name = dialog.getByRole("textbox", { name: "Nome della nuova materia" });
    await expect(name).toBeFocused();
    await expect(dialog.getByRole("combobox", { name: /^Esame/ })).toBeHidden();

    // Enter in the one-line name field saves nothing.
    await name.fill("Chimica organica");
    await name.press("Enter");
    await expect(dialog).toBeVisible();

    // Empty faces are refused next to their fields, and the focus goes to the first.
    await clickSettled(page, dialog.getByRole("button", { name: "Salva", exact: true }));
    const front = dialog.getByRole("textbox", { name: "Fronte" });
    const back = dialog.getByRole("textbox", { name: "Retro" });
    await expect(front).toHaveAttribute("aria-invalid", "true");
    await expect(front).toHaveAccessibleDescription(/Scrivi qualcosa sul fronte/);
    await expect(back).toHaveAccessibleDescription(/Scrivi qualcosa sul retro/);
    await expect(front).toBeFocused();
    expect(cards(userData)).toEqual([]);

    // A formula goes in at the caret and shows under the field as the flashcard draws it.
    await front.fill("Formula degli alcani?\nIn una riga.");
    await back.fill("Sono ");
    await clickSettled(page, dialog.getByRole("button", { name: "Inserisci formula nel retro" }));
    await expect(back).toBeFocused();
    await page.keyboard.type("C_nH_{2n+2}");
    await expect(back).toHaveValue("Sono $ C_nH_{2n+2} $");
    await expect(dialog.locator(".px-formula-preview .katex")).toBeVisible();
    // A cloze's formula shows its hidden part in a box, as the card does once turned.
    await front.fill("Gli alcani: $C_n{{c1::H_{2n+2}}}$");
    await expect(dialog.locator(".px-formula-preview").first().locator('annotation[encoding="application/x-tex"]')).toHaveText("C_n\\boxed{H_{2n+2}}");
    const face = dialog.locator(".px-formula-preview-face").first();
    expect(await face.evaluate((element) => element.scrollWidth - element.clientWidth), "a short face needs no scroll bar").toBe(0);
    await front.fill("Formula degli alcani?\nIn una riga.");
    await shot(page, "2-hand-new-subject");

    // Escape with text typed asks first, and the safe answer keeps it.
    await page.keyboard.press("Escape");
    const keep = (
      await expectCloseQuestion(page, "Uscire senza salvare?", /^La flashcard che hai scritto andrà persa\.$/, "Resta qui", "Esci senza salvare")
    ).getByRole("button", { name: "Resta qui" });
    await keep.click();
    await expect(keep).toHaveCount(0);
    await expect(front).toHaveValue("Formula degli alcani?\nIn una riga.");
    // A second Escape answers the question as Resta qui: the dialog stays open with its text and the focus where it was.
    await front.focus();
    await page.keyboard.press("Escape");
    await expect(keep).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(keep).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await expect(front).toHaveValue("Formula degli alcani?\nIn una riga.");
    await expect(front).toBeFocused();

    // Pyxis needs an AI tool and says how to set one up; the written card stays on its side.
    await clickSettled(page, dialog.getByRole("radio", { name: "Falla fare a Pyxis" }));
    await expect(dialog.getByRole("radio", { name: "Falla fare a Pyxis" })).toHaveAttribute("aria-checked", "true");
    await expect(dialog.getByText(/Pyxis scrive le flashcard dal materiale di una materia, e non hai ancora materie/)).toBeVisible();
    await clickSettled(page, dialog.getByRole("radio", { name: "Scrivila tu" }));
    await expect(front).toHaveValue("Formula degli alcani?\nIn una riga.");

    await clickSettled(page, dialog.getByRole("button", { name: "Salva", exact: true }));
    await expect(dialog).toHaveCount(0);
    // It is on the page at once, under its new subject, and the focus is back on the button.
    const subject = page.getByRole("region", { name: "Chimica organica" });
    await expect(subject).toContainText("1 flashcard · 1 da ripassare oggi");
    await expect(page.getByRole("button", { name: "Nuova flashcard", exact: true })).toBeFocused();
    expect(cards(userData)).toEqual([
      {
        front: "Formula degli alcani?\nIn una riga.",
        back: "Sono $ C_nH_{2n+2} $",
        subject: "Chimica organica",
        plan_id: null,
        topic_id: null,
        passage_id: null,
        prompt_template: null,
      },
    ]);
    // With a card and nothing else due, the review is the primary button and the new flashcard sits beside it.
    await expect(page.getByRole("button", { name: "Nuova flashcard", exact: true })).toHaveClass(/px-btn-secondary/);
    await expect(page.getByRole("button", { name: "Ripassa la flashcard di oggi" })).toBeVisible();

    // Now the subject exists, Pyxis's side names what it needs: an AI tool, and a way to connect one.
    await page.getByRole("button", { name: "Nuova flashcard", exact: true }).click();
    await clickSettled(page, dialog.getByRole("radio", { name: "Falla fare a Pyxis" }));
    await expect(dialog.getByText(/serve uno strumento AI collegato/)).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Collega uno strumento" })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Crea le flashcard" })).toBeDisabled();
    await shot(page, "3-pyxis-no-engine");
    // Nothing typed: Escape closes at once.
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Nuova flashcard", exact: true })).toBeFocused();
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

const PASSAGES = [
  "Si dice che f(x) tende a l per x che tende a x0 se per ogni ε > 0 esiste δ > 0 tale che |f(x) − l| < ε.",
  "Il limite destro si calcola solo per x > x0, il limite sinistro solo per x < x0.",
  "Una successione è una funzione definita sui numeri naturali.",
];
const card = (n: number, front: string) => ({
  kind: "qa",
  front,
  back: `La risposta numero ${n}.`,
  passageId: "{{passage:0}}",
});

test("the dialog's fields and its buttons end at one right edge, whether or not its body scrolls", async () => {
  test.setTimeout(120_000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-new-flashcard-edge-"));
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await expect(page).toHaveURL(/#\/ask$/);
    await toFlashcards(page);
    await page.getByRole("button", { name: "Nuova flashcard", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Nuova flashcard" });
    await expect(dialog).toBeVisible();
    const body = dialog.locator(".px-dialog-body");
    for (const [height, scrolls] of [
      [380, true],
      [1000, false],
    ] as const) {
      await page.setViewportSize({ width: 960, height });
      await expect.poll(() => body.evaluate((node) => node.scrollHeight > node.clientHeight + 1)).toBe(scrolls);
      await animationsSettled(page);
      // The scrollbar has to be settled too: it is measured a frame after the size changes.
      await expect
        .poll(async () => {
          const field = (await dialog.getByRole("textbox", { name: "Fronte" }).boundingBox())!;
          const last = (await dialog.getByRole("button", { name: "Salva", exact: true }).boundingBox())!;
          return Math.abs(field.x + field.width - (last.x + last.width));
        })
        .toBeLessThan(1);
      // The left edges agree too: the title and the fields start at the card's padding.
      const title = (await dialog.getByRole("heading", { name: "Nuova flashcard" }).boundingBox())!;
      const label = (await dialog.getByRole("textbox", { name: "Fronte" }).boundingBox())!;
      expect(Math.abs(title.x - label.x)).toBeLessThan(1);
    }
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("text typed before the subjects arrive stays in Fronte, and so does the focus", async () => {
  const userData = mkdtempSync(join(tmpdir(), "pyxis-new-flashcard-early-"));
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await expect(page).toHaveURL(/#\/ask$/);
    await toFlashcards(page);
    const newButton = page.getByRole("button", { name: "Nuova flashcard", exact: true });
    await expect(newButton).toBeVisible();
    // A student who clicks into Fronte and types the moment the dialog opens, before its subjects are read: here the
    // text goes in as soon as the field exists. With no subject yet, the dialog then offers the new subject's name.
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          const observer = new MutationObserver(() => {
            const field = document.getElementById("nc-front") as HTMLTextAreaElement | null;
            if (!field) return;
            observer.disconnect();
            field.focus();
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "Che cos'è");
            field.dispatchEvent(new Event("input", { bubbles: true }));
            resolve();
          });
          observer.observe(document.body, { childList: true, subtree: true });
          [...document.querySelectorAll("button")].find((button) => button.textContent === "Nuova flashcard")!.click();
        }),
    );
    const dialog = page.getByRole("dialog", { name: "Nuova flashcard" });
    const front = dialog.getByRole("textbox", { name: "Fronte" });
    // The subjects have arrived once the new subject's name is offered; a frame later the focus has still not moved.
    await expect(dialog.getByRole("textbox", { name: "Nome della nuova materia" })).toBeVisible();
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    await expect(front).toBeFocused();
    await page.keyboard.type(" la velocità?");
    await expect(front).toHaveValue("Che cos'è la velocità?");
    await expect(dialog.getByRole("textbox", { name: "Nome della nuova materia" })).toHaveValue("");
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("text that arrives with no key or click goes into the field that has the focus, also when the subjects arrive just before it", async () => {
  const userData = mkdtempSync(join(tmpdir(), "pyxis-new-flashcard-insert-"));
  // Voice dictation, a screen reader and Playwright's `fill` focus a field and insert into it later, and nothing in
  // between is a key or a click. The subjects arrive between the two steps: the held read stands for that moment.
  const app = await launchPyxis({ userData, env: { PYXIS_E2E_READ_DELAY: "study.newCardPlaces=2000" } });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await expect(page).toHaveURL(/#\/ask$/);
    await toFlashcards(page);
    await page.getByRole("button", { name: "Nuova flashcard", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Nuova flashcard" });
    const front = dialog.getByRole("textbox", { name: "Fronte" });
    const name = dialog.getByRole("textbox", { name: "Nome della nuova materia" });
    await front.focus();
    // The workspace has no subject, so the arrival offers the new subject's name and used to take the focus there.
    await expect(name).toBeVisible({ timeout: 10_000 });
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    await expect(front).toBeFocused();
    await page.keyboard.insertText("Che cos'è la velocità?");
    await expect(front).toHaveValue("Che cos'è la velocità?");
    await expect(name).toHaveValue("");
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("keys typed the moment the dialog opens go into Fronte while the subjects are still being read, and stay there", async () => {
  const userData = mkdtempSync(join(tmpdir(), "pyxis-new-flashcard-instant-"));
  // The read of the subjects is held back for 3 seconds, so everything typed here is typed before they are known.
  const app = await launchPyxis({ userData, env: { PYXIS_E2E_READ_DELAY: "study.newCardPlaces=3000" } });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await expect(page).toHaveURL(/#\/ask$/);
    await page.evaluate(() => window.pyxis.invoke("plans.list", {}));
    const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10_000 });
    try {
      seedSubjects(db, [{ id: "ana", name: "Analisi 1" }]);
    } finally {
      db.close();
    }
    await toFlashcards(page);
    await page.getByRole("button", { name: "Nuova flashcard", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Nuova flashcard" });
    await expect(dialog).toBeVisible();
    // Typing starts the moment the dialog is there: the subject's list is still off.
    const subject = dialog.getByRole("combobox", { name: "Materia" });
    await expect(subject).toBeDisabled();
    await page.keyboard.type("Che cos'è la velocità?");
    const front = dialog.getByRole("textbox", { name: "Fronte" });
    await expect(front).toHaveValue("Che cos'è la velocità?");
    await expect(front).toBeFocused();
    await shot(page, "8-typed-at-once");
    // The subjects arrive: the focus stays where the student's text is, and the subject is chosen all the same.
    await expect(subject).toBeEnabled({ timeout: 10_000 });
    await expect(subject).toHaveValue("ana");
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    await expect(front).toBeFocused();
    await page.keyboard.type(" Dipende.");
    await expect(front).toHaveValue("Che cos'è la velocità? Dipende.");
    await expect(dialog.getByRole("textbox", { name: "Retro" })).toHaveValue("");
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("the dialog starts in the subject every time, with the subjects as they are when it opens", async () => {
  const userData = mkdtempSync(join(tmpdir(), "pyxis-new-flashcard-start-"));
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await expect(page).toHaveURL(/#\/ask$/);
    await page.evaluate(() => window.pyxis.invoke("plans.list", {}));
    const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10_000 });
    try {
      seedSubjects(db, [
        { id: "ana", name: "Analisi 1" },
        { id: "phys", name: "Fisica 2" },
      ]);
    } finally {
      db.close();
    }
    await toFlashcards(page);
    const dialog = page.getByRole("dialog", { name: "Nuova flashcard" });
    const subject = dialog.getByRole("combobox", { name: "Materia" });
    const subjects = () => subject.locator("option").allTextContents();
    // The button reads the subjects before it opens the dialog, so the first open starts in the subject, with the
    // list there at once, and so does the second.
    for (const again of [false, true]) {
      await page.getByRole("button", { name: "Nuova flashcard", exact: true }).click();
      await expect(dialog).toBeVisible();
      await expect(subject).toBeEnabled();
      await expect(subject).toBeFocused();
      await expect(subject).toHaveValue("ana");
      if (!again) await page.keyboard.press("Escape");
      if (!again) await expect(dialog).toHaveCount(0);
    }
    expect(await subjects()).toEqual(["Analisi 1", "Fisica 2", "Nuova materia…"]);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);

    // A subject renamed and one removed elsewhere, then the page again: the dialog lists them as they are, and still
    // starts in the subject.
    await page.evaluate(async () => {
      await window.pyxis.invoke("subjects.rename", { id: "ana", name: "Analisi 2" });
      await window.pyxis.invoke("subjects.remove", { id: "phys" });
      location.hash = "/exams/library";
    });
    await expect(page).toHaveURL(/#\/exams\/library$/);
    await toFlashcards(page);
    await page.getByRole("button", { name: "Nuova flashcard", exact: true }).click();
    await expect(dialog).toBeVisible();
    await expect(subject).toBeFocused();
    expect(await subjects()).toEqual(["Analisi 2", "Nuova materia…"]);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a dialog opened for a subject that the places read before it lacks keeps it, and saves nowhere else", async () => {
  test.setTimeout(90_000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-new-flashcard-asked-"));
  // Every read of the places takes 1.2 s, so the fresh one is still on its way when the dialog opens.
  const app = await launchPyxis({ userData, env: { PYXIS_E2E_READ_DELAY: "study.newCardPlaces=1200" } });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await expect(page).toHaveURL(/#\/ask$/);
    await page.evaluate(() => window.pyxis.invoke("plans.list", {}));
    const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10_000 });
    try {
      seedSubjects(db, [{ id: "ana", name: "Analisi 1" }]);
    } finally {
      db.close();
    }
    await toFlashcards(page);
    // The page's read of the places arrives, and it knows Analisi 1 only.
    await page.waitForTimeout(1_800);
    // A subject made elsewhere, and the read ages past its 5 seconds: the dialog is asked for Chimica as the Library's
    // "Crea flashcard di questa materia" asks, with the new read still on its way.
    const chem = await page.evaluate(() => window.pyxis.invoke("subjects.add", { name: "Chimica" }));
    await page.waitForTimeout(5_300);
    await page.evaluate(() => {
      location.hash = "/exams/library";
    });
    await expect(page).toHaveURL(/#\/exams\/library$/);
    await page.evaluate((id) => {
      location.hash = `/flashcards?new=hand&subject=${id}`;
    }, chem.id);
    const dialog = page.getByRole("dialog", { name: "Nuova flashcard" });
    await expect(dialog).toBeVisible();
    const subject = dialog.getByRole("combobox", { name: "Materia" });
    // Until the read confirms the subject, it stays the one asked for: its list and the buttons that save are off.
    await expect(subject).toBeDisabled();
    await expect(dialog.getByRole("button", { name: "Salva", exact: true })).toBeDisabled();
    await expect(subject).toBeEnabled({ timeout: 10_000 });
    await expect(subject).toHaveValue(chem.id);
    await dialog.getByRole("textbox", { name: "Fronte" }).fill("Numero atomico?");
    await dialog.getByRole("textbox", { name: "Retro" }).fill("Protoni nel nucleo.");
    await dialog.getByRole("button", { name: "Salva", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    expect(cards(userData)).toEqual([expect.objectContaining({ front: "Numero atomico?", subject: "Chimica" })]);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a student who tabs to a button while the subjects are read keeps the focus there", async () => {
  const userData = mkdtempSync(join(tmpdir(), "pyxis-new-flashcard-tab-"));
  const app = await launchPyxis({ userData, env: { PYXIS_E2E_READ_DELAY: "study.newCardPlaces=2500" } });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await expect(page).toHaveURL(/#\/ask$/);
    await page.evaluate(() => window.pyxis.invoke("plans.list", {}));
    const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10_000 });
    try {
      seedSubjects(db, [{ id: "ana", name: "Analisi 1" }]);
    } finally {
      db.close();
    }
    await toFlashcards(page);
    await page.getByRole("button", { name: "Nuova flashcard", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Nuova flashcard" });
    const subject = dialog.getByRole("combobox", { name: "Materia" });
    await expect(subject).toBeDisabled();
    const front = dialog.getByRole("textbox", { name: "Fronte" });
    await expect(front).toBeFocused();
    // Shift+Tab leaves Fronte for the formula button above it: a student who went there chose it, whatever arrives later.
    await page.keyboard.press("Shift+Tab");
    const formula = dialog.getByRole("button", { name: "Inserisci formula nel fronte" });
    await expect(formula).toBeFocused();
    await expect(subject).toBeEnabled({ timeout: 10_000 });
    await expect(subject).toHaveValue("ana");
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    await expect(formula).toBeFocused();
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("Pyxis writes a subject's flashcards to check before saving, and another page opens the dialog on a subject", async () => {
  test.setTimeout(180_000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-new-flashcard-pyxis-"));
  const env = {
    PYXIS_E2E_PLAN_REPLIES: JSON.stringify({
      // The first request fails, the second is slow enough to see Pyxis at work, the third writes thirty.
      subjectCards: [
        { fail: "rate limit reached" },
        {
          delayMs: 2500,
          cards: [
            card(1, "Che cos'è un limite?"),
            card(2, "Quando f(x) tende a l per x che tende a x0?"),
            card(3, "Che cos'è il limite destro?"),
            card(4, "Che cos'è il limite sinistro?"),
          ],
        },
        { cards: Array.from({ length: 30 }, (_, i) => card(i + 1, `Domanda di elettrostatica numero ${i + 1}?`)) },
      ],
    }),
  };
  const app = await launchPyxis({ userData, env });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await expect(page).toHaveURL(/#\/ask$/);
    await page.evaluate(() => window.pyxis.invoke("plans.list", {}));
    const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10_000 });
    try {
      seedSubjects(db, [
        { id: "ana", name: "Analisi 1" },
        { id: "phys", name: "Fisica 2" },
        { id: "geo", name: "Geometria e algebra lineare per l’ingegneria dell’informazione" },
      ]);
      seedSource(db, {
        id: "bramanti",
        subjectId: "ana",
        title: "Bramanti",
        document: { id: "d-bramanti" },
        passages: PASSAGES.map((text, i) => ({ id: `pa${i}`, text, section: "Capitolo 3" })),
      });
      seedSource(db, {
        id: "mazzoldi",
        subjectId: "phys",
        title: "Mazzoldi",
        document: { id: "d-mazzoldi" },
        passages: [{ id: "pf0", text: "Il campo elettrico è la forza per unità di carica.", section: "Elettrostatica" }],
      });
      seedPlan(db, {
        id: "gennaio",
        subjectId: "ana",
        title: "Appello del 14 gennaio",
        language: "it",
        target: 0.75,
        sourceIds: ["bramanti"],
        topics: [
          { id: "limiti", title: "Limiti" },
          { id: "succ", title: "Successioni" },
        ],
      });
      db.exec(`INSERT INTO topic_passages(topic_id,passage_id) VALUES('limiti','pa0'),('limiti','pa1'),('succ','pa2');
        INSERT INTO cards(id,subject_id,front,back,created_at) VALUES('old','ana','Che cos''è un limite?','Già scritta.',1);`);
    } finally {
      db.close();
    }
    await toFlashcards(page);
    const dialog = page.getByRole("dialog", { name: "Nuova flashcard" });
    const open = page.getByRole("button", { name: "Nuova flashcard", exact: true });

    // ---- By hand: the exam is offered for a subject that has one, and "Salva e scrivine un'altra" keeps going.
    await expect(open).toHaveClass(/px-btn-secondary/);
    await open.click();
    const subject = dialog.getByRole("combobox", { name: "Materia" });
    await expect(subject).toHaveValue("ana");
    await expect(subject).toBeFocused();
    const exam = dialog.getByRole("combobox", { name: /^Esame/ });
    await expect(exam).toHaveValue("");
    await exam.selectOption({ label: "Appello del 14 gennaio" });
    const front = dialog.getByRole("textbox", { name: "Fronte" });
    const back = dialog.getByRole("textbox", { name: "Retro" });
    await front.fill("Che cos'è una successione?");
    await back.fill("Una funzione sui naturali.");
    const more = dialog.getByRole("button", { name: /^(Salva e scrivine un’altra|Aggiunta)/ });
    await more.click();
    await expect(more).toContainText("Aggiunta");
    await expect(dialog.getByRole("status").filter({ hasText: "Flashcard aggiunta in Analisi 1." })).toBeAttached();
    await expect(front).toHaveValue("");
    await expect(back).toHaveValue("");
    await expect(front).toBeFocused();
    await expect(subject).toHaveValue("ana");
    await expect(exam).toHaveValue("gennaio");
    expect(cards(userData).at(-1)).toMatchObject({ front: "Che cos'è una successione?", plan_id: "gennaio", topic_id: null });

    // A subject with no exam folds Esame away. A double click on Salva saves one card.
    await subject.selectOption("phys");
    await expect(exam).toBeHidden();
    await front.fill("Che cos'è il campo elettrico?");
    await back.fill("La forza per unità di carica.");
    await dialog.getByRole("button", { name: "Salva", exact: true }).dblclick();
    await expect(dialog).toHaveCount(0);
    expect(cards(userData).filter((row) => row.front === "Che cos'è il campo elettrico?")).toHaveLength(1);
    await expect(page.getByRole("region", { name: "Fisica 2" })).toContainText("1 flashcard");

    // ---- Pyxis: Argomento for a subject with topics, "Su cosa?" and how many.
    await open.click();
    await clickSettled(page, dialog.getByRole("radio", { name: "Falla fare a Pyxis" }));
    await expect(dialog.getByText(/Pyxis le scrive dal materiale di Analisi 1 che hai in Libreria/)).toBeVisible();
    const pySubject = dialog.getByRole("combobox", { name: "Materia" });
    await expect(pySubject).toHaveValue("ana");
    await dialog.getByRole("combobox", { name: "Argomento" }).selectOption({ label: "Limiti" });
    await dialog.getByRole("textbox", { name: /^Su cosa\?/ }).fill("le definizioni di limite");
    await dialog.getByRole("button", { name: "Una in meno" }).click();
    await expect(dialog.getByRole("group", { name: "Quante flashcard" }).getByRole("textbox")).toHaveValue("9");
    await shot(page, "4-pyxis-form");

    // The AI tool fails: the error is in the dialog with Riprova, and nothing is saved.
    const before = cards(userData).length;
    await clickSettled(page, dialog.getByRole("button", { name: "Crea le flashcard" }));
    const failed = dialog.getByRole("alert").filter({ hasText: /Pyxis non è riuscito a scrivere le flashcard|limite/ });
    await expect(failed).toBeVisible();
    expect(cards(userData)).toHaveLength(before);
    await failed.getByRole("button", { name: "Riprova" }).click();

    // At work: the mark in the dialog, the request above it, no switch, and closing asks first.
    await expect(dialog.getByRole("button", { name: "Sto scrivendo" })).toBeDisabled();
    await expect(dialog.getByRole("status").filter({ hasText: "Leggo il materiale e scrivo le flashcard" })).toBeVisible();
    await expect(dialog.getByText("Analisi 1 · Limiti", { exact: true })).toBeVisible();
    await expect(dialog.getByRole("radiogroup")).toHaveCount(0);
    await shot(page, "5-pyxis-working");
    await page.keyboard.press("Escape");
    const stop = await expectCloseQuestion(page, "Fermare Pyxis?", /Pyxis sta ancora scrivendo/, "Continua", "Ferma e chiudi");
    await stop.getByRole("button", { name: "Continua", exact: true }).click();
    await expect(stop).toHaveCount(0);

    // The proposals: the one the subject has already is left out and counted; nothing is saved yet.
    const list = dialog.getByRole("list", { name: "Flashcard proposte" }).getByRole("listitem");
    await expect(list).toHaveCount(3);
    await expect(dialog.getByRole("status").filter({ hasText: "Ne ho scritte 4 su Limiti" })).toContainText(
      "Me ne avevi chieste 9, ma nel materiale non ho trovato altro di nuovo. Una l’avevi già, quindi l’ho tolta.",
    );
    expect(cards(userData)).toHaveLength(before);
    await shot(page, "6-pyxis-review");
    await list.nth(0).getByRole("textbox", { name: "Retro" }).fill("Per ogni ε esiste δ.");
    await list.nth(2).getByRole("button", { name: "Scarta la flashcard 3" }).click();
    await expect(list).toHaveCount(2);
    await clickSettled(page, dialog.getByRole("button", { name: "Salva 2 flashcard" }));
    await expect(dialog).toHaveCount(0);
    // Each one is linked to a passage of Limiti that matches "Su cosa?", never to the other topic's.
    const topicPassage = expect.stringMatching(/^pa[01]$/);
    expect(cards(userData).slice(before)).toEqual([
      {
        front: "Quando f(x) tende a l per x che tende a x0?",
        back: "Per ogni ε esiste δ.",
        subject: "Analisi 1",
        plan_id: "gennaio",
        topic_id: "limiti",
        passage_id: topicPassage,
        prompt_template: "cards.subject",
      },
      {
        front: "Che cos'è il limite destro?",
        back: "La risposta numero 3.",
        subject: "Analisi 1",
        plan_id: "gennaio",
        topic_id: "limiti",
        passage_id: topicPassage,
        prompt_template: "cards.subject",
      },
    ]);
    await expect(page.getByRole("region", { name: "Analisi 1" }).getByRole("list", { name: "Appello del 14 gennaio" })).toContainText(
      "Limiti2 flashcard",
    );

    // A subject with no material says what is missing instead of writing anything.
    await open.click();
    await clickSettled(page, dialog.getByRole("radio", { name: "Falla fare a Pyxis" }));
    await pySubject.selectOption({ label: "Geometria e algebra lineare per l’ingegneria dell’informazione" });
    await expect(dialog.getByText(/In Libreria non c’è ancora materiale di Geometria/)).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Crea le flashcard" })).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);

    // ---- Another page opens the dialog on a subject and a side, as the Library's subject menu does.
    await page.evaluate(() => {
      location.hash = "/exams/library";
    });
    await expect(page).toHaveURL(/#\/exams\/library$/);
    await page.evaluate(() => {
      location.hash = "/flashcards?new=pyxis&subject=phys";
    });
    await expect(dialog).toBeVisible();
    await expect(page).toHaveURL(/#\/flashcards$/);
    await expect(dialog.getByRole("radio", { name: "Falla fare a Pyxis" })).toHaveAttribute("aria-checked", "true");
    await expect(pySubject).toHaveValue("phys");
    await expect(pySubject).toBeFocused();
    // Fisica 2 has no topics, so Argomento is folded away.
    await expect(dialog.getByRole("combobox", { name: "Argomento" })).toBeHidden();
    const count = dialog.getByRole("group", { name: "Quante flashcard" }).getByRole("textbox");
    await count.fill("30");
    await count.press("Enter");
    await expect(count).toHaveValue("30");
    await expect(dialog.getByRole("button", { name: "Una in più" })).toBeDisabled();
    await dialog.getByRole("button", { name: "Crea le flashcard" }).click();
    await expect(list).toHaveCount(30);
    await expect(dialog.getByRole("button", { name: "Salva 30 flashcard" })).toBeVisible();
    // The buttons stay in reach while the list scrolls inside the dialog.
    await expect(dialog.getByRole("button", { name: "Salva 30 flashcard" })).toBeInViewport();
    await shot(page, "7-pyxis-thirty");
    // Closing with proposals not saved asks first; then nothing is saved.
    await clickSettled(page, dialog.getByRole("button", { name: "Annulla" }));
    const unsaved = await expectCloseQuestion(
      page,
      "Uscire senza salvare?",
      /Non hai salvato le flashcard proposte/,
      "Resta qui",
      "Esci senza salvare",
    );
    await unsaved.getByRole("button", { name: "Esci senza salvare" }).click();
    await expect(dialog).toHaveCount(0);
    expect(cards(userData).filter((row) => row.subject === "Fisica 2")).toHaveLength(1);

    // The hand side opens the same way.
    // As the router's own navigation does: an entry with a key of its own. A hash typed by hand has none, so every such
    // entry shares one key, and the page opens the dialog once for it.
    await page.evaluate(() => {
      history.pushState({ key: "hand-entry", idx: 99, usr: null }, "", "#/flashcards?new=hand&subject=phys");
      dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
    });
    await expect(dialog.getByRole("radio", { name: "Scrivila tu" })).toHaveAttribute("aria-checked", "true");
    await expect(subject).toHaveValue("phys");
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

/** A card whose fact is in the nth passage Pyxis was given. */
const cardAt = (n: number, front: string, passage = 0) => ({
  kind: "qa",
  front,
  back: `La risposta numero ${n}.`,
  passageId: `{{passage:${passage}}}`,
});

const LONG_SOURCE = "Dispense complete di analisi matematica per ingegneria informatica, secondo volume";

/** Analisi 1 with an exam, a topic "Limiti" read from two sources (one with pages, one with a very long name) and one old card. */
function seedAnalisi(userData: string) {
  const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10_000 });
  try {
    seedSubjects(db, [{ id: "ana", name: "Analisi 1" }]);
    seedSource(db, {
      id: "bramanti",
      subjectId: "ana",
      title: "Bramanti",
      document: { id: "d-bramanti" },
      passages: [{ id: "pa0", text: PASSAGES[0]!, locator: { page: 112 }, section: "Capitolo 3" }],
    });
    seedSource(db, {
      id: "dispense",
      subjectId: "ana",
      title: LONG_SOURCE,
      document: { id: "d-dispense" },
      passages: [{ id: "pa1", text: PASSAGES[1]!, section: "Capitolo 4" }],
    });
    seedPlan(db, {
      id: "gennaio",
      subjectId: "ana",
      title: "Appello del 14 gennaio",
      language: "it",
      target: 0.75,
      sourceIds: ["bramanti", "dispense"],
      topics: [{ id: "limiti", title: "Limiti" }],
    });
    db.exec(`INSERT INTO topic_passages(topic_id,passage_id) VALUES('limiti','pa0'),('limiti','pa1');
      INSERT INTO cards(id,subject_id,front,back,created_at) VALUES('old','ana','Che cos''è un limite?','Già scritta.',1);`);
  } finally {
    db.close();
  }
}

test("proposals name their source, a dropped one can no longer be saved, and Pyxis's count stays what it wrote", async () => {
  test.setTimeout(180_000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-new-flashcard-review-"));
  const env = {
    PYXIS_E2E_PLAN_REPLIES: JSON.stringify({
      subjectCards: [
        // Every card repeats the one the subject has: a failure with a way out, not an empty list to check.
        { cards: [cardAt(1, "che cos'è un LIMITE?")] },
        { cards: [cardAt(1, "Primo?", 0), cardAt(2, "Secondo?", 1), cardAt(3, "Terzo?", 0)] },
        { cards: [cardAt(4, "Quarto?", 0), cardAt(5, "Quinto?", 1), cardAt(6, "Sesto?", 0)] },
      ],
    }),
  };
  const app = await launchPyxis({ userData, env });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await expect(page).toHaveURL(/#\/ask$/);
    await page.evaluate(() => window.pyxis.invoke("plans.list", {}));
    seedAnalisi(userData);
    await toFlashcards(page);
    const dialog = page.getByRole("dialog", { name: "Nuova flashcard" });
    const open = page.getByRole("button", { name: "Nuova flashcard", exact: true });
    const list = dialog.getByRole("list", { name: "Flashcard proposte" }).getByRole("listitem");
    const ask = async () => {
      await open.click();
      await clickSettled(page, dialog.getByRole("radio", { name: "Falla fare a Pyxis" }));
      await dialog.getByRole("combobox", { name: "Argomento" }).selectOption({ label: "Limiti" });
      await dialog.getByRole("button", { name: "Crea le flashcard" }).click();
    };

    // Finding 3: every proposed front repeats one the subject has, so there is nothing to check.
    await ask();
    const failed = dialog.getByRole("alert");
    await expect(failed).toContainText("Tutte le flashcard che Pyxis ha scritto le avevi già");
    await expect(dialog.getByRole("list", { name: "Flashcard proposte" })).toHaveCount(0);
    await failed.getByRole("button", { name: "Riprova" }).click();

    await expect(list).toHaveCount(3);
    const lead = dialog.getByRole("status").filter({ hasText: "Ne ho scritte 3 su Limiti" });
    await expect(lead).toBeVisible();
    // Step 4: each proposal names its source, with the page when the source has pages, cut when long, whole to a reader.
    await expect(list.nth(0).getByRole("button", { name: "Bramanti, p. 112" })).toBeVisible();
    const longChip = list.nth(1).getByRole("button", { name: LONG_SOURCE });
    await expect(longChip).toBeVisible();
    const cut = longChip.locator(".px-pc-source");
    await expect(cut).toHaveAttribute("title", LONG_SOURCE);
    expect(await cut.evaluate((node) => node.scrollWidth > node.clientWidth), "the long name is cut with an ellipsis").toBe(true);
    expect(await cut.evaluate((node) => getComputedStyle(node).textOverflow)).toBe("ellipsis");

    // With a face left empty Salva waits, and the dialog says why over its buttons, since the card may be out of sight.
    const front = list.nth(0).getByRole("textbox").first();
    const save = dialog.getByRole("button", { name: "Salva 3 flashcard" });
    const why = "Scrivi fronte e retro di ogni flashcard per salvare.";
    await front.fill("");
    await expect(save).toBeDisabled();
    await expect(save).toHaveAccessibleDescription(why);
    await expect(dialog.getByText(why)).toBeVisible();
    await animationsSettled(page);
    await shot(page, "save-waits-light");
    await front.fill("Primo?");
    await expect(save).toBeEnabled();
    await expect(dialog.getByText(why)).toHaveCount(0);

    // Finding 5: with the exit slowed down, the dropped card is out of what Salva will save and of its count at once.
    await page.evaluate(() => {
      const real = Element.prototype.animate;
      Element.prototype.animate = function (keyframes, options) {
        const slow = typeof options === "number" ? options * 40 : { ...options, duration: Number(options?.duration ?? 0) * 40 };
        return real.call(this, keyframes, slow);
      };
      (window as unknown as { restoreAnimate: () => void }).restoreAnimate = () => {
        Element.prototype.animate = real;
      };
    });
    await list.nth(1).getByRole("button", { name: "Scarta la flashcard 2" }).click();
    await page.evaluate(() => (window as unknown as { restoreAnimate: () => void }).restoreAnimate());
    await expect(dialog.getByRole("button", { name: "Salva 2 flashcard" })).toBeVisible();
    await expect(dialog.locator(".px-pc-card[data-leaving]")).toHaveCount(1);
    await expect(list).toHaveCount(2);
    // Finding 11: Pyxis still says how many it wrote, not how many are left.
    await expect(lead).toBeVisible();
    await expect(dialog.getByRole("status").filter({ hasText: "Ne ho scritte 2" })).toHaveCount(0);
    // A plain click: the dropped card's exit is held on purpose, and Save must work while it leaves.
    await dialog.getByRole("button", { name: "Salva 2 flashcard" }).click();
    await expect(dialog).toHaveCount(0);
    expect(cards(userData).slice(1).map((row) => row.front)).toEqual(["Primo?", "Terzo?"]);

    // Finding 4's twin here: with every proposal dropped, the focus lands on a button that is still there.
    await ask();
    await expect(list).toHaveCount(3);
    for (const n of [3, 2, 1]) {
      await clickSettled(page, dialog.getByRole("button", { name: `Scarta la flashcard ${n}` }));
      await expect(list).toHaveCount(n - 1);
    }
    await expect(dialog.getByRole("button", { name: "Cambia la richiesta" })).toBeFocused();
    await expect(dialog.getByRole("status").filter({ hasText: "Ne ho scritte 3 su Limiti" })).toContainText(
      "Hai scartato tutte le flashcard",
    );
    await expect(dialog.locator(".px-pc-card")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    expect(cards(userData)).toHaveLength(3);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a card is saved once, the dialog stays while it saves, and each save is announced", async () => {
  test.setTimeout(180_000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-new-flashcard-saving-"));
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await expect(page).toHaveURL(/#\/ask$/);
    await page.evaluate(() => window.pyxis.invoke("plans.list", {}));
    seedAnalisi(userData);
    await toFlashcards(page);
    const dialog = page.getByRole("dialog", { name: "Nuova flashcard" });
    const open = page.getByRole("button", { name: "Nuova flashcard", exact: true });
    const save = dialog.getByRole("button", { name: "Salva", exact: true });
    const front = dialog.getByRole("textbox", { name: "Fronte" });
    const back = dialog.getByRole("textbox", { name: "Retro" });
    const written = (text: string) => cards(userData).filter((row) => row.front === text).length;
    // What a screen reader would be told: every time the page's status line gets words. The locator waits for the line
    // to be drawn before the observer is put on it.
    await page.locator(".px-flashcards > p[role=status]").evaluate((line) => {
      const heard: string[] = [];
      (window as unknown as { heard: string[] }).heard = heard;
      new MutationObserver(() => line.textContent && heard.push(line.textContent)).observe(line, {
        childList: true,
        characterData: true,
        subtree: true,
      });
    });

    // Finding 7: while a save is pending the dialog does not close, however the student asks.
    const lock = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10_000 });
    lock.exec("BEGIN IMMEDIATE");
    try {
      await open.click();
      await front.fill("In attesa?");
      await back.fill("Sì.");
      await save.click();
      await expect(save).toBeDisabled();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("dialog", { name: "Uscire senza salvare?" })).toHaveCount(0);
      await expect(dialog.getByRole("button", { name: "Annulla" })).toBeDisabled();
      await dialog.click({ position: { x: 1, y: 1 } });
      await expect(dialog).toBeVisible();
      expect(written("In attesa?")).toBe(0);
    } finally {
      lock.exec("ROLLBACK");
      lock.close();
    }
    await expect(dialog).toHaveCount(0);
    expect(written("In attesa?")).toBe(1);

    // Finding 10: Salva stays off while the dialog closes, so clicks that keep coming save the card once.
    await open.click();
    await front.fill("Una sola volta?");
    await back.fill("Una.");
    await page.evaluate(async () => {
      const button = [...document.querySelectorAll<HTMLButtonElement>("dialog button")].find(
        (node) => node.textContent?.trim() === "Salva",
      )!;
      for (let i = 0; i < 40; i += 1) {
        button.click();
        await new Promise((resolve) => setTimeout(resolve, 15));
      }
    });
    await expect(dialog).toHaveCount(0);
    expect(written("Una sola volta?")).toBe(1);

    // Reopened, the dialog is a fresh one: its buttons work.
    await open.click();
    await expect(save).toBeEnabled();
    await front.fill("Terza?");
    await back.fill("Sì.");
    await save.click();
    await expect(dialog).toHaveCount(0);
    expect(written("Terza?")).toBe(1);

    // Finding 6: three saves of one card each to the same subject say the same words, and each is said.
    const heard = await page.evaluate(() => (window as unknown as { heard: string[] }).heard);
    expect(heard).toEqual(Array(3).fill("1 flashcard salvata in Analisi 1."));
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("the Flashcard page's cleanup of `?new=` never lands on the page opened right after it", async () => {
  test.setTimeout(120_000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-new-flashcard-leave-"));
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await expect(page).toHaveURL(/#\/ask$/);
    await page.evaluate(() => window.pyxis.invoke("plans.list", {}));
    seedAnalisi(userData);
    // React draws a page first and runs its effects a moment later, and the student can already be on the next page by
    // then. This puts the move to the Library into that gap: the Flashcard page has been drawn (its `?new=` is in the
    // address) and the router leaves it before its effects run.
    await page.evaluate(() => {
      let armed = false;
      const push = history.pushState.bind(history);
      history.pushState = (...args: Parameters<History["pushState"]>) => {
        armed ||= String(args[2]).includes("new=");
        push(...args);
      };
      new MutationObserver(() => {
        if (!armed || !document.querySelector(".px-flashcards")) return;
        armed = false;
        history.pushState(null, "", "#/exams/library?stay=1");
        dispatchEvent(new PopStateEvent("popstate"));
      }).observe(document.body, { childList: true, subtree: true });
      history.pushState(null, "", "#/flashcards?new=pyxis&subject=ana");
      dispatchEvent(new PopStateEvent("popstate"));
    });
    // Give a late cleanup time to land: it would take the student back here, or drop the Library's own parameter.
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 1000)));
    await expect(page).toHaveURL(/#\/exams\/library\?stay=1$/);
    await expect(page.getByRole("dialog", { name: "Nuova flashcard" })).toHaveCount(0);
    // The request was never seen by a page the student stayed on: the same address, asked for properly, opens it once.
    await page.evaluate(() => {
      location.hash = "/flashcards?new=pyxis&subject=ana";
    });
    const dialog = page.getByRole("dialog", { name: "Nuova flashcard" });
    await expect(dialog).toBeVisible();
    await expect(page).toHaveURL(/#\/flashcards$/);
    await expect(dialog.getByRole("combobox", { name: "Materia" })).toHaveValue("ana");
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a proposed face with a formula shows its preview, and a long face wraps in its field", async () => {
  test.setTimeout(120_000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-new-flashcard-formula-"));
  const long =
    "Enuncia il teorema della permanenza del segno per una funzione continua in un punto, spiegando perché il segno del limite si conserva in tutto un intorno del punto";
  const env = {
    PYXIS_E2E_PLAN_REPLIES: JSON.stringify({
      subjectCards: [
        {
          cards: [
            { kind: "qa", front: "Che cos'è il limite sinistro?", back: "Il limite per $x < x_0$.", passageId: "{{passage:0}}" },
            { kind: "qa", front: long, back: "Se il limite è positivo, la funzione è positiva vicino al punto.", passageId: "{{passage:0}}" },
          ],
        },
      ],
    }),
  };
  const app = await launchPyxis({ userData, env });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await expect(page).toHaveURL(/#\/ask$/);
    await page.evaluate(() => window.pyxis.invoke("plans.list", {}));
    seedAnalisi(userData);
    await toFlashcards(page);
    const dialog = page.getByRole("dialog", { name: "Nuova flashcard" });
    await page.getByRole("button", { name: "Nuova flashcard", exact: true }).click();
    await clickSettled(page, dialog.getByRole("radio", { name: "Falla fare a Pyxis" }));
    await dialog.getByRole("combobox", { name: "Argomento" }).selectOption({ label: "Limiti" });
    await dialog.getByRole("button", { name: "Crea le flashcard" }).click();
    const list = dialog.getByRole("list", { name: "Flashcard proposte" }).getByRole("listitem");
    await expect(list).toHaveCount(2);

    // The back with a formula shows it drawn under the field; a face without one has no preview.
    const first = list.nth(0);
    await expect(first.locator(".px-formula-preview")).toHaveCount(1);
    await expect(first.locator(".px-formula-preview .katex")).toBeVisible();
    await expect(first.locator(".px-formula-preview")).toContainText("Anteprima");
    // Editing the face updates the preview, and a face that loses its formula loses the preview.
    await first.getByRole("textbox", { name: "Retro" }).fill("Il limite per x minore di x0.");
    await expect(first.locator(".px-formula-preview")).toHaveCount(0);
    await first.getByRole("textbox", { name: "Fronte" }).fill("Che cos'è $\\lim_{x \\to x_0^-} f(x)$?");
    await expect(first.locator(".px-formula-preview .katex")).toBeVisible();
    // The other delimiters the app renders, \( … \) and \[ … \], get the preview too.
    const back = first.getByRole("textbox", { name: "Retro" });
    for (const written of ["Il limite è \\(x^2\\).", "Il limite è \\[x^2\\]."]) {
      await back.fill("Il limite per x minore di x0.");
      await expect(first.locator(".px-formula-preview .katex")).toHaveCount(1);
      await back.fill(written);
      await expect(first.locator(".px-formula-preview .katex")).toHaveCount(2);
    }

    // The long front wraps on several lines inside the dialog instead of running on in one.
    await animationsSettled(page);
    const field = list.nth(1).getByRole("textbox", { name: "Fronte" });
    const box = (await field.boundingBox())!;
    const card = (await list.nth(1).boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(card.x + card.width + 0.5);
    expect(await field.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    // Taller than a one-line face: the long one runs on several lines.
    const short = (await list.nth(1).getByRole("textbox", { name: "Retro" }).boundingBox())!;
    expect(box.height).toBeGreaterThan(short.height + 10);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});
