import katex from "katex";
import { PNG } from "pngjs";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { expect, it } from "vitest";
import { UNREAD_FORMULA } from "../../shared/unread-formula";
import { chunkText } from "./chunk";
import { extractDocx } from "./documents";
import { docxOf } from "./test-office";

const M = `xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"`;
const xml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;");
const p = (text: string) => `<w:p><w:r><w:t xml:space="preserve">${xml(text)}</w:t></w:r></w:p>`;
const cell = (content: string, props = "") => `<w:tc><w:tcPr>${props}</w:tcPr>${content}</w:tc>`;
const table = (...rows: string[][]) => ({
  xml: `<w:tbl>${rows.map((cells) => `<w:tr>${cells.map((c) => (c.startsWith("<w:tc>") ? c : cell(p(c)))).join("")}</w:tr>`).join("")}</w:tbl>`,
});
const run = (text: string) => `<m:r><m:t>${xml(text)}</m:t></m:r>`;
const formula = (...inner: string[]) => `<w:p><m:oMath ${M}>${inner.join("")}</m:oMath></w:p>`;
const read = async (parts: Parameters<typeof docxOf>[0]) => (await extractDocx(docxOf(parts))).pages.map((page) => page.text).join("\n\n");

type Node = { type: string; value?: string; children?: Node[] };
const parser = unified().use(remarkParse).use(remarkGfm).use(remarkMath);
/** The tables Markdown finds in `text`, as the panel draws them: the words and formulas of each cell. */
function drawn(text: string): string[][][] {
  const said = (node: Node): string => node.value ?? (node.children ?? []).map(said).join("");
  return (parser.parse(text) as Node).children!.filter((node) => node.type === "table").map((found) => found.children!.map((row) => row.children!.map(said)));
}

it("reads a table as a table, with its text before and after it", async () => {
  const text = await read(["Conducibilità", table(["Materiale", "k (W/mK)"], ["Rame", "390"], ["Vetro", "1"]), "Valori a 20 °C."]);
  expect(text).toBe("Conducibilità\n\n| Materiale | k (W/mK) |\n| --- | --- |\n| Rame | 390 |\n| Vetro | 1 |\n\nValori a 20 °C.");
});

it("keeps every value under its heading in a table with merged and empty cells", async () => {
  const text = await read([
    table(
      [cell(p("Materiale"), '<w:vMerge w:val="restart"/>'), cell(p("Prova"), '<w:gridSpan w:val="2"/>')],
      [cell("<w:p/>", "<w:vMerge/>"), "a freddo", "a caldo"],
      ["Acciaio", "", "210"],
      ["Rame", "120", ""],
      ["", "", ""],
    ),
  ]);
  expect(drawn(text)).toEqual([
    [
      ["Materiale", "Prova", ""],
      ["", "a freddo", "a caldo"],
      ["Acciaio", "", "210"],
      ["Rame", "120", ""],
    ],
  ]);
});

it("keeps a bar, a backslash and a formula with bars inside their cells", async () => {
  const bars = formula(run("|x|"), `<m:d><m:dPr><m:begChr m:val="‖"/><m:endChr m:val="‖"/></m:dPr><m:e>${run("v")}</m:e></m:d>`);
  const words = formula(`<m:r><m:rPr><m:nor/></m:rPr><m:t>se a|b</m:t></m:r>`);
  const text = await read([table(["P(A|B)", "C:\\|D", "costa 5$"], [cell(bars), cell(words), cell(p("due") + p("righe"))], [cell(formula(run("\uf061"))), "fine", ""])]);
  const [rows] = drawn(text);
  expect(rows![0]).toEqual(["P(A|B)", "C:\\|D", "costa 5$"]);
  expect(rows!.every((row) => row.length === 3)).toBe(true);
  expect(rows![1]![2]).toBe("due righe");
  for (const latex of rows![1]!.slice(0, 2)) {
    expect(latex).not.toContain("|");
    katex.renderToString(latex, { throwOnError: true, strict: "ignore" });
  }
  expect(rows![1]![0]).toContain("\\vert ");
  expect(rows![2]![0]).toBe(UNREAD_FORMULA);
});

