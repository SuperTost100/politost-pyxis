import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../db/connection";
import { removeSubject, renameSubject } from "../plans/subjects";
import type { EngineResult } from "../engine/funnel";
import { namedFiles } from "./named-files";
import { askedSubject, guessSubject, pickSubject, settledSubject, type SubjectVote } from "./subject";
import { createRunner } from "../jobs/runner";
import { registerMapJobs } from "../maps/generate";
import { registerQuizJobs } from "../study/quizJobs";
import { setToolRunner } from "../tools/jobs";
import { chatToolList } from "../tools/registry";
import { setTools, stopToolServer } from "../tools/server";
import { askTurn, chatSubject, chatSubjectBy, readChat, setChatSubject } from "./turn";

const votes = (spec: Array<[string | null, number, boolean?]>): SubjectVote[] =>
  spec.flatMap(([subject, count, relevant = true]) =>
    Array.from({ length: count }, () => ({ subject, relevant })),
  );

describe("the subject a chat tool files in when the chat has none", () => {
  const library = ["Analisi matematica II", "Fisica 1", "Chimica generale"];

  it("takes the only subject there is, whatever the question says", () => {
    expect(guessSubject(["Fisica 1"], [], ["fammi 5 flashcard"])).toEqual({ subject: "Fisica 1", by: "only" });
  });

  it("takes the subject most relevant passages belong to, even short of the two-thirds rule", () => {
    expect(guessSubject(library, votes([["Fisica 1", 3], ["Chimica generale", 2], [null, 4]]), ["una domanda"])).toEqual({
      subject: "Fisica 1",
      by: "passages",
    });
    // Passages that did not pass the bar do not count.
    expect(guessSubject(library, votes([["Fisica 1", 1], ["Chimica generale", 5, false]]), [""])).toEqual({
      subject: "Fisica 1",
      by: "passages",
    });
  });

  it("takes the one subject whose name the question or the topic names, as a whole word", () => {
    expect(guessSubject(library, [], ["fammi 5 flashcard su analisi"])).toEqual({ subject: "Analisi matematica II", by: "named" });
    expect(guessSubject(library, [], ["fammi una mappa", "Equilibrio CHIMICO", "chimica"])).toEqual({ subject: "Chimica generale", by: "named" });
    // A word inside another word names nothing: "fisicamente" is not Fisica.
    expect(guessSubject(library, [], ["spiegamelo fisicamente"])).toEqual({ subject: null, candidates: library });
    // Passages that tie leave the name to decide.
    expect(guessSubject(library, votes([["Fisica 1", 2], ["Chimica generale", 2]]), ["flashcard di chimica"])).toEqual({
      subject: "Chimica generale",
      by: "named",
    });
  });

  it("tells apart subjects whose names differ by a numeral when the request names it, and asks when it does not", () => {
    const tester = ["Analisi Matematica I", "Analisi matematica II", "Fisica 1"];
    const both = ["Analisi Matematica I", "Analisi matematica II"];
    // The student's answer to the question, word for word: their own choice.
    expect(guessSubject(tester, [], ["Analisi matematica II"])).toEqual({ subject: "Analisi matematica II", by: "asked" });
    expect(guessSubject(tester, [], ["analisi matematica I"])).toEqual({ subject: "Analisi Matematica I", by: "asked" });
    // A numeral right after a word of the name, roman or arabic.
    expect(guessSubject(tester, [], ["fammi 5 flashcard su analisi 2"])).toEqual({ subject: "Analisi matematica II", by: "asked" });
    expect(guessSubject(tester, [], ["flashcard di Analisi II"])).toEqual({ subject: "Analisi matematica II", by: "asked" });
    expect(guessSubject(tester, [], ["una mappa di analisi 1"])).toEqual({ subject: "Analisi Matematica I", by: "asked" });
    // Named only in the tool's own words (a topic), it is Pyxis's guess.
    expect(guessSubject(tester, [], ["fammi una mappa", "Analisi 2: serie"])).toEqual({ subject: "Analisi matematica II", by: "named" });
    // A count elsewhere in the request is not the subject's numeral.
    expect(guessSubject(tester, [], ["fammi 2 flashcard su analisi"])).toEqual({ subject: null, candidates: both });
    expect(guessSubject(tester, [], ["analisi"])).toEqual({ subject: null, candidates: both });
    // A name given in full counts before passages that lean to the other subject.
    expect(guessSubject(tester, votes([["Analisi Matematica I", 3]]), ["Analisi matematica II"])).toEqual({
      subject: "Analisi matematica II",
      by: "asked",
    });
  });

  it("reads a numeral after a subject's word only when it is a numeral: a digit, an upper case or a list of them", () => {
    const library = ["Fisica 1", "Fisica 2", "Analisi matematica I", "Analisi matematica II", "Physics 1", "Physics 2"];
    const names: Array<[string, string]> = [
      ["Fammi flashcard di Fisica I", "Fisica 1"],
      ["fammi flashcard di fisica 1", "Fisica 1"],
      ["una mappa di analisi 2", "Analisi matematica II"],
      ["ANALISI II, per favore", "Analisi matematica II"],
      ["flashcard di analisi ii", "Analisi matematica II"],
      ["cards on Physics II please", "Physics 2"],
      ["Analisi matematica II", "Analisi matematica II"],
    ];
    for (const [text, subject] of names) expect(askedSubject(library, text), text).toBe(subject);
    // Ordinary words that look like numerals: the article "i" (lower case, or after a colon), "e", English "I" opening
    // a sentence, and a count ("2 volte" is twice, not Fisica 2).
    const none = [
      "Fammi flashcard di fisica: i principi della dinamica",
      "fammi flashcard di fisica i principi della dinamica",
      "ripassiamo analisi e i limiti notevoli",
      "analisi matematica i limiti",
      "physics: I need five cards",
      "Physics. I need five cards",
      "ripeti la fisica 2 volte",
      "do physics 2 times",
      "fammi 2 flashcard su analisi",
    ];
    for (const text of none) expect(askedSubject(library, text), text).toBeNull();
    // A list after the subject's word names each subject in it, a lower case "i" included.
    for (const text of ["Analisi I e II", "analisi i e ii", "Analisi matematica I/II", "analisi 1 o 2"])
      expect(guessSubject(library, [], [text]), text).toEqual({ subject: null, candidates: ["Analisi matematica I", "Analisi matematica II"] });
  });

  it("keeps two unrelated subjects named in full as a question, and drops only a name a fuller one contains", () => {
    expect(guessSubject(["Analisi matematica II", "Fisica 1"], [], ["Fammi flashcard di Analisi matematica II e Fisica 1"])).toEqual({
      subject: null,
      candidates: ["Analisi matematica II", "Fisica 1"],
    });
    expect(guessSubject(["Analisi matematica", "Analisi matematica II", "Fisica 1"], [], ["flashcard di Analisi matematica II"])).toEqual({
      subject: "Analisi matematica II",
      by: "asked",
    });
    // The shorter name said on its own as well names that subject too.
    const pair = ["Analisi matematica", "Analisi matematica II", "Fisica 1"];
    expect(guessSubject(pair, [], ["Fammi flashcard sia per Analisi matematica sia per Analisi matematica II"])).toEqual({
      subject: null,
      candidates: ["Analisi matematica", "Analisi matematica II"],
    });
    expect(askedSubject(pair, "Analisi matematica II, e poi ancora Analisi matematica II")).toBe("Analisi matematica II");
    expect(askedSubject(pair, "una mappa di Analisi matematica I e II")).toBe("Analisi matematica II");
    // Said on its own with its numeral written another way, it is named too.
    expect(guessSubject(["Analisi I", "Analisi I avanzata"], [], ["Confronta Analisi 1 e Analisi I avanzata"])).toEqual({
      subject: null,
      candidates: ["Analisi I", "Analisi I avanzata"],
    });
    // Each mention part of another longer subject: the shorter one is not named at all.
    expect(
      guessSubject(["Analisi matematica", "Analisi matematica I", "Analisi matematica II"], [], ["Confronta Analisi matematica I e Analisi matematica II"]),
    ).toEqual({ subject: null, candidates: ["Analisi matematica I", "Analisi matematica II"] });
  });

  it("asks when the question or the tool's words name both subjects of a numbered pair, whatever the passages lean to", () => {
    const tester = ["Analisi Matematica I", "Analisi matematica II", "Fisica 1"];
    const both = ["Analisi Matematica I", "Analisi matematica II"];
    const leanToFirst = votes([["Analisi Matematica I", 4]]);
    // A title that names both, as a model wrote it for "fammi 5 flashcard su analisi": no subject is guessed from it.
    for (const title of ["5 flashcard su Analisi matematica I e II", "Analisi 1 e 2", "analisi I o II", "Analisi matematica I/II"])
      expect(guessSubject(tester, leanToFirst, ["fammi 5 flashcard su analisi", title]), title).toEqual({ subject: null, candidates: both });
    // A word shared by both, with passages that all come from one of them.
    expect(guessSubject(tester, leanToFirst, ["fammi 5 flashcard su analisi"])).toEqual({ subject: null, candidates: both });
    expect(guessSubject(tester, leanToFirst, ["fammi 5 flashcard su analisi", "Analisi"])).toEqual({ subject: null, candidates: both });
    // The question asking for both, in the student's words.
    expect(guessSubject(tester, [], ["flashcard di analisi 1 e 2"])).toEqual({ subject: null, candidates: both });
    // The student's answer names one in full: it wins over a title that still names both.
    expect(guessSubject(tester, leanToFirst, ["Analisi matematica II", "5 flashcard su Analisi matematica I e II"])).toEqual({
      subject: "Analisi matematica II",
      by: "asked",
    });
    // A numeral of a list that is not the subject's leaves it out: "analisi 2 e 3" names only II here.
    expect(guessSubject(tester, [], ["fammi una mappa", "analisi 2 e 3"])).toEqual({ subject: "Analisi matematica II", by: "named" });
  });

  it("asks, naming the subjects in question, when passages tie or a word names several and nothing settles it", () => {
    expect(guessSubject(library, votes([["Fisica 1", 2], ["Chimica generale", 2]]), ["una domanda"])).toEqual({
      subject: null,
      candidates: ["Chimica generale", "Fisica 1"],
    });
    const two = ["Analisi matematica I", "Analisi matematica II", "Fisica 1"];
    expect(guessSubject(two, [], ["flashcard di analisi"])).toEqual({
      subject: null,
      candidates: ["Analisi matematica I", "Analisi matematica II"],
    });
    expect(guessSubject(library, [], ["ciao"])).toEqual({ subject: null, candidates: library });
    expect(guessSubject([], [], ["analisi"])).toEqual({ subject: null, candidates: [] });
  });
});

