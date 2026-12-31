import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import type Database from "better-sqlite3";
import type { SharedFile } from "../../shared/shared-file";
import { isImageExt, maxSourceBytes, SOURCE_EXTENSIONS } from "../../shared/source-types";
import { putBlob } from "../blobs";
import type { Runner } from "../jobs/runner";
import { putSetting } from "../settings";
import { kindFor, latestDocument, mimeFor } from "./documents";
import { imageMime } from "./heic";
import { assertLocalOcrReady, hasUnfinishedJob, readSharedFiles } from "./jobs";
import { extForMime } from "./manage";
import { existingSourceFor, sha256 } from "./quality";

const BOOK_MIME = "application/vnd.politost.ptsb";

/** What an exam said about a file that didn't come with it, so the same file can be told when the student adds it. */
export type ExpectedFile = { sha: string | null; kind: string | null; bytes: number; mime: string | null };

/** The setting that holds it, for as long as the file is missing. */
export const expectedFileKey = (sourceId: string) => `shared-file:${sourceId}`;

export function rememberExpectedFile(db: Database.Database, sourceId: string, file: ExpectedFile): void {
  putSetting(db, expectedFileKey(sourceId), file);
}

/**
 * What is known of a file that didn't come. An exam imported before Pyxis kept this has only the hash its documents
 * carry, and none for a file nothing cites.
 */
export function expectedFile(db: Database.Database, sourceId: string): ExpectedFile {
  const stored = db.prepare(`SELECT value_json FROM settings WHERE key = ?`).pluck().get(expectedFileKey(sourceId)) as
    | string
    | undefined;
  if (stored) return JSON.parse(stored) as ExpectedFile;
  const row = db
    .prepare(
      `SELECT s.mime, json_extract(d.tree_json, '$.sourceSha') AS sha, EXISTS (SELECT 1 FROM smartbooks WHERE source_id = s.id) AS book
       FROM sources s LEFT JOIN source_documents d ON d.id = ${latestDocument("s.id")} WHERE s.id = ?`,
    )
    .get(sourceId) as { mime: string | null; sha: string | null; book: 0 | 1 } | undefined;
  return { sha: row?.sha ?? null, kind: row?.book ? "smartbook" : null, bytes: 0, mime: row?.mime ?? null };
}

/** The file never came: the source holds only what the exam cites from it, or nothing. */
const MISSING = `s.kind = 'excerpt' AND s.blob_sha IS NULL`;
/** Only an import records `sourceSha`, and `wholeText` says it brought everything (see `latestReading`). */
const CITED_ONLY = `json_type(d.tree_json, '$.sourceSha') IS NOT NULL AND json_extract(d.tree_json, '$.wholeText') IS NOT 1`;

const JOB_STATUS = {
  queued: "queued",
  running: "extracting",
  failed: "failed",
  cancelled: "cancelled",
  interrupted: "interrupted",
} as const;

/**
 * The files of shared exams that are not all here, by source: the ones that never came, and the ones whose text is still
 * only what the exam cites. Their stored status stays `ready`, because that text is in use, so what is shown about them
 * comes from here. `sourceId`: look at one source only.
 */
export function sharedFiles(db: Database.Database, sourceId?: string): Map<string, SharedFile> {
  const rows = db
    .prepare(
      `SELECT s.id, ${MISSING} AS missing, d.id IS NULL AS unread,
         (SELECT COUNT(*) FROM passages WHERE document_id = d.id) AS passages
       FROM sources s LEFT JOIN source_documents d ON d.id = ${latestDocument("s.id")}
       WHERE s.status != 'removed' AND (@id IS NULL OR s.id = @id)
         AND (${MISSING} OR (s.blob_sha IS NOT NULL AND (${CITED_ONLY} OR (d.id IS NULL AND s.status IN ('queued', 'extracting')))))`,
    )
    .all({ id: sourceId ?? null }) as Array<{ id: string; missing: 0 | 1; unread: 0 | 1; passages: number }>;
  const files = new Map<string, SharedFile>();
  if (!rows.length) return files;
  const jobs = new Map(
    (
      db
        .prepare(
          `SELECT json_extract(params_json, '$.sourceId') AS id, state, json_extract(params_json, '$.shared') IS 1 AS shared
           FROM jobs WHERE state IN ('queued', 'running', 'failed', 'cancelled', 'interrupted') AND dismissed = 0
             AND kind IN ('source-import', 'source-import-vision') ORDER BY created_at, rowid`,
        )
        .all() as Array<{ id: string; state: keyof typeof JOB_STATUS; shared: 0 | 1 }>
    ).map((job) => [job.id, job]),
  );
  for (const row of rows) {
    const job = jobs.get(row.id);
    // Any new file is without text while its import reads it: only an exam's is waiting for the rest.
    if (!row.missing && row.unread && !job?.shared) continue;
    files.set(row.id, {
      state: row.missing ? "missing" : "partial",
      passages: row.passages,
      reading: row.missing || !job ? null : JOB_STATUS[job.state],
    });
  }
  return files;
}

