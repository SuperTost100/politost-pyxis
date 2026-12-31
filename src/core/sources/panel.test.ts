import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { IpcError } from "../../shared/ipc";
import { putBlob } from "../blobs";
import { openDatabase } from "../db/connection";
import { createRunner } from "../jobs/runner";
import { chunkText } from "./chunk";
import { sourceHandlers } from "./handlers";
import { fileToOpen, ORIGINAL_CHUNK_MAX, panelPage, panelSource, readOriginal } from "./panel";
import { passagesAround } from "./smartbook";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), "pyxis-panel-"));
  dirs.push(root);
  const workspace = join(root, "workspace");
  const folder = join(root, "Università");
  mkdirSync(workspace);
  mkdirSync(folder);
  const db = openDatabase(":memory:");
  const source = (id: string, fields: { kind?: string; status?: string; sha?: string | null; mime?: string; url?: string; title?: string }) => {
    db.prepare(
      `INSERT INTO sources (id, kind, title, status, library, blob_sha, mime, origin_url, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, ?, ?, ?, 1, 1)`,
    ).run(id, fields.kind ?? "pdf", fields.title ?? "Fisica I", fields.status ?? "ready", fields.sha ?? null, fields.mime ?? null, fields.url ?? null);
  };
  const document = (id: string, sourceId: string, version: number, tree: unknown = {}) =>
    db.prepare(`INSERT INTO source_documents (id, source_id, version, tree_json, created_at) VALUES (?, ?, ?, ?, 1)`).run(
      id,
      sourceId,
      version,
      JSON.stringify(tree),
    );
  const passage = (id: string, sourceId: string, documentId: string, text: string, locator: unknown) =>
    db.prepare(
      `INSERT INTO passages (id, source_id, document_id, text, locator_json, section_path, created_at) VALUES (?, ?, ?, ?, ?, ?, 1)`,
    ).run(id, sourceId, documentId, text, JSON.stringify(locator), "2.2 Moto rettilineo");
  db.prepare(`INSERT INTO linked_folders (id, path, mode, created_at) VALUES ('f', ?, 'root', 1)`).run(folder);
  const linked = (sourceId: string, rel: string, missing = false) =>
    db.prepare(
      `INSERT INTO linked_files (folder_id, rel_path, subfolder, source_id, size, mtime_ms, missing_at) VALUES ('f', ?, '', ?, 1, 1, ?)`,
    ).run(rel, sourceId, missing ? 1 : null);
  return { db, workspace, folder, source, document, passage, linked };
}

const bytes = (n: number) => Uint8Array.from({ length: n }, (_, i) => i % 251);

it("opens a stored PDF at the cited page and reads only the bytes asked for", async () => {
  const t = setup();
  const sha = putBlob(t.workspace, bytes(5000), "application/pdf", "pdf");
  t.source("book", { sha, mime: "application/pdf", title: "Fisica I · Mazzoldi" });
  t.document("book-d1", "book", 1);
  t.passage("p35", "book", "book-d1", "Il percorso inverso richiede un'integrazione.", { page: 35 });
  t.passage("p412", "book", "book-d1", "Ultima pagina letta.", { page: 412 });

  const view = panelSource(t.db, t.workspace, { passageId: "p35" });
  expect(view).toMatchObject({
    sourceId: "book",
    state: "ready",
    original: "stored",
    size: 5000,
    missing: false,
    changed: false,
    older: false,
    pages: 412,
    passage: { id: "p35", page: 35, sectionPath: "2.2 Moto rettilineo" },
  });

  const chunk = await readOriginal(t.db, t.workspace, { sourceId: "book", start: 4000, length: 2000 });
  expect(chunk.size).toBe(5000);
  expect(chunk.bytes.length).toBe(1000);
  expect(chunk.bytes[0]).toBe(4000 % 251);
  // One call never returns more than the chunk cap, whatever the window asks.
  const big = putBlob(t.workspace, bytes(ORIGINAL_CHUNK_MAX + 10), "application/pdf", "pdf");
  t.source("big", { sha: big });
  expect((await readOriginal(t.db, t.workspace, { sourceId: "big", start: 0, length: ORIGINAL_CHUNK_MAX * 4 })).bytes.length).toBe(
    ORIGINAL_CHUNK_MAX,
  );
  expect(fileToOpen(t.db, t.workspace, "book")).toMatchObject({ name: "Fisica I · Mazzoldi.pdf", stored: true, sha });
});

