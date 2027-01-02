import { expect, test, type ElectronApplication, type Page } from "@playwright/test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { launchPyxis } from "./app-under-test";
import { expectNoAxeViolations } from "./axe";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams } from "./doors";
import { seedLessonBeforeParts } from "./lesson-before-parts";
import { seedPlan, seedSource, seedSubjects } from "./seed";
import { animationsSettled, atRest } from "./settled";
import { partText, recapText } from "./part-texts";
import { saveShot } from "./shots";

// A topic's lesson in parts, with the recorded engine: the plan of the parts, part 1, the part written ahead, a part
// that is not ready yet, a write that fails and Riprova, the recap, a topic of one part, a part without an AI tool, and
// the keys and the narrow window's list.

/** Eight passages of about 3,600 characters: a topic of about 29,000, which Pyxis plans in 3 or 4 parts. */
const passages = Array.from({ length: 8 }, (_, i) => ({
  id: `pa-${i + 1}`,
  text: `Passaggio ${i + 1} del capitolo sulle funzioni di più variabili. `.repeat(62),
  section: `2.${Math.floor(i / 2) + 1}`,
}));

const outline = {
  lessonParts: [
    { title: "Intorni e distanza in $\\mathbb{R}^n$", about: "Misurare la distanza tra due punti.", passages: ["P1", "P2"] },
    { title: "Interno, esterno, frontiera", about: "Dove sta un punto rispetto a un insieme.", passages: ["P3", "P4"] },
    { title: "Insiemi aperti e chiusi", about: "Quando un insieme è aperto o chiuso.", passages: ["P5", "P6"] },
    { title: "Limitati, compatti, connessi", about: "Tre proprietà degli insiemi.", passages: ["P7", "P8"] },
  ],
};

type Started = { app: ElectronApplication; page: Page; userData: string; prompts: string; db: () => DatabaseSync; close: () => Promise<void> };

/** The app with Analisi 2 seeded, the recorded engine answering with `markdown`, and its prompts logged. */
async function start(
  markdown: unknown[],
  topics: Array<{ id: string; title: string; passages: typeof passages }>,
  env: Record<string, string> = {},
): Promise<Started> {
  const userData = mkdtempSync(join(tmpdir(), "pyxis-lesson-parts-"));
  const prompts = join(userData, "plan-prompts.log");
  const app = await launchPyxis({
    userData,
    env: {
      PYXIS_E2E_PLAN_REPLIES: JSON.stringify({ lessonParts: outline, markdown }),
      // Every call takes this long, so the planning and writing states stay on screen while the test reads them.
      PYXIS_E2E_PLAN_DELAY: "1500",
      PYXIS_E2E_PLAN_PROMPTS: prompts,
      ...env,
    },
  });
  const page = await app.firstWindow();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByRole("button", { name: "Salta" }).click();
  await fromChiediToExams(page);
  await page.evaluate(() => window.pyxis.invoke("plans.list", {}));
  const db = () => new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10000 });
  const seeding = db();
  seedSubjects(seeding, [{ id: "an2", name: "Analisi 2" }]);
  seedSource(seeding, {
    id: "bramanti",
    title: "Bramanti, Pagani, Salsa",
    subjectId: "an2",
    document: { id: "bramanti-doc" },
    passages: topics.flatMap((topic) => topic.passages),
  });
  seedPlan(seeding, {
    id: "p-an2",
    subjectId: "an2",
    title: "Analisi Matematica 2",
    language: "it",
    sourceIds: ["bramanti"],
    topics: topics.map(({ id, title }) => ({ id, title })),
  });
  for (const topic of topics)
    for (const passage of topic.passages)
      seeding.prepare("INSERT INTO topic_passages(topic_id,passage_id) VALUES(?,?)").run(topic.id, passage.id);
  seeding.close();
  await page.reload();
  return {
    app,
    page,
    userData,
    prompts,
    db,
    close: async () => {
      await app.close();
      removeTestFolder(userData);
    },
  };
}

const open = (page: Page, topicId: string, part?: number) =>
  page.evaluate((hash) => {
    location.hash = hash;
  }, `/plans/p-an2/lesson/${topicId}${part ? `?part=${part}` : ""}`);

const parts = (page: Page) => page.getByRole("navigation", { name: "Parti del capitolo" });
const continueButton = (page: Page) => page.getByRole("button", { name: /^Continua/ });
/** The letter of the final question's option that reads `text`: options are drawn in their own order. */
async function letterOf(page: Page, text: string): Promise<string> {
  const options = await page.getByRole("region", { name: "Verifica" }).locator(".px-opt-text").allInnerTexts();
  const index = options.findIndex((option) => option.trim() === text);
  expect(index, `"${text}" among ${options.join(", ")}`).toBeGreaterThanOrEqual(0);
  return String.fromCharCode(97 + index);
}

const working = (page: Page, text: string | RegExp) => page.getByRole("status").filter({ hasText: text });

