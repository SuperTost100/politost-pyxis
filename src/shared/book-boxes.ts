/**
 * The boxes of a PoliTost book's text (content format 1.3): a definition, a theorem, a typical mistake. Each is a line
 * `:::mistake{id="1.1" title="…"}`, the box's Markdown, and a line `:::`.
 */
const KINDS: Record<string, string> = {
  definition: "Definizione",
  theorem: "Teorema",
  proof: "Dimostrazione",
  example: "Esempio",
  mistake: "Errore tipico",
  remark: "Osservazione",
};
/** What a `:::theorem` is called when its `kind` says it is something else. */
const THEOREMS: Record<string, string> = { proposition: "Proposizione", corollary: "Corollario", lemma: "Lemma" };

const OPENING = /^:::([a-z]+)(?:\{(.*)\})?[ \t]*$/;
const CLOSING = /^:::[ \t]*$/;
const FENCE = /^\s*(`{3,}|~{3,})/;
/** The line that ends a code block holds nothing but its fence. */
const FENCE_END = /^\s*(`{3,}|~{3,})[ \t]*$/;
const attribute = (values: string, name: string) => new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(values)?.[1]?.trim() ?? "";

/**
 * A book's text with each box as a quote that opens with its name in bold, which any Markdown view draws. Text without
 * boxes comes back as it is, so running it on its own output changes nothing: books added before Pyxis knew the boxes
 * are stored with their marks and pass through here when they are shown.
 *
 * A stored passage can hold one end of a box only, since a long paragraph is cut into several: a box with no closing
 * line runs to the end, and a closing line alone is dropped. Any other `:::name` block keeps its lines without its marks,
 * and an image, which Pyxis does not show, leaves its caption.
 *
 * shortcut: the names are Italian, as every PoliTost book is; when one comes in another language, take them from the book.
 */
export function bookBoxes(markdown: string): string {
  if (!/^:::/m.test(markdown)) return markdown;
  const out: string[] = [];
  // The blocks open at this line, a box or not: a line is quoted inside a box.
  const open: boolean[] = [];
  let fence = "";
  const quoted = () => open.includes(true);
  const put = (line: string) => out.push(quoted() ? (line === "" ? ">" : `> ${line}`) : line);
  const blank = () => out.at(-1) === "" || out.at(-1) === ">";
  // One blank line between blocks, whatever the marks taken away leave around them. Code keeps its own.
  const apart = () => {
    if (out.length && !blank()) put("");
  };
  for (const line of markdown.split("\n")) {
    // A code block may hold any line, one that looks like another opening fence included.
    if (fence) {
      if (FENCE_END.exec(line)?.[1]?.startsWith(fence)) fence = "";
      put(line);
      continue;
    }
    fence = FENCE.exec(line)?.[1] ?? "";
    if (fence) {
      put(line);
      continue;
    }
    if (line.trim() === "") {
      apart();
      continue;
    }
    if (CLOSING.test(line)) {
      if (open.pop() && !quoted()) {
        if (blank()) out.pop();
        apart();
      }
      continue;
    }
    const opening = OPENING.exec(line);
    if (!opening) {
      put(line);
      continue;
    }
    const [, name = "", values = ""] = opening;
    const kind = (name === "theorem" && THEOREMS[attribute(values, "kind")]) || KINDS[name];
    apart();
    open.push(kind !== undefined);
    if (kind) {
      const title = attribute(values, "title");
      put(title ? `**${kind}:** ${title}` : `**${kind}**`);
      put("");
    } else if (name === "image") {
      const caption = attribute(values, "caption") || attribute(values, "alt");
      if (caption) put(`*${caption}*`);
    }
  }
  while (out.length && blank()) out.pop();
  return out.join("\n");
}
