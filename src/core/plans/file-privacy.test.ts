import { expect, it } from "vitest";
import type { PlanFile } from "../../shared/plan-file";
import { openDatabase } from "../db/connection";
import { saveProfile } from "../profile/profile";
import { openLesson, readLesson, writeLesson } from "../study/openLesson";
import { exportPlan, importPlan } from "./file";

type Db = ReturnType<typeof openDatabase>;

/** What the sender's profile holds and no file may say. */
const SENDER = ["vocational", "Liceo Segreto", "corso-segreto"];
const found = (text: string) => SENDER.filter((word) => text.includes(word));
const bodies = (db: Db) => db.prepare("SELECT body_json FROM items ORDER BY rowid").pluck().all() as string[];
const never: Parameters<typeof writeLesson>[3] = async () => {
  throw new Error("the model must not run");
};

/**
 * A sender with a distinctive profile and an exam with lessons written before lessons had parts: the book text of one
 * topic, and two model lessons of another at two levels. Their cache keys name the sender's level, school and course.
 */
async function sender() {
  const db = openDatabase(":memory:");
  saveProfile(db, { educationLevel: "vocational", school: "Liceo Segreto", course: "corso-segreto" });
  db.prepare("INSERT INTO feature_engines (feature, selection_json, updated_at) VALUES ('default', ?, 1)").run(
    JSON.stringify({ provider: "claude", model: "selected-model" }),
  );
  db.exec(`
    INSERT INTO plans (id,title,status,created_at,updated_at) VALUES ('plan','Analisi','ready',1,1);
    INSERT INTO topics (id,plan_id,title,position,created_at) VALUES ('limits','plan','Limiti',0,1), ('series','plan','Serie',1,1);
    INSERT INTO sources (id,title,kind,status,created_at,updated_at) VALUES ('source','Appunti','txt','ready',1,1);
    INSERT INTO source_documents (id,source_id,version,tree_json,created_at) VALUES ('doc','source',1,'{}',1);
    INSERT INTO plan_sources (plan_id,source_id) VALUES ('plan','source');
    INSERT INTO passages (id,source_id,document_id,text,created_at) VALUES ('p0','source','doc','Il limite.',1), ('p1','source','doc','La serie.',2);
    INSERT INTO topic_passages (topic_id,passage_id) VALUES ('limits','p0'), ('series','p1');
  `);
  const run =
    (text: string): Parameters<typeof writeLesson>[3] =>
    async () => ({ text, provider: "claude", model: "m", inputTokens: 1 });
  openLesson(db, "plan", "series");
  await writeLesson(db, "plan", "limits", run("Prima stesura [P1]."), { wording: "simple" });
  await writeLesson(db, "plan", "limits", run("Seconda stesura [P1]."), { wording: "technical" });
  // Saved within a millisecond here, which would leave which lesson is the newest to chance.
  db.exec("UPDATE items SET created_at = rowid");
  return db;
}

function received(file: PlanFile) {
  const db = openDatabase(":memory:");
  const planId = importPlan(db, file, 10_000);
  const [limits, series] = db.prepare("SELECT id FROM topics WHERE plan_id=? ORDER BY position").pluck().all(planId) as [string, string];
  return { db, planId, limits, series };
}

it("puts nothing of the sender's profile in a shared exam with older lessons", async () => {
  const db = await sender();
  expect(found(bodies(db).join())).toEqual(SENDER);
  for (const options of [{}, { progress: true, embed: true }]) expect(found(JSON.stringify(exportPlan(db, "plan", options)))).toEqual([]);
});

