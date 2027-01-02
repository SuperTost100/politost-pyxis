import { snapshotPlanEducation } from "./education";
import { markPlanImported } from "./views";
import { readSessions, saveSessions, syncExamDates } from "./sessions";
import type Database from "better-sqlite3";
import { readFileSync, statSync } from "node:fs";
import { uuidv7 } from "../../shared/ids";
import { cardReviewSchema } from "../../shared/card-schedule";
import { ZodError, type z } from "zod";
import { IpcError } from "../../shared/ipc";
import {
  citationOrder,
  MAX_EXAM_AT,
  MAX_PLAN_FILE_BYTES,
  MAX_PLAN_PASSAGES,
  PLAN_TITLE_MAX,
  planFileReason,
  planFileSchema,
  type PlanFile,
  type PlanFilePart,
  type PlanFileReason,
} from "../../shared/plan-file";
import { MAX_SOURCE_BYTES } from "../../shared/source-types";
import { hasBlob, putBlob, readBlob, removeBlob } from "../blobs";
import { sha256 } from "../sources/quality";
import { expectedFile, rememberExpectedFile } from "../sources/shared";
import { latestReview } from "../study/cards";
import { BOOK_VERSION, cacheKey } from "../study/lesson";
import { keyWording, liveOutline, passageKey } from "../study/parts";
import { partTextSql } from "../study/partText";
import { shortHistory, validateGraph, type ConceptGraph } from "../maps/graph";
import { EXAM_MAPS_ROW, parseCollection, type StoredMap } from "../maps/store";
import { figureImages } from "../../shared/smart-text";

export type { PlanFile };

/**
 * A plan file the importer refuses. `reason` is what the student reads (`shared.reason.<reason>`). `part` is set when the
 * refusal came from the exercises or the maps, the two parts nothing else in the file refers to, so the plan can be
 * imported without them. The message stays `plan-file`.
 */
export class PlanFileError extends IpcError {
  constructor(
    readonly reason: PlanFileReason,
    readonly part: PlanFilePart | null = null,
  ) {
    super("plan-file", `shared.reason.${reason}`, {}, reason);
  }
}

export type ImportOptions = {
  /** Parts of the file to leave out, after the student agreed to a plan without them. */
  without?: readonly PlanFilePart[];
  /** Run every check and write nothing. */
  check?: boolean;
  /** Called once the plan is stored with the new sources whose file came without all of its text, so it can be read. */
  onUnread?: (sourceIds: string[]) => void;
};

/** Maps `rows` for one optional part, and tags a refusal with that part. */
function inPart<T, R>(part: PlanFilePart, rows: readonly T[], each: (row: T, index: number) => R): R[] {
  try {
    return rows.map(each);
  } catch (error) {
    if (error instanceof PlanFileError) throw error.part ? error : new PlanFileError(error.reason, part);
    // A graph the map checks refuse, or a body the schema refuses.
    if (part === "maps" && (error instanceof ZodError || (error instanceof Error && /^map-/.test(error.message))))
      throw new PlanFileError("bad-map", part);
    throw error;
  }
}

/** Payload keys that hold an ID from this plan; import remaps them and rejects dangling ones. */
const REFERENCE_KEYS = [
  "sourceId",
  "sourceIds",
  "passageId",
  "passageIds",
  "topicId",
  "planId",
  "scopeId",
  "cardId",
  "itemId",
  "exerciseId",
  "attemptId",
  "gapId",
];

/** Drops references to rows the file does not carry (deleted cards, detached sources) and keeps the rest of the event. */
function dropUnknownRefs(value: unknown, known: Set<string>): unknown {
  if (Array.isArray(value)) return value.map((v) => dropUnknownRefs(v, known));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, item]): [string, unknown][] => {
      if (!REFERENCE_KEYS.includes(key))
        return [[key, dropUnknownRefs(item, known)]];
      if (typeof item === "string") return known.has(item) ? [[key, item]] : [];
      if (Array.isArray(item))
        return [
          [key, item.filter((x) => typeof x !== "string" || known.has(x))],
        ];
      return [[key, item]];
    }),
  );
}

/** An exam date an older version stored or a file carried, within what the calendar can write. */
function clampExamAt(value: number): number {
  return Math.min(MAX_EXAM_AT, Math.max(0, Math.trunc(value)));
}

/**
 * The sessions a file describes: its list, or a single all-day session from the `examAt` an older app wrote.
 * A date past the last four-digit year is clamped to it, as for `examAt`.
 */
function fileSessions(file: Pick<PlanFile, "examAt" | "sessions">) {
  if (file.sessions) return file.sessions;
  return file.examAt != null ? [{ date: clampExamAt(file.examAt) }] : [];
}

function clampTarget(value: number): number {
  if (!Number.isFinite(value)) return 0.75;
  return Math.min(1, Math.max(0.5, value));
}

export function exportPlan(
  db: Database.Database,
  planId: string,
  options?: {
    progress?: boolean;
    embed?: boolean;
    workspace?: string;
    /** SHR-08: the exporter's profile display name. Omitted when blank, never invented. */
    author?: string;
  },
): PlanFile {
  syncExamDates(db, Date.now(), planId);
  const plan = db
    .prepare(
      `SELECT title, exam_at, target, content_language, style FROM plans WHERE id = ?`,
    )
    .get(planId) as
    | {
        title: string;
        exam_at: number | null;
        target: number;
        content_language: string | null;
        style: string;
      }
    | undefined;
  if (!plan) throw new Error("plan-missing");
  const sessions = readSessions(db, planId);
  const topics = db
    .prepare(
      `SELECT id, title, position, tree_json, grounding, archived_at FROM topics WHERE plan_id = ? ORDER BY position`,
    )
    .all(planId) as Array<{
    id: string;
    title: string;
    position: number;
    tree_json: string | null;
    grounding: "sources" | "mixed" | "general" | null;
    archived_at: number | null;
  }>;
  const index = new Map(topics.map((topic, i) => [topic.id, i]));
  const nodes = db
    .prepare(
      `SELECT id, title, kind, position, topic_id FROM path_nodes WHERE plan_id = ? ORDER BY position`,
    )
    .all(planId) as Array<{
    id: string;
    title: string;
    kind: PlanFile["nodes"][number]["kind"];
    position: number;
    topic_id: string | null;
  }>;
  const nodeIndex = new Map(nodes.map((node, i) => [node.id, i]));
  const cards = db
    .prepare(
      `SELECT c.id, c.front, c.back, c.topic_id, c.passage_id, c.grounding, c.suspended,
              ${latestReview("rating")} AS rating,
              ${latestReview("state_json")} AS state_json,
              ${latestReview("reviewed_at")} AS reviewed_at
       FROM cards c WHERE c.plan_id = ? AND c.removed = 0 ORDER BY c.created_at`,
    )
    .all(planId) as Array<{
    id: string;
    passage_id: string | null;
    suspended: number;
    grounding: "sources" | "mixed" | "general" | null;
    front: string;
    back: string;
    topic_id: string | null;
    rating: string | null;
    state_json: string | null;
    reviewed_at: number | null;
  }>;
  const content = exportContent(db, planId, index, options?.progress === true);
  // exportGapState keeps the order of `items`, so these positions hold in the finished file.
  const itemIndex = new Map((content.items ?? []).map((item, i) => [item.id, i]));
  const referencedSources = [
    ...new Set([
      ...(content.passages ?? []).flatMap((p) =>
        p.sourceId ? [p.sourceId] : [],
      ),
      ...(content.exercises ?? []).flatMap((e) =>
        e.sourceId ? [e.sourceId] : [],
      ),
    ]),
  ];
  const file: PlanFile = {
    version: 2,
    id: planId,
    createdAt: Date.now(),
    ...(options?.author ? { author: options.author } : {}),
    ...content,
    title: plan.title,
    topics: topics.map((topic) => ({
      id: topic.id,
      title: topic.title,
      position: topic.position,
      ...(topic.tree_json ? { tree: JSON.parse(topic.tree_json) } : {}),
      ...(topic.grounding ? { grounding: topic.grounding } : {}),
      ...(topic.archived_at != null ? { archived: true } : {}),
      passageIds: (
        db
          .prepare(
            "SELECT passage_id AS id FROM topic_passages WHERE topic_id=? ORDER BY passage_id",
          )
          .all(topic.id) as { id: string }[]
      ).map((row) => row.id),
    })),
    nodes: nodes.map((node) => ({
      id: node.id,
      title: node.title,
      kind: node.kind,
      position: node.position,
      topic: node.topic_id == null ? null : (index.get(node.topic_id) ?? null),
    })),
    cards: cards.map((card) => ({
      id: card.id,
      passageId: card.passage_id,
      ...(options?.progress ? { suspended: card.suspended === 1 } : {}),
      grounding: card.grounding ?? (card.passage_id ? "sources" : "general"),
      front: card.front,
      back: card.back,
      topic: card.topic_id == null ? null : (index.get(card.topic_id) ?? null),
      ...(options?.progress &&
      card.state_json &&
      card.rating != null &&
      card.reviewed_at != null
        ? {
            schedule: cardReviewSchema.parse({
              rating: card.rating,
              state: JSON.parse(card.state_json),
              at: card.reviewed_at,
            }),
          }
        : {}),
    })),
    // exam_at is the next exam date, so an older app that reads only it still gets a sensible date.
    examAt: plan.exam_at == null ? null : clampExamAt(plan.exam_at),
    ...(sessions.length
      ? {
          sessions: sessions.map((session) => ({
            date: session.date,
            ...(session.time ? { time: session.time } : {}),
            ...(session.place ? { place: session.place } : {}),
            ...(session.label ? { label: session.label } : {}),
          })),
        }
      : {}),
    target: clampTarget(plan.target),
    language:
      plan.content_language === "it" || plan.content_language === "en"
        ? plan.content_language
        : null,
    style:
      plan.style === "read" ||
      plan.style === "practice" ||
      plan.style === "decide"
        ? plan.style
        : "decide",
    sources: (
      db
        .prepare(
          `SELECT s.id,s.kind,s.title, COALESCE(s.blob_sha,(SELECT json_extract(sd.tree_json, '$.sourceSha') FROM source_documents sd WHERE sd.source_id=s.id ORDER BY sd.version DESC LIMIT 1)) AS blob_sha, s.mime
           FROM sources s
           WHERE s.id IN (SELECT source_id FROM plan_sources WHERE plan_id = ? AND role = 'material')
           OR s.id IN (${referencedSources.map(() => "?").join(",") || "NULL"})
           ORDER BY s.title`,
        )
        .all(planId, ...referencedSources) as Array<{
        id: string;
        kind: string;
        title: string;
        blob_sha: string | null;
        mime: string | null;
      }>
    ).map((source) => {
      // A file that never came here is passed on as the exam brought it, so the next student can add it.
      const expected = source.kind === "excerpt" ? expectedFile(db, source.id) : null;
      return {
        id: source.id,
        kind: expected?.kind ?? source.kind,
        title: source.title,
        sha: source.blob_sha ?? expected?.sha ?? null,
        bytes: storedFile(options?.workspace ?? "", source.blob_sha)?.bytes ?? expected?.bytes ?? 0,
        mime: source.mime ?? expected?.mime ?? null,
      };
    }),
    ...(options?.progress
      ? {
          progress: (
            db
              .prepare(
                // The answers to a lesson part's questions travel with the part, in `lessons`: here, where the part is
                // no item, they would count as checks of no lesson in the importer's mastery, in an older app too.
                // Every text of a part is a part's, also one at a level the part no longer shows (`partTextSql`).
                `SELECT kind, topic_id, item_id, payload_json, created_at FROM learning_events
                 WHERE plan_id = ?
                   AND (item_id IS NULL OR NOT EXISTS (SELECT 1 FROM items i JOIN lesson_parts lp ON ${partTextSql("lp", "i")}
                     WHERE i.id = learning_events.item_id))
                 ORDER BY created_at, rowid`,
              )
              .all(planId) as Array<{
              kind:
                | "answer_given"
                | "card_rated"
                | "lesson_opened"
                | "lesson_completed"
                | "simulation_submitted"
                | "active_time"
                | "gap_opened"
                | "gap_closed";
              topic_id: string | null;
              item_id: string | null;
              payload_json: string;
              created_at: number;
            }>
          ).map((event) => ({
            kind: event.kind,
            topic:
              event.topic_id == null
                ? null
                : (index.get(event.topic_id) ?? null),
            // The item an answer belongs to, by position in `items`; an item the file leaves out is not named.
            ...(event.item_id != null && itemIndex.has(event.item_id)
              ? { item: itemIndex.get(event.item_id)! }
              : {}),
            payload: exportedPayload(
              event.kind,
              JSON.parse(event.payload_json) as unknown,
              nodeIndex,
            ),
            at: event.created_at,
          })),
        }
      : {}),
  };
  if (file.progress) Object.assign(file, exportGapState(db, planId, index, file));
  // Before the references are checked: an event may name a passage that only travels with its source's file.
  if (options?.embed) embedSources(db, file, options.workspace ?? "");
  if (file.progress) {
    // An event may name a card or source that is not exported (deleted, soft-removed, detached).
    // Import rejects dangling references, so drop only the reference and keep the evidence.
    const known = new Set(
      [
        file.id,
        ...file.topics.map((x) => x.id),
        ...file.nodes.map((x) => x.id),
        ...file.cards.map((x) => x.id),
        ...(file.sources ?? []).map((x) => x.id),
        ...(file.documents ?? []).map((x) => x.id),
        ...(file.passages ?? []).map((x) => x.id),
        ...(file.exercises ?? []).map((x) => x.id),
        ...(file.items ?? []).map((x) => x.id),
        ...(file.maps ?? []).map((x) => x.id),
        ...(file.gaps ?? []).map((x) => x.id),
        ...(file.attempts ?? []).map((x) => x.id),
      ].filter((id): id is string => typeof id === "string"),
    );
    file.progress = file.progress.map((event) => ({
      ...event,
      payload: dropUnknownRefs(event.payload, known),
    }));
  }
  return file;
}

