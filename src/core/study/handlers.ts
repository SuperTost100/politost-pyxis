import { readFileSync } from "node:fs";
import type Database from "better-sqlite3";
import { uuidv7 } from "../../shared/ids";
import {
  countDueCards,
  deckDueCards,
  deleteCard,
  dueCards,
  newCardsLeftToday,
  newCardsPerDay,
  queueCounts,
  rateCard,
  createCard,
  restoreCard,
  saveCard,
  setNewCardsPerDay,
  setSuspended,
  suspendedCards,
  undoRating,
} from "./cards";
import { browseCards } from "./cardBrowser";
import { cardSections } from "./cardSections";
import { mistakesNotebook, startRedo } from "./notebook";
import {
  enqueueTopicCards,
  generateTopicCards,
  readCardsBuild,
  registerCardJobs,
} from "./cardsFromBook";
import { cardPlaces, proposeCards, saveProposedCards } from "./cardsFromText";
import { newCardPlaces, proposeSubjectCards, type SubjectCardsInput } from "./cardsForSubject";
import { enqueueGapDrill, readGapDrill, readGapDrillJob, registerGapJobs } from "./gapDrill";
import { registerGapInsightJobs } from "./gapInsight";
import { knownDarkFigure, withDarkFigures } from "../math/dark-figure";
import type { FigureEvent } from "../math/figures";
import { exerciseView, topicExercises } from "./exercises";
import {
  enqueueExercises,
  exerciseJob,
  registerExerciseJobs,
} from "./exerciseJobs";
import {
  LESSON_SECTIONS,
  requireTopic,
  readLessonItem,
  rewriteLessonSection,
  writeLesson,
  type Wording,
} from "./openLesson";
import { writeAgentLesson } from "./agentLesson";
import { openPart, registerPartJobs, rewriteInParts, topicParts, type PartInput } from "./partJobs";
import { rewritePartSection } from "./parts";
import { answerSmartCheck, smartAnswers, smartCitations, smartSources } from "./smartText";
import { markPartDone } from "./partProgress";
import { currentSelfRatings, rateExercise, type SelfRating } from "./selfRating";
import type { Rating } from "./schedule";
import { runTurn } from "../engine/funnel";
import {
  activeSimulation,
  enqueueSimulation,
  openSimulation,
  readSimulation,
  readSimulationBuild,
  saveSimulationDraft,
  startSimulation,
  submitSimulation,
  registerSimulationJobs,
} from "./simulation";
import { flagTarget } from "./flags";
import {
  addPastPaper,
  pastPaperViews,
  pastStyle,
  registerPastPaperJobs,
  removePastPaper,
  startPastPractice,
} from "./pastPapers";
import { discardReview, readReview, reviewWaiting, skipDrill, startReview } from "./review";
import { diagnosticPreview, startDiagnostic } from "./topicQuiz";
import { citedAnswers } from "./citations";
import { markWrongQuestion, registerWrongQuestionJobs } from "./wrongQuestion";
import { exportAnki } from "../share/anki";
import { ankiRefusal, importApkg, readApkg } from "./ankiImport";
import { exportCardsCsv, exportMarkdown } from "../share/markdown";

import {
  cancelCheck,
  checkQuestion,
  finalizeAttempt,
  gradeConfiguredAttempt,
  gradeOpenAnswers,
  readQuizGrading,
  registerQuizGradingJobs,
  submitQuiz,
  timedPicks,
  timedSteps,
} from "./quizGrading";
import { attemptOutcome } from "./outcome";
import { startConfiguredQuiz, type QuizInput } from "./configuredQuiz";

import { trackedJob, type Runner, type Tracked } from "../jobs/runner";
import { aboutPlan } from "./jobAbout";
import { base64 } from "../sources/quality";
import type { GenerateInput } from "../engine/generate";
import {
  enqueueQuiz,
  readQuiz,
  registerQuizJobs,
  saveQuizDraft,
} from "./quizJobs";

/** Model calls a page makes itself, which the jobs list shows next to queued jobs. */
const TRACKED = ["lesson-write", "lesson-section", "cards-propose"] as const;

