import { describe, expect, it } from "vitest";
import { textLanguage } from "./text-language";

const IT = [
  "La derivata è il limite del rapporto incrementale.",
  "Un corpo su cui non agiscono forze resta in quiete o si muove di moto rettilineo uniforme.",
  "L'entropia dell'universo aumenta sempre nelle trasformazioni irreversibili, perché il calore non passa da solo dal corpo freddo a quello caldo.",
  "Vale il teorema di Rolle: se $f(a)=f(b)$ allora esiste un punto in cui $f'(c)=0$.",
  "Secondo Kant, la conoscenza comincia con l'esperienza, ma non deriva tutta dall'esperienza.",
];
const EN = [
  "The derivative is the limit of the difference quotient.",
  "A body on which no force acts stays at rest or moves in a straight line at constant speed.",
  "The entropy of the universe always increases in irreversible processes, because heat does not flow on its own from cold to hot.",
  "Rolle's theorem holds: if $f(a)=f(b)$ then there is a point where $f'(c)=0$.",
  "According to Kant, all knowledge begins with experience, but it does not all arise from experience.",
];

describe("the language of a text", () => {
  it.each(IT)("reads Italian whatever the profile's language: %s", (text) => {
    for (const profile of ["Italian", "English", "Spanish", "Klingon"]) expect(textLanguage(text, profile)).toBe("Italian");
  });

  it.each(EN)("reads English whatever the profile's language: %s", (text) => {
    for (const profile of ["Italian", "English", "Spanish", "Klingon"]) expect(textLanguage(text, profile)).toBe("English");
  });

  it.each([
    ["English", "Why do planes fly?"],
    ["English", "Who did that?"],
    ["Italian", "Cosa sono le placche tettoniche?"],
    ["Italian", "Quante fasi ha la mitosi?"],
  ])("reads a short question as %s: %s", (name, text) => {
    for (const profile of ["Italian", "English"]) expect(textLanguage(text, profile)).toBe(name);
  });

  it("reads Italian full of English terms as Italian", () => {
    const text =
      "Nel machine learning si parla di overfitting quando un modello impara il rumore del training set. L'early stopping interrompe il training quando la validation loss smette di diminuire. Il learning rate è il passo del gradient descent, il dropout spegne una frazione dei layer e il weight decay aggiunge una penalty alla loss function.";
    expect(textLanguage(text, "English")).toBe("Italian");
  });

  it("reads English that quotes Italian as English", () => {
    const text =
      'Article 1 opens with the words "L\'Italia è una Repubblica democratica, fondata sul lavoro". Its second paragraph adds that sovereignty belongs to the people. Article 3 commits the Republic to "rimuovere gli ostacoli di ordine economico e sociale" that limit freedom and equality in practice, and the Court judges whether a law complies with it.';
    expect(textLanguage(text, "Italian")).toBe("English");
  });

  it("gives an even mix the profile's language, and one that is mostly in a language that language", () => {
    const even = [IT[2], EN[2], IT[1], EN[1]].join("\n\n");
    expect(textLanguage(even, "Italian")).toBe("Italian");
    expect(textLanguage(even, "English")).toBe("English");
    // Neither language of the mix is the profile's: still one of the two, never a third.
    expect(["Italian", "English"]).toContain(textLanguage(even, "French"));
    for (const profile of ["Italian", "English"]) {
      expect(textLanguage([...IT, EN[0]].join("\n\n"), profile)).toBe("Italian");
      expect(textLanguage([...EN, IT[0]].join("\n\n"), profile)).toBe("English");
    }
  });

  it.each([
    ["French", "La fonction est continue sur un intervalle, et elle atteint ses bornes dans cet intervalle."],
    ["Spanish", "La energía no se crea ni se destruye, y en un sistema aislado la suma de las energías es constante."],
    ["Portuguese", "A energia não se cria nem se perde, e em um sistema isolado a soma das energias é constante."],
    ["German", "Die Energie wird nicht erzeugt oder vernichtet, und in einem System ist die Summe der Energien konstant."],
  ])("names %s too, not the language next to it", (name, text) => {
    for (const profile of ["Italian", "English"]) expect(textLanguage(text, profile)).toBe(name);
  });

  it("doesn't take a Portuguese question for English because both have «do»", () => {
    for (const profile of ["Italian", "English", "Portuguese"])
      expect(textLanguage("Qual o valor do momento do corpo?", profile)).toBe("Portuguese");
  });

  it("says when prose is in a language it can't name", () => {
    const texts = [
      "Энергия не возникает и не исчезает, а только переходит из одного вида в другой, и поэтому в замкнутой системе она остаётся постоянной.",
      "Energia nie powstaje ani nie znika, tylko zmienia swoją postać, dlatego całkowita energia układu odosobnionego pozostaje stała przez cały czas.",
    ];
    for (const text of texts) expect(textLanguage(text, "Italian")).toBe("other");
  });

  it.each([
    "",
    "Osmosis",
    "Osmosi, diffusione",
    "$F = ma$",
    "$$\\int_a^b f(x)\\,dx = F(b) - F(a)$$",
    "\\(x > 0\\) e \\[y = \\text{the sum of the parts is the whole}\\]",
    "E = mc^2, p = mv, K = \\frac{1}{2} mv^2",
    "```python\nfor word in the_list_of_words: print(word) if word is not None and the or of else with\n```",
  ])("can't tell from a formula, a term or code: %j", (text) => {
    expect(textLanguage(text, "Italian")).toBeNull();
    expect(textLanguage(text, "English")).toBeNull();
  });

  it("reads the words between two escaped dollar signs", () => {
    expect(textLanguage("\\$5 is the price of the item and it is less than \\$10", "Italian")).toBe("English");
  });

  it("takes out a formula that follows an escaped backslash", () => {
    expect(textLanguage("\\\\\\\\$\\text{the sum of the parts is the whole}$", "Italian")).toBeNull();
  });

  it("reads the few words around many formulas", () => {
    const formulas = Array.from({ length: 30 }, (_, i) => `$$x_{${i}} = \\sin(\\text{the angle of the arc})$$`).join("\n\n");
    expect(textLanguage(`${formulas}\n\nLa soluzione è una somma di seni.`, "English")).toBe("Italian");
  });
});
