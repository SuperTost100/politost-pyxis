import { interestsLine } from "../profile/context";
import { randomInt } from "node:crypto";
import type Database from "better-sqlite3";
import { z } from "zod";
import { uuidv7 } from "../../shared/ids";
import { generate, type GenerateInput } from "../engine/generate";
import {
  languageName,
  planLanguage,
  systemPrompt,
  templateVersion,
} from "../engine/prompts";
import { selectionFor } from "../engine/selection";
import { spread } from "../maps/subject-sources";
import { requireTopic } from "./openLesson";
import { foldText } from "../../shared/fold-text";
import { flaggedIds } from "./flags";
import { topicExercises } from "./exercises";
import {
  QUIZ_MAX_QUESTIONS,
  questionFlagged,
  saveQuiz,
  startAttempt,
  type QuizQuestion,
} from "./attempt";

/**
 * The most questions one call writes while the student is on the quiz screen: each batch is saved as it arrives, so
 * the "ready" count moves while the first questions are answered. One call for ten took over three minutes with
 * nothing new on screen.
 */
export const QUIZ_BATCH = 4;

/**
 * With this many ready, the first call of a quiz built in batches asks for `QUIZ_FIRST_BATCH` questions only: a short
 * call comes back sooner, so the student is not left at the third question waiting for a full batch of four.
 */
export const QUIZ_FIRST_BATCH = 2;
const FIRST_READY = 3;

export const quizKinds = [
  "mcq",
  "tf",
  "completion",
  "matching",
  "open",
] as const;
/**
 * How many questions of each kind, for a quiz asked for as "tre a scelta multipla e una vero o falso". The messages are
 * read by the model that gave the numbers, which then calls the tool again.
 */
const kindCount = z.number().int().min(1, "Give a kind at least 1 question, or leave it out").optional();
export const quizCounts = z
  .strictObject({
    mcq: kindCount,
    tf: kindCount,
    completion: kindCount,
    matching: kindCount,
    open: kindCount,
  } satisfies Record<(typeof quizKinds)[number], typeof kindCount>)
  .superRefine((counts, ctx) => {
    const total = countsTotal(counts);
    if (!total) ctx.addIssue({ code: "custom", message: "Name at least one kind" });
    if (total > QUIZ_MAX_QUESTIONS)
      ctx.addIssue({ code: "custom", message: `A quiz has at most ${QUIZ_MAX_QUESTIONS} questions, and these add up to ${total}` });
  });
export type QuizCounts = Partial<Record<(typeof quizKinds)[number], number>>;
/** The kinds the counts name, and the questions they add up to. */
export const countedKinds = (counts: QuizCounts) => quizKinds.filter((kind) => counts[kind]);
export const countsTotal = (counts: QuizCounts) => countedKinds(counts).reduce((sum, kind) => sum + counts[kind]!, 0);

export const quizConfig = z.object({
  // Older callers may still ask for more; no quiz asks more than QUIZ_MAX_QUESTIONS.
  count: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(QUIZ_MAX_QUESTIONS)
    .transform((count) => Math.min(count, QUIZ_MAX_QUESTIONS)),
  types: z
    .array(z.enum(quizKinds))
    .min(1)
    .max(5)
    .refine((types) => new Set(types).size === types.length)
    .default([...quizKinds]),
  /** Decides `count` and `types` when given (`prepareQuiz`). Without it the kinds share the questions evenly. */
  counts: quizCounts.optional(),
  scope: z.enum(["topic", "plan", "page"]).default("topic"),
  sourceId: z.string().min(1).optional(),
  page: z.number().int().min(1).max(100000).optional(),
  timerMinutes: z.number().int().min(1).max(180).optional(),
});
const text = z.string().trim().min(1).max(5000);
const common = {
  stem: text,
  explanation: text,
  passageIds: z.array(z.string()).max(8),
};
const questionSchema = z.discriminatedUnion("kind", [
  z.object({
    ...common,
    kind: z.literal("mcq"),
    options: z.array(text).length(4),
    correct: z.number().int().min(0).max(3),
  }),
  z.object({ ...common, kind: z.literal("tf"), correct: z.boolean() }),
  z.object({
    ...common,
    kind: z.literal("completion"),
    accepted: z.array(text).min(1).max(8),
  }),
  z.object({
    ...common,
    kind: z.literal("matching"),
    pairs: z.array(z.array(text).length(2)).min(3).max(6),
  }),
  z.object({
    ...common,
    kind: z.literal("open"),
    reference: text,
    rubric: z.array(text).min(2).max(4),
  }),
]);

