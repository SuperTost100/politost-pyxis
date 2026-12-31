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
  updatedAt: number;
  documentId: string;
  /** The hash of a linked file when it was last read. */
  contentHash: string | null;
};

/**
 * Word and PowerPoint files read by an earlier version of Pyxis, which left out what this one reads (equations, tables),
 * read again one at a time while the student goes on. Nothing leaves the computer and no engine is used.
 *
 * A reading that says the same as the stored one only marks it as up to date. Another one becomes the source's next
 * version, as "Read again" does: the old passages stay for the citations, notes and lessons that name them. A source with a
 * job of its own, or used by a plan being made or reviewed, is left for the next start. A file that can't be read, or is a
 * scan, keeps the text it has and is not tried again.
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
      `SELECT s.id, s.kind, s.mime, s.blob_sha AS sha, s.updated_at AS updatedAt, d.id AS documentId,
         (SELECT content_hash FROM linked_files WHERE source_id = s.id AND missing_at IS NULL) AS contentHash
       FROM sources s JOIN source_documents d ON d.id = ${latestDocument("s.id")}
       WHERE s.status = 'ready' AND s.kind IN ('docx', 'pptx') AND COALESCE(json_extract(d.tree_json, '$.reader'), 1) < ?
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
      document = (await deps.read(file)).document;
    } catch {
      // A damaged file fails every time, so the reading there is counts as the one this version makes.
    }
    if (!db.open) return;
    if (!free(db, source)) continue;
    if (!document || document.scanned || readByOcr(db, source.documentId) || !document.pages.some((page) => page.text.trim()) || sameText(db, source.documentId, document)) {
      markRead(db, source.documentId, false);
      continue;
    }
    publish(db, source, document);
    deps.onRead(source.id);
  }

  async function originalOf(source: Old): Promise<{ path: string; ext: string } | null> {
    const ext = extForMime(source.mime);
    if (!ext) return null;
    if (source.sha) return hasBlob(workspace, source.sha) ? { path: readBlob(workspace, source.sha).file, ext } : null;
    if (!source.contentHash || !linkedFile(db, source.id)) return null;
    try {
      const path = readableLinkedPath(db, source.id);
      // A file that changed is read by its folder's own check, as a new file and not as a new reading of the old one.
      const [sha] = await deps.hash([path], maxSourceBytes(ext));
      return sha === source.contentHash ? { path, ext } : null;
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
  if (latest !== source.documentId || hasUnfinishedJob(db, source.id)) return false;
  // A plan being made holds passages of this reading, and a new one would undo a proposal the student hasn't answered yet.
  return !db
    .prepare(
      `SELECT 1 FROM jobs, json_each(jobs.params_json, '$.input.sourceIds') used
       WHERE used.value = ? AND ((jobs.kind IN ('plan-build', 'plan-rebuild') AND jobs.state IN ('queued', 'running', 'interrupted'))
         OR (jobs.kind = 'plan-rebuild' AND jobs.state = 'succeeded'))`,
    )
    .get(source.id);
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
    if (source.sha) addExtractionVersion(db, source.id, document);
    else addLinkedVersion(db, source.id, document);
    const latest = db.prepare(`SELECT ${latestDocument("sources.id")} FROM sources WHERE id = ?`).pluck().get(source.id) as string;
    markRead(db, latest, true);
    // The student did nothing to the source, so it keeps its place among the recent ones.
    db.prepare(`UPDATE sources SET updated_at = ? WHERE id = ?`).run(source.updatedAt, source.id);
  })();
}

const SHARED_READ = "sources.shared-files-read";

/**
 * Reads the files that exams imported by an earlier version brought without all of their text, as an import does now. Once
 * for a workspace, so a reading the student stopped or dismissed doesn't start again. Photos are left out: the engine
 * chosen for images may read them, and that needs the student.
 */
export function readOldSharedFiles(db: Database.Database, workspace: string, runner: Runner): void {
  if (db.prepare(`SELECT 1 FROM settings WHERE key = ?`).get(SHARED_READ)) return;
  const unread = db
    .prepare(
      `SELECT s.id, s.kind, s.mime, s.blob_sha AS sha FROM sources s LEFT JOIN source_documents d ON d.id = ${latestDocument("s.id")}
       WHERE s.status = 'ready' AND s.blob_sha IS NOT NULL AND s.kind != 'excerpt'
         AND CASE WHEN d.id IS NULL THEN NOT EXISTS (SELECT 1 FROM passages WHERE source_id = s.id)
           ELSE json_type(d.tree_json, '$.sourceSha') IS NOT NULL AND json_extract(d.tree_json, '$.wholeText') IS NOT 1 END
       ORDER BY s.rowid`,
    )
    .all() as Array<{ id: string; kind: string; mime: string | null; sha: string }>;
  const ids = unread
    .filter((source) => source.kind === "smartbook" || !isImageExt(extForMime(source.mime) ?? ""))
    .filter((source) => hasBlob(workspace, source.sha) && !hasUnfinishedJob(db, source.id))
    .map((source) => source.id);
  db.transaction(() => {
    readSharedFiles(db, runner, ids);
    putSetting(db, SHARED_READ, true);
  })();
}
