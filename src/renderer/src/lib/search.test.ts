import { describe, expect, it } from "vitest";
import { searchMatcher, snippetText } from "./search";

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

  it("leaves out the marks of a PoliTost book's boxes and keeps their text", () => {
    expect(snippetText('Le misure si ripetono.\n\n:::\n\n:::mistake{id="2.2"}\nNon sommare gli errori.\n:::')).toBe(
      "Le misure si ripetono. Non sommare gli errori.",
    );
    expect(snippetText('::: :::mistake{id="2.2"} Non sommare gli errori alle 10:30.')).toBe("Non sommare gli errori alle 10:30.");
    // A box's title is on the page, so it stays, whatever it holds.
    expect(snippetText(':::mistake{id="2.2" title="Insieme A}B"}\nNon sommare gli errori.\n:::')).toBe(
      "Insieme A}B Non sommare gli errori.",
    );
    expect(snippetText("Usa a:::b come separatore.")).toBe("Usa a:::b come separatore.");
  });

  it("shows formulas and code as written, without their delimiters, and stops at the length asked for", () => {
    expect(snippetText("Se $a_n$ e $b_n$ convergono, anche $a_n + b_n$ converge.")).toBe(
      "Se a_n e b_n convergono, anche a_n + b_n converge.",
    );
    expect(snippetText("1. Primo punto\n2. Secondo punto")).toBe("Primo punto Secondo punto");
    expect(snippetText("parola ".repeat(40), 20)).toBe("parola parola parola");
  });

  it("leaves a formula's underscores and braces as written", () => {
    expect(snippetText("La stima $\\hat{x}_{n} + \\hat{y}_{m}$ è _corretta_.")).toBe(
      "La stima \\hat{x}_{n} + \\hat{y}_{m} è corretta.",
    );
    expect(snippetText("**Vale $x_1 * y_2 * z$ sempre**")).toBe("Vale x_1 * y_2 * z sempre");
    expect(snippetText("$$\n\\sum_{k} a_k \\cdot b_k\n$$")).toBe("\\sum_{k} a_k \\cdot b_k");
  });

  it("keeps the underscores of code as written", () => {
    expect(snippetText("Use `__init__` here.")).toBe("Use __init__ here.");
    expect(snippetText("Il campo `_id` e `**kwargs` restano.")).toBe("Il campo _id e **kwargs restano.");
  });

  it("takes out emphasis that runs across a line break, but does not join two paragraphs into one emphasis", () => {
    expect(snippetText("A **very\nimportant** result.")).toBe("A very important result.");
    expect(snippetText("Un *inizio\n\nfine* qui.")).toBe("Un *inizio fine* qui.");
  });

  it("reads a link's words, and a long run of brackets or emphasis marks once", () => {
    expect(snippetText("Vedi [il libro](https://example.com/libro) e [a [b](x).")).toBe("Vedi il libro e [a b.");
    // Long enough that a scan starting over from every bracket or mark would not finish inside the test's limit.
    const brackets = "[".repeat(200_000);
    expect(snippetText(`needle ${brackets}`)).toBe(`needle ${"[".repeat(133)}`);
    const openings = "[](".repeat(70_000);
    expect(snippetText(`needle ${openings}`)).toBe(`needle ${openings.slice(0, 133)}`);
    const stars = "*a,".repeat(70_000);
    expect(snippetText(`needle,${stars}`)).toBe(`needle,${stars.slice(0, 133)}`);
  });
});
