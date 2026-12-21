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

  it("leaves formulas and words with underscores alone, and stops at the length asked for", () => {
    expect(snippetText("Se $a_n$ e $b_n$ convergono, anche $a_n + b_n$ converge.")).toBe(
      "Se $a_n$ e $b_n$ convergono, anche $a_n + b_n$ converge.",
    );
    expect(snippetText("1. Primo punto\n2. Secondo punto")).toBe("Primo punto Secondo punto");
    expect(snippetText("parola ".repeat(40), 20)).toBe("parola parola parola");
  });
});
