import { describe, expect, it } from "vitest";
import { openDatabase } from "../db/connection";
import { planFootprint, savePlanSettings, setPlanArchived } from "./settings";
import { requests } from "../../shared/ipc";
import { PLAN_TITLE_MAX } from "../../shared/plan-file";

describe("plan settings", () => {
  it("changes editable fields while keeping content language and material", () => {
    const db = openDatabase(":memory:");
    db.prepare(
      "INSERT INTO plans(id,title,status,content_language,created_at,updated_at) VALUES('p','Old','ready','it',1,1)",
    ).run();
    expect(
      savePlanSettings(
        db,
        { planId: "p", title: "  Mechanics  ", target: 0.8, sessions: [{ date: 1000 }] },
        2000,
      ),
    ).toEqual({ ok: true });
    expect(
      db
        .prepare(
          "SELECT title,target,exam_at,content_language,updated_at FROM plans",
        )
        .get(),
    ).toEqual({
      title: "Mechanics",
      target: 0.8,
      exam_at: 1000,
      content_language: "it",
      updated_at: 2000,
    });
    expect(() =>
      savePlanSettings(db, {
        planId: "p",
        title: " ",
        target: 0.8,
        sessions: [],
      }),
    ).toThrow();
    expect(() =>
      savePlanSettings(db, {
        planId: "p",
        title: "Fine",
        target: 1.1,
        sessions: [],
      }),
    ).toThrow();
    expect(() =>
      savePlanSettings(db, {
        planId: "missing",
        title: "Fine",
        target: 0.8,
        sessions: [],
      }),
    ).toThrow("plan-missing-or-building");
    expect(db.prepare("SELECT title FROM plans").get()).toEqual({
      title: "Mechanics",
    });
    db.close();
  });
});

describe("plan footprint", () => {
  it("counts what deleting the plan would remove, archived or not, and nothing of another plan", () => {
    const db = openDatabase(":memory:");
    db.exec(`
      INSERT INTO plans(id,title,status,created_at,updated_at) VALUES('p','Fisica','ready',1,1),('q','Chimica','ready',1,1);
      INSERT INTO topics(id,plan_id,title,position,created_at) VALUES('t1','p','Cinematica',0,1),('t2','p','Dinamica',1,1),('t3','q','Atomi',0,1);
      INSERT INTO items(id,plan_id,topic_id,kind,body_json,created_at) VALUES
        ('l1','p','t1','lesson','{}',1),('l2','p','t2','lesson','{}',1),('lq','q','t3','lesson','{}',1),
        ('qz','p','t1','quiz','{"complete":true,"questions":[]}',1),('dg','p',NULL,'diagnostic','{}',1),
        ('sm','p',NULL,'simulation','{"minutes":30,"questions":[]}',1),('rv','p',NULL,'review','{}',1);
      INSERT INTO attempts(id,plan_id,item_id,started_at,submitted_at) VALUES
        ('a1','p','qz',1,2),('a2','p','qz',3,NULL),('a3','p','dg',1,2),('a4','p','sm',1,2),('a5','p','sm',3,NULL),('a6','p','rv',1,2),('a7','p','rv',3,NULL);
      INSERT INTO cards(id,plan_id,topic_id,front,back,created_at) VALUES
        ('c1','p','t1','a','b',1),('c2','p','t1','a','b',1),('c3','q','t3','a','b',1);
      -- A card the student removed: the card browser can still bring it back, and the delete removes it too.
      UPDATE cards SET removed = 1 WHERE id = 'c2';
      -- A topic a rebuild set aside, with its lesson and a flashcard: the delete removes them with the plan.
      INSERT INTO topics(id,plan_id,title,position,created_at,archived_at) VALUES('t4','p','Statica',2,1,4);
      INSERT INTO items(id,plan_id,topic_id,kind,body_json,created_at) VALUES('l4','p','t4','lesson','{}',1);
      INSERT INTO cards(id,plan_id,topic_id,front,back,created_at) VALUES('c4','p','t4','a','b',1);
    `);
    // Left open: one quiz and one simulation.
    const expected = { topics: 3, lessons: 3, quizzes: 3, simulations: 1, cards: 3, maps: 0, exercises: 0, unfinished: 2, files: 0 };
    expect(planFootprint(db, "p")).toEqual(expected);
    // The card browser leaves archived plans out; the footprint must not.
    setPlanArchived(db, "p", true, 5);
    expect(planFootprint(db, "p")).toEqual(expected);
    expect(() => planFootprint(db, "missing")).toThrow("plan-missing");
    db.close();
  });
});

