import { basename } from "node:path";
import type Database from "better-sqlite3";
import { strFromU8 } from "fflate";
import { openZip } from "./zip-bounded";
import {
  parseChapterMarkdown,
  parseExercises,
} from "@politost/smartbook-parser";
import { chunkText, wholeSpans } from "./chunk";
import { latestDocument } from "./documents";
import { sectionCount } from "./details";
import { sharedFiles } from "./shared";
import { uuidv7 } from "../../shared/ids";
import { fileKindOf, isFileKind } from "../../shared/file-kind";
import { MATERIAL_KINDS, type MaterialKind } from "../../shared/linked-folders";
import type { PassageHit } from "./retrieve";
import { suggestSourceRebuild } from "../plans/views";
import { bookBoxes, boxLabels } from "../../shared/book-boxes";
import { containerLead } from "../../shared/math-delimiters";

/**
 * Tool-call tags a book generator leaked into the text (`</markdown>`, `</invoke>`…). content-core's validator calls
 * them an error, with this same pattern; Pyxis drops them so they are never indexed or cited as passage text (#35).
 */
const GENERATOR_MARKUP = /<\/?(?:markdown|invoke|parameter|function_calls|antml:[\w-]+|tool_use|tool_result)(?=[\s/>])[^>]*>/gi;

function readText(bytes: Uint8Array): string {
  return strFromU8(bytes).replace(GENERATOR_MARKUP, "");
}

type ChapterMeta = { id: string; number: number; title: string; file: string };

type SmartbookConfig = {
  id: string;
  title: string;
  version?: unknown;
  subject?: string;
  access?: string;
  chapters: ChapterMeta[];
};

export type ImportedSmartbook = {
  sourceId: string;
  title: string;
  chapters: number;
  passages: number;
  exercises: number;
};

/** Each passage of a paragraph repeats its boxes' names, so a made-up paragraph with thousands of boxes stores none. */
const MAX_LABELS = 100;

export type ParsedSmartbook = {
  config: SmartbookConfig;
  paragraphs: Array<{
    text: string;
    chapter: number;
    paragraph: string;
    /** The title in the paragraph's `## p1 | Title` line. */
    title?: string;
    /** The names of the paragraph's boxes with their numbers (`boxLabels`), when a box has one. */
    boxes?: string[];
    section: string;
    start: number;
    end: number;
  }>;
  exercises: Array<{
    question: string;
    solution: string | null;
    chapter: number | null;
    id: string;
    kind: string;
  }>;
};

export function parseSmartbook(bytes: Uint8Array): ParsedSmartbook {
  if (isEncrypted(bytes)) {
    throw new Error("encrypted-smartbook");
  }
  // Real output is counted, not the size the headers declare, and a member that is never read is never inflated.
  const entries = openZip(bytes, { maxEntries: 20_000, maxEntryBytes: 64 * 1024 * 1024, maxTotalBytes: 256 * 1024 * 1024 });
  const configKey = entries.names.find(
    (key) => key.endsWith("smartbook.json") && !key.includes("__MACOSX"),
  );
  if (!configKey) throw new Error("smartbook-json-missing");
  const prefix = configKey.slice(0, -"smartbook.json".length);
  const config = JSON.parse(strFromU8(entries.read(configKey)!)) as SmartbookConfig;
  if (config.access === "licensed") throw new Error("licensed-smartbook");

  const chapters = config.chapters.map((chapter) => {
    const raw = entries.read(`${prefix}chapters/${chapter.file}`);
    if (!raw) throw new Error("chapter-missing");
    return { chapter, parsed: parseChapterMarkdown(readText(raw), chapter.number) };
  });
  // A mention such as {{formula:1.5}} can sit in any chapter or exercise, so the formulas are indexed across the book.
  const formulas = new Map(chapters.flatMap(({ parsed }) => parsed.formulas.map((formula) => [formula.id, formula.latex] as const)));
  const paragraphs: ParsedSmartbook["paragraphs"] = [];
  for (const { chapter, parsed } of chapters) {
    for (const paragraph of parsed.paragraphs) {
      const content = formulaMentions(withFormulas(paragraph.content, parsed.formulas), formulas);
      const text = bookBoxes(content);
      const boxes = boxLabels(content);
      if (text)
        for (const chunk of text.length > 2800
          ? chunkText(text)
          : [{ text, start: 0, end: text.length }]) {
          paragraphs.push({
            ...chunk,
            chapter: chapter.number,
            paragraph: paragraph.id,
            title: paragraph.title,
            ...(boxes.length <= MAX_LABELS && boxes.some((label) => /\d$/.test(label)) ? { boxes } : {}),
            section: `${chapter.number}. ${chapter.title}`,
          });
        }
    }
  }
  const exercises: ParsedSmartbook["exercises"] = [];
  for (const name of ["esercizi.md", "esami.md"] as const) {
    const raw = entries.read(`${prefix}${name}`);
    if (!raw) continue;
    const kind = name === "esami.md" ? "esame" : "esercizio";
    for (const exercise of parseExercises(readText(raw), kind)) {
      exercises.push({
        question: bookBoxes(formulaMentions(exercise.question, formulas)),
        solution: exercise.solution == null ? null : bookBoxes(formulaMentions(exercise.solution, formulas)),
        chapter: exercise.chapter ?? null,
        id: exercise.id,
        kind,
      });
    }
  }
  return { config, paragraphs, exercises };
}

