import { boxName, titledBoxName } from "../../../shared/book-boxes";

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
/** The text a reader sees. KaTeX writes a formula twice, once for screen readers with its LaTeX beside it. */
const shownText = (node: HastNode): string =>
  node.tagName === "annotation" || node.properties?.["ariaHidden"] ? "" : (node.value ?? (node.children ?? []).map(shownText).join(""));
const element = (tagName: string, className: string[], children: HastNode[]): HastNode => ({
  type: "element",
  tagName,
  properties: { className },
  children,
});
const isMark = (node: HastNode) => node.tagName === "a" && String(node.properties?.["href"] ?? "").startsWith("cite:");

/** Without the space after the name, or the dot or colon that ends it. */
function trimStart(nodes: HastNode[], ending = /^\s+/): HastNode[] {
  const [first, ...rest] = nodes;
  if (first?.type !== "text") return nodes;
  const value = (first.value ?? "").replace(ending, "");
  return value ? [{ ...first, value }, ...rest] : rest;
}

function trimEnd(nodes: HastNode[]): HastNode[] {
  const last = nodes.at(-1);
  if (last?.type !== "text") return nodes;
  const value = (last.value ?? "").replace(/\s*[.:]?\s*$/, "");
  return value ? [...nodes.slice(0, -1), { ...last, value }] : nodes.slice(0, -1);
}

function box(quote: HastNode): HastNode | null {
  const blocks = (quote.children ?? []).filter((node) => node.type !== "text" || textOf(node).trim());
  const [opening, ...body] = blocks;
  const bold = opening?.tagName === "p" ? opening.children?.[0] : undefined;
  if (!opening || bold?.tagName !== "strong") return null;
  const after = opening.children!.slice(1);
  const named = boxName(textOf(bold));
  const whole = named ? null : titledBoxName(shownText(bold), after.map(textOf).join(""));
  const known = named ?? whole;
  if (!known) return null;
  const rest = whole ? trimStart(after, /^\s*[.:]?\s*/) : trimStart(after);
  const words = rest.filter((node) => !isMark(node)).map(textOf).join("").trim();
  // Words after a name without its colon belong to a sentence: "**Teorema** è una parola greca".
  if (words && named && !named.titled) return null;
  // A title is a line of its own above the text. A sentence that starts on the name's line is the text itself, but not
  // after a number, which only the reader writes and always from the book's own title. A name that holds its title has no other.
  const title = !words || (!whole && body.length > 0 && (/\d$/.test(known.name) || !/[.:;,]$/.test(words)));
  // A name that holds its title keeps what is drawn in it, such as a formula, without the dot or colon that ends it.
  const name = element("strong", ["px-box-name"], whole ? trimEnd(bold.children ?? []) : [{ type: "text", value: known.name }]);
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
