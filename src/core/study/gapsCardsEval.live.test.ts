import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../db/connection";
import {
  acknowledgeProviders,
  closeFunnel,
  configureDisclosure,
  runTurn,
  setScratch,
  type EngineResult,
  type TurnInput,
} from "../engine/funnel";
import type { JobSpec, Runner } from "../jobs/runner";
import { createPlan } from "../plans/create";
import { readingOrder } from "../sources/smartbook";
import { sourceImports } from "../sources/test-import";
import { tempDir } from "../test-temp";
import { generateTopicCards } from "./cardsFromBook";
import { proposeCards } from "./cardsFromText";
import { proposeSubjectCards } from "./cardsForSubject";
import { buildGapDrill } from "./gapDrill";
import { registerGapInsightJobs } from "./gapInsight";
import { insertGap, assignAnswers } from "./gapRows";

/**
 * Runs the mistake features (the analysis of a student's wrong answers, the explanation and the drill) or the flashcard
 * features (a topic's deck, cards for a subject, cards from a piece of text) on one chapter, the way the app does, for
 * measuring them outside the app. It spends subscription usage, so it runs only with PYXIS_LIVE_GAPS_CARDS_EVAL=1:
 *
 *   PYXIS_LIVE_GAPS_CARDS_EVAL=1 PYXIS_EVAL_MODE=gaps|cards PYXIS_EVAL_MATERIAL=<folder with source.md and meta.json> \
 *   PYXIS_EVAL_ENGINE=claude/claude-sonnet-5-5/medium PYXIS_EVAL_OUT=<folder> [PYXIS_EVAL_CASES=<cases.json>] \
 *   npm test -- src/core/study/gapsCardsEval.live.test.ts
 *
 * The chapter is imported as a Markdown source and becomes one topic of a new plan. In `gaps` mode every case of the
 * cases file is one graded quiz the student got wrong: its questions and answers are saved as a submitted attempt with
 * an open gap, then the gap analysis job and the drill builder run on it. A case is
 * `{ id, questions: [{ kind: "mcq" | "tf" | "completion" | "open", stem, options?, correct?, reference?, explanation,
 * pick, score? }] }`. In `cards` mode the topic's deck is built, then ten cards are asked for the topic, then cards for
 * the middle of the chapter as pasted text. With PYXIS_EVAL_FOCUS set (empty for none) it makes only PYXIS_EVAL_COUNT
 * cards on that focus from the whole subject, as the new-flashcard form does, for a subject that already has the fronts
 * listed in the JSON file PYXIS_EVAL_HAVE. Every call's time and tokens go to stats.json, the outputs to outputs.json.
 */
const live = process.env["PYXIS_LIVE_GAPS_CARDS_EVAL"] === "1";

const FEATURES = ["default", "chat", "plan", "map", "lesson", "cards", "grading", "solve"];

type Meta = { id: string; title: string; subject: string; language: "it" | "en" };

type CaseQuestion = {
  kind: "mcq" | "tf" | "completion" | "open";
  stem: string;
  options?: string[];
  correct?: number | boolean | string;
  reference?: string;
  explanation: string;
  pick: unknown;
  score?: number;
};
type Case = { id: string; questions: CaseQuestion[] };

type CallRecord = {
  stage: string;
  /** When the call started, in ms from the start of the run, so calls made at the same time can be told apart. */
  startMs: number;
  /** The start of the system text, which names the call (the drill's questions carry the quiz prompt first). */
  system: string;
  ms: number;
  firstDeltaMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  model: string | null;
  error: string | null;
};