export type QuizInput = {
  planId: string;
  /** Required for the topic scope; plan and page quizzes span topics. */
  topicId?: string;
  scope?: "topic" | "plan" | "page";
  sourceId?: string;
  page?: number;
  timerMinutes?: number;
  count?: number;
  types?: Array<(typeof quizKinds)[number]>;
  /** How many questions of each kind, in place of `count` and `types`. */
  counts?: QuizCounts;
  /** A gap drill (LES-03) is five questions; a quiz a student configures has QUIZ_MAX_QUESTIONS. */
  drill?: boolean;
  /**
   * What the quiz is about in the student's words, for a quiz asked for in a chat ("l'attrito"). Every question is on it,
   * and a quiz across the exam reads the passages that mention it first.
   */
  focus?: string;
  /**
   * The quiz's own name, for a quiz asked for in a chat: its card shows it, so its page and results show it too, rather
   * than the title of the topic their route opens.
   */
  title?: string;
  /** The files a quiz across the exam is written from, for a quiz asked for in a chat about them. Absent, all of them. */
  sourceIds?: string[];
};
export type QuizSnapshot = {
  config: z.infer<typeof quizConfig>;
  questions: QuizQuestion[];
  passages: Array<{ id: string; text: string }>;
  passageTopics?: Record<string, string>;
  language: string;
  selection: ReturnType<typeof selectionFor>;
  grounding: "sources" | "general";
  /** A gap drill's short explanation of the misunderstanding, shown above its questions. */
  explanation?: string;
  /** PER-04 line captured at preparation; gap drills reuse this builder, so they carry it too. */
  interests?: string;
  /** Stems the student marked wrong; the model must not ask them again. */
  rejected?: string[];
  /** What every question is about, in the student's words (`QuizInput.focus`). */
  focus?: string;
  provenance?: { provider: string; model: string };
};

/** Whether passage `p` is from one of the files bound twice as a JSON array, or from an exam's own copy of one. */
const OF_FILES = `(p.source_id IN (SELECT value FROM json_each(?))
  OR p.source_id IN (SELECT copy.id FROM sources copy JOIN sources file ON file.blob_sha = copy.blob_sha WHERE file.id IN (SELECT value FROM json_each(?))))`;

/** Those of the files that no topic of the exam has a passage of. */
export function filesNotStudied(db: Database.Database, planId: string, sourceIds: readonly string[]): string[] {
  const studied = db.prepare(
    `SELECT 1 FROM topics t JOIN topic_passages tp ON tp.topic_id = t.id JOIN passages p ON p.id = tp.passage_id
      WHERE t.plan_id = ? AND t.archived_at IS NULL AND ${OF_FILES} LIMIT 1`,
  );
  return sourceIds.filter((id) => !studied.get(planId, JSON.stringify([id]), JSON.stringify([id])));
}

