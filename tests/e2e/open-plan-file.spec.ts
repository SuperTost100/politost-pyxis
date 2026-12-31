import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchPyxis, setUp } from "./app-under-test";
import { expectNoAxeViolations } from "./axe";
import { animationsSettled, clickSettled } from "./settled";
import { SHOTS, saveShot } from "./shots";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams } from "./doors";
import { putBlob } from "../../src/core/blobs";
import { docxOf } from "../../src/core/sources/test-office";
import { partText, recapText } from "./part-texts";
import { importPickedSource } from "./picked-source";
import { seedPlan, seedSource, seedSubjects } from "./seed";


const plan = (title: string, extra: object = {}) =>
  JSON.stringify({
    version: 2,
    id: `plan-${title}`,
    createdAt: 1_760_000_000_000,
    title,
    topics: [{ id: "t", title: "Moti", position: 0 }],
    nodes: [],
    cards: [{ front: "$v$", back: "Velocità", topic: 0 }],
    ...extra,
  });

async function start(args: string[]) {
  const userData = mkdtempSync(join(tmpdir(), "pyxis-open-plan-"));
  const app = await launchPyxis({ userData, args });
  return setUp(app, userData, async () => {
    const page = await app.firstWindow();
    return { app, page, userData };
  });
}

async function skipSetup(page: Page) {
  await page.getByRole("button", { name: "Salta" }).click();
  await fromChiediToExams(page);
}

async function shoot(page: Page, name: string) {
  if (!SHOTS) return;
  for (const width of [1280, 640])
    for (const theme of ["light", "dark"] as const) {
      await page.setViewportSize({ width, height: 900 });
      await page.evaluate((source) => window.pyxis.setAppearance(source), theme);
      await animationsSettled(page);
      await saveShot(page, `${name}-${width}-${theme}.png`, { fullPage: true });
    }
}

