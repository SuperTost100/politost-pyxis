import { foldText } from "../../../shared/fold-text";
import { mathSpans } from "../../../shared/math-delimiters";

/**
 * The test for a search box: whether `text` holds what the student typed, ignoring case, accents and the kind of
 * apostrophe, so "perche" finds "Perché". An empty query matches everything.
 */
export function searchMatcher(query: string): (text: string) => boolean {
  const needle = foldText(query.trim());
  return (text) => foldText(text).includes(needle);
}

/**
 * A Markdown link or image: its words, then its address. Neither part reaches past a bracket or a parenthesis, so a match
 * attempt ends at the next one and a long run of them is read once, not once from every bracket.
 */
export const MARKDOWN_LINK = /!?\[([^[\]]*)\]\([^()]*\)/g;

/** Stands in for a formula while the Markdown marks around it are taken out: private-use characters no passage has. */
const HELD = /\uE000(\d+)\uE001/g;

/**
 * A passage's Markdown as one line of the text a reader sees, at most `max` characters, for a search result's snippet:
 * no heading, list or quote marks, no emphasis or code marks, and a link's words without its address. Formulas keep
 * their source untouched, and an underscore inside a word (`a_n`) is not emphasis.
 * shortcut: a few patterns rather than the app's Markdown parse, enough for one line of preview; use a shared
 * Markdown-to-text helper once core has one.
 */
export function snippetText(markdown: string, max = 140): string {
  const formulas: string[] = [];
  let held = "";
  let from = 0;
  for (const [start, end] of mathSpans(markdown)) {
    held += `${markdown.slice(from, start)}\uE000${formulas.length}\uE001`;
    formulas.push(markdown.slice(start, end));
    from = end;
  }
  held += markdown.slice(from);
  return held
    .replace(MARKDOWN_LINK, "$1")
    .replace(/^[ \t]{0,3}(?:#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+|\d{1,9}[.)][ \t]+)/gm, "")
    .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, "$2")
    .replace(/(?<![\w\\])([*_])(?=\S)(.+?)(?<=\S)\1(?!\w)/g, "$2")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(HELD, (_, index: string) => formulas[Number(index)] ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max)
    .trim();
}