export function importSmartbook(
  db: Database.Database,
  bytes: Uint8Array,
  now = Date.now(),
): ImportedSmartbook {
  return storeSmartbook(db, parseSmartbook(bytes), now);
}

export function storeSmartbook(
  db: Database.Database,
  parsed: ParsedSmartbook,
  now = Date.now(),
  existingId?: string,
  /** The source has a name the student gave it, which stays. */
  keepTitle = false,
): ImportedSmartbook {
  const { config } = parsed;
  const sourceId = existingId ?? uuidv7(now);
  const documentId = uuidv7(now + 1);
  const smartbookId = uuidv7(now + 2);
  let passages = 0;
  let exercises = 0;

  const insertExercise = db.prepare(
    `INSERT INTO exercises (id, smartbook_id, passage_id, prompt, answer, locator_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );

  const run = db.transaction(() => {
    db.prepare(
      `INSERT INTO sources (id, kind, title, status, created_at, updated_at)
       VALUES (?, 'smartbook', ?, 'ready', ?, ?)
       ON CONFLICT(id) DO UPDATE SET kind = 'smartbook', title = ${keepTitle ? "title" : "excluded.title"}, status = 'ready', updated_at = excluded.updated_at`,
    ).run(sourceId, config.title, now, now);
    db.prepare(
      `INSERT INTO source_documents (id, source_id, version, tree_json, created_at)
       VALUES (?, ?, 1, ?, ?)`,
    ).run(
      documentId,
      sourceId,
      JSON.stringify({ chapters: config.chapters }),
      now,
    );
    db.prepare(
      `INSERT INTO smartbooks (id, source_id, meta_json, created_at) VALUES (?, ?, ?, ?)`,
    ).run(smartbookId, sourceId, JSON.stringify(config), now);

    passages = insertBookPassages(db, sourceId, documentId, 1, parsed, now);
    for (const exercise of parsed.exercises) {
      insertExercise.run(
        uuidv7(now + 10000 + exercises),
        smartbookId,
        null,
        exercise.question,
        exercise.solution,
        JSON.stringify({
          chapter: exercise.chapter,
          exercise: exercise.id,
          kind: exercise.kind,
        }),
        now,
      );
      exercises += 1;
    }
  });
  run();
  return {
    sourceId,
    title: config.title,
    chapters: config.chapters.length,
    passages,
    exercises,
  };
}

/**
 * A newer version of a smartbook the library already holds, published in place as the source's next document version.
 * Plans, cards and citations keep working: earlier passages stay, and only items citing a passage whose text is gone
 * from the new version are marked stale. Exercises keep their ids, matched by the book's own exercise id and kind, so
 * flags and history on them stay attached; one the new version dropped leaves the book (no `smartbook_id`) but its
 * row stays for whatever refers to it. The plans that use the book suggest Rebuild topics, which picks up new or
 * renumbered chapters. Everything is one transaction: a failure leaves the earlier version as it was.
 * `title` follows the book unless the student renamed it. Errors: `source-missing`.
 */
export function addSmartbookVersion(
  db: Database.Database,
  sourceId: string,
  parsed: ParsedSmartbook,
  input: { sha: string; catalog?: { id: string; version: string } },
  now = Date.now(),
): ImportedSmartbook {
  const { config } = parsed;
  let passages = 0;
  db.transaction(() => {
    const source = db
      .prepare(
        `SELECT s.title, b.id AS bookId, b.meta_json AS meta FROM sources s
         LEFT JOIN smartbooks b ON b.source_id = s.id
         WHERE s.id = ? AND s.kind = 'smartbook' AND s.status != 'removed'`,
      )
      .get(sourceId) as { title: string; bookId: string | null; meta: string | null } | undefined;
    if (!source) throw new Error("source-missing");
    const { n } = db
      .prepare(`SELECT COALESCE(MAX(version), 0) + 1 AS n FROM source_documents WHERE source_id = ?`)
      .get(sourceId) as { n: number };
    const documentId = uuidv7(now);
    db.prepare(
      `INSERT INTO source_documents (id, source_id, version, tree_json, created_at) VALUES (?, ?, ?, ?, ?)`,
    ).run(documentId, sourceId, n, JSON.stringify({ chapters: config.chapters }), now);
    passages = insertBookPassages(db, sourceId, documentId, n, parsed, now);

    // Only a citation whose exact text the new version no longer has goes out of date. A passage stored before Pyxis knew
    // the books' boxes still has their marks, and one stored before a formula kept its list item has other spaces around
    // it: neither is a change of the book.
    const words = (text: string) => bookBoxes(text).replace(/\s+/g, " ").trim();
    const kept = new Set(parsed.paragraphs.map((paragraph) => words(paragraph.text)));
    const markStale = db.prepare(`UPDATE item_passages SET stale = 1 WHERE passage_id = ?`);
    for (const cited of db
      .prepare(
        `SELECT DISTINCT p.id, p.text FROM item_passages ip JOIN passages p ON p.id = ip.passage_id
         WHERE p.source_id = ? AND p.document_id != ?`,
      )
      .all(sourceId, documentId) as Array<{ id: string; text: string }>)
      if (!kept.has(words(cited.text))) markStale.run(cited.id);

    let bookId = source.bookId;
    if (bookId)
      db.prepare(`UPDATE smartbooks SET meta_json = ? WHERE id = ?`).run(JSON.stringify(config), bookId);
    else {
      bookId = uuidv7(now + 1);
      db.prepare(`INSERT INTO smartbooks (id, source_id, meta_json, created_at) VALUES (?, ?, ?, ?)`).run(
        bookId,
        sourceId,
        JSON.stringify(config),
        now,
      );
    }
    const keyOf = (kind: unknown, id: unknown) => `${String(kind)}|${String(id)}`;
    const existing = new Map<string, string[]>();
    for (const row of db
      .prepare(`SELECT id, locator_json FROM exercises WHERE smartbook_id = ? ORDER BY created_at, rowid`)
      .all(bookId) as Array<{ id: string; locator_json: string | null }>) {
      const locator = row.locator_json
        ? (JSON.parse(row.locator_json) as { kind?: unknown; exercise?: unknown })
        : {};
      const key = keyOf(locator.kind, locator.exercise);
      existing.set(key, [...(existing.get(key) ?? []), row.id]);
    }
    const update = db.prepare(`UPDATE exercises SET prompt = ?, answer = ?, locator_json = ? WHERE id = ?`);
    const insert = db.prepare(
      `INSERT INTO exercises (id, smartbook_id, passage_id, prompt, answer, locator_json, created_at)
       VALUES (?, ?, NULL, ?, ?, ?, ?)`,
    );
    parsed.exercises.forEach((exercise, index) => {
      const locator = JSON.stringify({ chapter: exercise.chapter, exercise: exercise.id, kind: exercise.kind });
      const id = existing.get(keyOf(exercise.kind, exercise.id))?.shift();
      if (id) update.run(exercise.question, exercise.solution, locator, id);
      else insert.run(uuidv7(now + 10000 + index), bookId, exercise.question, exercise.solution, locator, now);
    });
    const detach = db.prepare(`UPDATE exercises SET smartbook_id = NULL WHERE id = ?`);
    for (const ids of existing.values()) for (const id of ids) detach.run(id);

    const oldTitle = source.meta ? (JSON.parse(source.meta) as { title?: unknown }).title : undefined;
    db.prepare(
      `UPDATE sources SET title = ?, blob_sha = ?, mime = 'application/vnd.politost.ptsb', status = 'ready',
         catalog_id = COALESCE(?, catalog_id), catalog_version = COALESCE(?, catalog_version), updated_at = ?
       WHERE id = ?`,
    ).run(
      source.title === oldTitle ? config.title : source.title,
      input.sha,
      input.catalog?.id ?? null,
      input.catalog?.version ?? null,
      now,
      sourceId,
    );
    suggestSourceRebuild(db, sourceId, now);
  })();
  return {
    sourceId,
    title: config.title,
    chapters: config.chapters.length,
    passages,
    exercises: parsed.exercises.length,
  };
}

function insertBookPassages(
  db: Database.Database,
  sourceId: string,
  documentId: string,
  version: number,
  parsed: ParsedSmartbook,
  now: number,
): number {
  const insert = db.prepare(
    `INSERT INTO passages
      (id, source_id, document_id, version, text, locator_json, section_path, char_start, char_end, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  parsed.paragraphs.forEach((paragraph, index) =>
    insert.run(
      uuidv7(now + index + 3),
      sourceId,
      documentId,
      version,
      paragraph.text,
      JSON.stringify({
        chapter: paragraph.chapter,
        paragraph: paragraph.paragraph,
        ...(paragraph.title ? { title: paragraph.title } : {}),
        // The whole paragraph's boxes on each of its passages: the reader joins them again before it numbers the boxes.
        ...(paragraph.boxes ? { boxes: paragraph.boxes } : {}),
      }),
      paragraph.section,
      paragraph.start,
      paragraph.end,
      now,
    ),
  );
  return parsed.paragraphs.length;
}

function formulaBody(latex: string): string {
  let body = latex.trim();
  if (body.startsWith("$$") && body.endsWith("$$"))
    body = body.slice(2, -2).trim();
  else if (body.startsWith("\\[") && body.endsWith("\\]"))
    body = body.slice(2, -2).trim();
  return body;
}

function displayLatex(latex: string): string {
  return `\n$$\n${formulaBody(latex)}\n$$\n`;
}

/**
 * `{{formula:1.5}}` in running text points at a formula the book numbers. The reader the app gives has no hover to show it,
 * so the mention becomes the formula itself: inline when it fits on a line, a display block for a multi-line one or an environment. The block's
 * lines, and the words after it, start as the line's quote or list item needs, or the block would end it. A number the
 * book has no formula for stays as it is, and the renderer reads it as a reference.
 */
function formulaMentions(text: string, formulas: Map<string, string>): string {
  if (!text.includes("{{formula:")) return text;
  return text.replace(/\{\{formula:([\d.]+)\}\}/g, (mention, id: string, at: number) => {
    const latex = formulas.get(id);
    if (latex === undefined) return mention;
    const body = formulaBody(latex);
    if (body === "") return mention;
    if (!/[\n$]|\\begin|\\\\/.test(body)) return `$${body}$`;
    const line = `\n${containerLead(text, at)}`;
    // Nothing follows on the line: a blank one here would space out the whole list.
    const ends = /^[ \t]*(?:\n|$)/.test(text.slice(at + mention.length));
    return `${line}$$${line}${body.replaceAll("\n", () => line)}${line}$$${ends ? "" : line}`;
  });
}

function withFormulas(
  content: string,
  formulas: Array<{ id: string; latex: string }>,
): string {
  let text = content;
  for (const formula of formulas) {
    text = text.replaceAll(`<!--FORMULA:${formula.id}-->`, () =>
      displayLatex(formula.latex),
    );
  }
  return text.trim();
}

function isEncrypted(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x54 &&
    bytes[2] === 0x53 &&
    bytes[3] === 0x42
  );
}

export type { PassageHit };

export function listSources(db: Database.Database) {
  const rows = db
    .prepare(
      `SELECT sources.id, title, kind, status, blob_sha AS blobSha, origin_url AS originUrl, fetched_at AS fetchedAt,
         sources.created_at AS addedAt,
         ${latestDocument("sources.id")} AS documentId,
         (SELECT count(*) FROM plan_sources ps WHERE ps.source_id = sources.id) AS planCount,
         EXISTS (SELECT 1 FROM plan_sources ps WHERE ps.source_id = sources.id AND ps.role = 'past_paper') AS pastPaper,
         (SELECT name FROM subjects WHERE subjects.id = sources.subject_id) AS subject,
         sources.subject_id AS subjectId, sources.subject_sort AS subjectSort, sources.chosen_kind AS chosenKind,
         lf.folder_id AS linkedFolderId, lf.missing_at AS linkedMissingAt, f.path AS linkedRoot,
         lf.rel_path AS linkedPath, ls.kinds_json AS folderKinds
       FROM sources
       LEFT JOIN linked_files lf ON lf.source_id = sources.id
       LEFT JOIN linked_folders f ON f.id = lf.folder_id
       LEFT JOIN linked_subfolders ls ON ls.folder_id = lf.folder_id AND ls.name = lf.subfolder
       WHERE status != 'removed' AND library = 1
       ORDER BY sources.created_at DESC`,
    )
    .all() as Array<{
    id: string;
    title: string;
    kind: string;
    status: string;
    blobSha: string | null;
    originUrl: string | null;
    fetchedAt: number | null;
    addedAt: number;
    documentId: string | null;
    planCount: number;
    pastPaper: number;
    subject: string | null;
    subjectId: string | null;
    subjectSort: string | null;
    chosenKind: string | null;
    linkedFolderId: string | null;
    linkedMissingAt: number | null;
    linkedRoot: string | null;
    linkedPath: string | null;
    folderKinds: string | null;
  }>;
  const lastPage = lastPageReader(db);
  const shared = sharedFiles(db);
  // The figure is the one the source panel shows for the current version, not a count of passages or of saved versions.
  return rows.map(({ documentId, linkedFolderId, linkedMissingAt, linkedRoot, linkedPath, folderKinds, pastPaper, chosenKind, ...source }) => {
    const pages = documentId ? lastPage(documentId) : null;
    const kindChosen = isFileKind(chosenKind);
    return {
    ...source,
    shared: shared.get(source.id) ?? null,
    pastPaper: pastPaper === 1,
    sections: documentId ? sectionCount(db, documentId) : 0,
    pages,
    fileKind: fileKindOf({
      kind: source.kind,
      title: source.title,
      pastPaper: pastPaper === 1,
      originUrl: source.originUrl,
      // The folders between the linked folder and the file, stored with the system's separator.
      folders: linkedPath ? linkedPath.split(/[\\/]/).slice(0, -1) : [],
      folderKinds: kindsOf(folderKinds),
      pages,
      chosenKind,
    }),
    kindChosen,
    // A file read in place from a linked folder, and whether the last look found it there.
    linked:
      linkedFolderId && linkedRoot
        ? { folderId: linkedFolderId, folder: basename(linkedRoot), missing: linkedMissingAt !== null }
        : null,
  };
  });
}

/** Reads the last page a document's passages point at: its length, for the rule that tells a book from a handout. */
export function lastPageReader(db: Database.Database): (documentId: string) => number | null {
  const lastPage = db
    .prepare(`SELECT MAX(CAST(json_extract(locator_json, '$.page') AS INTEGER)) FROM passages WHERE document_id = ?`)
    .pluck();
  return (documentId) => pageCount(lastPage.get(documentId));
}

/** A stored page number as a count, or null when the document has no pages. */
function pageCount(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : null;
}

/** The kinds of material setup stored for a linked subfolder, keeping only the ones this build knows. */
function kindsOf(json: string | null): MaterialKind[] {
  if (!json) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((kind): kind is MaterialKind => (MATERIAL_KINDS as readonly unknown[]).includes(kind)) : [];
  } catch {
    // A value that is not JSON says nothing about the folder's material.
    return [];
  }
}