describe("the subject Pyxis picks from a search", () => {
  it("picks the subject that holds a clear majority of the relevant passages", () => {
    expect(pickSubject(votes([["Fisica 2", 5], ["Analisi 1", 1]]))).toBe("Fisica 2");
    // Two thirds is enough, so 4 against 2 picks.
    expect(pickSubject(votes([["Fisica 2", 4], ["Analisi 1", 2]]))).toBe("Fisica 2");
  });

  it("picks nothing when two subjects are close together", () => {
    expect(pickSubject(votes([["Fisica 2", 3], ["Analisi 1", 2]]))).toBeNull();
    expect(pickSubject(votes([["Fisica 2", 2], ["Analisi 1", 2]]))).toBeNull();
  });

  it("picks nothing when no passage passed the relevance bar, whatever subject the rest belong to", () => {
    expect(pickSubject([])).toBeNull();
    expect(pickSubject(votes([["Fisica 2", 8, false]]))).toBeNull();
    // Passages under the bar do not count towards the share either.
    expect(pickSubject(votes([["Fisica 2", 2], ["Analisi 1", 6, false]]))).toBe("Fisica 2");
  });

  it("picks the only subject of a Library once two passages are relevant, not on one", () => {
    expect(pickSubject(votes([["Fisica 2", 2]]))).toBe("Fisica 2");
    expect(pickSubject(votes([["Fisica 2", 1]]))).toBeNull();
  });

  it("counts files without a subject in the total, so they can keep a subject from the majority", () => {
    expect(pickSubject(votes([[null, 4]]))).toBeNull();
    expect(pickSubject(votes([["Fisica 2", 2], [null, 2]]))).toBeNull();
    expect(pickSubject(votes([["Fisica 2", 4], [null, 1]]))).toBe("Fisica 2");
  });
});

type File = { id: string; subject: string | null; texts: string[]; library?: boolean; title?: string };

/** A workspace with an engine and the given Library files, each with its passages and, when it has one, its subject. */
function library(files: File[]): Database.Database {
  const db = openDatabase(":memory:");
  db.prepare("INSERT INTO feature_engines (feature, selection_json, updated_at) VALUES ('default', ?, 1)").run(
    JSON.stringify({ provider: "claude", model: "claude-sonnet-5" }),
  );
  const subjects = new Map<string, string>();
  for (const file of files) {
    if (file.subject && !subjects.has(file.subject)) {
      const id = `s-${subjects.size + 1}`;
      subjects.set(file.subject, id);
      db.prepare("INSERT INTO subjects (id, name, created_at) VALUES (?, ?, 1)").run(id, file.subject);
    }
    db.prepare(
      "INSERT INTO sources (id, subject_id, kind, title, status, library, created_at, updated_at) VALUES (?, ?, 'text', ?, 'ready', ?, 1, 1)",
    ).run(file.id, file.subject ? subjects.get(file.subject) : null, file.title ?? `File ${file.id}`, file.library === false ? 0 : 1);
    db.prepare("INSERT INTO source_documents (id, source_id, version, tree_json, created_at) VALUES (?, ?, 1, '{}', 1)").run(
      `d-${file.id}`,
      file.id,
    );
    file.texts.forEach((text, index) =>
      db
        .prepare(
          "INSERT INTO passages (id, source_id, document_id, text, section_path, created_at) VALUES (?, ?, ?, ?, ?, 1)",
        )
        .run(`${file.id}-p${index}`, file.id, `d-${file.id}`, text, `§${index + 1}`),
    );
  }
  return db;
}

const physics = [
  "Il campo elettrico di un filo carico si trova con il teorema di Gauss su un cilindro.",
  "Per un filo carico infinito il campo elettrico è radiale e decresce come 1/r.",
  "Il flusso del campo elettrico attraverso il cilindro attorno al filo carico.",
];
const calculus = [
  "Il limite notevole di sin x su x vale uno quando x tende a zero.",
  "Una serie geometrica converge quando la ragione è minore di uno.",
  "La derivata della funzione composta segue la regola della catena.",
];
const filler = ["La fotosintesi avviene nelle foglie.", "Il Rinascimento nasce a Firenze.", "Le maree dipendono dalla Luna."];

/** Asks in the chat, answering with a reply that cites the first passage, and returns what the model was sent. */
async function ask(db: Database.Database, text: string, chatId?: string, fail = false) {
  let prompt = "";
  const result = await askTurn(db, {
    chatId,
    text,
    embed: null,
    python: null,
    run: async (call): Promise<EngineResult> => {
      prompt = call.prompt;
      if (fail) throw new Error("network down");
      return { text: "Ecco [P1].", model: "m", provider: "claude", inputTokens: 1 };
    },
  });
  return { chatId: result.chatId, prompt, reply: readChat(db, result.chatId).at(-1)! };
}

describe("the subject a turn's search settled on, for the chat's tools", () => {
  it("is the one subject of every relevant passage, even one passage, and nothing when they are spread or loose", () => {
    expect(settledSubject(votes([["Analisi 1", 1]]))).toBe("Analisi 1");
    expect(settledSubject(votes([["Analisi 1", 3], ["Storia", 4, false]]))).toBe("Analisi 1");
    expect(settledSubject(votes([["Analisi 1", 3], ["Fisica 2", 1]]))).toBeNull();
    expect(settledSubject(votes([["Analisi 1", 3], [null, 1]]))).toBeNull();
    expect(settledSubject(votes([["Analisi 1", 3, false]]))).toBeNull();
    expect(settledSubject([])).toBeNull();
  });
});

