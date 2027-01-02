import { z } from "zod";
import { LINK_MODES, MATERIAL_KINDS, MAX_LINK_PATHS, MAX_SUBJECT_NAME } from "./linked-folders";
import { FILE_KINDS } from "./file-kind";
import { SharedFileSchema } from "./shared-file";
import { runtimePackIds } from "./figure-kinds";
import { checkClaimSchema, anchoredCheckSchema } from "./math-check";
import { MAX_EXAM_AT, PLAN_FILE_PARTS, PLAN_TITLE_MAX, planFileSchema } from "./plan-file";
import { examSessionsSchema } from "./exam-sessions";
import { installableProviders } from "./installers";
import { MAX_ATTACHED_FILES } from "./source-types";

import {
  conceptGraphSchema as conceptGraph,
  mapOpSchema as mapOp,
  mapSummarySchema,
  mapEntrySchema,
  mapAddressSchema as mapAddress,
  mapAddressInput,
  MAP_INSTRUCTION_MAX,
} from "./concept-map";
import {
  CHAT_SEED_BODY_MAX,
  CHAT_TEXT_MAX,
  CHAT_TITLE_MAX,
  engineProviders,
  NEW_CARDS,
  PROFILE_LIMITS,
} from "./limits";

export {
  CHAT_SEED_BODY_MAX,
  CHAT_TEXT_MAX,
  CHAT_TITLE_MAX,
  engineProviders,
  NEW_CARDS,
  PROFILE_LIMITS,
} from "./limits";
export type { EngineProvider } from "./limits";

/** The time limit of a simulation, in minutes. A past paper's duration is held within it. */
export const SIMULATION_MIN_MINUTES = 10;
export const SIMULATION_MAX_MINUTES = 240;

/** The short check of a local model after its download: speed and one structured answer. */
const localCheckSchema = z.object({
  version: z.number(),
  model: z.string(),
  tokensPerSecond: z.number(),
  structured: z.boolean(),
  passed: z.boolean(),
  at: z.number(),
  failure: z.enum(["slow", "structured", "error"]).optional(),
});

const JobState = z.enum([
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancelled",
  "interrupted",
]);

/** A dated exam in the session planner; `behind` is set when work is left on its exam day at this pace. */
const plannerExam = z.object({
  planId: z.string(),
  title: z.string(),
  subject: z.string().nullable(),
  examDate: z.string(),
  daysToExam: z.number().int(),
  mastery: z.number(),
  target: z.number(),
  remainingMinutes: z.number(),
  behind: z
    .object({ daysLate: z.number().int().nullable(), masteryAtExam: z.number() })
    .nullable(),
});

const dueCardSchema = z.object({
  id: z.string(),
  front: z.string(),
  back: z.string(),
  topicId: z.string().nullable(),
  sectionPath: z.string().nullable(),
  heading: z.string().optional(),
  passageId: z.string().nullable(),
  sourceId: z.string().nullable(),
  chapter: z.number().nullable(),
  handMade: z.boolean(),
  state: z.object({
    intervalDays: z.number(),
    ease: z.number(),
    dueAt: z.number(),
  }),
});

/** A card proposed from a text, before the student keeps it. `passageId` names the source passage its fact comes from. */
const proposedCardSchema = z.object({
  front: z.string().max(NEW_CARDS.face),
  back: z.string().max(NEW_CARDS.face),
  passageId: z.string().nullable(),
  // Where the passage comes from, for the chip that names it; a reply carries it, saving does not read it.
  source: z.object({ sourceId: z.string().optional(), title: z.string(), page: z.number().int().nullable() }).nullish(),
});

/** One mixed review: its remaining cards and one progress count over cards plus questions (LES-13). */
const citationSchema = z.object({ passageId: z.string(), label: z.string() });

/** Where a passage sits in its source. Each kind of source fills in the parts it has. */
const locatorSchema = z.object({
  chapter: z.number().optional(),
  paragraph: z.string().optional(),
  page: z.number().optional(),
  slide: z.number().optional(),
  /** A picture of a Word file or deck that OCR read: its number among the file's pictures. */
  picture: z.number().optional(),
  /** The heading of the passage in a text or Word file. */
  heading: z.string().optional(),
});

/** The boxes of a free book's paragraph by name and number ("Teorema 2.4"), which its text leaves out: `numberedBoxes`. */
const boxLabelsSchema = z.array(z.string()).optional();

/** A quiz question as the quiz screen gets it: what to answer and the kind of answer, never the answer itself. */
const quizQuestionSchema = z.object({
  id: z.string(),
  sourceId: z.string().optional(),
  stem: z.string(),
  grade: z.object({ kind: z.string() }),
  options: z.array(z.string()).optional(),
  left: z.array(z.string()).optional(),
  right: z.array(z.string()).optional(),
});

/** A source queued for import: its row and job, and what the import found so far. */
const importResultSchema = z.object({
  sourceId: z.string(),
  jobId: z.string().optional(),
  /** The same material was already a source: that source is returned, and no job started. */
  existing: z.boolean().optional(),
  title: z.string(),
  chapters: z.number(),
  passages: z.number(),
  exercises: z.number(),
});
// One kind of evidence in a topic's mastery: how many observations, their summed weight and weighted score, their average.
const masteryPartSchema = z.object({
  count: z.number().int(),
  weight: z.number(),
  points: z.number(),
  mean: z.number(),
});
const quizResultSchema = z.object({
  score: z.number(),
  picks: z.record(z.string(), z.string()),
  // The steps written under an open answer, by question id; only the questions that have some.
  steps: z.record(z.string(), z.string()).optional(),
  results: z.array(
    z.object({
      id: z.string(),
      score: z.number(),
      expected: z.string(),
      explanation: z.string(),
      // Source chips for [Pn] references in the explanation.
      citations: z.array(citationSchema),
      // Marked wrong by the student; shown but not scored.
      flagged: z.boolean().optional(),
    }),
  ),
});
const reviewSessionSchema = z.object({
  sessionId: z.string(),
  // The quiz attempt whose wrong answers this review starts from, when the student asked to review its mistakes.
  fromAttemptId: z.string().optional(),
  cards: z.array(dueCardSchema),
  // The cards of this review the student has answered, oldest first, each with its latest answer: the end of the
  // card phase lists them under the answer given, and they survive leaving the page.
  answers: z.array(
    z.object({
      cardId: z.string(),
      reviewId: z.string(),
      rating: z.enum(["again", "hard", "good", "easy"]),
      front: z.string(),
      subject: z.string().nullable(),
    }),
  ),
  attemptId: z.string(),
  questions: z.array(
    quizQuestionSchema,
  ),
  progress: z.object({
    done: z.number(),
    total: z.number(),
    cardsDone: z.number(),
    cardsTotal: z.number(),
    questionsDone: z.number(),
    questionsTotal: z.number(),
    // Questions a gap drill still owes: expected, not done, and part of `total`.
    questionsPending: z.number(),
  }),
  next: z.enum(["cards", "questions", "waiting", "done"]),
  // Gap drills that have not delivered; delivered ones are already among the questions.
  // `state` is the drill job's state, or "skipped" after the student chose to go on without it; a skipped drill is not waited for.
  drills: z.array(
    z.object({
      topicId: z.string(),
      gapId: z.string().optional(),
      title: z.string(),
      jobId: z.string(),
      state: z.string(),
      want: z.number(),
      /** The job's stored error, for a failed one. */
      error: z.string().optional(),
    }),
  ),
  // LES-03: the short explanation of each drill whose questions are already in the review.
  explanations: z.array(
    z.object({
      topicId: z.string(),
      gapId: z.string().optional(),
      title: z.string(),
      text: z.string(),
    }),
  ),
});

const simulationViewSchema = z.object({
  attemptId: z.string(),
  planId: z.string(),
  deadline: z.number(),
  leftMs: z.number(),
  submitted: z.boolean(),
  /** When the answers froze, for an exam handed in. */
  submittedAt: z.number().optional(),
  minutes: z.number(),
  locked: z.boolean(),
  blocked: z.string().optional(),
  generated: z.object({ provider: z.string(), model: z.string() }).optional(),
  questions: z.array(
    z.object({ id: z.string(), stem: z.string(), topicId: z.string().optional() }),
  ),
  picks: z.record(z.string(), z.string()),
  /** Questions marked "Segna per dopo" while the exam runs. */
  marked: z.array(z.string()),
  /** The question the student had open at the last save; absent until they move. */
  current: z.string().optional(),
  topics: z.array(
    z.object({ id: z.string(), title: z.string(), score: z.number() }),
  ),
  grading: z
    .object({
      jobId: z.string(),
      state: JobState,
      progress: z.number(),
      error: z.string().nullable(),
      provider: z.string().optional(),
      model: z.string().optional(),
    })
    .optional(),
  score: z.number().optional(),
  // Every grade once handed in; while grading runs, the ones graded so far.
  results: z
    .array(
      z.object({
        id: z.string(),
        score: z.number(),
        expected: z.string(),
        feedback: z.string(),
        missed: z.array(z.string()),
        provider: z.string(),
        model: z.string(),
      }),
    )
    .optional(),
});

const JobStepView = z.object({
  name: z.string(),
  label: z.string(),
  state: z.enum(["pending", "running", "succeeded", "failed"]),
});

/** A plan or map job as its page shows progress. */
const jobProgressSchema = z.object({
  jobId: z.string(),
  state: JobState,
  progress: z.number(),
  stepLabel: z.string().nullable(),
  error: z.string().nullable(),
});

/** An engine refused a call and another one answered: who was asked, who answered, and why. */
const JobFallback = z.object({
  from: z.string(),
  to: z.string(),
  reason: z.enum(["limit", "signed-out", "model", "not-installed"]),
});

export const JobView = z.object({
  id: z.string(),
  kind: z.string(),
  /** What the job works on, such as the source being imported. */
  title: z.string().optional(),
  /** The topic study work is about, such as the topic of a quiz being written. */
  topic: z.string().optional(),
  /** The topics a Review asked about, in question order: a Review has no single topic. */
  topics: z.array(z.string()).optional(),
  /** The exam the work belongs to. */
  exam: z.string().optional(),
  /** Work on a diagnostic test or a Review, which have no single topic. */
  activity: z.enum(["diagnostic", "review"]).optional(),
  /** Work a page does itself, such as a lesson being written: that page stops it, the jobs list cannot. */
  inPage: z.literal(true).optional(),
  /** What a page waiting on the job knows it by, such as the attempt and question an answer check is for. */
  ref: z.string().optional(),
  state: JobState,
  progress: z.number(),
  /** How many things the work has reached so far, such as the files found in a folder being read. */
  count: z.number().optional(),
  stepLabel: z.string().nullable(),
  error: z.string().nullable(),
  steps: z.array(JobStepView),
  /** When the job last changed state, in ms since the epoch: for a finished job, when it finished. */
  updatedAt: z.number(),
  /** Set when an automatic engine refused a call of this job and another engine did the work. */
  fallback: JobFallback.optional(),
  /** Set while the student has the job wait for a tool's requests to come back: the time it retries by itself. */
  waitingUntil: z.number().optional(),
  /**
   * The request the job came from when that request made several jobs of one kind, such as the files of a linked
   * folder: the jobs list shows them as one row. `folder` names the folder they come from; `waiting` counts the files
   * of that request not handed to the queue yet.
   */
  group: z
    .object({ id: z.string(), folder: z.string().optional(), waiting: z.number().optional() })
    .optional(),
});

export type JobView = z.infer<typeof JobView>;

/**
 * Errors that end a job with nothing to make, not with a failure: it read everything and found nothing for the
 * student's request, such as a map asked for in words the material has nothing on. The jobs list shows such a job under
 * what needs the student, on any day, with its own line and no retry, until it is changed or dismissed.
 */
export const EMPTY_RESULT_ERRORS: readonly string[] = ["map-nothing-matched"];

/** Whether a job ended finding nothing for its request (see `EMPTY_RESULT_ERRORS`). */
export function endedEmpty(job: Pick<JobView, "state" | "error">): boolean {
  return job.state === "failed" && job.error != null && EMPTY_RESULT_ERRORS.includes(job.error);
}

const IpcErrorBody = z.object({
  code: z.string(),
  messageKey: z.string(),
  params: z.record(z.string(), z.union([z.string(), z.number()])),
  detail: z.string(),
});

export type IpcErrorBody = z.infer<typeof IpcErrorBody>;


export class IpcError extends Error {
  readonly params: Record<string, string | number>;
  readonly detail: string;

  constructor(
    readonly code: string,
    readonly messageKey: string,
    params: Record<string, string | number> = {},
    detail = "",
  ) {
    super(code);
    this.params = params;
    this.detail = detail;
  }

  toBody(): IpcErrorBody {
    return {
      code: this.code,
      messageKey: this.messageKey,
      params: this.params,
      detail: this.detail,
    };
  }
}

export function toIpcError(err: unknown): IpcErrorBody {
  if (err instanceof IpcError) return err.toBody();
  if (isAbort(err)) {
    return {
      code: "aborted",
      messageKey: "errors.aborted",
      params: {},
      detail: "",
    };
  }
  const tooLong = err instanceof z.ZodError ? err.issues.find((issue) => issue.code === "too_big" && issue.origin === "string") : undefined;
  if (tooLong && tooLong.code === "too_big")
    return new IpcError("input-too-long", "errors.inputTooLong", { max: Number(tooLong.maximum) }).toBody();
  return {
    code: "internal",
    messageKey: "errors.internal",
    params: {},
    detail: err instanceof Error ? err.message : "",
  };
}

export function isAbort(err: unknown): boolean {
  return (
    !!err &&
    typeof err === "object" &&
    "name" in err &&
    (err as { name?: string }).name === "AbortError"
  );
}

const guidedContext = z.object({
  subject: z.string().trim().min(1).max(200),
  semesters: z.array(z.string().trim().min(1).max(40)).min(1).max(12),
  language: z.enum(["it", "en"]),
});

const runtimePhaseSchema = z.enum(["idle", "downloading", "ready", "failed"]);
const EducationLevelSchema = z.enum([
  "primary",
  "lower-secondary",
  "upper-secondary",
  "technical",
  "vocational",
  "university",
  "other",
]);

/** Grades, goals and mastery shown out of 30 or out of 100. */
const GradeScaleSchema = z.union([z.literal(30), z.literal(100)]);

/** What a job's model call is doing now (`src/core/jobs/activity.ts`), for the page that waits on it. */
const JobActivity = z.object({ phase: z.enum(["starting", "thinking", "writing"]), since: z.number() });

const engineFeature = z.enum([
  "default",
  "chat",
  "plan",
  "lesson",
  "grading",
  "map",
  "vision",
  "cards",
  "solve",
]);
const engineSelection = z.object({
  provider: z.string(),
  model: z.string(),
  effort: z.string().optional(),
  fast: z.boolean().optional(),
  auto: z.boolean().optional(),
  /** The reasoning effort the student picked for a task Pyxis chose the model for. */
  effortChoice: z.string().optional(),
});
/** Tokens counted over some model calls. `inputTokens` includes the ones read from and written to the prompt cache. */
/** Why a file attached to a chat is not usable. Each has its own text, shown on the file's own chip. */
export const ATTACHMENT_ERRORS = [
  "password",
  "unreadable",
  "read-timeout",
  "empty",
  "too-large",
  "picture-too-large",
  "too-many",
  "unsupported",
  "denied",
  "cancelled",
  "data",
] as const;
export type AttachmentError = (typeof ATTACHMENT_ERRORS)[number];

/**
 * A file attached to the composer, as core reads it. A document is read as the Library reads one (and a scan page by
 * page); a photo is fitted for the model. `needs-data` is a scan that waits for the OCR language data.
 */
export const AttachmentView = z.object({
  id: z.string(),
  name: z.string(),
  kind: z.enum(["document", "photo"]),
  size: z.number(),
  state: z.enum(["reading", "ready", "failed", "needs-data"]),
  /** What the reading is doing: the file as a whole, or a scan page by page. */
  phase: z.enum(["read", "scan"]).optional(),
  /** How far the reading is, from 0 to 1, when core knows. */
  progress: z.number().optional(),
  /** For a scan: the page being read and the number of pages. */
  page: z.number().optional(),
  pages: z.number().optional(),
  error: z.enum(ATTACHMENT_ERRORS).optional(),
});
export type AttachmentView = z.infer<typeof AttachmentView>;

/** A file a sent message carried. `sourceId` is the hidden copy of a document; a photo has `sha` and `mime` to show it again. */
/**
 * What a Pyxis tool did in a chat reply, shown where the model called it (a ```pyxis-tool block names it by `id`), by tool.
 * `create_flashcards`: the cards created, those skipped as already in the deck, the few words the model gave that complete
 * "8 flashcard …", the subject's or exam's name, the first fronts, and after «Annulla» how many it removed.
 */
const flashcardsResultView = z.object({
  id: z.string(),
  tool: z.literal("create_flashcards"),
  count: z.number().int(),
  duplicates: z.number().int(),
  title: z.string().nullable(),
  deck: z.string(),
  /** The subject Pyxis chose for a chat that had none, as the likeliest one; null when the chat named it. */
  guessed: z.string().nullable(),
  fronts: z.array(z.string()),
  /** Cards «Annulla» took out of the deck; null while the result stands. */
  undone: z.number().int().nullable(),
});
/**
 * How the background job behind a map or a quiz made from the chat is going: `working` while it waits or runs, `done`,
 * `failed` with the job's own error code (`error`), `cancelled` when the student stopped it in Attività, `interrupted`
 * when Pyxis closed while it ran and it could not go on.
 */
const toolJobState = z.enum(["working", "done", "failed", "cancelled", "interrupted"]);
/**
 * `create_map`: a concept map built in Mappe under the chat's subject, on the topic the model named. While its job works
 * there is no map yet; once done, `concepts` and `branches` count it and `shape` draws it as the Mappe tiles do.
 * `undone` is set after «Annulla» (or «Ferma» while it worked): the map is out of Mappe until «Ripristina».
 */
const mapResultView = z.object({
  id: z.string(),
  tool: z.literal("create_map"),
  job: toolJobState,
  error: z.string().nullable(),
  /** What the job's model call is doing and since when, while it works (`activityOf`); null between calls. */
  activity: JobActivity.nullable(),
  undone: z.boolean(),
  /** Undone by «Ferma» while it was built, so no map was made: the card says the creation stopped. */
  stopped: z.boolean(),
  /** False for an undone result «Ripristina» cannot bring back: what it went into was deleted since. */
  restorable: z.boolean(),
  /** The map was deleted in Mappe (or with its subject) after it was made: there is nothing to open or undo. */
  gone: z.boolean(),
  topic: z.string(),
  subject: z.string(),
  /** The subject Pyxis chose for a chat that had none, as the likeliest one; null when the chat named it. */
  guessed: z.string().nullable(),
  subjectId: z.string(),
  mapId: z.string(),
  concepts: z.number().int(),
  branches: z.number().int(),
  shape: z.array(z.number().int()),
});
/**
 * `create_quiz`: a quiz in the chat's exam, on the topic the model named, written by the quiz's own job and waiting in
 * the exam's unfinished activities. `kinds` counts its questions by type, `minutes` is the quiz page's estimate.
 * `written` counts the questions there are so far: from the first, the quiz page opens it while the job writes the rest.
 * `handedIn` is set once the student handed it in: its grade is the student's, so it can no longer be undone.
 */
