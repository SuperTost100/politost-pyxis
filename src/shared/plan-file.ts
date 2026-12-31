import { z } from "zod";
import { cardReviewSchema } from "./card-schedule";
import { conceptGraphSchema } from "./concept-map";
import { figureImagesSchema } from "./smart-text";
import { MAX_SOURCE_BYTES } from "./source-types";
import { examSessionSchema, MAX_EXAM_SESSIONS, SESSION_DATE_MAX } from "./exam-sessions";
const id = z.string().min(1).max(160);
const index = z.number().int().nonnegative();
const text = z.string().max(1000000);
function safeJson(value: unknown): boolean {
  let nodes = 0;
  function visit(v: unknown, depth: number): boolean {
    if (++nodes > 100000 || depth > 24) return false;
    if (v === null || typeof v === "boolean") return true;
    if (typeof v === "number") return Number.isFinite(v);
    if (typeof v === "string") return v.length <= 1000000;
    if (Array.isArray(v))
      return v.length <= 10000 && v.every((x) => visit(x, depth + 1));
    if (typeof v !== "object") return false;
    const entries = Object.entries(v);
    return (
      entries.length <= 200 &&
      entries.every(
        ([k, x]) =>
          !["__proto__", "prototype", "constructor"].includes(k) &&
          visit(x, depth + 1),
      )
    );
  }
  return visit(value, 0);
}
const json = z.unknown().refine(safeJson, "Invalid or oversized JSON");

const strings = z.array(text).max(1000);
const answer = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("mcq"), correct: index }),
  z.object({ kind: z.literal("tf"), correct: z.boolean() }),
  z.object({
    kind: z.literal("matching"),
    correct: z.array(z.tuple([text, text])).max(1000),
  }),
  z.object({
    kind: z.literal("completion"),
    accepted: z.array(strings).max(1000),
  }),
  z.object({
    kind: z.literal("open"),
    reference: text,
    rubric: strings.optional(),
  }),
]);
const question = z
  .object({
    id: id.optional(),
    stem: text,
    answer,
    topicId: id.optional(),
    generatedBy: z.object({ provider: z.string().max(200), model: z.string().max(200) }).optional(),
    sourceId: id.optional(),
    sourceIds: z.array(id).max(10000).optional(),
    explanation: text.optional(),
    options: strings.optional(),
    left: strings.optional(),
    right: strings.optional(),
  })
  .superRefine((value, ctx) => {
    if (
      value.answer.kind === "mcq" &&
      (!value.options?.length || value.answer.correct >= value.options.length)
    )
      ctx.addIssue({
        code: "custom",
        path: ["answer", "correct"],
        message: "Invalid option index",
      });
  });
const proseBody = z.object({
  markdown: text,
  cacheKey: text.optional(),
  passageIds: z.array(id).max(10000).optional(),
  /** A lesson's figure images travel with it, as PNG data URLs by figure key. */
  figures: figureImagesSchema.optional(),
});
const questionsBody = z.object({ questions: z.array(question).max(10000) });
const simulationBody = questionsBody.extend({
  minutes: z.number().finite().positive().max(1440),
});
const portableItem = z
  .object({
    id,
    topic: index.nullable(),
    kind: z.enum(["lesson", "intro", "diagnostic", "quiz", "simulation"]),
    body: json,
    passageIds: z.array(id).max(10000),
    grounding: z.enum(["sources", "mixed", "general"]).nullable(),
    provider: z.string().max(100).nullable(),
    model: z.string().max(200).nullable(),
  })
  .superRefine((item, ctx) => {
    const schema =
      item.kind === "lesson" || item.kind === "intro"
        ? proseBody
        : item.kind === "simulation"
          ? simulationBody
          : questionsBody;
    const parsed = schema.safeParse(item.body);
    if (parsed.success && (item.kind === "lesson" || item.kind === "intro")) {
      // Older exports wrote an empty or repeated order next to the linked passages, and import rebuilds it with
      // `citationOrder`. A passage the item does not cite is still refused.
      const ordered = (parsed.data as z.infer<typeof proseBody>).passageIds;
      const cited = new Set(item.passageIds);
      if (ordered?.some((id) => !cited.has(id))) {
        ctx.addIssue({
          code: "custom",
          path: ["body", "passageIds"],
          message: "Citation order must contain exactly the item's passages",
        });
      }
    }
    if (!parsed.success)
      for (const issue of parsed.error.issues)
        ctx.addIssue({
          code: "custom",
          path: ["body", ...issue.path],
          message: issue.message,
        });
  });

