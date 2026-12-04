import { describe, expect, it } from "vitest";
import { repairLatexEscapes, repairLatexOutsideCode, repairModelStrings } from "./latex-repair";

// In these strings "\v", "\t", "\f", "\b", "\r" and "\n" are the control characters a model's single backslash became.
describe("repairLatexEscapes", () => {
  it("restores the commands a single backslash in JSON turned into control characters", () => {
    expect(repairLatexEscapes("$m\vec{g}\\sin\theta + \frac{a}{b} + \beta$")).toBe(
      "$m\\vec{g}\\sin\\theta + \\frac{a}{b} + \\beta$",
    );
  });

  it("restores \\right and \\times", () => {
    expect(repairLatexEscapes("$\\left(x\right) \times 2$")).toBe("$\\left(x\\right) \\times 2$");
  });

  it("restores \\nu and \\neq inside math but keeps a real line break before text", () => {
    expect(repairLatexEscapes("$a\neq b$ e $\nu$")).toBe("$a\\neq b$ e $\\nu$");
    expect(repairLatexEscapes("Prima riga.\nnuova riga, poi $x$.")).toBe("Prima riga.\nnuova riga, poi $x$.");
    expect(repairLatexEscapes("Riga uno\nnot a formula")).toBe("Riga uno\nnot a formula");
  });

  it("repairs a command at the start of a line inside a display formula, and keeps indentation outside one", () => {
    expect(repairLatexEscapes("$$\n\theta = \\text{x}\n$$")).toBe("$$\n\\theta = \\text{x}\n$$");
    expect(repairLatexEscapes("Riga\n\ttext")).toBe("Riga\n\ttext");
  });

  it("keeps a Windows line end inside display math, even when the next word is a command name", () => {
    const text = "$$\r\ne = mc^2\r\nu = v\r\n$$";
    expect(repairLatexEscapes(text)).toBe(text);
  });

  it("does not take the start of a chunk for the start of a line when told it is not one", () => {
    expect(repairLatexEscapes("\theta", false)).toBe("\\theta");
    expect(repairLatexEscapes("\ttext", true)).toBe("\ttext");
  });

  it("keeps real tabs, newlines and Windows line ends", () => {
    const text = "a\tb\nc\r\nd\n\ttext";
    expect(repairLatexEscapes(text)).toBe(text);
  });

  it("leaves a correct string alone", () => {
    const text = "$\\frac{1}{2}\\theta$ e \\(x\\)";
    expect(repairLatexEscapes(text)).toBe(text);
  });
});

