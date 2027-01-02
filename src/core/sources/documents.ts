import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { strFromU8, strToU8, zipSync } from "fflate";
import { UNREAD_FORMULA } from "../../shared/unread-formula";
import { chunkText } from "./chunk";
import { replaceTables } from "./docx-tables";
import { equationInCell, equationText, replaceEquations } from "./equations";
import { uuidv7 } from "../../shared/ids";
import { putBlob } from "../blobs";
import { openZip, type BoundedZip, type ZipLimits } from "./zip-bounded";

/**
 * SQL for the ID of the latest extraction version of a source: `source` is a column such as `p.source_id`, or `?`. A
 * passage is current when its document_id is this.
 */
export function latestDocument(source: string): string {
  return `(SELECT id FROM source_documents WHERE source_id = ${source} ORDER BY version DESC LIMIT 1)`;
}

export type ExtractedPage = {
  text: string;
  locator: { page?: number; slide?: number; heading?: string };
  section: string;
  /** How many spaces stood before the first word of a part of a text file. `text` starts at the word. */
  indent?: number;
};

/** Which path read an image. Stored with the document so the library can say so. */
export type Extractor =
  | {
      path: "vision";
      provider: string;
      model: string;
      prompt?: { template: string; version: string };
      /** The copy the model saw. The stored original is untouched, and `resizedFrom` says what it was cut down from. */
      sent?: {
        mediaType: string;
        bytes: number;
        width?: number;
        height?: number;
        resizedFrom?: { width: number; height: number; bytes: number };
        /** The EXIF orientation applied to the copy, when it was not upright. */
        orientation?: number;
      };
    }
  | { path: "ocr"; after?: "vision-failed" | "vision-too-large" };

export type ExtractedDocument = {
  pages: ExtractedPage[];
  extractor?: Extractor;
  /** Most pages have almost no text, so this is a scan. */
  scanned: boolean;
};

const emptyPage = 30;

/**
 * Reads a PDF's text layer. A PDF locked with a password stops as `pdf-password-required`, or `pdf-password-wrong` when
 * `password` does not open it. The password is only handed to pdf.js for this read.
 */
export async function extractPdf(
  bytes: Uint8Array,
  password?: string,
): Promise<ExtractedDocument> {
  // The modern build loads canvas only for page rendering. Text-only workers must avoid the legacy build's
  // eager native addon load: on Windows its Tokio thread can outlive the DLL when the worker stops.
  const { getDocument, PasswordResponses } = await import("pdfjs-dist");
  const task = getDocument({
    data: bytes,
    disableWorker: true,
    useSystemFonts: true,
    ...(password ? { password } : {}),
  } as Parameters<typeof getDocument>[0]);
  const doc = await task.promise.catch((error: unknown) => {
    if (error instanceof Error && error.name === "PasswordException")
      throw new Error(
        (error as Error & { code?: number }).code === PasswordResponses.INCORRECT_PASSWORD
          ? "pdf-password-wrong"
          : "pdf-password-required",
      );
    throw error;
  });
  const pages: ExtractedPage[] = [];
  for (let number = 1; number <= doc.numPages; number += 1) {
    const page = await doc.getPage(number);
    const content = await page.getTextContent();
    const text = content.items
      .map((item) => ("str" in item ? item.str : ""))
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    pages.push({
      text,
      locator: { page: number },
      section: `p. ${number}`,
    });
  }
  await task.destroy();
  const thin = pages.filter((page) => page.text.length < emptyPage).length;
  return { pages, scanned: pages.length > 0 && thin * 2 > pages.length };
}

/**
 * What a .docx or .pptx may inflate to. Both are XML text, so these are far above any real file and far below what
 * would exhaust the worker. A document that passes them is refused as `archive-too-large`, however small the file is.
 */
const OFFICE_ZIP_LIMITS: ZipLimits = {
  maxEntries: 20_000,
  maxEntryBytes: 64 * 1024 * 1024,
  maxTotalBytes: 128 * 1024 * 1024,
};