it("reads a linked file in place, and says when it is missing", async () => {
  const t = setup();
  writeFileSync(join(t.folder, "Appunti.pdf"), bytes(300));
  t.source("notes", { title: "Appunti" });
  t.document("notes-d1", "notes", 1);
  t.linked("notes", "Appunti.pdf");
  expect(panelSource(t.db, t.workspace, { sourceId: "notes" })).toMatchObject({
    original: "linked",
    linked: true,
    mime: "application/pdf",
    size: 300,
    missing: false,
  });
  expect((await readOriginal(t.db, t.workspace, { sourceId: "notes", start: 0, length: 10 })).bytes.length).toBe(10);
  expect(fileToOpen(t.db, t.workspace, "notes")).toEqual({ path: join(t.folder, "Appunti.pdf"), name: "Appunti.pdf", stored: false, sha: null });

  // Gone from the folder: nothing to read or open, and the panel says so.
  rmSync(join(t.folder, "Appunti.pdf"));
  expect(panelSource(t.db, t.workspace, { sourceId: "notes" })).toMatchObject({ original: null, linked: true, missing: true });
  await expect(readOriginal(t.db, t.workspace, { sourceId: "notes", start: 0, length: 10 })).rejects.toThrow("source-file-missing");
  expect(fileToOpen(t.db, t.workspace, "notes")).toBeNull();
  // The window gets the documented code, so it shows the panel's missing state.
  const handlers = sourceHandlers(t.db, t.workspace, createRunner(t.db, () => {}));
  const failure = await handlers.readOriginal({ sourceId: "notes", start: 0, length: 10 }).catch((err: unknown) => err);
  expect(failure).toBeInstanceOf(IpcError);
  expect((failure as IpcError).code).toBe("source-file-missing");

  // A link put where the file was is not followed.
  writeFileSync(join(t.folder, "..", "outside.pdf"), bytes(20));
  symlinkSync(join(t.folder, "..", "outside.pdf"), join(t.folder, "Appunti.pdf"));
  await expect(readOriginal(t.db, t.workspace, { sourceId: "notes", start: 0, length: 10 })).rejects.toThrow("source-file-missing");

  // A look that marked it missing is enough, even before the panel stats it.
  t.source("lost", { title: "Lavagna" });
  t.linked("lost", "Lavagna.jpg", true);
  expect(panelSource(t.db, t.workspace, { sourceId: "lost" })).toMatchObject({ missing: true, original: null });
});

it("tells a stored copy that is gone from a linked file that moved", () => {
  const t = setup();
  const sha = putBlob(t.workspace, bytes(100), "application/pdf", "pdf");
  t.source("stored", { sha, mime: "application/pdf" });
  rmSync(join(t.workspace, "blobs"), { recursive: true, force: true });
  expect(panelSource(t.db, t.workspace, { sourceId: "stored" })).toMatchObject({ original: null, linked: false, missing: true });
  t.source("moved", { title: "Lavagna" });
  t.linked("moved", "Lavagna.pdf", true);
  expect(panelSource(t.db, t.workspace, { sourceId: "moved" })).toMatchObject({ original: null, linked: true, missing: true });
});

it("tells reading, locked, removed and failed files apart", () => {
  const t = setup();
  t.source("reading", { status: "extracting" });
  t.source("scan", { status: "ocr-queued" });
  t.source("locked", { status: "failed" });
  t.db.prepare(
    `INSERT INTO jobs (id, kind, params_json, state, error, created_at, updated_at) VALUES ('j', 'source-import', ?, 'failed', 'pdf-password-required', 1, 1)`,
  ).run(JSON.stringify({ sourceId: "locked" }));
  t.source("broken", { status: "failed" });
  t.source("gone", { status: "removed" });
  const state = (id: string) => panelSource(t.db, t.workspace, { sourceId: id })?.state;
  expect([state("reading"), state("scan"), state("locked"), state("broken"), state("gone")]).toEqual([
    "reading",
    "reading",
    "locked",
    "failed",
    "removed",
  ]);
  expect(panelSource(t.db, t.workspace, { sourceId: "locked" })?.errorJobId).toBe("j");
  expect(panelSource(t.db, t.workspace, { sourceId: "nothing" })).toBeNull();
  expect(fileToOpen(t.db, t.workspace, "gone")).toBeNull();
});

