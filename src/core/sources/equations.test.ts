import { strToU8, zipSync } from "fflate";
import katex from "katex";
import { PNG } from "pngjs";
import { describe, expect, it } from "vitest";
import { UNREAD_FORMULA } from "../../shared/unread-formula";
import { chunkText } from "./chunk";
import { extractDocx, extractPptx, scanPictures } from "./documents";
import { equationText, ommlToLatex, replaceEquations } from "./equations";
import { docxOf, pptxOf } from "./test-office";

/** Parses in KaTeX, with its errors thrown. Returns the LaTeX so a table can compare it too. */
function drawn(latex: string): string {
  katex.renderToString(latex, { displayMode: true, throwOnError: true, strict: "ignore" });
  katex.renderToString(latex, { displayMode: false, throwOnError: true, strict: "ignore" });
  return latex;
}

/** The same check for thousands of formulas: MathML alone, which costs a fraction of the page's HTML and parses the same. */
const parses = (latex: string) => katex.renderToString(latex, { throwOnError: true, strict: "ignore", output: "mathml" });

// Short builders for the Office Math elements, as Word writes them.
const esc = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
const pr = (name: string, props: Record<string, string>) =>
  `<m:${name}>${Object.entries(props).map(([key, value]) => `<m:${key} m:val="${esc(value)}"/>`).join("")}<m:ctrlPr><w:rPr><w:rFonts w:ascii="Cambria Math"/></w:rPr></m:ctrlPr></m:${name}>`;
const r = (text: string, props = "") => `<m:r>${props ? `<m:rPr>${props}</m:rPr>` : ""}<w:rPr><w:rFonts w:ascii="Cambria Math"/></w:rPr><m:t xml:space="preserve">${esc(text)}</m:t></m:r>`;
const plain = (text: string) => r(text, '<m:sty m:val="p"/>');
const e = (...content: string[]) => `<m:e>${content.join("")}</m:e>`;
const at = (name: string, ...content: string[]) => `<m:${name}>${content.join("")}</m:${name}>`;
const f = (num: string, den: string, type?: string) => at("f", type ? pr("fPr", { type }) : "", at("num", num), at("den", den));
const sup = (base: string, up: string) => at("sSup", e(base), at("sup", up));
const sub = (base: string, down: string) => at("sSub", e(base), at("sub", down));
const nary = (props: Record<string, string>, down: string, up: string, body: string) =>
  at("nary", pr("naryPr", props), at("sub", down), at("sup", up), e(body));
const d = (props: Record<string, string>, ...parts: string[]) => at("d", pr("dPr", props), ...parts.map((part) => e(part)));
const m = (...rows: string[][]) => at("m", ...rows.map((row) => at("mr", ...row.map((cell) => e(cell)))));
const func = (name: string, body: string) => at("func", at("fName", name), e(body));
const eqArr = (...rows: string[]) => at("eqArr", ...rows.map((row) => e(row)));
const math = (...content: string[]) => at("oMath", ...content);

