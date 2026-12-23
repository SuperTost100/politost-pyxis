import { expect, test, type Page } from "@playwright/test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { importPickedSource } from "./picked-source";
import { launchPyxis } from "./app-under-test";
import { makeBook } from "./book";
import { expectNoAxeViolations } from "./axe";
import { saveShot } from "./shots";
import { removeTestFolder } from "./cleanup";
import { fromChiediToExams } from "./doors";

const dbPath = (userData: string) => join(userData, "workspace", "pyxis.db");

type Session = {
  next: "cards" | "questions" | "waiting" | "done";
  attemptId: string;
  questions: Array<{ id: string; topicId?: string }>;
  progress: { done: number; total: number; cardsTotal: number; questionsTotal: number; questionsPending: number };
  drills: Array<{ topicId: string; gapId?: string; title: string; jobId: string; state: string; want: number }>;
  explanations: Array<{ topicId: string; text: string }>;
};

/** Three chapters; only the first has exercises, so the other two topics have gaps that need a model-made drill. */
function smartbook() {
  return makeBook({
    id: "drills",
    chapters: [1, 2, 3].map((n) => ({ title: `Tema ${n}`, text: `## p1 | Tema ${n}\nTesto del tema ${n}.\n` })),
    files: {
      "esercizi.md": [1, 2, 3, 4]
        .map((k) => `:::exercise{id="a${k}" chapter="1"}\nDomanda ${k}?\n:::solution\nrisposta ${k}\n:::\n:::\n`)
        .join("\n"),
    },
  });
}

/** LES-03: the gap drill is five questions (mcq, tf and completion in rotation) after one short explanation. */
const DRILL_KINDS = ["mcq", "tf", "completion", "mcq", "tf"];
const EXPLANATION = "Rileggi la definizione: la forza è massa per accelerazione, $F = m a$.\n\nControlla il segno prima di calcolare.";
function drillReply() {
  return {
    questions: DRILL_KINDS.map((kind, i) => ({
      kind,
      stem: kind === "completion" ? `Completa {{1}} nel caso ${i}.` : `Affermazione ${i} {{question:${i}}}.`,
      ...(kind === "mcq" ? { options: ["Uno", "Due", "Tre", "Quattro"], correct: 0 } : {}),
      ...(kind === "tf" ? { correct: true } : {}),
      ...(kind === "completion" ? { accepted: ["risposta"] } : {}),
      passageIds: ["{{passage:0}}"],
      explanation: "Perché sì.",
    })),
  };
}

/** The two model calls of a drill: the short explanation, then the questions. */
const drillReplies = () => ({ explanation: { explanation: EXPLANATION }, quizQuestions: drillReply() });

const diagnostic = {
  questions: Array.from({ length: 10 }, (_, i) => ({
    stem: `Diagnosi ${i}`,
    options: ["a", "b", "c", "d"],
    correct: 0,
    topicIndex: i % 3,
    passageIds: [`{{passage:${i % 3}}}`],
    explanation: "La relazione fisica.",
  })),
};

function launch(userData: string, replies: object, delay = 0) {
  const env = {
    PYXIS_E2E_PLAN_REPLIES: JSON.stringify({ markdown: { markdown: "## Ripasso\nUsa le formule [P1]." }, questions: diagnostic, ...replies }),
    PYXIS_E2E_PLAN_DELAY: String(delay),
  };
  return launchPyxis({ userData, env });
}

const invoke = <T>(page: Page, channel: string, input: object) =>
  page.evaluate(
    ([c, i]) =>
      window.pyxis.invoke(c as never, i as never).catch((error: unknown) => {
        throw new Error(JSON.stringify(error));
      }),
    [channel, input] as const,
  ) as Promise<T>;