test("a topic never read: Pyxis plans its parts, writes part 1 and one part ahead, and the recap finishes the lesson", async () => {
  test.setTimeout(240_000);
  // Part 3's reply waits for this file, so the test reaches part 3 before it is written.
  const holdDir = mkdtempSync(join(tmpdir(), "pyxis-part-hold-"));
  const hold = join(holdDir, "part-3");
  const { page, prompts, close } = await start(
    [
      { markdown: partText("Intorni") },
      // Part 2, written ahead, comes back twice in a shape the reader cannot show.
      { markdown: "Testo senza sezioni." },
      { markdown: "Ancora testo senza sezioni." },
      { markdown: partText("Frontiera") },
      { markdown: partText("Aperti e chiusi"), hold },
      { markdown: partText("Compatti") },
      { markdown: recapText },
    ],
    [{ id: "t-funzioni", title: "Funzioni di più variabili", passages }],
  );
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    // First open: the chapter is planned in place, with no column yet, and the way back takes the focus.
    await open(page, "t-funzioni");
    await expect(working(page, "Sto dividendo il capitolo in parti")).toBeVisible();
    await expect(page.locator(".px-part-working-status > p")).toBeFocused();
    await expect(parts(page)).toHaveCount(0);
    // The block says what the tool is doing and for how long, outside the status line, so the seconds are not announced.
    await expect(page.locator(".px-part-working-actions .px-activity-note")).toHaveText(/^Ci sto ragionando · 0:\d\d$/);
    await expect(working(page, /Ci sto ragionando/)).toHaveCount(0);
    await saveShot(page, "lesson-parts/planning-it-light.png");
    // The plan is saved: the column fills in with every part, and the block says which part is written.
    await expect(working(page, "Sto scrivendo la parte 1")).toBeVisible();
    await expect(parts(page).getByRole("link")).toHaveCount(5);
    await expect(parts(page).getByRole("link", { name: /Interno, esterno, frontiera.*non ancora scritta/ })).toBeVisible();
    await expect(page.locator(".px-studybar-title")).toContainText("Parte 1 di 4");

    // Part 1: its title and the column draw the formula, never its TeX.
    const title = page.getByRole("heading", { level: 1 });
    await expect(title.locator(".katex")).toHaveCount(1, { timeout: 20_000 });
    await expect(page.getByText(/^Circa \d+ minuti · una domanda alla fine$/)).toBeVisible();
    await expect(parts(page).locator(".katex")).toHaveCount(1);
    // KaTeX keeps the source in its MathML for screen readers; no text drawn on the page shows it.
    const drawnTex = await page.evaluate(() => {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const shown: string[] = [];
      for (let node = walker.nextNode(); node; node = walker.nextNode())
        if (!node.parentElement?.closest(".katex-mathml") && node.textContent?.includes("\\mathbb")) shown.push(node.textContent);
      return shown;
    });
    expect(drawnTex).toEqual([]);
    await expect(parts(page).locator("a[aria-current=page]")).toContainText("Intorni e distanza");
    await expect(page.getByRole("region", { name: "Verifica" })).toBeVisible();
    await expect(page.getByText("Fine della parte 1")).toBeVisible();
    await expect(page.getByText("Riassunto di intorni: la cosa giusta.")).toBeVisible();
    await expectNoAxeViolations(page);
    await saveShot(page, "lesson-parts/part-1-it-light.png");
    // Part 2's job, started ahead, fails on its shape while part 1 is read.
    await expect
      .poll(async () => {
        const read = (await page.evaluate(() =>
          window.pyxis.invoke("study.parts", { planId: "p-an2", topicId: "t-funzioni" }),
        )) as { outline: { parts: Array<{ state: string }> } | null };
        return read.outline?.parts[1]?.state;
      }, { timeout: 20_000 })
      .toBe("failed");

    // The B key answers the final question from the page, and the focus moves to Continua.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press(await letterOf(page, "La cosa giusta"));
    await expect(page.getByText("Giusto.", { exact: true })).toBeVisible();
    await expect(continueButton(page)).toBeFocused();
    await expect(continueButton(page)).toContainText("Continua: Interno, esterno, frontiera");
    await expect(parts(page).getByRole("link", { name: /Intorni e distanza.*letta/ })).toBeVisible();
    // The answer was saved for the part: a reload shows it answered.
    await saveShot(page, "lesson-parts/part-1-answered-it-light.png");

    // Leaving the lesson and opening it again from a link without a part opens the first part not read, part 2, and the
    // address names it: never the part just finished, which an earlier read of the same address had chosen.
    await page.getByRole("button", { name: "Per oggi basta" }).click();
    await expect(page).toHaveURL(/#\/plans\/p-an2$/);
    await open(page, "t-funzioni");
    await expect(page.getByRole("heading", { level: 1, name: "Interno, esterno, frontiera" })).toBeVisible();
    await expect(page).toHaveURL(/\?part=2$/);

    // Part 2's write failed: Riprova, then the part, with the focus on its title.
    const failed = page.getByText("Non sono riuscito a scrivere la parte 2.");
    await expect(failed).toBeVisible();
    await expectNoAxeViolations(page);
    await saveShot(page, "lesson-parts/part-2-failed-it-light.png");
    await page.getByRole("button", { name: "Riprova" }).click();
    await expect(working(page, "Sto scrivendo la parte 2")).toBeVisible();
    await expect(page.getByText("Riparte da dove finisce la parte 1", { exact: false })).toBeVisible();
    await expect(page.getByRole("heading", { level: 1, name: "Interno, esterno, frontiera" })).toBeFocused({ timeout: 20_000 });
    await expect(page.getByText("Frontiera: l'idea")).toBeVisible();
    // Part 2's prompt carried what part 1 taught.
    const sent = readFileSync(prompts, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string);
    expect(sent.some((prompt) => prompt.includes("Part 2 of") && prompt.includes("Riassunto di intorni"))).toBe(true);

    // A wrong answer, picked with the pointer, is a mistake to redo, and still finishes the part.
    await page.getByRole("region", { name: "Verifica" }).getByRole("button", { name: /Una cosa sbagliata/ }).click();
    await expect(page.getByText("Non proprio.", { exact: true })).toBeVisible();
    await expect(continueButton(page)).toBeFocused();
    const mistakes = (await page.evaluate(() => window.pyxis.invoke("study.mistakes", { planId: "p-an2" }))) as {
      plans: Array<{ count: number }>;
    };
    expect(mistakes.plans[0]?.count).toBe(1);

    // Part 3 is still being written: the page shows it in place, the column marks it, and Attività lists the job.
    await continueButton(page).click();
    await expect(working(page, "Sto scrivendo la parte 3")).toBeVisible();
    await expect(page.getByRole("heading", { level: 1, name: "Insiemi aperti e chiusi" })).toBeVisible();
    await expect(parts(page).getByRole("link", { name: /Insiemi aperti e chiusi.*in scrittura/ })).toBeVisible();
    await expect(page.locator(".px-part-working-status > p")).toBeFocused();
    await expectNoAxeViolations(page);
    await saveShot(page, "lesson-parts/part-3-writing-it-light.png");
    const jobs = (await page.evaluate(() => window.pyxis.invoke("jobs.list", {}))) as Array<{
      kind: string;
      state: string;
      title: string | null;
    }>;
    expect(jobs.find((job) => job.kind === "lesson-part" && job.state === "running")?.title).toBe(
      "Parte 3 · Insiemi aperti e chiusi",
    );
    // The bar's back control leaves the job running. The lesson opened with nothing behind it, so the exam takes its place
    // in history; opened again from the path, the part arrives in place and the title takes the focus.
    await expect(page.getByRole("button", { name: "Torna al percorso" })).toHaveCount(0);
    await page.getByRole("button", { name: /^Torna a / }).click();
    await expect(page).toHaveURL(/#\/plans\/p-an2$/);
    await page.getByRole("link", { name: /^Parte 3 · Insiemi aperti e chiusi/ }).click();
    await expect(working(page, "Sto scrivendo la parte 3")).toBeVisible();
    writeFileSync(hold, "");
    await expect(page.getByText("Aperti e chiusi: l'idea")).toBeVisible({ timeout: 20_000 });
    await expect(working(page, "Sto scrivendo la parte 3")).toHaveCount(0);
    await expect(page.getByRole("heading", { level: 1, name: "Insiemi aperti e chiusi" })).toBeFocused();

    // The arrows move between the options, round at both ends, and Invio answers.
    const options = page.getByRole("region", { name: "Verifica" }).locator(".px-opt");
    const right = (await letterOf(page, "La cosa giusta")).charCodeAt(0) - 97;
    await options.first().focus();
    await page.keyboard.press("ArrowUp");
    await expect(options.nth(2)).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(options.nth(0)).toBeFocused();
    for (let step = 0; step < right; step++) await page.keyboard.press("ArrowDown");
    await expect(options.nth(right)).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByText("Giusto.", { exact: true })).toBeVisible();
    await expect(continueButton(page)).toBeFocused();
    // Tab from Continua reaches Scegli altro, then Per oggi basta.
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: "Scegli altro" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menuitem", { name: /Esercizi · Funzioni di più variabili/ })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: /Flashcard · Funzioni di più variabili/ })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: /Rileggi una parte/ })).toBeVisible();
    await animationsSettled(page);
    await saveShot(page, "lesson-parts/part-3-other-it-light.png");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "Scegli altro" })).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", { name: "Per oggi basta" })).toBeFocused();

    // A part picked in the column, from far down this one, opens at its title, which takes the focus. The part takes the
    // place of the one before in history, so Back leaves the lesson for the exam page that opened it.
    const toBottom = () => page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight }));
    await toBottom();
    await atRest(parts(page));
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(500);
    await parts(page).getByRole("link", { name: /Intorni e distanza/ }).click();
    const firstTitle = page.getByRole("heading", { level: 1, name: /Intorni e distanza/ });
    await expect(firstTitle).toBeFocused();
    await expect(firstTitle).toBeInViewport();
    await page.goBack();
    await expect(page).toHaveURL(/#\/plans\/p-an2$/);
    await page.getByRole("link", { name: /^Parte 3 · Insiemi aperti e chiusi/ }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Insiemi aperti e chiusi" })).toBeVisible();

    // The narrow window: the column goes, and the bar's title opens the same list in a popover.
    // Part 4, written ahead, is ready to open from the popover.
    await expect
      .poll(async () => {
        const read = (await page.evaluate(() =>
          window.pyxis.invoke("study.parts", { planId: "p-an2", topicId: "t-funzioni" }),
        )) as { outline: { parts: Array<{ state: string }> } | null };
        return read.outline?.parts[3]?.state;
      }, { timeout: 20_000 })
      .toBe("written");
    await page.setViewportSize({ width: 960, height: 640 });
    await toBottom();
    const titleMenu = page.locator(".px-studybar-title-menu");
    await atRest(titleMenu);
    await expect(parts(page)).toHaveCount(0);
    await titleMenu.click();
    const popover = page.getByRole("dialog", { name: "Parti del capitolo" });
    await expect(popover).toBeVisible();
    await expect(titleMenu).toHaveAttribute("aria-expanded", "true");
    await animationsSettled(page);
    await expectNoAxeViolations(page);
    await saveShot(page, "lesson-parts/popover-it-light-960.png");
    // The smallest window shows the whole title, on two lines if it needs them. The level and the way back are icons
    // there and keep their names.
    await page.setViewportSize({ width: 640, height: 640 });
    const barTitle = page.locator(".px-studybar-title b");
    await expect(barTitle).toBeVisible();
    expect(
      await barTitle.evaluate((title) => title.scrollWidth <= title.clientWidth && title.scrollHeight <= title.clientHeight),
      "the lesson's title is whole at 640 px",
    ).toBe(true);
    expect((await page.locator(".px-studybar-title").boundingBox())!.height).toBeLessThanOrEqual(56);
    await expect(page.getByRole("button", { name: /^Livello / })).toHaveAttribute("title", /^Livello /);
    await expect(page.locator(".px-back.is-bar")).toHaveAccessibleName(/^Torna a /);
    await saveShot(page, "lesson-parts/popover-it-light-640.png");
    await page.setViewportSize({ width: 960, height: 640 });
    await popover.getByRole("link", { name: /Compatti|Limitati/ }).click();
    await expect(popover).toHaveCount(0);
    await expect(page).toHaveURL(/\?part=4$/);
    // Picked from far down part 3, part 4 opens at its title, which takes the focus.
    const fourthTitle = page.getByRole("heading", { level: 1, name: "Limitati, compatti, connessi" });
    await expect(fourthTitle).toBeFocused();
    await expect(fourthTitle).toBeInViewport();
    await page.setViewportSize({ width: 1280, height: 800 });

    // Part 4, written ahead, opens at once; the C key answers it.
    await expect(page.getByRole("heading", { level: 1, name: "Limitati, compatti, connessi" })).toBeVisible();
    await expect(page.getByText("Compatti: l'idea")).toBeVisible({ timeout: 20_000 });
    await page.getByRole("heading", { level: 1 }).focus();
    await page.keyboard.press(await letterOf(page, "La cosa giusta"));
    await expect(continueButton(page)).toBeFocused();
    await expect(continueButton(page)).toContainText("Continua: Ripasso del capitolo");

    // The recap: three questions, answered with the A key in turn, finish the lesson.
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { level: 2, name: "Il capitolo in breve" })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("heading", { level: 1, name: "Ripasso del capitolo" })).toBeFocused();
    await expect(page.locator(".px-studybar-title")).toContainText("Ripasso del capitolo");
    await expect(page.getByText("tre domande alla fine", { exact: false })).toBeVisible();
    // A letter pressed in the second question's options answers that question, and the first stays open.
    const recapQuestions = page.getByRole("region", { name: "Ripasso finale" }).locator(".px-sb-question");
    const second = recapQuestions.nth(1);
    const secondOptions = await second.locator(".px-opt-text").allInnerTexts();
    await second.locator(".px-opt").first().focus();
    await page.keyboard.press(String.fromCharCode(97 + secondOptions.findIndex((option) => option.trim() === "Giusta")));
    await expect(second.locator(".px-sb-feedback")).toBeVisible();
    await expect(recapQuestions.nth(0).locator(".px-sb-feedback")).toHaveCount(0);
    // From the title, a letter answers the first question still open, then the next one.
    await page.getByRole("heading", { level: 1 }).focus();
    await page.keyboard.press("a");
    await expect(recapQuestions.nth(0).locator(".px-sb-feedback")).toBeVisible();
    await page.keyboard.press("a");
    await expect(page.getByText("Fine del capitolo")).toBeVisible();
    await expect(continueButton(page)).toBeFocused();
    await expect
      .poll(async () => {
        const plan = (await page.evaluate(() => window.pyxis.invoke("plans.read", { planId: "p-an2" }))) as {
          steps: Array<{ activity: string; topicId: string | null }>;
        };
        return plan.steps.some((step) => step.activity === "lesson" && step.topicId === "t-funzioni");
      })
      .toBe(true);
    // Continua names the path's next step, which is no longer the lesson.
    await expect(continueButton(page)).toHaveText(/^Continua: (?!Lezione)/);
    await saveShot(page, "lesson-parts/recap-done-it-light.png");

    // The part's dots are a lone button, so they open its menu by click, right-click and Shift+F10, and one Escape
    // closes it with the focus back on them, also on a page scrolled to its foot, where the focus moving to the dots in
    // the sticky bar scrolls the page a little.
    await page.getByText("Fine del capitolo").scrollIntoViewIfNeeded();
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    const dots = page.getByRole("button", { name: "Altre azioni" });
    for (const openMenu of [
      () => dots.click(),
      () => dots.click({ button: "right" }),
      async () => {
        await dots.focus();
        await page.keyboard.press("Shift+F10");
      },
    ]) {
      await openMenu();
      await expect(page.getByRole("menuitem", { name: "Mappa" })).toBeVisible();
      await expect(dots).toHaveAttribute("aria-expanded", "true");
      await page.keyboard.press("Escape");
      await expect(page.getByRole("menu")).toHaveCount(0);
      await expect(dots).toBeFocused();
    }

    // The part's menu opens from a right-click on its head too.
    await page.getByRole("heading", { level: 1 }).click({ button: "right" });
    await expect(page.getByRole("menuitem", { name: "Mappa" })).toBeVisible();
    await page.keyboard.press("Escape");
    await page.getByRole("heading", { level: 1 }).focus();
    await page.keyboard.press("Shift+F10");
    await expect(page.getByRole("menuitem", { name: "Esporta" })).toBeVisible();
    await page.keyboard.press("Escape");
    expect(errors).toEqual([]);
  } finally {
    await close();
    rmSync(holdDir, { recursive: true, force: true });
  }
});