/** The widest indent the viewer draws. */
const MAX_INDENT = 200;

/** The place stored with a passage. One from a file someone shared can hold anything, so a count is taken only as a number. */
function locatorOf(json: string | null): { breaks?: unknown; indent?: unknown } {
  const locator = json ? JSON.parse(json) : {};
  if (locator?.breaks === undefined && locator?.indent === undefined) return locator;
  const { breaks, indent } = locator;
  return {
    ...locator,
    breaks: typeof breaks === "number" ? breaks : undefined,
    indent: Number.isInteger(indent) && indent > 0 ? Math.min(indent, MAX_INDENT) : undefined,
  };
}

function mapPassages(
  rows: Array<{
    id: string;
    text: string;
    section_path: string | null;
    locator_json: string | null;
    char_start?: number;
  }>,
) {
  return rows.map((row) => ({
    id: row.id,
    text: row.text,
    sectionPath: row.section_path,
    // An excerpt or an imported plan can store a passage without its place.
    locator: locatorOf(row.locator_json) as {
      chapter?: number;
      paragraph?: string;
      boxes?: string[];
      breaks?: number;
      indent?: number;
    },
  }));
}

/**
 * The reading order of one document's passages: by page, slide or chapter, then as stored. OCR stores a scanned page
 * after the pages that had text, so stored order alone would put page 2 after page 3. Within one page or section the
 * passages are stored in order; `char_start` restarts in each section, so it is not used to sort.
 */