/**
 * Adds the originals' bytes, in list order, while the saved file stays within MAX_PLAN_FILE_BYTES. An original that no
 * longer fits travels without `data`, and the importing app asks for it as for any missing original. Sizes are those of
 * the file the renderer saves, `JSON.stringify(file, null, 2)` in UTF-8.
 *
 * An original brings the whole text of its latest reading, marked `wholeText`, so the copy has it at once and as it was
 * read here. When that text does not fit, the original still goes and the importing app reads it.
 */
function embedSources(db: Database.Database, file: PlanFile, workspace: string): void {
  if (!workspace) return;
  let size = Buffer.byteLength(JSON.stringify(file, null, 2));
  const passages = new Map((file.passages ?? []).map((p) => [p.id, p]));
  const documents = new Map((file.documents ?? []).map((d) => [d.id, d]));
  for (const source of file.sources ?? []) {
    const stored = storedFile(workspace, source.sha);
    if (!stored || stored.bytes !== source.bytes) continue;
    // The base64 text plus its `"data": ` line at the source's indentation.
    const added = Math.ceil(source.bytes / 3) * 4 + 32;
    if (size + added > MAX_PLAN_FILE_BYTES) continue;
    const bytes = readFileSync(stored.path);
    if (bytes.length !== source.bytes) continue;
    source.data = bytes.toString("base64");
    size += added;
    const reading = source.id ? latestReading(db, source.id) : null;
    if (!reading) continue;
    const text = {
      passages: reading.passages.filter((p) => !passages.has(p.id)),
      documents: documents.has(reading.document.id) ? [] : [reading.document],
    };
    const textSize = Buffer.byteLength(JSON.stringify(text, null, 2));
    if (size + textSize > MAX_PLAN_FILE_BYTES || passages.size + text.passages.length > MAX_PLAN_PASSAGES) continue;
    for (const p of text.passages) passages.set(p.id, p);
    for (const d of text.documents) documents.set(d.id, d);
    size += textSize;
    source.wholeText = true;
  }
  file.passages = [...passages.values()].sort((a, b) => a.id.localeCompare(b.id));
  file.documents = [...documents.values()];
}

type PassageRow = {
  id: string;
  source_id: string | null;
  document_id: string | null;
  version: number;
  text: string;
  locator_json: string | null;
  section_path: string | null;
  char_start: number | null;
  char_end: number | null;
  blob_sha: string | null;
};

/** Passage rows with the hash of the file they were read from. The caller adds the WHERE clause. */
const PASSAGE_ROWS = `SELECT p.*,COALESCE(s.blob_sha,json_extract(sd.tree_json, '$.sourceSha')) AS blob_sha FROM passages p LEFT JOIN sources s ON s.id=p.source_id LEFT JOIN source_documents sd ON sd.id=p.document_id`;

function portablePassage(p: PassageRow): NonNullable<PlanFile["passages"]>[number] {
  return {
    id: p.id,
    sourceId: p.source_id,
    documentId: p.document_id,
    version: p.version,
    text: p.text,
    locator: p.locator_json ? JSON.parse(p.locator_json) : null,
    section: p.section_path,
    charStart: p.char_start,
    charEnd: p.char_end,
    textSha: sha256(p.text),
    sourceSha: p.blob_sha,
  };
}

function portableDocument(db: Database.Database, id: string): NonNullable<PlanFile["documents"]>[number] {
  const row = db.prepare("SELECT id,source_id,version,tree_json FROM source_documents WHERE id=?").get(id) as {
    id: string;
    source_id: string;
    version: number;
    tree_json: string;
  };
  const tree = JSON.parse(row.tree_json) as Record<string, unknown>;
  delete tree.blobSha;
  return { id: row.id, sourceId: row.source_id, version: row.version, tree };
}

/**
 * The source's reading in use: its latest document with every passage of it. Null when it was never read, or not to the
 * end, such as a scan whose pictures wait for OCR, or came with an exam that carried only what it cites: the copy finds
 * the rest by reading the file itself.
 */
export function latestReading(db: Database.Database, sourceId: string) {
  const id = db
    .prepare(
      `SELECT d.id FROM source_documents d JOIN sources s ON s.id=d.source_id
       WHERE d.source_id=? AND s.status IN ('ready','indexing') ORDER BY d.version DESC LIMIT 1`,
    )
    .pluck()
    .get(sourceId) as string | undefined;
  if (!id) return null;
  const document = portableDocument(db, id);
  // Only an import records `sourceSha`; whatever was read here is whole.
  const tree = document.tree as { sourceSha?: unknown; wholeText?: unknown };
  if (tree.sourceSha !== undefined && tree.wholeText !== true) return null;
  const rows = db.prepare(`${PASSAGE_ROWS} WHERE p.document_id=? ORDER BY p.id`).all(id) as PassageRow[];
  return { document, passages: rows.map(portablePassage) };
}

/**
 * PRO-02 / PRO-08 gap state for a progress export: the gap rows, the submitted attempts that events or gap answers name,
 * the wrong answers each gap owns and its drill quiz. Gap events are cut down to one opened and one closed event per
 * exported gap, so a file never carries an event for a gap it does not contain. A flag-only gap that is still open is
 * left out: the flag it rests on does not travel.
 */