test("a part whose failed job was dismissed in Attività stays failed, and Riprova writes it", async () => {
  test.setTimeout(180_000);
  const { page, close } = await start(
    [
      { markdown: partText("Intorni") },
      // Part 2, written ahead, comes back twice in a shape the reader cannot show, then right on Riprova.
      { markdown: "Testo senza sezioni." },
      { markdown: "Ancora testo senza sezioni." },
      { markdown: partText("Frontiera") },
      { markdown: partText("Aperti e chiusi") },
    ],
    [{ id: "t-funzioni", title: "Funzioni di più variabili", passages }],
  );
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const partTwoJobs = async () =>
    ((await page.evaluate(() => window.pyxis.invoke("jobs.list", {}))) as Array<{ kind: string; state: string; title: string | null }>).filter(
      (job) => job.kind === "lesson-part" && job.title?.startsWith("Parte 2 "),
    );
  try {
    await open(page, "t-funzioni");
    await expect(page.getByText("Intorni: l'idea")).toBeVisible({ timeout: 30_000 });
    await expect.poll(async () => (await partTwoJobs()).map((job) => job.state), { timeout: 20_000 }).toEqual(["failed"]);

    // Attività lists the failure, and Chiudi removes its job.
    await page.getByRole("button", { name: /^Attività/ }).click();
    const problem = page.locator(".px-jobs-problem").filter({ hasText: "Parte 2" });
    await expect(problem).toContainText("non riuscita");
    await problem.getByRole("button", { name: /^Chiudi/ }).click();
    await expect.poll(partTwoJobs).toEqual([]);
    await page.keyboard.press("Escape");

    // Back on the path, then on part 2: the page says the part could not be written and waits for Riprova, with no
    // job started, and the column has the part as the open one, not as one being written.
    await page.evaluate(() => {
      location.hash = "/plans/p-an2";
    });
    await expect(page.getByRole("heading", { level: 1, name: "Analisi Matematica 2" })).toBeVisible();
    await open(page, "t-funzioni", 2);
    await expect(page.getByText("Non sono riuscito a scrivere la parte 2.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Riprova" })).toBeVisible();
    expect(await partTwoJobs()).toEqual([]);
    await expect(parts(page).locator("a[aria-current=page]")).toContainText("Interno, esterno, frontiera");
    await expect(parts(page).getByRole("link", { name: /Interno, esterno, frontiera.*in scrittura/ })).toHaveCount(0);
    await expectNoAxeViolations(page);

    // Riprova writes it.
    await page.getByRole("button", { name: "Riprova" }).click();
    await expect(page.getByText("Frontiera: l'idea")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText("Non sono riuscito a scrivere la parte 2.")).toHaveCount(0);
    expect(errors).toEqual([]);
  } finally {
    await close();
  }
});

