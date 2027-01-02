import { repairLatexOutsideCode } from "./latex-repair";
import { mathSpans, normalizeMathDelimiters, resolveBookRefs } from "./math-delimiters";

export const SIGNS: Record<string, string> = {
  cdot: "·", times: "×", div: "÷", pm: "±", mp: "∓", leq: "≤", le: "≤", geq: "≥", ge: "≥", neq: "≠", ne: "≠",
  approx: "≈", sim: "∼", equiv: "≡", propto: "∝", infty: "∞", to: "→", rightarrow: "→", leftarrow: "←",
  Rightarrow: "⇒", Leftrightarrow: "⇔", sum: "∑", prod: "∏", int: "∫", partial: "∂", nabla: "∇", circ: "°",
  degree: "°", perp: "⊥", parallel: "∥", ldots: "…", dots: "…", cdots: "…", in: "∈", forall: "∀", exists: "∃",
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ε", varepsilon: "ε", zeta: "ζ", eta: "η", theta: "θ",
  vartheta: "θ", iota: "ι", kappa: "κ", lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", pi: "π", rho: "ρ", sigma: "σ",
  tau: "τ", phi: "φ", varphi: "φ", chi: "χ", psi: "ψ", omega: "ω", Gamma: "Γ", Delta: "Δ", Theta: "Θ",
  Lambda: "Λ", Xi: "Ξ", Pi: "Π", Sigma: "Σ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
};
/**
 * Signs a label shows that the words read aloud (`math-words`, which reads `SIGNS`) have no word for yet: there a formula
 * with one of them gets no reading, and a bare sign would be a wrong one.
 */
const LABEL_SIGNS: Record<string, string> = {
  oint: "∮", iint: "∬", iiint: "∭", oiint: "∯", coprod: "∐", bigcup: "⋃", bigcap: "⋂",
  cup: "∪", cap: "∩", setminus: "∖", subset: "⊂", subseteq: "⊆", supset: "⊃", supseteq: "⊇", notin: "∉", ni: "∋",
  emptyset: "∅", varnothing: "∅", neg: "¬", lnot: "¬", land: "∧", wedge: "∧", lor: "∨", vee: "∨", nexists: "∄",
  simeq: "≃", cong: "≅", ll: "≪", gg: "≫", lesssim: "≲", gtrsim: "≳", leqslant: "≤", geqslant: "≥",
  ast: "∗", star: "⋆", bullet: "•", oplus: "⊕", ominus: "⊖", otimes: "⊗", odot: "⊙", angle: "∠", mid: "|", therefore: "∴", because: "∵",
  longrightarrow: "→", longleftarrow: "←", leftrightarrow: "↔", mapsto: "↦", uparrow: "↑", downarrow: "↓", rightleftharpoons: "⇌",
  Leftarrow: "⇐", implies: "⇒", impliedby: "⇐", iff: "⇔", Longrightarrow: "⇒",
  vdots: "⋮", ddots: "⋱", hbar: "ℏ", ell: "ℓ", langle: "⟨", rangle: "⟩", lfloor: "⌊", rfloor: "⌋", lceil: "⌈", rceil: "⌉",
  upsilon: "υ", varpi: "ϖ", varrho: "ϱ", varsigma: "ς", Upsilon: "Υ",
};
/** The sign a LaTeX command stands for in a label, if it has one. */
export function signOf(name: string): string | undefined {
  return Object.hasOwn(SIGNS, name) ? SIGNS[name] : Object.hasOwn(LABEL_SIGNS, name) ? LABEL_SIGNS[name] : undefined;
}
// Commands that only style their argument: the argument is the reading.
const WRAPPERS =
  "text|textbf|textit|textrm|mathrm|mathbf|mathit|mathsf|mathtt|mathbb|mathcal|boldsymbol|operatorname|vec|hat|bar|dot|ddot|overline|underline|tilde|overrightarrow|mathop|widehat|widetilde";

// For a title: the accent a command puts over a single letter, and the characters that have a subscript or a superscript form.
const ACCENTS: Record<string, string> = { bar: "\u0304", overline: "\u0304", vec: "\u20d7", overrightarrow: "\u20d7", hat: "\u0302", widehat: "\u0302", tilde: "\u0303", widetilde: "\u0303", dot: "\u0307", ddot: "\u0308" };
const SUBSCRIPTS = "0123456789+-=()aehijklmnoprstuvx";
const SUBSCRIPT_GLYPHS = "₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎ₐₑₕᵢⱼₖₗₘₙₒₚᵣₛₜᵤᵥₓ";
const SUPERSCRIPTS = "0123456789+-=()ni";
const SUPERSCRIPT_GLYPHS = "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁿⁱ";