describe("plan footprint of maps, exercises and unfinished work", () => {
  it("counts the exam's maps, the exercises written for it and what is not handed in, and nothing that stays", () => {
    const db = openDatabase(":memory:");
    db.exec(`
      INSERT INTO subjects(id,name,created_at) VALUES('s','Fisica',1);
      INSERT INTO plans(id,title,subject_id,status,created_at,updated_at) VALUES('p','Fisica','s','ready',1,1),('q','Chimica','s','ready',1,1);
      INSERT INTO topics(id,plan_id,title,position,created_at) VALUES('t1','p','Cinematica',0,1),('t2','q','Atomi',0,1);
      INSERT INTO maps(id,subject_id,plan_id,topic_id,graph_json,created_at) VALUES
        ('whole-exam',NULL,'p',NULL,'{}',1),('topic','s','p','t1','{}',1),('other','s','q','t2','{}',1),('subject','s',NULL,NULL,'{}',1);
      -- Written for a topic, and tied to the exam by an import: both go. One another exam also has, and a book's, stay.
      INSERT INTO exercises(id,smartbook_id,prompt,locator_json,created_at) VALUES
        ('e1',NULL,'a','{"topicId":"t1"}',1),('e2',NULL,'a','{"planId":"p"}',1),
        ('shared',NULL,'a','{"planId":"p","alsoPlanIds":["q"]}',1),('theirs',NULL,'a','{"topicId":"t2"}',1);
      INSERT INTO items(id,plan_id,topic_id,kind,body_json,created_at) VALUES
        ('qz','p','t1','quiz','{"complete":true,"questions":[{"id":"q1"}]}',1),
        ('sm','p',NULL,'simulation','{"minutes":30,"questions":[{"id":"q1"}]}',1);
      INSERT INTO attempts(id,plan_id,item_id,started_at,submitted_at) VALUES('a1','p','qz',1,NULL),('a2','p','sm',1,NULL);
    `);
    expect(planFootprint(db, "p")).toMatchObject({ maps: 2, exercises: 2, unfinished: 2 });
    db.close();
  });
});

describe("plan footprint of an exam with files", () => {
  it("counts the files that are in no other place, and not the ones the Library or another exam also has", () => {
    const db = openDatabase(":memory:");
    db.exec(`
      INSERT INTO plans(id,title,status,created_at,updated_at) VALUES('p','Fisica','ready',1,1),('q','Chimica','ready',1,1);
      INSERT INTO sources(id,kind,title,blob_sha,status,library,created_at,updated_at) VALUES
        ('mine','pdf','Libro','aa','ready',1,1,1),
        ('only','pdf','Arrivato con l''esame','bb','ready',0,1,1),
        ('copy','pdf','Copia di uno in Libreria','cc','ready',0,1,1),('kept','pdf','In Libreria','cc','ready',1,1,1),
        ('gone','pdf','Tolto dalla Libreria','bb','removed',1,1,1),
        ('twice','pdf','Importato due volte','dd','ready',0,1,1),('again','pdf','Importato due volte','dd','ready',0,1,1),
        ('quotes','excerpt','Senza file',NULL,'ready',0,1,1);
      INSERT INTO plan_sources(plan_id,source_id) VALUES('p','mine'),('p','only'),('p','copy'),('p','twice'),('p','quotes'),('q','again');
    `);
    expect(planFootprint(db, "p").files).toBe(1);
    // A file read in a linked folder is in the Library too.
    db.exec(`
      INSERT INTO sources(id,kind,title,status,library,created_at,updated_at) VALUES('linked','pdf','Nella cartella','ready',1,1,1);
      INSERT INTO linked_folders(id,path,mode,created_at) VALUES('f','/libri','root',1);
      INSERT INTO linked_files(folder_id,rel_path,subfolder,source_id,size,mtime_ms,content_hash) VALUES('f','a.pdf','','linked',1,1,'bb');
    `);
    expect(planFootprint(db, "p").files).toBe(0);
    db.close();
  });
});

describe("plan footprint with a lesson in parts", () => {
  it("counts a lesson in parts once when a part is written, and the lessons that are not parts one each", () => {
    const db = openDatabase(":memory:");
    db.exec(`
      INSERT INTO plans(id,title,status,created_at,updated_at) VALUES('p','Fisica','ready',1,1),('q','Chimica','ready',1,1);
      INSERT INTO topics(id,plan_id,title,position,created_at) VALUES('t1','p','Cinematica',0,1),('t2','p','Dinamica',1,1),('t3','q','Atomi',0,1);
      INSERT INTO items(id,plan_id,topic_id,kind,body_json,created_at) VALUES
        ('old','p','t1','lesson','{}',1),('p1','p','t1','lesson','{}',2),('p2','p','t1','lesson','{}',3),('pq','q','t3','lesson','{}',2);
      INSERT INTO lesson_outlines(id,plan_id,topic_id,passage_key,origin,created_at) VALUES
        ('o1','p','t1','k','model',2),('o2','p','t2','k','model',2),('oq','q','t3','k','single',2);
      INSERT INTO lesson_parts(id,outline_id,position,kind,title,minutes,item_id) VALUES
        ('a','o1',1,'part','Moto',5,'p1'),('b','o1',2,'part','Velocità',5,'p2'),('c','o1',3,'part','Accelerazione',5,NULL),
        ('d','o1',4,'recap','Ripasso',4,NULL),('e','o2',1,'part','Forze',5,NULL),('f','oq',1,'part','Atomi',5,'pq');
    `);
    // The old lesson and t1's parts; t2's outline has no written part yet, and q's lesson is another plan's.
    expect(planFootprint(db, "p").lessons).toBe(2);
    expect(planFootprint(db, "q").lessons).toBe(1);
    db.close();
  });
});

describe("plan title limit", () => {
  it("accepts the same longest title when creating a plan and in its settings", () => {
    const create = (title: string) =>
      requests["plans.create"].input.safeParse({ title, sourceIds: [] }).success;
    const settings = (title: string) =>
      requests["plans.settings"].input.safeParse({ planId: "p", title, target: 0.8, sessions: [] })
        .success;
    expect(create("a".repeat(PLAN_TITLE_MAX))).toBe(true);
    expect(settings("a".repeat(PLAN_TITLE_MAX))).toBe(true);
    expect(create("a".repeat(PLAN_TITLE_MAX + 1))).toBe(false);
    expect(settings("a".repeat(PLAN_TITLE_MAX + 1))).toBe(false);
    expect(create("   ")).toBe(false);
  });
});
