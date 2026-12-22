import { type MdNode, parseMarkdown } from "./markdown-tree";

/** Nodes whose children run on in one line of text: a link's words stay in their sentence. */
const INLINE = new Set(["paragraph", "heading", "tableCell", "emphasis", "strong", "delete", "link", "linkReference"]);
/** Nodes with words of their own, kept as written: code and formulas without their delimiters. */
const WORDS = new Set(["text", "inlineCode", "inlineMath", "math", "code"]);
/** Nothing a reader sees as text: markup, pictures and the targets of reference links. */
const HIDDEN = new Set(["html", "image", "imageReference", "definition", "footnoteDefinition"]);

/**
 * The marks of a PoliTost book's boxes (`:::mistake{id="2.2" title="…"}` and the `:::` that ends one). They stand on their
 * own, so colons inside a word (`a:::b`) are text. A quoted value may hold a brace.
 */
const BOX_MARKS = /(?<!\S):{3,}(?:\w+(\{(?:"[^"]*"|[^"}])*\})?)?(?!\S)/g;

/** The text without the boxes' marks. A box's title shows on the page, so it stays. */
const withoutBoxMarks = (text: string) =>
  text.replace(BOX_MARKS, (_mark, values?: string) => ` ${/\btitle="([^"]*)"/.exec(values ?? "")?.[1] ?? ""} `);

function readable(node: MdNode): string {
  if (HIDDEN.has(node.type)) return "";
  if (node.type === "text") return withoutBoxMarks(node.value ?? "");
  if (WORDS.has(node.type)) return node.value ?? "";
  if (node.type === "break") return " ";
  return (node.children ?? []).map(readable).join(INLINE.has(node.type) ? "" : " ");
}

/**
 * The start of a Markdown text as one line of what a reader sees, read with the app's own parse (`markdown-tree`): no
 * heading, list or quote marks, no emphasis, a link's words without its address, and code and formulas as written
 * without their delimiters. Only the first `sourceChars` characters are parsed, which keeps the work bounded for any
 * text. A construct cut by that bound reads as its marks, so callers show far less than they parse.
 */
export function readerText(markdown: string, sourceChars: number): string {
  return readable(parseMarkdown(markdown.slice(0, sourceChars))).replace(/\s+/g, " ").trim();
}