it("keeps a citation on the version it came from after the file was replaced", async () => {
  const t = setup();
  const old = putBlob(t.workspace, bytes(100), "application/pdf", "pdf");
  const next = putBlob(t.workspace, bytes(200), "application/pdf", "pdf");
  t.source("book", { sha: next });
  t.document("d1", "book", 1, { blobSha: old });
  t.document("d2", "book", 2);
  t.passage("old-p", "book", "d1", "Una pagina che non c'è più.", { page: 40 });
  t.passage("new-p", "book", "d2", "La stessa sezione, riscritta.", { page: 12 });
  expect(panelSource(t.db, t.workspace, { passageId: "old-p" })).toMatchObject({ changed: true, pages: 40, original: "stored", size: 100 });
  expect(panelSource(t.db, t.workspace, { sourceId: "book" })).toMatchObject({ changed: false, pages: 12, size: 200 });
  expect((await readOriginal(t.db, t.workspace, { passageId: "old-p", start: 0, length: 500 })).size).toBe(100);
});

it("opens a citation in the whole text once the same file has been read again", () => {
  const t = setup();
  const sha = putBlob(t.workspace, bytes(80), "text/plain", "txt");
  t.source("notes", { kind: "text", sha, mime: "text/plain" });
  // What a shared exam brings of a file it leaves out: the passage it cites. Then the student picks the file.
  t.document("notes-d1", "notes", 1, { sourceSha: sha });
  t.passage("cited", "notes", "notes-d1", "La forza è una derivata.", { slide: 2 });
  t.passage("reworded", "notes", "notes-d1", "Un testo letto in un altro modo.", { slide: 2 });
  t.document("notes-d2", "notes", 2, { blobSha: sha });
  t.passage("elsewhere", "notes", "notes-d2", "La forza è una derivata.", { slide: 1 });
  t.passage("before", "notes", "notes-d2", "Prima.", { slide: 2 });
  t.passage("whole", "notes", "notes-d2", "La forza è una derivata.", { slide: 2 });
  t.passage("last", "notes", "notes-d2", "Fine.", { slide: 3 });

  expect(panelSource(t.db, t.workspace, { passageId: "cited" })).toMatchObject({ changed: false, older: false, slides: 3, passage: { id: "whole", slide: 2 } });
  expect(panelPage(t.db, { passageId: "cited", unit: "slide", n: 2 })).toMatchObject([
    { id: "before", current: false },
    { id: "whole", current: true },
  ]);
  // A passage the new reading words differently stays in the text it was cited from.
  expect(panelSource(t.db, t.workspace, { passageId: "reworded" })).toMatchObject({ older: true, slides: 2, passage: { id: "reworded" } });
  // So does one from a file that was replaced, even where the new one says the same.
  t.db.prepare(`UPDATE sources SET blob_sha = 'another' WHERE id = 'notes'`).run();
  expect(panelSource(t.db, t.workspace, { passageId: "cited" })).toMatchObject({ changed: true, older: true, passage: { id: "cited" } });
});

it("tells the same words in two places apart, and guesses at neither", () => {
  const t = setup();
  const sha = putBlob(t.workspace, bytes(80), "application/zip", "ptsb");
  t.source("book", { kind: "smartbook", sha });
  t.document("book-d1", "book", 1, { sourceSha: sha });
  const text = "Vale per ogni corpo.";
  t.passage("second", "book", "book-d1", text, { chapter: 1, paragraph: "1.2" });
  t.passage("alike", "book", "book-d1", text, { chapter: 1, paragraph: "1.3" });
  t.document("book-d2", "book", 2);
  t.passage("now-1", "book", "book-d2", text, { chapter: 1, paragraph: "1.1" });
  t.passage("now-2", "book", "book-d2", text, { chapter: 1, paragraph: "1.2" });
  t.passage("now-3a", "book", "book-d2", text, { chapter: 1, paragraph: "1.3" });
  t.passage("now-3b", "book", "book-d2", text, { chapter: 1, paragraph: "1.3" });
  const start = t.db.prepare(`UPDATE passages SET char_start = ? WHERE id = ?`);
  start.run(5, "alike");
  start.run(90, "now-3a");
  start.run(180, "now-3b");
  const opened = () => ["second", "alike"].map((passageId) => panelSource(t.db, t.workspace, { passageId })!.passage!.id);
  expect(opened()).toEqual(["now-2", "alike"]);
  // At the very place it was cited from, there is no doubt.
  start.run(5, "now-3b");
  expect(opened()).toEqual(["now-2", "now-3b"]);
});

