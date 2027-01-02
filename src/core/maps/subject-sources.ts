import type Database from "better-sqlite3";
import { foldText } from "../../shared/fold-text";

/**
 * How much one map call reads. A chapter fits whole, so none of its sections is missing from the map: a passage cut short
 * loses what stands at its end, which is often the next section. The number of passages is for slides, which are short: a
 * map made without a request has to cite half of what it reads, and holds 30 to 50 concepts.
 */
export const MAP_READ: Reading = { passages: 80, chars: 48_000 };
/** How much of a subject the flashcards and a chat about a file choose from: 24 passages, and the opening of each. */
export const SUBJECT_MAP = { passages: 24, chars: 750 } as const;
/** At most this many passages, whole, with at most this many characters in all. */
type Reading = { passages: number; chars: number };

type Row = { id: string; rid: number; section_path: string | null; source_id: string; title: string; size: number };

/** The study material of the subject's exams, which a subject's sources take in (bound as `@subject`). */
const STUDIED = `WITH studied AS (
  SELECT ps.source_id FROM plan_sources ps JOIN plans p ON p.id = ps.plan_id
  WHERE p.subject_id = @subject AND ps.role = 'material'
)`;
/** Which sources `s` count as the subject's readable material; the rules are in `subjectPassages`. */
const OF_SUBJECT = `(s.subject_id = @subject OR s.id IN studied) AND s.library = 1 AND s.status = 'ready'
  AND (s.blob_sha IS NOT NULL
       OR NOT EXISTS (SELECT 1 FROM linked_files lf WHERE lf.source_id = s.id AND lf.missing_at IS NOT NULL))
  AND (s.id IN studied OR NOT EXISTS (
    SELECT 1 FROM plan_sources ps WHERE ps.source_id = s.id AND ps.role = 'past_paper'))`;

/** The subject's sources that `subjectPassages` reads from and that have any text, in title order. */
export function subjectSourceIds(db: Database.Database, subjectId: string): string[] {
  return db
    .prepare(
      `${STUDIED}
       SELECT s.id FROM sources s
       WHERE ${OF_SUBJECT} AND EXISTS (SELECT 1 FROM passages WHERE source_id = s.id)
       ORDER BY s.title COLLATE NOCASE, s.id`,
    )
    .pluck()
    .all({ subject: subjectId }) as string[];
}
export type SubjectPassage = { id: string; text: string; section: string };

/**
 * The passages a whole-subject map is built from, or the flashcards of a whole subject. They come from the subject's
 * sources at their newest version: files in its linked folders, material imported with the subject, and the study material of the subject's exams, whose sources
 * often have no subject of their own. Hidden copies (chat attachments, a plan file's originals), files that are gone
 * from a linked folder (unless Pyxis keeps a copy of them) and sources still being read stay out, and so does a past exam paper that none of the subject's
 * exams studies from, as a past paper never becomes a topic either. The first passage of each section goes first, so
 * the map sees how the material is organised; when a subject has more sections than fit, they are taken evenly from the
 * first to the last, and with fewer, the rest is filled evenly from the other passages.
 *
 * With `reading`, as for a map, the passages are sent whole: all of them when they fit in it, else as many as do. Without,
 * they are `SUBJECT_MAP.passages` at most, each cut to its opening.
 *
 * A map on one topic (`focus`, the student's words) takes the passages that name it first, by the full-text index and by
 * their section's name, and fills the rest as above: the even sample alone can miss a topic's only section.
 */
export function subjectPassages(db: Database.Database, subjectId: string, focus?: string, reading?: Reading): SubjectPassage[] {
  const rows = db
    .prepare(
      `${STUDIED}
       SELECT p.id, p.rowid AS rid, p.section_path, s.id AS source_id, s.title, length(p.text) AS size
       FROM sources s
       JOIN passages p ON p.source_id = s.id
         AND p.version = (SELECT MAX(version) FROM passages WHERE source_id = s.id)
       WHERE ${OF_SUBJECT}
       ORDER BY s.title COLLATE NOCASE, s.id, p.rowid`,
    )
    .all({ subject: subjectId }) as Row[];
  return pickPassages(db, rows, focus, reading);
}