test("a topic of one part has no column and no planning call, and a part without an AI tool is its book text with Fatto", async () => {
  test.setTimeout(180_000);
  const taylor = [{ id: "pt-1", text: "La formula di Taylor approssima una funzione con un polinomio.", section: "4.1" }];
  const series = Array.from({ length: 6 }, (_, i) => ({
    id: `ps-${i + 1}`,
    text: `Le serie di funzioni, paragrafo ${i + 1}. `.repeat(80),
    section: "5.1",
  }));
  const { page, prompts, db, close } = await start(
    [{ markdown: partText("Taylor") }],
    [
      { id: "t-taylor", title: "Formula di Taylor", passages: taylor },
      { id: "t-serie", title: "Serie di funzioni", passages: series },
    ],
  );
  try {
    await open(page, "t-taylor");
    await expect(working(page, "Sto scrivendo la lezione")).toBeVisible();
    await expect(page.getByText("Taylor: l'idea")).toBeVisible({ timeout: 20_000 });
    await expect(page.getByRole("heading", { level: 1, name: "Formula di Taylor" })).toBeVisible();
    await expect(parts(page)).toHaveCount(0);
    await expect(page.locator(".px-studybar-title")).not.toContainText("Parte 1");
    await expect(page.locator(".px-studybar-title p")).toHaveText(/^Lezione · circa \d+ minut[io]$/);
    await expect(page.getByText("Fine della lezione")).toBeVisible();
    // A narrow window has no list to open either.
    await page.setViewportSize({ width: 960, height: 640 });
    await expect(page.locator(".px-studybar-title-menu")).toHaveCount(0);
    await page.setViewportSize({ width: 1280, height: 800 });
    await expectNoAxeViolations(page);
    await saveShot(page, "lesson-parts/one-part-it-light.png");
    // One call wrote it: no planning call went out.
    const sent = readFileSync(prompts, "utf8").trim().split("\n").map((line) => JSON.parse(line) as string);
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toContain('"target"');

    // A planned topic, and no AI tool set up: part 1 shows its passages as book text, and Fatto finishes it.
    const write = db();
    write.exec("DELETE FROM feature_engines");
    write.exec(`INSERT INTO lesson_outlines(id,plan_id,topic_id,passage_key,origin,created_at) VALUES('o-serie','p-an2','t-serie','k','model',1);
      INSERT INTO lesson_parts(id,outline_id,position,kind,title,about,passage_ids_json,minutes) VALUES
        ('o-serie-1','o-serie',1,'part','Convergenza puntuale','', '["ps-1","ps-2","ps-3"]',6),
        ('o-serie-2','o-serie',2,'part','Convergenza uniforme','', '["ps-4","ps-5","ps-6"]',6);`);
    write.close();
    await open(page, "t-serie", 1);
    await expect(page.getByText("Non è stato possibile scrivere la lezione. Stai leggendo il testo delle fonti.", { exact: false })).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.getByText("Le serie di funzioni, paragrafo 1.", { exact: false }).first()).toBeVisible();
    await expect(page.getByText("Le serie di funzioni, paragrafo 4.", { exact: false })).toHaveCount(0);
    await saveShot(page, "lesson-parts/book-it-light.png");
    await page.getByRole("button", { name: "Fatto", exact: true }).click();
    await expect(continueButton(page)).toBeFocused();
    await expect(continueButton(page)).toContainText("Continua: Convergenza uniforme");
    await expect(parts(page).getByRole("link", { name: /Convergenza puntuale.*letta/ })).toBeVisible();
    await expectNoAxeViolations(page);
  } finally {
    await close();
  }
});

// Both lesson pages show the book's text when no lesson can be written: the one in parts when no AI tool is set up,
// and the older one, which the developer's agent lesson still opens, when the tool fails.
for (const [reader, env, replies, connected] of [
  ["parts", {}, [], false],
  ["older", { PYXIS_AGENT_LESSON: "1" }, [{ fail: "Il motore non ha risposto." }], true],
] as const) {
  test(`with no passages to read, the ${reader} lesson page does not claim the sources' text is being read`, async () => {
    test.setTimeout(120_000);
    const { page, db, close } = await start([...replies], [{ id: "t-vuoto", title: "Argomento senza passaggi", passages: [] }], env);
    try {
      if (!connected) {
        const write = db();
        write.exec("DELETE FROM feature_engines");
        write.close();
      }
      await open(page, "t-vuoto");
      await expect(page.getByText("Non è stato possibile scrivere la lezione.", { exact: false })).toBeVisible({ timeout: 20_000 });
      await expect(page.getByText("Stai leggendo il testo delle fonti", { exact: false })).toHaveCount(0);
      for (const theme of ["dark", "light"] as const) {
        await page.evaluate((value) => window.pyxis.setAppearance(value), theme);
        await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
        await animationsSettled(page);
        await saveShot(page, `lesson-parts/no-passages-${reader}-${theme}.png`);
      }
      await expectNoAxeViolations(page);
    } finally {
      await close();
    }
  });
}

