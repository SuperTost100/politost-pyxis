import type Database from "better-sqlite3";
import { readFileSync, statSync } from "node:fs";
import { MAX_PLAN_PASSAGES, type PlanFile } from "../../shared/plan-file";
import { uuidv7 } from "../../shared/ids";
import { MAX_SOURCE_BYTES } from "../../shared/source-types";
import { readBlob } from "../blobs";
import { latestReading, PlanFileError } from "./file";

/**
 * SHR-05 "found in library": embeds the stored original of a library source in place of a missing one, with the text
 * the library source was read as. A source that was never read comes without `wholeText`, so the import reads it.
 * `libraryFor` maps a source index in the file to a library source; the hash must match what the plan
 * expects, and importPlan verifies the bytes again. Call before `importPlan`.
 */
export function withLibraryOriginals(
  db: Database.Database,
  workspace: string | undefined,
  input: PlanFile & { libraryFor?: Record<string, string> },
): PlanFile {
  const { libraryFor, ...file } = input;
  if (!libraryFor || !Object.keys(libraryFor).length) return file;
  if (!workspace) throw new PlanFileError("no-workspace");
  let { documents, passages } = file;
  const sources = file.sources?.map((source, index) => {
    const libraryId = libraryFor[String(index)];
    if (!libraryId || source.data !== undefined) return source;
    const row = db
      .prepare("SELECT blob_sha FROM sources WHERE id = ?")
      .get(libraryId) as { blob_sha: string | null } | undefined;
    if (!source.sha || row?.blob_sha !== source.sha)
      throw new PlanFileError("library-mismatch");
    const path = readBlob(workspace, source.sha).file;
    const size = statSync(path).size;
    if (size > MAX_SOURCE_BYTES || (source.bytes != null && size !== source.bytes))
      throw new PlanFileError("library-mismatch");
    const id = source.id ?? uuidv7();
    const filled = { ...source, id, data: readFileSync(path).toString("base64") };
    const reading = latestReading(db, libraryId);
    if (!reading || (passages?.length ?? 0) + reading.passages.length > MAX_PLAN_PASSAGES) return filled;
    const whole = withReading(id, source.sha, reading, documents ?? [], passages ?? []);
    documents = whole.documents;
    passages = whole.passages;
    return { ...filled, wholeText: true as const };
  });
  return { ...file, ...(sources ? { sources } : {}), ...(documents ? { documents } : {}), ...(passages ? { passages } : {}) };
}

type Documents = NonNullable<PlanFile["documents"]>;
type Passages = NonNullable<PlanFile["passages"]>;

/**
 * Adds a library source's reading to the file as the latest one of `sourceId`. A passage the file already cites keeps
 * its ID and moves to its place in the reading, so its citation opens in the whole text. One the library read
 * differently stays in the file's own, older reading.
 */
function withReading(
  sourceId: string,
  sourceSha: string,
  reading: { document: Documents[number]; passages: Passages },
  documents: Documents,
  passages: Passages,
): { documents: Documents; passages: Passages } {
  const documentId = uuidv7();
  const version = Math.max(0, ...documents.filter((d) => d.sourceId === sourceId).map((d) => d.version)) + 1;
  // By the text itself and not its hash, so a passage whose text was altered stays for the import to refuse.
  const exact = (p: Passages[number]) => JSON.stringify([p.text, p.locator]);
  // Its place in the file, without the line breaks and the indent a newer reading records before it, which an older one doesn't have.
  const place = (p: Passages[number]) => JSON.stringify([p.text, { ...(p.locator as object | null), breaks: undefined, indent: undefined }]);
  const placed = new Set<Passages[number]>();
  const citedAt = new Map<Passages[number], Passages[number]>();
  for (const key of [exact, place]) {
    const cited = new Map<string, Passages>();
    // From the end, so that `pop` gives the first of several alike.
    for (const p of passages.toReversed()) {
      if (p.sourceId !== sourceId || placed.has(p)) continue;
      const alike = cited.get(key(p));
      if (alike) alike.push(p);
      else cited.set(key(p), [p]);
    }
    for (const p of reading.passages) {
      const same = citedAt.has(p) ? undefined : cited.get(key(p))?.pop();
      if (!same) continue;
      citedAt.set(p, same);
      placed.add(same);
    }
  }
  const read = reading.passages.map((p) => {
    const same = citedAt.get(p);
    return { ...p, id: same?.id ?? uuidv7(), textSha: same?.textSha ?? p.textSha, sourceId, documentId, version, sourceSha };
  });
  return {
    documents: [...documents, { ...reading.document, id: documentId, sourceId, version }],
    passages: [...passages.filter((p) => !placed.has(p)), ...read],
  };
}
