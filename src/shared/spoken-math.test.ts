import { describe, expect, it } from "vitest";
import { plainTitle, spokenText, titleText, withoutMarks } from "./spoken-math";

describe("spokenText", () => {
  it("drops the dollar signs and the units markup", () => {
    expect(spokenText("$6\\ \\text{m/s}$")).toBe("6 m/s");
    expect(spokenText("$10\\,\\mathrm{kg}$")).toBe("10 kg");
  });

  it("writes common symbols and commands as signs", () => {
    expect(spokenText("$m\\vec{g}\\sin\\theta$")).toBe("mg sin θ");
    expect(spokenText("$\\frac{a}{b}$ e $x^{2}$ e $\\sqrt{x}$")).toBe("a/b e x^2 e √x");
    expect(spokenText("$F \\cdot d \\times t \\leq 3$")).toBe("F · d × t ≤ 3");
  });

  it("keeps ordinary text, and reads display math too", () => {
    expect(spokenText("Il valore è $$E = mc^2$$ joule")).toBe("Il valore è E = mc^2 joule");
  });

  it("reads a formula whose backslashes were lost to control characters as the student sees it", () => {
    expect(spokenText("$m\vec{g}\\sin\theta + \frac{a}{b}$")).toBe("mg sin θ + a/b");
  });

  it("reads an accent or a root on a single token without braces, as the same formula with braces", () => {
    expect(spokenText("$A = |\\vec\\omega| u$")).toBe("A = | ω | u");
    expect(spokenText("$\\hat u_x$ e $\\frac12$ e $\\sqrt5$")).toBe("u_x e 1/2 e √5");
    expect(spokenText("$\\textbf{b}$ e $\\dots x$")).toBe("b e … x");
  });

  it("reads a fraction whose parts have braces of their own", () => {
    expect(spokenText("$\\frac{v^{2}}{2}$ e $\\sqrt{x_{0}}$")).toBe("v^2/2 e √x_0");
  });

  it("keeps the brackets a written fraction, root or exponent needs to stay the same formula", () => {
    expect(spokenText("$f'(c)=\\frac{f(b)-f(a)}{b-a}$", true)).toBe("f'(c)=(f(b)-f(a))/(b-a)");
    expect(spokenText("$\\frac{[C]^x}{[A]^2[B]}$ e $\\frac{1}{2\\pi}$", true)).toBe("[C]^x/([A]²[B]) e 1/(2 π)");
    expect(spokenText("$5x^{1/3}$ e $\\sqrt{x+1}$ e $\\frac{v^{2}}{2}$", true)).toBe("5x^(1/3) e √(x+1) e v²/2");
    expect(spokenText("$\\frac{\\partial f}{\\partial x}$ e $\\frac{dx}{dt}$ e $\\frac12 x$", true)).toBe("∂ f/ ∂ x e dx/dt e 1/2 x");
    expect(spokenText("$\\frac{a}{b}^{2}$ e $e^{kx}$ e $v_{eq}$ e $\\frac{x}{2}_0$", true)).toBe("(a/b)² e e^(kx) e v_eq e (x/2)₀");
  });

  it("does not glue a command to the accented letter after it, or leave a space before an index", () => {
    expect(spokenText("$\\vec a\\cdot\\vec b$")).toBe("a · b");
    expect(spokenText("$\\vec{a}\\cdot\\vec{b}$")).toBe("a · b");
    expect(spokenText("$\\sigma_x$ e $\\bar{x}$")).toBe("σ_x e x");
    expect(spokenText("$A\\,m\\ldots ^3$")).toBe("A m …^3");
  });

  it("keeps the braces of a set and the dollar signs of a price range", () => {
    expect(spokenText("$A=\\{x_{0}, \\frac{1}{2}\\}$", true)).toBe("A={x₀, 1/2}");
    expect(spokenText("$\\left\\{1,2\\right\\}$")).toBe("{1,2}");
    expect(spokenText("Budget $10-$20", true)).toBe("Budget $10-$20");
    expect(spokenText("Budget $10–$20 o $5/$8", true)).toBe("Budget $10–$20 o $5/$8");
    expect(spokenText("Budget $10&$20", true)).toBe("Budget $10&$20");
    expect(spokenText("Termine $2+$3", true)).toBe("Termine 2+3");
    expect(spokenText("Termine $\\alpha$2", true)).toBe("Termine α2");
    expect(spokenText("Termine $2\\alpha$2", true)).toBe("Termine 2 α2");
  });

  it("keeps an arrow or a bar over more than one letter in a title", () => {
    // An arrow over each letter would read as two vectors, so it stands before the segment.
    expect(spokenText("$\\overrightarrow{AB}$", true)).toBe("→AB");
    expect(spokenText("$\\vec{AB}+\\overrightarrow{BC}$", true)).toBe("→AB+→BC");
    expect(spokenText("$m\\overrightarrow{AB}$ e $|\\overrightarrow{AB}|$", true)).toBe("m →AB e |→AB|");
    expect(spokenText("$\\overline{AB}$", true)).toBe("A\u0305B\u0305");
    expect(spokenText("$\\bar{AB}\\cdot 2$", true)).toBe("A\u0305B\u0305 · 2");
    // The hat of an angle sits on its vertex.
    expect(spokenText("$\\widehat{ABC}$", true)).toBe("AB\u0302C");
    expect(spokenText("$\\hat{abc}$ e $\\vec{∇}$", true)).toBe("abc e ∇\u20d7");
    expect(spokenText("$\\hat{ABC}$", true)).toBe("AB\u0302C");
  });

  it("keeps an accent over a letter with an index, over a Greek letter and over nested forms", () => {
    expect(spokenText("$\\vec{v_1}$ e $\\vec{F_{12}}$", true)).toBe("v\u20d7₁ e F\u20d7₁₂");
    expect(spokenText("$\\vec{\\omega}$", true)).toBe("ω\u20d7");
    expect(spokenText("$\\overline{A_{1}B}$", true)).toBe("A\u0305₁B\u0305");
    expect(spokenText("$\\overrightarrow{\\mathrm{AB}}$", true)).toBe("→AB");
    expect(spokenText("$\\overline{\\overrightarrow{AB}}$", true)).toBe("→AB");
    expect(spokenText("$\\frac{\\overline{AB}}{2}$", true)).toBe("A\u0305B\u0305/2");
    // A sum under a bar or a hat keeps its letters as they are.
    expect(spokenText("$\\overline{x+y}$ e $\\widehat{AB}$", true)).toBe("x+y e AB");
  });

  it("drops a wide accent, as the others, from what is only read", () => {
    expect(spokenText("$\\widehat{ABC}$ e $\\widetilde{x}$ e $\\overrightarrow{AB}$")).toBe("ABC e x e AB");
  });

  it("leaves no backslash or brace behind", () => {
    expect(spokenText("$\\operatorname{rot}\\mathbf{B}_{\\perp}$")).not.toMatch(/[\\{}]/);
  });
});

