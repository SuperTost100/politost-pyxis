import type Database from "better-sqlite3";
import { realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, extname } from "node:path";
import { SOURCE_EXTENSIONS } from "../../shared/source-types";
import { pickedFileGrant, type FileGrant } from "../ipc/file-grants";
import { uuidv7 } from "../../shared/ids";

/**
 * The record of an import's files. The page adds them one at a time, so when Windows shuts down, the app crashes or the
 * student quits anyway, the ones after that point never reach core. The record is written before the first file and each
 * file is ticked off as it is settled; whatever is still `waiting` at the next start was lost, and the page offers it.
 *
 * An import that ends while the app runs forgets its record, whatever its result: the student saw it. So does one whose
 * reading they stopped in Attività.
 */

/** One picked file: the path as the student picked it, and the file it led to once core had checked it. */
export type PickedFile = { path: string; realPath: string };

/** Records an import before its first file. Returns the files' ids, in the order given. */
export function beginImport(
  db: Database.Database,
  batch: { id: string; folder?: string; sort?: boolean },
  files: PickedFile[],
): string[] {
  const ids = files.map(() => uuidv7());
  db.transaction(() => {
    db.prepare(`INSERT INTO import_batches (id, folder, sort, created_at) VALUES (?, ?, ?, ?)`).run(
      batch.id,
      batch.folder ?? null,
      batch.sort ? 1 : 0,
      Date.now(),
    );
    const insert = db.prepare(
      `INSERT INTO import_files (id, batch_id, position, path, real_path) VALUES (?, ?, ?, ?, ?)`,
    );
    for (const [index, file] of files.entries()) insert.run(ids[index], batch.id, index, file.path, file.realPath);
  })();
  return ids;
}

/**
 * Ticks a file off: it is in the Library as `sourceId`, or it failed for a reason of its own (`error`, a message key),
 * which is not an interruption. The batch goes with its last waiting file. An id no longer on record changes nothing.
 */
export function settleImport(
  db: Database.Database,
  fileId: string,
  result: { sourceId: string } | { error: string },
): void {
  db.transaction(() => {
    const batchId = db
      .prepare(
        `UPDATE import_files SET state = ?, source_id = ?, error = ? WHERE id = ? AND state = 'waiting' RETURNING batch_id`,
      )
      .pluck()
      .get(
        "sourceId" in result ? "added" : "failed",
        "sourceId" in result ? result.sourceId : null,
        "error" in result ? result.error : null,
        fileId,
      ) as string | undefined;
    if (batchId === undefined) return;
    db.prepare(
      `DELETE FROM import_batches WHERE id = ? AND NOT EXISTS (
         SELECT 1 FROM import_files WHERE batch_id = import_batches.id AND state = 'waiting')`,
    ).run(batchId);
  })();
}

/** Drops the record of these imports: they ended with the app open, or the student does not want the files. */
export function forgetImports(db: Database.Database, batchIds: string[]): void {
  db.prepare(`DELETE FROM import_batches WHERE id IN (SELECT value FROM json_each(?))`).run(JSON.stringify(batchIds));
}

/** The student stopped these jobs in Attività. The import they came with is cancelled on purpose, so its rest is not offered. */
export function forgetStoppedImports(db: Database.Database, jobIds: string[]): void {
  db.prepare(
    `DELETE FROM import_batches WHERE id IN (
       SELECT json_extract(params_json, '$.batch.id') FROM jobs
       WHERE kind IN ('source-import', 'source-import-vision') AND id IN (SELECT value FROM json_each(?)))`,
  ).run(JSON.stringify(jobIds));
}

/** Moves the offer from the first screen to Attività ("Non ora"), where it stays across starts. */
export function setImportsAside(db: Database.Database, batchIds: string[]): void {
  db.prepare(`UPDATE import_batches SET later = 1 WHERE id IN (SELECT value FROM json_each(?))`).run(
    JSON.stringify(batchIds),
  );
}

