import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { planFileSchema, type PlanFile } from "../../shared/plan-file";
import { putBlob } from "../blobs";
import { openDatabase } from "../db/connection";
import { createRunner } from "../jobs/runner";
import { extractPlain, storeExtracted } from "../sources/documents";
import { registerSourceJobs, type Extraction } from "../sources/jobs";
import { panelSource } from "../sources/panel";
import { chapterPassages, parseSmartbook, smartbookChapters, sourcePassages } from "../sources/smartbook";
import { tempDir } from "../test-temp";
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
  return { db, workspace, library, plans: planHandlers(db, workspace, runner) };
}

/** An exam with one file, whose second passage a lesson and a topic cite, exported without its files. */
function sharedWithoutFiles(cites = true): PlanFile {
  const { db, workspace, library } = computer();
  const source = library("Dispensa");
  const passage = sourcePassages(db, source)[1]!.id;
  db.exec(`
    INSERT INTO plans (id,title,status,created_at,updated_at) VALUES ('plan','Fisica','ready',1,1);
    INSERT INTO topics (id,plan_id,title,position,created_at) VALUES ('topic','plan','Moti',0,1);
    INSERT INTO plan_sources (plan_id,source_id) VALUES ('plan','${source}');
    INSERT INTO items (id,plan_id,topic_id,kind,body_json,created_at) VALUES ('lesson','plan','topic','lesson','{"markdown":"Testo [S1]."}',1);
  `);
  if (cites)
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
