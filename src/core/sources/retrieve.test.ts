import { describe, expect, it } from "vitest";
import { openDatabase } from "../db/connection";
import { uuidv7 } from "../../shared/ids";
import { fuseRanks, inOtherLanguage, retrieve } from "./retrieve";

function passage(
  db: ReturnType<typeof openDatabase>,
  text: string,
  vector?: Float32Array,
) {
  const id = uuidv7();
  db.prepare(
    `INSERT INTO passages (id, text, created_at) VALUES (?, ?, ?)`,
  ).run(id, text, 1);
  if (vector) {
    const row = db
      .prepare(`SELECT rowid AS n FROM passages WHERE id = ?`)
      .get(id) as {
      n: number;
    };
    db.prepare(
      `INSERT INTO passages_vec (passage_rowid, embedding) VALUES (?, ?)`,
    ).run(BigInt(row.n), Buffer.from(vector.buffer));
  }
  return id;
}

function unit(index: number): Float32Array {
  const vector = new Float32Array(384);
  vector[index] = 1;
  return vector;
}

describe("retrieve", () => {
  it("fuses two ranked lists", () => {
    expect(
      fuseRanks([
        ["a", "b"],
        ["b", "c"],
      ]),
    ).toEqual(["b", "a", "c"]);
  });

  it("searches with FTS when no embedding model is passed", () => {
    const db = openDatabase(":memory:");
    const id = passage(db, "la velocità è la derivata dello spazio");
    passage(db, "il calore aumenta l energia interna");
    const found = retrieve(db, "velocità");
    expect(found.usedVectors).toBe(false);
    expect(found.covered).toBe(true);
    expect(found.hits[0]?.id).toBe(id);
    expect(retrieve(db, "fotosintesi delle banane").covered).toBe(false);
    expect(retrieve(db, "definizione della velocità").hits[0]?.id).toBe(id);
  });

  it("leaves out passages of an import that stopped", () => {
    const db = openDatabase(":memory:");
    for (const status of ["ready", "cancelled", "failed", "interrupted"]) {
      db.prepare(
        "INSERT INTO sources (id, kind, title, status, library, created_at, updated_at) VALUES (?, 'excerpt', ?, ?, 1, 1, 1)",
      ).run(status, status, status);
      db.prepare(
        "INSERT INTO source_documents (id, source_id, version, tree_json, created_at) VALUES (?, ?, 1, '{}', 1)",
      ).run(`d-${status}`, status);
      db.prepare(
        "INSERT INTO passages (id, source_id, document_id, text, created_at) VALUES (?, ?, ?, 'la velocità è la derivata dello spazio', 1)",
      ).run(`p-${status}`, status, `d-${status}`);
    }
    expect(retrieve(db, "velocità").hits.map((hit) => hit.id)).toEqual([
      "p-ready",
    ]);
  });

  it("finds a nearby passage when the embedding model is present", () => {
    const db = openDatabase(":memory:");
    passage(db, "la velocità è la derivata dello spazio", unit(0));
    const near = passage(db, "il calore aumenta l energia interna", unit(1));
    const found = retrieve(db, "quanto calore", {
      embed: () => unit(1),
    });
    expect(found.usedVectors).toBe(true);
    expect(found.covered).toBe(true);
    expect(found.hits.some((hit) => hit.id === near)).toBe(true);
  });

  it("counts a vector hit as relevant only within the distance asked for", () => {
    const db = openDatabase(":memory:");
    // At L2 distance 0.55 from the query: near enough by default (0.6), not under a stricter 0.5.
    const angled = new Float32Array(384);
    angled[0] = 1 - 0.55 ** 2 / 2;
    angled[1] = Math.sqrt(1 - angled[0] ** 2);
    const id = passage(db, "il calore aumenta l energia interna", angled);
    const ask = (nearDistance?: number) =>
      retrieve(db, "fotosintesi", { embed: () => unit(0), ...(nearDistance ? { nearDistance } : {}) });
    expect(ask().relevant).toEqual([id]);
    expect(ask(0.5).relevant).toEqual([]);
    // It still ranks: only the bar for relevance moved.
    expect(ask(0.5).hits.map((hit) => hit.id)).toEqual([id]);
  });

  it("reports no coverage when both scores are weak", () => {
    const db = openDatabase(":memory:");
    passage(db, "la velocità è la derivata dello spazio", unit(0));
    const found = retrieve(db, "fotosintesi", { embed: () => unit(3) });
    expect(found.covered).toBe(false);
    expect(found.hits).toHaveLength(0);
  });

  it("SRC-23 calls a question covered by the vectors only up to the coverage bound, not up to the candidate bound", () => {
    // Unit vectors at an L2 distance d from unit(0): cos = 1 - d^2 / 2.
    const at = (d: number) => {
      const vector = new Float32Array(384);
      vector[0] = 1 - (d * d) / 2;
      vector[1] = Math.sqrt(1 - vector[0] ** 2);
      return vector;
    };
    const db = openDatabase(":memory:");
    const id = passage(db, "la velocità è la derivata dello spazio", unit(0));
    const near = retrieve(db, "fotosintesi", { embed: () => at(0.55) });
    expect(near.covered).toBe(true);
    const between = retrieve(db, "fotosintesi", { embed: () => at(0.7) });
    // Still a candidate for the fused ranking, but not enough to say the material answers the question.
    expect(between.usedVectors).toBe(true);
    expect(between.hits.map((hit) => hit.id)).toEqual([id]);
    expect(between.covered).toBe(false);
    // Compared, and too far to be a candidate.
    expect(retrieve(db, "fotosintesi", { embed: () => at(0.85) })).toMatchObject({ usedVectors: true, hits: [], covered: false });
  });

  it("SRC-21 scopes before KNN ranking even when 30 other vectors are nearer", () => {
    const db = openDatabase(":memory:");
    db.exec(`INSERT INTO sources (id, kind, title, created_at, updated_at) VALUES ('s1', 'text', 'Physics', 1, 1);
      INSERT INTO source_documents (id, source_id, version, tree_json, created_at) VALUES ('d1', 's1', 1, '{}', 1)`);
    for (let n = 0; n < 35; n++) passage(db, `outside ${n}`, unit(0));
    const id = passage(db, "scoped physics", unit(0));
    db.prepare(
      `UPDATE passages SET source_id = 's1', document_id = 'd1' WHERE id = ?`,
    ).run(id);
    const found = retrieve(db, "no lexical match", {
      sourceIds: ["s1"],
      embed: () => unit(0),
    });
    expect(found.hits.map((hit) => hit.id)).toEqual([id]);
    db.close();
  });
});