type FileRow = {
  id: string;
  batchId: string;
  path: string;
  state: "waiting" | "added" | "failed";
  sourceId: string | null;
  error: string | null;
  inLibrary: number;
};

/**
 * Every import on record, oldest first, with the files that are missing from the Library, the ones that made it and the
 * ones that failed by themselves. It includes the imports running now, which only the page that runs them can tell
 * apart. `bytes` is null for a file that is no longer where it was picked.
 */
export async function lostImports(db: Database.Database) {
  const batches = db
    .prepare(`SELECT id, sort, later FROM import_batches ORDER BY created_at, rowid`)
    .all() as Array<{ id: string; sort: number; later: number }>;
  const rows = db
    .prepare(
      `SELECT f.id, f.batch_id AS batchId, f.path, f.state, f.source_id AS sourceId, f.error,
              EXISTS(SELECT 1 FROM sources s WHERE s.id = f.source_id AND s.status != 'removed') AS inLibrary
       FROM import_files f ORDER BY f.batch_id, f.position`,
    )
    .all() as FileRow[];
  const bytes = new Map(
    await Promise.all(
      rows
        .filter((row) => row.state === "waiting")
        .map(async (row) => {
          const found = await stat(row.path).catch(() => null);
          return [row.id, found?.isFile() ? found.size : null] as const;
        }),
    ),
  );
  return batches.map((batch) => {
    const mine = rows.filter((row) => row.batchId === batch.id);
    return {
      id: batch.id,
      later: batch.later === 1,
      sort: batch.sort === 1,
      total: mine.length,
      waiting: mine
        .filter((row) => row.state === "waiting")
        .map((row) => ({ id: row.id, name: basename(row.path), bytes: bytes.get(row.id) ?? null })),
      // A file that got in and was deleted since is not said to be there.
      added: mine.flatMap((row) =>
        row.state === "added" && row.sourceId && row.inLibrary ? [{ name: basename(row.path), sourceId: row.sourceId }] : [],
      ),
      failed: mine.flatMap((row) => (row.state === "failed" && row.error ? [{ name: basename(row.path), key: row.error }] : [])),
    };
  });
}

/** A file still waiting on record, with the request it came with, or null when it is not on record any more. */
export function lostFile(db: Database.Database, fileId: string) {
  const row = db
    .prepare(
      `SELECT f.path, f.real_path AS realPath, b.id AS batchId, b.folder, b.sort,
              (SELECT COUNT(*) FROM import_files o WHERE o.batch_id = b.id) AS total
       FROM import_files f JOIN import_batches b ON b.id = f.batch_id WHERE f.id = ? AND f.state = 'waiting'`,
    )
    .get(fileId) as
    | { path: string; realPath: string; batchId: string; folder: string | null; sort: number; total: number }
    | undefined;
  if (!row) return null;
  return {
    path: row.path,
    realPath: row.realPath,
    sort: row.sort === 1,
    // Files added together are one row in Attività, as they were the first time. A file added alone stands alone.
    batch: row.total > 1 ? { id: row.batchId, ...(row.folder ? { folder: row.folder } : {}) } : undefined,
  };
}

const EXTENSIONS = new Set(SOURCE_EXTENSIONS.map((ext) => `.${ext}`));

/**
 * The grant to read a recorded file again. The picker's own grant ended with the session that picked it. The record
 * stands in for it, because only a granted path is ever written there; the path must still lead to the same place, so a
 * link put there since cannot stand in for the file. Throws `import-file-missing` when nothing is there now, and
 * `file-access-denied` for anything else that is not the file the student picked.
 */
export function recordedFileGrant(file: PickedFile): FileGrant {
  let real: string;
  try {
    real = realpathSync(file.path);
  } catch {
    throw new Error("import-file-missing");
  }
  const grant = pickedFileGrant(file.path);
  if (
    real !== file.realPath ||
    grant.directory ||
    !EXTENSIONS.has(extname(file.path).toLowerCase()) ||
    !EXTENSIONS.has(extname(real).toLowerCase())
  )
    throw new Error("file-access-denied");
  return grant;
}