// A script glyph after the space a command left in front of it.
const SCRIPT_AFTER_SPACE = new RegExp(` ([${SUBSCRIPT_GLYPHS}${SUPERSCRIPT_GLYPHS}])`, "gu");

/** `text` with every character of it in `from` written as the one at the same place in `to`; `null` when one has no form. */
function setScript(text: string, from: string, to: string): string | null {
  let out = "";
  for (const char of text) {
    const at = from.indexOf(char);
    if (at < 0) return null;
    out += to[at];
  }
  return out;
}

// A subscript or an exponent, which an accent over several letters leaves alone.
const SCRIPT = "[_^](?:\\{[^{}]*\\}|.)";

/**
 * `inner` with the accent of command `name`, as a title writes it. Over one letter it is a combining mark, with or without
 * an index ("v⃗₁"). Over more letters, an arrow stands before them ("→AB": one over each would read as two vectors), a bar
 * lies over each, and the hat of an angle sits on its vertex ("AB̂C"). Any other accent is left out.
 */
function accented(name: string, inner: string): string {
  const mark = ACCENTS[name];
  if (!mark) return inner;
  // Commands first: in "\omega_1" the accent goes over the letter, and in "A_\alpha" the index is one sign.
  const arg = inner.replace(/\\([A-Za-z]+)\s*/g, (command, sign: string) => signOf(sign) ?? command);
  if ([...arg].length === 1) return arg + mark;
  const letters = arg.replace(new RegExp(`${SCRIPT}|['\\s]`, "g"), "");
  if ([...letters].length === 1) return arg.replace(new RegExp(`(${SCRIPT})|[^'\\s]`, "gu"), (sign, script?: string) => script ?? `${sign}${mark}`);
  if (!/^\p{L}{2,}$/u.test(letters)) return inner;
  if (name === "vec" || name === "overrightarrow") return `→${arg}`;
  if (name === "bar" || name === "overline")
    return arg.replace(new RegExp(`(${SCRIPT})|\\p{L}`, "gu"), (letter, script?: string) => script ?? `${letter}\u0305`);
  if ((name === "hat" || name === "widehat") && /^\p{Lu}{3}$/u.test(arg)) return `${arg[0]}${arg[1]}${mark}${arg[2]}`;
  return arg;
}

/**
 * One formula as text a screen reader says well: no backslashes, grouping braces or dollar signs. With `glyphs` it is the text a
 * title shows instead: an accent (`accented`) and a subscript or an exponent that has a Unicode form are written as those
 * characters ("x̄", "σₓ", "m²"), an index that has none stays "_x".
 */
