import { existsSync, readFileSync } from "node:fs";
import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../db/connection";
import { addSmartbookVersion, chapterPassages, importSmartbook, isKnownSpec, NEWEST_SPEC, parsedChapter, parseSmartbook, passagePlaces, passagesAround, smartbookMeta, sourcePassages, storeSmartbook } from "./smartbook";
import { parseMarkdown } from "../../shared/markdown-tree";
import { uuidv7 } from "../../shared/ids";
import { retrieve } from "./retrieve";

const book = "/Users/tost1/Documents/Personal/Vibecode/PoliTost/books/ptt-fisica1.ptsb";

function pack(files: Record<string, string>): Uint8Array {
  return zipSync(
    Object.fromEntries(Object.entries(files).map(([name, text]) => [name, strToU8(text)])),
  );
}

describe("importSmartbook", () => {
  it("stores a chapter paragraph and an exercise", () => {
    const db = openDatabase(":memory:");
    const imported = importSmartbook(
      db,
      pack({
        "smartbook.json": JSON.stringify({
          id: "demo",
          title: "Demo",
          access: "public",
          chapters: [{ id: "c1", number: 1, title: "Moti", file: "01.md" }],
        }),
        "chapters/01.md":
          "## p1 | Energia\nIl vettore posizione descrive il punto.\n\n:::formula{id=\"1.1\" label=\"lavoro\"}\n$$\nW = F \\\\cdot s\n$$\n:::\n",
        "esercizi.md":
          ':::exercise{id="e1" chapter="1"}\nQuanto vale?\n:::solution\nDue.\n:::\n:::\n',
      }),
    );
    expect(imported.passages).toBe(1);
    expect(imported.exercises).toBe(1);
    const hit = db
      .prepare(
        `SELECT p.text, p.locator_json FROM passages_fts
         JOIN passages p ON p.rowid = passages_fts.rowid
         WHERE passages_fts MATCH 'vettore'`,
      )
      .get() as { text: string; locator_json: string };
    expect(hit.text).toContain("vettore");
    expect(hit.text.startsWith("Energia\nEnergia")).toBe(false);
    expect(hit.text).toContain("W = F");
    expect(hit.text, hit.text).toMatch(/\$\$[\s\S]*W = F[\s\S]*\$\$/);
    expect(JSON.parse(hit.locator_json)).toEqual({ chapter: 1, paragraph: "p1", title: "Energia" });
    expect(retrieve(db, "vettore").hits).toHaveLength(1);
  });

  it("imports a chapter full of image blocks that never close without freezing", () => {
    // content-core 0.4.0 scanned to the end of the text once per opening: this chapter took about 7 s there.
    const db = openDatabase(":memory:");
    const started = performance.now();
    const imported = importSmartbook(
      db,
      pack({
        "smartbook.json": JSON.stringify({
          id: "open-images",
          title: "Open images",
          access: "public",
          chapters: [{ id: "c1", number: 1, title: "Moti", file: "01.md" }],
        }),
        "chapters/01.md": "## p1 | Energia\n" + ':::image{src="a\n'.repeat(16_000),
      }),
    );
    expect(imported.passages).toBeGreaterThan(0);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("stores a book's boxes as quotes, a numbered formula inside one included, and exercises too", () => {
    const db = openDatabase(":memory:");
    importSmartbook(
      db,
      pack({
        "smartbook.json": JSON.stringify({
          id: "boxes",
          title: "Boxes",
          access: "public",
          specVersion: "1.3",
          chapters: [{ id: "c1", number: 1, title: "Moti", file: "01.md" }],
        }),
        "chapters/01.md":
          '## p1 | Energia\nPrima.\n\n:::mistake{id="1.1" title="Il segno di $W$"}\nErrore.\n\n:::formula{id="1.1" label="lavoro"}\n$$\nW = F s\n$$\n:::\n\nFine.\n:::\n\nDopo.\n',
        "esercizi.md": ':::exercise{id="e1" chapter="1"}\nQuanto vale?\n:::solution\n:::remark\nDue.\n:::\n:::\n:::\n',
      }),
    );
    const { text } = db.prepare("SELECT text FROM passages").get() as { text: string };
    expect(text).not.toContain(":::");
    expect(text).toMatch(/^Prima\.\n\n> \*\*Errore tipico:\*\* Il segno di \$W\$\n>\n> Errore\./);
    expect(text).toMatch(/> \$\$\n> W = F s\n> \$\$\n>\n> Fine\.\n\nDopo\.$/);
    expect((db.prepare("SELECT answer FROM exercises").get() as { answer: string }).answer).toBe("> **Osservazione**\n>\n> Due.");
  });

  it("keeps the boxes' numbers beside the text, for a book added and one read before it is added", () => {
    const db = openDatabase(":memory:");
    // Two boxes side by side, long enough for the paragraph to be stored as several passages.
    const long = (word: string) => Array.from({ length: 30 }, (_, index) => `Frase ${index} ${word} che serve soltanto a riempire il testo.`).join(" ");
    const bytes = pack({
      "smartbook.json": JSON.stringify({
        id: "numbers",
        title: "Numbers",
        access: "public",
        specVersion: "1.3",
        chapters: [{ id: "c1", number: 1, title: "Limiti", file: "01.md" }],
      }),
      "chapters/01.md": `## p1 | Confronto\nPrima.\n\n:::theorem{id="1.1" title="del confronto"}\n${long("enunciato")}\n:::\n\n:::proof\n${long("prova")}\n:::\n\nDopo.\n\n## p2 | Altro\nSenza riquadri.\n`,
    });
    const { sourceId } = importSmartbook(db, bytes);
    const stored = db.prepare("SELECT id, text, locator_json AS locator FROM passages").all() as Array<{ id: string; text: string; locator: string }>;
    expect(stored.length).toBeGreaterThan(3);
    expect(stored.some((row) => row.text.includes("1.1"))).toBe(false);
    expect(stored.map((row) => (JSON.parse(row.locator) as { boxes?: string[] }).boxes)).toEqual([
      ...stored.slice(1).map(() => ["Teorema 1.1", "Dimostrazione"]),
      undefined,
    ]);
    for (const rows of [chapterPassages(db, sourceId, 1), parsedChapter(parseSmartbook(bytes), 1), passagesAround(db, stored[0]!.id)]) {
      expect(rows.map((row) => row.boxes)).toEqual([["Teorema 1.1", "Dimostrazione"], undefined]);
      // The passages are one text again, where each box ends before the next one and before the words after it.
      const quotes = parseMarkdown(rows[0]!.text).children!.map((node) => node.type);
      expect(quotes).toEqual(["paragraph", "blockquote", "blockquote", "paragraph"]);
    }
  });

  it("stores no box numbers for a paragraph with more boxes than a book has", () => {
    const boxes = (count: number) => {
      const chapter = `## p1 | Riquadri\n${Array.from({ length: count }, (_, index) => `:::remark{id="1.${index + 1}"}\nTesto.\n:::`).join("\n\n")}\n`;
      const book = { id: "many", title: "Many", access: "public", specVersion: "1.3", chapters: [{ id: "c1", number: 1, title: "Uno", file: "01.md" }] };
      return parseSmartbook(pack({ "smartbook.json": JSON.stringify(book), "chapters/01.md": chapter })).paragraphs[0]!.boxes?.length;
    };
    expect(boxes(100)).toBe(100);
    expect(boxes(101)).toBeUndefined();
  });

  it("replaces a {{formula:N}} mention with the formula, in any chapter and in exercises, and keeps one the book lacks", () => {
    const db = openDatabase(":memory:");
    importSmartbook(
      db,
      pack({
        "smartbook.json": JSON.stringify({
          id: "mentions",
          title: "Mentions",
          access: "public",
          chapters: [
            { id: "c1", number: 1, title: "Vettori", file: "01.md" },
            { id: "c2", number: 2, title: "Moto", file: "02.md" },
          ],
        }),
        "chapters/01.md":
          '## p1 | Modulo\nIl modulo si calcola così.\n\n:::formula{id="1.5" label="modulo"}\n$$\n|\\vec{v}| = \\sqrt{v_x^2 + v_y^2}\n$$\n:::\n\n:::formula{id="1.6" label="sistema"}\n$$\n\\begin{cases} x = 1 \\\\ y = 2 \\end{cases}\n$$\n:::\n',
        "chapters/02.md":
          "## p1 | Velocità\nCome in {{formula:1.5}} la velocità è un vettore; vedi anche {{formula:1.6}} e {{formula:9.9}}.\n",
        "esercizi.md":
          ':::exercise{id="e1" chapter="1"}\nCalcola il modulo con {{formula:1.5}}.\n:::solution\nIl modulo è {{formula:1.5}}.\n:::\n:::\n',
      }),
    );
    const speed = db.prepare("SELECT text FROM passages WHERE text LIKE '%Come in%'").get() as { text: string };
    expect(speed.text).toContain("Come in $|\\vec{v}| = \\sqrt{v_x^2 + v_y^2}$ la velocità");
    expect(speed.text).toMatch(/vedi anche \n\$\$\n\\begin\{cases\}[^]*\n\$\$\n e \{\{formula:9\.9\}\}\./);
    const exercise = db.prepare("SELECT prompt, answer FROM exercises").get() as { prompt: string; answer: string };
    expect(exercise.prompt).toBe("Calcola il modulo con $|\\vec{v}| = \\sqrt{v_x^2 + v_y^2}$.");
    expect(exercise.answer).toBe("Il modulo è $|\\vec{v}| = \\sqrt{v_x^2 + v_y^2}$.");
  });

  it("keeps a formula of several lines inside the list item, quote or box that mentions it", () => {
    const parsed = parseSmartbook(
      pack({
        "smartbook.json": JSON.stringify({
          id: "lists",
          title: "Lists",
          access: "public",
          chapters: [{ id: "c1", number: 1, title: "Limiti", file: "01.md" }],
        }),
        "chapters/01.md": [
          "## p1 | Segno",
          ':::formula{id="1.1" label="segno"}\n$$\n\\begin{cases}\nx > 0 \\\\\nx < 0\n\\end{cases}\n$$\n:::',
          "",
          "1. Studia il segno.\n2. Usa ({{formula:1.1}}) e **concludi**.\n   - Caso limite {{formula:1.1}}\n   - Altro caso.\n3. Rispondi.",
          "",
          "> 1. Vale {{formula:1.1}} sempre.\n> 2. Fine.",
          "",
          ':::remark{id="1.2" title="Ordine"}\n- Prima {{formula:1.1}}\n- Poi.\n:::',
        ].join("\n"),
      }),
    );
    type Node = { type: string; children?: Node[] };
    const shape = (node: Node): unknown =>
      node.type === "list" || node.type === "blockquote" || node.type === "listItem" || node.type === "root"
        ? { [node.type]: (node.children ?? []).map(shape) }
        : node.type;
    const text = parsed.paragraphs[0]!.text;
    expect(shape(parseMarkdown(text))).toEqual({
      root: [
        "math",
        {
          list: [
            { listItem: ["paragraph"] },
            {
              listItem: [
                "paragraph",
                "math",
                "paragraph",
                { list: [{ listItem: ["paragraph", "math"] }, { listItem: ["paragraph"] }] },
              ],
            },
            { listItem: ["paragraph"] },
          ],
        },
        { blockquote: [{ list: [{ listItem: ["paragraph", "math", "paragraph"] }, { listItem: ["paragraph"] }] }] },
        { blockquote: ["paragraph", { list: [{ listItem: ["paragraph", "math"] }, { listItem: ["paragraph"] }] }] },
      ],
    });
    // The item reads on after the formula, and no blank line is left under one that ends its item.
    expect(text).toContain("2. Usa (\n   $$\n   \\begin{cases}\n   x > 0 \\\\\n   x < 0\n   \\end{cases}\n   $$\n   ) e **concludi**.");
    expect(text).toContain("     $$\n   - Altro caso.");
  });

  it("keeps a citation of a passage stored with a list item its formula ended when the book is updated", () => {
    const db = openDatabase(":memory:");
    const parsed = parseSmartbook(
      pack({
        "smartbook.json": JSON.stringify({
          id: "lists",
          title: "Lists",
          access: "public",
          chapters: [{ id: "c1", number: 1, title: "Limiti", file: "01.md" }],
        }),
        "chapters/01.md":
          '## p1 | Segno\n:::formula{id="1.1" label="segno"}\n$$\n\\begin{cases} x \\\\ y \\end{cases}\n$$\n:::\n\n1. Usa {{formula:1.1}} e concludi.\n\n## p2 | Altro\nUn testo.\n',
      }),
    );
    const { sourceId } = storeSmartbook(db, parsed);
    // The passages as versions before this one stored them, one of them with a word the book has changed since.
    db.prepare("UPDATE passages SET text = replace(text, char(10) || '   ', char(10))").run();
    db.prepare("UPDATE passages SET text = 'Un vecchio testo.' WHERE text = 'Un testo.'").run();
    db.exec("INSERT INTO plans (id, title, created_at, updated_at) VALUES ('p', 'Piano', 1, 1)");
    db.exec("INSERT INTO items (id, plan_id, kind, body_json, created_at) VALUES ('lesson', 'p', 'lesson', '{}', 1)");
    db.exec("INSERT INTO item_passages (item_id, passage_id) SELECT 'lesson', id FROM passages");
    addSmartbookVersion(db, sourceId, parsed, { sha: "b" });
    expect(
      db.prepare("SELECT p.text, ip.stale FROM item_passages ip JOIN passages p ON p.id = ip.passage_id ORDER BY p.rowid").all(),
    ).toEqual([
      { text: expect.stringContaining("1. Usa \n$$\n"), stale: 0 },
      { text: "Un vecchio testo.", stale: 1 },
    ]);
  });

  it("drops markup a book generator leaked into chapters and exercises (#35)", () => {
    const db = openDatabase(":memory:");
    const imported = importSmartbook(
      db,
      pack({
        "smartbook.json": JSON.stringify({
          id: "leaky",
          title: "Analisi 1",
          access: "public",
          chapters: [{ id: "c1", number: 1, title: "Limiti", file: "01.md" }],
        }),
        "chapters/01.md":
          '## p1 | Limiti\nIl limite descrive il comportamento vicino a un punto.</markdown>\n</parameter>\n</invoke>\n',
        "esercizi.md":
          ':::exercise{id="e1" chapter="1"}\nCalcola il limite.</invoke>\n:::solution\nZero.\n:::\n:::\n',
      }),
    );
    expect(imported.passages).toBe(1);
    const texts = (
      db
        .prepare("SELECT text FROM passages UNION ALL SELECT prompt || ' ' || answer FROM exercises")
        .all() as Array<{ text: string }>
    ).map((row) => row.text);
    expect(texts.join("\n")).toContain("Il limite descrive");
    expect(texts.join("\n")).toContain("Calcola il limite.");
    expect(texts.join("\n")).not.toMatch(/<\/?(markdown|parameter|invoke)/);
  });

  it("opens every passage on the cited page", () => {
    const db = openDatabase(":memory:");
    db.prepare(
      `INSERT INTO sources (id, kind, title, status, created_at, updated_at)
       VALUES ('s', 'pdf', 'Note', 'ready', 1, 1)`,
    ).run();
    const cited = uuidv7();
    const sibling = uuidv7();
    const insert = db.prepare(
      `INSERT INTO passages (id, source_id, text, locator_json, created_at) VALUES (?, 's', ?, ?, 1)`,
    );
    insert.run(cited, "prima pagina", JSON.stringify({ page: 4 }));
    insert.run(sibling, "ancora pagina", JSON.stringify({ page: 4 }));
    insert.run(uuidv7(), "altra", JSON.stringify({ page: 5 }));
    const rows = passagesAround(db, cited);
    expect(rows.map((row) => row.id).sort()).toEqual([cited, sibling].sort());
    expect(rows.find((row) => row.id === cited)?.current).toBe(true);
  });

  it("quotes the cited passage itself when it is merged with the one before it on its page", () => {
    const db = openDatabase(":memory:");
    db.prepare(
      `INSERT INTO sources (id, kind, title, status, created_at, updated_at)
       VALUES ('s', 'pdf', 'Note', 'ready', 1, 1)`,
    ).run();
    const first = uuidv7();
    const cited = uuidv7();
    const insert = db.prepare(
      `INSERT INTO passages (id, source_id, text, locator_json, char_start, created_at) VALUES (?, 's', ?, ?, ?, 1)`,
    );
    insert.run(first, "L'inizio della pagina parla d'altro.", JSON.stringify({ page: 4 }), 10);
    insert.run(cited, "Il brano citato è questo.", JSON.stringify({ page: 4 }), 60);
    const rows = passagesAround(db, cited);
    const current = rows.find((row) => row.current);
    // The source viewer reads the page as one paragraph; the card quotes only the cited words.
    expect(current?.text).toContain("L'inizio della pagina");
    expect(current?.quote).toBe("Il brano citato è questo.");
    expect(rows.filter((row) => row.quote !== undefined)).toHaveLength(1);
  });

  it("reads the text of a source whose passages have no place stored", () => {
    const db = openDatabase(":memory:");
    db.exec(`
      INSERT INTO sources (id, kind, title, status, created_at, updated_at) VALUES ('s', 'excerpt', 'Manuale', 'ready', 1, 1);
      INSERT INTO source_documents (id, source_id, version, tree_json, created_at) VALUES ('d', 's', 1, '{"kind":"excerpt"}', 1);
      INSERT INTO passages (id, source_id, document_id, text, created_at) VALUES ('p', 's', 'd', 'Il montaggio.', 1);
    `);
    expect(sourcePassages(db, "s")).toMatchObject([{ id: "p", text: "Il montaggio.", locator: {} }]);
    expect(passagesAround(db, "p")).toMatchObject([{ id: "p", text: "Il montaggio.", locator: {} }]);
  });

  it("names the source and place of each passage asked for, without its text, also for a file that left the Library", () => {
    const db = openDatabase(":memory:");
    db.prepare(
      `INSERT INTO sources (id, kind, title, status, created_at, updated_at)
       VALUES ('s', 'pdf', 'Note', 'removed', 1, 1)`,
    ).run();
    const first = uuidv7();
    const second = uuidv7();
    const insert = db.prepare(
      `INSERT INTO passages (id, source_id, text, locator_json, section_path, created_at) VALUES (?, 's', ?, ?, ?, 1)`,
    );
    insert.run(first, "Un capitolo intero di testo.", JSON.stringify({ page: 4 }), null);
    insert.run(second, "Altro testo.", null, "2.1 Moto");
    expect(passagePlaces(db, [second, "gone", first])).toEqual([
      { passageId: second, sourceId: "s", sourceTitle: "Note", locator: {}, sectionPath: "2.1 Moto" },
      { passageId: first, sourceId: "s", sourceTitle: "Note", locator: { page: 4 }, sectionPath: null },
    ]);
  });

  it("names the version of the file each passage was read from", () => {
    const db = openDatabase(":memory:");
    db.exec(`INSERT INTO sources (id, kind, title, status, created_at, updated_at) VALUES ('s', 'pdf', 'Note', 'ready', 1, 1);
      INSERT INTO source_documents (id, source_id, version, tree_json, created_at) VALUES ('d1', 's', 1, '{}', 1), ('d2', 's', 2, '{}', 2);`);
    const insert = db.prepare(
      `INSERT INTO passages (id, source_id, document_id, text, locator_json, created_at) VALUES (?, 's', ?, 'Testo.', '{"page":4}', 1)`,
    );
    insert.run("old", "d1");
    insert.run("new", "d2");
    expect(passagePlaces(db, ["old", "new"]).map((place) => [place.passageId, place.version])).toEqual([
      ["old", 1],
      ["new", 2],
    ]);
  });

  it("refuses an encrypted package", () => {
    const db = openDatabase(":memory:");
    const bytes = new Uint8Array([0x50, 0x54, 0x53, 0x42, 0, 0]);
    expect(() => importSmartbook(db, bytes)).toThrow(/encrypted/);
  });

  it("refuses a book whose chapter file is missing", () => {
    const db = openDatabase(":memory:");
    expect(() =>
      importSmartbook(
        db,
        pack({
          "smartbook.json": JSON.stringify({
            id: "demo",
            title: "Demo",
            access: "public",
            chapters: [{ id: "c2", number: 2, title: "Due", file: "02.md" }],
          }),
        }),
      ),
    ).toThrow(/chapter-missing/);
  });

  it("shows authors and version, and warns on an unknown spec", () => {
    const db = openDatabase(":memory:");
    const known = importSmartbook(
      db,
      pack({
        "smartbook.json": JSON.stringify({
          id: "demo",
          title: "Demo",
          authors: ["Ada"],
          version: "0.3",
          specVersion: "1.1",
          access: "public",
          chapters: [{ id: "c1", number: 1, title: "Moti", file: "01.md" }],
        }),
        "chapters/01.md": "## p1 | Energia\nTesto.\n",
      }),
    );
    expect(smartbookMeta(db, known.sourceId)).toMatchObject({
      title: "Demo",
      authors: ["Ada"],
      version: "0.3",
      specVersion: "1.1",
      knownSpec: true,
    });
    const unknown = importSmartbook(
      db,
      pack({
        "smartbook.json": JSON.stringify({
          id: "next",
          title: "Dopo",
          specVersion: "9",
          access: "public",
          chapters: [{ id: "c1", number: 1, title: "Moti", file: "01.md" }],
        }),
        "chapters/01.md": "## p1 | Energia\nTesto.\n",
      }),
    );
    expect(smartbookMeta(db, unknown.sourceId)?.knownSpec).toBe(false);
    const older = importSmartbook(
      db,
      pack({
        "smartbook.json": JSON.stringify({
          id: "old",
          title: "Prima",
          specVersion: "1",
          access: "public",
          chapters: [{ id: "c1", number: 1, title: "Moti", file: "01.md" }],
        }),
        "chapters/01.md": "## p1 | Energia\nTesto.\n",
      }),
    );
    expect(smartbookMeta(db, older.sourceId)?.knownSpec).toBe(true);
  });

  it("knows every format up to the newest one the bundled reader knows", () => {
    const reader = readFileSync("node_modules/@politost/content-core/src/bookMeta.ts", "utf8");
    const newest = /CONTENT_FORMAT_VERSION = '([\d.]+)'/.exec(reader)![1]!;
    expect(NEWEST_SPEC).toBe(newest);
    const [major, minor] = newest.split(".").map(Number) as [number, number];
    for (const spec of ["1", "1.1", "1.3", newest]) expect(isKnownSpec(spec), spec).toBe(true);
    for (const spec of [`${major}.${minor + 1}`, `${major}.${minor + 10}`, `${major + 1}.0`, "9", "next", "1.3.1", ""]) expect(isKnownSpec(spec), spec).toBe(false);
  });

  it("reads the owner's Fisica 1 book when it is on disk", () => {
    if (!existsSync(book)) return;
    const bytes = readFileSync(book);
    const db = openDatabase(":memory:");
    const imported = importSmartbook(db, bytes);
    expect(imported.title).toContain("Fisica");
    expect(imported.chapters).toBeGreaterThan(1);
    expect(imported.passages).toBeGreaterThan(10);
    const chapter2 = db
      .prepare(
        `SELECT locator_json FROM passages
         WHERE json_extract(locator_json, '$.chapter') = 2
         LIMIT 1`,
      )
      .get() as { locator_json: string } | undefined;
    expect(chapter2).toBeTruthy();
  });
});