/** A plan with three topics whose second and third have an open gap and no questions of their own. */
async function setupPlan(userData: string, page: Page, app: Awaited<ReturnType<typeof launch>>) {
  await page.getByRole("button", { name: "Salta" }).click();
  // Skipping saves the profile, then moves to Chiedi; wait so a reload or route change cannot land on setup.
  await fromChiediToExams(page);
  const file = join(userData, "fisica.ptsb");
  writeFileSync(file, smartbook());
  const { sourceId } = (await importPickedSource(page, app, file)) as { sourceId: string };
  await expect
    .poll(async () => (await invoke<Array<{ id: string; status: string }>>(page, "sources.list", {})).find((row) => row.id === sourceId)?.status)
    .toBe("ready");
  const { planId } = await invoke<{ planId: string }>(page, "plans.create", { title: "Fisica", sourceIds: [sourceId] });
  await expect
    .poll(async () => (await invoke<{ state: string }>(page, "plans.build", { planId })).state, { timeout: 90000 })
    .toBe("succeeded");
  const plan = await invoke<{ topics: Array<{ id: string }> }>(page, "plans.read", { planId });
  expect(plan.topics).toHaveLength(3);
  // Each gapped topic gets a saved quiz it answers wrongly, which is how a gap opens in the app.
  const db = new DatabaseSync(dbPath(userData), { timeout: 10000 });
  const now = Date.now();
  for (const [index, topic] of plan.topics.slice(1).entries()) {
    const body = {
      questions: [1, 2, 3].map((n) => ({
        id: `gap-${index}-${n}`,
        topicId: topic.id,
        stem: `Domanda ${n}`,
        options: ["a", "b", "c", "d"],
        explanation: "Spiegazione.",
        answer: { kind: "mcq", correct: 0, picked: -1 },
      })),
      config: { count: 3, feedback: false },
      complete: true,
    };
    db.prepare("INSERT INTO items(id,plan_id,topic_id,kind,body_json,engine_provider,grounding,created_at) VALUES(?,?,?,'quiz',?,'fixture','sources',?)").run(
      `gap-quiz-${index}`,
      planId,
      topic.id,
      JSON.stringify(body),
      now + index,
    );
    db.prepare("INSERT INTO attempts(id,plan_id,item_id,started_at) VALUES(?,?,?,?)").run(`gap-attempt-${index}`, planId, `gap-quiz-${index}`, now + index);
  }
  db.close();
  for (const index of [0, 1]) await invoke(page, "study.quizSubmit", { attemptId: `gap-attempt-${index}`, picks: {} });
  return { planId, topics: plan.topics.map((topic) => topic.id) };
}

const goto = (page: Page, hash: string) =>
  page.evaluate((hash) => {
    window.location.hash = hash;
  }, hash);

