import { foldText } from "../../shared/fold-text";
import { mathSpans, normalizeMathDelimiters } from "../../shared/math-delimiters";
import { clozeTerms, isCloze } from "./cloze";

/** What makes a formula a law or a result rather than a symbol or a value: it relates two things. */
const RELATION = /[=<>≤≥≈≠∝≡]|\\(?:leq?|geq?|neq?|approx|propto|equiv|sim|simeq|ll|gg|to|rightarrow|Rightarrow|iff)(?![A-Za-z])/g;
/** A symbol with its subscript, so the resistances of $1/R = 1/R_1 + 1/R_2$ are three. */
const SYMBOL = /(?:\\[A-Za-z]+|[A-Za-z])(?:_(?:\{[^{}]*\}|\w))?/g;
/** A symbol as a legend writes it: "$m$", or bare, as "F" or "x_0". */
const NAMED = String.raw`(?:\$[^$]+\$|[A-Za-z\p{Script=Greek}](?:_?\d+|_[A-Za-z])?(?!\p{L}))`;
/**
 * A legend after the formula, which says what its symbols are: "dove $m$ è la massa". The definite article tells it
 * from a condition on a symbol, "con $m$ costante" or "dove $m$ è una costante", and from words that look like one, "dove i sistemi sono inerziali".
 */
const LEGEND = new RegExp(
  String.raw`^[\s.,;:(]*(?:[Dd]ove|[Cc]on|[Ii]n cui|[Ww]here|[Ww]ith|[Ii]n which)\s+${NAMED}(?:(?:\s*,\s*|\s+(?:e|ed|and)\s+)${NAMED})*` +
    String.raw`\s*(?:(?:è|sono|indica|rappresenta|is|are|denotes|represents)\s+|[=:]\s*)?(?:(?:il|lo|la|i|gli|le|the)\s|l['’])`,
  "u",
);
/** Words that say a formula follows and nothing about it, as in "Vale la relazione …". Shorter ones count only as names. */
const PLAIN_WORDS = /^(?:vale|ottiene|abbiamo|scrive|legge|formula|relazione|equazione|risulta|quindi|holds|equation|relation|given|that|have|obtain)$/;
/** A short name within a sentence, such as the "Ohm" of "Legge di Ohm". */
const SHORT_NAME = /(?<=\p{L}['’\s]\s*)\p{Lu}\p{L}{1,2}(?!\p{L})/gu;
/** Spacing, which does not make another formula. */
const SPACING = /\\(?:left|right|quad|qquad)(?![A-Za-z])|\\[,;:! ]|~|\s+/g;

/**
 * Whether the words around the formula answer something themselves: one that the question does not say already, such as
 * the name of a law, makes the formula a note to it.
 */
function saysMore(around: string, front: string): boolean {
  const asked = foldText(front);
  const words = [...(foldText(around).match(/\p{L}{4,}/gu) ?? []), ...(around.match(SHORT_NAME) ?? []).map(foldText)];
  return words.some((word) => !PLAIN_WORDS.test(word) && !asked.includes(word));
}

/** Stands where a command ends before a letter. No formula has it. */
const COMMAND_END = "\uE000";

/**
 * What formulas that differ only in spacing share: the formula with its spacing and the braces around single characters
 * taken out, but never the end of a command.
 */
export function formulaKey(latex: string): string {
  return latex
    .replace(SPACING, " ")
    .replace(/\{([A-Za-z0-9])\}/g, " $1 ")
    .replace(/(\\[A-Za-z]+)\s+(?=[A-Za-z])/g, `$1${COMMAND_END}`)
    .replace(/\s+/g, "")
    .replace(/[.,;]+$/, "");
}

type Card = { front: string; back: string };

/** A card's answer, which for a cloze is what it hides, and the relations in it, each with its key and place. */
function relationsOf(card: Card): { answer: string; relations: Array<{ key: string; start: number; end: number }> } {
  const answer = normalizeMathDelimiters(isCloze(card.front) ? clozeTerms(card.front).join(" ") : card.back);
  const relations = mathSpans(answer).flatMap(([start, end]) => {
    const source = answer.slice(start, end);
    const width = source.startsWith("$$") ? 2 : 1;
    const latex = source.slice(width, -width).trim();
    const sides = latex.replace(RELATION, " ");
    const symbols = new Set(sides.replace(SPACING, " ").match(SYMBOL));
    return sides !== latex && symbols.size > 1 ? [{ start, end, key: formulaKey(latex) }] : [];
  });
  return { answer, relations };
}

/** Every formula a card's answer states, alone or among words and other formulas: a key for each. */
export function answerFormulas(card: Card): string[] {
  return relationsOf(card).relations.map((formula) => formula.key);
}

/**
 * The formula a card's answer is, when the answer is essentially one relation, as the key `answerFormulas` gives it. Null
 * for an answer in words, such as the name or the use of a formula.
 */
export function formulaAnswer(card: Card): string | null {
  const { answer, relations } = relationsOf(card);
  const [formula] = relations;
  if (!formula || relations.length > 1) return null;
  const after = answer.slice(formula.end);
  const around = `${answer.slice(0, formula.start)} ${LEGEND.test(after) ? "" : after}`.replace(/\$[^$]*\$/g, " ");
  if (saysMore(around, card.front)) return null;
  return formula.key;
}