test("leaving a lesson before core has chosen its part does not pull the student back to it", async () => {
  test.setTimeout(120_000);
  // The read that chooses the part takes 4 seconds, so the student leaves before it is back.
  const { app, page, close } = await start(
    [{ markdown: partText("Intorni") }],
    [{ id: "t-funzioni", title: "Funzioni di più variabili", passages }],
    { PYXIS_E2E_READ_DELAY: "study.part=4000" },
  );
  try {
    // The exam page's code has not loaded yet, and the test holds it back: going to the exam page stays under way, with
    // the lesson still on screen, until the test lets it through. A slow computer has the same moment, shorter.
    await app.evaluate(({ session }) => {
      const held = globalThis as unknown as { releaseExamPage?: () => void };
      const release = new Promise<void>((resolve) => {
        held.releaseExamPage = resolve;
      });
      session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
        if (/\/assets\/PlanFrames-[\w-]+\.js$/.test(details.url)) void release.then(() => callback({}));
        else callback({});
      });
    });
    await open(page, "t-funzioni");
    await expect(page.getByText("Apertura…")).toBeVisible();
    await page.getByRole("button", { name: /^Torna a / }).click();
    // The reads come back while the way to the exam page is still loading: the lesson, still on screen, shows the part
    // it chose. Its address must stay as it was, or the student is taken back into the lesson. The planning block is not
    // what to wait for: the page shows it only between one read's return and the next read's start (a quarter of a
    // second here, shorter on a fast computer), and draws "Apertura…" the rest of the time. The written part stays.
    await expect(page.getByRole("heading", { level: 1, name: /Intorni e distanza/ })).toBeVisible({ timeout: 20_000 });
    await expect(page).toHaveURL(/#\/plans\/p-an2\/lesson\/t-funzioni$/);
    await app.evaluate(() => (globalThis as unknown as { releaseExamPage: () => void }).releaseExamPage());
    await expect(page.getByRole("heading", { level: 1, name: "Analisi Matematica 2" })).toBeVisible();
    await expect(page).toHaveURL(/#\/plans\/p-an2$/);
  } finally {
    await app.evaluate(({ session }) => session.defaultSession.webRequest.onBeforeRequest(null));
    await close();
  }
});

/**
 * Holds the page's animation frames in a queue until `release` is called, and logs each focus move with its time.
 * The part page puts the focus on its title in an animation frame when a part arrives, and on Continua in one after an
 * answer is saved; holding the frames orders the two by the test and not by how long the runner takes between lines.
 */
async function holdFrames(page: Page) {
  await page.evaluate(() => {
    const held: FrameRequestCallback[] = [];
    const log: Array<{ at: number; on: string }> = [];
    const original = window.requestAnimationFrame.bind(window);
    const state = { holding: true };
    window.requestAnimationFrame = (callback) => {
      if (!state.holding) return original(callback);
      held.push(callback);
      return 0;
    };
    document.addEventListener("focusin", (event) => log.push({ at: performance.now(), on: (event.target as Element).tagName }), true);
    Object.assign(window, {
      frames: {
        pending: () => held.length,
        mark: () => performance.now(),
        log: () => log,
        release: () => {
          state.holding = false;
          for (const callback of held.splice(0)) original(callback);
        },
      },
    });
  });
}

test("a letter that answers the last check as the part arrives still moves the focus to Continua", async () => {
  test.setTimeout(120_000);
  // The answer takes 2.5 s to be saved, so nothing after the key can come before the frames are released.
  const { page, close } = await start(
    [{ markdown: partText("Intorni") }, { markdown: partText("Frontiera") }],
    [{ id: "t-funzioni", title: "Funzioni di più variabili", passages }],
    { PYXIS_E2E_READ_DELAY: "study.lessonAnswer=2500" },
  );
  try {
    await page.evaluate(() => (location.hash = "/plans/p-an2"));
    await expect(page.getByRole("heading", { level: 1, name: "Analisi Matematica 2" })).toBeVisible();
    await holdFrames(page);
    await page.locator(".px-xpath-list").getByRole("button", { name: /^Funzioni di più variabili/ }).click();
    await page.getByRole("list", { name: "Passi di Funzioni di più variabili" }).getByRole("button", { name: /^Lezione/ }).click();
    await expect(page.getByRole("heading", { level: 1, name: /Intorni e distanza/ })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText("Fine della parte 1")).toBeVisible();
    // The part has arrived and its focus on the title waits in a held frame: the answer is given before it runs.
    await expect.poll(() => page.evaluate(() => (window as unknown as { frames: { pending: () => number } }).frames.pending())).toBeGreaterThan(0);
    const letter = await letterOf(page, "La cosa giusta");
    const pressed = await page.evaluate(() => (window as unknown as { frames: { mark: () => number } }).frames.mark());
    await page.keyboard.press(letter);
    // The key press has run the handler, which has taken the focus as it is and sent the answer. The title takes the focus
    // now, while the answer is still on its way, and Continua after it is saved.
    await page.evaluate(() => (window as unknown as { frames: { release: () => void } }).frames.release());
    await expect(page.getByRole("heading", { level: 1, name: /Intorni e distanza/ })).toBeFocused();
    await expect(continueButton(page)).toBeFocused({ timeout: 20_000 });
    const log = await page.evaluate(() => (window as unknown as { frames: { log: () => Array<{ at: number; on: string }> } }).frames.log());
    const moves = log.filter((move) => move.at >= pressed).map((move) => move.on);
    expect(moves, "the title took the focus after the key, then Continua").toEqual(["H1", "BUTTON"]);
  } finally {
    await close();
  }
});

test("a click on the title while an answer is saved keeps the focus there", async () => {
  test.setTimeout(120_000);
  const { page, close } = await start(
    [{ markdown: partText("Intorni") }, { markdown: partText("Frontiera") }],
    [{ id: "t-funzioni", title: "Funzioni di più variabili", passages }],
    { PYXIS_E2E_READ_DELAY: "study.lessonAnswer=2500" },
  );
  try {
    await page.evaluate(() => (location.hash = "/plans/p-an2"));
    await expect(page.getByRole("heading", { level: 1, name: "Analisi Matematica 2" })).toBeVisible();
    await page.locator(".px-xpath-list").getByRole("button", { name: /^Funzioni di più variabili/ }).click();
    await page.getByRole("list", { name: "Passi di Funzioni di più variabili" }).getByRole("button", { name: /^Lezione/ }).click();
    const title = page.getByRole("heading", { level: 1, name: /Intorni e distanza/ });
    await expect(title).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText("Fine della parte 1")).toBeVisible();
    // The student clicks the right option, which takes the focus, and then the title while the answer is being saved.
    const options = page.getByRole("region", { name: "Verifica" }).locator(".px-opt");
    const right = (await letterOf(page, "La cosa giusta")).charCodeAt(0) - 97;
    await options.nth(right).click();
    await title.click();
    await expect(title).toBeFocused();
    // Both clicks came while the answer was on its way, and the part is not done yet: if a slow runner took longer than the
    // answer's 2.5 s, this fails instead of passing without having tested the case.
    const done = page.locator(".px-reader-side li[data-done]");
    await expect(done).toHaveCount(0);
    // The answer is saved and the part is read again as done, which is when the page moves the focus to Continua, in the
    // animation frame after it: three frames later it has had its turn.
    await expect(done.first()).toBeVisible({ timeout: 20_000 });
    await expect(continueButton(page)).toContainText("Continua: Interno, esterno, frontiera");
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))),
    );
    await expect(title).toBeFocused();
  } finally {
    await close();
  }
});

