import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../db/connection";
import { acknowledgeProviders, closeFunnel, configureDisclosure, runTurn, setScratch, type TurnInput } from "../engine/funnel";
import { selectionFor } from "../engine/selection";
import { createRunner } from "../jobs/runner";
import { createPlan } from "../plans/create";
import { readingOrder } from "../sources/smartbook";
import { sourceImports } from "../sources/test-import";
import { tempDir } from "../test-temp";
import { saveQuiz, startAttempt } from "./attempt";
import { generateQuiz, prepareQuiz, QUIZ_BATCH, QUIZ_CHECKED_BATCH, QUIZ_FIRST_BATCH } from "./configuredQuiz";
import { enqueueExercises, registerExerciseJobs } from "./exerciseJobs";
import { gradeQuizQuestion } from "./quizGrading";
import { enqueueSimulation, gradeSimulationAnswer, registerSimulationJobs } from "./simulation";
import { uuidv7 } from "../../shared/ids";

/**
 * Runs the practice features the way the app does, for measuring their quality outside the app. It spends subscription
 * usage, so it runs only with PYXIS_LIVE_PRACTICE_EVAL=1:
 *
 *   PYXIS_LIVE_PRACTICE_EVAL=1 PYXIS_EVAL_TASK=<quiz|exercises|simulation|grade> \
 *   PYXIS_EVAL_MATERIAL=<folder with source.md and meta.json> PYXIS_EVAL_ENGINE=claude/claude-sonnet-5-5/medium \
 *   PYXIS_EVAL_OUT=<folder> npm test -- src/core/study/practiceEval.live.test.ts
 *
 * The chapter is imported as a Markdown source and its passages are split, in reading order, into PYXIS_EVAL_TOPICS
 * topics (4 by default) of one plan. `quiz` builds a ten-question quiz across the plan in the app's batches; `exercises`
 * writes the worked exercises of the first and third topics; `simulation` builds the generic 20-question exam.
 * `grade` reads PYXIS_EVAL_ANSWERS, a JSON list of { id, grader: "quiz" | "simulation", language, question, reference,
 * rubric?, answer }, and grades each answer once with the app's grader; the material is not used. Every call's time
 * and tokens go to stats.json, the outputs to output.json.
 */
const live = process.env["PYXIS_LIVE_PRACTICE_EVAL"] === "1";

const FEATURES = ["default", "chat", "plan", "map", "lesson", "cards", "grading", "solve"];

type Meta = { id: string; title: string; subject: string; language: "it" | "en" };

type CallRecord = {
  stage: string;
  ms: number;
  firstDeltaMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  effort: string | null;
  retry: boolean;
  error: string | null;
};

/** Wraps the engine call so every request, reply, time and token count is recorded under the current stage. */
function recorder() {
  const calls: CallRecord[] = [];
  const prompts: Array<{ stage: string; system: string; prompt: string; reply: string | null }> = [];
  const state = { stage: "setup" };
  const run = (async (input: TurnInput) => {
    const prompt = { stage: state.stage, system: input.system ?? "", prompt: input.prompt, reply: null as string | null };
    prompts.push(prompt);
    const started = Date.now();
    let firstDeltaMs: number | null = null;
    const base = {
      stage: state.stage,
      effort: input.selection.effort ?? null,
      // A repair round after the shape check refused the reply says so in its request.
      retry: /failed validation/.test(`${input.prompt} ${input.conversation?.followUp ?? ""}`),
    };
    try {
      const result = await runTurn({
        ...input,
        onDelta: (text: string) => {
          firstDeltaMs ??= Date.now() - started;
          input.onDelta?.(text);
        },
      });
      prompt.reply = result.text;
      calls.push({
        ...base,
        ms: Date.now() - started,
        firstDeltaMs,
        inputTokens: result.inputTokens ?? null,
        outputTokens: result.outputTokens ?? null,
        cacheReadTokens: result.cacheReadTokens ?? null,
        cacheWriteTokens: result.cacheWriteTokens ?? null,
        error: null,
      });
      return result;
    } catch (err) {
      calls.push({
        ...base,
        ms: Date.now() - started,
        firstDeltaMs,
        inputTokens: null,
        outputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        error: (err instanceof Error ? `${err.name}: ${err.message}` : String(err)).slice(0, 1000),
      });
      throw err;
    }
  }) as typeof runTurn;
  return { calls, prompts, state, run };
}

