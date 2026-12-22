import { expect, test, type Page } from "@playwright/test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { seedLessonBeforeParts } from "./lesson-before-parts";
import { importPickedSource } from "./picked-source";
import { launchPyxis } from "./app-under-test";
import { makeBook } from "./book";
import { expectNoAxeViolations } from "./axe";
import { saveShot } from "./shots";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams } from "./doors";
import { animationsSettled, clickSettled } from "./settled";

const block = (kind: string, body: unknown) =>
  ["```pyxis-" + kind, JSON.stringify(body), "```"].join("\n");

// A recorded smart lesson: prose, one block of every kind and the closing recap.
const lesson = [
  "## Che cos'è una forza in $\\mathbb{R}^3$",
  "",
  "Una **forza** è ciò che cambia lo stato di moto di un corpo [P1]. Se spingi un carrello fermo, inizia a muoversi; se lo spingi mentre si muove, cambia velocità.",
  "",
  block("reveal", {
    style: "term",
    front: "Newton (N)",
    back: "L'unità della forza: $1\\,\\mathrm{N} = 1\\,\\mathrm{kg\\,m/s^2}$.",
  }),
  "",
  block("check", {
    question: "Un carrello si muove a velocità costante su un piano senza attrito. Che cosa puoi dire della forza totale?",
    options: ["È nulla", "Spinge nel verso del moto", "Cresce col tempo"],
    answer: 0,
    explanation: "Velocità costante vuol dire accelerazione nulla, quindi $F = ma = 0$.",
  }),
  "",
  "## La seconda legge",
  "",
  "La seconda legge di Newton lega forza, massa e accelerazione:",
  "",
  "$$F = m\\,a$$",
  "",
  block("example", {
    title: "Un carrello spinto",
    body: "Un carrello di $2\\,\\mathrm{kg}$ accelera a $3\\,\\mathrm{m/s^2}$.\n\n1. Scrivi la legge: $F = ma$.\n2. Sostituisci: $F = 2 \\cdot 3$.\n3. Risultato: $F = 6\\,\\mathrm{N}$.",
  }),
  "",
  block("try", {
    prompt: "Una forza di $10\\,\\mathrm{N}$ agisce su una massa di $5\\,\\mathrm{kg}$. Quanto vale l'accelerazione?",
    hint: "Ricava $a$ dalla seconda legge.",
    steps: ["Parti da $F = ma$ e isola $a$: $a = F/m$.", "Sostituisci: $a = 10/5$."],
    answer: "$a = 2\\,\\mathrm{m/s^2}$",
  }),
  "",
  block("recap", {
    questions: [
      {
        question: "Qual è l'unità della forza?",
        options: ["Joule", "Newton", "Watt"],
        answer: 1,
        explanation: "Il newton, $\\mathrm{kg\\,m/s^2}$.",
      },
      {
        question: "Se raddoppi la forza su una massa fissa, l'accelerazione…",
        options: ["raddoppia", "si dimezza", "non cambia"],
        answer: 0,
        explanation: "$a = F/m$ è proporzionale a $F$.",
      },
      {
        question: "Un corpo con forza totale nulla…",
        options: ["è sempre fermo", "si muove a velocità costante o è fermo", "rallenta"],
        answer: 1,
        explanation: "Senza forza totale la velocità non cambia.",
      },
    ],
  }),
].join("\n");

const intro = [
  "Benvenuto in **Fisica 1**: imparerai a descrivere il moto e le sue cause. [01a110b2-3b89-7089-b52e-0855aadf1b56]",
  "",
  "Partirai dalle forze e arriverai all'energia; ogni argomento usa il precedente.",
  "",
  block("check", {
    question: "Quale grandezza misura quanto velocemente cambia la posizione?",
    options: ["La velocità", "La massa", "La temperatura"],
    answer: 0,
    explanation: "La velocità è lo spostamento diviso il tempo.",
  }),
].join("\n");

async function language(page: Page, value: "it" | "en", theme: "light" | "dark") {
  await page.evaluate(
    async ({ value, theme }) => {
      localStorage.setItem("pyxis.lang", value);
      await window.pyxis.setAppearance(theme);
    },
    { value, theme },
  );
  await page.reload();
}