export function prepareQuiz(
  db: Database.Database,
  input: QuizInput,
): QuizSnapshot {
  const config = quizConfig.parse(input.drill ? { ...input, count: undefined } : input);
  if (input.drill)
    config.count = Math.min(QUIZ_MAX_QUESTIONS, Math.max(1, input.count ?? 5));
  if (config.counts) {
    config.count = countsTotal(config.counts);
    config.types = countedKinds(config.counts);
  }
  if (config.scope === "topic") {
    if (!input.topicId) throw new Error("topic-missing");
    requireTopic(db, input.planId, input.topicId);
  } else if (!db.prepare("SELECT 1 FROM plans WHERE id = ?").get(input.planId))
    throw new Error("plan-missing");
  if (config.scope === "page" && (!config.sourceId || !config.page))
    throw new Error("page-missing");
  const blocked = flaggedIds(db, "exercise");
  const focus = input.focus?.trim() || undefined;
  // Smartbook exercises are tied to one topic's chapter, so only the topic scope mixes them in. A quiz on one subject
  // matter takes none: a saved exercise is in the quiz before the model is asked, so the focus could not leave it out.
  const exercises =
    config.scope === "topic" && !focus
      ? topicExercises(db, input.topicId!).filter(
          (row) => row.answer?.trim() && !blocked.has(row.id),
        )
      : [];
  const questions: QuizQuestion[] = config.types.includes("open")
    ? exercises
        .slice(0, config.counts?.open ?? Math.floor(config.count / config.types.length))
        .map((row) => ({
          id: uuidv7(),
          sourceId: row.id,
          stem: row.prompt,
          explanation: row.answer!,
          grade: { kind: "open" as const, answer: "", reference: row.answer! },
        }))
    : [];
  const files = input.sourceIds?.length ? JSON.stringify(input.sourceIds) : null;
  const allPassages = (
    config.scope === "topic"
      ? db
          .prepare(
            `SELECT p.id, p.text FROM topic_passages tp JOIN passages p ON p.id = tp.passage_id WHERE tp.topic_id = ? ORDER BY p.created_at, p.id`,
          )
          .all(input.topicId)
      : db
          .prepare(
            `SELECT DISTINCT p.id, p.text, p.created_at FROM topics t JOIN topic_passages tp ON tp.topic_id = t.id JOIN passages p ON p.id = tp.passage_id
             WHERE t.plan_id = ? AND t.archived_at IS NULL AND (? = 'plan' OR (p.source_id = ? AND json_extract(p.locator_json, '$.page') = ?))
               AND (? IS NULL OR ${OF_FILES})
             ORDER BY p.created_at, p.id`,
          )
          .all(
            input.planId,
            config.scope,
            config.sourceId ?? null,
            config.page ?? null,
            files,
            files,
            files,
          )
  ) as Array<{ id: string; text: string }>;
  // A page quiz without that page's text would silently turn into general knowledge.
  if (config.scope === "page" && !allPassages.length)
    throw new Error("page-empty");
  // A quiz across the exam on one subject matter reads the passages that name it, when some do, rather than a sample of
  // the whole exam that may hold none of them. In a quiz on a file they may hold little text, such as its title and the
  // line under it: the rest of the file then follows them, or every question would be about that line. It follows too when
  // the focus is a name of the whole and something else ("Effetto Joule e temperatura").
  let first: typeof allPassages = [];
  let rest = allPassages;
  if (focus && config.scope === "plan") {
    const asked = withoutNames(focus, wholeNames(db, input.planId, input.sourceIds));
    first = mentioning(allPassages, asked.words);
    const chars = first.reduce((sum, passage) => sum + passage.text.length, 0);
    const naming = new Set(first);
    if (first.length) rest = asked.andWhole || (files && chars < THIN_CHARS) ? allPassages.filter((passage) => !naming.has(passage)) : [];
  }
  // The rest gets at least half the room, or all it needs when that is less.
  first = spread(first, Math.max(PASSAGES / 2, PASSAGES - rest.length));
  const passages = [...first, ...spread(rest, PASSAGES - first.length)];
  const passageTopics: Record<string, string> = {};
  const memberships = db
    .prepare(
      "SELECT tp.passage_id,t.id FROM topic_passages tp JOIN topics t ON t.id=tp.topic_id WHERE t.plan_id=? AND t.archived_at IS NULL ORDER BY t.position,t.id",
    )
    .all(input.planId) as { passage_id: string; id: string }[];
  for (const membership of memberships)
    passageTopics[membership.passage_id] ??= membership.id;
  const plan = { language: planLanguage(db, input.planId) };
  const selection = selectionFor(db, "lesson");
  return {
    config,
    questions,
    passageTopics,
    passages: passages.map((row) => ({
      id: row.id,
      text: row.text.slice(0, 1000),
    })),
    language: plan.language,
    selection,
    grounding: allPassages.length ? "sources" : "general",
    interests: interestsLine(db) || undefined,
    rejected: rejectedStems(
      db,
      input.planId,
      config.scope === "topic" ? input.topicId : undefined,
    ),
    ...(focus ? { focus } : {}),
  };
}