const quizResultView = z.object({
  id: z.string(),
  tool: z.literal("create_quiz"),
  job: toolJobState,
  error: z.string().nullable(),
  /** What the job's model call is doing and since when, while it works (`activityOf`); null between calls. */
  activity: JobActivity.nullable(),
  undone: z.boolean(),
  /** Undone by «Ferma» while it was written, so the quiz was never finished: the card says the creation stopped. */
  stopped: z.boolean(),
  /** False for an undone result «Ripristina» cannot bring back: what it went into was deleted since. */
  restorable: z.boolean(),
  /** The quiz was deleted from the exam's unfinished activities (or with its exam) after it was made. */
  gone: z.boolean(),
  topic: z.string(),
  exam: z.string(),
  /** The subject Pyxis chose for a chat that had none, as the likeliest one; null when the chat named it. */
  guessed: z.string().nullable(),
  planId: z.string(),
  attemptId: z.string(),
  /** The topic the quiz page opens under: the quiz's own, or the exam's first for a quiz across the exam. */
  routeTopicId: z.string().nullable(),
  count: z.number().int(),
  written: z.number().int(),
  kinds: z.partialRecord(z.enum(["mcq", "tf", "completion", "matching", "open"]), z.number().int()),
  minutes: z.number().int(),
  handedIn: z.boolean(),
});
/**
 * Where a proposal of an "ask first" tool stands. `pending` waits for the student; `stale` can no longer be applied
 * because what it was computed from changed since; `expired` was replaced by a later proposal of the same kind (or its
 * reply was answered again); `declined` the student said no; `applied` the student said yes and the app made the change;
 * `restored` a deletion the student then undid.
 */
const proposalState = z.enum(["pending", "stale", "expired", "declined", "applied", "restored"]);
export type ProposalState = z.infer<typeof proposalState>;
const proposalBase = {
  id: z.string(),
  state: proposalState,
  /** The reply that made it is saved: until then the card's buttons wait. */
  ready: z.boolean(),
  /** What the card shows, as a fingerprint the confirming call sends back. */
  seen: z.string(),
};
/**
 * `propose_path_change`: a change to the chat's exam, shown as the old and the new value. `date` moves the exam's next
 * session; `hours` are the planner's weekly hours, which hold for every exam; `before` and `after` are the path's
 * topics now and after the change. A removed topic is archived, an added one is new or an archived one brought back.
 * `changed` counts the topics removed, added and moved; `gone` is set once the exam was deleted.
 */
const pathProposalView = z.object({
  ...proposalBase,
  tool: z.literal("propose_path_change"),
  planId: z.string(),
  exam: z.string(),
  gone: z.boolean(),
  date: z
    .object({
      from: z.number().nullable(),
      to: z.number(),
      label: z.string().nullable(),
      /** The exam's next session once this one moves, when that is another session. */
      next: z.object({ date: z.number(), label: z.string().nullable() }).nullable(),
    })
    .nullable(),
  /** The new date is a day already past, which no confirm can write. */
  datePast: z.boolean(),
  /** Once applied: the exam's next session date after the change. */
  appliedDate: z.number().nullable(),
  hours: z.object({ from: z.number().nullable(), to: z.number(), exams: z.number().int() }).nullable(),
  before: z.array(z.object({ title: z.string(), removed: z.boolean() })),
  after: z.array(
    z.object({ title: z.string(), added: z.boolean(), restored: z.boolean(), movedFrom: z.number().int().nullable() }),
  ),
  changed: z.number().int(),
});
/**
 * `propose_exam`: a new exam as a draft, with the Library's material of its subject, which the build would read. Once
 * created, `created` follows the exam's build job as a map's card follows its job. `existing` names an exam of that
 * name made since, which leaves the proposal stale.
 */
const examProposalView = z.object({
  ...proposalBase,
  tool: z.literal("propose_exam"),
  title: z.string(),
  subject: z.string().nullable(),
  date: z.number().nullable(),
  sources: z.array(z.object({ id: z.string(), title: z.string() })),
  existing: z.string().nullable(),
  /** The exam's date is a day already past, which no confirm can write. */
  datePast: z.boolean(),
  created: z
    .object({
      planId: z.string(),
      /** The exam's build, which the card starts again when it stopped. */
      jobId: z.string(),
      job: z.enum(["working", "done", "failed", "cancelled", "interrupted"]),
      error: z.string().nullable(),
      activity: JobActivity.nullable(),
      gone: z.boolean(),
    })
    .nullable(),
});
/**
 * `propose_delete`: flashcards, a concept map or a quiz not handed in, in the chat's exam or subject, counted by the app.
 * Flashcards: `count` go, `reviewed` of them were reviewed (their reviews stay with them), `handMade` cards the student
 * wrote stay, as do `others` of the exam or subject. A map has `count` concepts; a quiz has `count` questions with
 * `answered` answers given. Every deletion can be undone from the chat («Annulla»).
 */
const deleteProposalView = z.object({
  ...proposalBase,
  tool: z.literal("propose_delete"),
  kind: z.enum(["flashcards", "map", "quiz"]),
  /** The topic, the map's title or the quiz's topic; for cards made in the chat, null. */
  name: z.string().nullable(),
  /** The exam or the subject it is in. */
  place: z.string(),
  count: z.number().int(),
  reviewed: z.number().int(),
  handMade: z.number().int(),
  others: z.number().int(),
  answered: z.number().int(),
  /** False once «Annulla» can no longer bring it back: what it went into is gone, or it is in its place again. */
  restorable: z.boolean(),
  /** After «Annulla»: how many came back (flashcards the student restored or removed again since do not). */
  back: z.number().int().nullable(),
  /**
   * Which flashcards: a topic's, the subject's outside its exams, the ones this chat made, cards picked by id, the ones
   * any chat made in the subject, or every card of the subject. Null for a map or a quiz.
   */
  set: z.enum(["topic", "subject", "chat", "ids", "chats", "all"]).nullable(),
  /** Cards the student wrote by hand that this deletion takes too. */
  handMadeIn: z.number().int(),
  /** For cards picked by id: the first fronts, so the card says which they are. */
  fronts: z.array(z.string()),
});
/**
 * `propose_card_edit`: new text for flashcards, shown card by card as the text now and the text after. Once applied,
 * «Annulla» puts back the old text of the cards nobody edited again since; `back` says how many it put back.
 */
const cardEditProposalView = z.object({
  ...proposalBase,
  tool: z.literal("propose_card_edit"),
  cards: z.array(
    z.object({
      id: z.string(),
      /** The exam and topic, or the subject, the card is in. */
      place: z.string(),
      handMade: z.boolean(),
      before: z.object({ front: z.string(), back: z.string() }),
      after: z.object({ front: z.string(), back: z.string() }),
    }),
  ),
  restorable: z.boolean(),
  back: z.number().int().nullable(),
});
/**
 * `ask_stronger_model`: the chat's model handed an exercise to a stronger model, which solved it. It shows nothing where
 * it was called (the reply holds what came of it); the tag under the reply names this model beside the one that wrote it.
 */
const solverResultView = z.object({
  id: z.string(),
  tool: z.literal("ask_stronger_model"),
  provider: z.string(),
  model: z.string(),
});
export const toolResultView = z.discriminatedUnion("tool", [
  flashcardsResultView,
  mapResultView,
  quizResultView,
  solverResultView,
  pathProposalView,
  examProposalView,
  deleteProposalView,
  cardEditProposalView,
]);
export type ToolResultView = z.infer<typeof toolResultView>;
export type PathProposalView = z.infer<typeof pathProposalView>;
export type ExamProposalView = z.infer<typeof examProposalView>;
export type DeleteProposalView = z.infer<typeof deleteProposalView>;
export type CardEditProposalView = z.infer<typeof cardEditProposalView>;
export type ProposalView = PathProposalView | ExamProposalView | DeleteProposalView | CardEditProposalView;
/** What a tool made, as opposed to what it proposed. */
export type MadeResultView = FlashcardsResultView | MapResultView | QuizResultView;
export type FlashcardsResultView = z.infer<typeof flashcardsResultView>;
export type MapResultView = z.infer<typeof mapResultView>;
export type QuizResultView = z.infer<typeof quizResultView>;
export type SolverResultView = z.infer<typeof solverResultView>;

const messageFile = z.object({
  id: z.string(),
  /** Null for a photo sent before names were kept. */
  name: z.string().nullable(),
  kind: z.enum(["document", "photo"]),
  size: z.number().nullable(),
  sourceId: z.string().nullable(),
  sha: z.string().nullable(),
  mime: z.string().nullable(),
});
export type MessageFile = z.infer<typeof messageFile>;

const usageTotals = z.object({
  calls: z.number().int(),
  inputTokens: z.number().int(),
  outputTokens: z.number().int(),
  cacheReadTokens: z.number().int(),
  cacheWriteTokens: z.number().int(),
});

const SmartAnswers = z.record(z.string(), z.number().int());
const PathActivity = z.enum([
  "intro",
  "diagnostic",
  "lesson",
  "practice",
  "quiz",
  "cards",
  "gaps",
  "simulation",
]);
const StepResult = z.object({
  correct: z.number().nonnegative(),
  total: z.number().int().nonnegative(),
});
const LessonSources = z.array(
  z.object({
    sourceId: z.string(),
    title: z.string(),
    places: z.array(
      z.object({
        passageId: z.string(),
        page: z.number().optional(),
        slide: z.number().optional(),
        chapter: z.number().optional(),
        picture: z.number().optional(),
        section: z.string().optional(),
        heading: z.string().optional(),
        /** The version of the file the passage was read from. */
        version: z.number().optional(),
      }),
    ),
  }),
);
const LessonOutput = z.object({
  markdown: z.string(),
  passageIds: z.array(z.string()),
  fallback: z.boolean().optional(),
  /** Why the lesson fell back to the book text: an `engines.errors.*` message key. */
  fallbackReason: z.string().startsWith("engines.errors.").optional(),
  /** The engine that failed, so the page can name it and offer its sign-in. */
  fallbackProvider: z.string().optional(),
  /** The lesson row its answers belong to. */
  itemId: z.string().optional(),
  wording: z.enum(["simple", "balanced", "technical"]).optional(),
  /** Written from the model's general knowledge, not the sources. */
  general: z.boolean().optional(),
  /** Written by an earlier lesson prompt, before smart text: Markdown with citations, until rewritten. */
  earlier: z.boolean().optional(),
  /** Images of the lesson's figure blocks, by figure key. */
  figures: z.record(z.string(), z.string()).optional(),
  /** Saved picks of the lesson's quick checks and recap, by question id. */
  answers: SmartAnswers,
  /** The sources and places of the passages the lesson was given, one place per passage, for its sources row. */
  sources: LessonSources,
  /** The label of each [Pn] chip, by passage order, as Ask labels its citations. */
  citations: z.array(z.string()),
});

/** One part of a topic's lesson as the parts list shows it. */
const PartView = z.object({
  id: z.string(),
  position: z.number().int().min(1),
  kind: z.enum(["part", "recap"]),
  title: z.string(),
  about: z.string(),
  /** An estimate until the part is written, then measured from its words. */
  minutes: z.number().int().min(1),
  /** `writing`: its job is queued or running. `failed`: its last write failed or was cancelled, until it is asked for again. */
  state: z.enum(["unwritten", "writing", "written", "failed"]),
  done: z.boolean(),
});

const OutlineView = z.object({
  id: z.string(),
  parts: z.array(PartView).max(9),
  /** Teaching parts, the recap left out, as "2 parti su 8 lette" counts them. */
  teaching: z.number().int().min(1),
  /** Teaching parts done. */
  done: z.number().int().min(0),
  /** Minutes of the undone parts, the recap included. */
  minutesLeft: z.number().int().min(0),
});

const linkedFolderSchema = z.object({
  id: z.string(),
  path: z.string(),
  name: z.string(),
  mode: z.enum(LINK_MODES),
  /** `names`: no model named the subjects, so they are the folder names. */
  detection: z.enum(["ai", "names"]),
  /** What the last look could not read: folders nested past MAX_LINKED_DEPTH, and folders the system would not open. */
  cut: z.object({ depth: z.boolean(), unreadable: z.boolean() }),
  subjects: z.array(
    z.object({
      key: z.string(),
      folder: z.string(),
      name: z.string(),
      kinds: z.array(z.enum(MATERIAL_KINDS)),
      skipped: z.boolean(),
    }),
  ),
  /** The files Pyxis reads there now, how many of them are read, and how many ended without a usable reading. */
  files: z.number().int().nonnegative(),
  read: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  /** When Pyxis last looked at the folder, or null before its first look. */
  checkedAt: z.number().nullable(),
  /** `missing`: not on disk (unplugged, renamed or deleted). `reading`: a look or some of its readings are running. */
  state: z.enum(["ready", "reading", "missing"]),
});