test("LES-13 a Review of only gap drills waits, offers retry, adopts the questions once, ends the wait on cancel and credits each topic", async () => {
  test.setTimeout(240000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-review-drills-"));
  let planId = "";
  // First run: the model's reply does not fit the quiz schema, so both drills fail.
  let app = await launch(userData, { quizQuestions: { questions: [] } });
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(30000);
    ({ planId } = await setupPlan(userData, page, app));
    await goto(page, `/plans/${planId}/review`);
    // No flashcard is due, so the Review offers none.
    await expect(page.getByText(/Oggi non hai flashcard da ripassare/)).toBeVisible();
    await expect(page.getByRole("radiogroup", { name: "Flashcard in questo ripasso" })).toHaveCount(0);
    await page.getByRole("button", { name: "Inizia il ripasso" }).click();
    await expect(page.getByText(/Non sono riuscito a preparare le domande su/)).toHaveCount(2, { timeout: 60000 });
  } finally {
    await app.close();
  }

  // Second run: valid replies, slow enough to cancel one drill while the other is building.
  app = await launch(userData, drillReplies(), 4000);
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(15000);
    await goto(page, `/plans/${planId}/review`);
    // The saved review is still there: nothing but drills, so Continue cannot go anywhere yet.
    await expect(page.getByText("Hai un ripasso in corso")).toBeVisible();
    const resume = page.getByRole("button", { name: "Continua il ripasso" });
    await expect(resume).toBeDisabled();
    // The line under it says what to do while the drills have stopped, without the working mark.
    await expect(resume).toHaveAccessibleDescription(/ o salta le domande che mancano, qui sopra, per continuare\.$/);
    await expect(page.locator(".px-intro-reason .px-logo-working")).toHaveCount(0);
    const failed = page.getByRole("button", { name: "Riprova", exact: true });
    await expect(failed).toHaveCount(2);
    await expect(page.locator(".px-review-progress .small")).toContainText("in preparazione");
    await saveShot(page, "review-drills-failed-it.png", { animations: "disabled" });
    await expectNoAxeViolations(page);

    const before = (await invoke<Session>(page, "study.reviewSession", { planId }))!;
    expect(before.next).toBe("waiting");
    expect(before.questions).toHaveLength(0);
    expect(before.drills.map((drill) => drill.state)).toEqual(["failed", "failed"]);
    const [first, second] = before.drills;
    const want = first!.want;
    // Submitting while a drill can still deliver is refused.
    await failed.first().click();
    await expect(page.getByRole("button", { name: "Annulla", exact: true })).toBeVisible();
    await expect(resume).toHaveAccessibleDescription("Sto preparando le domande: potrai continuare quando sono pronte.");
    await expect(page.locator(".px-intro-reason .px-logo-working")).toBeVisible();
    await expect(invoke(page, "study.quizSubmit", { attemptId: before.attemptId, picks: {} })).rejects.toThrow(/review-drills-pending/);
    // Cancel the second while the first is building: cancelling ends the wait for that one only.
    await page.getByRole("button", { name: "Riprova", exact: true }).click();
    await expect(page.getByRole("button", { name: "Annulla", exact: true })).toHaveCount(2);
    await page.getByRole("button", { name: "Annulla", exact: true }).last().click();
    await expect(page.getByRole("button", { name: "Annulla", exact: true })).toHaveCount(1);
    await expect(page.getByText(/Hai saltato le domande su/)).toBeVisible();

    // The first drill delivers: its questions join the one review attempt, and only those.
    await expect.poll(async () => (await invoke<Session>(page, "study.reviewSession", { planId }))!.questions.length, { timeout: 60000 }).toBe(want);
    const adopted = (await invoke<Session>(page, "study.reviewSession", { planId }))!;
    expect(adopted.attemptId).toBe(before.attemptId);
    expect(adopted.next).toBe("questions");
    expect(adopted.questions.every((question) => question.topicId === first!.topicId)).toBe(true);
    expect(adopted.drills.map((drill) => drill.jobId)).toEqual([second!.jobId]);
    expect(adopted.drills[0]!.state).toBe("cancelled");
    await page.reload();
    await expect(page.getByRole("button", { name: "Continua il ripasso" })).toBeEnabled();
    await saveShot(page, "review-drills-adopted-it.png", { animations: "disabled" });
    await expectNoAxeViolations(page);
    // Reloading and restarting never add the questions again or start another model call.
    const again = (await invoke<Session>(page, "study.review", { planId }))!;
    expect(again.questions.map((question) => question.id)).toEqual(adopted.questions.map((question) => question.id));
    await page.getByRole("button", { name: "Continua il ripasso" }).click();
    await expect(page).toHaveURL(/\/review\/questions\?attempt=/);
    await expect(page.locator(".px-studybar-title b")).toHaveText("Ripasso");
    // LES-03: the adopted drill brings its short explanation, shown above the first question.
    expect(adopted.explanations.map((note) => note.text)).toEqual([EXPLANATION]);
    await expect(page.getByRole("heading", { name: "Prima una breve spiegazione" })).toBeVisible();
    await expect(page.locator(".px-quiz-explain")).toContainText("la forza è massa per accelerazione");
    await expect(page.locator(".px-quiz-explain .katex")).toHaveCount(1);

    // The cancelled drill no longer blocks the finish; the adopted topic is credited with exactly its questions.
    const read = (sql: string, ...args: string[]) => {
      const db = new DatabaseSync(dbPath(userData), { readOnly: true, timeout: 10000 });
      try {
        return db.prepare(sql).all(...args) as Array<{ topic_id: string; payload_json: string; n: number }>;
      } finally {
        db.close();
      }
    };
    const mark = read("SELECT COALESCE(MAX(rowid), 0) AS n FROM learning_events")[0]!.n;
    await invoke(page, "study.quizSubmit", { attemptId: before.attemptId, picks: {} });
    const events = read(
      "SELECT topic_id, payload_json FROM learning_events WHERE kind = 'answer_given' AND plan_id = ? AND rowid > ?",
      planId,
      String(mark),
    );
    // Only the adopted topic is credited, with exactly the questions it contributed; the cancelled one gets none.
    expect(events.map((row) => row.topic_id)).toEqual([first!.topicId]);
    expect((JSON.parse(events[0]!.payload_json) as { scores: number[] }).scores).toHaveLength(want);
    expect(await invoke(page, "study.reviewSession", { planId })).toBeNull();
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("LES-13 discarding an unfinished Review frees a new one, keeps the cards and reuses the drill already building", async () => {
  test.setTimeout(180000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-review-discard-"));
  const app = await launch(userData, drillReplies(), 6000);
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(15000);
    const { planId, topics } = await setupPlan(userData, page, app);
    await invoke(page, "study.save", { planId, topicId: topics[0]!, front: "Carta", back: "Retro" });
    await goto(page, `/plans/${planId}/review`);
    await page.getByRole("button", { name: "Inizia il ripasso" }).click();
    await expect(page).toHaveURL(/\/review\/cards/);
    const first = (await invoke<Session>(page, "study.reviewSession", { planId }))!;
    const building = first.drills.map((drill) => drill.jobId);
    expect(building.length).toBeGreaterThan(0);
    await goto(page, `/plans/${planId}/review`);
    await expect(page.getByText("Hai un ripasso in corso")).toBeVisible();
    await page.getByRole("button", { name: "Scarta questo ripasso" }).click();
    await expect(page.getByText("Hai un ripasso in corso")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Inizia il ripasso" })).toBeVisible();
    expect(await invoke(page, "study.reviewSession", { planId })).toBeNull();
    // A new review starts at once and takes over the drill that is still running instead of paying for another.
    await page.getByRole("button", { name: "Inizia il ripasso" }).click();
    await expect(page).toHaveURL(/\/review\/cards/);
    const second = (await invoke<Session>(page, "study.reviewSession", { planId }))!;
    expect(second.attemptId).not.toBe(first.attemptId);
    // The student's card is still in the new review.
    expect(second.progress.cardsTotal).toBe(1);
    expect(second.drills.map((drill) => drill.jobId).sort()).toEqual([...building].sort());
    const db = new DatabaseSync(dbPath(userData), { readOnly: true, timeout: 10000 });
    const started = db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'gap-drill'").get() as { n: number };
    db.close();
    expect(started.n).toBe(building.length);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("LES-13 a failed drill can be skipped for good, a closed gap stops being waited for, and the Review then counts as finished", async () => {
  test.setTimeout(180000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-review-skip-"));
  let planId = "";
  let topics: string[] = [];
  // Every drill fails: the model's reply does not fit the quiz schema.
  let app = await launch(userData, { quizQuestions: { questions: [] } });
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(30000);
    ({ planId, topics } = await setupPlan(userData, page, app));
    await goto(page, `/plans/${planId}/review`);
    await page.getByRole("button", { name: "Inizia il ripasso" }).click();
    await expect(page.getByText(/Non sono riuscito a preparare le domande su/)).toHaveCount(2, { timeout: 60000 });
    const skip = page.getByRole("button", { name: "Salta", exact: true });
    await expect(skip).toHaveCount(2);
    await saveShot(page, "review-drills-skip-offered-it.png", { animations: "disabled" });
    // Skipping one drill ends the wait for that one only; the other still blocks the finish.
    const before = (await invoke<Session>(page, "study.reviewSession", { planId }))!;
    await skip.first().click();
    await expect(page.getByText(/Hai saltato le domande su/)).toHaveCount(1);
    await expect(skip).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Continua il ripasso" })).toBeDisabled();
    await expect(invoke(page, "study.quizSubmit", { attemptId: before.attemptId, picks: {} })).rejects.toThrow(/review-drills-pending/);
    expect((await invoke<Session>(page, "study.reviewSession", { planId }))!.drills.map((drill) => drill.state).sort()).toEqual(["failed", "skipped"]);
  } finally {
    await app.close();
  }

  // The choice is stored in the review: it survives a restart, and the job stays failed underneath.
  app = await launch(userData, { quizQuestions: { questions: [] } });
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(15000);
    await goto(page, `/plans/${planId}/review`);
    await expect(page.getByText(/Hai saltato le domande su/)).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Salta", exact: true })).toHaveCount(1);
    // The other gap closes while its drill is failed: the drill is dropped instead of waited for.
    const db = new DatabaseSync(dbPath(userData), { timeout: 10000 });
    db.prepare("UPDATE gaps SET closed_at = ? WHERE plan_id = ? AND topic_id = ?").run(Date.now(), planId, topics[2]!);
    db.close();
    await page.reload();
    await expect(page.getByText(/Non sono riuscito a preparare le domande su/)).toHaveCount(0);
    // Nothing is left to ask, so the Review counts as finished: no stale waiting state, and a new one can start.
    expect(await invoke(page, "study.reviewSession", { planId })).toBeNull();
    await expect(page.getByText(/Hai saltato le domande su/)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Inizia il ripasso" })).toBeVisible();
    await saveShot(page, "review-drills-closed-gap-it.png", { animations: "disabled" });
    await expectNoAxeViolations(page);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("LES-03 a single gap drill started from the exam page opens its quiz with the short explanation above the first question", async () => {
  test.setTimeout(180000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-progress-drill-"));
  const app = await launch(userData, drillReplies());
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(30000);
    const { planId } = await setupPlan(userData, page, app);
    await goto(page, `/plans/${planId}`);
    // Rivedi gli errori, on the row of a topic with an open gap or among the open topic's steps.
    const fill = page.getByRole("button", { name: /^Rivedi gli errori/ });
    await expect(fill.first()).toBeVisible();
    await fill.first().click();
    // The drill is built by its job; the page then opens the quiz of that one drill, not a Review.
    await expect(page).toHaveURL(/\/quiz\/[^?]+\?attempt=/, { timeout: 60000 });
    await expect(page.getByRole("heading", { name: "Prima una breve spiegazione" })).toBeVisible();
    // The explanation is drawn as the lessons are: a paragraph each, and the formula as maths, not as dollar signs.
    const explain = page.locator(".px-quiz-explain");
    await expect(explain.locator("p")).toHaveCount(2);
    await expect(explain.locator("p").first()).toContainText("la forza è massa per accelerazione");
    await expect(explain.locator(".katex")).toHaveCount(1);
    await expect(explain).not.toContainText("$");
    await expect(page.locator(".px-qz-sheet")).toBeVisible();
    await saveShot(page, "progress-drill-explanation-it.png", { animations: "disabled" });
    await expectNoAxeViolations(page);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a start that fails late does not clear the drill started after it, nor show its own failure", async () => {
  test.setTimeout(180000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-drill-late-start-"));
  const loseStart = join(userData, "lose-start");
  const loseRead = join(userData, "lose-read");
  // Starts wait 2.5 s in the core. The first one that gets there fails, and so does the first read of a drill's state, which
  // frees the row's controls while that start is still on its way.
  const app = await launchPyxis({
    userData,
    env: {
      PYXIS_E2E_PLAN_REPLIES: JSON.stringify({
        markdown: { markdown: "## Ripasso\nUsa le formule [P1]." },
        questions: diagnostic,
        ...drillReplies(),
      }),
      PYXIS_E2E_READ_DELAY: "study.gapDrillStart=2500",
      PYXIS_E2E_READ_FAIL: `study.gapDrillStart=${loseStart},study.gapDrillRead=${loseRead}`,
    },
  });
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(30000);
    const { planId } = await setupPlan(userData, page, app);
    await goto(page, `/plans/${planId}`);
    const fill = page.getByRole("button", { name: /^Rivedi gli errori/ });
    await expect(fill).toHaveCount(2);
    writeFileSync(loseStart, "");
    writeFileSync(loseRead, "");
    await fill.first().click();
    // The read of the first drill failed, so the page does not take it for one that is preparing: the other topic can start.
    await expect.poll(() => existsSync(loseRead)).toBe(false);
    await expect(fill.last()).toBeEnabled();
    await fill.last().click();
    // The first start fails now, while the second one is the drill the page follows: it still opens its quiz, and the page
    // does not say that the first topic's drill could not be prepared.
    await expect.poll(() => existsSync(loseStart)).toBe(false);
    await expect(page).toHaveURL(/\/quiz\/[^?]+\?attempt=/, { timeout: 30000 });
    await expect(page.getByRole("heading", { name: "Prima una breve spiegazione" })).toBeVisible();
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("the results prepare the drill in place: the page stays, the button is at work with a way to stop, and the quiz opens from there", async () => {
  test.setTimeout(180000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-results-drill-"));
  // The model holds the drill's questions until the test releases them, so the drill is being prepared when the test looks.
  const release = join(userData, "release-drill");
  const app = await launch(userData, { explanation: { explanation: EXPLANATION }, quizQuestions: { ...drillReply(), hold: release } });
  const drillStates = () => {
    const db = new DatabaseSync(dbPath(userData), { readOnly: true, timeout: 10000 });
    try {
      return (db.prepare("SELECT state FROM jobs WHERE kind = 'gap-drill' ORDER BY created_at").all() as Array<{ state: string }>).map((row) => row.state);
    } finally {
      db.close();
    }
  };
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(30000);
    const { planId, topics } = await setupPlan(userData, page, app);
    // The quiz of the topic with an open gap, handed in with every answer wrong.
    const results = `/plans/${planId}/quiz/${topics[1]!}?attempt=gap-attempt-0`;
    await goto(page, results);
    await expect(page.locator(".px-res-title")).toBeVisible();
    const step = page.getByRole("button", { name: /^Rivedi (l'errore|i \d+ errori)$/ });
    await step.click();
    // The work shows where the student pressed: the results stay, the button is at work and can be stopped.
    // The work is told in a polite status region, which a screen reader announces; it is not a disabled button, which it
    // would pass over, and the stop control is a button of its own beside it.
    const working = page.getByRole("status").filter({ hasText: "Preparo gli errori da rivedere" });
    await expect(working).toBeVisible();
    await expect(working).toHaveAttribute("aria-live", "polite");
    await expect(working.getByRole("button")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Preparo gli errori da rivedere" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Ferma la preparazione" })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`#${results.replace(/[?]/g, "\\?")}$`));
    await expect(page.locator(".px-res-title")).toBeVisible();
    await expect(page.getByText("Preparo il ripasso")).toHaveCount(0);
    await saveShot(page, "review-drills/results-preparing-it.png", { animations: "disabled" });
    // Stopping puts the button back, and stops the job.
    await page.getByRole("button", { name: "Ferma la preparazione" }).click();
    await expect(step).toBeVisible();
    await expect.poll(drillStates).toEqual(["cancelled"]);
    // Pressed again, it prepares the drill once more, and when it is ready the quiz opens from the results.
    await step.click();
    await expect(working).toBeVisible();
    writeFileSync(release, "");
    await expect(page).toHaveURL(/\/quiz\/[^?]+\?attempt=(?!gap-attempt-0)/, { timeout: 60000 });
    await expect(page.getByRole("heading", { name: "Prima una breve spiegazione" })).toBeVisible();
    // One press of the bar's control leaves the whole session for the exam.
    await page.getByRole("button", { name: /^Torna a / }).click();
    await expect(page).toHaveURL(new RegExp(`#/plans/${planId}$`));
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a quiz handed in on the page opens the drill of its mistakes ready to answer, not as results still being graded", async () => {
  test.setTimeout(180000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-handed-drill-"));
  const app = await launch(userData, drillReplies());
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(30000);
    const { planId, topics } = await setupPlan(userData, page, app);
    // A new attempt of the gapped topic's quiz, answered and handed in on the page itself, as a student does.
    const db = new DatabaseSync(dbPath(userData), { timeout: 10000 });
    db.prepare("INSERT INTO attempts(id,plan_id,item_id,started_at) VALUES('fresh-attempt',?,'gap-quiz-0',?)").run(planId, Date.now());
    db.close();
    await goto(page, `/plans/${planId}/quiz/${topics[1]!}?attempt=fresh-attempt`);
    const sheet = page.getByRole("complementary", { name: "Domande" });
    await sheet.getByRole("button", { name: "Consegna", exact: true }).click();
    await page.getByRole("group", { name: /^Consegni con 3 domande vuote/ }).getByRole("button", { name: "Consegna" }).click();
    await expect(page.locator(".px-res-title")).toBeVisible();
    await expect(page.locator(".px-res")).not.toContainText("Correggo le tue risposte.");
    await page.getByRole("button", { name: /^Rivedi (l'errore|i \d+ errori)$/ }).click();
    // The drill is a new attempt on the same page: it opens on its first question, with nothing of the old hand-in.
    await expect(page).toHaveURL(/\/quiz\/[^?]+\?attempt=(?!fresh-attempt)/, { timeout: 60000 });
    await expect(page.getByRole("heading", { name: "Prima una breve spiegazione" })).toBeVisible();
    await expect(page.locator(".px-qz-sheet")).toBeVisible();
    await expect(page.getByRole("heading", { level: 1, name: /^Domanda 1 di 5/ })).toBeVisible();
    await expect(page.locator(".px-res")).toHaveCount(0);
    await expect(page.getByText("Correggo le tue risposte.")).toHaveCount(0);
    await expect(sheet.getByRole("button", { name: "Consegna", exact: true })).toBeEnabled();
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a gap drill opened from the path is requested once: Back from its quiz does not start another", async () => {
  test.setTimeout(180000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-drill-back-"));
  const app = await launch(userData, drillReplies());
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(30000);
    const { planId, topics } = await setupPlan(userData, page, app);
    const drills = () => {
      const db = new DatabaseSync(dbPath(userData), { readOnly: true, timeout: 10000 });
      try {
        return (db.prepare("SELECT COUNT(*) AS n FROM jobs WHERE kind = 'gap-drill'").get() as { n: number }).n;
      } finally {
        db.close();
      }
    };
    // A gap step opens the exam page with the topic to drill.
    await goto(page, `/plans/${planId}?drill=${topics[1]!}`);
    await expect(page).toHaveURL(/\/quiz\/[^?]+\?attempt=/, { timeout: 60000 });
    expect(drills()).toBe(1);
    await page.evaluate(() => window.history.back());
    await expect(page).toHaveURL(/#\/plans\/[^/?]+$/);
    await expect(page.getByRole("button", { name: /^Rivedi gli errori/ }).first()).toBeVisible();
    // Give a wrongly repeated request time to show itself. A request that is not repeated has no signal to wait for.
    await page.waitForTimeout(1500);
    await expect(page).toHaveURL(/#\/plans\/[^/?]+$/);
    expect(drills()).toBe(1);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});

test("a gap drill that gets ready while another page is opening does not open there, and opens once the exam page is shown again", async () => {
  test.setTimeout(180000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-drill-wait-"));
  // The model holds the drill's questions until the test releases them, so the drill gets ready when the test chooses.
  const release = join(userData, "release-drill");
  const app = await launch(userData, { explanation: { explanation: EXPLANATION }, quizQuestions: { ...drillReply(), hold: release } });
  const drillJobs = () => {
    const db = new DatabaseSync(dbPath(userData), { readOnly: true, timeout: 10000 });
    try {
      return db.prepare("SELECT state FROM jobs WHERE kind = 'gap-drill'").all() as Array<{ state: string }>;
    } finally {
      db.close();
    }
  };
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(30000);
    const { planId } = await setupPlan(userData, page, app);
    await goto(page, `/plans/${planId}`);
    await page.getByRole("button", { name: /^Rivedi gli errori/ }).first().click();
    const preparing = page.getByText("Preparo il ripasso");
    await expect(preparing).toBeVisible();
    // Mappe's code has not loaded yet, and the test holds it back: going there stays under way, with the exam page still
    // on screen, until the student goes somewhere else. A slow computer has the same moment, shorter.
    await app.evaluate(({ session }) => {
      session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
        if (!/\/assets\/MapsHome-[\w-]+\.js$/.test(details.url)) callback({});
      });
    });
    await page.getByRole("navigation", { name: "Sezioni" }).getByRole("link", { name: "Mappe" }).click();
    // The drill gets ready while the student is leaving. The page reads it and stops saying it is preparing, but does not
    // take the student to its quiz.
    writeFileSync(release, "");
    await expect.poll(() => drillJobs().map((job) => job.state), { timeout: 30000 }).toEqual(["succeeded"]);
    await expect(preparing).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`#/plans/${planId}$`));
    // Before Mappe opens, the student picks this exam in the search. The exam page stays on screen at a new entry, which
    // is the moment a page that has just cleaned its own address is in too, and the drill it kept opens.
    await page.keyboard.press(process.platform === "darwin" ? "Meta+K" : "Control+K");
    const finder = page.getByRole("dialog", { name: "Cerca" });
    await finder.getByRole("combobox", { name: "Cerca" }).fill("Fisica");
    await finder.getByRole("group", { name: "Esami" }).getByRole("option", { name: /^Fisica/ }).click();
    await expect(page).toHaveURL(/\/quiz\/[^?]+\?attempt=/);
    await expect(page.getByRole("heading", { name: "Prima una breve spiegazione" })).toBeVisible();
    expect(drillJobs()).toHaveLength(1);
  } finally {
    await app.evaluate(({ session }) => session.defaultSession.webRequest.onBeforeRequest(null));
    await app.close();
    removeTestFolder(userData);
  }
});

test("a gap drill whose read fails says so and offers to read it again, instead of staying prepared forever", async () => {
  test.setTimeout(240000);
  const userData = mkdtempSync(join(tmpdir(), "pyxis-drill-read-"));
  let app = await launch(userData, drillReplies());
  let planId = "";
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(30000);
    ({ planId } = await setupPlan(userData, page, app));
  } finally {
    await app.close();
  }
  // The model holds the drill's questions until the test releases them, so the order of the three events is fixed:
  // the read fails while the job waits, the job finishes while the page is not reading, and only then does the read work.
  const release = join(userData, "release-drill");
  app = await launch(userData, { explanation: { explanation: EXPLANATION }, quizQuestions: { ...drillReply(), hold: release } });
  // Once the page knows the job it started it reads the drill by that job, which is a read of the jobs; while that table is
  // away the read fails, and it works again when it is back. The job needs the same table to save its progress, so it must
  // not run its last step while the table is away.
  const gaps = (away: boolean) => {
    const db = new DatabaseSync(dbPath(userData), { timeout: 10000 });
    try {
      db.exec(away ? "ALTER TABLE jobs RENAME TO jobs_away" : "ALTER TABLE jobs_away RENAME TO jobs");
    } finally {
      db.close();
    }
  };
  const drillJob = () => {
    const db = new DatabaseSync(dbPath(userData), { readOnly: true, timeout: 10000 });
    try {
      return db.prepare("SELECT state, params_json AS params FROM jobs WHERE kind = 'gap-drill'").get() as
        | { state: string; params: string }
        | undefined;
    } finally {
      db.close();
    }
  };
  try {
    const page = await app.firstWindow();
    page.setDefaultTimeout(30000);
    await goto(page, `/plans/${planId}`);
    const fill = page.getByRole("button", { name: /^Rivedi gli errori/ });
    await fill.first().click();
    await expect(fill.first()).toBeDisabled();
    // The job has written its explanation and waits for the questions, so it does not look at the gaps again until released.
    await expect.poll(() => drillJob()?.params.includes(JSON.stringify(EXPLANATION).slice(1, -1))).toBe(true);
    gaps(true);
    // The page says it cannot tell whether the review is ready, and the controls are free again.
    const failed = page.getByRole("alert").filter({ hasText: "non sono riuscito a controllare" });
    await expect(failed).toBeVisible();
    await expect(fill.first()).toBeEnabled();
    await expect(page.getByText("Preparo il ripasso")).toHaveCount(0);
    await saveShot(page, "review-drills-read-failed-it.png", { animations: "disabled" });
    await expectNoAxeViolations(page);
    // Trying again while it still fails keeps the message.
    await failed.getByRole("button", { name: "Riprova" }).click();
    await expect(failed).toBeVisible();
    // The drill is built while the page is not reading it, so the first read that works already finds it ready.
    gaps(false);
    writeFileSync(release, "");
    await expect.poll(() => drillJob()?.state, { timeout: 30000 }).toBe("succeeded");
    await expect(failed).toBeVisible();
    await failed.getByRole("button", { name: "Riprova" }).click();
    await expect(failed).toHaveCount(0);
    await expect(page).toHaveURL(/\/quiz\/[^?]+\?attempt=/);
  } finally {
    await app.close();
    removeTestFolder(userData);
  }
});