export function readingOrder(alias?: string): string {
  const column = (name: string) => (alias ? `${alias}.${name}` : name);
  const at = (key: string) => `json_extract(${column("locator_json")}, '$.${key}')`;
  return `COALESCE(${at("page")}, ${at("slide")}, ${at("chapter")}), ${column("rowid")}`;
}

/** `excerpts`: the text is only what an exam cites, so each row says whether the file goes on without it before it (`gap`). */
export function sourcePassages(db: Database.Database, sourceId: string, cited?: string, excerpts = false) {
  return viewerPassages(db, sourceId, undefined, cited, excerpts);
}

export function chapterPassages(
  db: Database.Database,
  sourceId: string,
  chapter: number,
  cited?: string,
  excerpts = false,
) {
  return viewerPassages(db, sourceId, chapter, cited, excerpts);
}

function isPlainText(db: Database.Database, sourceId: string): boolean {
  return db.prepare(`SELECT mime FROM sources WHERE id = ?`).pluck().get(sourceId) === "text/plain";
}

/**
 * The latest document's passages for the viewer: all of them in reading order, or one chapter's in stored order. The
 * paragraph that holds the `cited` passage is current, whichever of its pieces was cited. A file that isn't a book can
 * have a whole section, or all of its text, in one row: there only the paragraphs with the cited words are current.
 */
