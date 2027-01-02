import { foldText } from "../../shared/fold-text";
import { mathSpans, normalizeMathDelimiters } from "../../shared/math-delimiters";
import { stripPassageRefsOutsideCode } from "../../shared/smart-text";
import { clozeAnswer, clozeTerms, isCloze } from "./cloze";
import { answerFormulas, formulaKey } from "./formulaAnswer";

/**
 * Whether two flashcards ask the same thing, for every place that adds cards a model wrote: the chat, a subject, a text
 * or a selection, and a book. Adding a repeat is a nuisance, and dropping a card that only looks like one loses it, so
 * in doubt both stay.
 *
 * - Fronts that differ in case, spacing, punctuation, articles or the words that only ask ("Che cos'è …?",
 *   "Enuncia …", "Definition of …") are the same card, whatever the answers say. Where one has a loose "a" and the other
 *   a loose "e", which can be articles and can be symbols, the answers decide.
 * - Fronts that differ in the number of a noun, in a word for the kind of answer ("formula", "legge", "come si
 *   calcola") or in which part comes first are the same card only when the answers agree.
 * - Any other word, number or symbol makes another card: isotherm and isobar, with and without, $n$ and $n+1$.
 */

/** Words that carry no meaning of their own here. "with", "to" and "and" go, because "without", "from" and "or" stay. */
const NOISE = new Set(
  (
    "il lo la gli le l i un uno una di del dello della dei degli delle dell d a ad al allo alla ai agli alle all " +
    "in nel nello nella nei negli nelle nell con col per tra fra e ed che cosa cos qual quale quali è sono era erano sia si " +
    "the an of s is are was were be do does did in at with for to into between and you we what which " +
    "enuncia enunciato enunciare dice dicono afferma affermano stabilisce stabiliscono definisci definizione definizioni definisce " +
    "definire significa intende intendi define definition definitions defined"
  ).split(" "),
);
/** "State Boyle's law", "what does it mean?": words that only ask here, and mean something in "a state function". */
const ASKS = /^\s*[Ss]tate(?=\s+(?:the\s|\p{Lu}))|(?<=\b[Dd]oes\s.*)\b(?:state|mean)(?=\W*$)/gu;
/** The end of an English question that asks for something else than its noun: "What is a capacitor for?", "What does an enzyme do?". */
const ENDS = /(?<!\p{L})(?:for|to|of|with|in|at|into|between|do)(?=[^\p{L}\p{N}]*$)/iu;
/** Articles and conjunctions that are also names of quantities, where nothing around them tells which. */
const LOOSE = /(?<![\p{L}'’])(?:[aei]|^\s*[AEI])(?![\p{L}'’])/gu;
/** What makes a text an expression, where brackets say what goes with what: an operation, or a bracket right after a name or a formula. */
const OPERATION = /^[-+=<>≤≥≠±^/]$/;
const ARGUMENT = /[\p{L}'’$]\(/u;
/** Words that say what kind of answer is wanted. Two fronts that differ only in these are one card if the answers agree. */
const KIND = new Set(
  (
    "come quanto quanta quanti quante formula formule equazione equazioni espressione relazione legge leggi principio teorema regola " +
    "vale valgono valore calcola calcolano calcolare scrive scrivi esprime spiega descrivi ricorda significato " +
    "how much many formula formulas equation equations expression relation relationship law laws principle theorem rule states say says " +
    "value calculate calculated compute computed write written expressed explain describe recall meaning"
  ).split(" "),
);
/** The forms of a preposition whose meaning stays: the work done by the gas is not the work done on it. */
const ONE_FORM: Record<string, string> = Object.fromEntries([
  ..."dal dallo dalla dai dagli dalle dall".split(" ").map((word) => [word, "da"]),
  ..."sul sullo sulla sui sugli sulle sull".split(" ").map((word) => [word, "su"]),
]);
/** Words that give an order a meaning, so the same words in another order are another card. */
const DIRECTED = new Set(["da", "su", "rispetto", "verso", "from", "by", "on", "onto", "respect", "than", "più", "meno", "more", "less"].map(foldText));
/** Words that turn an answer around. */
const NEGATION = new Set(["non", "no", "mai", "senza", "not", "never", "without", "nor", "nessun", "nessuno", "nessuna"]);
/** A front that compares two things, which can be named in either order. */
const COMPARES =
  /\b(?:differenz[ae]|distinzione|confronto) (?:tra|fra)\b|\b(?:differences?|distinction|comparison) between\b|\b(?:distingu\p{L}+|confronta|compare)(?!\p{L})/u;

const SUPERSCRIPTS = "⁰¹²³⁴⁵⁶⁷⁸⁹";
const SUBSCRIPTS = "₀₁₂₃₄₅₆₇₈₉";
const GREEK: Record<string, string> = Object.fromEntries(
  (
    "α alpha β beta γ gamma δ delta ε varepsilon ζ zeta η eta θ theta κ kappa λ lambda μ mu µ mu ν nu ξ xi π pi ρ rho σ sigma τ tau φ varphi " +
    "ϕ phi χ chi ψ psi ω omega Γ Gamma Δ Delta ∆ Delta Θ Theta Λ Lambda Ξ Xi Π Pi Σ Sigma Φ Phi Ψ Psi Ω Omega"
  )
    .split(" ")
    .reduce<Array<[string, string]>>((pairs, item, i, all) => (i % 2 ? pairs : [...pairs, [item, `\\${all[i + 1]!}`]]), []),
);
const GREEK_LETTER = new RegExp(`[${Object.keys(GREEK).join("")}]`, "gu");

/** A formula's symbols, so "$n+1$" and "n + 1" read alike. A subscript's mark goes: "$CO_2$" is "CO2". */
function mathWords(latex: string): string[] {
  return (
    formulaKey(latex.replace(/\\[dt]frac(?![A-Za-z])/g, "\\frac").replace(/\\([lg])eq(?![A-Za-z])/g, "\\$1e")).match(
      /\\[A-Za-z]+|[A-Za-z]+|\d+(?:[.,]\d+)*|[^\s_\uE000]/g,
    ) ?? []
  );
}

/**
 * Words, commands, numbers and the signs that change what a sentence says. A dash, a slash, an exclamation mark and an
 * apostrophe are signs only beside a symbol or a number: "n-1", "a/b", "-273", "f(-x)", "n!", "f'(x)", not "Gay-Lussac".
 */
const PROSE = new RegExp(
  [
    String.raw`\\[A-Za-z]+`,
    String.raw`\p{L}+`,
    String.raw`\d+(?:[.,]\d+)*`,
    String.raw`[+=<>≤≥≠±^%°∞∂∇∫∑∏√→⇌|]`,
    String.raw`(?<=(?<!\p{L})(?:\p{L}|\d)\s?)[-−/](?=\s?(?:\p{L}(?!\p{L})|\d|\\))`,
    String.raw`(?<=^|[\s=<>≤≥,])[-−](?=\d|\\|\p{L}(?!\p{L}))`,
    String.raw`(?<=\()[-−]|[()[\]]`,
    String.raw`(?<=(?<!\p{L})[\p{L}\d])!`,
    String.raw`(?<=(?<!\p{L})\p{L})'(?=\()`,
  ].join("|"),
  "gu",
);

function proseWords(text: string): string[] {
  const prose = text
    .normalize("NFC")
    .replace(/[‘’ʼ]/g, "'")
    .replace(new RegExp(`[${SUPERSCRIPTS}]+`, "g"), (run) => `^${[...run].map((digit) => SUPERSCRIPTS.indexOf(digit)).join("")}`)
    .replace(new RegExp(`[${SUBSCRIPTS}]`, "g"), (digit) => String(SUBSCRIPTS.indexOf(digit)))
    .replace(GREEK_LETTER, (letter) => `${GREEK[letter]!} `);
  // Capitals tell CO from Co and $P$ from $p$, but a front all in capitals says nothing with them.
  const shouted = !/\p{Ll}/u.test(prose.replace(/\\[A-Za-z]+/g, "")) && /\p{L}{4}/u.test(prose);
  const words: string[] = [];
  for (const { 0: word, index } of prose.matchAll(PROSE)) {
    if (!/^\p{L}/u.test(word)) {
      words.push(word === "−" ? "-" : word);
      continue;
    }
    const plain = foldText(word);
    // "A" and "I" open a sentence as words; inside one they are symbols ("il blocco A").
    const opens = words.length === 0 && /^\s+\p{L}/u.test(prose.slice(index + 1));
    // "l", "d" and "s" are an article, a preposition or a genitive only at an apostrophe.
    const elided = /['’]/.test(`${prose[index - 1] ?? ""}${prose[index + 1] ?? ""}`);
    const symbol = (/^[A-Z]$/.test(word) && !(opens && NOISE.has(plain))) || (/^[lds]$/.test(word) && !elided);
    if (!shouted && (symbol || (word.length <= 3 && /.\p{Lu}/u.test(word) && !NOISE.has(plain)))) words.push(word);
    else if (!NOISE.has(plain)) words.push(ONE_FORM[plain] ?? plain);
  }
  return words;
}

/** What a side of a card says, in order, without the words that only ask. */
function wordsOf(side: string): string[] {
  const text = normalizeMathDelimiters(stripPassageRefsOutsideCode(side));
  const parts: Array<{ prose: string[]; math: string[] }> = [];
  let at = 0;
  for (const [start, end] of [...mathSpans(text), [text.length, text.length] as [number, number]]) {
    parts.push({ prose: proseWords(text.slice(at, start)), math: end > start ? mathWords(text.slice(start, end).replace(/^\$+|\$+$/g, "")) : [] });
    at = end;
  }
  // Told from the whole side, as a bracket may open before a formula and close after it. In a sentence they are punctuation.
  const expression = ARGUMENT.test(text) || parts.some(({ prose }) => prose.some((word) => OPERATION.test(word)));
  return parts.flatMap(({ prose, math }) => [...(expression ? prose : prose.filter((word) => !/^[()[\]]$/.test(word))), ...math]);
}

/** The loose "a", "e" and "i" of a front outside its formulas, in order. */
function looseLetters(front: string): string {
  let prose = normalizeMathDelimiters(stripPassageRefsOutsideCode(front));
  for (const [start, end] of mathSpans(prose).reverse()) prose = `${prose.slice(0, start)}.${prose.slice(end)}`;
  return [...prose.matchAll(LOOSE)].map(([letter]) => letter.trim().toLowerCase()).sort().join("");
}

/** One form for the singular and the plural. It also joins words such as "tassa" and "tasso", so the answers decide. */
const stem = (word: string) => (/^[a-z]{4,}$/.test(word) ? word.replace(/(?:es|s|i?[aeio])$/, "") : word);

type Card = { front: string; back: string };

const inOrder = (words: string[]) => [...words].sort().join(" ");

/** Whether one list is the other with its first part moved to the end: "Nel SI, l'unità della forza" and "L'unità della forza nel SI". */
function rotated(a: string[], b: string[]): boolean {
  return a.length === b.length && a.some((_, by) => a.every((_word, i) => a[(i + by) % a.length] === b[i]));
}

/** Whether two answers say the same: a formula they share, or most of the words of the shorter one. */
function answersAgree(a: Card, b: Card): boolean {
  const [formulas, others] = [answerFormulas(a), answerFormulas(b)];
  if (formulas.length && others.length) return formulas.some((formula) => others.includes(formula));
  const [one, two] = [a, b].map((card) => wordsOf(card.back).filter((word) => !KIND.has(word)).map(stem)) as [string[], string[]];
  const marks = (words: string[]) => inOrder([...new Set(words.filter((word) => /\d/.test(word) || NEGATION.has(word)))]);
  if (marks(one) !== marks(two)) return false;
  const [short, long] = one.length <= two.length ? [new Set(one), new Set(two)] : [new Set(two), new Set(one)];
  const shared = [...short].filter((word) => long.has(word)).length;
  return shared > 0 && (shared === Math.max(short.size, long.size) || (shared >= 2 && shared >= short.size * 0.6));
}

type Read = {
  card: Card;
  /** Fronts with one of these in common are the same card, unless each has `loose` letters and they differ. */
  same: string[];
  loose: string;
  /** Fronts with this in common are the same card when `order` and the answers allow it. */
  close: string | null;
  order: string[];
};

function read(card: Card): Read {
  if (isCloze(card.front)) {
    // Two words hidden in one sentence are two cards.
    const hidden = clozeTerms(card.front).map((term) => wordsOf(term).join(" ") || term.trim());
    return { card, same: [`cloze ${hidden.join(" | ")} in ${wordsOf(clozeAnswer(card.front)).join(" ")}`], loose: "", close: null, order: [] };
  }
  const words = wordsOf(card.front.replace(ASKS, " "));
  // Nothing but words that ask, or signs: only the same front repeats it.
  if (!words.length) return { card, same: [`exact ${card.front.replace(/\s+/g, " ").trim().toLowerCase()}`], loose: "", close: null, order: [] };
  const end = ENDS.exec(card.front)?.[0];
  if (end) words.push(end.toLowerCase());
  const same = [words.join(" ")];
  if (COMPARES.test(foldText(card.front)) && !words.some((word) => DIRECTED.has(word))) same.push(`compare ${inOrder(words)}`);
  const order = words.filter((word) => !KIND.has(word)).map(stem);
  return { card, same, loose: looseLetters(card.front), close: order.length ? inOrder(order) : null, order };
}

/** The flashcards of one place, to ask whether a new one repeats any of them. */
export type Deck = { has: (card: Card) => boolean; add: (card: Card) => void };

export function deckOf(cards: Iterable<Card>): Deck {
  const keys = new Map<string, Set<string>>();
  const close = new Map<string, Read[]>();
  const deck: Deck = {
    add(card) {
      const entry = read(card);
      for (const key of entry.same) keys.set(key, (keys.get(key) ?? new Set()).add(entry.loose));
      if (entry.close) close.set(entry.close, [...(close.get(entry.close) ?? []), entry]);
    },
    has(card) {
      const entry = read(card);
      const alike = (loose: string) => !loose || !entry.loose || loose === entry.loose;
      if (entry.same.some((key) => [...(keys.get(key) ?? [])].some(alike))) return true;
      return (entry.close ? (close.get(entry.close) ?? []) : []).some(
        (other) =>
          (other.order.join(" ") === entry.order.join(" ") ||
            (rotated(other.order, entry.order) && !entry.order.some((word) => DIRECTED.has(word)))) &&
          answersAgree(other.card, card),
      );
    },
  };
  for (const card of cards) deck.add(card);
  return deck;
}

/** Whether two flashcards ask the same thing. */
export const sameCard = (a: Card, b: Card): boolean => deckOf([a]).has(b);