describe("a line break before e, u or i that the formula around it shows is real", () => {
  // From a lesson of dev.13: the display formula opened on its own line, and the line break before `e^{-st}` was drawn as ≠.
  it("keeps the line break that opens a display formula laid out on lines of its own", () => {
    for (const text of [
      "$$\ne^{-st} e^{2t} = e^{(2-s)t}.\n$$",
      "$$\nu(t) = e^{t}\n$$",
      "\\[\ne^{x} = 1\n\\]",
      "Prima\n\n$$\ne = mc^2\n$$\n\nDopo",
    ]) {
      expect(repairLatexEscapes(text), JSON.stringify(text)).toBe(text);
    }
  });

  it("keeps the line break after a row break or the start of an environment", () => {
    const text = "$$\\begin{aligned}\nu &= 1 \\\\\ne^{x} &= 2\n\\end{aligned}$$";
    expect(repairLatexEscapes(text)).toBe(text);
  });

  it("keeps a line break before e or i with nothing on its left in its row and an exponent or index after it", () => {
    for (const text of ["$$\ne^{-st} e^{2t} = e^{(2-s)t}.$$", "$$ \ni_{k} = 1$$", "$$a = 1 \\\\ \ne^{x} = 2$$"]) {
      expect(repairLatexEscapes(text), JSON.stringify(text)).toBe(text);
    }
  });

  it("restores ≠ and ∋ with something on their left, with or without an index, and with nothing after them", () => {
    expect(repairLatexEscapes("$$A \ne_{p} B$$ e $a \ne^{*} b$ e $x \ni_{k} y$")).toBe("$$A \\ne_{p} B$$ e $a \\ne^{*} b$ e $x \\ni_{k} y$");
    expect(repairLatexEscapes("$$ \ne = 1$$")).toBe("$$ \\ne = 1$$");
  });

  it("still restores the commands where the text around them needs them", () => {
    expect(repairLatexEscapes("$$\nu = \\frac{1}{T}$$")).toBe("$$\\nu = \\frac{1}{T}$$");
    expect(repairLatexEscapes("$$a \ne b$$ e $x\ni y$ e $\ne$")).toBe("$$a \\ne b$$ e $x\\ni y$ e $\\ne$");
    expect(repairLatexEscapes("$$\nabla f\n$$")).toBe("$$\\nabla f\n$$");
    expect(repairLatexEscapes("$$\n\nu = 1\n$$")).toBe("$$\n\\nu = 1\n$$");
  });

  it("reads a line break before more than one letter as the command: that text is never a formula's", () => {
    expect(repairLatexEscapes("$$\notin$$")).toBe("$$\\notin$$");
    expect(repairLatexEscapes("$$a \\\\\neq z$$")).toBe("$$a \\\\\\neq z$$");
  });

  it("leaves a command that was written out, unless it is \\ne or \\ni with nothing on its left and an exponent after it", () => {
    for (const text of [
      "$$\\notin$$",
      "$\\notin$",
      "$\\ni$",
      "$$\\ni$$",
      "$$\\ne 0$$",
      "$$\\begin{aligned}\na &= b \\\\\n\\neq z\n\\end{aligned}$$",
      "$$a = b \\\\ \\neq z$$",
      "$$a &\\neq b$$",
      "$A \\ne_{p} B$",
      "$a \\ne^{*} b$",
      "$x \\ni_{k} y$",
      "il simbolo $\\ne$",
      "$$\\nu = 1\n$$",
    ]) {
      expect(repairLatexEscapes(text), JSON.stringify(text)).toBe(text);
    }
    expect(repairLatexEscapes("$$\\ne^{-st} e^{2t} = e^{(2-s)t}.$$")).toBe("$$\ne^{-st} e^{2t} = e^{(2-s)t}.$$");
  });

  it("reads \\ne after a written line break that opens a display formula as a line break and e", () => {
    // A structured answer that escaped its line breaks twice: `$$`, a written line break, then `\ne^{x}`.
    expect(repairLatexEscapes(String.raw`$$\n\ne^{x}\n$$`)).toBe("$$\n\ne^{x}\n$$");
    expect(repairLatexEscapes(String.raw`$$\n\ni_{k} = 1\n$$`)).toBe("$$\n\ni_{k} = 1\n$$");
    // With something on its left, or nothing after it, it stays the relation.
    for (const text of [String.raw`$$a \ne^{x}$$`, String.raw`$$\n a \ne^{*} b\n$$`])
      expect(repairLatexEscapes(text), text).toContain(String.raw`\ne^`);
    expect(repairLatexEscapes(String.raw`$$\n\ne 0\n$$`)).toBe("$$\n\\ne 0\n$$");
    // A thin space written with two backslashes is still one.
    expect(repairLatexEscapes(String.raw`$$\n x\\,dx\n$$`)).toBe("$$\n x\\,dx\n$$");
  });

  it("leaves a formula inside Markdown code as written", () => {
    // A LaTeX listing in a fenced block, with a display formula that opens with a line break before e and a `\nu`.
    const listing = "Scrivi così:\n\n```latex\n$$\ne^{x} \\nu\n$$\n```\n";
    expect(repairLatexOutsideCode(listing)).toBe(listing);
    const lost = "Scrivi così:\n\n```latex\n$$a \neq b\n$$\n```\n";
    expect(repairLatexOutsideCode(lost)).toBe(lost);
  });

  it("is the same in a structured answer", () => {
    expect(repairModelStrings({ body: "Quindi\n$$\ne^{-st} e^{2t}\n$$" })).toEqual({ body: "Quindi\n$$\ne^{-st} e^{2t}\n$$" });
  });
});

