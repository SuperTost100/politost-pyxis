import { describe, expect, it } from "vitest";
import { openDatabase } from "../db/connection";
import { MAP_READ, SUBJECT_MAP, spread, subjectPassages } from "./subject-sources";
import { prepareMaps } from "./generate";

/** A subject's material and, around it, the sources a whole-subject map must leave out. */
function seed() {
  const db = openDatabase(":memory:");
  db.exec(`
    INSERT INTO subjects(id,name,position,created_at) VALUES('phys','Fisica I',0,1),('chem','Chimica',1,1);
    INSERT INTO sources(id,subject_id,kind,title,status,library,created_at,updated_at) VALUES
      ('book','phys','pdf','Mazzoldi','ready',1,1,1),
      ('slides','phys','pptx','Slide del corso','ready',1,1,1),
      ('gone','phys','pdf','Spostato','ready',1,1,1),
      ('attached','phys','pdf','Allegato chat','ready',0,1,1),
      ('paper','phys','pdf','Tema febbraio','ready',1,1,1),
      ('pending','phys','pdf','In lettura','added',1,1,1),
      ('other','chem','pdf','Atkins','ready',1,1,1);
    INSERT INTO plans(id,subject_id,title,status,created_at,updated_at) VALUES('p','phys','Fisica','ready',1,1);
    INSERT INTO plan_sources(plan_id,source_id,role) VALUES('p','book','material'),('p','paper','past_paper');
    INSERT INTO linked_folders(id,path,mode,created_at) VALUES('f','/study','root',1);
    INSERT INTO linked_files(folder_id,rel_path,subfolder,source_id,size,mtime_ms,missing_at) VALUES
      ('f','Fisica/slide.pptx','Fisica','slides',1,1,NULL),
      ('f','Fisica/spostato.pdf','Fisica','gone',1,1,5);
  `);
  const insert = db.prepare(
    "INSERT INTO passages(id,source_id,version,text,section_path,created_at) VALUES(?,?,?,?,?,1)",
  );
  // The book's first version, replaced by a second with 3 chapters of 12 passages each.
  insert.run("book-old", "book", 1, "vecchio", "Capitolo 0");
  for (let chapter = 1; chapter <= 3; chapter += 1)
    for (let n = 0; n < 12; n += 1)
      insert.run(`book-${chapter}-${n}`, "book", 2, `${"x".repeat(1000)} ${chapter}.${n}`, `Capitolo ${chapter}`);
  insert.run("slides-1", "slides", 1, "Slide uno", null);
  for (const source of ["gone", "attached", "paper", "pending", "other"])
    insert.run(`${source}-1`, source, 1, "fuori", "Sezione");
  return db;
}

