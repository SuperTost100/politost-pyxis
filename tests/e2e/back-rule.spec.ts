import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type Database from "better-sqlite3";
import { partMarkdown, seedOutline } from "../../src/core/study/test-parts";
import { launchPyxis, setUp } from "./app-under-test";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams } from "./doors";
import { seedPlan, seedSource, seedSubjects } from "./seed";
import { clickSettled } from "./settled";

/**
 * The walk that guards the rule for going back: every page with a back control is reached the ways a student reaches
 * it, and its control must name the place it really goes to, go there, and leave the focus on what opened the page, or
 * on the page's heading when that is gone. A page that gets its back control adds one row here.
 */

const EXAM = "Analisi Matematica 2";
const exam = "/plans/p-an2";

type Walk = { app: ElectronApplication; page: Page };

type Row = {
  /** The route pattern, as in places.ts. */
  page: string;
  /** How the student came, in a few words. */
  how: string;
  /** Reaches the page: clicks from a starting page, a reminder, a reload. */
  reach: (walk: Walk) => Promise<void>;
  /** What the back control says. */
  label: string;
  /** The address after pressing it. */
  leadsTo: string;
  /** The accessible name of what has the focus afterwards. */
  focus: string | RegExp;
  /** The sidebar row lit while the page shows: the section it was opened from, or null for a page without the sidebar. */
  lit: string | RegExp | null;
  /** Nothing is behind the page, so Back opens its parent in the page's place and Avanti has nothing to return to. */
  parent?: boolean;
  /** The forms behind the page are spent (the exam exists), so Avanti from where Back leads has nothing to return to. */
  noForward?: boolean;
  /** Setup holds the menu's commands, so Indietro is greyed there while the page's own control works. */
  menu?: "greyed";
  /** A study page, with the study bar: one way back, and Attività last at the far right. */
  study?: boolean;
  /** Undoes what `reach` added to the workspace, once the row is walked, so the rows after it find the exam as it was. */
  cleanup?: () => void;
};

/** Opens a starting page the way a link from outside the app would. */
async function start(page: Page, hash: string, heading: string) {
  await page.evaluate((to) => {
    location.hash = to;
  }, hash);
  await expect(page.getByRole("heading", { level: 1, name: heading })).toBeVisible();
}

const fromExam = (open: (page: Page) => Promise<void>) => async ({ page }: Walk) => {
  await start(page, `#${exam}`, EXAM);
  await open(page);
};

const side = (page: Page) => page.locator(".px-exam-aside");

/** Opens a page as a link from outside the app does, with nothing behind it on the trail. */
const direct = (path: string) => async ({ page }: Walk) => {
  await page.evaluate((to) => {
    location.hash = to;
  }, `#${path}`);
  await expect(page.getByRole("button", { name: /^Torna a / })).toBeVisible();
};


/** Opens Settings from the profile menu, as a student does. */
async function openSettings(page: Page) {
  await page.getByRole("button", { name: /^Profilo/ }).click();
  await clickSettled(page, page.getByRole("menuitem", { name: "Impostazioni" }));
  await expect(page.getByRole("heading", { level: 1, name: "Profilo" })).toBeVisible();
}

