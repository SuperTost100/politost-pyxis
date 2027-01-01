import { describe, expect, it } from "vitest";
import { deckOf, sameCard } from "./sameCard";

/** Two fronts, and the answers where they matter; without them the answers have nothing in common. */
type Pair = [front: string, other: string, back?: string, otherBack?: string];

const SAME: Pair[] = [
  ["Legge di Boyle", "Legge di Boyle.", "A $T$ costante il prodotto $PV$ è costante.", "A temperatura costante il prodotto $PV$ è costante."],
  ["Legge di Charles", "Che cosa dice la legge di Charles?"],
  ["Enuncia il secondo principio della dinamica.", "Secondo principio della dinamica"],
  ["Periodo di un oscillatore armonico massa-molla.", "Periodo dell'oscillatore armonico massa-molla."],
  ["Equazione di stato dei gas ideali", "Equazione di stato del gas ideale", "$PV = nRT$", "$PV=nRT$ con $T$ in kelvin."],
  ["Quanto vale il rendimento di Carnot?", "Qual è il rendimento di Carnot?", "$\\eta = 1 - T_f/T_c$", "$\\eta = 1 - T_f / T_c$, con le temperature in kelvin."],
  ["Forza di attrito statico e dinamico: come si calcolano?", "Forza di attrito statico e dinamico.", "Statico: $f_s \\le \\mu_s N$. Dinamico: $f_d = \\mu_d N$", "Statico: $f_s \\leq \\mu_s N$. Dinamico: $f_d = \\mu_d N$, con $\\mu_d<\\mu_s$."],
  ["Differenza tra sistema aperto, chiuso e isolato?", "Differenza fra sistema chiuso, isolato e aperto"],
  ["Nel SI, qual è l'unità di misura della forza?", "Qual è l'unità di misura della forza nel SI?", "Il newton: $1\\,N = 1\\,kg\\,m/s^2$", "Il newton, $1\\,N = 1\\,kg\\,m/s^2$"],
  ["LEGGE DI OHM", "Legge di Ohm"],
  ["Legge di Gay–Lussac?", "legge di Gay-Lussac"],
  ["Equazione di stato dei gas ideali e valore di $R$?", "Equazione di stato dei gas ideali e valore di R"],
  ["Derivata di $\\sin{x}$", "Derivata di \\(\\sin x\\)"],
  ["Che cos'è la CO₂?", "Che cos'è la $CO_2$?"],
  ["La {{c1::mitosi::divisione}} produce due cellule uguali.", "La {{c1::mitosi}} produce due cellule uguali"],
  ["State Newton's second law.", "Newton's second law"],
  ["What does Newton's second law state?", "Newton’s second law"],
  ["Compare DNA and RNA.", "Compare RNA and DNA"],
  ["What is a state function?", "State function"],
  ["What is a covalent bond?", "What are covalent bonds?", "A bond in which two atoms share electrons.", "Bonds in which atoms share electrons."],
  ["Formula for kinetic energy", "What is the kinetic energy?", "$K = \\tfrac12 m v^2$", "$K=\\tfrac12 mv^2$"],
  ["Derivative of $x^n$", "What is the derivative of $x^{n}$?"],
  ["What is a catalyst?", "Catalyst"],
  ["I gas ideali", "Gas ideali"],
  ["I composti e i legami", "Composti e legami", "Atomi uniti da legami chimici.", "Atomi uniti da legami."],
  ["Equazione di stato (gas ideali)", "Equazione di stato, gas ideali"],
  ["Calcola f(x + y)", "Calcola f(x+y)."],
];

