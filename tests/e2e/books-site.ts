import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeBook } from "./book";

export const MARKUP = '<script>window.__injected = true</script> e <b>grassetto</b>';

/**
 * A numbered procedure: its second step points at a formula of several lines, its third at one of a single line with no
 * sign to break at. Both are wider than the reader.
 */
const ATOM = [
  "## p1 | Atomo",
  "L'atomo ha un nucleo.",
  "",
  ':::formula{id="1.1" label="energia"}',
  "$$\n\\begin{cases}\nE_n = -\\dfrac{m e^4}{8 \\varepsilon_0^2 h^2} \\cdot \\dfrac{1}{n^2} \\approx -\\dfrac{13{,}6\\,\\text{eV}}{n^2} & \\text{per ogni numero quantico principale intero e positivo } n \\\\\nE = 0 & \\text{se l'elettrone è libero}\n\\end{cases}\n$$",
  ":::",
  "",
  ':::formula{id="1.2" label="stato fondamentale"}',
  "$$\\text{lo stato con il numero quantico principale più piccolo ha sempre l'energia più bassa di tutti}$$",
  ":::",
  "",
  "1. Trova il numero quantico.",
  "2. Usa ({{formula:1.1}}) e **confronta**.",
  "3. Scrivi l'energia, poiché {{formula:1.2}}.",
  "",
].join("\n");

/**
 * A folder laid out like books.politost.it: Fisica 1 (about a subject the student has) and Chimica (about none).
 * `chapters` takes the place of Fisica 1's own.
 */
export function booksSite(chapters?: Array<{ title: string; text: string }>) {
  const dir = mkdtempSync(join(tmpdir(), "pyxis-library-books-site-"));
  mkdirSync(join(dir, "books"));
  const entry = (id: string, title: string, subject: string, chapters: Array<{ title: string; text: string }>) => {
    const bytes = makeBook({ id, title, version: "1.0.0", chapters });
    writeFileSync(join(dir, "books", `${id}@1.0.0.ptsb`), bytes);
    return {
      id,
      title,
      subject,
      authors: ["PoliTost"],
      version: "1.0.0",
      chapters: chapters.length,
      package: `books/${id}@1.0.0.ptsb`,
      bytes: bytes.byteLength,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  };
  const books = [
    entry("fisica-1", "Fisica 1", "Fisica 1", chapters ?? [
      { title: "Moti", text: `## p1 | Velocità\nLa velocità media è lo spazio percorso diviso il tempo impiegato.\n\n## p2 | Altro\n${MARKUP}\n` },
      { title: "Forze", text: '## p1 | Dinamica\nLa forza risultante è massa per accelerazione.\n\n:::mistake{id="2.1" title="confondere $m$ e $P$"}\nLa massa non è il peso.\n:::\n\nPoi si passa ai vincoli.\n' },
    ]),
    entry("chimica", "Chimica di base", "Chimica", [{ title: "Atomi", text: ATOM }]),
  ];
  writeFileSync(join(dir, "catalog.json"), JSON.stringify({ catalogVersion: 1, books }));
  return dir;
}