test("Scegli altro: Escape right after Enter leaves the focus on the button, and a click away after scrolling lands where it was aimed", async () => {
  test.setTimeout(120_000);
  const { page, close } = await start(
    [{ markdown: partText("Intorni") }, { markdown: partText("Frontiera") }],
    [{ id: "t-funzioni", title: "Funzioni di più variabili", passages }],
  );
  try {
    await page.evaluate(() => (location.hash = "/plans/p-an2"));
    await expect(page.getByRole("heading", { level: 1, name: "Analisi Matematica 2" })).toBeVisible();
    await page.locator(".px-xpath-list").getByRole("button", { name: /^Funzioni di più variabili/ }).click();
    await page.getByRole("list", { name: "Passi di Funzioni di più variabili" }).getByRole("button", { name: /^Lezione/ }).click();
    await expect(page.getByRole("heading", { level: 1, name: /Intorni e distanza/ })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText("Fine della parte 1")).toBeVisible();
    const other = page.getByRole("button", { name: "Scegli altro" });
    const menu = page.getByRole("menu");
    const frames = () =>
      page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))));

    // Escape pressed before the opening menu has taken the focus: the menu closes and the focus stays on the button, also
    // after the frames in which the menu would have taken it. With motion, the closing menu is still on screen then.
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await other.focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    await frames();
    await expect(menu).toBeHidden();
    await expect(other).toBeFocused();
    await page.emulateMedia({ reducedMotion: "reduce" });

    // Opened at the foot, then the page scrolled up to the check: a click on an option closes the menu without taking the
    // page back to the button, so the press and the release land on the option and answer it. The window is low enough
    // that the check and the button do not fit in it together.
    await page.setViewportSize({ width: 1280, height: 380 });
    await other.scrollIntoViewIfNeeded();
    await other.click();
    await expect(menu).toBeVisible();
    const right = (await letterOf(page, "La cosa giusta")).charCodeAt(0) - 97;
    const option = page.getByRole("region", { name: "Verifica" }).locator(".px-opt").nth(right);
    await option.evaluate((element) => element.scrollIntoView({ block: "center" }));
    await expect(other).not.toBeInViewport();
    const box = (await option.boundingBox())!;
    const scrolled = await page.evaluate(() => window.scrollY);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    expect(await page.evaluate(() => window.scrollY), "the press scrolled the page back to Scegli altro").toBe(scrolled);
    await page.mouse.up();
    await expect(page.getByText("Giusto.", { exact: true })).toBeVisible();
    await expect(menu).toBeHidden();
  } finally {
    await close();
  }
});

test("a click on the title before the page's own focus on it has run keeps the focus there when the answer is saved", async () => {
  test.setTimeout(120_000);
  const { page, close } = await start(
    [{ markdown: partText("Intorni") }, { markdown: partText("Frontiera") }],
    [{ id: "t-funzioni", title: "Funzioni di più variabili", passages }],
    { PYXIS_E2E_READ_DELAY: "study.lessonAnswer=2500" },
  );
  try {
    await page.evaluate(() => (location.hash = "/plans/p-an2"));
    await expect(page.getByRole("heading", { level: 1, name: "Analisi Matematica 2" })).toBeVisible();
    await holdFrames(page);
    await page.locator(".px-xpath-list").getByRole("button", { name: /^Funzioni di più variabili/ }).click();
    await page.getByRole("list", { name: "Passi di Funzioni di più variabili" }).getByRole("button", { name: /^Lezione/ }).click();
    const title = page.getByRole("heading", { level: 1, name: /Intorni e distanza/ });
    await expect(title).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText("Fine della parte 1")).toBeVisible();
    // The page's focus on the title waits in a held frame. The student answers and then clicks the title before it runs;
    // the mouse is used because a locator's click waits for animation frames, which are held.
    await expect.poll(() => page.evaluate(() => (window as unknown as { frames: { pending: () => number } }).frames.pending())).toBeGreaterThan(0);
    const options = page.getByRole("region", { name: "Verifica" }).locator(".px-opt");
    const right = (await letterOf(page, "La cosa giusta")).charCodeAt(0) - 97;
    for (const target of [options.nth(right), title]) {
      await target.scrollIntoViewIfNeeded();
      const box = (await target.boundingBox())!;
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    }
    await expect(title).toBeFocused();
    await page.evaluate(() => (window as unknown as { frames: { release: () => void } }).frames.release());
    const done = page.locator(".px-reader-side li[data-done]");
    await expect(done).toHaveCount(0);
    await expect(done.first()).toBeVisible({ timeout: 20_000 });
    await expect(continueButton(page)).toContainText("Continua: Interno, esterno, frontiera");
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))),
    );
    await expect(title).toBeFocused();
  } finally {
    await close();
  }
});

test("an answer saved after the student opened another part does not take the focus from that part", async () => {
  test.setTimeout(180_000);
  const second = partText("Intorni").replaceAll("## Intorni:", "## Frontiera:");
  const { page, close } = await start(
    [{ markdown: partText("Intorni") }, { markdown: second }, { markdown: partText("Aperti") }],
    [{ id: "t-funzioni", title: "Funzioni di più variabili", passages }],
    // Part 2 is read in 3 seconds and the answer to part 1 is saved in 8: part 2 is on screen, with the focus on its title,
    // well before the answer is back.
    { PYXIS_E2E_READ_DELAY: "study.part=3000,study.lessonAnswer=8000" },
  );
  try {
    await open(page, "t-funzioni", 1);
    const first = page.getByRole("heading", { level: 1, name: /Intorni e distanza/ });
    await expect(first).toBeVisible({ timeout: 30_000 });
    const right = page.getByRole("region", { name: "Verifica" }).getByRole("button", { name: /La cosa giusta/ });
    await expect(right).toBeEnabled();
    await right.click();
    await parts(page).getByRole("link", { name: /Interno, esterno, frontiera/ }).click();
    const nextTitle = page.getByRole("heading", { level: 1, name: "Interno, esterno, frontiera" });
    await expect(nextTitle).toBeVisible({ timeout: 20_000 });
    await expect(nextTitle).toBeFocused();
    // The answer to part 1 is still on its way: part 1 is not done yet.
    const done = page.locator(".px-reader-side li[data-done]");
    await expect(done).toHaveCount(0);
    await expect(done.first()).toBeVisible({ timeout: 30_000 });
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))),
    );
    await expect(nextTitle).toBeFocused();
  } finally {
    await close();
  }
});