/** The student's first answer to one question of a part. Written only with progress. */
const partAnswer = z.object({
  blockId: id,
  pick: index,
  /** The pick is an index into the options as shown; an older answer without it holds the model's own index. */
  shown: z.boolean().optional(),
  score: z.number().min(0).max(1),
  at: index,
});
/**
 * One written part of a lesson, its text included. Every field is named here, so nothing else of the exporter's rows (the
 * lesson's cache key names their school and course) can travel with it.
 */
const lessonPart = z.object({
  id,
  kind: z.enum(["part", "recap"]),
  title: z.string().max(500),
  about: z.string().max(1000),
  minutes: z.number().int().min(1).max(30),
  summary: z.string().max(1000).nullable(),
  /** The level the text was written at. */
  wording: z.enum(["simple", "balanced", "technical"]).nullable(),
  markdown: text,
  figures: figureImagesSchema.optional(),
  /** The passages the text was written from, in the order `[P1]`, `[P2]` name them. */
  passageIds: z.array(id).max(10000),
  grounding: z.enum(["sources", "mixed", "general"]).nullable(),
  provider: z.string().max(100).nullable(),
  model: z.string().max(200).nullable(),
  doneAt: index.optional(),
  answers: z
    .array(partAnswer)
    .max(100)
    .refine((answers) => new Set(answers.map((answer) => answer.blockId)).size === answers.length, "One answer per question")
    .optional(),
});
/** A topic's lesson written in parts, in reading order, the recap last. Only a lesson with every part written travels. */
const lessonInParts = z.object({
  id,
  topic: index,
  origin: z.enum(["model", "fallback", "single"]),
  /** The lesson in `items` that this one rewrote. */
  replaces: id.nullable().optional(),
  parts: z
    .array(lessonPart)
    .min(1)
    .max(50)
    .refine((parts) => parts.every((part, i) => part.kind === "part" || (i > 0 && i === parts.length - 1)), "Recap out of place"),
});

/** The longest author name a file carries. */
export const AUTHOR_MAX = 200;

/**
 * The latest exam date. Before 10:00 UTC on 30 December 9999 it is still that day or earlier in every time zone
 * (UTC-12 to UTC+14), so the exam day and the calendar's day after it keep four-digit years. Older plan files may
 * carry a later date; import and export clamp it.
 */
export const MAX_EXAM_AT = SESSION_DATE_MAX;

/** The most base64 the save bridge takes for one exported file (`src/main/artifacts.ts`). */
export const MAX_ARTIFACT_BASE64 = 96 * 1024 * 1024;

/**
 * The largest plan file the app can save. A link import takes up to 320 MiB, so the save bridge is the tighter limit.
 * The exporter leaves out any original that would make the file larger.
 */
export const MAX_PLAN_FILE_BYTES = (MAX_ARTIFACT_BASE64 / 4) * 3;

/** The most passages a plan file can carry. */
export const MAX_PLAN_PASSAGES = 100_000;

/**
 * A lesson's citation order as the app stores it: the body's order without repeats or passages the item does not cite,
 * then the item's other passages in their listed order.
 */
export function citationOrder(ordered: readonly string[] | undefined, linked: readonly string[]): string[] {
  const cited = new Set(linked);
  const order = [...new Set((ordered ?? []).filter((id) => cited.has(id)))];
  const placed = new Set(order);
  return [...order, ...linked.filter((id) => !placed.has(id))];
}

