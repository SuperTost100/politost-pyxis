import { describe, expect, it } from "vitest";
import { openDatabase } from "../db/connection";
import type { GenerateInput } from "../engine/generate";
import { templateVersion } from "../engine/prompts";
import { createCard, deckDueCards, dueCards } from "./cards";
import { fitPassages, newCardPlaces, proposeSubjectCards } from "./cardsForSubject";
import { saveProposedCards } from "./cardsFromText";

/** Two subjects: Fisica 1 with an exam, a topic and a book; Chimica with nothing but its name. */
function fixture(engine = true) {
  const db = openDatabase(":memory:");
  if (engine)
    db.prepare("INSERT INTO feature_engines (feature, selection_json, updated_at) VALUES ('default', ?, 1)").run(
      JSON.stringify({ provider: "claude", model: "claude-sonnet-5" }),
    );
  db.exec(`
    INSERT INTO subjects(id,name,position,created_at) VALUES('phys','Fisica 1',0,1),('chem','Chimica',1,1);
    INSERT INTO plans(id,subject_id,title,status,created_at,updated_at) VALUES
      ('mech','phys','Appello di gennaio','ready',1,2),('old','phys','Appello vecchio','ready',1,1);
    UPDATE plans SET archived_at = 5 WHERE id = 'old';
    INSERT INTO topics(id,plan_id,title,position,created_at) VALUES('kin','mech','Cinematica',0,1),('dyn','mech','Dinamica',1,1);
    INSERT INTO sources(id,subject_id,kind,title,status,library,created_at,updated_at) VALUES
      ('book','phys','pdf','Mazzoldi','ready',1,1,1);
    INSERT INTO source_documents(id,source_id,version,tree_json,created_at) VALUES('doc','book',1,'{}',1);
  `);
  const passages = {
    p1: "La velocità è lo spostamento di un corpo nell'unità di tempo.",
    p2: "L'accelerazione è la rapidità con cui cambia la velocità.",
    p3: "Il secondo principio della dinamica dice che la forza è uguale alla massa per l'accelerazione.",
  };
  Object.entries(passages).forEach(([id, text], i) =>
    db
      .prepare(
        "INSERT INTO passages(id,source_id,document_id,text,section_path,created_at) VALUES(?,'book','doc',?,'Capitolo 1',?)",
      )
      .run(id, text, i + 1),
  );
  db.exec("INSERT INTO topic_passages(topic_id,passage_id) VALUES('kin','p1'),('kin','p2'),('dyn','p3')");
  return db;
}

type Request = {
  subject: string;
  topic?: string;
  focus?: string;
  count: number;
  avoid: Array<{ front: string; back?: string }>;
  passages: Array<{ id: string; text: string; section: string }>;
};

/** A recorded reply, and the requests it was asked. */
function recorded(cards: unknown[] | Error) {
  const seen: Array<{ system?: string; request: Request }> = [];
  const run: GenerateInput["run"] = async (input) => {
    seen.push({ system: input.system, request: JSON.parse(input.prompt) as Request });
    if (cards instanceof Error) throw cards;
    const structured = { cards };
    return { structured, text: JSON.stringify(structured), provider: "claude", model: "test-model", inputTokens: 1 };
  };
  return { seen, run };
}

const count = (db: ReturnType<typeof fixture>) => db.prepare("SELECT COUNT(*) FROM cards").pluck().get() as number;