describe("subjectPassages", () => {
  it("reads the subject's current material and leaves out hidden, missing, past-paper and unread sources", () => {
    const db = seed();
    const picked = subjectPassages(db, "phys");
    expect(picked).toHaveLength(SUBJECT_MAP.passages);
    const ids = picked.map((passage) => passage.id);
    expect(new Set(ids.map((id) => id.split("-")[0]))).toEqual(new Set(["book", "slides"]));
    expect(ids).not.toContain("book-old");
    // Every section's first passage is there, in the order of the sources and their passages.
    expect(ids).toEqual(expect.arrayContaining(["book-1-0", "book-2-0", "book-3-0", "slides-1"]));
    expect(ids.slice(0, 2)).toEqual(["book-1-0", "book-1-1"]);
    expect(ids.at(-1)).toBe("slides-1");
    expect(picked.every((passage) => passage.text.length <= SUBJECT_MAP.chars)).toBe(true);
    expect(picked[0]!.section).toBe("Mazzoldi › Capitolo 1");
    expect(picked.at(-1)!.section).toBe("Slide del corso");
    expect(subjectPassages(db, "chem").map((passage) => passage.id)).toEqual(["other-1"]);
  });

  it("takes sections evenly from the first to the last when a subject has more than fit", () => {
    const db = seed();
    db.exec("DELETE FROM passages WHERE source_id = 'book'");
    const insert = db.prepare(
      "INSERT INTO passages(id,source_id,version,text,section_path,created_at) VALUES(?,'book',1,'testo',?,1)",
    );
    for (let n = 0; n < 60; n += 1) insert.run(`s${n}`, `Sezione ${n}`);
    const ids = subjectPassages(db, "phys").map((passage) => passage.id);
    expect(ids).toHaveLength(24);
    expect(ids[0]).toBe("s0");
    expect(ids).toContain("s29");
    // The last section is the slides' only one, and it is still read.
    expect(ids.at(-1)).toBe("slides-1");
  });

  it("reads the study material of the subject's exams, even without a subject of its own or as a past paper elsewhere", () => {
    const db = seed();
    db.exec(`
      INSERT INTO sources(id,subject_id,kind,title,status,library,created_at,updated_at) VALUES
        ('notes',NULL,'pdf','Appunti','ready',1,1,1),
        ('elsewhere',NULL,'pdf','Altro corso','ready',1,1,1);
      INSERT INTO plans(id,subject_id,title,status,created_at,updated_at) VALUES('q','chem','Chimica','ready',1,1);
      INSERT INTO plan_sources(plan_id,source_id,role) VALUES('p','notes','material'),('q','paper','material'),('q','notes','past_paper');
    `);
    const insert = db.prepare(
      "INSERT INTO passages(id,source_id,version,text,section_path,created_at) VALUES(?,?,1,'testo',NULL,1)",
    );
    insert.run("notes-1", "notes");
    insert.run("elsewhere-1", "elsewhere");
    const ids = subjectPassages(db, "phys").map((passage) => passage.id);
    expect(ids).toContain("notes-1");
    expect(ids).not.toContain("elsewhere-1");
    // Chimica studies from the past paper of Fisica I's exam, and has Fisica I's notes as its own past paper.
    expect(subjectPassages(db, "chem").map((passage) => passage.id)).toEqual(["other-1", "paper-1"]);
  });

  it("spreads a list evenly from its first item to its last, or keeps it whole", () => {
    expect(spread([1, 2, 3], 5)).toEqual([1, 2, 3]);
    expect(spread([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 4)).toEqual([0, 3, 6, 9]);
    expect(spread([4, 5, 6], 1)).toEqual([4]);
    expect(spread([1, 2], 0)).toEqual([]);
  });
});

describe("subjectPassages for a map on one topic", () => {
  /** A subject of 50 sections, one passage each; only the second is about friction. */
  function sections() {
    const db = openDatabase(":memory:");
    db.exec(`
      INSERT INTO subjects(id,name,position,created_at) VALUES('phys','Fisica I',0,1);
      INSERT INTO sources(id,subject_id,kind,title,status,library,created_at,updated_at) VALUES('book','phys','pdf','Mazzoldi','ready',1,1,1);
    `);
    const insert = db.prepare("INSERT INTO passages(id,source_id,version,text,section_path,created_at) VALUES(?,?,1,?,?,1)");
    for (let n = 0; n < 50; n += 1)
      insert.run(`s${n}`, "book", n === 1 ? "La forza d'attrito si oppone allo strisciamento delle superfici." : `Argomento numero ${n}.`, `Sezione ${n}`);
    return db;
  }

  it("sends the part of a passage where the topic is named, when that part lies past the opening excerpt", () => {
    const db = sections();
    // Passages are written once, as the full-text index expects: the first section's is replaced whole.
    db.prepare("DELETE FROM passages WHERE id = 's0'").run();
    db.prepare("INSERT INTO passages(id,source_id,version,text,section_path,created_at) VALUES('s0','book',1,?,'Sezione 0',1)").run(
      `${"Premessa generale sul moto. ".repeat(40)}Qui si spiega l'attrito radente tra le superfici.`,
    );
    const opening = subjectPassages(db, "phys").find((passage) => passage.id === "s0");
    // Without words the passage opens as before, and its explanation of friction is cut off.
    expect(opening?.text).not.toContain("attrito");
    const focused = subjectPassages(db, "phys", "attrito").find((passage) => passage.id === "s0")!;
    expect(focused.text).toContain("Qui si spiega l'attrito radente tra le superfici.");
    expect(focused.text.length).toBeLessThanOrEqual(SUBJECT_MAP.chars + 1);
    db.close();
  });

  it("takes the passages on the topic before the even sample, which can miss the topic's only section", () => {
    const db = sections();
    // The whole-subject sample of 24 out of 50 skips the second section.
    expect(subjectPassages(db, "phys").map((passage) => passage.id)).not.toContain("s1");
    const focused = subjectPassages(db, "phys", "L'attrito").map((passage) => passage.id);
    expect(focused).toContain("s1");
    expect(focused).toHaveLength(SUBJECT_MAP.passages);
    // Words found nowhere leave the sample as it is.
    expect(subjectPassages(db, "phys", "termodinamica")).toEqual(subjectPassages(db, "phys"));
    // A map asked for in words, from the chat or from Mappe, reads them.
    db.prepare("INSERT INTO feature_engines (feature, selection_json, updated_at) VALUES ('default', ?, 1)").run(
      JSON.stringify({ provider: "claude", model: "claude-sonnet-5" }),
    );
    expect(prepareMaps(db, { subjectId: "phys" }, "L'attrito").parts[0]!.passages.map((passage) => passage.id)).toContain("s1");
    db.close();
  });
});

describe("the passages a map reads", () => {
  /** A subject with one file of these passages, each in a section of its own, and a signed-in map tool. */
  function file(texts: string[]) {
    const db = openDatabase(":memory:");
    db.exec(`
      INSERT INTO subjects(id,name,position,created_at) VALUES('phys','Fisica tecnica',0,1);
      INSERT INTO sources(id,subject_id,kind,title,status,library,created_at,updated_at) VALUES('book','phys','pdf','Termodinamica','ready',1,1,1);
    `);
    const insert = db.prepare("INSERT INTO passages(id,source_id,version,text,section_path,created_at) VALUES(?,?,1,?,?,1)");
    texts.forEach((text, n) => insert.run(`s${n}`, "book", text, `p. ${n + 1}`));
    db.prepare("INSERT INTO feature_engines (feature, selection_json, updated_at) VALUES ('default', ?, 1)").run(
      JSON.stringify({ provider: "claude", model: "claude-sonnet-5" }),
    );
    return db;
  }
  const size = (passages: { text: string }[]) => passages.reduce((sum, passage) => sum + passage.text.length, 0);

  it("are a chapter's whole text, so a section that starts late in a passage reaches the map", () => {
    const page = `Trasformazioni dei gas. ${"Esempio svolto passo per passo. ".repeat(35)}4.6 Il secondo principio. Enunciati di Kelvin-Planck e di Clausius.`;
    const db = file(Array.from({ length: 30 }, (_, n) => `${page} ${n}`));
    for (const request of [undefined, "Termodinamica dei gas (capitolo 4)"]) {
      const read = prepareMaps(db, { subjectId: "phys" }, request).parts[0]!.passages;
      expect(read.map((passage) => passage.text)).toEqual(Array.from({ length: 30 }, (_, n) => `${page} ${n}`));
    }
    // The flashcards and a chat about a file go on choosing from the openings of at most 24.
    expect(subjectPassages(db, "phys")).toHaveLength(SUBJECT_MAP.passages);
    db.close();
  });

  it("stay within one call when the material is longer, spread from the first section to the last", () => {
    // A few passages are much longer than the rest, as a table or a code listing is.
    const db = file(Array.from({ length: 120 }, (_, n) => `${n} ${"x".repeat(n % 10 === 0 ? 5000 : 900)}`));
    const read = prepareMaps(db, { subjectId: "phys" }).parts[0]!.passages;
    expect(size(read)).toBeLessThanOrEqual(MAP_READ.chars);
    expect(size(read)).toBeGreaterThan(MAP_READ.chars * 0.8);
    expect([read[0]!.id, read.at(-1)!.id]).toEqual(["s0", "s119"]);
    db.close();
  });

  it("count letters outside the basic plane, as in formulas, by the room they take in the call", () => {
    const db = file(Array.from({ length: 60 }, () => "𝑥".repeat(500)));
    expect(size(prepareMaps(db, { subjectId: "phys" }).parts[0]!.passages)).toBeLessThanOrEqual(MAP_READ.chars);
    db.close();
  });

  it("stay within one call when a long passage is cut around the topic asked for", () => {
    const db = file([`${"x ".repeat(24_400)}L'attrito radente si oppone al moto.`]);
    const read = prepareMaps(db, { subjectId: "phys" }, "L'attrito").parts[0]!.passages;
    expect(read[0]!.text).toContain("L'attrito radente si oppone al moto.");
    expect(size(read)).toBeLessThanOrEqual(MAP_READ.chars);
    db.close();
  });

  it("are all of those on the topic asked for when they fit, however long the others are", () => {
    const db = file(Array.from({ length: 104 }, (_, n) => (n % 4 === 1 && n < 96 ? `L'attrito, caso ${n}.` : `${n} ${"x".repeat(3990)}`)));
    const read = prepareMaps(db, { subjectId: "phys" }, "L'attrito").parts[0]!.passages;
    expect(read.filter((passage) => passage.text.startsWith("L'attrito"))).toHaveLength(24);
    expect(size(read)).toBeLessThanOrEqual(MAP_READ.chars);
    expect(size(read)).toBeGreaterThan(MAP_READ.chars * 0.8);
    db.close();
  });

  it("are not more than a map can cite when each is a short slide", () => {
    const db = file(Array.from({ length: 300 }, (_, n) => `Slide ${n}.`));
    expect(prepareMaps(db, { subjectId: "phys" }).parts[0]!.passages).toHaveLength(MAP_READ.passages);
    db.close();
  });
});