test("an answer that finishes part 1 does not take the focus in part 2, which opened before the page's frame for Continua ran", async () => {
  test.setTimeout(120_000);
  const { page, close } = await start(
    [{ markdown: partText("Intorni") }, { markdown: partText("Frontiera") }],
    [{ id: "t-funzioni", title: "Funzioni di più variabili", passages }],
    { PYXIS_E2E_READ_DELAY: "study.lessonAnswer=1000" },
  );
  try {
    await page.evaluate(() => (location.hash = "/plans/p-an2"));
    await expect(page.getByRole("heading", { level: 1, name: "Analisi Matematica 2" })).toBeVisible();
    await holdFrames(page);
    await page.locator(".px-xpath-list").getByRole("button", { name: /^Funzioni di più variabili/ }).click();
    await page.getByRole("list", { name: "Passi di Funzioni di più variabili" }).getByRole("button", { name: /^Lezione/ }).click();
    await expect(page.getByRole("heading", { level: 1, name: /Intorni e distanza/ })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText("Fine della parte 1")).toBeVisible();
    const pending = () => page.evaluate(() => (window as unknown as { frames: { pending: () => number } }).frames.pending());
    // The page's focus on part 1's title waits in a held frame, and so will its move to Continua once the answer is saved.
    await expect.poll(pending).toBeGreaterThan(0);
    const before = await pending();
    const pressed = await page.evaluate(() => (window as unknown as { frames: { mark: () => number } }).frames.mark());
    await page.keyboard.press(await letterOf(page, "La cosa giusta"));
    // The answer is saved and the part is done: the move to Continua is queued, in a frame that is held.
    await expect.poll(pending, { timeout: 20_000 }).toBeGreaterThan(before);
    // Part 2 opens, and is on screen, before that frame runs.
    await page.evaluate(() => (location.hash = "/plans/p-an2/lesson/t-funzioni?part=2"));
    const next = page.getByRole("heading", { level: 1, name: "Interno, esterno, frontiera" });
    await expect(next).toBeVisible({ timeout: 20_000 });
    await page.evaluate(() => (window as unknown as { frames: { release: () => void } }).frames.release());
    await expect(next).toBeFocused();
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))),
    );
    // Part 1's answer must not have put the focus on part 2's Continua, not even for a frame.
    const log = await page.evaluate(() => (window as unknown as { frames: { log: () => Array<{ at: number; on: string }> } }).frames.log());
    expect(log.filter((move) => move.at >= pressed).map((move) => move.on)).toEqual(["H1"]);
    await expect(next).toBeFocused();
  } finally {
    await close();
  }
});

test("while the next part is read, the part before it stays on screen but cannot be answered, and nothing it saves lands on the next part", async () => {
  test.setTimeout(180_000);
  // Part 2 asks the same question as part 1, so both texts give it the same id.
  const second = partText("Intorni").replaceAll("## Intorni:", "## Frontiera:");
  const { page, db, close } = await start(
    [{ markdown: partText("Intorni") }, { markdown: second }, { markdown: partText("Aperti") }],
    [{ id: "t-funzioni", title: "Funzioni di più variabili", passages }],
    // The read of a part takes 3 seconds and saving an answer 6: an answer sent from part 1's page while part 2 is read
    // would still be on its way after the read is back.
    { PYXIS_E2E_READ_DELAY: "study.part=3000,study.lessonAnswer=6000" },
  );
  const written = (position: number) => {
    const read = db();
    try {
      return (read.prepare("SELECT item_id AS itemId FROM lesson_parts WHERE position = ?").get(position) as { itemId: string | null } | undefined)
        ?.itemId;
    } finally {
      read.close();
    }
  };
  const doneAt = (position: number) => {
    const read = db();
    try {
      return (read.prepare("SELECT done_at AS doneAt FROM lesson_parts WHERE position = ?").get(position) as { doneAt: number | null }).doneAt;
    } finally {
      read.close();
    }
  };
  const right = (p: Page) => p.getByRole("region", { name: "Verifica" }).getByRole("button", { name: /La cosa giusta/ });
  try {
    await open(page, "t-funzioni", 1);
    await expect(page.getByRole("heading", { level: 1, name: /Intorni e distanza/ })).toBeVisible({ timeout: 30_000 });
    await expect(right(page)).toBeEnabled();
    await expect.poll(() => written(2), { timeout: 30_000 }).toBeTruthy();

    // Part 2 is not read yet: its address is in the bar and part 1 is still what the sheet shows, with its question
    // closed, so it cannot be answered from here.
    await parts(page).getByRole("link", { name: /Interno, esterno, frontiera/ }).click();
    await expect(page).toHaveURL(/\?part=2$/);
    await expect(page.getByRole("heading", { level: 1, name: /Intorni e distanza/ })).toBeVisible();
    await expect(right(page)).toBeDisabled();

    // Part 2 arrives with its own question, still open, however long the answer to part 1 takes.
    await expect(page.getByRole("heading", { level: 1, name: "Interno, esterno, frontiera" })).toBeVisible({ timeout: 20_000 });
    await expect(right(page)).toBeEnabled();
    await expect(page.getByText("Giusto.", { exact: true })).toHaveCount(0);
    expect(doneAt(2)).toBeNull();
    expect(doneAt(1)).toBeNull();
    await right(page).click();
    await expect(page.getByText("Giusto.", { exact: true })).toBeVisible({ timeout: 20_000 });
    await expect.poll(() => doneAt(2), { timeout: 20_000 }).not.toBeNull();
  } finally {
    await close();
  }
});