describe("Word equations as LaTeX", () => {
  const cases: Array<[what: string, omml: string, latex: string]> = [
    ["a run", r("a+b=c"), "a+b=c"],
    ["Greek letters and symbols", r("α≤Ω·∞→∂ψ"), "\\alpha\\leq\\Omega\\cdot\\infty\\to\\partial\\psi"],
    ["a Greek letter and a Latin one", r("λx"), "\\lambda x"],
    ["a run split in two by Word", r("B") + r("i=1"), "Bi=1"],
    ["characters LaTeX reads as commands", r("50%#1_a{b}\\c&d~e"), "50\\%\\#1\\_a\\{b\\}\\backslash c\\&d\\sim e"],
    ["a dollar sign, which would end the formula", r("5$"), "5\\char36{}"],
    ["a caret, which is no conjunction", r("a^b") + r("∧c"), "a\\text{\\textasciicircum{}}b\\wedge c"],
    ["a decimal comma", r("3,14+f(x,y)"), "3{,}14+f(x,y)"],
    ["a minus sign and primes", r("−x′+y″"), "-x'+y''"],
    ["characters that are scripts already", r("CO₂+m²+Ca²⁺"), "CO_{2}+m^{2}+Ca^{2+}"],
    ["a letter with its accent in the text", r("ẋ+x̄"), "\\dot{x}+\\bar{x}"],
    ["mathematical alphabets in the text", r("𝑥∈ℝ, 𝐅=𝟐𝛼"), "x\\in\\mathbb{R},\\mathbf{F}=\\mathbf{2}\\alpha"],
    ["words with accents", r("velocità"), "\\text{velocità}"],
    ["function application signs", r("f\u2061(x)\u200b"), "f(x)"],

    ["a fraction", f(r("hL"), r("λ")), "\\frac{hL}{\\lambda}"],
    ["a linear fraction", f(r("a+b"), r("c"), "lin"), "{a+b}/c"],
    ["a skewed fraction", f(r("1"), r("2"), "skw"), "1/2"],
    ["a fraction with no bar", f(r("a"), r("b"), "noBar"), "\\genfrac{}{}{0pt}{}{a}{b}"],
    ["a binomial", d({}, f(r("n"), r("k"), "noBar")), "\\binom{n}{k}"],

    ["a superscript", sup(r("x"), r("2")), "x^{2}"],
    ["a subscript", sub(r("λ"), r("max")), "\\lambda_{max}"],
    ["both scripts", at("sSubSup", e(r("x")), at("sub", r("i")), at("sup", r("2"))), "x_{i}^{2}"],
    ["scripts before the base", at("sPre", at("sub", r("6")), at("sup", r("14")), e(r("C"))), "{}_{6}^{14}C"],
    ["a script on a script", sup(sup(r("e"), r("x")), r("2")), "{e^{x}}^{2}"],
    ["a script on a number", sup(r("30"), r("°")), "30^{\\degree}"],
    ["a script on a longer base", sup(r("ab"), r("2")), "{ab}^{2}"],
    ["a prime after a script", sup(r("x"), r("2")) + r("'+1"), "x^{2}{}'+1"],
    ["a prime as the script", sup(r("f"), r("′")) + r("(x)"), "f^{\\prime}(x)"],
    ["an empty script", sup(r("x"), ""), "x^{}"],

    ["a square root", at("rad", pr("radPr", { degHide: "1" }), "<m:deg/>", e(r("x"))), "\\sqrt{x}"],
    ["a root with its degree", at("rad", at("deg", r("n")), e(r("x"))), "\\sqrt[n]{x}"],
    ["a degree with a bracket", at("rad", at("deg", r("a[1]")), e(r("x"))), "\\sqrt[{a[1]}]{x}"],

    ["an integral, Word's default", at("nary", at("sub", r("0")), at("sup", r("∞")), e(r("f"))), "\\int_{0}^{\\infty}f"],
    ["a sum", nary({ chr: "∑", limLoc: "undOvr" }, r("i=1"), r("n"), r("i")), "\\sum_{i=1}^{n}i"],
    ["limits beside a sum", nary({ chr: "∑", limLoc: "subSup" }, r("i"), "", r("i")), "\\sum\\nolimits_{i}i"],
    ["limits under an integral", nary({ chr: "∮", limLoc: "undOvr", supHide: "1" }, r("γ"), "", r("f")), "\\oint\\limits_{\\gamma}f"],
    ["an operator LaTeX has no name for", nary({ chr: "⨊", limLoc: "undOvr" }, r("i"), "", r("x")), "\\mathop{⨊}\\limits_{i}x"],

    ["delimiters", r("f") + d({}, r("x")), "f(x)"],
    ["delimiters round something tall", d({ begChr: "[", endChr: "]" }, f(r("a"), r("b"))), "\\left[\\frac{a}{b}\\right]"],
    ["delimiters with a separator", d({ begChr: "⟨", endChr: "⟩", sepChr: "|" }, r("a"), r("b")), "\\langle a|b\\rangle"],
    ["a tall separator", d({ sepChr: "|" }, f(r("a"), r("b")), r("c")), "\\left(\\frac{a}{b}\\middle|c\\right)"],
    ["a delimiter on one side", d({ begChr: "", endChr: "|" }, f(r("a"), r("b"))), "\\left.\\frac{a}{b}\\right|"],
    ["delimiters LaTeX can't stretch", d({ begChr: "«", endChr: "»" }, f(r("a"), r("b"))), "«\\frac{a}{b}»"],

    ["a matrix", m([r("a"), r("b")], [r("c"), ""]), "\\begin{matrix}a & b \\\\ c & \\end{matrix}"],
    ["a matrix in brackets", d({ begChr: "[", endChr: "]" }, m([r("1"), r("0")], [r("0"), r("1")])), "\\begin{bmatrix}1 & 0 \\\\ 0 & 1\\end{bmatrix}"],
    ["a row that starts with a bracket", m([r("a")], [r("[b]")]), "\\begin{matrix}a \\\\ {}[b]\\end{matrix}"],
    ["an equation array", eqArr(r("x&=1"), r("y&=2")), "\\begin{aligned}x&=1 \\\\ y&=2\\end{aligned}"],
    ["an equation array with nothing to align", eqArr(r("x"), r("y")), "\\begin{array}{l}x \\\\ y\\end{array}"],
    ["a definition by cases", d({ begChr: "{", endChr: "" }, eqArr(r("x,&x≥0"), r("-x,&x<0"))), "\\begin{cases}x,&x\\geq0 \\\\ -x,&x<0\\end{cases}"],
    ["a numbered equation", at("eqArr", pr("eqArrPr", { maxDist: "1" }), e(r("E=m#") + d({}, r("1")))), "E=m\\qquad(1)"],

    ["a named function", func(plain("sin"), r("x")), "\\sin x"],
    ["a function with an Italian name", func(plain("sen"), r("x")), "\\operatorname{sen}x"],
    ["a power of a function", func(sup(plain("cos"), r("2")), r("θ")), "\\cos^{2}\\theta"],
    ["a limit", func(at("limLow", e(plain("lim")), at("lim", r("x→0"))), r("f")), "\\lim_{x\\to0}f"],
    ["a limit of a function LaTeX has no name for", func(at("limLow", e(plain("argmax")), at("lim", r("x"))), r("f")), "\\operatorname*{argmax}_{x}f"],
    ["something under a letter", at("limLow", e(r("A")), at("lim", r("n"))), "\\underset{n}{A}"],
    ["something over a sign", at("limUpp", e(r("=")), at("lim", r("H"))), "\\overset{H}{=}"],

    ["a hat, Word's default accent", at("acc", e(r("x"))), "\\hat{x}"],
    ["a vector", at("acc", pr("accPr", { chr: "\u20d7" }), e(r("F"))), "\\vec{F}"],
    ["a vector over two letters", at("acc", pr("accPr", { chr: "\u20d7" }), e(r("AB"))), "\\overrightarrow{AB}"],
    ["an accent LaTeX has no name for", at("acc", pr("accPr", { chr: "♯" }), e(r("x"))), "\\overset{\\sharp}{x}"],
    ["a bar over", at("bar", pr("barPr", { pos: "top" }), e(r("x"))), "\\overline{x}"],
    ["a bar under, Word's default", at("bar", e(r("x"))), "\\underline{x}"],
    ["a brace with a note", at("limLow", e(at("groupChr", pr("groupChrPr", { chr: "⏟" }), e(r("a+b")))), at("lim", r("n"))), "\\underbrace{a+b}_{n}"],
    ["a brace written as a limit", at("limLow", e(at("limLow", e(r("a+b")), at("lim", r("⏟")))), at("lim", r("n"))), "\\underbrace{a+b}_{n}"],
    ["an arrow over", at("groupChr", pr("groupChrPr", { chr: "→", pos: "top" }), e(r("AB"))), "\\overrightarrow{AB}"],
    ["a box", at("box", e(r("a=b"))), "a=b"],
    ["a border", at("borderBox", e(r("a=b"))), "\\boxed{a=b}"],
    ["a cancelled term", at("borderBox", pr("borderBoxPr", { hideTop: "1", hideBot: "1", hideLeft: "1", hideRight: "1", strikeBLTR: "1" }), e(r("x"))), "\\cancel{x}"],
    ["a phantom", at("phant", pr("phantPr", { show: "0" }), e(r("x"))), "\\phantom{x}"],

    ["normal text", r("se x > 0_%", "<m:nor/>"), "\\text{se x > 0\\_\\%}"],
    ["signs among normal text", r("se a ≠ b", "<m:nor/>"), "\\text{se a }\\neq\\text{ b}"],
    ["upright letters", plain("d") + r("x"), "\\mathrm{d}x"],
    ["bold", r("Fα1", '<m:sty m:val="b"/>'), "\\mathbf{F}\\boldsymbol{\\alpha}\\mathbf{1}"],
    ["bold italic", r("v", '<m:sty m:val="bi"/>'), "\\boldsymbol{v}"],
    ["script", r("L", '<m:scr m:val="script"/>'), "\\mathcal{L}"],
    ["double-struck", r("R", '<m:scr m:val="double-struck"/>'), "\\mathbb{R}"],
    ["fraktur", r("g", '<m:scr m:val="fraktur"/>'), "\\mathfrak{g}"],

    ["structures inside structures", f(at("rad", at("deg"), e(sup(r("x"), f(r("1"), r("2"))))), nary({ chr: "∑" }, r("k"), "", sub(r("a"), r("k")))), "\\frac{\\sqrt{x^{\\frac{1}{2}}}}{\\sum_{k}a_{k}}"],
    ["an unknown element, whose text stays", at("future", e(r("a"))) + "<m:other>b</m:other>", "ab"],
    ["deleted text, which is not in the document", r("a") + `<w:del w:id="1">${r("b")}</w:del>`, "a"],
  ];

  it.each(cases)("%s", (_, omml, latex) => {
    expect(drawn(ommlToLatex(math(omml)).join())).toBe(latex);
  });

  it.each([
    ["italic", ""],
    ["upright", '<m:sty m:val="p"/>'],
    ["bold", '<m:sty m:val="b"/>'],
    ["script", '<m:scr m:val="script"/>'],
    ["normal text", "<m:nor/>"],
  ])("writes something KaTeX draws, with no dollar sign, for every character it reads, in %s", (_, style) => {
    const characters = [
      ...Array.from({ length: 0x3000 - 0x20 }, (_, n) => n + 0x20),
      ...Array.from({ length: 0x400 }, (_, n) => n + 0x1d400),
      0x4e2d, 0xfb01, 0xff0b, 0x1f600,
    ]
      .filter((code) => (code < 0x7f || code > 0x9f) && /\P{Cn}/u.test(String.fromCodePoint(code)))
      .map((code) => String.fromCodePoint(code));
    // On its own, after a letter and before one, with a script between: where an accent, a prime or a script could break.
    const square = sup(r("y"), r("2"));
    const fails = (some: string[]) => {
      try {
        const latex = ommlToLatex(math(...some.flatMap((char) => [r(char, style), square, r(`x${char}`, style), square, r(`${char}z`, style), square]))).join();
        parses(latex);
        return latex.includes("$");
      } catch {
        return true;
      }
    };
    const failed: string[] = [];
    // The only characters it gives up on, for the mark of an unread formula: rare accents and private fonts.
    const unread = /[\p{M}\p{Co}]/u;
    // Many in one formula, and one by one only where such a formula fails.
    for (let from = 0; from < characters.length; from += 24) {
      const some = characters.slice(from, from + 24);
      if (fails(some)) failed.push(...some.filter((char) => fails([char]) && !(unread.test(char) && equationText(math(r(`x${char}`, style)), false) === UNREAD_FORMULA)));
    }
    expect(failed.map((char) => char.codePointAt(0)!.toString(16))).toEqual([]);
  }, 60_000);

  it("writes something KaTeX draws for every structure inside every other", () => {
    const wraps: Array<(x: string) => string> = [
      (x) => f(x, x),
      (x) => f(x, x, "noBar"),
      (x) => f(x, x, "lin"),
      (x) => sup(x, x),
      (x) => at("sSubSup", e(x), at("sub", x), at("sup", x)),
      (x) => at("sPre", at("sub", x), at("sup", x), e(x)),
      (x) => at("rad", at("deg", x), e(x)),
      (x) => nary({ chr: "∑" }, x, x, x),
      (x) => nary({ chr: "" }, x, x, x),
      (x) => d({}, x, x),
      (x) => d({ begChr: "{", endChr: "" }, eqArr(x, `${r("&")}${x}`)),
      (x) => d({ begChr: "|", endChr: "|" }, m([x, x], [x, x])),
      (x) => eqArr(x, x),
      (x) => func(x, x),
      (x) => at("limLow", e(x), at("lim", x)),
      (x) => at("limUpp", e(x), at("lim", x)),
      (x) => at("acc", e(x)),
      (x) => at("bar", e(x)),
      (x) => at("groupChr", e(x)),
      (x) => at("borderBox", e(x)),
      (x) => at("phant", pr("phantPr", { show: "0" }), e(x)),
    ];
    const leaves = ["", r("x"), r("'"), r("²"), r("["), plain("lim"), r("a b", "<m:nor/>")];
    for (const outer of wraps)
      for (const inner of wraps) {
        // Each leaf in its own copy, all in one formula.
        const omml = math(...leaves.flatMap((leaf) => [r("a"), outer(inner(leaf)), inner(leaf), r("'")]));
        const latex = ommlToLatex(omml).join();
        expect(() => parses(latex), latex).not.toThrow();
      }
  }, 60_000);

  it("splits an equation Word breaks over lines into a formula a line", () => {
    const omml = `<m:oMathPara><m:oMathParaPr><m:jc m:val="left"/></m:oMathParaPr>${math(r("a=b"), "<m:r><w:br/></m:r>", r("=c"))}${math(r("d"))}</m:oMathPara>`;
    expect(ommlToLatex(omml)).toEqual(["a=b", "=c", "d"]);
    expect(equationText(omml, true)).toBe("$$a=b$$\n\n$$=c$$\n\n$$d$$");
  });

  it("marks what it can't read, and says nothing for an empty equation", () => {
    expect(equationText(math(r("x")), false)).toBe("$x$");
    expect(equationText(math(), false)).toBe("");
    // A picture, a symbol of a private font, and nesting or length past the limits.
    for (const omml of [
      math(r("x"), "<m:r><w:drawing/></m:r>"),
      math(r("\uf061")),
      math('<m:r><w:sym w:font="Symbol" w:char="F061"/></m:r>'),
      math("<m:e>".repeat(50_000), r("x"), "</m:e>".repeat(50_000)),
      math(r("x+".repeat(5_000))),
      math(f(r("x"), r("y")).repeat(3_000)),
      math(r("x").repeat(20_000)),
    ])
      expect(equationText(omml, true)).toBe(UNREAD_FORMULA);
  });

  it("reads a structure whose character is a name every object has", () => {
    const over = at("groupChr", pr("groupChrPr", { chr: "constructor", pos: "bot" }), e(r("x")));
    const accent = at("acc", pr("accPr", { chr: "constructor" }), e(r("x")));
    const sum = nary({ chr: "constructor" }, r("i"), r("n"), r("x"));
    const fence = d({ begChr: "constructor", endChr: "toString" }, r("x"));
    const run = r("x", '<m:scr m:val="constructor"/>');
    const matrix = d({ begChr: "const", endChr: "ructor" }, m([r("x")]));
    for (const omml of [over, accent, sum, fence, run, matrix]) expect(equationText(math(omml), false)).not.toContain("native code");
  });

  it("gives up an equation that hides how deep it is, before parsing it", () => {
    const deep = (open: string) => open.repeat(30_000) + r("x") + "</m:box>".repeat(30_000);
    const started = performance.now();
    for (const omml of [deep('<m:box a="/>">'), deep("<m:box><!--</m:box>-->"), deep("<m:box></m:e>")]) expect(equationText(math(omml), false)).toBe(UNREAD_FORMULA);
    expect(performance.now() - started).toBeLessThan(1000);
    expect(ommlToLatex(`<m:oMath><m:r><m:t a="/>">x</m:t></m:r></m:oMath>`)).toEqual(["x"]);
  });

  it("does not expand the entities a file declares", () => {
    expect(equationText(math("<m:r><m:t>&bomb;</m:t></m:r>"), false)).toBe("$\\&bomb;$");
  });
});