function viewerPassages(db: Database.Database, sourceId: string, chapter?: number, cited?: string, excerpts = false) {
  const rows = db
    .prepare(
      `SELECT id, text, section_path, locator_json, char_start, char_end FROM passages
       WHERE source_id = ? AND (? IS NULL OR json_extract(locator_json, '$.chapter') = ?)
         AND document_id = ${latestDocument("passages.source_id")}
       ORDER BY ${chapter === undefined ? readingOrder() : "rowid"}`,
    )
    .all(sourceId, chapter ?? null, chapter ?? null) as Array<{
    id: string;
    text: string;
    section_path: string | null;
    locator_json: string | null;
    char_start: number;
    char_end: number;
  }>;
  const places: Array<{ row: number; from: number }> = [];
  const mapped = mapPassages(rows);
  const merged = mergeViewerParagraphs(
    mapped.map((row, index) => ({
      ...row,
      current: row.id === cited,
      gap: excerpts && index > 0 && textMissingBetween(rows[index - 1]!, rows[index]!),
    })),
    rows.map((row) => row.char_start),
    places,
    isPlainText(db, sourceId),
  );
  const at = rows.findIndex((row) => row.id === cited);
  const place = places[at];
  const whole = place && merged[place.row];
  // The spaces a part of a text file starts with. The places above are counted without them.
  const indented = <T extends (typeof merged)[number]>(row: T): T =>
    row.locator.indent ? { ...row, text: " ".repeat(row.locator.indent) + row.text } : row;
  const shown = merged.map(indented);
  // The boxes of a book are numbered by row, so its rows stay as they are.
  if (!whole || whole.locator.chapter != null) return shown;
  const together = (index: number) => places[index]?.row === place.row;
  // The blank line between two pieces isn't in the joined text, but the places they were read from tell it was there.
  const blankLine = (index: number) => {
    const { breaks } = mapped[index]!.locator;
    return breaks === undefined ? rows[index]!.char_start - (rows[index - 1]!.char_start + rows[index - 1]!.text.length) > 1 : breaks > 1;
  };
  const next = together(at + 1) ? rows[at + 1]! : null;
  const to = place.from + rows[at]!.text.length;
  const [start, end] = paragraphsHolding(whole.text, place.from, to, {
    starts: together(at - 1) && blankLine(at) ? [place.from] : [],
    ends: next && blankLine(at + 1) ? [to] : [],
  });
  const before = whole.text.slice(0, start).trimEnd();
  const after = next ? whole.text.slice(end).trimStart() : "";
  const marked = { ...whole, ...(before ? { gap: false } : {}), id: before ? rows[at]!.id : whole.id, text: whole.text.slice(start, next ? end : undefined).trim() };
  shown.splice(
    place.row,
    1,
    ...(before ? [indented({ ...whole, text: before, current: false }), marked] : [indented(marked)]),
    ...(next && after ? [{ ...whole, gap: false, id: next.id, text: after, current: false }] : []),
  );
  return shown;
}