describe("createCard", () => {
  it("files a card under its subject, and under one of the subject's exams with no topic when one is chosen", () => {
    const db = fixture();
    const loose = createCard(db, { subjectId: "chem", front: " Numero atomico? ", back: "I protoni nel nucleo." });
    const filed = createCard(db, { subjectId: "phys", planId: "mech", front: "Velocità?", back: "Spazio su tempo." });
    const rows = db.prepare("SELECT id, subject_id, plan_id, topic_id, front FROM cards ORDER BY front").all();
    expect(rows).toEqual([
      { id: loose.id, subject_id: "chem", plan_id: null, topic_id: null, front: "Numero atomico?" },
      { id: filed.id, subject_id: "phys", plan_id: "mech", topic_id: null, front: "Velocità?" },
    ]);
    // A new card is due at once, as any other.
    expect(dueCards(db, "mech", Date.now()).map((card) => card.id)).toContain(filed.id);
    expect(deckDueCards(db, { subjectId: "chem" }, Date.now()).map((card) => card.id)).toEqual([loose.id]);
  });

  it("needs a subject, an exam of that subject and both faces", () => {
    const db = fixture();
    expect(() => createCard(db, { subjectId: "nope", front: "a", back: "b" })).toThrow("subject-missing");
    expect(() => createCard(db, { subjectId: "chem", planId: "mech", front: "a", back: "b" })).toThrow(
      "plan-not-in-subject",
    );
    expect(() => createCard(db, { subjectId: "phys", front: "  ", back: "b" })).toThrow("card-blank");
    expect(() => createCard(db, { subjectId: "phys", front: "a", back: "\n" })).toThrow("card-blank");
    expect(count(db)).toBe(0);
  });

  it("refuses an archived exam of the subject, which the dialog never offers", () => {
    const db = fixture();
    expect(() => createCard(db, { subjectId: "phys", planId: "old", front: "a", back: "b" })).toThrow("plan-archived");
    expect(count(db)).toBe(0);
  });
});

describe("newCardPlaces", () => {
  it("lists each subject's exams, its topics by exam and its readable sources, and whether an AI tool is set up", () => {
    expect(newCardPlaces(fixture())).toEqual({
      subjects: [
        {
          id: "phys",
          name: "Fisica 1",
          exams: [{ id: "mech", title: "Appello di gennaio" }],
          topics: [
            {
              planId: "mech",
              planTitle: "Appello di gennaio",
              topics: [
                { id: "kin", title: "Cinematica" },
                { id: "dyn", title: "Dinamica" },
              ],
            },
          ],
          sources: 1,
        },
        { id: "chem", name: "Chimica", exams: [], topics: [], sources: 0 },
      ],
      engine: true,
    });
    expect(newCardPlaces(fixture(false)).engine).toBe(false);
  });
});