/** Selects a paragraph of the lesson and asks the tutor about it, which opens a chat seeded with it. */
async function askAboutSelection(page: Page) {
  await page.evaluate(() => {
    const paragraph = [...document.querySelectorAll("main p")].find((p) => p.textContent?.startsWith("Che cosa dice"))!;
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await page.getByRole("group", { name: "Chiedi al tutor" }).getByRole("button", { name: "Chiedi al tutor" }).click();
  await expect(page.locator(".ask-bar-name")).toBeVisible();
}

/** As `direct`, from a window with no trail at all, so what an earlier row left on the trail cannot place the focus. */
const first = (path: string) => async ({ page }: Walk) => {
  await page.evaluate((to) => {
    sessionStorage.removeItem("pyxis.trail");
    location.hash = `#${to}`;
  }, path);
  await page.reload();
  await expect(page.getByRole("button", { name: /^Torna a / })).toBeVisible();
};

/**
 * Leaves the new exam wizard when the walk is on it, as a student would: its way back, and "Esci senza salvare" when
 * answers were typed (the guided exam hands them back to it).
 */
async function leaveWizard(page: Page) {
  if (!/#\/plans\/new$/.test(page.url())) return;
  await backControl(page).click();
  const question = page.getByRole("dialog", { name: "Uscire senza salvare?" });
  const exams = page.getByRole("heading", { level: 1, name: "Esami" });
  await expect(question.or(exams)).toBeVisible();
  if (await question.isVisible()) await question.getByRole("button", { name: "Esci senza salvare" }).click();
  await expect(exams).toBeVisible();
}

/** The new exam's first step, from Esami. */
async function openWizard(page: Page) {
  await leaveWizard(page);
  await start(page, "#/exams", "Esami");
  await page.getByRole("button", { name: "Nuovo esame" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Nuovo esame" })).toBeVisible();
}

/** Recorded replies for the builds the rows below start: the guided flow's proposals, then the plan's own steps. */
const planReplies = {
  modules: { modules: [{ title: "Cinematica", summary: "Il moto dei corpi" }, { title: "Dinamica", summary: "Le forze" }] },
  topics: {
    topics: [
      { title: "Cinematica del punto", summary: "Moto", subtopics: ["Velocità"], segmentIds: ["{{segment:0}}"] },
      { title: "Dinamica", summary: "Forze", subtopics: [], segmentIds: ["{{segment:0}}"] },
    ],
  },
  markdown: { markdown: "## Introduzione\n\nStudierai la fisica." },
  questions: {
    questions: Array.from({ length: 10 }, (_, i) => ({
      stem: `Domanda ${i + 1}?`,
      options: ["Uno", "Due", "Tre", "Quattro"],
      correct: 0,
      topicIndex: i % 2,
      passageIds: ["{{passage:0}}"],
      explanation: "Perché sì.",
    })),
  },
};

/** The AI tools the app starts with, which the seed takes away for the lessons: creating an exam from a book needs one. */
let engines: Array<{ feature: string; selection_json: string; updated_at: number }> = [];

function restoreEngines() {
  const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10_000 });
  try {
    const put = db.prepare("INSERT OR REPLACE INTO feature_engines(feature, selection_json, updated_at) VALUES(?,?,?)");
    for (const row of engines) put.run(row.feature, row.selection_json, row.updated_at);
  } finally {
    db.close();
  }
}

/** The new exam made from the library's book, up to its build wait. */
async function createFromWizard(page: Page) {
  restoreEngines();
  await openWizard(page);
  await page.getByRole("textbox", { name: "Nome dell'esame", exact: true }).fill("Fisica generale");
  await page.getByRole("button", { name: "Non ho ancora la data" }).click();
  await page.getByRole("button", { name: "Continua", exact: true }).click();
  await page.getByRole("button", { name: "Dalla tua libreria" }).click();
  const picker = page.getByRole("dialog");
  await picker.getByRole("checkbox", { name: /Bramanti, Pagani, Salsa/ }).check();
  await picker.getByRole("button", { name: "Aggiungi 1 fonte" }).click();
  await expect(picker).toBeHidden();
  await page.getByRole("button", { name: "Crea l'esame" }).click();
  await expect(page).toHaveURL(/#\/plans\/new\?build=/);
}

/** The new exam made without material, through the guided flow, up to its build wait. */
async function createFromGuided(page: Page) {
  await openWizard(page);
  await page.getByRole("textbox", { name: "Nome dell'esame", exact: true }).fill("Fisica generale");
  await page.getByRole("button", { name: "Non ho ancora la data" }).click();
  for (let i = 0; i < 2; i++) await page.getByRole("button", { name: "Continua", exact: true }).click();
  await page.getByRole("group", { name: "Periodo" }).getByRole("button").first().click();
  await page.getByRole("button", { name: "Continua", exact: true }).click();
  await page.getByLabel("Cinematica", { exact: true }).check();
  for (let i = 0; i < 2; i++) await page.getByRole("button", { name: "Continua", exact: true }).click();
  await page.getByRole("button", { name: "Crea l'esame" }).click();
  await expect(page).toHaveURL(/#\/plans\/new\?build=/);
}

/** The exam a finished build opens. */
async function openBuilt(page: Page) {
  await page.getByRole("button", { name: "Apri l'esame", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Fisica generale" })).toBeVisible();
}

/** A chat with a tool opened from its composer, as a student does. */
const fromChat = (tool: string, heading: string) => async ({ page }: Walk) => {
  await leaveWizard(page);
  await page.evaluate(() => {
    location.hash = "#/ask/c-bayes";
  });
  await expect(page.locator(".ask-bar-name")).toHaveText("Teorema di Bayes");
  await page.locator(".px-composer").getByRole("button", { name: tool, exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: heading })).toBeVisible();
};

const rows: Row[] = [
  {
    page: "/plans/:planId/lesson/:topicId",
    how: "a part from the exam's path",
    reach: fromExam(async (page) => {
      await page.getByRole("button", { name: /^Funzioni di più variabili/ }).click();
      await page.getByRole("link", { name: /^Parte 1 · Intorni e distanza/ }).click();
      await expect(page.getByRole("heading", { level: 1, name: "Intorni e distanza" })).toBeVisible();
    }),
    label: EXAM,
    lit: null,
    leadsTo: exam,
    // The topic's row folds again on the exam page, since the diagnostic is still what the path is on: the focus goes
    // to the row that held the part.
    focus: /^Funzioni di più variabili/,
    study: true,
  },
  {
    page: "/maps/:subjectId/:topicId?",
    how: "a map from the exam's Mappe",
    reach: fromExam(async (page) => {
      await side(page).getByRole("link", { name: /Funzioni di più variabili/ }).click();
      await expect(page.getByRole("heading", { level: 1, name: "Funzioni di più variabili" })).toBeVisible();
    }),
    label: EXAM,
    lit: "Esami",
    leadsTo: exam,
    focus: /Funzioni di più variabili/,
  },
  {
    page: "/maps/:subjectId/:topicId?",
    how: "a map from Mappe",
    reach: async ({ page }) => {
      await start(page, "#/maps", "Mappe");
      await page.getByRole("link", { name: /Funzioni di più variabili/ }).first().click();
      await expect(page.getByRole("heading", { level: 1, name: "Funzioni di più variabili" })).toBeVisible();
    },
    label: "Mappe",
    lit: "Mappe",
    leadsTo: "/maps",
    focus: /Funzioni di più variabili/,
  },
  {
    page: "/exams/mistakes",
    how: "the Quaderno from the exam",
    reach: fromExam(async (page) => {
      await side(page).getByRole("button", { name: "Quaderno degli errori" }).click();
      await expect(page.getByRole("heading", { level: 1, name: "Quaderno degli errori" })).toBeVisible();
    }),
    label: EXAM,
    lit: "Esami",
    leadsTo: exam,
    focus: "Quaderno degli errori",
  },
  {
    page: "/exams/mistakes",
    how: "the Quaderno from the exam, reloaded",
    reach: async (walk) => {
      await rows.find((row) => row.page === "/exams/mistakes")!.reach(walk);
      await walk.page.reload();
      await expect(walk.page.getByRole("heading", { level: 1, name: "Quaderno degli errori" })).toBeVisible();
    },
    label: EXAM,
    lit: "Esami",
    leadsTo: exam,
    focus: "Quaderno degli errori",
  },
  {
    page: "/plans/:planId/redo",
    how: "Rifai gli errori from the exam",
    reach: fromExam(async (page) => {
      await side(page).getByRole("button", { name: "Rifai la domanda" }).click();
      await expect(page.getByRole("button", { name: "Consegna" }).first()).toBeVisible();
    }),
    label: EXAM,
    lit: null,
    leadsTo: exam,
    focus: "Rifai la domanda",
    study: true,
  },
  {
    page: "/plans/:planId/gap/:gapId",
    how: "Colma from the exam's open gaps",
    reach: async (walk) => {
      // The gap is there only while this row is walked: an open gap changes what the exam suggests and opens its path.
      withWorkspace((db) => {
        db.prepare("INSERT OR IGNORE INTO gaps(id,plan_id,topic_id,opened_at,misconception,severity) VALUES('g-fun','p-an2','t-fun',?,?,'severe')").run(
          Date.now() - 2 * 86_400_000,
          "Confondi i punti di frontiera di un insieme con quelli che gli appartengono.",
        );
        db.prepare("INSERT OR IGNORE INTO gap_answers(gap_id,attempt_id,question_id) VALUES('g-fun','a-fun','q-open')").run();
      });
      await fromExam(async (page) => {
        await side(page).getByRole("button", { name: /^Colma: Confondi i punti di frontiera/ }).click();
        await expect(page.getByRole("heading", { level: 1, name: "Funzioni di più variabili" })).toBeVisible();
      })(walk);
    },
    label: EXAM,
    lit: null,
    leadsTo: exam,
    focus: /^Colma: Confondi i punti di frontiera/,
    study: true,
    cleanup: () => withWorkspace((db) => db.exec("DELETE FROM gaps WHERE id = 'g-fun'")),
  },
  {
    page: "/cards/due",
    how: "today's cards from the exam",
    reach: fromExam(async (page) => {
      await side(page).getByRole("button", { name: /^Ripassa/ }).click();
      await expect(page.getByRole("button", { name: "Gira", exact: true })).toBeVisible();
    }),
    label: EXAM,
    lit: null,
    leadsTo: exam,
    focus: /^Ripassa/,
    study: true,
  },
  {
    page: "/cards/due",
    how: "today's cards from the Flashcard section",
    reach: async ({ page }) => {
      await start(page, "#/flashcards", "Flashcard");
      await page.getByRole("button", { name: /^Ripassa le 2 di oggi$/ }).click();
      await expect(page.getByRole("button", { name: "Gira", exact: true })).toBeVisible();
    },
    label: "Flashcard",
    lit: null,
    leadsTo: "/flashcards",
    focus: /^Ripassa le 2 di oggi$/,
    study: true,
  },
  {
    page: "/flashcards/all",
    how: "Sfoglia tutte from the Flashcard section",
    reach: async ({ page }) => {
      await start(page, "#/flashcards", "Flashcard");
      await page.getByRole("button", { name: "Sfoglia tutte", exact: true }).click();
      await expect(page.getByRole("heading", { level: 1, name: "Tutte le flashcard" })).toBeVisible();
    },
    label: "Flashcard",
    lit: "Flashcard",
    leadsTo: "/flashcards",
    focus: "Sfoglia tutte",
  },
  {
    page: "/flashcards/all",
    how: "Sfoglia tutte from the exam",
    reach: fromExam(async (page) => {
      await side(page).getByRole("button", { name: "Sfoglia tutte" }).click();
      await expect(page.getByRole("heading", { level: 1, name: "Tutte le flashcard" })).toBeVisible();
    }),
    label: EXAM,
    lit: "Esami",
    leadsTo: exam,
    focus: "Sfoglia tutte",
  },
  {
    page: "/plans/:planId/settings",
    how: "the exam's settings",
    reach: fromExam(async (page) => {
      await page.getByRole("button", { name: "Impostazioni dell'esame" }).click();
      await expect(page.getByRole("heading", { level: 1, name: "Impostazioni dell'esame" })).toBeVisible();
    }),
    label: EXAM,
    lit: "Esami",
    leadsTo: exam,
    focus: "Impostazioni dell'esame",
  },
  {
    page: "/plans/:planId/:view?",
    how: "the exam's material",
    reach: fromExam(async (page) => {
      await side(page).getByRole("link", { name: /^Tutto il materiale/ }).click();
      await expect(page.getByRole("heading", { level: 1, name: "Materiale" })).toBeVisible();
    }),
    label: EXAM,
    lit: "Esami",
    leadsTo: exam,
    focus: /^Tutto il materiale/,
  },
  {
    page: "/plans/:planId/map/:topicId?",
    how: "a map from a lesson's menu",
    reach: async (walk) => {
      await rows[0]!.reach(walk);
      await walk.page.getByRole("banner").getByRole("button", { name: "Altre azioni" }).click();
      await clickSettled(walk.page, walk.page.getByRole("menuitem", { name: "Mappa" }));
      await expect(walk.page.getByRole("heading", { level: 1, name: "Funzioni di più variabili" })).toBeVisible();
    },
    label: "Funzioni di più variabili",
    lit: "Esami",
    leadsTo: `${exam}/lesson/t-fun`,
    // The menu item that opened the map is gone with its menu: the part's heading takes the focus.
    focus: "Intorni e distanza",
  },
  {
    page: "/plans/:planId/map/:topicId?",
    how: "the whole exam's map from the exam's Mappe",
    reach: async (walk) => {
      // The exam has a map of its own only while this row is walked, so the other rows find its Mappe as they were.
      withWorkspace((db) => {
        const root = { id: "n-exam", label: "Tutta l'analisi", parent: null, x: 0, y: 0, pinned: false, sources: ["ps-1"] };
        const entry = {
          id: "m-exam-entry",
          title: "Tutta l'analisi",
          passageIds: ["ps-1"],
          graph: { layout: "tree", nodes: [root], edges: [], undo: null },
        };
        db.prepare("INSERT OR IGNORE INTO maps(id,plan_id,graph_json,grounding,created_at) VALUES('m-exam','p-an2',?,'sources',1)").run(
          JSON.stringify({ version: 1, exam: true, maps: [entry] }),
        );
      });
      await fromExam(async (page) => {
        await side(page).getByRole("link", { name: /Tutto l'esame/ }).click();
        await expect(page.getByRole("heading", { level: 1, name: "Tutta l'analisi" })).toBeVisible();
      })(walk);
    },
    label: EXAM,
    lit: "Esami",
    leadsTo: exam,
    focus: /Tutto l'esame/,
    cleanup: () => withWorkspace((db) => db.exec("DELETE FROM maps WHERE id = 'm-exam'")),
  },
  {
    page: "/plans/:planId/map/:topicId?",
    how: "the whole exam's map with nothing behind it",
    reach: async (walk) => {
      await first(`${exam}/map`)(walk);
      // The way back names the exam's subject once the page knows the exam, which its title then shows.
      await expect(walk.page.getByRole("heading", { level: 1, name: EXAM })).toBeVisible();
    },
    label: "Mappe",
    lit: "Mappe",
    parent: true,
    leadsTo: "/maps?subject=s-an",
    focus: "Analisi",
  },
  {
    page: "/maps/:subjectId/:topicId?",
    how: "a map from the exam, reloaded",
    reach: async (walk) => {
      await rows[1]!.reach(walk);
      await walk.page.reload();
      await expect(walk.page.getByRole("heading", { level: 1, name: "Funzioni di più variabili" })).toBeVisible();
    },
    label: EXAM,
    lit: "Esami",
    leadsTo: exam,
    focus: /Funzioni di più variabili/,
  },
  {
    page: "/maps/:subjectId/:topicId?",
    how: "a map from the exam, with the trail lost",
    reach: async (walk) => {
      await rows[1]!.reach(walk);
      await walk.page.evaluate(() => sessionStorage.removeItem("pyxis.trail"));
      await walk.page.reload();
      await expect(walk.page.getByRole("heading", { level: 1, name: "Funzioni di più variabili" })).toBeVisible();
    },
    label: "Mappe",
    lit: "Mappe",
    parent: true,
    leadsTo: "/maps?subject=s-an",
    // Mappe opened at a subject puts the focus on that subject's heading.
    focus: "Analisi",
  },
  {
    page: "/cards/due",
    how: "a study reminder, over a map",
    reach: async (walk) => {
      await rows[2]!.reach(walk);
      await walk.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.webContents.send("app:open-path", "/cards/due"));
      await expect(walk.page.getByRole("button", { name: "Gira", exact: true })).toBeVisible();
    },
    label: "Flashcard",
    lit: null,
    parent: true,
    leadsTo: "/flashcards",
    focus: "Flashcard",
  },
  {
    page: "/plans/:planId/:view?",
    how: "the exam from Esami",
    reach: async ({ page }) => {
      await start(page, "#/exams", "Esami");
      await page.getByRole("link", { name: /Analisi Matematica 2/ }).click();
      await expect(page.getByRole("heading", { level: 1, name: EXAM })).toBeVisible();
    },
    label: "Esami",
    lit: "Esami",
    leadsTo: "/exams",
    focus: /Analisi Matematica 2/,
  },
  {
    page: "/plans/:planId/:view?",
    how: "the exam from a chat, found in the search",
    reach: async ({ page }) => {
      await page.evaluate(() => {
        location.hash = "#/ask/c-bayes";
      });
      await expect(page.locator(".ask-bar-name")).toHaveText("Teorema di Bayes");
      await page.keyboard.press(process.platform === "darwin" ? "Meta+K" : "Control+K");
      const finder = page.getByRole("dialog", { name: "Cerca" });
      await finder.getByRole("combobox", { name: "Cerca" }).fill("Analisi");
      await finder.getByRole("group", { name: "Esami" }).getByRole("option", { name: /^Analisi Matematica 2/ }).click();
      await expect(page.getByRole("heading", { level: 1, name: EXAM })).toBeVisible();
    },
    label: "Teorema di Bayes",
    lit: /^Teorema di Bayes/,
    leadsTo: "/ask/c-bayes",
    // The finder's option is gone with the finder: the chat's heading, which names the section, takes the focus.
    focus: "Chiedi",
  },
  {
    page: "/plans/:planId/:view?",
    how: "the exam from Esami, reloaded",
    reach: async (walk) => {
      await rows.find((row) => row.how === "the exam from Esami")!.reach(walk);
      await walk.page.reload();
      await expect(walk.page.getByRole("heading", { level: 1, name: EXAM })).toBeVisible();
    },
    label: "Esami",
    lit: "Esami",
    leadsTo: "/exams",
    focus: /Analisi Matematica 2/,
  },
  {
    page: "/plans/:planId/:view?",
    how: "the exam with nothing behind it",
    reach: first(exam),
    label: "Esami",
    lit: "Esami",
    parent: true,
    leadsTo: "/exams",
    focus: "Esami",
  },
  {
    page: "/exams/get",
    how: "Apri un esame condiviso, from Esami's menu",
    reach: async ({ page }) => {
      await start(page, "#/exams", "Esami");
      await page.getByRole("button", { name: /^(Altro su Esami|More for Exams)$/ }).click();
      await clickSettled(page, page.getByRole("menuitem", { name: "Importa da un link" }));
      await expect(page.getByRole("heading", { level: 1, name: "Apri un esame condiviso" })).toBeVisible();
    },
    label: "Esami",
    lit: "Esami",
    leadsTo: "/exams",
    // The menu closes as the page opens: the focus returns to its button when that was still the opener, else to the heading.
    focus: /^(Esami|Altro su Esami)$/,
  },
  {
    page: "/exams/get",
    how: "Apri un esame condiviso, reloaded",
    reach: async (walk) => {
      await rows.find((row) => row.page === "/exams/get")!.reach(walk);
      await walk.page.reload();
      await expect(walk.page.getByRole("heading", { level: 1, name: "Apri un esame condiviso" })).toBeVisible();
    },
    label: "Esami",
    lit: "Esami",
    leadsTo: "/exams",
    // The menu closes as the page opens: the focus returns to its button when that was still the opener, else to the heading.
    focus: /^(Esami|Altro su Esami)$/,
  },
  {
    page: "/exams/get",
    how: "with nothing behind it",
    reach: first("/exams/get"),
    label: "Esami",
    lit: "Esami",
    parent: true,
    leadsTo: "/exams",
    focus: "Esami",
  },
  {
    page: "/settings/:section?",
    how: "Settings from the profile menu, over Esami",
    reach: async ({ page }) => {
      await start(page, "#/exams", "Esami");
      await openSettings(page);
    },
    label: "Esami",
    // Settings lights no study row: no study page shows while it is open, and Back still leads to Esami.
    lit: null,
    leadsTo: "/exams",
    focus: "Esami",
  },
  {
    page: "/settings/:section?",
    how: "Settings, reloaded",
    reach: async (walk) => {
      await rows.find((row) => row.how === "Settings from the profile menu, over Esami")!.reach(walk);
      await walk.page.reload();
      await expect(walk.page.getByRole("heading", { level: 1, name: "Profilo" })).toBeVisible();
    },
    label: "Esami",
    // Settings lights no study row: no study page shows while it is open, and Back still leads to Esami.
    lit: null,
    leadsTo: "/exams",
    focus: "Esami",
  },
  {
    page: "/settings/:section?",
    how: "a section of Settings with nothing behind it",
    reach: async ({ page }) => {
      await page.evaluate(() => {
        location.hash = "#/settings/appearance";
      });
      await expect(page.getByRole("button", { name: /^Torna a / })).toBeVisible();
    },
    label: "Chiedi",
    lit: null,
    parent: true,
    leadsTo: "/ask",
    // Chiedi's heading is the greeting, which follows the time of day.
    focus: /^(Buongiorno|Buon pomeriggio|Buonasera)/,
  },
  {
    page: "/onboarding",
    how: "Rifai la configurazione, from Settings > Profile",
    reach: async ({ page }) => {
      await start(page, "#/settings/profile", "Profilo");
      await page.getByRole("button", { name: "Rifai la configurazione" }).click();
      await expect(page.getByRole("heading", { level: 1, name: "Ciao, come ti chiami e cosa studi?" })).toBeVisible();
    },
    label: "Impostazioni",
    lit: null,
    leadsTo: "/settings/profile",
    focus: "Rifai la configurazione",
    menu: "greyed",
  },
  {
    page: "/onboarding",
    how: "setup again, reloaded",
    reach: async (walk) => {
      await rows.find((row) => row.page === "/onboarding")!.reach(walk);
      await walk.page.reload();
      await expect(walk.page.getByRole("heading", { level: 1, name: "Ciao, come ti chiami e cosa studi?" })).toBeVisible();
    },
    label: "Impostazioni",
    lit: null,
    leadsTo: "/settings/profile",
    focus: "Rifai la configurazione",
    menu: "greyed",
  },
  {
    page: "/onboarding",
    how: "setup again with nothing behind it",
    reach: first("/onboarding?again=1"),
    label: "Impostazioni",
    lit: null,
    parent: true,
    leadsTo: "/settings/profile",
    focus: "Profilo",
    menu: "greyed",
  },
  {
    page: "/ask/:chatId?",
    how: "a chat made from a lesson's selection",
    reach: async ({ page }) => {
      await start(page, `#${exam}/lesson/t-serie?part=1`, "Successioni e serie di funzioni");
      await askAboutSelection(page);
    },
    label: "Successioni e serie di funzioni",
    // A chat with no message is not listed, so the sidebar has no entry to light yet.
    lit: null,
    leadsTo: `${exam}/lesson/t-serie`,
    focus: "Successioni e serie di funzioni",
  },
  {
    page: "/plans/new",
    how: "the new exam from Esami",
    reach: async ({ page }) => openWizard(page),
    label: "Esami",
    lit: null,
    leadsTo: "/exams",
    focus: "Nuovo esame",
    study: true,
  },
  {
    page: "/plans/new/guided",
    how: "the guided exam, from the new exam's material step",
    reach: async ({ page }) => {
      await openWizard(page);
      await page.getByRole("textbox", { name: "Nome dell'esame", exact: true }).fill("Fisica generale");
      await page.getByRole("button", { name: "Non ho ancora la data" }).click();
      // The material step with nothing picked leads to the guided flow, which asks its own questions.
      for (let i = 0; i < 2; i++) await page.getByRole("button", { name: "Continua", exact: true }).click();
      await expect(page.getByRole("group", { name: "Periodo" })).toBeVisible();
    },
    label: "Nuovo esame",
    lit: null,
    leadsTo: "/plans/new",
    focus: "Continua",
    study: true,
  },
  {
    page: "/tools/whiteboard",
    how: "the whiteboard from a chat",
    reach: fromChat("Lavagna", "Lavagna"),
    label: "Teorema di Bayes",
    lit: null,
    leadsTo: "/ask/c-bayes",
    focus: "Lavagna",
    study: true,
  },
  {
    page: "/tools/graph",
    how: "the graph from a chat",
    reach: fromChat("Grafico", "Grafico"),
    label: "Teorema di Bayes",
    lit: null,
    leadsTo: "/ask/c-bayes",
    focus: "Grafico",
    study: true,
  },
  {
    page: "/tools/python",
    how: "Python with nothing behind it",
    reach: direct("/tools/python"),
    label: "Chiedi",
    lit: null,
    parent: true,
    leadsTo: "/ask",
    focus: /^(Buongiorno|Buon pomeriggio|Buonasera)/,
    study: true,
  },
  ...[
    ["/plans/:planId/intro", `${exam}/intro`],
    ["/plans/:planId/practice/:topicId", `${exam}/practice/t-fun`],
    ["/plans/:planId/quiz/:topicId", `${exam}/quiz/t-fun`],
    ["/plans/:planId/diagnostic", `${exam}/diagnostic`],
    ["/plans/:planId/cards/:topicId", `${exam}/cards/t-fun`],
    ["/plans/:planId/gap/:gapId", `${exam}/gap/g-fun`],
    ["/plans/:planId/review", `${exam}/review`],
    ["/plans/:planId/simulation", `${exam}/simulation`],
  ].map(
    ([pattern, path]): Row => ({
      page: pattern!,
      how: "with nothing behind it",
      reach: direct(path!),
      label: EXAM,
      lit: null,
      parent: true,
      leadsTo: exam,
      focus: EXAM,
      study: true,
    }),
  ),
  {
    page: "/cards/subject/:subjectId",
    how: "with nothing behind it",
    reach: direct("/cards/subject/s-an"),
    label: "Flashcard",
    lit: null,
    parent: true,
    leadsTo: "/flashcards",
    focus: "Flashcard",
    study: true,
  },
  // Once the exam exists, nothing leads back to the form that made it: the way back goes to where it was started.
  ...[
    ["the exam made from the wizard", createFromWizard],
    ["the exam made from the guided flow", createFromGuided],
  ].flatMap(([made, create]) => [
    {
      page: "/plans/new",
      how: `the build wait of ${made as string}`,
      reach: async ({ page }: Walk) => (create as typeof createFromWizard)(page),
      label: "Esami",
      lit: null,
      leadsTo: "/exams",
      focus: "Nuovo esame",
      study: true,
      noForward: made === "the exam made from the guided flow",
    } satisfies Row,
    {
      page: "/plans/:planId/:view?",
      how: `the exam opened from the build wait of ${made as string}`,
      reach: async ({ page }: Walk) => {
        await (create as typeof createFromWizard)(page);
        await openBuilt(page);
      },
      label: "Esami",
      lit: "Esami",
      leadsTo: "/exams",
      focus: "Nuovo esame",
      noForward: made === "the exam made from the guided flow",
    } satisfies Row,
  ]),
];

/** A topic in parts with two parts written from book text (no AI tool), a map, a missed question and two new cards. */
function seed(db: DatabaseSync) {
  seedSubjects(db, [{ id: "s-an", name: "Analisi" }]);
  const passages = Array.from({ length: 4 }, (_, i) => ({
    id: `ps-${i + 1}`,
    text: `Un intorno di un punto è un disco aperto centrato nel punto, paragrafo ${i + 1}.`,
    section: "Funzioni di più variabili",
    locator: { page: i + 1 },
  }));
  seedSource(db, { id: "src-an", title: "Bramanti, Pagani, Salsa", subjectId: "s-an", document: { id: "doc-an" }, passages });
  seedPlan(db, {
    id: "p-an2",
    subjectId: "s-an",
    title: EXAM,
    language: "it",
    sourceIds: ["src-an"],
    topics: [
      { id: "t-fun", title: "Funzioni di più variabili" },
      { id: "t-serie", title: "Successioni e serie di funzioni" },
    ],
  });
  const link = db.prepare("INSERT INTO topic_passages(topic_id,passage_id) VALUES('t-fun',?)");
  for (const passage of passages) link.run(passage.id);
  db.exec(`INSERT INTO chats(id,title,created_at,updated_at) VALUES('c-bayes','Teorema di Bayes',1,1);
    INSERT INTO messages(id,chat_id,role,body,created_at) VALUES('m-bayes','c-bayes','user','Come si usa il teorema di Bayes?',1);
    DELETE FROM feature_engines;
    INSERT INTO lesson_outlines(id,plan_id,topic_id,passage_key,origin,created_at) VALUES('o-fun','p-an2','t-fun','k','model',1);
    INSERT INTO lesson_parts(id,outline_id,position,kind,title,about,passage_ids_json,minutes) VALUES
      ('o-fun-1','o-fun',1,'part','Intorni e distanza','','["ps-1","ps-2"]',5),
      ('o-fun-2','o-fun',2,'part','Interno, esterno, frontiera','','["ps-3","ps-4"]',6);
    INSERT INTO cards(id,plan_id,topic_id,front,back,passage_id,grounding,created_at) VALUES
      ('c-1','p-an2','t-fun','Che cos''è un intorno?','Un disco aperto centrato nel punto.','ps-1','sources',1),
      ('c-2','p-an2','t-fun','Quando un insieme è aperto?','Quando contiene un intorno di ogni suo punto.','ps-2','sources',1);`);
  const node = (id: string, label: string, parent: string | null, x: number) => ({ id, label, parent, x, y: parent ? 160 : 0, pinned: false, sources: ["ps-1"] });
  db.prepare("INSERT INTO maps(id,plan_id,topic_id,graph_json,grounding,created_at) VALUES('m-fun','p-an2','t-fun',?,'sources',1)").run(
    JSON.stringify({
      version: 1,
      maps: [
        {
          id: "m-fun-entry",
          title: "Funzioni di più variabili",
          passageIds: ["ps-1"],
          graph: {
            layout: "tree",
            nodes: [node("n-root", "Funzioni di più variabili", null, 0), node("n-open", "Insiemi aperti", "n-root", 0)],
            edges: [{ from: "n-root", to: "n-open" }],
            undo: null,
          },
        },
      ],
    }),
  );
  // A second topic whose only part is written, so a lesson has text to select.
  seedOutline(db as unknown as Database.Database, {
    planId: "p-an2",
    topicId: "t-serie",
    parts: [{ title: "Successioni di funzioni", minutes: 5, markdown: partMarkdown("Successioni di funzioni") }],
  });
  const now = Date.now();
  db.prepare(
    "INSERT INTO items(id,plan_id,topic_id,kind,body_json,engine_provider,model_id,created_at) VALUES('quiz-fun','p-an2','t-fun','quiz',?,'claude','m',1)",
  ).run(
    JSON.stringify({
      complete: true,
      questions: [
        {
          id: "q-open",
          stem: "Il disco chiuso è un insieme aperto.",
          explanation: "Contiene i punti del bordo, che non hanno un intorno nell'insieme.",
          answer: { kind: "tf", picked: false, correct: false },
        },
      ],
    }),
  );
  db.prepare("INSERT INTO attempts(id,plan_id,item_id,started_at,submitted_at) VALUES('a-fun','p-an2','quiz-fun',?,?)").run(now - 86_400_000, now - 86_400_000);
  db.prepare("INSERT INTO attempt_answers(id,attempt_id,payload_json,created_at) VALUES('aa-fun','a-fun',?,?)").run(
    JSON.stringify({
      picks: { "q-open": "true" },
      score: 0,
      results: [{ id: "q-open", score: 0, expected: "false", explanation: "Contiene i punti del bordo." }],
    }),
    now - 86_400_000,
  );
}

/** The sidebar's lit row, if the page shows the sidebar. */
const lit = (page: Page) => page.locator('.px-side [aria-current="page"]');

const backControl = (page: Page) => page.getByRole("button", { name: /^Torna a / });

let walk: Walk;
let userData: string;

function withWorkspace(use: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10_000 });
  try {
    use(db);
  } finally {
    db.close();
  }
}

test.describe.configure({ mode: "serial" });

test.beforeAll(async () => {
  userData = mkdtempSync(join(tmpdir(), "pyxis-back-rule-"));
  const app = await launchPyxis({ userData, env: { PYXIS_E2E_PLAN_REPLIES: JSON.stringify(planReplies) } });
  await setUp(app, userData, async () => {
    const page = await app.firstWindow();
    // The sidebar lists the recent chats, which the row lit by a chat is among, only above 1099 px, and a Windows runner shows
    // 1024 px of desktop and clamps the window's 1280 px default (`app-under-test.ts`).
    await page.setViewportSize({ width: 1280, height: 832 });
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10_000 });
    try {
      engines = db.prepare("SELECT feature, selection_json, updated_at FROM feature_engines").all() as typeof engines;
      seed(db);
    } finally {
      db.close();
    }
    await page.reload();
    walk = { app, page };
  });
});

test.afterAll(async () => {
  await walk?.app.close();
  removeTestFolder(userData);
});

async function walkRow(row: Row) {
  const { page, app } = walk;
  await row.reach(walk);
  const reached = page.url();
  await expect(backControl(page)).toHaveAccessibleName(`Torna a ${row.label}`);
  await expect(backControl(page)).toHaveText(row.label);
  // The sidebar lights the section the page was opened from, not the one its address belongs to.
  if (row.lit === null) await expect(lit(page)).toHaveCount(0);
  else await expect(lit(page)).toHaveAccessibleName(row.lit);
  if (row.study) {
    // One way back: the bar's. The foot has no second button that does the same, and Attività is the last thing at the
    // bar's right end.
    await expect(
      page.getByRole("button", { name: /^(Torna al percorso|Torna al ripasso|Torna al quaderno|Indietro)$/ }),
    ).toHaveCount(0);
    await expect(page.locator(".px-studybar-actions > :last-child")).toHaveClass(/px-jobs-button/);
  }
  // Escape never leaves a page.
  await page.locator("body").press("Escape");
  expect(page.url()).toBe(reached);
  await backControl(page).click();
  await expect(page).toHaveURL(new RegExp(`#${row.leadsTo.replace(/[?]/g, "\\?")}(\\?.*)?$`));
  await expect(page.locator(":focus")).toHaveAccessibleName(row.focus);
  // Vai > Indietro goes where the control goes, and Vai > Avanti returns to the page.
  await row.reach(walk);
  if (row.menu === "greyed") {
    // Setup holds the menu: Indietro is greyed, and the control on the page is the way out.
    await expect
      .poll(() => app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById("back")?.enabled))
      .toBe(false);
    return;
  }
  // A page that opens a session of its own (Rifai gli errori) has a new address each time.
  const again = page.url();
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById("back")?.click());
  await expect(page).toHaveURL(new RegExp(`#${row.leadsTo.replace(/[?]/g, "\\?")}(\\?.*)?$`));
  await expect(page.locator(":focus")).toHaveAccessibleName(row.focus);
  if (row.parent || row.noForward) return;
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById("forward")?.click());
  await expect(page).toHaveURL(again);
}

