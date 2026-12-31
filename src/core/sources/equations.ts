import { createRequire } from "node:module";
import { UNREAD_FORMULA } from "../../shared/unread-formula";

/**
 * Office Math (OMML), the equations of Word and PowerPoint, as LaTeX in the delimiters the app draws. mammoth drops every
 * `m:oMath`, so the equations are taken out of a part's XML before it, and put back in the text it returns.
 *
 * A file is untrusted input. An equation is found with one pass over the XML, parsed on its own by linkedom (which expands
 * no entity a file declares and loads nothing), and given up past the limits below. One that can't be read whole becomes
 * `UNREAD_FORMULA`, never a guess and never nothing.
 */

/** The XML of one equation, how deep its elements go, and the LaTeX it may become. A `$$` block up to 5,600 characters stays whole in a passage (`chunkText`). */
const MAX_XML = 1_000_000;
const MAX_DEPTH = 200;
const MAX_LATEX = 5_000;
/** Inline math longer than this can be cut between two passages (`chunkText`), so it gets a line of its own. */
const MAX_INLINE = 400;

/**
 * `xml` with every equation replaced by what `replace` returns for it. `display` says it is a paragraph of its own
 * (`m:oMathPara`). `xml` is null for an equation of the old editors (Equation 3.0, MathType), which is a picture and a
 * binary object with nothing to read: an `OLEObject` in Word, an `oleObj` in PowerPoint. PowerPoint writes each of its
 * objects twice, for new readers and, in an `mc:Fallback`, for old ones, so the second is left out.
 */
