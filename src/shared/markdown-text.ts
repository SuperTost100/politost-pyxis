import { bookBoxes } from "./book-boxes";
import { end, type MdNode, parseMarkdown, start } from "./markdown-tree";
import { spokenText } from "./spoken-math";

/** Nodes whose children run on in one line of text: a link's words stay in their sentence. */
const INLINE = new Set(["paragraph", "heading", "tableCell", "emphasis", "strong", "delete", "link", "linkReference"]);
/** Nodes with words of their own, kept as written: code without its delimiters. */
const WORDS = new Set(["text", "inlineCode", "code"]);
/** Nothing a reader sees as text: markup, pictures and the targets of reference links. */
const HIDDEN = new Set(["html", "image", "imageReference", "definition", "footnoteDefinition"]);

/** A run of words, or a formula without its delimiters. `open` is a `$$` that nothing closes: it runs to the end of the text. */
export type ReaderPart = { kind: "text"; text: string } | { kind: "math"; latex: string; open: boolean };

/**
 * A Markdown text as one line of what a reader sees, read with the app's own parse (`markdown-tree`): no heading, list or
 * quote marks, no emphasis, a link's words without its address, code as written without its delimiters, and each formula
 * as a part of its own. Spaces are collapsed.
 */
export function readerParts(markdown: string): ReaderPart[] {
  const parts: ReaderPart[] = [];
  const words = (text: string) => {
    const last = parts.at(-1);
    if (last?.kind === "text") last.text += text;
    else parts.push({ kind: "text", text });
  };
  const read = (node: MdNode) => {
    if (HIDDEN.has(node.type)) return;
    if (WORDS.has(node.type)) words(node.value ?? "");
    else if (node.type === "break") words(" ");
    else if (node.type === "inlineMath" || node.type === "math")
      parts.push({ kind: "math", latex: node.value ?? "", open: !markdown.slice(start(node), end(node)).endsWith("$") });
    else
      node.children?.forEach((child, index) => {
        if (index > 0 && !INLINE.has(node.type)) words(" ");
        read(child);
      });
  };
  read(parseMarkdown(markdown));
  for (const part of parts) if (part.kind === "text") part.text = part.text.replace(/\s+/g, " ");
  return parts;
}

/**
 * The start of a Markdown text as one plain line (`readerParts`), each formula as readable signs. Only the first
 * `sourceChars` characters are parsed, which keeps the work bounded for any text. A construct cut by that bound reads as
 * its marks, so callers show far less than they parse.
 */
export function readerText(markdown: string, sourceChars: number): string {
  return readerParts(bookBoxes(markdown.slice(0, sourceChars)))
    .map((part) => (part.kind === "text" ? part.text : spokenText(`$${part.latex.replace(/\s+/g, " ").trim()}$`, true)))
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}