export function spokenFormula(latex: string, glyphs = false): string {
  // One token as an argument, with no braces around it: `\vec\omega`, `\hat u`, `\frac12`, `\sqrt5`.
  const token = "(\\\\[A-Za-z]+|[A-Za-z0-9])";
  let out = latex
    // The braces of a set are signs of the formula, not LaTeX's grouping: they wait as two private characters.
    .replace(/\\([\\{}])/g, (match, sign: string) => (sign === "{" ? "\uE000" : sign === "}" ? "\uE001" : match))
    .replace(new RegExp(`\\\\(${WRAPPERS})(?![A-Za-z])\\s*${token}`, "g"), "\\$1{$2}")
    .replace(new RegExp(`\\\\([dt]?frac)(?![A-Za-z])\\s*([A-Za-z0-9])\\s*([A-Za-z0-9])`, "g"), "\\$1{$2}{$3}")
    .replace(new RegExp(`\\\\sqrt(?![A-Za-z])\\s*([A-Za-z0-9])`, "g"), "\\sqrt{$1}");
  // The braces of a subscript or an exponent may stand inside: `\overline{A_{1}B}`.
  const wrapper = new RegExp(`\\\\(${WRAPPERS})\\s*\\{((?:[_^]\\{[^{}]*\\}|[^{}])*)\\}`, "g");
  // An argument may hold one level of braces of its own: `\frac{v^{2}}{2}`.
  const argument = "\\{((?:[^{}]|\\{[^{}]*\\})*)\\}";
  const fraction = new RegExp(`\\\\[dt]?frac\\s*${argument}\\s*${argument}(\\s*[A-Za-z\\\\])?`, "g");
  const root = new RegExp(`\\\\sqrt\\s*${argument}`, "g");
  // As text to read, a sum over or under a fraction line or a root keeps its brackets, and so does a product under one:
  // (a+b)/c is not a+b/c.
  const sum = /.[+\-±∓]|\\(?:pm|mp)(?![A-Za-z])/;
  const single = /^(?:\\partial\s*)?(?:\\[A-Za-z]+|[A-Za-z0-9.,']+)(?:[_^](?:[A-Za-z0-9]|\{[^{}]*\}))*$/;
  const group = (part: string, under = false) =>
    glyphs && (under ? !single.test(part.trim()) : sum.test(part.trim())) ? `(${part.trim()})` : part;
  // Innermost first: a command inside another one's argument is read before the outer one.
  for (let pass = 0; pass < 6; pass += 1) {
    const before = out;
    out = out
      // A command name before the argument would swallow its first letter: `\cdot\vec{b}` must not read `\cdotb`.
      .replace(wrapper, (_, name: string, inner: string, at: number, whole: string) => {
        const arg = glyphs ? accented(name, inner) : inner;
        // An arrow before a segment stands apart from the factor before it.
        const gap = arg.startsWith("→") && /[\p{L}\p{N}}]/u.test(whole[at - 1] ?? "") ? " " : "";
        return `${/[A-Za-z]/.test(whole[at - 1] ?? "") ? "{}" : ""}${gap}${arg}`;
      })
      .replace(fraction, (match: string, top: string, bottom: string, next = "", at: number, whole: string) => {
        const read = `${group(top)}/${group(bottom, true)}`;
        // An index or an exponent after the fraction belongs to all of it: (a/b)² is not a/b².
        if (glyphs && !next && /^\s*[\^_]/.test(whole.slice(at + match.length))) return `(${read})`;
        return `${read}${glyphs && next ? " " : ""}${next}`;
      })
      .replace(root, (_, inner: string) => `√${group(inner, true)}`);
    if (out === before) break;
  }
  out = out
    .replace(/\\(?:left|right|big|Big|bigg|Bigg|displaystyle|textstyle|limits|nolimits)(?![A-Za-z])\s*/g, "")
    .replace(/\\(?:quad|qquad)\b/g, " ")
    .replace(/\\[ ,;:!]|~/g, " ")
    .replace(/\\\\/g, " ")
    .replace(/\\([A-Za-z]+)/g, (_, name: string) => ` ${signOf(name) ?? name} `)
    .replace(/([\^_])\{([^{}]*)\}|([\^_])([A-Za-z0-9+\-=()])/g, (match, mark1?: string, braced?: string, mark2?: string, one?: string) => {
      const mark = mark1 ?? mark2!;
      const body = braced ?? one!;
      if (!glyphs) return braced === undefined ? match : `${mark}${body}`;
      const glyph = mark === "_" ? setScript(body.trim(), SUBSCRIPTS, SUBSCRIPT_GLYPHS) : setScript(body.trim(), SUPERSCRIPTS, SUPERSCRIPT_GLYPHS);
      // An exponent of more than one character keeps its brackets, e^(kx), and an index of letters reads well without: v_eq.
      const bracketed = mark === "^" ? [...body.trim()].length > 1 : /[^A-Za-z0-9 ]/.test(body.trim().slice(1));
      return glyph ?? (bracketed ? `${mark}(${body.trim()})` : `${mark}${body.trim()}`);
    })
    .replace(/[{}\\]/g, "")
    .replace(/\uE000\s*/g, "{")
    .replace(/\s*\uE001/g, "}");
  // A command at the edge of a bracket left a space inside it.
  if (glyphs) out = out.replace(/\(\s+/g, "(").replace(/\s+\)/g, ")");
  // A sign written before a subscript or an exponent gave it a space of its own: "σ _x" is "σ_x".
  return out.replace(/\s+/g, " ").replace(/ ([\^_])/g, "$1").replace(glyphs ? SCRIPT_AFTER_SPACE : /$^/, "$1").trim();
}

// Bold or code marks round words: `**…**` or `__…__`, one mark of a pair a cut left alone, and backticks. Two stars between
// letters or digits on both sides are a power ("2**3"), and a lone lower-case word between underscores is a name in code
// ("__init__").
const CODE = /(`+)(.+?)\1|`/g;
const BOLD = /(?<![\p{L}\p{N}*])\*\*(?=[^\s*])(.+?)(?<=\S)\*\*|\*\*(?=[^\s*])(.+?)(?<=\S)\*\*(?![\p{L}\p{N}*])/gu;
const UNDERSCORED = /(?<![\p{L}\p{N}_])__(?![a-z_]+__)(?=\S)(.+?)(?<=\S)__(?![\p{L}\p{N}_])/gu;
const LONE = /(?<![^\s(«"“'])\*\*(?=[^\s*])|(?<=[^\s*])\*\*(?![^\s.,;:!?)»"”'])/g;
// What stands for a formula, or for a piece of code, while the marks round it are read.
const HELD = "\uE002";

/** The text with every formula in it written by `formula`, and the bold and code marks round its words gone. */
function plainLabel(input: string, formula: (raw: string) => string): string {
  const text = resolveBookRefs(repairLatexOutsideCode(/\\[([]/.test(input) ? normalizeMathDelimiters(input) : input)).replaceAll(HELD, "");
  const held: string[] = [];
  const hold = (words: string) => `${HELD}${held.push(words) - 1}${HELD}`;
  // Code can hold a formula, so what was held can hold something itself.
  const written = (words: string): string =>
    words.replace(new RegExp(`${HELD}(\\d+)${HELD}`, "g"), (_, at: string) => written(held[Number(at)]!));
  let out = "";
  let at = 0;
  for (const [start, end] of mathSpans(text)) {
    const raw = text.slice(start, end);
    // The first price of a range or a list, "$10-$20", is no formula. "$2+$3" is one, with a digit after it.
    if (/^\$\d[\d.,\s]*[-–—/:;~&]?\$$/.test(raw) && /\d/.test(text[end] ?? "")) continue;
    out += text.slice(at, start) + hold(formula(raw));
    at = end;
  }
  const plain = (out + text.slice(at))
    .replace(CODE, (_mark, _ticks, code?: string) => (code ? hold(code) : ""))
    .replace(BOLD, (_mark, first?: string, second?: string) => first ?? second!)
    .replace(UNDERSCORED, "$1")
    .replace(LONE, "");
  return written(plain).replace(/\s+/g, " ").trim();
}

/**
 * Markdown with `$…$` formulas as plain text: the formulas spoken as signs and words, no marks round bold words or code.
 * Every label that can only be plain text comes from here: an accessible name, a title, a concept in an exported map.
 */
export function spokenText(input: string, glyphs = false): string {
  return plainLabel(input, (raw) => spokenFormula(raw.startsWith("$$") ? raw.slice(2, -2) : raw.slice(1, -1), glyphs));
}

/** The text with its formulas as they are, for a label that draws them (`MathText`), and no marks round bold words or code. */
export function withoutMarks(input: string): string {
  return plainLabel(input, (raw) => raw);
}

/** A name or a label as the screen shows it in plain text: its formulas as readable signs, bold and code marks gone. */
export function titleText(input: string): string {
  return spokenText(input, true);
}

/**
 * A chat's name from the words the student selected or the question stem: formulas as readable text ("x̄", "σₓ"), no `$`,
 * one line, and at most `max` characters cut at a word. A formula cut off by the caller (an opening `$` never closed) is
 * dropped, so no half a formula is left in the name.
 */
export function plainTitle(input: string, max = 80): string {
  // Offsets are read in the text the spans were found in: a book reference changes the length of the text before it.
  let text = resolveBookRefs(repairLatexOutsideCode(input));
  const spans = mathSpans(text);
  const dangling = lastOpenDollar(text, spans);
  if (dangling >= 0) text = text.slice(0, dangling);
  const plain = spokenText(text, true);
  if ([...plain].length <= max) return plain;
  const cut = [...plain].slice(0, max - 1).join("");
  const word = cut.lastIndexOf(" ");
  return `${(word > 0 ? cut.slice(0, word) : cut).trimEnd()}…`;
}

/**
 * A chat's stored title as plain text. One taken from a question, typed by the student or stored before titles were written as
 * plain text can hold formulas and bold marks.
 */
export function shownTitle(title: string | null): string | null {
  return title && /[$*_`\\]/.test(title) ? plainTitle(title, 200) : title;
}

/** Where a `$` that opens no complete formula sits, or -1. An escaped `\$` is a dollar sign. */
function lastOpenDollar(text: string, spans: Array<[number, number]>): number {
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== "$" || text[i - 1] === "\\" || spans.some(([start, end]) => i >= start && i < end)) continue;
    // A dollar sign followed by a space or a digit and a space is a price, not an opening.
    if (/^\$\d*(?:[.,]\d+)?(?:\s|$)/.test(text.slice(i))) continue;
    return i;
  }
  return -1;
}