/** The passages of files chosen one by one, in the Library or studied by an exam, picked as `subjectPassages` picks a subject's. */
export function filePassages(db: Database.Database, sourceIds: readonly string[], focus?: string, reading?: Reading): SubjectPassage[] {
  return pickPassages(db, fileRows(db, sourceIds), focus, reading);
}

/**
 * The passages a whole exam's map is built from: those of its study material, and the quotes its topics keep of an
 * original the student skipped when importing the exam, which belong to no source.
 */
export function examPassages(db: Database.Database, planId: string, focus?: string, reading?: Reading): SubjectPassage[] {
  const material = db
    .prepare("SELECT source_id FROM plan_sources WHERE plan_id = ? AND role = 'material'")
    .pluck()
    .all(planId) as string[];
  // Under their topic's name, having no file's, and once when two topics are about one.
  const quotes = db
    .prepare(
      `SELECT p.id, p.rowid AS rid, p.section_path, t.id AS source_id, t.title, length(p.text) AS size, MIN(t.position) AS position
       FROM topics t
       JOIN topic_passages tp ON tp.topic_id = t.id
       JOIN passages p ON p.id = tp.passage_id AND p.source_id IS NULL
       WHERE t.plan_id = ? AND t.archived_at IS NULL
       GROUP BY p.id
       ORDER BY position, t.id, p.rowid`,
    )
    .all(planId) as Row[];
  return pickPassages(db, [...fileRows(db, material), ...quotes], focus, reading);
}

/** Every passage of the files, at each one's newest version, in title and reading order. */
function fileRows(db: Database.Database, sourceIds: readonly string[]): Row[] {
  return db
    .prepare(
      `SELECT p.id, p.rowid AS rid, p.section_path, s.id AS source_id, s.title, length(p.text) AS size
       FROM sources s
       JOIN passages p ON p.source_id = s.id
         AND p.version = (SELECT MAX(version) FROM passages WHERE source_id = s.id)
       WHERE s.id IN (SELECT value FROM json_each(?)) AND s.status = 'ready'
         AND (s.library = 1 OR EXISTS (SELECT 1 FROM plan_sources ps WHERE ps.source_id = s.id AND ps.role = 'material'))
       ORDER BY s.title COLLATE NOCASE, s.id, p.rowid`,
    )
    .all(JSON.stringify(sourceIds)) as Row[];
}

/**
 * The chosen ones of the rows, which are in reading order; the rules are in `subjectPassages`.
 */