test("going back from a lesson opened with the topic's Lezione step puts the focus on the topic's first part, which took the step's place", async () => {
  test.setTimeout(120_000);
  const { page, close } = await start(
    [{ markdown: partText("Intorni") }, { markdown: partText("Frontiera") }],
    [{ id: "t-funzioni", title: "Funzioni di più variabili", passages }],
  );
  try {
    await page.evaluate(() => (location.hash = "/plans/p-an2"));
    await expect(page.getByRole("heading", { level: 1, name: "Analisi Matematica 2" })).toBeVisible();
    // A topic with no lesson started has one step, "Lezione", and it is what opens the lesson.
    await page.locator(".px-xpath-list").getByRole("button", { name: /^Funzioni di più variabili/ }).click();
    const step = page.getByRole("list", { name: "Passi di Funzioni di più variabili" }).getByRole("button", { name: /^Lezione/ });
    await step.click();
    await expect(page.getByRole("heading", { level: 1, name: /Intorni e distanza/ })).toBeVisible({ timeout: 20_000 });
    await expect(page.getByText("Fine della parte 1")).toBeVisible();
    await page.keyboard.press(await letterOf(page, "La cosa giusta"));
    await expect(continueButton(page)).toBeFocused();
    await continueButton(page).click();
    await expect(page.getByRole("heading", { level: 1, name: "Interno, esterno, frontiera" })).toBeVisible();

    // The step that opened the lesson is gone: the topic lists its parts. The focus must not fall to the page's body.
    await page.getByRole("button", { name: /^Torna a / }).click();
    await expect(page).toHaveURL(/#\/plans\/p-an2$/);
    await expect(page.getByRole("heading", { level: 1, name: "Analisi Matematica 2" })).toBeVisible();
    await expect(parts(page)).toHaveCount(0);
    await expect(page.locator(".px-xpath-parts-head")).toBeVisible();
    await expect(page.getByRole("link", { name: /^Parte 1 · Intorni e distanza/ })).toBeFocused();
    await saveShot(page, "lesson-parts/back-focus-it-light.png");
  } finally {
    await close();
  }
});

test("a lesson part receives numbered passages and pointing at a source tints the cited sentence in prose and blocks", async () => {
  test.setTimeout(120_000);
  const citedPassages = [
    {
      id: "cp-1",
      text: "Un intorno sferico di raggio r contiene tutti i punti a distanza minore di r.",
      section: "p. 12",
      locator: { page: 12 },
    },
    {
      id: "cp-2",
      text: "La distanza euclidea fra due punti si calcola con la radice della somma dei quadrati.",
      section: "p. 15",
      locator: { page: 15 },
    },
  ];
  const citedPart = [
    "Partiamo dalla distanza nello spazio euclideo.",
    "",
    "## Intorni sferici",
    "",
    "Un intorno sferico di raggio $r$ raccoglie tutti i punti a distanza minore di $r$ [P1].",
    partText("Intorni").split("\n").slice(4, 10).join("\n"),
    "",
    "## Un esempio di distanza",
    "",
    "```pyxis-example",
    JSON.stringify({
      title: "Distanza nel piano [P2]",
      body: "La distanza euclidea fra due punti usa la radice della somma dei quadrati [P2].",
    }),
    "```",
    "",
    partText("Intorni").split("\n").slice(12).join("\n"),
  ].join("\n");
  // The passages after the cited ones make further parts: "Continua" names the next one by its long title.
  const further = passages.slice(2).map((passage) => ({ ...passage, section: "La capacità termica e il calore specifico" }));
  const { page, prompts, close } = await start(
    [{ markdown: citedPart }],
    [{ id: "t-cited", title: "Distanza in Rn", passages: [...citedPassages, ...further] }],
  );
  try {
    await open(page, "t-cited");
    await expect(page.getByRole("heading", { level: 2, name: "Intorni sferici" })).toBeVisible({ timeout: 20_000 });
    // The write call numbered the part's passages [P1] and [P2] so the model could cite them.
    const logged = readFileSync(prompts, "utf8");
    expect(logged).toContain("[P1] Un intorno sferico");
    expect(logged).toContain("[P2] La distanza euclidea");
    // Open the sources row under the part and hover each page: the passage card opens and tints its cited sentence.
    const row = page.locator(".px-sources-row");
    await expect(row).toBeVisible();
    await row.click();
    const p12 = page.getByRole("button", { name: "Bramanti, Pagani, Salsa, p. 12", exact: true });
    await atRest(p12);
    await p12.hover();
    await expect(page.getByRole("tooltip")).toContainText("Un intorno sferico di raggio r");
    await expect
      .poll(() =>
        page.evaluate(() => [...(CSS.highlights.get("px-cited") ?? [])].map((range) => (range as Range).toString())),
      )
      .toEqual([expect.stringMatching(/^Un intorno sferico di raggio .* raccoglie tutti i punti a distanza minore di/)]);
    await saveShot(page, "lesson-parts/part-sources-hover-tint.png");

    const p15 = page.getByRole("button", { name: "Bramanti, Pagani, Salsa, p. 15", exact: true });
    await p15.hover();
    await expect(page.getByRole("tooltip")).toContainText("La distanza euclidea fra due punti");
    await expect
      .poll(() =>
        page.evaluate(() => [...(CSS.highlights.get("px-cited") ?? [])].map((range) => (range as Range).toString())),
      )
      .toEqual([
        "Distanza nel piano",
        "La distanza euclidea fra due punti usa la radice della somma dei quadrati",
      ]);

    // The source opened beside the lesson leaves the part a narrow column: the buttons at its end stay in their card.
    await p15.click();
    await expect(page.locator(".source-viewer-head")).toBeVisible();
    await animationsSettled(page);
    const foot = page.locator(".px-part-foot");
    await foot.scrollIntoViewIfNeeded();
    await saveShot(page, "lesson-parts/foot-beside-source.png");
    expect(
      await foot.evaluate((card) => {
        const right = card.getBoundingClientRect().right;
        return [...card.querySelectorAll("button")].filter((button) => button.getBoundingClientRect().right > right).map((button) => button.textContent);
      }),
    ).toEqual([]);
  } finally {
    await close();
  }
});

test("a selection that scrolls the lesson gets its actions where it can be seen, in a part and in a lesson from before parts", async () => {
  test.setTimeout(120_000);
  const long = Array.from({ length: 12 }, (_, i) => i + 1).map((n) => partText(`Intorno ${n}`).split("```")[0]).join("\n");
  const { page, db, close } = await start(
    [{ markdown: partText("Intorni") }, { markdown: partText("Frontiera") }],
    [
      { id: "t-parti", title: "Funzioni di più variabili", passages },
      { id: "t-prima", title: "Limiti", passages: [{ id: "pb-1", text: "Il limite di una funzione. ".repeat(20), section: "3.1" }] },
    ],
  );
  try {
    const seeding = db();
    seedLessonBeforeParts(seeding, "p-an2", ["t-prima"], { finished: true, wording: "balanced", markdown: long });
    seeding.close();
    await page.setViewportSize({ width: 1280, height: 640 });
    const menu = page.getByRole("group", { name: "Chiedi al tutor" });
    for (const topic of ["t-parti", "t-prima"]) {
      await open(page, topic);
      const text = page.locator(".px-markdown p");
      await expect(text.nth(3)).toBeVisible({ timeout: 30_000 });
      await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
      await animationsSettled(page);
      // The press starts on the text, not on the bar that lies over it once the page is scrolled.
      await page.evaluate(() => scrollTo(0, 0));
      await expect.poll(async () => (await text.first().boundingBox())!.y).toBeGreaterThan(60);
      const from = (await text.first().boundingBox())!;
      await page.mouse.move(from.x + 4, from.y + 10);
      await page.mouse.down();
      await page.mouse.move(from.x + 200, from.y + 60, { steps: 4 });
      await page.mouse.move(from.x + 200, 636, { steps: 8 });
      // Until the first line is well out of sight, over the top of the window.
      await expect.poll(async () => (await text.first().boundingBox())!.y, { timeout: 15_000 }).toBeLessThan(-60);
      await page.mouse.up();
      await expect(menu, topic).toBeVisible();
      const at = (await menu.boundingBox())!;
      const bar = await page.locator("header").first().evaluate((element) => element.getBoundingClientRect().bottom);
      expect(at.y, topic).toBeGreaterThanOrEqual(bar);
      expect(at.y + at.height, topic).toBeLessThanOrEqual(640);
      await saveShot(page, `selection-lesson-${topic}.png`);
      // A scroll after that closes it, as it does any other time.
      await page.mouse.wheel(0, -60);
      await expect(menu, topic).toHaveCount(0);
      await page.mouse.click(from.x + 200, 300);
    }
  } finally {
    await close();
  }
});

test("a lesson from before parts stays on screen, where it was read, while another lesson's part is written", async () => {
  test.setTimeout(120_000);
  const long = Array.from({ length: 6 }, (_, i) => partText(`Intorno ${i + 1}`).split("```")[0]).join("\n");
  const { page, db, close } = await start(
    [{ markdown: partText("Intorni") }, { markdown: partText("Frontiera") }],
    [
      { id: "t-parti", title: "Funzioni di più variabili", passages },
      { id: "t-prima", title: "Limiti", passages: [{ id: "pb-1", text: "Il limite di una funzione. ".repeat(20), section: "3.1" }] },
    ],
  );
  try {
    const seeding = db();
    seedLessonBeforeParts(seeding, "p-an2", ["t-prima"], { finished: true, wording: "balanced", markdown: long });
    seeding.close();
    await open(page, "t-prima");
    const text = page.locator(".px-markdown p");
    await expect(text.nth(3)).toBeVisible({ timeout: 30_000 });
    await animationsSettled(page);
    await page.evaluate(() => scrollTo(0, 500));
    await expect.poll(() => page.evaluate(() => scrollY)).toBe(500);
    const read = await text.nth(3).elementHandle();
    // Each step of the other lesson's job makes this page read its lesson's state again.
    await page.evaluate(() => window.pyxis.invoke("study.part", { planId: "p-an2", topicId: "t-parti", write: true }));
    const written = db();
    await expect
      .poll(() => written.prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'lesson-part' AND state = 'succeeded'").get()!.n, { timeout: 30_000 })
      .toBeGreaterThan(0);
    written.close();
    // The updates of a job that ended reach the page within a second and a half.
    await page.waitForTimeout(1500);
    expect(await read!.evaluate((paragraph) => paragraph.isConnected)).toBe(true);
    expect(await page.evaluate(() => scrollY)).toBe(500);
  } finally {
    await close();
  }
});