describe("flashcards asked in a chat whose subject Pyxis chooses", () => {
  afterEach(async () => {
    await stopToolServer();
  });

  const card = { front: "Quando converge una serie geometrica?", back: "Quando la ragione è minore di uno in modulo." };
  const askCards = async (db: Database.Database, text: string) => {
    let answer = "";
    const result = await askTurn(db, {
      text,
      embed: null,
      python: null,
      run: async (call): Promise<EngineResult> => {
        const response = await fetch(call.tools!.url, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${call.tools!.token}` },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_flashcards", arguments: { cards: [card] } } }),
        });
        answer = ((await response.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text;
        return { text: "Fatto.", model: "m", provider: "claude", inputTokens: 1 };
      },
    });
    return { chatId: result.chatId, answer };
  };

  it("files them in the subject the turn's search settled on, though one passage is too few to name the chat", async () => {
    const db = library([
      { id: "fis", subject: "Fisica 2", texts: physics },
      { id: "an", subject: "Analisi 1", texts: calculus },
      { id: "other", subject: "Storia", texts: filler },
    ]);
    setTools(chatToolList(db, false));
    const { chatId, answer } = await askCards(db, "Fammi una flashcard sulla serie geometrica e la sua ragione");
    expect(answer).toMatch(/^Created 1 flashcard in the deck of Analisi 1/);
    expect(db.prepare("SELECT s.name FROM cards c JOIN subjects s ON s.id = c.subject_id").pluck().all()).toEqual(["Analisi 1"]);
    // The chat is now where its cards are, as Pyxis's choice, so a later request about them finds them.
    expect(chatSubject(db, chatId)).toBe("Analisi 1");
    expect(chatSubjectBy(db, chatId)).toBe("pyxis");
    db.close();
  });

  it("asks when the request names a word two subjects share, though every relevant passage is in one of them", async () => {
    const db = library([
      { id: "an1", subject: "Analisi matematica I", texts: calculus },
      { id: "an2", subject: "Analisi matematica II", texts: filler },
    ]);
    setTools(chatToolList(db, false));
    const { chatId, answer } = await askCards(db, "Fammi una flashcard di analisi sulla serie geometrica e la sua ragione");
    expect(answer).toContain("naming Analisi matematica I or Analisi matematica II");
    expect(db.prepare("SELECT count(*) FROM cards").pluck().get()).toBe(0);
    expect(chatSubject(db, chatId)).toBeNull();
    db.close();
  });

  it("asks which subject in one question when nothing points to one, naming the subjects there are", async () => {
    const db = library([
      { id: "fis", subject: "Fisica 2", texts: physics },
      { id: "an", subject: "Analisi 1", texts: calculus },
    ]);
    setTools(chatToolList(db, false));
    const { chatId, answer } = await askCards(db, "Fammi delle flashcard sulla ricetta della carbonara");
    expect(answer).toMatch(/Ask the student in one short question which subject/);
    expect(answer).toContain("naming Analisi 1 or Fisica 2");
    expect(answer).not.toMatch(/button/);
    expect(db.prepare("SELECT count(*) FROM cards").pluck().get()).toBe(0);
    expect(chatSubject(db, chatId)).toBeNull();
    // The reply asks instead of answering: it makes no claim that the Library had nothing, though the search found none.
    expect(readChat(db, chatId).at(-1)).toMatchObject({ grounding: null });
    expect(readChat(db, chatId).at(-1)!.searched).toBeUndefined();
    db.close();
  });
});

describe("a chat's subject", () => {
  it("is picked from the whole Library on the first question, and the reply names the subject it used", async () => {
    const db = library([
      { id: "fis", subject: "Fisica 2", texts: physics },
      { id: "an", subject: "Analisi 1", texts: calculus },
      { id: "other", subject: "Storia", texts: filler },
    ]);
    const first = await ask(db, "Campo elettrico di un filo carico");
    expect(chatSubject(db, first.chatId)).toBe("Fisica 2");
    expect(chatSubjectBy(db, first.chatId)).toBe("pyxis");
    expect(first.reply.grounding).toBe("sources");
    expect(first.reply.citations[0]).toMatchObject({ subject: "Fisica 2", sourceTitle: "File fis", attached: false });
    db.close();
  });

  it("stays unset when the passages are spread over two subjects or nothing is relevant, and the reply says it is general", async () => {
    const db = library([
      { id: "fis", subject: "Fisica 2", texts: ["Il limite di una funzione in fisica.", "Il limite e la velocità istantanea."] },
      { id: "an", subject: "Analisi 1", texts: ["Il limite di una funzione in analisi.", "Il limite notevole di una funzione."] },
      { id: "other", subject: "Storia", texts: filler },
    ]);
    const spread = await ask(db, "Limite di una funzione");
    expect(chatSubject(db, spread.chatId)).toBeNull();
    expect(chatSubjectBy(db, spread.chatId)).toBeNull();
    const nothing = await ask(db, "Ricetta della carbonara");
    expect(chatSubject(db, nothing.chatId)).toBeNull();
    expect(nothing.reply.grounding).toBe("general");
    db.close();
  });

  it("stays unset when the answer cites only files of another subject, or of none", async () => {
    const db = library([
      { id: "cir", subject: "Circuiti", texts: ["La costante di tempo di una serie RC.", "Condensatori in serie: la costante equivalente.", "Resistenze in serie e costante di tempo."] },
      { id: "molle", subject: null, texts: ["Molle in serie: la costante equivalente è minore."] },
      { id: "other", subject: "Storia", texts: filler },
    ]);
    const citing = async (title: string) => {
      const result = await askTurn(db, {
        text: "Costante equivalente in serie",
        embed: null,
        python: null,
        run: async (call): Promise<EngineResult> => {
          const label = new RegExp(`(\\[P\\d+\\]) .*"${title}"`).exec(call.prompt)![1];
          return { text: `Ecco ${label}.`, model: "m", provider: "claude", inputTokens: 1 };
        },
      });
      return chatSubject(db, result.chatId);
    };
    expect(await citing("File cir")).toBe("Circuiti");
    expect(await citing("File molle")).toBeNull();
    db.close();
  });

  it("is picked in a Library with one subject, and not from files without a subject", async () => {
    const one = library([{ id: "fis", subject: "Fisica 2", texts: [...physics, ...filler] }]);
    expect(chatSubject(one, (await ask(one, "Campo elettrico di un filo carico")).chatId)).toBe("Fisica 2");
    one.close();
    const loose = library([
      { id: "loose", subject: null, texts: physics },
      { id: "other", subject: "Storia", texts: filler },
    ]);
    const asked = await ask(loose, "Campo elettrico di un filo carico");
    expect(chatSubject(loose, asked.chatId)).toBeNull();
    expect(asked.reply.citations[0]?.subject).toBeNull();
    loose.close();
  });

  it("is searched first on later questions, which widen to the Library and say so when it has nothing", async () => {
    const db = library([
      { id: "fis", subject: "Fisica 2", texts: physics },
      { id: "an", subject: "Analisi 1", texts: calculus },
      { id: "other", subject: "Storia", texts: filler },
    ]);
    const first = await ask(db, "Campo elettrico di un filo carico");
    const inside = await ask(db, "Teorema di Gauss sul cilindro", first.chatId);
    expect(inside.prompt).toContain("Gauss");
    expect(inside.prompt).not.toContain("serie geometrica");
    expect(inside.reply.grounding).toBe("sources");
    const outside = await ask(db, "Serie geometrica che converge", first.chatId);
    expect(outside.prompt).toContain("serie geometrica");
    expect(outside.reply.grounding).toBe("wider");
    expect(outside.reply.citations[0]?.subject).toBe("Analisi 1");
    // Looking wider does not move the chat to the other subject.
    expect(chatSubject(db, first.chatId)).toBe("Fisica 2");
    db.close();
  });

  it("covers an exam's own copies of its files, which stay out of the Library, and takes the exam's subject from them", async () => {
    const db = library([
      { id: "copy", subject: null, texts: physics, library: false },
      { id: "other", subject: "Storia", texts: filler },
    ]);
    db.prepare("INSERT INTO subjects (id, name, created_at) VALUES ('s-fis', 'Fisica 2', 1)").run();
    db.prepare(
      "INSERT INTO plans (id, subject_id, title, status, created_at, updated_at) VALUES ('plan', 's-fis', 'Esame', 'ready', 1, 1)",
    ).run();
    db.prepare("INSERT INTO plan_sources (plan_id, source_id) VALUES ('plan', 'copy')").run();
    const asked = await ask(db, "Campo elettrico di un filo carico");
    expect(asked.prompt).toContain("teorema di Gauss");
    expect(chatSubject(db, asked.chatId)).toBe("Fisica 2");
    db.close();
  });

  // The dev.16 walk: two Analisi in the Library, and the passages on limits and series mostly in Analisi matematica II.
  const twoAnalyses = () =>
    library([
      { id: "an1", subject: "Analisi matematica I", texts: ["Il limite di una funzione in un punto si definisce con epsilon e delta."] },
      {
        id: "an2",
        subject: "Analisi matematica II",
        texts: [
          "Il limite di una funzione di due variabili in un punto.",
          "Il limite di una funzione lungo le rette per l'origine.",
          "Il criterio del rapporto per le serie di funzioni.",
        ],
      },
    ]);

  it("is the one the student names in full, though the passages lean to another, and the turn searches it", async () => {
    const db = twoAnalyses();
    const named = await ask(db, "Migliora la flashcard che ho scritto io su cos'è un limite di una funzione, in Analisi matematica I");
    expect(named.prompt).toContain("Subject: Analisi matematica I.");
    expect(named.prompt).toContain("epsilon e delta");
    expect(named.prompt).not.toContain("due variabili");
    expect(chatSubject(db, named.chatId)).toBe("Analisi matematica I");
    // Pyxis set it from the student's words, so a later name in full still moves it.
    expect(chatSubjectBy(db, named.chatId)).toBe("pyxis");
    // A later question that names none stays in it.
    const later = await ask(db, "Come funziona il criterio del rapporto?", named.chatId);
    expect(later.prompt).toContain("Subject: Analisi matematica I.");
    expect(chatSubject(db, named.chatId)).toBe("Analisi matematica I");
    db.close();
  });

  it("moves to the subject the student gives when the reply asked which one, and the tools of the next turn file there", async () => {
    const db = twoAnalyses();
    setTools(chatToolList(db, false));
    // Pyxis had put the chat in Analisi matematica II from its passages, and the reply asked which subject.
    db.prepare(
      `INSERT INTO chats (id, title, scope_json, subject, created_at, updated_at)
       VALUES ('asked', 'Quiz', '{"sourceIds":[],"subjectBy":"pyxis"}', 'Analisi matematica II', 1, 1)`,
    ).run();
    const answer = await ask(db, "Analisi matematica I", "asked");
    expect(answer.prompt).toContain("Subject: Analisi matematica I.");
    expect(chatSubject(db, "asked")).toBe("Analisi matematica I");
    // The next turn names no subject: what its tools make goes to the one the student gave.
    let told = "";
    await askTurn(db, {
      chatId: "asked",
      text: "Sì, fammi le flashcard",
      embed: null,
      python: null,
      run: async (call): Promise<EngineResult> => {
        const response = await fetch(call.tools!.url, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${call.tools!.token}` },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "create_flashcards", arguments: { cards: [{ front: "Che cos'è un limite?", back: "Il valore a cui tende f." }] } },
          }),
        });
        told = ((await response.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text;
        return { text: "Fatto.", model: "m", provider: "claude", inputTokens: 1 };
      },
    });
    expect(told).toMatch(/^Created 1 flashcard in the deck of Analisi matematica I\./);
    expect(chatSubject(db, "asked")).toBe("Analisi matematica I");
    // A subject the student set from the chip stays, whatever the question names.
    db.prepare(
      `INSERT INTO chats (id, title, scope_json, subject, created_at, updated_at)
       VALUES ('chosen', 'Scelta', '{"sourceIds":[],"subjectBy":"student"}', 'Analisi matematica II', 1, 1)`,
    ).run();
    const kept = await ask(db, "Il limite in Analisi matematica I", "chosen");
    expect(kept.prompt).toContain("Subject: Analisi matematica II.");
    expect(chatSubject(db, "chosen")).toBe("Analisi matematica II");
    await stopToolServer();
    db.close();
  });

  it("follows a subject renamed while the reply is written, whether the student named it or the search picked it", async () => {
    const db = twoAnalyses();
    const idOf = (name: string) => db.prepare("SELECT id FROM subjects WHERE name = ?").pluck().get(name) as string;
    const renaming = (id: string, name: string) => async (): Promise<EngineResult> => {
      renameSubject(db, id, name);
      return { text: "Ecco [P1].", model: "m", provider: "claude", inputTokens: 1 };
    };
    // Named in full in the question.
    const named = await askTurn(db, {
      text: "Cos'è un limite di una funzione, in Analisi matematica I?",
      embed: null,
      python: null,
      run: renaming(idOf("Analisi matematica I"), "Analisi uno"),
    });
    expect(chatSubject(db, named.chatId)).toBe("Analisi uno");
    expect(chatSubjectBy(db, named.chatId)).toBe("pyxis");
    // Picked by the search, from the passages.
    const picked = await askTurn(db, {
      text: "Il limite di una funzione di due variabili lungo le rette per l'origine",
      embed: null,
      python: null,
      run: renaming(idOf("Analisi matematica II"), "Analisi due"),
    });
    expect(chatSubject(db, picked.chatId)).toBe("Analisi due");
    db.close();
  });

  it("set by the student sticks, the whole Library included, and a failed turn changes nothing", async () => {
    const db = library([
      { id: "fis", subject: "Fisica 2", texts: physics },
      { id: "an", subject: "Analisi 1", texts: calculus },
      { id: "other", subject: "Storia", texts: filler },
    ]);
    const failed = await ask(db, "Campo elettrico di un filo carico", undefined, true).catch(() => null);
    expect(failed).toBeNull();
    const first = await ask(db, "Campo elettrico di un filo carico");
    setChatSubject(db, first.chatId, "Analisi 1");
    expect(chatSubjectBy(db, first.chatId)).toBe("student");
    await ask(db, "Campo elettrico di un filo carico", first.chatId);
    expect(chatSubject(db, first.chatId)).toBe("Analisi 1");
    setChatSubject(db, first.chatId, null);
    const whole = await ask(db, "Campo elettrico di un filo carico", first.chatId);
    expect(chatSubject(db, first.chatId)).toBeNull();
    expect(chatSubjectBy(db, first.chatId)).toBe("student");
    expect(whole.reply.grounding).toBe("sources");
    // A turn that fails leaves a chat without a subject as it was.
    const empty = await ask(db, "Ricetta della carbonara");
    await ask(db, "Campo elettrico di un filo carico", empty.chatId, true).catch(() => undefined);
    expect(chatSubject(db, empty.chatId)).toBeNull();
    expect(chatSubjectBy(db, empty.chatId)).toBeNull();
    db.close();
  });

  it("chosen on a new chat's first page goes with the first question, and an older chat's subject counts as the student's", async () => {
    const db = library([
      { id: "fis", subject: "Fisica 2", texts: physics },
      { id: "an", subject: "Analisi 1", texts: calculus },
    ]);
    const result = await askTurn(db, {
      text: "Campo elettrico di un filo carico",
      subject: "Analisi 1",
      embed: null,
      python: null,
      run: async () => ({ text: "Ecco.", model: "m", provider: "claude", inputTokens: 1 }),
    });
    expect(chatSubject(db, result.chatId)).toBe("Analisi 1");
    expect(chatSubjectBy(db, result.chatId)).toBe("student");
    db.prepare("INSERT INTO chats (id, title, scope_json, subject, created_at, updated_at) VALUES ('old', 'Vecchia', '[]', 'Fisica 2', 1, 1)").run();
    expect(chatSubjectBy(db, "old")).toBe("student");
    db.close();
  });

  it("set from the chip replaces sources an older chat picked by hand, and keeps its attachments", async () => {
    const db = library([
      { id: "fis", subject: "Fisica 2", texts: physics },
      { id: "an", subject: "Analisi 1", texts: calculus },
      { id: "att", subject: null, texts: ["Il mio esercizio sul filo carico."], library: false },
    ]);
    db.prepare(
      `INSERT INTO chats (id, title, scope_json, created_at, updated_at) VALUES ('old', 'Vecchia', '["an","att"]', 1, 1)`,
    ).run();
    // Picked by hand: the chat keeps answering from those sources and Pyxis picks nothing.
    const picked = await ask(db, "Campo elettrico di un filo carico", "old");
    expect(picked.prompt).not.toContain("teorema di Gauss");
    expect(chatSubject(db, "old")).toBeNull();
    setChatSubject(db, "old", "Fisica 2");
    const read = db.prepare("SELECT scope_json FROM chats WHERE id = 'old'").get() as { scope_json: string };
    expect(JSON.parse(read.scope_json)).toEqual({ sourceIds: ["att"], subjectBy: "student" });
    expect((await ask(db, "Campo elettrico di un filo carico", "old")).prompt).toContain("teorema di Gauss");
    db.close();
  });

  it("follows a renamed subject: the chip's name changes with it and the next question still searches its files", async () => {
    const db = library([
      { id: "fis", subject: "Fisica 2", texts: physics },
      { id: "an", subject: "Analisi 1", texts: calculus },
    ]);
    const first = await ask(db, "Campo elettrico di un filo carico");
    expect(chatSubject(db, first.chatId)).toBe("Fisica 2");
    // A chat filed before the rename kept the name in another case, as an older version could store it.
    db.prepare("INSERT INTO chats (id, title, scope_json, subject, created_at, updated_at) VALUES ('old', 'Vecchia', '[]', 'fisica 2', 1, 1)").run();
    renameSubject(db, "s-1", "Fisica generale");
    expect(chatSubject(db, first.chatId)).toBe("Fisica generale");
    expect(chatSubject(db, "old")).toBe("Fisica generale");
    expect(chatSubjectBy(db, first.chatId)).toBe("pyxis");
    const again = await ask(db, "Teorema di Gauss sul cilindro", first.chatId);
    expect(again.prompt).toContain("Gauss");
    expect(again.prompt).not.toContain("serie geometrica");
    expect(again.reply.grounding).toBe("sources");
    db.close();
  });

  it("falls back to the whole Library when its subject is deleted, and says nothing false about it", async () => {
    const db = library([
      { id: "fis", subject: "Fisica 2", texts: physics },
      { id: "an", subject: "Analisi 1", texts: calculus },
    ]);
    const first = await ask(db, "Campo elettrico di un filo carico");
    expect(chatSubjectBy(db, first.chatId)).toBe("pyxis");
    db.prepare("INSERT INTO chats (id, title, scope_json, subject, created_at, updated_at) VALUES ('kept', 'Scelta', '{\"sourceIds\":[],\"subjectBy\":\"student\"}', 'Fisica 2', 1, 1)").run();
    removeSubject(db, "s-1");
    for (const id of [first.chatId, "kept"]) {
      expect(chatSubject(db, id)).toBeNull();
      expect(chatSubjectBy(db, id)).toBe("student");
    }
    // The next question searches everything and is not called "wider": there is no subject that had nothing.
    const outside = await ask(db, "Serie geometrica che converge", first.chatId);
    expect(outside.prompt).toContain("serie geometrica");
    expect(outside.reply.grounding).toBe("sources");
    // A chat left on a deleted name by an older version reads the same way.
    db.prepare("INSERT INTO chats (id, title, scope_json, subject, created_at, updated_at) VALUES ('stale', 'Vecchia', '[]', 'Chimica', 1, 1)").run();
    expect(chatSubject(db, "stale")).toBeNull();
    expect(chatSubjectBy(db, "stale")).toBe("student");
    db.close();
  });

  it("refuses a subject that does not exist from the chip, stores the Library's spelling of one that does, and ignores a stale one on a first question", async () => {
    const db = library([{ id: "fis", subject: "Fisica 2", texts: physics }]);
    const first = await ask(db, "Ricetta della carbonara");
    expect(() => setChatSubject(db, first.chatId, "Chimica")).toThrow();
    setChatSubject(db, first.chatId, "fisica 2");
    expect(chatSubject(db, first.chatId)).toBe("Fisica 2");
    const result = await askTurn(db, {
      text: "Campo elettrico di un filo carico",
      subject: "Fisica",
      embed: null,
      python: null,
      run: async () => ({ text: "Ecco [P1].", model: "m", provider: "claude", inputTokens: 1 }),
    });
    // The name was renamed meanwhile: the question goes out as if nothing was chosen, and Pyxis picks.
    expect(chatSubjectBy(db, result.chatId)).not.toBe("student");
    db.close();
  });

  it("records a reply as wider when it cites a hand-picked file from outside the chat's subject, though the search found it without widening", async () => {
    const db = library([
      { id: "fis", subject: "Fisica 2", texts: physics },
      { id: "an", subject: "Analisi 1", texts: calculus },
    ]);
    // An older chat: Fisica 2, plus a file of Analisi 1 the student picked by hand.
    db.prepare(
      `INSERT INTO chats (id, title, scope_json, subject, created_at, updated_at) VALUES ('old', 'Vecchia', '{"sourceIds":["an"],"subjectBy":"student"}', 'Fisica 2', 1, 1)`,
    ).run();
    const outside = await ask(db, "Serie geometrica che converge", "old");
    expect(outside.reply.citations[0]).toMatchObject({ sourceId: "an", subject: "Analisi 1" });
    expect(outside.reply.grounding).toBe("wider");
    const inside = await ask(db, "Teorema di Gauss sul cilindro", "old");
    expect(inside.reply.citations[0]).toMatchObject({ sourceId: "fis" });
    expect(inside.reply.grounding).toBe("sources");
    db.close();
  });

  it("tells an answer with nothing relevant found from one that found passages and cites none, and says where it looked", async () => {
    const db = library([
      { id: "fis", subject: "Fisica 2", texts: physics },
      { id: "an", subject: "Analisi 1", texts: calculus },
    ]);
    const uncited = (db: Database.Database, text: string, chatId?: string) =>
      askTurn(db, {
        chatId,
        text,
        embed: null,
        python: null,
        run: async () => ({ text: "Te lo spiego a parole mie.", model: "m", provider: "claude", inputTokens: 1 }),
      }).then((result) => readChat(db, result.chatId).at(-1)!);
    // The Library has nothing on it.
    const nothing = await uncited(db, "Ricetta della carbonara");
    expect(nothing.grounding).toBe("general");
    expect(nothing.searched).toEqual({ found: false, where: "library" });
    // It has passages, and the answer cites none of them. The note is stored with the reply, so a reload says the same.
    const unused = await uncited(db, "Campo elettrico di un filo carico");
    expect(unused.grounding).toBe("general");
    expect(unused.searched).toEqual({ found: true, where: "library" });
    // A reply that cites a source makes no such note.
    expect((await ask(db, "Campo elettrico di un filo carico")).reply.searched).toBeUndefined();
    // A chat limited to a file picked by hand looked only there, not in the whole Library.
    db.prepare(
      `INSERT INTO chats (id, title, scope_json, created_at, updated_at) VALUES ('old', 'Vecchia', '["an"]', 1, 1)`,
    ).run();
    const files = await uncited(db, "Campo elettrico di un filo carico", "old");
    expect(files.searched).toEqual({ found: false, where: "files" });
    // A chat with a subject widens to the whole Library before it gives up.
    setChatSubject(db, "old", "Analisi 1");
    const wider = await uncited(db, "Ricetta della carbonara", "old");
    expect(wider.searched).toEqual({ found: false, where: "library" });
    db.close();
  });

  it("says nothing was found only when the search could have seen it: words alone can't match another language", async () => {
    const law = "Il calore non passa da solo dal corpo freddo a quello caldo: questo è il secondo principio della termodinamica.";
    const asking = async (texts: string[], text: string) => {
      const db = library([{ id: "term", subject: "Fisica tecnica", texts }, { id: "an", subject: "Analisi 1", texts: calculus }]);
      let prompt = "";
      const { chatId } = await askTurn(db, {
        text,
        subject: "Fisica tecnica",
        embed: null,
        python: null,
        run: async (call) => {
          prompt = call.prompt;
          return { text: "In my own words: it sets a direction for heat.", model: "m", provider: "claude", inputTokens: 1 };
        },
      });
      const reply = readChat(db, chatId).at(-1)!;
      db.close();
      return { prompt, reply };
    };
    // Short material in another language goes to the model whole, so an answer that uses none of it did look.
    const short = await asking([law, "Il rendimento è minore di uno."], "What does the second law say about heat?");
    expect(short.prompt).toContain("Il calore non passa da solo");
    expect(short.prompt).toContain("Il rendimento è minore di uno.");
    expect(short.prompt).not.toContain("limite notevole");
    expect(short.reply).toMatchObject({ grounding: "general", searched: { found: false } });
    // Longer material was not read, and the reply says nothing about what it holds.
    const long = await asking(Array.from({ length: 200 }, () => law), "What does the second law say about heat?");
    expect(long.prompt).not.toContain("Il calore non passa da solo");
    expect(long.reply.grounding).toBe("general");
    expect(long.reply.searched).toBeUndefined();
    // In one language the words were compared, whatever the length.
    const same = await asking(Array.from({ length: 200 }, () => law), "Che cosa sono le placche tettoniche?");
    expect(same.prompt).not.toContain("Il calore non passa da solo");
    expect(same.reply.searched).toEqual({ found: false, where: "library" });
  });

  it("sends short material in another language whole also when only the wider search reaches it", async () => {
    // The chat's subject has notes in the question's language, and nothing in them on the question.
    const db = library([
      { id: "geo", subject: "Geology", texts: ["The glaciers of the last ice age carved the valleys and left the lakes that are there now."] },
      { id: "term", subject: "Fisica tecnica", texts: ["Il calore non passa da solo dal corpo freddo a quello caldo, e questo è il secondo principio."] },
    ]);
    let prompt = "";
    const { chatId } = await askTurn(db, {
      text: "Why does entropy always increase?",
      subject: "Geology",
      embed: null,
      python: null,
      run: async (call) => {
        prompt = call.prompt;
        return { text: "In my own words: disorder is more likely.", model: "m", provider: "claude", inputTokens: 1 };
      },
    });
    expect(prompt).toContain("Il calore non passa da solo");
    expect(readChat(db, chatId).at(-1)!).toMatchObject({ grounding: "general", searched: { found: false, where: "library" } });
    db.close();
  });

  /** What a turn sends, without the search model unless one is given. */
  const sent = async (db: Database.Database, scope: { planId?: string; subject?: string }, text: string, embed: ((text: string) => Float32Array) | null = null) => {
    let prompt = "";
    await askTurn(db, {
      ...scope,
      text,
      embed,
      python: null,
      run: async (call) => {
        prompt = call.prompt;
        return { text: "In my own words.", model: "m", provider: "claude", inputTokens: 1 };
      },
    });
    return prompt;
  };

  it("doesn't send the Library's material in another language to the chat of an exam with no files", async () => {
    const db = library([{ id: "term", subject: "Fisica tecnica", texts: ["Il calore non passa da solo dal corpo freddo a quello caldo, e questo è il secondo principio."] }]);
    db.prepare("INSERT INTO plans (id, title, status, created_at, updated_at) VALUES ('empty', 'Esame', 'ready', 1, 1)").run();
    expect(await sent(db, { planId: "empty" }, "Why does entropy always increase?")).not.toContain("Il calore non passa da solo");
    db.close();
  });

  it("doesn't send material in another language that the search model compared and found far from the question", async () => {
    const db = library([{ id: "term", subject: "Fisica tecnica", texts: ["Il calore non passa da solo dal corpo freddo a quello caldo, e questo è il secondo principio."] }]);
    const axis = (index: number) => Float32Array.from({ length: 384 }, (_, n) => (n === index ? 1 : 0));
    const row = db.prepare("SELECT rowid FROM passages").pluck().get() as number;
    const question = "Who won the world cup in the year of the moon landing?";
    // Not compared yet: the file has no vectors.
    expect(await sent(db, { subject: "Fisica tecnica" }, question, () => axis(0))).toContain("Il calore non passa da solo");
    db.prepare("INSERT INTO passages_vec (passage_rowid, embedding) VALUES (?, ?)").run(BigInt(row), Buffer.from(axis(1).buffer));
    expect(await sent(db, { subject: "Fisica tecnica" }, question, () => axis(0))).not.toContain("Il calore non passa da solo");
    // A passage added since has no vector yet, so the material was compared only in part.
    db.prepare("INSERT INTO passages (id, source_id, document_id, text, section_path, created_at) VALUES ('new', 'term', 'd-term', 'La coppa del mondo fu vinta nel 1970 dal Brasile.', '§2', 1)").run();
    expect(await sent(db, { subject: "Fisica tecnica" }, question, () => axis(0))).toContain("La coppa del mondo fu vinta");
    db.close();
  });

  it("sends all of the short material also when the question has the title of its file", async () => {
    const texts = Array.from({ length: 20 }, (_, n) => `Il calore non passa da solo dal corpo freddo a quello caldo, e questo è il punto numero ${n}.`);
    const db = library([{ id: "term", subject: "Fisica tecnica", title: "Second law", texts }]);
    const prompt = await sent(db, { subject: "Fisica tecnica" }, "What does the second law say about heat?");
    expect(texts.filter((text) => !prompt.includes(text))).toEqual([]);
    db.close();
  });

  it("makes no claim about the Library for a reply that only asks the student something back", async () => {
    const db = library([{ id: "an", subject: "Analisi 1", texts: calculus }]);
    const back = (text: string, reply: string) =>
      askTurn(db, {
        text,
        embed: null,
        python: null,
        run: async () => ({ text: reply, model: "m", provider: "claude", inputTokens: 1 }),
      }).then((result) => readChat(db, result.chatId).at(-1)!);
    // An instruction with no subject matter finds nothing, and the reply asks which topic: nothing was answered.
    const asked = await back("Fammi un quiz di 4 domande", "Certo! Su quale argomento vuoi il quiz: limiti, derivate o serie?");
    expect(asked.grounding).toBeNull();
    expect(asked.searched).toBeUndefined();
    // A real answer from general knowledge still says the Library had nothing on it.
    const answered = await back(
      "Ricetta della carbonara",
      "La carbonara si fa con guanciale, uova, pecorino e pepe. Si cuoce la pasta, si rosola il guanciale e si manteca fuori dal fuoco.",
    );
    expect(answered).toMatchObject({ grounding: "general", searched: { found: false, where: "library" } });
    db.close();
  });
});

