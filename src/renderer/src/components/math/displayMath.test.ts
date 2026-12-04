import { describe, expect, it } from "vitest";
import { parseDisplayMath } from "./displayMath";
import type { MathSegment } from "./mathString";

const text = (t: string): MathSegment => ({ kind: "text", text: t });
const math = (latex: string, display?: boolean): MathSegment =>
  display ? { kind: "math", latex, display } : { kind: "math", latex };

describe("parseDisplayMath", () => {
  it("keeps standard dollar delimiters and LaTeX paren/bracket delimiters", () => {
    expect(parseDisplayMath("La risposta è $x^{2}+1$.")).toEqual([
      text("La risposta è "),
      math("x^{2}+1"),
      text("."),
    ]);
    expect(parseDisplayMath("Vedi \\(x^{2}+1\\) e \\[\\frac{1}{2}\\].")).toEqual([
      text("Vedi "),
      math("x^{2}+1"),
      text(" e "),
      math("\\frac{1}{2}", true),
      text("."),
    ]);
  });

  it("draws standalone and inline bare LaTeX formulas from student answers and steps", () => {
    expect(parseDisplayMath("x^{2}+1")).toEqual([math("x^{2}+1")]);
    expect(parseDisplayMath("y = x^{2} + 1")).toEqual([math("y = x^{2} + 1")]);
    expect(parseDisplayMath("\\frac{1}{2}x^{2} + C")).toEqual([math("\\frac{1}{2}x^{2} + C")]);
    expect(
      parseDisplayMath("Passo 2: applico il fattore integrante e confronto con x^{2}+1."),
    ).toEqual([
      text("Passo 2: applico il fattore integrante e confronto con "),
      math("x^{2}+1"),
      text("."),
    ]);
    expect(parseDisplayMath("Confronto x^{2}+1 e y^{2}-1.")).toEqual([
      text("Confronto "),
      math("x^{2}+1"),
      text(" e "),
      math("y^{2}-1"),
      text("."),
    ]);
    expect(parseDisplayMath("Sostituisco \\alpha = 0 e ottengo e^{-x^{2}}.")).toEqual([
      text("Sostituisco "),
      math("\\alpha = 0"),
      text(" e ottengo "),
      math("e^{-x^{2}}"),
      text("."),
    ]);
    expect(parseDisplayMath("La successione a_{n+1} = 2a_{n} + 1 converge.")).toEqual([
      text("La successione "),
      math("a_{n+1} = 2a_{n} + 1"),
      text(" converge."),
    ]);
  });

  it("reads a command's required arguments across spaces and leaves prose after it plain", () => {
    expect(parseDisplayMath("\\frac{1} {2}")).toEqual([math("\\frac{1} {2}")]);
    expect(parseDisplayMath("\\frac{1} {2} e altro")).toEqual([
      math("\\frac{1} {2}"),
      text(" e altro"),
    ]);
    expect(parseDisplayMath("\\alpha {nota}")).toEqual([
      math("\\alpha"),
      text(" {nota}"),
    ]);
  });

  it("keeps a superscript after a subscript or a group on the same base", () => {
    expect(parseDisplayMath("a_{n}^{2}")).toEqual([math("a_{n}^{2}")]);
    expect(parseDisplayMath("\\frac{1}{2}^{2}")).toEqual([math("\\frac{1}{2}^{2}")]);
    expect(parseDisplayMath("a_{n}^{2} + b_{n}^{3}")).toEqual([math("a_{n}^{2} + b_{n}^{3}")]);
  });

  it("never takes part of a URL into the formula next to it", () => {
    expect(parseDisplayMath("Vedi https://example.com/2 + x^{2}.")).toEqual([
      text("Vedi https://example.com/2 + "),
      math("x^{2}"),
      text("."),
    ]);
    expect(parseDisplayMath("Confronta x^{2} + https://example.com/2")).toEqual([
      text("Confronta "),
      math("x^{2}"),
      text(" + https://example.com/2"),
    ]);
    expect(parseDisplayMath("y = - x^{2}")).toEqual([math("y = - x^{2}")]);
    expect(parseDisplayMath("a - x^{2}")).toEqual([math("a - x^{2}")]);
  });

  it("keeps a factor a student wrote after a space, and the one-letter words of the prose out", () => {
    expect(parseDisplayMath("x^{2} + v t")).toEqual([math("x^{2} + v t")]);
    expect(parseDisplayMath("Ho scritto x^{2} + v t^{2}, poi basta.")).toEqual([
      text("Ho scritto "),
      math("x^{2} + v t^{2}"),
      text(", poi basta."),
    ]);
    expect(parseDisplayMath("Ottengo x^{2} e poi y^{2} o z^{2} a parte.")).toEqual([
      text("Ottengo "),
      math("x^{2}"),
      text(" e poi "),
      math("y^{2}"),
      text(" o "),
      math("z^{2}"),
      text(" a parte."),
    ]);
    expect(parseDisplayMath("Vale x^{2} d'altra parte.")).toEqual([text("Vale "), math("x^{2}"), text(" d'altra parte.")]);
  });

  it("reads a mapping written like a drive letter, f:\\mathbb{R}, as math and not as a path", () => {
    expect(parseDisplayMath(String.raw`Sia f:\mathbb{R}\to\mathbb{R} continua.`)).toEqual([
      text("Sia f:"),
      math(String.raw`\mathbb{R}\to\mathbb{R}`),
      text(" continua."),
    ]);
    expect(parseDisplayMath(String.raw`g:\alpha\to\beta`)).toEqual([text("g:"), math(String.raw`\alpha\to\beta`)]);
  });

  it("keeps a Windows path plain even where a folder is named like a command, and the command alone a formula", () => {
    expect(parseDisplayMath("C:\\Users\\max\\file.txt")).toEqual([text("C:\\Users\\max\\file.txt")]);
    expect(parseDisplayMath("Salvato in D:\\dati\\sin\\x.csv, poi \\max f.")).toEqual([
      text("Salvato in D:\\dati\\sin\\x.csv, poi "),
      math("\\max f"),
      text("."),
    ]);
  });

  it("keeps plain text, units, prices, snake_case, paths and URLs plain", () => {
    for (const plain of [
      "La soluzione esiste ed è unica.",
      "Passo 1: verifico le ipotesi del teorema di Cauchy.",
      "14,7 m",
      "24 km/h",
      "costa 5$ o 6$",
      "snake_case_var e foo_bar",
      "C:\\Users\\tost\\file.txt",
      "Vedi https://example.com/a^2/b_1 per i dettagli.",
    ]) {
      expect(parseDisplayMath(plain), plain).toEqual([text(plain)]);
    }
    expect(parseDisplayMath("escaped \\$5")).toEqual([text("escaped $5")]);
  });
});
