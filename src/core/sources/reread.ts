import { statSync } from "node:fs";
import type Database from "better-sqlite3";
import { isImageExt, maxSourceBytes } from "../../shared/source-types";
import { hasBlob, readBlob } from "../blobs";
import type { Runner } from "../jobs/runner";
import { putSetting } from "../settings";
import { chunkText } from "./chunk";
import { addExtractionVersion, addLinkedVersion, keptPages, latestDocument, OFFICE_READER, type ExtractedDocument } from "./documents";
import { hasUnfinishedJob, readSharedFiles, type Extraction } from "./jobs";
import { linkedFile, readableLinkedPath } from "./linked-file";
import { extForMime } from "./manage";

type Old = {
  id: string;
  kind: string;
  mime: string | null;
  sha: string | null;
  documentId: string;
  /** The hash of a linked file when it was last read. */
  contentHash: string | null;
};

/** How a reading fails when its worker went away instead of answering. */
const READER_STOPPED = ["source-worker-exited", "source-worker-stop-failed"];

/**
 * Word and PowerPoint files read by an earlier version of Pyxis, which left out what this one reads (equations, tables),
 * read again one at a time while the student goes on. Nothing leaves the computer and no engine is used.
 *
 * A reading that says the same as the stored one only marks it as up to date. Another one becomes the source's next
 * version, as "Read again" does: the old passages stay for the citations, notes and lessons that name them. A source with a
 * job of its own, or used by a plan being made or reviewed, is left for the next start. A file that can't be read, or is a
 * scan, keeps the text it has and is not tried again. A file of a shared exam that has only what the exam cites was never
 * read here, so it is left to `readOldSharedFiles`, and a reading the student stopped or dismissed doesn't start again.
 *
 * It isn't an import job: one that failed would stand in the student's way, since it holds back Replace and Read again.
 */
export async function rereadOldFiles(deps: {
  db: Database.Database;
  workspace: string;
  read: (input: { path: string; ext: string }) => Promise<Extraction>;
  hash: (paths: string[], maxBytes: number) => Promise<Array<string | null>>;
  /** A source has a new version. */
  onRead: (sourceId: string) => void;
}): Promise<void> {
  const { db, workspace } = deps;
  const old = db
    .prepare(
      `SELECT s.id, s.kind, s.mime, s.blob_sha AS sha, d.id AS documentId,
         (SELECT content_hash FROM linked_files WHERE source_id = s.id AND missing_at IS NULL) AS contentHash
       FROM sources s JOIN source_documents d ON d.id = ${latestDocument("s.id")}
       WHERE s.status = 'ready' AND s.kind IN ('docx', 'pptx') AND COALESCE(json_extract(d.tree_json, '$.reader'), 1) < ?
         AND (json_type(d.tree_json, '$.sourceSha') IS NULL OR json_extract(d.tree_json, '$.wholeText') IS 1)
       ORDER BY s.updated_at DESC`,
    )
    .all(OFFICE_READER) as Old[];
  for (const source of old) {
    if (!db.open) return;
    const file = await originalOf(source);
    if (!db.open) return;
    if (!file || !free(db, source)) continue;
    let document: ExtractedDocument | undefined;
    try {
      document = (await deps.read({ path: file.path, ext: file.ext })).document;
    } catch (error) {
      // The reader stopped, which says nothing about the file: the next start tries again.
      if (error instanceof Error && READER_STOPPED.includes(error.message)) continue;
      // A damaged file fails every time, so the reading there is counts as the one this version makes.
    }
    // A linked file saved while it was being read gave the text of another file: its folder's own check reads that one.
    // The time tells of one saved twice, back to what it said.
    const unchanged = source.sha !== null || (await originalOf(source))?.savedAt === file.savedAt;
    if (!db.open) return;
    if (!unchanged || !free(db, source)) continue;
    if (!document || document.scanned || readByOcr(db, source.documentId) || !document.pages.some((page) => page.text.trim()) || sameText(db, source.documentId, document)) {
      markRead(db, source.documentId, false);
      continue;
    }
    publish(db, source, document);
    deps.onRead(source.id);
  }

  async function originalOf(source: Old): Promise<{ path: string; ext: string; savedAt?: number } | null> {
    const ext = extForMime(source.mime);
    if (!ext) return null;
    if (source.sha) return hasBlob(workspace, source.sha) ? { path: readBlob(workspace, source.sha).file, ext } : null;
    if (!source.contentHash || !linkedFile(db, source.id)) return null;
    try {
      const path = readableLinkedPath(db, source.id);
      const savedAt = statSync(path).mtimeMs;
      // A file that changed is read by its folder's own check, as a new file and not as a new reading of the old one.
      const [sha] = await deps.hash([path], maxSourceBytes(ext));
      return sha === source.contentHash ? { path, ext, savedAt } : null;
    } catch {
      return null;
    }
  }
}

/** Nothing else is at work on the source, and it still has the reading the check started from. */
function free(db: Database.Database, source: Old): boolean {
  const latest = db
    .prepare(`SELECT ${latestDocument("sources.id")} FROM sources WHERE id = ? AND status = 'ready'`)
    .pluck()
    .get(source.id);
  return latest === source.documentId && !hasUnfinishedJob(db, source.id) && !usedByPlan(db, source.id);
}