/**
 * A lesson with what its reader shows besides the text: saved answers, the sources it was given and its drawings as the
 * dark theme shows them, which come with it so the page never waits for one.
 */
function readingFor(db: Database.Database) {
  return <T extends { itemId?: string; passageIds: string[]; fallback?: boolean; figures?: Record<string, string> }>(
    lesson: T,
  ) => ({
    ...lesson,
    ...(lesson.figures ? { figures: withDarkFigures(lesson.figures) } : {}),
    answers: lesson.itemId && !lesson.fallback ? smartAnswers(db, lesson.itemId) : {},
    sources: smartSources(db, lesson.passageIds),
    citations: smartCitations(db, lesson.passageIds),
  });
}

export function studyHandlers(
  db: Database.Database,
  runner?: Runner,
  run: GenerateInput["run"] = runTurn,
  simulationRun: GenerateInput["run"] = runTurn,
  /** `agentLesson`: write lessons with the agent loop prototype instead of the pipeline (developer builds only). */
  options: { agentLesson?: boolean } = {},
) {
  const write = options.agentLesson ? writeAgentLesson : writeLesson;
  if (runner) {
    registerQuizJobs(db, runner, run);
    registerExerciseJobs(db, runner, run);
    registerPartJobs(db, runner, run);
    registerQuizGradingJobs(db, runner, run);
    registerSimulationJobs(db, runner, simulationRun);
    registerPastPaperJobs(db, runner, run);
    registerCardJobs(db, runner, run);
    registerGapJobs(db, runner, run);
    registerGapInsightJobs(db, runner, run);
    registerWrongQuestionJobs(db, runner, run);
    for (const kind of TRACKED) runner.register(kind, trackedJob);
  }
  const withReading = readingFor(db);
  /**
   * Lists a page's own model call in the jobs list while it runs, and as finished once it succeeds. `work` gets a
   * `start` to call when the model call actually begins, so a saved lesson that opens at once lists nothing.
   */
  async function tracked<T>(
    kind: (typeof TRACKED)[number],
    about: { planId?: string; topicId?: string },
    label: string,
    work: (start: () => Tracked | undefined) => Promise<T>,
    succeeded: (result: T) => boolean = () => true,
  ): Promise<T> {
    let entry: Tracked | undefined;
    // The jobs list entry is a side note: if it cannot be made or saved, the student still gets the lesson or the
    // cards, or the error the work itself ended with.
    const noted = <R>(step: () => R): R | undefined => {
      try {
        return step();
      } catch (error) {
        console.error("pyxis: jobs list entry not saved", error);
        return undefined;
      }
    };
    try {
      const result = await work(() =>
        (entry ??= noted(() => runner?.track(kind, aboutPlan(db, about.planId, about.topicId), label))),
      );
      noted(() => entry?.finish(succeeded(result)));
      return result;
    } catch (error) {
      noted(() => entry?.finish(false));
      throw error;
    }
  }
  return {
    exercises(input: { topicId: string; planId?: string; generate?: boolean }) {
      const scope = input.planId
        ? { planId: input.planId, topicId: input.topicId }
        : null;
      if (input.generate && scope && runner)
        enqueueExercises(db, runner, scope);
      const ratings = currentSelfRatings(db, input.topicId);
      return {
        exercises: topicExercises(db, input.topicId).map((exercise) => ({
          ...exerciseView(exercise),
          rating: ratings.get(exercise.id) ?? null,
        })),
        job: scope ? exerciseJob(db, scope) : null,
      };
    },
    rateExercise(input: {
      planId: string;
      topicId: string;
      exerciseId: string;
      rating: SelfRating;
    }) {
      return rateExercise(db, input);
    },
    lesson(
      input: {
        planId: string;
        topicId: string;
        wording?: Wording;
        regenerate?: boolean;
        /** Read this saved lesson as it was (a finished step); without it, or if it is gone, the topic's lesson opens. */
        itemId?: string;
      },
      options?: {
        signal?: AbortSignal;
        onDelta?: (text: string) => void;
        /** The passages the lesson is written from, with their chip labels, before the text streams. */
        onPassages?: (passageIds: string[], citations: string[]) => void;
        /** Each figure of the lesson as it is drawn, or left out, while the others go on. */
        onFigure?: (event: FigureEvent) => void;
      },
    ) {
      const onPassages = options?.onPassages;
      const saved =
        input.itemId && !input.regenerate
          ? readLessonItem(db, input.planId, input.topicId, input.itemId)
          : null;
      if (saved) return Promise.resolve(withReading(saved));
      const onDelta = options?.onDelta;
      const onFigure = options?.onFigure;
      return tracked(
        "lesson-write",
        input,
        "jobs.lessonWriting",
        (start) => {
          let entry: Tracked | undefined;
          return write(db, input.planId, input.topicId, run ?? runTurn, {
            ...options,
            // The jobs list's bar follows the sections written so far; the last one ends with the lesson.
            onDelta:
              onDelta &&
              ((text) => {
                const sections = text.match(/^## /gm)?.length ?? 0;
                entry?.progress(Math.min(0.95, Math.max(0, sections - 1) / LESSON_SECTIONS));
                onDelta(text);
              }),
            onPassages: onPassages && ((ids) => onPassages(ids, smartCitations(db, ids))),
            onFigure:
              onFigure &&
              ((event) => {
                const dark = event.image ? knownDarkFigure(event.image) : null;
                onFigure({ ...event, ...(dark ? { dark } : {}) });
              }),
            onWriting: () => {
              entry = start();
            },
            wording: input.wording,
            regenerate: input.regenerate,
          });
        },
        // The book text shown when the engine failed is no lesson written.
        (lesson) => !lesson.fallback,
      ).then((lesson) => withReading(lesson));
    },
    parts(input: { planId: string; topicId: string }) {
      return topicParts(db, input);
    },
    part(input: PartInput) {
      const result = openPart(db, runner, input, options);
      return result.mode === "parts" && result.lesson ? { ...result, lesson: withReading(result.lesson) } : result;
    },
    lessonSection(
      input: {
        planId: string;
        topicId: string;
        section: number;
        note?: string;
        wording?: Wording;
        position?: number;
      },
      signal?: AbortSignal,
    ) {
      return tracked("lesson-section", input, "jobs.lessonSection", (start) => {
        start();
        const position = input.position;
        if (position !== undefined)
          return rewritePartSection(db, {
            planId: input.planId,
            topicId: input.topicId,
            position,
            section: input.section,
            note: input.note,
            run: run ?? runTurn,
            signal,
          });
        return rewriteLessonSection(db, input.planId, input.topicId, run ?? runTurn, {
          section: input.section,
          note: input.note,
          wording: input.wording,
          signal,
        });
      }).then((lesson) => withReading(lesson));
    },
    lessonAnswer(input: {
      planId: string;
      itemId: string;
      blockId: string;
      pick: number;
    }) {
      return answerSmartCheck(db, input);
    },
    partDone(input: { planId: string; topicId: string; position: number }) {
      return markPartDone(db, input);
    },
    rewriteInParts(input: { planId: string; topicId: string }) {
      if (!runner) throw new Error("jobs-unavailable");
      return rewriteInParts(db, runner, input);
    },
    markdown(input: {
      planId: string;
      kind: "lesson" | "cards" | "quiz" | "simulation";
      topicId?: string;
      answers?: boolean;
      attemptId?: string;
    }) {
      return exportMarkdown(db, input);
    },
    csv(input: { planId: string; topicId?: string }) {
      return exportCardsCsv(db, input);
    },
    anki(input: { planId: string; topicId?: string; history?: boolean }) {
      const result = exportAnki(db, input.planId, input);
      return {
        filename: result.filename,
        base64: base64(result.bytes),
        noteCount: result.noteCount,
        cardCount: result.cardCount,
      };
    },
    ankiPreview(input: { path: string }) {
      return ankiRefusal(() => {
        const parsed = readApkg(readFileSync(input.path));
        return {
          format: parsed.format,
          cards: parsed.cards.length,
          ...parsed.skipped,
          reviews: parsed.reviewCount,
        };
      });
    },
    ankiImport(input: {
      path: string;
      planId: string;
      topicId: string;
      history: boolean;
    }) {
      return ankiRefusal(() =>
        importApkg(db, readFileSync(input.path), input),
      );
    },
    flag(input: { targetKind: string; targetId: string; reason?: string }) {
      flagTarget(db, input.targetKind, input.targetId, input.reason ?? "");
      return { ok: true as const };
    },
    review(input: { planId: string; count?: number; fromAttemptId?: string }) {
      return startReview(db, input.planId, { count: input.count, runner, fromAttemptId: input.fromAttemptId });
    },
    reviewSession(input: { planId: string; finished?: boolean }) {
      return readReview(db, input.planId, Date.now(), input.finished);
    },
    reviewDiscard(input: { planId: string }) {
      return discardReview(db, input.planId);
    },
    reviewSkipDrill(input: { planId: string; jobId: string }) {
      // Only this plan's own unadopted drill is stopped: a queued or running one stops costing model calls, a failed one
      // has nothing to stop. Any other job id, or another plan's drill, is left alone.
      if (skipDrill(db, input.planId, input.jobId)) runner?.cancel(input.jobId);
      return { ok: true as const };
    },
    quizStart(input: QuizInput) {
      return runner
        ? enqueueQuiz(db, runner, input)
        : startConfiguredQuiz(db, input, run);
    },
    quizDraft(input: {
      attemptId: string;
      planId?: string;
      picks: Record<string, string>;
      steps?: Record<string, string>;
      index: number;
      skipped?: string[];
      marked?: string[];
    }) {
      return saveQuizDraft(
        db,
        input.attemptId,
        input.picks,
        input.index,
        input.planId,
        undefined,
        input.skipped,
        input.marked,
        input.steps,
      );
    },
    quizRead(input: { attemptId: string; planId?: string }) {
      const quiz = readQuiz(db, input.attemptId, input.planId);
      return {
        ...quiz,
        checked: citedAnswers(db, input.attemptId, quiz.checked),
        result: quiz.result && {
          ...quiz.result,
          results: citedAnswers(db, input.attemptId, quiz.result.results),
        },
      };
    },
    diagnosticStart(input: { planId: string }) {
      return startDiagnostic(db, input.planId);
    },
    diagnosticPreview(input: { planId: string }) {
      return diagnosticPreview(db, input.planId);
    },
    async quizCheck(input: {
      attemptId: string;
      questionId: string;
      pick: string;
    }) {
      const checked = await checkQuestion(
        db,
        runner,
        run,
        input.attemptId,
        input.questionId,
        input.pick,
      );
      return citedAnswers(db, input.attemptId, [checked])[0]!;
    },
    quizCheckCancel(input: { attemptId: string; questionId: string }) {
      return cancelCheck(db, runner, input.attemptId, input.questionId);
    },
    quizWrong(input: { attemptId: string; questionId: string; wrong: boolean }) {
      return markWrongQuestion(db, runner, input);
    },
    quizSubmit(input: { attemptId: string; picks: Record<string, string>; steps?: Record<string, string> }) {
      const gate = db
        .prepare(
          `SELECT a.started_at, a.submitted_at, i.kind, i.body_json
           FROM attempts a JOIN items i ON i.id = a.item_id WHERE a.id = ?`,
        )
        .get(input.attemptId) as
        | {
            started_at: number;
            submitted_at: number | null;
            kind: string;
            body_json: string;
          }
        | undefined;
      if (gate?.kind === "simulation") throw new Error("use-simulation-submit");
      // A gap drill that is still building (or needs recovery) adds questions to this review first.
      if (gate?.kind === "review" && gate.submitted_at == null && reviewWaiting(db, input.attemptId))
        throw new Error("review-drills-pending");
      const modelGraded =
        gate?.kind === "quiz" ||
        gate?.kind === "diagnostic" ||
        gate?.kind === "review";
      // Model grading is a persistent job; the page watches it through quizGrading.
      if (runner && modelGraded)
        return submitQuiz(db, runner, input.attemptId, input.picks, undefined, input.steps);
      // ponytail: without a runner (unit tests) grade inline; the app always has one.
      const submittedAt = Date.now();
      const picks = timedPicks(db, input.attemptId, input.picks, submittedAt);
      const steps = timedSteps(db, input.attemptId, input.steps, submittedAt);
      const finalize = (
        graded?: Awaited<ReturnType<typeof gradeConfiguredAttempt>>,
      ) => finalizeAttempt(db, input.attemptId, picks, graded, submittedAt, steps);
      if (gate?.kind === "quiz" && JSON.parse(gate.body_json).config)
        return gradeConfiguredAttempt(db, input.attemptId, picks, run, steps).then(
          finalize,
        );
      if (modelGraded)
        return gradeOpenAnswers(db, input.attemptId, picks, run, steps).then(finalize);
      return finalize();
    },
    quizGrading(input: { attemptId: string }) {
      const grading = readQuizGrading(db, input.attemptId);
      return {
        ...grading,
        result: grading.result && {
          ...grading.result,
          results: citedAnswers(db, input.attemptId, grading.result.results),
        },
      };
    },
    // Reads never generate: building cards is a durable job started by cardsGenerate.
    cards(input: { planId: string; topicId?: string }) {
      return dueCards(db, input.planId, Date.now(), input.topicId);
    },
    cardSections() {
      return cardSections(db, Date.now());
    },
    subjectCards(input: { subjectId: string }) {
      return deckDueCards(db, { subjectId: input.subjectId }, Date.now());
    },
    queue(input: { planId: string; topicId: string }) {
      const now = Date.now();
      return {
        ...queueCounts(db, input.planId, input.topicId),
        due: countDueCards(db, input.planId, now, input.topicId),
        newToday: newCardsLeftToday(db, { planId: input.planId }, now),
      };
    },
    cardSettings() {
      return { newPerDay: newCardsPerDay(db) };
    },
    saveCardSettings(input: { newPerDay: number }) {
      return { newPerDay: setNewCardsPerDay(db, input.newPerDay) };
    },
    async cardsGenerate(input: { planId: string; topicId: string }) {
      if (runner) return enqueueTopicCards(db, runner, input);
      // ponytail: without a runner (unit tests) generate inline; the app always has one.
      requireTopic(db, input.planId, input.topicId);
      await generateTopicCards(db, input, run);
      return { jobId: null };
    },
    cardsBuild(input: { planId: string; topicId: string }) {
      return readCardsBuild(db, input);
    },
    cardsPlaces(input: Parameters<typeof cardPlaces>[1]) {
      return cardPlaces(db, input);
    },
    cardsPropose(
      input: Parameters<typeof proposeCards>[1],
      signal?: AbortSignal,
    ) {
      return tracked("cards-propose", input, "jobs.cards", (start) => {
        start();
        return proposeCards(db, input, run, signal);
      });
    },
    cardsSaveProposed(input: Parameters<typeof saveProposedCards>[1]) {
      return saveProposedCards(db, input);
    },
    newCardPlaces() {
      return newCardPlaces(db);
    },
    cardCreate(input: Parameters<typeof createCard>[1]) {
      return createCard(db, input);
    },
    cardsForSubject(input: SubjectCardsInput, signal?: AbortSignal) {
      // Listed in Attività like the cards proposed from a map: the dialog that asked stops it when it closes.
      return tracked("cards-propose", input, "jobs.cards", (start) => {
        start();
        return proposeSubjectCards(db, input, run, signal);
      });
    },
    gapDrillStart(input: { planId: string; topicId: string; gapId?: string }) {
      if (!runner) throw new Error("jobs-unavailable");
      return enqueueGapDrill(db, runner, input);
    },
    gapDrillRead(input: { planId: string; topicId: string; gapId?: string; jobId?: string }) {
      if (input.jobId) return readGapDrillJob(db, input.planId, input.jobId);
      return readGapDrill(db, input.planId, input.topicId, input.gapId);
    },
    save(input: {
      planId?: string;
      topicId?: string;
      subjectId?: string;
      cardId?: string;
      front: string;
      back: string;
    }) {
      return saveCard(db, input);
    },
    remove(input: { cardId: string }) {
      deleteCard(db, input.cardId);
      return { ok: true as const };
    },
    suspend(input: { cardId: string; suspended: boolean }) {
      setSuspended(db, input.cardId, input.suspended);
      return { ok: true as const };
    },
    browse(input: Parameters<typeof browseCards>[1]) {
      return browseCards(db, input, Date.now());
    },
    mistakes(input: { planId?: string }) {
      return mistakesNotebook(db, input);
    },
    mistakesRedo(input: { planId: string; keys: string[] }) {
      return startRedo(db, input);
    },
    restore(input: { cardId: string }) {
      restoreCard(db, input.cardId);
      return { ok: true as const };
    },
    suspended(input: { planId: string; topicId: string }) {
      return suspendedCards(db, input.planId, input.topicId);
    },
    activeSimulation() {
      return activeSimulation(db);
    },
    simulationOpen(input: { planId: string }) {
      return openSimulation(db, input.planId);
    },
    pastPapers(input: { planId: string }) {
      const style = pastStyle(db, input.planId);
      return {
        papers: pastPaperViews(db, input.planId),
        style: style && {
          papers: style.papers,
          questions: style.questions,
          minutes: style.minutes,
          totalPoints: style.totalPoints,
          types: style.types,
          difficulty: style.difficulty,
        },
      };
    },
    pastPaperAdd(input: { planId: string; sourceIds: string[] }) {
      if (!runner) throw new Error("paper-read-unavailable");
      return addPastPaper(db, runner, input.planId, input.sourceIds);
    },
    pastPaperRemove(input: { planId: string; sourceId: string }) {
      removePastPaper(db, runner, input.planId, input.sourceId);
      return { ok: true as const };
    },
    pastPracticeStart(input: { planId: string; sourceId?: string }) {
      return startPastPractice(db, input.planId, input.sourceId);
    },
    simulationStart(input: {
      planId: string;
      minutes?: number;
      source?: "exam" | "mixed";
    }) {
      // No length asked for leaves a prepared exam at the length it was prepared with.
      const minutes = input.minutes;
      return startSimulation(
        db,
        input.planId,
        minutes,
        Date.now(),
        input.source ?? "exam",
      );
    },
    simulationPrepare(input: {
      planId: string;
      minutes?: number;
      source?: "exam" | "mixed";
      matchPast?: boolean;
    }) {
      const result = enqueueSimulation(
        db,
        input.planId,
        input.minutes ?? 30,
        Date.now(),
        input.source ?? "exam",
        input.matchPast,
      );
      return "attemptId" in result
        ? { attemptId: result.attemptId }
        : { jobId: result.jobId };
    },
    simulationBuild(input: { planId: string }) {
      return readSimulationBuild(db, input.planId);
    },
    simulationSubmit(input: {
      attemptId: string;
      picks?: Record<string, string>;
    }) {
      return submitSimulation(db, input.attemptId, input.picks);
    },
    simulationDraft(input: {
      attemptId: string;
      picks: Record<string, string>;
      marked?: string[];
      current?: string;
    }) {
      return saveSimulationDraft(db, input.attemptId, input.picks, undefined, input.marked, input.current);
    },
    simulationRead(input: { attemptId: string }) {
      return readSimulation(db, input.attemptId);
    },
    attemptOutcome(input: { attemptId: string }) {
      return attemptOutcome(db, input.attemptId);
    },
    rate(input: { cardId: string; rating: Rating; seconds?: number }) {
      return rateCard(db, input.cardId, input.rating, Date.now(), input.seconds);
    },
    undoRate(input: { reviewId: string }) {
      return undoRating(db, input.reviewId);
    },
    active(input: { planId: string; topicId: string | null; seconds: number }) {
      const now = Date.now();
      db.prepare(
        `INSERT INTO learning_events (id, kind, plan_id, topic_id, payload_json, created_at)
         VALUES (?, 'active_time', ?, ?, ?, ?)`,
      ).run(
        uuidv7(now),
        input.planId,
        input.topicId,
        JSON.stringify({ seconds: input.seconds }),
        now,
      );
      return { ok: true as const };
    },
  };
}
