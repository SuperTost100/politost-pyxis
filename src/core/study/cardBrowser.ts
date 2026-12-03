import { toolResultCards } from "../tools/results";
import type Database from "better-sqlite3";
import { foldText } from "../../shared/fold-text";
import { clozeAnswer } from "./cloze";
import { latestReview } from "./cards";
import type { ScheduleState } from "./schedule";

export type CardStatus = "all" | "due" | "suspended" | "removed" | "leech";

/** A card forgotten this many times (FSRS lapses) is a leech: the browser marks it and offers to rewrite or suspend it. */
const leechLapses = 6;

export type BrowsedCard = {
  id: string;
  front: string;
  back: string;
  /** Null for a card with no exam, which belongs to its subject alone. */
  planId: string | null;
  planTitle: string | null;
  topicId: string | null;
  topicTitle: string | null;
  subjectId: string | null;
  subjectName: string | null;
  suspended: boolean;
  removed: boolean;
  /** Written by the student rather than seeded from a source. Deleting one is permanent. */
  handMade: boolean;
  /** `new` has never been rated; `due` is ready now; `scheduled` waits for `dueAt`. */
  state: "new" | "due" | "scheduled";
  dueAt: number | null;
  /** Times the student forgot the card after learning it (FSRS lapses). */
  lapses: number;
  leech: boolean;
  /** The source passage the card was written from, to open it. */
  passageId: string | null;
  sourceId: string | null;
};

export type BrowseResult = {
  /** Cards matching every filter, before paging. */
  total: number;
  /** One page, in subject order. */
  cards: BrowsedCard[];
  /** Matches per subject across all pages, in display order; `subjectId: null` is "No subject". */
  groups: Array<{
    subjectId: string | null;
    subject: string | null;
    count: number;
    /** How many of those have no exam, which the subject can review on their own. */
    noExam: number;
  }>;
  /** Exams (in subject order) and topics that hold cards, for the filters. Not narrowed by the search or the filters. */
  plans: Array<{
    id: string;
    title: string;
    subjectId: string | null;
    subject: string | null;
  }>;
  topics: Array<{ id: string; planId: string; title: string }>;
  /** Whether any card has no exam, so the exam filter can offer "No exam". */
  examless: boolean;
};

type Row = {
  id: string;
  front: string;
  back: string;
  plan_id: string | null;
  plan_title: string | null;
  topic_id: string | null;
  topic_title: string | null;
  subject_id: string | null;
  subject_name: string | null;
  suspended: number;
  removed: number;
  seed_key: string | null;
  passage_id: string | null;
  source_id: string | null;
  state_json: string | null;
};

export { foldText };

/** What a student can read on the card, without cloze markup or emphasis marks. */
function searchable(front: string, back: string): string {
  return foldText(`${clozeAnswer(front)}\n${back}`).replaceAll("**", "");
}

/** Folds the text of cards that are new or changed since the last search (`search_text` is NULL for them). */
export function fillSearchText(db: Database.Database): void {
  const pending = db
    .prepare(`SELECT id, front, back FROM cards WHERE search_text IS NULL`)
    .all() as Array<{ id: string; front: string; back: string }>;
  if (!pending.length) return;
  const store = db.prepare(`UPDATE cards SET search_text = ? WHERE id = ?`);
  db.transaction(() => {
    for (const card of pending)
      store.run(searchable(card.front, card.back), card.id);
  })();
}

const PAGE_MAX = 100;

/**
 * Cards across every exam, grouped by subject and ordered subject, exam, topic, creation; in each subject the cards
 * with no exam come after its exams'. With `perSubject` the result is not a page: it holds the first `perSubject` cards
 * of every subject and all the cards of the subjects in `expand` (`null` is "No subject"), and `offset` and `limit` are
 * ignored. `keep` names cards that stay in the result wherever they rank, when they match the filters: the card the
 * student is editing, which a change in the list may push past its subject's first cards. A subject is the card's own, which for an exam's card is the exam's. Cards of an
 * archived exam or topic stay out, as in the review queue. `planId: null` keeps only the cards with no exam. Every word of the search has to
 * appear in the front or the back, compared on the folded copy in `cards.search_text`.
 */