/**
 * mammoth reads the archive with its own unbounded inflater, so it is never given the original. Only the XML parts
 * (and relationship files) are read through the bounded reader, with their real output counted, and handed on as a
 * stored archive of this app's own making. Pictures and embedded files are not read: every image becomes an empty
 * element, so mammoth never asks for the missing media.
 *
 * mammoth's HTML keeps Word's Heading 1 to 3 as h1 to h3, which become `#` lines, so each passage names its section
 * as a Markdown file's passages do. A table becomes a Markdown table (`replaceTables`). Other tags only end a paragraph
 * or are dropped.
 *
 * mammoth drops equations, so each one goes in as a run of text with a mark no file can hold, and the mark that comes out
 * becomes its LaTeX (`placeEquations`).
 */
export async function extractDocx(
  bytes: Uint8Array,
): Promise<ExtractedDocument> {
  const zip = openZip(bytes, OFFICE_ZIP_LIMITS);
  const parts: Record<string, Uint8Array> = {};
  const equations = noEquations();
  for (const name of zip.names)
    if (/\.(xml|rels)$/i.test(name)) parts[name] = markEquations(zip.read(name)!, equations);
  const { default: mammoth } = await import("mammoth");
  const result = await mammoth.convertToHtml(
    { buffer: Buffer.from(zipSync(parts, { level: 0 })) },
    { convertImage: mammoth.images.imgElement(async () => ({ src: "" })) },
  );
  const untag = (html: string) => html.replace(/<[^>]*>/g, "");
  const cellText = (html: string) =>
    placeInCell(decodeXml(untag(html.replace(/<li\b[^>]*>/gi, "• ").replace(/<br\s*\/?>|<\/(?:p|h[4-6]|li)>/gi, " "))).replace(/\s+/g, " ").trim(), equations);
  // A finished table waits aside while the rest becomes text, behind a mark as equations do.
  const tables: string[] = [];
  const withTables = replaceTables(result.value, cellText, (table) => `\n\n${equations.mark}t${tables.push(table) - 1};\n\n`);
  const text = withTables
    .replace(/<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level: string, inner: string) => {
      // A heading is one line, so an equation of its own paragraph goes in it as an inline one.
      const heading = untag(inner).replaceAll(`${equations.mark}d`, `${equations.mark}i`).replace(/\s+/g, " ").trim();
      return heading ? `\n\n${"#".repeat(Number(level))} ${heading}\n\n` : "\n\n";
    })
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|h[4-6]|li|td|th|tr|table|ul|ol|blockquote)>/gi, "\n\n");
  const read = placeEquations(decodeXml(untag(text)), equations)
    .replace(/\n{3,}/g, "\n\n")
    .replace(new RegExp(`${equations.mark}t(\\d+);`, "g"), (_, index: string) => tables[Number(index)]!);
  // Notes made of pasted slides or photographed pages hold their content in pictures, with a caption at most: those are
  // read by OCR, as a scanned PDF is.
  const pictures = picturesOf(zip, DOCX_BODY).length;
  const thin = read.replace(/[\s|-]+/g, "").length < emptyPage * pictures;
  return { ...textSections(read, "heading"), scanned: pictures > 0 && thin };
}

/** The equations taken out of a file. `mark`, then `d` (a paragraph of its own) or `i`, its place in `found` and `;`, stands for each. */
type Equations = { mark: string; found: Array<string | null> };
const noEquations = (): Equations => ({ mark: `eq${randomUUID().replaceAll("-", "")}`, found: [] });

function markOf({ xml, display }: { xml: string | null; display: boolean }, { mark, found }: Equations): string {
  found.push(xml);
  return `${mark}${display ? "d" : "i"}${found.length - 1};`;
}

const MARK_NAMESPACE = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";

/** A part of a Word file with a run of text in the place of each equation. A part without any is returned as it is. */
function markEquations(part: Uint8Array, equations: Equations): Uint8Array {
  const bytes = Buffer.from(part.buffer, part.byteOffset, part.byteLength);
  if (!bytes.includes("oMath") && !bytes.includes("OLEObject")) return part;
  return strToU8(
    replaceEquations(strFromU8(part), (equation) => `<w:r xmlns:w="${MARK_NAMESPACE}"><w:t>${markOf(equation, equations)}</w:t></w:r>`),
  );
}

/**
 * The text of a file with each mark turned into its equation: in its sentence, or in a paragraph of its own. Only an
 * equation that reached the text is converted, so one in a deleted passage or in the second copy of a text box is not.
 */