export const planFileSchema = z.object({
  version: z.union([z.literal(1), z.literal(2)]),
  id: id.optional(),
  createdAt: z.number().finite().optional(),
  /** Exporter's profile display name, written only when they have one. Never inferred. */
  author: z.string().min(1).max(AUTHOR_MAX).optional(),
  title: z.string().max(500),
  topics: z
    .array(
      z.object({
        id: id.optional(),
        title: z.string().max(500),
        position: index,
        tree: json.optional(),
        passageIds: z.array(id).max(10000).optional(),
        /** Where the topic's content comes from. Files from before it existed omit it. */
        grounding: z.enum(["sources", "mixed", "general"]).nullable().optional(),
        /** A rebuild set this topic aside. It stays for history and is hidden from the active plan. */
        archived: z.boolean().optional(),
      }),
    )
    .max(1000),
  nodes: z
    .array(
      z.object({
        id: id.optional(),
        title: z.string().max(500),
        kind: z.enum([
          "intro",
          "diagnostic",
          "learn",
          "practice",
          "gaps",
          "cards",
          "quiz",
          "map",
          "simulation",
          "final",
        ]),
        position: index,
        topic: index.nullable(),
      }),
    )
    .max(10000),
  cards: z
    .array(
      z.object({
        id: id.optional(),
        front: text,
        back: text,
        passageId: id.nullable().optional(),
        suspended: z.boolean().optional(),
        grounding: z.enum(["sources", "mixed", "general"]).optional(),
        topic: index.nullable(),
        schedule: cardReviewSchema.optional(),
      }),
    )
    .max(100000),
  passages: z
    .array(
      z.object({
        id,
        sourceId: id.nullable(),
        documentId: id.nullable(),
        version: index,
        text,
        locator: json,
        section: z.string().max(2000).nullable(),
        charStart: index.nullable(),
        charEnd: index.nullable(),
        textSha: z.string().regex(/^[a-f0-9]{64}$/),
        sourceSha: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .nullable(),
      }),
    )
    .max(MAX_PLAN_PASSAGES)
    .optional(),
  documents: z
    .array(z.object({ id, sourceId: id, version: index, tree: json }))
    .max(10000)
    .optional(),
  exercises: z
    .array(
      z.object({
        id,
        sourceId: id.nullable(),
        passageId: id.nullable(),
        prompt: text,
        answer: text.nullable(),
        locator: json,
        grounding: z.enum(["sources", "mixed", "general"]).nullable(),
      }),
    )
    .max(100000)
    .optional(),
  items: z.array(portableItem).max(10000).optional(),
  /**
   * The lessons written in parts, at most one per topic. Optional and additive, so version 2 stays valid: an older app
   * ignores the array and writes its own lesson, while parts among `items` would each show there as a lesson.
   */
  lessons: z
    .array(lessonInParts)
    .max(1000)
    .refine((lessons) => new Set(lessons.map((lesson) => lesson.topic)).size === lessons.length, "One lesson per topic")
    .optional(),
  maps: z
    .array(
      z.object({
        id,
        topic: index.nullable(),
        entries: z
          .array(
            z.object({
              id,
              title: z.string().max(500),
              passageIds: z.array(id).max(10000),
              graph: conceptGraphSchema,
              provider: z.string().max(100).optional(),
              model: z.string().max(200).optional(),
              grounding: z.enum(["sources", "general"]).optional(),
              /**
               * The map is the whole exam's. It sits on the topic it is closest to, where an older app, which ignores
               * this, shows it.
               */
              wholeExam: z.literal(true).optional(),
            }),
          )
          .max(1000),
      }),
    )
    .max(1000)
    .optional(),
  /** The next exam date: the earliest session that is still ahead, or the latest one. Older apps read only this. */
  examAt: z.number().int().min(0).max(8_640_000_000_000_000).nullable().optional(),
  /**
   * The exam sessions (a written and an oral part), each with a day, an optional start time and a place. When a file has
   * them they win over `examAt`; a file without them gets one session from `examAt`.
   */
  sessions: z.array(examSessionSchema.omit({ id: true })).max(MAX_EXAM_SESSIONS).optional(),
  target: z.number().min(0.5).max(1).optional(),
  language: z.enum(["it", "en"]).nullable().optional(),
  style: z.enum(["read", "practice", "decide"]).optional(),
  /** Education level the plan's tutor answers at. Older files omit it and take the importer's profile level. */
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
  progress: z
    .array(
      z.object({
        kind: z.enum([
          "answer_given",
          "card_rated",
          "lesson_opened",
          "lesson_completed",
          "simulation_submitted",
          "active_time",
          "gap_opened",
          "gap_closed",
        ]),
        topic: index.nullable(),
        /**
         * The lesson or introduction the event belongs to (a quick check answer), as an index into `items`. Without
         * it an imported lesson shows every check unanswered. Files from before it existed stay valid.
         */
        item: index.nullable().optional(),
        payload: json,
        at: z.number(),
      }),
    )
    .max(100000)
    .optional(),
  /**
   * Progress-only gap state, written with `progress` and never otherwise. Optional and additive, so version 2 stays valid:
   * a file without `gaps` is replayed from its answers, as before. Gap IDs are remapped on import and every reference
   * (`mergedInto`, `gapAnswers`, `gapItems`, gap events and an adopted question's `gapId`) must name a row in the file.
   */
  gaps: z
    .array(
      z.object({
        id,
        topic: index.nullable(),
        openedAt: index,
        closedAt: index.nullable(),
        origin: z.enum(["answers", "flag", "misconception"]),
        misconception: z.string().max(1000).nullable(),
        severity: z.enum(["severe", "minor"]).nullable(),
        /** "unchecked" while the gap could not be compared with its siblings. */
        comparison: z.literal("unchecked").nullable(),
        /** The gap that absorbed this one; set only on a closed gap. */
        mergedInto: id.nullable(),
      }),
    )
    .max(100000)
    .optional(),
  /**
   * Submitted attempts that progress events or gap answers name. Answers themselves are not carried. `item` is null
   * only when the attempt's quiz is not in the file (deleted); otherwise it is a quiz, diagnostic or simulation.
   */
  attempts: z
    .array(
      z.object({
        id,
        item: id.nullable(),
        startedAt: index,
        submittedAt: index,
      }),
    )
    .max(100000)
    .optional(),
  /** Wrong answers (attempt and question) that count for a gap. */
  gapAnswers: z
    .array(z.object({ gap: id, attempt: id, question: id }))
    .max(100000)
    .optional(),
  /** The drill quiz built for a gap. */
  gapItems: z
    .array(z.object({ gap: id, item: id }))
    .max(100000)
    .optional(),
  sources: z
    .array(
      z.object({
        id: id.optional(),
        kind: z.string().max(50).optional(),
        title: z.string().max(500),
        sha: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .nullable(),
        /** The original's size, up to the import limit. A larger original than a file embeds travels without `data`. */
        bytes: z.number().int().nonnegative().max(MAX_SOURCE_BYTES),
        mime: z.string().nullable().optional(),
        /** Base64 of the original, up to the import limit: a library copy or a located file can stand in for a large one. */
        data: z
          .string()
          .max(Math.ceil(MAX_SOURCE_BYTES / 3) * 4)
          .optional(),
        /** `passages` holds all the text read from this file. An import reads any other embedded file itself. */
        wholeText: z.literal(true).optional(),
      }),
    )
    .max(10000)
    .optional(),
});

