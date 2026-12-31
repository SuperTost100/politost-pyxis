import { foldText } from "../../shared/fold-text";
import { mathSpans, normalizeMathDelimiters } from "../../shared/math-delimiters";
import { clozeTerms, isCloze } from "./cloze";

/** What makes a formula a law or a result rather than a symbol or a value: it relates two things. */
const RELATION = /[=<>≤≥≈≠∝≡]|\\(?:leq?|geq?|neq?|approx|propto|equiv|sim|simeq|ll|gg|to|rightarrow|Rightarrow|iff)(?![A-Za-z])/;
/** A legend after the formula, which names its symbols and asks nothing else. */
const LEGEND = /^[\s.,;:(]*(?:dove|con|in cui|where|with|in which)(?![\p{L}])/iu;
/** Words that say a formula follows and nothing about it, as in "Vale la relazione …". Shorter ones never count. */
const PLAIN_WORDS = /^(?:vale|ottiene|abbiamo|scrive|legge|formula|relazione|equazione|risulta|quindi|holds|equation|relation|given|that|have|obtain)$/;
/** Spacing, which does not make another formula. */
const SPACING = /\\(?:left|right|quad|qquad)(?![A-Za-z])|\\[,;:! ]|~|\s+/g;

/**
 * Whether the words around the formula answer something themselves: one that the question does not say already, such as
 * the name of a law, makes the formula a note to it.
 */
function saysMore(around: string, front: string): boolean {
  const asked = foldText(front);
  return (foldText(around).match(/\p{L}{4,}/gu) ?? []).some((word) => !PLAIN_WORDS.test(word) && !asked.includes(word));
}

/** Stands where a command ends before a letter. No formula has it. */
const COMMAND_END = "\uE000";

/** A formula with its spacing and the braces around single characters taken out, but never the end of a command. */
function formulaKey(latex: string): string {
  return latex
    .replace(SPACING, " ")
    .replace(/\{([A-Za-z0-9])\}/g, " $1 ")
    .replace(/(\\[A-Za-z]+)\s+(?=[A-Za-z])/g, `$1${COMMAND_END}`)
    .replace(/\s+/g, "")
    .replace(/[.,;]+$/, "");
}

/**
 * The formula a card's answer is, when the answer is essentially one relation: its LaTeX as written, and `key`, the same
 * for two that differ only in spacing. The answer of a cloze card is what it hides. Null for an answer in words, such as
 * the name or the use of a formula.
 */
export function formulaAnswer(card: { front: string; back: string }): { latex: string; key: string } | null {
  const answer = normalizeMathDelimiters(isCloze(card.front) ? clozeTerms(card.front).join(" ") : card.back);
  const spans = mathSpans(answer).map(([start, end]) => {
    const source = answer.slice(start, end);
    const width = source.startsWith("$$") ? 2 : 1;
    return { start, end, latex: source.slice(width, -width).trim() };
  });
  const relations = spans.filter(
    (span) => RELATION.test(span.latex) && new Set(span.latex.replace(SPACING, " ").match(/\\[A-Za-z]+|[A-Za-z]/g)).size > 1,
  );
  const [formula] = relations;
  if (!formula || relations.length > 1) return null;
  const after = answer.slice(formula.end);
  const around = `${answer.slice(0, formula.start)} ${LEGEND.test(after) ? "" : after}`.replace(/\$[^$]*\$/g, " ");
  if (saysMore(around, card.front)) return null;
  return { latex: `$${formula.latex}$`, key: formulaKey(formula.latex) };
}