describe("Word files with equations", () => {
  const M = 'xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math"';
  const read = async (parts: Array<string | { xml: string }>) =>
    (await extractDocx(docxOf(parts))).pages.map((page) => page.text).join("\n\n");
  const t = (text: string) => `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`;
  const biot = `<m:oMath ${M}>${r("Bi=")}${f(r("h") + sub(r("L"), r("c")), r("λ"))}</m:oMath>`;

  it("keeps an equation in its sentence, and one of its own paragraph on its own line", async () => {
    const text = await read([
      { xml: `<w:p>${t("Il numero di Biot è ")}${biot}${t(", dove ")}<m:oMath ${M}>${sub(r("L"), r("c"))}</m:oMath>${t(" è la lunghezza caratteristica.")}</w:p>` },
      { xml: `<w:p><m:oMathPara ${M}>${biot.replace(` ${M}`, "")}</m:oMathPara></w:p>` },
      "Se Bi &lt; 0,1 il corpo è isotermo.",
    ]);
    expect(text).toBe(
      "Il numero di Biot è $Bi=\\frac{hL_{c}}{\\lambda}$, dove $L_{c}$ è la lunghezza caratteristica.\n\n$$Bi=\\frac{hL_{c}}{\\lambda}$$\n\nSe Bi < 0,1 il corpo è isotermo.",
    );
  });

  it("reads equations in tables, headings, footnotes and text boxes once each", async () => {
    const x = (name: string) => `<m:oMath ${M}>${r(name)}</m:oMath>`;
    const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
    const heading = `<w:p><w:pPr><w:pStyle w:val="H"/></w:pPr>${t("Legge ")}<m:oMathPara ${M}>${x("h")}</m:oMathPara></w:p>`;
    const table = `<w:tbl><w:tr><w:tc><w:p>${x("a")}</w:p></w:tc><w:tc><w:p>${x("b")}</w:p></w:tc></w:tr></w:tbl>`;
    const box = `<w:p><w:r><mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><mc:Choice Requires="wps"><w:p>${x("k")}</w:p></mc:Choice><mc:Fallback><w:p>${x("k")}</w:p></mc:Fallback></mc:AlternateContent></w:r></w:p>`;
    const file = docxOf(
      [{ xml: heading }, { xml: table }, { xml: box }, { xml: `<w:p>${t("Nota")}<w:r><w:footnoteReference w:id="2"/></w:r></w:p>` }],
      {
        "word/styles.xml": `<w:styles ${W}><w:style w:type="paragraph" w:styleId="H"><w:name w:val="heading 1"/></w:style></w:styles>`,
        "word/footnotes.xml": `<w:footnotes ${W}><w:footnote w:id="2"><w:p>${x("n")}</w:p></w:footnote></w:footnotes>`,
      },
    );
    const extracted = await extractDocx(file);
    expect(extracted.pages[0]).toMatchObject({ section: "Legge $h$", locator: { heading: "Legge $h$" } });
    const text = extracted.pages.map((page) => page.text).join("\n\n");
    for (const name of ["a", "b", "k", "n"]) expect(text.split(`$${name}$`)).toHaveLength(2);
  });

  it("keeps formulas that touch, and prices beside them, from reading as one", async () => {
    const text = await read([
      { xml: `<w:p><m:oMath ${M}>${r("a")}</m:oMath><m:oMath ${M}>${r("b")}</m:oMath>${t(" costa 5 $ e ")}<m:oMath ${M}>${r("c")}</m:oMath></w:p>` },
      "Qui 7 $ resta com'è.",
    ]);
    expect(text).toBe("$a$ $b$ costa 5 \\$ e $c$\n\nQui 7 $ resta com'è.");
  });

  it("gives a long equation a line of its own, so a passage never cuts it", async () => {
    const long = Array.from({ length: 150 }, (_, n) => `x_${n} + `).join("");
    const text = await read([{ xml: `<w:p>${t("Allora ")}<m:oMath ${M}>${r(long)}</m:oMath>${t("fine.")}</w:p>` }, "Parola ".repeat(400)]);
    const whole = /\$\$[^$]+\$\$/.exec(text)?.[0];
    expect(whole?.length).toBeGreaterThan(400);
    expect(chunkText(text).some((chunk) => chunk.text.includes(whole!))).toBe(true);
  });

  it("leaves a mark for an equation it can't read and for one made with the old equation editors", async () => {
    const old = `<w:r><w:object><o:OLEObject xmlns:o="urn:schemas-microsoft-com:office:office" Type="Embed" ProgID="Equation.DSMT4" ObjectID="_1"/></w:object></w:r>`;
    const text = await read([
      { xml: `<w:p>${t("Vale ")}<m:oMath ${M}>${r("\uf061")}</m:oMath>${t("(1) e ")}${old}${t(".")}</w:p>` },
      { xml: `<w:p>${t("Foglio ")}${old.replace("Equation.DSMT4", "Excel.Sheet.12")}${t("allegato.")}</w:p>` },
    ]);
    expect(text).toBe(`Vale ${UNREAD_FORMULA} (1) e ${UNREAD_FORMULA}.\n\nFoglio allegato.`);
  });

  it("counts a page of equations as text, not as a scan to read by OCR", async () => {
    const picture = PNG.sync.write(new PNG({ width: 1, height: 1 }));
    const extracted = await extractDocx(docxOf([picture, { xml: `<w:p>${biot}${t(" ")}${biot}</w:p>` }]));
    expect(extracted.scanned).toBe(false);
  });

  it("finds equations in linear time in XML that repeats unclosed tags, and leaves that XML as it is", () => {
    const started = performance.now();
    for (const tag of ["<m:oMath ", "<m:oMath>", "</m:oMath>", "<!-- ", "<![CDATA[", "<o:OLEObject ", "<p:oleObj ", "<mc:Fallback>", "<m:oMath xmlns:m='"]) {
      const hostile = tag.repeat(100_000);
      expect(replaceEquations(hostile, () => "") === hostile).toBe(true);
    }
    expect(performance.now() - started).toBeLessThan(1500);
  });

  it("leaves comments and character data alone", () => {
    const xml = "<a><!-- <m:oMath/> --><![CDATA[<m:oMath/>]]><m:oMath/></a>";
    expect(replaceEquations(xml, () => "X")).toBe("<a><!-- <m:oMath/> --><![CDATA[<m:oMath/>]]>X</a>");
  });

  it("reads the equations of a slide, and does not send their pictures to OCR", () => {
    const slide = pptxOf([{ text: "Numero di Biot" }]);
    expect(extractPptx(slide).pages[0]?.text).toBe("Numero di Biot");
    const run = (text: string) => `<a:r><a:t>${text}</a:t></a:r>`;
    const equation = `<a14:m xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main"><m:oMathPara ${M}>${biot}</m:oMathPara></a14:m>`;
    const file = zipSync({
      "ppt/presentation.xml": strToU8(`<p:presentation><p:sldIdLst><p:sldId r:id="rId1"/></p:sldIdLst></p:presentation>`),
      "ppt/_rels/presentation.xml.rels": strToU8(`<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>`),
      "ppt/slides/_rels/slide1.xml.rels": strToU8(`<Relationships><Relationship Id="rId2" Target="../media/image1.png"/></Relationships>`),
      "ppt/media/image1.png": PNG.sync.write(new PNG({ width: 1, height: 1 })),
      "ppt/slides/slide1.xml": strToU8(
        `<p:sld><mc:AlternateContent><mc:Choice Requires="a14"><p:sp><a:p>${run("Biot")}${equation}${run("basso")}</a:p></p:sp></mc:Choice><mc:Fallback><p:sp><a:blip r:embed="rId2"/><a:p>${run(" ")}</a:p></p:sp></mc:Fallback></mc:AlternateContent></p:sld>`,
      ),
    });
    const extracted = extractPptx(file);
    expect(extracted.pages[0]?.text).toBe("Biot\n\n$$Bi=\\frac{hL_{c}}{\\lambda}$$\n\nbasso");
    expect(extracted.scanned).toBe(false);
    expect(scanPictures(file, ".pptx")).toEqual([]);
  });

  it("leaves a mark for an equation of the old editors in a slide, and one mark though PowerPoint writes it twice", () => {
    const text = (inner: string) => `<a:r><a:t>${inner}</a:t></a:r>`;
    const object = (progId: string, copy = "") =>
      `<p:graphicFrame><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/presentationml/2006/ole"><p:oleObj spid="_x0000_s1026" name="Equation" r:id="rId3" imgW="1" imgH="1" progId="${progId}"><p:embed/>${copy}</p:oleObj></a:graphicData></a:graphic></p:graphicFrame>`;
    const twice = (progId: string) =>
      object(progId).replace(/<p:oleObj[\s\S]*<\/p:oleObj>/, (own) => `<mc:AlternateContent><mc:Choice Requires="v">${own}</mc:Choice><mc:Fallback>${own.replace("<p:embed/>", "<p:embed/><p:pic/>")}</mc:Fallback></mc:AlternateContent>`);
    const read = (inner: string) => extractPptx(pptxOf([{ text: `</a:t></a:r>${inner}<a:r><a:t>` }])).pages[0]?.text;
    for (const progId of ["Equation.3", "Equation.DSMT4", "MathType 6.0 Equation"]) {
      expect(read(text("Legge di Fourier") + object(progId) + text("in regime"))).toBe(`Legge di Fourier ${UNREAD_FORMULA} in regime`);
      expect(read(text("Legge di Fourier") + twice(progId))).toBe(`Legge di Fourier ${UNREAD_FORMULA}`);
    }
    expect(read(text("Foglio") + twice("Excel.Sheet.12") + text("allegato"))).toBe("Foglio allegato");
    // An equation written for old readers only, with nothing beside it, is still read.
    const omml = `<mc:AlternateContent><mc:Choice Requires="a14"><a14:m><m:oMath ${M}>${r("z")}</m:oMath></a14:m></mc:Choice><mc:Fallback>${text("")}</mc:Fallback></mc:AlternateContent>`;
    expect(read(omml + object("Equation.3"))).toBe(`$z$ ${UNREAD_FORMULA}`);
  });

  it("reads the pictures of a slide whose only text is the marks of old equations", () => {
    const picture = PNG.sync.write(new PNG({ width: 1, height: 1 }));
    const objects = `</a:t></a:r>${'<p:oleObj r:id="rId3" progId="Equation.3"><p:embed/></p:oleObj>'.repeat(6)}<a:r><a:t>`;
    const file = pptxOf([{ text: objects, pictures: [picture] }]);
    expect(extractPptx(file)).toMatchObject({ scanned: true, pages: [{ text: Array(6).fill(UNREAD_FORMULA).join(" ") }] });
    expect(scanPictures(file, ".pptx")).toHaveLength(1);
  });

  it("puts each equation of a slide on its line, and keeps a price beside one from reading as math", () => {
    const text = (inner: string) => `<a:r><a:t>${inner}</a:t></a:r>`;
    const alone = (name: string) => `<a14:m><m:oMathPara ${M}>${math(r(name))}</m:oMathPara></a14:m>`;
    const inline = `<a14:m><m:oMath ${M}>${r("z")}</m:oMath></a14:m>`;
    const read = (inner: string) => extractPptx(pptxOf([{ text: `</a:t></a:r>${inner}<a:r><a:t>` }])).pages[0]?.text;
    expect(read(text("A") + alone("x") + alone("y") + text("B"))).toBe("A\n\n$$x$$\n\n$$y$$\n\nB");
    expect(read(text("Costa 5$, dove") + inline + text("è il costo"))).toBe("Costa 5\\$, dove $z$ è il costo");
    const started = performance.now();
    read(text(" ".repeat(200_000)) + inline + text("fine"));
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
