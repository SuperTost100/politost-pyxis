import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../db/connection";
import type { GenerateInput } from "../engine/generate";
import { promptProvenance } from "../engine/prompts";
import { createRunner } from "../jobs/runner";
import { saveQuiz, startAttempt, type QuizQuestion } from "./attempt";
import {
  cancelCheck,
  checkQuestion,
  checkedAnswer,
  finalizeAttempt,
  gradeOpenAnswers,
  gradeQuizQuestion,
  graderReply,
  readQuizGrading,
  registerQuizGradingJobs,
  submitQuiz,
  timedPicks,
  timedSteps,
} from "./quizGrading";
import { readQuiz, saveQuizDraft } from "./quizJobs";
import { readSteps } from "../plans/steps";
import { requests } from "../../shared/ipc";
import { studyHandlers } from "./handlers";
import { receiveRuntimeReply, setRuntimeSender } from "../math/runtime-client";

type Db = ReturnType<typeof openDatabase>;
const open = (id: string, reference = "ten"): QuizQuestion => ({
  id,
  stem: `Question ${id}`,
  grade: { kind: "open", answer: "", reference },
});
const mcq: QuizQuestion = {
  id: "m",
  stem: "Pick",
  options: ["right", "wrong"],
  grade: { kind: "mcq", picked: -1, correct: 0 },
};

function fixture(questions: QuizQuestion[], kind: "quiz" | "diagnostic") {
  const db = openDatabase(":memory:");
  for (const [feature, model] of [
    ["default", "default-model"],
    ["grading", "chosen"],
  ] as const)
    db.prepare(
      "INSERT INTO feature_engines (feature, selection_json, updated_at) VALUES (?, ?, 1)",
    ).run(feature, JSON.stringify({ provider: "claude", model }));
  db.prepare(
    "INSERT INTO plans (id, title, status, created_at, updated_at) VALUES ('plan', 'Physics', 'ready', 1, 1)",
  ).run();
  db.prepare(
    "INSERT INTO topics (id, plan_id, title, position, created_at) VALUES ('topic', 'plan', 'Motion', 0, 1)",
  ).run();
  const itemId = saveQuiz(db, "plan", questions);
  const row = db
    .prepare("SELECT body_json FROM items WHERE id = ?")
    .get(itemId) as { body_json: string };
  const body = JSON.parse(row.body_json) as {
    questions: Array<{ topicId?: string }>;
    config?: unknown;
    complete?: boolean;
  };
  body.questions.forEach((question) => (question.topicId = "topic"));
  if (kind === "quiz" && questions.some((q) => q.id === "cfg")) {
    // A configured quiz with immediate feedback, as quizStart builds it.
    body.config = { count: questions.length, feedback: true };
    body.complete = true;
  }
  db.prepare("UPDATE items SET kind = ?, body_json = ? WHERE id = ?").run(
    kind,
    JSON.stringify(body),
    itemId,
  );
  return { db, attemptId: startAttempt(db, "plan", itemId).attemptId };
}

function reply(score: number, model = "grader") {
  const structured = { score, explanation: `Scored ${score}` };
  return {
    structured,
    text: JSON.stringify(structured),
    provider: "claude" as const,
    model,
    inputTokens: 1,
  };
}
const answerOf = (input: { prompt: string }) =>
  (JSON.parse(input.prompt) as { answer: string }).answer;

