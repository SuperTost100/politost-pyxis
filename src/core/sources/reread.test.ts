import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { uuidv7 } from "../../shared/ids";
import { putBlob } from "../blobs";
import { openDatabase } from "../db/connection";
import { createRunner } from "../jobs/runner";
import { tempDir } from "../test-temp";
import { addExtractionVersion, extractDocx, extractPlain, mimeFor, OFFICE_READER, storeExtracted, type ExtractedDocument } from "./documents";
import { sourceHandlers } from "./handlers";
import { registerSourceJobs, type Extraction } from "./jobs";
import { extForMime } from "./manage";
import { panelSource } from "./panel";
import { hashFiles } from "./quality";
import { readOldSharedFiles, rereadOldFiles } from "./reread";
import { sourcePassages } from "./smartbook";
import { docxOf } from "./test-office";

const TABLE = `<w:tbl>${[["Materiale", "k"], ["Rame", "390"]].map((row) => `<w:tr>${row.map((text) => `<w:tc><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`).join("")}</w:tr>`).join("")}</w:tbl>`;
const FILE = docxOf(["Prima della tabella.", { xml: TABLE }]);
const page = (text: string): ExtractedDocument => ({ pages: [{ text, locator: {}, section: "text" }], scanned: false });
const OLD = page("Prima della tabella.\n\nMateriale\n\nk\n\nRame\n\n390");
const NOW = "Prima della tabella.\n\n| Materiale | k |\n| --- | --- |\n| Rame | 390 |";

function setup() {
  const workspace = tempDir("pyxis-reread-");
  const db = openDatabase(":memory:");
  const runner = createRunner(db, () => {});
  const read = vi.fn(async (_input: { path: string; ext: string }): Promise<Extraction> => ({ document: await extractDocx(FILE) }));
  const onRead = vi.fn();
  /** A Word file as an earlier version stored it. */
  const old = (extracted = OLD, bytes = FILE) => {
    const { sourceId } = storeExtracted(db, workspace, { title: "Dispensa", kind: "docx", mime: mimeFor(".docx"), ext: ".docx", bytes, extracted });
    db.prepare(`UPDATE source_documents SET tree_json = json_remove(tree_json, '$.reader') WHERE source_id = ?`).run(sourceId);
    return sourceId;
  };
  const run = () => rereadOldFiles({ db, workspace, read, hash: hashFiles, onRead });
  const texts = (sourceId: string) => sourcePassages(db, sourceId).map((row) => row.text);
  const versions = (sourceId: string) =>
    db.prepare(`SELECT json_extract(tree_json, '$.reader') FROM source_documents WHERE source_id = ? ORDER BY version`).pluck().all(sourceId);
  return { workspace, db, runner, read, onRead, old, run, texts, versions };
}