it("unscoped retrieval excludes chat-only documents, including vector results", () => {
  const db = openDatabase(":memory:");
  try {
    db.exec(`INSERT INTO sources (id,kind,title,library,created_at,updated_at) VALUES ('private','txt','Private chat',0,1,1);
      INSERT INTO source_documents (id,source_id,version,tree_json,created_at) VALUES ('private-doc','private',1,'{}',1)`);
    const id = passage(db, "confidential velocità", unit(0));
    db.prepare(
      "UPDATE passages SET source_id='private', document_id='private-doc' WHERE id=?",
    ).run(id);
    expect(retrieve(db, "velocità", { embed: () => unit(0) })).toMatchObject({
      covered: false,
      hits: [],
    });
    expect(
      retrieve(db, "velocità", {
        sourceIds: ["private"],
        embed: () => unit(0),
      }).hits.map((hit) => hit.id),
    ).toEqual([id]);
  } finally {
    db.close();
  }
});

it("one incidental keyword does not cover an unrelated multi-topic question", () => {
  const db = openDatabase(":memory:");
  try {
    passage(db, "Il vettore posizione descrive il punto.");
    expect(retrieve(db, "vettore fotosintesi banane clorofilla").covered).toBe(
      false,
    );
    expect(retrieve(db, "definizione del vettore").covered).toBe(true);
  } finally {
    db.close();
  }
});

describe("a question in another language than the material", () => {
  const question = "What does the second law say about heat?";
  const italian = "Il calore non passa da solo dal corpo freddo a quello caldo, e questo è il secondo principio.";
  const english = "The glaciers of the last ice age carved the valleys and left the lakes that are there now.";
  /** A unit vector at L2 distance d from unit(0), which is every question's vector here. */
  const at = (d: number) => {
    const vector = new Float32Array(384);
    vector[0] = 1 - (d * d) / 2;
    vector[1] = Math.sqrt(1 - vector[0] ** 2);
    return vector;
  };
  const embed = () => unit(0);

  it("counts a passage in the other language as on topic a little farther than one in the question's own", () => {
    const db = openDatabase(":memory:");
    const other = passage(db, italian, at(0.63));
    const same = passage(db, english, at(0.63));
    const found = retrieve(db, question, { embed });
    expect(found.relevant).toEqual([other]);
    expect(found.covered).toBe(true);
    // The same distance is not enough between two texts in one language, whichever it is.
    const asked = retrieve(db, "Che cosa dicono gli appunti della fotosintesi?", { embed });
    expect(asked.relevant).toEqual([same]);
    db.close();
  });

  it("doesn't lose a passage near enough to rank to the other language's that are too far to", () => {
    const db = openDatabase(":memory:");
    const same = passage(db, english, at(0.79));
    for (let n = 0; n < 30; n++) passage(db, italian, at(0.81));
    expect(retrieve(db, question, { embed }).hits.map((hit) => hit.id)).toEqual([same]);
    db.close();
  });

  it("still calls a passage in the other language off topic when it is far", () => {
    const db = openDatabase(":memory:");
    passage(db, italian, at(0.66));
    expect(retrieve(db, question, { embed })).toMatchObject({ covered: false, relevant: [] });
    db.close();
  });

  it("is not crowded out by many passages in the question's language that are a little nearer", () => {
    const db = openDatabase(":memory:");
    for (let n = 0; n < 40; n++) passage(db, english, at(0.6));
    const id = passage(db, italian, at(0.61));
    expect(retrieve(db, question, { embed }).hits[0]?.id).toBe(id);
    db.close();
  });

  it("is told apart from a search that saw the material, and gets short material whole", () => {
    const db = openDatabase(":memory:");
    const ids = [passage(db, italian), passage(db, "Il rendimento di una macchina è minore di uno, perché una parte del calore va alla sorgente fredda.")];
    const everywhere = { sourceIds: [], withLibrary: true, most: 1_000 };
    expect(inOtherLanguage(db, question, everywhere)?.whole.map((hit) => hit.id).sort()).toEqual([...ids].sort());
    // Too long to send whole: the material is there, and nothing is known of what it says.
    expect(inOtherLanguage(db, question, { ...everywhere, most: 50 })).toEqual({ whole: [] });
    // Counted as the text a call is made of, where a letter outside the basic plane takes two places.
    const formula = openDatabase(":memory:");
    passage(formula, `${italian} ${"𝑥".repeat(600)}`);
    expect(inOtherLanguage(formula, question, everywhere)).toEqual({ whole: [] });
    formula.close();
    // The words of a question in the same language were compared, and so nothing was missed.
    expect(inOtherLanguage(db, "Che cosa dice il secondo principio sul calore?", everywhere)).toBeNull();
    // A term alone shows no language.
    expect(inOtherLanguage(db, "Entropia", everywhere)).toBeNull();
    db.close();
  });
});