function exportGapState(
  db: Database.Database,
  planId: string,
  topicIndex: Map<string, number>,
  file: PlanFile,
): Pick<PlanFile, "gaps" | "attempts" | "gapAnswers" | "gapItems" | "progress" | "items"> {
  const itemQuestions = new Map<string, Set<string>>();
  const itemKind = new Map((file.items ?? []).map((item) => [item.id, item.kind]));
  for (const item of file.items ?? []) {
    const questions = (item.body as { questions?: Array<{ id?: unknown }> } | null)?.questions;
    itemQuestions.set(
      item.id,
      new Set((questions ?? []).flatMap((q) => (typeof q.id === "string" ? [q.id] : []))),
    );
  }
  const gapRows = db
    .prepare(
      `SELECT id, topic_id, opened_at, closed_at, origin, misconception, severity, comparison, merged_into
       FROM gaps WHERE plan_id = ? AND NOT (origin = 'flag' AND closed_at IS NULL) ORDER BY opened_at, id`,
    )
    .all(planId) as Array<{
    id: string;
    topic_id: string | null;
    opened_at: number;
    closed_at: number | null;
    origin: "answers" | "flag" | "misconception";
    misconception: string | null;
    severity: "severe" | "minor" | null;
    comparison: "unchecked" | null;
    merged_into: string | null;
  }>;
  const gapIds = new Set(gapRows.map((row) => row.id));
  const links = db
    .prepare(
      `SELECT ga.gap_id, ga.attempt_id, ga.question_id FROM gap_answers ga JOIN gaps g ON g.id = ga.gap_id
       WHERE g.plan_id = ? ORDER BY ga.attempt_id, ga.question_id, ga.gap_id`,
    )
    .all(planId) as Array<{ gap_id: string; attempt_id: string; question_id: string }>;
  const named = new Set(links.map((row) => row.attempt_id));
  for (const event of file.progress ?? []) {
    const attemptId = (event.payload as { attemptId?: unknown } | null)?.attemptId;
    if (typeof attemptId === "string") named.add(attemptId);
  }
  const attempts = (
    db
      .prepare(
        `SELECT id, item_id, started_at, submitted_at FROM attempts
         WHERE plan_id = ? AND submitted_at IS NOT NULL ORDER BY started_at, id`,
      )
      .all(planId) as Array<{ id: string; item_id: string | null; started_at: number; submitted_at: number }>
  )
    .filter((row) => named.has(row.id))
    .map((row) => ({
      id: row.id,
      item: row.item_id && ["quiz", "diagnostic", "simulation"].includes(itemKind.get(row.item_id) ?? "") ? row.item_id : null,
      startedAt: row.started_at,
      submittedAt: row.submitted_at,
    }));
  const attemptItem = new Map(attempts.map((row) => [row.id, row.item]));
  const reasons = new Map<string, string>();
  for (const event of file.progress ?? []) {
    const { gapId, reason } = (event.payload ?? {}) as { gapId?: unknown; reason?: unknown };
    if (event.kind === "gap_closed" && typeof gapId === "string" && (reason === "answers" || reason === "flag"))
      reasons.set(gapId, reason);
  }
  return {
    // An adopted review question names the gap it was built for; a gap the file leaves out is not named.
    items: (file.items ?? []).map((item) => ({ ...item, body: withoutGapIds(item.body, gapIds) })),
    gaps: gapRows.map((row) => ({
      id: row.id,
      topic: row.topic_id == null ? null : (topicIndex.get(row.topic_id) ?? null),
      openedAt: row.opened_at,
      closedAt: row.closed_at,
      origin: row.origin,
      misconception: row.misconception,
      severity: row.severity,
      comparison: row.comparison,
      mergedInto: row.merged_into && gapIds.has(row.merged_into) && row.closed_at != null ? row.merged_into : null,
    })),
    attempts,
    // An attempt whose quiz is gone cannot show its question, so its links go with it.
    gapAnswers: links.flatMap((row) => {
      const item = attemptItem.get(row.attempt_id);
      return gapIds.has(row.gap_id) && item && itemQuestions.get(item)?.has(row.question_id)
        ? [{ gap: row.gap_id, attempt: row.attempt_id, question: row.question_id }]
        : [];
    }),
    gapItems: (
      db
        .prepare(
          `SELECT gi.gap_id, gi.item_id FROM gap_items gi JOIN gaps g ON g.id = gi.gap_id
           WHERE g.plan_id = ? ORDER BY gi.gap_id, gi.item_id`,
        )
        .all(planId) as Array<{ gap_id: string; item_id: string }>
    ).flatMap((row) =>
      gapIds.has(row.gap_id) && ["quiz", "diagnostic"].includes(itemKind.get(row.item_id) ?? "")
        ? [{ gap: row.gap_id, item: row.item_id }]
        : [],
    ),
    // Gap events are written from the rows, so each exported gap has exactly one opened and one closed event that agree
    // with it, whatever the database holds (a legacy gap may have none). The close reason is kept unless it contradicts
    // the merge target.
    progress: [
      ...(file.progress ?? []).filter((event) => event.kind !== "gap_opened" && event.kind !== "gap_closed"),
      ...gapRows.flatMap((row) => {
        const topic = row.topic_id == null ? null : (topicIndex.get(row.topic_id) ?? null);
        const into = row.merged_into && gapIds.has(row.merged_into) && row.closed_at != null ? row.merged_into : null;
        const opened = { kind: "gap_opened" as const, topic, payload: { gapId: row.id, origin: row.origin }, at: row.opened_at };
        if (row.closed_at == null) return [opened];
        const reason = into ? "merged" : (reasons.get(row.id) ?? "answers");
        return [
          opened,
          { kind: "gap_closed" as const, topic, payload: { gapId: row.id, reason, ...(into ? { into } : {}) }, at: row.closed_at },
        ];
      }),
    ].sort((a, b) => a.at - b.at),
  };
}

function withoutGapIds(value: unknown, known: Set<string>): unknown {
  if (Array.isArray(value)) return value.map((v) => withoutGapIds(v, known));
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).flatMap(([key, item]): [string, unknown][] =>
      key === "gapId" ? (typeof item === "string" && known.has(item) ? [[key, item]] : []) : [[key, withoutGapIds(item, known)]],
    ),
  );
}

function exportedPayload(
  kind: string,
  payload: unknown,
  nodeIndex: Map<string, number>,
): unknown {
  if (kind !== "lesson_completed") return payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    return payload;
  const record = { ...(payload as Record<string, unknown>) };
  if (typeof record.nodeId !== "string") {
    delete record.nodeId;
    return record;
  }
  const node = nodeIndex.get(record.nodeId);
  if (node == null) delete record.nodeId;
  else record.nodeId = node;
  return record;
}

/**
 * The items a file may carry. A review session is only the live queue. What the student's mistakes produced travels
 * only with progress: a gap drill (its explanation is written from their wrong answers) and a finished review
 * (submitted attempt), which then travels as a quiz so attempts and adopted questions have something to point at.
 * The parts of a lesson in parts are not items of the file: a finished lesson travels in `lessons` (`exportLessons`).
 * Every text of a part is left out here, also one written at a level the part no longer shows (`partTextSql`).
 * Parameters: the progress flag twice.
 */
const portableItems = `kind != 'review_session'
  AND COALESCE(json_extract(body_json, '$.pastPaper'), 0) = 0
  AND NOT EXISTS (SELECT 1 FROM lesson_parts lp WHERE ${partTextSql("lp", "items")})
  AND (? OR id NOT IN (SELECT item_id FROM gap_items))
  AND (kind != 'review' OR (? AND EXISTS (SELECT 1 FROM attempts a WHERE a.item_id = items.id AND a.submitted_at IS NOT NULL)))`;

const isGapEvent = (kind: string) => kind === "gap_opened" || kind === "gap_closed";

/** An old file's attempt and gap IDs point into the exporter's database, so they are not kept. */
function withoutLegacyRefs(payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const { attemptId: _attempt, gapId: _gap, ...rest } = payload as Record<string, unknown>;
  return rest;
}

function importedPayload(
  kind: string,
  payload: unknown,
  nodeIds: string[],
): unknown {
  if (kind !== "lesson_completed") return payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    return payload;
  const record = { ...(payload as Record<string, unknown>) };
  if (typeof record.nodeId !== "number") {
    delete record.nodeId;
    return record;
  }
  const id = nodeIds[record.nodeId];
  if (!id) throw new PlanFileError("bad-reference");
  record.nodeId = id;
  return record;
}
/** The stored original, or null when it is not on this computer or larger than any import takes. */
function storedFile(workspace: string, sha: string | null): { path: string; bytes: number } | null {
  if (!workspace || !sha) return null;
  try {
    const path = readBlob(workspace, sha).file;
    const bytes = statSync(path).size;
    return bytes <= MAX_SOURCE_BYTES ? { path, bytes } : null;
  } catch {
    return null;
  }
}

/**
 * Runs an import transaction that writes embedded files. Files cannot join the transaction, so when it fails the ones
 * this import made new are removed again; a file that was already there may belong to a stored source and stays.
 * Nothing else runs between the check and the writes, so no row can come to name a file being removed.
 */
function undoingNewBlobs<T>(workspace: string, shas: string[], run: () => T): T {
  const fresh = workspace ? [...new Set(shas)].filter((sha) => !hasBlob(workspace, sha)) : [];
  try {
    return run();
  } catch (error) {
    for (const sha of fresh) removeBlob(workspace, sha);
    throw error;
  }
}

/** A passage list where one passage appears twice would fail on the database's key after the files were written. */
function listedOnce(ids: readonly string[]): readonly string[] {
  if (new Set(ids).size !== ids.length) throw new PlanFileError("duplicate-id");
  return ids;
}

function decodeSource(data: string, bytes: number): Buffer {
  if (
    data !== "" &&
    (data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data))
  ) {
    throw new PlanFileError("source-data");
  }
  const decoded = Buffer.from(data, "base64");
  if (decoded.length !== bytes) throw new PlanFileError("source-data");
  return decoded;
}

function topicRef(topicIds: string[], index: number | null): string | null {
  if (index == null) return null;
  const id = topicIds[index];
  if (!id) throw new PlanFileError("missing-topic");
  return id;
}

export function importPlan(
  db: Database.Database,
  file: PlanFile,
  now = Date.now(),
  workspace = "",
  options: ImportOptions = {},
): string {
  const checked = planFileSchema.safeParse(file);
  if (!checked.success) throw new PlanFileError(planFileReason(checked.error.issues));
  const parsed = checked.data;
  return importPortablePlan(
    db,
    parsed.version === 2 ? parsed : fromVersion1(parsed),
    now,
    workspace,
    options,
  );
}

/**
 * A version 1 file in version 2 shape, so one importer reads both. Version 1 was read for its plan settings, topics,
 * path, cards with their schedules, progress and embedded originals, so only those move over; any other field such a
 * file holds was never read. Its IDs point into the exporter's database: rows get new ones, gap events are dropped and
 * replayed from the answers, and the IDs a progress payload names are dropped, since the file carries none of their rows.
 */
function fromVersion1(file: PlanFile): PlanFile {
  return {
    version: 2,
    title: file.title,
    ...(file.id !== undefined ? { id: file.id } : {}),
    ...(file.createdAt !== undefined ? { createdAt: file.createdAt } : {}),
    ...(file.author !== undefined ? { author: file.author } : {}),
    ...(file.examAt !== undefined ? { examAt: file.examAt } : {}),
    ...(file.sessions !== undefined ? { sessions: file.sessions } : {}),
    ...(file.target !== undefined ? { target: file.target } : {}),
    ...(file.language !== undefined ? { language: file.language } : {}),
    ...(file.style !== undefined ? { style: file.style } : {}),
    ...(file.educationLevel !== undefined ? { educationLevel: file.educationLevel } : {}),
    topics: file.topics.map(({ title, position, grounding, archived }) => ({ title, position, grounding, archived })),
    nodes: file.nodes.map(({ title, kind, position, topic }) => ({ title, kind, position, topic })),
    cards: file.cards.map(({ front, back, topic, grounding, suspended, schedule }) => ({
      front,
      back,
      topic,
      grounding,
      suspended,
      schedule,
    })),
    progress: (file.progress ?? [])
      .filter((event) => !isGapEvent(event.kind))
      .map(({ kind, topic, payload, at }) => ({
        kind,
        topic,
        payload: dropUnknownRefs(withoutLegacyRefs(payload), new Set()),
        at,
      })),
    sources: (file.sources ?? []).flatMap(({ title, sha, bytes, mime, data }) =>
      data === undefined ? [] : [{ title, sha, bytes, mime, data }],
    ),
  };
}

/**
 * For a refusal that comes from the exercises or the maps: the parts to leave out so that the rest of the plan imports,
 * or null when leaving them out would not be enough. Writes nothing.
 */
