import { describe, expect, it } from "vitest";
import { textFlaws } from "./partChecks";

const check = (over: Record<string, unknown> = {}) =>
  `\`\`\`pyxis-check\n${JSON.stringify({ question: "Which one?", options: ["alpha", "beta", "gamma"], answer: 1, explanation: "Because.", ...over })}\n\`\`\``;
const flawsOf = (
  prose: string,
  block = check(),
  takeaway: string | null = null,
) =>
  textFlaws(`## A\n\n${prose}\n\n${block}`, takeaway).map((flaw) => flaw.quote);

describe("textFlaws", () => {
  it.each([
    "The source notes that this is the first carbon to leave.",
    "That reasoning would explain it, though the source does not state this.",
    "The source writes FAD⁺, but the carrier is FAD.",
    "According to the textbook, the yield is 38 ATP.",
    "As the chapter says, every hypothesis matters.",
    "In the supplied material the constant is wrong.",
    "One correction: the derivative is continuous.",
    "This is a typo for $x^2$.",
    "Il materiale dice che il nucleo è positivo.",
    "Secondo il testo, la serie converge sempre.",
    "Nel testo fornito il segno è sbagliato.",
    "La fonte non specifica il dominio.",
    "Una correzione importante: il prolungamento è $C^1$.",
    "Un dettaglio va però corretto: non ci sono punti angolosi.",
    "Il libro riporta un valore diverso.",
    "Nelle dispense compare un refuso.",
  ])("finds talk about the material in %j", (prose) => {
    expect(flawsOf(prose)).toHaveLength(1);
  });

  it.each([
    "The sun is the source of energy for almost every ecosystem.",
    "The source emits light at 500 nm, so the observer sees a shift.",
    "The material is elastic up to the yield point.",
    "The text of Article 3 lists the grounds of discrimination.",
    "In the source of the field the divergence is not zero.",
    "Il materiale genetico si trova nel nucleo.",
    "Il materiale è un buon conduttore, quindi la corrente scorre.",
    "Le fonti del diritto sono ordinate per gerarchia.",
    "La fonte primaria prevale su quella secondaria.",
    "Il testo della Costituzione dice che la Repubblica è una.",
    "Secondo il testo dell'articolo 117, le Regioni legiferano.",
    "Il fattore di correzione vale 0,8.",
    "L'ultima uguaglianza segue dalla periodicità.",
    "A correction term appears at second order.",
  ])("leaves an ordinary use alone: %j", (prose) => {
    expect(flawsOf(prose)).toEqual([]);
  });

  it("leaves a result called the final answer alone", () => {
    expect(
      flawsOf(
        "Text.",
        check({ explanation: "The final answer is 38 ATP." }),
      ),
    ).toEqual([]);
  });

  it("finds an option named by its place, in English and Italian, but not a step named by its number", () => {
    for (const explanation of [
      "The last option forgets the sign.",
      "Option B confuses the two limits.",
      "L'ultima opzione dimentica il segno.",
      "La prima risposta confonde i limiti.",
    ])
      expect(
        flawsOf("Testo.", check({ explanation })),
        explanation,
      ).toHaveLength(1);
    expect(
      flawsOf(
        "Text.",
        check({ options: ["alpha", "none of the above", "gamma"] }),
      ),
    ).toHaveLength(1);
    expect(
      flawsOf(
        "Testo.",
        check({
          explanation: "Il passo (3) è sbagliato: gli altri passi sono validi.",
        }),
      ),
    ).toEqual([]);
    expect(
      flawsOf(
        "Text.",
        check({ explanation: "Choosing beta forgets the factor 1/2." }),
      ),
    ).toEqual([]);
    expect(
      flawsOf(
        "Text.",
        check({ explanation: "The answer 2 m/s ignores friction." }),
      ),
    ).toEqual([]);
  });

  it("keeps options that differ only in a capital, since $x$ and $X$ or mW and MW are two answers", () => {
    const check = JSON.stringify({ question: "Quale?", options: ["5 mW", "5 MW", "5 W"], answer: 0, explanation: "Perché sì." });
    expect(textFlaws(`\`\`\`pyxis-check\n${check}\n\`\`\``, null)).toEqual([]);
    const greek = JSON.stringify({ question: "Quale?", options: ["\\(\\Gamma\\)", "\\(\\gamma\\)", "\\(x\\)"], answer: 0, explanation: "Perché sì." });
    expect(textFlaws(`\`\`\`pyxis-check\n${greek}\n\`\`\``, null)).toEqual([]);
  });

  it("finds two options that read the same once trimmed, also in a recap", () => {
    expect(
      flawsOf("Text.", check({ options: ["alpha", " Alpha", "gamma"] })),
    ).toEqual([expect.stringMatching(/^alpha$/i)]);
    const question = {
      question: "Which?",
      options: ["one", "two", "two "],
      answer: 0,
    };
    const recap = `\`\`\`pyxis-recap\n${JSON.stringify({ questions: [question, { ...question, options: ["a", "b", "c"] }, question] })}\n\`\`\``;
    expect(flawsOf("Text.", recap)).toHaveLength(2);
  });

  it("reads the takeaway and every block's text, but not figure code", () => {
    expect(flawsOf("Text.", check(), "The source gives 2 ATP.")).toHaveLength(
      1,
    );
    expect(
      flawsOf(
        "Text.",
        check({ explanation: "The book says otherwise, but the key is beta." }),
      ),
    ).toHaveLength(1);
    const figure = `\`\`\`pyxis-figure\n${JSON.stringify({ kind: "plot", caption: "The curve rises.", code: "# the source says\nplt.plot([0,1])" })}\n\`\`\``;
    expect(flawsOf("Text.", figure)).toEqual([]);
  });
});
