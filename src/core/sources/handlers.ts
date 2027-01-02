import { fetchSnapshot, linkExcerpt, parseLinkUrl } from "./link";
import { blobSize } from "../blobs";
import { sourceDetails } from "./details";
import { latestDocument } from "./documents";
import { statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import type Database from "better-sqlite3";
import { IpcError, isAbort } from "../../shared/ipc";
import { titleText } from "../../shared/spoken-math";
import type { Extractor } from "./documents";
import {
  downloadModel,
  embeddingReady,
  embedTexts,
  indexModelVectors,
  embeddingConsent,
  setEmbeddingConsent,
} from "./embed";
import type { Runner } from "../jobs/runner";
import {
  enqueueReextract,
  enqueueRefresh,
  hasUnfinishedJob,
  heldMark,
  isHeldReading,
  enqueueSourceFile,
  enqueueSourceData,
  SourceExists,
  assertLocalOcrReady,
  markInterruptedImports,
  registerSourceJobs,
  type Extraction,
  sourceTitle,
  importGroup,
  unlockPdfImport,
} from "./jobs";
import { retrieveWithModel, setRetrievalModel } from "./retrieve";
import { PASTE_MIN } from "./paste";
import { listImportable, MAX_FOLDER_FILES } from "./folder";
import { checkLinkPath, linkedFolders } from "./linked";
import { linkedFile } from "./linked-file";
import { sourceError } from "./errors";
import { addExpectedFile, sharedFiles } from "./shared";
import { readOldSharedFiles, rereadOldFiles } from "./reread";
import { citedNow, panelPage, panelSource, readOriginal } from "./panel";
import { markForSorting, moveSource, registerLibrarySort, sortEnded, sortingNow, sortView, startLibrarySort } from "./library-subjects";
import { watchFolder } from "./linked-watch";
import type { LinkMode } from "../../shared/linked-folders";
import type { FileKind } from "../../shared/file-kind";
import type { GenerateInput } from "../engine/generate";
import {
  extForMime,
  plansUsing,
  promoteSource,
  removeSource,
  renameSource,
  setChosenKind,
} from "./manage";
import { registerOcrJob, startScan, stopOrphanScans, waitingScans } from "./ocr-job";
import {
  downloadOcrLanguage,
  OCR_LANGUAGES,
  ocrConsent,
  ocrDataStatus,
  setOcrConsent,
  sweepStaleOcrScratch,
} from "./ocr-data";
import { runSourceWorker } from "./worker-client";
import { existingSourceFor, isDuplicateBlob, qualityFlags, reusableSourceFor } from "./quality";
import {
  beginImport,
  forgetImports,
  lostFile,
  lostImports,
  setImportsAside,
  settleImport,
  type PickedFile,
} from "./lost-imports";
import {
  downloadBook,
  fetchCatalog,
  httpsTransport,
  isNewerBook,
  type BooksTransport,
  type CatalogBook,
} from "./books";
import { bookState, linkCatalogBooks, linkedBookSource } from "./book-update";
import { createBookReading } from "./book-reading";
import { compareToPlans, storedSyllabus, syllabusFor } from "./syllabus";
import { maxSourceBytes, MAX_SOURCE_BYTES } from "../../shared/source-types";
import {
  chapterPassages,
  listSources,
  passagePlaces,
  passagesAround,
  parsedChapter,
  smartbookChapters,
  smartbookMeta,
  sourcePassages,
} from "./smartbook";

/** How long a catalog read answers the Library's checks before books.politost.it is asked again. */
const CATALOG_FRESH_MS = 5 * 60_000;
/** Where an end-to-end run's OCR data comes from: a local server standing in for GitHub. Unset outside those runs. */
const e2eOcrBase = () => (process.env.PYXIS_E2E === "1" ? process.env.PYXIS_E2E_OCR_BASE : undefined);
/** Test seam: the request to choose subjects fails, so a spec can check that the import around it does not. */
const e2eSortFails = () => process.env.PYXIS_E2E === "1" && process.env.PYXIS_E2E_SORT_FAILS === "1";

/** An import that found its material already a source answers with that source instead of failing. */
function sameSource(err: unknown) {
  return err instanceof SourceExists
    ? { sourceId: err.sourceId, existing: true as const, title: err.title, chapters: 0, passages: 0, exercises: 0 }
    : undefined;
}

const LINK_ERRORS: Record<string, string> = {
  "folder-missing": "sources.linked.errors.missing",
  "folder-inside-data": "sources.linked.errors.insideData",
  "folder-overlap": "sources.linked.errors.overlap",
  "linked-folder-missing": "sources.linked.errors.missing",
};

function linkError(err: unknown): never {
  if (err instanceof IpcError) throw err;
  const message = err instanceof Error ? err.message : "";
  const key = LINK_ERRORS[message];
  if (key) throw new IpcError("invalid", key, {}, message);
  throw new IpcError("invalid-output", "sources.linked.errors.failed", {}, message);
}

export function sourceHandlers(
  db: Database.Database,
  workspace: string,
  runner: Runner,
  /** Checks a listed file against the folder grant. Returns the path to read, or throws. */
  authorizeFile: (path: string) => string = (path) => path,
  work: typeof runSourceWorker = runSourceWorker,
  /** Where the free PoliTost books come from. Tests read them from a folder. */
  booksTransport: BooksTransport = httpsTransport,
  linkOptions: {
    /** The app's own data folder, which a linked folder may not lie in. The workspace is always protected. */
    userData?: string;
    /** Stands in for the engine that names subjects, in tests. */
    run?: GenerateInput["run"];
    /** Folder watches. Tests pass null so nothing is watched. */
    watch?: typeof watchFolder | null;
    /** Tells the window the Library changed without a job, as when a linked file went missing. */
    onChange?: () => void;
    /** How long after the start what earlier versions left unread is read, in ms. */
    rereadDelay?: number;
  } = {},
) {
  const modelDir = join(workspace, "models", "e5");
  const tess = join(workspace, "runtimes", "tesseract");
  // Folders an earlier process left while reading a photo, from a crash or a quit mid-OCR.
  sweepStaleOcrScratch(tess);
  // A scan whose job a quit interrupted resumes below. One queued without a job goes back to needs-ocr, pages kept.
  stopOrphanScans(db);
  setRetrievalModel(async (text, signal) => {
    if (!embeddingConsent(db) || !embeddingReady(modelDir)) return null;
    return (await embedTexts(modelDir, [text], signal, true))[0] ?? null;
  });
  /** Starts reading a scan for the student when they already agreed to local OCR and its data is on this computer. */
  const autoScan = async (sourceIds: string[]) => {
    if (!sourceIds.length || !ocrConsent(db) || (await ocrDataStatus(tess)).state !== "ready") return;
    for (const sourceId of sourceIds) {
      try {
        startScan(db, runner, sourceId);
      } catch {
        // Removed or read meanwhile. The Library still offers the scan if it waits for text.
      }
    }
  };
  // Linked files are hashed in the extract worker, as a folder scan is, so core never holds their bytes.
  const hashInWorker = (paths: string[], maxBytes: number, signal?: AbortSignal) =>
    work<Array<string | null>>("extract-worker", { mode: "hash", paths, maxBytes }, signal);
  registerSourceJobs(db, workspace, runner, undefined, {
    onScan: (sourceId) => void autoScan([sourceId]),
    hash: hashInWorker,
  });
  const protectedPaths = [workspace, ...(linkOptions.userData ? [linkOptions.userData] : [])];
  const linked = linkedFolders({
    db,
    runner,
    protectedPaths,
    hash: hashInWorker,
    storedSize: (sha) => blobSize(workspace, sha),
    ocrReady: async () => (await ocrDataStatus(tess)).state === "ready",
    run: linkOptions.run,
    watch: linkOptions.watch === undefined ? watchFolder : linkOptions.watch,
    onChange: linkOptions.onChange,
  });
  registerLibrarySort(db, runner, { run: linkOptions.run });
  registerOcrJob(db, workspace, runner, {
    readPages: (path, pages, signal, ext) =>
      work<{ count: number; pages: Array<{ page: number; text: string; section?: string }> }>(
        "extract-worker",
        { path, ext, tess, mode: ext === ".pdf" ? "ocr-pdf" : "ocr-pictures", pages },
        signal,
      ),
    requireData: () => requireOcrData(),
    onReady: (sourceId) => {
      if (embeddingConsent(db) && embeddingReady(modelDir)) runner.start("source-index", { sourceId, ...heldMark(db, sourceId) });
    },
  });
  runner.register("source-index", {
    jobClass: "local",
    unlisted: (params) => isHeldReading(params) || (params as { unasked?: unknown } | null)?.unasked === true,
    title: (params) => sourceTitle(db, params),
    group: (params) => importGroup(db, params),
    steps: [
      {
        name: "index",
        label: "sources.jobs.vectors",
        async run(ctx) {
          if (!embeddingConsent(db) || !embeddingReady(modelDir))
            return { count: 0 };
          const { sourceId } = ctx.params as { sourceId: string };
          const count = await indexModelVectors(db, modelDir, ctx.signal, sourceId);
          await compareToPlans(db, modelDir, sourceId, ctx.signal);
          return { count };
        },
      },
    ],
  });
  // One step per language, so the job's progress moves as each file is verified and kept. Retry re-checks the files
  // already on disk and fetches only what is missing or altered.
  runner.register("ocr-data-download", {
    jobClass: "local",
    steps: OCR_LANGUAGES.map((lang) => ({
      name: lang,
      label: "sources.jobs.ocrData",
      async run(ctx: { signal: AbortSignal }) {
        if (!ocrConsent(db)) throw new Error("ocr-data-declined");
        await downloadOcrLanguage(tess, lang, ctx.signal, { base: e2eOcrBase() });
        // The last language makes the data ready: scans that waited for it start now, without another press, and the
        // photos in linked folders, left unread until now, are read.
        await autoScan(waitingScans(db));
        if ((await ocrDataStatus(tess)).state === "ready") void linked.syncAll();
        return { lang };
      },
    })),
  });
  runner.register("embedding-download", {
    jobClass: "local",
    steps: [
      {
        name: "download",
        label: "sources.jobs.download",
        async run(ctx) {
          if (!embeddingConsent(db)) throw new Error("embed-declined");
          await downloadModel(modelDir, ctx.signal);
          return { ready: true };
        },
      },
      {
        name: "index",
        label: "sources.jobs.vectors",
        async run(ctx) {
          const count = await indexModelVectors(db, modelDir, ctx.signal);
          const sources = db.prepare("SELECT id FROM sources WHERE status != 'removed'").all() as Array<{ id: string }>;
          for (const source of sources) {
            ctx.signal.throwIfAborted();
            await compareToPlans(db, modelDir, source.id, ctx.signal);
          }
          return { count };
        },
      },
    ],
  });
  // Imports, indexing and downloads cut off by a quit or a crash cost no engine use, so they carry on by themselves.
  // A photo waiting on its vision engine keeps waiting for the student. Only what is left still needs a Resume, and
  // its source says it was interrupted.
  runner.resumeLocal([
    "source-import",
    "source-import-vision",
    "source-index",
    "ocr-data-download",
    "embedding-download",
    "source-ocr",
  ]);
  markInterruptedImports(db);
  // Linked folders are looked at again once core is up, after the jobs above are back in place, and watched while
  // Pyxis runs. The walks wait for the next turn so they never hold core's start.
  setImmediate(() => {
    if (db.open) void linked.start();
  });
  // What earlier versions left unread is read once the start is over, so it doesn't slow it down.
  const readWhatWasLeft = async () => {
    if (!db.open) return;
    readOldSharedFiles(db, workspace, runner);
    await rereadOldFiles({
      db,
      workspace,
      read: ({ path, ext }) => work<Extraction>("extract-worker", { path, ext, tess }),
      hash: hashInWorker,
      onRead: (sourceId) => {
        if (embeddingConsent(db) && embeddingReady(modelDir)) runner.start("source-index", { sourceId, unasked: true });
        linkOptions.onChange?.();
      },
    });
  };
  setTimeout(() => {
    // The next start tries again, so a full disk now costs the student nothing.
    readWhatWasLeft().catch((error: unknown) => console.error("pyxis: files from an earlier version were not read again", error));
  }, linkOptions.rereadDelay ?? 20_000).unref();
  // A download cancelled because consent was withdrawn can still say running while its cancel unwinds. Agreeing again
  // in that moment must start a new download instead of joining the one that is stopping.
  const withdrawn = new Set<string>();
  const activeJob = (kind: string) =>
    runner.list().find((job) => job.kind === kind && ["queued", "running"].includes(job.state) && !withdrawn.has(job.id))?.id;
  const activeOcrDownload = () => activeJob("ocr-data-download");
  // The catalog read last, so the Library can check for new versions each time its list changes without asking
  // books.politost.it again. A download (add or update) always reads it fresh.
  let catalog: { at: number; books: CatalogBook[] } | null = null;
  const readCatalog = async (signal?: AbortSignal, fresh = false) => {
    if (!fresh && catalog && Date.now() - catalog.at < CATALOG_FRESH_MS) return catalog.books;
    const books = await fetchCatalog(booksTransport, signal);
    catalog = { at: Date.now(), books };
    return books;
  };
  /** One catalog book, from the catalog as read in the last minutes: the address and checksum are never the window's. */
  const catalogBook = async (id: string, signal?: AbortSignal) => {
    const book = (await readCatalog(signal)).find((item) => item.id === id);
    if (!book) throw new Error("books-missing");
    return book;
  };
  /**
   * The copy of a catalog book the student added (it is in the Library), once its read is over, found from the link the
   * import wrote on the source (`catalog_id`) and nothing else: a book that was added opens with no network, whatever
   * the catalog says now. A copy kept hidden for an exam after the book left the Library is not "added" here.
   */
  const addedBook = (catalogId: string) =>
    db
      .prepare(
        `SELECT id, title, catalog_version AS version, blob_sha AS sha FROM sources
         WHERE catalog_id = ? AND kind = 'smartbook' AND status = 'ready' AND library = 1
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(catalogId) as { id: string; title: string; version: string | null; sha: string | null } | undefined;
  /** The source holding this exact package once its read is over, so a reader of the book needs no package at all. */
  const storedBook = (book: CatalogBook): string | null => existingSourceFor(db, book.sha256, { ready: true });
  // The book being read before it is added, in memory only.
  const reading = createBookReading();
  /**
   * Where a reader gets a free book from, in one order for the list of its chapters and for their text, so a reader always
   * has the text of the book whose chapters it lists: the copy in the Library; else the package held in memory, whatever
   * the catalog lists by now; else the catalog's book, from a stored copy of that exact package or from a download. A
   * chapter read that names the package its list came from (`listed`) never gets another one: when the catalog has moved on
   * and that package is neither held nor stored, the book changed.
   */
  const resolveBook = async (id: string, signal?: AbortSignal, listed?: string | null) => {
    // A reader that was shown the chapters of a package (`listed`) is answered from that package or not at all, so the
    // Library copy answers only when it is that package (an update in place or a newer version added gives it another).
    const added = addedBook(id);
    if (added && (!listed || added.sha === listed))
      return { from: "library" as const, sourceId: added.id, title: added.title, version: added.version ?? "", sha: added.sha };
    const held = reading.heldFor(id);
    if (held && (!listed || held.sha === listed)) return { from: "held" as const, parsed: held.parsed, sha: held.sha };
    const book = await catalogBook(id, signal);
    if (listed && book.sha256 !== listed) {
      const kept = existingSourceFor(db, listed, { ready: true });
      if (kept) return { from: "stored" as const, sourceId: kept, book };
      throw new Error("books-changed");
    }
    const stored = storedBook(book);
    if (stored) return { from: "stored" as const, sourceId: stored, book };
    const { parsed } = await reading.open(book, booksTransport, maxSourceBytes(".ptsb"), signal);
    return { from: "downloaded" as const, parsed, book };
  };

  const requireOcrData = async () => {
    const { state } = await ocrDataStatus(tess);
    if (state !== "ready") throw new Error(`ocr-data-${state}`);
  };
  return {
    /**
     * The free PoliTost books, each with the library source it already is, if any, and whether a newer version can
     * update that source in place. Only called while the books list or the Library is open.
     */
    async books(signal?: AbortSignal) {
      try {
        const books = await readCatalog(signal);
        linkCatalogBooks(db, books);
        return books.map((book) => ({
          id: book.id,
          title: book.title,
          subject: book.subject,
          authors: book.authors,
          version: book.version,
          chapters: book.chapters,
          bytes: book.bytes,
          ...bookState(db, book),
        }));
      } catch (err) {
        sourceError(err);
      }
    },
    /**
     * Downloads a free book and imports it as a smartbook. The catalog is read again here, so the package address and
     * checksum never come from the renderer. A book already in the library is returned as it is.
     */
    async importBook(input: { id: string; subjectId?: string }, signal?: AbortSignal) {
      try {
        const book = (await readCatalog(signal, true)).find(
          (item) => item.id === input.id,
        );
        if (!book) throw new Error("books-missing");
        const subjectGone = () =>
          Boolean(input.subjectId) && !db.prepare(`SELECT 1 FROM subjects WHERE id = ?`).get(input.subjectId);
        // Where the book goes: the shelf the student added it from. A subject that is gone refuses before anything is downloaded.
        if (subjectGone()) throw new Error("subject-missing");
        // `created` is true only when this add made the source, so a caller undoing its own add leaves a copy that was
        // already here.
        const place = (result: { sourceId: string; jobId?: string; title: string; subject: string; created: boolean }) => {
          if (input.subjectId) moveSource(db, result.sourceId, { subjectId: input.subjectId });
          return result;
        };
        // An older version already here is used as it is. Its row offers the update.
        const existing =
          existingSourceFor(db, book.sha256) ?? linkedBookSource(db, book.id);
        if (existing) {
          // A copy a chat or a plan file brought in joins the library, so the book shows there.
          promoteSource(db, existing);
          return place({ sourceId: existing, title: book.title, subject: book.subject, created: false });
        }
        // A book the student opened first is already here, checked against the catalog: it is not downloaded again.
        const bytes =
          reading.bytesOf(book) ??
          (await downloadBook(book, booksTransport, maxSourceBytes(".ptsb"), signal));
        // The download took time: the shelf may be gone by now, and then nothing is imported.
        if (subjectGone()) throw new Error("subject-missing");
        let imported;
        try {
          imported = enqueueSourceData(db, workspace, runner, bytes, ".ptsb", book.title, undefined, undefined, {
            id: book.id,
            version: book.version,
          });
        } catch (err) {
          // The book arrived another way while it downloaded: that copy is the book.
          if (err instanceof SourceExists)
            return place({ sourceId: err.sourceId, title: book.title, subject: book.subject, created: false });
          throw err;
        }
        // The held package stays until its time is up: a reader still open on the book goes on from it.
        return place({
          sourceId: imported.sourceId,
          jobId: imported.jobId,
          title: book.title,
          subject: book.subject,
          // A book whose reading was stopped was already here.
          created: !imported.again,
        });
      } catch (err) {
        sourceError(err);
      }
    },
    /**
     * Reads a free book that is not in the library: downloads it as an add would (checked against the catalog) and
     * returns its chapters. Nothing is stored; see `book-reading.ts`. A book the student already has is read the same way.
     */
    async bookPreview(input: { id: string }, signal?: AbortSignal) {
      try {
        const found = await resolveBook(input.id, signal);
        if (found.from === "library")
          return { title: found.title, subject: "", version: found.version, chapters: smartbookChapters(db, found.sourceId), package: found.sha };
        if (found.from === "held") {
          const { config } = found.parsed;
          return {
            title: config.title,
            subject: config.subject ?? "",
            version: typeof config.version === "string" ? config.version : "",
            chapters: config.chapters.map((chapter) => ({ number: chapter.number, title: chapter.title })),
            package: found.sha,
          };
        }
        const { book } = found;
        return {
          title: book.title,
          subject: book.subject,
          version: book.version,
          chapters:
            found.from === "stored"
              ? smartbookChapters(db, found.sourceId)
              : found.parsed.config.chapters.map((chapter) => ({ number: chapter.number, title: chapter.title })),
          package: book.sha256,
        };
      } catch (err) {
        sourceError(err);
      }
    },
    async bookChapter(input: { id: string; chapter: number; package?: string | null }, signal?: AbortSignal) {
      try {
        const found = await resolveBook(input.id, signal, input.package);
        return found.from === "library" || found.from === "stored"
          ? chapterPassages(db, found.sourceId, input.chapter).map(({ id, text, boxes }) => ({ id, text, boxes }))
          : parsedChapter(found.parsed, input.chapter);
      } catch (err) {
        sourceError(err);
      }
    },
    /**
     * Updates a free book in place to the version the catalog lists now: the same source gets the new package as its
     * next version, through the import job. A book that plans use needs `confirmed` (`started: false`, `inUse`), and
     * nothing is downloaded until then. The catalog is read again and the package checked against it, as for Add.
     * Errors: `source-missing` (also a removed book), `source-busy`, `book-up-to-date`, and the download's `books-*`.
     */
    async updateBook(input: { sourceId: string; confirmed: boolean }, signal?: AbortSignal) {
      try {
        const read = () => db
          .prepare(
            `SELECT catalog_id AS catalogId, catalog_version AS version, blob_sha AS sha FROM sources
             WHERE id = ? AND kind = 'smartbook' AND status != 'removed'`,
          )
          .get(input.sourceId) as
          { catalogId: string | null; version: string | null; sha: string | null } | undefined;
        let source = read();
        if (!source) throw new Error("source-missing");
        // A book imported before the link existed is linked first, as the books list would.
        if (!source.catalogId) {
          linkCatalogBooks(db, await readCatalog(signal));
          source = read() ?? source;
        }
        if (hasUnfinishedJob(db, input.sourceId)) throw new Error("source-busy");
        const inUse = plansUsing(db, input.sourceId);
        if (inUse > 0 && !input.confirmed) return { started: false, inUse };
        const book = source.catalogId
          ? (await readCatalog(signal, true)).find((item) => item.id === source.catalogId)
          : undefined;
        if (!book || !isNewerBook(book, source)) throw new Error("book-up-to-date");
        const bytes = await downloadBook(book, booksTransport, maxSourceBytes(".ptsb"), signal);
        const queued = enqueueSourceData(
          db,
          workspace,
          runner,
          bytes,
          ".ptsb",
          book.title,
          undefined,
          input.sourceId,
          { id: book.id, version: book.version },
        );
        return { started: true, inUse, jobId: queued.jobId, version: book.version };
      } catch (err) {
        sourceError(err);
      }
    },
    async linkPreview(input: { url: string }, signal?: AbortSignal) {
      try {
        const snapshot = await fetchSnapshot(
          input.url,
          undefined,
          undefined,
          signal,
        );
        return {
          title: titleText(snapshot.title),
          excerpt: linkExcerpt(snapshot.markdown),
          kind: snapshot.pdf ? ("pdf" as const) : ("web" as const),
          bytes: snapshot.pdf?.byteLength ?? null,
        };
      } catch (error) {
        sourceError(error);
      }
    },
    list() {
      const failure = db.prepare(
        `SELECT id, error FROM jobs WHERE kind IN ('source-import', 'source-import-vision') AND state = 'failed'
         AND error IS NOT NULL AND json_extract(params_json, '$.sourceId') = ?
         ORDER BY created_at DESC LIMIT 1`,
      );
      // The scan job the jobs list still shows for this source: reading, interrupted, failed or cancelled.
      const scanJob = db.prepare(
        `SELECT id FROM jobs WHERE kind = 'source-ocr' AND dismissed = 0
         AND state IN ('queued', 'running', 'interrupted', 'failed', 'cancelled')
         AND json_extract(params_json, '$.sourceId') = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      );
      const sorting = sortingNow(db);
      const sortEnds = sortEnded(db);
      return listSources(db).map(({ subjectSort, ...source }) => {
        // A missing original is shown without an invented size.
        const bytes = source.blobSha ? blobSize(workspace, source.blobSha) : null;
        // Only a stored comparison is read: the list never embeds or recomputes anything.
        const off = source.planCount > 0
          ? (storedSyllabus(db, source.id) ?? []).reduce((sum, check) => sum + check.off, 0)
          : 0;
        // A failed import keeps its reason on the job until the student dismisses it, so the row can say why.
        const failed =
          source.status === "failed"
            ? (failure.get(source.id) as { id: string; error: string } | undefined)
            : undefined;
        const scan =
          source.status === "needs-ocr" || source.status === "ocr-queued" || source.status === "failed"
            ? (scanJob.get(source.id) as { id: string } | undefined)
            : undefined;
        return {
          ...source,
          sort: sortView(subjectSort, source.id, sorting, sortEnds),
          bytes,
          ...(off > 0 ? { syllabusOff: off } : {}),
          ...(failed ? { error: failed.error, errorJobId: failed.id } : {}),
          ...(scan ? { scanJobId: scan.id } : {}),
        };
      });
    },
    async importFile(input: {
      path: string;
      batch?: { id: string; folder?: string };
      sort?: boolean;
      /** The file's id in the record of its import (`importBegin`), ticked off as the source is stored. */
      file?: string;
    }) {
      try {
        await assertLocalOcrReady(db, workspace, extname(input.path).toLowerCase());
        return await enqueueSourceFile(db, workspace, runner, input.path, undefined, input.batch, undefined, (sourceId) => {
          if (input.sort) markForSorting(db, sourceId);
          if (input.file) settleImport(db, input.file, { sourceId });
        });
      } catch (err) {
        const same = sameSource(err);
        if (same) {
          if (input.file) settleImport(db, input.file, { sourceId: same.sourceId });
          return same;
        }
        sourceError(err);
      }
    },
    /**
     * Records the files of an import before the first is added, so a shutdown in the middle can be told at the next
     * start (`lost-imports.ts`). The paths passed the file grants at the IPC boundary; a null one did not, and has no
     * place in the record. The ids answer in the same order.
     */
    importBegin(input: { id: string; folder?: string; sort?: boolean; files: Array<PickedFile | null> }) {
      const known = input.files.filter((file) => file !== null);
      const ids = known.length ? beginImport(db, input, known) : [];
      let next = 0;
      return { files: input.files.map((file) => (file ? ids[next++]! : null)) };
    },
    /** Ticks off a file `sources.import` did not: one already in the Library, or one that failed for its own reasons. */
    importSettle(input: { file: string; sourceId: string } | { file: string; error: string }) {
      settleImport(db, input.file, input);
      return { ok: true as const };
    },
    /** The imports ended with the app open, or the student closed the offer: nothing of them is offered again. */
    importForget(input: { ids: string[] }) {
      forgetImports(db, input.ids);
      return { ok: true as const };
    },
    importsAside(input: { ids: string[] }) {
      setImportsAside(db, input.ids);
      return { ok: true as const };
    },
    lostImports() {
      return lostImports(db);
    },
    /** The recorded path of a file an import lost, for the IPC boundary to check and read. Null once it is settled. */
    lostFile(fileId: string): PickedFile | null {
      return lostFile(db, fileId);
    },
    /**
     * Adds a file an interrupted import lost, with what was chosen for that import: its folder's name in Attività and
     * whether Pyxis picks the subject. `path` is the copy the IPC boundary made of the recorded file. A file that is a
     * source already is used as it is, and comes into the Library if a chat or a plan kept it out. Null when the file is
     * not on record any more.
     */
    async importLost(input: { file: string; path: string }, signal?: AbortSignal) {
      const lost = lostFile(db, input.file);
      if (!lost) return null;
      const seen = await this.preview({ path: input.path }, signal);
      if (seen.existingSourceId) {
        const sourceId = seen.existingSourceId;
        db.transaction(() => {
          promoteSource(db, sourceId);
          settleImport(db, input.file, { sourceId });
        })();
        return { sourceId, existing: true as const };
      }
      const added = await this.importFile({ ...input, batch: lost.batch, sort: lost.sort });
      if ("existing" in added) return { sourceId: added.sourceId, existing: true };
      return { sourceId: added.sourceId, existing: false, jobId: added.jobId };
    },
    paste(input: { title: string; text: string; sort?: boolean }) {
      try {
        const text = input.text.replace(/\r\n/g, "\n").trim();
        if (text.length < PASTE_MIN) throw new Error("paste-short");
        const added = enqueueSourceData(
          db,
          workspace,
          runner,
          new TextEncoder().encode(text),
          ".txt",
          input.title.trim() || "Notes",
        );
        if (input.sort) markForSorting(db, added.sourceId);
        return added;
      } catch (err) {
        const same = sameSource(err);
        if (same) return same;
        sourceError(err);
      }
    },
    async link(input: { url: string; sort?: boolean }) {
      try {
        const url = parseLinkUrl(input.url);
        const added = enqueueSourceData(
          db,
          workspace,
          runner,
          new Uint8Array(),
          ".md",
          url.hostname,
          url.href,
        );
        if (input.sort) markForSorting(db, added.sourceId);
        return added;
      } catch (err) {
        const same = sameSource(err);
        if (same) return same;
        sourceError(err);
      }
    },
    /** Chooses the subjects of the files one Library add brought in, as one job (see `library-subjects.ts`). */
    sortSubjects(input: { sourceIds: string[] }) {
      if (e2eSortFails()) throw new Error("sort refused");
      return { jobId: startLibrarySort(db, runner, input.sourceIds) };
    },
    /** Puts a source in the subject the student chose, existing or new. Errors: `subject-missing`. */
    move(input: { sourceId: string; subjectId: string } | { sourceId: string; name: string }) {
      try {
        return moveSource(db, input.sourceId, "name" in input ? { name: input.name } : { subjectId: input.subjectId });
      } catch (err) {
        if (err instanceof IpcError) throw err;
        sourceError(err);
      }
    },
    /**
     * Links folders the student picked, read in place from now on, and names their subjects (see `linked.ts`). The
     * paths passed the folder grant at the IPC boundary; here they must also lie outside the workspace and the app's
     * data. Errors: `folder-missing`, `folder-inside-data`, `folder-overlap`.
     */
    async linkFolders(input: { paths: string[]; mode: LinkMode }, signal?: AbortSignal) {
      try {
        const paths = input.paths.map((path) => checkLinkPath(path, protectedPaths));
        return { folders: await linked.link({ paths, mode: input.mode }, signal) };
      } catch (err) {
        if (signal?.aborted || isAbort(err)) throw err;
        linkError(err);
      }
    },
    async confirmFolders(input: {
      folders: Array<{ folderId: string; subjects: Array<{ key: string; name: string; skipped: boolean }> }>;
    }) {
      try {
        return await linked.confirm(input);
      } catch (err) {
        linkError(err);
      }
    },
    linkedFolders() {
      return linked.list();
    },
    /** Reads one linked folder again now. Errors: `linked-folder-missing`. */
    rereadFolder(input: { folderId: string }) {
      try {
        linked.reread(input.folderId);
        return { ok: true as const };
      } catch (err) {
        linkError(err);
      }
    },
    /**
     * Unlinks a folder: its files leave the Library, kept for the citations, and nothing on disk changes (see
     * `linked.ts`). Errors: `linked-folder-missing`.
     */
    unlinkFolder(input: { folderId: string }) {
      try {
        return linked.unlink(input.folderId);
      } catch (err) {
        linkError(err);
      }
    },
    /**
     * Points a linked folder that moved at the place the student found it, when its files are there. The path passed
     * the folder grant at the IPC boundary. Errors: `folder-missing`, `folder-inside-data`, `folder-overlap`,
     * `linked-folder-missing`.
     */
    async relocateFolder(input: { folderId: string; path: string }) {
      try {
        return await linked.relocate(input.folderId, checkLinkPath(input.path, protectedPaths));
      } catch (err) {
        linkError(err);
      }
    },
    async scanFolder(input: { path: string }, signal?: AbortSignal) {
      signal?.throwIfAborted();
      const files: string[] = [];
      const listing = listImportable(input.path);
      for (const file of listing.files) {
        try {
          files.push(authorizeFile(file));
        } catch {
          /* A file outside the grant is not offered. */
        }
      }
      // The worker streams each file through SHA-256, so core never holds the bytes.
      const hashes = files.length
        ? await work<Array<string | null>>(
            "extract-worker",
            { mode: "hash", paths: files, maxBytes: MAX_SOURCE_BYTES },
            signal,
          )
        : [];
      return {
        files: files.map((file, index) => ({
          path: file,
          name: basename(file),
          duplicate: hashes[index] ? isDuplicateBlob(db, hashes[index]!) : false,
        })),
        cappedFiles: listing.cappedFiles,
        cappedDepth: listing.cappedDepth,
        cappedEntries: listing.cappedEntries,
        unreadable: listing.unreadable,
        limit: MAX_FOLDER_FILES,
      };
    },
    async preview(input: { path: string }, signal?: AbortSignal) {
      signal?.throwIfAborted();
      try {
        const ext = extname(input.path).toLowerCase();
        const maxBytes = maxSourceBytes(ext);
        const size = statSync(input.path).size;
        if (size > maxBytes) throw new Error("source-too-big");
        if (size === 0) throw new Error("source-empty");
        // Hash and blur decode run in the worker. Core only looks the hash up.
        const { sha, variance } = await work<{ sha: string; variance: number | null }>(
          "extract-worker",
          { path: input.path, ext, mode: "quality", maxBytes },
          signal,
        );
        const flags = qualityFlags({
          duplicate: isDuplicateBlob(db, sha),
          variance,
        });
        const existingSourceId = reusableSourceFor(db, sha);
        return {
          duplicate: flags.includes("duplicate"),
          blurry: flags.includes("blurry"),
          // The source to use instead of importing the same bytes a second time. It may be hidden in a chat or a plan
          // file, so the caller promotes it before using it.
          ...(existingSourceId ? { existingSourceId } : {}),
        };
      } catch (err) {
        sourceError(err);
      }
    },
    rename(input: { sourceId: string; title: string }) {
      try {
        renameSource(db, input.sourceId, input.title);
        return { ok: true as const };
      } catch (err) {
        sourceError(err);
      }
    },
    setKind(input: { sourceId: string; kind: FileKind }) {
      try {
        setChosenKind(db, input.sourceId, input.kind);
        return { ok: true as const };
      } catch (err) {
        sourceError(err);
      }
    },
    async replace(input: { sourceId: string; path: string }) {
      try {
        return await enqueueSourceFile(
          db,
          workspace,
          runner,
          input.path,
          input.sourceId,
        );
      } catch (err) {
        sourceError(err);
      }
    },
    /** Adds the file a shared exam came without. `added: false` when it is not the one the exam was made from. */
    async addShared(input: { sourceId: string; path: string }) {
      try {
        return await addExpectedFile(db, workspace, runner, input);
      } catch (err) {
        sourceError(err);
      }
    },
    /** SRC-12: read the stored original again as a new version. A source plans use needs `confirmed`. */
    async reextract(input: { sourceId: string; confirmed: boolean }) {
      try {
        const row = db
          .prepare(`SELECT mime FROM sources WHERE id = ? AND status != 'removed'`)
          .get(input.sourceId) as { mime: string | null } | undefined;
        const ext = row ? extForMime(row.mime) : undefined;
        if (ext) await assertLocalOcrReady(db, workspace, ext);
        return enqueueReextract(db, workspace, runner, input.sourceId, input.confirmed);
      } catch (err) {
        sourceError(err);
      }
    },
    /**
     * Fetches a link source's address again and reads a changed page as its next version. A source plans use needs
     * `confirmed`. `unchanged` when the page is the copy already saved.
     */
    async refresh(input: { sourceId: string; confirmed: boolean }, signal?: AbortSignal) {
      try {
        return await enqueueRefresh(db, workspace, runner, input.sourceId, input.confirmed, signal);
      } catch (err) {
        if (signal?.aborted || isAbort(err)) throw err;
        sourceError(err);
      }
    },
    /** Runs again an import that stopped on a locked PDF, with the password for that one read. Nothing keeps it. */
    unlockPdf(input: { jobId: string; password: string }) {
      try {
        return unlockPdfImport(db, runner, input.jobId, input.password);
      } catch (err) {
        sourceError(err);
      }
    },
    /** SRC-08: sections of the source that sit off each plan's syllabus. Local vectors only, no engine request. */
    syllabus(input: { sourceId: string }, signal?: AbortSignal) {
      return syllabusFor(db, modelDir, input.sourceId, signal);
    },
    promote(input: { sourceId: string }) {
      try {
        promoteSource(db, input.sourceId);
        return { ok: true as const };
      } catch (err) {
        sourceError(err);
      }
    },
    remove(input: { sourceId: string; confirmed: boolean }) {
      try {
        const result = removeSource(db, input.sourceId, input.confirmed);
        // An import or index still working on the source stops, so it does not keep reading a file nobody sees. It also
        // leaves Attività, where resuming it could only fail.
        if (result.removed) {
          const jobs = db
            .prepare(
              `SELECT id FROM jobs WHERE kind IN ('source-import', 'source-import-vision', 'source-index', 'source-ocr')
               AND json_extract(params_json, '$.sourceId') = ? AND state <> 'succeeded'`,
            )
            .all(input.sourceId) as Array<{ id: string }>;
          for (const job of jobs) runner.discard(job.id);
        }
        return result;
      } catch (err) {
        sourceError(err);
      }
    },
    /** Disk truth for the OCR language data, plus the student's saved answer and the download job if one is active. Never downloads. */
    async ocrDataState() {
      const { state, totalBytes } = await ocrDataStatus(tess);
      const jobId = activeOcrDownload();
      return { consent: ocrConsent(db), state, totalBytes, languages: OCR_LANGUAGES, ...(jobId ? { jobId } : {}) };
    },
    /**
     * Installs the OCR data without asking: the window calls this once setup is done, and when a screen needs the data.
     * Starts the download job, or joins the one running, unless the data is ready or the student turned it off. A
     * download that stopped earlier is dismissed first, so Attività keeps one row for it. Files that are there but still
     * could not be read after the status check's tries start nothing: a download would not touch them, and a job that
     * only fails would leave a row in Attività for a lock that passes. The screens show the state, and Try again
     * (`ocrData`) starts the job, which checks again and ends as failed with `ocr-data-unreadable` if it still cannot.
     */
    async ocrDataAuto() {
      if (!ocrConsent(db)) return { state: "off" as const };
      const { state } = await ocrDataStatus(tess);
      if (state === "ready") return { state: "ready" as const };
      const running = activeOcrDownload();
      if (running) return { state: "missing" as const, jobId: running };
      if (state === "unreadable") return { state: "unreadable" as const };
      // End-to-end runs download only from the local server a spec names, never from GitHub.
      if (process.env.PYXIS_E2E === "1" && !e2eOcrBase()) return { state: "missing" as const };
      for (const job of runner.list())
        if (job.kind === "ocr-data-download" && ["failed", "cancelled", "interrupted"].includes(job.state))
          runner.dismiss(job.id);
      return { state: "missing" as const, jobId: runner.start("ocr-data-download") };
    },
    /** Saves the answer. Agreeing starts, or re-attaches to, the one download job. Declining is only saved. */
    async ocrData(input: { consent: boolean }) {
      setOcrConsent(db, input.consent);
      if (!input.consent) {
        // Withdrawing stops a download in progress: the abort reaches the fetch and the check before the file is kept.
        const running = activeOcrDownload();
        if (running) {
          withdrawn.add(running);
          runner.cancel(running);
        }
        return { state: "off" as const };
      }
      if ((await ocrDataStatus(tess)).state === "ready") return { state: "ready" as const };
      return { state: "missing" as const, jobId: activeOcrDownload() ?? runner.start("ocr-data-download") };
    },
    embedState() {
      return { consent: embeddingConsent(db), ready: embeddingReady(modelDir) };
    },
    async embed(input: { consent: boolean }) {
      setEmbeddingConsent(db, input.consent);
      if (!input.consent) {
        // Turning local search off stops the model download, as withdrawing OCR consent does. Indexing checks the
        // answer before each batch.
        const running = activeJob("embedding-download");
        if (running) {
          withdrawn.add(running);
          runner.cancel(running);
        }
        return { state: "off" as const };
      }
      // A second click joins the download already running instead of starting another.
      const jobId = activeJob("embedding-download") ?? runner.start("embedding-download");
      return { state: "missing" as const, jobId };
    },
    async search(input: { query: string }, signal?: AbortSignal) {
      return (await retrieveWithModel(db, input.query, { signal })).hits;
    },
    /** The facts the source details panel shows. Reads only what is stored; nothing is embedded or estimated. */
    details(input: { sourceId: string }) {
      return sourceDetails(db, input.sourceId);
    },
    chapters(input: { sourceId: string }) {
      return smartbookChapters(db, input.sourceId);
    },
    meta(input: { sourceId: string }) {
      const book = smartbookMeta(db, input.sourceId);
      if (book) return book;
      // A photo has no smartbook metadata. It keeps which path read it.
      const row = db
        .prepare(
          `SELECT s.title, d.tree_json FROM sources s
           JOIN source_documents d ON d.source_id = s.id
           WHERE s.id = ? AND s.kind = 'image' ORDER BY d.version DESC LIMIT 1`,
        )
        .get(input.sourceId) as
        { title: string; tree_json: string } | undefined;
      const extractor = row
        ? (JSON.parse(row.tree_json) as { extractor?: Extractor }).extractor
        : undefined;
      return row && extractor
        ? {
            title: row.title,
            authors: [],
            version: null,
            specVersion: null,
            knownSpec: true,
            extractor,
          }
        : null;
    },
    /**
     * Reads a scan in core, page by page, as a job the window only watches: closing or reloading it does not stop the
     * reading. A second press joins the run already going and resumes an interrupted one.
     */
    async ocr(input: { sourceId: string }) {
      // Pages come from the stored file, or the linked one. A source without either has nothing to read, so it is
      // refused before it is queued.
      const stored = db.prepare(`SELECT blob_sha FROM sources WHERE id = ?`).get(input.sourceId) as
        { blob_sha: string | null } | undefined;
      const file = linkedFile(db, input.sourceId);
      if (stored && !stored.blob_sha && (!file || file.missing)) sourceError(new Error("source-file-missing"));
      // A missing language file is reported now, with the download card, rather than as a failed job.
      try {
        await requireOcrData();
      } catch (err) {
        sourceError(err);
      }
      try {
        return { status: "ocr-queued" as const, jobId: startScan(db, runner, input.sourceId) };
      } catch (err) {
        sourceError(err);
      }
    },
    passage(input: { passageId: string }) {
      return passagesAround(db, input.passageId);
    },
    places(input: { passageIds: string[] }) {
      return passagePlaces(db, input.passageIds);
    },
    viewerDocument(input: { sourceId?: string; passageId?: string }) {
      const row = db
        .prepare(
          `SELECT s.id, s.title, s.kind, s.blob_sha, s.status, d.tree_json, d.version,
        (SELECT MAX(version) FROM source_documents WHERE source_id = s.id) AS latest
        FROM sources s LEFT JOIN source_documents d ON d.id = COALESCE(
          (SELECT document_id FROM passages WHERE id = ?),
          ${latestDocument("s.id")})
        WHERE s.id = COALESCE((SELECT source_id FROM passages WHERE id = ?), ?)`,
        )
        .get(
          input.passageId ?? null,
          input.passageId ?? null,
          input.sourceId ?? null,
        ) as
        | {
            id: string;
            title: string;
            kind: string;
            blob_sha: string | null;
            status: string;
            tree_json: string | null;
            version: number;
            latest: number;
          }
        | undefined;
      if (!row) return null;
      const tree = row.tree_json
        ? (JSON.parse(row.tree_json) as { blobSha?: string; kind?: string })
        : {};
      return {
        sourceId: row.id,
        title: row.title,
        kind: tree.kind ?? row.kind,
        // Removed from the Library, or its folder unlinked: the citation keeps its text, and the viewer says so.
        removed: row.status === "removed",
        blobSha:
          tree.blobSha ?? (row.version === row.latest ? row.blob_sha : null),
        excerpt: input.passageId
          ? ((
              db
                .prepare("SELECT text FROM passages WHERE id = ?")
                .get(input.passageId) as { text: string } | undefined
            )?.text ?? null)
          : null,
      };
    },
    chapter(input: { sourceId: string; chapter: number; paragraph?: string; passageId?: string }) {
      const excerpts = sharedFiles(db, input.sourceId).size > 0;
      const cited = input.passageId && citedNow(db, input.passageId);
      const rows =
        smartbookChapters(db, input.sourceId).length === 0
          ? sourcePassages(db, input.sourceId, cited, excerpts)
          : chapterPassages(db, input.sourceId, input.chapter, cited, excerpts);
      return rows.map((row) => ({
        ...row,
        sourceId: input.sourceId,
        current: row.current || (Boolean(input.paragraph) && row.locator.paragraph === input.paragraph),
      }));
    },
    panel(input: { sourceId?: string; passageId?: string }) {
      return panelSource(db, workspace, input);
    },
    panelPage(input: { sourceId?: string; passageId?: string; unit: "page" | "slide"; n: number }) {
      return panelPage(db, input);
    },
    async readOriginal(input: { sourceId?: string; passageId?: string; start: number; length: number }) {
      try {
        return await readOriginal(db, workspace, input);
      } catch (err) {
        // A file gone between the check and the read is missing too. The panel shows its missing state on this code.
        const code = (err as NodeJS.ErrnoException | null)?.code;
        if ((err instanceof Error && err.message === "source-file-missing") || code === "ENOENT")
          throw new IpcError("source-file-missing", "sources.fileMissing", {}, "source-file-missing");
        sourceError(err);
      }
    },
  };
}
