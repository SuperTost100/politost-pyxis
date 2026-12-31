import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../db/connection";
import { createPlan } from "../plans/create";
import { importSmartbook } from "../sources/smartbook";
import {
  cardsCsv,
  cardsMarkdown,
  exportCardsCsv,
  exportMarkdown,
  exportLabels,
  lessonMarkdown,
  quizMarkdown,
} from "./markdown";

function pack(files: Record<string, string>): Uint8Array {
  return zipSync(
    Object.fromEntries(
      Object.entries(files).map(([name, text]) => [name, strToU8(text)]),
    ),
  );
}

describe("markdown export", () => {
  it("preserves matching prompts without revealing their answers", () => {
    const text = quizMarkdown(
      [
        {
          stem: "Match",
          left: ["$x$", "$y$"],
          right: ["Mass", "Force"],
          answer: "x = Mass",
        },
      ],
      false,
    );
    expect(text).toContain("1. $x$");
    expect(text).toContain("A. Mass");
    expect(text).not.toContain("x = Mass");
  });
  it("keeps LaTeX and lists a source once", () => {
    const text = lessonMarkdown("Energia", "La derivata è $x^2$.", [
      "1. Moti",
      "1. Moti",
      " ",
    ]);
    expect(text).toContain("$x^2$");
    expect(text).toContain("## Sources\n\n- 1. Moti\n");
    expect(text.match(/1\. Moti/g)).toHaveLength(1);
    const cards = cardsMarkdown([
      { front: "Quanto vale $x^2$?", back: "$x^2$", source: "1. Moti" },
    ]);
    expect(cards).toContain("$x^2$");
    expect(cards).toContain("Source: 1. Moti");
    const hidden = quizMarkdown(
      [{ stem: "Deriva $x^2$", answer: "2x", source: "1" }],
      false,
    );
    expect(hidden).toContain("$x^2$");
    expect(hidden).not.toContain("2x");
    expect(
      quizMarkdown([{ stem: "Deriva $x^2$", answer: "2x", source: "1" }], true),
    ).toContain("Answer: 2x");
    const csv = cardsCsv([
      {
        front: "Quanto vale $x^2$, oggi?",
        back: 'dice "due"',
        source: "1. Moti",
      },
      { front: "{{c1::$x^2$}}", back: "il quadrato", source: null },
    ]);
    expect(
      csv.startsWith("#html:true\n#separator:comma\n#notetype column:1\n"),
    ).toBe(true);
    expect(csv).toContain('Basic,"Quanto vale $x^2$, oggi?"');
    expect(csv).toContain("Cloze,{{c1::$x^2$}}");
    expect(cardsCsv([{ front: "#define", back: "directive" }])).toBe(
      '#html:true\n#separator:comma\n#notetype column:1\nBasic,"#define",directive\n',
    );
    expect(cardsCsv([{ front: "When? 09:00", back: "Wake up" }])).toBe(
      "#html:true\n#separator:comma\n#notetype column:1\nBasic,When? 09:00,Wake up\n",
    );
    expect(
      cardsCsv([{ front: "Capital: {{c1::Paris}}", back: "Paris" }]),
    ).toContain("Cloze,Capital: {{c1::Paris}},Paris");
    const cloze = cardsCsv([{ front: "{{c1::alpha\nbeta}}", back: "answer" }]);
    expect(cloze).toContain("{{c1::alpha<br>beta}}");
    expect(cloze).not.toContain("alpha\n");
    expect(cardsCsv([{ front: "alpha\rbeta", back: "answer" }])).toContain(
      "alpha<br>beta",
    );
    const sound = cardsCsv([{ front: "Explain [sound:test.mp3]", back: "x" }]);
    expect(sound).toContain("Explain &#91;sound:test.mp3]");
    expect(sound).not.toContain("[sound:");
    const speech = cardsCsv([
      { front: "[anki:tts lang=en_US]hello[/anki:tts]", back: "x" },
    ]);
    expect(speech).toContain("&#91;anki:tts lang=en_US]");
    expect(speech).not.toContain("[anki:");
  });

  it("leaves the cards of an archived topic out of the markdown and CSV exports", () => {
    const db = openDatabase(":memory:");
    db.prepare("INSERT INTO plans (id, title, status, created_at, updated_at) VALUES ('plan', 'Fisica', 'ready', 1, 1)").run();
    db.prepare("INSERT INTO topics (id, plan_id, title, position, created_at, archived_at) VALUES ('old', 'plan', 'Old', 0, 1, 5), ('live', 'plan', 'Live', 1, 1, NULL)").run();
    const add = (id: string, topic: string | null) =>
      db.prepare("INSERT INTO cards (id, plan_id, topic_id, front, back, created_at) VALUES (?, 'plan', ?, ?, 'b', 1)").run(id, topic, `front ${id}`);
    add("c1", "old");
    add("c2", "live");
    add("c3", null);
    const csv = exportCardsCsv(db, { planId: "plan" }).csv;
    expect(csv).toContain("front c2");
    expect(csv).toContain("front c3");
    expect(csv).not.toContain("front c1");
    const markdown = exportMarkdown(db, { planId: "plan", kind: "cards" }).markdown;
    expect(markdown).toContain("front c2");
    expect(markdown).not.toContain("front c1");
  });

  it("exports a lesson, its cards, and a quiz from the plan", () => {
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
        "chapters/01.md": "## p1 | Energia\nIl vettore $x^2$.\n",
        "esercizi.md":
          ':::exercise{id="e1" chapter="1"}\nChe cos\'è la forza?\n:::solution\nuna spinta\n:::\n:::\n',
      }),
    );
    const plan = createPlan(db, {
      title: "Fisica/1",
      sourceIds: [imported.sourceId],
      language: "en",
    });
    const topic = db
      .prepare(`SELECT id FROM topics WHERE plan_id = ?`)
      .get(plan.planId) as {
      id: string;
    };
    const lesson = exportMarkdown(db, {
      planId: plan.planId,
      kind: "lesson",
      topicId: topic.id,
    });
    expect(lesson.filename).toBe("Fisica 1.md");
    expect(lesson.markdown).toContain("$x^2$");
    expect(lesson.markdown).toContain("## Sources\n\n- Fisica, 1. Moti\n");
    const passage = db.prepare(`SELECT id FROM passages LIMIT 1`).get() as {
      id: string;
    };
    db.prepare(
      `INSERT INTO cards (id, plan_id, topic_id, front, back, passage_id, grounding, created_at)
       VALUES ('card-1', ?, ?, '$x^2$', 'il quadrato', ?, 'sources', 1)`,
    ).run(plan.planId, topic.id, passage.id);
    const cards = exportMarkdown(db, {
      planId: plan.planId,
      kind: "cards",
      topicId: topic.id,
    });
    expect(cards.markdown).toContain("$x^2$");
    expect(cards.markdown).toContain("Source: 1. Moti");
    const exercise = db.prepare(`SELECT id FROM exercises LIMIT 1`).get() as {
      id: string;
    };
    db.prepare(
      `INSERT INTO items (id, plan_id, kind, body_json, grounding, created_at)
       VALUES ('quiz-1', ?, 'quiz', ?, 'sources', 1)`,
    ).run(
      plan.planId,
      JSON.stringify({
        questions: [
          {
            stem: "Deriva $x^2$",
            sourceId: exercise.id,
            sourceIds: [passage.id],
            answer: { kind: "completion", accepted: [["2x"]] },
          },
        ],
      }),
    );
    const hidden = exportMarkdown(db, { planId: plan.planId, kind: "quiz" });
    expect(hidden.markdown).toContain("$x^2$");
    expect(hidden.markdown).toContain("Source: 1");
    expect(hidden.markdown).not.toContain("2x");
    const shown = exportMarkdown(db, {
      planId: plan.planId,
      kind: "quiz",
      answers: true,
    });
    expect(shown.markdown).toContain("Answer: 2x");
    expect(shown.markdown).toContain("1. Moti");
    db.prepare(
      `INSERT INTO items (id, plan_id, kind, body_json, grounding, created_at)
       VALUES ('sim-1', ?, 'simulation', ?, 'sources', 2)`,
    ).run(
      plan.planId,
      JSON.stringify({
        minutes: 30,
        questions: [
          {
            id: exercise.id,
            stem: "Simula $x^2$",
            answer: { kind: "completion", accepted: [["2x"]] },
          },
        ],
      }),
    );
    const simulation = exportMarkdown(db, {
      planId: plan.planId,
      kind: "simulation",
    });
    expect(simulation.markdown).toContain("Source: 1");
    expect(simulation.markdown).not.toContain("2x");
  });

  it("labels exports in the plan's content language", () => {
    const db = openDatabase(":memory:");
    db.exec(`
      INSERT INTO plans (id,title,status,content_language,created_at,updated_at) VALUES ('it','Fisica','ready','it',1,1);
      INSERT INTO plans (id,title,status,content_language,created_at,updated_at) VALUES ('en','Physics','ready','en',1,1);
      INSERT INTO sources (id,title,kind,status,created_at,updated_at) VALUES ('s','Libro','txt','ready',1,1);
      INSERT INTO source_documents (id,source_id,version,tree_json,created_at) VALUES ('d','s',1,'{}',1);
      INSERT INTO passages (id,source_id,document_id,text,section_path,created_at) VALUES ('p','s','d','Testo','1. Moti',1);
    `);
    for (const plan of ["it", "en"]) {
      db.prepare(
        `INSERT INTO cards (id, plan_id, front, back, passage_id, grounding, created_at) VALUES (?, ?, 'F', 'B', 'p', 'sources', 1)`,
      ).run(`card-${plan}`, plan);
      db.prepare(
        `INSERT INTO items (id, plan_id, kind, body_json, grounding, created_at) VALUES (?, ?, 'quiz', ?, 'sources', 1)`,
      ).run(
        `quiz-${plan}`,
        plan,
        JSON.stringify({
          questions: [
            { stem: "Vero?", sourceIds: ["p"], answer: { kind: "tf", picked: null, correct: true } },
          ],
        }),
      );
    }
    const italian = exportMarkdown(db, { planId: "it", kind: "quiz", answers: true }).markdown;
    expect(italian).toContain("Fonte: 1. Moti");
    expect(italian).toContain("Risposta: vero");
    expect(exportMarkdown(db, { planId: "it", kind: "cards" }).markdown).toContain("Fonte: 1. Moti");
    expect(exportCardsCsv(db, { planId: "it" }).csv).toContain("Fonte: 1. Moti");
    const english = exportMarkdown(db, { planId: "en", kind: "quiz", answers: true }).markdown;
    expect(english).toContain("Source: 1. Moti");
    expect(english).toContain("Answer: true");
    expect(exportCardsCsv(db, { planId: "en" }).csv).toContain("Source: 1. Moti");
    // Text under no heading is stored as "text", which only a heading of that name may show.
    db.prepare("UPDATE passages SET section_path = 'text'").run();
    for (const [planId, place] of [["it", "Fonte: tutto il testo"], ["en", "Source: whole text"]] as const) {
      expect(exportMarkdown(db, { planId, kind: "quiz", answers: true }).markdown).toContain(place);
      expect(exportMarkdown(db, { planId, kind: "cards" }).markdown).toContain(place);
      expect(exportCardsCsv(db, { planId }).csv).toContain(place);
    }
    db.prepare(`UPDATE passages SET locator_json = '{"heading":"text"}'`).run();
    expect(exportCardsCsv(db, { planId: "it" }).csv).toContain("Fonte: text");
    // So does a heading that reads like a picture's place.
    db.prepare(`UPDATE passages SET section_path = 'picture 1', locator_json = '{"heading":"picture 1"}'`).run();
    expect(exportCardsCsv(db, { planId: "it" }).csv).toContain("Fonte: picture 1");
    expect(lessonMarkdown("Moti", "Testo", ["1. Moti"], exportLabels.it)).toContain("## Fonti\n\n- 1. Moti");
    // The text carries no citation marks: the list at the end names the sources. Code keeps its brackets.
    expect(lessonMarkdown("Moti", "Vale $v = at$ [P1], come a p. 3 [P2; P3].\n\n`a[P1]`", ["1. Moti"])).toBe(
      "# Moti\n\nVale $v = at$, come a p. 3.\n\n`a[P1]`\n\n## Sources\n\n- 1. Moti\n",
    );
    db.close();
  });

  it("exports a topic in parts as its written parts, in order, under their titles", () => {
    const db = openDatabase(":memory:");
    db.exec(`
      INSERT INTO plans (id,title,status,content_language,created_at,updated_at) VALUES ('p','Analisi 2','ready','it',1,1);
      INSERT INTO topics (id,plan_id,title,position,created_at) VALUES ('t','p','Funzioni',0,1);
      INSERT INTO sources (id,title,kind,status,created_at,updated_at) VALUES ('s','Libro','txt','ready',1,1);
      INSERT INTO passages (id,source_id,text,section_path,created_at) VALUES ('a','s','Intorni','2.1 Intorni',1), ('b','s','Aperti','2.2 Aperti',2);
      INSERT INTO topic_passages (topic_id,passage_id) VALUES ('t','a'), ('t','b');
      INSERT INTO items (id,plan_id,topic_id,kind,body_json,engine_provider,prompt_template,created_at) VALUES
        ('i1','p','t','lesson','{"cacheKey":"k1","markdown":"Primo.\\n\\n## Distanza\\n\\nTesto."}','claude','lesson.part',1),
        ('i2','p','t','lesson','{"cacheKey":"k2","markdown":"## Aperti\\n\\nAltro testo."}','claude','lesson.part',2);
      INSERT INTO item_passages (item_id,passage_id) VALUES ('i1','a'), ('i2','b');
      INSERT INTO lesson_outlines (id,plan_id,topic_id,passage_key,origin,created_at) VALUES ('o','p','t','key','model',1);
      INSERT INTO lesson_parts (id,outline_id,position,kind,title,passage_ids_json,minutes,item_id) VALUES
        ('p2','o',2,'part','Insiemi aperti','["b"]',5,'i2'),
        ('p1','o',1,'part','Intorni','["a"]',5,'i1'),
        ('p3','o',3,'part','Chiusi','[]',5,NULL);
    `);
    const lesson = exportMarkdown(db, { planId: "p", kind: "lesson", topicId: "t" }).markdown;
    expect(lesson).toBe(
      "# Funzioni\n\n## Intorni\n\nPrimo.\n\n### Distanza\n\nTesto.\n\n## Insiemi aperti\n\n### Aperti\n\nAltro testo.\n\n## Fonti\n\n- Libro, 2.1 Intorni\n- Libro, 2.2 Aperti\n",
    );
    db.close();
  });

  it("names each source document with its place in a lesson export, like a chat export", () => {
    const db = openDatabase(":memory:");
    db.exec(`
      INSERT INTO plans (id,title,status,content_language,created_at,updated_at) VALUES ('p','Analisi 2','ready','it',1,1);
      INSERT INTO topics (id,plan_id,title,position,created_at) VALUES ('t','p','EDO',0,1);
      INSERT INTO sources (id,title,kind,status,created_at,updated_at) VALUES
        ('s1','analisi2-teoremi','pdf','ready',1,1),
        ('s2','appunti-edo','docx','ready',1,1),
        ('s3','lavagna-foto','image','ready',1,1);
      INSERT INTO passages (id,source_id,text,section_path,created_at) VALUES
        ('p1','s1','Teorema','p. 1',1),
        ('p2','s1','Altro sulla stessa pagina','p. 1',2),
        ('p3','s2','Introduzione','1. Equazioni differenziali ordinarie (EDO)',3),
        ('p4','s3','Solo testo senza sezione',NULL,4);
      INSERT INTO topic_passages (topic_id,passage_id) VALUES ('t','p1'),('t','p2'),('t','p3'),('t','p4');
    `);
    const lesson = exportMarkdown(db, { planId: "p", kind: "lesson", topicId: "t" }).markdown;
    expect(lesson).toContain(
      "## Fonti\n\n- analisi2-teoremi, p. 1\n- appunti-edo, 1. Equazioni differenziali ordinarie (EDO)\n- lavagna-foto\n",
    );
    db.close();
  });

  it("localizes picture places in lesson exports by plan language", () => {
    const db = openDatabase(":memory:");
    db.exec(`
      INSERT INTO plans (id,title,status,content_language,created_at,updated_at) VALUES
        ('it','Analisi 2','ready','it',1,1),
        ('en','Calculus 2','ready','en',1,1);
      INSERT INTO topics (id,plan_id,title,position,created_at) VALUES
        ('ti','it','EDO',0,1),
        ('te','en','ODE',0,1);
      INSERT INTO sources (id,title,kind,status,created_at,updated_at) VALUES ('s','appunti-edo','docx','ready',1,1);
      INSERT INTO passages (id,source_id,text,locator_json,section_path,created_at) VALUES
        ('p1','s','Testo immagine','{"picture":1}','picture 1',1);
      INSERT INTO topic_passages (topic_id,passage_id) VALUES ('ti','p1'),('te','p1');
    `);
    expect(exportMarkdown(db, { planId: "it", kind: "lesson", topicId: "ti" }).markdown).toContain(
      "## Fonti\n\n- appunti-edo, immagine 1\n",
    );
    expect(exportMarkdown(db, { planId: "en", kind: "lesson", topicId: "te" }).markdown).toContain(
      "## Sources\n\n- appunti-edo, picture 1\n",
    );
    db.close();
  });
});