function placeEquations(text: string, { mark, found }: Equations): string {
  if (!found.length) return text;
  const marks = new RegExp(`${mark}([di])(\\d+);`);
  return text
    .split("\n\n")
    .map((paragraph) => placeIn(paragraph.split(marks), (index, display) => equationText(found[index]!, display)))
    .join("\n\n");
}

/** The same for the text of a table's cell, where every equation stays on the line, with each `|` of the text escaped. */
function placeInCell(text: string, { mark, found }: Equations): string {
  const pieces = text.split(new RegExp(`${mark}([di])(\\d+);`));
  // The backslashes before a bar are doubled, or the last one would undo its escape. A run of them is matched whole, with
  // or without a bar after it: looking for the bar from each of its characters takes the square of its length in time.
  const escape = (run: string) => (run.endsWith("|") ? `${"\\".repeat(2 * (run.length - 1))}\\|` : run);
  const escaped = pieces.map((piece, i) => (i % 3 ? piece : piece.replace(/\\+\|?|\|/g, escape)));
  return placeIn(escaped, (index) => equationInCell(found[index]!));
}

/** Joins a paragraph split at its marks: text, then for each equation its kind, its number and the text after it. */
function placeIn(pieces: string[], equation: (index: number, display: boolean) => string): string {
  if (pieces.length === 1) return pieces[0]!;
  let out = proseDollars(pieces[0]!);
  for (let i = 1; i < pieces.length; i += 3) {
    const formula = equation(Number(pieces[i + 1]), pieces[i] === "d");
    const after = proseDollars(pieces[i + 2]!);
    if (formula.startsWith("$$")) {
      out = `${out.trimEnd()}\n\n${formula}\n\n${after.trimStart()}`;
      continue;
    }
    // Two formulas that touch would read as one. A bracket after `[formula?]` would make it a link.
    const before = formula && /[$\\]$/.test(out) ? " " : "";
    const gap = formula.startsWith("$") ? after.startsWith("$") : formula === UNREAD_FORMULA && /^[([:]/.test(after);
    out += before + formula + (gap ? " " : "") + after;
  }
  return out;
}

/** Text beside a formula, where a dollar sign with no other to pair with (a price) would pair with the formula's. */
function proseDollars(text: string): string {
  const dollars = text.match(/(?<!\\)\$/g)?.length ?? 0;
  return dollars % 2 ? text.replace(/(?<!\\)\$/g, "\\$") : text;
}

const DOCX_BODY = "word/document.xml";

/** Picture types local OCR decodes. A drawing in another format (EMF, GIF, SVG) is left as it is. */
const OCR_PICTURE = /\.(?:png|jpe?g)$/i;

/** The relationships of a part, by id, as paths inside the archive. Links to outside the file are skipped. */
function relationsOf(entries: BoundedZip, partKey: string): Map<string, string> {
  const slash = partKey.lastIndexOf("/");
  const dir = partKey.slice(0, slash);
  const targets = new Map<string, string>();
  for (const tag of textOf(entries, `${dir}/_rels/${partKey.slice(slash + 1)}.rels`).matchAll(/<Relationship\b[^<>]*>/g)) {
    const id = /\bId="([^"]+)"/.exec(tag[0])?.[1];
    const target = /\bTarget="([^"]+)"/.exec(tag[0])?.[1];
    if (id && target && !/\bTargetMode="External"/.test(tag[0])) targets.set(id, partPath(dir, target));
  }
  return targets;
}

/**
 * The pictures a part shows, in the order it shows them, as paths inside the archive: each DrawingML picture and each
 * older VML image, once each, of the types OCR reads.
 */
function picturesOf(entries: BoundedZip, partKey: string): string[] {
  const targets = relationsOf(entries, partKey);
  const stored = new Set(entries.names);
  const pictures = new Set<string>();
  for (const match of textOf(entries, partKey).matchAll(/<(?:a:blip|v:imagedata)\b[^<>]*?\br:(?:embed|id)="([^"<>]+)"/g)) {
    const path = targets.get(match[1] ?? "");
    if (path && OCR_PICTURE.test(path) && stored.has(path)) pictures.add(path);
  }
  return [...pictures];
}

