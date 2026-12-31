import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import { describe, expect, it } from "vitest";
import { rehypeBoxes } from "./boxes";
import { splitPieces } from "./pieces";
import { rehypePlugins, remarkPlugins } from "./plugins";

const html = (children: string) =>
  renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins, rehypePlugins: [...rehypePlugins, rehypeBoxes], skipHtml: true, children }));

/** A paragraph long enough to be a piece of its own, so a cut can come at any block after it. */
const long = (n: number) => `Paragrafo ${n}: ${"la velocità media è lo spazio diviso il tempo. ".repeat(18)}`;

/** Text on both sides of `block`, so there is somewhere to cut before it, after it and, if the cut is wrong, in it. */
const around = (block: string) => [long(1), block, long(2), long(3)].join("\n\n");

const BLOCKS: Record<string, string> = {
  "a list with a paragraph and a formula in an item": `1. ${long(4)}\n\n   Ancora il primo punto.\n\n   $$\n   x^2\n   $$\n\n2. Secondo punto.\n\n- Un'altra lista`,
  "a list that opens a formula on its marker's line": `- $$\n  x\n\n  $$\n\n${long(4)}\n\n- dopo`,
  "a box and a quote after it": `> **Teorema 1.2:** Titolo\n>\n> ${long(4)}\n>\n> $$\n> x^2\n> $$\n\n> Una citazione.`,
  "a code block with blank lines and a shorter fence in it": `\`\`\`\`text\n${long(4)}\n\n# non un titolo\n\`\`\`\n\nancora codice\n\`\`\`\``,
  "a tilde block that is never closed": `~~~\n${long(4)}\n\nancora codice`,
  "a display formula with blank lines": `$$\n\\text{${"a ".repeat(400)}}\n\nx^2\n$$`,
  "formulas on one line": `$$x^2$$\n\n$$ y^2 $$\n\nCosì $a$ e $b$.`,
  "an HTML comment on one line": "<!-- figura -->",
  "an HTML comment over blank lines": `<!-- ${long(4)}\n\n# non un titolo\n\n-->`,
  "a script over blank lines": `<script>\n${long(4)}\n\nvar x;\n</script>`,
  "a heading, a rule and a table": `## Titolo\n\n---\n\n| a | b |\n| - | - |\n| 1 | 2 |`,
  "indented code after a list": `- punto\n\n      codice\n\n    ${long(4)}`,
  "a link defined further on": `Vedi [la legge][1].\n\n${long(4)}\n\n[1]: https://example.com`,
  "a link defined in a quote": `Vedi [r].\n\n${long(4)}\n\n> [r]: https://example.com`,
  "a code block that opens on its list marker's line": `- ~~~\n  codice\n  ~~~\n\n${long(4)}\n\n~~~\ndentro\n\n# non un titolo\n~~~`,
  "a paragraph with a line of one non-breaking space": `*${long(4).trim()}\n\u00a0\nancora corsivo*`,
  "blocks with no blank line between them": `${long(4)}\n## Titolo\n${long(5)}\n- punto\n\n\n    ${long(6)}`,
  "a footnote": `Vedi qui.[^a]\n\n${long(4)}\n\n[^a]: La nota.`,
};

describe("splitPieces", () => {
  for (const [name, block] of Object.entries(BLOCKS))
    it(`draws the same in pieces as in one: ${name}`, () => {
      const source = around(block);
      const pieces = splitPieces(source);
      expect(pieces.join("")).toBe(source);
      expect(pieces.map(html).join("\n")).toBe(html(source));
    });

  it("cuts a long text, also one with comments, formulas and boxes", () => {
    const source = Array.from({ length: 40 }, (_, n) => `${long(n)}\n\n<!-- ${n} -->\n\n$$\nx_{${n}}\n$$\n\n> **Esempio ${n}.1:** Titolo\n>\n> Testo.`).join("\n\n");
    const pieces = splitPieces(source);
    expect(pieces.length).toBeGreaterThanOrEqual(40);
    expect(Math.max(...pieces.map((piece) => piece.length))).toBeLessThan(2_000);
  });

  it("leaves a short text whole", () => {
    expect(splitPieces("Uno.\n\nDue.")).toEqual(["Uno.\n\nDue."]);
  });
});