describe("files read by an earlier version", () => {
  it("are read again once, and what cites them keeps its passage", async () => {
    const t = setup();
    const id = t.old();
    t.db.prepare(`UPDATE sources SET updated_at = 5 WHERE id = ?`).run(id);
    const passage = sourcePassages(t.db, id)[0]!.id;
    await t.run();
    expect(t.texts(id)).toEqual([NOW]);
    expect(t.versions(id)).toEqual([null, OFFICE_READER]);
    expect(t.onRead.mock.calls).toEqual([[id]]);
    expect(t.db.prepare(`SELECT status, updated_at FROM sources WHERE id = ?`).get(id)).toEqual({ status: "ready", updated_at: 5 });
    // The citation opens the text it came from, and nothing says the file changed.
    expect(panelSource(t.db, t.workspace, { passageId: passage })).toMatchObject({ changed: false, original: "stored", passage: { id: passage, text: OLD.pages[0]!.text } });
    expect(t.db.prepare(`SELECT COUNT(*) FROM jobs`).pluck().get()).toBe(0);
    await t.run();
    expect(t.read).toHaveBeenCalledTimes(1);
  });

  it("get no new version when there is nothing more to read, or nothing that can be used", async () => {
    const t = setup();
    const same = t.old(await extractDocx(FILE));
    const damaged = t.old();
    const scan = t.old();
    const ocr = t.old();
    t.db.prepare(`UPDATE passages SET locator_json = '{"picture":1}' WHERE source_id = ?`).run(ocr);
    const answers: Record<string, () => Promise<Extraction>> = {
      [damaged]: () => Promise.reject(new Error("source-read-timeout")),
      [scan]: async () => ({ document: { ...(await extractDocx(FILE)), scanned: true } }),
    };
    // Each source is read in turn, the last one stored first.
    const order = [ocr, scan, damaged, same];
    order.forEach((id, i) => t.db.prepare(`UPDATE sources SET updated_at = ? WHERE id = ?`).run(10 - i, id));
    for (const id of order) t.read.mockImplementationOnce(answers[id] ?? (async () => ({ document: await extractDocx(FILE) })));
    await t.run();
    expect(t.read).toHaveBeenCalledTimes(4);
    for (const id of order) expect(t.versions(id)).toEqual([OFFICE_READER]);
    expect(t.texts(damaged)).toEqual([OLD.pages[0]!.text]);
    expect(t.onRead).not.toHaveBeenCalled();
    await t.run();
    expect(t.read).toHaveBeenCalledTimes(4);
  });

  it("are tried again at the next start when the reader stopped, which says nothing about the file", async () => {
    const t = setup();
    const id = t.old();
    for (const code of ["source-worker-exited", "source-worker-stop-failed"]) {
      t.read.mockRejectedValueOnce(new Error(code));
      await t.run();
      expect(t.versions(id)).toEqual([null]);
    }
    await t.run();
    expect(t.texts(id)).toEqual([NOW]);
  });

  it("keep the place among the recent ones that a rename gave them meanwhile", async () => {
    const t = setup();
    const id = t.old();
    t.db.prepare(`UPDATE sources SET updated_at = 5 WHERE id = ?`).run(id);
    t.read.mockImplementationOnce(async () => {
      t.db.prepare(`UPDATE sources SET title = 'Termodinamica', updated_at = 9 WHERE id = ?`).run(id);
      return { document: await extractDocx(FILE) };
    });
    await t.run();
    expect(t.texts(id)).toEqual([NOW]);
    expect(t.db.prepare(`SELECT title, updated_at FROM sources WHERE id = ?`).get(id)).toEqual({ title: "Termodinamica", updated_at: 9 });
  });

  it("wait for the next start while a job works on them or a plan is being made from them", async () => {
    const t = setup();
    const id = t.old();
    const job = (kind: string, state: string, params: unknown) => {
      t.db.prepare(`DELETE FROM jobs`).run();
      t.db.prepare(`INSERT INTO jobs (id, kind, state, params_json, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)`).run(uuidv7(), kind, state, JSON.stringify(params));
    };
    for (const [kind, state] of [["plan-build", "running"], ["plan-rebuild", "succeeded"]] as const) {
      job(kind, state, { planId: "p", input: { sourceIds: ["other", id] } });
      await t.run();
    }
    job("source-import", "failed", { sourceId: id });
    await t.run();
    expect(t.read).not.toHaveBeenCalled();
    expect(t.versions(id)).toEqual([null]);

    // The student replaced the file, or removed it, while it was being read.
    t.db.prepare(`DELETE FROM jobs`).run();
    t.read.mockImplementationOnce(async () => {
      addExtractionVersion(t.db, id, page("Quello che ha letto lo studente."));
      return { document: await extractDocx(FILE) };
    });
    await t.run();
    expect(t.texts(id)).toEqual(["Quello che ha letto lo studente."]);
    const removed = t.old();
    t.read.mockImplementationOnce(async () => {
      t.db.prepare(`UPDATE sources SET status = 'removed' WHERE id = ?`).run(removed);
      return { document: await extractDocx(FILE) };
    });
    await t.run();
    expect(t.versions(removed)).toEqual([null]);
  });

  it("are read where they are in a linked folder, unless they changed or are gone", async () => {
    const t = setup();
    const folder = join(t.workspace, "Corsi");
    mkdirSync(folder);
    t.db.prepare(`INSERT INTO linked_folders (id, path, mode, created_at) VALUES ('f', ?, 'root', 1)`).run(folder);
    const linked = async (name: string) => {
      const path = join(folder, name);
      writeFileSync(path, FILE);
      const { sourceId } = storeExtracted(t.db, t.workspace, { title: name, kind: "docx", mime: mimeFor(".docx"), ext: ".docx", linked: true, extracted: OLD });
      t.db.prepare(`UPDATE source_documents SET tree_json = json_remove(tree_json, '$.reader') WHERE source_id = ?`).run(sourceId);
      const [sha] = await hashFiles([path], 1e9);
      t.db
        .prepare(`INSERT INTO linked_files (folder_id, rel_path, subfolder, source_id, size, mtime_ms, content_hash) VALUES ('f', ?, '', ?, 1, 1, ?)`)
        .run(name, sourceId, sha);
      return { sourceId, path };
    };
    const kept = await linked("a.docx");
    const changed = await linked("b.docx");
    const gone = await linked("c.docx");
    writeFileSync(changed.path, docxOf(["Altro."]));
    rmSync(gone.path);
    const passage = sourcePassages(t.db, kept.sourceId)[0]!.id;
    await t.run();
    expect(t.read.mock.calls).toEqual([[{ path: kept.path, ext: ".docx" }]]);
    expect(t.texts(kept.sourceId)).toEqual([NOW]);
    expect(t.versions(changed.sourceId)).toEqual([null]);
    expect(panelSource(t.db, t.workspace, { passageId: passage })).toMatchObject({ changed: false, older: true, original: "linked" });
    // A version read from a changed file still says so.
    addExtractionVersion(t.db, t.old(), OLD);
    t.db.prepare(`UPDATE source_documents SET tree_json = json_remove(tree_json, '$.reread') WHERE source_id = ?`).run(kept.sourceId);
    expect(panelSource(t.db, t.workspace, { passageId: passage })).toMatchObject({ changed: true });
  });

  it("are not published when the file in the linked folder changes while it is read", async () => {
    const t = setup();
    const path = join(t.workspace, "a.docx");
    writeFileSync(path, FILE);
    t.db.prepare(`INSERT INTO linked_folders (id, path, mode, created_at) VALUES ('f', ?, 'root', 1)`).run(t.workspace);
    const { sourceId } = storeExtracted(t.db, t.workspace, { title: "a", kind: "docx", mime: mimeFor(".docx"), ext: ".docx", linked: true, extracted: OLD });
    t.db.prepare(`UPDATE source_documents SET tree_json = json_remove(tree_json, '$.reader') WHERE source_id = ?`).run(sourceId);
    const [sha] = await hashFiles([path], 1e9);
    t.db.prepare(`INSERT INTO linked_files (folder_id, rel_path, subfolder, source_id, size, mtime_ms, content_hash) VALUES ('f', 'a.docx', '', ?, 1, 1, ?)`).run(sourceId, sha);
    t.read.mockImplementationOnce(async () => {
      // The student saves the file between the check of its hash and the reading.
      writeFileSync(path, docxOf(["Altro."]));
      return { document: await extractDocx(readFileSync(path)) };
    });
    await t.run();
    expect(t.texts(sourceId)).toEqual([OLD.pages[0]!.text]);
    expect(t.versions(sourceId)).toEqual([null]);
    expect(t.onRead).not.toHaveBeenCalled();
    // Even when the first text is back before the second check of its hash.
    t.read.mockImplementationOnce(async () => {
      writeFileSync(path, docxOf(["Altro."]));
      const document = await extractDocx(readFileSync(path));
      writeFileSync(path, FILE);
      return { document };
    });
    writeFileSync(path, FILE);
    await t.run();
    expect(t.read).toHaveBeenCalledTimes(2);
    expect(t.texts(sourceId)).toEqual([OLD.pages[0]!.text]);
    expect(t.onRead).not.toHaveBeenCalled();
  });

  it("are read by themselves some time after the start, without an engine", async () => {
    const t = setup();
    const id = t.old();
    const work = vi.fn(async () => ({ document: await extractDocx(FILE) }));
    const onChange = vi.fn();
    const run = vi.fn();
    sourceHandlers(t.db, t.workspace, t.runner, undefined, work as never, undefined, { watch: null, rereadDelay: 5, onChange, run: run as never });
    await expect.poll(() => t.texts(id), { timeout: 15_000 }).toEqual([NOW]);
    await expect.poll(() => onChange.mock.calls.length, { timeout: 15_000 }).toBeGreaterThan(0);
    expect(work.mock.calls.map((call) => (call as unknown[])[0])).toEqual(["extract-worker"]);
    expect(run).not.toHaveBeenCalled();
  });
});

