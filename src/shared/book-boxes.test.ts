import { describe, expect, it } from "vitest";
import { bookBoxes } from "./book-boxes";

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
