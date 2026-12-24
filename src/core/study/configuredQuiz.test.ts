import { describe, expect, it } from "vitest";
import { openDatabase } from "../db/connection";
import { forgetModels, rememberModels } from "../engine/efforts";
import { currentUsageScope } from "../engine/usage";
import type { ProviderId } from "../engine/funnel";
import { trackCall } from "../jobs/activity";
import { createRunner } from "../jobs/runner";
import {
  enqueueQuiz,
  readQuiz,
  registerQuizJobs,
  saveQuizDraft,
} from "./quizJobs";
import { batchPassages, checkerFor, generateQuiz, withoutPassageMarks, prepareQuiz, saveQuizSnapshot, startConfiguredQuiz } from "./configuredQuiz";
import { checkedAnswer, gradeConfiguredAttempt, gradeQuizQuestion, readQuizGrading, registerQuizGradingJobs, submitQuiz } from "./quizGrading";
import { startAttempt, submitAttempt } from "./attempt";
import { flagTarget } from "./flags";
import type { GenerateInput } from "../engine/generate";
import { partialText, systemPrompt, templateVersion } from "../engine/prompts";

function fixture() {
  const db = openDatabase(":memory:");
  db.prepare(
    "INSERT INTO feature_engines (feature, selection_json, updated_at) VALUES ('default', ?, 1)",
  ).run(JSON.stringify({ provider: "claude", model: "claude-sonnet-5" }));
  db.prepare(
    "INSERT INTO plans (id, title, status, created_at, updated_at) VALUES ('plan', 'Physics', 'ready', 1, 1)",
  ).run();
  db.prepare(
    "INSERT INTO topics (id, plan_id, title, position, created_at) VALUES ('topic', 'plan', 'Motion', 0, 1)",
  ).run();
  db.prepare(
    "INSERT INTO sources (id, kind, title, status, created_at, updated_at) VALUES ('src', 'pdf', 'Notes', 'ready', 1, 1)",
  ).run();
  db.prepare(
    "INSERT INTO source_documents (id, source_id, version, tree_json, created_at) VALUES ('doc', 'src', 1, '{}', 1)",
  ).run();
  db.prepare(
    "INSERT INTO passages (id, source_id, document_id, text, created_at) VALUES ('p', 'src', 'doc', 'Velocity is displacement per time.', 1)",
  ).run();
  db.prepare(
    "INSERT INTO topic_passages (topic_id, passage_id) VALUES ('topic', 'p')",
  ).run();
  return db;
}
function reply(structured: unknown) {
  return {
    structured,
    text: JSON.stringify(structured),
    provider: "claude",
    model: "test-model",
    inputTokens: 1,
  };
}
/** The second reading of a quiz (`quiz.check`), told from a request for questions by its instructions. */
const isCheck = (input: { system?: string }) => Boolean(input.system?.startsWith("You check quiz questions"));
const tfRun: GenerateInput["run"] = async (input) => {
  if (isCheck(input)) return reply({ faults: [] });
  const content = JSON.parse(input.prompt) as {
    count: number;
    previousQuestions: string[];
  };
  return reply({
    questions: Array.from({ length: content.count }, (_, i) => ({
      kind: "tf",
      stem: `Statement ${content.previousQuestions.length + i}`,
      explanation: "Velocity describes displacement per time.",
      passageIds: ["p"],
      correct: true,
    })),
  });
};
async function until(
  db: ReturnType<typeof openDatabase>,
  attemptId: string,
  state: string,
) {
  for (let i = 0; i < 200; i++) {
    if (readQuiz(db, attemptId).state === state) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(JSON.stringify(readQuiz(db, attemptId)));
}
describe("configured quizzes", () => {
  it("leaves the topic's saved exercises out of a quiz asked for on one subject matter, whose questions all follow it", () => {
    const db = fixture();
    db.prepare(
      `INSERT INTO exercises (id, prompt, answer, locator_json, created_at)
       VALUES ('ex', 'Enuncia il terzo principio della dinamica.', 'Azione e reazione.', '{"kind":"generated","topicId":"topic"}', 1)`,
    ).run();
    const plain = prepareQuiz(db, { planId: "plan", topicId: "topic", count: 5, types: ["mcq", "open"] });
    expect(plain.questions.map((question) => question.sourceId)).toEqual(["ex"]);
    // The saved exercise is written before the model is asked, so the focus could not take it out afterwards.
    const focused = prepareQuiz(db, { planId: "plan", topicId: "topic", count: 5, types: ["mcq", "open"], focus: "attrito statico" });
    expect(focused.questions).toEqual([]);
    expect(focused.focus).toBe("attrito statico");
    db.close();
  });

  it("reads the whole file for a quiz named after it, and more than a title when little text names the subject matter", () => {
    const db = fixture();
    const add = db.prepare("INSERT INTO passages (id, source_id, document_id, text, created_at) VALUES (?, 'src', 'doc', ?, ?)");
    const link = db.prepare("INSERT INTO topic_passages (topic_id, passage_id) VALUES ('topic', ?)");
    db.exec("DELETE FROM topic_passages; DELETE FROM passages; UPDATE sources SET title = 'Conduzione elettrica'; INSERT INTO plan_sources (plan_id, source_id, role) VALUES ('plan', 'src', 'material')");
    const texts = {
      title: "Conduzione elettrica. Appunti per il corso.",
      ohm: "La legge di Ohm lega tensione e corrente. ".repeat(20),
      joule: `Effetto Joule: ${"la potenza cresce con il quadrato della corrente elettrica. ".repeat(30)}`,
      temp: "La resistività cresce con la temperatura. ".repeat(20),
    };
    Object.entries(texts).forEach(([id, text], index) => {
      add.run(id, text, index + 1);
      link.run(id);
    });
    const read = (focus: string, sourceIds?: string[]) =>
      prepareQuiz(db, { planId: "plan", scope: "plan", count: 4, focus, ...(sourceIds ? { sourceIds } : {}) }).passages.map((passage) => passage.id);
    expect(read("Conduzione elettrica", ["src"])).toEqual(["title", "ohm", "joule", "temp"]);
    // The exam's only file, its title and its subject's name mean all of it too.
    expect(read("Conduzione elettrica")).toEqual(["title", "ohm", "joule", "temp"]);
    // One subject matter keeps to the passages that name it when they are enough to ask about, and has them first when not.
    expect(read("Effetto Joule", ["src"])).toEqual(["joule"]);
    expect(read("temperatura", ["src"])).toEqual(["temp", "title", "ohm", "joule"]);
    // The file's name and another subject matter ask about both, so the file's own text stays in.
    db.exec("UPDATE sources SET title = 'Effetto Joule'; UPDATE passages SET text = text || text || text WHERE id = 'temp'");
    expect(read("Effetto Joule e temperatura", ["src"])).toEqual(["temp", "title", "ohm", "joule"]);
    expect(read("Effetto Joule: temperatura", ["src"])).toEqual(["temp"]);
    // In a long file the passages that name it are all kept, and the rest is sampled after them.
    for (let index = 0; index < 199; index++) {
      add.run(`more${index}`, "Altro testo del corso.", index + 10);
      link.run(`more${index}`);
    }
    db.exec("UPDATE passages SET text = 'Attrito statico.' WHERE id = 'title'; UPDATE passages SET text = 'Attrito e calore.' WHERE id = 'temp'");
    const long = read("attrito", ["src"]);
    expect(long).toHaveLength(80);
    expect(long.slice(0, 2)).toEqual(["title", "temp"]);
    // When most of the file names it, half the room stays for the rest.
    db.exec("UPDATE passages SET text = 'La temperatura del corso.' WHERE id LIKE 'more1%'");
    const both = read("Effetto Joule e temperatura", ["src"]);
    expect(both).toHaveLength(80);
    expect(both.filter((id) => id.startsWith("more1"))).toHaveLength(40);
    db.close();
  });

  it("asks at most ten questions, in one validated batch, whatever count is sent", async () => {
    const db = fixture();
    let calls = 0;
    const systems = new Set<string>();
    const started = await startConfiguredQuiz(
      db,
      { planId: "plan", topicId: "topic", count: 100, types: ["tf"] },
      async (input) => {
        calls++;
        systems.add(input.system ?? "");
        return tfRun!(input);
      },
    );
    // Every batch gets the same filled system text, with language and the shared citation rule.
    expect(systems.size).toBe(1);
    const [system] = [...systems];
    expect(system).toMatch(/^Create distinct/);
    expect(system).toContain("Write all output in Italian.");
    expect(system).toContain(partialText("citation"));
    expect(system).not.toMatch(/\{\{[A-Za-z]/);
    expect(
      db.prepare("SELECT prompt_template, prompt_version FROM items").get(),
    ).toEqual({
      prompt_template: "quiz.batch",
      prompt_version: templateVersion("quiz.batch"),
    });
    expect(started.questions).toHaveLength(10);
    expect(
      new Set(started.questions.map((question) => question.stem)).size,
    ).toBe(10);
    expect(calls).toBe(1);
    expect(JSON.stringify(started)).not.toContain('"correct"');
    expect(db.prepare("SELECT model_id FROM items").get()).toEqual({
      model_id: "test-model",
    });
    db.close();
  });
  it("balances mixed question kinds and keeps shuffled MCQ answers aligned", async () => {
    const db = fixture();
    const started = await startConfiguredQuiz(
      db,
      { planId: "plan", topicId: "topic" },
      async (input) => {
        const content = JSON.parse(input.prompt) as {
          questionKinds: string[];
          previousQuestions: string[];
        };
        return reply({
          questions: content.questionKinds.map((kind, i) => {
            const n = content.previousQuestions.length + i;
            const base = {
              kind,
              stem: `Question ${n}`,
              explanation: "Explanation",
              passageIds: ["p"],
            };
            if (kind === "tf") return { ...base, correct: true };
            if (kind === "mcq")
              return {
                ...base,
                options: ["right", "wrong1", "wrong2", "wrong3"],
                correct: 0,
              };
            if (kind === "completion")
              return {
                ...base,
                stem: `Question ${n}: {{1}}`,
                accepted: ["right"],
              };
            if (kind === "matching")
              return {
                ...base,
                pairs: [
                  ["a", "1"],
                  ["b", "2"],
                  ["c", "3"],
                ],
              };
            return {
              ...base,
              reference: "Reference",
              rubric: ["Accuracy", "Coverage"],
            };
          }),
        });
      },
    );
    for (const kind of ["mcq", "tf", "completion", "matching", "open"])
      expect(
        started.questions.filter((question) => question.grade.kind === kind),
      ).toHaveLength(2);
    const body = JSON.parse(
      (db.prepare("SELECT body_json FROM items").get() as { body_json: string })
        .body_json,
    ) as {
      questions: Array<{
        options?: string[];
        answer: { kind: string; correct?: number };
      }>;
    };
    for (const question of body.questions.filter(
      (row) => row.answer.kind === "mcq",
    ))
      expect(question.options![question.answer.correct!]).toBe("right");
    db.close();
  });
  it("grades a hand-in at once while a quiz is still being written beside a part written ahead", async () => {
    const db = fixture();
    // A quiz handed in: ten open questions, written in one go.
    const earlier = await startConfiguredQuiz(db, { planId: "plan", topicId: "topic", count: 10, types: ["open"] }, async () =>
      reply({
        questions: Array.from({ length: 10 }, (_, i) => ({
          kind: "open",
          stem: `Define velocity ${i}`,
          explanation: "Displacement per time.",
          reference: "Displacement per time",
          rubric: ["Defines displacement", "Includes time"],
          passageIds: ["p"],
        })),
      }),
    );
    const runner = createRunner(db, () => {});
    // The part written ahead of the one being read is an interactive job, and it holds one of the two places.
    runner.register("part-ahead", {
      jobClass: "model-cli",
      interactive: true,
      steps: [{ name: "call", label: "call", run: () => new Promise<void>(() => undefined) }],
    });
    runner.start("part-ahead");
    // A second quiz, written in batches of 2, 4 and 4: the third batch never comes, a long build.
    let calls = 0;
    registerQuizJobs(db, runner, async (input) => {
      if (++calls >= 2) await new Promise<void>(() => undefined);
      return tfRun!(input);
    });
    registerQuizGradingJobs(db, runner, async () => reply({ score: 1, explanation: "Right." }));
    const build = enqueueQuiz(db, runner, { planId: "plan", topicId: "topic", count: 10, types: ["tf"] });
    for (let i = 0; i < 200 && readQuiz(db, build.attemptId).questions.length === 0; i++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    expect(readQuiz(db, build.attemptId).questions.length).toBeGreaterThan(0);
    // The first questions are playable, so the student no longer waits on the build, and grading does not wait behind it.
    const picks = Object.fromEntries(readQuiz(db, earlier.attemptId).questions.map((row) => [row.id, "Displacement per time"]));
    submitQuiz(db, runner, earlier.attemptId, picks);
    for (let i = 0; i < 200 && readQuizGrading(db, earlier.attemptId).state !== "succeeded"; i++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    expect(readQuizGrading(db, earlier.attemptId).state).toBe("succeeded");
    expect(readQuiz(db, build.attemptId).state).toBe("running");
    db.close();
  });

  it("starts the build next to background work that fills the model slots, instead of queueing behind it", async () => {
    const db = fixture();
    const runner = createRunner(db, () => {});
    // Two background jobs, a plan being built and the like, hold the two slots of the AI tools.
    const held = [{ name: "call", label: "call", run: () => new Promise<void>(() => undefined) }];
    runner.register("background", { jobClass: "model-cli", steps: held });
    runner.start("background");
    runner.start("background");
    registerQuizJobs(db, runner, tfRun!);
    const started = enqueueQuiz(db, runner, { planId: "plan", topicId: "topic", count: 10, types: ["tf"] });
    await until(db, started.attemptId, "succeeded");
    expect(readQuiz(db, started.attemptId).questions).toHaveLength(10);
    db.close();
  });

  it("reports what the question writer is doing while a build runs, and nothing after", async () => {
    const db = fixture();
    const runner = createRunner(db, () => {});
    let started: { attemptId: string } | undefined;
    let seen: unknown;
    registerQuizJobs(db, runner, async (input) => {
      await Promise.resolve();
      const call = trackCall(currentUsageScope()?.jobId);
      call.event("reasoning.delta");
      seen = readQuiz(db, started!.attemptId).activity;
      call.end();
      return tfRun!(input);
    });
    started = enqueueQuiz(db, runner, { planId: "plan", topicId: "topic", count: 10, types: ["tf"] });
    await until(db, started.attemptId, "succeeded");
    expect(seen).toMatchObject({ phase: "thinking" });
    expect(readQuiz(db, started.attemptId).activity).toBeUndefined();
    db.close();
  });

  it("keeps the attempt of a failed build and fills it on retry", async () => {
    const db = fixture();
    const runner = createRunner(db, () => {});
    let fail = true;
    registerQuizJobs(db, runner, async (input) => {
      if (fail) throw new Error("offline");
      return tfRun!(input);
    });
    const started = enqueueQuiz(db, runner, {
      planId: "plan",
      topicId: "topic",
      count: 20,
      types: ["tf"],
    });
    await until(db, started.attemptId, "failed");
    const failed = readQuiz(db, started.attemptId);
    expect(failed.questions).toHaveLength(0);
    expect(failed.requestedCount).toBe(10);
    await expect(
      gradeConfiguredAttempt(db, started.attemptId, {}),
    ).rejects.toThrow("quiz-building");
    runner.dismiss(failed.jobId!);
    fail = false;
    runner.retry(failed.jobId!);
    await until(db, started.attemptId, "succeeded");
    expect(readQuiz(db, started.attemptId).questions).toHaveLength(10);
    db.close();
  });
  it("keeps how many questions of each kind through a failed build, a retry and a restart of core", async () => {
    const db = fixture();
    const asked: string[][] = [];
    let fail = true;
    const kindsRun: GenerateInput["run"] = async (input) => {
      if (isCheck(input)) return reply({ faults: [] });
      const content = JSON.parse(input.prompt) as { questionKinds: string[]; previousQuestions: string[] };
      if (fail && asked.length === 1) throw new Error("offline");
      asked.push(content.questionKinds);
      return reply({
        questions: content.questionKinds.map((kind, i) => ({
          kind,
          stem: `Statement ${content.previousQuestions.length + i}`,
          explanation: "Velocity describes displacement per time.",
          passageIds: ["p"],
          ...(kind === "tf" ? { correct: true } : { options: ["a", "b", "c", "d"], correct: 0 }),
        })),
      });
    };
    const runner = createRunner(db, () => {});
    registerQuizJobs(db, runner, kindsRun);
    const { attemptId } = enqueueQuiz(db, runner, { planId: "plan", topicId: "topic", counts: { mcq: 5, tf: 1 } });
    await until(db, attemptId, "failed");
    expect(readQuiz(db, attemptId)).toMatchObject({ requestedCount: 6, questions: [{}, {}] });
    fail = false;
    // Core starts again: a new runner reads the job as it was stored.
    const restarted = createRunner(db, () => {});
    registerQuizJobs(db, restarted, kindsRun);
    restarted.retry(readQuiz(db, attemptId).jobId!);
    await until(db, attemptId, "succeeded");
    expect(asked).toEqual([["mcq", "tf"], ["mcq", "mcq", "mcq", "mcq"]]);
    db.close();
  });
  it("writes a quiz a few questions at a time, so the count of ready questions moves while it builds", async () => {
    const db = fixture();
    const runner = createRunner(db, () => {});
    // What the quiz screen reads, each time the build asks the engine for more.
    const seen: number[] = [];
    let attemptId = "";
    registerQuizJobs(db, runner, async (input) => {
      if (!isCheck(input)) seen.push(readQuiz(db, attemptId).questions.length);
      return tfRun!(input);
    });
    attemptId = enqueueQuiz(db, runner, { planId: "plan", topicId: "topic", count: 10, types: ["tf"] }).attemptId;
    await until(db, attemptId, "succeeded");
    // Ten questions with nothing ready: a short first call of two so the student can start, then the other eight, which
    // are checked together. The second call finds the first two already saved.
    expect(seen).toEqual([0, 2]);
    expect(readQuiz(db, attemptId).questions).toHaveLength(10);
    db.close();
  });
  it("stores model feedback once, locks checked answers, and reuses grades on submit", async () => {
    const db = fixture();
    const started = await startConfiguredQuiz(
      db,
      { planId: "plan", topicId: "topic", count: 10, types: ["open"] },
      async () =>
        reply({
          questions: Array.from({ length: 10 }, (_, i) => ({
            kind: "open",
            stem: `Define velocity ${i}`,
            explanation: "Displacement per time.",
            reference: "Displacement per time",
            rubric: ["Defines displacement", "Includes time"],
            passageIds: ["p"],
          })),
        }),
    );
    let calls = 0;
    const run: GenerateInput["run"] = async (input) => {
      calls++;
      // Grading answers in the reference's language, so it takes no placeholder.
      expect(input.system).toBe(systemPrompt("quiz.open-grade"));
      return reply({ score: 1, explanation: "Equivalent wording accepted." });
    };
    const id = started.questions[0]!.id;
    const check = await gradeQuizQuestion(
      db,
      started.attemptId,
      id,
      "How fast displacement changes",
      run,
    );
    expect(check.model).toBe("test-model");
    await expect(
      gradeQuizQuestion(db, started.attemptId, id, "different", run),
    ).rejects.toThrow("answer-locked");
    const grades = await gradeConfiguredAttempt(
      db,
      started.attemptId,
      { [id]: check.pick },
      run,
    );
    expect(calls).toBe(1);
    const results = submitAttempt(
      db,
      started.attemptId,
      { [id]: check.pick },
      Date.now(),
      grades,
    );
    expect(results.score).toBe(0.1);
    expect(results.results[0]!.explanation).toBe(check.explanation);
    expect(() =>
      submitAttempt(db, started.attemptId, {}, Date.now(), grades),
    ).toThrow("attempt-closed");
    db.close();
  });
  it("scopes a quiz to the whole plan or one source page and refuses an empty page", async () => {
    const db = fixture();
    db.prepare(
      "INSERT INTO passages (id, source_id, document_id, text, locator_json, created_at) VALUES ('p3', 'src', 'doc', 'Page three text.', '{\"page\":3}', 2)",
    ).run();
    db.prepare(
      "INSERT INTO topic_passages (topic_id, passage_id) VALUES ('topic', 'p3')",
    ).run();
    const seen: string[][] = [];
    const run: GenerateInput["run"] = async (input) => {
      const content = JSON.parse(input.prompt) as {
        passages: Array<{ id: string; text: string }>;
      };
      seen.push(content.passages.map((row) => row.text));
      return reply({
        questions: Array.from({ length: 10 }, (_, i) => ({
          kind: "tf",
          stem: `Statement ${seen.length}-${i}`,
          explanation: "Because.",
          passageIds: [content.passages[0]!.id],
          correct: true,
        })),
      });
    };
    const base = { planId: "plan", count: 10, types: ["tf" as const] };
    await startConfiguredQuiz(db, { ...base, scope: "plan" }, run);
    await startConfiguredQuiz(
      db,
      { ...base, scope: "page", sourceId: "src", page: 3 },
      run,
    );
    expect(seen[0]).toEqual(["Velocity is displacement per time.", "Page three text."]);
    expect(seen[1]).toEqual(["Page three text."]);
    // Plan and page quizzes belong to no single topic and keep their scope.
    const rows = db
      .prepare("SELECT topic_id, body_json FROM items ORDER BY created_at")
      .all() as Array<{ topic_id: string | null; body_json: string }>;
    expect(rows.map((row) => row.topic_id)).toEqual([null, null]);
    // The model cites passages by the label it saw (P1), and the quiz keeps the passage's own id.
    expect(rows.map((row) => JSON.parse(row.body_json).questions[0].sourceIds)).toEqual([["p"], ["p3"]]);
    expect(
      rows.map((row) => JSON.parse(row.body_json).config.scope).sort(),
    ).toEqual(["page", "plan"]);
    await expect(
      startConfiguredQuiz(
        db,
        { ...base, scope: "page", sourceId: "src", page: 9 },
        run,
      ),
    ).rejects.toThrow("page-empty");
    await expect(
      startConfiguredQuiz(db, { ...base, scope: "topic" }, run),
    ).rejects.toThrow("topic-missing");
    expect(db.prepare("SELECT COUNT(*) AS n FROM attempts").get()).toEqual({
      n: 2,
    });
    db.close();
  });
  it("starts the optional timer once the quiz is complete and keeps the deadline across reads", async () => {
    const db = fixture();
    const started = await startConfiguredQuiz(
      db,
      {
        planId: "plan",
        topicId: "topic",
        count: 10,
        types: ["tf"],
        timerMinutes: 5,
      },
      tfRun,
    );
    expect(readQuiz(db, started.attemptId)).toMatchObject({
      timerMinutes: 5,
      deadlineAt: undefined,
    });
    saveQuizDraft(db, started.attemptId, {}, 0, "plan");
    const first = readQuiz(db, started.attemptId).deadlineAt!;
    expect(first - Date.now()).toBeGreaterThan(299_000);
    saveQuizDraft(db, started.attemptId, {}, 1, "plan");
    expect(readQuiz(db, started.attemptId).deadlineAt).toBe(first);
    // Reopening after the deadline cannot extend it or add answers.
    db.prepare(
      "UPDATE attempt_answers SET payload_json = json_set(payload_json, '$.deadlineAt', ?)",
    ).run(Date.now() - 60_000);
    expect(() => saveQuizDraft(db, started.attemptId, {}, 1, "plan")).toThrow(
      "attempt-closed",
    );
    db.close();
  });
  it("keeps the skipped questions and their order in the draft, and refuses unknown ones", async () => {
    const db = fixture();
    const started = await startConfiguredQuiz(
      db,
      { planId: "plan", topicId: "topic", count: 10, types: ["tf"] },
      tfRun,
    );
    const [first, second] = started.questions.map((question) => question.id);
    saveQuizDraft(db, started.attemptId, {}, 1, "plan", undefined, [second!, first!]);
    expect(readQuiz(db, started.attemptId).draft).toMatchObject({
      index: 1,
      skipped: [second, first],
    });
    expect(() =>
      saveQuizDraft(db, started.attemptId, {}, 1, "plan", undefined, ["nope"]),
    ).toThrow("question-missing");
    saveQuizDraft(db, started.attemptId, {}, 1, "plan");
    expect(readQuiz(db, started.attemptId).draft?.skipped).toBeUndefined();
    db.close();
  });
  it("keeps the questions marked for later in the draft, once each, and refuses unknown ones", async () => {
    const db = fixture();
    const started = await startConfiguredQuiz(
      db,
      { planId: "plan", topicId: "topic", count: 10, types: ["tf"] },
      tfRun,
    );
    const [first, second] = started.questions.map((question) => question.id);
    saveQuizDraft(db, started.attemptId, { [first!]: "true" }, 1, "plan", undefined, [], [second!, first!, second!]);
    expect(readQuiz(db, started.attemptId).draft).toMatchObject({
      picks: { [first!]: "true" },
      marked: [second, first],
    });
    expect(() =>
      saveQuizDraft(db, started.attemptId, {}, 1, "plan", undefined, [], ["nope"]),
    ).toThrow("question-missing");
    // Unmarking the last one leaves no list behind.
    saveQuizDraft(db, started.attemptId, {}, 1, "plan", undefined, [], []);
    expect(readQuiz(db, started.attemptId).draft?.marked).toBeUndefined();
    db.close();
  });
  it("rejects unsupported counts and invented grounding without saving a partial attempt", async () => {
    const db = fixture();
    await expect(
      startConfiguredQuiz(db, { planId: "plan", topicId: "topic", count: 101 }),
    ).rejects.toThrow();
    await expect(
      startConfiguredQuiz(
        db,
        { planId: "plan", topicId: "topic", count: 10, types: ["tf"] },
        async () =>
          reply({
            questions: Array.from({ length: 10 }, (_, i) => ({
              kind: "tf",
              stem: `Question ${i}`,
              explanation: "Explanation",
              passageIds: ["invented"],
              correct: true,
            })),
          }),
      ),
    ).rejects.toMatchObject({ code: "invalid-output" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM attempts").get()).toEqual({
      n: 0,
    });
    db.close();
  });
});

it("takes the passage marks out of a reply's text and leaves its formulas and passage lists alone", () => {
  expect(
    withoutPassageMarks({
      stem: "Is $A[P1]$ symmetric?",
      explanation: "The period sets the factor [P4][P5]. A wrong factor fits only $2\\pi$ (see [P2]).",
      options: ["One [P1]", "Two"],
      passageIds: ["P1"],
      correct: 1,
    }),
  ).toEqual({
    stem: "Is $A[P1]$ symmetric?",
    explanation: "The period sets the factor. A wrong factor fits only $2\\pi$.",
    options: ["One", "Two"],
    passageIds: ["P1"],
    correct: 1,
  });
});

it("gives each batch its share of the passages, in order, and a quiz on one subject matter all of them", () => {
  const passages = Array.from({ length: 40 }, (_, i) => i);
  // Ten questions in batches of two, four and four: the batches read 8, 16 and 16 passages and together all 40.
  const shares = [
    batchPassages(passages, 0, 2, 10, false),
    batchPassages(passages, 2, 4, 10, false),
    batchPassages(passages, 6, 4, 10, false),
  ];
  expect(shares.map((share) => [share[0], share.length])).toEqual([
    [0, 8],
    [8, 16],
    [24, 16],
  ]);
  expect(shares.flat()).toEqual(passages);
  // A share shorter than six passages grows to six, and a short list or a focused quiz is read whole.
  expect(batchPassages(passages.slice(0, 12), 9, 1, 10, false)).toEqual([6, 7, 8, 9, 10, 11]);
  expect(batchPassages(passages.slice(0, 5), 0, 2, 10, false)).toHaveLength(5);
  expect(batchPassages(passages, 0, 2, 10, true)).toHaveLength(40);
  expect(batchPassages(passages, 0, 10, 10, false)).toHaveLength(40);
});

it("asks again when an option or the feedback points at another option by place", async () => {
  const mcq = (options: string[], explanation: string) => ({
    kind: "mcq",
    stem: "Which quantity is a vector?",
    options,
    correct: 0,
    explanation,
    passageIds: ["p"],
  });
  for (const question of [
    mcq(["Velocity", "Speed", "Mass", "All of the above"], "Velocity has a direction."),
    mcq(["Velocità", "Rapidità", "Massa", "Nessuna delle precedenti"], "La velocità ha una direzione."),
    mcq(["Velocity", "Speed", "Mass", "Time"], "Option B is tempting because speed sounds similar."),
    mcq(["Velocità", "Rapidità", "Massa", "Tempo"], "La risposta C confonde massa e peso."),
  ]) {
    const db = fixture();
    const replies = [question, mcq(["Velocity", "Speed", "Mass", "Time"], "Speed has no direction, which is the usual mix-up.")];
    let calls = 0;
    const started = await startConfiguredQuiz(db, { planId: "plan", topicId: "topic", count: 1, types: ["mcq"] }, async () =>
      reply({ questions: [replies[Math.min(calls++, 1)]] }),
    ).catch(() => undefined);
    // The first reply fails the check, so the engine is asked again.
    expect(calls, question.explanation).toBeGreaterThan(1);
    expect(started?.questions[0]?.stem).toBe("Which quantity is a vector?");
    db.close();
  }
  // The answer to a question in the feedback is not an option, and a formula in the stem is not a given-away answer.
  const db = fixture();
  let calls = 0;
  await startConfiguredQuiz(db, { planId: "plan", topicId: "topic", count: 1, types: ["mcq"] }, async () => {
    calls++;
    return reply({ questions: [mcq(["Velocity", "Speed", "Mass", "Time"], "The answer is about direction: a vector has one.")] });
  });
  expect(calls).toBe(1);
  await startConfiguredQuiz(db, { planId: "plan", topicId: "topic", count: 1, types: ["completion"] }, async () => {
    calls++;
    return reply({
      questions: [
        {
          kind: "completion",
          stem: "For a $2\\pi$-periodic $f$ with $\\int f^2=20\\pi$ and $a_0=4$, the least squared error is {{1}}.",
          accepted: ["$2\\pi$", "2 pi"],
          explanation: "Subtract the energy of the first terms.",
          passageIds: ["p"],
        },
      ],
    });
  });
  expect(calls).toBe(2);
  db.close();
});

describe("the check of a quiz", () => {
  type Fault = { q: number; error: string; verdict: string; explanation: string };
  /** Builds a quiz of ten true-or-false questions as the job does, with `faults` as the check's reply. */
  async function build(faults: Fault[] | Error, change: Partial<ReturnType<typeof prepareQuiz>> = {}, writer = "claude") {
    const db = fixture();
    const snapshot = { ...prepareQuiz(db, { planId: "plan", topicId: "topic", count: 10, types: ["tf"] }), ...change };
    const asked: string[] = [];
    let written = 0;
    await generateQuiz(
      snapshot,
      async (input) => {
        if (isCheck(input)) {
          asked.push(`check ${(JSON.parse(input.prompt) as { questions: unknown[] }).questions.length} on ${input.selection.model} at ${input.selection.effort}`);
          if (faults instanceof Error) throw faults;
          return reply({ faults });
        }
        const { count, rejectedQuestions } = JSON.parse(input.prompt) as { count: number; rejectedQuestions?: string[] };
        asked.push(`write ${count}${rejectedQuestions ? `, not ${rejectedQuestions.join()}` : ""}`);
        return {
          ...reply({
            questions: Array.from({ length: count }, () => ({
              kind: "tf",
              stem: `Claim ${++written}`,
              explanation: "As written.",
              correct: true,
              passageIds: ["p"],
            })),
          }),
          provider: writer,
        };
      },
      undefined,
      undefined,
      8,
      2,
    );
    db.close();
    return { asked, questions: snapshot.questions };
  }
  const checker = { provider: "claude" as const, model: "strong-model", effort: "high" };

  it("replaces a struck question and corrects an explanation, on screen or not", async () => {
    const { asked, questions } = await build(
      [
        { q: 1, error: "The step is wrong.", verdict: "explanation", explanation: "Put right." },
        { q: 2, error: "The key is wrong.", verdict: "strike", explanation: "" },
        { q: 4, error: "The claim is true.", verdict: "strike", explanation: "" },
        { q: 5, error: "Fine after all.", verdict: "fine", explanation: "Ignored." },
        { q: 40, error: "No such question.", verdict: "strike", explanation: "" },
      ],
      { checker },
    );
    // The strongest engine reads all ten at the lowest effort, and the question that replaces the struck one is not read.
    expect(asked).toEqual(["write 2", "write 8", "check 10 on strong-model at low", "write 1, not Claim 4"]);
    // The first two were already on screen: the second stays, though the check would strike it.
    expect(questions.map((question) => question.stem)).toEqual([1, 2, 3, 5, 6, 7, 8, 9, 10, 11].map((n) => `Claim ${n}`));
    expect(questions[0]!.explanation).toBe("Put right.");
    expect(questions[3]!.explanation).toBe("As written.");
  });
  it("keeps no struck question, however many there are", async () => {
    const strike = (q: number) => ({ q, error: "The key is wrong.", verdict: "strike", explanation: "" });
    const { asked, questions } = await build([3, 4, 5, 6, 7].map(strike), { checker });
    expect(asked.slice(0, 3)).toEqual(["write 2", "write 8", "check 10 on strong-model at low"]);
    expect(questions.map((question) => question.stem)).toEqual([1, 2, 8, 9, 10, 11, 12, 13, 14, 15].map((n) => `Claim ${n}`));
  });
  it("corrects the explanation saved with an answer given before the check, and nothing else of it", async () => {
    const db = fixture();
    const input = { planId: "plan", topicId: "topic", count: 2, types: ["tf" as const] };
    const snapshot = prepareQuiz(db, input);
    await generateQuiz(snapshot, async () =>
      reply({ questions: ["A", "B"].map((stem) => ({ kind: "tf", stem, explanation: "As written.", correct: true, passageIds: ["p"] })) }),
    );
    const item = saveQuizSnapshot(db, input, snapshot);
    const started = startAttempt(db, "plan", item);
    const id = started.questions[0]!.id;
    const before = await gradeQuizQuestion(db, started.attemptId, id, "true");
    snapshot.questions.find((question) => question.id === id)!.explanation = "Put right.";
    saveQuizSnapshot(db, input, snapshot, item);
    expect(before.explanation).toBe("As written.");
    expect(checkedAnswer(db, started.attemptId, id)).toEqual({ ...before, explanation: "Put right." });
    db.close();
  });
  it("keeps the quiz as written when the check fails", async () => {
    const { asked, questions } = await build(new Error("offline"), { checker });
    expect(asked.filter((call) => call.startsWith("write"))).toEqual(["write 2", "write 8"]);
    expect(questions).toHaveLength(10);
  });
  it("runs only where the model file asks for it", async () => {
    expect((await build([], { checker: undefined })).asked).toEqual(["write 2", "write 8"]);
    // Claude ran out and another tool wrote the quiz.
    expect((await build([], { checker }, "codex")).asked).toEqual(["write 2", "write 8"]);
    const db = fixture();
    const writer = { provider: "claude" as const, model: "m" };
    expect(checkerFor(db, writer)?.provider).toBe("claude");
    expect(checkerFor(db, { ...writer, provider: "codex" })).toBeUndefined();
    // With a tool only for lessons there is no strongest one to ask, and the quiz is still written.
    db.prepare("DELETE FROM feature_engines").run();
    expect(checkerFor(db, writer)).toBeUndefined();
    db.close();
  });
});

it("puts a blank at the end of a completion written as a question", async () => {
  const db = fixture();
  let calls = 0;
  const quiz = await startConfiguredQuiz(db, { planId: "plan", topicId: "topic", count: 1, types: ["completion"] }, async () => {
    calls++;
    return reply({
      questions: [{ kind: "completion", stem: "What is $3^2$?", explanation: "Three threes.", accepted: ["9"], passageIds: ["p"] }],
    });
  });
  expect(calls).toBe(1);
  expect(quiz.questions[0]?.stem).toBe("What is $3^2$? {{1}}");
  db.close();
});

it("asks again when two matching pairs have the same right item", async () => {
  const matching = (right: string[]) => ({
    kind: "matching",
    stem: "Match each quantity with its unit.",
    explanation: "Each quantity has its own SI unit.",
    pairs: [
      ["Force", right[0]],
      ["Energy", right[1]],
      ["Power", right[2]],
    ],
    passageIds: ["p"],
  });
  const db = fixture();
  let calls = 0;
  const quiz = await startConfiguredQuiz(db, { planId: "plan", topicId: "topic", count: 1, types: ["matching"] }, async () =>
    reply({ questions: [calls++ === 0 ? matching(["newton", "Joule", "joule (also)"]) : matching(["newton", "joule", "watt"])] }),
  );
  // "Joule" and "joule (also)" are one item: Energy and Power could be swapped, so the engine is asked again.
  expect(calls).toBe(2);
  expect(quiz.questions[0]?.right?.slice().sort()).toEqual(["joule", "newton", "watt"]);
  // Brackets inside an item are part of it: $f(x)$ and $f(y)$ are two items.
  calls = 0;
  await startConfiguredQuiz(db, { planId: "plan", topicId: "topic", count: 1, types: ["matching"] }, async () =>
    reply({ questions: [(calls++, matching(["$f(x)$", "$f(y)$", "watt"]))] }),
  );
  expect(calls).toBe(1);
  // So are brackets after a space, when they stand in a formula.
  calls = 0;
  await startConfiguredQuiz(db, { planId: "plan", topicId: "topic", count: 1, types: ["matching"] }, async () =>
    reply({ questions: [(calls++, matching(["$2$", "$2 (x+1)$", "watt"]))] }),
  );
  expect(calls).toBe(1);
  // Two remarks that tell two items apart are part of them.
  calls = 0;
  await startConfiguredQuiz(db, { planId: "plan", topicId: "topic", count: 1, types: ["matching"] }, async () =>
    reply({ questions: [(calls++, matching(["present (indicative)", "present (subjunctive)", "watt"]))] }),
  );
  expect(calls).toBe(1);
  // Power and pressure: a capital in a formula makes another symbol.
  calls = 0;
  await startConfiguredQuiz(db, { planId: "plan", topicId: "topic", count: 1, types: ["matching"] }, async () =>
    reply({ questions: [(calls++, matching(["$P$", "$p$", "$E$"]))] }),
  );
  expect(calls).toBe(1);
  // Four such questions in one reply are more than a quiz may leave out, so the reply is asked for again.
  calls = 0;
  const four = await startConfiguredQuiz(db, { planId: "plan", topicId: "topic", count: 4, types: ["matching"] }, async () => {
    const right = calls++ === 0 ? ["newton", "joule", "joule"] : ["newton", "joule", "watt"];
    return reply({ questions: [1, 2, 3, 4].map((n) => ({ ...matching(right), stem: `Match ${n}` })) });
  });
  expect(calls).toBe(2);
  expect(four.questions.map((question) => new Set(question.right).size)).toEqual([3, 3, 3, 3]);
  db.close();
});

it("asks again when a field holds only a passage mark, which would leave it empty", async () => {
  const db = fixture();
  let calls = 0;
  await startConfiguredQuiz(db, { planId: "plan", topicId: "topic", count: 1, types: ["completion"] }, async () => {
    calls++;
    const accepted = calls === 1 ? ["[P1]"] : ["displacement"];
    const stem = calls === 2 ? "[P1]" : "Velocity is {{1}} per time.";
    return reply({ questions: [{ kind: "completion", stem, accepted, explanation: "By definition.", passageIds: ["p"] }] });
  });
  expect(calls).toBe(3);
  db.close();
});

it("accepts a citation only of a passage the batch was sent, and sends a replacement the whole topic", async () => {
  const db = fixture();
  const snapshot = () => ({
    ...prepareQuiz(db, { planId: "plan", topicId: "topic", count: 10, types: ["tf"] }),
    passages: Array.from({ length: 40 }, (_, i) => ({ id: `id-${i + 1}`, text: `Passage ${i + 1}` })),
  });
  const sent: string[][] = [];
  let calls = 0;
  const run: Parameters<typeof generateQuiz>[1] = async (input) => {
    const data = JSON.parse(input.prompt.split("\n")[0]!) as { count: number; passages: Array<{ id: string }> };
    sent.push(data.passages.map((row) => row.id));
    // The first reply cites a passage of the topic that this batch was not sent.
    const cited = calls++ === 0 ? "P40" : data.passages[0]!.id;
    return reply({
      questions: Array.from({ length: data.count }, (_, i) => ({
        kind: "tf",
        stem: `Claim ${calls}-${i}`,
        explanation: "Because.",
        correct: true,
        passageIds: [cited],
      })),
    });
  };
  const quiz = snapshot();
  await generateQuiz(quiz, run, undefined, undefined, 5);
  expect(sent[0]).not.toContain("P40");
  expect(quiz.questions).toHaveLength(10);
  expect(calls).toBe(3);
  expect(quiz.questions[0]!.sourceIds).toEqual(["id-1"]);
  // Saved exercises in the quiz say nothing of the passages covered: the questions to write still span them all.
  sent.length = 0;
  const saved = Array.from({ length: 5 }, (_, i) => ({
    id: `saved-${i}`,
    sourceId: `exercise-${i}`,
    stem: `Exercise ${i}`,
    explanation: "Worked.",
    grade: { kind: "open" as const, answer: "", reference: "Worked." },
  }));
  await generateQuiz({ ...snapshot(), questions: saved }, run, undefined, undefined, 3);
  expect([sent[0]![0], sent.at(-1)!.at(-1)]).toEqual(["P1", "P40"]);
  // A diagnostic's replacement stands after questions on other topics: they say nothing of what this topic has covered.
  sent.length = 0;
  const replacement = { ...snapshot(), questions: quiz.questions.slice(0, 9), wholeTopic: true };
  await generateQuiz(replacement, run);
  expect(sent[0]).toHaveLength(40);
  db.close();
});

it("asks again when two options are the same once their passage marks are gone", async () => {
  const mcq = (options: string[]) => ({
    kind: "mcq",
    stem: "Which quantity is a vector?",
    explanation: "Velocity has a direction.",
    options,
    correct: 0,
    passageIds: ["p"],
  });
  const db = fixture();
  let calls = 0;
  await startConfiguredQuiz(db, { planId: "plan", topicId: "topic", count: 1, types: ["mcq"] }, async () =>
    reply({ questions: [calls++ === 0 ? mcq(["Velocity [P1]", "Velocity [P2]", "Mass", "Time"]) : mcq(["Velocity", "Speed", "Mass", "Time"])] }),
  );
  expect(calls).toBe(2);
  // A capital in a formula makes another symbol, so these are four options.
  calls = 0;
  await startConfiguredQuiz(db, { planId: "plan", topicId: "topic", count: 1, types: ["mcq"] }, async () =>
    reply({ questions: [(calls++, mcq(["$P$", "$p$", "$E$", "$e$"]))] }),
  );
  expect(calls).toBe(1);
  db.close();
});

it("leaves out a blank whose answer is in its stem and asks for another, but keeps one after three", async () => {
  const blank = (stem: string) => ({
    kind: "completion",
    stem,
    accepted: ["velocity"],
    explanation: "Velocity has a direction.",
    passageIds: ["p"],
  });
  // The answer stands inside another word before it stands alone.
  const given = blank("Hypervelocity is a high velocity, and displacement per time is {{1}}.");
  const db = fixture();
  const asked: number[] = [];
  const quiz = await startConfiguredQuiz(db, { planId: "plan", topicId: "topic", count: 2, types: ["completion"] }, async (input) => {
    const count = (JSON.parse(input.prompt) as { count: number }).count;
    asked.push(count);
    return reply({ questions: asked.length === 1 ? [given, blank("Displacement per time is {{1}}.")] : [blank("A vector rate of change of position is {{1}}.")] });
  });
  // The first call's giveaway is left out, and the second asks for that one question again, not for a rewritten batch.
  expect(asked).toEqual([2, 1]);
  expect(quiz.questions.map((question) => question.stem)).toEqual([
    "Displacement per time is {{1}}.",
    "A vector rate of change of position is {{1}}.",
  ]);
  // A model that gives every answer away still ends: after three drops the blanks are kept.
  let calls = 0;
  const stubborn = await startConfiguredQuiz(db, { planId: "plan", topicId: "topic", count: 1, types: ["completion"] }, async () => {
    calls++;
    return reply({ questions: [blank(`Velocity ${calls}, the displacement per time, is called {{1}}.`)] });
  });
  expect(calls).toBe(4);
  expect(stubborn.questions).toHaveLength(1);
  db.close();
});

it("marks a quiz written without the plan's sources as general knowledge", async () => {
  const db = fixture();
  const ask = { planId: "plan", topicId: "topic", count: 10, types: ["tf" as const] };
  const sourced = await startConfiguredQuiz(db, ask, tfRun);
  expect(readQuiz(db, sourced.attemptId).general).toBeUndefined();
  db.prepare("DELETE FROM topic_passages").run();
  const general = await startConfiguredQuiz(db, ask, async () =>
    reply({
      questions: Array.from({ length: 10 }, (_, i) => ({
        kind: "tf",
        stem: `Statement ${i}`,
        explanation: "Known background.",
        passageIds: [],
        correct: true,
      })),
    }),
  );
  expect(readQuiz(db, general.attemptId).general).toBe(true);
  db.close();
});

it.each([
  ["antigravity", "low"],
  // The model file gives the lowest effort for a quiz to Antigravity and Claude: Codex keeps the lesson's level.
  ["claude", "low"],
  ["codex", "medium"],
])("writes every batch on %s at effort %s", async (provider, expected) => {
  rememberModels(provider, [{ id: "model-A", efforts: [{ id: "low" }, { id: "medium" }] }]);
  const db = fixture();
  const snapshot = prepareQuiz(db, { planId: "plan", topicId: "topic", count: 10, types: ["tf" as const] });
  snapshot.selection = { provider: provider as ProviderId, model: "model-A", effort: "medium" };
  const efforts: Array<string | undefined> = [];
  await generateQuiz(snapshot, async (turn) => {
    efforts.push(turn.selection.effort);
    return tfRun(turn);
  });
  expect(efforts.length).toBeGreaterThan(0);
  expect(new Set(efforts)).toEqual(new Set([expected]));
  // The snapshot keeps the engine as it was chosen, so a retry and the saved quiz record the student's selection.
  expect(snapshot.selection.effort).toBe("medium");
  forgetModels();
  db.close();
});

it("retains each batch model after retrying with another engine", async () => {
  const db = fixture(); const input = { planId: "plan", topicId: "topic", count: 20, types: ["tf" as const] };
  const snapshot = prepareQuiz(db, input);
  // A quiz never asks more than ten; a longer build (a diagnostic's replacement) still checkpoints each batch.
  snapshot.config.count = 20;
  await expect(generateQuiz(snapshot, async (turn) => ({ ...(await tfRun(turn)), model: "model-A" }), undefined, () => { throw new Error("interrupted"); })).rejects.toThrow("interrupted");
  expect(snapshot.questions).toHaveLength(10);
  snapshot.selection = { provider: "claude", model: "model-B" };
  await generateQuiz(snapshot, async (turn) => ({ ...(await tfRun(turn)), model: "model-B" }));
  const id = saveQuizSnapshot(db, input, snapshot);
  const row = db.prepare("SELECT body_json, engine_provider, model_id FROM items WHERE id = ?").get(id) as { body_json: string; engine_provider: string | null; model_id: string | null };
  expect(JSON.parse(row.body_json).questions.map((q: { generatedBy: { model: string } }) => q.generatedBy.model)).toEqual([...Array(10).fill("model-A"), ...Array(10).fill("model-B")]);
  expect(row.engine_provider).toBeNull(); expect(row.model_id).toBeNull(); db.close();
});

it("never asks again a question the student marked wrong", async () => {
  const db = fixture();
  const ask = { planId: "plan", topicId: "topic", types: ["tf" as const] };
  const first = await startConfiguredQuiz(db, ask, tfRun);
  flagTarget(db, "exercise", first.questions[3]!.id, "wrong-question");
  const prompts: string[] = [];
  await startConfiguredQuiz(db, ask, async (input) => {
    prompts.push(input.prompt);
    return reply({
      questions: Array.from({ length: 10 }, (_, i) => ({
        kind: "tf",
        // The model repeats the rejected stem once; that batch is refused and asked again.
        stem: prompts.length === 1 && i === 0 ? "Statement 3" : `Fresh ${i}`,
        explanation: "Velocity describes displacement per time.",
        passageIds: ["p"],
        correct: true,
      })),
    });
  });
  expect(
    (JSON.parse(prompts[0]!) as { rejectedQuestions?: string[] }).rejectedQuestions,
  ).toEqual(["Statement 3"]);
  expect(prompts.length).toBeGreaterThan(1);
  db.close();
});
