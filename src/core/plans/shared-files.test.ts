import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { planFileSchema, type PlanFile } from "../../shared/plan-file";
import { putBlob } from "../blobs";
import { openDatabase } from "../db/connection";
import { createRunner } from "../jobs/runner";
import { extractPlain, storeExtracted } from "../sources/documents";
import { registerSourceJobs, type Extraction } from "../sources/jobs";
import { sourceHandlers } from "../sources/handlers";
import { sha256 } from "../sources/quality";
import { addExpectedFile, rememberExpectedFile, type ExpectedFile } from "../sources/shared";
import { removeSource } from "../sources/manage";
import { panelSource } from "../sources/panel";
import { chapterPassages, listSources, parseSmartbook, smartbookChapters, sourcePassages } from "../sources/smartbook";
import { tempDir } from "../test-temp";
import { topicExercises } from "../study/exercises";
import { exportPlan } from "./file";
import { planHandlers } from "./handlers";

const TEXT = "Il lavoro vale F per s.\n\nLa potenza è lavoro nel tempo.\n\nL'energia si conserva.";
const PASSAGES = TEXT.split("\n\n");

/** Reads a text file one paragraph at a time. */
const read = (text: string): Extraction => ({
  document: {
    ...extractPlain(text, false),
    pages: text.split("\n\n").map((paragraph, index) => ({ text: paragraph, locator: { page: index + 1 }, section: "text" })),
  },
});

function computer(extract: () => Promise<Extraction> = () => Promise.resolve(read(TEXT))) {
  const workspace = tempDir("pyxis-shared-files-");
  const db = openDatabase(":memory:");
  const runner = createRunner(db, () => {});
  registerSourceJobs(db, workspace, runner, extract as never);
  const library = (title: string, extracted = read(TEXT).document!, bytes = TEXT) =>
    storeExtracted(db, workspace, {
      title,
      kind: "text",
      mime: "text/plain",
      ext: ".txt",
      bytes: new TextEncoder().encode(bytes),
      extracted,
    }).sourceId;
  return { db, workspace, runner, library, plans: planHandlers(db, workspace, runner) };
}

/** An exam with one file, whose second passage (or the ones named) a lesson and a topic cite, exported without its files. */
function sharedWithoutFiles(cites: boolean | number[] = true, extracted?: Extraction["document"]): PlanFile {
  const { db, workspace, library } = computer();
  const source = library("Dispensa", extracted);
  const passages = db.prepare("SELECT id FROM passages WHERE source_id = ? ORDER BY rowid").pluck().all(source) as string[];
  db.exec(`
    INSERT INTO plans (id,title,status,created_at,updated_at) VALUES ('plan','Fisica','ready',1,1);
    INSERT INTO topics (id,plan_id,title,position,created_at) VALUES ('topic','plan','Moti',0,1);
    INSERT INTO plan_sources (plan_id,source_id) VALUES ('plan','${source}');
    INSERT INTO items (id,plan_id,topic_id,kind,body_json,created_at) VALUES ('lesson','plan','topic','lesson','{"markdown":"Testo [S1]."}',1);
  `);
  for (const passage of cites === true ? [passages[1]!] : cites ? cites.map((index) => passages[index]!) : [])
    db.exec(`
      INSERT INTO topic_passages (topic_id,passage_id) VALUES ('topic','${passage}');
      INSERT INTO item_passages (item_id,passage_id) VALUES ('lesson','${passage}');
    `);
  return planFileSchema.parse(JSON.parse(JSON.stringify(exportPlan(db, "plan", { workspace }))));
}

type Computer = ReturnType<typeof computer>;
const importedSource = ({ db }: Computer, planId: string) =>
  db.prepare("SELECT source_id FROM plan_sources WHERE plan_id = ?").pluck().get(planId) as string;
const texts = ({ db }: Computer, sourceId: string) => sourcePassages(db, sourceId).map((row) => row.text);
const cited = ({ db }: Computer) =>
  db.prepare("SELECT p.id, p.text, ip.stale FROM item_passages ip JOIN passages p ON p.id = ip.passage_id").all() as Array<{
    id: string;
    text: string;
    stale: number;
  }>;
const jobs = ({ db }: Computer) => db.prepare("SELECT state FROM jobs WHERE kind = 'source-import'").pluck().all();
const located = (file: PlanFile): PlanFile => ({
  ...file,
  sources: file.sources!.map((source) => ({ ...source, data: Buffer.from(TEXT).toString("base64") })),
});

