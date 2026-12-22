import { importPickedSource } from "./picked-source";
import { expect, test } from "@playwright/test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { manyPagePdf } from "../../src/core/sources/test-pdf";
import { launchPyxis } from "./app-under-test";
import { expectNoAxeViolations } from "./axe";
import { animationsSettled, clickSettled } from "./settled";
import { seedSource } from "./seed";
import { saveShot } from "./shots";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams, toLibrary } from "./doors";

test("Ask: a suggested follow-up with math draws the formula, and sends its own text", async () => {
  test.setTimeout(120000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-math-chip-"));
  const app = await launchPyxis({
    userData,
    env: {
      PYXIS_E2E_REPLY:
        "Ecco.\n<followups>\nCome si estende a $\\alpha \\geq 1$?\nPerché?\n</followups>",
    },
  });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    await page.evaluate(() => {
      location.hash = "/ask";
    });
    const box = page.getByRole("textbox", { name: "Messaggio" });
    await box.fill("Prima domanda");
    await box.press("Enter");
    const chips = page.locator(".px-msg-chips .px-chip");
    await expect(chips).toHaveCount(2);
    await expect(chips.first().locator(".katex")).toHaveCount(1);
    await expect(chips.first()).not.toContainText("$");
    await saveShot(page.locator(".px-msg-chips"), "chips-math.png");
    await expectNoAxeViolations(page);
    // The chip still sends the student's text, with its `$`, and the sent message draws it as math.
    await chips.first().click();
    await expect(page.locator(".px-mathtext-view .katex")).toHaveCount(1);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("Search: a passage and a chat message draw their formulas in a result, and never show one cut in half", async () => {
  test.setTimeout(120000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-math-search-"));
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    const long = `Il pendolo dissipa energia a ogni oscillazione, quindi l'ampiezza cala ${"sempre più lentamente ".repeat(4)}`;
    const energy = "$E_k = \\frac{1}{2} m v^2 + \\frac{1}{2} I \\omega^2 + m g h_{\\text{centro}} + \\frac{1}{2} k x^2$";
    const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10000 });
    seedSource(db, {
      id: "s1",
      title: "Appunti di fisica",
      document: { id: "d1" },
      passages: [
        { id: "p1", text: "All'equilibrio il pendolo termico porta ad assumere $T_1 = T_2$ e un valore di $E_k$ nullo.", locator: {}, section: "1. Equilibrio" },
        // The place where the row ends falls inside the formula.
        ...[0, 20, 40, 60].map((cut, index) => ({ id: `p${index + 2}`, text: `${long.slice(0, 150 - cut)} ${energy} e così via.`, locator: {}, section: `${index + 2}. Energia` })),
        { id: "p6", text: "Per il pendolo il programma scrive `x^{2}+1` nel file.", locator: {}, section: "6. Codice" },
      ],
    });
    db.exec(`
      INSERT INTO chats(id,title,created_at,updated_at) VALUES('c1','Termodinamica',1,2);
      INSERT INTO messages(id,chat_id,role,body,created_at) VALUES('m1','c1','user','Come sta in equilibrio?',1);
    `);
    db.prepare("INSERT INTO messages(id,chat_id,role,body,created_at) VALUES('m2','c1','assistant',?,2)").run(
      "Quando i corpi si toccano \\(\\Delta T = T_1 - T_2\\) si annulla e lo scambio finisce, con \\(\\alpha\\) costante.",
    );
    db.exec(`
      INSERT INTO chats(id,title,created_at,updated_at) VALUES('c2','Un file',1,1);
      INSERT INTO messages(id,chat_id,role,body,created_at) VALUES('m3','c2','user','Che cosa salva?',1);
      INSERT INTO messages(id,chat_id,role,body,created_at) VALUES('m4','c2','assistant','Il programma salva \`x^{2}+1\` in \`$HOME/dati:$PWD\` nel registro.',2);
    `);
    db.close();
    /** A raw command, dollar, brace or index outside a drawn formula. */
    const raw = (row: ReturnType<typeof page.locator>) =>
      row.evaluate((element) => {
        const copy = element.cloneNode(true) as HTMLElement;
        copy.querySelectorAll(".katex").forEach((formula) => formula.remove());
        return /[\\$_{}^]/.test(copy.textContent ?? "") ? copy.textContent : null;
      });

    await toLibrary(page);
    await page.getByRole("combobox", { name: "Cerca in" }).click();
    await clickSettled(page, page.locator('.ant-select-dropdown:visible .ant-select-item-option[title="Contenuto"]'));
    await page.getByRole("textbox", { name: "Cerca nei brani" }).fill("pendolo");
    await page.keyboard.press("Enter");
    const hits = page.locator(".px-library-hit");
    await expect(hits).toHaveCount(6);
    await animationsSettled(page);
    await saveShot(page, "search-math-library.png");
    // Code is not a formula, even when it looks like one.
    const code = hits.filter({ hasText: "6. Codice" });
    await expect(code).toContainText("scrive x^{2}+1 nel file");
    await expect(code.locator(".katex")).toHaveCount(0);
    for (const hit of await hits.filter({ hasNotText: "6. Codice" }).all()) expect(await raw(hit)).toBeNull();
    await expect(hits.filter({ hasText: "1. Equilibrio" }).locator('annotation[encoding="application/x-tex"]')).toHaveText(["T_1 = T_2", "E_k"]);
    await expect(page.locator(".px-library-hit .katex-error, .px-library-hit .px-formula-source")).toHaveCount(0);
    await expectNoAxeViolations(page);

    await page.keyboard.press(process.platform === "darwin" ? "Meta+K" : "Control+K");
    const finder = page.getByRole("dialog", { name: "Cerca" });
    await finder.getByRole("combobox", { name: "Cerca" }).fill("scambio");
    const found = finder.getByRole("option", { name: /^Termodinamica/ });
    await expect(found.locator("mark")).toHaveText("scambio");
    await animationsSettled(page);
    await saveShot(page, "search-math-finder.png");
    expect(await raw(found)).toBeNull();
    await expect(found.locator(".katex").first()).toBeVisible();
    await expectNoAxeViolations(page);
    await finder.getByRole("combobox", { name: "Cerca" }).fill("registro");
    const file = finder.getByRole("option", { name: /^Un file/ });
    await expect(file.locator("mark")).toHaveText("registro");
    await expect(file).toContainText("x^{2}+1");
    await expect(file).toContainText("$HOME/dati:$PWD");
    await expect(file.locator(".katex")).toHaveCount(0);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("Quiz: a matching question's menu draws math and picks with the keyboard", async () => {
  test.setTimeout(240000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-math-match-"));
  const file = join(userData, "physics.pdf");
  writeFileSync(file, manyPagePdf(1, "Velocity is displacement over time."));
  const replies = {
    topics: {
      topics: [{ title: "Moto", summary: "Velocità", subtopics: ["Tempo"], segmentIds: ["{{segment:0}}"] }],
    },
    markdown: { markdown: "## Il moto\nLa velocità descrive il moto [P1]." },
    questions: {
      questions: Array.from({ length: 10 }, (_, i) => ({
        stem: `Diagnosi ${i}`,
        options: ["a", "b", "c", "d"],
        correct: 0,
        topicIndex: 0,
        passageIds: ["{{passage:0}}"],
        explanation: "Il moto.",
      })),
    },
    quizQuestions: {
      questions: Array.from({ length: 10 }, (_, i) => ({
        kind: "matching",
        stem: `Abbina ogni insieme alla sua descrizione. Domanda {{question:${i}}}.`,
        pairs: [
          ["$\\mathbb{N}$", "Numeri della forma $a+ib$ con $a,b \\in \\mathbb{R}$"],
          ["$\\mathbb{Z}$", "Rapporti $p/q$ con $q \\neq 0$"],
          // A structured answer keeps the doubled backslashes the prompt asks for in JSON; KaTeX would break the line at each.
          ["$\\\\vec{a}\\\\cdot\\\\vec{b}$", "Interi senza il segno"],
        ],
        passageIds: ["{{passage:0}}"],
        explanation: "Ogni insieme supera i limiti del precedente.",
      })),
    },
  };
  const app = await launchPyxis({
    userData,
    env: { PYXIS_E2E_PLAN_REPLIES: JSON.stringify(replies), PYXIS_E2E_PLAN_DELAY: "100" },
  });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    const source = (await importPickedSource(page, app, file)) as { sourceId: string };
    await expect
      .poll(async () => {
        const rows = (await page.evaluate(() => window.pyxis.invoke("sources.list", {}))) as Array<{
          id: string;
          status: string;
        }>;
        return rows.find((row) => row.id === source.sourceId)?.status;
      })
      .toBe("ready");
    const created = (await page.evaluate(
      (sourceId) => window.pyxis.invoke("plans.create", { title: "Fisica", sourceIds: [sourceId] }),
      source.sourceId,
    )) as { planId: string };
    await expect
      .poll(
        async () =>
          (
            (await page.evaluate((planId) => window.pyxis.invoke("plans.build", { planId }), created.planId)) as {
              state: string;
            }
          ).state,
      )
      .toBe("succeeded");
    const plan = (await page.evaluate((planId) => window.pyxis.invoke("plans.read", { planId }), created.planId)) as {
      topics: Array<{ id: string }>;
    };
    await page.evaluate(
      ({ planId, topicId }) => {
        window.location.hash = `/plans/${planId}/quiz/${topicId}`;
      },
      { planId: created.planId, topicId: plan.topics[0]!.id },
    );
    await page.getByRole("button", { name: "Personalizza" }).click();
    const types = page.getByRole("group", { name: "Tipi di domanda" });
    for (const name of ["Scelta multipla", "Vero o falso", "Completamento", "Risposta aperta"])
      await types.getByRole("button", { name, exact: true }).click();
    await page.getByRole("button", { name: "Inizia", exact: true }).click();
    await expect(page.getByText(/^Domanda 1 di \d+$/)).toBeVisible();

    // The left column and the selects draw math; nothing shows a raw `$`.
    const rows = page.locator(".px-quiz-matching label");
    await expect(rows).toHaveCount(3);
    await expect(rows.first().locator(".katex")).not.toHaveCount(0);
    // The formula reaches KaTeX with single backslashes: with two it broke the line before each command ("vec a", "cdot", ...).
    const dot = rows.nth(2);
    await expect(dot.locator('annotation[encoding="application/x-tex"]')).toHaveText("\\vec{a}\\cdot\\vec{b}");
    const first = page.getByRole("combobox", { name: "Abbinamento per N" });
    const menu = page.locator(".ant-select-dropdown:visible");
    const options = menu.locator(".ant-select-item-option");
    const active = () =>
      options.evaluateAll((items) => items.findIndex((item) => item.classList.contains("ant-select-item-option-active")));
    // Open the menu, check it, and walk to the first option that holds math. Each press waits for the highlight to move,
    // so a slow window can't make the loop read the old option and press past the one it wants. The hidden macOS test
    // window belongs to an app that can't be active, so the menu can lose focus and close: every step that needs it open
    // runs again from the start.
    await expect(async () => {
      if (!(await menu.isVisible())) {
        await first.focus();
        await page.keyboard.press("ArrowDown");
      }
      await expect(options.locator(".katex").first()).toBeVisible({ timeout: 2000 });
      expect((await options.allInnerTexts()).join(" ")).not.toContain("$");
      // No hover tooltip with raw TeX either.
      await expect(menu.locator(".ant-select-item-option[title]:not([title=''])")).toHaveCount(0);
      await saveShot(page, "quiz-match-math-open.png");
      const target = await options.evaluateAll((items) => items.findIndex((item) => item.querySelector(".katex")));
      expect(target).toBeGreaterThanOrEqual(0);
      for (let tries = 0; tries < 10 && (await active()) !== target; tries += 1) {
        const before = await active();
        await page.keyboard.press(before < target ? "ArrowDown" : "ArrowUp");
        await expect.poll(active, { timeout: 2000 }).not.toBe(before);
      }
      await expect(menu.locator(".ant-select-item-option-active .katex").first()).toBeVisible({ timeout: 2000 });
    }).toPass({ timeout: 20000 });
    await page.keyboard.press("Enter");
    await expect(menu).toBeHidden();
    await expect(rows.first().locator(".ant-select-content .katex").first()).toBeVisible();
    await expect(rows.first()).not.toContainText("$");
    await saveShot(page.locator(".px-quiz-matching"), "quiz-match-math-picked.png");
    // The closed menu's list stays in the page until its leave animation ends; axe must not measure it halfway.
    await animationsSettled(page);
    await expectNoAxeViolations(page);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});