export type PlanFile = z.infer<typeof planFileSchema>;

export function examInstant(days: number, now = new Date()): number {
  const date = new Date(now.getTime());
  date.setDate(date.getDate() + days);
  date.setHours(12, 0, 0, 0);
  return date.getTime();
}

/** The longest plan title, the same when creating a plan, in its settings and on import. */
export const PLAN_TITLE_MAX = 200;

export function reachableTarget(target: number): number {
  // ponytail: a weighted average never returns to 1 after a miss. 100% means 0.99. Upgrade path is the mastery formula in the plan.
  return target >= 1 ? 0.99 : target;
}

export function httpPlanUrl(raw: string): string {
  if (raw.length > 4096) throw new Error("plan-url");
  const parsed = new URL(raw);
  if (parsed.username || parsed.password) throw new Error("plan-url");
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("plan-url");
  }
  return parsed.toString();
}

const DRIVE_ID = /^[\w-]{10,}$/;

/**
 * The address a shared link downloads from. Google Drive, Dropbox and OneDrive share links open a web page, so a plan
 * fetched from one would be HTML. Each is rewritten to the service's direct-download form. Any other address, and a
 * link that is already direct, comes back unchanged. The caller still checks the result and every redirect after it.
 */
export function directPlanUrl(raw: string): string {
  const url = new URL(raw);
  const host = url.hostname.toLowerCase();
  if (host === "drive.google.com") {
    // /file/d/<id>/view, /file/u/0/d/<id>/view and /open?id=<id>; a /uc link is direct already.
    const id =
      /^\/(?:file\/(?:u\/\d+\/)?d\/|u\/\d+\/file\/d\/)([^/]+)/.exec(url.pathname)?.[1] ??
      (/^\/(?:u\/\d+\/)?open$/.test(url.pathname) ? url.searchParams.get("id") : null);
    if (!id || !DRIVE_ID.test(id)) return url.toString();
    const direct = new URL("https://drive.usercontent.google.com/download");
    direct.searchParams.set("id", id);
    direct.searchParams.set("export", "download");
    // Without it, a file Google cannot scan for viruses answers with a warning page.
    direct.searchParams.set("confirm", "t");
    const key = url.searchParams.get("resourcekey");
    if (key) direct.searchParams.set("resourcekey", key);
    return direct.toString();
  }
  if (host === "dropbox.com" || host === "www.dropbox.com") {
    if (!/^\/(?:s|scl\/fi)\//.test(url.pathname)) return url.toString();
    url.searchParams.delete("raw");
    url.searchParams.set("dl", "1");
    return url.toString();
  }
  if (host === "1drv.ms" || (host === "onedrive.live.com" && !/^\/(?:download|embed)\b/.test(url.pathname))) {
    // The shares API takes the link itself as a base64url token and answers with the file.
    const token = btoa(url.toString()).replace(/=+$/, "").replace(/\//g, "_").replace(/\+/g, "-");
    return `https://api.onedrive.com/v1.0/shares/u!${token}/root/content`;
  }
  // OneDrive for work or school lives on SharePoint; its share links start with /:u:/ or /:b:/.
  if (host.endsWith(".sharepoint.com") && /^\/:\w:\//.test(url.pathname)) {
    url.searchParams.set("download", "1");
    return url.toString();
  }
  return url.toString();
}

/** Why a plan file cannot be imported, as a code the person gets a sentence for. */
export const PLAN_FILE_REASONS = [
  "not-a-plan",
  "unknown-version",
  "oversized-source",
  "invalid-file",
  "missing-topic",
  "missing-passage",
  "missing-source",
  "missing-document",
  "bad-reference",
  "duplicate-id",
  "passage-text",
  "source-mismatch",
  "source-data",
  "document-mismatch",
  "bad-body",
  "bad-exercise",
  "bad-map",
  "bad-progress",
  "library-mismatch",
  "no-workspace",
] as const;
export type PlanFileReason = (typeof PLAN_FILE_REASONS)[number];

/** The parts of a plan the student can import without, because nothing else in the file refers to them. */
export const PLAN_FILE_PARTS = ["exercises", "maps"] as const;
export type PlanFilePart = (typeof PLAN_FILE_PARTS)[number];

/** The reason for a file that failed the schema: a version this app does not know, a source over the limit, or any other shape error. */
export function planFileReason(issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey> }>): PlanFileReason {
  if (issues.some((issue) => issue.path[0] === "version")) return "unknown-version";
  if (issues.some((issue) => issue.path[0] === "sources" && (issue.path[2] === "bytes" || issue.path[2] === "data")))
    return "oversized-source";
  return "invalid-file";
}
