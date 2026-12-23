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

/** The number a book gives a box: digits separated by dots. */
const NUMBER = /^\d+(?:\.\d+)*$/;
/** How each box is drawn: a panel, a panel whose statement is in italic, a line at its side, or a warning. */
export type BoxLook = "panel" | "statement" | "rule" | "warning";
const LOOKS: Record<string, BoxLook> = {
  Definizione: "panel",
  Teorema: "statement",
  Proposizione: "statement",
  Corollario: "statement",
  Lemma: "statement",
  Dimostrazione: "rule",
  Esempio: "rule",
  Osservazione: "rule",
  "Errore tipico": "warning",
};
const NAMES = Object.keys(LOOKS).join("|");
const NAME = new RegExp(`^(${NAMES})((?: \\d+(?:\\.\\d+)*)?)(:?)$`);
/** The first line of a box as `bookBoxes` writes it: its name, then the rest of the line. */
const QUOTED_NAME = new RegExp(`^> \\*\\*(${NAMES})(:?\\*\\*.*)$`);

/** The bold words that open a quote, read as a box's name ("Teorema 2.4", with a colon before a title), or null. */
export function boxName(bold: string): { name: string; titled: boolean; look: BoxLook } | null {
  const [, kind = "", number = "", colon] = NAME.exec(bold) ?? [];
  const look = LOOKS[kind];
  return look ? { name: `${kind}${number}`, titled: colon === ":", look } : null;
}

const TITLED_NAME = new RegExp(`^(${NAMES}) +(\\S.*?)[.:]?$`);

/**
 * The bold words that open a quote when they hold the box's own title, as a chat writes it: "Teorema dell'impulso.", or
 * the same with the dot or colon in `after`, the text that follows. Without either the words belong to a sentence.
 */
export function titledBoxName(bold: string, after: string): { name: string; look: BoxLook } | null {
  const [, kind = "", title = ""] = TITLED_NAME.exec(bold.trim()) ?? [];
  const look = LOOKS[kind];
  const ends = /[.:]$/.test(bold.trim()) || /^\s*(?:[.:]|$)/.test(after);
  return look && ends ? { name: `${kind} ${title}`, look } : null;
}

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
  return readBoxes(markdown).text;
}

/**
 * The name of each box of a book's text with its number ("Teorema 2.4"), in order; a box without a number has its name
 * alone. `bookBoxes` leaves the numbers out of the text, so an import stores them beside it for `numberedBoxes`.
 */
export function boxLabels(markdown: string): string[] {
  return readBoxes(markdown).labels;
}

/**
 * `bookBoxes` for the reader: each box's first line has its number too. The numbers come from the text's own marks, or from
 * the `stored` labels when the import already took the marks away. A label that does not fit its box is left out.
 */
export function numberedBoxes(markdown: string, stored: readonly string[] = []): string {
  const { text, labels } = readBoxes(markdown);
  const names = labels.length ? labels : stored;
  if (names.length === 0) return text;
  let next = 0;
  let before = "";
  return text
    .split("\n")
    .map((line) => {
      // Only a quote's first line can open a box: the same words inside one are its text.
      const [, kind, rest] = (before === "" && QUOTED_NAME.exec(line)) || [];
      before = line;
      if (!kind || boxName(names[next] ?? "")?.name.startsWith(kind) !== true) return line;
      return `> **${names[next++]}${rest}`;
    })
    .join("\n");
}

function readBoxes(markdown: string): { text: string; labels: string[] } {
  if (!/^:::/m.test(markdown)) return { text: markdown, labels: [] };
  const labels: string[] = [];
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
    // A box inside another is part of its text, so it opens no quote and has no label.
    if (kind && !quoted()) {
      const id = attribute(values, "id");
      // A proof has no number of its own: the format ignores one.
      labels.push(NUMBER.test(id) && name !== "proof" ? `${kind} ${id}` : kind);
    }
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
  return { text: out.join("\n"), labels };
}
