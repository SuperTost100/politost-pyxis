import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../db/connection";
import { importSmartbook, listSources } from "../sources/smartbook";
import {
  createPlan,
  deletePlan,
  listPlans,
  readPlan,
} from "./create";
import { applyRebuild, computeRebuild } from "./rebuild";
import { uuidv7 } from "../../shared/ids";
import { recordStep } from "./steps";

function pack(files: Record<string, string>): Uint8Array {
  return zipSync(
    Object.fromEntries(
      Object.entries(files).map(([name, text]) => [name, strToU8(text)]),
    ),
  );
}

describe("createPlan", () => {
  it("builds a topic per chapter without calling a model", () => {
    const db = openDatabase(":memory:");
    const imported = importSmartbook(
      db,
      pack({
        "smartbook.json": JSON.stringify({
          id: "demo",
          title: "Fisica",
          access: "public",
          chapters: [
            { id: "c1", number: 1, title: "Moti", file: "01.md" },
            { id: "c2", number: 2, title: "Forze", file: "02.md" },
          ],
        }),
        "chapters/01.md":
          "## p1 | Energia\nIl vettore posizione descrive il punto.\n",
        "chapters/02.md":
          "## p1 | Newton\nLa forza cambia la quantita di moto.\n",
      }),
    );
    const plan = createPlan(db, {
      title: "Fisica 1",
      sourceIds: [imported.sourceId],
    });
    expect(plan.topics).toBe(2);
    // The row draws the chapter's number, so the title does not repeat it.
    expect(
      (db.prepare(`SELECT title FROM topics WHERE plan_id = ? ORDER BY position`).all(plan.planId) as Array<{ title: string }>).map(
        (row) => row.title,
      ),
    ).toEqual(["Moti", "Forze"]);
    const stored = db
      .prepare(
        `SELECT target, style, content_language, exam_at FROM plans WHERE id = ?`,
      )
      .get(plan.planId) as {
      target: number;
      style: string;
      content_language: string | null;
      exam_at: number | null;
    };
    expect(stored).toEqual({
      target: 0.75,
      style: "decide",
      content_language: null,
      exam_at: null,
    });
    expect(plan.pathNodes).toBe(12);
    const kinds = db
      .prepare(
        `SELECT kind FROM path_nodes WHERE plan_id = ? ORDER BY position`,
      )
      .all(plan.planId) as Array<{ kind: string }>;
    expect(kinds.slice(0, 2).map((row) => row.kind)).toEqual([
      "intro",
      "diagnostic",
    ]);
    const linked = db
      .prepare(
        `SELECT COUNT(*) AS n FROM topic_passages tp
         JOIN topics t ON t.id = tp.topic_id WHERE t.plan_id = ?`,
      )
      .get(plan.planId) as { n: number };
    expect(linked.n).toBe(2);
    // Nothing is locked: exercises on a topic count before the introduction or the diagnostic.
    const topicId = readPlan(db, plan.planId)!.topics[1]!.id;
    expect(recordStep(db, plan.planId, { activity: "practice", topicId })).toBe(true);
    expect(readPlan(db, plan.planId)?.steps).toMatchObject([
      { activity: "practice", topicId, result: null },
    ]);
    deletePlan(db, plan.planId);
    const left = db.prepare(`SELECT COUNT(*) AS n FROM plans`).get() as {
      n: number;
    };
    expect(left.n).toBe(0);
    expect(() => deletePlan(db, plan.planId)).toThrow(/plan-missing/);
  });

  it("counts a source's sections as the Library does, not its passages", () => {
    const db = openDatabase(":memory:");
    const imported = importSmartbook(
      db,
      pack({
        "smartbook.json": JSON.stringify({
          id: "demo",
          title: "Fisica",
          access: "public",
          chapters: [{ id: "c1", number: 1, title: "Moti", file: "01.md" }],
        }),
        "chapters/01.md": "## p1 | Energia\nIl vettore posizione.\n\n## p2 | Lavoro\nLa forza compie lavoro.\n\n## p3 | Potenza\nIl lavoro nel tempo.\n",
      }),
    );
    const plan = createPlan(db, { title: "Fisica 1", sourceIds: [imported.sourceId] });
    const passages = db
      .prepare(`SELECT COUNT(*) AS n FROM passages WHERE source_id = ?`)
      .get(imported.sourceId) as { n: number };
    expect(passages.n).toBeGreaterThan(1);
    const shown = readPlan(db, plan.planId)!.sources;
    expect(shown.map((source) => source.sections)).toEqual(
      listSources(db).filter((source) => source.id === imported.sourceId).map((source) => source.sections),
    );
    expect(shown[0]!.sections).toBe(1);
  });

  it("gives each source's last page and when it was added, which tell files with one title apart", () => {
    const db = openDatabase(":memory:");
    db.exec(`
      INSERT INTO plans(id,title,status,created_at,updated_at) VALUES('p','Analisi','ready',1,1);
      INSERT INTO sources(id,title,kind,status,library,created_at,updated_at) VALUES('pdf','Temi','pdf','ready',0,500,500),('doc','Temi','docx','ready',0,700,700);
      INSERT INTO source_documents(id,source_id,version,tree_json,created_at) VALUES('d','pdf',1,'{}',1);
      INSERT INTO passages(id,source_id,document_id,text,locator_json,created_at) VALUES('a','pdf','d','uno','{"page":3}',1),('b','pdf','d','due','{"page":12}',1);
      INSERT INTO plan_sources(plan_id,source_id) VALUES('p','pdf'),('p','doc');
    `);
    const facts = readPlan(db, "p")!.sources.map(({ id, pages, addedAt }) => ({ id, pages, addedAt }));
    expect(facts).toHaveLength(2);
    expect(facts).toContainEqual({ id: "pdf", pages: 12, addedAt: 500 });
    expect(facts).toContainEqual({ id: "doc", pages: null, addedAt: 700 });
  });

  it("stores the exam date, target, language and style", () => {
    const db = openDatabase(":memory:");
    const imported = importSmartbook(
      db,
      pack({
        "smartbook.json": JSON.stringify({
          id: "demo",
          title: "Fisica",
          access: "public",
          chapters: [{ id: "c1", number: 1, title: "Moti", file: "01.md" }],
        }),
        "chapters/01.md": "## p1 | Energia\nIl vettore.\n",
      }),
    );
    const plan = createPlan(db, {
      title: "Fisica 1",
      sourceIds: [imported.sourceId],
      examAt: 90_000,
      target: 0.8,
      language: "en",
      style: "read",
    });
    const stored = db
      .prepare(
        `SELECT exam_at, target, content_language, style FROM plans WHERE id = ?`,
      )
      .get(plan.planId) as {
      exam_at: number;
      target: number;
      content_language: string;
      style: string;
    };
    expect(stored).toEqual({
      exam_at: 90_000,
      target: 0.8,
      content_language: "en",
      style: "read",
    });
    const reading = db
      .prepare(
        `SELECT kind FROM path_nodes WHERE plan_id = ? AND topic_id IS NOT NULL ORDER BY position`,
      )
      .all(plan.planId) as Array<{ kind: string }>;
    expect(reading.slice(0, 2).map((row) => row.kind)).toEqual([
      "learn",
      "practice",
    ]);
    const practicePlan = createPlan(db, {
      title: "Esercizi",
      sourceIds: [imported.sourceId],
      style: "practice",
    });
    const practicing = db
      .prepare(
        `SELECT kind FROM path_nodes WHERE plan_id = ? AND topic_id IS NOT NULL ORDER BY position`,
      )
      .all(practicePlan.planId) as Array<{ kind: string }>;
    expect(practicing.slice(0, 2).map((row) => row.kind)).toEqual([
      "practice",
      "learn",
    ]);
  });

  it("shows nodes an older plan marked done as done steps, without the final check", () => {
    const db = openDatabase(":memory:");
    const imported = importSmartbook(
      db,
      pack({
        "smartbook.json": JSON.stringify({
          id: "demo",
          title: "Fisica",
          access: "public",
          chapters: [{ id: "c1", number: 1, title: "Moti", file: "01.md" }],
        }),
        "chapters/01.md": "## p1 | Energia\nIl vettore.\n",
      }),
    );
    const plan = createPlan(db, {
      title: "Fisica 1",
      sourceIds: [imported.sourceId],
      target: 0.8,
    });
    const nodes = db
      .prepare(`SELECT id, kind, topic_id FROM path_nodes WHERE plan_id = ? ORDER BY position`)
      .all(plan.planId) as Array<{
      id: string;
      kind: string;
      topic_id: string | null;
    }>;
    let at = Date.now();
    for (const node of nodes) {
      // Older versions put the topic only on lesson nodes and kept the rest in the node.
      db.prepare(
        `INSERT INTO learning_events (id, kind, plan_id, topic_id, payload_json, created_at)
         VALUES (?, 'lesson_completed', ?, ?, ?, ?)`,
      ).run(
        uuidv7(at),
        plan.planId,
        node.kind === "learn" ? node.topic_id : null,
        JSON.stringify({ nodeId: node.id }),
        at,
      );
      at += 1;
    }
    const topicId = nodes.find((node) => node.topic_id)!.topic_id;
    expect(readPlan(db, plan.planId)?.steps.map(({ activity, topicId }) => ({ activity, topicId }))).toEqual([
      { activity: "intro", topicId: null },
      { activity: "diagnostic", topicId: null },
      { activity: "lesson", topicId },
      { activity: "practice", topicId },
      { activity: "cards", topicId },
      { activity: "gaps", topicId },
      { activity: "simulation", topicId: null },
    ]);
    // A lesson already read is not recorded twice.
    expect(recordStep(db, plan.planId, { activity: "lesson", topicId }, at)).toBe(false);
    expect(
      recordStep(db, plan.planId, { activity: "quiz", topicId, result: { correct: 8, total: 10 } }, at),
    ).toBe(true);
    expect(readPlan(db, plan.planId)?.steps.at(-1)).toMatchObject({
      activity: "quiz",
      topicId,
      result: { correct: 8, total: 10 },
    });
  });

  it("keeps a draft when there is no source, and renames topics before the path is built", () => {
    const db = openDatabase(":memory:");
    const plan = createPlan(db, {
      title: "Bozza",
      sourceIds: [],
      topicTitles: [],
    });
    expect(plan.topics).toBe(0);
    expect(
      db.prepare(`SELECT status FROM plans WHERE id = ?`).get(plan.planId),
    ).toEqual({
      status: "draft",
    });
    const imported = importSmartbook(
      db,
      pack({
        "smartbook.json": JSON.stringify({
          id: "demo",
          title: "Fisica",
          access: "public",
          chapters: [{ id: "c1", number: 1, title: "Moti", file: "01.md" }],
        }),
        "chapters/01.md":
          "## p1 | Energia\nIl vettore posizione descrive il punto.\n",
      }),
    );
    const named = createPlan(db, {
      title: "Fisica 1",
      sourceIds: [imported.sourceId],
      topicTitles: ["Cinematica"],
    });
    expect(readPlan(db, named.planId)?.topics[0]?.title).toBe("Cinematica");
  });

  it("builds one topic per section of a plain document and keeps old topics on rebuild", async () => {
    const db = openDatabase(":memory:");
    const now = Date.now();
    const sourceId = uuidv7(now);
    db.prepare(
      `INSERT INTO sources (id, kind, title, status, created_at, updated_at)
       VALUES (?, 'text', 'Dispense', 'ready', ?, ?)`,
    ).run(sourceId, now, now);
    const insert = db.prepare(
      `INSERT INTO passages (id, source_id, text, locator_json, section_path, char_start, char_end, created_at)
       VALUES (?, ?, ?, '{}', ?, 0, 10, ?)`,
    );
    insert.run(
      uuidv7(now + 1),
      sourceId,
      "la velocita e la derivata",
      "Cinematica",
      now,
    );
    insert.run(
      uuidv7(now + 2),
      sourceId,
      "la forza cambia il moto",
      "Dinamica",
      now,
    );
    const plan = createPlan(db, { title: "Fisica", sourceIds: [sourceId] });
    const before =
      readPlan(db, plan.planId)?.topics.map((topic) => topic.id) ?? [];
    expect(
      readPlan(db, plan.planId)
        ?.topics.map((topic) => topic.title)
        .sort(),
    ).toEqual(["Cinematica", "Dinamica"]);
    const extra = uuidv7(now + 3);
    db.prepare(
      `INSERT INTO sources (id, kind, title, status, created_at, updated_at)
       VALUES (?, 'text', 'Dinamica', 'ready', ?, ?)`,
    ).run(extra, now, now);
    db.prepare(
      `INSERT INTO passages (id, source_id, text, locator_json, section_path, char_start, char_end, created_at)
       VALUES (?, ?, 'ancora forza', '{}', 'Dinamica', 0, 10, ?)`,
    ).run(uuidv7(now + 4), extra, now);
    const treeOf = (titles: string[]) =>
      titles.map((title) => ({
        title,
        summary: "",
        subtopics: [],
        passageIds: (
          db
            .prepare(
              "SELECT id FROM passages WHERE section_path = ? ORDER BY created_at",
            )
            .all(title) as Array<{ id: string }>
        ).map((row) => row.id),
      }));
    const rebuilt = applyRebuild(
      db,
      plan.planId,
      await computeRebuild(db, plan.planId, treeOf(["Cinematica", "Dinamica"])),
    );
    expect(rebuilt.added).toBe(0);
    const after =
      readPlan(db, plan.planId)?.topics.map((topic) => topic.id) ?? [];
    expect(after).toEqual(before);
    const fresh = uuidv7(now + 5);
    db.prepare(
      `INSERT INTO sources (id, kind, title, status, created_at, updated_at)
       VALUES (?, 'text', 'Energia', 'ready', ?, ?)`,
    ).run(fresh, now, now);
    db.prepare(
      `INSERT INTO passages (id, source_id, text, locator_json, section_path, char_start, char_end, created_at)
       VALUES (?, ?, 'lavoro ed energia', '{}', 'Energia', 0, 10, ?)`,
    ).run(uuidv7(now + 6), fresh, now);
    expect(
      applyRebuild(
        db,
        plan.planId,
        await computeRebuild(
          db,
          plan.planId,
          treeOf(["Cinematica", "Dinamica", "Energia"]),
        ),
      ).added,
    ).toBe(1);
    const learn = db
      .prepare(
        `SELECT COUNT(*) AS n FROM path_nodes WHERE plan_id = ? AND kind = 'learn' AND title = 'Energia'`,
      )
      .get(plan.planId) as { n: number };
    expect(learn.n).toBe(1);
  });

  it("stops before saving when cancel arrives during preparation", async () => {
    const db = openDatabase(":memory:");
    const { planHandlers } = await import("./handlers");
    const controller = new AbortController();
    const pending = planHandlers(db).create(
      { title: "Stop", sourceIds: ["missing-a", "missing-b"] },
      controller.signal,
    );
    controller.abort();
    await expect(pending).rejects.toThrow(/aborted/);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM plans`).get()).toEqual({
      n: 0,
    });
  });

  it("does not leave a plan when creation is cancelled", () => {
    const db = openDatabase(":memory:");
    const signal = new AbortController();
    signal.abort();
    expect(() =>
      createPlan(db, { title: "Stop", sourceIds: [], signal: signal.signal }),
    ).toThrow(/aborted/);
    expect(db.prepare(`SELECT COUNT(*) AS n FROM plans`).get()).toEqual({
      n: 0,
    });
  });
});

it("orders upcoming exams by date and past exams last", () => {
  const db = openDatabase(":memory:");
  const now = new Date(2026, 9, 4, 12).getTime();
  const insert = db.prepare(
    "INSERT INTO plans (id,title,status,exam_at,created_at,updated_at) VALUES (?,?,'ready',?,1,?)",
  );
  insert.run("later", "Later", now + 7 * 86400000, 100);
  insert.run("sooner", "Sooner", now + 86400000, 1);
  insert.run("past", "Past", now - 86400000, 1000);
  insert.run("undated", "Undated", null, 10000);
  expect(listPlans(db, now).map((p) => p.id)).toEqual([
    "sooner",
    "later",
    "undated",
    "past",
  ]);
  db.close();
});