export function importableWithout(
  db: Database.Database,
  file: PlanFile,
  workspace: string,
  error: unknown,
): PlanFilePart[] | null {
  if (!(error instanceof PlanFileError) || !error.part) return null;
  const without: PlanFilePart[] = [error.part];
  for (;;) {
    try {
      importPlan(db, file, 0, workspace, { without, check: true });
      return without;
    } catch (next) {
      if (!(next instanceof PlanFileError) || !next.part || without.includes(next.part)) return null;
      without.push(next.part);
    }
  }
}

function portableQuestionIds(itemId: string, body: unknown): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const record = body as Record<string, unknown>;
  if (!Array.isArray(record.questions)) return body;
  return {
    ...record,
    questions: record.questions.map((question: unknown, index: number) => {
      if (!question || typeof question !== "object" || Array.isArray(question))
        return question;
      const value = question as Record<string, unknown>;
      if (value.id !== undefined) return question;
      const digest = sha256(JSON.stringify([itemId, index]));
      return { ...value, id: `pyxis-question-${digest.slice(0, 32)}` };
    }),
  };
}

/**
 * A card's imported review, never later than the import. A review dated after it, from a clock that runs ahead or a
 * crafted file, would stay the card's latest through every later rating, so it is filed at the time of the import. FSRS
 * reads the last review from the state and the queue reads `dueAt`, and left in the future they would keep the card from
 * coming due until then: the last review is filed at the import too, and the due date moves back as far as the review
 * did, so the card is due after the same interval, counted from the import.
 */
function filedReview(
  schedule: z.infer<typeof cardReviewSchema>,
  now: number,
): { at: number; state: z.infer<typeof cardReviewSchema>["state"] } {
  const { state } = schedule;
  const lastReview = state.fsrs?.last_review ? Date.parse(state.fsrs.last_review) : schedule.at;
  const shift = Math.max(0, schedule.at - now, lastReview - now);
  if (shift === 0) return { at: schedule.at, state };
  // A due date before the review it follows, which only a crafted file has, stays a valid time.
  const dueAt = Math.max(0, state.dueAt - shift);
  return {
    at: Math.min(schedule.at, now),
    state: {
      ...state,
      dueAt,
      ...(state.fsrs && {
        fsrs: {
          ...state.fsrs,
          due: new Date(dueAt).toISOString(),
          // Clamped at the import, as the review's own time is: a last review already in the past stays as it is, so
          // even the earliest date a file can hold never moves out of range.
          ...(state.fsrs.last_review && { last_review: new Date(Math.min(lastReview, now)).toISOString() }),
        },
      }),
    },
  };
}

/**
 * The key of a lesson in a file, and of its copy once imported, from the version the lesson's own key names. Book text
 * is found again under the book's version. Every other lesson gets its own key, so that the newest of several is the one
 * that opens.
 */
function fileLessonKey(itemId: string, scopeId: string, passageIds: string[], ownKey: string | undefined): string {
  let version: unknown;
  try {
    version = (JSON.parse(ownKey ?? "null") as { promptVersion?: unknown } | null)?.promptVersion;
  } catch {
    // A key from before keys were JSON names no version.
  }
  const promptVersion = version === BOOK_VERSION ? BOOK_VERSION : `plan-file|${itemId}`;
  return cacheKey({ kind: "lesson", scopeId, passageIds, promptVersion });
}

/**
 * An item body without what belongs to the student who made it: their answers, their running jobs, and a lesson's
 * cache key, which names their wording, level, school and course.
 */
function cleanContent(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cleanContent);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(
        ([key]) =>
          ![
            "picks",
            "draft",
            "result",
            "results",
            "checked",
            "gradingStartedAt",
            "gradingJobId",
            "submittedAt",
            "jobId",
            "picked",
            "cacheKey",
          ].includes(key),
      )
      .map(([key, item]) => [key, cleanContent(item)]),
  );
}
/**
 * The plan's finished lessons in parts: each topic's live outline once every part of it is written. One still being
 * written, or with a part that failed, stays out whole. A part travels at the level the student reads it at, with that
 * text's citations and figures; what the student read and answered comes only with progress.
 */
function exportLessons(
  db: Database.Database,
  planId: string,
  topicIndex: Map<string, number>,
  progress: boolean,
): NonNullable<PlanFile["lessons"]> {
  const text = db.prepare("SELECT body_json, grounding, engine_provider, model_id FROM items WHERE id=?");
  const linked = db
    .prepare(
      "SELECT ip.passage_id FROM item_passages ip JOIN passages p ON p.id=ip.passage_id WHERE ip.item_id=? ORDER BY p.created_at,p.id",
    )
    .pluck();
  const answered = db.prepare(
    "SELECT payload_json, created_at FROM learning_events WHERE item_id=? AND kind='answer_given' ORDER BY created_at,rowid",
  );
  const answersOf = (itemId: string) => {
    const answers = new Map<string, NonNullable<NonNullable<PlanFile["lessons"]>[number]["parts"][number]["answers"]>[number]>();
    for (const row of answered.all(itemId) as Array<{ payload_json: string; created_at: number }>) {
      const { blockId, pick, shown, score } = JSON.parse(row.payload_json) as Record<string, unknown>;
      if (typeof blockId !== "string" || typeof pick !== "number" || typeof score !== "number" || answers.has(blockId)) continue;
      answers.set(blockId, { blockId, pick, ...(shown === true ? { shown } : {}), score, at: row.created_at });
    }
    return [...answers.values()];
  };
  return [...topicIndex].flatMap(([topicId, topic]) => {
    const outline = liveOutline(db, topicId);
    if (!outline || outline.planId !== planId || outline.parts.length === 0 || outline.parts.some((part) => !part.itemId))
      return [];
    return [
      {
        id: outline.id,
        topic,
        origin: outline.origin,
        replaces: outline.replacesItemId,
        parts: outline.parts.map((part) => {
          const item = text.get(part.itemId) as {
            body_json: string;
            grounding: "sources" | "mixed" | "general" | null;
            engine_provider: string | null;
            model_id: string | null;
          };
          const body = JSON.parse(item.body_json) as {
            markdown?: string;
            passageIds?: string[];
            figures?: unknown;
            cacheKey?: string;
          };
          const figures = figureImages(body.figures);
          const answers = progress ? answersOf(part.itemId!) : [];
          return {
            id: part.id,
            kind: part.kind,
            title: part.title,
            about: part.about,
            minutes: part.minutes,
            summary: part.summary,
            wording: keyWording(body.cacheKey) ?? null,
            markdown: body.markdown ?? "",
            ...(Object.keys(figures).length ? { figures } : {}),
            passageIds: citationOrder(body.passageIds, linked.all(part.itemId) as string[]),
            grounding: item.grounding,
            provider: item.engine_provider,
            model: item.model_id,
            ...(progress && part.doneAt !== null ? { doneAt: part.doneAt } : {}),
            ...(answers.length ? { answers } : {}),
          };
        }),
      },
    ];
  });
}

/**
 * The maps that belong to the exam: those of its topics, its own, and of the maps made for its whole subject the ones
 * made from the exam's study material alone. What a map says comes from all it cites, so a subject's map that also cites
 * another exam's material, or a file the exam does not use, would show it to whoever gets the file. One with no sources
 * goes when the subject has no other exam it could be about. An imported exam has no subject, so a subject's map becomes
 * the exam's own (`wholeExam`). In the file the exam's maps travel on the topic that shares most of their passages (the
 * first when none does), where an older app shows them: an active topic, or a set-aside one when no other is left. What
 * the student asked for when a map was made stays out.
 */
function exportMaps(
  db: Database.Database,
  planId: string,
  topicIndex: Map<string, number>,
): NonNullable<PlanFile["maps"]> {
  const stored = db.prepare("SELECT source_id FROM passages WHERE id=?");
  const material = new Set(
    db.prepare("SELECT source_id FROM plan_sources WHERE plan_id=? AND role='material'").pluck().all(planId) as string[],
  );
  const exists = (id: string) => stored.get(id) !== undefined;
  const ofExam = (id: string) => {
    const passage = stored.get(id) as { source_id: string | null } | undefined;
    return passage?.source_id != null && material.has(passage.source_id);
  };
  const entry = (map: StoredMap) => {
    const cited = <T extends Pick<ConceptGraph, "nodes">>(part: T): T => ({
      ...part,
      nodes: part.nodes.map((node) => (node.sources ? { ...node, sources: node.sources.filter(exists) } : node)),
    });
    return {
      id: map.id,
      title: map.title,
      passageIds: map.passageIds.filter(exists),
      graph: {
        ...cited(shortHistory(map.graph)),
        undo: map.graph.undo ? cited(map.graph.undo) : null,
        ...(map.graph.redo ? { redo: cited(map.graph.redo) } : {}),
      },
      ...(map.provider ? { provider: map.provider } : {}),
      ...(map.model ? { model: map.model } : {}),
      ...(map.grounding ? { grounding: map.grounding } : {}),
    };
  };
  type Row = { id: string; topic_id: string | null; graph_json: string; grounding: string | null };
  const maps: NonNullable<PlanFile["maps"]> = (
    db.prepare("SELECT id,topic_id,graph_json,grounding FROM maps WHERE plan_id=? ORDER BY created_at,id").all(planId) as Row[]
  ).flatMap((row) => {
    // The map of a topic deleted since shows nowhere, here or in the imported exam.
    const topic = row.topic_id == null ? undefined : topicIndex.get(row.topic_id);
    if (topic === undefined) return [];
    return [{ id: row.id, topic, entries: parseCollection(row).maps.map(entry) }];
  });
  const exam = db
    .prepare(`SELECT id,topic_id,graph_json,grounding FROM maps WHERE plan_id=? AND ${EXAM_MAPS_ROW}`)
    .get(planId) as Row | undefined;
  const subject = db
    .prepare(
      `SELECT m.id,m.topic_id,m.graph_json,m.grounding,
         EXISTS (SELECT 1 FROM plans other WHERE other.subject_id=p.subject_id AND other.id<>p.id) AS shared
       FROM plans p JOIN maps m ON m.subject_id=p.subject_id AND m.plan_id IS NULL AND m.topic_id IS NULL WHERE p.id=?`,
    )
    .get(planId) as (Row & { shared: number }) | undefined;
  const topics = db
    .prepare("SELECT id, archived_at IS NOT NULL AS aside FROM topics WHERE plan_id=? ORDER BY position,id")
    .all(planId) as Array<{ id: string; aside: number }>;
  const active = topics.filter((topic) => !topic.aside);
  const hosts = (active.length ? active : topics).map(({ id }) => ({
    index: topicIndex.get(id)!,
    passages: new Set(db.prepare("SELECT passage_id FROM topic_passages WHERE topic_id=?").pluck().all(id) as string[]),
  }));
  const citedBy = ({ passageIds, graph }: StoredMap) => {
    const drawn = [...graph.nodes, ...(graph.undo?.nodes ?? []), ...(graph.redo?.nodes ?? [])];
    return [...new Set([...passageIds, ...drawn.flatMap((node) => node.sources ?? [])].filter(exists))];
  };
  // The exam's own maps go as its topics' do, whatever files it has now.
  const whole = [
    ...(exam ? parseCollection(exam).maps : []),
    ...(subject
      ? parseCollection(subject).maps.filter((map) => {
          const cited = citedBy(map);
          return cited.every(ofExam) && (subject.shared !== 1 || cited.length > 0);
        })
      : []),
  ];
  for (const map of whole) {
    const cited = citedBy(map);
    const shared = hosts.map((host) => cited.filter((id) => host.passages.has(id)).length);
    // Null for an exam with no topic at all: the importer reads the mark, not the place.
    const topic = hosts[shared.indexOf(Math.max(...shared))]?.index ?? null;
    // A topic keeps all its maps in one row, the only one its page reads.
    const row = maps.find((one) => one.topic === topic);
    const own = { ...entry(map), wholeExam: true as const };
    if (row) row.entries.push(own);
    else maps.push({ id: uuidv7(), topic, entries: [own] });
  }
  return maps;
}