const DIFFERENT: Pair[] = [
  ["Lavoro in una trasformazione isoterma", "Lavoro in una trasformazione isobara"],
  ["Che cosa resta costante in un'isoterma?", "Che cosa resta costante in un'isobara?", "Resta costante una grandezza del gas.", "Resta costante una grandezza del gas."],
  ["Derivata di $\\sin x$", "Derivata di $\\cos x$"],
  ["Somma dei primi $n$ interi", "Somma dei primi $n+1$ interi"],
  ["Grado di un polinomio con n radici", "Grado di un polinomio con n+1 radici", "Almeno il numero delle radici.", "Almeno il numero delle radici."],
  ["Moto di un proiettile con attrito", "Moto di un proiettile senza attrito"],
  ["Elezioni del 1946", "Elezioni del 1948"],
  ["Prima legge di Ohm", "Seconda legge di Ohm"],
  ["Lavoro fatto dal gas", "Lavoro fatto sul gas", "È positivo se il gas si espande.", "È positivo se il gas si comprime."],
  ["Passaggio da A a B", "Passaggio da B a A", "Il gas cede calore.", "Il gas cede calore."],
  ["Che forza esercita A su B?", "Che forza esercita B su A?", "Una forza uguale e opposta.", "Una forza uguale e opposta."],
  ["Quando vale la legge di Boyle?", "Legge di Boyle", "A temperatura costante.", "A temperatura costante $PV$ è costante."],
  ["Che cos'è il rendimento di Carnot?", "Formula del rendimento di Carnot", "Il rendimento massimo tra due temperature.", "$\\eta = 1 - T_f/T_c$"],
  ["Attrito", "Attrito statico", "Opposto al moto relativo delle superfici.", "Opposto al moto relativo delle superfici."],
  ["Che cosa indica $P$?", "Che cosa indica $p$?"],
  ["Che cos'è il CO?", "Che cos'è il Co?"],
  ["Derivata di $f(x)$", "Derivata di $f'(x)$"],
  ["$x^{n+1}$: derivata", "$x^n+1$: derivata"],
  ["Temperatura di -10 °C in kelvin", "Temperatura di 10 °C in kelvin"],
  ["Quanto vale n?", "Quanto vale n!?"],
  ["Quando $a < b$", "Quando $a \\le b$"],
  ["Che cos'è la tassa?", "Che cos'è il tasso?", "Un tributo per un servizio.", "Il rapporto tra interesse e capitale."],
  ["Il {{c1::newton}} è l'unità della forza", "Il newton è l'unità della {{c1::forza}}"],
  ["ΔU in un ciclo", "ΔU in un'isoterma", "$\\Delta U = 0$", "$\\Delta U = 0$"],
  ["Il contratto è nullo quando", "Il contratto non è nullo quando"],
  ["Probabilità di A e B", "Probabilità di A o B"],
  ["What does photosystem I do?", "What does photosystem II do?"],
  ["Motion with friction", "Motion without friction"],
  ["Work done by the gas", "Work done on the gas", "It is positive when the gas expands.", "It is positive when the gas is compressed."],
  ["What is a state function?", "What is a function?"],
  ["What is the mean free path?", "What is the free path?"],
  ["Why is water denser than ice?", "Why is ice denser than water?"],
  ["Sum of n terms", "Sum of n-1 terms"],
  ["What is a capacitor?", "What is a capacitor for?"],
  ["What is an enzyme?", "What does an enzyme do?"],
  ["Evaluate f(x + y)", "Evaluate f(x) + y"],
  ["Evaluate f((x + 1) + y)", "Evaluate f(x + 1) + y"],
  ["Evaluate f(x * y)", "Evaluate f(x) * y"],
  ["Evaluate sin(x · y)", "Evaluate sin(x) · y"],
  ["Evaluate f($x$ $\\cdot$ y)", "Evaluate f($x$) $\\cdot$ y"],
  ["Evaluate $f$(x y)", "Evaluate $f$(x) y"],
  ["Evaluate f(-x)", "Evaluate f(x)"],
  ["Evaluate f(-sin x)", "Evaluate f(sin x)"],
  ["Retta y=-x", "Retta y=x"],
  ["What does a represent?", "What does e represent?"],
  ["Che cosa rappresenta a?", "Che cosa rappresenta i?"],
  ["What does d represent?", "What does s represent?"],
  ["Nella formula, {{c1::a}} è un vettore", "Nella formula, {{c1::i}} è un vettore"],
];

const both = ([front, other, back = "Una risposta.", otherBack = "Un'altra cosa."]: Pair) => {
  const [a, b] = [{ front, back }, { front: other, back: otherBack }];
  return [sameCard(a, b), sameCard(b, a)];
};

describe("cards that ask the same thing", () => {
  it.each(SAME)("is one card: %s / %s", (...pair) => expect(both(pair)).toEqual([true, true]));
  it.each(DIFFERENT)("is two cards: %s / %s", (...pair) => expect(both(pair)).toEqual([false, false]));

  it("tells a front with no word of its own only from the same front", () => {
    expect(both(["?", " ? "])).toEqual([true, true]);
    expect(both(["?", "…"])).toEqual([false, false]);
  });

  it("finds a repeat among many cards", () => {
    const deck = deckOf(Array.from({ length: 500 }, (_, i) => ({ front: `Articolo ${i} della Costituzione`, back: "x" })));
    expect(deck.has({ front: "Che cosa dice l'articolo 42 della Costituzione?", back: "y" })).toBe(true);
    expect(deck.has({ front: "Articolo 742 della Costituzione", back: "x" })).toBe(false);
  });
});
