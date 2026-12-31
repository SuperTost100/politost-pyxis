import { describe, expect, it } from "vitest";
import { openDatabase } from "../db/connection";
import { prepareMaps } from "../maps/generate";
import { listAllMaps } from "../maps/library";
import { mapScope } from "../maps/scope";
import { listMaps, openMap, storeMap, type StoredMap } from "../maps/store";
import { cacheKey } from "../study/lesson";
import { openPart } from "../study/partJobs";
import { answerSmartCheck, smartAnswers, smartSources } from "../study/smartText";
import { liveOutline } from "../study/parts";
import { checkBlock, partMarkdown, recapMarkdown } from "../study/test-parts";
import { parseSmartText, smartQuestions } from "../../shared/smart-text";
import { planFileSchema, type PlanFile } from "../../shared/plan-file";
import { importRequest, previewPlan } from "../../renderer/src/features/plans/importPreview";
import { exportPlan, importPlan, PlanFileError } from "./file";
import { planMastery } from "./progress";
import { removePlanSource } from "./views";

type Db = ReturnType<typeof openDatabase>;

/** The smallest PNG a lesson may carry, under a key the reader knows. */
const PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const FIGURE = "figure-abc123";
/** Words of the student's that must never be in a file. */
const PRIVATE = ["Liceo Segreto", "corso-segreto", "la mia richiesta segreta", "appunti-privati", "Appunti personali"];

function source(db: Db, id: string, title: string, passages: string[], subjectId: string | null = null) {
  db.prepare(
    "INSERT INTO sources(id,subject_id,kind,title,status,created_at,updated_at) VALUES(?,?,'excerpt',?,'ready',1,1)",
  ).run(id, subjectId, title);
  db.prepare("INSERT INTO source_documents(id,source_id,version,tree_json,created_at) VALUES(?,?,1,'{}',1)").run(`${id}-d`, id);
  passages.forEach((text, index) =>
    db
      .prepare("INSERT INTO passages(id,source_id,document_id,text,section_path,created_at) VALUES(?,?,?,?,?,1)")
      .run(`${id}-${index + 1}`, id, `${id}-d`, text, `${index + 1}.1`),
  );
}

function exam(db: Db, id: string, title: string, sourceIds: string[], topics: Record<string, string[]>) {
  db.prepare(
    "INSERT INTO plans(id,subject_id,title,status,content_language,created_at,updated_at) VALUES(?,'fisica',?,'ready','it',1,1)",
  ).run(id, title);
  for (const sourceId of sourceIds) db.prepare("INSERT INTO plan_sources(plan_id,source_id) VALUES(?,?)").run(id, sourceId);
  Object.entries(topics).forEach(([topicId, passages], position) => {
    db.prepare("INSERT INTO topics(id,plan_id,title,position,grounding,created_at) VALUES(?,?,?,?,'sources',1)").run(
      topicId,
      id,
      `Argomento ${topicId}`,
      position,
    );
    for (const passage of passages)
      db.prepare("INSERT INTO topic_passages(topic_id,passage_id) VALUES(?,?)").run(topicId, passage);
  });
}

type Part = { kind?: "part" | "recap"; title: string; markdown: string | null; passages: string[]; figure?: boolean; doneAt?: number };