function pickPassages(db: Database.Database, rows: Row[], focus?: string, reading?: Reading): SubjectPassage[] {
  const opens = new Set<number>();
  rows.forEach((row, index) => {
    const before = rows[index - 1];
    if (!before || before.source_id !== row.source_id || before.section_path !== row.section_path) opens.add(index);
  });
  const sizeOf = (list: number[]) => list.reduce((sum, index) => sum + rows[index]!.size, 0);
  /** How many of these passages go in `room` characters, whole, at their average length. */
  const fitting = (list: number[], room: number) => Math.floor(list.length * Math.min(1, Math.max(0, room) / Math.max(1, sizeOf(list))));
  const most = (reading ?? SUBJECT_MAP).passages;
  const words = focus ? stemsOf(focus) : [];
  const named = words.length ? naming(db, rows, words) : [];
  // What the request names goes first, by its own length: long passages on something else take none of its places.
  const picked = new Set(spread(named, reading ? Math.min(most, Math.max(1, fitting(named, reading.chars))) : most));
  const others = rows.map((_, index) => index).filter((index) => !picked.has(index));
  const count = reading
    ? Math.min(most, Math.max(1, picked.size + fitting(others, reading.chars - sizeOf([...picked]))))
    : most;
  const heads = [...opens].filter((index) => !picked.has(index));
  for (const index of spread(heads, count - picked.size)) picked.add(index);
  const rest = rows.map((_, index) => index).filter((index) => !opens.has(index) && !picked.has(index));
  for (const index of spread(rest, count - picked.size)) picked.add(index);
  const chosen = [...picked].sort((a, b) => a - b).map((index) => rows[index]!);
  // The passages chosen can be longer than the average one: the longest give way until all of them fit.
  const whole = db.prepare(`SELECT text FROM passages WHERE id = ?`).pluck();
  const texts = chosen.map((row) => whole.get(row.id) as string);
  const cut = reading ? evenShare(texts.map((text) => text.length), reading.chars) : SUBJECT_MAP.chars;
  const namedIds = new Set(named.map((index) => rows[index]!.id));
  return chosen.map((row, index) => {
    const text = texts[index]!;
    return {
      id: row.id,
      // A passage taken for the request's words is sent around where they first appear, which may be past the opening.
      text: namedIds.has(row.id) ? excerpt(text, words, cut) : text.slice(0, cut),
      section: row.section_path ? `${row.title} › ${row.section_path}` : row.title,
    };
  });
}

/** The length to cut texts of these sizes at so that together they take at most `room`; shorter ones stay whole. */
function evenShare(sizes: number[], room: number): number {
  let left = room;
  const sorted = [...sizes].sort((a, b) => a - b);
  for (const [index, size] of sorted.entries()) {
    const share = Math.floor(left / (sorted.length - index));
    if (size > share) return share;
    left -= size;
  }
  return Infinity;
}

/** The words of `focus` of four letters or more, folded, without their last letter from five on: "attrito" finds "attriti". */
function stemsOf(focus: string): string[] {
  return [...new Set(foldText(focus).split(/[^\p{L}\p{N}]+/u).filter((word) => word.length >= 4))].map((word) =>
    word.length >= 5 ? word.slice(0, -1) : word,
  );
}

/**
 * At most `most` characters of `text` around the first place one of `stems` appears: a little before it,
 * so the sentence that names it is whole, and the rest after. The opening when no stem is in the text (the passage was
 * taken for its section's name). Folding keeps one character per character, so the place found is the text's own.
 */
function excerpt(text: string, stems: string[], most: number): string {
  if (text.length <= most) return text;
  const folded = foldText(text);
  const at = Math.min(...stems.map((stem) => folded.indexOf(stem)).filter((index) => index >= 0));
  if (!Number.isFinite(at) || at + 200 < most) return text.slice(0, most);
  const start = Math.max(0, Math.min(at - 150, text.length - most));
  return `…${text.slice(start + 1, start + most)}`;
}

/**
 * The indexes of `rows` whose passage holds a word of `focus` (four letters or more, any ending: "attrito" finds
 * "attriti"), or whose section's name does, in their order.
 */
function naming(db: Database.Database, rows: Row[], stems: string[]): number[] {
  const query = stems.map((stem) => `"${stem}"*`).join(" OR ");
  const hits = new Set(db.prepare("SELECT rowid FROM passages_fts WHERE passages_fts MATCH ?").pluck().all(query) as number[]);
  return rows.flatMap((row, index) => {
    const section = foldText(row.section_path ?? "");
    return hits.has(row.rid) || stems.some((stem) => section.includes(stem)) ? [index] : [];
  });
}

/** `count` items taken at even steps from the first item of `list` to its last, or all of them when they fit. */
export function spread<T>(list: T[], count: number): T[] {
  if (count <= 0) return [];
  if (list.length <= count) return list;
  if (count === 1) return [list[0]!];
  return Array.from({ length: count }, (_, step) => list[Math.round((step * (list.length - 1)) / (count - 1))]!);
}