/**
 * A plan being made holds passages of the source's reading, and a new one would undo a proposal the student hasn't
 * answered yet.
 */
function usedByPlan(db: Database.Database, sourceId: string): boolean {
  return Boolean(
    db
      .prepare(
        `SELECT 1 FROM jobs, json_each(jobs.params_json, '$.input.sourceIds') used
         WHERE used.value = ? AND ((jobs.kind IN ('plan-build', 'plan-rebuild') AND jobs.state IN ('queued', 'running', 'interrupted'))
           OR (jobs.kind = 'plan-rebuild' AND jobs.state = 'succeeded'))`,
      )
      .get(sourceId),
  );
}

/** The text of the pictures is in this reading, and a new one wouldn't have it. */
function readByOcr(db: Database.Database, documentId: string): boolean {
  return Boolean(
    db.prepare(`SELECT 1 FROM passages WHERE document_id = ? AND json_extract(locator_json, '$.picture') IS NOT NULL`).get(documentId),
  );
}

function sameText(db: Database.Database, documentId: string, document: ExtractedDocument): boolean {
  const stored = db.prepare(`SELECT text, locator_json, section_path FROM passages WHERE document_id = ? ORDER BY rowid`).raw().all(documentId);
  const now = keptPages(document).flatMap((page) => chunkText(page.text).map((chunk) => [chunk.text, JSON.stringify(page.locator), page.section]));
  return JSON.stringify(stored) === JSON.stringify(now);
}

/** Marks a document as read by this version. `again` says it is a new reading of the same file as the one before it. */
function markRead(db: Database.Database, documentId: string, again: boolean): void {
  db.prepare(
    `UPDATE source_documents SET tree_json = json_set(COALESCE(tree_json, '{}'), '$.reader', ?${again ? ", '$.reread', json('true')" : ""}) WHERE id = ?`,
  ).run(OFFICE_READER, documentId);
}

function publish(db: Database.Database, source: Old, document: ExtractedDocument): void {
  db.transaction(() => {
    // Read here, since the student may have renamed the source while its file was being read.
    const updatedAt = db.prepare(`SELECT updated_at FROM sources WHERE id = ?`).pluck().get(source.id);
    if (source.sha) addExtractionVersion(db, source.id, document);
    else addLinkedVersion(db, source.id, document);
    const latest = db.prepare(`SELECT ${latestDocument("sources.id")} FROM sources WHERE id = ?`).pluck().get(source.id) as string;
    markRead(db, latest, true);
    // The student didn't ask for this reading, so the source keeps its place among the recent ones.
    db.prepare(`UPDATE sources SET updated_at = ? WHERE id = ?`).run(updatedAt, source.id);
  })();
}

/** `true` once every file has had its turn, and until then the sources still waiting for theirs. */
const SHARED_READ = "sources.shared-files-read";

/**
 * Reads the files that exams imported by an earlier version brought without all of their text, as an import does now. Each
 * is started once, so a reading the student stopped or dismissed doesn't start again. One held back by other work on it,
 * or by a plan being made or reviewed, is tried at the next start. Photos are left out: the engine chosen for images may
 * read them, and that needs the student.
 */
export function readOldSharedFiles(db: Database.Database, workspace: string, runner: Runner): void {
  const stored = db.prepare(`SELECT value_json FROM settings WHERE key = ?`).pluck().get(SHARED_READ) as string | undefined;
  const before = stored === undefined ? null : (JSON.parse(stored) as true | string[]);
  if (before === true) return;
  const unread = db
    .prepare(
      `SELECT s.id, s.kind, s.mime, s.blob_sha AS sha FROM sources s LEFT JOIN source_documents d ON d.id = ${latestDocument("s.id")}
       WHERE s.status = 'ready' AND s.blob_sha IS NOT NULL AND s.kind != 'excerpt'
         AND CASE WHEN d.id IS NULL THEN NOT EXISTS (SELECT 1 FROM passages WHERE source_id = s.id)
           ELSE json_type(d.tree_json, '$.sourceSha') IS NOT NULL AND json_extract(d.tree_json, '$.wholeText') IS NOT 1 END
       ORDER BY s.rowid`,
    )
    .all() as Array<{ id: string; kind: string; mime: string | null; sha: string }>;
  // A reading that was started and not finished is the student's to resume or dismiss.
  const reading = db.prepare(
    `SELECT 1 FROM jobs WHERE kind IN ('source-import', 'source-import-vision') AND state != 'succeeded'
     AND json_extract(params_json, '$.sourceId') = ?`,
  );
  const ids: string[] = [];
  const waiting: string[] = [];
  for (const source of unread) {
    if (before && !before.includes(source.id)) continue;
    if (source.kind !== "smartbook" && isImageExt(extForMime(source.mime) ?? "")) continue;
    if (!hasBlob(workspace, source.sha) || reading.get(source.id)) continue;
    (hasUnfinishedJob(db, source.id) || usedByPlan(db, source.id) ? waiting : ids).push(source.id);
  }
  db.transaction(() => {
    readSharedFiles(db, runner, ids);
    putSetting(db, SHARED_READ, waiting.length ? waiting : true);
  })();
}