/**
 * A picture a scanned .docx or .pptx is read from: where it sits, as a passage names it and as its locator places it (its
 * slide, and its number among the pictures, which the scan job resumes by), and its bytes.
 */
export type ScanPicture = { section: string; locator: { picture: number; slide?: number }; read: () => Uint8Array | undefined };

/**
 * The pictures OCR reads in a .docx or .pptx that `extractDocx` or `extractPptx` called a scan, in reading order: every
 * picture of a Word file, and the pictures of the slides with almost no text of their own. Their position in this list is
 * the page number the scan job stores them under.
 */
export function scanPictures(bytes: Uint8Array, ext: string): ScanPicture[] {
  const entries = openZip(bytes, OFFICE_ZIP_LIMITS);
  const read = (path: string) => () => entries.read(path);
  if (ext === ".docx")
    return picturesOf(entries, DOCX_BODY).map((path, index) => ({ section: `picture ${index + 1}`, locator: { picture: index + 1 }, read: read(path) }));
  if (ext === ".pptx")
    return slidesOf(entries)
      .flatMap((slide) => (slide.bare ? picturesOf(entries, slide.key).map((path) => ({ slide: slide.number, path })) : []))
      .map(({ slide, path }, index) => ({ section: `slide ${slide}`, locator: { slide, picture: index + 1 }, read: read(path) }));
  return [];
}

function decodeXml(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_, value: string) =>
      String.fromCodePoint(Number(value)),
    )
    .replace(/&#x([0-9a-f]+);/gi, (_, value: string) =>
      String.fromCodePoint(parseInt(value, 16)),
    )
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** The text runs of a slide or notes part, in order, with its equations among them. */
function runsOf(xml: string): string {
  const equations = noEquations();
  const runs = xml.includes("oMath") || xml.includes("oleObj") ? replaceEquations(xml, (equation) => `<a:t>${markOf(equation, equations)}</a:t>`) : xml;
  const text = [...runs.matchAll(/<a:t[^<>]*>([^<]*)<\/a:t>/g)].map((part) => decodeXml(part[1] ?? "")).join(" ");
  if (!equations.found.length) return text.trim();
  return placeEquations(text, equations).replace(/\n{3,}/g, "\n\n").replace(/ {2,}/g, " ").trim();
}

/** Where a relationship target points, as a path inside the archive. `dir` is the folder of the part that names it. */
function partPath(dir: string, target: string): string {
  if (target.startsWith("/")) return target.slice(1);
  const parts = dir.split("/").filter(Boolean);
  for (const segment of target.split("/")) {
    if (segment === "..") parts.pop();
    else if (segment && segment !== ".") parts.push(segment);
  }
  return parts.join("/");
}

/** Placeholders on a notes page that are not the speaker's notes: the slide picture, its number, header, footer, date. */
const NOTES_FURNITURE = /<p:ph\b[^<>]*\btype="(?:sldImg|sldNum|hdr|ftr|dt)"/;

/** Marks the speaker notes inside a slide's passage. Section labels in stored passages are English, as `slide 3` is. */
const SPEAKER_NOTES_LABEL = "Speaker notes:";

/**
 * The speaker notes of the slide stored at `slidePath`, found through the slide's own relationships, or "" when it has
 * none. Only the notes body is read: the slide picture, page number, header, footer and date are skipped.
 */
function slideNotes(entries: BoundedZip, slidePath: string): string {
  const slash = slidePath.lastIndexOf("/");
  const dir = slidePath.slice(0, slash);
  const rels = textOf(entries, `${dir}/_rels/${slidePath.slice(slash + 1)}.rels`);
  for (const tag of rels.matchAll(/<Relationship\b[^<>]*>/g)) {
    if (!/\bType="[^"]*\/notesSlide"/.test(tag[0])) continue;
    const target = /\bTarget="([^"]+)"/.exec(tag[0])?.[1];
    if (!target) continue;
    // Each shape ends at `</p:sp>` and starts at the last `<p:sp` before it. Splitting finds them in one pass, where a
    // lazy pattern would rescan the rest of a hostile part from every unclosed start.
    return textOf(entries, partPath(dir, target))
      .split("</p:sp>")
      .slice(0, -1)
      .map((part) => {
        const start = Math.max(part.lastIndexOf("<p:sp>"), part.lastIndexOf("<p:sp "));
        return start < 0 ? "" : part.slice(start);
      })
      .filter((shape) => shape && !NOTES_FURNITURE.test(shape))
      .map(runsOf)
      .filter(Boolean)
      .join(" ");
  }
  return "";
}