it("marks a citation in the whole text when its paragraph was stored in several pieces", () => {
  const t = setup();
  t.source("notes", { kind: "text" });
  t.document("notes-d1", "notes", 1);
  t.passage("first", "notes", "notes-d1", "Un paragrafo lungo,", {});
  t.passage("rest", "notes", "notes-d1", "letto in due pezzi.", {});
  t.db.prepare(`UPDATE passages SET char_start = 0 WHERE id = 'first'`).run();
  t.db.prepare(`UPDATE passages SET char_start = 20 WHERE id = 'rest'`).run();
  const handlers = sourceHandlers(t.db, t.workspace, createRunner(t.db, () => {}));
  const rows = handlers.chapter({ sourceId: "notes", chapter: 0, passageId: "rest" });
  expect(rows).toMatchObject([{ id: "first", current: true }]);
  expect(handlers.chapter({ sourceId: "notes", chapter: 0 })).toMatchObject([{ id: "first", current: false }]);
});

it("marks only the cited paragraphs of a section stored in several pieces", () => {
  const t = setup();
  const paragraphs = Array.from({ length: 40 }, (_, n) => `Paragrafo ${n + 1}: il lavoro di una forza costante vale F per s, con F lungo lo spostamento.`);
  const chapterOf = (id: string, text: string) => {
    t.source(id, { kind: "docx" });
    t.document(`${id}-d1`, id, 1);
    const chunks = chunkText(text);
    expect(chunks.length).toBeGreaterThan(2);
    chunks.forEach((chunk, n) => {
      t.passage(`${id}-${n}`, id, `${id}-d1`, chunk.text, {});
      t.db.prepare(`UPDATE passages SET char_start = ?, char_end = ? WHERE id = ?`).run(chunk.start, chunk.end, `${id}-${n}`);
    });
    return chunks;
  };
  const handlers = sourceHandlers(t.db, t.workspace, createRunner(t.db, () => {}));
  const text = paragraphs.join("\n\n");
  const chunks = chapterOf("word", text);
  chunks.forEach((chunk, n) => {
    const rows = handlers.chapter({ sourceId: "word", chapter: 0, passageId: `word-${n}` });
    const marked = rows.filter((row) => row.current);
    expect(marked).toMatchObject([{ id: `word-${n}`, text: chunk.text }]);
    // Nothing of the file is lost or said twice, and every row has a passage of its own to ask about.
    expect(rows.map((row) => row.text).join("\n\n").split(/\n+/).filter(Boolean)).toEqual(paragraphs);
    expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
  });
  // Without a citation the section stays one block.
  expect(handlers.chapter({ sourceId: "word", chapter: 0 })).toHaveLength(1);

  // A piece that starts or ends inside a paragraph marks the whole paragraph, and one inside a formula the whole formula.
  const long = `Prima.\n\n${"Una frase del paragrafo lungo che continua. ".repeat(80).trim()}\n\nDopo.`;
  chapterOf("long", long);
  const [before, whole, after] = handlers.chapter({ sourceId: "long", chapter: 0, passageId: "long-1" });
  expect([before!.text, whole!.current, after!.text]).toEqual(["Prima.", true, "Dopo."]);
  const steps = Array.from({ length: 40 }, (_, n) => `x_{${n}} &= y_{${n}} + z_{${n}} + w_{${n}} + u_{${n}} \\\\\n\n`).join("");
  chapterOf("formula", `Prima.\n\n${"Testo. ".repeat(190)}\n\n$$\n${steps}$$\n\n${"Altro. ".repeat(230)}\n\nDopo.`);
  for (const n of [0, 1, 2])
    for (const row of handlers.chapter({ sourceId: "formula", chapter: 0, passageId: `formula-${n}` }))
      expect(row.text.split("$$").length % 2).toBe(1);

  // Text without blank lines, such as a transcript or a list, is one paragraph: it is marked by its lines or its sentences.
  const sentences = Array.from({ length: 300 }, (_, n) => `Frase ${n + 1} di una lezione trascritta senza mai andare a capo.`);
  const items = Array.from({ length: 200 }, (_, n) => `- Voce ${n + 1}: una forza costante. Il suo lavoro vale F per s.`);
  for (const [id, body] of [["transcript", sentences.join(" ")], ["list", items.join("\n")]] as const)
    chapterOf(id, body).forEach((chunk, n) => {
      const rows = handlers.chapter({ sourceId: id, chapter: 0, passageId: `${id}-${n}` });
      const [marked] = rows.filter((row) => row.current);
      expect(marked!.text).toContain(chunk.text);
      // Up to about one more piece, when the text starts or ends that near.
      expect(marked!.text.length).toBeLessThanOrEqual(chunk.text.length + 1400);
      expect(rows.map((row) => row.text).join(" ").replace(/\s+/g, " ")).toBe(body.replace(/\s+/g, " "));
      if (id === "list") for (const row of rows) expect(row.text).toMatch(/^- Voce/);
    });
  // Half a table would lose its header.
  const table = ["| Forza | Lavoro |", "| --- | --- |", ...Array.from({ length: 200 }, (_, n) => `| F${n + 1} costante. | Vale F per s. |`)].join("\n");
  chapterOf("table", `Prima.\n\n${table}\n\nDopo.`);
  expect(handlers.chapter({ sourceId: "table", chapter: 0, passageId: "table-2" }).map((row) => row.text)).toEqual(["Prima.", table, "Dopo."]);
});