export function browseCards(
  db: Database.Database,
  input: {
    query?: string;
    planId?: string | null;
    topicId?: string;
    status?: CardStatus;
    offset?: number;
    limit?: number;
    perSubject?: number;
    expand?: Array<string | null>;
    keep?: string[];
    /** Only the cards a chat tool created: the result's id (`chat_tool_results`). */
    made?: string;
  },
  now: number,
): BrowseResult {
  const status = input.status ?? "all";
  const words = foldText(input.query ?? "")
    .split(/\s+/)
    .filter(Boolean);
  fillSearchText(db);
  const made = input.made === undefined ? null : JSON.stringify(toolResultCards(db, input.made));
  const latest = latestReview("state_json");
  // The status filter runs in SQL on the latest review's saved state, so only the page's rows are read and parsed.
  // A card never rated has no review: it is new, and due. A review without a due time keeps the card scheduled.
  const byStatus: Record<CardStatus, string> = {
    all: "c.removed = 0",
    removed: "c.removed = 1",
    suspended: "c.removed = 0 AND c.suspended = 1",
    due: `c.removed = 0 AND c.suspended = 0
      AND json_extract(COALESCE(${latest}, '{"dueAt":0}'), '$.dueAt') <= ?`,
    leech: `c.removed = 0 AND COALESCE(json_extract(${latest}, '$.fsrs.lapses'), 0) >= ${leechLapses}`,
  };
  const from = `FROM cards c
       LEFT JOIN plans p ON p.id = c.plan_id
       LEFT JOIN topics t ON t.id = c.topic_id
       LEFT JOIN subjects s ON s.id = c.subject_id
       WHERE t.archived_at IS NULL
         AND p.archived_at IS NULL
         AND (? IS NULL OR c.plan_id = ?)
         AND (? = 0 OR c.plan_id IS NULL)
         AND (? IS NULL OR c.topic_id = ?)
         AND NOT EXISTS (SELECT 1 FROM json_each(?) w WHERE instr(c.search_text, w.value) = 0)
         AND (? IS NULL OR c.id IN (SELECT value FROM json_each(?)))
         AND ${byStatus[status]}`;
  const subjectOrder = "s.id IS NULL, s.position, s.name COLLATE NOCASE, s.id";
  const params = [
    input.planId ?? null,
    input.planId ?? null,
    input.planId === null ? 1 : 0,
    input.topicId ?? null,
    input.topicId ?? null,
    JSON.stringify(words),
    made,
    made ?? "[]",
    ...(status === "due" ? [now] : []),
  ];
  const groups = db
    .prepare(
      `SELECT s.id AS subjectId, s.name AS subject, COUNT(*) AS count,
         COALESCE(SUM(c.plan_id IS NULL), 0) AS noExam ${from}
       GROUP BY s.id ORDER BY ${subjectOrder}`,
    )
    .all(...params) as BrowseResult["groups"];
  const columns = `c.id, c.front, c.back, c.plan_id, p.title AS plan_title,
        c.topic_id, t.title AS topic_title, s.id AS subject_id, s.name AS subject_name,
        c.suspended, c.removed, c.seed_key, c.passage_id,
        (SELECT ps.source_id FROM passages ps WHERE ps.id = c.passage_id) AS source_id,
        ${latest} AS state_json`;
  const joins = `LEFT JOIN plans p ON p.id = c.plan_id
       LEFT JOIN topics t ON t.id = c.topic_id
       LEFT JOIN subjects s ON s.id = c.subject_id`;
  const cardOrder = `p.id IS NULL, p.title COLLATE NOCASE, p.id,
         t.id IS NULL, t.position, t.id,
         c.created_at, c.rowid`;
  let rows: Row[];
  if (input.perSubject !== undefined) {
    // Ranks the matches by id alone, so the saved review state and the source are read for the cards that stay.
    const open = (input.expand ?? []).filter((id): id is string => id !== null);
    const openNone = (input.expand ?? []).includes(null) ? 1 : 0;
    rows = db
      .prepare(
        `WITH ranked AS (
           SELECT c.id AS id, s.id AS sid,
             ROW_NUMBER() OVER (PARTITION BY s.id ORDER BY ${cardOrder}) AS rank,
             ROW_NUMBER() OVER (ORDER BY ${subjectOrder}, ${cardOrder}) AS seq
           ${from}
         )
         SELECT ${columns}
         FROM ranked r JOIN cards c ON c.id = r.id ${joins}
         WHERE r.rank <= ?
           OR (r.sid IS NULL AND ? = 1)
           OR r.sid IN (SELECT value FROM json_each(?))
           OR r.id IN (SELECT value FROM json_each(?))
         ORDER BY r.seq`,
      )
      .all(...params, Math.max(1, input.perSubject), openNone, JSON.stringify(open), JSON.stringify(input.keep ?? [])) as Row[];
  } else {
    const offset = Math.max(0, input.offset ?? 0);
    const limit = Math.min(PAGE_MAX, Math.max(1, input.limit ?? 25));
    rows = db
      .prepare(
        `SELECT ${columns}
       ${from}
       ORDER BY ${subjectOrder}, ${cardOrder}
       LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as Row[];
  }

  const cards = rows.map((row): BrowsedCard => {
    const saved = row.state_json
      ? (JSON.parse(row.state_json) as ScheduleState)
      : null;
    const dueAt = saved ? Number(saved.dueAt) : null;
    const lapses = saved?.fsrs?.lapses ?? 0;
    return {
      id: row.id,
      front: row.front,
      back: row.back,
      planId: row.plan_id,
      planTitle: row.plan_title,
      topicId: row.topic_id,
      topicTitle: row.topic_title,
      subjectId: row.subject_id,
      subjectName: row.subject_name,
      suspended: row.suspended === 1,
      removed: row.removed === 1,
      handMade: row.seed_key == null,
      state: dueAt == null ? "new" : dueAt <= now ? "due" : "scheduled",
      dueAt,
      lapses,
      leech: lapses >= leechLapses,
      passageId: row.passage_id,
      sourceId: row.source_id,
    };
  });

  return {
    total: groups.reduce((sum, group) => sum + group.count, 0),
    cards,
    groups,
    ...browseFilters(db),
  };
}

function browseFilters(db: Database.Database) {
  const examless = Boolean(db.prepare(`SELECT 1 FROM cards WHERE plan_id IS NULL LIMIT 1`).get());
  const plans = db
    .prepare(
      `SELECT p.id, p.title, s.id AS subjectId, s.name AS subject
       FROM plans p LEFT JOIN subjects s ON s.id = p.subject_id
       WHERE p.archived_at IS NULL AND EXISTS (
         SELECT 1 FROM cards c LEFT JOIN topics t ON t.id = c.topic_id
         WHERE c.plan_id = p.id AND t.archived_at IS NULL)
       ORDER BY s.id IS NULL, s.position, s.name COLLATE NOCASE, s.id,
         p.title COLLATE NOCASE, p.id`,
    )
    .all() as BrowseResult["plans"];
  const topics = db
    .prepare(
      `SELECT t.id, t.plan_id AS planId, t.title FROM topics t
       WHERE t.archived_at IS NULL
         AND t.plan_id IN (SELECT id FROM plans WHERE archived_at IS NULL)
         AND EXISTS (SELECT 1 FROM cards c WHERE c.topic_id = t.id)
       ORDER BY t.plan_id, t.position, t.id`,
    )
    .all() as BrowseResult["topics"];
  return { plans, topics, examless };
}