export const requests = {
  "jobs.list": { input: z.object({}), output: z.array(JobView) },
  /** Jobs that finished today and were not cleared, newest first. */
  "jobs.finished": { input: z.object({}), output: z.array(JobView) },
  "jobs.startDemo": {
    input: z.object({ failOnce: z.boolean().optional() }),
    output: z.object({ jobId: z.string() }),
  },
  "jobs.cancel": {
    input: z.object({ jobId: z.string() }),
    output: z.object({}),
  },
  /** Stops every queued and running job the jobs list can stop, and returns their ids. */
  "jobs.stopAll": {
    input: z.object({}),
    output: z.object({ jobIds: z.array(z.string()) }),
  },
  /** Resumes stopped (cancelled or interrupted) jobs from the step they reached; other ids are ignored. */
  "jobs.resumeAll": {
    input: z.object({ jobIds: z.array(z.string()).max(100_000) }),
    output: z.object({ jobIds: z.array(z.string()) }),
  },
  "jobs.retry": {
    input: z.object({ jobId: z.string() }),
    output: z.object({}),
  },
  "jobs.resume": {
    input: z.object({ jobId: z.string() }),
    output: z.object({}),
  },
  "jobs.dismiss": {
    input: z.object({ jobId: z.string() }),
    output: z.object({}),
  },
  /** A job that stopped because its tool ran out of requests goes on with another tool the student chose. */
  "jobs.retryWith": {
    input: z.object({ jobId: z.string(), provider: z.enum(installableProviders) }),
    output: z.object({}),
  },
  /** The student has such a job wait until its tool's requests are back (`wait`), or gives the wait up. */
  "jobs.wait": {
    input: z.object({ jobId: z.string(), wait: z.boolean() }),
    output: z.object({}),
  },
  /** Debug mode's record of a job's AI calls, masked, or null when it has none (debug mode was off, or no AI ran). */
  "jobs.log": {
    input: z.object({ jobId: z.string() }),
    output: z
      .object({
        calls: z.array(
          z.object({
            id: z.string(),
            at: z.string(),
            provider: z.string(),
            model: z.string(),
            access: z.enum(["subscription", "api-key", "local"]),
            kind: z.string().optional(),
            prompt: z.string(),
            system: z.string().optional(),
            ms: z.number().nullable(),
            text: z.string().nullable(),
            textLength: z.number().nullable(),
            finishReason: z.string().optional(),
            error: z.string().optional(),
            inputTokens: z.number().optional(),
            outputTokens: z.number().optional(),
            events: z.array(z.object({ at: z.string(), event: z.unknown() })),
            eventCount: z.number(),
          }),
        ),
        /** The log file's text, for "Copy log": the newest part when the file is past the read limit. */
        text: z.string(),
        truncated: z.boolean(),
        capped: z.boolean(),
      })
      .nullable(),
  },
  /** "Show technical details and debug" in AI tools, Advanced. Off by default. */
  "debug.get": { input: z.object({}), output: z.object({ on: z.boolean() }) },
  "debug.set": { input: z.object({ on: z.boolean() }), output: z.object({ on: z.boolean() }) },
  /** What "Export logs" would hold: whether debug mode left detailed logs, and the version and system for a report. */
  "logs.status": {
    input: z.object({}),
    output: z.object({ detailed: z.boolean(), version: z.string(), system: z.string() }),
  },
  /** The log export as a zip, base64, for the save bridge. `detailed` adds debug mode's logs, which hold study text. */
  "logs.export": {
    input: z.object({ detailed: z.boolean() }),
    output: z.object({
      /** Names this export for `logs.saved`. */
      id: z.string(),
      filename: z.string().regex(/^[\w.-]{1,120}\.zip$/),
      base64: z.string(),
      detailedFiles: z.number().int().min(0),
      leftOut: z.number().int().min(0),
    }),
  },
  /** The export with this `logs.export` id is saved: the app log records it. Nothing is logged for one never saved. */
  "logs.saved": {
    input: z.object({ id: z.string().max(64) }),
    output: z.void(),
  },
  "engines.overview": {
    input: z.object({}),
    output: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        kind: z.enum(["cli", "api"]),
        installed: z.boolean(),
        /** Signed in, and no call since was refused. */
        loggedIn: z.boolean(),
        /** The CLI says it is signed in, but the provider refused a call: the sign-in expired. */
        refused: z.boolean(),
        disabled: z.boolean(),
        version: z.string(),
        path: z.string(),
        withinTestedRange: z.boolean(),
        /** The installed program is older than Pyxis can run (Antigravity before 1.5): the tool is left out until it is updated. */
        outdated: z.boolean().optional(),
        /** The student has seen what this provider receives. Pyxis sends it nothing until then. */
        acknowledged: z.boolean(),
        /**
         * The notice the student confirmed is the current one, which names their results too. A tool confirmed before
         * works without the chat's results tool, and gets the notice once more. Always true for the local model.
         */
        current: z.boolean().optional(),
        /** The student lets Pyxis use this engine (always true in automatic mode). */
        allowed: z.boolean(),
        /** Models its subscription refused today. The engine still works on its other models. */
        refusedModels: z.array(z.string()),
        /** When its usage limit resets, in milliseconds since the epoch. Null while it has requests left. */
        limitedUntil: z.number().nullable(),
        /** The limit came without a reset, so `limitedUntil` is the wait Pyxis guessed, not a time to tell the student. */
        limitGuessed: z.boolean().optional(),
        capabilities: z.object({
          effort: z.boolean(),
          fast: z.boolean(),
          /** False when the CLI has no sign-out command, so Pyxis cannot sign the student out. */
          signOut: z.boolean(),
        }),
      }),
    ),
  },
  "engines.models": {
    input: z.object({ provider: z.string() }),
    output: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        efforts: z.array(z.object({ id: z.string(), label: z.string() })),
        defaultEffort: z.string().optional(),
        fast: z.boolean(),
      }),
    ),
  },
  "engines.acknowledge": {
    input: z.object({
      providers: z.array(z.enum(engineProviders)).min(1).max(engineProviders.length),
    }),
    output: z.object({ ok: z.literal(true) }),
  },
  /**
   * The engines the student lets Pyxis use (null is automatic: every engine that is ready, now or later) and the order
   * they put their tools in, first to last (null while they never set one, and Pyxis shares the work among them).
   */
  "engines.choice": {
    input: z.object({}),
    output: z.object({
      allowed: z.array(z.string()).nullable(),
      order: z.array(z.string()).nullable(),
    }),
  },
  /** Saves the order of the student's tools. Null hands the sharing of the work back to Pyxis. */
  "engines.reorder": {
    input: z.object({
      order: z.array(z.enum(installableProviders)).min(1).max(installableProviders.length).nullable(),
    }),
    output: z.object({ ok: z.literal(true) }),
  },
  "engines.choose": {
    input: z.object({
      allowed: z
        .array(z.enum(engineProviders))
        .min(1)
        .max(engineProviders.length)
        .nullable(),
    }),
    output: z.object({ ok: z.literal(true) }),
  },
  "engines.test": {
    input: z.object({
      provider: z.string(),
      model: z.string().optional(),
      effort: z.string().optional(),
      fast: z.boolean().optional(),
    }),
    output: z.object({
      ok: z.literal(true),
      latencyMs: z.number(),
      model: z.string(),
      inputTokens: z.number(),
    }),
  },
  "engines.setFeature": {
    input: z.object({
      /** Hard exercises have no model of their own to pin: they follow the chat's tool. */
      feature: engineFeature.exclude(["solve"]),
      provider: z.string(),
      model: z.string(),
      effort: z.string().optional(),
      fast: z.boolean().optional(),
    }),
    output: z.object({ warning: z.string().nullable() }),
  },
  "engines.setEffort": {
    input: z.object({
      feature: engineFeature,
      /** Leave out to return the task to its automatic level. */
      effort: z.string().optional(),
    }),
    output: z.object({ ok: z.literal(true) }),
  },
  /** The tasks the student switched off, read apart from the model rows, which may not exist yet. */
  "engines.switchedOff": {
    input: z.object({}),
    output: z.object({ solve: z.boolean() }),
  },
  /** Switches a task off, or on again as it was (only `solve`, which then is never offered to the chat). */
  "engines.setFeatureOff": {
    input: z.object({ feature: z.literal("solve"), off: z.boolean() }),
    output: z.object({ ok: z.literal(true) }),
  },
  "engines.features": {
    input: z.object({}),
    output: z.record(z.string(), engineSelection),
  },
  /**
   * What a tool's row says about the models: the model each of its three roles runs for this account (the first of the
   * role's list the tool reports; null for a role with none), and the role each task runs in on this tool. Core reads
   * the models from the catalog the automatic choice plans from, so the row cannot disagree with the planner.
   */
  "engines.roles": {
    input: z.object({ provider: z.string() }),
    output: z.object({
      /** False while the tool's own models have not been listed: the roles then name the model file's preferred ones. */
      known: z.boolean(),
      roles: z.object({
        fast: z.string().nullable(),
        mid: z.string().nullable(),
        strong: z.string().nullable(),
      }),
      tasks: z.record(z.string(), z.enum(["fast", "mid", "strong"])),
    }),
  },
  /** The names a student reads: each engine's, and each model's that Pyxis has listed, by engine. */
  "engines.names": {
    input: z.object({}),
    output: z.object({
      engines: z.record(z.string(), z.string()),
      models: z.record(z.string(), z.record(z.string(), z.string())),
    }),
  },
  // Tokens each engine used since a moment (the renderer sends the start of the student's week).
  "engines.usage": {
    input: z.object({ since: z.number().int().nonnegative() }),
    output: z.array(
      z.object({
        provider: z.string(),
        name: z.string(),
        ...usageTotals.shape,
      }),
    ),
  },
  "engines.autoConfigure": {
    input: z.object({
      /** Un-pin the listed features (all when omitted) before choosing. */
      reset: z.boolean().optional(),
      features: z.array(engineFeature).optional(),
    }),
    output: z.object({
      /** Ids of the engines that are installed, signed in and usable. */
      ready: z.array(z.string()),
      /** Feature choices after the update. `auto: true` means Pyxis chose it. */
      features: z.record(z.string(), engineSelection),
    }),
  },
  "engines.remove": {
    input: z.object({ provider: z.string() }),
    output: z.object({ ok: z.literal(true) }),
  },
  "engines.logout": {
    input: z.object({ provider: z.string() }),
    output: z.object({ ok: z.literal(true) }),
  },
  "engines.update": {
    input: z.object({ provider: z.string() }),
    output: z.object({ changed: z.boolean(), version: z.string() }),
  },
  "engines.login": {
    input: z.object({ provider: z.string() }),
    output: z.object({
      type: z.string(),
      url: z.string().optional(),
      opened: z.boolean().optional(),
      message: z.string().optional(),
      command: z.array(z.string()).optional(),
    }),
  },
  "engines.install": {
    input: z.object({ provider: z.enum(installableProviders) }),
    output: z.object({ ok: z.literal(true) }),
  },
  "engines.cancelInstall": {
    input: z.object({ provider: z.enum(installableProviders) }),
    output: z.object({ ok: z.literal(true) }),
  },
  "engines.cancelLogin": {
    input: z.object({ provider: z.string() }),
    output: z.object({ ok: z.literal(true) }),
  },
  "engines.capability": {
    input: z.object({
      model: z.string(),
      need: z.enum(["vision", "structured"]),
    }),
    output: z.object({ warning: z.string().nullable() }),
  },
  "engines.sendCode": {
    input: z.object({ provider: z.string(), code: z.string() }),
    output: z.object({}),
  },
  /**
   * Running a model on this computer through Ollama. `reason` is null when the hardware check suggests `model`; else it
   * says why not (`disk` with the model it would need space for). The GPU query runs once per launch.
   */
  "engines.local": {
    input: z.object({}),
    output: z.object({
      hardware: z.object({
        ramBytes: z.number(),
        freeDiskBytes: z.number().nullable(),
        gpu: z
          .object({
            vendor: z.enum(["apple", "nvidia", "amd", "intel", "other"]),
            name: z.string(),
            vramBytes: z.number().nullable(),
            unified: z.boolean(),
          })
          .nullable(),
      }),
      reason: z.enum(["no-gpu", "vram", "ram", "disk", "unknown"]).nullable(),
      model: z
        .object({ id: z.string(), name: z.string(), downloadBytes: z.number() })
        .nullable(),
      ollama: z.object({ running: z.boolean(), version: z.string() }),
      downloaded: z.boolean(),
      /** A download or check in progress. */
      task: z
        .object({
          phase: z.enum(["pull", "check"]),
          completed: z.number(),
          total: z.number(),
        })
        .nullable(),
      /** How the last download or check ended when it did not finish, until the next one starts. */
      last: z
        .object({
          outcome: z.enum(["failed", "cancelled"]),
          detail: z.string(),
        })
        .nullable(),
      check: localCheckSchema.nullable(),
      /** The local model takes tasks: the student has it on and its check passed. */
      enabled: z.boolean(),
      installUrl: z.string(),
      minTokensPerSecond: z.number(),
      minimum: z.object({
        ramGb: z.number(),
        vramGb: z.number(),
        unifiedGb: z.number(),
        diskMarginGb: z.number(),
      }),
    }),
  },
  /** The student agreed: download the suggested model, then check it. Progress arrives as `engine.local`. */
  "engines.localPull": {
    input: z.object({ consent: z.literal(true) }),
    output: localCheckSchema,
  },
  "engines.localCancel": {
    input: z.object({}),
    output: z.object({ ok: z.literal(true) }),
  },
  "engines.localCheck": {
    input: z.object({}),
    output: localCheckSchema,
  },
  "engines.localEnable": {
    input: z.object({ enabled: z.boolean() }),
    output: z.object({ ok: z.literal(true) }),
  },
  "study.lesson": {
    input: z.object({
      planId: z.string(),
      topicId: z.string(),
      wording: z.enum(["simple", "balanced", "technical"]).optional(),
      regenerate: z.boolean().optional(),
      /** A saved lesson to read again as it was, from a finished path step. Nothing is generated or written. */
      itemId: z.string().optional(),
    }),
    output: LessonOutput,
  },
  /** A topic's lesson parts, or an estimate of them before it is planned. Reads only: starts nothing. */
  "study.parts": {
    input: z.object({ planId: z.string(), topicId: z.string() }),
    output: z.object({
      outline: OutlineView.nullable(),
      estimate: z.object({ parts: z.number().int().min(1), minutes: z.number().int().min(1) }),
    }),
  },
  /**
   * One part of a topic's lesson. `legacy` sends the page to `study.lesson`: a lesson item that is not a part, a topic
   * with a lesson written before parts, or the developer agent lesson. A written part starts the part after it.
   */
  "study.part": {
    input: z.object({
      planId: z.string(),
      topicId: z.string(),
      /** Without it, the first part not done, or part 1 when all are. */
      position: z.number().int().min(1).optional(),
      /** Start, resume or retry the part's job (on open and on Riprova). Without it the call only reads. */
      write: z.boolean().optional(),
      /** A saved lesson item of the topic, from a finished step. */
      itemId: z.string().optional(),
      /**
       * The level the student chose on the part: kept on the outline for the parts written after it, and the written
       * part shown at it, from a text written at that level before or written again in the part's job.
       */
      wording: z.enum(["simple", "balanced", "technical"]).optional(),
      /** Write the written part again ("Riscrivi questa parte"), at `wording` or at the level of its text. */
      regenerate: z.boolean().optional(),
    }),
    output: z.discriminatedUnion("mode", [
      z.object({
        mode: z.literal("legacy"),
        /**
         * A lesson written before parts: `finished`, which keeps its menu and gets "Riscrivi in parti"; `earlier`, the
         * version a lesson in parts rewrote (or is about to), shown as it was, read-only.
         */
        old: z.enum(["finished", "earlier"]).optional(),
      }),
      z.object({
        mode: z.literal("parts"),
        /** Null until the topic is planned. */
        outline: OutlineView.nullable(),
        position: z.number().int().min(1),
        /** `book`: no engine is set up, and `lesson` is the part's passages as book text, not saved. */
        state: z.enum(["planning", "writing", "written", "failed", "book"]),
        /**
         * The part job's error as the jobs list has it (`jobErrorKey` reads it). Null for a cancelled, interrupted or
         * unstarted job, and for a failed job the student dismissed: the part still reads `failed`, with no message.
         */
        error: z.string().nullable(),
        /** The written part, or its book text. */
        lesson: LessonOutput.nullable(),
        /** The part's two-line "what you learned". */
        summary: z.string().nullable(),
        next: PartView.nullable(),
        /** The model call of the part's job while it runs; null otherwise. */
        activity: JobActivity.nullable(),
        /** The lesson written before parts that this lesson in parts rewrites, or is about to: "Leggi la versione di prima". */
        replaces: z.object({ itemId: z.string() }).nullable(),
        /**
         * The written part being written again (`writing`), or the last time that failed (`failed`, with the job's
         * error, null after a quit): `level` at a level the student chose, `again` at its own. Its text stays readable.
         */
        rewrite: z
          .object({
            state: z.enum(["writing", "failed"]),
            rewrite: z.enum(["level", "again"]),
            wording: z.enum(["simple", "balanced", "technical"]),
            error: z.string().nullable(),
            jobId: z.string(),
            /** The model call of the rewrite's job while it runs; null otherwise. */
            activity: JobActivity.nullable(),
          })
          .nullable(),
      }),
    ]),
  },
  "study.lessonSection": {
    input: z.object({
      planId: z.string(),
      topicId: z.string(),
      section: z.number().int().min(0),
      note: z.string().max(500).optional(),
      wording: z.enum(["simple", "balanced", "technical"]).optional(),
      /** A section of this part of the topic's lesson in parts, in the text the part shows now. */
      position: z.number().int().min(1).optional(),
    }),
    output: LessonOutput,
  },
  "study.lessonAnswer": {
    input: z.object({
      planId: z.string(),
      itemId: z.string(),
      blockId: z.string().max(200),
      pick: z.number().int().min(0).max(9),
    }),
    output: z.object({
      correct: z.boolean(),
      pick: z.number().int(),
      /** True when this answer finished the closing recap and so the reading. */
      finished: z.boolean(),
      /** Only on a part of a lesson in parts: true when this answer finished the part. `finished` then means the topic's lesson. */
      partDone: z.boolean().optional(),
    }),
  },
  /** "Fatto" on a part with no question: a part shown as book text, or written without a check. */
  // Old lessons in parts.
  "study.rewriteInParts": {
    /** "Riscrivi in parti" on a finished lesson written before parts: starts writing its part 1, the old lesson kept. */
    input: z.object({ planId: z.string(), topicId: z.string() }),
    output: z.object({ ok: z.literal(true) }),
  },
  "study.partDone": {
    input: z.object({
      planId: z.string(),
      topicId: z.string(),
      position: z.number().int().min(1),
    }),
    output: z.object({
      partDone: z.literal(true),
      /** True when every part of the topic's outline is now done, so the topic's lesson is done. */
      finished: z.boolean(),
    }),
  },
  "study.markdown": {
    input: z.object({
      planId: z.string(),
      kind: z.enum(["lesson", "cards", "quiz", "simulation"]),
      attemptId: z.string().optional(),
      topicId: z.string().optional(),
      wording: z.enum(["simple", "balanced", "technical"]).optional(),
      answers: z.boolean().optional(),
    }),
    output: z.object({ filename: z.string(), markdown: z.string() }),
  },
  "study.anki": {
    // history: also write each card's reviews and schedule, so Anki continues where Pyxis stopped.
    input: z.object({
      planId: z.string(),
      topicId: z.string().optional(),
      history: z.boolean().optional(),
    }),
    output: z.object({
      filename: z.string(),
      base64: z.string(),
      noteCount: z.number().int().nonnegative(),
      cardCount: z.number().int().nonnegative(),
    }),
  },
  "study.ankiPreview": {
    // Reads a picked .apkg and says what an import would do. `path` is a file the student picked.
    input: z.object({ path: z.string() }),
    output: z.object({
      format: z.enum(["legacy", "modern"]),
      cards: z.number().int().nonnegative(),
      unsupported: z.number().int().nonnegative(),
      empty: z.number().int().nonnegative(),
      reviews: z.number().int().nonnegative(),
    }),
  },
  "study.ankiImport": {
    input: z.object({
      path: z.string(),
      planId: z.string(),
      topicId: z.string(),
      history: z.boolean(),
    }),
    output: z.object({
      imported: z.number().int().nonnegative(),
      duplicates: z.number().int().nonnegative(),
      unsupported: z.number().int().nonnegative(),
      empty: z.number().int().nonnegative(),
      withHistory: z.number().int().nonnegative(),
      reviews: z.number().int().nonnegative(),
    }),
  },
  "plans.calendar": {
    // One plan's exam. count is 0 when it has no date or the date has passed; there is then nothing to save.
    input: z.object({
      planId: z.string(),
      language: z.enum(["en", "it"]),
    }),
    output: z.object({
      filename: z.string(),
      base64: z.string(),
      count: z.number().int().nonnegative(),
    }),
  },
  "study.csv": {
    input: z.object({ planId: z.string(), topicId: z.string().optional() }),
    output: z.object({ filename: z.string(), csv: z.string() }),
  },
  // Shows the intro's facts without starting anything.
  "study.diagnosticPreview": {
    input: z.object({ planId: z.string() }),
    output: z.object({
      count: z.number(),
      answered: z.number(),
      minutes: z.number(),
      /** How many topics the questions cover. */
      topics: z.number(),
    }),
  },
  "study.diagnosticStart": {
    input: z.object({ planId: z.string() }),
    output: z.object({
      attemptId: z.string(),
      questions: z.array(
        quizQuestionSchema,
      ),
    }),
  },
  "study.quizStart": {
    input: z.object({
      planId: z.string(),
      topicId: z.string().optional(),
      scope: z.enum(["topic", "plan", "page"]).optional(),
      sourceId: z.string().min(1).optional(),
      page: z.number().int().min(1).max(100000).optional(),
      timerMinutes: z.number().int().min(1).max(180).optional(),
      // Core asks at most ten questions whatever is sent here.
      count: z.number().int().min(1).max(100).optional(),
      types: z
        .array(z.enum(["mcq", "tf", "completion", "matching", "open"]))
        .min(1)
        .max(5)
        .optional(),
    }),
    output: z.object({
      attemptId: z.string(),
      questions: z.array(
        quizQuestionSchema,
      ),
    }),
  },
  "study.quizDraft": {
    input: z.object({
      attemptId: z.string(),
      planId: z.string().optional(),
      picks: z.record(z.string(), z.string().max(20000)),
      // The optional steps under an open answer, by question id.
      steps: z.record(z.string(), z.string().max(20000)).optional(),
      index: z.number().int().min(0).max(99),
      // Skipped questions in the order they were skipped, from the quiz screen before 0.5; read back, not written.
      skipped: z.array(z.string()).max(100).optional(),
      // Questions marked "Segna per dopo", in question order.
      marked: z.array(z.string()).max(100).optional(),
    }),
    output: z.object({ ok: z.literal(true) }),
  },
  "study.quizRead": {
    input: z.object({ attemptId: z.string(), planId: z.string().optional() }),
    output: z.object({
      // LES-03: a gap drill's short explanation, shown above its questions.
      explanation: z.string().optional(),
      /** The name a quiz asked for in a chat has on its card, which its page shows in place of the topic's. */
      title: z.string().optional(),
      draft: z
        .object({
          picks: z.record(z.string(), z.string()),
          steps: z.record(z.string(), z.string()).optional(),
          index: z.number(),
          skipped: z.array(z.string()).optional(),
          marked: z.array(z.string()).optional(),
        })
        .optional(),
      submittedAt: z.number().optional(),
      result: quizResultSchema.optional(),
      questions: z.array(
        quizQuestionSchema.extend({ topicId: z.string().optional() }),
      ),
      jobId: z.string().optional(),
      /** The model call of the job that writes the questions, while it runs. */
      activity: JobActivity.optional(),
      review: z.boolean().optional(),
      state: z.string(),
      error: z.string().optional(),
      general: z.boolean().optional(),
      requestedCount: z.number(),
      // Optional quiz timer: minutes configured, and the persisted wall-clock end once the quiz is ready.
      timerMinutes: z.number().optional(),
      deadlineAt: z.number().optional(),
      checked: z.array(
        z.object({
          id: z.string(),
          score: z.number(),
          expected: z.string(),
          explanation: z.string(),
          citations: z.array(citationSchema),
          pick: z.string(),
          provider: z.string().optional(),
          model: z.string().optional(),
        }),
      ),
    }),
  },
  "study.quizCheck": {
    input: z.object({
      attemptId: z.string(),
      questionId: z.string(),
      pick: z.string(),
    }),
    output: z.object({
      id: z.string(),
      score: z.number(),
      expected: z.string(),
      explanation: z.string(),
      citations: z.array(citationSchema),
      provider: z.string().optional(),
      model: z.string().optional(),
    }),
  },
  // Stops a running model check of one open answer; the answer stays editable.
  "study.quizCheckCancel": {
    input: z.object({ attemptId: z.string(), questionId: z.string() }),
    output: z.object({ ok: z.literal(true) }),
  },
  // "Wrong question?": flags the question, leaves it out of this score and later quizzes. `wrong: false` undoes it.
  "study.quizWrong": {
    input: z.object({
      attemptId: z.string(),
      questionId: z.string(),
      wrong: z.boolean(),
    }),
    output: z.object({ ok: z.literal(true), score: z.number().optional() }),
  },
  "study.quizSubmit": {
    input: z.object({
      attemptId: z.string(),
      picks: z.record(z.string(), z.string()),
      steps: z.record(z.string(), z.string().max(20000)).optional(),
    }),
    // A grading job id means results are not final; follow it with study.quizGrading.
    output: z.object({
      jobId: z.string().optional(),
      score: z.number().optional(),
      results: z
        .array(
          z.object({
            id: z.string(),
            score: z.number(),
            expected: z.string(),
            explanation: z.string(),
          }),
        )
        .optional(),
    }),
  },
  "study.quizGrading": {
    input: z.object({ attemptId: z.string() }),
    output: z.object({
      state: z.string(),
      jobId: z.string().optional(),
      error: z.string().optional(),
      done: z.number(),
      total: z.number(),
      // The answers the job grades, in order: the first `done` are graded, the next one is being graded.
      pending: z.array(z.string()),
      provider: z.string().optional(),
      model: z.string().optional(),
      result: quizResultSchema
        .optional(),
    }),
  },
  "study.flag": {
    input: z.object({
      targetKind: z.string(),
      targetId: z.string(),
      reason: z.string().optional(),
    }),
    output: z.object({ ok: z.literal(true) }),
  },
  "study.review": {
    // Starts a mixed review, or returns the unfinished one. `count` sizes a new review's cards. `fromAttemptId` starts it
    // from that quiz's wrong answers instead (no cards), replacing an unfinished review of something else.
    input: z.object({
      planId: z.string(),
      count: z.number().int().min(1).max(20).optional(),
      fromAttemptId: z.string().optional(),
    }),
    output: reviewSessionSchema,
  },
  "study.reviewSession": {
    // The unfinished review. With `finished` also the one whose cards are all answered and that has nothing left to ask
    // (its `answers` are what the end of the card phase lists), while it is within its time to live.
    input: z.object({ planId: z.string(), finished: z.boolean().optional() }),
    output: reviewSessionSchema.nullable(),
  },
  "study.reviewDiscard": {
    // Drops the unfinished review so a new one can start; cards, answers and events stay.
    input: z.object({ planId: z.string() }),
    output: z.object({ ok: z.literal(true) }),
  },
  "study.reviewSkipDrill": {
    // Goes on without one gap drill; the choice is stored in the review, whatever happens to the job.
    input: z.object({ planId: z.string(), jobId: z.string() }),
    output: z.object({ ok: z.literal(true) }),
  },
  "study.activeSimulation": {
    input: z.object({}),
    output: z.object({ attemptId: z.string(), planId: z.string() }).nullable(),
  },
  "study.simulationOpen": {
    input: z.object({ planId: z.string() }),
    output: simulationViewSchema.nullable(),
  },
  "study.simulationStart": {
    input: z.object({
      planId: z.string(),
      // 30, 60, 90 and 120 are the presets; a past paper can give another length.
      minutes: z.number().int().min(SIMULATION_MIN_MINUTES).max(SIMULATION_MAX_MINUTES).optional(),
      source: z.enum(["exam", "mixed"]).optional(),
      // Follow the plan's past papers when it has any. Default: yes.
      matchPast: z.boolean().optional(),
    }),
    output: z.object({
      attemptId: z.string(),
      deadline: z.number(),
      questions: z.array(z.object({ id: z.string(), stem: z.string() })),
    }),
  },
  "study.simulationPrepare": {
    input: z.object({
      planId: z.string(),
      // 30, 60, 90 and 120 are the presets; a past paper can give another length.
      minutes: z.number().int().min(SIMULATION_MIN_MINUTES).max(SIMULATION_MAX_MINUTES).optional(),
      source: z.enum(["exam", "mixed"]).optional(),
      // Follow the plan's past papers when it has any. Default: yes.
      matchPast: z.boolean().optional(),
    }),
    output: z.object({
      attemptId: z.string().optional(),
      jobId: z.string().optional(),
    }),
  },
  "study.pastPapers": {
    input: z.object({ planId: z.string() }),
    output: z.object({
      papers: z.array(
        z.object({
          sourceId: z.string(),
          title: z.string(),
          /** The files (photos or pages) that make up this paper. */
          sourceIds: z.array(z.string()),
          status: z.enum(["reading", "ready", "failed", "interrupted", "cancelled"]),
          jobId: z.string().optional(),
          error: z.string().optional(),
          questions: z.number(),
          minutes: z.number().nullable(),
          points: z.number().nullable(),
          types: z.object({
            open: z.number(),
            choice: z.number(),
            numeric: z.number(),
            proof: z.number(),
          }),
          provider: z.string().optional(),
          model: z.string().optional(),
        }),
      ),
      /** What a simulation would copy. Null until a paper has been read. */
      style: z
        .object({
          papers: z.number(),
          questions: z.number(),
          minutes: z.number().nullable(),
          totalPoints: z.number().nullable(),
          types: z.object({
            open: z.number(),
            choice: z.number(),
            numeric: z.number(),
            proof: z.number(),
          }),
          difficulty: z.object({
            easy: z.number(),
            medium: z.number(),
            hard: z.number(),
          }),
        })
        .nullable(),
    }),
  },
  // Attaches the files of one past paper (several photos are one paper) and queues the job that reads its questions.
  "study.pastPaperAdd": {
    input: z.object({
      planId: z.string(),
      sourceIds: z.array(z.string()).min(1).max(12),
    }),
    output: z.object({ jobId: z.string(), sourceId: z.string() }),
  },
  "study.pastPaperRemove": {
    input: z.object({ planId: z.string(), sourceId: z.string() }),
    output: z.object({ ok: z.literal(true) }),
  },
  // A quiz of past questions: one paper's, or a mix of the plan's papers. Same session shape as the diagnostic.
  "study.pastPracticeStart": {
    input: z.object({ planId: z.string(), sourceId: z.string().optional() }),
    output: z.object({
      attemptId: z.string(),
      questions: z.array(
        quizQuestionSchema,
      ),
    }),
  },
  "study.simulationBuild": {
    input: z.object({ planId: z.string() }),
    output: z
      .object({
        jobId: z.string(),
        state: JobState,
        error: z.string().nullable(),
        progress: z.number(),
        minutes: z.number(),
        styled: z.boolean(),
        provider: z.string().optional(),
        model: z.string().optional(),
      })
      .nullable(),
  },
  "study.simulationRead": {
    input: z.object({ attemptId: z.string() }),
    output: simulationViewSchema,
  },
  // What a handed-in quiz or simulation changed in the path, and which engine answered when the chosen one refused.
  "study.attemptOutcome": {
    input: z.object({ attemptId: z.string() }),
    output: z.object({
      topics: z.array(
        z.object({
          id: z.string(),
          title: z.string(),
          before: z.number(),
          after: z.number(),
        }),
      ),
      gaps: z.array(
        z.object({
          id: z.string(),
          topicId: z.string(),
          topicTitle: z.string(),
          severity: z.enum(["severe", "minor"]),
          misconception: z.string().nullable(),
          open: z.boolean(),
        }),
      ),
      fallback: JobFallback.optional(),
    }),
  },
  "study.simulationDraft": {
    input: z.object({
      attemptId: z.string(),
      picks: z.record(z.string(), z.string()),
      marked: z.array(z.string()).max(100).optional(),
      /** The question open now, as an id; left as it was when not sent. */
      current: z.string().max(200).optional(),
    }),
    output: simulationViewSchema,
  },
  "study.simulationSubmit": {
    input: z.object({
      attemptId: z.string(),
      picks: z.record(z.string(), z.string()).optional(),
    }),
    output: simulationViewSchema,
  },
  "study.active": {
    input: z.object({
      planId: z.string(),
      topicId: z.string().nullable(),
      seconds: z.number().int().min(1).max(120),
    }),
    output: z.object({ ok: z.boolean() }),
  },
  "study.cards": {
    // Without a topic the whole plan's due cards come back, for the Review session.
    input: z.object({ planId: z.string(), topicId: z.string().optional() }),
    output: z.array(dueCardSchema),
  },
  "study.cardsGenerate": {
    input: z.object({ planId: z.string(), topicId: z.string() }),
    output: z.object({ jobId: z.string().nullable() }),
  },
  "study.cardsBuild": {
    input: z.object({ planId: z.string(), topicId: z.string() }),
    // Progress, from 0 to 1, moves each time a batch of cards is stored.
    output: z.object({ jobId: z.string(), state: z.string(), progress: z.number() }).nullable(),
  },
  "study.cardsPlaces": {
    // The subjects, and the exams and topics, cards can go under, with a first guess from the chat's plan or subject, the
    // lesson's topic, or the passages the text cites. Cards belong to a subject; the exam is optional.
    input: z.object({
      planId: z.string().optional(),
      topicId: z.string().optional(),
      subject: z.string().optional(),
      /** A map's subject: the cards go under it, and only its exams are offered. */
      subjectId: z.string().optional(),
      passageIds: z.array(z.string()).max(1000).optional(),
    }),
    output: z.object({
      subjects: z.array(z.object({ id: z.string(), name: z.string() })),
      plans: z.array(
        z.object({
          id: z.string(),
          title: z.string(),
          subjectId: z.string().nullable(),
          subject: z.string().nullable(),
          topics: z.array(z.object({ id: z.string(), title: z.string() })),
        }),
      ),
      subjectId: z.string().nullable(),
      planId: z.string().nullable(),
      topicId: z.string().nullable(),
    }),
  },
  "study.cardsPropose": {
    // Asks the model for cards from a text and stores nothing: the student reviews them, then saves with cardsSaveProposed.
    // The exam, when there is one, sets the language they are written in.
    input: z.object({
      planId: z.string().optional(),
      topicId: z.string().optional(),
      text: z.string().trim().min(1).max(50_000),
      passageIds: z.array(z.string()).max(1000),
      // The student selected the text, so the cards come from it alone.
      selection: z.boolean().optional(),
    }),
    output: z.object({
      cards: z.array(proposedCardSchema),
      provider: z.string(),
      model: z.string(),
    }),
  },
  "study.cardsSaveProposed": {
    // Under an exam's topic (planId and topicId), or under a subject with no exam (subjectId).
    input: z.object({
      planId: z.string().optional(),
      topicId: z.string().optional(),
      subjectId: z.string().optional(),
      cards: z.array(proposedCardSchema).min(1).max(NEW_CARDS.max),
      provider: z.string(),
      model: z.string(),
      /** The prompt that wrote them, for their provenance: a text's (the default) or a subject's. */
      prompt: z.enum(["cards.text", "cards.subject"]).optional(),
    }),
    output: z.object({ saved: z.number().int(), skipped: z.number().int() }),
  },
  "study.newCardPlaces": {
    // The new-flashcard dialog's choices: each subject with its exams, its topics by exam and how many readable sources
    // it has, and whether an AI tool is set up for flashcards.
    input: z.object({}),
    output: z.object({
      subjects: z.array(
        z.object({
          id: z.string(),
          name: z.string(),
          exams: z.array(z.object({ id: z.string(), title: z.string() })),
          topics: z.array(
            z.object({
              planId: z.string(),
              planTitle: z.string(),
              topics: z.array(z.object({ id: z.string(), title: z.string() })),
            }),
          ),
          sources: z.number().int(),
        }),
      ),
      engine: z.boolean(),
    }),
  },
  "study.cardCreate": {
    // A flashcard written by hand under a subject, and under one of the subject's exams when `planId` is given.
    input: z.object({
      subjectId: z.string(),
      planId: z.string().nullable().optional(),
      front: z.string().max(NEW_CARDS.face),
      back: z.string().max(NEW_CARDS.face),
    }),
    output: z.object({ id: z.string() }),
  },
  "study.cardsForSubject": {
    // Asks the model for `count` flashcards from the subject's material, or one topic's, and stores nothing: the student
    // checks them, then saves with cardsSaveProposed. `repeats` counts the proposals dropped because the subject has them.
    input: z.object({
      subjectId: z.string(),
      planId: z.string().optional(),
      topicId: z.string().optional(),
      focus: z.string().trim().max(NEW_CARDS.focus).optional(),
      count: z.number().int().min(NEW_CARDS.min).max(NEW_CARDS.max),
    }),
    output: z.object({
      cards: z.array(proposedCardSchema),
      provider: z.string(),
      model: z.string(),
      repeats: z.number().int(),
    }),
  },
  "study.gapDrillStart": {
    // `gapId` names one of the topic's gaps; without it the topic's top gap is drilled.
    input: z.object({ planId: z.string(), topicId: z.string(), gapId: z.string().optional() }),
    output: z.object({ jobId: z.string() }),
  },
  "study.gapDrillRead": {
    // With `jobId`, the drill that job is making, whatever has happened to its gap; without it, the gap's (or the topic's) drill.
    input: z.object({ planId: z.string(), topicId: z.string(), gapId: z.string().optional(), jobId: z.string().optional() }),
    output: z
      .object({
        jobId: z.string(),
        state: z.string(),
        attemptId: z.string().nullable(),
        /** Why the job failed, as the jobs list has it. */
        error: z.string().nullable(),
      })
      .nullable(),
  },
  "study.queue": {
    input: z.object({ planId: z.string(), topicId: z.string() }),
    output: z.object({
      fresh: z.number(),
      learning: z.number(),
      mastered: z.number(),
      /** Cards due in the topic now, new cards within today's limit included. */
      due: z.number(),
      /** The plan's daily limit of new cards and how many it can still introduce today. */
      newToday: z.object({ limit: z.number(), left: z.number() }),
    }),
  },
  "study.cardSettings": {
    input: z.object({}),
    output: z.object({ newPerDay: z.number().int() }),
  },
  "study.saveCardSettings": {
    // New cards each exam introduces per day; 0 introduces none.
    input: z.object({ newPerDay: z.number().int().min(0).max(999) }),
    output: z.object({ newPerDay: z.number().int() }),
  },
  "study.save": {
    // Edits the card `cardId`, or writes a new one under an exam's topic or, with no exam, under `subjectId`.
    input: z.object({
      planId: z.string().optional(),
      topicId: z.string().optional(),
      subjectId: z.string().optional(),
      cardId: z.string().optional(),
      front: z.string(),
      back: z.string(),
    }),
    output: z.object({ id: z.string() }),
  },
  "study.remove": {
    input: z.object({ cardId: z.string() }),
    output: z.object({ ok: z.boolean() }),
  },
  "study.suspend": {
    input: z.object({ cardId: z.string(), suspended: z.boolean() }),
    output: z.object({ ok: z.boolean() }),
  },
  "study.browse": {
    // Cards across every exam and subject, in subject order, one page at a time. `query` matches the front or the back,
    // ignoring case and accents. `planId: null` keeps the cards with no exam. With `perSubject` the cards are not a page:
    // each subject gives its first `perSubject` cards, and all of them when `expand` lists it (`null` is "No subject").
    input: z.object({
      query: z.string().max(200).optional(),
      planId: z.string().nullable().optional(),
      topicId: z.string().optional(),
      status: z.enum(["all", "due", "suspended", "removed", "leech"]).optional(),
      offset: z.number().int().min(0).optional(),
      limit: z.number().int().min(1).max(100).optional(),
      perSubject: z.number().int().min(1).max(100).optional(),
      expand: z.array(z.string().nullable()).max(500).optional(),
      // Cards that stay in the result wherever they rank, when they match: the one being edited.
      keep: z.array(z.string()).max(20).optional(),
      // Only the cards a chat tool created («Apri» on its result in a reply), by the result's id.
      made: z.string().max(64).optional(),
    }),
    output: z.object({
      total: z.number().int(),
      cards: z.array(
        z.object({
          id: z.string(),
          front: z.string(),
          back: z.string(),
          planId: z.string().nullable(),
          planTitle: z.string().nullable(),
          topicId: z.string().nullable(),
          topicTitle: z.string().nullable(),
          subjectId: z.string().nullable(),
          subjectName: z.string().nullable(),
          suspended: z.boolean(),
          removed: z.boolean(),
          handMade: z.boolean(),
          state: z.enum(["new", "due", "scheduled"]),
          dueAt: z.number().nullable(),
          lapses: z.number().int(),
          leech: z.boolean(),
          passageId: z.string().nullable(),
          sourceId: z.string().nullable(),
        }),
      ),
      groups: z.array(
        z.object({
          subjectId: z.string().nullable(),
          subject: z.string().nullable(),
          count: z.number().int(),
          noExam: z.number().int(),
        }),
      ),
      plans: z.array(
        z.object({
          id: z.string(),
          title: z.string(),
          subjectId: z.string().nullable(),
          subject: z.string().nullable(),
        }),
      ),
      topics: z.array(
        z.object({ id: z.string(), planId: z.string(), title: z.string() }),
      ),
      examless: z.boolean(),
    }),
  },
  "study.restore": {
    // Brings back a seeded card that was deleted. A hand-made card cannot come back.
    input: z.object({ cardId: z.string() }),
    output: z.object({ ok: z.boolean() }),
  },
  // The mistakes notebook: every question whose latest answer was wrong, in every exam or in one.
  "study.mistakes": {
    input: z.object({ planId: z.string().optional() }),
    output: z.object({
      plans: z.array(
        z.object({
          id: z.string(),
          title: z.string(),
          subject: z.string().nullable(),
          count: z.number().int(),
        }),
      ),
      entries: z.array(
        z.object({
          key: z.string(),
          planId: z.string(),
          planTitle: z.string(),
          subject: z.string().nullable(),
          topicId: z.string().nullable(),
          topicTitle: z.string().nullable(),
          origin: z.enum(["redo", "quiz", "diagnostic", "review", "simulation", "check"]),
          at: z.number(),
          stem: z.string(),
          kind: z.enum(["mcq", "tf", "completion", "matching", "open"]),
          options: z.array(z.string()).optional(),
          left: z.array(z.string()).optional(),
          right: z.array(z.string()).optional(),
          pick: z.string(),
          score: z.number(),
          expected: z.string(),
          explanation: z.string(),
          citations: z.array(citationSchema),
          passageId: z.string().nullable(),
          chapter: z
            .object({ sourceId: z.string(), chapter: z.number() })
            .nullable(),
        }),
      ),
    }),
  },
  // Asks the chosen notebook questions again as one quiz (at most ten); open it with study.quizRead.
  "study.mistakesRedo": {
    input: z.object({
      planId: z.string(),
      keys: z.array(z.string()).min(1).max(100),
    }),
    output: z.object({ attemptId: z.string() }),
  },
  "study.suspended": {
    input: z.object({ planId: z.string(), topicId: z.string() }),
    output: z.array(z.object({ id: z.string(), front: z.string() })),
  },
  "study.rate": {
    input: z.object({
      cardId: z.string(),
      rating: z.enum(["again", "hard", "good", "easy"]),
      /**
       * How long the card was on screen before the rating; core keeps at most a minute of it as study time
       * (`reviewSeconds`). Any number is accepted, a negative one or NaN from a clock that went back too, so the
       * measurement can never refuse the rating.
       */
      seconds: z.custom<number>((value) => typeof value === "number").optional(),
    }),
    output: z.object({
      intervalDays: z.number(),
      ease: z.number(),
      dueAt: z.number(),
      /** Names this rating for study.undoRate. */
      reviewId: z.string(),
    }),
  },
  "study.undoRate": {
    // Takes back a rating: the card returns to its earlier schedule and is due again. Only its latest rating can go.
    input: z.object({ reviewId: z.string() }),
    output: z.object({ cardId: z.string() }),
  },
  "study.exercises": {
    input: z.object({
      topicId: z.string(),
      planId: z.string().optional(),
      /** Start the grounded exercise job when the topic has no exercises yet. */
      generate: z.boolean().optional(),
    }),
    output: z.object({
      exercises: z.array(
        z.object({
          id: z.string(),
          prompt: z.string(),
          answer: z.string().nullable(),
          generated: z.boolean(),
          steps: z.array(
            z.object({
              text: z.string(),
              check: z
                .object({
                  kind: z.enum([
                    "equal",
                    "derivative",
                    "integral",
                    "solve",
                    "simplify",
                  ]),
                  expr: z.string(),
                  claimed: z.string(),
                  vars: z.array(z.string()).optional(),
                  step: z.string(),
                })
                .optional(),
            }),
          ),
          hints: z.array(z.string()),
          /** The student's "Got it" or "Missed it" from this visit, if any. */
          rating: z.enum(["got", "missed"]).nullable(),
        }),
      ),
      job: z
        .object({
          jobId: z.string(),
          state: z.string(),
          error: z.string().nullable(),
        })
        .nullable(),
    }),
  },
  "study.rateExercise": {
    input: z.object({
      planId: z.string(),
      topicId: z.string(),
      exerciseId: z.string(),
      rating: z.enum(["got", "missed"]),
    }),
    output: z.object({ rating: z.enum(["got", "missed"]) }),
  },
  "tools.check": {
    input: checkClaimSchema,
    output: z.object({
      state: z.enum(["verified", "failed", "none"]),
      reason: z.string().optional(),
    }),
  },
  // The download as the Python page shows it, over the packs still missing, and each pack on its own in `packs`.
  "tools.runtime": {
    input: z.object({}),
    output: z.object({
      phase: runtimePhaseSchema,
      bytes: z.number(),
      totalBytes: z.number(),
      error: z.string().optional(),
      packs: z.record(z.enum(runtimePackIds), runtimePhaseSchema),
      // Each pack for its row in Settings: how far its download is, its size, the version this app pins, and whether the
      // workspace holds an older one that is offered as an update.
      info: z.record(
        z.enum(runtimePackIds),
        z.object({
          phase: runtimePhaseSchema,
          bytes: z.number(),
          totalBytes: z.number(),
          size: z.number(),
          version: z.string(),
          outdated: z.boolean().optional(),
          error: z.string().optional(),
        }),
      ),
    }),
  },
  // Starts, or joins, the download of one pack (Settings), or of every pack that is missing (the Python page).
  "tools.runtimeDownload": {
    input: z.object({ pack: z.enum(runtimePackIds).optional() }),
    output: z.object({ jobId: z.string() }),
  },
  // Stops the download of one pack, or of every pack that is downloading when none is named. The other pack's download,
  // when there is one, goes on, whoever started it.
  "tools.runtimeCancel": {
    input: z.object({ pack: z.enum(runtimePackIds).optional() }),
    output: z.object({}),
  },
  // Takes one pack off the disk: its files go, and what it draws is unavailable from then on.
  "tools.runtimeRemove": {
    input: z.object({ pack: z.enum(runtimePackIds) }),
    output: z.object({}),
  },
  "tools.python": {
    input: z.object({ code: z.string().max(8000) }),
    output: z.object({
      images: z.array(z.string()).optional(),
      stdout: z.string(),
      stderr: z.string(),
      timedOut: z.boolean(),
      truncated: z.boolean(),
    }),
  },
  // The strokes on the whiteboard as the page wrote them (JSON), or null for an empty board. `unreadable`: a drawing was
  // kept but can't be read, and is now aside.
  "tools.board": {
    input: z.object({}),
    output: z.object({ drawing: z.string().nullable(), unreadable: z.boolean().optional() }),
  },
  "tools.saveBoard": {
    input: z.object({ drawing: z.string().max(64_000_000).nullable() }),
    output: z.object({}),
  },
  "tools.stagePng": {
    input: z.object({ dataUrl: z.string().max(4_000_000), from: z.enum(["whiteboard", "graph", "pasted"]) }),
    output: z.object({ path: z.string() }),
  },
  "maps.list": {
    input: mapAddress,
    output: z.array(mapSummarySchema),
  },
  /** The subject, and the exam and topic of a topic map, that a map page names in its header. */
  "maps.scope": {
    input: mapAddress,
    output: z.object({
      subjectId: z.string().nullable(),
      subjectName: z.string().nullable(),
      planId: z.string().nullable(),
      planTitle: z.string().nullable(),
      topicId: z.string().nullable(),
      topicTitle: z.string().nullable(),
    }),
  },
  "maps.all": {
    input: z.object({ query: z.string().max(200).optional() }),
    output: z.array(mapEntrySchema),
  },
  "maps.export": {
    input: mapAddressInput({
      mapId: z.string().optional(),
      language: z.enum(["en", "it"]),
    }),
    output: z.object({
      filename: z.string(),
      markdown: z.string(),
      svg: z.string(),
    }),
  },
  "maps.build": {
    // The build of the job `maps.generate` returned; without one, the scope's newest build.
    input: mapAddressInput({ jobId: z.string().optional() }),
    // What the student asked for when they started this build, which its working page shows, and the map a finished
    // build made.
    output: jobProgressSchema
      .extend({ instruction: z.string().nullable(), mapId: z.string().nullable() })
      .nullable(),
  },
  "maps.generate": {
    // An instruction makes the request a new map of its own, even when the topic or subject has one (see `enqueueMaps`).
    input: mapAddressInput({ instruction: z.string().trim().max(MAP_INSTRUCTION_MAX).optional() }),
    output: z.object({
      jobId: z.string().optional(),
      maps: z.array(mapSummarySchema),
    }),
  },
  "maps.edit": {
    input: mapAddressInput({
      mapId: z.string().optional(),
      instruction: z.string().trim().min(1).max(MAP_INSTRUCTION_MAX),
    }),
    output: conceptGraph,
  },
  "maps.open": {
    input: mapAddressInput({
      mapId: z.string().optional(),
    }),
    output: conceptGraph,
  },
  "maps.layout": {
    input: mapAddressInput({
      mapId: z.string().optional(),
      layout: z.enum(["tree", "radial"]),
    }),
    output: conceptGraph,
  },
  "maps.move": {
    input: mapAddressInput({
      mapId: z.string().optional(),
      nodeId: z.string(),
      x: z.number(),
      y: z.number(),
    }),
    output: conceptGraph,
  },
  "maps.patch": {
    input: mapAddressInput({
      mapId: z.string().optional(),
      ops: z.array(mapOp),
    }),
    output: conceptGraph,
  },
  "maps.undo": {
    input: mapAddressInput({
      mapId: z.string().optional(),
    }),
    output: conceptGraph,
  },
  /** Gives one map a name of the student's own; another map may have the same name. */
  "maps.rename": {
    input: mapAddressInput({
      mapId: z.string().min(1).max(160),
      title: z.string().trim().min(1).max(500),
    }),
    output: mapSummarySchema,
  },
  /**
   * Deletes one map, and stops and drops every build of it, so none can bring it back. A map still being written has no
   * id on the page yet and is named by its build's `jobId`. A map already gone is not an error (`deleted: false`).
   */
  "maps.delete": {
    input: mapAddressInput({
      mapId: z.string().min(1).max(160).optional(),
      jobId: z.string().min(1).max(160).optional(),
    }).refine((value) => Boolean(value.mapId) !== Boolean(value.jobId), {
      message: "Name the map or the build that writes it",
    }),
    output: z.object({ deleted: z.boolean() }),
  },
  "maps.redo": {
    input: mapAddressInput({
      mapId: z.string().optional(),
    }),
    output: conceptGraph,
  },
  "plans.list": {
    input: z.object({}),
    output: z.array(
      z.object({
        id: z.string(),
        title: z.string(),
        status: z.string(),
        /** Set aside after the exam: out of review queues, counts and recommendations. */
        archived: z.boolean(),
        subject: z.string().nullable(),
        daysToExam: z.number().nullable(),
        /** The next exam session, or the last one once all are past, and its label ("Scritto"). */
        examAt: z.number().nullable(),
        examLabel: z.string().nullable(),
        mastery: z.number(),
        target: z.number(),
        imported: z.boolean(),
        alignedTopics: z.number().int(),
        totalTopics: z.number().int(),
      }),
    ),
  },
  "subjects.add": {
    input: z.object({ name: z.string().trim().min(1).max(120) }),
    output: z.object({ id: z.string(), name: z.string() }),
  },
  "subjects.reorder": {
    input: z.object({ ids: z.array(z.string()).max(1000) }),
    output: z.object({ ok: z.literal(true) }),
  },
  "subjects.rename": {
    input: z.object({
      id: z.string(),
      name: z.string().trim().min(1).max(120),
    }),
    output: z.object({ id: z.string(), name: z.string() }),
  },
  /** `onlyEmpty`, as the Library asks: refuses a subject that anything still has (`inUse`) and changes nothing. */
  "subjects.remove": {
    input: z.object({ id: z.string(), onlyEmpty: z.boolean().optional() }),
    output: z.object({ ok: z.literal(true) }),
  },
  "subjects.list": {
    input: z.object({}),
    /** `inUse`: an exam, a source, a map or a chat still has the subject. `wholeMaps`: its maps of the whole subject. */
    output: z.array(
      z.object({ id: z.string(), name: z.string(), inUse: z.boolean(), wholeMaps: z.number().int().nonnegative() }),
    ),
  },
  "plans.usage": {
    input: z.object({}),
    output: z.array(
      z.object({ id: z.string(), title: z.string(), bytes: z.number() }),
    ),
  },
  /** Deletes files and hidden copies nothing uses any more; returns the bytes freed. */
  "plans.freeSpace": {
    input: z.object({}),
    output: z.object({ bytes: z.number() }),
  },
  "plans.read": {
    input: z.object({ planId: z.string() }),
    output: z
      .object({
        id: z.string(),
        title: z.string(),
        status: z.string(),
        target: z.number(),
        /** The next exam date, derived from the sessions. */
        examAt: z.number().nullable(),
        archivedAt: z.number().nullable(),
        sessions: z.array(
          z.object({
            id: z.string(),
            date: z.number(),
            time: z.string().nullable(),
            place: z.string().nullable(),
            label: z.string().nullable(),
          }),
        ),
        contentLanguage: z.string().nullable(),
        subject: z.string().nullable(),
        imported: z.boolean(),
        importedFrom: z
          .object({
            author: z.string().nullable(),
            exportedAt: z.number().nullable(),
            importedAt: z.number(),
          })
          .nullable(),
        needsRebuild: z.boolean(),
        topics: z.array(
          z.object({
            id: z.string(),
            title: z.string(),
            position: z.number(),
            summary: z.string(),
            sourceIds: z.array(z.string()),
            passageCount: z.number().int().nonnegative(),
            lessons: z.number().int().nonnegative(),
            firstPassageId: z.string().nullable(),
            chapter: z.number().nullable(),
            grounding: z.enum(["sources", "mixed", "general"]).nullable(),
            items: z.array(
              z.object({
                id: z.string(),
                kind: z.string(),
                createdAt: z.number(),
              }),
            ),
            subtopics: z.array(z.string()),
          }),
        ),
        // What the student finished, in order; the path shows these as done steps.
        steps: z.array(
          z.object({
            id: z.string(),
            activity: PathActivity,
            topicId: z.string().nullable(),
            at: z.number(),
            result: StepResult.nullable(),
            // What the step reopens: the lesson or introduction read, or the submitted attempt.
            itemId: z.string().nullable(),
            attemptId: z.string().nullable(),
          }),
        ),
        sources: z.array(
          z.object({
            id: z.string(),
            title: z.string(),
            kind: z.string(),
            status: z.string(),
            sections: z.number().int().nonnegative(),
            pages: z.number().int().positive().nullable(),
            addedAt: z.number(),
            shared: SharedFileSchema.nullable(),
            /** The source itself is in the Library. */
            library: z.boolean(),
            /** The file is in this exam and nowhere else in Pyxis. */
            onlyHere: z.boolean(),
            /** The Library's own source of the same file, when the exam has a copy apart. */
            twinId: z.string().nullable(),
          }),
        ),
      })
      .nullable(),
  },
  "plans.attachSources": {
    input: z.object({
      planId: z.string(),
      sourceIds: z.array(z.string()).min(1).max(1000),
    }),
    output: z.object({ ok: z.boolean() }),
  },
  "plans.removeSource": {
    input: z.object({ planId: z.string(), sourceId: z.string() }),
    output: z.object({ ok: z.boolean() }),
  },
  "plans.item": {
    input: z.object({ planId: z.string(), itemId: z.string() }),
    output: z.object({
      id: z.string(),
      kind: z.string(),
      bodyJson: z.string(),
      passageIds: z.array(z.string()),
    }),
  },
  "plans.openQuiz": {
    input: z.object({ planId: z.string(), itemId: z.string() }),
    output: z.object({ attemptId: z.string() }),
  },
  "plans.unfinished": {
    // "Da finire": what the student started on this exam and did not hand in, newest first. See `unfinishedActivities`
    // in core/plans/unfinished.ts.
    input: z.object({ planId: z.string().min(1) }),
    output: z.array(
      z.object({
        id: z.string(),
        kind: z.enum(["quiz", "drill", "diagnostic", "redo", "past", "review", "simulation"]),
        topicId: z.string().nullable(),
        topicTitle: z.string().nullable(),
        routeTopicId: z.string().nullable(),
        attemptId: z.string().nullable(),
        answered: z.number().int().nonnegative(),
        total: z.number().int().nonnegative(),
        state: z.enum(["open", "writing", "stopped", "ready", "expired"]),
        startedAt: z.number(),
      }),
    ),
  },
  "plans.deleteUnfinished": {
    // Deletes one entry of "Da finire" by its id, with its answers and the job still writing it.
    input: z.object({ planId: z.string().min(1), id: z.string().min(1).max(200) }),
    output: z.object({ ok: z.literal(true) }),
  },
  "plans.settings": {
    input: z.object({
      planId: z.string().min(1),
      title: z.string().trim().min(1).max(PLAN_TITLE_MAX),
      target: z.number().finite().min(0.5).max(1),
      sessions: examSessionsSchema,
    }),
    output: z.object({ ok: z.boolean() }),
  },
  "plans.archive": {
    input: z.object({ planId: z.string().min(1), archived: z.boolean() }),
    output: z.object({ ok: z.boolean() }),
  },
  /** Lists an exam's file in the Library. `already`: the Library had it, and the exam now uses that one (`sourceId`). */
  "plans.toLibrary": {
    input: z.object({ planId: z.string(), sourceId: z.string() }),
    output: z.object({ sourceId: z.string(), already: z.boolean(), subject: z.string().nullable() }),
  },
  /** Undoes `plans.toLibrary` for a file the Library didn't have. */
  "plans.fromLibrary": {
    input: z.object({ planId: z.string(), sourceId: z.string() }),
    output: z.object({ ok: z.literal(true) }),
  },
  "plans.delete": {
    /** `keepFiles`: the files only this exam has stay, in the Library. */
    input: z.object({ planId: z.string(), keepFiles: z.boolean().optional() }),
    output: z.object({ ok: z.boolean() }),
  },
  /** What deleting the plan would remove, for the confirmation that lists it. */
  "plans.footprint": {
    input: z.object({ planId: z.string().min(1) }),
    output: z.object({
      topics: z.number().int().nonnegative(),
      lessons: z.number().int().nonnegative(),
      quizzes: z.number().int().nonnegative(),
      simulations: z.number().int().nonnegative(),
      cards: z.number().int().nonnegative(),
      maps: z.number().int().nonnegative(),
      exercises: z.number().int().nonnegative(),
      /** Activities started or prepared and not handed in, as the exam page's "Da finire" lists them. */
      unfinished: z.number().int().nonnegative(),
      /** Files that are in this exam and nowhere else in Pyxis. */
      files: z.number().int().nonnegative(),
    }),
  },
  "plans.export": {
    input: z.object({
      planId: z.string(),
      progress: z.boolean().optional(),
      embed: z.boolean().optional(),
      /** Names the profile's display name as the author; on unless false. */
      author: z.boolean().optional(),
    }),
    output: planFileSchema,
  },
  "plans.import": {
    // libraryFor: source index in the file -> library source whose stored original stands in for the missing one (SHR-05).
    input: planFileSchema.extend({
      libraryFor: z.record(z.string().regex(/^\d+$/), z.string()).optional(),
      // The parts of the file the student agreed to import without, after a refusal that named them (SHR-05).
      without: z.array(z.enum(PLAN_FILE_PARTS)).max(PLAN_FILE_PARTS.length).optional(),
    }),
    output: z.object({ planId: z.string() }),
  },
  "plans.importedFile": {
    // The plan already imported from this same file (same exporting plan, same export time), if it is still there.
    input: z.object({ id: z.string().min(1).max(160), createdAt: z.number().finite() }),
    output: z.object({ planId: z.string(), importedAt: z.number() }).nullable(),
  },
  "plans.mastery": {
    input: z.object({ planId: z.string() }),
    output: z.array(
      z.object({ id: z.string(), title: z.string(), mastery: z.number() }),
    ),
  },
  // What each topic's mastery is made of, from the evidence `plans.mastery` uses:
  // mastery = sum(parts.points) / (priorWeight + sum(parts.weight)).
  "plans.masteryBreakdown": {
    input: z.object({ planId: z.string() }),
    output: z.array(
      z.object({
        id: z.string(),
        title: z.string(),
        mastery: z.number(),
        priorWeight: z.number(),
        // Mastery minus the mastery the same evidence would give without decay; negative when age costs points.
        decay: z.number(),
        parts: z.object({
          quiz: masteryPartSchema,
          simulation: masteryPartSchema,
          check: masteryPartSchema,
          self: masteryPartSchema,
          card: masteryPartSchema,
        }),
      }),
    ),
  },
  "plans.recommend": {
    input: z.object({ planId: z.string() }),
    output: z
      .object({
        next: z
          .object({
            activity: PathActivity,
            topicId: z.string().nullable(),
            reason: z.enum([
              "intro",
              "diagnostic",
              "due",
              "gaps",
              "examSoon",
              "ready",
              "consolidate",
              "check",
              "stay",
              "review",
              "next",
              "weakest",
            ]),
            count: z.number(),
            /**
             * On a lesson in parts: the first part not done, and `resumeFrom` the part done last when that was before
             * today. Absent on any other suggestion.
             */
            part: z
              .object({
                position: z.number().int().min(1),
                /** Teaching parts, the recap left out. */
                count: z.number().int().min(1),
                kind: z.enum(["part", "recap"]),
                title: z.string(),
                minutes: z.number().int().min(1),
                written: z.boolean(),
                resumeFrom: z.object({ position: z.number().int().min(1), at: z.number() }).nullable(),
              })
              .nullable()
              .optional(),
          })
          .nullable(),
        hasIntro: z.boolean(),
        // Per topic in the plan's order: what fits it now and what the chooser shows next to each activity.
        topics: z.array(
          z.object({
            topicId: z.string(),
            mastery: z.number(),
            read: z.boolean(),
            dueCards: z.number(),
            gaps: z.number(),
            suggested: PathActivity,
          }),
        ),
      })
      .nullable(),
  },
  "plans.today": {
    // Oggi: due flashcards from every plan as one item, then each plan's next step, closest exam first.
    input: z.object({}),
    output: z.object({
      planned: z.boolean(),
      // Dated exams the session planner says fall behind at this pace.
      behind: z.array(plannerExam),
      cards: z
        .object({ due: z.number().int(), plans: z.number().int(), ratedToday: z.number().int() })
        .nullable(),
      items: z.array(
        z.object({
          planId: z.string(),
          title: z.string(),
          subject: z.string().nullable(),
          daysToExam: z.number().nullable(),
          next: z
            .object({
              activity: PathActivity,
              topicId: z.string().nullable(),
              topicTitle: z.string().nullable(),
              reason: z.string(),
            })
            .nullable(),
          done: z.array(
            z.object({
              activity: PathActivity,
              topicId: z.string().nullable(),
              topicTitle: z.string().nullable(),
            }),
          ),
          // Null when Oggi has no share for this plan today (no hours set, no date, or the exam is today).
          minutesToday: z.number().nullable(),
          minutesLeft: z.number().nullable(),
          complete: z.boolean(),
        }),
      ),
    }),
  },
  "plans.rings": {
    // The three exam rings of every built exam, archived ones last: see `examRings` in core/plans/planner.ts. Each value
    // is a fraction from 0 to 1, or null when there is nothing to show (nothing measured, no path, nothing planned today).
    input: z.object({}),
    output: z.array(
      z.object({
        planId: z.string(),
        preparation: z.number().min(0).max(1).nullable(),
        path: z.number().min(0).max(1).nullable(),
        today: z.number().min(0).max(1).nullable(),
        // Oggi in minutes: all the minutes the student studied today, on any exam and on flashcards, and the goal for
        // the day. The same on every exam. Null whenever `today` is.
        todayMinutes: z.object({ done: z.number().min(0), target: z.number().min(0) }).nullable(),
        // Why Oggi measures nothing: no weekly hours.
        todayUnmeasured: z.literal("no-goal").nullable(),
        // The path's next step, due cards aside.
        next: z
          .object({
            activity: PathActivity,
            topicId: z.string().nullable(),
            topicTitle: z.string().nullable(),
          })
          .nullable(),
        dueCards: z.number().int().nonnegative(),
      }),
    ),
  },
  "plans.examlessDue": {
    // Flashcards due that belong to no exam, which the daily review shows with the exams' own and the rings do not count.
    input: z.object({}),
    output: z.object({ count: z.number().int().nonnegative() }),
  },
  "plans.planner": {
    input: z.object({}),
    output: z.object({
      weeklyHours: z.number().nullable(),
      neededHours: z.number().nullable(),
      exams: z.array(plannerExam),
      weeks: z.array(
        z.object({
          start: z.string(),
          hours: z.number(),
          custom: z.boolean(),
          plans: z.array(z.object({ planId: z.string(), minutes: z.number() })),
          exams: z.array(z.string()),
        }),
      ),
      days: z.array(
        z.object({
          date: z.string(),
          plans: z.array(z.object({ planId: z.string(), minutes: z.number() })),
          exams: z.array(z.string()),
        }),
      ),
    }),
  },
  "plans.schedule": {
    // The day each topic below the target and the simulation should be done at the planner's pace (YYYY-MM-DD, null
    // when it does not fit before the exam). Null when the planner has no days for this exam.
    input: z.object({ planId: z.string() }),
    output: z
      .object({
        topics: z.array(z.object({ topicId: z.string(), date: z.string().nullable() })),
        simulation: z.object({ date: z.string().nullable() }).nullable(),
        behind: plannerExam.shape.behind,
      })
      .nullable(),
  },
  "plans.plannerHours": {
    // The usual hours a week, or with `week` (its Monday) the hours of that week; null clears that week's own value.
    input: z.object({
      week: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional(),
      hours: z.number().min(0).max(100).nullable(),
    }),
    output: z.object({ ok: z.literal(true) }),
  },
  "study.subjectCards": {
    // Due cards of a subject's flashcards with no exam, to review them on their own.
    input: z.object({ subjectId: z.string() }),
    output: z.array(dueCardSchema),
  },
  "study.cardSections": {
    // The Flashcard section: every card by subject, exam and topic, the cards with no exam last in each subject, with
    // their due counts. `due` is what the daily review holds today.
    input: z.object({}),
    output: z.object({
      due: z.number().int(),
      total: z.number().int(),
      subjects: z.array(
        z.object({
          subjectId: z.string().nullable(),
          name: z.string().nullable(),
          total: z.number().int(),
          due: z.number().int(),
          exams: z.array(
            z.object({
              planId: z.string(),
              title: z.string(),
              total: z.number().int(),
              due: z.number().int(),
              topics: z.array(
                z.object({ topicId: z.string(), title: z.string(), total: z.number().int(), due: z.number().int() }),
              ),
              // The exam's cards with no topic, as one row after its topics.
              noTopic: z.object({ total: z.number().int(), due: z.number().int() }).nullable(),
            }),
          ),
          examless: z.object({ total: z.number().int(), due: z.number().int() }).nullable(),
        }),
      ),
    }),
  },
  "study.dueEverywhere": {
    // Due cards from every plan and every subject's cards with no exam (planId null), for the daily review. With
    // `subjectId`, one subject's (null: the cards with no subject), and with `examless` only its cards with no exam. With
    // `planId`, one exam's (an exam's page counts them), and with `noTopic` only its cards with no topic.
    input: z.object({
      subjectId: z.string().nullable().optional(),
      examless: z.boolean().optional(),
      planId: z.string().optional(),
      noTopic: z.boolean().optional(),
    }),
    output: z.array(
      dueCardSchema.extend({ planId: z.string().nullable(), planTitle: z.string().nullable(), subject: z.string().nullable() }),
    ),
  },
  "study.dueLater": {
    // When the reviewed cards a card session reads, and that are not due yet, come back. `scope` is what the session
    // reads: the daily review (`only` narrows it like study.dueEverywhere), a subject's cards with no exam, or a topic.
    // `later` counts the cards due before tomorrow per subject with the time of the first, the soonest first; `next` is
    // the first day after today that has any card due, and how many come back that day.
    input: z.discriminatedUnion("scope", [
      z.object({
        scope: z.literal("everywhere"),
        only: z
          .union([
            z.object({ subjectId: z.string().nullable(), examless: z.boolean().optional() }),
            z.object({ planId: z.string(), noTopic: z.boolean().optional() }),
          ])
          .optional(),
      }),
      z.object({ scope: z.literal("subject"), subjectId: z.string() }),
      z.object({ scope: z.literal("topic"), planId: z.string(), topicId: z.string() }),
    ]),
    output: z.object({
      later: z.array(z.object({ at: z.number(), subject: z.string().nullable(), count: z.number().int() })),
      next: z.object({ at: z.number(), count: z.number().int() }).nullable(),
    }),
  },
  "plans.simulations": {
    input: z.object({ planId: z.string() }),
    output: z.array(
      z.object({
        id: z.string(),
        at: z.number(),
        score: z.number(),
        minutes: z.number(),
      }),
    ),
  },
  "plans.openGaps": {
    // The exam's open gaps for its page, most serious first. `total` counts them all; `gaps` stops at 100.
    input: z.object({ planId: z.string() }),
    output: z.object({
      total: z.number().int(),
      gaps: z.array(
        z.object({
          gapId: z.string(),
          topicId: z.string(),
          topicTitle: z.string(),
          level: z.enum(["serious", "moderate", "minor"]),
          // The student's own gap, as stored; null until the analysis writes one.
          sentence: z.string().nullable(),
          wrongAnswers: z.number().int(),
          openedAt: z.number(),
        }),
      ),
    }),
  },
  "plans.gapState": {
    // What is true of one gap: `gapId` is the gap that counts now (the asked one, or the one it merged into), `merged` says
    // it is another gap, and `closed` says that gap is closed. Null for a gap that does not exist.
    input: z.object({ gapId: z.string() }),
    output: z
      .object({ gapId: z.string(), merged: z.boolean(), closed: z.boolean() })
      .nullable(),
  },
  "plans.series": {
    input: z.object({ planId: z.string() }),
    output: z.object({
      chart: z.array(
        z.object({ day: z.number(), count: z.number(), mastery: z.number() }),
      ),
      weeks: z.array(z.number()),
      counts: z.record(z.string(), z.array(z.number())),
      gaps: z.array(
        z.object({
          // PRO-02: a stable id per gap; one topic can have several, each with its own misconception.
          gapId: z.string(),
          topicId: z.string(),
          openedAt: z.number(),
          severity: z.enum(["severe", "minor"]),
          // True while the misconception could not be compared with the topic's other gaps, so it may repeat one.
          unmerged: z.boolean().optional(),
          wrongAnswers: z.number(),
          // PRO-02: the model's one-sentence reading of the grouped mistakes; null until it lands, when `misses` carries the fallback.
          misconception: z.string().nullable().optional(),
          misses: z.array(
            z.object({
              question: z.string(),
              expected: z.string(),
              explanation: z.string(),
            }),
          ),
        }),
      ),
      preparation: z.object({
        mastery: z.number(),
        target: z.number(),
        weeklyChange: z.number(),
        onTrack: z.number(),
        totalTopics: z.number(),
        lessons: z.number(),
      }),
      flagged: z.array(
        z.object({
          id: z.string(),
          targetKind: z.string(),
          targetId: z.string(),
          label: z.string(),
          reason: z.string(),
          createdAt: z.number(),
          topicId: z.string().optional(),
        }),
      ),
      pace: z.object({
        week: z.number(),
        peakDay: z.number(),
        peakCount: z.number(),
        bars: z.array(z.object({ day: z.number(), seconds: z.number() })),
        weekMinutes: z.number(),
        weekLessons: z.number(),
        mostActiveWeekday: z.number().nullable(),
      }),
      minutes: z.number(),
      lessons: z.number(),
      topics: z.array(
        z.object({
          id: z.string(),
          title: z.string(),
          mastery: z.number(),
          idle: z.boolean(),
          exercisesSolved: z.number(),
          lessons: z.number(),
          lastStudied: z.number().nullable(),
        }),
      ),
    }),
  },
  // Records a finished activity the renderer owns; quizzes, the diagnostic and simulations record themselves on submit.
  "plans.complete": {
    input: z.object({
      planId: z.string(),
      activity: z.enum(["intro", "lesson", "practice", "cards"]),
      topicId: z.string().nullable(),
      result: StepResult.optional(),
    }),
    output: z.object({ ok: z.boolean() }),
  },
  "plans.build": {
    input: z.object({ planId: z.string() }),
    output: jobProgressSchema.extend({ steps: z.array(JobStepView) }).nullable(),
  },
  "plans.intro": {
    input: z.object({ planId: z.string() }),
    output: z
      .object({
        itemId: z.string(),
        markdown: z.string(),
        passageIds: z.array(z.string()),
        answers: SmartAnswers,
      })
      .nullable(),
  },
  "plans.create": {
    input: z.object({
      title: z.string().trim().min(1).max(PLAN_TITLE_MAX),
      subject: z.string().optional(),
      sourceIds: z.array(z.string()),
      examAt: z.number().int().min(0).max(MAX_EXAM_AT).nullable().optional(),
      /** The exam sessions; replaces examAt when present. */
      sessions: examSessionsSchema.optional(),
      target: z.number().min(0.5).max(1).optional(),
      language: z.enum(["it", "en"]).optional(),
      style: z.enum(["read", "practice", "decide"]).optional(),
      topicTitles: z.array(z.string()).optional(),
      // The guided flow's edited tree; used only when sourceIds is empty (PLAN-12).
      draftTopics: z
        .array(
          z.object({
            title: z.string().trim().min(1).max(160),
            summary: z.string().max(1200).optional(),
            subtopics: z.array(z.string().trim().min(1).max(160)).max(30).optional(),
          }),
        )
        .min(1)
        .max(40)
        .optional(),
    }),
    output: z.object({
      planId: z.string(),
      jobId: z.string().optional(),
      topics: z.number(),
      pathNodes: z.number(),
    }),
  },
  "plans.proposeModules": {
    input: guidedContext,
    output: z.object({
      modules: z.array(z.object({ title: z.string(), summary: z.string() })),
    }),
  },
  "plans.proposeTree": {
    input: guidedContext.extend({
      style: z.enum(["read", "practice", "decide"]),
      modules: z
        .array(
          z.object({
            title: z.string().min(1).max(160),
            summary: z.string().max(600),
            focus: z.boolean(),
          }),
        )
        .min(1)
        .max(12),
    }),
    output: z.object({
      topics: z.array(
        z.object({
          title: z.string(),
          summary: z.string(),
          subtopics: z.array(z.string()),
        }),
      ),
    }),
  },
  "plans.rebuildState": {
    input: z.object({ planId: z.string() }),
    output: jobProgressSchema.extend({
      steps: z.array(JobStepView),
      /** Present once the job succeeded: what applying would change. */
      review: z
        .object({
          stale: z.boolean(),
          kept: z.array(
            z.object({
              id: z.string(),
              title: z.string(),
              /** The title the rebuilt tree gave this topic, which it does not take. */
              newTitle: z.string().optional(),
              reason: z.enum(["passages", "title"]),
              score: z.number(),
            }),
          ),
          added: z.array(
            z.object({ title: z.string(), passages: z.number() }),
          ),
          archived: z.array(
            z.object({
              id: z.string(),
              title: z.string(),
              progress: z.boolean(),
            }),
          ),
        })
        .nullable(),
    })
    .nullable(),
  },
  "plans.rebuildStart": {
    input: z.object({ planId: z.string() }),
    output: z.object({ jobId: z.string() }),
  },
  "plans.rebuildApply": {
    input: z.object({ planId: z.string(), jobId: z.string() }),
    output: z.object({
      kept: z.number(),
      added: z.number(),
      archived: z.number(),
    }),
  },
  "plans.rebuildDiscard": {
    input: z.object({ planId: z.string() }),
    output: z.object({ ok: z.boolean() }),
  },
  "plans.education": {
    input: z.object({ planId: z.string() }),
    output: z.object({ level: EducationLevelSchema.nullable() }),
  },
  "plans.setEducation": {
    input: z.object({ planId: z.string(), level: EducationLevelSchema }),
    output: z.object({ level: EducationLevelSchema }),
  },
  "profile.get": {
    input: z.object({}),
    output: z
      .object({
        displayName: z.string(),
        educationLevel: z.enum([
          "primary",
          "lower-secondary",
          "upper-secondary",
          "technical",
          "vocational",
          "university",
          "other",
        ]),
        year: z.string(),
        school: z.string(),
        course: z.string(),
        contentLanguage: z.string(),
        interests: z.array(z.string()),
        interestsOn: z.boolean(),
        followups: z.boolean(),
        dyslexia: z.boolean(),
        textSize: z.enum(["sm", "md", "lg"]),
        crashReports: z.boolean(),
        /** Null until the student picks one; the window then shows grades out of 30 at university, else out of 100. */
        gradeScale: GradeScaleSchema.nullable(),
      })
      .nullable(),
  },
  "profile.save": {
    input: z.object({
      displayName: z.string().max(PROFILE_LIMITS.displayName).optional(),
      educationLevel: z
        .enum([
          "primary",
          "lower-secondary",
          "upper-secondary",
          "technical",
          "vocational",
          "university",
          "other",
        ])
        .optional(),
      year: z.string().max(PROFILE_LIMITS.year).optional(),
      school: z.string().max(PROFILE_LIMITS.school).optional(),
      course: z.string().max(PROFILE_LIMITS.course).optional(),
      contentLanguage: z.string().max(PROFILE_LIMITS.language).optional(),
      interests: z.array(z.string().max(PROFILE_LIMITS.interest)).max(PROFILE_LIMITS.interests).optional(),
      interestsOn: z.boolean().optional(),
      followups: z.boolean().optional(),
      dyslexia: z.boolean().optional(),
      textSize: z.enum(["sm", "md", "lg"]).optional(),
      crashReports: z.boolean().optional(),
      gradeScale: GradeScaleSchema.nullable().optional(),
    }),
    output: z.object({
      displayName: z.string(),
      educationLevel: z.string(),
      year: z.string(),
      school: z.string(),
      course: z.string(),
      contentLanguage: z.string(),
      interests: z.array(z.string()),
      interestsOn: z.boolean(),
      followups: z.boolean(),
      dyslexia: z.boolean(),
      textSize: z.enum(["sm", "md", "lg"]),
      crashReports: z.boolean(),
      gradeScale: GradeScaleSchema.nullable(),
    }),
  },
  "sources.list": {
    input: z.object({}),
    output: z.array(
      z.object({
        id: z.string(),
        title: z.string(),
        kind: z.string(),
        status: z.string(),
        blobSha: z.string().nullable(),
        bytes: z.number().nullable(),
        sections: z.number().int().nonnegative(),
        planCount: z.number().int().nonnegative(),
        /** An exam uses it as a past exam paper, so the Library draws it as one. */
        pastPaper: z.boolean(),
        /** Sections a stored comparison flags as off the syllabus of the plans that use the source. Absent when none or not yet compared. */
        syllabusOff: z.number().int().positive().optional(),
        /** The error code a failed import stopped with, while its job is still listed. */
        error: z.string().optional(),
        /** The job that stopped with `error`, so the row can answer it (a locked PDF's password). */
        errorJobId: z.string().optional(),
        /** The `source-ocr` job reading this scan, or the one that stopped, while the jobs list still shows it. */
        scanJobId: z.string().optional(),
        /** The address a source imported from a link came from, and when its saved copy was fetched. */
        originUrl: z.string().nullable(),
        fetchedAt: z.number().nullable(),
        subject: z.string().nullable(),
        /** A file read in place from a linked folder: the folder's name, and whether the file was moved or deleted. */
        linked: z.object({ folderId: z.string(), folder: z.string(), missing: z.boolean() }).nullable(),
        subjectId: z.string().nullable(),
        /**
         * Where Pyxis is with the subject of a file added from the Library: `working` while a sort will place it,
         * `stopped`, `failed` or `interrupted` when that sort ended that way, `created` when it made the subject (until the subject is renamed), `unsure`
         * and `no-ai` when the student has to choose. Null otherwise.
         */
        sort: z.enum(["working", "stopped", "failed", "interrupted", "created", "unsure", "no-ai"]).nullable(),
        /** What the file is (a book, slides, an exam paper...): the student's choice, or the rule's (`file-kind.ts`). */
        fileKind: z.enum(FILE_KINDS),
        /** The student chose `fileKind` from the file's menu, so Pyxis keeps it whatever the file's name says. */
        kindChosen: z.boolean(),
        /** The number of the last page the read found, when the file has pages. */
        pages: z.number().int().positive().nullable(),
        /** When the file was added, which tells apart two files with the same title, type and length. */
        addedAt: z.number(),
        shared: SharedFileSchema.nullable(),
      }),
    ),
  },
  /** Sets the kind of a file, the student's choice from its menu ("Tipo"), which the rules never change again. */
  "sources.setKind": {
    input: z.object({ sourceId: z.string(), kind: z.enum(FILE_KINDS) }),
    output: z.object({ ok: z.literal(true) }),
  },
  "sources.import": {
    input: z.object({
      path: z.string(),
      /** Files the Library imports together: one id for the request, and the folder they were picked from. */
      batch: z.object({ id: z.string().min(1).max(64), folder: z.string().max(255).optional() }).optional(),
      /** Added from the Library page: Pyxis chooses its subject once the add is over (`sources.sortSubjects`). */
      sort: z.boolean().optional(),
      /** The file's id from `sources.importBegin`, ticked off once it is in. */
      file: z.string().optional(),
    }),
    output: importResultSchema,
  },
  /**
   * Records the files an import is about to add, one by one, so the ones a shutdown leaves out can be offered at the next
   * start. The ids answer in the order of `paths`; null for a path the student did not pick, which is not recorded.
   */
  "sources.importBegin": {
    input: z.object({
      id: z.string().min(1).max(64),
      paths: z.array(z.string()).min(1),
      folder: z.string().max(255).optional(),
      sort: z.boolean().optional(),
    }),
    output: z.object({ files: z.array(z.string().nullable()) }),
  },
  /** Ticks off a recorded file that is already in the Library, or that failed for its own reasons (a message key). */
  "sources.importSettle": {
    input: z.union([
      z.object({ file: z.string(), sourceId: z.string() }),
      z.object({ file: z.string(), error: z.string().max(200) }),
    ]),
    output: z.object({ ok: z.literal(true) }),
  },
  /** Drops the record of imports that ended while the app was open, or whose lost files the student does not want. */
  "sources.importForget": {
    input: z.object({ ids: z.array(z.string()).min(1) }),
    output: z.object({ ok: z.literal(true) }),
  },
  /** Moves the offer of these imports' lost files from the first screen to Attività. */
  "sources.importsAside": {
    input: z.object({ ids: z.array(z.string()).min(1) }),
    output: z.object({ ok: z.literal(true) }),
  },
  /**
   * The imports on record: the ones a shutdown cut short, and any running now, which the page that runs them leaves out.
   * `waiting` are the files missing from the Library; `bytes` is null for one no longer where it was picked. `file` is the
   * same for one file in every import that has it.
   */
  "sources.lostImports": {
    input: z.object({}),
    output: z.array(
      z.object({
        id: z.string(),
        /** The student moved the offer to Attività. */
        later: z.boolean(),
        /** Added from the Library page, so Pyxis chooses the subjects. */
        sort: z.boolean(),
        total: z.number().int(),
        waiting: z.array(z.object({ id: z.string(), file: z.string(), name: z.string(), bytes: z.number().nullable() })),
        /** `reused`: the same file was in the Library before this import, so its subject is not this import's to choose. */
        added: z.array(z.object({ file: z.string(), name: z.string(), sourceId: z.string(), reused: z.boolean() })),
        failed: z.array(z.object({ file: z.string(), name: z.string(), key: z.string() })),
      }),
    ),
  },
  /**
   * Adds one lost file again. It is named by its id in the record, never by a path, and core reads the path it recorded
   * when the student picked the file. Null when the file is not on record any more.
   */
  "sources.importLost": {
    input: z.object({ file: z.string() }),
    // `jobId`: the reading of a file that went in now, so a stop that came meanwhile can stop it too.
    output: z.object({ sourceId: z.string(), existing: z.boolean(), jobId: z.string().optional() }).nullable(),
  },
  /** Chooses the subjects of files the Library just added, as one background job. Null when none is left to sort. */
  "sources.sortSubjects": {
    input: z.object({ sourceIds: z.array(z.string()).min(1).max(2000) }),
    output: z.object({ jobId: z.string().nullable() }),
  },
  /** Puts a source in a subject the student chose: one they have, or a new one by name. Pyxis never moves it again. */
  "sources.move": {
    input: z.union([
      z.object({ sourceId: z.string(), subjectId: z.string() }),
      z.object({ sourceId: z.string(), name: z.string().trim().min(1).max(120) }),
    ]),
    output: z.object({ id: z.string(), name: z.string() }),
  },
  "sources.search": {
    input: z.object({ query: z.string() }),
    output: z.array(
      z.object({
        id: z.string(),
        sourceId: z.string(),
        text: z.string(),
        sectionPath: z.string().nullable(),
        locator: locatorSchema.pick({ chapter: true, paragraph: true, heading: true }),
      }),
    ),
  },
  "sources.chapters": {
    input: z.object({ sourceId: z.string() }),
    output: z.array(z.object({ number: z.number(), title: z.string() })),
  },
  /**
   * What the source details panel shows, read from what is stored: when the source was added, its sections with how
   * many lessons and quizzes cite each, which pages have text and which OCR read, and the exams and topics that use it.
   * A field that cannot be read for this source is absent. Null for a missing or removed source.
   */
  "sources.details": {
    input: z.object({ sourceId: z.string() }),
    output: z
      .object({
        addedAt: z.number(),
        sections: z.number().int().nonnegative(),
        pages: z
          .object({
            count: z.number().int().positive(),
            ocr: z.array(z.number().int().positive()),
            blank: z.array(z.number().int().positive()),
            ocrAt: z.number().optional(),
          })
          .optional(),
        citations: z.number().int().nonnegative(),
        bySection: z.array(
          z.object({
            section: z.string(),
            heading: z.string().optional(),
            count: z.number().int().nonnegative(),
            passageId: z.string(),
            chapter: z.number().optional(),
            firstPage: z.number().optional(),
            lastPage: z.number().optional(),
          }),
        ),
        exams: z.array(
          z.object({
            planId: z.string(),
            title: z.string(),
            role: z.enum(["material", "past_paper"]),
            archived: z.boolean(),
            topics: z.array(z.string()),
          }),
        ),
      })
      .nullable(),
  },
  "sources.meta": {
    input: z.object({ sourceId: z.string() }),
    output: z
      .object({
        title: z.string(),
        authors: z.array(z.string()),
        version: z.string().nullable(),
        specVersion: z.string().nullable(),
        knownSpec: z.boolean(),
        /** For a photo: whether the vision engine or local OCR read it. */
        extractor: z
          .object({
            path: z.enum(["vision", "ocr"]),
            provider: z.string().optional(),
            model: z.string().optional(),
            after: z.string().optional(),
            /** For a vision read: the image the model got, and what it was resized from. */
            sent: z
              .object({
                mediaType: z.string(),
                bytes: z.number(),
                width: z.number().optional(),
                height: z.number().optional(),
                resizedFrom: z
                  .object({
                    width: z.number(),
                    height: z.number(),
                    bytes: z.number(),
                  })
                  .optional(),
                /** The EXIF orientation that was applied to the copy sent. */
                orientation: z.number().optional(),
              })
              .optional(),
          })
          .optional(),
      })
      .nullable(),
  },
  "chats.rename": {
    input: z.object({ chatId: z.string(), title: z.string().max(CHAT_TITLE_MAX) }),
    output: z.object({ ok: z.literal(true) }),
  },
  "chats.delete": {
    input: z.object({ chatId: z.string() }),
    output: z.object({ ok: z.literal(true) }),
  },
  "chats.search": {
    input: z.object({ query: z.string().max(200), subject: z.string().max(200).optional() }),
    output: z.object({
      hits: z.array(
        z.object({
          id: z.string(),
          title: z.string().nullable(),
          updatedAt: z.number(),
          snippet: z
            .object({
              text: z.string(),
              start: z.number().int().nonnegative(),
              end: z.number().int().nonnegative(),
            })
            .nullable(),
        }),
      ),
      /** More chats matched than the list holds. */
      capped: z.boolean(),
    }),
  },
  "chats.export": {
    /** `charts: "drawn"` keeps valid chart blocks for the PDF, whose page draws them; a Markdown file gets tables. */
    input: z.object({ chatId: z.string(), language: z.enum(["en", "it"]), charts: z.enum(["table", "drawn"]).optional() }),
    output: z.object({ filename: z.string(), markdown: z.string() }),
  },
  "chats.regenerate": {
    input: z.object({
      chatId: z.string(),
      /** `strong` answers with the plan task's engine at high effort. */
      engine: z.enum(["chat", "strong"]).optional(),
      /** Continue the last reply, which was cut short, instead of replacing it. */
      resume: z.boolean().optional(),
      allowGeneral: z.boolean().optional(),
    }),
    output: z.object({
      chatId: z.string(),
      covered: z.boolean(),
      skippedImages: z
        .array(z.enum(["too-large", "unreadable", "over-limit"]))
        .optional(),
    }),
  },
  "chats.rate": {
    input: z.object({
      messageId: z.string(),
      reaction: z.enum(["up", "down"]),
    }),
    output: z.object({ reaction: z.enum(["up", "down"]).nullable() }),
  },
  "chats.list": {
    input: z.object({}),
    output: z.array(
      z.object({
        id: z.string(),
        title: z.string().nullable(),
        subject: z.string().nullable(),
        updatedAt: z.number(),
      }),
    ),
  },
  "chats.read": {
    input: z.object({ chatId: z.string() }),
    output: z.object({
      /** The chat's title; a chat that was only seeded has one before it is stored. Undefined for a chat that does not exist. */
      title: z.string().nullable().optional(),
      sourceIds: z.array(z.string()),
      planId: z.string().nullable(),
      subject: z.string().nullable(),
      /** Who set the subject (or chose the whole Library); null while Pyxis may still pick one. */
      subjectBy: z.enum(["pyxis", "student"]).nullable(),
      context: z
        .object({
          kind: z.enum(["answer", "passage"]),
          title: z.string(),
          body: z.string(),
        })
        .nullable(),
      held: z.array(z.object({ id: z.string(), title: z.string() })),
      /** Tokens the chat used so far, null before the first counted call. */
      usage: usageTotals.nullable(),
      /** Tool sessions the chat opened (Claude, ChatGPT, Gemini): one when it stayed on one tool and went on. */
      sessions: z.number(),
      messages: z.array(
        z.object({
          id: z.string(),
          role: z.enum(["user", "assistant"]),
          checks: z.array(anchoredCheckSchema).optional(),
          /** Images of the answer's figure blocks, by figure key. */
          figures: z.record(z.string(), z.string()).optional(),
          /** What the reply's tool calls did, by the result id its ```pyxis-tool blocks name. */
          tools: z.record(z.string(), toolResultView).optional(),
          /** The student's answers to the reply's practice questions, by question id: the option's place in the block. */
          answers: z.record(z.string(), z.number().int()).optional(),
          body: z.string(),
          /** The files this question carried, in the order they were attached. */
          files: z.array(messageFile).optional(),
          modelId: z.string().nullable(),
          provider: z.string().nullable(),
          /** `wider`: the chat's subject had nothing, so the cited material comes from elsewhere in the Library. */
          grounding: z.enum(["sources", "wider", "general"]).nullable(),
          /** For a reply from general knowledge: whether passages were found and not cited, and where Pyxis looked. */
          searched: z.object({ found: z.boolean(), where: z.enum(["library", "files"]) }).optional(),
          /** The reply read the student's own results (`read_progress`). */
          results: z.literal(true).optional(),
          followups: z.array(z.string()),
          reaction: z.enum(["up", "down"]).nullable(),
          stopped: z.boolean(),
          /** Message key of the engine failure that cut the reply short. */
          error: z.string().nullable(),
          /** The math check is still running; `chats.checks` says when it ends. */
          checking: z.boolean(),
          citations: z.array(
            z.object({
              label: z.string(),
              index: z.number(),
              passageId: z.string(),
              sourceId: z.string(),
              sectionPath: z.string().nullable(),
              locator: locatorSchema,
              sourceTitle: z.string().optional(),
              subject: z.string().nullable().optional(),
              attached: z.boolean().optional(),
              /** An attached file's type, length and date, which the Library's list does not give: they tell it from a file with the same title. */
              file: z.object({ kind: z.string(), pages: z.number().int().positive().nullable(), addedAt: z.number() }).optional(),
              /** The version of the file the passage was read from. */
              version: z.number().optional(),
            }),
          ),
        }),
      ),
    }),
  },
  "chats.seed": {
    input: z.object({
      kind: z.enum(["answer", "passage"]),
      title: z.string().max(CHAT_TITLE_MAX),
      body: z.string().max(CHAT_SEED_BODY_MAX),
      sourceIds: z.array(z.string()).optional(),
      planId: z.string().optional(),
      subject: z.string().optional(),
    }),
    output: z.object({ chatId: z.string() }),
  },
  /** The student sets the chat's subject from its chip, or the whole Library with null. Hand-picked sources go. */
  "chats.setSubject": {
    input: z.object({ chatId: z.string(), subject: z.string().max(200).nullable() }),
    output: z.object({ ok: z.literal(true) }),
  },
  "chats.clearContext": {
    input: z.object({ chatId: z.string() }),
    output: z.object({ ok: z.literal(true) }),
  },
  // The chat left the screen, so core can stop the engine conversation it kept for it, and remove it when it holds no message.
  "chats.leave": {
    input: z.object({
      chatId: z.string(),
      /** The composer still holds text, so a chat with no message is kept for it. */
      draft: z.boolean().optional(),
    }),
    output: z.object({ ok: z.literal(true) }),
  },
  /**
   * «Annulla» on a tool's result in a reply: what it created leaves the deck, Mappe or the exam, and can come back with
   * «Ripristina». On a map or a quiz still being made it stops the job too («Ferma»), and «Ripristina» starts it again.
   */
  "chats.undoTool": {
    input: z.object({ chatId: z.string(), resultId: z.string() }),
    output: toolResultView,
  },
  "chats.restoreTool": {
    input: z.object({ chatId: z.string(), resultId: z.string() }),
    output: toolResultView,
  },
  /** One result as it is now, for a map or a quiz whose job moved on since the reply was read. */
  "chats.toolView": {
    input: z.object({ chatId: z.string(), resultId: z.string() }),
    output: toolResultView.nullable(),
  },
  /** «Riprova» or «Riprendi» on a map or a quiz whose job failed or stopped: the job goes on from where it was. */
  "chats.retryTool": {
    input: z.object({ chatId: z.string(), resultId: z.string() }),
    output: toolResultView,
  },
  /**
   * The student's answer to a proposal in a reply (`propose_*`): `apply` makes the change only while the data is still
   * what the card showed (`seen`), `decline` says no, `reopen` takes a no back, `undo` brings back what a deletion
   * removed. Returns the card as it stands after.
   */
  "chats.decideTool": {
    input: z.object({
      chatId: z.string(),
      resultId: z.string(),
      action: z.enum(["apply", "decline", "reopen", "undo"]),
      seen: z.string().max(64).optional(),
    }),
    output: toolResultView,
  },
  /**
   * «Controlla» on a practice question in a reply (```pyxis-question): keeps the pick with the reply, given as the
   * option's place in the block. It counts nowhere: no grade, mistake, mastery, review or study time.
   */
  "chats.answerQuestion": {
    input: z.object({
      chatId: z.string(),
      messageId: z.string(),
      questionId: z.string().max(64),
      pick: z.number().int().min(0).max(4),
    }),
    output: z.object({ pick: z.number().int() }),
  },
  "chats.ask": {
    input: z.object({
      chatId: z.string().optional(),
      text: z.string().max(CHAT_TEXT_MAX),
      /** Sources and an exam the chat answers from, as a chat opened with them has; the chat keeps its own when absent. */
      sourceIds: z.array(z.string()).optional(),
      planId: z.string().nullable().optional(),
      allowGeneral: z.boolean().optional(),
      /** The subject the student chose on a new chat's first page, null for the whole Library. Absent lets Pyxis pick. */
      subject: z.string().max(200).nullable().optional(),
      /** The files attached in the composer (`chats.attach`). The turn waits until each is read. */
      attachments: z.array(z.string()).max(MAX_ATTACHED_FILES).optional(),
    }),
    output: z.object({
      chatId: z.string(),
      covered: z.boolean(),
      /** Attached files that could not be read and were sent without. */
      leftOut: z.array(z.object({ name: z.string(), kind: z.enum(["document", "photo"]), error: z.enum(ATTACHMENT_ERRORS) })).optional(),
      message: z
        .object({
          id: z.string(),
          role: z.enum(["user", "assistant"]),
          checks: z.array(anchoredCheckSchema).optional(),
          /** Images of the answer's figure blocks, by figure key. */
          figures: z.record(z.string(), z.string()).optional(),
          /** What the reply's tool calls did, by the result id its ```pyxis-tool blocks name. */
          tools: z.record(z.string(), toolResultView).optional(),
          body: z.string(),
          modelId: z.string().nullable(),
          provider: z.string().nullable(),
          /** `wider`: the chat's subject had nothing, so the cited material comes from elsewhere in the Library. */
          grounding: z.enum(["sources", "wider", "general"]).nullable(),
          /** For a reply from general knowledge: whether passages were found and not cited, and where Pyxis looked. */
          searched: z.object({ found: z.boolean(), where: z.enum(["library", "files"]) }).optional(),
          /** The reply read the student's own results (`read_progress`). */
          results: z.literal(true).optional(),
          followups: z.array(z.string()),
          citations: z.array(
            z.object({
              label: z.string(),
              index: z.number(),
              passageId: z.string(),
              sourceId: z.string(),
              sectionPath: z.string().nullable(),
              locator: locatorSchema,
            }),
          ),
        })
        .nullable(),
      /** Saved images the reply did not see, with why. */
      skippedImages: z
        .array(z.enum(["too-large", "unreadable", "over-limit"]))
        .optional(),
    }),
  },
  /**
   * Attaches a file the student picked or dropped. A document is read now, as the Library reads one, and a scan page
   * by page; a photo is fitted for the model. The answer comes at once and the reading goes on in core: each change
   * arrives as `chats.attachment`. Sending waits until every attached file is read.
   */
  "chats.attach": {
    input: z.object({
      path: z.string(),
      /** The composer draft the file belongs to: a chat id, or absent for a new chat's. Deleting the chat takes its files off. */
      draft: z.string().max(100).optional(),
    }),
    output: AttachmentView,
  },
  /** Takes a file off the composer: its reading stops and what it made is deleted. Unknown ids are ignored. */
  "chats.detach": {
    input: z.object({ id: z.string() }),
    output: z.object({ ok: z.literal(true) }),
  },
  /** The attached files among `ids` that core still holds, for a composer that was left and came back. */
  "chats.attachments": {
    input: z.object({ ids: z.array(z.string()).max(64) }),
    output: z.array(AttachmentView),
  },
  /** Starts reading an attached scan once its OCR data is on this computer. Errors: `ocr-data-*`. */
  "chats.attachScan": {
    input: z.object({ id: z.string() }),
    output: AttachmentView,
  },
  "sources.ocr": {
    input: z.object({ sourceId: z.string() }),
    output: z.object({ status: z.literal("ocr-queued"), jobId: z.string() }),
  },
  "sources.paste": {
    input: z.object({ title: z.string(), text: z.string(), sort: z.boolean().optional() }),
    output: importResultSchema,
  },
  "sources.books": {
    input: z.object({}),
    output: z.array(
      z.object({
        id: z.string(),
        title: z.string(),
        subject: z.string(),
        authors: z.array(z.string()),
        version: z.string(),
        chapters: z.number(),
        bytes: z.number(),
        /** The library source this book already is: this exact version, or an older one linked to it. */
        sourceId: z.string().nullable(),
        /** A newer version can update `sourceId` in place (`available`), or that update is being read (`running`). */
        update: z.enum(["available", "running"]).nullable(),
      }),
    ),
  },
  "sources.updateBook": {
    input: z.object({ sourceId: z.string(), confirmed: z.boolean() }),
    output: z.object({
      started: z.boolean(),
      /** Plans that use the book. Above zero and unconfirmed, nothing was downloaded or started. */
      inUse: z.number(),
      jobId: z.string().optional(),
      /** The version being installed. */
      version: z.string().optional(),
    }),
  },
  "sources.importBook": {
    input: z.object({
      id: z.string().max(100),
      /** The subject whose shelf the book goes on, as when the student moves it there. Without one it waits in "Da sistemare". */
      subjectId: z.string().max(100).optional(),
    }),
    output: z.object({
      sourceId: z.string(),
      jobId: z.string().optional(),
      title: z.string(),
      subject: z.string(),
      /** True when this add made the source; false when the book was already here and that copy is returned. */
      created: z.boolean(),
    }),
  },
  /**
   * A free book to read before it is added: its title and chapters, read from the package in memory. Nothing is stored
   * for it; the package is downloaded on this call, checked against the catalog, and held in memory for a few minutes,
   * so reading on and then adding it is one download. Once the book is in the Library and read, the stored copy answers. Errors: `books-missing` and the download's `books-*`.
   */
  "sources.bookPreview": {
    input: z.object({ id: z.string().max(100) }),
    output: z.object({
      title: z.string(),
      subject: z.string(),
      version: z.string(),
      chapters: z.array(z.object({ number: z.number(), title: z.string() })),
      /** The checksum of the package the chapters were listed from, which a reader sends back with each chapter it reads. Null for a Library copy imported before checksums were kept. */
      package: z.string().nullable(),
    }),
  },
  /**
   * One chapter of a book being read before it is added, as paragraphs of text in reading order. `package` is the one
   * `sources.bookPreview` listed the chapters from: the text comes from that package, and when it can no longer be
   * served (the catalog has another version and nothing holds this one) the error is `books-changed`.
   */
  "sources.bookChapter": {
    input: z.object({ id: z.string().max(100), chapter: z.number().int(), package: z.string().max(100).nullable().optional() }),
    output: z.array(z.object({ id: z.string(), text: z.string(), boxes: boxLabelsSchema })),
  },
  "sources.linkPreview": {
    // Core checks the address, so text that is not a web link gets the link message rather than a validation error.
    input: z.object({ url: z.string().max(4000) }),
    output: z.object({
      title: z.string(),
      excerpt: z.string(),
      kind: z.enum(["pdf", "web"]),
      bytes: z.number().nullable(),
    }),
  },
  "sources.link": {
    input: z.object({ url: z.string(), sort: z.boolean().optional() }),
    output: importResultSchema,
  },
  "sources.scanFolder": {
    input: z.object({ path: z.string() }),
    output: z.object({
      files: z.array(
        z.object({ path: z.string(), name: z.string(), duplicate: z.boolean() }),
      ),
      /** More importable files exist than the `limit` listed. */
      cappedFiles: z.boolean(),
      /** Subfolders nested too deep were not read. */
      cappedDepth: z.boolean(),
      /** The scan stopped after reading MAX_FOLDER_ENTRIES files and folders, so part of the folder was not read. */
      cappedEntries: z.boolean(),
      /** Subfolders that could not be read were skipped. */
      unreadable: z.boolean(),
      limit: z.number(),
    }),
  },
  /**
   * Links folders the student picked, read in place from now on. In `root` mode each subfolder is a subject, in
   * `subject` mode each folder is one. Returns each folder with the subjects setup offers; reading has started.
   */
  "sources.linkFolders": {
    input: z.object({
      paths: z.array(z.string().min(1).max(4096)).min(1).max(MAX_LINK_PATHS),
      mode: z.enum(LINK_MODES),
    }),
    output: z.object({ folders: z.array(linkedFolderSchema) }),
  },
  /** Saves the subject names the student confirmed, and reads a subfolder marked as a subject after it was skipped. */
  "sources.confirmFolders": {
    input: z.object({
      folders: z
        .array(
          z.object({
            folderId: z.string().max(64),
            subjects: z
              .array(
                z.object({
                  key: z.string().max(1024),
                  name: z.string().trim().min(1).max(MAX_SUBJECT_NAME),
                  skipped: z.boolean(),
                }),
              )
              .max(1000),
          }),
        )
        .max(100),
    }),
    output: z.object({ subjects: z.array(z.object({ id: z.string(), name: z.string() })) }),
  },
  "sources.linkedFolders": {
    input: z.object({}),
    output: z.array(linkedFolderSchema),
  },
  /** Reads one linked folder again now, in the background. */
  "sources.rereadFolder": {
    input: z.object({ folderId: z.string().max(64) }),
    output: z.object({ ok: z.literal(true) }),
  },
  /**
   * Unlinks a folder in one transaction: its files leave the Library and every exam, and stay for the citations. A
   * Library copy the folder took over that still has its own stored file stays (`kept`). Nothing on disk changes.
   */
  "sources.unlinkFolder": {
    input: z.object({ folderId: z.string().max(64) }),
    output: z.object({ removed: z.number().int().nonnegative(), kept: z.number().int().nonnegative() }),
  },
  /**
   * Points a linked folder that is no longer on disk at the folder the student found, when more than half of the files
   * read from it are there with the same size (`same`). Otherwise nothing changes. The path must have been granted.
   */
  "sources.relocateFolder": {
    input: z.object({ folderId: z.string().max(64), path: z.string().min(1).max(4096) }),
    output: z.object({
      same: z.boolean(),
      matched: z.number().int().nonnegative(),
      total: z.number().int().nonnegative(),
    }),
  },
  "sources.preview": {
    input: z.object({ path: z.string() }),
    output: z.object({
      duplicate: z.boolean(),
      blurry: z.boolean(),
      /**
       * The newest usable source with the same file. Importing it again would only make a second copy. It can be a
       * source hidden in a chat or a plan file, so a library import promotes it (`sources.promote`) before using it.
       */
      existingSourceId: z.string().optional(),
    }),
  },
  "sources.rename": {
    input: z.object({ sourceId: z.string(), title: z.string() }),
    output: z.object({ ok: z.literal(true) }),
  },
  "sources.replace": {
    input: z.object({ sourceId: z.string(), path: z.string() }),
    output: importResultSchema,
  },
  "sources.syllabus": {
    input: z.object({ sourceId: z.string() }),
    output: z.array(
      z.object({
        planId: z.string(),
        planTitle: z.string(),
        state: z.enum(["checked", "unavailable", "unindexed", "no-context"]),
        sections: z.number(),
        off: z.number(),
        worst: z.array(z.object({ section: z.string(), similarity: z.number() })),
      }),
    ),
  },
  /** Gives a shared exam a file it came without. `added: false`: it is not the file the exam was made from. */
  "sources.addShared": {
    input: z.object({ sourceId: z.string(), path: z.string().min(1) }),
    output: z.object({ added: z.boolean() }),
  },
  "sources.reextract": {
    input: z.object({ sourceId: z.string(), confirmed: z.boolean() }),
    output: z.object({
      started: z.boolean(),
      /** Plans that use the source. Above zero and unconfirmed, nothing started. */
      inUse: z.number(),
      jobId: z.string().optional(),
    }),
  },
  /** Fetches a link source again. A changed page is read as its next version; a source that plans use asks first. */
  "sources.refresh": {
    input: z.object({ sourceId: z.string(), confirmed: z.boolean() }),
    output: z.object({
      started: z.boolean(),
      inUse: z.number(),
      /** The page is the copy already saved. Nothing started. */
      unchanged: z.literal(true).optional(),
      jobId: z.string().optional(),
    }),
  },
  /** Runs again an import that stopped on a locked PDF, with the password for that read only. It is never stored. */
  "sources.unlockPdf": {
    input: z.object({ jobId: z.string(), password: z.string().min(1).max(1024) }),
    output: z.object({ jobId: z.string() }),
  },
  "sources.remove": {
    input: z.object({ sourceId: z.string(), confirmed: z.boolean() }),
    output: z.object({ removed: z.boolean(), inUse: z.boolean() }),
  },
  "sources.promote": {
    input: z.object({ sourceId: z.string() }),
    output: z.object({ ok: z.literal(true) }),
  },
  /** Stops a scan the renderer cannot finish. The source goes back to `needs-ocr`, its pages kept. Never throws for a source that is not queued. */
  /**
   * Local OCR language data (English and Italian, one pinned download). Disk truth: `ready` only when every file matches
   * its pinned hash, `integrity` when a file is there but altered or cut short, `missing` otherwise. `consent` says
   * whether Pyxis may download the data: on unless the student turned it off.
   */
  "sources.ocrDataState": {
    input: z.object({}),
    output: z.object({
      consent: z.boolean(),
      state: z.enum(["ready", "missing", "integrity", "unreadable"]),
      totalBytes: z.number(),
      languages: z.array(z.string()),
      /** The download job while it is queued or running, so a reopened screen can show its progress. */
      jobId: z.string().optional(),
    }),
  },
  /**
   * Installs the OCR data without asking, once setup is done: starts or joins the `ocr-data-download` job unless the
   * data is ready or the student turned the download off. A stopped download is dismissed and replaced.
   */
  "sources.ocrDataAuto": {
    input: z.object({}),
    output: z.object({
      state: z.enum(["off", "ready", "missing", "unreadable"]),
      jobId: z.string().optional(),
    }),
  },
  /** Saves the consent. `true` starts, or re-attaches to, the `ocr-data-download` job (cancel and retry are the job's). */
  "sources.ocrData": {
    input: z.object({ consent: z.boolean() }),
    output: z.object({
      state: z.enum(["off", "ready", "missing"]),
      jobId: z.string().optional(),
    }),
  },
  "sources.embedState": {
    input: z.object({}),
    output: z.object({ consent: z.boolean(), ready: z.boolean() }),
  },
  "sources.embed": {
    input: z.object({ consent: z.boolean() }),
    output: z.object({
      state: z.enum(["off", "ready", "missing"]),
      jobId: z.string().optional(),
    }),
  },
  "sources.passage": {
    input: z.object({ passageId: z.string() }),
    output: z.array(
      z.object({
        id: z.string(),
        sourceId: z.string(),
        text: z.string(),
        sectionPath: z.string().nullable(),
        locator: locatorSchema,
        boxes: boxLabelsSchema,
        current: z.boolean(),
        /** On the current row: the cited passage's own words, which `text` may merge with its neighbours on the page. */
        quote: z.string().optional(),
      }),
    ),
  },
  // Where passages sit, without their text: the sources row under a text that cites them.
  "sources.places": {
    input: z.object({ passageIds: z.array(z.string()).max(200) }),
    output: z.array(
      z.object({
        passageId: z.string(),
        sourceId: z.string(),
        sourceTitle: z.string(),
        locator: locatorSchema,
        sectionPath: z.string().nullable(),
        /** The version of the file the passage was read from. */
        version: z.number().optional(),
      }),
    ),
  },
  "sources.viewerDocument": {
    input: z
      .object({
        sourceId: z.string().optional(),
        passageId: z.string().optional(),
      })
      .refine((v) => Boolean(v.sourceId || v.passageId)),
    output: z
      .object({
        sourceId: z.string(),
        title: z.string(),
        kind: z.string(),
        /** The source left the Library (removed, or its linked folder unlinked); its cited text is still shown. */
        removed: z.boolean(),
        blobSha: z.string().nullable(),
        excerpt: z.string().nullable(),
      })
      .nullable(),
  },
  "sources.chapter": {
    input: z.object({
      sourceId: z.string(),
      chapter: z.number(),
      paragraph: z.string().optional(),
      /** The cited passage: the paragraph that holds it comes back as `current`. */
      passageId: z.string().optional(),
    }),
    output: z.array(
      z.object({
        id: z.string(),
        sourceId: z.string(),
        text: z.string(),
        sectionPath: z.string().nullable(),
        locator: locatorSchema,
        boxes: boxLabelsSchema,
        current: z.boolean(),
        /** The file goes on before this row with text that didn't come: these are only the passages an exam cites. */
        gap: z.boolean().optional(),
      }),
    ),
  },
  /**
   * What the source panel draws a source from: its file, whether the original can be read now (`stored` copy or the
   * `linked` file in place), where its read is, and the cited passage with its page. Null for an unknown source.
   */
  "sources.panel": {
    input: z
      .object({ sourceId: z.string().optional(), passageId: z.string().optional() })
      .refine((v) => Boolean(v.sourceId || v.passageId)),
    output: z
      .object({
        sourceId: z.string(),
        title: z.string(),
        kind: z.string(),
        status: z.string(),
        state: z.enum(["ready", "reading", "locked", "failed", "removed"]),
        errorJobId: z.string().nullable(),
        original: z.enum(["stored", "linked"]).nullable(),
        mime: z.string().nullable(),
        size: z.number().nullable(),
        linked: z.boolean(),
        shared: SharedFileSchema.nullable(),
        missing: z.boolean(),
        changed: z.boolean(),
        older: z.boolean(),
        originUrl: z.string().nullable(),
        pages: z.number().nullable(),
        slides: z.number().nullable(),
        passage: z
          .object({
            id: z.string(),
            text: z.string(),
            sectionPath: z.string().nullable(),
            heading: z.string().optional(),
            page: z.number().nullable(),
            slide: z.number().nullable(),
            chapter: z.number().nullable(),
          })
          .nullable(),
      })
      .nullable(),
  },
  /** The read text of one page or slide, of the cited version (the latest without a passage). */
  "sources.panelPage": {
    input: z
      .object({
        sourceId: z.string().optional(),
        passageId: z.string().optional(),
        unit: z.enum(["page", "slide"]),
        n: z.number().int().positive(),
      })
      .refine((v) => Boolean(v.sourceId || v.passageId)),
    output: z.array(
      z.object({ id: z.string(), text: z.string(), sectionPath: z.string().nullable(), current: z.boolean() }),
    ),
  },
  /**
   * Bytes of a source's original, so the panel draws one page of a large PDF without reading the rest. The source is
   * named by id and core reads only its stored copy or its linked file. Errors: `source-file-missing`.
   */
  "sources.readOriginal": {
    input: z
      .object({
        sourceId: z.string().optional(),
        passageId: z.string().optional(),
        start: z.number().int().nonnegative(),
        length: z.number().int().positive(),
      })
      .refine((v) => Boolean(v.sourceId || v.passageId)),
    output: z.object({ bytes: z.instanceof(Uint8Array), size: z.number() }),
  },
} as const;

