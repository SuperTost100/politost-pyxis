import { bookBoxes } from "../../../shared/book-boxes";
import { foldText } from "../../../shared/fold-text";
import { readerParts } from "../../../shared/markdown-text";
import { hasProse, lineFormula, normalizeMathDelimiters } from "../../../shared/math-delimiters";
import { spokenText } from "../../../shared/spoken-math";
import { serializeMathText, type MathSegment } from "../components/math/mathString";

/**
 * The test for a search box: whether `text` holds what the student typed, ignoring case, accents and the kind of
 * apostrophe, so "perche" finds "Perché". An empty query matches everything.
 */
export function searchMatcher(query: string): (text: string) => boolean {
  const needle = foldText(query.trim());
  return (text) => foldText(text).includes(needle);
}

/**
 * How much of a passage is parsed for its snippet. A snippet shows the passage's start, at most 140 characters, and a
 * passage is cut at about 1,400 (`chunkText`), so almost every one is parsed whole. The bound only matters for a long run
 * with no space or sentence end, which the chunker keeps whole, and it keeps the parse of such a run short.
 */
const SNIPPET_SOURCE_CHARS = 4_000;

/**
 * The start of a passage's Markdown as one line of what a reader sees, at most `max` characters, for a search result's
 * snippet. It is written for `MathText`, which draws the formulas it keeps between dollar signs. A formula counts for the
 * length it reads as and is never cut: "…" stands for one that does not fit, is too tall or was cut with the passage.
 */
export function snippetText(markdown: string, max = 140): string {
  const shown: MathSegment[] = [];
  let room = max;
  for (const part of readerParts(normalizeMathDelimiters(bookBoxes(markdown.slice(0, SNIPPET_SOURCE_CHARS))))) {
    if (room <= 0) break;
    // A `$$` that nothing closes takes in the words after it, which are still words.
    if (part.kind === "text" || (part.open && hasProse(part.latex))) {
      const words = part.kind === "text" ? part.text : part.latex.replace(/\s+/g, " ");
      const text = shown.length ? words : words.trimStart();
      shown.push({ kind: "text", text: text.slice(0, room) });
      room -= text.length;
      continue;
    }
    const latex = part.open ? null : lineFormula(part.latex);
    const length = latex === null ? 1 : spokenText(`$${latex}$`, true).length;
    if (latex !== null && length <= room) {
      shown.push({ kind: "math", latex });
      room -= length;
    } else {
      shown.push({ kind: "text", text: "…" });
      // One that no snippet has room for leaves its place to the words after it; one that only came too late ends the line.
      room = latex === null || length > max ? room - 1 : 0;
    }
  }
  return serializeMathText(shown).trim();
}
