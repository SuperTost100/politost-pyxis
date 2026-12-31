import { planOrigin, topicContent, topicTree } from "./views";
import { addSubject, SUBJECT_IN_USE } from "./subjects";
import { planEducation } from "./education";
import type Database from "better-sqlite3";
import { uuidv7 } from "../../shared/ids";
import { reachableTarget } from "../../shared/plan-file";
import { daysBetween, startOfDay } from "../../shared/local-day";
import { pathNext, topicSuggestion, type Stage, type Suggestion, type TopicStatus } from "./path";
import { finishedLessons, gradedActivities, readSteps } from "./steps";
import { nextPart, outlineProgress, type NextPart } from "../study/partProgress";
import { countDueCards } from "../study/cards";
import { gapSeverity, OPEN_GAPS_WHERE, planMastery, syncGaps, topicPassageCounts, weightedPlanMastery } from "./progress";
import { lastPageReader, smartbookChapters } from "../sources/smartbook";
import { latestDocument } from "../sources/documents";
import { sectionCount } from "../sources/details";
import { libraryState, sharedFiles } from "../sources/shared";
import type { ExamSessionInput } from "../../shared/exam-sessions";
import { hasSessions, readSessions, saveSessions, sessionsFromInput, syncExamDates } from "./sessions";

export type BuildTopic = {
  title: string;
  summary: string;
  subtopics: string[];
  passageIds: string[];
  provider?: string;
  model?: string;
};

export type DraftTopic = {
  title: string;
  summary?: string;
  subtopics?: string[];
};

/** The edited tree from the guided flow, used only when the plan has no material. */
export function draftTree(input: {
  sourceIds: string[];
  draftTopics?: DraftTopic[];
}): BuildTopic[] | undefined {
  if (input.sourceIds.length || !input.draftTopics?.length) return undefined;
  return input.draftTopics.map((topic) => ({
    title: topic.title,
    summary: topic.summary ?? "",
    subtopics: topic.subtopics ?? [],
    passageIds: [],
  }));
}

export type CreatedPlan = {
  planId: string;
  topics: number;
  pathNodes: number;
};

