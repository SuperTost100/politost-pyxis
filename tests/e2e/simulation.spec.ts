import { importPickedSource } from "./picked-source";
import { expect, test } from "@playwright/test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { launchPyxis } from "./app-under-test";
import { makeBook } from "./book";
import { expectNoAxeViolations } from "./axe";
import { saveShot } from "./shots";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams } from "./doors";
import { seedPlan, seedSubjects } from "./seed";

test("LES-20 through LES-23 exam timer restart, auto-submit and named grading model", async () => {
  test.setTimeout(240000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-simulation-check-"));
  const file = join(userData, "exam.ptsb");
  writeFileSync(
    file,
    makeBook({
      id: "physics",
      chapters: [
        { title: "Forze", text: "## p1 | Forza\nLa forza vale massa per accelerazione.\n" },
        {
          title: "Energia",
          text: "## p1 | Energia\nL’energia cinetica vale metà della massa per la velocità al quadrato.\n",
        },
      ],
      files: {
        "esercizi.md": ':::exercise{id="practice" chapter="1"}\nDOMANDA DI PRATICA\n:::solution\n1\n:::\n:::\n',
        "esami.md":
          ':::exercise{id="force" chapter="1"}\nUna massa di 2 kg accelera a 3 m/s². Quanto vale la forza?\n:::solution\nF = ma = 6 N.\n:::\n:::\n\n:::exercise{id="energy" chapter="2"}\nUna massa di 2 kg si muove a 2 m/s. Quanto vale l’energia cinetica?\n:::solution\nE = mv²/2 = 4 J.\n:::\n:::\n',
      },
    }),
  );
  const planReplies = {
    markdown: {
      markdown: "## Ripasso\nUsa le formule di forza ed energia [P1].",
    },
    questions: {
      questions: Array.from({ length: 10 }, (_, i) => ({
        stem: `Diagnosi ${i}`,
        options: ["a", "b", "c", "d"],
        correct: 0,
        topicIndex: i % 2,
        passageIds: [`{{passage:${i % 2}}}`],
        explanation: "La relazione fisica.",
      })),
    },
  };
  const env = {
    PYXIS_E2E_PLAN_REPLIES: JSON.stringify(planReplies),
    PYXIS_E2E_SIMULATION_REPLIES: process.env.PYXIS_LIVE_SIMULATION
      ? undefined
      : JSON.stringify({
          // Calls to the recorded engine count from zero in each launch. Launch 2 grades question 1 with the first reply and
          // holds question 2 on the second, which the test never releases, so the quit always catches the job half done.
          // Launch 3 resumes at question 2 and takes the first reply again.
          score: [
            { score: 1, feedback: "La formula e il risultato sono corretti.", missed: [] },
            { score: 1, feedback: "La formula e il risultato sono corretti.", missed: [], hold: join(userData, "never") },
          ],
        }),
    PYXIS_E2E_SIMULATION_DELAY: "1500",
  };
  const launch = () =>
    launchPyxis({ userData, env });
  let app = await launch();
  try {
    let page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    // Skipping saves the profile, then moves to Chiedi; wait so a reload or route change cannot land on setup.
    await fromChiediToExams(page);
    const source = (await importPickedSource(page, app, file)) as {
      sourceId: string;
    };
    await expect
      .poll(
        async () =>
          (
            (await page.evaluate(() =>
              window.pyxis.invoke("sources.list", {}),
            )) as Array<{ id: string; status: string }>
          ).find((s) => s.id === source.sourceId)?.status,
      )
      .toBe("ready");
    const plan = (await page.evaluate(
      (sourceId) =>
        window.pyxis.invoke("plans.create", {
          title: "Fisica 1",
          sourceIds: [sourceId],
        }),
      source.sourceId,
    )) as { planId: string };
    await expect
      .poll(
        async () =>
          (
            (await page.evaluate(
              (planId) => window.pyxis.invoke("plans.build", { planId }),
              plan.planId,
            )) as { state: string }
          ).state,
      )
      .toBe("succeeded");
    await page.evaluate((planId) => {
      window.location.hash = `/plans/${planId}/simulation`;
    }, plan.planId);
    await expect(
      page.getByRole("button", { name: "Inizia", exact: true }),
    ).toBeEnabled();
    await saveShot(page, "m11-setup-it-dark.png");
    // Before it starts the bar has its way back, and the foot has no second one.
    await expect(page.locator(".px-back")).toBeVisible();
    await expect(page.locator(".px-intro-actions").getByRole("button")).toHaveText(["Inizia"]);
    await expectNoAxeViolations(page);
    await page.getByRole("button", { name: "Inizia", exact: true }).click();
    await expect(
      page.getByRole("textbox", { name: "La tua risposta" }),
    ).toBeVisible();
    // A running exam has no way out: no back control, and the line under the title says why. Attività is last at the right.
    await expect(page.locator(".px-back")).toHaveCount(0);
    await expect(page.locator(".px-studybar-title p")).toHaveText(
      "Non puoi uscire: si esce consegnando o allo scadere del tempo",
    );
    await expect(page.locator(".px-studybar-actions > :last-child")).toHaveClass(/px-jobs-button/);
    expect(
      await page.getByRole("link", { name: "Nuova chat", exact: true }).count(),
    ).toBe(0);
    expect(await page.getByText("DOMANDA DI PRATICA").count()).toBe(0);
    const openedAt = Date.now();
    let run = (await page.evaluate(
      (planId) => window.pyxis.invoke("study.simulationOpen", { planId }),
      plan.planId,
    )) as {
      attemptId: string;
      leftMs: number;
      questions: Array<{ id: string; stem: string }>;
    };
    expect(run.questions).toHaveLength(2);
    const picks = Object.fromEntries(
      run.questions.map((q) => [
        q.id,
        q.stem.includes("forza")
          ? "F = m a = 2 × 3 = 6 N."
          : "E = m v² / 2 = 2 × 4 / 2 = 4 J.",
      ]),
    );
    await page
      .getByRole("textbox", { name: "La tua risposta" })
      .fill(picks[run.questions[0]!.id]!);
    await page.getByRole("button", { name: "Domanda 2", exact: true }).click();
    await page
      .getByRole("textbox", { name: "La tua risposta" })
      .fill(picks[run.questions[1]!.id]!);
    await expect
      .poll(
        async () =>
          (
            (await page.evaluate(
              (attemptId) =>
                window.pyxis.invoke("study.simulationRead", { attemptId }),
              run.attemptId,
            )) as { picks: Record<string, string> }
          ).picks,
      )
      .toEqual(picks);
    const before = run.leftMs;
    await app.close();
    app = await launch();
    page = await app.firstWindow();
    await page.evaluate((planId) => {
      window.location.hash = `/plans/${planId}/simulation`;
    }, plan.planId);
    // It comes back on the question it was left on, question 2, with that answer; question 1 kept its own.
    await expect(
      page.getByRole("textbox", { name: "La tua risposta" }),
    ).toHaveText(picks[run.questions[1]!.id]!);
    await page.getByRole("button", { name: /^Domanda 1(,|$)/ }).click();
    await expect(
      page.getByRole("textbox", { name: "La tua risposta" }),
    ).toHaveText(picks[run.questions[0]!.id]!);
    const reopenedAt = Date.now();
    run = (await page.evaluate(
      (planId) => window.pyxis.invoke("study.simulationOpen", { planId }),
      plan.planId,
    )) as typeof run;
    // The timer kept running while Pyxis was closed, by the time that passed and no more. A slow runner can take well
    // over 20 s for the restart, so compare with the clock rather than a fixed allowance.
    expect(run.leftMs).toBeLessThan(before);
    const elapsed = Date.now() - openedAt;
    expect(run.leftMs).toBeGreaterThanOrEqual(before - elapsed - 2000);
    expect(run.leftMs).toBeLessThanOrEqual(before - (reopenedAt - openedAt) + 2000);
    for (const [language, theme, width] of [
      ["it", "dark", 1280],
      ["it", "light", 960],
      ["en", "dark", 1280],
      ["en", "light", 960],
    ] as const) {
      await page.evaluate(
        async ({ language, theme }) => {
          localStorage.setItem("pyxis.lang", language);
          await window.pyxis.setAppearance(theme);
        },
        { language, theme },
      );
      await page.reload();
      await page.setViewportSize({ width, height: 800 });
      await expect(
        page.getByRole("textbox", { name: /La tua risposta|Your answer/ }),
      ).toBeVisible();
      await saveShot(page, `m11-run-${language}-${theme}-${width}.png`);
      await expectNoAxeViolations(page);
    }
    // Advance only this temporary exam's stored start; exercise core's real expiry path.
    const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10000 });
    db.prepare("UPDATE attempts SET started_at = ? WHERE id = ?").run(
      Date.now() - 30 * 60000 - 1000,
      run.attemptId,
    );
    db.close();
    await page.evaluate(
      (attemptId) => window.pyxis.invoke("study.simulationRead", { attemptId }),
      run.attemptId,
    );
    // Time is up: the results screen waits for the grade and says which exercises are graded.
    await expect(page.locator(".px-res-title")).toContainText("Grading your answers.");
    await expect(page.getByRole("heading", { name: "Exercises" })).toBeVisible();
    await expect
      .poll(
        async () => {
          const next = (await page.evaluate(
            (attemptId) =>
              window.pyxis.invoke("study.simulationRead", { attemptId }),
            run.attemptId,
          )) as {
            grading?: { progress: number; state: string; error: string | null };
          };
          return (
            (next.grading?.progress ?? 0) >= 0.5 ||
            next.grading?.state === "failed"
          );
        },
        { timeout: 90000 },
      )
      .toBe(true);
    const grading = (await page.evaluate(
      (attemptId) => window.pyxis.invoke("study.simulationRead", { attemptId }),
      run.attemptId,
    )) as { grading?: { state: string; error: string | null } };
    expect(
      grading.grading?.state,
      grading.grading?.error ?? "grading did not start",
    ).not.toBe("failed");
    await app.close();
    app = await launch();
    page = await app.firstWindow();
    await page.evaluate((planId) => {
      window.location.hash = `/plans/${planId}/simulation`;
    }, plan.planId);
    const retry = page.getByRole("button", { name: "Resume grading" });
    await expect
      .poll(async () => {
        const next = (await page.evaluate(
          (planId) => window.pyxis.invoke("study.simulationOpen", { planId }),
          plan.planId,
        )) as { grading?: { state: string } } | null;
        return next?.grading?.state ?? "done";
      })
      .not.toBe("running");
    const reopened = (await page.evaluate(
      (attemptId) => window.pyxis.invoke("study.simulationRead", { attemptId }),
      run.attemptId,
    )) as { submitted: boolean; grading?: { state: string } };
    // A student who reopens during grading is taken to the exam. Once it is graded this address is the setup of a new
    // exam, and the grade is at the exam's own address.
    if (!process.env.PYXIS_LIVE_SIMULATION) expect(reopened.submitted).toBe(false);
    if (reopened.grading && ["interrupted", "failed", "cancelled"].includes(reopened.grading.state))
      await retry.click();
    await expect(page).toHaveURL(new RegExp(`/plans/${plan.planId}/exam/${run.attemptId}$`));
    await expect
      .poll(
        async () =>
          (
            (await page.evaluate(
              (attemptId) =>
                window.pyxis.invoke("study.simulationRead", { attemptId }),
              run.attemptId,
            )) as { submitted: boolean }
          ).submitted,
        { timeout: 90000 },
      )
      .toBe(true);
    await expect(page.getByText(/Estimated grade by/)).toBeVisible();
    // The grade is the title, in words; the topic list reads its bars as text.
    await expect(page.locator(".px-res-title")).toHaveText(/^You got \d+(\.\d)?\/30$/);
    await expect(page.locator(".px-res-topics li")).toHaveCount(2);
    const result = (await page.evaluate(
      (attemptId) => window.pyxis.invoke("study.simulationRead", { attemptId }),
      run.attemptId,
    )) as {
      results: Array<{ model: string; score: number }>;
      picks: Record<string, string>;
    };
    expect(result.picks).toEqual(picks);
    expect(result.results.every((r) => r.score >= 0.8)).toBe(true);
    expect(
      result.results.every(
        (r) =>
          r.model ===
          (process.env.PYXIS_LIVE_SIMULATION
            ? "claude-sonnet-5"
            : "recorded-plan"),
      ),
    ).toBe(true);
    // Every exercise reads its answer and the grader's feedback; one with full marks opens from its row.
    const first = page.locator(".px-res-q").first();
    if ((await first.locator(".px-res-q-head").getAttribute("aria-expanded")) !== "true")
      await first.locator(".px-res-q-head").click();
    await expect(first.locator(".px-res-ans")).toContainText("Your answer");
    await expect(first.locator(".px-res-grader")).toContainText("Graded by");
    await saveShot(page, "m11-results-en-light.png");
    await expectNoAxeViolations(page);
    if (process.env.PYXIS_LIVE_SIMULATION)
      console.log(
        "Live simulation graders",
        result.results.map((r) => r.model),
      );
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a failure that is not a missing AI tool is red with no Settings action, even after one that was", async () => {
  test.setTimeout(120000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-simulation-notice-"));
  // No engine anywhere, so handing in cannot start the grading.
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10000 });
    seedSubjects(db, [{ id: "s-fis", name: "Fisica" }]);
    seedPlan(db, { id: "p-sim", subjectId: "s-fis", title: "Fisica 1", language: "it", target: 0.75, topics: [{ id: "t1", title: "Dinamica" }] });
    db.prepare("INSERT INTO items(id,plan_id,topic_id,kind,body_json,engine_provider,grounding,created_at) VALUES('run-exam','p-sim','t1','simulation',?,'fixture','sources',?)").run(
      JSON.stringify({
        minutes: 60,
        questions: [{ id: "run-1", topicId: "t1", stem: "Calcola la forza con $m=2$ e $a=3$.", answer: { kind: "completion", accepted: [["6 N"]] } }],
        picks: { "run-1": "6 N" },
      }),
      Date.now(),
    );
    db.prepare("INSERT INTO attempts(id,plan_id,item_id,started_at) VALUES('run-attempt','p-sim','run-exam',?)").run(Date.now());
    await page.evaluate(() => {
      location.hash = "/plans/p-sim/exam/run-attempt";
    });
    await page.reload();
    const answer = page.getByRole("textbox", { name: "La tua risposta" });
    await expect(answer).toBeVisible();
    const settings = page.getByRole("button", { name: "Collega uno strumento" });

    // Handing in with no AI tool to grade: the one case that asks to set one up, so amber, with the way to Settings, in
    // the words every AI action uses when no tool is connected.
    await page.getByRole("button", { name: "Consegna" }).first().click();
    const missing = page.locator(".px-notice", { hasText: "Nessuno strumento AI è collegato, e a Pyxis ne serve uno per farlo." });
    await expect(missing).toBeVisible();
    await expect(missing).toHaveClass(/\bis-warning\b/);
    await expect(settings).toBeVisible();

    // Then the answer cannot be saved (the attempt is gone): a failure, so red, and not the "set up a tool" notice.
    db.exec("DELETE FROM attempts; DELETE FROM items WHERE id = 'run-exam'");
    await answer.fill("6 N, quindi sei newton");
    const failed = page.locator(".px-notice", { hasText: "L’ultima risposta non si è salvata" });
    await expect(failed).toBeVisible();
    await expect(failed).toHaveClass(/\bis-danger\b/);
    await expect(settings).toHaveCount(0);
    db.close();
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a running exam keeps the student in: the Attività list offers no link that leaves it", async () => {
  test.setTimeout(120_000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-simulation-jobs-"));
  const app = await launchPyxis({ userData });
  try {
    const page = await app.firstWindow();
    await page.getByRole("button", { name: "Salta" }).click();
    await fromChiediToExams(page);
    const db = new DatabaseSync(join(userData, "workspace", "pyxis.db"), { timeout: 10000 });
    seedSubjects(db, [{ id: "s-fis", name: "Fisica" }]);
    seedPlan(db, { id: "p-sim", subjectId: "s-fis", title: "Fisica 1", language: "it", target: 0.75, topics: [{ id: "t1", title: "Dinamica" }] });
    db.prepare("INSERT INTO items(id,plan_id,topic_id,kind,body_json,engine_provider,grounding,created_at) VALUES('run-exam','p-sim','t1','simulation',?,'fixture','sources',?)").run(
      JSON.stringify({
        minutes: 60,
        questions: [{ id: "run-1", topicId: "t1", stem: "Calcola la forza con $m=2$ e $a=3$.", answer: { kind: "completion", accepted: [["6 N"]] } }],
      }),
      Date.now(),
    );
    db.prepare("INSERT INTO attempts(id,plan_id,item_id,started_at) VALUES('run-attempt','p-sim','run-exam',?)").run(Date.now());
    // A job that failed for want of an AI tool: its card in Attività leads to Settings.
    db.prepare(
      "INSERT INTO jobs(id,kind,params_json,state,progress,error,created_at,updated_at) VALUES('j-fail','lesson-part',?,'failed',0,'engines.errors.engine-missing',?,?)",
    ).run(JSON.stringify({ planId: "p-sim", topicId: "t1", position: 1 }), Date.now(), Date.now());
    await page.evaluate(() => {
      location.hash = "/plans/p-sim/exam/run-attempt";
    });
    await page.reload();
    await expect(page.getByRole("textbox", { name: "La tua risposta" })).toBeVisible();
    const reached = page.url();
    await page.getByRole("banner").getByRole("button", { name: /^Attività/ }).click();
    // Nothing leaves a running exam, so the link to Settings is there but off, and says why.
    const toTools = page.getByRole("button", { name: "Collega uno strumento", exact: true });
    await expect(toTools).toBeDisabled();
    await expect(toTools).toHaveAttribute("title", "Non puoi uscire: si esce consegnando o allo scadere del tempo");
    await toTools.click({ force: true });
    expect(page.url()).toBe(reached);
    // No back target is registered while the exam runs, so the menu's Indietro and Avanti are greyed too.
    await page.keyboard.press("Escape");
    for (const id of ["back", "forward"])
      await expect
        .poll(() => app.evaluate(({ Menu }, id) => Menu.getApplicationMenu()?.getMenuItemById(id)?.enabled, id))
        .toBe(false);
    db.close();
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});