it("reads as paragraphs a table that only places text on the page", async () => {
  const long = "Un testo lungo quanto una pagina. ".repeat(40).trim();
  const heading = `<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Capitolo</w:t></w:r></w:p>`;
  const styles = { "word/styles.xml": `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style></w:styles>` };
  expect(await read([table(["Attenzione:", "leggi prima."])])).toBe("Attenzione:\n\nleggi prima.");
  expect(await read([table([long, "Nota"], ["a", "b"])])).toBe(`${long}\n\nNota\n\na\n\nb`);
  const inner = table(["x", "y"], ["1", "2"]);
  expect(drawn(await read([table([cell(p("Fuori") + inner.xml + "<w:p/>"), "B"], ["C", "D"])]))).toEqual([[["x", "y"], ["1", "2"]]]);
  const { pages } = await extractDocx(docxOf([table([cell(heading), "B"], ["C", "D"])], styles));
  expect(pages.map((page) => page.section)).toEqual(["Capitolo"]);
});

it("takes no longer than its size over a cell full of backslashes", async () => {
  const slashes = "\\".repeat(200_000);
  const started = performance.now();
  // Too long for a cell, so the table is read as paragraphs, after each cell's text is made.
  const text = await read([table([`${slashes} a|b`, "e"], ["c", "d"])]);
  expect(performance.now() - started).toBeLessThan(3_000);
  expect(text).toBe(`${slashes} a|b\n\ne\n\nc\n\nd`);
}, 60_000);

it("still sends to OCR a file whose pictures stand in a table", async () => {
  const picture = PNG.sync.write(new PNG({ width: 1, height: 1 }));
  const extracted = await extractDocx(docxOf([picture, table(["", ""], ["", ""], ["1", "2"], ["3", "4"])]));
  expect(extracted.scanned).toBe(true);
});

it("loses no cell of any table: thousands of generated ones", async () => {
  // A small repeatable generator, so a failure can be run again.
  let seed = 7;
  const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const pieces = ["|", "\\", "\\|", "$", "$5", "a", "Rame", " ", "**", "`", "_", "- ", "# ", "<b>", "&", "---", "[x]", "~", ":", "1.5"];
  const bodies: Array<{ xml: string; grid: string[][] }> = [];
  for (let n = 0; n < 2000; n += 1) {
    const columns = 1 + next(5);
    let count = 0;
    /** The word each cell starts with, and nothing under the rest of a merged one. */
    const grid: string[][] = [];
    const rows = Array.from({ length: 2 + next(5) }, () => {
      const cells: string[] = [];
      const line: string[] = [];
      grid.push(line);
      for (let at = 0; at < columns; ) {
        const span = Math.min(columns - at, 1 + next(2));
        const word = `w${bodies.length}x${count++}z`;
        line.push(word, ...Array<string>(span - 1).fill(""));
        const around = Array.from({ length: next(4) }, () => pieces[next(pieces.length)]).join("");
        const math = next(4) === 0 ? formula(run(["|a|", "x|y", "b"][next(3)]!)) : "";
        cells.push(cell(p(`${word} ${around}`) + math, span > 1 ? `<w:gridSpan w:val="${span}"/>` : ""));
        at += span;
      }
      return cells;
    });
    bodies.push({ xml: table(...rows).xml + p("Dopo."), grid });
  }
  for (let from = 0; from < bodies.length; from += 200) {
    const group = bodies.slice(from, from + 200);
    const text = await read([{ xml: group.map((body) => body.xml).join("") }]);
    const lines = text.split("\n\n").filter((part) => part.startsWith("|"));
    expect(lines).toHaveLength(group.length);
    lines.forEach((markdown, index) => {
      const rows = markdown.split("\n");
      // A bar that ends a cell is one after an even number of backslashes.
      const cells = rows.map((line) => [...line.matchAll(/(?<!\\)(?:\\\\)*\|/g)].length);
      expect(new Set(cells).size, markdown).toBe(1);
      // Every word is under its own heading, and nowhere else.
      const [found] = drawn(markdown);
      expect(found!.map((row) => row.map((text) => /w\d+x\d+z/.exec(text)?.[0] ?? "")), markdown).toEqual(group[index]!.grid);
    });
    for (const chunk of chunkText(text)) expect(text.slice(chunk.start, chunk.end)).toBe(chunk.text);
  }
}, 60_000);