export function createPlan(
  db: Database.Database,
  input: {
    title: string;
    sourceIds: string[];
    examAt?: number | null;
    /** The exam sessions; replaces examAt when present. */
    sessions?: ExamSessionInput[];
    target?: number;
    language?: string;
    style?: "read" | "practice" | "decide";
    subject?: string;
    topicTitles?: string[];
    draftTopics?: DraftTopic[];
    signal?: AbortSignal;
    buildId?: string;
    tree?: BuildTopic[];
  },
  now = Date.now(),
): CreatedPlan {
  const planId = input.buildId ?? uuidv7(now);
  const insertTopic = db.prepare(
    `INSERT INTO topics (id, plan_id, title, position, created_at) VALUES (?, ?, ?, ?, ?)`,
  );
  const linkPassage = db.prepare(
    `INSERT INTO topic_passages (topic_id, passage_id)
     SELECT ?, id FROM passages
     WHERE source_id = ? AND json_extract(locator_json, '$.chapter') = ?`,
  );
  const linkAll = db.prepare(
    `INSERT INTO topic_passages (topic_id, passage_id)
     SELECT ?, id FROM passages WHERE source_id = ?`,
  );
  const insertNode = db.prepare(
    `INSERT INTO path_nodes (id, plan_id, topic_id, kind, position, title, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  let topics = 0;
  let pathNodes = 0;
  const topicIds: string[] = [];

  const run = db.transaction(() => {
    if (input.signal?.aborted) throw new DOMException("aborted", "AbortError");
    const subjectName = input.subject?.trim() ?? "";
    let subjectId: string | null = null;
    if (subjectName) {
      subjectId = addSubject(db, subjectName).id;
    }
    db.prepare(
      `INSERT INTO plans (id, title, status, subject_id, content_language, exam_at, target, style, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET status = excluded.status, updated_at = excluded.updated_at`,
    ).run(
      planId,
      input.title,
      input.sourceIds.length === 0 ? "draft" : "ready",
      subjectId,
      input.language ?? null,
      input.examAt ?? null,
      input.target ?? 0.75,
      input.style ?? "decide",
      now,
      now,
    );
    // A build job saved the sessions when it queued the plan; a plan made directly saves them here.
    if (!hasSessions(db, planId)) saveSessions(db, planId, sessionsFromInput(input), now);
    // ASK-09: the plan keeps the level the profile had when it was made; a build job already stored it.
    planEducation(db, planId, now);
    const tree = input.tree ?? draftTree(input);
    if (tree) {
      for (const sourceId of input.sourceIds)
        db.prepare(
          "INSERT OR IGNORE INTO plan_sources (plan_id, source_id) VALUES (?, ?)",
        ).run(planId, sourceId);
      for (const topic of tree) {
        const topicId = uuidv7(now + topics + 1);
        insertTopic.run(topicId, planId, topic.title, topics, now);
        db.prepare(
          "UPDATE topics SET tree_json = ?, engine_provider = ?, model_id = ?, model_source = ?, grounding = ? WHERE id = ?",
        ).run(
          JSON.stringify({
            summary: topic.summary,
            subtopics: topic.subtopics,
          }),
          topic.provider ?? null,
          topic.model ?? null,
          topic.model ? "reported" : null,
          topic.passageIds.length ? "sources" : "general",
          topicId,
        );
        const link = db.prepare(
          "INSERT OR IGNORE INTO topic_passages (topic_id, passage_id) VALUES (?, ?)",
        );
        for (const passageId of topic.passageIds) link.run(topicId, passageId);
        topicIds.push(topicId);
        topics += 1;
      }
    } else
      for (const [sourceIndex, sourceId] of input.sourceIds.entries()) {
        const before = topicIds.length;
        db.prepare(
          `INSERT INTO plan_sources (plan_id, source_id) VALUES (?, ?)`,
        ).run(planId, sourceId);
        const chapters = smartbookChapters(db, sourceId);
        if (input.signal?.aborted)
          throw new DOMException("aborted", "AbortError");
        if (chapters.length === 0) {
          const sections = db
            .prepare(
              `SELECT DISTINCT section_path AS section FROM passages
             WHERE source_id = ? AND section_path IS NOT NULL AND TRIM(section_path) != ''
             ORDER BY section_path`,
            )
            .all(sourceId) as Array<{ section: string }>;
          if (sections.length > 0) {
            const linkSection = db.prepare(
              `INSERT INTO topic_passages (topic_id, passage_id)
             SELECT ?, id FROM passages WHERE source_id = ? AND section_path = ?`,
            );
            for (const section of sections) {
              const topicId = uuidv7(now + topics + 1);
              insertTopic.run(topicId, planId, section.section, topics, now);
              linkSection.run(topicId, sourceId, section.section);
              topicIds.push(topicId);
              topics += 1;
            }
          } else {
            const source = db
              .prepare(`SELECT title FROM sources WHERE id = ?`)
              .get(sourceId) as { title: string } | undefined;
            const topicId = uuidv7(now + topics + 1);
            insertTopic.run(
              topicId,
              planId,
              source?.title ?? input.title,
              topics,
              now,
            );
            linkAll.run(topicId, sourceId);
            topicIds.push(topicId);
            topics += 1;
          }
        } else {
          for (const chapter of chapters) {
            const topicId = uuidv7(now + topics + 1);
            insertTopic.run(
              topicId,
              planId,
              chapter.title,
              topics,
              now,
            );
            linkPassage.run(topicId, sourceId, chapter.number);
            topicIds.push(topicId);
            topics += 1;
          }
        }
        const override = input.topicTitles?.[sourceIndex]?.trim();
        if (override && topicIds.length === before + 1) {
          const topicId = topicIds[before];
          if (topicId)
            db.prepare(`UPDATE topics SET title = ? WHERE id = ?`).run(
              override,
              topicId,
            );
        }
      }
    const titles = new Map(
      (
        db
          .prepare(`SELECT id, title FROM topics WHERE plan_id = ?`)
          .all(planId) as Array<{
          id: string;
          title: string;
        }>
      ).map((row) => [row.id, row.title]),
    );
    const sequence: Array<{
      stage: Stage;
      topicId: string | null;
      title: string;
    }> = [
      { stage: "intro", topicId: null, title: input.title },
      { stage: "diagnostic", topicId: null, title: input.title },
    ];
    for (const topicId of topicIds) {
      const title = titles.get(topicId) ?? input.title;
      const middle =
        input.style === "practice"
          ? (["practice", "learn", "cards", "gaps"] as const)
          : (["learn", "practice", "cards", "gaps"] as const);
      for (const stage of middle) {
        sequence.push({ stage, topicId, title });
      }
    }
    sequence.push(
      { stage: "simulation", topicId: null, title: input.title },
      { stage: "final", topicId: null, title: input.title },
    );
    sequence.forEach((node, index) => {
      insertNode.run(
        uuidv7(now + 1000 + index),
        planId,
        node.topicId,
        node.stage,
        index,
        node.title,
        now,
      );
      pathNodes += 1;
    });
  });
  run();
  return { planId, topics, pathNodes };
}

export function deletePlan(db: Database.Database, planId: string): void {
  const info = db.prepare(`DELETE FROM plans WHERE id = ?`).run(planId);
  if (info.changes === 0) throw new Error("plan-missing");
}

export function readPlan(db: Database.Database, planId: string, now = Date.now()) {
  syncExamDates(db, now, planId);
  const plan = db
    .prepare(
      `SELECT p.id, p.title, p.status, p.target, p.exam_at AS examAt, p.archived_at AS archivedAt, p.content_language AS contentLanguage, s.name AS subject FROM plans p LEFT JOIN subjects s ON s.id=p.subject_id WHERE p.id = ?`,
    )
    .get(planId) as
    | {
        id: string;
        title: string;
        status: string;
        target: number;
        examAt: number | null;
        archivedAt: number | null;
        contentLanguage: string | null;
        subject: string | null;
      }
    | undefined;
  if (!plan) return null;
  const topics = db
    .prepare(
      `SELECT id, title, position, tree_json, grounding FROM topics WHERE plan_id = ? AND archived_at IS NULL ORDER BY position`,
    )
    .all(planId) as Array<{
    id: string;
    title: string;
    position: number;
    tree_json: string | null;
    grounding: "sources" | "mixed" | "general" | null;
  }>;
  const finished = finishedLessons(db, planId);
  const lastPage = lastPageReader(db);
  const shared = sharedFiles(db);
  const inLibrary = libraryState(db, planId);
  const topicViews = topics.map(({ tree_json, ...topic }) => ({
    ...topic,
    ...topicContent(db, planId, topic.id),
    lessons: finished.filter((lesson) => lesson.topicId === topic.id).length,
    ...topicTree(tree_json),
  }));
  return {
    ...plan,
    sessions: readSessions(db, planId),
    ...planOrigin(db, planId),
    topics: topicViews,
    steps: readSteps(db, planId),
    // The sections are the figure the Library and the source panel show, not a count of passages.
    sources: (
      db
        .prepare(
          `SELECT s.id, s.title, s.kind, s.status, s.created_at AS addedAt, ${latestDocument("s.id")} AS documentId
       FROM sources s
       JOIN plan_sources ps ON ps.source_id = s.id
       WHERE ps.plan_id = ? AND ps.role = 'material'
       ORDER BY s.title`,
        )
        .all(planId) as Array<{
        id: string;
        title: string;
        kind: string;
        status: string;
        addedAt: number;
        documentId: string | null;
      }>
    ).map(({ documentId, ...source }) => ({
      ...source,
      sections: documentId ? sectionCount(db, documentId) : 0,
      pages: documentId ? lastPage(documentId) : null,
      shared: shared.get(source.id) ?? null,
      ...inLibrary(source.id),
    })),
  };
}

export function daysUntil(examAt: number, now: number): number {
  return daysBetween(now, examAt);
}

export function listPlans(db: Database.Database, now = Date.now()) {
  syncExamDates(db, now);
  const rows = db
    .prepare(
      `SELECT p.id, p.title, p.status, p.exam_at, p.target, p.archived_at IS NOT NULL AS archived, s.name AS subject,
       EXISTS(SELECT 1 FROM settings x WHERE x.key = 'plan-import:' || p.id) AS imported,
       (SELECT label FROM plan_sessions ps WHERE ps.plan_id = p.id AND ps.date = p.exam_at
        ORDER BY ps.created_at LIMIT 1) AS exam_label
       FROM plans p
       LEFT JOIN subjects s ON s.id = p.subject_id
       ORDER BY CASE WHEN p.exam_at < ? THEN 2 WHEN p.exam_at IS NULL THEN 1 ELSE 0 END,
                p.exam_at ASC, p.updated_at DESC`,
    )
    .all(startOfDay(now)) as Array<{
    id: string;
    title: string;
    status: string;
    exam_at: number | null;
    target: number;
    archived: number;
    imported: number;
    subject: string | null;
    exam_label: string | null;
  }>;
  return rows.map((row) => {
    const topics = planMastery(db, row.id, now);
    const mastery = weightedPlanMastery(topics, topicPassageCounts(db, row.id));
    return {
      id: row.id,
      title: row.title,
      status: row.status,
      archived: Boolean(row.archived),
      subject: row.subject,
      daysToExam: row.exam_at == null ? null : daysUntil(row.exam_at, now),
      examAt: row.exam_at,
      examLabel: row.exam_label,
      mastery,
      target: row.target,
      imported: Boolean(row.imported),
      alignedTopics: topics.filter(
        (topic) => topic.mastery >= reachableTarget(row.target),
      )
        .length,
      totalTopics: topics.length,
    };
  });
}

/**
 * What the path reads for one plan: each topic's mastery, due cards, severe gaps and idle days, the steps, and whether
 * it has an introduction. Gap rows follow the answers only when synced; Progress syncs before it reads them, and so does
 * this. Null while the plan is building.
 */
export function pathState(
  db: Database.Database,
  planId: string,
  now = Date.now(),
  /** False leaves every topic's `dueCards` at 0, for a caller that counts due cards across the plan itself. */
  options: { dueCards?: boolean } = {},
) {
  syncExamDates(db, now, planId);
  const meta = db
    .prepare(`SELECT exam_at, target, status, archived_at FROM plans WHERE id = ?`)
    .get(planId) as
    | { exam_at: number | null; target: number; status: string; archived_at: number | null }
    | undefined;
  if (!meta || meta.status === "building") return null;
  syncGaps(db, planId, now);
  const steps = readSteps(db, planId);
  const gaps = db
    .prepare(`SELECT g.topic_id, g.severity FROM gaps g WHERE ${OPEN_GAPS_WHERE}`)
    .all({ plan: planId }) as Array<{ topic_id: string; severity: "severe" | "minor" | null }>;
  // Gap rows are written by the app itself (syncs, flags, merges), so they say nothing about when the topic was studied.
  const lastStudied = new Map(
    (
      db
        .prepare(
          `SELECT topic_id, MAX(created_at) AS at FROM learning_events
           WHERE plan_id = ? AND topic_id IS NOT NULL AND kind NOT IN ('gap_opened', 'gap_closed')
           GROUP BY topic_id`,
        )
        .all(planId) as Array<{ topic_id: string; at: number }>
    ).map((row) => [row.topic_id, row.at]),
  );
  // A topic's lesson is recorded once, so its step marks when the stay on that topic began.
  const readAt = new Map(
    steps.filter((step) => step.activity === "lesson").map((step) => [step.topicId, step.at]),
  );
  const outlines = outlineProgress(db, planId);
  const topics: TopicStatus[] = planMastery(db, planId, now).map((topic) => {
    const open = gaps.filter((gap) => gap.topic_id === topic.id);
    const last = lastStudied.get(topic.id);
    const since = readAt.get(topic.id);
    const outline = outlines.get(topic.id);
    return {
      id: topic.id,
      mastery: topic.mastery,
      dueCards: options.dueCards === false ? 0 : countDueCards(db, planId, now, topic.id),
      // Only gaps Progress would call severe count as such; a minor reading is not a severe gap.
      severeGaps: open.filter(
        (gap) => gapSeverity(gap.severity, topic.mastery, meta.target) === "severe",
      ).length,
      daysIdle: last == null ? 0 : Math.max(0, -daysUntil(last, now)),
      graded: since == null ? 0 : gradedActivities(db, planId, topic.id, since),
      ...(outline
        ? { partsDone: outline.done, partMinutes: { total: outline.minutes, left: outline.minutesLeft } }
        : {}),
    };
  });
  return {
    topics,
    steps,
    gaps,
    read: new Set(
      steps.filter((step) => step.activity === "lesson").map((step) => step.topicId),
    ),
    hasIntro: Boolean(
      db.prepare("SELECT 1 FROM items WHERE plan_id = ? AND kind = 'intro'").get(planId),
    ),
    target: reachableTarget(meta.target),
    daysToExam: meta.exam_at == null ? null : daysUntil(meta.exam_at, now),
    archived: meta.archived_at != null,
  };
}

/**
 * What the path suggests next, and for each topic what fits it now. Every activity stays open; this only picks
 * the first offer.
 */
export function planGuide(
  db: Database.Database,
  planId: string,
  now = Date.now(),
) {
  const state = pathState(db, planId, now);
  if (!state) return null;
  const { topics, steps, gaps, read, hasIntro } = state;
  // An archived plan recommends nothing; restoring it brings the suggestions back. Due cards have their own line on
  // the exam's page, so its next step is the one the exam list names.
  const next: (Suggestion & { part?: NextPart }) | null = state.archived
    ? null
    : pathNext({
        topics,
        steps,
        hasIntro,
        target: state.target,
        daysToExam: state.daysToExam,
      });
  // A lesson in parts names the part to read next; any other suggestion has no `part`.
  const part = next?.activity === "lesson" && next.topicId ? nextPart(db, next.topicId, now) : null;
  if (next && part) next.part = part;
  return {
    next,
    hasIntro,
    topics: topics.map((topic) => ({
      topicId: topic.id,
      mastery: topic.mastery,
      read: read.has(topic.id),
      dueCards: topic.dueCards,
      gaps: gaps.filter((gap) => gap.topic_id === topic.id).length,
      suggested: topicSuggestion(topic, read.has(topic.id)),
    })),
  };
}

/**
 * Every subject in its order, whether anything still uses it (an exam, a source, a map, a flashcard or a chat), and how many maps of
 * the whole subject it has, which removing it deletes. A row holding one bare graph, as before collections, is one map. A subject outlives the
 * exam it came with, so the exam form offers only the ones in use, while the subject manager lists them all.
 */
export function listSubjects(db: Database.Database) {
  return (
    db
      .prepare(
        `SELECT s.id, s.name, ${SUBJECT_IN_USE} AS used,
           COALESCE((SELECT CASE WHEN json_extract(m.graph_json, '$.version') = 1
               THEN COALESCE(json_array_length(m.graph_json, '$.maps'), 0) ELSE 1 END FROM maps m
             WHERE m.subject_id = s.id AND m.plan_id IS NULL AND m.topic_id IS NULL), 0) AS wholeMaps
         FROM subjects s ORDER BY s.position, s.name, s.id`,
      )
      .all() as Array<{ id: string; name: string; used: number; wholeMaps: number }>
  ).map(({ used, ...subject }) => ({ ...subject, inUse: used === 1 }));
}