test("smart lesson: opening never completes it, checks give feedback, the recap completes it, the intro is a page", async () => {
  test.setTimeout(240000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-smart-"));
  const book = join(userData, "fisica.ptsb");
  writeFileSync(
    book,
    makeBook({
      id: "smart",
      chapters: [
        {
          title: "Forze",
          text: "## p1 | Forza\nLa forza cambia lo stato di moto.\n\n## p2 | Seconda legge\nLa forza è il prodotto di massa e accelerazione.\n",
        },
      ],
    }),
  );
  const replies = {
    markdown: { markdown: lesson },
    questions: {
      questions: Array.from({ length: 10 }, (_, i) => ({
        stem: `Che cosa cambia una forza ${i + 1}?`,
        options: ["Il moto", "Il colore", "La massa", "Il volume"],
        correct: 0,
        topicIndex: 0,
        passageIds: ["{{passage:0}}"],
        explanation: "Una forza cambia il moto.",
      })),
    },
  };
  const env = {
    PYXIS_E2E_PLAN_REPLIES: JSON.stringify(replies),
    PYXIS_E2E_PLAN_DELAY: "2500",
  };
  const app = await launchPyxis({ userData, env });
  try {
    const page = await app.firstWindow();
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByRole("button", { name: "Salta" }).click();
    // Skipping saves the profile, then moves to Chiedi; wait so a reload or route change cannot land on setup.
    await fromChiediToExams(page);
    const { sourceId } = (await importPickedSource(page, app, book)) as { sourceId: string };
    await expect
      .poll(async () =>
        (
          (await page.evaluate(() => window.pyxis.invoke("sources.list", {}))) as Array<{
            id: string;
            status: string;
          }>
        ).find((row) => row.id === sourceId)?.status,
      )
      .toBe("ready");
    const { planId } = (await page.evaluate(
      (sourceId) =>
        window.pyxis.invoke("plans.create", { title: "Fisica 1", sourceIds: [sourceId], language: "it" }),
      sourceId,
    )) as { planId: string };
    await expect
      .poll(
        async () =>
          ((await page.evaluate((planId) => window.pyxis.invoke("plans.build", { planId }), planId)) as {
            state: string;
          } | null)?.state,
        { timeout: 60000 },
      )
      .toBe("succeeded");
    const read = () =>
      page.evaluate((planId) => window.pyxis.invoke("plans.read", { planId }), planId) as Promise<{
        steps: Array<{ activity: string; topicId: string | null }>;
        topics: Array<{ id: string }>;
      }>;
    const done = async (activity: string, topicId: string | null = null) =>
      (await read()).steps.some((step) => step.activity === activity && step.topicId === topicId);
    // An introduction stored before smart text, with a raw passage id, next to a quick check.
    const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10000 });
    db.prepare("UPDATE items SET body_json = ? WHERE plan_id = ? AND kind = 'intro'").run(
      // No ordered passage list, as in an older introduction: the file must still export and import.
      JSON.stringify({ markdown: intro }),
      planId,
    );
    db.close();

    // The introduction opens as its own page from the path.
    await page.evaluate((planId) => {
      location.hash = `/plans/${planId}`;
    }, planId);
    await page.locator(".px-exam-now").getByRole("button", { name: "Continua", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`#/plans/${planId}/intro$`));
    await expect(page.getByRole("heading", { level: 1, name: "Fisica 1" })).toBeVisible();
    await expect(page.getByText("imparerai a descrivere il moto")).toBeVisible();
    await expect(page.getByText(/01a110b2/)).toHaveCount(0);
    for (const [lang, theme] of [["it", "light"], ["it", "dark"], ["en", "light"], ["en", "dark"]] as const) {
      await language(page, lang, theme);
      await expect(page.getByText("imparerai a descrivere il moto")).toBeVisible();
      await saveShot(page, `smart-text/intro-${lang}-${theme}.png`);
    }
    await language(page, "it", "light");
    await expectNoAxeViolations(page);
    await page.getByRole("button", { name: /La velocità/ }).click();
    await expect(page.getByText("Giusto.", { exact: true })).toBeVisible();
    // Answering the introduction's only check completes it.
    await expect(page.getByText("Introduzione completata")).toBeVisible();
    expect(await done("intro")).toBe(true);
    await saveShot(page, `smart-text/intro-answered-it-light.png`);

    const learn = { topicId: (await read()).topics[0]!.id };
    // The student's own smart lesson, written before lessons came in parts and never finished. Opening it rewrites it in
    // parts, which needs an AI tool: with none set up the rewrite stops before it plans anything, so the lesson stays
    // in the reader that came before parts, as it was. Lessons in parts have their own spec.
    const before = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10000 });
    seedLessonBeforeParts(before, planId, [learn.topicId], { markdown: lesson, wording: "balanced" });
    const engines = before.prepare("SELECT feature, selection_json, updated_at FROM feature_engines").all() as Array<{
      feature: string;
      selection_json: string;
      updated_at: number;
    }>;
    expect(engines.length).toBeGreaterThan(0);
    before.exec("DELETE FROM feature_engines");
    before.close();

    await page.evaluate(
      ({ planId, topicId }) => {
        location.hash = `/plans/${planId}/lesson/${topicId}`;
      },
      { planId, topicId: learn.topicId },
    );
    await expect(page.getByText("Una forza è ciò che cambia", { exact: false })).toBeVisible({ timeout: 20000 });
    await expect(page.getByText("Non sono riuscito a riscrivere la lezione in parti.", { exact: false })).toBeVisible();
    // Opening the lesson did not mark it done.
    expect(await done("lesson", learn.topicId)).toBe(false);
    await expect(page.getByText("Rispondi al ripasso finale per completare la lezione, oppure segnala che hai finito.")).toBeVisible();
    // The end offers one primary "Done, continue" button, without a separate neutral "Done" button.
    await expect(page.getByRole("button", { name: "Fatto, continua" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Fatto", exact: true })).toHaveCount(0);
    // The text carries no citation marks: each is an anchor with no words, and the row at the end names the sources.
    await expect(page.locator(".px-smart .px-cite-mark").first()).toBeAttached();
    await expect(page.locator(".px-smart")).not.toContainText(/\[P\d|\bP\d+\b/);
    await expect(page.locator(".px-sources")).toBeVisible();
    // Pointing at the source place in the old lesson shows its passage card and tints the cited sentence.
    const sourcePlace = page.locator(".px-sources [data-cite-place]").first();
    await sourcePlace.hover();
    await expect(page.getByRole("tooltip")).toContainText("La forza cambia lo stato di moto.");
    await expect
      .poll(() =>
        page.evaluate(() => [...(CSS.highlights.get("px-cited") ?? [])].map((range) => (range as Range).toString())),
      )
      .toEqual(["Una forza è ciò che cambia lo stato di moto di un corpo"]);
    await page.keyboard.press("Escape");
    await expect
      .poll(() => page.evaluate(() => CSS.highlights.get("px-cited")?.size ?? 0))
      .toBe(0);
    await page.evaluate(() => window.scrollTo(0, 0));
    // A display formula alone on its line is a centred block, not inline text.
    const display = page.locator(".px-smart .katex-display");
    await expect(display).toHaveCount(1);
    expect(await display.evaluate((element) => getComputedStyle(element).textAlign)).toBe("center");

    // Beside the sheet, the outline lists the lesson's sections with the time left, and follows the reading.
    const outline = page.getByRole("navigation", { name: "In questa lezione" });
    const parts = outline.getByRole("button");
    await expect(parts).toHaveCount(2);
    await expect(parts.nth(1)).toHaveText("La seconda legge");
    // A section whose heading holds a formula shows it drawn, as the heading does, and a screen reader hears it once:
    // the entry's name is the heading's words and the formula's MathML, with no TeX source and no second copy.
    const formulaHeading = page.getByRole("heading", { level: 2, name: /^Che cos'è una forza in/ });
    await expect(formulaHeading.locator(".katex")).toHaveCount(1);
    await expect(parts.first().locator(".katex")).toHaveCount(1);
    await expect(parts.first().locator(".katex-html")).toHaveText(
      (await formulaHeading.locator(".katex-html").textContent()) ?? "",
    );
    // Both are read as the heading's words followed by the formula's MathML ("R 3"), once.
    await expect(formulaHeading).toMatchAriaSnapshot(`
      - heading "Che cos'è una forza in" [level=2]:
        - text: Che cos'è una forza in
        - math: R 3
    `);
    await expect(parts.first()).toMatchAriaSnapshot(`
      - button "Che cos'è una forza in":
        - text: Che cos'è una forza in
        - math: R 3
    `);
    await expect(parts.first()).not.toHaveAccessibleName(/\\|\$|mathbb/);
    // Copies of the heading's nodes must not repeat an id the page needs once.
    expect(await page.locator("nav [id]").count()).toBe(0);
    await expect(parts.first()).toHaveAttribute("aria-current", "location");
    await expect(outline.getByText(/^Circa \d+ minut[oi] alla fine$/)).toBeVisible();
    await page.getByRole("heading", { level: 2, name: "La seconda legge" }).evaluate((head) =>
      window.scrollTo({ top: head.getBoundingClientRect().top + window.scrollY - 100 }),
    );
    await expect(parts.nth(1)).toHaveAttribute("aria-current", "location");
    await expect(parts.first()).toHaveClass(/is-read/);
    // A section picked in the outline scrolls into view below the bar.
    await parts.first().click();
    await expect(page.getByRole("heading", { level: 2, name: "Che cos'è una forza" })).toBeInViewport();
    await expect(parts.first()).toHaveAttribute("aria-current", "location");
    await expect(page.getByText("pyxis-")).toHaveCount(0);
    await expectNoAxeViolations(page);

    for (const [lang, theme] of [["it", "light"], ["it", "dark"], ["en", "light"], ["en", "dark"]] as const) {
      await language(page, lang, theme);
      await expect(page.getByText("Una forza è ciò che cambia", { exact: false })).toBeVisible();
      await saveShot(page, `smart-text/lesson-top-${lang}-${theme}.png`);
    }
    await language(page, "it", "light");
    // Export opens from the menu.
    await page.getByRole("button", { name: "Altre azioni" }).click();
    await clickSettled(page, page.getByRole("menuitem", { name: "Esporta" }));
    const exportDialog = page.getByRole("dialog", { name: "Esporta" });
    await expect(exportDialog.getByRole("button", { name: "Salva file" })).toBeVisible();
    await clickSettled(page, exportDialog.getByRole("button", { name: "Annulla" }));
    await expect(exportDialog).toBeHidden();

    // Quick check: instant feedback and the explanation.
    const quick = page.getByRole("region", { name: "Verifica rapida" });
    await quick.getByRole("button", { name: /Spinge nel verso/ }).click();
    await expect(quick.getByText("Non proprio.")).toBeVisible();
    await expect(quick.getByText("Velocità costante vuol dire accelerazione nulla", { exact: false })).toBeVisible();
    // Try it: hint, then the solution one step at a time.
    const tryIt = page.getByRole("region", { name: "Prova tu" });
    await tryIt.getByRole("button", { name: "Mostra un suggerimento" }).click();
    await expect(tryIt.getByText("Ricava", { exact: false })).toBeVisible();
    await tryIt.getByRole("button", { name: "Mostra il primo passaggio" }).click();
    await tryIt.getByRole("button", { name: "Mostra il passaggio 2 di 2" }).click();
    await expect(tryIt.getByText("Risultato")).toBeVisible();
    // Reveal: the term card opens.
    await page.getByRole("button", { name: /Newton \(N\)/ }).click();
    await expect(
      page.getByRole("region", { name: "Termine chiave" }).getByText("L'unità della forza", { exact: false }),
    ).toBeVisible();
    for (const [lang, theme] of [["it", "light"], ["it", "dark"], ["en", "light"], ["en", "dark"]] as const) {
      await language(page, lang, theme);
      const check = page.getByRole("region", { name: /^(Verifica rapida|Quick check)$/ });
      await check.scrollIntoViewIfNeeded();
      await expect(check.getByText(/^(Non proprio\.|Not quite\.)$/)).toBeVisible();
      await saveShot(page, `smart-text/lesson-check-answered-${lang}-${theme}.png`);
      const tryRegion = page.getByRole("region", { name: /^(Prova tu|Try it)$/ });
      await tryRegion.getByRole("button", { name: /^(Mostra tutta la soluzione|Show the whole solution)$/ }).click();
      await tryRegion.scrollIntoViewIfNeeded();
      await saveShot(page, `smart-text/lesson-try-revealed-${lang}-${theme}.png`);
    }
    await language(page, "it", "light");
    // The saved answer survives a reload.
    await expect(quick.getByText("Non proprio.")).toBeVisible();

    // Recap: answering every question completes the lesson.
    const recap = page.getByRole("region", { name: "Ripasso finale" });
    await recap.scrollIntoViewIfNeeded();
    await recap.getByRole("button", { name: /^[A-C] Newton$/ }).click();
    await recap.getByRole("button", { name: /raddoppia/ }).click();
    expect(await done("lesson", learn.topicId)).toBe(false);
    await recap.getByRole("button", { name: /è sempre fermo/ }).click();
    await expect(recap.getByText("2 su 3 giuste")).toBeVisible();
    await expect(page.getByText("Lezione completata")).toBeVisible();
    expect(await done("lesson", learn.topicId)).toBe(true);

    // The AI tool is set up again. Finished, the lesson opens in its reader as it was, with every action of its menu.
    const restore = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10000 });
    for (const row of engines)
      restore
        .prepare("INSERT INTO feature_engines(feature, selection_json, updated_at) VALUES(?,?,?)")
        .run(row.feature, row.selection_json, row.updated_at);
    restore.close();
    await page.evaluate(
      ({ planId, topicId }) => {
        location.hash = `/plans/${planId}/lesson/${topicId}`;
      },
      { planId, topicId: learn.topicId },
    );
    await expect(page.getByText("Non sono riuscito a riscrivere la lezione in parti.", { exact: false })).toHaveCount(0);
    await expect(recap.getByText("2 su 3 giuste")).toBeVisible({ timeout: 20000 });
    for (const [lang, theme] of [["it", "light"], ["it", "dark"], ["en", "light"], ["en", "dark"]] as const) {
      await language(page, lang, theme);
      await expect(page.getByText("Una forza è ciò che cambia", { exact: false })).toBeVisible();
      await page.getByRole("button", { name: /^(Altre azioni|More actions)$/ }).click();
      await expect(page.getByRole("menuitem", { name: /^(Riscrivi in parti|Rewrite in parts)$/ })).toBeVisible();
      await expect(page.getByRole("menuitem", { name: /^(Riscrivi una sezione|Rewrite a section)$/ })).toBeVisible();
      await expect(page.getByRole("menuitem", { name: /^(Mappa|Map)$/ })).toBeVisible();
      await expect(page.getByRole("menuitem", { name: /^(Esporta|Export)$/ })).toBeVisible();
      await saveShot(page, `smart-text/lesson-menu-${lang}-${theme}.png`);
      await page.keyboard.press("Escape");
    }
    await language(page, "it", "light");

    // Another wording is another lesson: the same recap there starts unanswered, and its answer is saved for it.
    // The topic's own answers: the introduction's check answered above has no topic.
    const checkAnswers = () => {
      const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10000 });
      try {
        return (
          db
            .prepare(
              "SELECT COUNT(*) AS n FROM learning_events WHERE kind = 'answer_given' AND json_extract(payload_json, '$.evidenceKind') = 'check' AND topic_id = ?",
            )
            .get(learn.topicId) as { n: number }
        ).n;
      } finally {
        db.close();
      }
    };
    expect(checkAnswers()).toBe(4);
    const level = page.getByRole("button", { name: "Livello Bilanciato" });
    const colour = (element: Element) => getComputedStyle(element).color;
    const resting = await level.evaluate(colour);
    await level.hover();
    // Under the pointer the button darkens, and its first word with it, like the level after it.
    await expect.poll(() => level.evaluate(colour)).not.toBe(resting);
    await animationsSettled(page);
    expect(await level.getByText("Livello", { exact: true }).evaluate(colour)).toBe(await level.evaluate(colour));
    await level.click();
    await clickSettled(page, page.getByRole("menuitem", { name: "Semplice" }));
    await expect(page.getByRole("button", { name: "Livello Semplice" })).toBeVisible();
    // Writing: an in-place status with Stop and skeleton lines, then the lesson.
    const status = page.getByRole("status").filter({ hasText: /^Sto scrivendo/ });
    await expect(status).toBeVisible();
    // Stop sits beside the status line, outside the live region.
    await expect(status.locator("xpath=..").getByRole("button", { name: "Interrompi" })).toBeVisible();
    await saveShot(page, `smart-text/lesson-generating-it-light.png`);
    await expect(status).toHaveCount(0, { timeout: 20000 });
    await expect(recap.getByText("2 su 3 giuste")).toHaveCount(0);
    await recap.getByRole("button", { name: /^[A-C] Newton$/ }).click();
    await expect.poll(checkAnswers).toBe(5);
    await language(page, "it", "light");

    // The row at the end of the lesson names its sources; a place in it opens the source viewer there. With more than one
    // place the row opens into the list first.
    const sources = page.locator(".px-sources");
    const openRow = async () => {
      const row = sources.locator(".px-sources-row");
      if ((await row.getAttribute("aria-expanded")) === "false") await row.click();
    };
    for (const [lang, theme] of [["it", "light"], ["it", "dark"], ["en", "light"], ["en", "dark"]] as const) {
      await language(page, lang, theme);
      const region = page.getByRole("region", { name: /^(Ripasso finale|Recap)$/ });
      await region.scrollIntoViewIfNeeded();
      await saveShot(page, `smart-text/lesson-recap-${lang}-${theme}.png`);
      await openRow();
      await expect(sources.getByRole("button", { name: /(cap|ch)\. 1/ })).toBeVisible();
      await sources.scrollIntoViewIfNeeded();
      await saveShot(page, `smart-text/lesson-sources-${lang}-${theme}.png`);
    }
    await language(page, "it", "light");
    await openRow();
    const place = sources.getByRole("button", { name: /cap\. 1/ });
    await place.click();
    await expect(page.getByText("La forza cambia lo stato di moto.")).toBeVisible();
    // It opens in the source panel, at the passage the lesson used, marked; Escape goes back to the lesson's source.
    const sourcePanel = page.locator("aside.source-panel");
    await expect(sourcePanel.locator(".source-viewer-paragraph.is-current")).toContainText("La forza cambia lo stato di moto.");
    await page.keyboard.press("Escape");
    await expect(sourcePanel).toHaveCount(0);
    await expect(place).toBeFocused();

    // Shared with its progress: the copy's lesson opens from the path with every check still answered.
    await page.keyboard.press("Escape");
    const file = await page.evaluate(
      (planId) => window.pyxis.invoke("plans.export", { planId, progress: true }),
      planId,
    );
    const copy = await page.evaluate(
      (file) => window.pyxis.invoke("plans.import", file).catch((error: unknown) => ({ error: JSON.stringify(error) })),
      file,
    );
    expect(copy).not.toHaveProperty("error");
    const copyId = (copy as { planId: string }).planId;
    await page.evaluate((planId) => {
      location.hash = `/plans/${planId}`;
    }, copyId);
    // A finished step on the path opens what was done: the lesson as it was read.
    const topic = page.locator(".px-xpath-row.is-topic .px-xpath-head").first();
    await expect(topic).toBeVisible();
    if ((await topic.getAttribute("aria-expanded")) === "false") await topic.click();
    await page.locator(".px-xpath-substep.is-done", { hasText: "Lezione" }).first().click();
    await expect(page).toHaveURL(new RegExp(`#/plans/${copyId}/lesson/[^/]+\\?item=`));
    await expect(quick.getByText("Non proprio.")).toBeVisible({ timeout: 20000 });
    await expect(page.getByRole("region", { name: "Ripasso finale" }).getByText("2 su 3 giuste")).toBeVisible();
    await expect(page.getByText("Lezione completata")).toBeVisible();
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});