/** More characters than the spaces and blank lines two neighbouring passages are stored without. */
const HOLE = 20;

/**
 * Whether the file has text between two of its cited passages, in reading order, that didn't come with them.
 * shortcut: the end of a page or section isn't recorded, so text missing there, or whole sections skipped, goes unnoticed
 * unless a page number does too, record each section's length in the exam's file if it matters.
 */
function textMissingBetween(
  before: { section_path: string | null; locator_json: string | null; char_end: number },
  after: { section_path: string | null; locator_json: string | null; char_start: number },
): boolean {
  const place = (row: { locator_json: string | null }) =>
    (row.locator_json ? JSON.parse(row.locator_json) : {}) as { page?: number; slide?: number; chapter?: number; paragraph?: string };
  const [from, to] = [place(before), place(after)];
  const same =
    before.section_path === after.section_path &&
    (["page", "slide", "chapter", "paragraph"] as const).every((key) => from[key] === to[key]);
  if (same) return after.char_start - before.char_end > HOLE;
  const jump = (to.page ?? to.slide ?? 0) - (from.page ?? from.slide ?? 0) > 1;
  return jump || after.char_start > HOLE;
}

/** How far beyond the cited words a mark may reach to take in a whole paragraph: about one more stored piece. */
const MARK_SLACK = 1400;

/**
 * Where the mark for what is between `from` and `to` starts and ends in `text`: at whole paragraphs, or at whole lines
 * when a paragraph is very long, or at the cited words themselves when its lines are too. Code, math and tables are never
 * cut. `known` are more places where a paragraph starts or ends.
 */
function paragraphsHolding(text: string, from: number, to: number, known: { starts: number[]; ends: number[] }): [number, number] {
  const spans = wholeSpans(text);
  const free = (n: number) => !spans.some((span) => n > span.start && n < span.end);
  const around = (n: number) => spans.filter((span) => n > span.start && n < span.end);
  // An indented line still belongs to the list item above it.
  const paragraphs = [...text.matchAll(/\n{2,}(?=\S)/g)];
  const lines = [...text.matchAll(/\n+(?=\S)/g)];
  const after = (gaps: RegExpExecArray[]) => gaps.map((gap) => gap.index + gap[0].length);
  const before = (gaps: RegExpExecArray[]) => gaps.map((gap) => gap.index);
  const nearest = (n: number, side: -1 | 1, places: number[][], edge: number) => {
    for (const [index, found] of places.entries()) {
      const usable = found.filter((place) => (place - n) * side >= 0 && free(place));
      const near = usable.length > 0 ? usable.reduce((a, b) => ((b - a) * side < 0 ? b : a)) : edge;
      if (index === places.length - 1 || Math.abs(near - n) <= MARK_SLACK) return near;
    }
    return edge;
  };
  return [
    nearest(from, -1, [[0, ...after(paragraphs), ...known.starts], after(lines), [from, ...around(from).map((span) => span.start)]], 0),
    nearest(to, 1, [[...before(paragraphs), ...known.ends, text.length], before(lines), [to, ...around(to).map((span) => span.end)]], text.length),
  ];
}