function exportContent(
  db: Database.Database,
  planId: string,
  topicIndex: Map<string, number>,
  progress: boolean,
) {
  const lessons = exportLessons(db, planId, topicIndex, progress);
  const maps = exportMaps(db, planId, topicIndex);
  const passages = db
    .prepare(
      `${PASSAGE_ROWS} WHERE p.id IN (SELECT tp.passage_id FROM topic_passages tp JOIN topics t ON t.id=tp.topic_id WHERE t.plan_id=? UNION SELECT ip.passage_id FROM item_passages ip WHERE ip.item_id IN (SELECT id FROM items WHERE plan_id=? AND ${portableItems}) UNION SELECT passage_id FROM cards WHERE plan_id=? AND removed=0 AND passage_id IS NOT NULL) ORDER BY p.id`,
    )
    .all(planId, planId, progress ? 1 : 0, progress ? 1 : 0, planId) as PassageRow[];
  const citedIds = new Set<string>();
  function citations(value: unknown, key = "") {
    if (Array.isArray(value))
      return value.forEach((item) => citations(item, key));
    if (value && typeof value === "object")
      return Object.entries(value).forEach(([name, item]) =>
        citations(item, name),
      );
    if (
      typeof value === "string" &&
      ["sources", "sourceIds", "sourceId", "passageIds", "passageId"].includes(
        key,
      )
    )
      citedIds.add(value);
    if (typeof value === "string") {
      for (const match of value.matchAll(/:::exercise\{[^}\n]*\bid="(.*?)"/g))
        citedIds.add(match[1]!);
    }
  }
  for (const row of db
    .prepare(
      `SELECT body_json AS content FROM items WHERE plan_id=? AND ${portableItems}`,
    )
    .all(planId, progress ? 1 : 0, progress ? 1 : 0) as { content: string }[])
    citations(JSON.parse(row.content));
  citations(lessons);
  citations(maps);
  const citedExerciseIds = [...citedIds];
  // A generated exercise travels with the plan whose topic it was written for, whichever passages it cites now. Another
  // plan on the same book has its own, and their topic is not in this file. Book exercises go with the book.
  // One the Library's book didn't have when the exam's copy was merged with it (`bookSourceId`) goes with that book too,
  // while the exam uses it: in the file they are one book again.
  const exerciseRows = db
    .prepare(
      `SELECT e.*,COALESCE(sb.source_id,(SELECT source_id FROM plan_sources WHERE plan_id=? AND role='material' AND source_id=json_extract(e.locator_json,'$.bookSourceId'))) AS source_id FROM exercises e LEFT JOIN smartbooks sb ON sb.id=e.smartbook_id
       WHERE CASE WHEN e.smartbook_id IS NULL AND json_extract(e.locator_json,'$.kind')='generated'
         THEN json_extract(e.locator_json,'$.topicId') IN (SELECT id FROM topics WHERE plan_id=?)
         ELSE sb.source_id IN (SELECT source_id FROM plan_sources WHERE plan_id=?) OR e.passage_id IN (SELECT tp.passage_id FROM topic_passages tp JOIN topics t ON t.id=tp.topic_id WHERE t.plan_id=?) OR json_extract(e.locator_json,'$.planId')=? OR ? IN (SELECT value FROM json_each(e.locator_json,'$.alsoPlanIds')) OR e.id IN (${citedExerciseIds.map(() => "?").join(",") || "NULL"})
       END ORDER BY e.created_at,e.id`,
    )
    .all(planId, planId, planId, planId, planId, planId, ...citedExerciseIds) as {
    id: string;
    source_id: string | null;
    passage_id: string | null;
    prompt: string;
    answer: string | null;
    locator_json: string | null;
    grounding: "sources" | "mixed" | "general" | null;
  }[];
  const locatorPassages = (locator: unknown): string[] => {
    const ids = (locator as { passageIds?: unknown } | null)?.passageIds;
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
  };
  // Every passage an exercise names travels with it, so the importer can resolve its locator.
  for (const e of exerciseRows) {
    if (e.passage_id) citedIds.add(e.passage_id);
    for (const id of locatorPassages(e.locator_json ? JSON.parse(e.locator_json) : null)) citedIds.add(id);
  }
  const knownPassages = new Set(passages.map((p) => p.id));
  for (const id of citedIds) {
    if (knownPassages.has(id)) continue;
    const passage = db.prepare(`${PASSAGE_ROWS} WHERE p.id=?`).get(id) as PassageRow | undefined;
    if (passage) {
      passages.push(passage);
      knownPassages.add(id);
    }
  }
  passages.sort((a, b) => a.id.localeCompare(b.id));
  const documentIds = [
    ...new Set(passages.flatMap((p) => (p.document_id ? [p.document_id] : []))),
  ];
  const documents = documentIds.map((id) => portableDocument(db, id));
  const items = (
    db
      .prepare(`SELECT * FROM items WHERE plan_id=? AND ${portableItems} ORDER BY created_at,id`)
      .all(planId, progress ? 1 : 0, progress ? 1 : 0) as {
      id: string;
      topic_id: string | null;
      kind: "lesson" | "intro" | "diagnostic" | "quiz" | "simulation" | "review";
      body_json: string;
      grounding: "sources" | "mixed" | "general" | null;
      engine_provider: string | null;
      model_id: string | null;
    }[]
  ).map((row) => {
    const passageIds = (
      db
        .prepare(
          "SELECT ip.passage_id AS id FROM item_passages ip JOIN passages p ON p.id=ip.passage_id WHERE ip.item_id=? ORDER BY p.created_at,p.id",
        )
        .all(row.id) as { id: string }[]
    ).map((p) => p.id);
    const stored = JSON.parse(row.body_json) as { cacheKey?: string };
    let body = portableQuestionIds(row.id, cleanContent(stored));
    // Write the prose citation order from the linked passages, before import assigns fresh passage IDs. An older body
    // may have no order, an empty one or a repeated passage; the file always names each linked passage once.
    if ((row.kind === "lesson" || row.kind === "intro") && body && typeof body === "object" && !Array.isArray(body)) {
      const ordered = (body as { passageIds?: unknown }).passageIds;
      body = {
        ...body,
        passageIds: citationOrder(
          Array.isArray(ordered) ? ordered.filter((id): id is string => typeof id === "string") : undefined,
          passageIds,
        ),
        // An older app finds a lesson by its key and the passages in it, so the file has one that says nothing else.
        ...(row.kind === "lesson" ? { cacheKey: fileLessonKey(row.id, row.topic_id ?? planId, passageIds, stored.cacheKey) } : {}),
      };
    }
    return {
      id: row.id,
      topic:
        row.topic_id == null ? null : (topicIndex.get(row.topic_id) ?? null),
      kind: row.kind === "review" ? ("quiz" as const) : row.kind,
      body,
      passageIds,
      grounding: row.grounding,
      provider: row.engine_provider,
      model: row.model_id,
    };
  });
  const exercises = exerciseRows.map((e) => {
    const locator = e.locator_json ? (JSON.parse(e.locator_json) as unknown) : null;
    const named = locatorPassages(locator);
    return {
      id: e.id,
      sourceId: e.source_id,
      passageId: e.passage_id,
      prompt: e.prompt,
      answer: e.answer,
      // A passage deleted since (its hidden source went with a chat) cannot travel, so the locator stops naming it.
      locator:
        named.some((id) => !knownPassages.has(id)) && locator && typeof locator === "object"
          ? { ...locator, passageIds: named.filter((id) => knownPassages.has(id)) }
          : locator,
      grounding: e.grounding,
    };
  });
  return {
    passages: passages.map(portablePassage),
    documents,
    items,
    ...(lessons.length ? { lessons } : {}),
    exercises,
    maps,
  } as Pick<
    PlanFile,
    "passages" | "documents" | "items" | "lessons" | "exercises" | "maps"
  >;
}
function importPortablePlan(
  db: Database.Database,
  file: PlanFile,
  now: number,
  workspace: string,
  options: ImportOptions = {},
): string {
  file = {
    ...file,
    items: file.items?.map((item) => ({
      ...item,
      body: portableQuestionIds(item.id, item.body),
    })),
  };
  if (options.without?.includes("maps")) file = { ...file, maps: [] };
  if (options.without?.includes("exercises")) {
    // Nothing else refers to an exercise but the self-ratings in the progress, which have nothing left to rate.
    const left = new Set((file.exercises ?? []).flatMap((e) => (e.id ? [e.id] : [])));
    file = {
      ...file,
      exercises: [],
      progress: file.progress?.filter((e) => {
        const named = (e.payload as { exerciseId?: unknown } | null)?.exerciseId;
        return !(typeof named === "string" && left.has(named));
      }),
    };
  }
  // Older exports could carry another plan's generated exercises, written for a topic the file does not have. One that
  // the file names elsewhere stays, tied to this plan instead of the topic; the others are left out.
  const topicKeys = new Set(file.topics.flatMap((t) => (t.id ? [t.id] : [])));
  const strayed = (e: NonNullable<PlanFile["exercises"]>[number]) => {
    const locator = e.locator as { kind?: unknown; topicId?: unknown } | null;
    return (
      e.sourceId == null &&
      locator?.kind === "generated" &&
      typeof locator.topicId === "string" &&
      !topicKeys.has(locator.topicId)
    );
  };
  if (file.exercises?.some(strayed)) {
    const elsewhere = JSON.stringify([file.items, file.lessons, file.progress, file.maps, file.cards]);
    file = { ...file, exercises: file.exercises.filter((e) => !strayed(e) || elsewhere.includes(e.id)) };
  }
  const ids = new Map<string, string>();
  let sequence = 0;
  const allocate = (old: string | undefined) => {
    const value = uuidv7(now + sequence++);
    if (old) {
      if (ids.has(old)) throw new PlanFileError("duplicate-id");
      ids.set(old, value);
    }
    return value;
  };
  const ref = (old: string | null | undefined) => {
    if (old == null) return null;
    const id = ids.get(old);
    if (!id) throw new PlanFileError("bad-reference");
    return id;
  };
  const sourceKeys = new Set(
    (file.sources ?? []).flatMap((s) => (s.id ? [s.id] : [])),
  );
  const passageKeys = new Set((file.passages ?? []).map((p) => p.id));
  const documentKeys = new Set((file.documents ?? []).map((d) => d.id));
  function checkedRef(
    old: string | null | undefined,
    keys: Set<string>,
  ): string | null {
    if (old != null && !keys.has(old))
      throw new PlanFileError(
        keys === passageKeys ? "missing-passage" : keys === sourceKeys ? "missing-source" : "missing-document",
      );
    return ref(old);
  }
  const planId = allocate(file.id);
  const topicIds = file.topics.map((t) => allocate(t.id));
  const nodeIds = file.nodes.map((n) => allocate(n.id));
  const sourceIds = (file.sources ?? []).map((s) => allocate(s.id));
  const documentIds = (file.documents ?? []).map((d) => allocate(d.id));
  const passageIds = (file.passages ?? []).map((p) => allocate(p.id));
  const exerciseIds = inPart("exercises", file.exercises ?? [], (e) => allocate(e.id));
  const itemIds = (file.items ?? []).map((i) => allocate(i.id));
  const cardIds = file.cards.map((c) => allocate(c.id));
  // Gap state is optional. A file without `gaps` or `attempts` has no such IDs, so references to them are dropped
  // and the gaps are replayed from the answers; a file with them must name only rows it carries.
  const gapAware = file.gaps !== undefined;
  const attemptAware = file.attempts !== undefined;
  const gapIds = (file.gaps ?? []).map((g) => allocate(g.id));
  const attemptIds = (file.attempts ?? []).map((a) => allocate(a.id));
  const mapIds = inPart("maps", file.maps ?? [], (m) => allocate(m.id));
  const lessonIds = (file.lessons ?? []).map((lesson) => ({
    outline: allocate(lesson.id),
    parts: lesson.parts.map((part) => ({ part: allocate(part.id), item: allocate(undefined) })),
  }));
  const entryKeys = new Set<string>();
  for (const m of file.maps ?? []) {
    for (const entry of m.entries) {
      if (entryKeys.has(entry.id) || (ids.has(entry.id) && entry.id !== m.id))
        throw new PlanFileError("duplicate-id", "maps");
      entryKeys.add(entry.id);
      if (!ids.has(entry.id)) allocate(entry.id);
    }
  }
  for (const item of file.items ?? []) {
    const body = item.body as { questions?: { id?: string }[] };
    for (const q of body.questions ?? [])
      if (q.id && !ids.has(q.id)) allocate(q.id);
  }
  const embedded = new Map<number, Buffer>();
  (file.sources ?? []).forEach((source, i) => {
    if (source.data !== undefined) {
      if (!workspace) throw new PlanFileError("no-workspace");
      const bytes = decodeSource(source.data, source.bytes);
      if (
        source.sha &&
        sha256(bytes) !== source.sha
      )
        throw new PlanFileError("source-mismatch");
      embedded.set(i, bytes);
    }
  });
  // The original file's hash for each source: an embedded file's own bytes, otherwise what the file's source list says.
  // A document's own hash fields are never trusted, so a forged one cannot make an unrelated file look like the original.
  const originalSha = new Map<string, string | null>();
  (file.sources ?? []).forEach((s, i) => {
    const bytes = embedded.get(i);
    if (s.id) originalSha.set(s.id, bytes ? sha256(bytes) : s.sha);
  });
  function remap(value: unknown, key = ""): unknown {
    if (Array.isArray(value)) return value.map((item) => remap(item, key));
    if (value && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value)
          .filter(
            ([k]) =>
              !(k === "gapId" && !gapAware) && !(k === "attemptId" && !attemptAware),
          )
          .map(([k, item]) => [k, remap(item, k)]),
      );
    if (typeof value === "string") {
      if (key === "id" || key === "nodeId") return ids.get(value) ?? value;
      if (REFERENCE_KEYS.includes(key)) return ref(value);
      return value.replace(
        /(:::exercise\{[^}\n]*\bid=")(.*?)(")/g,
        (whole: string, start: string, id: string, end: string) =>
          ids.has(id) ? `${start}${ref(id)}${end}` : whole,
      );
    }
    return value;
  }
  // A saved lesson is found by its cache key, so an imported one gets a key of its own. A file from an older version
  // carries the sender's: only the passages it names are read from it, and none of it is stored.
  function lessonKey(item: NonNullable<PlanFile["items"]>[number], scopeId: string, linked: string[]): string {
    const carried = (item.body as { cacheKey?: string }).cacheKey;
    let passageIds = linked;
    if (carried !== undefined) {
      let named: unknown;
      try {
        named = (JSON.parse(carried) as { passageIds?: unknown } | null)?.passageIds;
      } catch {
        throw new PlanFileError("bad-body");
      }
      if (Array.isArray(named)) passageIds = named.map((id: unknown) => ref(String(id))!);
    }
    return fileLessonKey(ref(item.id)!, scopeId, passageIds, carried);
  }
  const mapGraph = (graph: ConceptGraph) => {
    validateGraph(graph);
    if (graph.undo)
      validateGraph({
        ...graph,
        nodes: graph.undo.nodes,
        edges: graph.undo.edges,
        undo: null,
      });
    if (graph.redo)
      validateGraph({
        ...graph,
        nodes: graph.redo.nodes,
        edges: graph.redo.edges,
        undo: null,
        redo: null,
      });
    const locals = new Map<string, string>();
    for (const node of [
      ...graph.nodes,
      ...(graph.undo?.nodes ?? []),
      ...(graph.redo?.nodes ?? []),
    ])
      if (!locals.has(node.id)) locals.set(node.id, uuidv7(now + sequence++));
    const part = (
      nodes: ConceptGraph["nodes"],
      edges: ConceptGraph["edges"],
    ) => ({
      nodes: nodes.map((n) => ({
        ...n,
        id: locals.get(n.id)!,
        parent: n.parent == null ? null : locals.get(n.parent)!,
        sources: n.sources?.map((id) => checkedRef(id, passageKeys)!),
      })),
      edges: edges.map((e) => ({
        ...e,
        from: locals.get(e.from)!,
        to: locals.get(e.to)!,
      })),
    });
    return {
      ...shortHistory(graph),
      ...part(graph.nodes, graph.edges),
      undo: graph.undo
        ? {
            ...part(graph.undo.nodes, graph.undo.edges),
            layout: graph.undo.layout,
          }
        : null,
      redo: graph.redo
        ? {
            ...part(graph.redo.nodes, graph.redo.edges),
            layout: graph.redo.layout,
          }
        : null,
    };
  };
  // Validate every reference and prepare content before writing database rows or blobs.
  const topics = file.topics.map((t) => ({
    ...t,
    tree: t.tree ? remap(t.tree) : null,
    passageIds: t.passageIds && listedOnce(t.passageIds).map((id) => checkedRef(id, passageKeys)!),
  }));
  const documentVersions = new Set<string>();
  const documents = (file.documents ?? []).map((d) => {
    const key = JSON.stringify([d.sourceId, d.version]);
    if (documentVersions.has(key)) throw new PlanFileError("duplicate-id");
    documentVersions.add(key);
    return {
      ...d,
      sourceId: checkedRef(d.sourceId, sourceKeys)!,
      tree: remap(d.tree),
    };
  });
  // Looked up once per passage, source and document, so the first entry with an ID wins as it did with `.find`.
  const firstById = <T extends { id?: string | undefined }>(rows: T[]) => {
    const byId = new Map<string, T>();
    for (const row of rows) if (row.id != null && !byId.has(row.id)) byId.set(row.id, row);
    return byId;
  };
  const sourcesById = firstById(file.sources ?? []);
  const documentsById = firstById(file.documents ?? []);
  const passages = (file.passages ?? []).map((p) => {
    if (sha256(p.text) !== p.textSha)
      throw new PlanFileError("passage-text");
    const source = p.sourceId == null ? undefined : sourcesById.get(p.sourceId);
    if (p.sourceSha && source?.sha !== p.sourceSha)
      throw new PlanFileError("source-mismatch");
    const document = p.documentId == null ? undefined : documentsById.get(p.documentId);
    if (
      document &&
      (document.sourceId !== p.sourceId || document.version !== p.version)
    )
      throw new PlanFileError("document-mismatch");
    return {
      ...p,
      sourceId: checkedRef(p.sourceId, sourceKeys),
      documentId: checkedRef(p.documentId, documentKeys),
    };
  });
  const exercises = inPart("exercises", file.exercises ?? [], (e) => {
    const { planId: _stale, alsoPlanIds: _others, bookSourceId: _book, ...locator } = (
      e.locator && typeof e.locator === "object" && !Array.isArray(e.locator)
        ? e.locator
        : {}
    ) as Record<string, unknown>;
    // A book exercise whose source was skipped has no smartbook row. Tie it to this plan so topicExercises still finds it by chapter.
    const detachedBook =
      e.sourceId == null &&
      locator.kind !== "generated" &&
      typeof locator.chapter === "number";
    if (strayed(e)) {
      // Another plan's exercise the file still names: tied to this plan, so deleting it removes the exercise, and
      // citing only the passages the file carries.
      const { topicId: _other, passageIds: named, ...rest } = locator;
      const known = Array.isArray(named) ? named.filter((id) => typeof id === "string" && passageKeys.has(id)) : [];
      return {
        ...e,
        sourceId: null,
        passageId: e.passageId != null && passageKeys.has(e.passageId) ? ref(e.passageId) : null,
        locator: { ...(remap({ ...rest, passageIds: known }) as object), planId },
      };
    }
    return {
      ...e,
      sourceId: checkedRef(e.sourceId, sourceKeys),
      passageId: checkedRef(e.passageId, passageKeys),
      locator: {
        ...(remap(locator) as object),
        ...(detachedBook ? { planId } : {}),
      },
    };
  });
  const items = (file.items ?? []).map((i) => {
    const passageIds = listedOnce(i.passageIds).map((id) => checkedRef(id, passageKeys)!);
    let body = remap(cleanContent(i.body));
    // An older file may carry an empty or repeated citation order; the order names each linked passage once.
    if ((i.kind === "lesson" || i.kind === "intro") && Array.isArray((body as { passageIds?: unknown }).passageIds))
      body = { ...(body as object), passageIds: citationOrder((body as { passageIds: string[] }).passageIds, passageIds) };
    const topicId = topicRef(topicIds, i.topic);
    if (i.kind === "lesson") body = { ...(body as object), cacheKey: lessonKey(i, topicId ?? planId, passageIds) };
    return { ...i, topicId, body, passageIds };
  });
  const lessons = (file.lessons ?? []).map((lesson, l) => {
    const topicId = topicRef(topicIds, lesson.topic)!;
    const old = lesson.replaces == null ? undefined : file.items?.find((item) => item.id === lesson.replaces);
    if (lesson.replaces != null && (old?.kind !== "lesson" || old.topic !== lesson.topic))
      throw new PlanFileError("bad-reference");
    return {
      ...lesson,
      id: lessonIds[l]!.outline,
      topicId,
      replaces: ref(lesson.replaces),
      parts: lesson.parts.map((part, p) => {
        const made = lessonIds[l]!.parts[p]!;
        const cited = listedOnce(part.passageIds).map((id) => checkedRef(id, passageKeys)!);
        return {
          ...part,
          id: made.part,
          itemId: made.item,
          passageIds: cited,
          doneAt: part.doneAt === undefined ? null : Math.min(part.doneAt, now),
          answers: (part.answers ?? []).map((answer) => ({ ...answer, at: Math.min(answer.at, now) })),
          body: {
            // The part's own key, naming the level its text is at and nothing of the exporter's profile.
            cacheKey: cacheKey({
              kind: "lesson",
              scopeId: made.part,
              passageIds: cited,
              promptVersion: `plan-file|${part.wording ?? ""}`,
            }),
            markdown: remap(part.markdown) as string,
            passageIds: cited,
            ...(part.figures ? { figures: part.figures } : {}),
            summary: part.summary,
          },
        };
      }),
    };
  });
  const cards = file.cards.map((c) => ({
    ...c,
    topicId: topicRef(topicIds, c.topic),
    passageId: checkedRef(c.passageId, passageKeys),
  }));
  const maps = inPart("maps", file.maps ?? [], (m) => ({
    ...m,
    topicId: topicRef(topicIds, m.topic),
    entries: m.entries.map((e) => ({
      ...e,
      id: ref(e.id)!,
      passageIds: e.passageIds.map((id) => checkedRef(id, passageKeys)!),
      graph: mapGraph(e.graph),
    })),
  }));
  file.nodes.forEach((n) => topicRef(topicIds, n.topic));
  // Gap state: every reference is checked here, before anything is written.
  if (!gapAware && (file.gapAnswers?.length || file.gapItems?.length))
    throw new PlanFileError("bad-progress");
  const gapRows = file.gaps ?? [];
  const gapByOld = new Map(gapRows.map((g) => [g.id, g]));
  const attemptRows = file.attempts ?? [];
  const attemptByOld = new Map(attemptRows.map((a) => [a.id, a]));
  const questionsOfItem = new Map(
    (file.items ?? []).map((item) => [
      item.id,
      new Set(
        ((item.body as { questions?: Array<{ id?: string }> }).questions ?? []).flatMap((q) =>
          q.id ? [q.id] : [],
        ),
      ),
    ]),
  );
  // Linear: each gap is validated once, and a chain is followed with an explicit path instead of recursion. A gap on
  // the current path that is reached again is a loop; a gap already finished is known to end well.
  const finished = new Set<(typeof gapRows)[number]>();
  for (const start of gapRows) {
    const path = new Set<(typeof gapRows)[number]>();
    for (let g: (typeof gapRows)[number] | undefined = start; g && !finished.has(g); ) {
      if (path.has(g)) throw new PlanFileError("bad-progress");
      path.add(g);
      topicRef(topicIds, g.topic);
      if (g.closedAt != null && g.closedAt < g.openedAt) throw new PlanFileError("bad-progress");
      if (g.mergedInto == null) break;
      const into = gapByOld.get(g.mergedInto);
      // A gap is absorbed only once it is closed, by another gap of the same topic.
      if (!into || into === g || g.closedAt == null || into.topic !== g.topic)
        throw new PlanFileError("bad-progress");
      g = into;
    }
    path.forEach((g) => finished.add(g));
  }
  const itemKind = new Map((file.items ?? []).map((item) => [item.id, item.kind]));
  for (const a of attemptRows) {
    // An attempt may have lost its quiz (item null); one that names an item names a quiz, diagnostic or simulation.
    if (a.item != null && !["quiz", "diagnostic", "simulation"].includes(itemKind.get(a.item) ?? ""))
      throw new PlanFileError("bad-progress");
    if (a.submittedAt < a.startedAt) throw new PlanFileError("bad-progress");
  }
  const once = new Set<string>();
  for (const link of file.gapAnswers ?? []) {
    const attempt = attemptByOld.get(link.attempt);
    const key = JSON.stringify([link.gap, link.attempt, link.question]);
    if (
      !gapByOld.has(link.gap) ||
      !attempt?.item ||
      !questionsOfItem.get(attempt.item)?.has(link.question) ||
      once.has(key)
    )
      throw new PlanFileError("bad-progress");
    once.add(key);
  }
  for (const link of file.gapItems ?? []) {
    const key = JSON.stringify([link.gap, link.item]);
    // A drill is a quiz or diagnostic; a lesson or simulation is not a gap drill.
    if (
      !gapByOld.has(link.gap) ||
      !["quiz", "diagnostic"].includes(itemKind.get(link.item) ?? "") ||
      once.has(key)
    )
      throw new PlanFileError("bad-progress");
    once.add(key);
  }
  const opened = new Set<string>();
  const closed = new Set<string>();
  const progress = (file.progress ?? []).flatMap((e) => {
    let payload: unknown = e.payload;
    if (isGapEvent(e.kind)) {
      // Without gap rows the replay writes these events itself, once, with the new IDs.
      if (!gapAware) return [];
      const record = (payload ?? {}) as { gapId?: unknown; into?: unknown; reason?: unknown; origin?: unknown };
      const old = typeof record.gapId === "string" ? record.gapId : "";
      const gap = gapByOld.get(old);
      const seen = e.kind === "gap_opened" ? opened : closed;
      // The event must say what the row says: same gap, topic and time, written once.
      if (!gap || seen.has(old) || e.topic !== gap.topic) throw new PlanFileError("bad-progress");
      seen.add(old);
      if (e.kind === "gap_opened") {
        if (record.into !== undefined || e.at !== gap.openedAt || (record.origin ?? gap.origin) !== gap.origin)
          throw new PlanFileError("bad-progress");
        payload = { gapId: ref(old), origin: gap.origin };
      } else {
        const merged = record.reason === "merged";
        if (
          gap.closedAt == null ||
          e.at !== gap.closedAt ||
          (merged
            ? gap.mergedInto == null || record.into !== gap.mergedInto
            : (record.reason !== "answers" && record.reason !== "flag") ||
              record.into !== undefined ||
              gap.mergedInto != null)
        )
          throw new PlanFileError("bad-progress");
        payload = {
          gapId: ref(old),
          reason: record.reason,
          ...(gap.mergedInto != null ? { into: ref(gap.mergedInto) } : {}),
        };
      }
      return [{ ...e, topicId: topicRef(topicIds, e.topic), itemId: null, payload }];
    }
    payload = remap(importedPayload(e.kind, payload, nodeIds));
    const itemId = e.item == null ? null : (itemIds[e.item] ?? null);
    // Only a lesson or introduction has quick checks to answer.
    if (e.item != null && !["lesson", "intro"].includes(file.items?.[e.item]?.kind ?? ""))
      throw new PlanFileError("bad-progress");
    return [{ ...e, topicId: topicRef(topicIds, e.topic), itemId, payload }];
  });
  // A file with gap rows carries exactly one opened event per gap and one closed event per closed gap.
  for (const g of gapRows)
    if (!opened.has(g.id) || (g.closedAt != null && !closed.has(g.id))) throw new PlanFileError("bad-progress");
  if (options.check) return planId;
  const embeddedShas = [...embedded.values()].map((bytes) => sha256(bytes));
  const unread = sourceIds.filter((_, i) => embedded.has(i) && !file.sources![i]!.wholeText);
  undoingNewBlobs(workspace, embeddedShas, db.transaction(() => {
    db.prepare(
      "INSERT INTO plans(id,title,status,content_language,exam_at,target,style,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)",
    ).run(
      planId,
      file.title.slice(0, PLAN_TITLE_MAX),
      // PLAN-11: a plan whose active topics are all general knowledge stays a draft after import.
      file.topics.some((t) => !t.archived) &&
        file.topics.every((t) => t.archived || t.grounding === "general")
        ? "draft"
        : "ready",
      file.language ?? null,
      null,
      file.target ?? 0.75,
      file.style ?? "decide",
      now,
      now,
    );
    saveSessions(db, planId, fileSessions(file), now);
    markPlanImported(db, planId, now, {
      ...(file.author ? { author: file.author } : {}),
      ...(file.createdAt != null ? { exportedAt: file.createdAt } : {}),
      ...(file.id ? { fileId: file.id } : {}),
    });
    snapshotPlanEducation(db, planId, file.educationLevel, now);
    topics.forEach((t, i) => {
      db.prepare(
        "INSERT INTO topics(id,plan_id,title,position,tree_json,grounding,archived_at,created_at) VALUES(?,?,?,?,?,?,?,?)",
      ).run(
        topicIds[i],
        planId,
        t.title,
        t.position,
        t.tree ? JSON.stringify(t.tree) : null,
        t.grounding ?? null,
        t.archived ? now : null,
        now,
      );
    });
    const exerciseSources = new Set(exercises.map((e) => e.sourceId));
    const documentBySource = new Map<string, (typeof documents)[number]>();
    // The latest reading, which is the one the reader and the chapter lists use.
    for (const d of documents)
      if (d.version > (documentBySource.get(d.sourceId)?.version ?? -1)) documentBySource.set(d.sourceId, d);
    const sourceIndex = new Map<string, number>();
    (file.sources ?? []).forEach((s, i) => {
      if (s.id != null && !sourceIndex.has(s.id)) sourceIndex.set(s.id, i);
    });
    (file.sources ?? []).forEach((s, i) => {
      const bytes = embedded.get(i);
      const sha = bytes
        ? putBlob(workspace, bytes, s.mime ?? "application/octet-stream", "bin")
        : null;
      db.prepare(
        "INSERT INTO sources(id,kind,title,blob_sha,mime,status,library,created_at,updated_at) VALUES(?,?,?,?,?,'ready',0,?,?)",
      ).run(
        sourceIds[i],
        bytes ? (s.kind ?? "file") : "excerpt",
        s.title,
        sha,
        s.mime ?? null,
        now,
        now,
      );
      db.prepare("INSERT INTO plan_sources(plan_id,source_id) VALUES(?,?)").run(
        planId,
        sourceIds[i],
      );
      // The student can add the file later, and passing the exam on tells the next one which file it is.
      if (!bytes)
        rememberExpectedFile(db, sourceIds[i]!, { sha: s.sha, kind: s.kind ?? null, bytes: s.bytes, mime: s.mime ?? null });
      const hasExercise = exerciseSources.has(sourceIds[i]!);
      if (hasExercise || s.kind === "smartbook")
        db.prepare(
          "INSERT INTO smartbooks(id,source_id,meta_json,created_at) VALUES(?,?,?,?)",
        ).run(
          uuidv7(now + sequence++),
          sourceIds[i],
          JSON.stringify({
            title: s.title,
            chapters: bytes
              ? ((
                  documentBySource.get(sourceIds[i]!)?.tree as
                    { chapters?: unknown[] } | undefined
                )?.chapters ?? [])
              : [],
          }),
          now,
        );
    });
    documents.forEach((d, i) => {
      const original = (file.documents ?? [])[i]!.sourceId;
      const { blobSha: _forged, wholeText: _claimed, ...tree } = d.tree as Record<string, unknown>;
      const source = (file.sources ?? [])[sourceIndex.get(original) ?? -1];
      db.prepare(
        "INSERT INTO source_documents(id,source_id,version,tree_json,created_at) VALUES(?,?,?,?,?)",
      ).run(
        documentIds[i],
        d.sourceId,
        d.version,
        JSON.stringify({
          ...tree,
          sourceSha: originalSha.get(original) ?? null,
          ...(source?.wholeText && documentBySource.get(d.sourceId) === d ? { wholeText: true } : {}),
          kind: embedded.has(sourceIndex.get(original) ?? -1)
            ? (file.sources ?? [])[sourceIndex.get(original)!]?.kind
            : "excerpt",
        }),
        now,
      );
    });
    passages.forEach((p, i) =>
      db
        .prepare(
          "INSERT INTO passages(id,source_id,document_id,version,text,locator_json,section_path,char_start,char_end,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
        )
        .run(
          passageIds[i],
          p.sourceId,
          p.documentId,
          p.version,
          p.text,
          // A passage with no place has NULL here: the readers take a stored value for an object.
          p.locator && typeof p.locator === "object" && !Array.isArray(p.locator) ? JSON.stringify(p.locator) : null,
          p.section,
          p.charStart,
          p.charEnd,
          now,
        ),
    );
    topics.forEach((t, i) =>
      t.passageIds?.forEach((id) =>
        db
          .prepare(
            "INSERT INTO topic_passages(topic_id,passage_id) VALUES(?,?)",
          )
          .run(topicIds[i], id),
      ),
    );
    file.nodes.forEach((n, i) =>
      db
        .prepare(
          "INSERT INTO path_nodes(id,plan_id,topic_id,kind,position,title,created_at) VALUES(?,?,?,?,?,?,?)",
        )
        .run(
          nodeIds[i],
          planId,
          topicRef(topicIds, n.topic),
          n.kind,
          n.position,
          n.title,
          now,
        ),
    );
    exercises.forEach((e, i) => {
      const book = e.sourceId
        ? (db
            .prepare("SELECT id FROM smartbooks WHERE source_id=?")
            .get(e.sourceId) as { id: string } | undefined)
        : undefined;
      db.prepare(
        "INSERT INTO exercises(id,smartbook_id,passage_id,prompt,answer,locator_json,grounding,created_at) VALUES(?,?,?,?,?,?,?,?)",
      ).run(
        exerciseIds[i],
        book?.id ?? null,
        e.passageId,
        e.prompt,
        e.answer,
        JSON.stringify(e.locator),
        e.grounding,
        now,
      );
    });
    items.forEach((item, i) => {
      db.prepare(
        "INSERT INTO items(id,plan_id,topic_id,kind,body_json,engine_provider,model_id,grounding,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
      ).run(
        itemIds[i],
        planId,
        item.topicId,
        item.kind,
        JSON.stringify(item.body),
        item.provider,
        item.model,
        item.grounding,
        now,
      );
      item.passageIds.forEach((id) =>
        db
          .prepare("INSERT INTO item_passages(item_id,passage_id) VALUES(?,?)")
          .run(itemIds[i], id),
      );
    });
    for (const lesson of lessons) {
      const cited = lesson.parts.flatMap((part) => part.passageIds);
      // No level is chosen on the outline: each part keeps the level it came at, and none is written again on opening.
      db.prepare(
        "INSERT INTO lesson_outlines(id,plan_id,topic_id,passage_key,origin,replaces_item_id,grounding,created_at) VALUES(?,?,?,?,?,?,?,?)",
      ).run(
        lesson.id,
        planId,
        lesson.topicId,
        passageKey([...new Set(cited)]),
        lesson.origin,
        lesson.replaces,
        cited.length ? "sources" : "general",
        now,
      );
      lesson.parts.forEach((part, index) => {
        db.prepare(
          "INSERT INTO items(id,plan_id,topic_id,kind,body_json,engine_provider,model_id,prompt_template,grounding,created_at) VALUES(?,?,?,'lesson',?,?,?,'lesson.part',?,?)",
        ).run(part.itemId, planId, lesson.topicId, JSON.stringify(part.body), part.provider, part.model, part.grounding, now);
        for (const id of part.passageIds)
          db.prepare("INSERT INTO item_passages(item_id,passage_id) VALUES(?,?)").run(part.itemId, id);
        db.prepare(
          "INSERT INTO lesson_parts(id,outline_id,position,kind,title,about,passage_ids_json,minutes,item_id,summary,done_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
        ).run(
          part.id,
          lesson.id,
          index + 1,
          part.kind,
          part.title,
          part.about,
          JSON.stringify(part.passageIds),
          part.minutes,
          part.itemId,
          part.summary,
          part.doneAt,
        );
        for (const { at, ...answer } of part.answers)
          db.prepare(
            "INSERT INTO learning_events(id,kind,plan_id,topic_id,item_id,payload_json,created_at) VALUES(?,'answer_given',?,?,?,?,?)",
          ).run(
            uuidv7(now + sequence++),
            planId,
            lesson.topicId,
            part.itemId,
            JSON.stringify({ ...answer, evidenceKind: "check" }),
            at,
          );
      });
    }
    gapRows.forEach((g, i) =>
      db
        .prepare(
          "INSERT INTO gaps(id,plan_id,topic_id,opened_at,closed_at,origin,misconception,severity,comparison) VALUES(?,?,?,?,?,?,?,?,?)",
        )
        .run(
          gapIds[i],
          planId,
          topicRef(topicIds, g.topic),
          g.openedAt,
          g.closedAt,
          g.origin,
          g.misconception,
          g.severity,
          g.comparison,
        ),
    );
    gapRows.forEach((g, i) => {
      if (g.mergedInto != null)
        db.prepare("UPDATE gaps SET merged_into=? WHERE id=?").run(ref(g.mergedInto), gapIds[i]);
    });
    attemptRows.forEach((a, i) =>
      db
        .prepare(
          "INSERT INTO attempts(id,plan_id,item_id,started_at,submitted_at) VALUES(?,?,?,?,?)",
        )
        .run(attemptIds[i], planId, ref(a.item), a.startedAt, a.submittedAt),
    );
    for (const link of file.gapAnswers ?? [])
      db.prepare(
        "INSERT INTO gap_answers(gap_id,attempt_id,question_id) VALUES(?,?,?)",
      ).run(ref(link.gap), ref(link.attempt), ref(link.question));
    for (const link of file.gapItems ?? [])
      db.prepare("INSERT INTO gap_items(gap_id,item_id) VALUES(?,?)").run(
        ref(link.gap),
        ref(link.item),
      );
    cards.forEach((c, i) => {
      db.prepare(
        "INSERT INTO cards(id,plan_id,topic_id,front,back,passage_id,grounding,suspended,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
      ).run(
        cardIds[i],
        planId,
        c.topicId,
        c.front,
        c.back,
        c.passageId,
        c.grounding ?? (c.passageId ? "sources" : "general"),
        c.suspended ? 1 : 0,
        now,
      );
      if (c.schedule) {
        const filed = filedReview(c.schedule, now);
        db.prepare(
          "INSERT INTO card_reviews(id,card_id,rating,state_json,reviewed_at) VALUES(?,?,?,?,?)",
        ).run(
          uuidv7(now + sequence++),
          cardIds[i],
          c.schedule.rating,
          JSON.stringify(filed.state),
          filed.at,
        );
      }
    });
    // The exam's own maps share one row, without a topic; each topic keeps the rest of its own.
    const rows = [
      ...maps.map((m, i) => ({ id: mapIds[i]!, topicId: m.topicId, exam: false, entries: m.entries.filter((e) => !e.wholeExam) })),
      { id: uuidv7(now + sequence++), topicId: null, exam: true, entries: maps.flatMap((m) => m.entries.filter((e) => e.wholeExam)) },
    ];
    for (const row of rows) {
      if (!row.entries.length) continue;
      const entries = row.entries.map(({ wholeExam: _placed, ...entry }) => entry);
      db.prepare("INSERT INTO maps(id,plan_id,topic_id,graph_json,grounding,created_at) VALUES(?,?,?,?,?,?)").run(
        row.id,
        planId,
        row.topicId,
        JSON.stringify({ version: 1, ...(row.exam ? { exam: true } : {}), maps: entries }),
        entries.some((e) => e.passageIds.length) ? "sources" : "general",
        now,
      );
    }
    progress.forEach((event) =>
      db
        .prepare(
          "INSERT INTO learning_events(id,kind,plan_id,topic_id,item_id,payload_json,created_at) VALUES(?,?,?,?,?,?,?)",
        )
        .run(
          uuidv7(now + sequence++),
          event.kind,
          planId,
          event.topicId,
          event.itemId,
          JSON.stringify(event.payload),
          // Undoing a rating finds its event by the review's time, which a future review takes from the import.
          event.kind === "card_rated" ? Math.min(event.at, now) : event.at,
        ),
    );
  }));
  if (unread.length) options.onUnread?.(unread);
  return planId;
}