it("keeps what stands inside the code of a name", () => {
  expect(titleText("`a__b` e **`x**y`**, `aperto")).toBe("a__b e x**y, aperto");
});

describe("plainTitle", () => {
  it("keeps the accent over a Greek letter with an index, and a Greek index whole", () => {
    expect(plainTitle("$\\vec{\\omega_1}$ e $\\hat{\\theta}_2$ e $\\bar{\\mu_{x}}$")).toBe("ω\u20d7₁ e θ\u0302₂ e μ\u0304ₓ");
    expect(plainTitle("$\\overline{A_\\alpha}$ e $\\overline{A_\\alpha B}$")).toBe("A\u0304_α e A\u0305_αB\u0305");
    expect(plainTitle("$\\vec{\\nabla_x}$ e $\\vec{\\nabla}_x$")).toBe("∇\u20d7ₓ e ∇\u20d7ₓ");
  });

  it("writes the formulas of a selection as readable text, once, with no dollar signs", () => {
    expect(plainTitle("dove $\\bar{x}$ è il valore, $\\sigma_x$ l'incertezza e $[X]$ l'unità")).toBe(
      "dove x̄ è il valore, σₓ l'incertezza e [X] l'unità",
    );
    expect(plainTitle("la velocità $v^2$ e $a_{12}$ e $x_{q}$")).toBe("la velocità v² e a₁₂ e x_q");
  });

  it("cuts at a word and drops a formula the caller cut in half", () => {
    expect(plainTitle("dove $\\bar{x}$ è il valore numerico, $\\sigma_x$ è l'incertezza e $[X]$ è l'unità di misura", 40)).toBe(
      "dove x̄ è il valore numerico, σₓ è…",
    );
    expect(plainTitle("dove $\\bar{x}$ vale e poi $\\sigma_{")).toBe("dove x̄ vale e poi");
  });

  it("joins every subscript and exponent glyph to the symbol before it", () => {
    expect(plainTitle("$\\sigma_i$, $\\alpha_j$, $\\omega_r$, $\\mu_u$, $\\nu_v$")).toBe("σᵢ, αⱼ, ωᵣ, μᵤ, νᵥ");
    expect(plainTitle("$\\sigma^2$ e $\\theta^3$ e $\\pi^n$")).toBe("σ² e θ³ e πⁿ");
  });

  it("finds a dangling formula in the text it reads, after a book reference changed its length", () => {
    expect(plainTitle("Leggi {{formula:1}} poi $x$ e $y")).toBe("Leggi eq. 1 poi x e");
    expect(plainTitle("Leggi {{formula:1}} poi $x$")).toBe("Leggi eq. 1 poi x");
  });

  it("keeps a price and plain text as they are", () => {
    expect(plainTitle("Costa $5 e poi $6.50 in tutto")).toBe("Costa $5 e poi $6.50 in tutto");
  });
});