async function until(
  db: Db,
  attemptId: string,
  ready: (view: ReturnType<typeof readQuizGrading>) => boolean,
) {
  for (let i = 0; i < 400; i++) {
    const view = readQuizGrading(db, attemptId);
    if (ready(view)) return view;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(JSON.stringify(readQuizGrading(db, attemptId)));
}
const submitted = (db: Db, attemptId: string) =>
  (
    db
      .prepare("SELECT submitted_at FROM attempts WHERE id = ?")
      .get(attemptId) as { submitted_at: number | null }
  ).submitted_at;

describe("quiz grading job", () => {
  it("grades open answers sequentially, skips blanks and records open kinds", async () => {
    const { db, attemptId } = fixture(
      [open("a"), open("b"), mcq, open("blank", "")],
      "diagnostic",
    );
    const seen: string[] = [];
    const runner = createRunner(db, () => {});
    registerQuizGradingJobs(db, runner, async (input) => {
      seen.push(`${input.selection.model}:${answerOf(input)}`);
      return reply(answerOf(input) === "ten" ? 1 : 0.5);
    });
    const { jobId } = submitQuiz(db, runner, attemptId, {
      a: "ten",
      b: "about ten",
      m: "0",
      blank: "   ",
    });
    // Nothing is final until the job has finished.
    expect(submitted(db, attemptId)).toBeNull();
    expect(readQuizGrading(db, attemptId).result).toBeUndefined();
    const done = await until(
      db,
      attemptId,
      (view) => view.state === "succeeded",
    );
    expect(done.jobId).toBe(jobId);
    expect(seen).toEqual(["chosen:ten", "chosen:about ten"]);
    // The answers the job grades, in its order; the page shows which one is being graded.
    expect(done.pending).toEqual(["a", "b"]);
    expect(done.result!.results.map((row) => row.score)).toEqual([
      1, 0.5, 1, 0,
    ]);
    expect(done.result!.score).toBe(0.625);
    // Provenance of each model grade: actual model and prompt version.
    expect(checkedAnswer(db, attemptId, "a")).toMatchObject({
      provider: "claude",
      model: "grader",
      prompt: promptProvenance("quiz.open-grade"),
    });
    expect(checkedAnswer(db, attemptId, "blank")).toBeUndefined();
    const event = db
      .prepare(
        "SELECT payload_json FROM learning_events WHERE kind = 'answer_given'",
      )
      .get() as { payload_json: string };
    expect(
      (
        JSON.parse(event.payload_json) as {
          questionScores: Array<{ kind: string }>;
        }
      ).questionScores.map((row) => row.kind),
    ).toEqual(["open", "open", "mcq", "open"]);
    db.close();
  });

  it("credits whole-plan questions to their topics exactly once", async () => {
    const { db, attemptId } = fixture([mcq, { ...mcq, id: "second" }], "quiz");
    db.prepare(
      "INSERT INTO topics (id, plan_id, title, position, created_at) VALUES ('other', 'plan', 'Forces', 1, 1)",
    ).run();
    const item = db
      .prepare(
        "SELECT i.id, i.body_json FROM items i JOIN attempts a ON a.item_id = i.id WHERE a.id = ?",
      )
      .get(attemptId) as { id: string; body_json: string };
    const body = JSON.parse(item.body_json);
    body.config = { scope: "plan", count: 10, feedback: false };
    body.complete = true;
    body.questions[1].topicId = "other";
    db.prepare("UPDATE items SET body_json = ? WHERE id = ?").run(
      JSON.stringify(body),
      item.id,
    );
    const runner = createRunner(db, () => {});
    registerQuizGradingJobs(db, runner, async () => {
      throw new Error("Closed answers need no model");
    });
    submitQuiz(db, runner, attemptId, { m: "0", second: "1" });
    await until(db, attemptId, (view) => view.state === "succeeded");
    submitQuiz(db, runner, attemptId, { m: "0", second: "1" });
    const rows = db
      .prepare(
        "SELECT topic_id, payload_json FROM learning_events WHERE kind = 'answer_given' ORDER BY topic_id",
      )
      .all() as Array<{ topic_id: string; payload_json: string }>;
    expect(
      rows.map((r) => [r.topic_id, JSON.parse(r.payload_json).score]),
    ).toEqual([
      ["other", 0],
      ["topic", 1],
    ]);
    db.close();
  });

  it("records a finished topic quiz as a step on the path, and a whole-plan quiz as none", async () => {
    for (const topicId of ["topic", null]) {
      const { db, attemptId } = fixture([mcq, { ...mcq, id: "second" }], "quiz");
      db.prepare(
        "UPDATE items SET topic_id = ? WHERE id = (SELECT item_id FROM attempts WHERE id = ?)",
      ).run(topicId, attemptId);
      const runner = createRunner(db, () => {});
      registerQuizGradingJobs(db, runner, async () => {
        throw new Error("Closed answers need no model");
      });
      submitQuiz(db, runner, attemptId, { m: "0", second: "1" });
      await until(db, attemptId, (view) => view.state === "succeeded");
      expect(
        readSteps(db, "plan").map(({ activity, topicId, result }) => ({ activity, topicId, result })),
      ).toEqual(topicId ? [{ activity: "quiz", topicId, result: { correct: 1, total: 2 } }] : []);
      db.close();
    }
  });

  it("stamps the evidence, the step and the attempt with the submit time, not the grading time", async () => {
    const { db, attemptId } = fixture([mcq, open("a")], "quiz");
    db.prepare(
      "UPDATE items SET topic_id = 'topic' WHERE id = (SELECT item_id FROM attempts WHERE id = ?)",
    ).run(attemptId);
    const runner = createRunner(db, () => {});
    registerQuizGradingJobs(db, runner, async () => reply(1));
    // Submitted at 23:50 the day before; grading finishes now.
    const at = new Date(2026, 0, 1, 23, 50).getTime();
    submitQuiz(db, runner, attemptId, { m: "0", a: "ten" }, at);
    await until(db, attemptId, (view) => view.state === "succeeded");
    expect(submitted(db, attemptId)).toBe(at);
    expect(
      db
        .prepare(
          "SELECT kind, created_at FROM learning_events WHERE kind IN ('answer_given', 'lesson_completed') ORDER BY created_at",
        )
        .all(),
    ).toEqual([
      { kind: "answer_given", created_at: at },
      { kind: "lesson_completed", created_at: at + 1 },
    ]);
    db.close();
  });

  it("makes no model call when every open answer is blank", async () => {
    const { db, attemptId } = fixture([open("a", ""), mcq], "quiz");
    let calls = 0;
    const runner = createRunner(db, () => {});
    registerQuizGradingJobs(db, runner, async () => {
      calls++;
      return reply(1);
    });
    // Even an empty reference must not turn a blank answer into full credit.
    submitQuiz(db, runner, attemptId, { a: "" });
    const done = await until(
      db,
      attemptId,
      (view) => view.state === "succeeded",
    );
    expect(calls).toBe(0);
    expect(done.result!.results[0]!.score).toBe(0);
    db.close();
  });

  it("keeps completed grades but uses current engine settings on explicit retry", async () => {
    const { db, attemptId } = fixture(
      [open("a"), open("b"), open("c")],
      "quiz",
    );
    const seen: string[] = [];
    let hang = true;
    const runner = createRunner(db, () => {});
    registerQuizGradingJobs(db, runner, async (input) => {
      seen.push(`${input.selection.model}:${answerOf(input)}`);
      if (hang && seen.length === 2)
        await new Promise((_, reject) =>
          input.signal!.addEventListener(
            "abort",
            () =>
              reject(
                Object.assign(new Error("aborted"), { name: "AbortError" }),
              ),
            { once: true },
          ),
        );
      return reply(1);
    });
    const { jobId } = submitQuiz(db, runner, attemptId, {
      a: "one",
      b: "two",
      c: "three",
    });
    await until(db, attemptId, (view) => view.done === 1 && seen.length === 2);
    runner.cancel(jobId);
    const stopped = await until(
      db,
      attemptId,
      (view) => view.state === "cancelled",
    );
    runner.dismiss(jobId);
    expect(readQuizGrading(db, attemptId).jobId).toBe(jobId);
    expect(stopped.done).toBe(1);
    expect(checkedAnswer(db, attemptId, "a")?.pick).toBe("one");
    expect(submitted(db, attemptId)).toBeNull();
    // Explicit retry adopts current settings, retaining completed grades.
    db.prepare(
      "UPDATE feature_engines SET selection_json = ? WHERE feature = 'grading'",
    ).run(JSON.stringify({ provider: "claude", model: "changed" }));
    hang = false;
    // Submitting again revives the same job; it does not create a second one.
    expect(
      submitQuiz(db, runner, attemptId, { a: "x", b: "x", c: "x" }).jobId,
    ).toBe(jobId);
    const done = await until(
      db,
      attemptId,
      (view) => view.state === "succeeded",
    );
    expect(seen).toEqual([
      "chosen:one",
      "chosen:two",
      "changed:two",
      "changed:three",
    ]);
    expect(done.result!.picks).toEqual({ a: "one", b: "two", c: "three" });
    expect(
      db
        .prepare("SELECT count(*) AS n FROM jobs WHERE kind = 'quiz-grade'")
        .get(),
    ).toEqual({ n: 1 });
    db.close();
  });

  it("resumes after a restart without asking for finished grades again", async () => {
    const { db, attemptId } = fixture(
      [open("a"), open("b"), open("c")],
      "diagnostic",
    );
    const first: string[] = [];
    const before = createRunner(db, () => {});
    registerQuizGradingJobs(db, before, async (input) => {
      first.push(answerOf(input));
      if (first.length === 2) await new Promise(() => {});
      return reply(1);
    });
    const { jobId } = submitQuiz(db, before, attemptId, {
      a: "one",
      b: "two",
      c: "three",
    });
    await until(db, attemptId, (view) => view.done === 1 && first.length === 2);
    // A new runner marks the unfinished job interrupted, as after an app restart.
    const after = createRunner(db, () => {});
    expect(readQuizGrading(db, attemptId).state).toBe("interrupted");
    const second: string[] = [];
    registerQuizGradingJobs(db, after, async (input) => {
      second.push(answerOf(input));
      return reply(0.5);
    });
    expect(submitQuiz(db, after, attemptId, {}).jobId).toBe(jobId);
    const done = await until(
      db,
      attemptId,
      (view) => view.state === "succeeded",
    );
    expect(second).toEqual(["two", "three"]);
    expect(done.result!.results.map((row) => row.score)).toEqual([1, 0.5, 0.5]);
    db.close();
  });

  it("takes an empty pick as an explicit 'I don't know': scored 0, answer shown, kept as wrong evidence", async () => {
    const closed: QuizQuestion[] = [
      mcq,
      { id: "tf", stem: "True?", grade: { kind: "tf", picked: true, correct: true } },
      {
        id: "fill",
        stem: "Fill {{0}}",
        // Even a question that accepts a blank answer scores 0 when the student said they do not know.
        grade: { kind: "completion", answers: [], accepted: [["x", ""]] },
      },
      {
        id: "pairs",
        stem: "Match",
        left: ["a"],
        right: ["b"],
        grade: { kind: "matching", pairs: [], correct: [["a", "b"]] },
      },
      open("free"),
    ];
    const { db, attemptId } = fixture(closed, "quiz");
    db.prepare(
      "UPDATE items SET topic_id = 'topic' WHERE id = (SELECT item_id FROM attempts WHERE id = ?)",
    ).run(attemptId);
    const runner = createRunner(db, () => {});
    const run: GenerateInput["run"] = async () => {
      throw new Error("An empty answer needs no model");
    };
    registerQuizGradingJobs(db, runner, run);
    for (const question of closed) {
      const checked = await checkQuestion(db, runner, run, attemptId, question.id, "");
      expect(checked).toMatchObject({ id: question.id, score: 0, pick: "" });
      expect(checked.expected).not.toBe("");
      expect(checkedAnswer(db, attemptId, question.id)).toMatchObject({ score: 0, pick: "" });
    }
    // The same empty pick checked again is the same answer, not a locked one.
    await expect(checkQuestion(db, runner, run, attemptId, "m", "")).resolves.toMatchObject({ score: 0 });
    submitQuiz(db, runner, attemptId, Object.fromEntries(closed.map((question) => [question.id, ""])));
    const done = await until(db, attemptId, (view) => view.state === "succeeded");
    expect(done.result!.results.map((row) => row.score)).toEqual([0, 0, 0, 0, 0]);
    const event = db
      .prepare("SELECT payload_json FROM learning_events WHERE kind = 'answer_given'")
      .get() as { payload_json: string };
    expect(
      (JSON.parse(event.payload_json) as { questionScores: Array<{ id: string; score: number }> }).questionScores,
    ).toMatchObject(closed.map((question) => ({ id: question.id, score: 0 })));
    db.close();
  });

  it("starts one job for a double submit and never closes the attempt twice", async () => {
    const { db, attemptId } = fixture([open("a")], "diagnostic");
    let calls = 0;
    const runner = createRunner(db, () => {});
    registerQuizGradingJobs(db, runner, async () => {
      calls++;
      return reply(1);
    });
    const first = submitQuiz(db, runner, attemptId, { a: "ten" });
    const second = submitQuiz(db, runner, attemptId, { a: "something else" });
    expect(second.jobId).toBe(first.jobId);
    await until(db, attemptId, (view) => view.state === "succeeded");
    expect(submitQuiz(db, runner, attemptId, { a: "late" }).jobId).toBe(
      first.jobId,
    );
    expect(calls).toBe(1);
    expect(
      db
        .prepare(
          "SELECT count(*) AS n FROM attempt_answers WHERE json_type(payload_json, '$.results') = 'array'",
        )
        .get(),
    ).toEqual({ n: 1 });
    db.close();
  });

  it("does not save a late interactive grade after cancellation", async () => {
    const { db, attemptId } = fixture([open("cfg")], "quiz");
    const controller = new AbortController();
    await expect(
      gradeQuizQuestion(
        db,
        attemptId,
        "cfg",
        "ten",
        async () => {
          controller.abort();
          return reply(1);
        },
        { signal: controller.signal },
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(checkedAnswer(db, attemptId, "cfg")).toBeUndefined();
    expect(submitted(db, attemptId)).toBeNull();
    db.close();
  });

  it("limits interactive checks to the runner's model slots", async () => {
    const { db, attemptId } = fixture([open("cfg"), open("two")], "quiz");
    let active = 0;
    let peak = 0;
    const run: GenerateInput["run"] = async () => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active--;
      return reply(1);
    };
    const runner = createRunner(db, () => {}, {
      "model-cli": 1,
      "model-api": 1,
      local: 1,
      demo: 1,
    });
    registerQuizGradingJobs(db, runner, run);
    const checks = await Promise.all([
      checkQuestion(db, runner, run, attemptId, "cfg", "x"),
      checkQuestion(db, runner, run, attemptId, "two", "y"),
    ]);
    expect(checks.map((row) => row.model)).toEqual(["grader", "grader"]);
    expect(peak).toBe(1);
    // Finished checks leave no job rows behind.
    expect(db.prepare("SELECT count(*) AS n FROM jobs").get()).toEqual({
      n: 0,
    });
    db.close();
  });

  it("checks an answer right away while background model work holds every slot", async () => {
    // The walkthrough: a quiz was still being written and mistakes from the diagnostic were being analysed when the
    // student checked an open answer. The engine answered the check in ~29 s; the student waited 121 s.
    const { db, attemptId } = fixture([open("cfg")], "quiz");
    const runner = createRunner(db, () => {});
    const slow = (ms: number) => ({
      jobClass: "model-cli" as const,
      steps: [{ name: "call", label: "jobs.cards", run: () => new Promise((resolve) => setTimeout(resolve, ms)) }],
    });
    // Stand-ins with the timing of the real jobs, scaled down: a quiz batch and two mistake analyses.
    runner.register("quiz-build", slow(600));
    runner.register("gap-insight", slow(600));
    runner.start("gap-insight", {});
    runner.start("quiz-build", {});
    runner.start("gap-insight", {});
    await new Promise((resolve) => setTimeout(resolve, 30));
    const run: GenerateInput["run"] = async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return reply(1);
    };
    registerQuizGradingJobs(db, runner, run);
    const started = Date.now();
    await checkQuestion(db, runner, run, attemptId, "cfg", "ten");
    // The check costs its own call, not the background work queued before it.
    expect(Date.now() - started).toBeLessThan(400);
    db.close();
  });

  it("counts a model grade of 0.9 or more as fully right, and keeps a lower one as partial credit", async () => {
    for (const [given, stored] of [
      [0.95, 1],
      [0.9, 1],
      [0.89, 0.89],
    ] as const) {
      const { db, attemptId } = fixture([open("a")], "diagnostic");
      const runner = createRunner(db, () => {});
      const run: GenerateInput["run"] = async () => reply(given);
      registerQuizGradingJobs(db, runner, run);
      const checked = await checkQuestion(db, runner, run, attemptId, "a", "una risposta");
      expect(checked.score).toBe(stored);
      db.close();
    }
  });

  it("asks again when the explanation is the grader's JSON instead of feedback", async () => {
    for (const wrapped of [
      '{"score":0.4,"feedback":"Manca il coseno."}',
      '{"feedback":"Manca il coseno.","score":0.4}',
      // Cut off, as Antigravity returned it.
      '{"score":0,"feedback":"Manca il coseno.","}',
      '```json\n{"score":0.4,"feedback":"Manca il coseno."}\n```',
      // Cut off before the score.
      '{"feedback":"Manca il coseno.',
      // Not JSON, with an unquoted first key.
      '{feedback: "Manca il coseno.", "score": 0.4}',
    ]) await asksAgain(wrapped);
  });

  it("keeps feedback that starts with an example object", () => {
    expect(graderReply('{"name":"Ada"} va bene, ma aggiungi "score": 1.')).toBe(false);
    expect(graderReply("Il modulo vale $|\\vec{v}|=5$.")).toBe(false);
    expect(graderReply('{"feedback":"Manca il coseno.","score":0.4}')).toBe(true);
    // An example that doesn't parse, with "score" named in prose, is still feedback; a reply cut off in its
    // explanation is still the grader's.
    expect(graderReply('{"name": "Ada" manca la virgola, e il campo "score": va tolto.')).toBe(false);
    expect(graderReply('{"explanation":"Manca il coseno.')).toBe(true);
  });

  async function asksAgain(wrapped: string) {
    const { db, attemptId } = fixture([open("a")], "diagnostic");
    const runner = createRunner(db, () => {});
    const prompts: string[] = [];
    // Antigravity once returned the model's own reply, with a "feedback" key, as the explanation of a score of 0.
    const nested = { score: 0, explanation: wrapped };
    const run: GenerateInput["run"] = async (input) => {
      prompts.push(input.prompt);
      if (prompts.length === 1)
        return { structured: nested, text: JSON.stringify(nested), provider: "antigravity" as const, model: "claude-sonnet-4-6", inputTokens: 1 };
      return reply(0.4);
    };
    registerQuizGradingJobs(db, runner, run);
    const checked = await checkQuestion(db, runner, run, attemptId, "a", "una risposta");
    expect(prompts, wrapped).toHaveLength(2);
    expect(checked.score).toBe(0.4);
    expect(checked.explanation).toBe("Scored 0.4");
    db.close();
  }

  it("checks a diagnostic open answer right away, and a cancelled check leaves it editable", async () => {
    const { db, attemptId } = fixture([open("a")], "diagnostic");
    let hang = true;
    const runner = createRunner(db, () => {});
    const run: GenerateInput["run"] = async (input) => {
      if (hang)
        await new Promise((_, reject) =>
          input.signal!.addEventListener(
            "abort",
            () =>
              reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
            { once: true },
          ),
        );
      return reply(0.5);
    };
    registerQuizGradingJobs(db, runner, run);
    const pending = checkQuestion(db, runner, run, attemptId, "a", "first try");
    for (let i = 0; i < 200; i++) {
      const job = db
        .prepare("SELECT state FROM jobs WHERE kind = 'quiz-check'")
        .get() as { state: string } | undefined;
      if (job?.state === "running") break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    cancelCheck(db, runner, attemptId, "a");
    await expect(pending).rejects.toThrow();
    expect(checkedAnswer(db, attemptId, "a")).toBeUndefined();
    hang = false;
    const checked = await checkQuestion(db, runner, run, attemptId, "a", "second try");
    expect(checked).toMatchObject({ score: 0.5, pick: "second try" });
    // Submitting reuses the check; no second model call is made for it.
    submitQuiz(db, runner, attemptId, { a: "second try" });
    const done = await until(db, attemptId, (view) => view.state === "succeeded");
    expect(done.total).toBe(0);
    expect(done.result!.score).toBe(0.5);
    db.close();
  });

  it("refuses checks after the timer and grades the saved draft, not late input", async () => {
    const { db, attemptId } = fixture([open("cfg"), open("two")], "quiz");
    const item = db
      .prepare("SELECT id, body_json FROM items WHERE kind = 'quiz'")
      .get() as { id: string; body_json: string };
    const body = JSON.parse(item.body_json);
    body.config.timerMinutes = 1;
    db.prepare("UPDATE items SET body_json = ? WHERE id = ?").run(
      JSON.stringify(body),
      item.id,
    );
    const seen: string[] = [];
    const runner = createRunner(db, () => {});
    const run: GenerateInput["run"] = async (input) => {
      seen.push(answerOf(input));
      return reply(1);
    };
    registerQuizGradingJobs(db, runner, run);
    const t0 = 1_000_000;
    // The first save starts the one-minute clock.
    saveQuizDraft(db, attemptId, { cfg: "early" }, 0, undefined, t0);
    await checkQuestion(
      db,
      runner,
      run,
      attemptId,
      "cfg",
      "early",
      t0 + 30_000,
    );
    saveQuizDraft(
      db,
      attemptId,
      { cfg: "early", two: "draft-two" },
      1,
      undefined,
      t0 + 40_000,
    );
    const late = t0 + 60_000 + 6_000;
    await expect(
      checkQuestion(db, runner, run, attemptId, "two", "late", late),
    ).rejects.toThrow("attempt-closed");
    expect(() =>
      saveQuizDraft(db, attemptId, { two: "late" }, 1, undefined, late),
    ).toThrow("attempt-closed");
    const { jobId } = submitQuiz(
      db,
      runner,
      attemptId,
      { cfg: "late", two: "late" },
      late,
    );
    const done = await until(
      db,
      attemptId,
      (view) => view.state === "succeeded" && view.jobId === jobId,
    );
    expect(done.result!.picks).toEqual({ cfg: "early", two: "draft-two" });
    expect(seen).toEqual(["early", "draft-two"]);
    // The answers froze at time-up, so that is when the quiz counts as submitted.
    expect(submitted(db, attemptId)).toBe(t0 + 60_000);
    db.close();
  });

  it("takes no answers on a timed quiz until every question is ready, so none are given off the clock", async () => {
    const { db, attemptId } = fixture([open("cfg"), open("two")], "quiz");
    const item = db
      .prepare("SELECT id, body_json FROM items WHERE kind = 'quiz'")
      .get() as { id: string; body_json: string };
    const body = JSON.parse(item.body_json);
    body.config.timerMinutes = 1;
    body.complete = false;
    const setBody = () =>
      db.prepare("UPDATE items SET body_json = ? WHERE id = ?").run(JSON.stringify(body), item.id);
    setBody();
    const runner = createRunner(db, () => {});
    const run: GenerateInput["run"] = async () => reply(1);
    registerQuizGradingJobs(db, runner, run);
    const t0 = 1_000_000;
    expect(() => saveQuizDraft(db, attemptId, { cfg: "early" }, 0, undefined, t0)).toThrow("quiz-building");
    await expect(checkQuestion(db, runner, run, attemptId, "cfg", "early", t0)).rejects.toThrow("quiz-building");
    // Moving between questions is still saved, and starts no clock.
    saveQuizDraft(db, attemptId, {}, 1, undefined, t0);
    expect(checkedAnswer(db, attemptId, "cfg")).toBeUndefined();
    body.complete = true;
    setBody();
    saveQuizDraft(db, attemptId, { cfg: "ready" }, 0, undefined, t0 + 5_000);
    await checkQuestion(db, runner, run, attemptId, "cfg", "ready", t0 + 6_000);
    expect(checkedAnswer(db, attemptId, "cfg")).toMatchObject({ pick: "ready" });
    const deadline = db
      .prepare("SELECT json_extract(payload_json, '$.deadlineAt') AS at FROM attempt_answers WHERE json_type(payload_json, '$.draft') = 'object'")
      .get() as { at: number };
    expect(deadline.at).toBe(t0 + 5_000 + 60_000);
    db.close();
  });

  it("still accepts the final answers sent inside the save grace", () => {
    const { db, attemptId } = fixture([open("cfg")], "quiz");
    const item = db
      .prepare("SELECT id, body_json FROM items WHERE kind = 'quiz'")
      .get() as { id: string; body_json: string };
    const body = JSON.parse(item.body_json);
    body.config.timerMinutes = 1;
    db.prepare("UPDATE items SET body_json = ? WHERE id = ?").run(
      JSON.stringify(body),
      item.id,
    );
    saveQuizDraft(db, attemptId, { cfg: "saved" }, 0, undefined, 0);
    expect(timedPicks(db, attemptId, { cfg: "last" }, 60_000 + 3_000)).toEqual({
      cfg: "last",
    });
    expect(timedPicks(db, attemptId, { cfg: "last" }, 60_000 + 6_000)).toEqual({
      cfg: "saved",
    });
    db.close();
  });
});

describe("diagnostic retakes", () => {
  it("records mastery evidence only for the first attempt on the same questions", () => {
    const { db, attemptId } = fixture([mcq], "diagnostic");
    finalizeAttempt(db, attemptId, { m: "0" });
    const evidence = () =>
      db
        .prepare("SELECT COUNT(*) AS n FROM learning_events WHERE kind = 'answer_given'")
        .get() as { n: number };
    expect(evidence()).toEqual({ n: 1 });
    const { item_id: itemId } = db
      .prepare("SELECT item_id FROM attempts WHERE id = ?")
      .get(attemptId) as { item_id: string };
    // A retake of the same diagnostic still gets its result and its step, but no new evidence.
    const retake = startAttempt(db, "plan", itemId).attemptId;
    expect(finalizeAttempt(db, retake, { m: "0" }).score).toBe(1);
    expect(evidence()).toEqual({ n: 1 });
    expect(
      readSteps(db, "plan").filter((step) => step.activity === "diagnostic"),
    ).toHaveLength(2);
    db.close();
  });
});

describe("SymPy in quiz grading", () => {
  type RuntimeRequest = {
    id: string;
    operation: string;
    payload: { answer: string; reference: string };
  };
  // A recorded sandbox: the report for each answer, or no runtime at all for answers it does not know.
  function sandbox(reports: Record<string, unknown>) {
    const asked: string[] = [];
    setRuntimeSender((message) => {
      const request = message as RuntimeRequest;
      asked.push(request.payload.answer);
      const result = reports[request.payload.answer];
      receiveRuntimeReply(
        result
          ? { id: request.id, result }
          : { id: request.id, error: "runtime-missing" },
      );
    });
    return asked;
  }
  afterEach(() => sandbox({}));
  const completion = (id: string, accepted: string): QuizQuestion => ({
    id,
    stem: `Fill ${id}`,
    grade: { kind: "completion", answers: [], accepted: [[accepted]] },
  });

  it("gives the grader the first wrong step and the final verdict", async () => {
    const work = "2x + 3 = 7\n2x = 10\nx = 5";
    sandbox({
      [work]: {
        final: { state: "failed", numbers: [5, 2] },
        steps: 3,
        firstWrong: { index: 2, previous: "2x + 3 = 7", step: "2x = 10" },
      },
    });
    const { db, attemptId } = fixture([open("a", "x = 2")], "quiz");
    const prompts: Array<Record<string, unknown>> = [];
    const runner = createRunner(db, () => {});
    registerQuizGradingJobs(db, runner, async (input) => {
      prompts.push(JSON.parse(input.prompt) as Record<string, unknown>);
      return reply(0.3);
    });
    submitQuiz(db, runner, attemptId, { a: work });
    const done = await until(db, attemptId, (view) => view.state === "succeeded");
    expect(prompts[0]).toMatchObject({
      reference: "x = 2",
      answer: work,
      mathCheck: {
        finalAnswer: "different",
        firstWrongStep: { number: 2, previous: "2x + 3 = 7", text: "2x = 10" },
      },
    });
    // The model's grade stands; SymPy informs it.
    expect(done.result!.results[0]!.score).toBe(0.3);
    expect(checkedAnswer(db, attemptId, "a")!.prompt).toEqual({
      template: "quiz.open-grade",
      version: "6",
    });
    db.close();
  });

  it("grades as before, with no mathCheck, when the runtime is missing", async () => {
    const asked = sandbox({});
    const { db, attemptId } = fixture([open("a", "x = 2")], "quiz");
    const prompts: string[] = [];
    const runner = createRunner(db, () => {});
    registerQuizGradingJobs(db, runner, async (input) => {
      prompts.push(input.prompt);
      return reply(1);
    });
    submitQuiz(db, runner, attemptId, { a: "x = 2" });
    await until(db, attemptId, (view) => view.state === "succeeded");
    expect(asked).toEqual(["x = 2"]);
    expect(JSON.parse(prompts[0]!)).not.toHaveProperty("mathCheck");
    db.close();
  });

  it("credits a completion answer that is the same mathematics, and saves the credit with the job", async () => {
    const asked = sandbox({
      "1/2": { final: { state: "verified" }, steps: 1 },
      "x^2": { final: { state: "failed" }, steps: 1 },
    });
    const { db, attemptId } = fixture(
      [completion("half", "0.5"), completion("square", "2x"), completion("same", "4")],
      "quiz",
    );
    const runner = createRunner(db, () => {});
    registerQuizGradingJobs(db, runner, async () => reply(1));
    const { jobId } = submitQuiz(db, runner, attemptId, {
      half: "1/2",
      square: "x^2",
      same: "4",
    });
    const done = await until(db, attemptId, (view) => view.state === "succeeded");
    expect(done.result!.results.map((row) => row.score)).toEqual([1, 0, 1]);
    // "4" matched as typed, so only the other two were sent.
    expect(asked).toEqual(["1/2", "x^2"]);
    const params = db
      .prepare("SELECT params_json FROM jobs WHERE id = ?")
      .get(jobId) as { params_json: string };
    expect(JSON.parse(params.params_json).credits).toEqual({ half: 1 });
    db.close();
  });

  it("credits a completion answer checked right away in a configured quiz", async () => {
    sandbox({ "x ≥ 2": { final: { state: "verified" }, steps: 1 } });
    const { db, attemptId } = fixture(
      [{ ...completion("cfg", "[2, +∞)") }],
      "quiz",
    );
    const checked = await gradeQuizQuestion(db, attemptId, "cfg", "x ≥ 2");
    expect(checked).toMatchObject({ score: 1, pick: "x ≥ 2" });
    db.close();
  });

  it("saves the explanation as it is when the grade is ready, not as it was when the answer was given", async () => {
    sandbox({ "1/2": { final: { state: "verified" }, steps: 1 } });
    const { db, attemptId } = fixture([completion("half", "0.5")], "quiz");
    const grading = gradeQuizQuestion(db, attemptId, "half", "1/2");
    // The check of the quiz puts the explanation right while the mathematics is compared.
    db.prepare("UPDATE items SET body_json = json_set(body_json, '$.questions[0].explanation', 'Put right.')").run();
    expect(await grading).toMatchObject({ score: 1, explanation: "Put right." });
    db.close();
  });
});

describe("the steps of an open answer", () => {
  type RuntimeRequest = { id: string; payload: { answer: string } };
  afterEach(() => setRuntimeSender(() => undefined));
  const payloads = (db: Db, attemptId: string) =>
    (
      db
        .prepare("SELECT payload_json FROM attempt_answers WHERE attempt_id = ? ORDER BY created_at")
        .all(attemptId) as Array<{ payload_json: string }>
    ).map((row) => JSON.parse(row.payload_json) as Record<string, unknown>);

  it("sends the steps to the grader with their answer and saves them with the result", async () => {
    const { db, attemptId } = fixture([open("a"), open("b"), open("blank"), mcq], "diagnostic");
    const prompts: Array<Record<string, unknown>> = [];
    const runner = createRunner(db, () => {});
    registerQuizGradingJobs(db, runner, async (input) => {
      prompts.push(JSON.parse(input.prompt) as Record<string, unknown>);
      return reply(0.5);
    });
    submitQuiz(
      db,
      runner,
      attemptId,
      { a: "ten", b: "nine", blank: "", m: "0" },
      undefined,
      // Steps count only beside a written open answer: a blank answer's, a choice's and an empty field's are dropped.
      { a: "5 + 5 = 10", b: "   ", blank: "I tried 3 + 3", m: "not an open answer" },
    );
    const done = await until(db, attemptId, (view) => view.state === "succeeded");
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toMatchObject({ answer: "ten", steps: "5 + 5 = 10" });
    expect(prompts[1]).toMatchObject({ answer: "nine" });
    expect(prompts[1]).not.toHaveProperty("steps");
    expect(done.result!.steps).toEqual({ a: "5 + 5 = 10" });
    expect(readQuiz(db, attemptId).result!.steps).toEqual({ a: "5 + 5 = 10" });
    db.close();
  });

  it("leaves the prompt, the job and the saved result as they were when no steps are written", async () => {
    const { db, attemptId } = fixture([open("a")], "diagnostic");
    const prompts: Array<Record<string, unknown>> = [];
    const runner = createRunner(db, () => {});
    registerQuizGradingJobs(db, runner, async (input) => {
      prompts.push(JSON.parse(input.prompt) as Record<string, unknown>);
      return reply(1);
    });
    const { jobId } = submitQuiz(db, runner, attemptId, { a: "ten" }, undefined, { a: "" });
    const done = await until(db, attemptId, (view) => view.state === "succeeded");
    expect(Object.keys(prompts[0]!).sort()).toEqual(["answer", "note", "question", "reference", "rubric"]);
    const params = db.prepare("SELECT params_json FROM jobs WHERE id = ?").get(jobId) as { params_json: string };
    expect(JSON.parse(params.params_json)).not.toHaveProperty("steps");
    expect(done.result).not.toHaveProperty("steps");
    expect(payloads(db, attemptId).find((row) => Array.isArray(row.results))).not.toHaveProperty("steps");
    db.close();
  });

  it("has SymPy read the steps before the answer, so the first wrong step is one of them", async () => {
    const asked: string[] = [];
    setRuntimeSender((message) => {
      const request = message as RuntimeRequest;
      asked.push(request.payload.answer);
      receiveRuntimeReply({
        id: request.id,
        result: {
          final: { state: "failed", numbers: [5, 2] },
          steps: 3,
          firstWrong: { index: 2, previous: "2x + 3 = 7", step: "2x = 10" },
        },
      });
    });
    const { db, attemptId } = fixture([open("a", "x = 2")], "quiz");
    const prompts: Array<Record<string, unknown>> = [];
    const runner = createRunner(db, () => {});
    registerQuizGradingJobs(db, runner, async (input) => {
      prompts.push(JSON.parse(input.prompt) as Record<string, unknown>);
      return reply(0.3);
    });
    submitQuiz(db, runner, attemptId, { a: "x = 5" }, undefined, { a: "2x + 3 = 7\n2x = 10" });
    await until(db, attemptId, (view) => view.state === "succeeded");
    expect(asked).toEqual(["2x + 3 = 7\n2x = 10\nx = 5"]);
    expect(prompts[0]).toMatchObject({
      answer: "x = 5",
      steps: "2x + 3 = 7\n2x = 10",
      mathCheck: { firstWrongStep: { number: 2, text: "2x = 10" } },
    });
    db.close();
  });

  it("keeps the steps in the draft, and refuses those of a question the quiz does not have", () => {
    const { db, attemptId } = fixture([open("a"), open("b")], "diagnostic");
    saveQuizDraft(db, attemptId, { a: "ten" }, 0, "plan", undefined, [], [], { a: "5 + 5", b: "no answer yet" });
    expect(readQuiz(db, attemptId).draft).toEqual({
      picks: { a: "ten" },
      index: 0,
      steps: { a: "5 + 5", b: "no answer yet" },
    });
    // Emptied fields leave no trace in the draft.
    saveQuizDraft(db, attemptId, { a: "ten" }, 1, "plan", undefined, [], [], { a: "", b: "  " });
    expect(readQuiz(db, attemptId).draft).toEqual({ picks: { a: "ten" }, index: 1 });
    expect(() => saveQuizDraft(db, attemptId, {}, 0, "plan", undefined, [], [], { other: "x" })).toThrow(
      "question-missing",
    );
    db.close();
  });

  it("stores what was handed in as the draft, so a page opened while it is graded reads that and not the last autosave", async () => {
    const { db, attemptId } = fixture([open("a"), open("b")], "diagnostic");
    const runner = createRunner(db, () => {});
    registerQuizGradingJobs(db, runner, async () => reply(1));
    // The autosave had the first answer and its steps when the student handed in a changed answer and longer steps.
    saveQuizDraft(db, attemptId, { a: "ten" }, 1, "plan", undefined, [], [], { a: "5" });
    submitQuiz(db, runner, attemptId, { a: "ten", b: "twelve" }, undefined, { a: "5 + 5", b: "6 + 6" });
    expect(readQuiz(db, attemptId).draft).toEqual({
      picks: { a: "ten", b: "twelve" },
      steps: { a: "5 + 5", b: "6 + 6" },
      index: 1,
    });
    await until(db, attemptId, (view) => view.state === "succeeded");
    db.close();
  });

  it("stores the hand-in as a draft when no autosave had written one, and drops steps that were emptied", async () => {
    const { db, attemptId } = fixture([open("a")], "diagnostic");
    const runner = createRunner(db, () => {});
    registerQuizGradingJobs(db, runner, async () => reply(1));
    submitQuiz(db, runner, attemptId, { a: "ten" }, undefined, { a: "  " });
    expect(readQuiz(db, attemptId).draft).toEqual({ picks: { a: "ten" }, index: 0 });
    await until(db, attemptId, (view) => view.state === "succeeded");
    db.close();
  });

  it("carries the steps through the contract and the handlers, from the draft to the results", async () => {
    const { db, attemptId } = fixture([open("a")], "diagnostic");
    const prompts: Array<Record<string, unknown>> = [];
    const run: GenerateInput["run"] = async (input) => {
      prompts.push(JSON.parse(input.prompt) as Record<string, unknown>);
      return reply(0.5);
    };
    const runner = createRunner(db, () => {});
    registerQuizGradingJobs(db, runner, run);
    const study = studyHandlers(db, runner, run);
    const sheet = { attemptId, picks: { a: "ten" }, steps: { a: "5 + 5" } };
    study.quizDraft(requests["study.quizDraft"].input.parse({ ...sheet, index: 0 }));
    expect(requests["study.quizRead"].output.parse(study.quizRead({ attemptId })).draft?.steps).toEqual(sheet.steps);
    await study.quizSubmit(requests["study.quizSubmit"].input.parse(sheet));
    await until(db, attemptId, (view) => view.state === "succeeded");
    expect(prompts[0]).toMatchObject({ answer: "ten", steps: "5 + 5" });
    expect(requests["study.quizGrading"].output.parse(study.quizGrading({ attemptId })).result?.steps).toEqual(sheet.steps);
    expect(requests["study.quizRead"].output.parse(study.quizRead({ attemptId })).result?.steps).toEqual(sheet.steps);
    db.close();
  });

  it("grades with the steps when the answers are graded without the job runner", async () => {
    const { db, attemptId } = fixture([open("a")], "diagnostic");
    const prompts: Array<Record<string, unknown>> = [];
    const study = studyHandlers(db, undefined, async (input) => {
      prompts.push(JSON.parse(input.prompt) as Record<string, unknown>);
      return reply(0.5);
    });
    await study.quizSubmit({ attemptId, picks: { a: "ten" }, steps: { a: "5 + 5" } });
    expect(prompts[0]).toMatchObject({ answer: "ten", steps: "5 + 5" });
    expect(readQuiz(db, attemptId).result!.steps).toEqual({ a: "5 + 5" });
    db.close();
  });

  it("grades a timed quiz's saved steps, not the ones sent after the time is up", async () => {
    const { db, attemptId } = fixture([open("cfg")], "quiz");
    const item = db.prepare("SELECT id, body_json FROM items WHERE kind = 'quiz'").get() as {
      id: string;
      body_json: string;
    };
    const body = JSON.parse(item.body_json);
    body.config.timerMinutes = 1;
    db.prepare("UPDATE items SET body_json = ? WHERE id = ?").run(JSON.stringify(body), item.id);
    saveQuizDraft(db, attemptId, { cfg: "saved" }, 0, undefined, 0, [], [], { cfg: "saved steps" });
    expect(timedSteps(db, attemptId, { cfg: "late steps" }, 60_000 + 3_000)).toEqual({ cfg: "late steps" });
    expect(timedSteps(db, attemptId, { cfg: "late steps" }, 60_000 + 6_000)).toEqual({ cfg: "saved steps" });
    const prompts: Array<Record<string, unknown>> = [];
    const runner = createRunner(db, () => {});
    registerQuizGradingJobs(db, runner, async (input) => {
      prompts.push(JSON.parse(input.prompt) as Record<string, unknown>);
      return reply(1);
    });
    submitQuiz(db, runner, attemptId, { cfg: "late" }, 60_000 + 6_000, { cfg: "late steps" });
    const done = await until(db, attemptId, (view) => view.state === "succeeded");
    expect(prompts[0]).toMatchObject({ answer: "saved", steps: "saved steps" });
    expect(done.result!.steps).toEqual({ cfg: "saved steps" });
    db.close();
  });
});

describe("the open answers of one hand-in", () => {
  type Seen = {
    prompt: string;
    followUp?: string;
    key?: string;
    session?: { provider: string; id: string; cwd: string } | null;
    kept: boolean;
  };
  /** A tool that keeps what it is told: it continues the session it is given and names a new one otherwise. */
  function tool(options: { lose?: boolean } = {}) {
    const seen: Seen[] = [];
    let opened = 0;
    const run = async (input: Parameters<NonNullable<GenerateInput["run"]>>[0]) => {
      seen.push({
        prompt: input.prompt,
        followUp: input.conversation?.followUp,
        key: input.conversation?.key,
        session: input.conversation?.session,
        kept: Boolean(input.conversation),
      });
      const held = input.conversation?.session;
      const continued = Boolean(held) && !options.lose;
      const id = continued ? held!.id : `grader-${(opened += 1)}`;
      input.conversation?.onSession?.(id, "claude", "/scratch");
      return {
        ...reply(answerOf(input) === "ten" ? 1 : 0.5),
        ...(input.conversation ? { sessionId: id, cwd: "/scratch", continued } : {}),
      };
    };
    return { seen, run };
  }
  const submit = async (grader: ReturnType<typeof tool>, questions = [open("a"), open("b"), open("c")]) => {
    const { db, attemptId } = fixture(questions, "diagnostic");
    const runner = createRunner(db, () => {});
    registerQuizGradingJobs(db, runner, grader.run);
    submitQuiz(db, runner, attemptId, { a: "ten", b: "about ten", c: "nine" });
    await until(db, attemptId, (view) => view.state === "succeeded");
    return { db, attemptId };
  };
  const sessions = (db: Db, attemptId: string) =>
    db.prepare("SELECT session_id, provider, turns, in_step FROM tool_sessions WHERE owner = ? ORDER BY opened_at").all(`quiz:${attemptId}`);

  it("are graded in one session, opened with the first and continued for the rest", async () => {
    const grader = tool();
    const { db, attemptId } = await submit(grader);
    expect(grader.seen.map((call) => call.key)).toEqual([`quiz:${attemptId}`, `quiz:${attemptId}`, `quiz:${attemptId}`]);
    expect(grader.seen.map((call) => call.session)).toEqual([
      null,
      { provider: "claude", id: "grader-1", cwd: "/scratch" },
      { provider: "claude", id: "grader-1", cwd: "/scratch" },
    ]);
    expect(sessions(db, attemptId)).toEqual([{ session_id: "grader-1", provider: "claude", turns: 3, in_step: 1 }]);
    db.close();
  });

  it("send a message of their own each, with the question, the reference and the answer, so none needs the others", async () => {
    const grader = tool();
    const { db } = await submit(grader);
    expect(grader.seen.map((call) => JSON.parse(call.followUp!).answer)).toEqual(["ten", "about ten", "nine"]);
    for (const call of grader.seen) {
      // The follow-up of a session that holds the hand-in is the whole message, and so is the message of a new one.
      expect(call.followUp).toBe(call.prompt);
      expect(JSON.parse(call.prompt)).toMatchObject({ reference: "ten", rubric: expect.any(Array) });
      // Each says that what the session holds of the other answers does not count.
      expect(JSON.parse(call.prompt).note).toContain("earlier answers and grades in this conversation do not count");
    }
    db.close();
  });

  it("go on in a new session when the tool lost the first, with nothing to hand over", async () => {
    const grader = tool({ lose: true });
    const { db, attemptId } = await submit(grader);
    expect(grader.seen.map((call) => call.prompt)).toEqual(grader.seen.map((call) => call.followUp));
    expect(db.prepare("SELECT COUNT(*) FROM tool_sessions WHERE owner = ?").pluck().get(`quiz:${attemptId}`)).toBeGreaterThan(1);
    expect(sessions(db, attemptId).at(-1)).toMatchObject({ in_step: 1 });
    db.close();
  });

  it("leave the session out of step when nothing saved the grade", async () => {
    const grader = tool();
    const { db, attemptId } = fixture([open("a")], "diagnostic");
    // The in-process grading of the unit tests saves nothing of its own.
    const grades = await gradeOpenAnswers(db, attemptId, { a: "ten" }, grader.run);
    expect(grades?.get("a")).toMatchObject({ score: 1 });
    expect(sessions(db, attemptId)).toEqual([{ session_id: "grader-1", provider: "claude", turns: 1, in_step: 0 }]);
    db.close();
  });

  it("do not share a session with another hand-in", async () => {
    const grader = tool();
    const one = await submit(grader);
    const two = await submit(grader);
    expect(grader.seen.filter((call) => call.session === null)).toHaveLength(2);
    one.db.close();
    two.db.close();
  });

  it("keeps the session only once the grade is saved: a stop between the two leaves it behind what is stored", async () => {
    const { db, attemptId } = fixture([open("a"), open("b")], "diagnostic");
    const grader = tool();
    const controller = new AbortController();
    // The first grade completes and is saved; the second is stopped as the grader returns it.
    await gradeQuizQuestion(db, attemptId, "a", "ten", grader.run as never, {});
    expect(sessions(db, attemptId)).toEqual([{ session_id: "grader-1", provider: "claude", turns: 1, in_step: 1 }]);
    await expect(
      gradeQuizQuestion(
        db,
        attemptId,
        "b",
        "ten",
        (async (input: Parameters<typeof grader.run>[0]) => {
          const result = await grader.run(input);
          controller.abort();
          return result;
        }) as never,
        { signal: controller.signal },
      ),
    ).rejects.toBeDefined();
    // Nothing was stored for "b", and the session says it is not in step.
    expect(checkedAnswer(db, attemptId, "b")).toBeUndefined();
    expect(sessions(db, attemptId)).toEqual([{ session_id: "grader-1", provider: "claude", turns: 2, in_step: 0 }]);
    db.close();
  });

  it("repairs an invalid grade with the whole message, not the stored session's follow-up, when an engine without a session gave it", async () => {
    const { db, attemptId } = fixture([open("a"), open("b")], "diagnostic");
    const grader = tool();
    // Answer "a" in the tool's session.
    await gradeQuizQuestion(db, attemptId, "a", "ten", grader.run as never, {});
    // Answer "b": an API provider answers the first call with a grade that fails validation, so no session received this
    // request or that reply, and the repair goes to the tool.
    const calls: Array<{ prompt: string; followUp?: string; session?: unknown }> = [];
    const run = (async (input: Parameters<typeof grader.run>[0]) => {
      calls.push({ prompt: input.prompt, followUp: input.conversation?.followUp, session: input.conversation?.session });
      if (calls.length === 1)
        return { text: "not a grade", model: "m", provider: "anthropic-api", inputTokens: 1, structuredError: "no score" };
      // The repair's prompt is the message with the problems after it, so the tool's stand-in is not used here.
      input.conversation?.onSession?.("grader-2", "claude", "/scratch");
      return { ...reply(1), sessionId: "grader-2", cwd: "/scratch", continued: false };
    }) as never;
    const checked = await gradeQuizQuestion(db, attemptId, "b", "ten", run, {});
    expect(checked.score).toBe(1);
    expect(calls).toHaveLength(2);
    // The stored session ("grader-1") is not resumed with only the validation error.
    expect(calls[1]!.session).toBeNull();
    expect(JSON.parse(calls[1]!.prompt.split("\n\nThe previous answer failed validation.")[0]!)).toMatchObject({ answer: "ten" });
    expect(calls[1]!.prompt).toContain("The previous answer failed validation.");
    expect(calls[1]!.prompt).toContain("no score");
    // The tool opened a new session for it, which holds the grade it wrote; the first is left behind.
    expect(db.prepare("SELECT session_id, ended_reason, in_step FROM tool_sessions WHERE owner = ? ORDER BY opened_at, rowid").all(`quiz:${attemptId}`)).toEqual([
      { session_id: "grader-1", ended_reason: "gone", in_step: 0 },
      { session_id: "grader-2", ended_reason: null, in_step: 1 },
    ]);
    db.close();
  });
});
