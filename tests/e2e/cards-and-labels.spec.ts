import { expect, test, type Page } from "@playwright/test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { launchPyxis, setUp } from "./app-under-test";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams, toLibrary } from "./doors";
import { seedPlan, seedSource, seedSubjects } from "./seed";
import { saveShot } from "./shots";

const COLUMNS = Array.from({ length: 14 }, (_, i) => `Grandezza ${i + 1}`);
const WIDE_TABLE = [COLUMNS, COLUMNS.map(() => "---"), COLUMNS.map((_, i) => `valore ${i + 1}`)]
  .map((row) => `| ${row.join(" | ")} |`)
  .join("\n");
const STOPPED = "Il rapporto si scrive così:\n\n$$\n\\frac{\\sin x}{x} = \\frac{1}{";

function seed(userData: string) {
  const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10000 });
  seedSubjects(db, [{ id: "analisi", name: "Analisi" }]);
  seedSource(db, {
    id: "notes",
    title: "Appunti",
    subjectId: "analisi",
    document: { id: "d-notes" },
    passages: [
      // Extraction files text under no heading in a section called "text".
      { id: "n1", text: "La derivata misura la pendenza della curva.", locator: {}, section: "text" },
      // A heading of the file that reads "text" keeps its name.
      { id: "n2", text: "La pendenza di una retta si legge sul grafico.", locator: { heading: "text" }, section: "text" },
    ],
  });
  seedSource(db, {
    id: "deck",
    title: "Lezione 3",
    kind: "pptx",
    subjectId: "analisi",
    document: { id: "d-deck" },
    passages: [
      { id: "s1", text: WIDE_TABLE, locator: { slide: 1 }, section: "slide 1" },
      { id: "s2", text: "Seconda diapositiva.", locator: { slide: 2 }, section: "slide 2" },
    ],
  });
  seedPlan(db, {
    id: "p-analisi",
    subjectId: "analisi",
    title: "Analisi 1",
    language: "it",
    sourceIds: ["notes"],
    topics: [{ id: "t-limits", title: "Limiti" }],
  });
  seedPlan(db, { id: "p-loose", title: "Appunti sparsi", topics: [{ id: "t-loose", title: "Varie" }] });
  const card = db.prepare(
    "INSERT INTO cards(id,plan_id,topic_id,front,back,passage_id,grounding,created_at) VALUES(?,?,?,?,?,?,'sources',?)",
  );
  card.run("c1", "p-analisi", "t-limits", "Che cos'è la derivata?", "La pendenza della curva.", "n1", 1);
  card.run("c2", "p-analisi", "t-limits", "Quanto vale **il limite** di $\\frac{\\sin x}{x}$?", "Uno.", null, 2);
  card.run("c3", "p-loose", "t-loose", "Che cos'è un appunto?", "Una nota.", null, 3);
  db.prepare("INSERT INTO maps(id,plan_id,topic_id,graph_json,grounding,created_at) VALUES(?,?,?,?,'sources',1)").run(
    "row-limits",
    "p-analisi",
    "t-limits",
    JSON.stringify({
      version: 1,
      maps: [
        {
          id: "m-limits",
          title: "Limiti di $\\frac{\\sin x}{x}$",
          passageIds: [],
          graph: {
            layout: "tree",
            undo: null,
            nodes: [
              { id: "n0", label: "Limiti", parent: null, x: 0, y: 0, pinned: false },
              { id: "n1", label: "Seno", parent: "n0", x: 0, y: 0, pinned: false },
            ],
            edges: [{ from: "n0", to: "n1" }],
          },
        },
      ],
    }),
  );
  db.exec("INSERT INTO chats(id,title,created_at,updated_at) VALUES('c-limits','Limiti notevoli',1,2)");
  const message = db.prepare("INSERT INTO messages(id,chat_id,role,body,stopped,created_at) VALUES(?,'c-limits',?,?,?,?)");
  message.run("m1", "user", "Che cosa devo ricordare?", 0, 1);
  message.run("m2", "assistant", "Ricorda la **derivata prima** della funzione.", 0, 2);
  message.run("m3", "user", "E il limite notevole?", 0, 3);
  message.run("m4", "assistant", STOPPED, 1, 4);
  db.close();
}

const go = (page: Page, hash: string) => page.evaluate((to) => void (location.hash = to), hash);

