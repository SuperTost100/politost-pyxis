import { mathSpans, normalizeMathDelimiters } from "../../shared/math-delimiters";
import { clozeTerms, isCloze } from "./cloze";

/** What makes a formula a law or a result rather than a symbol or a value: it relates two things. */
const RELATION = /[=<>≤≥≈≠∝≡]|\\(?:leq?|geq?|neq?|approx|propto|equiv|sim|simeq|ll|gg|to|rightarrow|Rightarrow|iff)(?![A-Za-z])/;
/** A legend after the formula, which names its symbols and asks nothing else. */
const LEGEND = /^[\s.,;:(]*(?:dove|con|in cui|where|with|in which)(?![\p{L}])/iu;
/** The words an answer may say around its formula and still be that formula, as in "La legge è …". */
const WORDS_AROUND = 5;
/** Spacing, which does not make another formula. */
const SPACING = /\\(?:left|right|quad|qquad)(?![A-Za-z])|\\[,;:! ]|~|\s+/g;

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
  if ((around.match(/\p{L}{2,}/gu)?.length ?? 0) > WORDS_AROUND) return null;
  const key = formula.latex
    .replace(SPACING, "")
    .replace(/\{([A-Za-z0-9])\}/g, "$1")
    .replace(/[.,;]+$/, "");
  return { latex: `$${formula.latex}$`, key };
}
