import { describe, expect, it } from "vitest";
import { formulaAnswer } from "./formulaAnswer";

const isFormula = (front: string, back: string) => formulaAnswer({ front, back }) !== null;

describe("formulaAnswer", () => {
  it("takes a formula alone, after plain words, or with a legend of its symbols", () => {
    for (const back of [
      "$F=ma$",
      "Vale la relazione $F=ma$.",
      "$F=ma$, dove $m$ è la massa e $a$ l'accelerazione",
      "$F=ma$ (dove F è la forza)",
      "$F=ma$, with $m$ the mass",
      "$F=ma$. Dove a è l'accelerazione.",
      "$V=Ri$, dove i è la corrente",
      "$F=ma$, dove $F$ e $a$ sono la forza e l'accelerazione",
      "$x=x_0+vt$, where x_0 is the starting point",
    ])
      expect(isFormula("Secondo principio?", back), back).toBe(true);
  });

  it("leaves an answer that names a law, however short its name", () => {
    expect(isFormula("Quale legge lega tensione e corrente?", "Legge di Ohm: $V=RI$.")).toBe(false);
    expect(isFormula("Che moto è?", "Il moto MRU, $x=vt$")).toBe(false);
    // The question says the name already.
    expect(isFormula("Che cosa dice la legge di Ohm?", "Legge di Ohm: $V=RI$.")).toBe(true);
  });

  it("leaves an answer that says where or when the formula holds", () => {
    for (const back of [
      "$F=ma$, con validità limitata ai sistemi inerziali.",
      "$F=ma$, dove i sistemi sono inerziali",
      "$F=ma$, in cui è costante la massa",
      "$F=ma$, where the frame is inertial",
      "$F=ma$. With $m$ constant.",
      "$F=ma$, con $m$ costante",
      "$F=ma$, dove $m$ è costante",
      "$F=ma$, dove i è una costante positiva",
      "$F=ma$, where $m$ is a constant",
    ])
      expect(isFormula("In quali casi vale il secondo principio?", back), back).toBe(false);
  });
});
