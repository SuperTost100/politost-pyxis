import { expect, it } from "vitest";
import { chunkText } from "./chunk";

it("SRC-20 covers a long section with sentence overlap and original ranges", () => {
  const text = Array.from({ length: 20 }, (_, i) => `Sentence ${i} has a useful detail.`).join(" ");
  const chunks = chunkText(text, 120);
  expect(chunks.length).toBeGreaterThan(1);
  for (const chunk of chunks) {
    expect(chunk.text).toBe(text.slice(chunk.start, chunk.end).trim());
    expect(chunk.text.length).toBeLessThanOrEqual(120);
  }
  expect(chunks[1]!.start).toBeLessThan(chunks[0]!.end);
  for (let i = 0; i < 20; i++) expect(chunks.some((chunk) => chunk.text.includes(`Sentence ${i} `))).toBe(true);
});

it("SRC-20 preserves long LaTeX and code blocks even above the chunk target", () => {
  const math = `$$\n${"x + ".repeat(50)}y\n$$`;
  const code = `\x60\x60\x60python\n${"print(1)\n".repeat(30)}\x60\x60\x60`;
  const chunks = chunkText(`A short sentence.\n\n${math}\n\n${code}\n\nEnding sentence.`, 80);
  expect(chunks.some((chunk) => chunk.text.includes(math))).toBe(true);
  expect(chunks.some((chunk) => chunk.text.includes(code))).toBe(true);
  expect(chunks.some((chunk) => chunk.text.includes("Ending sentence."))).toBe(true);
});

it("SRC-20 splits text between distant dollar signs", () => {
  const filler = Array.from({ length: 40 }, (_, i) => `Sentence ${i} has a useful detail.`).join(" ");
  const text = `The book costs $5 today.\n\n${filler}\n\nThe second edition costs $7.`;
  const chunks = chunkText(text, 200);
  expect(chunks.length).toBeGreaterThan(5);
  for (const chunk of chunks) expect(chunk.text.length).toBeLessThanOrEqual(200);
  expect(chunkText("Area $A = \\pi r^2$ grows fast.", 12).some((chunk) => chunk.text.includes("$A = \\pi r^2$"))).toBe(true);
});

it("splits a code listing far above the chunk target at line breaks, so no passage is too long to embed", () => {
  const lines = Array.from({ length: 400 }, (_, i) => `    result_${i} = compute(values[${i}], scale=${i % 7})  # step ${i}`);
  const code = `\x60\x60\x60python\n${lines.join("\n")}\n\x60\x60\x60`;
  const text = `Listing of the solver.\n\n${code}\n\nAfter the listing.`;
  const chunks = chunkText(text);
  expect(code.length).toBeGreaterThan(20_000);
  for (const chunk of chunks) {
    expect(chunk.text.length).toBeLessThanOrEqual(1400);
    expect(chunk.text).toBe(text.slice(chunk.start, chunk.end));
    // Every passage starts and ends at a line break, so no line of code is cut in two.
    expect(["\n", undefined]).toContain(text[chunk.end]);
    expect(["\n", " ", undefined]).toContain(text[chunk.start - 1]);
  }
  for (const line of lines) expect(chunks.some((chunk) => chunk.text.includes(line.trim()))).toBe(true);
});

it("keeps a table whole, and cuts one far above the chunk target only between its rows", () => {
  const row = (n: number) => `| Prova ${n}. Acciaio a caldo. | ${n * 3} | resa 0.${n} circa. Vedi nota. |`;
  const table = (rows: number) => ["| Prova | Valore | Nota |", "| --- | --- | --- |", ...Array.from({ length: rows }, (_, n) => row(n))].join("\n");
  const small = `Prima della tabella.\n\n${table(40)}\n\nDopo la tabella.`;
  expect(table(40).length).toBeGreaterThan(1400);
  expect(chunkText(small).filter((chunk) => chunk.text.includes(table(40)))).toHaveLength(1);
  const large = `Prima della tabella.\n\n${table(400)}\n\nDopo la tabella.`;
  const chunks = chunkText(large);
  expect(Math.max(...chunks.map((chunk) => chunk.text.length))).toBeLessThanOrEqual(1400);
  const rows = chunks.flatMap((chunk) => chunk.text.split("\n")).filter((line) => line.startsWith("|"));
  expect(rows).toEqual(table(400).split("\n"));
});