/**
 * Where each passage asked for sits: its source, the source's title (also for a file that left the Library or was only
 * attached), its place and the version of the file it was read from, without its text, in the order asked. A passage
 * that is gone is left out.
 */
export function passagePlaces(db: Database.Database, passageIds: readonly string[]) {
  if (passageIds.length === 0) return [];
  const rows = db
    .prepare(
      `SELECT p.id, p.source_id, p.locator_json, p.section_path, s.title, d.version
       FROM passages p LEFT JOIN sources s ON s.id = p.source_id LEFT JOIN source_documents d ON d.id = p.document_id
       WHERE p.id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(passageIds)) as Array<{
    id: string;
    source_id: string | null;
    locator_json: string | null;
    section_path: string | null;
    title: string | null;
    version: number | null;
  }>;
  const byId = new Map(rows.map((row) => [row.id, row]));
  return passageIds.flatMap((id) => {
    const row = byId.get(id);
    if (!row) return [];
    return [
      {
        passageId: row.id,
        sourceId: row.source_id ?? "",
        sourceTitle: row.title ?? "",
        locator: row.locator_json ? (JSON.parse(row.locator_json) as PassageHit["locator"]) : {},
        sectionPath: row.section_path,
        ...(row.version != null ? { version: row.version } : {}),
      },
    ];
  });
}

export function passagesAround(db: Database.Database, passageId: string) {
  const row = db
    .prepare(
      `SELECT id, source_id, document_id, locator_json FROM passages WHERE id = ?`,
    )
    .get(passageId) as
    | {
        id: string;
        source_id: string | null;
        document_id: string | null;
        locator_json: string | null;
      }
    | undefined;
  if (!row) return [];
  const locator = row.locator_json
    ? (JSON.parse(row.locator_json) as PassageHit["locator"])
    : {};
  const filter =
    row.source_id && locator.chapter != null
      ? {
          sql: `json_extract(locator_json, '$.chapter') = ?`,
          value: locator.chapter,
        }
      : row.source_id && locator.page != null
        ? {
            sql: `json_extract(locator_json, '$.page') = ?`,
            value: locator.page,
          }
        : row.source_id && locator.slide != null
          ? {
              sql: `json_extract(locator_json, '$.slide') = ?`,
              value: locator.slide,
            }
          : null;
  const docClause = row.document_id ? "AND document_id = ?" : "";
  const docArgs = row.document_id ? [row.document_id] : [];
  const rows = (
    filter
      ? db
          .prepare(
            `SELECT id, text, section_path, locator_json, char_start, char_end FROM passages
             WHERE source_id = ? ${docClause} AND ${filter.sql}
             ORDER BY rowid`,
          )
          .all(row.source_id, ...docArgs, filter.value)
      : db
          .prepare(
            `SELECT id, text, section_path, locator_json, char_start, char_end FROM passages WHERE id = ?`,
          )
          .all(passageId)
  ) as Array<{
    id: string;
    text: string;
    section_path: string | null;
    locator_json: string | null;
    char_start?: number;
  }>;
  const merged = mergeViewerParagraphs(
    rows.map((item) => ({
      id: item.id,
      sourceId: row.source_id ?? "",
      text: item.text,
      sectionPath: item.section_path,
      locator: locatorOf(item.locator_json) as PassageHit["locator"],
      current: item.id === passageId,
    })),
    rows.map((item) => item.char_start ?? 0),
  );
  // The viewer reads merged paragraphs; a quote of the citation needs the cited passage's own words.
  const own = rows.find((item) => item.id === passageId)?.text;
  return merged.map((item): (typeof merged)[number] & { quote?: string } =>
    item.current && own !== undefined ? { ...item, quote: own } : item,
  );
}

/**
 * One chapter of a parsed package as the reader shows it, the same paragraphs a stored book gives for that chapter, for
 * a book read before it is added: nothing is stored, so the ids only tell the paragraphs apart.
 */
export function parsedChapter(parsed: ParsedSmartbook, chapter: number): Array<{ id: string; text: string; boxes?: string[] }> {
  const own = parsed.paragraphs.filter((paragraph) => paragraph.chapter === chapter);
  return mergeViewerParagraphs(
    own.map((paragraph, index) => ({
      id: `${chapter}:${index}`,
      text: paragraph.text,
      sectionPath: paragraph.section,
      locator: {
        chapter: paragraph.chapter,
        paragraph: paragraph.paragraph,
        ...(paragraph.title ? { title: paragraph.title } : {}),
        ...(paragraph.boxes ? { boxes: paragraph.boxes } : {}),
      },
    })),
    own.map((paragraph) => paragraph.start),
  ).map(({ id, text, boxes }) => ({ id, text, boxes }));
}

/**
 * What stood between two pieces of one text. Passages are stored without the spaces around them. Those of a text file
 * record the line breaks that were there (`breaks`). For the others, and for the files read before that was recorded, it
 * is told from the pieces and from whether there was more than one character. Beside a box or a table the blank line that
 * was there comes back: with a plain line break, Markdown would read what follows as more of the box or as another row.
 */
function gapBetween(before: string, after: string, breaks: number | undefined, wide: boolean, plain: boolean): string {
  if (breaks !== undefined) return breaks > 1 ? "\n\n" : breaks === 1 ? "\n" : " ";
  const last = before.slice(before.lastIndexOf("\n") + 1).trimStart();
  if (wide) return [">", "|"].some((mark) => last.startsWith(mark) || after.startsWith(mark)) ? "\n\n" : "\n";
  // The panel keeps the line breaks of a text file, so a long line that was cut at a space must not get one there.
  return plain && !/[.!?:;]$/.test(last) && !/^(?:[-*+•|>#]|\d+[.)])/.test(after) ? " " : "\n";
}

/**
 * The rows as the viewer shows them, the pieces of one paragraph joined again. `places`, when given, is filled with where
 * each piece went: the row it is in now and where it starts there. `plain` says they are from a text file.
 */
function mergeViewerParagraphs<
  T extends {
    text: string;
    locator: { chapter?: number; paragraph?: string; boxes?: string[]; breaks?: number; indent?: number };
    sectionPath?: string | null;
    current?: boolean;
    gap?: boolean;
  },
>(rows: T[], starts: number[], places: Array<{ row: number; from: number }> = [], plain = false): Array<T & { boxes?: string[] }> {
  const result: Array<T & { boxes?: string[] }> = [];
  let end = 0;
  // What stood before a passage is not part of the place it was read from.
  const placeOf = (locator: T["locator"]) => JSON.stringify({ ...locator, breaks: undefined, indent: undefined });
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const start = starts[i] ?? 0;
    const previous = result.at(-1);
    if (
      start > 0 &&
      previous &&
      !row.gap &&
      placeOf(previous.locator) === placeOf(row.locator) &&
      previous.sectionPath === row.sectionPath
    ) {
      const overlap = Math.max(0, end - start);
      const gap = start > end ? gapBetween(previous.text, row.text, row.locator.breaks, start - end > 1, plain) : "";
      places.push({ row: result.length - 1, from: previous.text.length + gap.length - overlap });
      previous.text += gap + row.text.slice(overlap);
      if (row.current) previous.current = true;
      end = Math.max(end, start + row.text.length);
    } else {
      result.push({ ...row, ...(row.locator.boxes ? { boxes: row.locator.boxes } : {}) });
      places.push({ row: result.length - 1, from: 0 });
      end = start + row.text.length;
    }
  }
  return result;
}

/** The newest smartbook format the bundled reader (`@politost/content-core`) knows: a test keeps the two the same. */
export const NEWEST_SPEC = "1.6";

/** Whether the reader knows a book's format: every one up to the newest, written "1.3" or, in the first books, "1". */
export function isKnownSpec(spec: string): boolean {
  const parts = (text: string) => /^(\d+)(?:\.(\d+))?$/.exec(text)?.slice(1).map((part) => Number(part ?? 0));
  const [major, minor] = parts(spec) ?? [Infinity, 0];
  const [newestMajor, newestMinor] = parts(NEWEST_SPEC)!;
  return major! < newestMajor! || (major === newestMajor && minor! <= newestMinor!);
}

export function smartbookMeta(db: Database.Database, sourceId: string) {
  const row = db
    .prepare(
      `SELECT b.meta_json FROM smartbooks b JOIN sources s ON s.id = b.source_id WHERE b.source_id = ? AND s.kind = 'smartbook'`,
    )
    .get(sourceId) as { meta_json: string } | undefined;
  if (!row) return null;
  const meta = JSON.parse(row.meta_json) as SmartbookConfig & {
    authors?: unknown;
    author?: unknown;
    version?: unknown;
    specVersion?: unknown;
  };
  const authors = Array.isArray(meta.authors)
    ? meta.authors.filter(
        (item): item is string =>
          typeof item === "string" && item.trim() !== "",
      )
    : typeof meta.author === "string" && meta.author.trim() !== ""
      ? [meta.author]
      : [];
  const spec =
    meta.specVersion == null || meta.specVersion === ""
      ? null
      : String(meta.specVersion);
  return {
    title: meta.title,
    authors,
    version:
      meta.version == null || meta.version === "" ? null : String(meta.version),
    specVersion: spec,
    knownSpec: spec == null || isKnownSpec(spec),
  };
}

export function smartbookChapters(db: Database.Database, sourceId: string) {
  const row = db
    .prepare(
      `SELECT b.meta_json FROM smartbooks b JOIN sources s ON s.id = b.source_id WHERE b.source_id = ? AND s.kind = 'smartbook'`,
    )
    .get(sourceId) as { meta_json: string } | undefined;
  if (!row) return [];
  const meta = JSON.parse(row.meta_json) as SmartbookConfig;
  return meta.chapters.map((chapter) => ({
    number: chapter.number,
    title: chapter.title,
  }));
}