describe("a chat about a book without a subject, with another subject in the Library", () => {
  const energy = [
    "Teorema dell'energia cinetica: il lavoro della forza risultante è la variazione di energia cinetica.",
    "Lo spazio di frenata segue dal teorema dell'energia cinetica.",
    "La potenza è il lavoro nell'unità di tempo.",
  ];
  const fields = [
    "Un esempio numerico breve del teorema della funzione implicita.",
    "Il teorema di Fubini: un breve esempio numerico.",
    "Ogni riga della matrice jacobiana: una sola riga per componente.",
    "Una sola riga basta per una funzione scalare.",
    "Formula finale in coordinate polari: solo la formula.",
    "La formula finale del lavoro usa solo il potenziale.",
    "I campi conservativi hanno un potenziale.",
    "Il lavoro dei campi conservativi su una curva chiusa è nullo.",
  ];
  const books = () =>
    library([
      { id: "fis", subject: null, texts: energy },
      { id: "an", subject: "Analisi 2", texts: fields },
    ]);
  const statement = "Enunciato del teorema dell'energia cinetica";

  /** Asks and lets the model call one tool, returning what the tool answered. */
  const askTool = async (db: Database.Database, text: string, name: string, args: unknown, chatId?: string) => {
    let answer = "";
    const result = await askTurn(db, {
      chatId,
      text,
      embed: null,
      python: null,
      run: async (call): Promise<EngineResult> => {
        const response = await fetch(call.tools!.url, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${call.tools!.token}` },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
        });
        answer = ((await response.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text;
        return { text: "Fatto.", model: "m", provider: "claude", inputTokens: 1 };
      },
    });
    return { chatId: result.chatId, answer };
  };
  const withJobs = (db: Database.Database) => {
    const runner = createRunner(db, () => undefined);
    // The build is started and never answered: what it was given to read is what these tests look at.
    registerMapJobs(db, runner, () => new Promise(() => undefined));
    setToolRunner(runner);
    setTools(chatToolList(db, true));
  };
  const mapJobs = (db: Database.Database) =>
    (db.prepare("SELECT params_json FROM jobs WHERE kind = 'map-build'").pluck().all() as string[]).map((row) => {
      const params = JSON.parse(row) as { input: { subjectId: string }; parts: Array<{ passages: Array<{ id: string }> }> };
      return { subject: params.input.subjectId, files: [...new Set(params.parts.flatMap((part) => part.passages.map((one) => one.id.split("-")[0])))] };
    });

  afterEach(async () => {
    setToolRunner(undefined);
    await stopToolServer();
  });

  it("stays on the book when a follow-up names no topic of its own, and searches what the conversation is about", async () => {
    const db = books();
    const { chatId } = await ask(db, statement);
    for (const text of ["Fammi un esempio numerico breve del teorema", "Riassumi in una sola riga", "Dammi solo la formula finale", "Sì, grazie"]) {
      const next = await ask(db, text, chatId);
      expect(next.prompt, text).toContain("energia cinetica: il lavoro");
      expect(next.prompt, text).not.toContain("jacobiana");
      expect(next.reply.citations[0]?.sourceTitle, text).toBe("File fis");
      expect(chatSubject(db, chatId), text).toBeNull();
    }
    db.close();
  });

  it("stays on the file a message brought, when that message named no topic and neither does the next", async () => {
    const db = books();
    const { chatId } = await ask(db, statement);
    // "Riassumi questo", with a file, answered from it.
    const at = Date.now() + 1_000;
    db.prepare("INSERT INTO sources (id, kind, title, library, status, created_at, updated_at) VALUES ('att', 'md', 'Allegato', 0, 'ready', 1, 1)").run();
    db.prepare("INSERT INTO source_documents (id, source_id, version, tree_json, created_at) VALUES ('att-doc', 'att', 1, '{}', 1)").run();
    db.prepare("INSERT INTO passages (id, source_id, document_id, text, created_at) VALUES ('att-1', 'att', 'att-doc', 'La derivata del logaritmo è il reciproco.', 1)").run();
    db.prepare("UPDATE chats SET scope_json = '[\"att\"]' WHERE id = ?").run(chatId);
    db.prepare("INSERT INTO messages (id, chat_id, role, body, created_at) VALUES ('q-att', ?, 'user', 'Riassumi questo', ?)").run(chatId, at);
    db.prepare(
      "INSERT INTO attachments (id, message_id, blob_sha, mime, created_at, name, kind, size, source_id) VALUES ('a-att', 'q-att', 'sha', 'text/markdown', 1, 'Allegato.md', 'document', 1, 'att')",
    ).run();
    db.prepare("INSERT INTO messages (id, chat_id, role, body, created_at) VALUES ('r-att', ?, 'assistant', 'La derivata del logaritmo [P1].', ?)").run(chatId, at + 1);
    db.prepare("INSERT INTO message_passages (message_id, passage_id, label) VALUES ('r-att', 'att-1', 'P1')").run();
    const next = await ask(db, "Riassumi in una sola riga", chatId);
    expect(next.reply.citations.map((cite) => cite.sourceTitle)).toEqual(["Allegato"]);
    db.close();
  });

  it("is not moved to a subject by the first weak match, and follows a real change of topic there and on", async () => {
    const db = books();
    const { chatId } = await ask(db, statement);
    // Words of the question that two passages of the other book share are too little to file the chat under its subject.
    await ask(db, "E se il potenziale raddoppia nel lavoro?", chatId);
    expect(chatSubject(db, chatId)).toBeNull();
    const changed = await ask(db, "Ora parliamo di campi conservativi", chatId);
    expect(changed.prompt).toContain("I campi conservativi hanno un potenziale");
    expect(changed.reply.citations[0]?.subject).toBe("Analisi 2");
    // The next question stays on the new topic, and by now the chat is about that subject.
    const next = await ask(db, "Fammi un esempio breve", chatId);
    expect(next.prompt).toContain("I campi conservativi hanno un potenziale");
    expect(next.prompt).not.toContain("funzione implicita");
    expect(chatSubject(db, chatId)).toBe("Analisi 2");
    db.close();
  });

  it("keeps a chat with a subject on it for a follow-up that only another subject's words match", async () => {
    const db = library([
      { id: "fis", subject: "Fisica 1", texts: energy },
      { id: "an", subject: "Analisi 2", texts: fields },
    ]);
    const { chatId } = await ask(db, statement);
    expect(chatSubject(db, chatId)).toBe("Fisica 1");
    const next = await ask(db, "Riassumi in una sola riga", chatId);
    expect(next.prompt).toContain("energia cinetica");
    expect(next.prompt).not.toContain("jacobiana");
    expect(next.reply.grounding).toBe("sources");
    db.close();
  });

  it("asks which subject a map of the book goes in, never taking the only subject there is, and then maps the book there", async () => {
    const db = books();
    db.prepare("UPDATE sources SET title = 'Fisica 1: meccanica' WHERE id = 'fis'").run();
    withJobs(db);
    // The book's title in the student's words, though none of its passages has them.
    const asked = await askTool(db, "Fammi una mappa del libro Fisica 1: meccanica", "create_map", { topic: "Fisica 1: tutti i capitoli" });
    expect(asked.answer).toMatch(/nothing was created/);
    expect(asked.answer).toContain("Fisica 1: meccanica");
    expect(asked.answer).toContain("naming Analisi 2");
    expect(mapJobs(db)).toEqual([]);
    expect(chatSubject(db, asked.chatId)).toBeNull();
    // The student names a subject: the map goes there, and it is still a map of the book.
    const named = await askTool(db, "Analisi 2", "create_map", { topic: "Energia cinetica e potenza" }, asked.chatId);
    expect(named.answer).toMatch(/started building/);
    expect(named.answer).toContain("Fisica 1: meccanica");
    expect(mapJobs(db)).toEqual([{ subject: "s-1", files: ["fis"] }]);
    db.close();
  });

  it("asks for a map, cards and a quiz on what the chat was about, and files none of them in the other subject", async () => {
    const db = books();
    withJobs(db);
    const { chatId } = await ask(db, statement);
    const map = await askTool(db, "Fammi una mappa su questo argomento", "create_map", { topic: "Teorema dell'energia cinetica" }, chatId);
    const cards = await askTool(db, "Fammi una flashcard", "create_flashcards", { cards: [{ front: "Che cosa dice?", back: "Lavoro uguale variazione." }] }, chatId);
    for (const { answer } of [map, cards]) expect(answer).toMatch(/nothing was created.*Ask the student in one short question which subject/);
    // A quiz is written from an exam's material, so naming a subject would not help: the student hears why.
    const quiz = await askTool(db, "Fammi un quiz", "create_quiz", { topic: "Energia cinetica" }, chatId);
    expect(quiz.answer).toMatch(/File fis.*no quiz was created/);
    expect(db.prepare("SELECT (SELECT count(*) FROM jobs) + (SELECT count(*) FROM cards)").pluck().get()).toBe(0);
    expect(chatSubject(db, chatId)).toBeNull();
    db.close();
  });

  it("still files in a subject that covers the topic, though the loose book mentions one of its words", async () => {
    const db = books();
    withJobs(db);
    const { answer } = await askTool(db, "Fammi una mappa sul potenziale dei campi conservativi", "create_map", { topic: "Lavoro dei campi conservativi" });
    expect(answer).toMatch(/started building/);
    expect(mapJobs(db)).toEqual([{ subject: "s-1", files: ["an"] }]);
    db.close();
  });
});

describe("an exam still being built", () => {
  const building = (state: string) => {
    const db = library([{ id: "cal", subject: "Fisica tecnica", texts: ["La conduzione del calore segue la legge di Fourier.", "La convezione del calore."] }]);
    db.prepare("INSERT INTO plans (id, subject_id, title, status, created_at, updated_at) VALUES ('exam', 's-1', 'Esame di calore', 'building', 1, 1)").run();
    db.prepare("INSERT INTO jobs (id, kind, state, params_json, created_at, updated_at) VALUES ('job', 'plan-build', ?, '{\"planId\":\"exam\"}', 1, 1)").run(state);
    return db;
  };

  it("is in the chat's context block, in a chat of its subject and in one without, until it is ready", async () => {
    const db = building("running");
    const first = await ask(db, "A che punto è il mio esame?");
    expect(first.prompt).toContain("Exam still being built: Esame di calore (Fisica tecnica).");
    const inSubject = await ask(db, "La conduzione del calore, in Fisica tecnica");
    expect(inSubject.prompt).toContain("Exam still being built: Esame di calore (Fisica tecnica).");
    db.prepare("UPDATE plans SET status = 'ready'").run();
    expect((await ask(db, "A che punto è il mio esame?", inSubject.chatId)).prompt).not.toContain("being built");
    db.close();
  });

  it("is said to have stopped when its build failed", async () => {
    const db = building("failed");
    const { prompt } = await ask(db, "A che punto è il mio esame?");
    expect(prompt).toContain("Exam whose building stopped before it was ready: Esame di calore (Fisica tecnica).");
    expect(prompt).not.toContain("still being built");
    db.close();
  });
});

describe("the files a message names", () => {
  const files = [
    { id: "ele", title: "Conduzione elettrica", subject: "Elettrotecnica", texts: ["Corrente."] },
    { id: "cal", title: "Conduzione del calore.docx", subject: "Fisica tecnica", texts: ["Calore."] },
    { id: "ene", title: "Energia", subject: "Fisica tecnica", texts: ["Lavoro."] },
    { id: "cin", title: "Energia cinetica", subject: "Meccanica", texts: ["Velocità."] },
    { id: "a1", title: "Appunti", subject: "Meccanica", texts: ["Uno."] },
    { id: "a2", title: "Appunti", subject: "Fisica tecnica", texts: ["Due."] },
    { id: "mec", title: "Meccanica", subject: "Meccanica", texts: ["Moto."] },
  ];
  const named = (text: string, here: string[] = []) => {
    const db = library(files);
    const { rest, ...found } = namedFiles(db, text, here);
    db.close();
    return { ...Object.fromEntries(Object.entries(found).map(([key, list]) => [key, list.map((file) => file.id).sort()])), rest };
  };

  it("finds a title after a word for a file, between quotes or with its extension, and leaves the rest of the message", () => {
    expect(named("Nel file Conduzione elettrica, cosa si intende per resistenza?")).toEqual({
      files: ["ele"], unclear: [], said: [], rest: "Nel   , cosa si intende per resistenza?",
    });
    for (const text of ["Riassumi «conduzione del calore»", "Riassumi Conduzione del calore.docx", "riassumi il documento sulla conduzione del calore", "dal PDF: Conduzione del calore", "summarize the file called Conduzione del calore"])
      expect(named(text), text).toMatchObject({ files: ["cal"], unclear: [], said: [] });
    expect(named("Confronta i file Conduzione elettrica e Conduzione del calore")).toMatchObject({ files: ["cal", "ele"], unclear: [] });
  });

  it("takes a title that is an ordinary word for the file only when the message says so", () => {
    for (const text of ["Cos'è l'energia?", "Fammi una mappa sull'energia", "Ho un file. Energia: cos'è?", "Fammi flashcard di Meccanica"])
      expect(named(text), text).toMatchObject({ files: [], unclear: [], said: [] });
    expect(named("Cosa dice il file Energia sul lavoro?")).toMatchObject({ files: ["ene"] });
    expect(named("Fammi una mappa di Energia.pdf")).toMatchObject({ files: ["ene"] });
  });

  it("reads a title inside a longer one as the longer one, and a whole title of several words as said", () => {
    expect(named("Nel file Energia cinetica, qual è la formula?")).toMatchObject({ files: ["cin"], said: [] });
    expect(named("Cos'è l'energia cinetica?")).toMatchObject({ files: [], said: ["cin"] });
    expect(named("Nel file Energia e nel file Energia cinetica")).toMatchObject({ files: ["cin", "ene"] });
  });

  it("picks none of the files a name fits, unless the chat's own subject holds one", () => {
    expect(named("Riassumi il file Appunti")).toMatchObject({ files: [], unclear: ["a1", "a2"] });
    expect(named("Riassumi il file Appunti", ["a2", "cal"])).toMatchObject({ files: ["a2"], unclear: [] });
    // A part of a title is enough after "file", and fits every title that has it.
    expect(named("Nel file conduzione, cos'è la resistenza?")).toMatchObject({ files: [], unclear: ["cal", "ele"] });
    expect(named("Nel file sul calore, cos'è la resistenza?")).toMatchObject({ files: ["cal"], unclear: [] });
    // A book spoken of in general names nothing.
    expect(named("Cosa dice il libro di conduzione?")).toMatchObject({ files: [], unclear: [] });
  });
});

describe("a chat about a file", () => {
  const electric = [
    "# Conduzione elettrica",
    "La resistenza di un conduttore è il rapporto tra tensione e corrente.",
    "Effetto Joule: la potenza dissipata cresce con la resistenza.",
    "Semiconduttori e lacune.",
  ];
  const heat = [
    "# Conduzione del calore",
    "La legge di Fourier lega il flusso al gradiente.",
    "La resistenza termica della lastra raddoppia con lo spessore e la potenza si dimezza.",
    "La resistenza di pareti in serie: esempio numerico della potenza e della resistenza.",
    "Raggio critico: la potenza cresce e la resistenza totale scende.",
    "Alette: potenza scambiata e resistenza della base.",
    "Biot: rapporto tra resistenza interna ed esterna, e potenza nel tempo.",
  ];
  const wrapped = ["Riassunto delle formule del calore e della conduzione.", "Il calore nel file delle prove: formule della conduzione.", "Le formule del calore: un sistema di equazioni."];
  const shelf = (subjects = true) =>
    library([
      { id: "ele", title: "Conduzione elettrica", subject: subjects ? "Elettrotecnica" : null, texts: electric },
      { id: "cal", title: "Conduzione del calore", subject: "Fisica tecnica", texts: heat },
      { id: "fis", title: "Fisica 1", subject: "Fisica 1", texts: wrapped },
    ]);
  const M1 = ["Nel file Conduzione elettrica, cosa si intende per resistenza?", "Fammi un esempio numerico breve", "E se raddoppio la resistenza, cosa succede alla potenza?", "Riassumi in una sola riga"];
  /** Asks and lets the model call one tool, returning what the tool answered. */
  const askTool = async (db: Database.Database, text: string, name: string, args: unknown, chatId?: string) => {
    let answer = "";
    const result = await askTurn(db, {
      chatId, text, embed: null, python: null,
      run: async (call): Promise<EngineResult> => {
        const response = await fetch(call.tools!.url, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${call.tools!.token}` },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
        });
        answer = ((await response.json()) as { result: { content: Array<{ text: string }> } }).result.content[0]!.text;
        return { text: "Fatto.", model: "m", provider: "claude", inputTokens: 1 };
      },
    });
    return { chatId: result.chatId, answer };
  };
  const cards = { cards: [{ front: "Che cos'è la resistenza?", back: "Tensione su corrente." }] };
  const cardSubjects = (db: Database.Database) => db.prepare("SELECT DISTINCT s.name FROM cards c JOIN subjects s ON s.id = c.subject_id").pluck().all();
  const withJobs = (db: Database.Database) => {
    const runner = createRunner(db, () => undefined);
    registerMapJobs(db, runner, () => new Promise(() => undefined));
    registerQuizJobs(db, runner, () => new Promise(() => undefined));
    setToolRunner(runner);
    setTools(chatToolList(db, true));
  };
  const mapsRead = (db: Database.Database) =>
    (db.prepare("SELECT params_json FROM jobs WHERE kind = 'map-build'").pluck().all() as string[]).map((row) => {
      const params = JSON.parse(row) as { input: { subjectId: string }; parts: Array<{ passages: Array<{ id: string }> }> };
      const subject = db.prepare("SELECT name FROM subjects WHERE id = ?").pluck().get(params.input.subjectId);
      return { subject, files: [...new Set(params.parts.flatMap((part) => part.passages.map((one) => one.id.split("-")[0])))] };
    });
  const passagesOf = (prompt: string) => prompt.slice(prompt.lastIndexOf("<passages>"), prompt.lastIndexOf("</passages>"));

  afterEach(async () => {
    setToolRunner(undefined);
    await stopToolServer();
  });

  it.each([["with a subject", true], ["without one", false]])("named in its first question, %s, stays on it in follow-ups that use another file's words", async (_, subjects) => {
    const db = shelf(subjects);
    let chatId: string | undefined;
    for (const text of M1) {
      const turn = await ask(db, text, chatId);
      chatId = turn.chatId;
      expect(passagesOf(turn.prompt), text).toContain("Conduzione elettrica");
      expect(passagesOf(turn.prompt), text).not.toContain("Conduzione del calore");
    }
    expect(chatSubject(db, chatId!)).toBe(subjects ? "Elettrotecnica" : null);
    db.close();
  });

  it("makes its map, cards and quiz from that file, in its subject", async () => {
    const db = shelf();
    withJobs(db);
    for (const [plan, subject, file] of [["pe", "s-1", "ele"], ["pc", "s-2", "cal"]] as const) {
      db.prepare("INSERT INTO plans (id, subject_id, title, status, created_at, updated_at) VALUES (?, ?, ?, 'ready', 1, 1)").run(plan, subject, `Esame ${plan}`);
      db.prepare("INSERT INTO topics (id, plan_id, title, position, created_at) VALUES (?, ?, 'Tutto', 0, 1)").run(`t-${plan}`, plan);
      db.prepare("INSERT INTO topic_passages (topic_id, passage_id) SELECT ?, id FROM passages WHERE source_id = ?").run(`t-${plan}`, file);
    }
    let chatId: string | undefined;
    for (const text of M1) chatId = (await ask(db, text, chatId)).chatId;
    expect((await askTool(db, "Fammi una mappa", "create_map", { topic: "Resistenza e potenza" }, chatId)).answer).toMatch(/started building/);
    expect((await askTool(db, "Fammi cinque flashcard", "create_flashcards", cards, chatId)).answer).toMatch(/deck of Elettrotecnica/);
    expect((await askTool(db, "Fammi un quiz di 4 domande", "create_quiz", { topic: "Resistenza e potenza", questions: 4 }, chatId)).answer).toMatch(/in the exam Esame pe/);
    expect(mapsRead(db)).toEqual([{ subject: "Elettrotecnica", files: ["ele"] }]);
    expect(cardSubjects(db)).toEqual(["Elettrotecnica"]);
    db.close();
  });

  it("writes its quiz from that file when the exam studies others too, and makes none when the exam does not study it", async () => {
    const db = shelf();
    withJobs(db);
    db.prepare("INSERT INTO plans (id, subject_id, title, status, created_at, updated_at) VALUES ('pe', 's-1', 'Esame', 'ready', 1, 1)").run();
    db.prepare("INSERT INTO topics (id, plan_id, title, position, created_at) VALUES ('res', 'pe', 'Resistenza', 0, 1)").run();
    const study = db.prepare("INSERT INTO topic_passages (topic_id, passage_id) SELECT 'res', id FROM passages WHERE source_id = ?");
    study.run("cal");
    const { chatId } = await ask(db, M1[0]!);
    const quiz = { topic: "Resistenza", questions: 4 };
    expect((await askTool(db, "Fammi un quiz", "create_quiz", quiz, chatId)).answer).toMatch(/the exam Esame does not study "Conduzione elettrica"\..*no quiz was created/);
    // Of two files it names, the one the exam lacks is said, not left out in silence.
    const both = await ask(db, M1[0]!);
    expect((await askTool(db, "Fammi un quiz sui file Conduzione elettrica e Conduzione del calore", "create_quiz", quiz, both.chatId)).answer).toMatch(
      /the exam Esame does not study "Conduzione elettrica"\..*no quiz was created/,
    );
    study.run("ele");
    expect((await askTool(db, "Fammi un quiz", "create_quiz", quiz, chatId)).answer).toMatch(/in the exam Esame/);
    const saved = JSON.stringify(db.prepare("SELECT * FROM items WHERE kind = 'quiz'").all()) + JSON.stringify(db.prepare("SELECT * FROM jobs").all());
    expect(saved).toContain("tensione e corrente");
    expect(saved).not.toContain("resistenza termica");
    db.close();
  });

  it("stays with the file its answers cite when none was named", async () => {
    const db = shelf();
    withJobs(db);
    const { chatId, reply } = await ask(db, "Cos'è il rapporto tra tensione e corrente?");
    expect(reply.citations[0]?.sourceTitle).toBe("Conduzione elettrica");
    expect(chatSubject(db, chatId)).toBeNull();
    await ask(db, "E se raddoppio la resistenza, cosa succede alla potenza?", chatId);
    await askTool(db, "Fammi una mappa", "create_map", { topic: "Resistenza" }, chatId);
    expect(mapsRead(db)).toEqual([{ subject: "Elettrotecnica", files: ["ele"] }]);
    db.close();
  });

  it("stays with the file when a follow-up only says how long or in what way", async () => {
    const db = library([
      { id: "ele", title: "Conduzione elettrica", subject: "Elettrotecnica", texts: electric },
      { id: "fis", title: "Fisica 1", subject: null, texts: ["In due modi, in dieci righe: la maniera più importante è una lista di cinque forze.", "Riassumilo circa in tre parti principali."] },
    ]);
    const { chatId } = await ask(db, M1[0]!);
    for (const text of ["Riassumi tutto in due righe", "Riassumilo in circa dieci righe", "Fammi una lista dei cinque concetti principali", "Spiegamelo in tre modi"]) {
      const { prompt } = await ask(db, text, chatId);
      expect(prompt, text).toContain('"Conduzione elettrica" (the file this is about)');
      expect(prompt, text).not.toContain("cinque forze");
    }
    db.close();
  });

  it("leaves a file it was never told about for a topic no file holds", async () => {
    const db = shelf();
    const { chatId } = await ask(db, "Cos'è il rapporto tra tensione e corrente?");
    expect((await ask(db, "Fammi un esempio breve", chatId)).prompt).toContain("(the file this is about)");
    expect((await ask(db, "Ricetta della carbonara", chatId)).prompt).not.toContain("(the file this is about)");
    db.close();
  });

  it("follows the student to something else, by its topic or by another file's name", async () => {
    const db = shelf();
    const { chatId } = await ask(db, M1[0]!);
    const topic = await ask(db, "Cosa sono le alette?", chatId);
    expect(topic.prompt).toContain("Alette: potenza scambiata");
    setTools(chatToolList(db, false));
    expect((await askTool(db, "Flashcard sulle alette", "create_flashcards", cards, chatId)).answer).toMatch(/deck of Fisica tecnica.*not on the chat's own subject/);
    const back = await ask(db, "Nel file Conduzione del calore, cos'è il raggio critico?", chatId);
    expect(passagesOf(back.prompt)).toContain("Raggio critico");
    expect(passagesOf(back.prompt)).not.toContain("Effetto Joule");
    expect(chatSubject(db, chatId)).toBe("Fisica tecnica");
    db.close();
  });

  it("answers a request about a named file from all of it, in its subject", async () => {
    const db = shelf();
    setTools(chatToolList(db, false));
    const { chatId, prompt } = await ask(db, "Fammi 15 flashcard dal file Conduzione del calore, con le formule");
    for (const text of heat) expect(prompt).toContain(text);
    for (const text of [...wrapped, ...electric]) expect(prompt).not.toContain(text);
    expect(prompt).toContain('- "Conduzione del calore" (the file this is about): whole');
    expect(chatSubject(db, chatId)).toBe("Fisica tecnica");
    const made = await askTool(db, "Fammi 15 flashcard dal file Conduzione del calore, con le formule", "create_flashcards", cards);
    expect(made.answer).toMatch(/deck of Fisica tecnica/);
    db.close();
  });

  it("gives a request about a long file its sections from the first to the last, and says it is an extract", async () => {
    const texts = Array.from({ length: 60 }, (_, n) => `Sezione ${n + 1}. ${"Il flusso termico attraversa la parete. ".repeat(20)}`);
    const db = library([{ id: "cal", title: "Conduzione del calore", subject: "Fisica tecnica", texts }]);
    const whole = await ask(db, "Riassumi il file Conduzione del calore");
    expect(whole.prompt).toContain("Sezione 1. ");
    expect(whole.prompt).toContain("Sezione 60. ");
    expect(whole.prompt).toMatch(/\(the file this is about\): extract, 24 of its 60 passages/);
    db.close();
  });

  it("reads a long file that only an exam holds", async () => {
    const texts = Array.from({ length: 60 }, (_, n) => `Sezione ${n + 1}. ${"Il flusso termico attraversa la parete. ".repeat(20)}`);
    const db = library([
      { id: "cal", title: "Conduzione del calore", subject: "Fisica tecnica", texts, library: false },
      { id: "fis", title: "Fisica 1", subject: "Fisica 1", texts: wrapped },
    ]);
    withJobs(db);
    db.prepare("INSERT INTO plans (id, subject_id, title, status, created_at, updated_at) VALUES ('pc', 's-1', 'Esame', 'ready', 1, 1)").run();
    db.prepare("INSERT INTO plan_sources (plan_id, source_id, role) VALUES ('pc', 'cal', 'material')").run();
    const { prompt } = await ask(db, "Riassumi il file Conduzione del calore");
    expect(prompt).toMatch(/\(the file this is about\): extract, 24 of its 60 passages/);
    await askTool(db, "Fammi una mappa del file Conduzione del calore", "create_map", { topic: "Conduzione" });
    expect(mapsRead(db)).toEqual([{ subject: "Fisica tecnica", files: ["cal"] }]);
    db.close();
  });

  it("puts in the student's subject what they ask of a file in another one, and maps the file", async () => {
    const db = shelf();
    withJobs(db);
    const { chatId } = await ask(db, "Ciao");
    setChatSubject(db, chatId, "Fisica 1");
    await askTool(db, "Fammi una mappa del file Conduzione del calore", "create_map", { topic: "Conduzione" }, chatId);
    await askTool(db, "Fammi 5 flashcard dal file Conduzione del calore", "create_flashcards", cards, chatId);
    expect(mapsRead(db)).toEqual([{ subject: "Fisica 1", files: ["cal"] }]);
    expect(cardSubjects(db)).toEqual(["Fisica 1"]);
    expect(chatSubject(db, chatId)).toBe("Fisica 1");
    expect(chatSubjectBy(db, chatId)).toBe("student");
    db.close();
  });

  it("goes on with the file a reply picked, and asks no more", async () => {
    const db = library([
      { id: "lun", title: "Formulario lungo", subject: null, texts: electric },
      { id: "bre", title: "Formulario breve", subject: null, texts: heat },
    ]);
    const { chatId, prompt } = await ask(db, "Riassumi il file Formulario");
    expect(prompt).toMatch(/fits more than one file/);
    for (const [text, file] of [
      ["quello lungo", "Formulario lungo"],
      ["Fammi una mappa", "Formulario lungo"],
      ["e quello breve?", "Formulario breve"],
      ["Fammi una mappa", "Formulario breve"],
    ] as const) {
      const { prompt } = await ask(db, text, chatId);
      expect(prompt, text).not.toMatch(/fits more than one file/);
      expect(prompt, text).toContain(`"${file}" (the file this is about)`);
    }
    db.close();
  });

  it("asks which file when the name fits several, makes nothing, and goes on with the one the student says", async () => {
    const db = shelf();
    setTools(chatToolList(db, false));
    const request = "Fammi 5 flashcard dal file Conduzione";
    const { chatId, prompt } = await ask(db, request);
    expect(prompt).toMatch(/fits more than one file[^<]*"Conduzione del calore", in Fisica tecnica[^<]*"Conduzione elettrica", in Elettrotecnica/);
    expect(prompt).not.toContain("[P1]");
    expect((await askTool(db, request, "create_flashcards", cards)).answer).toMatch(/could be any of these.*nothing was created.*exactly as written here/);
    expect(cardSubjects(db)).toEqual([]);
    const picked = await askTool(db, "quello sul calore", "create_flashcards", cards, chatId);
    expect(picked.answer).toMatch(/deck of Fisica tecnica/);
    // An answer that picks none leaves the question open, whatever file the chat was about before.
    const unsure = await ask(db, "Nel file Fisica 1, cos'è il calore?");
    await ask(db, request, unsure.chatId);
    expect((await ask(db, "Non so, quali sono?", unsure.chatId)).prompt).toMatch(/fits more than one file/);
    expect((await askTool(db, "quello elettrico", "create_flashcards", cards, unsure.chatId)).answer).toMatch(/deck of Elettrotecnica/);
    db.exec("DELETE FROM cards");
    // The answer need not have the title's own form of the word.
    const other = await ask(db, request);
    expect((await askTool(db, "quello elettrico", "create_flashcards", cards, other.chatId)).answer).toMatch(/deck of Elettrotecnica/);
    db.close();
  });

  it("files a request on a topic that is a file's title in that file's subject, though another has more passages on it", async () => {
    const db = shelf();
    setTools(chatToolList(db, false));
    await askTool(db, "Fammi una flashcard sulla conduzione elettrica: resistenza e potenza", "create_flashcards", cards);
    expect(cardSubjects(db)).toEqual(["Elettrotecnica"]);
    db.close();
  });
});