/**
 * SQL for a source `s` whose file is in the exam `@plan` and nowhere else in Pyxis: not in the Library, as a stored file or
 * one read in a linked folder, and not in another exam. A file that never came is nowhere, so it doesn't count.
 */
export const ONLY_IN_EXAM = `s.library = 0 AND s.status != 'removed' AND s.blob_sha IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM linked_files lf WHERE lf.content_hash = s.blob_sha AND lf.missing_at IS NULL AND lf.source_id IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM sources o WHERE o.blob_sha = s.blob_sha AND o.status != 'removed'
    AND (o.library = 1 OR EXISTS (SELECT 1 FROM plan_sources op WHERE op.source_id = o.id AND op.plan_id != @plan)))`;

/** What a source of an exam has to do with the Library, for the exam's list and its files' menus. */
export function libraryState(db: Database.Database, planId: string): (sourceId: string) => {
  library: boolean;
  onlyHere: boolean;
  twinId: string | null;
} {
  const find = db.prepare(`SELECT s.library, s.blob_sha AS sha, (${ONLY_IN_EXAM}) AS onlyHere FROM sources s WHERE s.id = @id`);
  return (id) => {
    const row = find.get({ id, plan: planId }) as { library: 0 | 1; sha: string | null; onlyHere: 0 | 1 };
    return {
      library: row.library === 1,
      onlyHere: row.onlyHere === 1,
      twinId: row.library || !row.sha ? null : existingSourceFor(db, row.sha, { library: true }),
    };
  };
}

/** An exam's source by id, or `source-missing`. */
function examSource(db: Database.Database, planId: string, sourceId: string) {
  const row = db
    .prepare(
      `SELECT s.id, s.blob_sha AS sha, s.library FROM sources s JOIN plan_sources ps ON ps.source_id = s.id
       WHERE ps.plan_id = ? AND s.id = ? AND s.status != 'removed'`,
    )
    .get(planId, sourceId) as { id: string; sha: string | null; library: 0 | 1 } | undefined;
  if (!row) throw new Error("source-missing");
  return row;
}

/**
 * Lists an exam's file in the Library, under the exam's subject. It is the same source, so nothing is copied and nothing
 * the exam uses changes. When the Library already has the file, the exam goes on with that copy instead (`already`), and
 * its own is given up. Except when one of the two is a past exam there: the exam has one row per source, with one role, so
 * its own copy is listed next to the Library's and both stay. Errors: `source-missing`, `source-file-missing` (the file
 * never came), `library-busy`.
 */
export function addToLibrary(
  db: Database.Database,
  runner: Runner | undefined,
  input: { planId: string; sourceId: string },
): { sourceId: string; already: boolean; subject: string | null } {
  return db.transaction(() => {
    const source = examSource(db, input.planId, input.sourceId);
    if (!source.sha) throw new Error("source-file-missing");
    const copy = source.library ? null : existingSourceFor(db, source.sha, { library: true });
    const twin = copy && !rolesClash(db, source.id, copy) ? copy : null;
    if (twin) mergeSources(db, runner, source.id, twin, input.planId);
    else listInLibrary(db, input.planId, source.id);
    const sourceId = twin ?? source.id;
    const subject = db
      .prepare(`SELECT name FROM subjects WHERE id = (SELECT subject_id FROM sources WHERE id = ?)`)
      .pluck()
      .get(sourceId) as string | undefined;
    return { sourceId, already: twin !== null || source.library === 1, subject: subject ?? null };
  })();
}

/**
 * Whether an exam uses both sources and one of them as a past exam. Joining them would drop a row that holds more than
 * the link: the file's place in the study material, or the questions read from the paper.
 */