test("a plan file named on the command line opens the import review once setup is done", async () => {
  test.setTimeout(120000);
  const dir = mkdtempSync(join(tmpdir(), "pyxis-open-plan-file-"));
  const file = join(dir, "Fisica prestata.pyxis");
  writeFileSync(file, plan("Fisica prestata"));
  const { app, page, userData } = await start([file]);
  try {
    // Onboarding blocks the jump; the file waits. Setup ends on Chiedi and the file opens from there, so the window is not
    // sent to Esami in between: a click on the sidebar that lands after the file's jump would leave the review.
    await page.getByRole("button", { name: "Salta" }).click();
    await expect(page).toHaveURL(/#\/exams\/get$/);
    await expect(page.locator(".px-import-review")).toContainText("Fisica prestata");
    await page.getByRole("button", { name: "Aggiungi ai miei esami", exact: true }).click();
    await expect(page).toHaveURL(/#\/plans\//);

    // Open With on macOS, and a second launch elsewhere, hand the same file over again.
    await app.evaluate(({ app: electron }, path) => {
      electron.emit("open-file", { preventDefault() {} }, path);
    }, file);
    await expect(page.locator(".px-import-review")).toContainText("Fisica prestata");
    // The same file imported before: the date and the choice to import a copy anyway.
    await expect(page.locator(".px-import-review .px-notice")).toContainText("Già importato il");
    await expect(page.getByRole("button", { name: "Aggiungi una copia lo stesso" })).toBeVisible();
    await shoot(page, "duplicate");
    await page.getByRole("button", { name: "Aggiungi una copia lo stesso" }).click();
    await expect(page).toHaveURL(/#\/plans\//);
    const plans = await page.evaluate(() => window.pyxis.invoke("plans.list", {}));
    expect(plans.filter((p: { title: string }) => p.title === "Fisica prestata")).toHaveLength(2);

    const second = join(dir, "Analisi.pyxis");
    writeFileSync(second, plan("Analisi"));
    await app.evaluate(({ app: electron }, path) => {
      electron.emit("second-instance", {}, ["/usr/bin/pyxis", path], "/");
    }, second);
    await expect(page.locator(".px-import-review")).toContainText("Analisi");
    await expect(page.locator(".px-import-review .px-notice")).toHaveCount(0);
  } finally {
    await app.close();
    removeTestFolder(userData);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an import still under way when the student goes back finishes without taking them to the imported exam", async () => {
  test.setTimeout(120000);
  const dir = mkdtempSync(join(tmpdir(), "pyxis-open-plan-file-"));
  const file = join(dir, "Fisica prestata.pyxis");
  writeFileSync(file, plan("Fisica prestata"));
  const userData = mkdtempSync(join(tmpdir(), "pyxis-open-plan-"));
  // The core holds the import back, so the student can go back while it is under way.
  const app = await launchPyxis({ userData, args: [file], env: { PYXIS_E2E_READ_DELAY: "plans.import=2500" } });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await expect(page).toHaveURL(/#\/exams\/get$/);
    await page.getByRole("button", { name: "Aggiungi ai miei esami", exact: true }).click();
    await page.getByRole("button", { name: /^Torna a / }).click();
    await expect(page).toHaveURL(/#\/(exams|ask)$/);
    const where = await page.evaluate(() => location.hash);
    // The import ends while the student is elsewhere: the exam is made, and the window stays where they went.
    await expect
      .poll(() => page.evaluate(() => window.pyxis.invoke("plans.list", {}).then((plans) => plans.length)))
      .toBe(1);
    await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
    expect(await page.evaluate(() => location.hash)).toBe(where);
    await page.evaluate(() => {
      location.hash = "/exams";
    });
    await expect(page.locator("a.px-exams-row", { hasText: "Fisica prestata" })).toBeVisible();
  } finally {
    await app.close();
    removeTestFolder(userData);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("main refuses a name or type that is not a plan file, and the renderer cannot choose a path", async () => {
  test.setTimeout(120000);
  const dir = mkdtempSync(join(tmpdir(), "pyxis-open-plan-file-"));
  const { app, page, userData } = await start([]);
  try {
    await skipSetup(page);
    // The bridge takes no argument: there is no way to ask main for a path.
    expect(await page.evaluate(() => window.pyxis.openedPlan.take.length)).toBe(0);
    expect(await page.evaluate(() => window.pyxis.openedPlan.take())).toBeNull();
    const text = join(dir, "notes.txt");
    writeFileSync(text, "{}");
    await app.evaluate(({ app: electron }, path) => {
      electron.emit("open-file", { preventDefault() {} }, path);
    }, text);
    expect(await page.evaluate(() => window.pyxis.openedPlan.take())).toBeNull();
    const folder = join(dir, "folder.pyxis");
    mkdirSync(folder);
    await app.evaluate(({ app: electron }, path) => {
      electron.emit("open-file", { preventDefault() {} }, path);
    }, folder);
    await expect(page.getByText("Quel file non è un esame di Pyxis.")).toBeVisible();
    await expect(page.locator(".px-import-review")).toHaveCount(0);
  } finally {
    await app.close();
    removeTestFolder(userData);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a .pyxis file dropped on the window opens the import review, and other drops do nothing", async () => {
  test.setTimeout(120000);
  const { app, page, userData } = await start([]);
  try {
    await skipSetup(page);
    const drop = (name: string, content: string) =>
      page.evaluate(
        ({ name, content }) => {
          const transfer = new DataTransfer();
          transfer.items.add(new File([content], name));
          const over = new DragEvent("dragover", { dataTransfer: transfer, bubbles: true, cancelable: true });
          document.body.dispatchEvent(over);
          document.body.dispatchEvent(new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true }));
          return over.defaultPrevented;
        },
        { name, content },
      );
    await drop("notes.txt", "{}");
    await expect(page).toHaveURL(/#\/exams$/);
    expect(await drop("Dropped.pyxis", plan("Dropped"))).toBe(true);
    await expect(page).toHaveURL(/#\/exams\/get$/);
    await expect(page.locator(".px-import-review")).toContainText("Dropped");
    // A file that is not a plan says why instead of failing silently.
    await drop("Broken.pyxis", "not json");
    await expect(page.getByText("Questo file non è un esame di Pyxis.")).toBeVisible();
    await drop("Newer.pyxis", JSON.stringify({ version: 9, title: "x", topics: [], nodes: [], cards: [] }));
    await expect(page.getByText(/versione più recente di Pyxis/)).toBeVisible();
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a plan with broken exercises names the problem and imports the rest", async () => {
  test.setTimeout(120000);
  const { app, page, userData } = await start([]);
  try {
    await skipSetup(page);
    await page.goto(page.url().replace(/#.*$/, "#/exams/get"));
    // The page loads on its first visit; until then the previous page and its own file input are still there.
    await expect(page.getByRole("heading", { level: 1, name: "Apri un esame condiviso" })).toBeVisible();
    const broken = plan("Con esercizi rotti", {
      exercises: [
        {
          id: "e1",
          sourceId: null,
          passageId: "nowhere",
          prompt: "Quanto vale?",
          answer: "2",
          locator: { kind: "generated", topicId: "t" },
          grounding: "general",
        },
      ],
    });
    await page.locator('input[type="file"]').first().setInputFiles({
      name: "rotto.pyxis",
      mimeType: "application/json",
      buffer: Buffer.from(broken),
    });
    await expect(page.locator(".px-import-review")).toBeVisible();
    await page.getByRole("button", { name: "Aggiungi ai miei esami", exact: true }).click();
    const notice = page.locator(".px-import-review .px-notice");
    await expect(notice).toContainText("Nel file manca un brano citato dall'esame.");
    await expect(notice).toContainText("Il problema è solo negli esercizi");
    expect(await page.evaluate(() => window.pyxis.invoke("plans.list", {}))).toHaveLength(0);
    await shoot(page, "partial");
    await page.getByRole("button", { name: "Importa il resto" }).click();
    await expect(page).toHaveURL(/#\/plans\//);
    const plans = await page.evaluate(() => window.pyxis.invoke("plans.list", {}));
    expect(plans.map((p: { title: string }) => p.title)).toEqual(["Con esercizi rotti"]);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a plan broken outside the exercises and maps offers nothing to leave out", async () => {
  test.setTimeout(120000);
  const { app, page, userData } = await start([]);
  try {
    await skipSetup(page);
    await page.goto(page.url().replace(/#.*$/, "#/exams/get"));
    // The page loads on its first visit; until then the previous page and its own file input are still there.
    await expect(page.getByRole("heading", { level: 1, name: "Apri un esame condiviso" })).toBeVisible();
    const broken = plan("Senza argomento", {
      nodes: [{ title: "Passo", kind: "learn", position: 0, topic: 7 }],
    });
    await page.locator('input[type="file"]').first().setInputFiles({
      name: "rotto.pyxis",
      mimeType: "application/json",
      buffer: Buffer.from(broken),
    });
    await page.getByRole("button", { name: "Aggiungi ai miei esami", exact: true }).click();
    const notice = page.locator(".px-import-review .px-notice");
    await expect(notice).toContainText("rimanda a un argomento che non c'è nel file");
    await expect(page.getByRole("button", { name: "Importa il resto" })).toHaveCount(0);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

const HELLO_SHA = "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";
const OTHER_SHA = "a".repeat(64);
const day = Date.UTC(2027, 1, 2, 12);
const lesson = (id: string, topic: number) => ({
  id,
  topic,
  kind: "lesson",
  body: { markdown: "Testo" },
  passageIds: [],
  grounding: null,
  provider: null,
  model: null,
});

/** An exam as a student would share it: a path, what comes with it, an exam day, one original inside and one not. */
const shared = (title: string, extra: object = {}) =>
  plan(title, {
    author: "Marco Bianchi",
    topics: [
      { id: "t0", title: "Successioni e serie di funzioni", position: 0 },
      { id: "t1", title: "Funzioni di più variabili", position: 1 },
      { id: "t2", title: "Formula di Taylor", position: 2 },
    ],
    cards: [
      { front: "a", back: "b", topic: 0 },
      { front: "c", back: "d", topic: 0 },
      { front: "e", back: "f", topic: 1 },
    ],
    items: [
      lesson("l0", 0),
      lesson("l1", 0),
      { ...lesson("q0", 0), kind: "quiz", body: { questions: [] } },
      lesson("l2", 1),
    ],
    sessions: [{ date: day, time: "09:00", label: "Scritto" }],
    sources: [
      { id: "s1", title: "Dispensa del corso, 2026", sha: HELLO_SHA, bytes: 5, data: Buffer.from("hello").toString("base64") },
      { id: "s2", title: "Bramanti, Pagani, Salsa", sha: OTHER_SHA, bytes: 9 },
    ],
    ...extra,
  });

async function openReview(page: Page, name: string, text: string) {
  await page.goto(page.url().replace(/#.*$/, "#/exams/get"));
  await expect(page.getByRole("heading", { level: 1, name: /^(Apri un esame condiviso|Open a shared exam)$/ })).toBeVisible();
  await page.locator('input[type="file"]').first().setInputFiles({
    name,
    mimeType: "application/json",
    buffer: Buffer.from(text),
  });
  await expect(page.locator(".px-import-review")).toBeVisible();
}

test("the review page shows the exam as it will be, holds it still while it is added, and ends on the exam", async () => {
  test.setTimeout(120000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-open-plan-"));
  const app = await launchPyxis({ userData, env: { PYXIS_E2E_READ_DELAY: "plans.import=3000" } });
  try {
    const page = await app.firstWindow();
    await skipSetup(page);
    const text = shared("Analisi Matematica 2");
    await openReview(page, "Analisi Matematica 2.pyxis", text);
    const review = page.locator(".px-import-review");
    // The page opens on its title, so a screen reader starts there.
    await expect(page.getByRole("heading", { level: 1, name: "Analisi Matematica 2" })).toBeFocused();
    // The file's name and size, who shared it, the exam day.
    await expect(review.locator(".px-import-file")).toContainText("Analisi Matematica 2.pyxis · ");
    await expect(review.locator(".px-import-file")).toContainText(/\d+(,\d+)? (B|kB|MB)/);
    await expect(review.locator(".px-exam-date")).toContainText("Scritto martedì 2 febbraio 2027, ore 09:00");
    await expect(review.locator(".px-exam-date")).toContainText("condiviso da Marco Bianchi, il");
    // The path, with what the file holds for each topic, and the exam as its last step.
    const rows = review.getByRole("list", { name: "Percorso" }).getByRole("listitem");
    await expect(rows).toHaveCount(4);
    await expect(rows.nth(0)).toContainText("Successioni e serie di funzioni");
    await expect(rows.nth(0)).toContainText("2 lezioni · quiz · 2 flashcard");
    await expect(rows.nth(1)).toContainText("1 lezione · 1 flashcard");
    await expect(rows.nth(2)).not.toContainText("lezion");
    await expect(rows.nth(3)).toContainText("Scritto");
    // What comes with the file, and the material: one inside the file, one that is nowhere.
    const arrive = review.getByRole("region", { name: "Con il file arrivano" });
    await expect(arrive).toContainText("3 lezioni");
    await expect(arrive).toContainText("3 flashcard");
    await expect(arrive).toContainText("Senza i progressi di Marco Bianchi: parti da zero.");
    const material = review.getByRole("region", { name: /^Materiale/ });
    await expect(material).toContainText("2 fonti");
    await expect(material.getByRole("group", { name: "Dispensa del corso, 2026" })).toContainText("Nel file · 5 byte · resta con l'esame");
    const missing = material.getByRole("group", { name: "Bramanti, Pagani, Salsa" });
    await expect(missing).toContainText("Non è nel file");
    await expect(missing.getByRole("combobox", { name: "Che cosa fare con Bramanti, Pagani, Salsa" })).toBeVisible();
    // The footer says what adding does, and its action is a named region the keyboard reaches.
    const footer = page.getByRole("region", { name: "Aggiungere l'esame" });
    await expect(footer).toContainText("Nasce un esame nuovo. Quelli che hai già non cambiano.");
    await expect(footer.getByRole("button", { name: "Annulla" })).toBeEnabled();
    const add = footer.getByRole("button", { name: "Aggiungi ai miei esami", exact: true });
    await add.focus();
    await page.keyboard.press("Enter");
    // While it is added: the work shows in the footer, the path is held still and nothing else can be started.
    await expect(footer.getByRole("status")).toContainText("Aggiungo l'esame…");
    await expect(footer.getByRole("button", { name: "Annulla" })).toBeDisabled();
    await expect(review.locator(".px-xpath-list")).toHaveClass(/is-adding/);
    await expect(missing.getByRole("combobox")).toBeDisabled();
    // Afterwards the page is the exam itself, marked as imported.
    await expect(page).toHaveURL(/#\/plans\//);
    await expect(page.getByRole("heading", { level: 1, name: "Analisi Matematica 2" })).toBeVisible();
    await expect(page.getByText("Esame importato")).toBeVisible();
    const plans = await page.evaluate(() => window.pyxis.invoke("plans.list", {}));
    expect(plans).toHaveLength(1);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

/** An exam of Fisica with a lesson in three written parts on its first topic, and a map made for the whole subject. */
function seedShared(userData: string) {
  const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10000 });
  seedSubjects(db, [{ id: "fisica", name: "Fisica" }]);
  seedSource(db, {
    id: "libro",
    title: "Mazzoldi, Fisica",
    document: { id: "libro-doc" },
    passages: [
      { id: "libro-1", text: "Un vettore ha un modulo, una direzione e un verso.", section: "1.1" },
      { id: "libro-2", text: "La forza è una grandezza vettoriale.", section: "1.2" },
    ],
  });
  seedPlan(db, {
    id: "e-fisica",
    title: "Fisica 1",
    subjectId: "fisica",
    language: "it",
    sourceIds: ["libro"],
    topics: [{ id: "t-vettori", title: "Vettori" }, { id: "t-lavoro", title: "Lavoro" }],
  });
  const row = (table: string, values: Record<string, string | number | null>) =>
    db
      .prepare(`INSERT INTO ${table}(${Object.keys(values).join(",")}) VALUES(${Object.keys(values).map(() => "?").join(",")})`)
      .run(...Object.values(values));
  for (const passage of ["libro-1", "libro-2"]) row("topic_passages", { topic_id: "t-vettori", passage_id: passage });
  row("lesson_outlines", { id: "o", plan_id: "e-fisica", topic_id: "t-vettori", passage_key: "k", origin: "model", grounding: "sources", created_at: 1 });
  const written = [
    { title: "Che cos'è un vettore", kind: "part", text: partText("Modulo e verso"), passages: ["libro-1"] },
    { title: "La forza", kind: "part", text: partText("Forza"), passages: ["libro-2"] },
    { title: "Ripasso del capitolo", kind: "recap", text: recapText, passages: [] },
  ];
  written.forEach(({ title, kind, text, passages }, index) => {
    // The takeaway leaves the text when a part is saved, and becomes its summary.
    const markdown = text.slice(0, text.indexOf("```pyxis-takeaway")).trim();
    row("items", {
      id: `i${index}`,
      plan_id: "e-fisica",
      topic_id: "t-vettori",
      kind: "lesson",
      body_json: JSON.stringify({ cacheKey: JSON.stringify({ kind: "lesson", scopeId: `p${index}`, promptVersion: "part-1|balanced", passageIds: passages }), markdown, passageIds: passages }),
      engine_provider: "claude",
      model_id: "m",
      prompt_template: "lesson.part",
      grounding: "sources",
      created_at: 1,
    });
    for (const passage of passages) row("item_passages", { item_id: `i${index}`, passage_id: passage });
    row("lesson_parts", { id: `p${index}`, outline_id: "o", position: index + 1, kind, title, about: "", passage_ids_json: JSON.stringify(passages), minutes: 5, item_id: `i${index}`, summary: `In breve: ${title}.` });
  });
  const node = (id: string, label: string, parent: string | null, x: number, y: number) => ({ id, label, parent, x, y, pinned: false, sources: ["libro-1"] });
  row("maps", {
    id: "m",
    subject_id: "fisica",
    graph_json: JSON.stringify({
      version: 1,
      maps: [
        {
          id: "mappa",
          title: "Vettori e forze",
          passageIds: ["libro-1"],
          graph: {
            layout: "tree",
            undo: null,
            nodes: [node("r", "Vettori e forze", null, 0, 0), node("a", "Modulo", "r", -130, 160), node("b", "Verso", "r", 130, 160)],
            edges: [{ from: "r", to: "a" }, { from: "r", to: "b" }],
          },
        },
      ],
    }),
    grounding: "sources",
    created_at: 1,
  });
  db.close();
}

test("an exam shared from its page arrives in another Pyxis with its lesson in parts and its map", async () => {
  test.setTimeout(180000);
  const dir = mkdtempSync(join(tmpdir(), "pyxis-shared-exam-"));
  const saved = join(dir, "Fisica 1.pyxis");
  const from = mkdtempSync(join(tmpdir(), "pyxis-open-plan-"));
  const to = mkdtempSync(join(tmpdir(), "pyxis-open-plan-"));
  try {
    const sharing = await launchPyxis({ userData: from, env: { PYXIS_E2E_SAVE: saved } });
    try {
      const page = await sharing.firstWindow();
      await skipSetup(page);
      seedShared(from);
      await page.evaluate(() => {
        location.hash = "/plans/e-fisica";
      });
      await page.getByRole("button", { name: "Impostazioni dell'esame" }).click();
      await page.getByRole("button", { name: "Esporta", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Esporta" });
      await expect(dialog).toContainText("lezioni scritte per intero");
      await animationsSettled(page);
      await saveShot(page, "shared-exam-export.png");
      await clickSettled(page, dialog.getByRole("button", { name: "Salva file", exact: true }));
      await expect(dialog).toBeHidden();
    } finally {
      await sharing.close();
    }

    const receiving = await launchPyxis({ userData: to });
    try {
      const page = await receiving.firstWindow();
      // Wide enough for the lesson's list of parts, which a smaller screen folds into the header.
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await skipSetup(page);
      await openReview(page, "Fisica 1.pyxis", readFileSync(saved, "utf8"));
      const review = page.locator(".px-import-review");
      const arrive = review.getByRole("region", { name: "Con il file arrivano" });
      await expect(arrive).toContainText("1 lezione");
      await expect(arrive).toContainText("1 mappa");
      await expect(review.getByRole("list", { name: "Percorso" }).getByRole("listitem").first()).toContainText("1 lezione · 1 mappa");
      await page.getByRole("button", { name: "Aggiungi ai miei esami", exact: true }).click();
      await expect(page).toHaveURL(/#\/plans\//);

      // The exam's page shows the lesson's parts and the map, as the exam it came from did.
      await expect(page.getByRole("heading", { level: 1, name: "Fisica 1" })).toBeVisible();
      const map = page.locator(".px-exam-maps").getByRole("link", { name: /Vettori e forze/ });
      await expect(map).toBeVisible();
      const path = page.locator(".px-xpath-list");
      await path.getByRole("button", { name: /^Vettori/ }).click();
      const first = path.getByRole("link", { name: /^Parte 1 · Che cos'è un vettore/ });
      await expect(first).toBeVisible();
      await animationsSettled(page);
      await saveShot(page, "shared-exam-imported.png", { fullPage: true });

      const exam = page.url();
      await map.click();
      await expect(page.getByRole("heading", { level: 1, name: "Vettori e forze" })).toBeVisible();
      await expect(page.getByText("Modulo", { exact: true }).first()).toBeVisible();
      await animationsSettled(page);
      await saveShot(page, "shared-exam-map.png");

      await page.goBack();
      await expect(page).toHaveURL(exam);
      if (!(await first.isVisible())) await path.getByRole("button", { name: /^Vettori/ }).click();
      await first.click();
      const parts = page.getByRole("navigation", { name: "Parti del capitolo" });
      for (const title of ["Che cos'è un vettore", "La forza", "Ripasso del capitolo"]) await expect(parts).toContainText(title);
      await expect(page.getByRole("heading", { name: "Modulo e verso: l'idea" })).toBeVisible();
      await animationsSettled(page);
      await saveShot(page, "shared-exam-lesson.png");
    } finally {
      await receiving.close();
    }
  } finally {
    for (const folder of [from, to]) removeTestFolder(folder);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a file whose creation time no date can hold opens its review, which names who shared it without a date", async () => {
  test.setTimeout(120000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-open-plan-"));
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await skipSetup(page);
    await openReview(page, "Analisi Matematica 2.pyxis", shared("Analisi Matematica 2", { createdAt: 1e20 }));
    const line = page.locator(".px-import-review .px-exam-date");
    await expect(line).toContainText("condiviso da Marco Bianchi");
    await expect(line).not.toContainText("condiviso da Marco Bianchi, il");
    await expect(page.getByRole("button", { name: "Aggiungi ai miei esami" })).toBeVisible();
    expect(errors).toEqual([]);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("an imported exam whose file gave a creation time no date can hold opens, dated by its import", async () => {
  test.setTimeout(90_000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-open-plan-"));
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await skipSetup(page);
    const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10_000 });
    try {
      seedPlan(db, { id: "far", title: "Analisi Matematica 2", language: "it", topics: [{ id: "t", title: "Serie" }] });
      // A finite number past the last moment a Date holds, as a hand-edited file can carry; imported on 5 March 2026.
      db.prepare("INSERT INTO settings(key,value_json,updated_at) VALUES('plan-import:far',?,?)").run(
        JSON.stringify({ author: "Marco Bianchi", exportedAt: 1e20 }),
        new Date(2026, 2, 5, 12).getTime(),
      );
    } finally {
      db.close();
    }
    await page.evaluate(() => {
      location.hash = "#/plans/far";
    });
    await page.reload();
    await expect(page.getByRole("heading", { level: 1, name: "Analisi Matematica 2" })).toBeVisible();
    await expect(page.locator(".px-exam-origin")).toHaveText("Esame importatoMarco Bianchi · 5 mar 2026");
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("an original that is not in the file waits for a choice, and a library copy is offered when there is one", async () => {
  test.setTimeout(120000);
  const { app, page, userData } = await start([]);
  try {
    await skipSetup(page);
    // The Library holds a copy of "hello", as a student who added the file themselves would have it.
    const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10000 });
    seedSource(db, { id: "lib-dispensa", title: "Dispensa del corso, 2026", kind: "pdf" });
    db.prepare("UPDATE sources SET blob_sha = ?, mime = 'application/pdf' WHERE id = 'lib-dispensa'").run(
      putBlob(join(userData, "workspace"), Buffer.from("hello"), "application/pdf", "pdf"),
    );
    db.close();
    await page.reload();
    const second = shared("Seconda", {
      id: "plan-seconda",
      sources: [
        { id: "s1", kind: "pdf", title: "Dispensa del corso, 2026", sha: HELLO_SHA, bytes: 5 },
        { id: "s2", kind: "docx", title: "Dispensa del corso, 2026", sha: null, bytes: 7 },
      ],
    });
    await openReview(page, "Seconda.pyxis", second);
    const review = page.locator(".px-import-review");
    // Two files with one title are told apart by their type, as in the Library.
    await expect(review.locator(".px-import-source > b")).toHaveText([
      "Dispensa del corso, 2026 · PDF",
      "Dispensa del corso, 2026 · Word",
    ]);
    const source = review.getByRole("group", { name: "Dispensa del corso, 2026 · PDF" });
    await expect(source).toContainText("Non è nel file, ma ce l'hai in Libreria");
    await expect(source.locator(".ant-select")).toContainText("Usa la copia nella mia Libreria");
    await expect(review.getByRole("button", { name: "Aggiungi ai miei esami", exact: true })).toBeEnabled();
    // Choosing the file on the computer blocks adding until a matching file is given.
    await source.getByRole("combobox").click();
    await page.getByTitle("Cerca il file su questo computer").click();
    const add = review.getByRole("button", { name: "Aggiungi ai miei esami", exact: true });
    await expect(add).toBeDisabled();
    await expect(add).toHaveAccessibleDescription(/^Scegli il file delle fonti che cerchi sul computer/);
    const pick = async (content: string) => {
      const chooser = page.waitForEvent("filechooser");
      await source.getByRole("button", { name: "Scegli il file" }).click();
      await (await chooser).setFiles({ name: "dispensa.pdf", mimeType: "application/pdf", buffer: Buffer.from(content) });
    };
    await pick("hellp");
    await expect(source.getByText("Questo file non è quello atteso dall'esame")).toBeVisible();
    await expect(add).toBeDisabled();
    await pick("hello");
    await expect(source.getByText("Il file corrisponde.")).toBeVisible();
    await expect(add).toBeEnabled();
    await add.click();
    await expect(page).toHaveURL(/#\/plans\//);
    expect(await page.evaluate(() => window.pyxis.invoke("plans.list", {}))).toHaveLength(1);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a damaged file, a file from a newer version and a file that is no plan each say so on the page that opens them", async () => {
  test.setTimeout(120000);
  const { app, page, userData } = await start([]);
  try {
    await skipSetup(page);
    const drop = (name: string, content: string) =>
      page.evaluate(
        ({ name, content }) => {
          const transfer = new DataTransfer();
          transfer.items.add(new File([content], name));
          document.body.dispatchEvent(new DragEvent("drop", { dataTransfer: transfer, bubbles: true, cancelable: true }));
        },
        { name, content },
      );
    await drop("Rotto.pyxis", JSON.stringify({ version: 2, title: 4, topics: [], nodes: [], cards: [] }));
    await expect(page.getByText("Il file è danneggiato o incompleto")).toBeVisible();
    await expect(page.locator(".px-import-review")).toHaveCount(0);
    await drop("Nuovo.pyxis", JSON.stringify({ version: 9, title: "x", topics: [], nodes: [], cards: [] }));
    await expect(page.getByText(/versione più recente di Pyxis/)).toBeVisible();
    await drop("Niente.pyxis", "not json");
    await expect(page.getByText("Questo file non è un esame di Pyxis.")).toBeVisible();
    // A good file after them opens the page, and the notices of the opener are gone.
    await drop("Buono.pyxis", shared("Buono"));
    await expect(page.locator(".px-import-review")).toContainText("Buono");
    // Annulla goes back to where the file was opened from, and nothing was added.
    await page.getByRole("button", { name: "Annulla" }).click();
    await expect(page).toHaveURL(/#\/exams$/);
    expect(await page.evaluate(() => window.pyxis.invoke("plans.list", {}))).toHaveLength(0);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("text in a file is shown as text, and very long values wrap inside the page", async () => {
  test.setTimeout(120000);
  const { app, page, userData } = await start([]);
  try {
    await skipSetup(page);
    const markup = '<img src="x" onerror="window.pwned=1"><script>window.pwned=2</script>';
    const long = "W".repeat(480);
    const text = shared(long, {
      id: "plan-hostile",
      author: markup + "A".repeat(100),
      topics: [
        { id: "t0", title: markup, position: 0 },
        { id: "t1", title: long, position: 1 },
        { id: "t2", title: "U".repeat(300) + " " + "V".repeat(180), position: 2 },
      ],
      sessions: [{ date: day, time: "09:00", label: "S".repeat(80), place: "P".repeat(100) }],
      sources: [
        { id: "s1", title: markup, sha: HELLO_SHA, bytes: 5, data: Buffer.from("hello").toString("base64") },
        { id: "s2", title: long, sha: OTHER_SHA, bytes: 9 },
      ],
    });
    await openReview(page, `${markup}${"N".repeat(150)}.pyxis`, text);
    const review = page.locator(".px-import-review");
    await expect(review.getByRole("heading", { level: 1 })).toHaveText(long);
    // The markup is on the page as characters, and nothing in it ran or was made into an element.
    await expect(review.locator(".px-exam-date")).toContainText("<img");
    await expect(review.locator(".px-import-file")).toContainText("<script>");
    await expect(review.locator("img, script")).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { pwned?: number }).pwned)).toBeUndefined();
    // Nothing is wider than the window, and the action is on screen without scrolling sideways.
    for (const width of [1280, 960, 640]) {
      await page.setViewportSize({ width, height: 800 });
      const overflow = await page.evaluate(() => {
        const wide = [...document.querySelectorAll<HTMLElement>(".px-import-review *")].filter(
          (el) => el.getBoundingClientRect().right > document.documentElement.clientWidth + 1,
        );
        return {
          scroll: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          wide: wide.map((el) => el.className || el.tagName).slice(0, 5),
        };
      });
      expect(overflow, `${width}px`).toEqual({ scroll: 0, wide: [] });
      await expect(page.getByRole("button", { name: "Aggiungi ai miei esami", exact: true })).toBeInViewport();
    }
    await shoot(page, "import-hostile");
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("pictures of the import page in both languages, for the folder PYXIS_SHOTS names", async () => {
  test.skip(!SHOTS, "pictures are saved only when PYXIS_SHOTS names a folder");
  test.setTimeout(900000);
  // The sidebar open and folded, and large text, at the two widths the audit uses.
  const setups = [
    { name: "1280-open", width: 1280, fold: false, large: false },
    { name: "1280-folded", width: 1280, fold: true, large: false },
    { name: "1280-open-large", width: 1280, fold: false, large: true },
    { name: "960-folded", width: 960, fold: true, large: false },
    { name: "960-folded-large", width: 960, fold: true, large: true },
  ];
  for (const language of ["it", "en"] as const)
    for (const setup of setups) {
      const userData = mkdtempSync(join(tmpdir(), "pyxis-open-plan-"));
      const app = await launchPyxis({ userData, env: { PYXIS_E2E_READ_DELAY: "plans.import=9000" } });
      try {
        const page = await app.firstWindow();
        await skipSetup(page);
        await page.evaluate(
          async ({ lang, fold, large }) => {
            localStorage.setItem("pyxis.lang", lang);
            localStorage.setItem("pyxis.side", fold ? "folded" : "open");
            await window.pyxis.invoke("profile.save", { dyslexia: false, textSize: large ? "lg" : "md" });
          },
          { lang: language, fold: setup.fold, large: setup.large },
        );
        await page.setViewportSize({ width: setup.width, height: 800 });
        await page.reload();
        const picture = async (state: string) => {
          for (const theme of ["light", "dark"] as const) {
            await page.evaluate((source) => window.pyxis.setAppearance(source), theme);
            await animationsSettled(page);
            await saveShot(page, `import-${state}-${language}-${theme}-${setup.name}.png`, { fullPage: true });
          }
        };
        await openReview(page, "Analisi Matematica 2.pyxis", shared("Analisi Matematica 2"));
        await picture("1-before");
        await page.locator(".px-import-foot .ant-btn-primary").click();
        await expect(page.locator(".px-import-foot [role=status]")).toBeVisible();
        await picture("2-working");
        await expect(page).toHaveURL(/#\/plans\//, { timeout: 60000 });
        await expect(page.locator(".px-exam-origin")).toBeVisible();
        await picture("3-after");
      } finally {
        await app.close();
        removeTestFolder(userData);
      }
    }
});

/** The ways back besides the control: Vai > Indietro (which ⌘[ and Alt+Left run), and the mouse's back button. */
const ways = {
  control: (page: Page) => page.getByRole("button", { name: /^Torna a / }).click(),
  menu: (page: Page, app: ElectronApplication) =>
    app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById("back")?.click()),
  mouse: (page: Page) =>
    page.evaluate(() => window.dispatchEvent(new MouseEvent("mouseup", { button: 3, bubbles: true, cancelable: true }))),
};
const forwards = {
  control: (page: Page) => page.goForward(),
  menu: (page: Page, app: ElectronApplication) =>
    app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById("forward")?.click()),
  mouse: (page: Page) =>
    page.evaluate(() => window.dispatchEvent(new MouseEvent("mouseup", { button: 4, bubbles: true, cancelable: true }))),
};
const add = (page: Page) => page.getByRole("button", { name: /^Aggiungi (ai miei esami|una copia lo stesso)$/ }).click();

test("after an import the exam's back control reads Esami and every way back leads there, and going forward does not reopen the review", async () => {
  test.setTimeout(180000);
  const { app, page, userData } = await start([]);
  try {
    await skipSetup(page);
    for (const way of ["control", "menu", "mouse"] as const) {
      // Opened from Esami's menu, the way a link or a chosen file is: the opener page, then the review, then the exam.
      await page.getByRole("button", { name: /^(Altro su Esami|More for Exams)$/ }).click();
      await clickSettled(page, page.getByRole("menuitem", { name: "Importa da un link" }));
      await expect(page.getByRole("heading", { level: 1, name: "Apri un esame condiviso" })).toBeVisible();
      await page.locator('input[type="file"]').first().setInputFiles({
        name: "Analisi.pyxis",
        mimeType: "application/json",
        buffer: Buffer.from(shared("Analisi")),
      });
      await expect(page.locator(".px-import-review")).toBeVisible();
      await add(page);
      await expect(page).toHaveURL(/#\/plans\/[^/]+$/);
      const exam = page.url();
      // The import page is a finished step: the control names Esami, not the page that made the exam.
      await expect(page.getByRole("button", { name: /^Torna a / })).toHaveText("Esami");
      await expect(page.getByRole("button", { name: "Torna a Esami" })).toBeVisible();
      await ways[way](page, app);
      await expect(page).toHaveURL(/#\/exams$/);
      // Forward returns to the exam, and the review is not behind or ahead of anything.
      await forwards[way](page, app);
      await expect(page).toHaveURL(exam);
      await expect(page.locator(".px-import-review")).toHaveCount(0);
      await ways[way](page, app);
      await expect(page).toHaveURL(/#\/exams$/);
      // One more step back from Esami goes to where Esami was opened (Chiedi), never to the review; Esami again is the
      // sidebar's row, as it was for the first round.
      await page.goBack();
      await expect(page).toHaveURL(/#\/ask$/);
      await fromChiediToExams(page);
    }
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a file opened from outside leaves Esami as the way back from the exam it made, however the student goes back", async () => {
  test.setTimeout(180000);
  const dir = mkdtempSync(join(tmpdir(), "pyxis-open-plan-file-"));
  const file = join(dir, "Analisi.pyxis");
  writeFileSync(file, shared("Analisi"));
  const { app, page, userData } = await start([file]);
  try {
    await page.getByRole("button", { name: "Salta" }).click();
    for (const way of ["control", "menu", "mouse"] as const) {
      await expect(page).toHaveURL(/#\/exams\/get$/);
      await expect(page.locator(".px-import-review")).toBeVisible();
      await add(page);
      await expect(page).toHaveURL(/#\/plans\/[^/]+$/);
      await expect(page.getByRole("button", { name: /^Torna a / })).toHaveText("Esami");
      await ways[way](page, app);
      await expect(page).toHaveURL(/#\/exams$/);
      await expect(page.locator(".px-import-review")).toHaveCount(0);
      // The same file again, as a second launch or a drop would hand it over.
      await app.evaluate(({ app: electron }, path) => {
        electron.emit("second-instance", {}, ["/usr/bin/pyxis", path], "/");
      }, file);
    }
  } finally {
    await app.close();
    removeTestFolder(userData);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a file picked in the dialog on Esami adds the exam and leaves the window on Esami, with no new entry in its history", async () => {
  test.setTimeout(120000);
  const { app, page, userData } = await start([]);
  try {
    await skipSetup(page);
    const entries = await page.evaluate(() => history.length);
    await page.getByRole("button", { name: /^(Altro su Esami|More for Exams)$/ }).click();
    const chooser = page.waitForEvent("filechooser");
    await clickSettled(page, page.getByRole("menuitem", { name: "Importa da un file .pyxis" }));
    await (await chooser).setFiles({ name: "Analisi.pyxis", mimeType: "application/json", buffer: Buffer.from(shared("Analisi")) });
    const dialog = page.getByRole("dialog", { name: "Importa un esame" });
    await expect(dialog).toBeVisible();
    await clickSettled(page, dialog.getByRole("button", { name: "Aggiungi ai miei esami", exact: true }));
    await expect(dialog).toHaveCount(0);
    await expect(page).toHaveURL(/#\/exams$/);
    expect(await page.evaluate(() => history.length)).toBe(entries);
    await expect(page.getByRole("button", { name: /^Torna a / })).toHaveCount(0);
    await expect(page.locator("a.px-exams-row", { hasText: "Analisi" })).toBeVisible();
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a shared exam without its files takes the text from the Library, and says which file didn't come", async () => {
  test.setTimeout(120000);
  const { app, page, userData } = await start([]);
  try {
    await skipSetup(page);
    const text = "Il lavoro di una forza costante vale F per s.\n\n".repeat(40) + "La potenza è lavoro nel tempo.";
    const mine = await page.evaluate(
      async (text) => (await window.pyxis.invoke("sources.paste", { title: "La mia dispensa", text })).sourceId,
      text,
    );
    const stored = () =>
      page.evaluate(
        async (id) => (await window.pyxis.invoke("sources.list", {})).find((row: { id: string }) => row.id === id) as { status: string; blobSha: string } | undefined,
        mine,
      );
    await expect.poll(async () => (await stored())?.status, { timeout: 30000 }).toBe("ready");
    const { size } = (await page.evaluate((id) => window.pyxis.invoke("sources.panel", { sourceId: id }), mine))!;
    const exam = plan("Fisica prestata", {
      sources: [
        { id: "a", kind: "text", title: "Dispensa", sha: (await stored())!.blobSha, bytes: size, mime: "text/plain" },
        { id: "b", kind: "docx", title: "Appunti di laboratorio", sha: "a".repeat(64), bytes: 10, mime: null },
      ],
    });
    await page.goto(page.url().replace(/#.*$/, "#/exams/get"));
    await expect(page.getByRole("heading", { level: 1, name: "Apri un esame condiviso" })).toBeVisible();
    await page.locator('input[type="file"]').first().setInputFiles({ name: "fisica.pyxis", mimeType: "application/json", buffer: Buffer.from(exam) });
    // The Library copy is the choice already made, so the student only adds the exam.
    await page.getByRole("button", { name: "Aggiungi ai miei esami", exact: true }).click();
    await expect(page).toHaveURL(/#\/plans\//);
    const database = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { readOnly: true });
    const imported = database.prepare("SELECT id, title FROM sources WHERE library = 0").all() as Array<{ id: string; title: string }>;
    database.close();
    const open = (title: string) =>
      page.evaluate(
        (sourceId) => window.dispatchEvent(new CustomEvent("pyxis:source-viewer", { detail: { sourceId } })),
        imported.find((row) => row.title === title)!.id,
      );
    const panel = page.locator("aside.source-panel");
    await open("Dispensa");
    await expect(panel).toContainText("La potenza è lavoro nel tempo.");
    await open("Appunti di laboratorio");
    await expect(panel).toContainText("Questo file non è arrivato con l'esame");
    await expect(panel).not.toContainText("Non ho letto testo qui.");
    await shoot(page, "not-shared");
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a citation from a long Word file marks only its own paragraphs, and opens at their first words", async () => {
  test.setTimeout(120000);
  const { app, page, userData } = await start([]);
  try {
    await skipSetup(page);
    const file = join(userData, "Lavoro.docx");
    const sentence = "il lavoro di una forza costante vale F per s, se la forza agisce lungo lo spostamento e non cambia mentre il corpo si muove.";
    writeFileSync(file, docxOf(Array.from({ length: 70 }, (_, n) => `Paragrafo ${n + 1}: ${sentence}`)));
    const { sourceId } = await importPickedSource(page, app, file);
    const status = () => page.evaluate(async (id) => (await window.pyxis.invoke("sources.panel", { sourceId: id }))?.status, sourceId);
    await expect.poll(status, { timeout: 30000 }).toBe("ready");
    const database = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { readOnly: true });
    const passages = database.prepare("SELECT id, text FROM passages WHERE source_id = ? ORDER BY rowid").all(sourceId) as Array<{ id: string; text: string }>;
    database.close();
    expect(passages.length).toBeGreaterThan(4);
    const panel = page.locator("aside.source-panel");
    const marked = panel.locator(".is-current");
    const numbers = (text: string) => [...text.matchAll(/Paragrafo (\d+):/g)].map((match) => Number(match[1]));
    for (const [name, width, theme] of [["wide", 1280, "light"], ["narrow", 640, "dark"]] as const) {
      await page.evaluate((source) => window.pyxis.setAppearance(source), theme);
      await page.setViewportSize({ width, height: 800 });
      for (const [place, cited] of [["middle", passages[Math.floor(passages.length / 2)]!], ["last", passages.at(-1)!]] as const) {
        await page.evaluate((passageId) => window.dispatchEvent(new CustomEvent("pyxis:source-viewer", { detail: { passageId } })), cited.id);
        const [first] = numbers(cited.text);
        await expect(marked).toContainText(`Paragrafo ${first}:`);
        await expect(marked).toHaveCount(1);
        expect(numbers(await marked.innerText())).toEqual(numbers(cited.text));
        // The rest of the file is still there, around the mark.
        await expect(panel).toContainText("Paragrafo 1:");
        await expect(panel).toContainText("Paragrafo 70:");
        await expect(marked.getByText(`Paragrafo ${first}:`)).toBeInViewport({ ratio: 0.9 });
        await animationsSettled(page);
        await saveShot(page, `cited-word-${place}-${name}.png`);
      }
    }
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a citation of a file the student picked opens in the file's whole text, with the cited passage marked", async () => {
  test.setTimeout(120000);
  const { app, page, userData } = await start([]);
  try {
    await skipSetup(page);
    const text = Array.from({ length: 60 }, (_, n) => `Paragrafo ${n + 1}: il lavoro di una forza costante vale F per s.`).join("\n\n");
    const mine = await page.evaluate(
      async (text) => (await window.pyxis.invoke("sources.paste", { title: "La mia dispensa", text })).sourceId,
      text,
    );
    const status = (id: string) =>
      page.evaluate(async (id) => (await window.pyxis.invoke("sources.panel", { sourceId: id }))?.status, id);
    await expect.poll(() => status(mine), { timeout: 30000 }).toBe("ready");
    const database = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { readOnly: true });
    const read = <T,>(sql: string, ...values: string[]) => database.prepare(sql).all(...values) as T[];
    const [stored] = read<{ sha: string }>("SELECT blob_sha AS sha FROM sources WHERE id = ?", mine);
    const passages = read<{ text: string; locator: string; section: string; start: number; end: number }>(
      "SELECT text, locator_json AS locator, section_path AS section, char_start AS start, char_end AS end FROM passages WHERE source_id = ? ORDER BY rowid",
      mine,
    );
    expect(passages.length).toBeGreaterThan(1);
    const cited = passages.at(-1)!;
    const { size } = (await page.evaluate((id) => window.pyxis.invoke("sources.panel", { sourceId: id }), mine))!;
    // The export of an exam without its files: the passage the exam cites, and nothing else of the file.
    const exam = plan("Fisica prestata", {
      sources: [{ id: "a", kind: "text", title: "Dispensa", sha: stored!.sha, bytes: size, mime: "text/plain" }],
      documents: [{ id: "d", sourceId: "a", version: 1, tree: {} }],
      passages: [
        {
          id: "p",
          sourceId: "a",
          documentId: "d",
          version: 1,
          text: cited.text,
          locator: JSON.parse(cited.locator) as unknown,
          section: cited.section,
          charStart: cited.start,
          charEnd: cited.end,
          textSha: createHash("sha256").update(cited.text).digest("hex"),
          sourceSha: stored!.sha,
        },
      ],
    });
    await page.goto(page.url().replace(/#.*$/, "#/exams/get"));
    await expect(page.getByRole("heading", { level: 1, name: "Apri un esame condiviso" })).toBeVisible();
    await page.locator('input[type="file"]').first().setInputFiles({ name: "fisica.pyxis", mimeType: "application/json", buffer: Buffer.from(exam) });
    await page.getByRole("combobox").click();
    await clickSettled(page, page.locator(".ant-select-item-option", { hasText: "Cerca il file su questo computer" }));
    const chooser = page.waitForEvent("filechooser");
    await page.locator(".px-import-locate").getByRole("button").click();
    await (await chooser).setFiles({ name: "Dispensa.txt", mimeType: "text/plain", buffer: Buffer.from(text) });
    await expect(page.locator(".px-import-locate").getByRole("status")).toBeVisible();
    await page.getByRole("button", { name: "Aggiungi ai miei esami", exact: true }).click();
    await expect(page).toHaveURL(/#\/plans\//);
    const [imported] = read<{ id: string }>("SELECT id FROM sources WHERE library = 0");
    const versions = () => read<{ version: number }>("SELECT version FROM source_documents WHERE source_id = ?", imported!.id).length;
    await expect.poll(versions, { timeout: 30000 }).toBe(2);
    await expect.poll(() => status(imported!.id), { timeout: 30000 }).toBe("ready");
    const [citation] = read<{ id: string }>(
      "SELECT p.id FROM passages p JOIN source_documents d ON d.id = p.document_id WHERE p.source_id = ? AND d.version = 1",
      imported!.id,
    );
    database.close();
    await page.evaluate(
      (passageId) => window.dispatchEvent(new CustomEvent("pyxis:source-viewer", { detail: { passageId } })),
      citation!.id,
    );
    const panel = page.locator("aside.source-panel");
    await expect(panel).toContainText("Paragrafo 1:");
    await expect(panel.locator(".is-current")).toHaveCount(1);
    await expect(panel.locator(".is-current")).toContainText("Paragrafo 60:");
    await shoot(page, "cited-whole-text");
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a map of the whole subject arrives as the exam's own map", async () => {
  test.setTimeout(120_000);
  const dir = mkdtempSync(join(tmpdir(), "pyxis-open-plan-file-"));
  const file = join(dir, "Fisica con mappa.pyxis");
  const labels = ["Cinematica", "Velocità", "Accelerazione", "Traiettoria"];
  const graph = {
    layout: "tree",
    undo: null,
    nodes: labels.map((label, i) => ({ id: `n${i}`, label, parent: i ? "n0" : null, x: 0, y: 0, pinned: false })),
    edges: labels.slice(1).map((_, i) => ({ from: "n0", to: `n${i + 1}` })),
  };
  writeFileSync(
    file,
    plan("Fisica con mappa", {
      maps: [{ id: "row", topic: 0, entries: [{ id: "m", title: "Tutta la fisica", passageIds: [], graph, wholeExam: true }] }],
    }),
  );
  const { app, page, userData } = await start([file]);
  try {
    await page.getByRole("button", { name: "Salta" }).click();
    await page.getByRole("button", { name: "Aggiungi ai miei esami", exact: true }).click();
    await expect(page).toHaveURL(/#\/plans\//);
    const exam = page.url().split("#")[1]!;

    // The exam's page lists it as the whole exam's, and it opens at the exam's own address, under no topic.
    const link = page.locator(".px-exam-aside").getByRole("link", { name: /Tutta la fisica/ });
    await expect(link).toContainText("Tutto l'esame");
    await shoot(page, "exam-map-aside");
    await page.setViewportSize({ width: 1280, height: 800 });
    await link.click();
    await expect(page).toHaveURL(new RegExp(`#${exam}/map(\\?|$)`));
    await expect(page.getByText("Accelerazione").first()).toBeVisible();
    await shoot(page, "exam-map");
    await expectNoAxeViolations(page);

    await page.evaluate(() => {
      location.hash = "/maps";
    });
    await expect(page.getByText("Fisica con mappa · Tutto l'esame")).toBeVisible();
    await shoot(page, "exam-map-tile");

    // Without it the exam's map page offers to make one.
    await page.evaluate(async (planId) => {
      const [map] = await window.pyxis.invoke("maps.list", { planId });
      await window.pyxis.invoke("maps.delete", { planId, mapId: map!.id });
    }, exam.split("/")[2]!);
    await page.evaluate((hash) => {
      location.hash = hash;
    }, `${exam}/map`);
    await page.reload();
    await expect(page.getByRole("heading", { name: "Crea una mappa di questo esame" })).toBeVisible();
    await shoot(page, "exam-map-empty");
    await expectNoAxeViolations(page);
  } finally {
    await app.close();
    removeTestFolder(userData);
    rmSync(dir, { recursive: true, force: true });
  }
});