/** A topic's lesson in parts as the part jobs save it, with the exporter's profile in the cache keys. */
function lesson(db: Db, planId: string, topicId: string, parts: Part[], options: { failed?: boolean; retired?: boolean } = {}) {
  const outline = `o-${topicId}`;
  db.prepare(
    "INSERT INTO lesson_outlines(id,plan_id,topic_id,passage_key,origin,wording,grounding,created_at,retired_at) VALUES(?,?,?,'k','model','simple','sources',1,?)",
  ).run(outline, planId, topicId, options.retired ? 2 : null);
  parts.forEach((part, index) => {
    const partId = `${outline}-p${index + 1}`;
    const itemId = `${outline}-i${index + 1}`;
    if (part.markdown !== null) {
      const key = cacheKey({
        kind: "lesson",
        scopeId: partId,
        passageIds: part.passages,
        promptVersion: "part-1|simple|upper-secondary|Liceo Segreto|corso-segreto|Italian",
      });
      db.prepare(
        `INSERT INTO items(id,plan_id,topic_id,kind,body_json,engine_provider,model_id,model_source,prompt_template,prompt_version,grounding,created_at)
         VALUES(?,?,?,'lesson',?,'claude','modello','reported','lesson.part','part-1','sources',1)`,
      ).run(
        itemId,
        planId,
        topicId,
        JSON.stringify({
          cacheKey: key,
          markdown: part.markdown,
          passageIds: part.passages,
          summary: `In breve: ${part.title}`,
          ...(part.figure ? { figures: { [FIGURE]: PNG } } : {}),
        }),
      );
      for (const passage of part.passages)
        db.prepare("INSERT INTO item_passages(item_id,passage_id) VALUES(?,?)").run(itemId, passage);
    }
    db.prepare(
      `INSERT INTO lesson_parts(id,outline_id,position,kind,title,about,passage_ids_json,minutes,item_id,summary,done_at,write_failed_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      partId,
      outline,
      index + 1,
      part.kind ?? "part",
      part.title,
      `Che cosa insegna ${part.title}`,
      JSON.stringify(part.passages),
      6,
      part.markdown === null ? null : itemId,
      part.markdown === null ? null : `In breve: ${part.title}`,
      part.doneAt ?? null,
      part.markdown === null && options.failed ? 1 : null,
    );
  });
}

function map(id: string, title: string, passages: string[]): StoredMap {
  const nodes = [
    { id: `${id}-root`, label: title, parent: null, x: 0, y: 0, pinned: false, sources: passages },
    { id: `${id}-leaf`, label: `${title}, un ramo`, parent: `${id}-root`, x: 0, y: 160, pinned: false, sources: passages.slice(0, 1) },
  ];
  return {
    id,
    title,
    passageIds: passages,
    provider: "claude",
    model: "modello",
    grounding: "sources",
    instruction: "la mia richiesta segreta",
    graph: { layout: "tree", nodes, edges: [{ from: `${id}-root`, to: `${id}-leaf` }], undo: null },
  };
}

const complete: Part[] = [
  { title: "Il vettore", markdown: `Un vettore [P1].\n\n${partMarkdown("Vettore")}`, passages: ["libro-1", "libro-2"], figure: true, doneAt: 50 },
  { title: "Le forze", markdown: partMarkdown("Forze"), passages: ["libro-3"] },
  { kind: "recap", title: "Ripasso del capitolo", markdown: recapMarkdown("Ripasso"), passages: [] },
];

/** The exam a tester shares: one topic with a lesson in three written parts, and one map made from Mappe. */
function workspace() {
  const db = openDatabase(":memory:");
  db.prepare("INSERT INTO subjects(id,name,created_at) VALUES('fisica','Fisica',1)").run();
  source(db, "libro", "Fisica 1", ["Il vettore ha un modulo.", "E un verso.", "La forza è un vettore.", "Il lavoro."]);
  exam(db, "e1", "Fisica 1", ["libro"], { t1: ["libro-4"], t2: ["libro-1", "libro-2", "libro-3"] });
  return db;
}

const copy = (db: Db, options: Parameters<typeof exportPlan>[2] = {}) =>
  planFileSchema.parse(JSON.parse(JSON.stringify(exportPlan(db, "e1", options)))) as PlanFile;

function imported(file: PlanFile, now = 10_000) {
  const db = openDatabase(":memory:");
  const planId = importPlan(db, file, now);
  const topics = db.prepare("SELECT id FROM topics WHERE plan_id=? ORDER BY position").pluck().all(planId) as string[];
  return { db, planId, topics };
}
const textOf = (db: Db, ids: readonly string[]) =>
  ids.map((id) => db.prepare("SELECT text FROM passages WHERE id=?").pluck().get(id) as string);

describe("a shared exam carries its lessons in parts", () => {
  it("brings a finished lesson back whole: parts, texts, figures, citations and summaries", () => {
    const db = workspace();
    lesson(db, "e1", "t2", complete);
    const file = copy(db);
    const fresh = imported(file);
    const before = liveOutline(db, "t2")!;
    const after = liveOutline(fresh.db, fresh.topics[1]!);
    expect(after?.parts.map((part) => [part.position, part.kind, part.title, part.about, part.minutes, part.summary])).toEqual(
      before.parts.map((part) => [part.position, part.kind, part.title, part.about, part.minutes, part.summary]),
    );
    for (const [index, part] of after!.parts.entries()) {
      const at = { planId: fresh.planId, topicId: fresh.topics[1]!, position: part.position };
      const shown = openPart(fresh.db, undefined, at);
      if (shown.mode !== "parts") throw new Error("not in parts");
      expect(shown.state).toBe("written");
      expect(shown.lesson).toMatchObject({ markdown: complete[index]!.markdown, wording: "simple" });
      expect(textOf(fresh.db, shown.lesson!.passageIds)).toEqual(textOf(db, complete[index]!.passages));
      expect(textOf(fresh.db, part.passageIds)).toEqual(textOf(db, complete[index]!.passages));
      expect(shown.lesson!.figures).toEqual(complete[index]!.figure ? { [FIGURE]: PNG } : undefined);
      // No progress was asked for, so nothing is read yet.
      expect(part.doneAt).toBeNull();
    }
    expect(fresh.db.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    // The copy is shared on as well as the original was.
    const again = planFileSchema.parse(exportPlan(fresh.db, fresh.planId)) as PlanFile;
    expect(previewPlan(again, []).counts).toEqual(previewPlan(file, []).counts);
    expect(previewPlan(file, []).counts.lessons).toBe(1);
    expect(previewPlan(file, []).path.map((topic) => topic.lessons)).toEqual([0, 1]);
  });

  it("leaves out a lesson with a part not written, being written or failed, and a retired one", () => {
    for (const options of [{}, { failed: true }, { retired: true }]) {
      const db = workspace();
      const parts = options.retired ? complete : [complete[0]!, { ...complete[1]!, markdown: null }];
      lesson(db, "e1", "t2", parts, options);
      const file = copy(db, { progress: true });
      expect(JSON.stringify(file)).not.toContain("Che cosa dice Vettore");
      expect(previewPlan(file, []).counts.lessons).toBe(0);
      const fresh = imported(file);
      expect(liveOutline(fresh.db, fresh.topics[1]!)).toBeNull();
    }
  });

  it("keeps the lesson an outline rewrote as its earlier version", () => {
    const db = workspace();
    db.prepare(
      "INSERT INTO items(id,plan_id,topic_id,kind,body_json,engine_provider,grounding,created_at) VALUES('old','e1','t2','lesson',?,'claude','sources',1)",
    ).run(JSON.stringify({ markdown: "La lezione di prima." }));
    lesson(db, "e1", "t2", complete);
    db.prepare("UPDATE lesson_outlines SET replaces_item_id='old'").run();
    const fresh = imported(copy(db));
    const replaced = liveOutline(fresh.db, fresh.topics[1]!)!.replacesItemId!;
    expect(fresh.db.prepare("SELECT json_extract(body_json,'$.markdown') FROM items WHERE id=?").pluck().get(replaced)).toBe(
      "La lezione di prima.",
    );
  });

  it("carries what was read and answered only with the progress, and counts it the same", () => {
    const db = workspace();
    lesson(db, "e1", "t2", complete);
    const [question] = smartQuestions(parseSmartText(complete[0]!.markdown!)).values();
    answerSmartCheck(db, { planId: "e1", itemId: "o-t2-i1", blockId: question!.id, pick: 0 }, 60);
    const without = copy(db);
    expect(JSON.stringify(without)).not.toContain(question!.id);
    expect(JSON.stringify(without)).not.toMatch(/"(?:doneAt|answers|pick)"/);

    const file = copy(db, { progress: true });
    // An older app reads `progress` too: an answer there with no lesson to belong to would count on its own.
    expect(file.progress).toEqual([]);
    expect(previewPlan(file, []).progress).toBe(true);
    const fresh = imported(file);
    const parts = liveOutline(fresh.db, fresh.topics[1]!)!.parts;
    expect(parts.map((part) => part.doneAt)).toEqual([50, null, null]);
    expect(smartAnswers(fresh.db, parts[0]!.itemId!)).toEqual(smartAnswers(db, "o-t2-i1"));
    expect(planMastery(fresh.db, fresh.planId).map((topic) => topic.mastery)).toEqual(
      planMastery(db, "e1").map((topic) => topic.mastery),
    );
  });

  it("never dates a part read or an answer after the import", () => {
    const db = workspace();
    lesson(db, "e1", "t2", [{ ...complete[0]!, doneAt: 9_000_000 }]);
    const [question] = smartQuestions(parseSmartText(complete[0]!.markdown!)).values();
    answerSmartCheck(db, { planId: "e1", itemId: "o-t2-i1", blockId: question!.id, pick: 0 }, 9_000_000);
    const fresh = imported(copy(db, { progress: true }), 10_000);
    expect(liveOutline(fresh.db, fresh.topics[1]!)!.parts[0]!.doneAt).toBe(10_000);
    expect(fresh.db.prepare("SELECT created_at FROM learning_events WHERE kind='answer_given'").pluck().all()).toEqual([10_000]);
  });
});

describe("a shared exam carries its maps", () => {
  it("brings back the map made for the exam's subject as the exam's own map, where the exam shows and opens it", () => {
    const db = workspace();
    storeMap(db, { subjectId: "fisica" }, map("m1", "Vettori e forze", ["libro-1", "libro-3"]));
    const file = copy(db);
    expect(previewPlan(file, []).counts.maps).toBe(1);
    expect(previewPlan(file, []).path.map((topic) => topic.maps)).toEqual([0, 1]);
    const fresh = imported(file);
    // The exam's page lists the maps of `maps.all` that name the exam. This one names no topic: it is the exam's.
    const [entry, ...rest] = listAllMaps(fresh.db).filter((one) => one.planId === fresh.planId);
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({ title: "Vettori e forze", topicId: null, nodeCount: 2, instruction: null });
    for (const topicId of fresh.topics) expect(listMaps(fresh.db, { planId: fresh.planId, topicId })).toEqual([]);
    const graph = openMap(fresh.db, mapScope(fresh.db, { planId: fresh.planId }), 1, entry!.id);
    expect(graph.nodes.map((node) => [node.label, textOf(fresh.db, node.sources ?? [])])).toEqual([
      ["Vettori e forze", ["Il vettore ha un modulo.", "La forza è un vettore."]],
      ["Vettori e forze, un ramo", ["Il vettore ha un modulo."]],
    ]);
  });

  it("keeps a topic's maps on the topic and the subject's on the exam, also when shared again", () => {
    const db = workspace();
    storeMap(db, { planId: "e1", topicId: "t2" }, map("m0", "Vettori", ["libro-1"]));
    storeMap(db, { subjectId: "fisica" }, map("m1", "Vettori e forze", ["libro-1", "libro-3"]));
    const fresh = imported(copy(db));
    const titles = ({ db: at, planId, topics }: ReturnType<typeof imported>) => ({
      exam: listMaps(at, { planId }).map((one) => one.title),
      topic: listMaps(at, { planId, topicId: topics[1]! }).map((one) => one.title),
    });
    expect(titles(fresh)).toEqual({ exam: ["Vettori e forze"], topic: ["Vettori"] });
    const again = planFileSchema.parse(exportPlan(fresh.db, fresh.planId)) as PlanFile;
    expect(titles(imported(again))).toEqual({ exam: ["Vettori e forze"], topic: ["Vettori"] });
  });

  it("lets an older app read an exam's map on the topic it is about, in the one row a topic has", () => {
    const db = workspace();
    storeMap(db, { planId: "e1", topicId: "t2" }, map("m0", "Vettori", ["libro-1"]));
    storeMap(db, { subjectId: "fisica" }, map("m1", "Vettori e forze", ["libro-1", "libro-3"]));
    const file = copy(db);
    expect(file.maps!.map((row) => [row.topic, row.entries.map((entry) => entry.title)])).toEqual([
      [1, ["Vettori", "Vettori e forze"]],
    ]);
    // A file written before exam maps marks none, and imports as it did: everything on the topic.
    for (const entry of file.maps![0]!.entries) delete entry.wholeExam;
    const fresh = imported(file);
    expect(listMaps(fresh.db, { planId: fresh.planId, topicId: fresh.topics[1]! })).toHaveLength(2);
    expect(listMaps(fresh.db, { planId: fresh.planId })).toEqual([]);
  });

  it("keeps the exam's own map when the student has since removed a file from the exam", () => {
    const db = workspace();
    storeMap(db, { planId: "e1" }, map("m1", "Vettori e forze", ["libro-1", "libro-3"]));
    removePlanSource(db, "e1", "libro");
    const fresh = imported(copy(db));
    expect(listMaps(fresh.db, { planId: fresh.planId }).map((one) => one.title)).toEqual(["Vettori e forze"]);
    const [shown] = listMaps(fresh.db, { planId: fresh.planId });
    const graph = openMap(fresh.db, { planId: fresh.planId }, 1, shown!.id);
    expect(textOf(fresh.db, graph.nodes[0]!.sources ?? [])).toEqual(["Il vettore ha un modulo.", "La forza è un vettore."]);
  });

  it("keeps the exam's map when every topic is set aside, and puts it on an active topic when there is one", () => {
    const db = workspace();
    storeMap(db, { planId: "e1" }, map("m1", "Vettori", ["libro-1"]));
    storeMap(db, { subjectId: "fisica" }, map("m2", "Forze", ["libro-3"]));
    const at = (file: PlanFile) => (file.maps ?? []).map((row) => [row.topic, row.entries.map((entry) => entry.title).sort()]);
    // Both cite passages of the second topic, which is set aside: the first one, still active, takes them.
    db.prepare("UPDATE topics SET archived_at = 2 WHERE id = 't2'").run();
    expect(at(copy(db))).toEqual([[0, ["Forze", "Vettori"]]]);
    db.prepare("UPDATE topics SET archived_at = 2 WHERE id = 't1'").run();
    const file = copy(db);
    expect(at(file)).toEqual([[1, ["Forze", "Vettori"]]]);
    const fresh = imported(file);
    expect(listMaps(fresh.db, { planId: fresh.planId }).map((one) => one.title).sort()).toEqual(["Forze", "Vettori"]);
    // An exam with no topic at all has nowhere to put them, and the file still carries them.
    db.prepare("DELETE FROM topics WHERE plan_id = 'e1'").run();
    const bare = imported(copy(db));
    expect(listMaps(bare.db, { planId: bare.planId })).toHaveLength(2);
  });

  it("builds an imported exam's map from the quotes of the originals the student skipped, each passage once", () => {
    const db = workspace();
    source(db, "libro2", "Dispense", ["Il campo elettrico."]);
    db.prepare("INSERT INTO plan_sources(plan_id,source_id) VALUES('e1','libro2')").run();
    db.prepare("INSERT INTO topic_passages(topic_id,passage_id) VALUES('t1','libro2-1')").run();
    // A passage two topics are about.
    db.prepare("INSERT INTO topic_passages(topic_id,passage_id) VALUES('t1','libro-1')").run();
    const file = copy(db);
    const sent = (skip: string[]) => {
      const preview = previewPlan(file, []);
      const choices = Object.fromEntries(
        file.sources!.map((entry, index) => [index, skip.includes(entry.title) ? "skip" : "excerpts"] as const),
      );
      const fresh = imported(importRequest(file, preview, choices, {}));
      fresh.db.exec(`INSERT INTO feature_engines (feature, selection_json, updated_at) VALUES ('default', '{"provider":"claude","model":"m"}', 1)`);
      return prepareMaps(fresh.db, { planId: fresh.planId }).parts[0]!.passages.map((passage) => passage.text).sort();
    };
    const all = ["E un verso.", "Il campo elettrico.", "Il lavoro.", "Il vettore ha un modulo.", "La forza è un vettore."];
    expect(sent([])).toEqual(all);
    expect(sent(["Dispense"])).toEqual(all);
    expect(sent(["Dispense", "Fisica 1"])).toEqual(all);
  });

  it("leaves out a subject's map made from anything but this exam's material, and one with no sources when the subject has another exam", () => {
    const db = workspace();
    source(db, "libro2", "Fisica 2", ["Il campo elettrico."]);
    storeMap(db, { subjectId: "fisica" }, map("m1", "Vettori", ["libro-1"]));
    storeMap(db, { subjectId: "fisica" }, map("m2", "Campi", ["libro2-1"]));
    storeMap(db, { subjectId: "fisica" }, map("m3", "Senza fonti", []));
    storeMap(db, { subjectId: "fisica" }, map("m4", "Tutta la fisica", ["libro-1", "libro2-1"]));
    const before = map("m5", "Forze", ["libro-3"]);
    // Its labels came from the other book until the student changed the map, and the undo still holds them.
    before.graph.undo = { ...map("m6", "Campi di prima", ["libro2-1"]).graph };
    storeMap(db, { subjectId: "fisica" }, before);
    const titles = (file: PlanFile) => (file.maps ?? []).flatMap((row) => row.entries.map((entry) => entry.title)).sort();
    expect(titles(copy(db))).toEqual(["Senza fonti", "Vettori"]);
    exam(db, "e2", "Fisica 2", ["libro2"], { u1: ["libro2-1"] });
    const file = copy(db);
    expect(titles(file)).toEqual(["Vettori"]);
    // What a map says comes from all it was made from, so nothing of one across two exams is in the file.
    for (const foreign of ["Il campo elettrico", "Tutta la fisica", "Campi"]) expect(JSON.stringify(file)).not.toContain(foreign);
    imported(file);
  });

  it("carries neither files that are not the exam's nor what the student asked for", () => {
    const db = workspace();
    source(db, "note", "Appunti personali", ["appunti-privati"], "fisica");
    lesson(db, "e1", "t2", complete);
    storeMap(db, { planId: "e1", topicId: "t1" }, map("m0", "Lavoro", ["libro-4"]));
    storeMap(db, { subjectId: "fisica" }, map("m1", "Diario di bordo", ["libro-1", "note-1"]));
    for (const options of [{}, { progress: true }, { embed: true }]) {
      const text = JSON.stringify(exportPlan(db, "e1", options));
      for (const secret of [...PRIVATE, "Diario di bordo"]) expect(text).not.toContain(secret);
    }
  });

  it("leaves out the maps of a deleted topic, which no app shows", () => {
    const db = workspace();
    storeMap(db, { planId: "e1", topicId: "t1" }, map("m0", "Lavoro", ["libro-4"]));
    db.prepare("DELETE FROM topics WHERE id='t1'").run();
    expect(previewPlan(copy(db), []).counts.maps).toBe(0);
  });

  it("drops a citation to a passage deleted since, so the map still imports", () => {
    const db = workspace();
    storeMap(db, { planId: "e1", topicId: "t1" }, map("m0", "Lavoro", ["libro-4", "gone"]));
    const fresh = imported(copy(db));
    expect(listMaps(fresh.db, { planId: fresh.planId, topicId: fresh.topics[0]! })).toMatchObject([
      { title: "Lavoro", passageCount: 1 },
    ]);
  });
});

describe("files of other versions, and damaged ones", () => {
  function whole() {
    const db = workspace();
    lesson(db, "e1", "t2", complete);
    storeMap(db, { subjectId: "fisica" }, map("m1", "Vettori", ["libro-1"]));
    return copy(db, { progress: true });
  }

  it("imports a file of an earlier version, which has no lessons in parts", () => {
    const { lessons: _new, ...old } = whole();
    const fresh = imported(old as PlanFile);
    expect(liveOutline(fresh.db, fresh.topics[1]!)).toBeNull();
    expect(listAllMaps(fresh.db)).toHaveLength(1);
    expect(previewPlan(old as PlanFile, []).counts.lessons).toBe(0);
  });

  it("gives an older app a version 2 file it reads as before: parts only in `lessons`, maps on a topic", () => {
    const file = whole();
    expect(file.version).toBe(2);
    // An older app reads every lesson item as a lesson of its own, and hides a map without a topic.
    expect((file.items ?? []).filter((item) => item.kind === "lesson")).toEqual([]);
    expect(file.maps!.every((row) => row.topic !== null)).toBe(true);
  });

  it("opens the sources of a lesson whose passages come without a place, or with one that is not an object", () => {
    const db = workspace();
    lesson(db, "e1", "t2", complete);
    const file = copy(db);
    expect(file.passages!.every((passage) => passage.locator === null)).toBe(true);
    file.passages![1]!.locator = "pagina 3";
    const { db: other } = imported(file);
    const passages = other.prepare("SELECT id FROM passages").pluck().all() as string[];
    expect(smartSources(other, passages)).toMatchObject([{ title: "Fisica 1" }]);
    expect(other.prepare("SELECT DISTINCT locator_json FROM passages").pluck().all()).toEqual([null]);
  });

  it("refuses a damaged lesson and writes nothing", () => {
    const sound = whole();
    type Lesson = NonNullable<PlanFile["lessons"]>[number];
    const damaged = (change: (lesson: Lesson, file: PlanFile) => void) => {
      const file = structuredClone(sound);
      change(file.lessons![0]!, file);
      return file;
    };
    const cases: Array<[string, PlanFile]> = [
      ["missing-passage", damaged((one) => one.parts[0]!.passageIds.push("nowhere"))],
      ["duplicate-id", damaged((one) => one.parts[0]!.passageIds.push(one.parts[0]!.passageIds[0]!))],
      ["duplicate-id", damaged((one) => (one.parts[1]!.id = one.parts[0]!.id))],
      ["missing-topic", damaged((one) => (one.topic = 99))],
      ["bad-reference", damaged((one) => (one.replaces = "nowhere"))],
      ["invalid-file", damaged((one, file) => file.lessons!.push({ ...one, id: "another" }))],
      ["invalid-file", damaged((one) => (one.parts = []))],
      ["invalid-file", damaged((one) => one.parts.reverse())],
      ["invalid-file", damaged((one) => (one.parts[0]!.minutes = 0))],
      ["invalid-file", damaged((one) => (one.parts[0]!.figures = { [FIGURE]: "https://example.com/tracker.png" }))],
      ["invalid-file", damaged((one) => delete (one.parts[0] as { markdown?: string }).markdown)],
      ["invalid-file", damaged((one) => (one.parts[0]!.answers = [answer("a"), answer("a")]))],
      ["invalid-file", damaged((one) => (one.parts[0]!.answers = [{ ...answer("a"), score: 40 }]))],
    ];
    const db = openDatabase(":memory:");
    for (const [reason, file] of cases) {
      let refused: unknown;
      try {
        importPlan(db, file, 10_000);
      } catch (error) {
        refused = error;
      }
      expect(refused, reason).toBeInstanceOf(PlanFileError);
      expect((refused as PlanFileError).reason).toBe(reason);
    }
    for (const table of ["plans", "items", "lesson_outlines", "lesson_parts", "passages", "maps"])
      expect(db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get(), table).toBe(0);
  });

  const answer = (blockId: string) => ({ blockId, pick: 0, shown: true, score: 1, at: 5 });

  it("carries the exercise a part's text names", () => {
    const db = workspace();
    db.prepare(
      "INSERT INTO exercises(id,passage_id,prompt,answer,locator_json,created_at) VALUES('ex','libro-1','Quanto vale?','2','{}',1)",
    ).run();
    lesson(db, "e1", "t2", [
      { ...complete[1]!, markdown: `:::exercise{id="ex"}\nQuanto vale?\n:::\n\n${checkBlock("Vero?")}` },
    ]);
    const fresh = imported(copy(db));
    const id = fresh.db.prepare("SELECT id FROM exercises WHERE prompt='Quanto vale?'").pluck().get() as string;
    const text = fresh.db.prepare("SELECT json_extract(body_json,'$.markdown') FROM items").pluck().get();
    expect(text).toContain(`:::exercise{id="${id}"}`);
  });
});