/**
 * The slides of a presentation in its order: the part each is stored in and its text, with its speaker notes. `bare` says
 * the slide has almost no text of its own, so what it shows is in its pictures: the mark of an unread formula is no text.
 */
function slidesOf(entries: BoundedZip): Array<{ number: number; key: string; text: string; bare: boolean }> {
  const presentation = textOf(entries, "ppt/presentation.xml");
  const rels = textOf(entries, "ppt/_rels/presentation.xml.rels");
  const targets = new Map<string, string>();
  for (const tag of rels.matchAll(/<Relationship\b[^<>]*>/g)) {
    const id = /\bId="([^"]+)"/.exec(tag[0])?.[1];
    const target = /\bTarget="([^"]+)"/.exec(tag[0])?.[1];
    if (id && target) targets.set(id, target);
  }
  const slides: Array<{ number: number; key: string; text: string; bare: boolean }> = [];
  let slide = 0;
  for (const match of presentation.matchAll(/<p:sldId\b[^<>]*r:id="([^"<>]+)"/g)) {
    const id = match[1];
    if (!id) continue;
    slide += 1;
    const target = targets.get(id) ?? "";
    const key = target.replace(/^\//, "").startsWith("ppt/")
      ? target.replace(/^\//, "")
      : `ppt/${target.replace(/^\.\//, "")}`;
    const shown = runsOf(textOf(entries, key));
    // Lecturers often put the explanation in the notes, so they belong to the slide's passage, marked as notes.
    const notes = slideNotes(entries, key);
    const text = notes
      ? `${shown}${shown ? "\n\n" : ""}${SPEAKER_NOTES_LABEL} ${notes}`
      : shown;
    slides.push({ number: slide, key, text, bare: shown.replaceAll(UNREAD_FORMULA, "").replace(/\s+/g, " ").trim().length < emptyPage });
  }
  return slides;
}

/**
 * The slides' text. A presentation whose slides are mostly pictures with almost no text (screenshots of a lecture, say)
 * is a scan: OCR reads the pictures of those slides.
 */
export function extractPptx(bytes: Uint8Array): ExtractedDocument {
  const entries = openZip(bytes, OFFICE_ZIP_LIMITS);
  const slides = slidesOf(entries);
  const pages: ExtractedPage[] = slides.map((slide) => ({
    text: slide.text,
    locator: { slide: slide.number },
    section: `slide ${slide.number}`,
  }));
  // A slide's own text decides whether it is a picture to read: its speaker notes go with its passage, not on the slide.
  const pictured = slides.filter((slide) => slide.bare && picturesOf(entries, slide.key).length > 0).length;
  return { pages, scanned: pictured * 2 > slides.length };
}

export function extractPlain(
  text: string,
  markdown: boolean,
): ExtractedDocument {
  return textSections(text, markdown ? "heading" : "blank");
}