export function replaceEquations(xml: string, replace: (equation: { xml: string | null; display: boolean }) => string): string {
  const tags = /<!--|<!\[CDATA\[|<(\/?)(?:[\w.-]+:)?(?:(oMath(?:Para)?|Fallback)(?=[\s/>])|OLEObject\s(?=[^<>]*\bProgID="(?:Equation|MathType))|(oleObj)\s(?=[^<>]*\bprogId="(?:Equation|MathType)))[^<>]*>/g;
  let out = "";
  let done = 0;
  let open = 0;
  let from = 0;
  let display = false;
  let fallback = false;
  for (let tag = tags.exec(xml); tag; tag = tags.exec(xml)) {
    if (tag[0].startsWith("<!")) {
      const end = xml.indexOf(tag[0] === "<!--" ? "-->" : "]]>", tags.lastIndex);
      if (end < 0) break;
      tags.lastIndex = end;
      continue;
    }
    const empty = tag[0].endsWith("/>");
    if (tag[2] === "Fallback") {
      fallback = !tag[1] && !empty;
      continue;
    }
    if (!tag[2]) {
      // An object inside an equation stays there, for the equation to be given up.
      if (open || tag[1] || (fallback && tag[3])) continue;
      out += xml.slice(done, tag.index) + replace({ xml: null, display: false }) + (empty ? "" : tag[0]);
      done = tags.lastIndex;
      continue;
    }
    if (tag[1]) {
      if (!open) continue;
      open -= 1;
    } else {
      if (!open) {
        out += xml.slice(done, tag.index);
        from = done = tag.index;
        display = tag[2] === "oMathPara";
      }
      if (!empty) open += 1;
    }
    if (open) continue;
    out += replace({ xml: xml.slice(from, tags.lastIndex), display });
    done = tags.lastIndex;
  }
  return out + xml.slice(done);
}

/** An equation as the text of a passage: its formulas in `$…$`, or in `$$…$$` in paragraphs of their own, or `UNREAD_FORMULA`. An empty one is "". */
export function equationText(xml: string | null, display: boolean): string {
  return (
    readable(xml)
      ?.map((latex) => (display || latex.length > MAX_INLINE ? `$$${latex}$$` : `$${latex}$`))
      .join(display ? "\n\n" : " ") ?? UNREAD_FORMULA
  );
}

/** An equation in a cell of a Markdown table, which is one line and ends at any `|`: its formulas in `$…$`, however long, or `UNREAD_FORMULA`. */
export function equationInCell(xml: string | null): string {
  return (
    readable(xml)
      ?.map((latex) => `$${withoutPipes(latex.replace(/\s+/g, " "))}$`)
      .join(" ") ?? UNREAD_FORMULA
  );
}

/** The formulas of an equation, or null when it can't be read. */
function readable(xml: string | null): string[] | null {
  try {
    return xml === null ? null : ommlToLatex(xml);
  } catch {
    // Whatever stopped it (a limit, a picture inside, a private character), the reader is told a formula is missing.
    return null;
  }
}

/** The same LaTeX with its bars written as commands. `\vert` is for math only, so a bar in words is a character code. */
function withoutPipes(latex: string): string {
  return latex.replace(/\\text(?:bf|it)?\{(?:\\.|[^{}\\]|\{[^{}]*\})*\}|\\[^|]|(\\)?\|/g, (found, doubled?: string) =>
    found.startsWith("\\text") ? found.replaceAll("|", "\\char124{}") : !found.endsWith("|") ? found : doubled ? "\\Vert " : "\\vert ",
  );
}

type Style = { sty: string; scr: string; nor: boolean; bold: boolean; italic: boolean };
type Context = {
  /** In the name of a function, whose letters are upright and make one word. */
  name?: boolean;
  /** Directly in a row of an equation array, where `&` aligns; `tagged` when `#` sets the equation's number apart. */
  row?: boolean;
  tagged?: boolean;
  /** Directly in the equation, where a line break starts a new formula. */
  top?: boolean;
};
/** The part of a linkedom element this file uses. */
type Element = { tagName: string; children: Iterable<Element>; attributes: Iterable<{ name: string; value: string }>; textContent: string | null };

const PLAIN: Style = { sty: "", scr: "", nor: false, bold: false, italic: false };
/** Marks a line break between two formulas, and an alignment point of an equation array. No text holds them: `mathText` drops control characters. */
const BREAK = "\u0001";
const ALIGN = "\u0002";

/** The LaTeX of each formula of an `m:oMath` or `m:oMathPara`, none for an empty one. Throws when it can't be read whole. */
export function ommlToLatex(xml: string): string[] {
  if (xml.length > MAX_XML) throw new Error("equation-too-large");
  assertShallow(xml);
  // Loaded on the first equation, not when core starts. The slide reader is synchronous, so this is no `import()`.
  const { DOMParser } = createRequire(import.meta.url)("linkedom") as typeof import("linkedom");
  const root = new DOMParser().parseFromString(xml, "text/xml").documentElement as unknown as Element;
  const equations = nameOf(root) === "oMathPara" ? childrenOf(root).filter((child) => !nameOf(child).endsWith("Pr")) : [root];
  const formulas = equations
    // A break between two equations of a paragraph is a run of its own; either way each line is a formula.
    .flatMap((equation) => sequence(nameOf(equation) === "oMath" ? childrenOf(equation) : [equation], { top: true }).split(BREAK))
    .map((latex) => latex.trim())
    .filter(Boolean);
  if (formulas.some((latex) => latex.length > MAX_LATEX)) throw new Error("equation-too-large");
  return formulas;
}

/**
 * Refuses XML nested past `MAX_DEPTH` before it is parsed: linkedom takes half a minute over 100,000 levels. Comments,
 * character data and tags out of order, which Office never writes in an equation, could hide the depth: they are refused.
 */
function assertShallow(xml: string): void {
  const open: string[] = [];
  for (const piece of xml.split("<").slice(1)) {
    const tag = /^(\/?)([\w.:-]+)(?:[^"'>]|"[^"]*"|'[^']*')*>/.exec(piece);
    if (!tag || (tag[1] && open.pop() !== tag[2])) throw new Error("equation-malformed");
    if (!tag[1] && !tag[0].endsWith("/>")) open.push(tag[2]!);
    if (open.length > MAX_DEPTH) throw new Error("equation-too-deep");
  }
}

const nameOf = (element: Element) => element.tagName.slice(element.tagName.indexOf(":") + 1);
const childrenOf = (element: Element) => [...element.children];
const childOf = (element: Element | undefined, name: string) => element && childrenOf(element).find((child) => nameOf(child) === name);

/** The `val` of a property of a structure (`m:chr` in `m:naryPr`): undefined without it, "" when it is there with no value. */
function property(element: Element, name: string): string | undefined {
  const found = childOf(childOf(element, `${nameOf(element)}Pr`), name);
  return found && valueOf(found);
}
const valueOf = (element: Element) => [...element.attributes].find((attribute) => /(?:^|:)val$/.test(attribute.name))?.value ?? "";
const isOn = (value: string | undefined) => value !== undefined && !/^(?:0|off|false)$/i.test(value);

/** What stands in the document as deleted or moved away, or is no text at all. */
const SKIPPED = new Set(["del", "moveFrom", "instrText", "delText"]);
/** Content with no text to give: a picture, an embedded object, a character named by its place in a symbol font. */
const UNREADABLE = new Set(["drawing", "object", "pict", "sym", "OLEObject"]);

/** Pieces of LaTeX one after the other, kept apart where they would read as something else. */
function join(pieces: string[]): string {
  let out = "";
  for (const piece of pieces) {
    if (!piece) continue;
    // `\lambda` and `x` are two tokens, not `\lambdax`. A command's name is short, so only the end is looked at.
    if (/^[A-Za-z]/.test(piece) && /\\[A-Za-z]+$/.test(out.slice(-40))) out += " ";
    // A prime or a script right after another one is an error: it goes on an empty base.
    else if (out && /^['^_]/.test(piece) && !/[A-Za-z0-9)\]|]$/.test(out)) out += "{}";
    out += piece;
  }
  return out;
}

/** The elements in order. Word splits a word over several runs, so runs of one style are read together. */
function sequence(elements: Element[], context: Context): string {
  const pieces: string[] = [];
  let text = "";
  let style = PLAIN;
  const flush = () => {
    if (text) pieces.push(runText(text, style, context));
    text = "";
  };
  for (const element of elements) {
    if (nameOf(element) !== "r") {
      flush();
      pieces.push(structure(element, { name: context.name }));
      continue;
    }
    const next = styleOf(element);
    if (JSON.stringify(next) !== JSON.stringify(style)) flush();
    style = next;
    text += rawText(element, context);
  }
  flush();
  return join(pieces);
}

/** The characters of a run. */
function rawText(run: Element, context: Context): string {
  return childrenOf(run)
    .map((child) => {
      const name = nameOf(child);
      if (UNREADABLE.has(name)) throw new Error("equation-unreadable");
      if (name === "br" || name === "cr") return context.top ? BREAK : " ";
      if (name === "tab") return "\u2003";
      if (name.endsWith("Pr") || SKIPPED.has(name)) return "";
      return (child.textContent ?? "").replace(/[\u0000-\u001f\u2028\u2029]/g, " ");
    })
    .join("");
}

function styleOf(run: Element): Style {
  const math = childrenOf(run).find((child) => child.tagName === "m:rPr") ?? childOf(run, "rPr");
  const word = childrenOf(run).find((child) => child.tagName === "w:rPr");
  const read = (name: string) => {
    const found = childOf(math, name);
    return found && valueOf(found);
  };
  const normal = isOn(read("nor"));
  const wordOn = (name: string) => {
    const found = childOf(word, name);
    return normal && found !== undefined && isOn(valueOf(found));
  };
  return { sty: read("sty") ?? "", scr: read("scr") ?? "", nor: normal, bold: wordOn("b"), italic: wordOn("i") };
}

/** A run's text, cut at the marks only its place in the equation gives a meaning to. */
function runText(text: string, style: Style, context: Context): string {
  const marks = context.row ? (context.tagged ? /([&#\u0001])/ : /([&\u0001])/) : /(\u0001)/;
  return join(
    text.split(marks).map((part) => {
      if (part === BREAK) return BREAK;
      if (context.row && part === "&") return ALIGN;
      if (context.row && context.tagged && part === "#") return "\\qquad";
      if (style.nor && /\p{L}/u.test(part)) return normalText(part, style);
      return mathText(part, context.name ? { ...style, sty: "p" } : style, context.name === true);
    }),
  );
}

const TEXT_ESCAPES: Record<string, string> = {
  "\\": "\\textbackslash{}", "{": "\\{", "}": "\\}", "%": "\\%", "#": "\\#", "&": "\\&", _: "\\_",
  $: "\\char36{}", "^": "\\textasciicircum{}", "~": "\\textasciitilde{}",
};
const wordy = (text: string) => `\\text{${literal(text)}}`;

/**
 * What a `\text{…}` can't hold: a character of a font's private range, which means nothing outside that font, and the
 * accents KaTeX does not draw there.
 */
const NO_TEXT = /[\p{Co}\u0305\u0309\u030d-\u0326\u0328-\u036f]/u;

function literal(text: string): string {
  if (NO_TEXT.test(text)) throw new Error("equation-unreadable");
  return text.replace(/[\\{}%#&_$^~]/g, (char) => TEXT_ESCAPES[char]!).replace(/[\u200b-\u200f\u2060-\u206f\ufeff]/g, "");
}

function normalText(text: string, style: Style): string {
  const command = style.bold ? "\\textbf" : style.italic ? "\\textit" : "\\text";
  return join(
    // KaTeX draws `≠` or `⟦` in math only, so a sign stands between the words round it.
    text.split(/((?![\0-\x7f])[\p{S}\u203c\u27e6\u27e7\u2983\u2984])/u).map((part, index) => {
      if (index % 2) return sign(part, PLAIN);
      const words = [...part.normalize("NFC")].map((char) => plainOf(char, PLAIN)[0]).join("");
      return words && `${command}{${literal(words.replace(/^(?=\p{M})/u, "◌"))}}`;
    }),
  );
}

/** A table looked up with text of the file, so it has no `constructor` or other name every object answers to. */
const lookup = <T>(entries: Record<string, T>): Record<string, T> => Object.assign(Object.create(null), entries);
const table = (text: string) => {
  const parts = text.trim().split(/\s+/);
  return lookup(Object.fromEntries(parts.flatMap((part, index) => (index % 2 ? [] : [[part, parts[index + 1]!] as const]))));
};

const GREEK = table(`
  α \\alpha β \\beta γ \\gamma δ \\delta ε \\varepsilon ϵ \\epsilon ζ \\zeta η \\eta θ \\theta ϑ \\vartheta ι \\iota κ \\kappa
  ϰ \\varkappa λ \\lambda μ \\mu µ \\mu ν \\nu ξ \\xi ο o π \\pi ϖ \\varpi ρ \\rho ϱ \\varrho σ \\sigma ς \\varsigma τ \\tau
  υ \\upsilon φ \\varphi ϕ \\phi χ \\chi ψ \\psi ω \\omega Γ \\Gamma Δ \\Delta Θ \\Theta Λ \\Lambda Ξ \\Xi Π \\Pi Σ \\Sigma
  Υ \\Upsilon Φ \\Phi Ψ \\Psi Ω \\Omega Ω \\Omega ∇ \\nabla ∂ \\partial
  Α \\mathrm{A} Β \\mathrm{B} Ε \\mathrm{E} Ζ \\mathrm{Z} Η \\mathrm{H} Ι \\mathrm{I} Κ \\mathrm{K} Μ \\mathrm{M} Ν \\mathrm{N}
  Ο \\mathrm{O} Ρ \\mathrm{P} Τ \\mathrm{T} Χ \\mathrm{X}
`);
/** The operators that take limits, in a run or as the sign of an `m:nary`. */
const LARGE = table(`
  ∑ \\sum ∏ \\prod ∐ \\coprod ∫ \\int ∬ \\iint ∭ \\iiint ∮ \\oint ∯ \\oiint ∰ \\oiiint ⋃ \\bigcup ⋂ \\bigcap ⋁ \\bigvee
  ⋀ \\bigwedge ⨁ \\bigoplus ⨂ \\bigotimes ⨀ \\bigodot ⨄ \\biguplus ⨆ \\bigsqcup
`);
const SYMBOLS: Record<string, string> = {
  ...GREEK,
  ...LARGE,
  ...table(`
    \\ \\backslash { \\{ } \\} % \\% # \\# & \\& _ \\_ $ \\char36{} ~ \\sim ^ \\text{\\textasciicircum{}} " \\text{"} \` \\text{\`}
    − - ‐ - ‑ - – - ∗ * ′ ' ″ '' ‴ ''' ⁗ '''' ’ ' ⁄ / ∕ /
    ± \\pm ∓ \\mp × \\times ÷ \\div · \\cdot ⋅ \\cdot ∙ \\cdot • \\bullet ∘ \\circ ⋆ \\star ⊕ \\oplus ⊖ \\ominus ⊗ \\otimes ⊙ \\odot
    ≤ \\leq ≥ \\geq ⩽ \\leqslant ⩾ \\geqslant ≪ \\ll ≫ \\gg ≠ \\neq ≈ \\approx ≃ \\simeq ≅ \\cong ∼ \\sim ≡ \\equiv ∝ \\propto
    ≲ \\lesssim ≳ \\gtrsim ≜ \\triangleq ≐ \\doteq ≺ \\prec ≻ \\succ ≔ \\coloneqq
    ∞ \\infty ∈ \\in ∉ \\notin ∋ \\ni ⊂ \\subset ⊃ \\supset ⊆ \\subseteq ⊇ \\supseteq ⊄ \\not\\subset ∪ \\cup ∩ \\cap ∖ \\setminus
    ∅ \\emptyset ∀ \\forall ∃ \\exists ∄ \\nexists ¬ \\neg ∧ \\wedge ∨ \\vee ⊢ \\vdash ⊨ \\models ⊥ \\perp ∥ \\parallel ‖ \\|
    ∣ \\mid ∠ \\angle ∴ \\therefore ∵ \\because … \\ldots ⋯ \\cdots ⋮ \\vdots ⋱ \\ddots √ \\surd ° \\degree □ \\square ♯ \\sharp
    → \\to ← \\leftarrow ↔ \\leftrightarrow ⇒ \\Rightarrow ⇐ \\Leftarrow ⇔ \\Leftrightarrow ⟶ \\longrightarrow ⟵ \\longleftarrow
    ⟹ \\Longrightarrow ⟺ \\iff ↦ \\mapsto ↑ \\uparrow ↓ \\downarrow ↕ \\updownarrow ↗ \\nearrow ↘ \\searrow ⇌ \\rightleftharpoons
    ⇄ \\rightleftarrows ⇀ \\rightharpoonup ↪ \\hookrightarrow
    ℏ \\hbar ℓ \\ell ℘ \\wp ℜ \\Re ℑ \\Im ℵ \\aleph † \\dagger ‡ \\ddagger
    ⟨ \\langle ⟩ \\rangle 〈 \\langle 〉 \\rangle ⌊ \\lfloor ⌋ \\rfloor ⌈ \\lceil ⌉ \\rceil
  `),
};

/** The names of functions LaTeX knows. Any other name is an `\operatorname`. */
const FUNCTIONS = new Set(
  "sin cos tan cot sec csc arcsin arccos arctan sinh cosh tanh coth log ln lg exp lim limsup liminf max min sup inf det dim ker gcd deg arg hom Pr".split(" "),
);
/** What a limit below or above belongs to as `_` or `^`, not as a note set under it. */
const TAKES_LIMITS = new Set(["lim limsup liminf max min sup inf det gcd Pr".split(" ").map((name) => `\\${name}`), Object.values(LARGE)].flat());

const SUPERSCRIPTS = /[\u00b2\u00b3\u00b9\u2070\u2071\u2074-\u207f]/u;
const SUBSCRIPTS = /[\u2080-\u208e\u2090-\u209c]/u;

const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/** Unicode's mathematical alphabets, in its order: letters from U+1D400, Greek from U+1D6A8, digits from U+1D7CE. */
const ALPHABETS = ["b", "", "bi", "script", "bi script", "fraktur", "double-struck", "b fraktur", "sans-serif", "b sans-serif", "sans-serif", "bi sans-serif", "monospace"];
const GREEK_ALPHABETS = ["b", "", "bi", "b", "bi"];
const DIGIT_ALPHABETS = ["b", "double-struck", "sans-serif", "b", "monospace"];
/** The letters Unicode had before those alphabets, which have holes in their places. ℏ and ℓ are symbols of their own. */
const LETTERLIKE = Object.fromEntries(
  Object.entries({ "double-struck": "ℂℍℕℙℚℝℤ", script: "ℬℰℱℋℐℒℳℛ", fraktur: "ℭℌℨ", "": "ℎ" }).flatMap(([style, chars]) => [...chars].map((char) => [char, style])),
);

/** A character of a mathematical alphabet as the plain one and its style: 𝐅 is a bold F. */
function plainOf(char: string, style: Style): [char: string, style: Style] {
  const code = char.codePointAt(0)!;
  let found: string | undefined = LETTERLIKE[char];
  if (code >= 0x1d400 && code <= 0x1d7ff)
    found =
      code < 0x1d6a4
        ? ALPHABETS[Math.floor((code - 0x1d400) / LETTERS.length)]
        : code < 0x1d6a8
          ? ""
          : code < 0x1d7ca
            ? GREEK_ALPHABETS[Math.floor((code - 0x1d6a8) / 58)]
            : code < 0x1d7cc
              ? "b"
              : DIGIT_ALPHABETS[Math.floor((code - 0x1d7ce) / 10)];
  if (found === undefined) return [char, style];
  const [first = "", second] = found.split(" ");
  const sty = /^bi?$/.test(first) ? first : "";
  return [char.normalize("NFKC"), { ...PLAIN, sty, scr: second ?? (sty ? "" : first) }];
}

const ALPHABET_COMMANDS = lookup<string>({
  script: "\\mathcal", fraktur: "\\mathfrak", "double-struck": "\\mathbb", "sans-serif": "\\mathsf", monospace: "\\mathtt",
});

/** Letters or digits in the style of their run. Plain Latin letters are italic in both Word and LaTeX. */
function styled(latex: string, style: Style): string {
  const alphabet = ALPHABET_COMMANDS[style.scr];
  const bold = style.sty === "b" || style.sty === "bi";
  if (alphabet) return bold ? `\\boldsymbol{${alphabet}{${latex}}}` : `${alphabet}{${latex}}`;
  if (style.sty === "b" && /^[A-Za-z0-9]+$/.test(latex)) return `\\mathbf{${latex}}`;
  if (bold) return `\\boldsymbol{${latex}}`;
  return style.sty === "p" && /^[A-Za-z]/.test(latex) ? `\\mathrm{${latex}}` : latex;
}

/** The text of a run as math: words, numbers and symbols, each as LaTeX writes it. `name` reads words as names of functions. */
function mathText(text: string, base: Style, name: boolean): string {
  const pieces: string[] = [];
  // Letters with their accents, digits, and any other character by itself. Each keeps the style its own character has.
  const units: Array<{ kind: "word" | "digits" | "space" | "sign"; text: string; style: Style }> = [];
  for (const [mark] of text.normalize("NFC").matchAll(/\P{M}\p{M}*|\p{M}+/gu)) {
    const [head, style] = plainOf([...mark][0]!, base);
    const char = head + mark.slice([...mark][0]!.length);
    const kind = /^\p{Script=Latin}/u.test(char) && !SUPERSCRIPTS.test(char) && !SUBSCRIPTS.test(char) && !SYMBOLS[char]
      ? "word"
      : /^[0-9]$/.test(char)
        ? "digits"
        : /^\s$/.test(char)
          ? "space"
          : "sign";
    const last = units.at(-1);
    if (last && last.kind === kind && kind !== "sign" && last.style.sty === style.sty && last.style.scr === style.scr) last.text += char;
    else units.push({ kind, text: char, style });
  }
  const long = (unit: (typeof units)[number] | undefined) => unit?.kind === "word" && unit.text.length > 1 && !FUNCTIONS.has(unit.text);
  units.forEach((unit, index) => {
    const before = units[index - 1];
    const after = units[index + 1];
    if (unit.kind === "word") pieces.push(word(unit.text, unit.style, name));
    else if (unit.kind === "digits") pieces.push(styled(unit.text, unit.style));
    else if (unit.kind === "space") {
      if (/[\u2003\u2001]/.test(unit.text)) pieces.push("\\quad");
      else if (/[\u2002\u2004-\u200a\u202f\u205f]/.test(unit.text)) pieces.push("\\,");
      // LaTeX draws no space in math. One between words or numbers says something; one round a sign is only typing.
      else if (long(before) || long(after) || (before?.kind === "digits" && after?.kind === "digits")) pieces.push("\\ ");
    } else if (unit.text === "," && before?.kind === "digits" && after?.kind === "digits") pieces.push("{,}");
    else pieces.push(sign(unit.text, unit.style));
  });
  return join(mergeScripts(pieces));
}

/** `^{2}` and `^{+}` in a row are one exponent. */
function mergeScripts(pieces: string[]): string[] {
  const out: string[] = [];
  for (const piece of pieces) {
    const last = out.at(-1);
    if (last && /^[\^_]\{/.test(piece) && last.startsWith(piece.slice(0, 2))) out[out.length - 1] = last.slice(0, -1) + piece.slice(2);
    else out.push(piece);
  }
  return out;
}

function word(text: string, style: Style, name: boolean): string {
  if (/^[A-Za-z]+$/.test(text)) {
    if (style.sty === "p" && !style.scr) {
      if (FUNCTIONS.has(text)) return `\\${text}`;
      if (name) return text.length > 1 ? `\\operatorname{${text}}` : `\\mathrm{${text}}`;
    }
    return styled(text, style);
  }
  // A single letter with an accent is a variable (ẋ); more letters are a word (velocità).
  const parts = [...text.matchAll(/\P{M}\p{M}*/gu)].map((match) => match[0]);
  if (parts.length > 1 && !/\p{M}/u.test(text)) return wordy(text);
  return join(
    parts.map((part) => {
      const [letter = "", ...marks] = [...part.normalize("NFD")];
      if (!/^[A-Za-z]$/.test(letter) || !marks.every((mark) => ACCENTS[mark])) return wordy(part);
      return marks.reduce((latex, mark) => `${ACCENTS[mark]![0]}{${latex}}`, styled(letter, style));
    }),
  );
}

/** A character that is no Latin letter, digit or space. */
function sign(text: string, style: Style): string {
  // An accent with no letter before it sits on the circle Unicode has for that.
  if (/^\p{M}/u.test(text)) return sign(`◌${text}`, style);
  const [char = "", ...marks] = [...text];
  if (/^[\u200b-\u200f\u2060-\u206f\ufeff\u00ad]$/.test(text)) return "";
  if (marks.length && marks.every((mark) => ACCENTS[mark]))
    return marks.reduce((latex, mark) => `${ACCENTS[mark]![0]}{${latex}}`, sign(char, style));
  if (SUPERSCRIPTS.test(text)) return `^{${text.normalize("NFKC").replace("−", "-")}}`;
  if (SUBSCRIPTS.test(text)) return `_{${wordySub(text.normalize("NFKC").replace("−", "-"))}}`;
  const fraction = /^(\d+)⁄(\d+)$/.exec(text.normalize("NFKC"));
  if (fraction) return `\\frac{${fraction[1]}}{${fraction[2]}}`;
  const latex = Object.hasOwn(SYMBOLS, text) ? SYMBOLS[text]! : undefined;
  if (latex !== undefined) return GREEK[text] && style.sty !== "p" ? styled(latex, { ...style, scr: "" }) : latex;
  return /^(?:[!-~]|(?!\p{Co})[\p{S}\p{P}])$/u.test(text) ? text : wordy(text);
}
/** ₔ is no letter LaTeX's math has. */
const wordySub = (text: string) => (/^[\x20-\x7e]+$/.test(text) ? text : wordy(text));

/** The command of each accent, for one letter and for more. */
const ACCENTS = lookup<[one: string, more: string]>({
  "\u0300": ["\\grave", "\\grave"],
  "\u0301": ["\\acute", "\\acute"],
  "\u0302": ["\\hat", "\\widehat"],
  "\u0303": ["\\tilde", "\\widetilde"],
  "\u0304": ["\\bar", "\\overline"],
  "\u0305": ["\\bar", "\\overline"],
  "\u0306": ["\\breve", "\\breve"],
  "\u0307": ["\\dot", "\\dot"],
  "\u0308": ["\\ddot", "\\ddot"],
  "\u030a": ["\\mathring", "\\mathring"],
  "\u030c": ["\\check", "\\widecheck"],
  "\u0332": ["\\underline", "\\underline"],
  "\u0338": ["\\not", "\\not"],
  "\u20d6": ["\\overleftarrow", "\\overleftarrow"],
  "\u20d7": ["\\vec", "\\overrightarrow"],
  "\u20db": ["\\dddot", "\\dddot"],
  "\u20dc": ["\\ddddot", "\\ddddot"],
  "\u20e1": ["\\overleftrightarrow", "\\overleftrightarrow"],
});
/** The accents some programs write with a spacing character. */
const ACCENT_ALIASES = lookup<string>({ "^": "\u0302", ˆ: "\u0302", "~": "\u0303", "˜": "\u0303", "¯": "\u0304", "‾": "\u0305", "→": "\u20d7", "⃑": "\u20d7", "˙": "\u0307", "¨": "\u0308" });

/** The commands of a character drawn over or under a group. */
const OVER = table(`⏞ \\overbrace → \\overrightarrow ← \\overleftarrow ↔ \\overleftrightarrow ¯ \\overline ‾ \\overline ⏜ \\overgroup`);
const UNDER = table(`⏟ \\underbrace → \\underrightarrow ← \\underleftarrow ↔ \\underleftrightarrow _ \\underline ⏝ \\undergroup`);

/** What LaTeX can stretch with `\left` and `\right`. */
const DELIMITERS: Record<string, string> = table(`
  ( ( ) ) [ [ ] ] { \\{ } \\} | | │ | ∣ | ‖ \\| ∥ \\| ⌊ \\lfloor ⌋ \\rfloor ⌈ \\lceil ⌉ \\rceil ⟨ \\langle 〈 \\langle < \\langle
  ⟩ \\rangle 〉 \\rangle > \\rangle / / \\ \\backslash ↑ \\uparrow ↓ \\downarrow ↕ \\updownarrow
`);
/** Content taller than a line, which the delimiters round it stretch to. */
const TALL = /\\(?:frac|genfrac|binom|sum|prod|coprod|o?i+nt|big[a-z]+|begin|sqrt|over|under|boxed|mathop|left)/;
const MATRICES = lookup<string>({ "()": "pmatrix", "[]": "bmatrix", "{}": "Bmatrix", "||": "vmatrix", "‖‖": "Vmatrix" });

/** What a script goes on: a letter, a number or a command as it is, anything longer in braces. */
const scripted = (latex: string) => (/^(?:[A-Za-z]|\d+|\\[A-Za-z]+|\\(?:math[a-z]+|boldsymbol|text|operatorname)\{[^{}]*\})$/.test(latex) ? latex : `{${latex}}`);
/** A side of a fraction written on one line. */
const inLine = (latex: string) => (/^[A-Za-z0-9]+$/.test(latex) ? latex : `{${latex}}`);
const exponent = (latex: string) => (/^'+$/.test(latex) ? "\\prime".repeat(latex.length) : latex);

function structure(element: Element, context: Context): string {
  const name = nameOf(element);
  if (name.endsWith("Pr") || SKIPPED.has(name)) return "";
  if (UNREADABLE.has(name)) throw new Error("equation-unreadable");
  const content = (node: Element | undefined, extra: Partial<Context> = {}) =>
    node ? sequence(childrenOf(node), { name: context.name, ...extra }) : "";
  const part = (child: string, extra: Partial<Context> = {}) => content(childOf(element, child), extra);
  const scripts = (down: string, up: string) => (down ? `_{${down}}` : "") + (up ? `^{${exponent(up)}}` : "");

  switch (name) {
    case "f": {
      const type = property(element, "type");
      const [top, bottom] = [part("num"), part("den")];
      if (type === "lin" || type === "skw") return `${inLine(top)}/${inLine(bottom)}`;
      return type === "noBar" ? `\\genfrac{}{}{0pt}{}{${top}}{${bottom}}` : `\\frac{${top}}{${bottom}}`;
    }
    case "sSup":
      return `${scripted(part("e"))}^{${exponent(part("sup"))}}`;
    case "sSub":
      return `${scripted(part("e"))}_{${part("sub")}}`;
    case "sSubSup":
      return `${scripted(part("e"))}_{${part("sub")}}^{${exponent(part("sup"))}}`;
    case "sPre":
      return join([`{}_{${part("sub")}}^{${exponent(part("sup"))}}`, part("e")]);
    case "rad": {
      const degree = isOn(property(element, "degHide")) ? "" : part("deg");
      const index = /^[A-Za-z0-9]*$/.test(degree) ? degree : `{${degree}}`;
      return `\\sqrt${index ? `[${index}]` : ""}{${part("e")}}`;
    }
    case "nary": {
      const chr = property(element, "chr") ?? "∫";
      const integral = /^[∫∬∭∮∯∰]$/u.test(chr);
      const operator = chr === "" ? "{}" : (LARGE[chr] ?? `\\mathop{${mathText(chr, PLAIN, false)}}`);
      // LaTeX sets the limits of an integral beside it and any other's below and above: only the other way is written out.
      const under = property(element, "limLoc") ?? (integral ? "subSup" : "undOvr");
      const place = chr === "" ? "" : under === "undOvr" && (integral || !LARGE[chr]) ? "\\limits" : under === "subSup" && !integral ? "\\nolimits" : "";
      const down = isOn(property(element, "subHide")) ? "" : part("sub");
      const up = isOn(property(element, "supHide")) ? "" : part("sup");
      const limits = scripts(down, up);
      return join([operator + (limits ? place : "") + limits, part("e")]);
    }
    case "func":
      return join([part("fName", { name: true }), part("e", { name: false })]);
    case "limLow":
    case "limUpp": {
      const low = name === "limLow";
      const under = part("lim", { name: false });
      const over = part("e");
      const mark = low ? "_" : "^";
      // Some programs write a brace over or under a group as its limit.
      const group = (low ? UNDER : OVER)[under];
      if (group) return `${group}{${over}}`;
      if (TAKES_LIMITS.has(over) || new RegExp(low ? "^\\\\underbrace\\{" : "^\\\\overbrace\\{").test(over)) return `${over}${mark}{${under}}`;
      const operator = /^\\operatorname(\{[^{}]*\})$/.exec(over);
      if (operator) return `\\operatorname*${operator[1]}${mark}{${under}}`;
      return `${low ? "\\underset" : "\\overset"}{${under}}{${over}}`;
    }
    case "acc": {
      const chr = property(element, "chr") || "\u0302";
      const inner = part("e");
      const command = ACCENTS[ACCENT_ALIASES[chr] ?? chr]?.[scripted(inner) === inner && !/^\d\d/.test(inner) ? 0 : 1];
      return command ? `${command}{${inner}}` : `\\overset{${mathText(chr, PLAIN, false)}}{${inner}}`;
    }
    case "bar":
      return `${property(element, "pos") === "top" ? "\\overline" : "\\underline"}{${part("e")}}`;
    case "groupChr": {
      const chr = property(element, "chr") ?? "⏟";
      const top = property(element, "pos") === "top";
      const inner = part("e");
      if (!chr) return inner;
      const command = (top ? OVER : UNDER)[chr];
      return command ? `${command}{${inner}}` : `${top ? "\\overset" : "\\underset"}{${mathText(chr, PLAIN, false)}}{${inner}}`;
    }
    case "borderBox": {
      const inner = part("e");
      const on = (prop: string) => isOn(property(element, prop));
      const [up, down] = [on("strikeBLTR"), on("strikeTLBR")];
      const crossed = up || down ? `${up && down ? "\\xcancel" : up ? "\\cancel" : "\\bcancel"}{${inner}}` : inner;
      return ["hideTop", "hideBot", "hideLeft", "hideRight"].every(on) ? crossed : `\\boxed{${crossed}}`;
    }
    case "phant": {
      const show = property(element, "show");
      return show === undefined || isOn(show) ? part("e") : `\\phantom{${part("e")}}`;
    }
    case "m":
    case "eqArr": {
      const rows = rowsOf(element, content);
      if (name === "m") return grid("matrix", rows);
      if (rows.length === 1 && !rows[0]!.includes(ALIGN)) return rows[0]!;
      return rows.some((row) => row.includes(ALIGN)) ? grid("aligned", rows) : grid("array", rows, "{l}");
    }
    case "d":
      return delimited(element, content);
    case "AlternateContent":
      return content(childOf(element, "Fallback") ?? childOf(element, "Choice"));
    default: {
      // An argument, a box, a tracked insertion, or an element this file doesn't know: what is in it, in order.
      const children = childrenOf(element);
      return children.length ? content(element) : mathText(element.textContent ?? "", PLAIN, false);
    }
  }
}

type Content = (node: Element | undefined, extra?: Partial<Context>) => string;

/** The rows of a matrix or an equation array, their cells separated by `ALIGN`. */
function rowsOf(element: Element, content: Content): string[] {
  if (nameOf(element) === "m")
    return childrenOf(element)
      .filter((row) => nameOf(row) === "mr")
      .map((row) => childrenOf(row).filter((cell) => nameOf(cell) === "e").map((cell) => content(cell)).join(ALIGN));
  const tagged = isOn(property(element, "maxDist"));
  return childrenOf(element).filter((row) => nameOf(row) === "e").map((row) => content(row, { row: true, tagged }));
}

/** An environment made of rows. A row that starts with `[` or `*` would be read as an option of the `\\` before it. */
function grid(environment: string, rows: string[], options = ""): string {
  const separator = environment.endsWith("matrix") ? " & " : "&";
  const lines = rows.map((row) => row.replaceAll(ALIGN, separator).replace(/^(?=[[*])/, "{}"));
  return `\\begin{${environment}}${options}${lines.join(" \\\\ ")}\\end{${environment}}`;
}

/** Content in delimiters, as the environment LaTeX has for it when it has one. */
function delimited(element: Element, content: Content): string {
  const begin = property(element, "begChr") ?? "(";
  const end = property(element, "endChr") ?? ")";
  const parts = childrenOf(element).filter((child) => nameOf(child) === "e");
  const inside = parts.length === 1 ? childrenOf(parts[0]!).filter((child) => !nameOf(child).endsWith("Pr")) : [];
  const only = inside.length === 1 ? inside[0]! : undefined;
  const kind = only && nameOf(only);
  if (only && kind === "m" && MATRICES[begin + end]) return grid(MATRICES[begin + end]!, rowsOf(only, content));
  if (only && (kind === "m" || kind === "eqArr") && begin === "{" && end === "") {
    const rows = rowsOf(only, content);
    if (rows.every((row) => row.split(ALIGN).length <= 2)) return grid("cases", rows);
  }
  if (only && kind === "f" && begin + end === "()" && property(only, "type") === "noBar")
    return `\\binom{${content(childOf(only, "num"))}}{${content(childOf(only, "den"))}}`;

  const bodies = parts.map((child) => content(child));
  const separator = property(element, "sepChr") ?? "|";
  const written = (char: string) => DELIMITERS[char] ?? mathText(char, PLAIN, false);
  const between = (tall: boolean) =>
    bodies.flatMap((body, index) => (index === 0 ? [body] : [tall && DELIMITERS[separator] ? `\\middle${DELIMITERS[separator]}` : written(separator), body]));
  const stretches = [begin, end].every((char) => char === "" || DELIMITERS[char]) && bodies.some((body) => TALL.test(body));
  return stretches
    ? join([`\\left${DELIMITERS[begin] ?? "."}`, ...between(true), `\\right${DELIMITERS[end] ?? "."}`])
    : join([written(begin), ...between(false), written(end)]);
}
