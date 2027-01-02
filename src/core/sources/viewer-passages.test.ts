import { strToU8, zipSync } from "fflate";
import { expect, it } from "vitest";
import { openDatabase } from "../db/connection";
import { tempDir } from "../test-temp";
import { extractPlain, mimeFor, storeExtracted } from "./documents";
import { chapterPassages, importSmartbook, sourcePassages } from "./smartbook";

it("reads a whole book, or one chapter of it, for the viewer", () => {
  const db = openDatabase(":memory:");
  const book = importSmartbook(
    db,
    zipSync({
      "smartbook.json": strToU8(
        JSON.stringify({
          id: "demo",
          title: "Fisica",
          access: "public",
          chapters: [
            { id: "c1", number: 1, title: "Moti", file: "01.md" },
            { id: "c2", number: 2, title: "Forze", file: "02.md" },
          ],
        }),
      ),
      "chapters/01.md": strToU8("## p1 | Velocità\nSpazio su tempo.\n"),
      "chapters/02.md": strToU8("## p1 | Forza\nMassa per accelerazione.\n"),
      "esercizi.md": strToU8(""),
    }),
  );
  const chapterOf = (passage: { locator: unknown }) => (passage.locator as { chapter: number }).chapter;
  expect(sourcePassages(db, book.sourceId).map(chapterOf)).toEqual([1, 2]);
  expect(chapterPassages(db, book.sourceId, 2).map(chapterOf)).toEqual([2]);
  expect(chapterPassages(db, book.sourceId, 3)).toEqual([]);
});

/** A text file as it is stored, and its text as the viewer joins it again from the passages. */
function textFile(text: string) {
  const db = openDatabase(":memory:");
  const { sourceId } = storeExtracted(db, tempDir("pyxis-lines-"), {
    title: "Note",
    kind: "text",
    mime: mimeFor(".txt"),
    ext: ".txt",
    bytes: new TextEncoder().encode(text),
    extracted: extractPlain(text, false),
  });
  return {
    stored: db.prepare(`SELECT COUNT(*) FROM passages`).pluck().get() as number,
    shown: sourcePassages(db, sourceId).map((row) => row.text),
  };
}

it("joins the passages of a text file with what stood between them", () => {
  const notes = Array.from({ length: 300 }, (_, i) => `Fourier${i}: conduzione`).join("\n");
  const sentences = [0, 1, 2, 3].map((n) => `${"parola ".repeat(114)}fine${n}.`).join(" ");
  const spaced = [0, 1, 2].map((n) => `${"parola ".repeat(150)}fine${n}.`).join("  ");
  const windows = [0, 1, 2].map((n) => `${"parola ".repeat(150)}fine${n}.`).join("\r\n\r\n");
  for (const [text, expected] of [
    [notes, notes],
    [sentences, sentences],
    [spaced, spaced.replaceAll("  ", " ")],
    [windows, windows.replaceAll("\r\n", "\n")],
  ] as const) {
    const file = textFile(text);
    expect(file.stored).toBeGreaterThan(1);
    expect(file.shown).toEqual([expected]);
  }
});

it("gives back the indent each part of a text file starts with", () => {
  const code = "def f():\n    a = 1\n\n    b = 2\n    return b\n\n\tfine";
  expect(textFile(code).shown).toEqual(["def f():\n    a = 1", "    b = 2\n    return b", "    fine"]);
  // Only the first piece of a long part starts with it.
  const long = `  ${"parola ".repeat(400).trim()}.`;
  const { stored, shown } = textFile(long);
  expect(stored).toBeGreaterThan(1);
  expect(shown).toEqual([long]);
});

it("shows a cited part of a text file with its indent, and ignores an indent that isn't a count", () => {
  const db = openDatabase(":memory:");
  const text = "def f():\n\n    b = 2";
  const { sourceId } = storeExtracted(db, tempDir("pyxis-lines-"), {
    title: "Note", kind: "text", mime: mimeFor(".txt"), ext: ".txt",
    bytes: new TextEncoder().encode(text), extracted: extractPlain(text, false),
  });
  const cited = db.prepare(`SELECT id, text FROM passages ORDER BY rowid DESC LIMIT 1`).get() as { id: string; text: string };
  expect(cited.text).toBe("b = 2");
  const shown = () => sourcePassages(db, sourceId, cited.id).find((row) => row.current)?.text;
  expect(shown()).toBe("    b = 2");
  for (const indent of ['"x"', "-3", "1.5"]) {
    db.prepare(`UPDATE passages SET locator_json = json_set(locator_json, '$.indent', json(?)) WHERE id = ?`).run(indent, cited.id);
    expect(shown()).toBe("b = 2");
  }
});
