import { boxName } from "../../../shared/book-boxes";

/**
 * The boxes of PoliTost books. `bookBoxes` writes one as a quote that opens with its name in bold, and a lesson or a chat
 * that quotes a book keeps that form, so the box is recognised by those words wherever the text is drawn. Any other quote
 * stays a quote. The classes and the label are set here on the parsed tree and never read from the text, which still holds
 * no HTML.
 */

type HastNode = {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
  value?: string;
};

const textOf = (node: HastNode): string => node.value ?? (node.children ?? []).map(textOf).join("");
const element = (tagName: string, className: string[], children: HastNode[]): HastNode => ({
  type: "element",
  tagName,
  properties: { className },
  children,
});
const isMark = (node: HastNode) => node.tagName === "a" && String(node.properties?.["href"] ?? "").startsWith("cite:");

/** Without the space after the name. */
function trimStart(nodes: HastNode[]): HastNode[] {
  const [first, ...rest] = nodes;
  if (first?.type !== "text") return nodes;
  const value = (first.value ?? "").trimStart();
  return value ? [{ ...first, value }, ...rest] : rest;
}

function box(quote: HastNode): HastNode | null {
  const blocks = (quote.children ?? []).filter((node) => node.type !== "text" || textOf(node).trim());
  const [opening, ...body] = blocks;
  const bold = opening?.tagName === "p" ? opening.children?.[0] : undefined;
  const known = bold?.tagName === "strong" ? boxName(textOf(bold)) : null;
  if (!opening || !known) return null;
  const rest = trimStart(opening.children!.slice(1));
  const words = rest.filter((node) => !isMark(node)).map(textOf).join("").trim();
  // Words after a name without its colon belong to a sentence: "**Teorema** è una parola greca".
  if (words && !known.titled) return null;
  // A title is a line of its own above the text. A sentence that starts on the name's line is the text itself, but not
  // after a number, which only the reader writes and always from the book's own title.
  const title = !words || (body.length > 0 && (/\d$/.test(known.name) || !/[.:;,]$/.test(words)));
  const name = element("strong", ["px-box-name"], [{ type: "text", value: known.name }]);
  const head = element(
    "header",
    ["px-box-head", ...(known.look === "warning" ? ["is-warning"] : [])],
    title && rest.length ? [name, { type: "text", value: " " }, element("span", ["px-box-title"], rest)] : [name],
  );
  const inside = title ? body : [{ ...opening, children: rest }, ...body];
  const framed = element("blockquote", ["px-box", `is-${known.look}`], inside.length ? [head, element("div", ["px-box-body"], inside)] : [head]);
  framed.properties = { ...framed.properties, role: "group", ariaLabel: known.name };
  return framed;
}

function visit(node: HastNode): void {
  node.children?.forEach((child, index) => {
    if (child.type !== "element") return;
    const framed = child.tagName === "blockquote" ? box(child) : null;
    if (framed) node.children![index] = framed;
    visit(framed ?? child);
  });
}

export function rehypeBoxes() {
  return (tree: HastNode) => visit(tree);
}
