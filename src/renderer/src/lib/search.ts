import { foldText } from "../../../shared/fold-text";

/**
 * The test for a search box: whether `text` holds what the student typed, ignoring case, accents and the kind of
 * apostrophe, so "perche" finds "Perché". An empty query matches everything.
 */
export function searchMatcher(query: string): (text: string) => boolean {
  const needle = foldText(query.trim());
  return (text) => foldText(text).includes(needle);
}

/**
 * A passage's Markdown as one line of the text a reader sees, at most `max` characters, for a search result's snippet:
 * no heading, list or quote marks, no emphasis or code marks, and a link's words without its address. Formulas keep
 * their source, and an underscore inside a word (`a_n`) is not emphasis.
 * shortcut: a few patterns rather than the app's Markdown parse, enough for one line of preview; use a shared
 * Markdown-to-text helper once core has one.
 */
export function snippetText(markdown: string, max = 140): string {
  return markdown
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^[ \t]{0,3}(?:#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+|\d{1,9}[.)][ \t]+)/gm, "")
    .replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, "$2")
    .replace(/(?<![\w\\])([*_])(?=\S)(.+?)(?<=\S)\1(?!\w)/g, "$2")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max)
    .trim();
}