describe("a shared exam's file that comes without its text", () => {
  it("takes the text of the Library copy, with the cited passage in its place", () => {
    const mine = computer();
    const copy = mine.library("La mia dispensa");
    const { planId } = mine.plans.import({ ...sharedWithoutFiles(), libraryFor: { "0": copy } });
    const source = importedSource(mine, planId);
    expect(texts(mine, source)).toEqual(PASSAGES);
    expect(cited(mine)).toEqual([{ id: sourcePassages(mine.db, source)[1]!.id, text: PASSAGES[1], stale: 0 }]);
    expect(panelSource(mine.db, mine.workspace, { passageId: cited(mine)[0]!.id })).toMatchObject({ original: "stored", older: false });
    // The Library's own copy is untouched, and nothing had to be read again.
    expect(texts(mine, copy)).toEqual(PASSAGES);
    expect(jobs(mine)).toEqual([]);
  });

  it("keeps a passage the Library copy reads differently, and still opens its file", () => {
    const mine = computer();
    const copy = mine.library("La mia dispensa", read("Tutto in un brano solo.").document!);
    const { planId } = mine.plans.import({ ...sharedWithoutFiles(), libraryFor: { "0": copy } });
    expect(texts(mine, importedSource(mine, planId))).toEqual(["Tutto in un brano solo."]);
    expect(cited(mine)).toMatchObject([{ text: PASSAGES[1], stale: 0 }]);
    expect(panelSource(mine.db, mine.workspace, { passageId: cited(mine)[0]!.id })).toMatchObject({
      original: "stored",
      changed: false,
      older: true,
    });
  });

  it("reads the file when the Library copy has not been read", async () => {
    const mine = computer();
    const sha = putBlob(mine.workspace, new TextEncoder().encode(TEXT), "text/plain", "txt");
    mine.db
      .prepare("INSERT INTO sources (id,kind,title,blob_sha,mime,status,created_at,updated_at) VALUES ('lib','text','Copia',?,'text/plain','failed',1,1)")
      .run(sha);
    const { planId } = mine.plans.import({ ...sharedWithoutFiles(), libraryFor: { "0": "lib" } });
    await expect.poll(() => jobs(mine), { timeout: 15_000 }).toEqual(["succeeded"]);
    expect(texts(mine, importedSource(mine, planId))).toEqual(PASSAGES);
  });

  it("reads a file the student picked, and leaves the lessons that cite it up to date", async () => {
    const mine = computer();
    const { planId } = mine.plans.import(located(sharedWithoutFiles()));
    const source = importedSource(mine, planId);
    await expect.poll(() => jobs(mine), { timeout: 15_000 }).toEqual(["succeeded"]);
    expect(texts(mine, source)).toEqual(PASSAGES);
    expect(cited(mine)).toMatchObject([{ text: PASSAGES[1], stale: 0 }]);
    expect(panelSource(mine.db, mine.workspace, { passageId: cited(mine)[0]!.id })).toMatchObject({ original: "stored", changed: false });
  });

  it("shows a file nothing cites as being read until its text is there", async () => {
    let finish!: () => void;
    const mine = computer(() => new Promise((resolve) => (finish = () => resolve(read(TEXT)))));
    const { planId } = mine.plans.import(located(sharedWithoutFiles(false)));
    const source = importedSource(mine, planId);
    await expect.poll(() => panelSource(mine.db, mine.workspace, { sourceId: source })!.state, { timeout: 15_000 }).toBe("reading");
    await expect.poll(() => typeof finish, { timeout: 15_000 }).toBe("function");
    finish();
    await expect.poll(() => jobs(mine), { timeout: 15_000 }).toEqual(["succeeded"]);
    expect(texts(mine, source)).toEqual(PASSAGES);
    expect(panelSource(mine.db, mine.workspace, { sourceId: source })!.state).toBe("ready");
  });

  it("shows a file as being read while it waits for its turn, as a new source does", () => {
    const mine = computer(() => new Promise(() => {}));
    const { planId } = mine.plans.import(located(sharedWithoutFiles(false)));
    expect(panelSource(mine.db, mine.workspace, { sourceId: importedSource(mine, planId) })!.state).toBe("reading");
  });

  it("does not leave a file waiting for a job that could not be stored", () => {
    const mine = computer(() => new Promise(() => {}));
    mine.db.exec(`CREATE TRIGGER no_jobs BEFORE INSERT ON jobs BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
    expect(() => mine.plans.import(located(sharedWithoutFiles(false)))).toThrow("disk full");
    expect(mine.db.prepare(`SELECT COUNT(*) FROM sources WHERE status = 'queued'`).pluck().get()).toBe(0);
  });

  it("passes a file on without the whole-text mark until it has been read here", async () => {
    let finish!: () => void;
    const mine = computer(() => new Promise((resolve) => (finish = () => resolve(read(TEXT)))));
    const { planId } = mine.plans.import(located(sharedWithoutFiles()));
    const shared = () => exportPlan(mine.db, planId, { embed: true, workspace: mine.workspace });
    expect(shared().sources![0]).toMatchObject({ data: expect.any(String) });
    expect(shared().sources![0]!.wholeText).toBeUndefined();
    await expect.poll(() => typeof finish, { timeout: 15_000 }).toBe("function");
    finish();
    await expect.poll(() => jobs(mine), { timeout: 15_000 }).toEqual(["succeeded"]);
    expect(shared().sources![0]!.wholeText).toBe(true);
    // And from there on: the next student's copy is whole too, and says so.
    const next = computer();
    const again = next.plans.import(shared()).planId;
    expect(texts(next, importedSource(next, again))).toEqual(PASSAGES);
    expect(exportPlan(next.db, again, { embed: true, workspace: next.workspace }).sources![0]!.wholeText).toBe(true);
  });

  it("still refuses a damaged file when the Library copy gives the text", () => {
    const mine = computer();
    const libraryFor = { "0": mine.library("La mia dispensa") };
    const file = sharedWithoutFiles();
    const passage = file.passages![0]!;
    const refusal = (passages: PlanFile["passages"]) => {
      try {
        mine.plans.import({ ...file, passages, libraryFor });
      } catch (error) {
        return (error as { reason?: string }).reason;
      }
      return null;
    };
    expect(refusal([{ ...passage, text: "Un altro testo." }])).toBe("passage-text");
    expect(refusal([passage, { ...passage, sourceId: null, documentId: null }])).toBe("duplicate-id");
    expect(refusal([passage, { ...passage }])).toBe("duplicate-id");
  });

  it("reads a book the student picked into the book the exam brought", async () => {
    const bytes = zipSync({
      "smartbook.json": strToU8(
        JSON.stringify({ id: "demo", title: "Fisica", access: "public", chapters: [{ id: "c1", number: 1, title: "Moti", file: "01.md" }] }),
      ),
      "chapters/01.md": strToU8("## p1 | Energia\nIl vettore.\n"),
      "esercizi.md": strToU8(""),
    });
    const mine = computer(async () => ({ book: parseSmartbook(bytes) }));
    const { planId } = mine.plans.import({
      version: 2,
      title: "Fisica",
      topics: [{ title: "Moti", position: 0 }],
      nodes: [],
      cards: [],
      sources: [
        {
          id: "book",
          kind: "smartbook",
          title: "Fisica",
          sha: null,
          bytes: bytes.length,
          mime: "application/vnd.politost.ptsb",
          data: Buffer.from(bytes).toString("base64"),
        },
      ],
    });
    await expect.poll(() => jobs(mine), { timeout: 15_000 }).toEqual(["succeeded"]);
    const book = importedSource(mine, planId);
    expect(smartbookChapters(mine.db, book)).toMatchObject([{ number: 1, title: "Moti" }]);
    expect(chapterPassages(mine.db, book, 1).map((row) => row.text).join()).toContain("Il vettore.");
    expect(mine.db.prepare("SELECT COUNT(*) FROM smartbooks").pluck().get()).toBe(1);
  });

  it("reads nothing when the exam brought the whole text, or no file", () => {
    const sender = computer();
    const source = sender.library("Dispensa");
    sender.db.exec(`
      INSERT INTO plans (id,title,status,created_at,updated_at) VALUES ('plan','Fisica','ready',1,1);
      INSERT INTO topics (id,plan_id,title,position,created_at) VALUES ('topic','plan','Moti',0,1);
      INSERT INTO plan_sources (plan_id,source_id) VALUES ('plan','${source}');
    `);
    const mine = computer();
    const whole = exportPlan(sender.db, "plan", { embed: true, workspace: sender.workspace });
    expect(texts(mine, importedSource(mine, mine.plans.import(whole).planId))).toEqual(PASSAGES);
    mine.plans.import(sharedWithoutFiles());
    expect(jobs(mine)).toEqual([]);
  });

  it("sends a scan that waits for OCR without text, so the copy offers OCR too", async () => {
    const scan: Extraction = { document: { pages: [], scanned: true } };
    const sender = computer();
    const source = sender.library("Scansione", scan.document);
    sender.db.exec(`
      INSERT INTO plans (id,title,status,created_at,updated_at) VALUES ('plan','Fisica','ready',1,1);
      INSERT INTO topics (id,plan_id,title,position,created_at) VALUES ('topic','plan','Moti',0,1);
      INSERT INTO plan_sources (plan_id,source_id) VALUES ('plan','${source}');
    `);
    const mine = computer(async () => scan);
    const { planId } = mine.plans.import(exportPlan(sender.db, "plan", { embed: true, workspace: sender.workspace }));
    await expect.poll(() => jobs(mine), { timeout: 15_000 }).toEqual(["succeeded"]);
    expect(mine.db.prepare("SELECT status FROM sources WHERE id = ?").pluck().get(importedSource(mine, planId))).toBe("needs-ocr");
  });
});

/** A file on the student's disk. */
function onDisk(mine: Computer, text: string, name = "dispensa.txt") {
  const path = join(mine.workspace, name);
  writeFileSync(path, text);
  return path;
}
const row = (mine: Computer, planId: string) => mine.plans.read({ planId })!.sources[0]!;
const idle = (mine: Computer) =>
  expect.poll(() => jobs(mine).filter((state) => state === "queued" || state === "running"), { timeout: 15_000 }).toEqual([]);
/** An exam on this computer whose only file came with it, whole, and is not in the Library. */
function withItsFile(mine: Computer) {
  const sender = computer();
  const source = sender.library("Dispensa");
  const passage = sourcePassages(sender.db, source)[1]!.id;
  sender.db.exec(`
    INSERT INTO plans (id,title,status,created_at,updated_at) VALUES ('plan','Fisica','ready',1,1);
    INSERT INTO topics (id,plan_id,title,position,created_at) VALUES ('topic','plan','Moti',0,1);
    INSERT INTO plan_sources (plan_id,source_id) VALUES ('plan','${source}');
    INSERT INTO items (id,plan_id,topic_id,kind,body_json,created_at) VALUES ('lesson','plan','topic','lesson','{"markdown":"Testo [S1]."}',1);
    INSERT INTO topic_passages (topic_id,passage_id) VALUES ('topic','${passage}');
    INSERT INTO item_passages (item_id,passage_id) VALUES ('lesson','${passage}');
  `);
  const { planId } = mine.plans.import(exportPlan(sender.db, "plan", { embed: true, workspace: sender.workspace }));
  const own = importedSource(mine, planId);
  // Questions name the source they were written from in their body.
  mine.db
    .prepare("INSERT INTO items (id,plan_id,kind,body_json,created_at) VALUES (?,?,'quiz',?,1)")
    .run(`quiz-${planId}`, planId, JSON.stringify({ questions: [{ id: "q1", sourceId: own }] }));
  return { planId, source: own };
}
const inSubject = (mine: Computer, planId: string, name: string) => {
  mine.db.prepare("INSERT INTO subjects (id,name,created_at) VALUES (?,?,1)").run(name, name);
  mine.db.prepare("UPDATE plans SET subject_id = ? WHERE id = ?").run(name, planId);
};

describe("a shared exam's file that did not come", () => {
  it("says so, with how many of its passages are here, while its text stays in use", () => {
    const mine = computer();
    const { planId } = mine.plans.import(sharedWithoutFiles());
    expect(row(mine, planId)).toMatchObject({
      status: "ready",
      sections: 1,
      shared: { state: "missing", passages: 1, reading: null },
      library: false,
      onlyHere: false,
      twinId: null,
    });
    const uncited = mine.plans.import(sharedWithoutFiles(false)).planId;
    expect(row(mine, uncited)).toMatchObject({ sections: 0, shared: { state: "missing", passages: 0 } });
    expect(panelSource(mine.db, mine.workspace, { sourceId: importedSource(mine, planId) })!.shared).toMatchObject({ state: "missing" });
    expect(mine.plans.footprint({ planId }).files).toBe(0);
  });

  it("says where the file goes on between two cited passages, and joins the ones that touch", () => {
    const paragraph = (n: number, times = 24) => `Paragrafo ${n}. ${"Il lavoro della forza lungo lo spostamento si calcola così. ".repeat(times)}`.trim();
    const shown = (text: Extraction["document"], cites: number[]) => {
      const mine = computer();
      const { planId } = mine.plans.import(sharedWithoutFiles(cites, text));
      const sourceId = importedSource(mine, planId);
      return sourcePassages(mine.db, sourceId, undefined, true).map((row) => [row.text.slice(0, 12), Boolean(row.gap)]);
    };
    const pages = { ...extractPlain("x", false), pages: [1, 2, 3, 4].map((n) => ({ text: paragraph(n, 5), locator: { page: n }, section: "text" })) };
    expect(shown(pages, [0, 1, 3])).toEqual([["Paragrafo 1.", false], ["Paragrafo 2.", false], ["Paragrafo 4.", true]]);
    // One place for the whole text, as in a Word file: only how far apart the passages were read tells.
    const whole = { ...extractPlain("x", false), pages: [{ text: [1, 2, 3, 4].map((n) => paragraph(n)).join("\n\n"), locator: {}, section: "text" }] };
    const all = shown(whole, [0, 1, 2, 3]);
    expect(all).toEqual([["Paragrafo 1.", false]]);
    expect(shown(whole, [0, 3]).map(([, gap]) => gap)).toEqual([false, true]);
  });

  it("takes only the file the exam was made from, and reads it as an import does", async () => {
    const mine = computer();
    const { planId } = mine.plans.import(sharedWithoutFiles());
    const sourceId = importedSource(mine, planId);
    const add = (path: string) => addExpectedFile(mine.db, mine.workspace, mine.runner, { sourceId, path });
    expect(await add(onDisk(mine, "Un altro testo."))).toEqual({ added: false });
    // As long as the right one, so only its content tells them apart.
    expect(await add(onDisk(mine, TEXT.replace("lavoro", "calore")))).toEqual({ added: false });
    expect(row(mine, planId).shared!.state).toBe("missing");
    expect(await add(onDisk(mine, TEXT, "un altro nome.txt"))).toEqual({ added: true });
    expect(row(mine, planId)).toMatchObject({ kind: "text", shared: { state: "partial", passages: 1 }, onlyHere: true });
    await idle(mine);
    expect(row(mine, planId)).toMatchObject({ status: "ready", sections: 1, shared: null, onlyHere: true });
    expect(texts(mine, sourceId)).toEqual(PASSAGES);
    expect(cited(mine)).toMatchObject([{ text: PASSAGES[1], stale: 0 }]);
    expect(mine.db.prepare("SELECT COUNT(*) FROM settings WHERE key LIKE 'shared-file:%'").pluck().get()).toBe(0);
    await expect(add(onDisk(mine, TEXT))).rejects.toThrow("source-missing");
  });

  it("knows the file of an exam imported before Pyxis kept what it expects", async () => {
    const mine = computer();
    const { planId } = mine.plans.import(sharedWithoutFiles());
    mine.db.exec("DELETE FROM settings WHERE key LIKE 'shared-file:%'");
    const add = (path: string) => addExpectedFile(mine.db, mine.workspace, mine.runner, { sourceId: importedSource(mine, planId), path });
    expect(await add(onDisk(mine, "Un altro testo."))).toEqual({ added: false });
    expect(await add(onDisk(mine, TEXT))).toEqual({ added: true });
    await idle(mine);
  });

  /** An exam whose file didn't come and that nothing cites, with only this known of the file. */
  function expecting(file: Partial<ExpectedFile>, extract?: () => Promise<Extraction>) {
    const mine = computer(extract);
    const { planId } = mine.plans.import(sharedWithoutFiles(false));
    const sourceId = importedSource(mine, planId);
    rememberExpectedFile(mine.db, sourceId, { sha: null, kind: null, bytes: 0, mime: null, ...file });
    return { mine, planId, add: (path: string) => sourceHandlers(mine.db, mine.workspace, mine.runner).addShared({ sourceId, path }) };
  }

  it("says a photo is the wrong file before it asks for what reads photos", async () => {
    const { mine, planId, add } = expecting({ kind: "pdf", mime: "application/pdf" });
    expect(await add(onDisk(mine, "foto", "foto.png"))).toEqual({ added: false });
    const photo = expecting({ kind: "image", mime: "image/png", sha: sha256(new TextEncoder().encode("foto")) });
    await expect(photo.add(onDisk(photo.mine, "foto", "foto.png"))).rejects.toMatchObject({ messageKey: "sources.ocrDataMissing" });
    expect([row(mine, planId).shared!.state, row(photo.mine, photo.planId).shared!.state]).toEqual(["missing", "missing"]);
  });

  it("tells the type from the kind when the exam gives no type Pyxis reads", async () => {
    for (const mime of [null, "application/octet-stream"]) {
      const { mine, planId, add } = expecting({ kind: "pdf", mime }, () => new Promise(() => {}));
      expect(await add(onDisk(mine, TEXT))).toEqual({ added: false });
      expect(row(mine, planId).shared!.state).toBe("missing");
      expect(await add(onDisk(mine, TEXT, "dispensa.pdf"))).toEqual({ added: true });
      expect(row(mine, planId)).toMatchObject({ kind: "pdf", shared: { state: "partial", reading: expect.stringMatching(/^(queued|extracting)$/) } });
    }
  });

  it("reads the very file even when the exam gives a type Pyxis doesn't read", async () => {
    const sha = sha256(new TextEncoder().encode(TEXT));
    const { mine, planId, add } = expecting({ kind: "text", mime: "application/octet-stream", sha });
    expect(await add(onDisk(mine, TEXT))).toEqual({ added: true });
    await idle(mine);
    expect(jobs(mine)).toEqual(["succeeded"]);
    expect(texts(mine, importedSource(mine, planId))).toEqual(PASSAGES);
  });

  it("shows the reading that failed instead of a file that is ready", async () => {
    const mine = computer(() => Promise.reject(new Error("extraction-failed")));
    const { planId } = mine.plans.import(located(sharedWithoutFiles()));
    await expect.poll(() => jobs(mine), { timeout: 15_000 }).toEqual(["failed"]);
    expect(row(mine, planId)).toMatchObject({ status: "ready", shared: { state: "partial", reading: "failed" } });
  });

  it("is waiting, then being read, whether the exam cites it or not", async () => {
    for (const cites of [true, false]) {
      const mine = computer(() => new Promise(() => {}));
      const { planId } = mine.plans.import(located(sharedWithoutFiles(cites)));
      expect(row(mine, planId).shared).toEqual({ state: "partial", passages: cites ? 1 : 0, reading: "queued" });
      await expect.poll(() => row(mine, planId).shared!.reading, { timeout: 15_000 }).toBe("extracting");
    }
  });

  it("is passed on so that the next student can add it", async () => {
    const mine = computer();
    const { planId } = mine.plans.import(sharedWithoutFiles(false));
    const again = planFileSchema.parse(JSON.parse(JSON.stringify(exportPlan(mine.db, planId, { embed: true, workspace: mine.workspace }))));
    const original = sharedWithoutFiles(false).sources![0]!;
    expect(again.sources![0]).toMatchObject({ kind: "text", sha: original.sha, bytes: original.bytes, mime: "text/plain" });
    const next = computer();
    const copy = next.plans.import(located(again)).planId;
    await idle(next);
    expect(texts(next, importedSource(next, copy))).toEqual(PASSAGES);
  });

  it("can't go into the Library", () => {
    const mine = computer();
    const { planId } = mine.plans.import(sharedWithoutFiles());
    expect(() => mine.plans.toLibrary({ planId, sourceId: importedSource(mine, planId) })).toThrow();
    expect(listSources(mine.db)).toEqual([]);
  });

  it("takes what it expected with it when the exam is deleted", () => {
    const mine = computer();
    const { planId } = mine.plans.import(sharedWithoutFiles());
    mine.plans.delete({ planId, keepFiles: true });
    expect(mine.db.prepare("SELECT (SELECT COUNT(*) FROM sources) + (SELECT COUNT(*) FROM settings WHERE key LIKE 'shared-file:%')").pluck().get()).toBe(0);
  });
});

describe("a file only a shared exam has", () => {
  it("is listed in the Library as the same source, under the exam's subject, and can be taken back", () => {
    const mine = computer();
    const { planId, source } = withItsFile(mine);
    inSubject(mine, planId, "Fisica");
    const before = { cited: cited(mine), texts: texts(mine, source) };
    expect(row(mine, planId)).toMatchObject({ library: false, onlyHere: true, twinId: null, shared: null });
    expect(mine.plans.toLibrary({ planId, sourceId: source })).toEqual({ sourceId: source, already: false, subject: "Fisica" });
    expect(listSources(mine.db)).toMatchObject([{ id: source, subject: "Fisica", planCount: 1, shared: null }]);
    expect(row(mine, planId)).toMatchObject({ id: source, library: true, onlyHere: false });
    expect(mine.plans.footprint({ planId }).files).toBe(0);
    expect({ cited: cited(mine), texts: texts(mine, source) }).toEqual(before);
    mine.plans.fromLibrary({ planId, sourceId: source });
    expect(listSources(mine.db)).toEqual([]);
    expect(row(mine, planId)).toMatchObject({ library: false, onlyHere: true });
  });

  it("uses the Library's copy when there is one, with every citation as it was", () => {
    const mine = computer();
    const copy = mine.library("La mia dispensa");
    const { planId, source } = withItsFile(mine);
    expect(row(mine, planId)).toMatchObject({ library: false, onlyHere: false, twinId: copy });
    const before = cited(mine);
    mine.db.prepare("INSERT INTO chats (id,title,scope_json,created_at,updated_at) VALUES ('chat','Domande',?,1,1)").run(
      JSON.stringify({ planId, sourceIds: [source] }),
    );
    expect(mine.plans.toLibrary({ planId, sourceId: source })).toEqual({ sourceId: copy, already: true, subject: null });
    expect(listSources(mine.db)).toMatchObject([{ id: copy, title: "La mia dispensa", planCount: 1 }]);
    expect(row(mine, planId)).toMatchObject({ id: copy, library: true, twinId: null });
    expect(cited(mine)).toEqual(before);
    expect(texts(mine, copy)).toEqual(PASSAGES);
    // The citation opens in the Library's text, at the same passage.
    expect(panelSource(mine.db, mine.workspace, { passageId: before[0]!.id })).toMatchObject({ sourceId: copy, changed: false, older: false, original: "stored" });
    // Nothing names the exam's own copy any more.
    expect(mine.db.prepare("SELECT COUNT(*) FROM sources WHERE id = ?").pluck().get(source)).toBe(0);
    expect(mine.db.prepare("SELECT COUNT(*) FROM items WHERE instr(body_json, ?)").pluck().get(source)).toBe(0);
    expect(JSON.parse(mine.db.prepare("SELECT scope_json FROM chats").pluck().get() as string)).toEqual({ planId, sourceIds: [copy] });
    // And the exam can still be passed on and deleted, leaving the Library's file.
    mine.db.exec("DELETE FROM items WHERE kind = 'quiz'");
    const next = computer();
    expect(() => next.plans.import(exportPlan(mine.db, planId, { embed: true, workspace: mine.workspace }))).not.toThrow();
    mine.db.exec("DELETE FROM chats");
    mine.plans.delete({ planId });
    expect(listSources(mine.db)).toMatchObject([{ id: copy, planCount: 0 }]);
  });

  it("is not merged while the Library is still reading its copy", () => {
    const mine = computer(() => new Promise(() => {}));
    const { planId, source } = withItsFile(mine);
    const copy = mine.library("La mia dispensa");
    mine.db.prepare("INSERT INTO jobs (id,kind,state,params_json,created_at,updated_at) VALUES ('j','source-import','running',?,1,1)").run(
      JSON.stringify({ sourceId: copy }),
    );
    expect(() => mine.plans.toLibrary({ planId, sourceId: source })).toThrow();
    expect(row(mine, planId)).toMatchObject({ id: source, twinId: copy });
    expect(texts(mine, copy)).toEqual(PASSAGES);
  });

  it("gives up its own reading when the Library already has the file read", async () => {
    const mine = computer(((_input: unknown, signal: AbortSignal) =>
      new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)))) as never);
    const copy = mine.library("La mia dispensa");
    const { planId } = mine.plans.import(located(sharedWithoutFiles()));
    await expect.poll(() => jobs(mine), { timeout: 15_000 }).toEqual(["running"]);
    expect(mine.plans.toLibrary({ planId, sourceId: importedSource(mine, planId) })).toMatchObject({ sourceId: copy, already: true });
    await expect.poll(() => jobs(mine), { timeout: 15_000 }).toEqual(["cancelled"]);
    expect(row(mine, planId)).toMatchObject({ id: copy, shared: null });
  });

  it("is in two exams at once: neither says it has it alone, and the second then uses the first one's", () => {
    const mine = computer();
    const one = withItsFile(mine);
    const two = withItsFile(mine);
    expect([row(mine, one.planId).onlyHere, row(mine, two.planId).onlyHere]).toEqual([false, false]);
    mine.plans.toLibrary({ planId: one.planId, sourceId: one.source });
    expect(row(mine, two.planId)).toMatchObject({ library: false, twinId: one.source });
    expect(mine.plans.toLibrary({ planId: two.planId, sourceId: two.source })).toMatchObject({ sourceId: one.source, already: true });
    expect(listSources(mine.db)).toMatchObject([{ id: one.source, planCount: 2 }]);
  });

  it("stays in the Library when the exam is deleted and the student keeps it, and goes with it otherwise", () => {
    const mine = computer();
    const kept = withItsFile(mine);
    inSubject(mine, kept.planId, "Fisica");
    mine.plans.delete({ planId: kept.planId, keepFiles: true });
    expect(listSources(mine.db)).toMatchObject([{ id: kept.source, subject: "Fisica", planCount: 0 }]);
    expect(texts(mine, kept.source)).toEqual(PASSAGES);
    expect(panelSource(mine.db, mine.workspace, { sourceId: kept.source })).toMatchObject({ original: "stored" });

    const other = computer();
    const lost = withItsFile(other);
    other.plans.delete({ planId: lost.planId });
    expect(other.db.prepare("SELECT COUNT(*) FROM sources").pluck().get()).toBe(0);
  });

  it("keeps one of a book's exercises as the Library's own", () => {
    const mine = computer();
    const { planId, source } = withItsFile(mine);
    const copy = mine.library("La mia dispensa");
    mine.db.exec(`
      INSERT INTO smartbooks (id,source_id,meta_json,created_at) VALUES ('bs','${source}','{}',1),('bc','${copy}','{}',1);
      INSERT INTO exercises (id,smartbook_id,prompt,locator_json,created_at) VALUES
        ('mine-1','bs','Uno','{"chapter":1,"exercise":"1.1","kind":"exercise"}',1),
        ('mine-9','bs','Nove','{"chapter":1,"exercise":"1.9","kind":"exercise"}',1),
        ('theirs-1','bc','Uno','{"chapter":1,"exercise":"1.1","kind":"exercise"}',1);
      INSERT INTO flags (id,target_kind,target_id,created_at) VALUES ('flag','exercise','mine-1',1);
      UPDATE items SET body_json = json_object('markdown', ':::exercise{id="mine-1"}') WHERE kind = 'lesson';
    `);
    mine.plans.toLibrary({ planId, sourceId: source });
    expect(mine.db.prepare("SELECT id, smartbook_id AS book, json_extract(locator_json,'$.planId') AS plan FROM exercises ORDER BY id").all()).toEqual([
      { id: "mine-9", book: null, plan: planId },
      { id: "theirs-1", book: "bc", plan: null },
    ]);
    expect(mine.db.prepare("SELECT target_id FROM flags").pluck().get()).toBe("theirs-1");
    expect(mine.db.prepare("SELECT body_json FROM items WHERE kind = 'lesson'").pluck().get()).toContain("theirs-1");
  });

  it("still offers in Practice an exercise the Library's book doesn't have, also once the exam is passed on", () => {
    const mine = computer();
    const { planId, source } = withItsFile(mine);
    const copy = mine.library("La mia dispensa");
    const other = mine.library("Un altro libro", read("Altro").document!, "Altro");
    const topic = mine.db.prepare("SELECT id FROM topics WHERE plan_id = ?").pluck().get(planId) as string;
    const [elsewhere] = mine.db.prepare("SELECT id FROM passages WHERE source_id = ?").pluck().all(other) as string[];
    // Another book of the exam has a chapter 1 too, for another topic.
    mine.db.exec(`
      INSERT INTO topics (id,plan_id,title,position,created_at) VALUES ('altro','${planId}','Altro',1,1);
      INSERT INTO plan_sources (plan_id,source_id) VALUES ('${planId}','${other}');
      INSERT INTO topic_passages (topic_id,passage_id) VALUES ('altro','${elsewhere}');
      UPDATE passages SET locator_json = json_set(COALESCE(locator_json, '{}'), '$.chapter', 1);
      INSERT INTO smartbooks (id,source_id,meta_json,created_at) VALUES ('bs','${source}','{}',1),('bc','${copy}','{}',1),('bo','${other}','{}',1);
      INSERT INTO exercises (id,smartbook_id,prompt,locator_json,created_at) VALUES
        ('mine-9','bs','Nove','{"chapter":1,"exercise":"1.9","kind":"exercise"}',1);
    `);
    const before = topicExercises(mine.db, topic);
    expect(before).toMatchObject([{ id: "mine-9", passageId: expect.any(String) }]);
    mine.plans.toLibrary({ planId, sourceId: source });
    expect(topicExercises(mine.db, topic)).toEqual(before);
    expect(topicExercises(mine.db, "altro")).toEqual([]);
    mine.db.exec("DELETE FROM items WHERE kind = 'quiz'");
    const next = computer();
    const again = next.plans.import(exportPlan(mine.db, planId, { embed: true, workspace: mine.workspace })).planId;
    const offered = (title: string) =>
      topicExercises(next.db, next.db.prepare("SELECT id FROM topics WHERE plan_id = ? AND title = ?").pluck().get(again, title) as string);
    expect(offered("Moti")).toMatchObject([{ prompt: "Nove" }]);
    expect(offered("Altro")).toEqual([]);
    // The exam keeps the passages it uses of a book deleted from the Library, and the exercise with them.
    mine.db.exec("SAVEPOINT gone");
    expect(removeSource(mine.db, copy, true)).toMatchObject({ removed: true });
    expect(topicExercises(mine.db, topic)).toEqual(before);
    mine.db.exec("ROLLBACK TO gone; RELEASE gone");
    // Once the book is out of the exam, passing the exam on doesn't bring it back.
    mine.plans.removeSource({ planId, sourceId: copy });
    mine.db.exec("DELETE FROM items");
    const file = exportPlan(mine.db, planId, { embed: true, workspace: mine.workspace });
    expect(file.sources!.map((one) => one.id)).toEqual([other]);
    expect(() => computer().plans.import(file)).not.toThrow();
  });

  it("leaves an exercise the Library's book doesn't have to every exam that used the copy, until the last one is deleted", () => {
    const mine = computer();
    const { planId, source } = withItsFile(mine);
    const copy = mine.library("La mia dispensa");
    const topic = mine.db.prepare("SELECT id FROM topics WHERE plan_id = ?").pluck().get(planId) as string;
    mine.db.exec(`
      INSERT INTO plans (id,title,status,created_at,updated_at) VALUES ('due','Fisica 2','ready',1,1),('tre','Fisica 3','ready',1,1);
      INSERT INTO topics (id,plan_id,title,position,created_at) VALUES ('t2','due','Moti',0,1),('t3','tre','Moti',0,1);
      INSERT INTO plan_sources (plan_id,source_id) VALUES ('due','${source}'),('tre','${source}');
      INSERT INTO topic_passages (topic_id,passage_id) SELECT t.id, tp.passage_id FROM topic_passages tp, topics t WHERE tp.topic_id = '${topic}' AND t.id IN ('t2','t3');
      UPDATE passages SET locator_json = json_set(COALESCE(locator_json, '{}'), '$.chapter', 1);
      INSERT INTO smartbooks (id,source_id,meta_json,created_at) VALUES ('bs','${source}','{}',1),('bc','${copy}','{}',1);
      INSERT INTO exercises (id,smartbook_id,prompt,locator_json,created_at) VALUES
        ('mine-9','bs','Nove','{"chapter":1,"exercise":"1.9","kind":"exercise"}',1);
    `);
    const offered = () => [topic, "t2", "t3"].map((id) => topicExercises(mine.db, id).map((one) => one.id));
    mine.plans.toLibrary({ planId, sourceId: source });
    expect(offered()).toEqual([["mine-9"], ["mine-9"], ["mine-9"]]);
    const passedOn = exportPlan(mine.db, "due", { embed: true, workspace: mine.workspace });
    expect(passedOn.exercises).toMatchObject([{ prompt: "Nove" }]);
    expect(() => computer().plans.import(passedOn)).not.toThrow();
    // One that shared it goes, then the one that merged it: it stays with the third.
    mine.plans.delete({ planId: "due" });
    expect(offered()).toEqual([["mine-9"], [], ["mine-9"]]);
    mine.plans.delete({ planId });
    expect(offered()).toEqual([[], [], ["mine-9"]]);
    mine.plans.delete({ planId: "tre" });
    expect(mine.db.prepare("SELECT COUNT(*) FROM exercises").pluck().get()).toBe(0);
  });

  it("does not offer such an exercise for a passage of another book, which came without its file and has the same chapter", () => {
    const mine = computer();
    const { planId, source } = withItsFile(mine);
    const copy = mine.library("La mia dispensa");
    const topic = mine.db.prepare("SELECT id FROM topics WHERE plan_id = ?").pluck().get(planId) as string;
    mine.db.exec(`
      INSERT INTO topics (id,plan_id,title,position,created_at) VALUES ('altro','${planId}','Altro',1,1);
      INSERT INTO passages (id,source_id,text,locator_json,created_at) VALUES ('sciolto',NULL,'Altro libro','{"chapter":1}',1);
      INSERT INTO topic_passages (topic_id,passage_id) VALUES ('altro','sciolto');
      UPDATE passages SET locator_json = json_set(COALESCE(locator_json, '{}'), '$.chapter', 1);
      INSERT INTO smartbooks (id,source_id,meta_json,created_at) VALUES ('bs','${source}','{}',1),('bc','${copy}','{}',1);
      INSERT INTO exercises (id,smartbook_id,prompt,locator_json,created_at) VALUES
        ('mine-9','bs','Nove','{"chapter":1,"exercise":"1.9","kind":"exercise"}',1);
    `);
    mine.plans.toLibrary({ planId, sourceId: source });
    expect(topicExercises(mine.db, topic)).toMatchObject([{ id: "mine-9" }]);
    expect(topicExercises(mine.db, "altro")).toEqual([]);
  });

  it("is listed next to the Library's copy when the exam uses one as material and one as a past exam, so both stay", () => {
    const paper = JSON.stringify({ v: 1, title: "Appello", minutes: null, totalPoints: null, questions: [{ id: "q", text: "Uno?" }] });
    // [the exam's own copy, the Library's]
    for (const [own, theirs] of [["material", "past_paper"], ["past_paper", "material"], ["past_paper", "past_paper"]] as const) {
      const mine = computer();
      const { planId, source } = withItsFile(mine);
      const copy = mine.library("La mia dispensa");
      mine.db.prepare("INSERT INTO plan_sources (plan_id,source_id) VALUES (?,?)").run(planId, copy);
      const set = mine.db.prepare("UPDATE plan_sources SET role = ?, paper_json = ? WHERE source_id = ?");
      set.run(own, own === "past_paper" ? paper : null, source);
      set.run(theirs, theirs === "past_paper" ? paper : null, copy);
      const links = () => mine.db.prepare("SELECT * FROM plan_sources ORDER BY source_id").all();
      const before = links();
      expect(mine.plans.toLibrary({ planId, sourceId: source })).toMatchObject({ sourceId: source, already: false });
      expect(links()).toEqual(before);
      expect(listSources(mine.db).map((one) => one.id).sort()).toEqual([source, copy].sort());
      mine.plans.fromLibrary({ planId, sourceId: source });
      expect(listSources(mine.db)).toMatchObject([{ id: copy }]);
    }
  });

  it("becomes one row when the exam already uses both copies as material", () => {
    const mine = computer();
    const { planId, source } = withItsFile(mine);
    const copy = mine.library("La mia dispensa");
    mine.db.prepare("INSERT INTO plan_sources (plan_id,source_id) VALUES (?,?)").run(planId, copy);
    const before = cited(mine);
    expect(mine.plans.toLibrary({ planId, sourceId: source })).toMatchObject({ sourceId: copy, already: true });
    expect(mine.plans.read({ planId })!.sources.map((one) => one.id)).toEqual([copy]);
    expect(cited(mine)).toEqual(before);
  });

  /** The exam's book and the Library's, with the same exercise under two ids. */
  function twoBooks() {
    const mine = computer();
    const { planId, source } = withItsFile(mine);
    const copy = mine.library("La mia dispensa");
    mine.db.exec(`
      INSERT INTO smartbooks (id,source_id,meta_json,created_at) VALUES ('bs','${source}','{}',1),('bc','${copy}','{}',1);
      INSERT INTO exercises (id,smartbook_id,prompt,locator_json,created_at) VALUES
        ('mine-1','bs','Uno','{"chapter":1,"exercise":"1.1","kind":"exercise"}',1),
        ('theirs-1','bc','Uno','{"chapter":1,"exercise":"1.1","kind":"exercise"}',1);
      INSERT INTO chats (id,title,created_at,updated_at) VALUES ('chat','Domande',1,1);
    `);
    const quiz = (state: string) =>
      mine.db
        .prepare("INSERT INTO jobs (id,kind,state,params_json,created_at,updated_at) VALUES ('quiz','quiz-build',?,?,1,1)")
        .run(state, JSON.stringify({ snapshot: { files: [source], questions: [{ sourceId: "mine-1" }] } }));
    return { mine, planId, source, copy, quiz };
  }

  it("renames what a quiz undone in a chat holds, and its stopped build, so both can come back", () => {
    const { mine, planId, source, copy, quiz } = twoBooks();
    quiz("cancelled");
    const kept = JSON.stringify({ rows: { items: [{ body_json: JSON.stringify({ questions: [{ sourceId: "mine-1" }] }) }] } });
    mine.db
      .prepare("INSERT INTO chat_tool_results (id,chat_id,tool,data_json,undone_json,created_at) VALUES ('undone','chat','create_quiz','{}',?,1),('deleted','chat','propose_delete',?,NULL,1)")
      .run(kept, kept);
    mine.plans.toLibrary({ planId, sourceId: source });
    const texts = mine.db
      .prepare("SELECT undone_json FROM chat_tool_results WHERE id = 'undone' UNION ALL SELECT data_json FROM chat_tool_results WHERE id = 'deleted'")
      .pluck()
      .all();
    expect(texts).toEqual([kept.replace("mine-1", "theirs-1"), kept.replace("mine-1", "theirs-1")]);
    expect(JSON.parse(mine.db.prepare("SELECT params_json FROM jobs WHERE id = 'quiz'").pluck().get() as string)).toEqual({
      snapshot: { files: [copy], questions: [{ sourceId: "theirs-1" }] },
    });
  });

  it("is not merged while a quiz with its exercises is being written", () => {
    const { mine, planId, source, quiz } = twoBooks();
    quiz("running");
    mine.db.prepare("UPDATE jobs SET params_json = replace(params_json, ?, 'x')").run(source);
    expect(() => mine.plans.toLibrary({ planId, sourceId: source })).toThrow();
    expect(mine.db.prepare("SELECT COUNT(*) FROM exercises").pluck().get()).toBe(2);
  });
});
