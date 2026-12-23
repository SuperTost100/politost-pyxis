import { describe, expect, it } from "vitest";
import { bookBoxes, boxLabels, numberedBoxes } from "./book-boxes";

describe("a PoliTost book's boxes", () => {
  it("become quotes that open with their name, with formulas and lists inside them", () => {
    expect(
      bookBoxes(
        'Prima.\n:::mistake{id="1.1"}\nScrivere $F_x = 24,5$ N è sbagliato:\n\n$$\nF_x = mg\n$$\n\n- primo\n- secondo\n:::\nDopo.',
      ),
    ).toBe(
      "Prima.\n\n> **Errore tipico**\n>\n> Scrivere $F_x = 24,5$ N è sbagliato:\n>\n> $$\n> F_x = mg\n> $$\n>\n> - primo\n> - secondo\n\nDopo.",
    );
  });

  it("keep their title, whatever it holds, and call a theorem by its kind", () => {
    expect(bookBoxes(':::mistake{id="14.1" title="confondere $Q$ e $W_{\\text{gas}}$ con {stati}"}\nTesto.\n:::')).toBe(
      "> **Errore tipico:** confondere $Q$ e $W_{\\text{gas}}$ con {stati}\n>\n> Testo.",
    );
    expect(bookBoxes(':::theorem{kind="lemma" title="Zorn"}\nTesto.\n:::\n\n:::proof\nOvvio.\n:::')).toBe(
      "> **Lemma:** Zorn\n>\n> Testo.\n\n> **Dimostrazione**\n>\n> Ovvio.",
    );
  });

  it("are read when a passage holds only one of their ends", () => {
    expect(bookBoxes(':::example{title="Molla"}\nInizio')).toBe("> **Esempio:** Molla\n>\n> Inizio");
    expect(bookBoxes("Fine dell'esempio.\n:::\nDopo.")).toBe("Fine dell'esempio.\nDopo.");
  });

  it("leave other text alone: code, colons in a line, and text already changed", () => {
    const code = "```\n:::mistake\n```";
    expect(bookBoxes(code)).toBe(code);
    expect(bookBoxes(':::image{src="a')).toBe(':::image{src="a');
    expect(bookBoxes("Usa a:::b come separatore.")).toBe("Usa a:::b come separatore.");
    // Code that shows another fence, a mark and blank lines of its own, beside a real box.
    const nested = "```md\n```text\n:::mistake\n\n\nend\n```";
    expect(bookBoxes(`${nested}\n\n:::remark\nTesto.\n:::`)).toBe(`${nested}\n\n> **Osservazione**\n>\n> Testo.`);
    const once = bookBoxes(":::remark\nTesto.\n:::");
    expect(bookBoxes(once)).toBe(once);
  });

  it("give an image's caption and drop the marks of a block Pyxis does not know", () => {
    expect(bookBoxes(':::image{src="assets/a.svg" alt="Un piano" caption="Il piano inclinato"}\n:::')).toBe("*Il piano inclinato*");
    expect(bookBoxes(":::nota\nTesto.\n:::")).toBe("Testo.");
  });
});

describe("the numbers of a book's boxes", () => {
  const text = [
    ':::theorem{id="2.4" title="del confronto"}\nSe $f \\le g$, allora vale.\n:::',
    ':::proof{id="9.9"}\nOvvio.\n:::',
    ':::theorem{kind="corollary" id="2.5"}\nVale.\n:::',
    ':::example\nUno.\n:::',
  ].join("\n\n");

  it("stay out of the text and are read beside it, in order", () => {
    expect(bookBoxes(text)).not.toMatch(/2\.4|2\.5|9\.9/);
    // A proof's number is ignored, as the format says.
    expect(boxLabels(text)).toEqual(["Teorema 2.4", "Dimostrazione", "Corollario 2.5", "Esempio"]);
    expect(boxLabels("Nessun riquadro.")).toEqual([]);
  });

  it("come back in the first line, from the marks or from the labels stored beside a text without them", () => {
    const shown = numberedBoxes(text);
    expect(shown).toContain("> **Teorema 2.4:** del confronto\n>\n> Se $f \\le g$");
    expect(shown).toContain("> **Dimostrazione**\n>\n> Ovvio.\n\n> **Corollario 2.5**\n>\n> Vale.");
    expect(numberedBoxes(bookBoxes(text), boxLabels(text))).toBe(shown);
    // A book added before the labels were stored has its names alone.
    expect(numberedBoxes(bookBoxes(text))).toBe(bookBoxes(text));
  });

  it("only take a number made of digits, and only the label of their own kind", () => {
    expect(boxLabels(':::remark{id="1.1** <b>x</b>"}\nTesto.\n:::')).toEqual(["Osservazione"]);
    const quote = "> **Esempio**\n>\n> Uno.";
    for (const label of ["Teorema 1.1", "Esempio 1.1** <b>", "Esempio [x](y)", ""]) expect(numberedBoxes(quote, [label])).toBe(quote);
    expect(numberedBoxes(quote, ["Esempio 1.1"])).toBe("> **Esempio 1.1**\n>\n> Uno.");
  });

  it("pass over a box inside another, an unknown block and one that is never closed", () => {
    const odd = ':::theorem{id="1.1"}\nFuori.\n:::proof\nDentro.\n:::\nAncora.\n:::\n\n:::nota{id="7"}\nTesto.\n:::\n\n:::example{id="1.2"}\nAperto';
    expect(boxLabels(odd)).toEqual(["Teorema 1.1", "Esempio 1.2"]);
    expect(numberedBoxes(odd)).toBe(
      "> **Teorema 1.1**\n>\n> Fuori.\n>\n> **Dimostrazione**\n>\n> Dentro.\n> Ancora.\n\nTesto.\n\n> **Esempio 1.2**\n>\n> Aperto",
    );
  });
});