async function settled(db: ReturnType<typeof openDatabase>, jobId: string) {
  await expect
    .poll(() => (db.prepare("SELECT state, error FROM jobs WHERE id = ?").get(jobId) as { state: string }).state, {
      timeout: 60 * 60_000,
      interval: 500,
    })
    .toMatch(/^(succeeded|failed|cancelled)$/);
  return db.prepare("SELECT state, error, params_json FROM jobs WHERE id = ?").get(jobId) as {
    state: string;
    error: string | null;
    params_json: string;
  };
}

describe.skipIf(!live)("practice evaluation, live", () => {
  it("runs one practice feature and records every call", { timeout: 120 * 60_000 }, async () => {
    const task = process.env["PYXIS_EVAL_TASK"] ?? "";
    const out = process.env["PYXIS_EVAL_OUT"]!;
    const engine = process.env["PYXIS_EVAL_ENGINE"]!;
    if (!["quiz", "exercises", "simulation", "grade"].includes(task)) throw new Error("PYXIS_EVAL_TASK is quiz, exercises, simulation or grade");
    if (!out || !engine) throw new Error("PYXIS_EVAL_ENGINE and PYXIS_EVAL_OUT are required");
    const [provider, model, effort] = engine.split("/");
    if (!provider || !model) throw new Error("PYXIS_EVAL_ENGINE is provider/model/effort");
    mkdirSync(out, { recursive: true });
    setScratch(tempDir("pyxis-eval-scratch-"));

    const db = openDatabase(":memory:");
    const pinned = JSON.stringify({ provider, model, ...(effort ? { effort } : {}) });
    const engines = db.prepare("INSERT INTO feature_engines (feature, selection_json, updated_at) VALUES (?, ?, 1)");
    for (const feature of FEATURES) engines.run(feature, pinned);
    // The plan task's engine is the strongest one, which reads a quiz again: PYXIS_EVAL_STRONG names its model.
    const strong = process.env["PYXIS_EVAL_STRONG"];
    if (strong) db.prepare("UPDATE feature_engines SET selection_json = ? WHERE feature = 'plan'").run(JSON.stringify({ provider, model: strong, effort: "high" }));
    configureDisclosure(db);
    acknowledgeProviders([provider]);
    const rec = recorder();
    const started = Date.now();
    let output: unknown = null;
    const errors: string[] = [];
    try {
      if (task === "grade") {
        const answers = JSON.parse(readFileSync(process.env["PYXIS_EVAL_ANSWERS"]!, "utf8")) as Array<{
          id: string;
          grader: "quiz" | "simulation";
          language: string;
          question: string;
          reference: string;
          rubric?: string[];
          answer: string;
        }>;
        const { planId } = createPlan(db, { title: "Grading", sourceIds: [], language: "it", tree: [] });
        const graded: unknown[] = [];
        for (const item of answers) {
          rec.state.stage = item.id;
          const t0 = Date.now();
          try {
            if (item.grader === "quiz") {
              const questionId = uuidv7();
              const itemId = saveQuiz(db, planId, [
                {
                  id: questionId,
                  stem: item.question,
                  explanation: "",
                  grade: { kind: "open", answer: "", reference: item.reference, ...(item.rubric ? { rubric: item.rubric } : {}) },
                },
              ]);
              const { attemptId } = startAttempt(db, planId, itemId);
              const checked = await gradeQuizQuestion(db, attemptId, questionId, item.answer, rec.run);
              graded.push({ id: item.id, score: checked.score, feedback: checked.explanation, ms: Date.now() - t0 });
            } else {
              const grade = await gradeSimulationAnswer(
                { id: item.id, stem: item.question, answer: { kind: "completion", accepted: [[item.reference]] } },
                item.answer,
                item.language,
                selectionFor(db, "grading"),
                rec.run,
              );
              graded.push({ id: item.id, score: grade.score, feedback: grade.feedback, missed: grade.missed, ms: Date.now() - t0 });
            }
          } catch (err) {
            errors.push(`${item.id}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
        output = graded;
      } else {
        const material = process.env["PYXIS_EVAL_MATERIAL"]!;
        const meta = JSON.parse(readFileSync(join(material, "meta.json"), "utf8")) as Meta;
        const source = readFileSync(join(material, "source.md"), "utf8");
        const { sourceId } = await sourceImports(db, tempDir("pyxis-eval-workspace-")).data(
          new TextEncoder().encode(source),
          ".md",
          meta.title,
        );
        const passageIds = db
          .prepare(`SELECT id FROM passages WHERE source_id = ? ORDER BY ${readingOrder()}`)
          .pluck()
          .all(sourceId) as string[];
        const topicCount = Math.max(1, Math.min(passageIds.length, Number(process.env["PYXIS_EVAL_TOPICS"] ?? 4)));
        const tree = Array.from({ length: topicCount }, (_, i) => ({
          title: `${meta.title} (${i + 1}/${topicCount})`,
          summary: "",
          subtopics: [],
          passageIds: passageIds.slice(
            Math.floor((i * passageIds.length) / topicCount),
            Math.floor(((i + 1) * passageIds.length) / topicCount),
          ),
        }));
        const { planId } = createPlan(db, {
          title: meta.subject,
          subject: meta.subject,
          sourceIds: [sourceId],
          language: meta.language,
          tree,
        });
        const topics = db.prepare("SELECT id FROM topics WHERE plan_id = ? ORDER BY position").pluck().all(planId) as string[];
        const runner = createRunner(db, () => {});
        if (task === "quiz") {
          rec.state.stage = "quiz";
          const snapshot = prepareQuiz(db, { planId, scope: "plan" });
          const batches: number[] = [];
          await generateQuiz(snapshot, rec.run, undefined, () => batches.push(Date.now() - started), snapshot.checker ? QUIZ_CHECKED_BATCH : QUIZ_BATCH, QUIZ_FIRST_BATCH);
          output = { passages: snapshot.passages.length, batchesReadyMs: batches, questions: snapshot.questions };
        } else if (task === "exercises") {
          registerExerciseJobs(db, runner, rec.run);
          const written: unknown[] = [];
          for (const index of [0, 2].filter((i) => i < topics.length)) {
            rec.state.stage = `topic ${index + 1}`;
            enqueueExercises(db, runner, { planId, topicId: topics[index]! });
            const job = db
              .prepare("SELECT id FROM jobs WHERE kind = 'exercise-build' ORDER BY created_at DESC, rowid DESC LIMIT 1")
              .pluck()
              .get() as string;
            const done = await settled(db, job);
            if (done.state !== "succeeded") errors.push(`${rec.state.stage}: ${done.error}`);
            const rows = db
              .prepare("SELECT prompt, answer, locator_json FROM exercises WHERE json_extract(locator_json, '$.topicId') = ?")
              .all(topics[index]) as Array<{ prompt: string; answer: string; locator_json: string }>;
            written.push({
              topic: index + 1,
              exercises: rows.map((row) => ({ statement: row.prompt, finalAnswer: row.answer, ...JSON.parse(row.locator_json) })),
            });
          }
          output = written;
        } else {
          registerSimulationJobs(db, runner, rec.run);
          rec.state.stage = "simulation";
          const queued = enqueueSimulation(db, planId, 90);
          if (!("jobId" in queued)) throw new Error("expected a build job");
          const done = await settled(db, queued.jobId);
          if (done.state !== "succeeded") errors.push(`simulation: ${done.error}`);
          const params = JSON.parse(done.params_json) as { questions: Array<{ stem: string; topicId?: string; passageIds?: string[]; answer: { accepted: string[][] } }> };
          output = params.questions.map((question) => ({
            topic: question.topicId ? topics.indexOf(question.topicId) + 1 : null,
            stem: question.stem,
            reference: question.answer.accepted[0]?.[0] ?? "",
            passageIds: question.passageIds,
          }));
        }
      }
    } catch (err) {
      errors.push(err instanceof Error ? `${err.name}: ${err.message}` : String(err));
    } finally {
      const sum = (key: "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "ms") =>
        rec.calls.reduce((total, call) => total + (call[key] ?? 0), 0);
      const stats = {
        task,
        engine: { provider, model, effort: effort ?? null },
        totals: {
          wallMs: Date.now() - started,
          callMs: sum("ms"),
          calls: rec.calls.length,
          failedCalls: rec.calls.filter((call) => call.error).length,
          retries: rec.calls.filter((call) => call.retry).length,
          inputTokens: sum("inputTokens"),
          outputTokens: sum("outputTokens"),
          cacheReadTokens: sum("cacheReadTokens"),
          cacheWriteTokens: sum("cacheWriteTokens"),
        },
        errors,
        calls: rec.calls,
        at: new Date().toISOString(),
      };
      writeFileSync(join(out, "output.json"), JSON.stringify(output, null, 2));
      writeFileSync(join(out, "stats.json"), JSON.stringify(stats, null, 2));
      writeFileSync(join(out, "prompts.json"), JSON.stringify(rec.prompts, null, 2));
      console.log(JSON.stringify({ task, out, ...stats.totals, errors: errors.length }));
      closeFunnel();
      db.close();
    }
    expect(errors).toEqual([]);
  });
});