function rolesClash(db: Database.Database, a: string, b: string): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM plan_sources x JOIN plan_sources y ON y.plan_id = x.plan_id
         WHERE x.source_id = ? AND y.source_id = ? AND 'past_paper' IN (x.role, y.role) LIMIT 1`,
      )
      .get(a, b) !== undefined
  );
}

function listInLibrary(db: Database.Database, planId: string, sourceId: string): void {
  db.prepare(
    `UPDATE sources SET library = 1, updated_at = @now,
       subject_id = COALESCE(subject_id, (SELECT subject_id FROM plans WHERE id = @plan)) WHERE id = @id`,
  ).run({ id: sourceId, plan: planId, now: Date.now() });
}

/** Takes back `addToLibrary`: the file is only the exam's again. Not for one the Library already had. */
export function takeFromLibrary(db: Database.Database, input: { planId: string; sourceId: string }): void {
  db.transaction(() => {
    const source = examSource(db, input.planId, input.sourceId);
    db.prepare(`UPDATE sources SET library = 0, subject_id = NULL, updated_at = ? WHERE id = ?`).run(Date.now(), source.id);
  })();
}

/** Keeps in the Library the files that only this exam has, each once. Call it before the exam's rows go. */
export function keepExamFiles(db: Database.Database, planId: string): void {
  const files = db
    .prepare(
      `SELECT MIN(s.id) FROM plan_sources ps JOIN sources s ON s.id = ps.source_id
       WHERE ps.plan_id = @plan AND ${ONLY_IN_EXAM} GROUP BY s.blob_sha`,
    )
    .pluck()
    .all({ plan: planId }) as string[];
  for (const id of files) listInLibrary(db, planId, id);
}

/** Where a stored text can name a source or a book's exercise by id, without a foreign key. */
const NAMING_SOURCES = [
  ["items", "body_json"],
  ["maps", "graph_json"],
  ["topics", "tree_json"],
  ["learning_events", "payload_json"],
  ["settings", "value_json"],
  ["exercises", "locator_json"],
  ["chats", "scope_json"],
  ["chats", "context_json"],
  ["plan_sources", "paper_json"],
  // A quiz or a map made in a chat and then undone or deleted, which «Ripristina» or «Annulla» brings back.
  ["chat_tool_results", "data_json"],
  ["chat_tool_results", "undone_json"],
] as const;

/**
 * Makes an exam's own copy of a file (`from`) one with the Library's (`to`). Its passages keep their ids, so every citation
 * still opens the text it was written from, as an earlier reading of the Library's file. Whatever names the copy names the
 * Library's source from then on.
 */
function mergeSources(db: Database.Database, runner: Runner | undefined, from: string, to: string, planId: string): void {
  // Read before their rows move.
  const planIds = db.prepare(`SELECT plan_id FROM plan_sources WHERE source_id = ? AND plan_id != ? ORDER BY plan_id`).pluck().all(from, planId) as string[];
  // The copy's own reading is no longer needed; anything else at work on either could write to rows that are moving.
  const reading = db
    .prepare(
      `SELECT id FROM jobs WHERE kind IN ('source-import', 'source-import-vision', 'source-index', 'source-ocr')
       AND state != 'succeeded' AND json_extract(params_json, '$.sourceId') = ?`,
    )
    .pluck()
    .all(from) as string[];
  const others = db
    .prepare(`SELECT id FROM jobs WHERE state IN ('queued', 'running', 'interrupted') AND instr(params_json, ?) > 0`)
    .pluck()
    .all(from) as string[];
  // A quiz being written holds the exercises it was given, and saves their ids when it ends.
  const writing = db
    .prepare(
      `SELECT 1 FROM jobs j, exercises e JOIN smartbooks b ON b.id = e.smartbook_id
       WHERE b.source_id = ? AND j.state IN ('queued', 'running') AND instr(j.params_json, e.id) > 0 LIMIT 1`,
    )
    .get(from);
  if (hasUnfinishedJob(db, to) || writing || others.some((id) => !reading.includes(id))) throw new Error("library-busy");

  // The copy's readings come before the Library's, which stays the one in use. The hash says which file each was of.
  const shift = db.prepare(`SELECT COALESCE(MAX(version), 0) FROM source_documents WHERE source_id = ?`).pluck().get(from) as number;
  // In two steps, because no two versions of a source may be equal at any moment.
  db.prepare(`UPDATE source_documents SET version = -(version + ?) - 1 WHERE source_id = ?`).run(shift, to);
  db.prepare(`UPDATE source_documents SET version = -version - 1 WHERE source_id = ?`).run(to);
  db.prepare(`UPDATE passages SET version = version + ? WHERE source_id = ?`).run(shift, to);
  db.prepare(
    `UPDATE source_documents SET source_id = @to, tree_json = json_set(tree_json, '$.blobSha', COALESCE(
       json_extract(tree_json, '$.blobSha'), json_extract(tree_json, '$.sourceSha'), (SELECT blob_sha FROM sources WHERE id = @from)))
     WHERE source_id = @from`,
  ).run({ from, to });
  for (const table of ["passages", "held_files", "attachments", "import_files"])
    db.prepare(`UPDATE ${table} SET source_id = ? WHERE source_id = ?`).run(to, from);
  db.prepare(
    `UPDATE plan_sources SET source_id = @to WHERE source_id = @from
     AND NOT EXISTS (SELECT 1 FROM plan_sources there WHERE there.plan_id = plan_sources.plan_id AND there.source_id = @to)`,
  ).run({ from, to });
  db.prepare(`DELETE FROM plan_sources WHERE source_id = ?`).run(from);

  const renamed = [[from, to], ...mergeBook(db, from, to, planId, planIds)];
  for (const [table, column] of NAMING_SOURCES) {
    const rename = db.prepare(`UPDATE ${table} SET ${column} = replace(${column}, @old, @new) WHERE instr(${column}, @old) > 0`);
    for (const [old, now] of renamed) rename.run({ old, new: now });
  }
  // A job that stopped can be started again, from what it was given and the steps it had saved.
  const stopped = `SELECT id FROM jobs WHERE state IN ('failed', 'cancelled', 'interrupted') AND id NOT IN (SELECT value FROM json_each(@reading))`;
  for (const [table, column, job] of [["jobs", "params_json", "id"], ["job_steps", "output_json", "job_id"]] as const) {
    const rename = db.prepare(`UPDATE ${table} SET ${column} = replace(${column}, @old, @new) WHERE instr(${column}, @old) > 0 AND ${job} IN (${stopped})`);
    for (const [old, now] of renamed) rename.run({ old, new: now, reading: JSON.stringify(reading) });
  }
  db.prepare(`DELETE FROM settings WHERE key IN (?, ?)`).run(`syllabus.${from}`, expectedFileKey(from));
  db.prepare(`DELETE FROM smartbooks WHERE source_id = ?`).run(from);
  db.prepare(`DELETE FROM sources WHERE id = ?`).run(from);
  for (const id of reading) runner?.discard(id);
}

/**
 * Gives the exercises the exam's copy of a book has to the Library's book: each is the Library's exercise with the same
 * number, and one that book doesn't have stays with the exam and the others that used the copy (`alsoPlanIds`), next to
 * the book's passages (`bookSourceId`, see `topicExercises`). Returns the ids that changed.
 */
function mergeBook(db: Database.Database, from: string, to: string, planId: string, others: string[]): Array<[string, string]> {
  const exercises = db.prepare(
    `SELECT e.id, json_extract(e.locator_json, '$.kind') || '|' || json_extract(e.locator_json, '$.exercise') AS key
     FROM exercises e JOIN smartbooks b ON b.id = e.smartbook_id WHERE b.source_id = ? ORDER BY e.created_at, e.rowid`,
  );
  const theirs = new Map<string, string[]>();
  for (const row of exercises.all(to) as Array<{ id: string; key: string | null }>)
    if (row.key) theirs.set(row.key, [...(theirs.get(row.key) ?? []), row.id]);
  const renamed: Array<[string, string]> = [];
  const keep = db.prepare(
    `UPDATE exercises SET smartbook_id = NULL, locator_json = json_set(COALESCE(locator_json, '{}'), '$.planId', ?, '$.alsoPlanIds', json(?), '$.bookSourceId', ?) WHERE id = ?`,
  );
  const flag = db.prepare(`UPDATE flags SET target_id = ? WHERE target_kind = 'exercise' AND target_id = ?`);
  const drop = db.prepare(`DELETE FROM exercises WHERE id = ?`);
  for (const row of exercises.all(from) as Array<{ id: string; key: string | null }>) {
    const same = row.key ? theirs.get(row.key)?.shift() : undefined;
    if (!same) {
      keep.run(planId, JSON.stringify(others), to, row.id);
      continue;
    }
    flag.run(same, row.id);
    drop.run(row.id);
    renamed.push([row.id, same]);
  }
  return renamed;
}

/** Leaves the exercises an exam has together with others (`alsoPlanIds`) to them. Call it before the exam's own are deleted. */
export function leaveSharedExercises(db: Database.Database, planId: string): void {
  const rows = db
    .prepare(
      `SELECT id, json_extract(locator_json, '$.planId') AS owner, json_extract(locator_json, '$.alsoPlanIds') AS others FROM exercises
       WHERE smartbook_id IS NULL AND json_array_length(locator_json, '$.alsoPlanIds') > 0`,
    )
    .all() as Array<{ id: string; owner: string; others: string }>;
  const leave = db.prepare(`UPDATE exercises SET locator_json = json_set(locator_json, '$.planId', ?, '$.alsoPlanIds', json(?)) WHERE id = ?`);
  for (const row of rows) {
    const all = [row.owner, ...(JSON.parse(row.others) as string[])];
    const [owner, ...others] = all.filter((id) => id !== planId);
    if (owner && others.length < all.length - 1) leave.run(owner, JSON.stringify(others), row.id);
  }
}

const mimeOf = (ext: string) => (ext === ".ptsb" ? BOOK_MIME : isImageExt(ext) ? imageMime(ext) : mimeFor(ext));
const kindOf = (ext: string) => (ext === ".ptsb" ? "smartbook" : isImageExt(ext) ? "image" : kindFor(ext));
/** The kinds a file's extension tells. A saved page's, or one another version wrote, says nothing about its file. */
const FILE_KINDS = new Set<string | null>(SOURCE_EXTENSIONS.map((ext) => kindOf(`.${ext}`)));

/** The type an exam gives for a file, or null when it gives none that Pyxis reads. */
function expectedMime({ kind, mime }: ExpectedFile): string | null {
  if (kind === "smartbook" || mime === BOOK_MIME) return BOOK_MIME;
  return extForMime(mime) ? mime : null;
}

/**
 * Gives a shared exam the file it came without, picked by the student, and starts reading it as an import does. Only the
 * file the exam was made from is taken (`added: false` for another), or, when nothing says which one that was, a file of
 * the same type: nothing cites it then. Errors: `source-missing`, `source-too-big`, and `ocr-data-*` for a photo that
 * nothing here can read yet.
 */
export async function addExpectedFile(
  db: Database.Database,
  workspace: string,
  runner: Runner,
  input: { sourceId: string; path: string },
): Promise<{ added: boolean }> {
  const missing = () => sharedFiles(db, input.sourceId).get(input.sourceId)?.state === "missing";
  if (!missing()) throw new Error("source-missing");
  const ext = extname(input.path).toLowerCase();
  const { size } = await stat(input.path);
  if (size > maxSourceBytes(ext)) throw new Error("source-too-big");
  const expected = expectedFile(db, input.sourceId);
  if (expected.bytes && size !== expected.bytes) return { added: false };
  const known = expectedMime(expected);
  const sameType = known ? mimeOf(ext) === known : !FILE_KINDS.has(expected.kind) || kindOf(ext) === expected.kind;
  const bytes = new Uint8Array(await readFile(input.path));
  const sha = sha256(bytes);
  // The very file is right under any name, unless only its name can tell how to read it.
  if (expected.sha ? sha !== expected.sha || (!known && !sameType) : !sameType) return { added: false };
  // Always a type with a reader, or the file would stop being missing with nothing to read it.
  const mime = known ?? mimeOf(ext);
  const readAs = mime === BOOK_MIME ? ".ptsb" : extForMime(mime)!;
  await assertLocalOcrReady(db, workspace, readAs);
  // The first pick of two at once has already given the file.
  if (!missing()) return { added: true };
  const kind = mime !== BOOK_MIME && expected.kind && expected.kind !== "excerpt" ? expected.kind : kindOf(readAs);
  putBlob(workspace, bytes, mime, ext.slice(1) || "bin");
  db.transaction(() => {
    db.prepare(`UPDATE sources SET blob_sha = ?, mime = ?, kind = ?, updated_at = ? WHERE id = ?`).run(
      sha,
      mime,
      kind,
      Date.now(),
      input.sourceId,
    );
    db.prepare(`UPDATE source_documents SET tree_json = json_set(tree_json, '$.kind', ?) WHERE source_id = ?`).run(kind, input.sourceId);
    db.prepare(`DELETE FROM settings WHERE key = ?`).run(expectedFileKey(input.sourceId));
    readSharedFiles(db, runner, [input.sourceId]);
  })();
  return { added: true };
}