/** Less text than about one full passage is too little to write a quiz on a file from. */
const THIN_CHARS = 1_400;
/** The most passages a quiz is written from. */
const PASSAGES = 80;

const wordsOf = (text: string) => foldText(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** The names that mean all of what a quiz is written from: its files' titles, or else the exam's, its subject's and its only file's. */
function wholeNames(db: Database.Database, planId: string, sourceIds?: readonly string[]): string[] {
  const titles = db.prepare("SELECT title FROM sources WHERE id IN (SELECT value FROM json_each(?))").pluck();
  if (sourceIds?.length) return titles.all(JSON.stringify(sourceIds)) as string[];
  const files = db.prepare("SELECT source_id FROM plan_sources WHERE plan_id = ? AND role = 'material'").pluck().all(planId) as string[];
  const plan = db
    .prepare("SELECT p.title, s.name FROM plans p LEFT JOIN subjects s ON s.id = p.subject_id WHERE p.id = ?")
    .get(planId) as { title: string; name: string | null };
  return [plan.title, plan.name ?? "", ...(files.length === 1 ? (titles.all(JSON.stringify(files)) as string[]) : [])];
}

/**
 * `focus` without the names it says in full: "Conduzione elettrica" asks for the whole file of that name, not for its
 * title. `andWhole` when an "and" joins such a name to the words left, which then asks for both.
 */
function withoutNames(focus: string, names: readonly string[]): { words: string; andWhole: boolean } {
  const said = wordsOf(focus);
  const whole = names.map(wordsOf).filter((name) => name.length > 0 && name.every((word) => said.includes(word)));
  const left = said.filter((word) => !whole.some((name) => name.includes(word)));
  const and = (word?: string) => word === "e" || word === "ed" || word === "and";
  return { words: left.join(" "), andWhole: left.length < said.length && (and(left[0]) || and(left.at(-1))) };
}

/**
 * The passages whose text holds a word of `focus` of four letters or more, ignoring case and accents, most words first.
 * shortcut: plain word matching, no stemming or embeddings, so "attriti" misses "attrito"; the search index would do
 * better once a quiz from the chat needs it.
 */
function mentioning<T extends { text: string }>(passages: T[], focus: string): T[] {
  const words = [...new Set(wordsOf(focus).filter((word) => word.length >= 4))];
  if (!words.length) return [];
  return passages
    .map((passage, index) => {
      const text = foldText(passage.text);
      return { passage, index, hits: words.filter((word) => text.includes(word)).length };
    })
    .filter((entry) => entry.hits > 0)
    .sort((a, b) => b.hits - a.hits || a.index - b.index)
    .map((entry) => entry.passage);
}

/** Stems of questions the student marked wrong in this plan (or one topic of it), newest first. */
function rejectedStems(
  db: Database.Database,
  planId: string,
  topicId?: string,
  limit = 20,
): string[] {
  const blocked = flaggedIds(db, "exercise");
  if (!blocked.size) return [];
  const items = db
    .prepare(
      "SELECT topic_id, body_json FROM items WHERE plan_id = ? AND kind IN ('quiz', 'diagnostic', 'review') ORDER BY created_at DESC, id DESC",
    )
    .all(planId) as Array<{ topic_id: string | null; body_json: string }>;
  const stems = new Set<string>();
  for (const item of items) {
    const body = JSON.parse(item.body_json) as {
      questions?: Array<{ id: string; sourceId?: string; topicId?: string; stem: string }>;
    };
    for (const question of body.questions ?? [])
      if (
        questionFlagged(blocked, question) &&
        (!topicId || (question.topicId ?? item.topic_id) === topicId)
      )
        stems.add(question.stem);
    if (stems.size >= limit) break;
  }
  return [...stems].slice(0, limit);
}

/**
 * Writes the snapshot's missing questions, at most `batch` (up to ten) per engine call, and calls `onBatch` after
 * each call so the caller can save what arrived.
 */
export async function generateQuiz(
  snapshot: QuizSnapshot,
  run?: GenerateInput["run"],
  signal?: AbortSignal,
  onBatch?: () => void,
  batch = 10,
  firstBatch = 0,
) {
  const { config, questions, passages, selection } = snapshot;
  const plan = { language: snapshot.language };
  const known = new Set(passages.map((row) => row.id));
  let firstCall = true;
  while (questions.length < config.count) {
    // Batches split the rest evenly: ten in batches of four are four, three and three. The first call of a split build
    // is short when the student has hardly any question to start on.
    const remaining = config.count - questions.length;
    const size = Math.max(1, Math.min(10, batch));
    const batchCount =
      firstBatch > 0 && firstCall && remaining > size && questions.length < FIRST_READY
        ? Math.min(firstBatch, size)
        : Math.ceil(remaining / Math.ceil(remaining / size));
    firstCall = false;
    const kindCounts = new Map(
      config.types.map((kind) => [
        kind,
        questions.filter((question) => question.grade.kind === kind).length,
      ]),
    );
    const questionKinds = Array.from({ length: batchCount }, () => {
      const kind = config.types
        .filter((type) => !config.counts || kindCounts.get(type)! < config.counts[type]!)
        .sort((a, b) => kindCounts.get(a)! - kindCounts.get(b)!)[0]!;
      kindCounts.set(kind, kindCounts.get(kind)! + 1);
      return kind;
    });
    const schema = z
      .object({ questions: z.array(questionSchema).length(batchCount) })
      .superRefine((batch, ctx) => {
        const seen = new Set(
          [...questions.map((question) => question.stem), ...(snapshot.rejected ?? [])].map(
            (stem) => stem.trim().toLowerCase(),
          ),
        );
        batch.questions.forEach((question, i) => {
          if (!config.types.includes(question.kind))
            ctx.addIssue({
              code: "custom",
              message: "Unselected question type",
              path: ["questions", i],
            });
          if (known.size && !question.passageIds.length)
            ctx.addIssue({
              code: "custom",
              message: "Grounded questions need passage IDs",
              path: ["questions", i],
            });
          if (question.passageIds.some((id) => !known.has(id)))
            ctx.addIssue({
              code: "custom",
              message: "Unknown passage ID",
              path: ["questions", i],
            });
          if (question.kind !== questionKinds[i])
            ctx.addIssue({
              code: "custom",
              message: "Wrong type for this batch position",
              path: ["questions", i],
            });
          if (
            question.kind === "mcq" &&
            new Set(
              question.options.map((option) => option.trim().toLowerCase()),
            ).size !== 4
          )
            ctx.addIssue({
              code: "custom",
              message: "Options must be distinct",
              path: ["questions", i],
            });
          if (
            question.kind === "matching" &&
            new Set(question.pairs.map((pair) => pair[0]!.trim().toLowerCase()))
              .size !== question.pairs.length
          )
            ctx.addIssue({
              code: "custom",
              message: "Matching labels must be distinct",
              path: ["questions", i],
            });
          if (
            question.kind === "completion" &&
            ([...question.stem.matchAll(/\{\{\d+\}\}/g)].length !== 1 ||
              !question.stem.includes("{{1}}"))
          )
            ctx.addIssue({
              code: "custom",
              message: "Completion must contain exactly one {{1}} blank",
              path: ["questions", i],
            });
          const key = question.stem.trim().toLowerCase();
          if (seen.has(key))
            ctx.addIssue({
              code: "custom",
              message: "Repeated question",
              path: ["questions", i],
            });
          seen.add(key);
        });
      });
    const result = await generate({
      selection,
      // Questions grounded in the passages given and checked against the schema above: where the model file says a tool
      // is slow to think, they are asked at its lowest effort.
      lowEffort: "quiz",
      run,
      signal,
      schema,
      system: [
        systemPrompt("quiz.batch", {
          contentLanguage: languageName(plan.language),
        }),
        snapshot.interests,
      ]
        .filter(Boolean)
        .join("\n"),
      prompt: JSON.stringify({
        count: batchCount,
        types: config.types,
        questionKinds,
        passages: passages.map((row) => ({
          id: row.id,
          text: row.text.slice(0, 1000),
        })),
        previousQuestions: questions.map((question) => question.stem),
        ...(snapshot.rejected?.length
          ? { rejectedQuestions: snapshot.rejected }
          : {}),
        ...(snapshot.focus ? { focus: snapshot.focus } : {}),
      }),
    });
    snapshot.provenance = { provider: result.provider, model: result.model };
    for (const row of (result.data as z.infer<typeof schema>).questions) {
      const base = {
        id: uuidv7(),
        generatedBy: { provider: result.provider, model: result.model },
        stem: row.stem,
        explanation: row.explanation,
        sourceIds: row.passageIds,
        topicId: row.passageIds
          .map((id) => snapshot.passageTopics?.[id])
          .find(Boolean),
      };
      if (row.kind === "mcq") {
        const indexed = shuffled(
          row.options.map((option, i) => ({
            option,
            correct: i === row.correct,
          })),
        );
        questions.push({
          ...base,
          options: indexed.map((entry) => entry.option),
          grade: {
            kind: "mcq",
            picked: -1,
            correct: indexed.findIndex((entry) => entry.correct),
          },
        });
      } else if (row.kind === "tf")
        questions.push({
          ...base,
          grade: { kind: "tf", picked: false, correct: row.correct },
        });
      else if (row.kind === "completion")
        questions.push({
          ...base,
          grade: { kind: "completion", answers: [], accepted: [row.accepted] },
        });
      else if (row.kind === "open")
        questions.push({
          ...base,
          grade: {
            kind: "open",
            answer: "",
            reference: row.reference,
            rubric: row.rubric,
          },
        });
      else
        questions.push({
          ...base,
          left: row.pairs.map((pair) => pair[0]!),
          right: shuffled(row.pairs.map((pair) => pair[1]!)),
          grade: {
            kind: "matching",
            pairs: [],
            correct: row.pairs.map((pair) => [pair[0]!, pair[1]!]),
          },
        });
    }
    if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
    onBatch?.();
  }
}

/** A copy in random order, so an option's position says nothing about the answer. */
function shuffled<T>(items: T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

export function saveQuizSnapshot(
  db: Database.Database,
  input: QuizInput,
  snapshot: QuizSnapshot,
  existingId?: string,
): string {
  return db.transaction(() => {
    const id = existingId ?? saveQuiz(db, input.planId, []);
    const body = {
      // Every quiz corrects each answer as it is given.
      config: { ...snapshot.config, feedback: true },
      ...(snapshot.explanation ? { explanation: snapshot.explanation } : {}),
      ...(input.title ? { title: input.title } : {}),
      complete: snapshot.questions.length === snapshot.config.count,
      questions: snapshot.questions.map(({ grade, ...question }) => ({
        ...question,
        answer: grade,
      })),
    };
    const models = [...new Map(snapshot.questions.flatMap((q) => q.generatedBy ? [[`${q.generatedBy.provider}:${q.generatedBy.model}`, q.generatedBy] as const] : [])).values()];
    const provenance = models.length === 1 ? models[0] : models.length > 1 ? undefined : snapshot.provenance;
    const updated = db
      .prepare(
        "UPDATE items SET topic_id = ?, body_json = ?, grounding = ?, engine_provider = ?, model_id = ?, model_source = ?, prompt_template = 'quiz.batch', prompt_version = ? WHERE id = ? AND plan_id = ?",
      )
      .run(
        snapshot.config.scope === "topic" ? (input.topicId ?? null) : null,
        JSON.stringify(body),
        snapshot.grounding,
        provenance?.provider ?? null,
        provenance?.model ?? null,
        provenance ? "reported" : null,
        templateVersion("quiz.batch"),
        id,
        input.planId,
      );
    if (!updated.changes) throw new Error("quiz-missing");
    for (const passage of snapshot.passages)
      db.prepare(
        "INSERT OR IGNORE INTO item_passages (item_id, passage_id) VALUES (?, ?)",
      ).run(id, passage.id);
    return id;
  })();
}

export async function startConfiguredQuiz(
  db: Database.Database,
  input: QuizInput,
  run?: GenerateInput["run"],
) {
  const snapshot = prepareQuiz(db, input);
  await generateQuiz(snapshot, run);
  return startAttempt(db, input.planId, saveQuizSnapshot(db, input, snapshot));
}