for (const row of rows) {
  test(`${row.page}: ${row.how}`, async () => {
    test.setTimeout(90_000);
    try {
      await walkRow(row);
    } finally {
      row.cleanup?.();
    }
  });
}

test("a drawing attached from the whiteboard lands in the chat it was opened from", async () => {
  test.setTimeout(90_000);
  const { page } = walk;
  await fromChat("Lavagna", "Lavagna")(walk);
  const canvas = page.locator(".px-whiteboard canvas");
  const box = (await canvas.boundingBox())!;
  await page.mouse.move(box.x + 100, box.y + 200);
  await page.mouse.down();
  await page.mouse.move(box.x + 250, box.y + 300, { steps: 8 });
  await page.mouse.up();
  await page.getByRole("banner").getByRole("button", { name: "Allega alla chat" }).click();
  // The way back moves one step in the window's history, so the picture arrives in the chat itself.
  await expect(page).toHaveURL(/#\/ask\/c-bayes$/);
  await expect(page.getByAltText("Lavagna")).toBeVisible();
});

test("a chat made from a lesson keeps its way back through a reload", async () => {
  test.setTimeout(90_000);
  const { page } = walk;
  await rows.find((row) => row.page === "/ask/:chatId?")!.reach(walk);
  await page.reload();
  await expect(page.locator(".ask-bar-name")).toBeVisible();
  await expect(backControl(page)).toHaveText("Successioni e serie di funzioni");
  await backControl(page).click();
  await expect(page).toHaveURL(new RegExp(`#${exam}/lesson/t-serie`));
});

test("a part moved to inside the lesson is one entry: one press leaves the lesson", async () => {
  test.setTimeout(90_000);
  const { page } = walk;
  await rows[0]!.reach(walk);
  await page.getByRole("navigation", { name: "Parti del capitolo" }).getByRole("link", { name: /Interno, esterno, frontiera/ }).click();
  await expect(page).toHaveURL(/lesson\/t-fun\?part=2$/);
  await expect(backControl(page)).toHaveText(EXAM);
  await backControl(page).click();
  await expect(page).toHaveURL(new RegExp(`#${exam}$`));
});

test("a map names its exam as text when the back control leads there, and links it when the control leads elsewhere", async () => {
  test.setTimeout(90_000);
  const { page } = walk;
  const examLink = page.locator(".px-map-sub").getByRole("link", { name: /^Apri l.esame/ });
  const examName = page.locator(".px-map-sub").getByText(EXAM, { exact: true });
  const mapRows = rows.filter((row) => row.page === "/maps/:subjectId/:topicId?");
  // From the exam: one control to the exam, the back control, and the line under the title is its name.
  await mapRows.find((row) => row.how === "a map from the exam's Mappe")!.reach(walk);
  await expect(backControl(page)).toHaveText(EXAM);
  await expect(examName).toBeVisible();
  await expect(examLink).toHaveCount(0);
  // From Mappe: the back control says Mappe, and the line is the only way to the exam.
  await mapRows.find((row) => row.how === "a map from Mappe")!.reach(walk);
  await expect(backControl(page)).toHaveText("Mappe");
  await expect(examLink).toBeVisible();
});

test("A, B, back to A, then C: C goes back to A", async () => {
  test.setTimeout(90_000);
  const { page } = walk;
  await rows[1]!.reach(walk);
  await backControl(page).click();
  await expect(page).toHaveURL(new RegExp(`#${exam}$`));
  await side(page).getByRole("button", { name: "Quaderno degli errori" }).click();
  await expect(backControl(page)).toHaveText(EXAM);
  await backControl(page).click();
  await expect(page).toHaveURL(new RegExp(`#${exam}$`));
});

test("the sidebar lights the section the page came from, and every row opens its section's main page", async () => {
  test.setTimeout(90_000);
  const { page } = walk;
  const sections = page.getByRole("navigation", { name: "Sezioni" });
  const row = (name: string) => sections.getByRole("link", { name, exact: true });
  // A map opened from an exam keeps Esami lit. Settings opened over that map lights no study row, since no study page
  // shows while it is open.
  await rows[1]!.reach(walk);
  await expect(lit(page)).toHaveAccessibleName("Esami");
  await page.getByRole("button", { name: /^Profilo/ }).click();
  await clickSettled(page, page.getByRole("menuitem", { name: "Impostazioni" }));
  await expect(page).toHaveURL(/#\/settings$/);
  await expect(lit(page)).toHaveCount(0);
  // The rows go to the sections' main pages, whatever page the student left them on.
  await row("Mappe").click();
  await expect(page).toHaveURL(/#\/maps$/);
  await expect(lit(page)).toHaveAccessibleName("Mappe");
  await expect(backControl(page)).toHaveCount(0);
  await row("Esami").click();
  await expect(page).toHaveURL(/#\/exams$/);
  await expect(lit(page)).toHaveAccessibleName("Esami");
  // A chat lights its own row and nothing else.
  await page.locator(".px-side-chats").getByRole("link", { name: /Teorema di Bayes/ }).click();
  await expect(page).toHaveURL(/#\/ask\/c-bayes$/);
  await expect(lit(page)).toHaveCount(1);
  await expect(lit(page)).toHaveAccessibleName(/Teorema di Bayes/);
  await expect(backControl(page)).toHaveCount(0);
  // Vai goes straight to a section's root, and Indietro has nothing to do from there.
  await walk.app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById("maps")?.click());
  await expect(page).toHaveURL(/#\/maps$/);
  await expect(lit(page)).toHaveAccessibleName("Mappe");
  await expect(backControl(page)).toHaveCount(0);
});

test("Vai > Mappe does what the sidebar's row does, also on Mappe opened from an exam", async () => {
  test.setTimeout(90_000);
  const { page, app } = walk;
  await fromExam(async () => undefined)(walk);
  await side(page).getByRole("link", { name: "Tutte le mappe" }).click();
  await expect(page).toHaveURL(/#\/maps\?subject=s-an$/);
  // Mappe keeps the section of the exam it was opened from.
  await expect(lit(page)).toHaveAccessibleName("Esami");
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById("maps")?.click());
  await expect(lit(page)).toHaveAccessibleName("Mappe");
  await expect(page).toHaveURL(/#\/maps$/);
  // Again, from the page the row opened: nothing is added to the history, and the row stays lit.
  const length = await page.evaluate(() => history.length);
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById("maps")?.click());
  await expect(lit(page)).toHaveAccessibleName("Mappe");
  expect(await page.evaluate(() => history.length)).toBe(length);
});

test("the label follows the app's language, also after a reload", async () => {
  test.setTimeout(90_000);
  const { page } = walk;
  await start(page, "#/exams", "Esami");
  await page.getByRole("button", { name: /^(Altro su Esami|More for Exams)$/ }).click();
  await clickSettled(page, page.getByRole("menuitem", { name: "Quaderno degli errori" }));
  await expect(backControl(page)).toHaveText("Esami");
  await page.evaluate(() => localStorage.setItem("pyxis.lang", "en"));
  await page.reload();
  await expect(page.getByRole("button", { name: "Back to Exams" })).toHaveText("Exams");
  await page.evaluate(() => localStorage.setItem("pyxis.lang", "it"));
  await page.reload();
  await expect(backControl(page)).toHaveText("Esami");
});

test("the first page of a window goes back to its parent", async () => {
  test.setTimeout(90_000);
  await walk.app.close();
  const app = await launchPyxis({ userData, env: { PYXIS_ROUTE: `${exam}/lesson/t-fun?part=1` } });
  const page = await app.firstWindow();
  walk = { app, page };
  await expect(page.getByRole("heading", { level: 1, name: "Intorni e distanza" })).toBeVisible();
  await expect(backControl(page)).toHaveAccessibleName(`Torna a ${EXAM}`);
  await backControl(page).click();
  await expect(page).toHaveURL(new RegExp(`#${exam}$`));
  // The exam took the lesson's place, so the window has nothing behind it.
  expect(await page.evaluate(() => (history.state as { idx?: number } | null)?.idx ?? 0)).toBe(0);
});

/** The label and the address of the back control, and one press of it. */
async function expectBackToExam(page: Page) {
  await expect(backControl(page)).toHaveAccessibleName(`Torna a ${EXAM}`);
  await expect(backControl(page)).toHaveText(EXAM);
}

test("a study session of an exam is left in one step, however many pages it went through", async () => {
  test.setTimeout(120_000);
  const { page, app } = walk;
  await start(page, `#${exam}`, EXAM);
  await page.getByRole("button", { name: /^Successioni e serie di funzioni/ }).click();
  await page.getByRole("button", { name: "Lezione, da fare" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Successioni e serie di funzioni" })).toBeVisible();
  await expectBackToExam(page);
  // The lesson's exercises, then the quiz of the topic: each opens from the one before it.
  await page.getByRole("button", { name: "Scegli altro" }).click();
  await page.getByRole("menuitem", { name: /^Esercizi/ }).click();
  await expect(page).toHaveURL(/#\/plans\/p-an2\/practice\/t-serie$/);
  await expectBackToExam(page);
  await page.getByRole("button", { name: "Fai il quiz" }).click();
  await expect(page).toHaveURL(/#\/plans\/p-an2\/quiz\/t-serie$/);
  await expectBackToExam(page);
  // One press leaves all three, and Vai > Indietro does the same from the same place.
  await backControl(page).click();
  await expect(page).toHaveURL(new RegExp(`#${exam}$`));
  await page.getByRole("button", { name: /^Successioni e serie di funzioni/ }).click();
  await page.getByRole("button", { name: "Lezione, da fare" }).click();
  await page.getByRole("button", { name: "Scegli altro" }).click();
  await page.getByRole("menuitem", { name: /^Esercizi/ }).click();
  await page.getByRole("button", { name: "Fai il quiz" }).click();
  await expect(page).toHaveURL(/#\/plans\/p-an2\/quiz\/t-serie$/);
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById("back")?.click());
  await expect(page).toHaveURL(new RegExp(`#${exam}$`));
});

test("the results, the review of their mistakes and its cards are left in one step, to the exam", async () => {
  test.setTimeout(120_000);
  const { page, app } = walk;
  await start(page, `#${exam}`, EXAM);
  await page.getByRole("button", { name: /^Funzioni di più variabili/ }).click();
  // "Già creati": the quiz made earlier, answered wrong and handed in, which shows its results on the same page.
  await page.getByRole("button", { name: /^Quiz · / }).click();
  await expect(page).toHaveURL(/#\/plans\/p-an2\/quiz\/t-fun\?attempt=/);
  await page.getByRole("button", { name: "A Vero" }).click();
  await page.getByRole("button", { name: "Consegna" }).first().click();
  await expect(page.locator(".px-res-title")).toBeVisible();
  await expectBackToExam(page);
  // The results offer the review of the mistake as the one primary action, and the exam under it.
  await expect(page.locator(".px-res .ant-btn-primary")).toHaveText("Rivedi l'errore");
  await expect(page.getByRole("button", { name: "Torna all'esame", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Rivedi l'errore", exact: true }).click();
  await expect(page).toHaveURL(/#\/plans\/p-an2\/review\?from=/);
  await expect(page.getByRole("heading", { level: 2, name: "Rivedi gli errori" })).toBeVisible();
  await expectBackToExam(page);
  await page.getByRole("button", { name: "Inizia il ripasso" }).click();
  await expect(page).toHaveURL(/#\/plans\/p-an2\/review\/(cards|questions)/);
  await expectBackToExam(page);
  // Three pages deep, one press of the control, the menu's Indietro or the mouse's back button lands on the exam.
  await backControl(page).click();
  await expect(page).toHaveURL(new RegExp(`#${exam}$`));
  // The steps stay ahead in the window's history, so Avanti returns to the first of them.
  await app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById("forward")?.click());
  await expect(page).toHaveURL(/#\/plans\/p-an2\/quiz\/t-fun\?attempt=/);
});

test("a study page opened from outside the exam goes back to where it was opened from", async () => {
  test.setTimeout(120_000);
  const { page } = walk;
  // Flashcard lists the exam's topics, and each opens the exam's cards for it: a study page, but not reached from the exam.
  await start(page, "#/flashcards", "Flashcard");
  await page.getByRole("link", { name: /^Funzioni di più variabili/ }).click();
  await expect(page).toHaveURL(/#\/plans\/p-an2\/cards\/t-fun$/);
  await expect(backControl(page)).toHaveAccessibleName("Torna a Flashcard");
  await backControl(page).click();
  await expect(page).toHaveURL(/#\/flashcards$/);
});

/**
 * Opens `path` as a link inside the app would, a push on the window's history. The app has no link from a chat or a map
 * to a study page of an exam yet, so the test asks the router, which the root component holds, to go there.
 */
async function pushRoute(page: Page, path: string) {
  await page.evaluate((to) => {
    const node = document.querySelector("main") ?? document.body;
    const key = Object.keys(node).find((name) => name.startsWith("__reactFiber$"))!;
    type Fiber = { return: Fiber | null; memoizedProps?: { router?: { navigate: (to: string) => Promise<void> } } };
    let fiber = (node as unknown as Record<string, Fiber>)[key] ?? null;
    while (fiber && !fiber.memoizedProps?.router?.navigate) fiber = fiber.return;
    void fiber!.memoizedProps!.router!.navigate(to);
  }, path);
}

test("a button that says «Torna all'esame» goes to the exam, also when the study session began outside it", async () => {
  test.setTimeout(120_000);
  const { page } = walk;
  await page.evaluate(() => {
    location.hash = "#/ask/c-bayes";
  });
  await expect(page.locator(".ask-bar-name")).toHaveText("Teorema di Bayes");
  await pushRoute(page, `${exam}/lesson/t-serie?part=1`);
  await expect(page.getByRole("heading", { level: 1, name: "Successioni e serie di funzioni" })).toBeVisible();
  // The bar's control goes back to the chat the lesson was opened from, and the foot's button to the exam.
  await expect(backControl(page)).toHaveAccessibleName("Torna a Teorema di Bayes");
  await page.getByRole("button", { name: "Torna all'esame", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#${exam}$`));
  // The results of a quiz opened from a chat: the bar's control goes to the chat, the button to the exam.
  await page.evaluate(() => {
    location.hash = "#/ask/c-bayes";
  });
  await expect(page.locator(".ask-bar-name")).toHaveText("Teorema di Bayes");
  await pushRoute(page, `${exam}/quiz/t-fun?attempt=a-fun`);
  await expect(page.locator(".px-res-title")).toBeVisible();
  await expect(backControl(page)).toHaveAccessibleName("Torna a Teorema di Bayes");
  await page.getByRole("button", { name: "Torna all'esame", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#${exam}$`));
  // Opened from the exam instead, the same button goes back through history, so the exam is not on the trail twice.
  await page.getByRole("button", { name: /^Successioni e serie di funzioni/ }).click();
  await page.getByRole("button", { name: "Lezione, da fare" }).click();
  const length = await page.evaluate(() => history.length);
  await page.getByRole("button", { name: "Torna all'esame", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#${exam}$`));
  expect(await page.evaluate(() => history.length)).toBe(length);
});

/** Answers the card on screen "La sapevo", until the session's end screen shows. */
async function answerAllCards(page: Page) {
  for (let card = 0; card < 4 && !(await page.locator(".px-end-text").isVisible()); card += 1) {
    await page.getByRole("button", { name: "Gira", exact: true }).click();
    await page.getByRole("button", { name: /^La sapevo/ }).click();
    await expect(page.locator(".px-end-text").or(page.getByRole("button", { name: "Gira", exact: true }))).toBeVisible();
  }
  await expect(page.locator(".px-end-text")).toBeVisible();
}

test("the end of a flashcard session of an exam names the exam when it began there, and says nothing of it when it began in Flashcard", async () => {
  test.setTimeout(120_000);
  const { page } = walk;
  // Began in the Flashcard section: the end of the session has no button for the exam, whose name would not be where back goes.
  await start(page, "#/flashcards", "Flashcard");
  await page.getByRole("link", { name: /^Funzioni di più variabili/ }).click();
  await expect(backControl(page)).toHaveAccessibleName("Torna a Flashcard");
  await answerAllCards(page);
  // Learning cards come back in minutes, so the session waits, and "Per oggi basta" is what ends it.
  await expect(page.getByRole("button", { name: "Per oggi basta", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Torna all'esame", exact: true })).toHaveCount(0);
  // Began on the exam: "Torna all'esame" takes its place, and goes back to the exam in one step.
  withWorkspace((db) => {
    db.exec(`INSERT INTO cards(id,plan_id,topic_id,front,back,passage_id,grounding,created_at) VALUES
      ('c-3','p-an2','t-fun','Che cos''è una frontiera?','I punti ogni cui intorno incontra l''insieme e il suo complemento.','ps-3','sources',1),
      ('c-4','p-an2','t-fun','Che cos''è un punto interno?','Un punto con un intorno contenuto nell''insieme.','ps-4','sources',1);`);
  });
  await start(page, `#${exam}`, EXAM);
  await side(page).getByRole("button", { name: /^Ripassa/ }).click();
  await expect(backControl(page)).toHaveAccessibleName(`Torna a ${EXAM}`);
  await answerAllCards(page);
  const toExam = page.getByRole("button", { name: "Torna all'esame", exact: true });
  await expect(toExam).toBeVisible();
  await expect(page.getByRole("button", { name: "Per oggi basta", exact: true })).toHaveCount(0);
  const length = await page.evaluate(() => history.length);
  await toExam.click();
  await expect(page).toHaveURL(new RegExp(`#${exam}$`));
  expect(await page.evaluate(() => history.length)).toBe(length);
});

test("the end of a read page offers the next step, with the way to the exam as the quiet second action", async () => {
  test.setTimeout(120_000);
  const { page } = walk;
  await start(page, `#${exam}`, EXAM);
  await pushRoute(page, `${exam}/intro`);
  await expect(page).toHaveURL(/#\/plans\/p-an2\/intro$/);
  // Not done yet: one primary button marks the page done and opens the next step.
  await expect(page.getByRole("button", { name: "Fatto", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Fatto, continua", exact: true }).click();
  await expect(page).not.toHaveURL(/#\/plans\/p-an2\/intro$/);
  // Read and done: Continua opens the step the plan suggests, and the exam is the quiet second action.
  await start(page, `#${exam}`, EXAM);
  await pushRoute(page, `${exam}/intro`);
  const end = page.locator(".px-reader-end");
  await expect(end.getByRole("button", { name: "Continua", exact: true })).toBeVisible();
  await expect(end.locator(".ant-btn-primary")).toHaveText("Continua");
  const length = await page.evaluate(() => history.length);
  await end.getByRole("button", { name: "Torna all'esame", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#${exam}$`));
  expect(await page.evaluate(() => history.length)).toBe(length);
});

test("an archived exam's introduction, read to the end, returns to the exam behind it", async () => {
  test.setTimeout(120_000);
  const { page } = walk;
  // The row above read the introduction. It is unread again, and the exam is set aside, so no step follows it.
  withWorkspace((db) =>
    db.exec(`DELETE FROM learning_events WHERE kind = 'lesson_completed' AND plan_id = 'p-an2'
      AND json_extract(payload_json, '$.activity') = 'intro'`),
  );
  await page.evaluate(() => window.pyxis.invoke("plans.archive", { planId: "p-an2", archived: true }));
  try {
    await page.reload();
    await start(page, `#${exam}`, EXAM);
    await pushRoute(page, `${exam}/intro`);
    await expect(page).toHaveURL(/#\/plans\/p-an2\/intro$/);
    const length = await page.evaluate(() => history.length);
    await page.getByRole("button", { name: "Fatto, torna all'esame", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`#${exam}$`));
    expect(await page.evaluate(() => history.length)).toBe(length);
  } finally {
    await page.evaluate(() => window.pyxis.invoke("plans.archive", { planId: "p-an2", archived: false }));
  }
});

test("every page with a back control has a row", () => {
  const router = readFileSync(join(process.cwd(), "src/renderer/src/app/router.tsx"), "utf8");
  const routes = [...router.matchAll(/\bpath: "([^"]+)"/g)]
    .map((match) => match[1]!)
    .filter((path) => path !== "/")
    .map((path) => (path.startsWith("/") || path === "*" ? path : `/${path}`));
  // Pages that have no back control: sidebar sections, redirects, the gallery.
  const none = new Set([
    "/exams",
    "/exams/library",
    "/maps",
    "/flashcards",
    // The old addresses redirect: the row of the page they lead to covers them.
    "/exams/cards",
    "/exams/planner",
    "/settings/subjects",
    "/dev/gallery",
    "*",
  ]);
  const walked = new Set(rows.map((row) => row.page));
  // Study pages that open only on a session of their own (a review in progress, a handed-in simulation, past papers)
  // share the bar's control with the rows above.
  const shared = new Set([
    "/plans/:planId/past",
    "/plans/:planId/review/cards",
    "/plans/:planId/review/questions",
    "/plans/:planId/exam/:attemptId",
  ]);
  expect(routes.filter((route) => !walked.has(route) && !none.has(route) && !shared.has(route))).toEqual([]);
});

test("a page reached with nothing to return to puts the focus on its heading with no box around it, and Tab still draws the ring", async () => {
  test.setTimeout(90_000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-heading-focus-"));
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    const side = page.getByRole("complementary", { name: "Barra laterale" });
    await side.getByRole("link", { name: /^Flashcard/ }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Flashcard" })).toBeVisible();
    // A student on the keyboard, whose focus rings show, reaches an address with no control to return to, as a link
    // from outside the page: the heading takes the focus for a screen reader.
    await page.keyboard.press("Tab");
    await page.evaluate(() => {
      location.hash = "#/exams";
    });
    const heading = page.getByRole("heading", { level: 1, name: "Esami" });
    await expect(heading).toBeFocused();
    expect(await heading.evaluate((element) => getComputedStyle(element).outlineStyle)).toBe("none");
    // The student's own Tab lands on a control, which draws the ring.
    await page.keyboard.press("Tab");
    const ring = await page.evaluate(() => {
      const active = document.activeElement as HTMLElement;
      return active === document.body ? null : getComputedStyle(active).outlineStyle;
    });
    expect(ring).toBe("solid");
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});
