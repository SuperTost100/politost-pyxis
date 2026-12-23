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
  it("shows no comment marks when the passage begins inside a figure's comment", () => {
    const passage = '2.7 — Andamento di x(t): si notano gli sfasamenti di pi/2"}-->\n\nLa velocità è in anticipo <!-- nota --> di un quarto.';
    expect(snippetText(passage, "sfasamenti")).toBe(
      "2.7 — Andamento di x(t): si notano gli sfasamenti di pi/2 La velocità è in anticipo di un quarto.",
    );
    expect(snippetText("Da A --> B, poi <!-- nota --> C")).toBe("Da A --> B, poi C");
  });

  it("shows a Markdown passage as one line of the text a reader sees", () => {
    expect(
      snippetText(
        "# Serie numeriche\n\nUna serie **converge** se la successione delle _somme parziali_ ha limite finito.\n\n- Criterio del `rapporto`: vedi [il libro](https://example.com/libro).\n> Nota bene.",
      ),
    ).toBe(
      "Serie numeriche Una serie converge se la successione delle somme parziali ha limite finito. Criterio del rapporto: vedi il libro. Nota bene.",
    );
  });

  it("shows a PoliTost book's box as its name, its title and its text, with no marks", () => {
    expect(snippetText('Le misure si ripetono.\n\n:::mistake{id="14.1" title="confondere $Q$ e $W$"}\nNon sommare gli errori.\n:::')).toBe(
      "Le misure si ripetono. Errore tipico: confondere $Q$ e $W$ Non sommare gli errori.",
    );
    expect(snippetText("Usa a:::b come separatore.")).toBe("Usa a:::b come separatore.");
  });

  it("keeps formulas between dollar signs for MathText to draw, and stops at the length asked for", () => {
    expect(snippetText("Se $a_n$ e $b_n$ convergono, anche $a_n + b_n$ converge.")).toBe(
      "Se $a_n$ e $b_n$ convergono, anche $a_n + b_n$ converge.",
    );
    expect(snippetText("1. Primo punto\n2. Secondo punto")).toBe("Primo punto Secondo punto");
    expect(snippetText("parola ".repeat(40), "", 20)).toBe("parola parola parola…");
  });

  it("leaves a formula's underscores and braces as written", () => {
    expect(snippetText("La stima $\\hat{x}_{n} + \\hat{y}_{m}$ è _corretta_.")).toBe(
      "La stima $\\hat{x}_{n} + \\hat{y}_{m}$ è corretta.",
    );
    expect(snippetText("**Vale $x_1 * y_2 * z$ sempre**")).toBe("Vale $x_1 * y_2 * z$ sempre");
    expect(snippetText("$$\n\\sum_{k} a_k \\cdot b_k\n$$")).toBe("$\\sum_{k} a_k \\cdot b_k$");
    // The backslash of a space at the end would escape the closing dollar sign.
    expect(snippetText("Vale $$x\\ $$ sempre.")).toBe("Vale $x$ sempre.");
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
    expect(snippetText(brackets)).toBe(`${"[".repeat(140)}…`);
    const openings = "[](".repeat(70_000);
    expect(snippetText(openings)).toBe(`${openings.slice(0, 140)}…`);
    const stars = "*a,".repeat(70_000);
    expect(snippetText(`needle,${stars}`)).toBe(`needle,${stars.slice(0, 133)}…`);
  });

  it("never cuts a formula: one that does not fit, or that the passage cuts, leaves an ellipsis", () => {
    expect(snippetText("Il risultato vale per $\\alpha + \\beta$ reali.", "", 26)).toBe("Il risultato vale per …");
    expect(snippetText("Il risultato vale per $\\alpha + \\beta$ reali.", "", 27)).toBe("Il risultato vale per $\\alpha + \\beta$…");
    expect(snippetText("Si ricava\n\n$$\nE_k = \\frac{1}{2} m v^2 + \\frac{")).toBe("Si ricava …");
  });

  it("puts an ellipsis for a formula of several lines and goes on with the words after it", () => {
    expect(snippetText("Vale\n\n$$\n\\begin{aligned}\na &= b \\\\\nc &= d\n\\end{aligned}\n$$\n\ncon $a$ reale.")).toBe("Vale … con $a$ reale.");
    expect(snippetText(`$$\n${"x + ".repeat(60)}x\n$$\n\nLa somma converge.`)).toBe("… La somma converge.");
  });

  it("reads the formulas of a page or a scan in their other delimiters, and leaves prices as text", () => {
    expect(snippetText("Un valore di \\(E_k\\) positivo.")).toBe("Un valore di $E_k$ positivo.");
    expect(snippetText("Costa 5 $ al kg e 7 $ al litro.")).toBe("Costa 5 \\$ al kg e 7 \\$ al litro.");
  });

  it("ends with a whole word, and says when the passage goes on", () => {
    expect(snippetText("La carrucola ha massa trascurabile", "", 18)).toBe("La carrucola ha…");
    expect(snippetText("La carrucola ha massa.", "", 22)).toBe("La carrucola ha massa.");
  });

  it("begins a few words before the searched word when that comes late in the passage", () => {
    const passage = `${"Il corpo accelera rispetto al suolo. ".repeat(6)}È SBAGLIATO assumere $T_1 = T_2$ qui.`;
    expect(snippetText(passage, "sbagliato")).toBe(
      "…Il corpo accelera rispetto al suolo. È SBAGLIATO assumere $T_1 = T_2$ qui.",
    );
    // A word near the start leaves the passage's own beginning in place, and so does a word that isn't there.
    expect(snippetText(passage, "suolo")).toMatch(/^Il corpo accelera/);
    expect(snippetText(passage, "errore")).toMatch(/^Il corpo accelera/);
  });

  it("keeps the searched word when it ends right where the snippet is cut", () => {
    expect(snippetText(`${"testo ".repeat(22)}(energia). seguito`, "energia")).toContain("(energia)");
  });

  it("keeps the searched word when no space comes before it", () => {
    const passage = `$$\n${"x + ".repeat(60)}x\n$$\n\n${"a".repeat(45)},energia dopo.`;
    expect(snippetText(passage, "energia")).toContain("energia dopo.");
    const late = `${"testo ".repeat(40)}${"a".repeat(45)},energia dopo.`;
    expect(snippetText(late, "energia")).toContain("energia dopo.");
  });

  it("looks for the searched word after a formula too, whatever its accents, and only as a whole word", () => {
    const passage = `${"Si parla di altro qui. ".repeat(8)}Con $x_0 = 1$ la velocità è costante.`;
    expect(snippetText(passage, "velocita")).toBe("…la velocità è costante.");
    expect(snippetText(passage, "costa")).toMatch(/^Si parla/);
  });
});