describe("proposeSubjectCards", () => {
  const card = (front: string, passageId: string) => ({ kind: "qa", front, back: `Risposta a ${front}`, passageId });

  it("asks for the subject's cards with its topic, the focus and the count, from that material only", async () => {
    const db = fixture();
    createCard(db, { subjectId: "phys", front: "Che cos'è la velocità?", back: "Spazio su tempo." });
    const { seen, run } = recorded([card("Che cos'è l'accelerazione?", "p2")]);
    const result = await proposeSubjectCards(
      db,
      { subjectId: "phys", planId: "mech", topicId: "kin", focus: " accelerazione ", count: 5 },
      run,
    );
    expect(seen).toHaveLength(1);
    const request = seen[0]!.request;
    expect(request).toMatchObject({ subject: "Fisica 1", topic: "Cinematica", focus: "accelerazione", count: 5 });
    expect(request.avoid).toEqual([{ front: "Che cos'è la velocità?", back: "Spazio su tempo." }]);
    // The topic's passages, the ones that match the focus first, and not the other topic's.
    expect(request.passages.map((passage) => passage.id)).toEqual(["p2", "p1"]);
    expect(request.passages[0]!.section).toBe("Mazzoldi › Capitolo 1");
    expect(seen[0]!.system).toContain("Write flashcards for a student from the course passages of one subject");
    expect(result).toEqual({
      cards: [
        {
          front: "Che cos'è l'accelerazione?",
          back: "Risposta a Che cos'è l'accelerazione?",
          passageId: "p2",
          source: { sourceId: "book", title: "Mazzoldi", page: null },
        },
      ],
      provider: "claude",
      model: "test-model",
      repeats: 0,
    });
  });

  it("does not bring back a formula a saved card has, under another question, but keeps a card that asks about it", async () => {
    const db = fixture();
    createCard(db, { subjectId: "phys", front: "Secondo principio della dinamica?", back: "La legge è $F = m a$." });
    createCard(db, { subjectId: "phys", front: "Legge di Ohm", back: "{{c1::nota}}" });
    createCard(db, { subjectId: "phys", front: "L'energia cinetica è {{c1::$E_k = \\frac{1}{2} m v^2$}}.", back: "Scalare." });
    const qa = (front: string, back: string) => ({ kind: "qa", front, back, passageId: "p3" });
    const { run } = recorded([
      qa("Come si calcola la forza?", "$F=ma$"),
      qa("Che relazione lega forza e massa?", "\\(F\\,=\\,ma\\), dove $m$ è la massa e $a$ l'accelerazione."),
      qa("Formula dell'energia di moto?", "$E_{k}=\\frac12 mv^{2}$"),
      qa("Come si chiama la legge $F=ma$?", "Secondo principio della dinamica"),
      qa("A cosa serve $F=ma$?", "A trovare l'accelerazione di un corpo di cui si conoscono le forze, per esempio $F=ma$ su un piano."),
      qa("Legge di Hooke?", "$F = -kx$"),
    ]);
    const result = await proposeSubjectCards(db, { subjectId: "phys", count: 6 }, run);
    expect(result.cards.map((card) => card.front)).toEqual([
      "Come si chiama la legge $F=ma$?",
      "A cosa serve $F=ma$?",
      "Legge di Hooke?",
    ]);
    expect(result.repeats).toBe(3);
  });

  it("keeps a card that names a saved formula's law, and one whose formula only looks alike without its spaces", async () => {
    const db = fixture();
    createCard(db, { subjectId: "phys", front: "Forza?", back: "$F = ma$" });
    createCard(db, { subjectId: "phys", front: "Onda?", back: "$y = \\sinh x$" });
    createCard(db, { subjectId: "phys", front: "Somma?", back: "$y=\\alpha x+\\beta z$" });
    const qa = (front: string, back: string) => ({ kind: "qa", front, back, passageId: "p3" });
    const { run } = recorded([
      qa("Quale legge lega forza, massa e accelerazione?", "Secondo principio della dinamica: $F=ma$."),
      qa("Come vale il secondo principio?", "Il secondo principio vale $F=m a$."),
      qa("Quanto vale la forza?", "Si ottiene $F=ma$."),
      qa("Con il modulo?", "$y=\\alpha|x+\\beta|z$"),
      qa("Che funzione si ottiene?", "$y=\\sin h x$"),
      qa("E quella iperbolica?", "$y=\\sinh{x}$"),
    ]);
    const result = await proposeSubjectCards(db, { subjectId: "phys", count: 6 }, run);
    expect(result.cards.map((card) => card.front)).toEqual(["Quale legge lega forza, massa e accelerazione?", "Con il modulo?", "Che funzione si ottiene?"]);
    expect(result.repeats).toBe(3);
  });

  it("drops a card that is only a formula a saved answer states among words or others, and keeps one that asks about it", async () => {
    const db = fixture();
    const save = (front: string, back: string) => createCard(db, { subjectId: "phys", front, back });
    save("Secondo principio?", "La risultante delle forze è $\\vec F = m \\vec a$, valida nei sistemi inerziali.");
    save("Energia cinetica?", "$K = \\frac{1}{2} m v^2$, oppure $K = p^2/2m$ con la quantità di moto.");
    save("La potenza è {{c1::il lavoro nell'unità di tempo, $P = dW/dt$}}.", "Si misura in watt, $W = J/s$.");
    save("Quando si conserva l'energia?", "Quando $T = 300$, $m \\ge 0$ e le forze sono conservative.");
    save("Perché un ponte termico pesa?", "Le resistenze sono in parallelo, $1/R = 1/R_1 + 1/R_2$, e la totale è minore della più piccola.");
    const qa = (front: string, back: string) => ({ kind: "qa", front, back, passageId: "p3" });
    const { run } = recorded([
      qa("Che legge lega forza e accelerazione?", "$\\vec F = m\\vec a$"),
      qa("L'energia cinetica in funzione della quantità di moto?", "$K=p^2/2m$"),
      qa("Come si combinano due resistenze in parallelo?", "$1/R=1/R_1+1/R_2$"),
      qa("In quali sistemi vale $\\vec F = m\\vec a$?", "In quelli inerziali: altrove $\\vec F = m\\vec a$ richiede le forze apparenti."),
      qa("Come varia $K = p^2/2m$ se la massa raddoppia a parità di $p$?", "Si dimezza."),
    ]);
    const result = await proposeSubjectCards(db, { subjectId: "phys", count: 5 }, run);
    expect(result.cards.map((card) => card.front)).toEqual([
      "In quali sistemi vale $\\vec F = m\\vec a$?",
      "Come varia $K = p^2/2m$ se la massa raddoppia a parità di $p$?",
    ]);
    expect(result.repeats).toBe(3);
  });

  it("sends the newest saved cards with their backs, cut to a length, and past a total the older ones' fronts alone", async () => {
    const db = fixture();
    for (let i = 0; i < 90; i += 1) createCard(db, { subjectId: "phys", front: `Domanda ${i}?`, back: `${i} `.repeat(200) });
    const { seen, run } = recorded([card("Forza?", "p3")]);
    await proposeSubjectCards(db, { subjectId: "phys", count: 3 }, run);
    const { avoid } = seen[0]!.request;
    expect(avoid.map((row) => row.front)).toEqual(Array.from({ length: 80 }, (_, i) => `Domanda ${89 - i}?`));
    expect(avoid.map((row) => row.back?.length)).toEqual(Array.from({ length: 80 }, (_, i) => (i < 40 ? 300 : undefined)));
  });

  it("writes in the language of the material with no exam, and in the exam's with one", async () => {
    const db = fixture();
    db.exec(`UPDATE plans SET content_language = 'en' WHERE id = 'mech';
      INSERT INTO profile(id,content_language,created_at,updated_at) VALUES('me','English',1,1)`);
    const { seen, run } = recorded([card("Forza?", "p3")]);
    await proposeSubjectCards(db, { subjectId: "phys", count: 3 }, run);
    await proposeSubjectCards(db, { subjectId: "phys", planId: "mech", topicId: "dyn", count: 3 }, run);
    // English material in a subject with an Italian name, for an Italian profile.
    db.exec(`UPDATE profile SET content_language = 'Italian';
      UPDATE passages SET text = 'The second law states that the net force on a body is equal to its mass times its acceleration.'`);
    await proposeSubjectCards(db, { subjectId: "phys", count: 3 }, run);
    db.exec("UPDATE passages SET text = '$F = ma$'");
    await proposeSubjectCards(db, { subjectId: "phys", count: 3 }, run);
    expect(seen.map((call) => /Write all output in (\w+)/.exec(call.system!)![1])).toEqual(["Italian", "English", "English", "Italian"]);
  });

  it("reads the whole subject without a topic or a focus, and stores nothing until the student saves", async () => {
    const db = fixture();
    const { seen, run } = recorded([card("Velocità?", "p1"), card("Forza?", "p3")]);
    const result = await proposeSubjectCards(db, { subjectId: "phys", count: 10 }, run);
    expect(seen[0]!.request.passages.map((passage) => passage.id).sort()).toEqual(["p1", "p2", "p3"]);
    expect(seen[0]!.request).not.toHaveProperty("topic");
    expect(seen[0]!.request).not.toHaveProperty("focus");
    expect(result.cards).toHaveLength(2);
    expect(count(db)).toBe(0);

    // Saving what the student kept files it under the subject, written by this prompt.
    expect(
      saveProposedCards(db, {
        subjectId: "phys",
        cards: result.cards,
        provider: result.provider,
        model: result.model,
        prompt: "cards.subject",
      }),
    ).toEqual({ saved: 2, skipped: 0 });
    expect(db.prepare("SELECT DISTINCT prompt_template, prompt_version, grounding, subject_id FROM cards").all()).toEqual([
      {
        prompt_template: "cards.subject",
        prompt_version: templateVersion("cards.subject"),
        grounding: "sources",
        subject_id: "phys",
      },
    ]);
  });

  it("reads a short file whole when the focus is in it, best passages first, and keeps to the matches in a long one", async () => {
    const db = fixture();
    const ids = async () => {
      const { seen, run } = recorded([card("Forza?", "p3")]);
      await proposeSubjectCards(db, { subjectId: "phys", focus: "le formule della dinamica", count: 15 }, run);
      return seen[0]!.request.passages.map((passage) => passage.id);
    };
    expect(await ids()).toEqual(["p3", "p1", "p2"]);
    const add = db.prepare("INSERT INTO passages(id,source_id,document_id,text,created_at) VALUES(?,'book','doc','Il calore passa dal corpo caldo al freddo.',9)");
    for (let i = 0; i < 30; i++) add.run(`more-${i}`);
    expect(await ids()).toEqual(["p3"]);
  });

  it("sends a passage whole, so a formula in its second half gets a card", async () => {
    const long = `La velocità è lo spostamento di un corpo. ${"Il corpo si raffredda in aria. ".repeat(40)}La costante di tempo è $\\tau = \\rho c V/(hA)$.`;
    for (const place of [{}, { focus: "spostamento" }, { planId: "mech", topicId: "kin" }, { planId: "mech", topicId: "kin", focus: "spostamento" }]) {
      const db = fixture();
      db.prepare("UPDATE passages SET text = ? WHERE id = 'p1'").run(long);
      const { seen, run } = recorded([card("Costante di tempo?", "p1")]);
      await proposeSubjectCards(db, { subjectId: "phys", count: 5, ...place }, run);
      expect(seen[0]!.request.passages.find((passage) => passage.id === "p1")?.text).toBe(long);
    }
  });

  it("keeps the passages within one request: the best matches whole, the others cut alike", () => {
    const rows = [600, ...Array<number>(23).fill(1_400)].map((size, i) => ({ id: `p${i}`, text: "x".repeat(size), section: "" }));
    const total = (list: typeof rows) => list.reduce((sum, row) => sum + row.text.length, 0);
    const ranked = fitPassages(rows, true);
    expect(ranked).toEqual(rows.slice(0, 13));
    expect(total(ranked)).toBeLessThanOrEqual(18_000);
    // Unbroken text can make one passage longer than a whole request.
    const huge = fitPassages([{ id: "huge", text: "x".repeat(50_000), section: "" }, ...rows], true);
    expect(huge.map((row) => [row.id, row.text.length])).toEqual([["huge", 18_000]]);
    const even = fitPassages(rows, false);
    expect(even).toHaveLength(24);
    expect(even[0]).toEqual(rows[0]);
    expect(new Set(even.slice(1).map((row) => row.text.length))).toEqual(new Set([756]));
    expect(total(even)).toBeLessThanOrEqual(18_000);
    expect(fitPassages(rows.slice(0, 5), false)).toEqual(rows.slice(0, 5));
  });

  it("leaves a passage's mark out of the card, and keeps the brackets of a formula", async () => {
    const { run } = recorded([{ kind: "qa", front: "Accelerazione?", back: "Vale $a[P1]$ in ogni punto [P2].", passageId: "p2" }]);
    const result = await proposeSubjectCards(fixture(), { subjectId: "phys", count: 5 }, run);
    expect(result.cards[0]!.back).toBe("Vale $a[P1]$ in ogni punto.");
  });

  it("names the source of each card, with its page when the source has pages", async () => {
    const db = fixture();
    db.exec(`UPDATE passages SET locator_json = '{"page":112}' WHERE id = 'p3'`);
    const { run } = recorded([card("Velocità?", "p1"), card("Forza?", "p3")]);
    const result = await proposeSubjectCards(db, { subjectId: "phys", count: 5 }, run);
    expect(result.cards.map((row) => row.source)).toEqual([
      { sourceId: "book", title: "Mazzoldi", page: null },
      { sourceId: "book", title: "Mazzoldi", page: 112 },
    ]);
  });

  it("drops a card the subject has already and counts it", async () => {
    const db = fixture();
    createCard(db, { subjectId: "phys", planId: "mech", front: "Che cos'è  la VELOCITÀ?", back: "x" });
    const { run } = recorded([card("Che cos'è la velocità?", "p1"), card("Forza?", "p3")]);
    const result = await proposeSubjectCards(db, { subjectId: "phys", count: 2 }, run);
    expect(result.cards.map((row) => row.front)).toEqual(["Forza?"]);
    expect(result.repeats).toBe(1);
  });

  it("drops a card that asks what a saved one asks in other words, and one written twice in the same reply", async () => {
    const db = fixture();
    createCard(db, { subjectId: "phys", front: "Definizione di velocità", back: "x" });
    const { run } = recorded([card("Che cos'è la velocità?", "p1"), card("Forza?", "p3"), card("Che cos'è la forza?", "p3"), card("Velocità media?", "p1")]);
    const result = await proposeSubjectCards(db, { subjectId: "phys", count: 4 }, run);
    expect(result.cards.map((row) => row.front)).toEqual(["Forza?", "Velocità media?"]);
    // Only the first was the student's already.
    expect(result.repeats).toBe(1);
  });

  it("reads a topic's passages from the sources the student still has, not from a removed one", async () => {
    const db = fixture();
    db.exec(`
      INSERT INTO sources(id,subject_id,kind,title,status,library,created_at,updated_at) VALUES
        ('notes','phys','pdf','Appunti','ready',1,1,1);
      INSERT INTO source_documents(id,source_id,version,tree_json,created_at) VALUES('doc2','notes',1,'{}',1);
      INSERT INTO passages(id,source_id,document_id,text,section_path,created_at) VALUES
        ('p4','notes','doc2','Il moto rettilineo uniforme ha velocità costante.','Lezione 1',9);
      INSERT INTO topic_passages(topic_id,passage_id) VALUES('kin','p4');
      UPDATE sources SET status = 'removed' WHERE id = 'book';
    `);
    const { seen, run } = recorded([card("Moto uniforme?", "p4")]);
    await proposeSubjectCards(db, { subjectId: "phys", planId: "mech", topicId: "kin", count: 5 }, run);
    expect(seen[0]!.request.passages.map((passage) => passage.id)).toEqual(["p4"]);
    // With only the removed source left under the topic, there is no material to write from.
    db.exec("UPDATE sources SET status = 'removed' WHERE id = 'notes'");
    await expect(
      proposeSubjectCards(db, { subjectId: "phys", planId: "mech", topicId: "kin", count: 5 }, run),
    ).rejects.toMatchObject({ code: "cards-no-material" });
    expect(seen).toHaveLength(1);
  });

  it("fails, and says why, when every card Pyxis wrote repeats one the subject has", async () => {
    const db = fixture();
    createCard(db, { subjectId: "phys", front: "Che cos'è la velocità?", back: "x" });
    createCard(db, { subjectId: "phys", front: "Forza?", back: "x" });
    const { run } = recorded([card("che cos'è la velocità?", "p1"), card("Forza?", "p3")]);
    await expect(proposeSubjectCards(db, { subjectId: "phys", count: 2 }, run)).rejects.toMatchObject({
      code: "cards-all-repeats",
      messageKey: "flashcards.new.errors.allRepeats",
    });
    expect(count(db)).toBe(2);
  });

  it("refuses a subject with no material, a focus the material doesn't cover and a reply with no card, saving nothing", async () => {
    const db = fixture();
    const { seen, run } = recorded([card("Velocità?", "p1")]);
    await expect(proposeSubjectCards(db, { subjectId: "chem", count: 10 }, run)).rejects.toMatchObject({
      code: "cards-no-material",
      messageKey: "flashcards.new.errors.noMaterial",
    });
    await expect(
      proposeSubjectCards(db, { subjectId: "phys", focus: "termodinamica entropia", count: 10 }, run),
    ).rejects.toMatchObject({ code: "cards-nothing-matched" });
    expect(seen).toHaveLength(0);
    await expect(proposeSubjectCards(db, { subjectId: "phys", count: 10 }, recorded([]).run)).rejects.toMatchObject({
      code: "cards-nothing-matched",
    });
    expect(count(db)).toBe(0);
  });

  it("says when no AI tool is set up, and a failed call saves nothing", async () => {
    await expect(proposeSubjectCards(fixture(false), { subjectId: "phys", count: 3 }, recorded([]).run)).rejects.toMatchObject({
      code: "engine-missing",
    });
    const db = fixture();
    await expect(
      proposeSubjectCards(db, { subjectId: "phys", count: 3 }, recorded(new Error("rate limit")).run),
    ).rejects.toThrow();
    expect(count(db)).toBe(0);
  });

  it("needs the topic to be one of the subject's", async () => {
    const db = fixture();
    await expect(
      proposeSubjectCards(db, { subjectId: "chem", planId: "mech", topicId: "kin", count: 3 }, recorded([]).run),
    ).rejects.toThrow("plan-not-in-subject");
  });
});