describe("files a shared exam brought to an earlier version", () => {
  function shared() {
    const t = setup();
    const extract = vi.fn(async () => ({ document: extractPlain("Tutto il testo del file.", false) }));
    registerSourceJobs(t.db, t.workspace, t.runner, extract as never);
    const source = (name: string, fields: { mime?: string; kind?: string; tree?: unknown; status?: string } = {}) => {
      const mime = fields.mime ?? "text/plain";
      const sha = putBlob(t.workspace, new TextEncoder().encode(name), mime, (extForMime(mime) ?? ".bin").slice(1));
      t.db
        .prepare(`INSERT INTO sources (id, kind, title, blob_sha, mime, status, library, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, 1, 1)`)
        .run(name, fields.kind ?? "text", name, sha, mime, fields.status ?? "ready");
      if (!fields.tree) return;
      t.db.prepare(`INSERT INTO source_documents (id, source_id, version, tree_json, created_at) VALUES (?, ?, 1, ?, 1)`).run(`${name}-d`, name, JSON.stringify(fields.tree));
      t.db
        .prepare(`INSERT INTO passages (id, source_id, document_id, text, locator_json, section_path, created_at) VALUES (?, ?, ?, 'Citato.', '{}', 'text', 1)`)
        .run(`${name}-p`, name, `${name}-d`);
    };
    const started = () =>
      t.db.prepare(`SELECT json_extract(params_json, '$.sourceId') FROM jobs WHERE json_extract(params_json, '$.shared') = 1 ORDER BY rowid`).pluck().all();
    const job = (id: string, kind: string, state: string, params: unknown) =>
      t.db.prepare(`INSERT INTO jobs (id, kind, state, params_json, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)`).run(id, kind, state, JSON.stringify(params));
    return { ...t, extract, source, started, job, go: () => readOldSharedFiles(t.db, t.workspace, t.runner) };
  }

  it("are read once, with the cited text kept", async () => {
    const t = shared();
    t.source("without text");
    t.source("only what it cites", { tree: { sourceSha: "x" } });
    t.source("whole", { tree: { sourceSha: "x", wholeText: true } });
    t.source("read here", { tree: { blobSha: "x" } });
    t.source("excerpt", { kind: "excerpt", tree: { sourceSha: null } });
    t.source("removed", { status: "removed" });
    t.go();
    expect(t.started()).toEqual(["without text", "only what it cites"]);
    await expect.poll(() => t.db.prepare(`SELECT DISTINCT state FROM jobs`).pluck().all(), { timeout: 15_000 }).toEqual(["succeeded"]);
    for (const id of ["without text", "only what it cites"]) expect(t.texts(id)).toEqual(["Tutto il testo del file."]);
    expect(t.db.prepare(`SELECT text FROM passages WHERE id = 'only what it cites-p'`).pluck().get()).toBe("Citato.");
    t.source("later");
    t.go();
    expect(t.started()).toHaveLength(2);
  });

  it("are read at a later start when a job or a plan held them back", async () => {
    const t = shared();
    for (const id of ["free", "indexing", "in a plan", "in a review"]) t.source(id, { tree: { sourceSha: "x" } });
    t.job("index", "source-index", "queued", { sourceId: "indexing" });
    t.job("build", "plan-build", "running", { planId: "p", input: { sourceIds: ["in a plan"] } });
    t.job("review", "plan-rebuild", "succeeded", { planId: "q", input: { sourceIds: ["in a review"] } });
    t.go();
    expect(t.started()).toEqual(["free"]);
    t.db.prepare(`DELETE FROM jobs WHERE id IN ('index', 'build')`).run();
    t.go();
    expect(t.started()).toEqual(["free", "indexing", "in a plan"]);
    t.db.prepare(`DELETE FROM jobs WHERE id = 'review'`).run();
    t.go();
    expect(t.started()).toEqual(["free", "indexing", "in a plan", "in a review"]);
    // They end before the test does: Windows doesn't delete the folder of a file that is still being read.
    await expect.poll(() => t.db.prepare(`SELECT DISTINCT state FROM jobs`).pluck().all(), { timeout: 15_000 }).toEqual(["succeeded"]);
  });

  it("do not start again once the student stopped or dismissed their reading", () => {
    const t = shared();
    for (const id of ["held", "dismissed", "stopped"]) t.source(id, { tree: { sourceSha: "x" } });
    t.job("index", "source-index", "running", { sourceId: "held" });
    t.job("old", "source-import", "cancelled", { sourceId: "stopped" });
    t.go();
    expect(t.started()).toEqual(["dismissed"]);
    // Both are dismissed, and the job that held the first one back ends.
    t.db.prepare(`DELETE FROM jobs`).run();
    t.go();
    expect(t.started()).toEqual(["held"]);
    t.db.prepare(`DELETE FROM jobs`).run();
    t.go();
    expect(t.started()).toEqual([]);
  });

  it("are not read as files of an earlier version while they have only what the exam cites", async () => {
    const t = shared();
    const sourceId = t.old();
    t.db.prepare(`UPDATE source_documents SET tree_json = json_set(tree_json, '$.sourceSha', 'x') WHERE source_id = ?`).run(sourceId);
    await t.run();
    expect(t.read).not.toHaveBeenCalled();
    t.db.prepare(`UPDATE source_documents SET tree_json = json_set(tree_json, '$.wholeText', json('true')) WHERE source_id = ?`).run(sourceId);
    await t.run();
    expect(t.read).toHaveBeenCalledTimes(1);
  });

  it("are left alone when they are photos, which an engine may read", () => {
    const t = shared();
    t.source("photo", { mime: "image/png", kind: "image" });
    t.go();
    expect(t.started()).toEqual([]);
  });
});