/** The same view in the light and in the dark theme, when screenshots are kept. */
async function shots(page: Page, name: string) {
  for (const theme of ["light", "dark"] as const) {
    await page.evaluate((to) => window.pyxis.setAppearance(to), theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await saveShot(page, `cards-and-labels/${name}-${theme}.png`, { animations: "disabled" });
  }
  await page.evaluate(() => window.pyxis.setAppearance("light"));
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
}

test("place labels, formulas, subject counts and wide tables read right", async () => {
  test.setTimeout(240_000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-cards-labels-"));
  const app = await launchPyxis({ userData });
  const page = await setUp(app, userData, async () => {
    const first = await app.firstWindow();
    await first.emulateMedia({ reducedMotion: "reduce" });
    await first.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(first);
    await first.evaluate(() => window.pyxis.invoke("plans.list", {}));
    seed(userData);
    await first.reload();
    return first;
  });
  try {
    // Two subjects' worth of cards, one of them with no subject: one subject, on both pages.
    await go(page, "/flashcards");
    await expect(page.locator(".px-fc-band")).toContainText("1 materia");
    await shots(page, "flashcards-home");
    await go(page, "/flashcards/all");
    await expect(page.locator("main")).toContainText("Che cos'è un appunto?");
    await expect(page.locator("main")).not.toContainText("2 materie");
    await shots(page, "flashcards-all");

    // Text under no heading is named in the student's language, on the card and on its citation.
    await go(page, "/cards/due");
    const card = page.getByRole("article", { name: "Flashcard" });
    await expect(card).toContainText("Che cos'è la derivata?");
    await page.getByRole("button", { name: /^Gira/ }).click();
    await expect(page.locator("main")).toContainText("Tutto il testo");
    await shots(page, "card-back");
    // The next card is announced without Markdown or LaTeX.
    await page.getByRole("button", { name: /^La sapevo/ }).click();
    const announced = page.getByRole("status").filter({ hasText: "Flashcard successiva" });
    await expect(announced).toContainText("il limite");
    await expect(announced).not.toContainText("*");
    await expect(announced).not.toContainText("\\frac");

    await go(page, "/maps");
    const title = page.locator(".px-maps-card-title").filter({ hasText: "Limiti" });
    await expect(title).toBeVisible();
    await expect(title).not.toContainText("$");
    await expect(title).not.toContainText("\\frac");
    await shots(page, "maps");

    // A stopped answer draws no half formula.
    await go(page, "/ask/c-limits");
    const thread = page.locator(".ask-thread");
    await expect(thread).toContainText("Il rapporto si scrive così");
    await expect(thread).not.toContainText("\\frac");
    await shots(page, "stopped-answer");

    // The search over everything shows the words of a bold phrase without its asterisks.
    await page.getByRole("button", { name: "Cerca", exact: true }).click();
    const finder = page.getByRole("dialog", { name: "Cerca" });
    await finder.getByRole("combobox", { name: "Cerca" }).fill("derivata prima della");
    const hit = finder.getByRole("option", { name: /^Limiti notevoli/ });
    await expect(hit).toContainText("derivata prima della funzione");
    await expect(hit).not.toContainText("**");
    await shots(page, "search-chat");
    await page.keyboard.press("Escape");
    await expect(finder).toBeHidden();

    await toLibrary(page);
    await page.getByRole("combobox", { name: "Cerca in" }).click();
    await page.locator('.ant-select-dropdown:visible .ant-select-item-option[title="Contenuto"]').click();
    const box = page.getByRole("textbox", { name: "Cerca nei brani" });
    await box.fill("pendenza");
    await box.press("Enter");
    const hits = page.locator(".px-library-hit");
    await expect(hits).toHaveCount(2);
    await expect(hits.filter({ hasText: "misura" })).toContainText("Tutto il testo");
    await expect(hits.filter({ hasText: "retta" })).not.toContainText("Tutto il testo");
    await expect(hits.filter({ hasText: "retta" })).toContainText("text");
    await shots(page, "library-hits");

    // Arrows scroll a focused table that is wider than the panel, and turn the page anywhere else.
    await box.fill("");
    await page.getByRole("combobox", { name: "Cerca in" }).click();
    await page.locator('.ant-select-dropdown:visible .ant-select-item-option[title="Titoli"]').click();
    await page.getByRole("button", { name: /Lezione 3/ }).first().click();
    const panel = page.locator("aside.source-panel");
    const table = panel.locator(".px-table-scroll");
    await expect(table).toBeVisible();
    await table.focus();
    await expect(table).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect.poll(() => table.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
    await expect(panel).not.toContainText("Seconda diapositiva.");
    await shots(page, "wide-table");
    await panel.locator(".source-view-page").focus();
    await page.keyboard.press("ArrowRight");
    await expect(panel).toContainText("Seconda diapositiva.");
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});