/** Wraps the engine call so every request, reply, time and token count is recorded under the current stage. */
function recorder() {
  const origin = Date.now();
  const calls: CallRecord[] = [];
  const prompts: Array<{ stage: string; system: string; prompt: string; reply: string | null }> = [];
  const state = { stage: "setup" };
  const run = (async (input: TurnInput) => {
    const stage = state.stage;
    const prompt = { stage, system: input.system ?? "", prompt: input.prompt, reply: null as string | null };
    prompts.push(prompt);
    const started = Date.now();
    let firstDeltaMs: number | null = null;
    const record = (result: EngineResult | null, error: string | null): CallRecord => ({
      stage,
      startMs: started - origin,
      system: (input.system ?? "").includes("targeted drill") ? "drill questions" : (input.system ?? "").slice(0, 60),
      ms: Date.now() - started,
      firstDeltaMs,
      inputTokens: result?.inputTokens ?? null,
      outputTokens: result?.outputTokens ?? null,
      cacheReadTokens: result?.cacheReadTokens ?? null,
      cacheWriteTokens: result?.cacheWriteTokens ?? null,
      model: result?.model ?? null,
      error,
    });
    try {
      const result = await runTurn({
        ...input,
        onDelta: (text: string) => {
          firstDeltaMs ??= Date.now() - started;
          input.onDelta?.(text);
        },
      });
      prompt.reply = result.text;
      calls.push(record(result, null));
      return result;
    } catch (err) {
      const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      calls.push(record(null, text.slice(0, 1000)));
      throw err;
    }
  }) as typeof runTurn;
  return { calls, prompts, state, run };
}

const words = (value: string) =>
  new Set(
    value
      .toLowerCase()
      .normalize("NFD")
      .replace(/\p{M}/gu, "")
      .match(/[\p{L}\p{N}]{4,}/gu) ?? [],
  );