it("opens the newest older lesson and the book text of a shared exam, with no model call", async () => {
  const db = await sender();
  const file = JSON.parse(JSON.stringify(exportPlan(db, "plan"))) as PlanFile;
  const copy = received(file);
  const shown = await writeLesson(copy.db, copy.planId, copy.limits, never);
  expect(shown).toMatchObject({ markdown: "Seconda stesura [P1].", earlier: true });
  expect(readLesson(copy.db, copy.planId, copy.limits)).toMatchObject({ itemId: shown.itemId });
  const count = bodies(copy.db).length;
  expect(openLesson(copy.db, copy.planId, copy.series).markdown).toBe(openLesson(db, "plan", "series").markdown);
  expect(bodies(copy.db)).toHaveLength(count);
  // Shared on, the copy says no more than the file it came from.
  expect(found(JSON.stringify(exportPlan(copy.db, copy.planId)))).toEqual([]);
});

it("gives each older lesson a key by which an older app finds it, that says nothing of the sender", async () => {
  const file = exportPlan(await sender(), "plan");
  const keys = file.items!.map((item) => JSON.parse((item.body as { cacheKey: string }).cacheKey) as { promptVersion: string; passageIds: string[] });
  expect(keys.map((key, i) => key.promptVersion === "book-1" || key.promptVersion === `plan-file|${file.items![i]!.id}`)).toEqual([true, true, true]);
  // An older app opens the newest lesson whose key has exactly the topic's passages.
  expect(keys.map((key) => key.passageIds).sort()).toEqual([["p0"], ["p0"], ["p1"]]);
});

it("never passes a lesson that is not the book's text for it, with no AI tool named", async () => {
  const db = await sender();
  db.exec("UPDATE items SET engine_provider = NULL, model_id = NULL");
  // A key from before keys were JSON names no version.
  const legacy = bodies(db).findIndex((body) => body.includes("Prima stesura"));
  db.prepare("UPDATE items SET body_json = json_set(body_json, '$.cacheKey', 'legacy') WHERE rowid = ?").run(
    db.prepare("SELECT rowid FROM items ORDER BY rowid LIMIT 1 OFFSET ?").pluck().get(legacy),
  );
  const versions = (keys: string[]) => keys.map((key) => (JSON.parse(key) as { promptVersion: string }).promptVersion.split("|")[0]);
  const file = JSON.parse(JSON.stringify(exportPlan(db, "plan"))) as PlanFile;
  const book = (markdown: string) => !markdown.includes("stesura");
  const expected = file.items!.map((item) => (book((item.body as { markdown: string }).markdown) ? "book-1" : "plan-file"));
  expect(versions(file.items!.map((item) => (item.body as { cacheKey: string }).cacheKey))).toEqual(expected);
  expect(versions(bodies(received(file).db).map((body) => (JSON.parse(body) as { cacheKey: string }).cacheKey))).toEqual(expected);
  // A file an older version wrote carries the sender's own key.
  const own = bodies(db).map((body) => JSON.parse(body) as { markdown: string; cacheKey: string });
  for (const item of file.items!) {
    const body = item.body as { markdown: string; cacheKey: string };
    const saved = own.find((entry) => entry.markdown === body.markdown)!.cacheKey;
    if (saved !== "legacy") body.cacheKey = saved;
  }
  expect(versions(bodies(received(file).db).map((body) => (JSON.parse(body) as { cacheKey: string }).cacheKey))).toEqual(expected);
});

it("stores nothing of the sender's key from a file an older version wrote", async () => {
  const db = await sender();
  const keys = bodies(db).map((body) => (JSON.parse(body) as { markdown: string; cacheKey: string }));
  const file = JSON.parse(JSON.stringify(exportPlan(db, "plan"))) as PlanFile;
  for (const item of file.items!) {
    const body = item.body as { markdown: string; cacheKey?: string };
    body.cacheKey = keys.find((saved) => saved.markdown === body.markdown)!.cacheKey;
  }
  expect(found(JSON.stringify(file))).toEqual(SENDER);
  const copy = received(file);
  expect(found(bodies(copy.db).join())).toEqual([]);
  expect(await writeLesson(copy.db, copy.planId, copy.limits, never)).toMatchObject({ markdown: "Seconda stesura [P1]." });
});
