import { foldText } from "../../../shared/fold-text";
import { readerText } from "../../../shared/markdown-text";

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

/** A passage's Markdown as one line of the text a reader sees, at most `max` characters, for a search result's snippet. */
export function snippetText(markdown: string, max = 140): string {
  return readerText(markdown, SNIPPET_SOURCE_CHARS).slice(0, max).trim();
}