it("reads a citation to an older version with that version's own kind and type", () => {
  const t = setup();
  const old = putBlob(t.workspace, bytes(100), "application/pdf", "pdf");
  const next = putBlob(t.workspace, bytes(200), "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "docx");
  // Replaced by a Word file: the source's own columns now describe the Word file.
  t.source("notes", { sha: next, kind: "docx", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" });
  t.document("d1", "notes", 1, { blobSha: old, kind: "pdf" });
  t.document("d2", "notes", 2, { blobSha: next, kind: "docx" });
  t.passage("old-p", "notes", "d1", "Una pagina del PDF di prima.", { page: 3 });
  expect(panelSource(t.db, t.workspace, { passageId: "old-p" })).toMatchObject({ kind: "pdf", mime: "application/pdf", original: "stored", size: 100 });
  expect(panelSource(t.db, t.workspace, { sourceId: "notes" })).toMatchObject({ kind: "docx", size: 200 });
});

it("lists the read text of one page or slide in reading order", () => {
  const t = setup();
  t.source("slides", { kind: "pptx" });
  t.document("sd", "slides", 1);
  t.passage("s12a", "slides", "sd", "Area sotto la curva", { slide: 12 });
  t.passage("s12b", "slides", "sd", "Speaker notes: integrale con segno", { slide: 12 });
  t.passage("s13", "slides", "sd", "Moto verticale", { slide: 13 });
  expect(panelPage(t.db, { passageId: "s12b", unit: "slide", n: 12 })).toEqual([
    { id: "s12a", text: "Area sotto la curva", sectionPath: "2.2 Moto rettilineo", current: false },
    { id: "s12b", text: "Speaker notes: integrale con segno", sectionPath: "2.2 Moto rettilineo", current: true },
  ]);
  expect(panelPage(t.db, { sourceId: "slides", unit: "slide", n: 13 }).map((row) => row.id)).toEqual(["s13"]);
  expect(panelPage(t.db, { sourceId: "slides", unit: "slide", n: 99 })).toEqual([]);
});

/** Stores `text` as one section read in pieces, as an import does. */
function storePieces(t: ReturnType<typeof setup>, id: string, text: string, mime?: string) {
  t.source(id, { kind: mime === "text/plain" ? "text" : "docx", mime });
  t.document(`${id}-d1`, id, 1);
  return chunkText(text).map((chunk, n) => {
    t.passage(`${id}-${n}`, id, `${id}-d1`, chunk.text, {});
    t.db.prepare(`UPDATE passages SET char_start = ?, char_end = ? WHERE id = ?`).run(chunk.start, chunk.end, `${id}-${n}`);
    return `${id}-${n}`;
  });
}

it("shows the tables of a Word file whole, apart from each other and from the text round them, whichever piece is cited", () => {
  const t = setup();
  const table = (name: string, rows: number) => [`| ${name} | Valore |`, "| --- | --- |", ...Array.from({ length: rows }, (_, n) => `| ${name}${n + 1} a caldo. | ${n} |`)].join("\n");
  const parts = ["Prima. ".repeat(150).trim(), table("Rame", 60), "In mezzo. ".repeat(150).trim(), table("Vetro", 300), table("Ferro", 3), "Dopo. ".repeat(260).trim()];
  const ids = storePieces(t, "word", parts.join("\n\n"));
  expect(ids.length).toBeGreaterThan(6);
  const handlers = sourceHandlers(t.db, t.workspace, createRunner(t.db, () => {}));
  for (const passageId of [undefined, ...ids]) {
    const rows = handlers.chapter({ sourceId: "word", chapter: 0, passageId });
    const shown = rows.map((row) => row.text).join("\n\n");
    for (const part of parts.filter((part) => part.startsWith("|"))) expect(`\n\n${shown}\n\n`).toContain(`\n\n${part}\n\n`);
    if (passageId) expect(rows.filter((row) => row.current)).toHaveLength(1);
  }
});

it("tells the rows of a long Word table from the next table, with minus signs in the first column or a header as long as a passage", () => {
  const t = setup();
  const cold = ["| Temperatura | Misura |", "| --- | --- |", ...Array.from({ length: 300 }, (_, n) => `| -${n + 1} | una misura presa al freddo ${n} |`)].join("\n");
  const wide = [`| ${"Prima colonna ".repeat(57).trim()} | ${"Seconda colonna ".repeat(50).trim()} |`, "| --- | --- |", ...Array.from({ length: 300 }, (_, n) => `| ${n} | un valore ${n} |`)].join("\n");
  const text = [cold, wide].join("\n\n");
  const ids = storePieces(t, "cold", text);
  expect(ids.length).toBeGreaterThan(8);
  const handlers = sourceHandlers(t.db, t.workspace, createRunner(t.db, () => {}));
  expect(handlers.chapter({ sourceId: "cold", chapter: 0 }).map((row) => row.text).join("\n\n")).toBe(text);
});

it("adds no line break to a text file where a long line was stored in pieces, and keeps the ones it has", () => {
  const t = setup();
  const line = Array.from({ length: 500 }, (_, n) => `parola${n}`).join(" ");
  const notes = Array.from({ length: 60 }, (_, n) => `${n + 1}. Una voce degli appunti presi a lezione`).join("\n");
  const cited = storePieces(t, "line", line, "text/plain")[1]!;
  storePieces(t, "notes", notes, "text/plain");
  const handlers = sourceHandlers(t.db, t.workspace, createRunner(t.db, () => {}));
  const shown = (sourceId: string) => handlers.chapter({ sourceId, chapter: 0 }).map((row) => row.text).join("\n\n");
  expect(shown("line")).toBe(line);
  expect(shown("notes").split("\n").filter((text) => /^\d+\. .* lezione$/.test(text)).length).toBeGreaterThanOrEqual(58);
  // The file of an exam someone shared can hold any number here.
  for (const breaks of [-1, 1e12, 1.5, null, "2", { toString: 0, valueOf: 0 }]) {
    t.db.prepare(`UPDATE passages SET locator_json = json_set(locator_json, '$.page', 1, '$.breaks', json(?)) WHERE source_id = 'line'`).run(JSON.stringify(breaks));
    expect(shown("line").replace(/\s+/g, " ")).toBe(line);
    expect(handlers.chapter({ sourceId: "line", chapter: 0, passageId: cited }).map((row) => row.text).join(" ").replace(/\s+/g, " ")).toBe(line);
    expect(passagesAround(t.db, cited).map((row) => row.text).join(" ").replace(/\s+/g, " ")).toBe(line);
  }
});
