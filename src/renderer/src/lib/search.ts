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
 * How much of a passage is parsed for its snippet. A passage is cut at about 1,400 characters (`chunkText`), so almost
 * every one is parsed whole. The bound only matters for a long run with no space or sentence end, which the chunker keeps
 * whole, and it keeps the parse of such a run short.
 */
const SNIPPET_SOURCE_CHARS = 4_000;

/** How much of the text before the searched word a snippet keeps when it does not begin where the passage does. */
const BEFORE_MATCH = 40;

const WORDS = /[\p{L}\p{N}\p{M}]+/gu;

/** The words of a comment the passage begins inside, and the marks that close it: a book's figure holds its caption in one. */
const CUT_COMMENT = /^((?:(?!<!--)[^])*?)"\s*\}\s*-->/;

type SnippetPart = { kind: "text"; text: string } | { kind: "formula"; latex: string | null; length: number };

function snippetParts(markdown: string): SnippetPart[] {
  return readerParts(normalizeMathDelimiters(bookBoxes(markdown.slice(0, SNIPPET_SOURCE_CHARS).replace(CUT_COMMENT, "$1")))).map((part) => {
    if (part.kind === "text") return { kind: "text", text: part.text };
    // A `$$` that nothing closes takes in the words after it, which are still words.
    if (part.open && hasProse(part.latex)) return { kind: "text", text: part.latex.replace(/\s+/g, " ") };
    const latex = part.open ? null : lineFormula(part.latex);
    return { kind: "formula", latex, length: latex === null ? 1 : spokenText(`$${latex}$`, true).length };
  });
}

/** The first `max` characters of a longer `text`, ending with a whole word. A run with no space is cut anywhere. */
function cutWords(text: string, max: number): string {
  const space = text.lastIndexOf(" ", max);
  return (space > 0 ? text.slice(0, space) : text.slice(0, max)).trimEnd();
}

/**
 * The parts from a few words before the first word of `query`, when that word comes too late for a snippet that begins
 * where the passage does. The same parts when it doesn't, or when no word of the query is there: a search by meaning
 * finds such passages too.
 */
function fromMatch(parts: SnippetPart[], query: string, max: number): SnippetPart[] {
  const wanted = new Set(query.match(WORDS)?.map(foldText));
  if (!wanted.size) return parts;
  let before = 0;
  for (const [index, part] of parts.entries()) {
    if (part.kind === "formula") {
      before += part.length;
      continue;
    }
    for (const word of part.text.matchAll(WORDS)) {
      if (!wanted.has(foldText(word[0]))) continue;
      const room = max - before;
      const shown = part.text.length <= room ? part.text : room > 0 ? cutWords(part.text, room) : "";
      if (word.index + word[0].length <= shown.length) return parts;
      const space = part.text.indexOf(" ", word.index - BEFORE_MATCH - 1) + 1;
      // Nothing but the word itself when no space comes in the few words before it.
      const from = word.index <= BEFORE_MATCH ? 0 : space > 0 && space <= word.index ? space : word.index;
      return [{ kind: "text", text: `…${part.text.slice(from).trimStart()}` }, ...parts.slice(index + 1)];
    }
    before += part.text.length;
  }
  return parts;
}

/**
 * A passage's Markdown as one line of what a reader sees, for a search result's snippet: about `max` characters around
 * the first word of `query`, with an ellipsis where it is cut. It is written for `MathText`, which draws the formulas it
 * keeps between dollar signs. A formula counts for the length it reads as and is never cut: "…" stands for one that does
 * not fit, is too tall or was cut with the passage.
 */
export function snippetText(markdown: string, query = "", max = 140): string {
  const shown: MathSegment[] = [];
  let room = max;
  for (const part of fromMatch(snippetParts(markdown), query, max)) {
    if (part.kind === "text") {
      const text = shown.length ? part.text : part.text.trimStart();
      if (text.trimEnd().length > room) {
        shown.push({ kind: "text", text: `${cutWords(text, room)}…` });
        break;
      }
      shown.push({ kind: "text", text });
      room -= text.length;
    } else if (part.latex !== null && part.length <= room) {
      shown.push({ kind: "math", latex: part.latex });
      room -= part.length;
    } else {
      shown.push({ kind: "text", text: "…" });
      // One that no snippet has room for leaves its place to the words after it; one that only came too late ends the line.
      if (room <= 0 || (part.latex !== null && part.length <= max)) break;
      room -= 1;
    }
  }
  return serializeMathText(shown).trim();
}
