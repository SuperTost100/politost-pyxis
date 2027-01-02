import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type Database from "better-sqlite3";

/** Below this Laplacian variance a photo is treated as blurry. */
const BLURRY_BELOW = 40;

export function laplacianVariance(
  gray: Uint8Array,
  width: number,
  height: number,
): number {
  if (width < 3 || height < 3) return 0;
  let sum = 0;
  let sumSq = 0;
  let count = 0;
  for (let y = 1; y < height - 1; y += 1) {
    for (let x = 1; x < width - 1; x += 1) {
      const index = y * width + x;
      const value =
        4 * (gray[index] ?? 0) -
        (gray[index - 1] ?? 0) -
        (gray[index + 1] ?? 0) -
        (gray[index - width] ?? 0) -
        (gray[index + width] ?? 0);
      sum += value;
      sumSq += value * value;
      count += 1;
    }
  }
  if (count === 0) return 0;
  const mean = sum / count;
  return sumSq / count - mean * mean;
}

/** Bytes as base64, read in place rather than copied first. */
export function base64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

/** SHA-256 of bytes, or of a string's UTF-8, as hex. */
export function sha256(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * SHA-256 of each file by streaming, so a folder of large PDFs never sits in memory or blocks the caller.
 * A file that is missing, not a regular file, or over `maxBytes` gets null.
 */
export async function hashFiles(paths: string[], maxBytes: number): Promise<Array<string | null>> {
  const out: Array<string | null> = [];
  for (const path of paths) {
    try {
      const info = await stat(path);
      if (!info.isFile() || info.size > maxBytes) {
        out.push(null);
        continue;
      }
      const hash = createHash("sha256");
      let seen = 0;
      for await (const chunk of createReadStream(path)) {
        seen += (chunk as Buffer).length;
        // A file that grows while it is read stops at the cap.
        if (seen > maxBytes) throw new Error("source-too-big");
        hash.update(chunk as Buffer);
      }
      out.push(hash.digest("hex"));
    } catch {
      out.push(null);
    }
  }
  return out;
}

/**
 * The query behind `existingSourceFor`. Each side of the `OR` has an index (`sources_blob_sha` for the first, the
 * primary key for the ids that `linked_files_hash` finds), so SQLite reads a few rows per call. A folder scan runs it
 * for up to 2,000 files in a row, and without `sources_blob_sha` every call read the whole `sources` table.
 */
export const EXISTING_SOURCE_SQL = `SELECT id FROM sources
  WHERE (blob_sha = ?
         OR id IN (SELECT source_id FROM linked_files WHERE content_hash = ? AND missing_at IS NULL))
    AND status NOT IN ('removed', 'failed', 'cancelled', 'interrupted')
    AND (? = 0 OR library = 1)
    AND (? = 0 OR status = 'ready')
  ORDER BY library DESC, created_at DESC, rowid DESC LIMIT 1`;

/**
 * The source whose current file has this hash and that is still usable (reading, waiting or ready): the Library's when it
 * has one, since a caller that reuses a hidden source promotes it and would list the file twice, then the newest.
 * A removed, failed, cancelled or interrupted source does not count, because there is no text to use: importing that file
 * again reads it, in the same source when its reading was stopped (`stoppedSourceFor`).
 * A file a linked folder reads in place has no stored copy, so its hash is on the folder's row, and counts while the
 * file is still there. A chat attachment or a plan file can leave a usable source out of the library
 * (`library = 0`). `library` skips those, for answers about what the library holds, and
 * `ready` those still being read, for a reader that needs the text now. A flow that reuses a hidden
 * source must promote it.
 */
export function existingSourceFor(
  db: Database.Database,
  sha: string,
  only: { library?: boolean; ready?: boolean } = {},
): string | null {
  const row = db.prepare(EXISTING_SOURCE_SQL).get(sha, sha, only.library ? 1 : 0, only.ready ? 1 : 0) as { id: string } | undefined;
  return row?.id ?? null;
}

/**
 * The Library source with this file whose reading was stopped or cut off before it gave any text. Adding the file again
 * reads it there, so the student keeps one row, with its name, subject and exams. One with text, which only a reading
 * stopped before 0.3.2 can have, is left as it is.
 */
export function stoppedSourceFor(db: Database.Database, sha: string): { id: string; title: string } | null {
  const row = db
    .prepare(
      `SELECT id, title FROM sources WHERE blob_sha = ? AND library = 1 AND status IN ('cancelled', 'interrupted')
         AND NOT EXISTS (SELECT 1 FROM source_documents WHERE source_id = sources.id)
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(sha) as { id: string; title: string } | undefined;
  return row ?? null;
}

/**
 * The source to use, and to bring into the Library, when the student adds this file there. Null when the file has to be
 * read: also when the Library has it with its reading stopped, since a chat's copy beside it would be a second row.
 */
export function reusableSourceFor(db: Database.Database, sha: string): string | null {
  return existingSourceFor(db, sha, { library: true }) ?? (stoppedSourceFor(db, sha) ? null : existingSourceFor(db, sha));
}

/**
 * The query behind `existingLinkFor`. The import jobs are filtered by address first, in a part that does not refer to
 * the outer row, so SQLite runs it once. Written as a correlated `EXISTS` it scanned every import job once per source,
 * which a library of linked folders (one source and one job per file) turns into minutes.
 *
 * A job's address counts while the job is still to fetch the page, or while the source is still a link (it has an
 * address of its own, the one the page ended on). A source replaced with a file has no address, so the finished job
 * that once fetched a page for it no longer finds it.
 */
export const EXISTING_LINK_SQL = `WITH asked AS (
    SELECT json_extract(j.params_json, '$.sourceId') AS id, j.state FROM jobs j
    WHERE j.kind IN ('source-import', 'source-import-vision') AND json_extract(j.params_json, '$.url') = @url)
  SELECT s.id FROM sources s
  WHERE s.library = 1 AND s.status NOT IN ('removed', 'failed', 'cancelled', 'interrupted')
    AND (s.origin_url = @url
         OR s.id IN (SELECT id FROM asked WHERE state IN ('queued', 'running'))
         OR (s.origin_url IS NOT NULL AND s.id IN (SELECT id FROM asked)))
  ORDER BY s.created_at DESC, s.rowid DESC LIMIT 1`;

/**
 * The usable library source saved from this web address, so saving a link twice gives one source. A link stores no
 * bytes until its page is fetched, so the address is looked up on the source (the page's final address, once fetched)
 * and on the import job that is still to fetch it.
 */
export function existingLinkFor(db: Database.Database, url: string): string | null {
  const row = db.prepare(EXISTING_LINK_SQL).get({ url }) as { id: string } | undefined;
  return row?.id ?? null;
}

/** Whether the library already shows a usable source with this file. */
export function isDuplicateBlob(db: Database.Database, sha: string): boolean {
  return existingSourceFor(db, sha, { library: true }) != null;
}

export function qualityFlags(input: {
  duplicate: boolean;
  variance: number | null;
}): Array<"duplicate" | "blurry"> {
  const flags: Array<"duplicate" | "blurry"> = [];
  if (input.duplicate) flags.push("duplicate");
  if (input.variance != null && input.variance < BLURRY_BELOW) flags.push("blurry");
  return flags;
}