function textSections(
  text: string,
  mode: "heading" | "blank",
): ExtractedDocument {
  const chunks =
    mode === "heading" ? text.split(/^(?=#{1,3} )/m) : text.split(/\n{2,}/);
  const pages = chunks
    .filter((chunk) => chunk.trim())
    .map((part) => {
      const chunk = part.trim();
      const indent = mode === "blank" ? /^(?:[^\S\n]*\n)*([ \t]*)/.exec(part)![1]!.replaceAll("\t", "    ").length : 0;
      const heading = chunk.match(/^#{1,3} (.+)$/m)?.[1];
      return {
        text: chunk,
        locator: { heading },
        section: heading ?? "text",
        ...(indent ? { indent } : {}),
      };
    });
  return { pages, scanned: false };
}

/**
 * The original file of a document being stored: its bytes, or the hash it is already stored under. A job passes the
 * hash, so a large file is not read back into core and hashed again.
 */
type Original =
  | { bytes: Uint8Array; sha?: undefined; linked?: undefined }
  | { sha: string; bytes?: undefined; linked?: undefined }
  /** A file in a linked folder: Pyxis keeps no copy, so the source has no stored original. */
  | { linked: true; sha?: undefined; bytes?: undefined };

function storeOriginal(workspace: string, original: Original, mime: string, ext: string): string | null {
  if (original.linked) return null;
  return original.sha !== undefined
    ? original.sha
    : putBlob(workspace, original.bytes, mime, ext.replace(/^\./, ""));
}

export type StoredSource = {
  sourceId: string;
  title: string;
  chapters: number;
  passages: number;
  exercises: number;
};

export function storeExtracted(
  db: Database.Database,
  workspace: string,
  input: {
    sourceId?: string;
    title: string;
    kind: string;
    mime: string;
    ext: string;
    extracted: ExtractedDocument;
    originUrl?: string;
    fetchedAt?: number;
  } & Original,
): StoredSource {
  const now = Date.now();
  const sourceId = input.sourceId ?? uuidv7(now);
  const documentId = uuidv7(now + 1);
  const sha = storeOriginal(workspace, input, input.mime, input.ext);
  const status = input.extracted.scanned ? "needs-ocr" : "ready";
  const kept = keptPages(input.extracted);
  db.transaction(() => {
    db.prepare(
      `INSERT INTO sources
        (id, kind, title, blob_sha, mime, status, origin_url, fetched_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET title = excluded.title, blob_sha = excluded.blob_sha, mime = excluded.mime, status = excluded.status, updated_at = excluded.updated_at`,
    ).run(
      sourceId,
      input.kind,
      input.title,
      sha,
      input.mime,
      status,
      input.originUrl ?? null,
      input.fetchedAt ?? null,
      now,
      now,
    );
    insertPages(
      db,
      sourceId,
      documentId,
      1,
      kept,
      now,
      sha,
      input.kind,
      input.extracted.extractor,
    );
  })();
  return {
    sourceId,
    title: input.title,
    chapters: 0,
    passages: kept.length,
    exercises: 0,
  };
}

/**
 * The version of the Word and PowerPoint readers, stored with each document they read. Raise it when they read something
 * they left out before: files with an older number are read again by themselves (`rereadOldFiles`). Documents without one are
 * from before 0.5.0-dev.18.
 */
export const OFFICE_READER = 2;

function insertPages(
  db: Database.Database,
  sourceId: string,
  documentId: string,
  version: number,
  pages: ExtractedPage[],
  now: number,
  blobSha: string | null,
  kind: string,
  extractor?: Extractor,
): void {
  db.prepare(
    `INSERT INTO source_documents (id, source_id, version, tree_json, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(
    documentId,
    sourceId,
    version,
    JSON.stringify({
      pages: pages.length,
      ...(blobSha ? { blobSha } : {}),
      kind,
      ...(kind === "docx" || kind === "pptx" ? { reader: OFFICE_READER } : {}),
      ...(extractor ? { extractor } : {}),
    }),
    now,
  );
  const insert = db.prepare(
    `INSERT INTO passages
      (id, source_id, document_id, version, text, locator_json, section_path, char_start, char_end, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  let index = 0;
  for (const page of pages) {
    let end: number | undefined;
    for (const chunk of chunkText(page.text)) {
      // A text file is cut at spaces and at line breaks alike, and the panel, which keeps its lines, joins the pieces
      // again: so each one records how many line breaks stood before it, up to an empty line.
      const breaks =
        kind === "text" && end !== undefined && chunk.start > end
          ? Math.min(2, page.text.slice(end, chunk.start).match(/\r\n?|\n/g)?.length ?? 0)
          : undefined;
      const indent = end === undefined ? page.indent : undefined;
      end = chunk.end;
      insert.run(
        uuidv7(now + index + 2),
        sourceId,
        documentId,
        version,
        chunk.text,
        JSON.stringify({ ...page.locator, breaks, indent }),
        page.section,
        chunk.start,
        chunk.end,
        now,
      );
      index += 1;
    }
  }
}

/**
 * The pages a document keeps. Empty pages carry nothing. In a scan, a page with almost no text (a page number, a stray
 * mark) is left for OCR, and a page with a real text layer is kept: OCR skips a page that already has passages, so a
 * PDF that mixes text and scanned pages keeps its text and has only the scanned pages read.
 */
export function keptPages(extracted: ExtractedDocument): ExtractedPage[] {
  // Only a PDF's pages are read again by OCR. A Word file or deck read as a scan has its pictures read, so its text stays.
  return extracted.pages.filter((page) =>
    extracted.scanned && page.locator.page !== undefined ? page.text.trim().length >= emptyPage : page.text.trim(),
  );
}

/**
 * Whether a new version has text worth publishing over the one in use. A scan needs a page of real text: a Word file or
 * deck whose only text is a caption is still a scan, and publishing it would take its pictures' text out of search
 * until OCR read them again, so it is refused as a wholly scanned PDF is.
 */
function hasText(extracted: ExtractedDocument, kept: ExtractedPage[]): boolean {
  return kept.some((page) => !extracted.scanned || page.text.trim().length >= emptyPage);
}

/**
 * Publishes `pages` as the next extraction version of a source and marks every item that cites an older version
 * stale. Older passages stay for citations. `updateSource` writes the source row in the same transaction.
 */
function appendVersion(
  db: Database.Database,
  sourceId: string,
  sha: string | null,
  kind: string,
  pages: ExtractedPage[],
  extractor: Extractor | undefined,
  updateSource: (now: number) => void,
): void {
  const now = Date.now();
  const documentId = uuidv7(now);
  const { n } = db
    .prepare(
      `SELECT COALESCE(MAX(version), 0) AS n FROM source_documents WHERE source_id = ?`,
    )
    .get(sourceId) as { n: number };
  db.transaction(() => {
    insertPages(db, sourceId, documentId, n + 1, pages, now, sha, kind, extractor);
    db.prepare(
      `UPDATE item_passages SET stale = 1
       WHERE passage_id IN (
         SELECT id FROM passages WHERE source_id = ? AND document_id != ?
       )`,
    ).run(sourceId, documentId);
    updateSource(now);
  })();
}

/**
 * New extraction of an existing source from a new file. Older passages stay for citations. A file with no text at all
 * (a wholly scanned PDF, an empty file) is refused as `replace-no-text` rather than published, as a re-read is: an
 * empty version would hide the text in use until OCR finished. Added as a new source, a scan can be read with OCR.
 */
export function addDocumentVersion(
  db: Database.Database,
  workspace: string,
  sourceId: string,
  input: {
    title: string;
    mime: string;
    ext: string;
    extracted: ExtractedDocument;
  } & Original,
): StoredSource {
  const existing = db
    .prepare(`SELECT id FROM sources WHERE id = ? AND status != 'removed'`)
    .get(sourceId);
  if (!existing) throw new Error("source-missing");
  const kept = keptPages(input.extracted);
  if (!hasText(input.extracted, kept)) throw new Error("replace-no-text");
  const sha = storeOriginal(workspace, input, input.mime, input.ext);
  const status = input.extracted.scanned ? "needs-ocr" : "ready";
  const kind = kindFor(input.ext);
  appendVersion(db, sourceId, sha, kind, kept, input.extracted.extractor, (now) => {
    db.prepare(
      // A free book replaced with a document is no longer that book, so it drops the catalog link. Otherwise the books
      // list would offer an update for it that fails. The same goes for a link: a file has no address to check again.
      `UPDATE sources
       SET title = ?, blob_sha = ?, mime = ?, kind = ?, status = ?, catalog_id = NULL, catalog_version = NULL,
           origin_url = NULL, fetched_at = NULL, updated_at = ?
       WHERE id = ?`,
    ).run(input.title, sha, input.mime, kind, status, now, sourceId);
  });
  return {
    sourceId,
    title: input.title,
    chapters: 0,
    passages: kept.length,
    exercises: 0,
  };
}

/**
 * A new extraction of the stored original, for a source that is read again. The file, its name and its type stay
 * as they are, and only the passages are new, so items that cite the old text keep it (marked stale) until they
 * are regenerated. A run that finds no text is refused rather than published: it would leave the source empty
 * where the old reading had text. Errors: `source-missing`, `reextract-unavailable` (no stored file), `reextract-no-text`.
 *
 * `snapshot` is a link fetched again: its new copy becomes the source's file in the same transaction, and the old
 * version keeps its own copy, so a citation of the old text still opens the page as it was. The title stays.
 */
export function addExtractionVersion(
  db: Database.Database,
  sourceId: string,
  extracted: ExtractedDocument,
  snapshot?: { sha: string; ext: string; url: string; fetchedAt: number },
): StoredSource {
  const source = db
    .prepare(
      `SELECT title, kind, blob_sha AS sha FROM sources WHERE id = ? AND status != 'removed'`,
    )
    .get(sourceId) as { title: string; kind: string; sha: string | null } | undefined;
  if (!source) throw new Error("source-missing");
  if (!source.sha) throw new Error("reextract-unavailable");
  const kept = keptPages(extracted);
  if (!hasText(extracted, kept)) throw new Error("reextract-no-text");
  // A link import records its snapshot's kind as a document of that type, so a fetched-again one does the same.
  const kind = snapshot ? kindFor(snapshot.ext) : source.kind;
  appendVersion(db, sourceId, snapshot?.sha ?? source.sha, kind, kept, extracted.extractor, (now) => {
    // A scan's pictures are not in the new version until OCR reads them, so it stays open to OCR, as a new source does.
    db.prepare(
      `UPDATE sources SET status = ?, updated_at = ? WHERE id = ?`,
    ).run(extracted.scanned ? "needs-ocr" : "ready", now, sourceId);
    if (snapshot)
      db.prepare(
        `UPDATE sources SET blob_sha = ?, mime = ?, kind = ?, origin_url = ?, fetched_at = ? WHERE id = ?`,
      ).run(
        snapshot.sha,
        mimeFor(snapshot.ext),
        snapshot.ext === ".pdf" ? "pdf" : "link",
        snapshot.url,
        snapshot.fetchedAt,
        sourceId,
      );
  });
  return {
    sourceId,
    title: source.title,
    chapters: 0,
    passages: kept.length,
    exercises: 0,
  };
}

/**
 * The next version of a source read from a linked folder, after its file changed there. As for a re-read, older
 * passages stay for the items that cite them, which are marked stale, and a run with no text is refused
 * (`reextract-no-text`) so the text in use stays. Pyxis keeps no copy of the file, so the version names none. A Library
 * copy that a linked file took over stops naming its stored original as its current file; its older versions keep it.
 */
export function addLinkedVersion(
  db: Database.Database,
  sourceId: string,
  extracted: ExtractedDocument,
): StoredSource {
  const source = db
    .prepare(`SELECT title, kind FROM sources WHERE id = ? AND status != 'removed'`)
    .get(sourceId) as { title: string; kind: string } | undefined;
  if (!source) throw new Error("source-missing");
  const kept = keptPages(extracted);
  if (!hasText(extracted, kept)) throw new Error("reextract-no-text");
  appendVersion(db, sourceId, null, source.kind, kept, extracted.extractor, (now) => {
    db.prepare(`UPDATE sources SET status = ?, blob_sha = NULL, updated_at = ? WHERE id = ?`).run(
      extracted.scanned ? "needs-ocr" : "ready",
      now,
      sourceId,
    );
  });
  return { sourceId, title: source.title, chapters: 0, passages: kept.length, exercises: 0 };
}

export async function extractByExt(
  bytes: Uint8Array,
  ext: string,
  /** Opens a locked PDF. Other files ignore it. */
  password?: string,
): Promise<ExtractedDocument> {
  if (ext === ".pdf") return extractPdf(bytes, password);
  if (ext === ".docx") return extractDocx(bytes);
  if (ext === ".pptx") return extractPptx(bytes);
  if (ext === ".md") return extractPlain(new TextDecoder().decode(bytes), true);
  if (ext === ".txt")
    return extractPlain(new TextDecoder().decode(bytes), false);
  throw new Error("unsupported-file");
}

export function mimeFor(ext: string): string {
  if (ext === ".pdf") return "application/pdf";
  if (ext === ".docx")
    return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  if (ext === ".pptx")
    return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  if (ext === ".md") return "text/markdown";
  return "text/plain";
}

export function kindFor(ext: string): string {
  if (ext === ".pdf") return "pdf";
  if (ext === ".docx") return "docx";
  if (ext === ".pptx") return "pptx";
  return "text";
}

function textOf(entries: BoundedZip, key: string): string {
  const bytes = entries.read(key);
  return bytes ? strFromU8(bytes) : "";
}