/** The two passages sharing the most words with a question, as the quiz that asked it would have cited. */
function citedPassages(question: CaseQuestion, passages: Array<{ id: string; text: string }>): string[] {
  const wanted = words(`${question.stem} ${question.reference ?? ""} ${question.explanation}`);
  return passages
    .map((row) => ({ id: row.id, score: [...words(row.text)].filter((word) => wanted.has(word)).length }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 2)
    .map((row) => row.id);
}

/** A question as a saved quiz stores it, and the result grading stored for the student's pick. */
function stored(question: CaseQuestion, id: string, sourceIds: string[]) {
  const expected =
    question.kind === "mcq"
      ? (question.options?.[Number(question.correct)] ?? "")
      : question.kind === "tf"
        ? String(Boolean(question.correct))
        : question.kind === "open"
          ? (question.reference ?? "")
          : String(question.correct ?? "");
  const pick =
    question.kind === "mcq" && typeof question.pick === "number"
      ? String(question.pick)
      : question.kind === "tf" && typeof question.pick === "boolean"
        ? String(question.pick)
        : question.pick;
  return {
    body: {
      id,
      stem: question.stem,
      sourceIds,
      ...(question.options ? { options: question.options } : {}),
      answer: { kind: question.kind },
    },
    pick,
    result: { id, score: question.score ?? 0, expected, explanation: question.explanation },
  };
}

/** A runner that only keeps what is registered, so a job's step can be run directly. */
function capture() {
  const specs = new Map<string, JobSpec>();
  return { specs, runner: { register: (kind: string, spec: JobSpec) => specs.set(kind, spec) } as unknown as Runner };
}

describe.skipIf(!live)("mistakes and flashcards evaluation, live", () => {
  it("runs the features on one chapter and records every call", { timeout: 120 * 60_000 }, async () => {
    const material = process.env["PYXIS_EVAL_MATERIAL"]!;
    const out = process.env["PYXIS_EVAL_OUT"]!;
    const engine = process.env["PYXIS_EVAL_ENGINE"]!;
    const mode = process.env["PYXIS_EVAL_MODE"];
    if (!material || !out || !engine || (mode !== "gaps" && mode !== "cards"))
      throw new Error("PYXIS_EVAL_MATERIAL, PYXIS_EVAL_ENGINE, PYXIS_EVAL_OUT and PYXIS_EVAL_MODE (gaps or cards) are required");
    const [provider, model, effort] = engine.split("/");
    if (!provider || !model) throw new Error("PYXIS_EVAL_ENGINE is provider/model/effort");
    const meta = JSON.parse(readFileSync(join(material, "meta.json"), "utf8")) as Meta;
    const source = readFileSync(join(material, "source.md"), "utf8");
    mkdirSync(out, { recursive: true });
    setScratch(tempDir("pyxis-eval-scratch-"));

    const db = openDatabase(":memory:");
    const pinned = JSON.stringify({ provider, model, ...(effort ? { effort } : {}) });
    const engines = db.prepare("INSERT INTO feature_engines (feature, selection_json, updated_at) VALUES (?, ?, 1)");
    for (const feature of FEATURES) engines.run(feature, pinned);
    configureDisclosure(db);
    acknowledgeProviders([provider]);

    const { sourceId } = await sourceImports(db, tempDir("pyxis-eval-workspace-")).data(
      new TextEncoder().encode(source),
      ".md",
      meta.title,
    );
    const passages = db
      .prepare(`SELECT id, text FROM passages WHERE source_id = ? ORDER BY ${readingOrder()}`)
      .all(sourceId) as Array<{ id: string; text: string }>;
    const { planId } = createPlan(db, {
      title: meta.subject,
      subject: meta.subject,
      sourceIds: [sourceId],
      language: meta.language,
      tree: [{ title: meta.title, summary: "", subtopics: [], passageIds: passages.map((row) => row.id) }],
    });
    const topicId = db.prepare("SELECT id FROM topics WHERE plan_id = ?").pluck().get(planId) as string;
    const subjectId = db.prepare("SELECT subject_id FROM plans WHERE id = ?").pluck().get(planId) as string;

    const rec = recorder();
    const outputs: Record<string, unknown> = { material: meta.id, passages: passages.length };
    const errors: string[] = [];
    const step = async (stage: string, work: () => Promise<unknown>) => {
      rec.state.stage = stage;
      try {
        return await work();
      } catch (err) {
        errors.push(`${stage}: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
        return undefined;
      }
    };

    try {
      if (mode === "gaps") {
        const cases = JSON.parse(readFileSync(process.env["PYXIS_EVAL_CASES"]!, "utf8")) as Case[];
        const { specs, runner } = capture();
        registerGapInsightJobs(db, runner, rec.run, async () => null);
        const insight = specs.get("gap-insight")!;
        const results: unknown[] = [];
        for (const [index, item] of cases.entries()) {
          const now = Date.now();
          const questions = item.questions.map((question, i) =>
            stored(question, `${item.id}-q${i + 1}`, citedPassages(question, passages)),
          );
          const itemId = `quiz-${index}`;
          const attemptId = `attempt-${index}`;
          db.prepare(
            "INSERT INTO items (id, plan_id, topic_id, kind, body_json, grounding, created_at) VALUES (?, ?, ?, 'quiz', ?, 'sources', ?)",
          ).run(
            itemId,
            planId,
            topicId,
            JSON.stringify({ config: { count: questions.length, types: ["mcq"], feedback: true }, complete: true, questions: questions.map((q) => q.body) }),
            now - 60_000,
          );
          db.prepare("INSERT INTO attempts (id, plan_id, item_id, started_at, submitted_at) VALUES (?, ?, ?, ?, ?)").run(
            attemptId,
            planId,
            itemId,
            now - 60_000,
            now - 1000,
          );
          db.prepare("INSERT INTO attempt_answers (id, attempt_id, payload_json, created_at) VALUES (?, ?, ?, ?)").run(
            `answers-${index}`,
            attemptId,
            JSON.stringify({
              score: 0,
              picks: Object.fromEntries(questions.map((q) => [q.body.id, q.pick])),
              results: questions.map((q) => q.result),
            }),
            now - 1000,
          );
          // Earlier cases' gaps are closed, so each case reads only its own answers.
          db.prepare("UPDATE gaps SET closed_at = ? WHERE topic_id = ? AND closed_at IS NULL").run(now - 2000, topicId);
          const gapId = insertGap(db, { planId, topicId, openedAt: now - 1000, origin: "answers" });
          assignAnswers(
            db,
            gapId,
            attemptId,
            questions.map((q) => q.body.id),
          );
          let insightParams: Record<string, unknown> = {
            planId,
            topicId,
            attemptId,
            selection: JSON.parse(pinned),
          };
          await step(`${item.id} insight`, () =>
            insight.steps[0]!.run({
              params: insightParams,
              signal: new AbortController().signal,
              setParams: (next: unknown) => (insightParams = next as Record<string, unknown>),
              progress: () => {},
            } as never),
          );
          const gap = db.prepare("SELECT id, misconception, severity FROM gaps WHERE id = ?").get(gapId) as {
            id: string;
            misconception: string | null;
            severity: string | null;
          };
          let drill: unknown = null;
          const attempt = (await step(`${item.id} drill`, () =>
            buildGapDrill(db, { planId, topicId, gapId }, rec.run),
          )) as string | undefined;
          if (attempt) {
            const body = db
              .prepare("SELECT i.body_json FROM attempts a JOIN items i ON i.id = a.item_id WHERE a.id = ?")
              .pluck()
              .get(attempt) as string;
            const parsed = JSON.parse(body) as { explanation?: string; questions: unknown[] };
            drill = { explanation: parsed.explanation ?? null, questions: parsed.questions };
          }
          results.push({ id: item.id, misconception: gap.misconception, severity: gap.severity, drill });
        }
        outputs["cases"] = results;
      } else if (process.env["PYXIS_EVAL_FOCUS"] !== undefined) {
        const focus = process.env["PYXIS_EVAL_FOCUS"] || undefined;
        const count = Number(process.env["PYXIS_EVAL_COUNT"] ?? 15);
        const have = process.env["PYXIS_EVAL_HAVE"];
        const add = db.prepare("INSERT INTO cards (id, subject_id, front, back, created_at) VALUES (?, ?, ?, '…', 1)");
        if (have) (JSON.parse(readFileSync(have, "utf8")) as string[]).forEach((front, i) => add.run(`have-${i}`, subjectId, front));
        const subject = (await step("subject", () => proposeSubjectCards(db, { subjectId, focus, count }, rec.run))) as
          | { cards: unknown[] }
          | undefined;
        outputs["subject"] = subject?.cards ?? null;
      } else {
        await step("deck", () => generateTopicCards(db, { planId, topicId }, rec.run));
        outputs["deck"] = db
          .prepare("SELECT front, back, passage_id AS passageId FROM cards WHERE topic_id = ? AND removed = 0 ORDER BY created_at, rowid")
          .all(topicId);
        outputs["deckSkipped"] = db.prepare("SELECT value_json FROM settings WHERE key = ?").pluck().get(`cards.noFacts.${topicId}`) ?? null;
        const subject = (await step("subject", () =>
          proposeSubjectCards(db, { subjectId, planId, topicId, count: 10 }, rec.run),
        )) as { cards: unknown[] } | undefined;
        outputs["subject"] = subject?.cards ?? null;
        // The middle of the chapter, cut at paragraph ends, as a student would select a stretch of a lesson.
        const paragraphs = source.split(/\n\s*\n/);
        const middle: string[] = [];
        for (let i = Math.floor(paragraphs.length / 2); i < paragraphs.length && middle.join("\n\n").length < 2500; i++)
          middle.push(paragraphs[i]!);
        const text = middle.join("\n\n");
        const fromText = (await step("text", () =>
          proposeCards(db, { planId, topicId, text, passageIds: passages.map((row) => row.id) }, rec.run),
        )) as { cards: unknown[] } | undefined;
        outputs["text"] = { source: text, cards: fromText?.cards ?? null };
      }
      const sum = (stage: string | null, key: "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "ms") =>
        rec.calls
          .filter((call) => stage === null || call.stage.endsWith(stage))
          .reduce((total, call) => total + (call[key] ?? 0), 0);
      const stages = mode === "gaps" ? ["insight", "drill"] : ["deck", "subject", "text"];
      const stats = {
        material: meta.id,
        mode,
        engine: { provider, model, effort: effort ?? null },
        totals: Object.fromEntries(
          [null, ...stages].map((stage) => [
            stage ?? "all",
            {
              calls: rec.calls.filter((call) => stage === null || call.stage.endsWith(stage)).length,
              ms: sum(stage, "ms"),
              inputTokens: sum(stage, "inputTokens"),
              cacheReadTokens: sum(stage, "cacheReadTokens"),
              cacheWriteTokens: sum(stage, "cacheWriteTokens"),
              outputTokens: sum(stage, "outputTokens"),
            },
          ]),
        ),
        errors,
        calls: rec.calls,
        at: new Date().toISOString(),
      };
      writeFileSync(join(out, "stats.json"), JSON.stringify(stats, null, 2));
      writeFileSync(join(out, "outputs.json"), JSON.stringify(outputs, null, 2));
      console.log(JSON.stringify({ material: meta.id, mode, ...stats.totals["all"], errors: errors.length }));
    } finally {
      writeFileSync(join(out, "prompts.json"), JSON.stringify(rec.prompts, null, 2));
      closeFunnel();
      db.close();
    }
    // The files above are written first, so a failed run can still be read; any feature that failed fails the test.
    expect(errors).toEqual([]);
  });
});