const broadcasts = {
  "job.updated": JobView,
  // A write changed the evidence mastery is computed from (an answer, a card rating, a flag).
  "plans.evidence": z.object({}),
  /** The Library changed without a job: a linked file went missing, came back or moved. */
  "sources.changed": z.object({}),
  // Background recomputation of automatic engine choices finished.
  "engine.auto": z.object({}),
  // A provider refused an engine's sign-in, or the engine is signed in again: its row in Settings changes.
  "engine.status": z.object({ provider: z.string() }),
  // Core read model names for an engine it could not name before: screens that show a model read `engines.names` again.
  "engine.names": z.object({ provider: z.string() }),
  // A saved reply's math check ended: its badges, if any, are in the message now.
  "chats.checks": z.object({ chatId: z.string(), messageId: z.string() }),
  // A file attached in the composer changed: its reading moved on, ended or failed.
  "chats.attachment": AttachmentView,
  // The automatic engine hit a usage limit, was signed out or was not installed, and another engine answered.
  "engine.fallback": z.object({
    from: z.string(),
    to: z.string(),
    reason: z.enum(["limit", "signed-out", "model", "not-installed"]),
  }),
  // Download and check progress of the local model.
  "engine.local": z.object({
    phase: z.enum(["pull", "check", "done", "failed", "cancelled"]),
    status: z.string().optional(),
    completed: z.number().optional(),
    total: z.number().optional(),
  }),
  // A chunk of installer output while `engines.install` runs.
  "engine.install": z.object({ provider: z.string(), text: z.string() }),
  "engine.login": z.object({
    provider: z.string(),
    type: z.string(),
    url: z.string().optional(),
    opened: z.boolean().optional(),
    message: z.string().optional(),
    command: z.array(z.string()).optional(),
  }),
} as const;

export type RequestName = keyof typeof requests;
export type BroadcastName = keyof typeof broadcasts;

export type RequestInput<N extends RequestName> = z.infer<
  (typeof requests)[N]["input"]
>;
export type RequestOutput<N extends RequestName> = z.infer<
  (typeof requests)[N]["output"]
>;
export type BroadcastValue<N extends BroadcastName> = z.infer<
  (typeof broadcasts)[N]
>;

export type PortRequest = {
  kind: "req";
  id: string;
  name: string;
  input: unknown;
};

export type PortResponse = {
  kind: "res";
  id: string;
  ok: boolean;
  value?: unknown;
  error?: IpcErrorBody;
};

export type PortStream = { kind: "stream"; id: string; event: unknown };
export type PortEnd = { kind: "end"; id: string };
export type PortCancel = { kind: "cancel"; id: string };
export type PortBroadcast = { kind: "bcast"; name: string; value: unknown };

export type PortMessage =
  | PortRequest
  | PortResponse
  | PortStream
  | PortEnd
  | PortCancel
  | PortBroadcast;
