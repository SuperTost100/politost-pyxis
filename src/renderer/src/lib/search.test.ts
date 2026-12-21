import { describe, expect, it } from "vitest";
import { MARKDOWN_LINK, searchMatcher, snippetText } from "./search";

describe("searchMatcher", () => {
  it("finds a title whatever its accents, case and apostrophes", () => {
    expect(searchMatcher("perche")("Perché il cielo è blu")).toBe(true);
    expect(searchMatcher("PERCHÉ")("perche no")).toBe(true);
    expect(searchMatcher("dell'energia")("Conservazione dell’energia")).toBe(true);
    expect(searchMatcher("  analisi ")("Analisi 1")).toBe(true);
  });

  it("matches everything when nothing is typed, and nothing that is missing", () => {
    expect(searchMatcher("")("Fisica")).toBe(true);
    expect(searchMatcher("   ")("Fisica")).toBe(true);
    expect(searchMatcher("chimica")("Fisica")).toBe(false);
  });
});

describe("snippetText", () => {
  it("shows a Markdown passage as one line of the text a reader sees", () => {
    expect(
      snippetText(
        "# Serie numeriche\n\nUna serie **converge** se la successione delle _somme parziali_ ha limite finito.\n\n- Criterio del `rapporto`: vedi [il libro](https://example.com/libro).\n> Nota bene.",
      ),
    ).toBe(
      "Serie numeriche Una serie converge se la successione delle somme parziali ha limite finito. Criterio del rapporto: vedi il libro. Nota bene.",
    );
  });

  it("leaves formulas and words with underscores alone, and stops at the length asked for", () => {
    expect(snippetText("Se $a_n$ e $b_n$ convergono, anche $a_n + b_n$ converge.")).toBe(
      "Se $a_n$ e $b_n$ convergono, anche $a_n + b_n$ converge.",
    );
    expect(snippetText("1. Primo punto\n2. Secondo punto")).toBe("Primo punto Secondo punto");
    expect(snippetText("parola ".repeat(40), 20)).toBe("parola parola parola");
  });

  it("leaves a formula as it is written, underscores and braces included", () => {
    expect(snippetText("La stima $\\hat{x}_{n} + \\hat{y}_{m}$ è _corretta_.")).toBe(
      "La stima $\\hat{x}_{n} + \\hat{y}_{m}$ è corretta.",
    );
    expect(snippetText("**Vale $x_1 * y_2 * z$ sempre**")).toBe("Vale $x_1 * y_2 * z$ sempre");
    expect(snippetText("$$\n\\sum_{k} a_k \\cdot b_k\n$$")).toBe("$$ \\sum_{k} a_k \\cdot b_k $$");
  });

  it("reads a link's words without crossing another bracket, so a run of brackets is read once", () => {
    // Each attempt stops at the next bracket or parenthesis, so a match never spans another link's opening.
    expect("[a [b](x)".match(MARKDOWN_LINK)).toEqual(["[b](x)"]);
    expect("[a](b [c](d)".match(MARKDOWN_LINK)).toEqual(["[c](d)"]);
    // Long enough that a pattern rescanning to the end from every bracket would not finish inside the test's limit.
    const brackets = "[".repeat(200_000);
    expect(snippetText(`needle ${brackets}`)).toBe(`needle ${"[".repeat(133)}`);
    const openings = "[](".repeat(70_000);
    expect(snippetText(`needle ${openings}`)).toBe(`needle ${openings.slice(0, 133)}`);
  });
});