describe("titleText", () => {
  it("shows a typed name without bold or code marks, its formulas as signs", () => {
    expect(titleText("Rendimento **di Carnot** $\\eta = 1 - \\frac{T_f}{T_c}$")).toBe("Rendimento di Carnot η = 1 - T_f/T_c");
    expect(titleText("__Gas__ e `pV`")).toBe("Gas e pV");
    expect(titleText("1. Cinematica, 2 * 3")).toBe("1. Cinematica, 2 * 3");
  });
});

describe("a label", () => {
  it("has no marks round bold words or code, whether it is read, shown or drawn with its formulas", () => {
    const text = "Regola del **prodotto** $f'g+fg'$ e `**kw**`";
    expect(spokenText(text)).toBe("Regola del prodotto f'g+fg' e **kw**");
    expect(spokenText(text, true)).toBe("Regola del prodotto f'g+fg' e **kw**");
    expect(plainTitle(text)).toBe("Regola del prodotto f'g+fg' e **kw**");
    expect(withoutMarks(text)).toBe("Regola del prodotto $f'g+fg'$ e **kw**");
    expect(withoutMarks("**La legge $F = m_1 a$** e **$E$**")).toBe("La legge $F = m_1 a$ e $E$");
    expect(titleText("`a $x^2$ b` e **auto**mobile")).toBe("a x² b e automobile");
  });

  it("loses the one mark a cut left, and keeps powers, products and names in code", () => {
    expect(plainTitle("Spiega **la regola del…")).toBe("Spiega la regola del…");
    expect(titleText("prodotto** e somma")).toBe("prodotto e somma");
    expect(titleText("Quanto fa 2**3 e 4**5, o a ** b?")).toBe("Quanto fa 2**3 e 4**5, o a ** b?");
    expect(titleText("Come funziona __init__ e snake__case?")).toBe("Come funziona __init__ e snake__case?");
  });

  it("writes the signs of integrals, sets and arrows, and no command that only sets how a formula looks", () => {
    expect(titleText("$\\oint_C \\vec{E}\\cdot d\\vec{l}$ e $\\iint_S$")).toBe("∮_C E\u20d7 · dl\u20d7 e ∬_S");
    expect(titleText("$A \\cup B \\subseteq C$, $x \\mapsto x^2$, $\\displaystyle\\sum\\limits_{i} x_i$")).toBe("A ∪ B ⊆ C, x ↦ x², ∑ᵢ xᵢ");
  });

  it("reads the formulas between \\\\( and \\\\[ too", () => {
    expect(titleText("Il valore \\(x_1\\) e \\[\\frac{a}{b}\\]")).toBe("Il valore x₁ e a/b");
  });
});