describe("a backslash written twice", () => {
  // A structured answer is already decoded, so the "\\\\vec" the prompt asks for in JSON stays as two backslashes.
  it("goes back to one before a command inside a formula, so KaTeX does not break the line there", () => {
    expect(repairLatexEscapes("$\\\\vec{A}\\\\cdot\\\\vec{B} = |\\\\vec{A}||\\\\vec{B}|\\\\cos\\\\theta$")).toBe(
      "$\\vec{A}\\cdot\\vec{B} = |\\vec{A}||\\vec{B}|\\cos\\theta$",
    );
    expect(repairLatexEscapes("$$\\\\sqrt{a_x^2 + a_y^2}\\\\hat{u}$$")).toBe("$$\\sqrt{a_x^2 + a_y^2}\\hat{u}$$");
  });

  it("keeps a real line break in a formula, with or without a command after it", () => {
    for (const text of ["$$a = b \\\\ c = d$$", "$$a = b\\\\\n c = d$$", "$$a\\\\\\vec{b}$$", "$a\\\\x$", "$$a\\\\[2pt] b$$"]) {
      expect(repairLatexEscapes(text)).toBe(text);
    }
  });

  it("goes back to one before a spacing command inside a formula, so \\, is a thin space and not a line break and a comma", () => {
    // From a review drill's explanation: drawn as "(c₁ + c₂x)", a line break and ", e^{λx}".
    expect(repairLatexEscapes("$\\Delta = 0$ dà $(c_1 + c_2 x)\\\\,e^{\\lambda x}$.")).toBe("$\\Delta = 0$ dà $(c_1 + c_2 x)\\,e^{\\lambda x}$.");
    expect(repairLatexEscapes("$a\\\\;b\\\\:c\\\\!d$")).toBe("$a\\;b\\:c\\!d$");
    expect(repairModelStrings({ explanation: "$f(x)\\\\,dx$" })).toEqual({ explanation: "$f(x)\\,dx$" });
  });

  it("keeps a real line break followed by a word, a space or a row of an array, and two backslashes before a comma in prose", () => {
    for (const text of ["$$a = b \\\\ c = d$$", "$$a\\\\x + y$$", "$$\\begin{aligned} a &= 1 \\\\ ,b &= 2 \\end{aligned}$$", "Il file è C:\\\\,dati"]) {
      expect(repairLatexEscapes(text), text).toBe(text);
    }
  });

  it("keeps a row break before punctuation inside an environment made of rows, and repairs the thin space outside one", () => {
    for (const text of [
      "$$\\begin{aligned}a&=1\\\\,b&=2\\end{aligned}$$",
      "$$\\begin{cases} x & x>0\\\\;y & x\\le 0\\end{cases}$$",
      "$$\\begin{array}{cc} 1 & 2\\\\!3 & 4 \\end{array}$$",
      "$$\\begin{pmatrix} a \\\\, b \\end{pmatrix}$$",
    ])
      expect(repairLatexEscapes(text), text).toBe(text);
    // After the environment ends, and in a formula with none, the thin space is repaired as before.
    expect(repairLatexEscapes("$$\\begin{aligned}a&=1\\end{aligned}\\\\,dx$$")).toBe("$$\\begin{aligned}a&=1\\end{aligned}\\,dx$$");
    expect(repairLatexEscapes("$$\\int f(x)\\\\,dx$$")).toBe("$$\\int f(x)\\,dx$$");
    // An environment named in the prose, or left open in an earlier formula, is not the one this formula is in.
    expect(repairLatexEscapes(String.raw`Use \begin{aligned} here. $f(x)\\,dx$`)).toBe(String.raw`Use \begin{aligned} here. $f(x)\,dx$`);
    expect(repairLatexEscapes(String.raw`$$\begin{aligned}a&=1$$ e poi $g(x)\\,dx$`)).toBe(String.raw`$$\begin{aligned}a&=1$$ e poi $g(x)\,dx$`);
  });

  it("leaves two backslashes in prose alone", () => {
    expect(repairLatexEscapes("C:\\\\cdot\\\\file")).toBe("C:\\\\cdot\\\\file");
  });

  it("is repaired in every string of a structured answer, matching pairs included", () => {
    const question = { kind: "matching", left: ["$\\\\vec{a}\\\\times\\\\vec{b}$"], pairs: [["$\\\\hat{u}$", "$\\\\sqrt{a}$"]] };
    expect(repairModelStrings(question)).toEqual({
      kind: "matching",
      left: ["$\\vec{a}\\times\\vec{b}$"],
      pairs: [["$\\hat{u}$", "$\\sqrt{a}$"]],
    });
  });
});

describe("a line break written as \\n", () => {
  it("becomes a real line break, so a question's parts are on their own lines", () => {
    expect(repairLatexEscapes("Dati i vettori (1, 2) e (3, −2).\\na) Calcolare il prodotto.\\nb) Il modulo.")).toBe(
      "Dati i vettori (1, 2) e (3, −2).\na) Calcolare il prodotto.\nb) Il modulo.",
    );
    expect(repairLatexEscapes("Prima.\\nNuova riga e poi \\nuovo punto")).toBe("Prima.\nNuova riga e poi \nuovo punto");
  });

  it("reads \\ne) and \\nu) at the start of a list item as a line break outside a formula", () => {
    expect(repairLatexEscapes("d) Il lavoro.\\ne) La forza.\\nu) Altro")).toBe("d) Il lavoro.\ne) La forza.\nu) Altro");
  });

  it("keeps the LaTeX commands that start with n", () => {
    const text = "$\\nabla f \\neq 0$, $\\nu$ e $a \\ne b$ e $\\not\\in A$ e $\\neg p$ e $A \\nsubseteq B$";
    expect(repairLatexEscapes(text)).toBe(text);
  });

  it("keeps a matrix row break that is followed by an n", () => {
    expect(repairLatexEscapes("$$a \\\\n$$")).toBe("$$a \\\\n$$");
  });

  it("leaves code as written", () => {
    expect(repairLatexOutsideCode("`print('a\\nb')` e\\nfine")).toBe("`print('a\\nb')` e\nfine");
  });
});

describe("repairModelStrings and code", () => {
  it("leaves fenced and inline code as the model wrote it", () => {
    const code = { prompt: "```\na\times b\n```\ne `c\times d` e $\theta$" };
    expect(repairModelStrings(code)).toEqual({ prompt: "```\na\times b\n```\ne `c\times d` e $\\theta$" });
  });

  it("repairs prose that starts in the middle of a line after inline code", () => {
    expect(repairModelStrings(["`x`\theta"])).toEqual(["`x`\\theta"]);
  });
});

describe("repairModelStrings", () => {
  it("repairs every string in a nested value and keeps the rest", () => {
    expect(
      repairModelStrings({ stem: "$\theta$", options: ["$\frac{1}{2}$", "x"], n: 3, ok: true, none: null }),
    ).toEqual({ stem: "$\\theta$", options: ["$\\frac{1}{2}$", "x"], n: 3, ok: true, none: null });
  });
});
