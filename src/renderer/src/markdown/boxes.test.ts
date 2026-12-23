import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import { describe, expect, it } from "vitest";
import { numberedBoxes } from "../../../shared/book-boxes";
import { rehypeBoxes } from "./boxes";
import { rehypePlugins, remarkPlugins } from "./plugins";
import { markdownSource } from "./source";

/** A text as the Markdown view draws it. The view's own `header` is a paragraph with the warning's icon. */
const draw = (text: string) =>
  renderToStaticMarkup(
    createElement(
      ReactMarkdown,
      { remarkPlugins, rehypePlugins: [...rehypePlugins, rehypeBoxes], skipHtml: true },
      markdownSource(text),
    ),
  );
const book = (text: string) => draw(numberedBoxes(text));
const frame = (look: string, label: string) => `<blockquote class="px-box is-${look}" role="group" aria-label="${label}">`;
const head = (name: string, title = "") =>
  `<strong class="px-box-name">${name}</strong>${title ? ` <span class="px-box-title">${title}</span>` : ""}</header>`;

describe("a book's boxes, drawn", () => {
  it("have the look of their kind, and always their name in words", () => {
    for (const [mark, name, look] of [
      ['definition{id="1.1"}', "Definizione 1.1", "panel"],
      ['theorem{id="1.2"}', "Teorema 1.2", "statement"],
      ['theorem{id="1.3" kind="lemma"}', "Lemma 1.3", "statement"],
      ['theorem{id="1.4" kind="proposition"}', "Proposizione 1.4", "statement"],
      ['theorem{id="1.5" kind="corollary"}', "Corollario 1.5", "statement"],
      ["proof", "Dimostrazione", "rule"],
      ['example{id="1.6"}', "Esempio 1.6", "rule"],
      ['remark{id="1.7"}', "Osservazione 1.7", "rule"],
      ['mistake{id="1.8"}', "Errore tipico 1.8", "warning"],
    ] as const) {
      const html = book(`:::${mark}\nTesto.\n:::`);
      expect(html).toContain(frame(look, name));
      expect(html).toContain(head(name));
      expect(html).toContain("<p>Testo.</p>");
    }
  });

  it("have name, number and title on the first line, and the text apart from it", () => {
    const html = book(':::definition{id="2.1" title="Limite finito di $f$"}\nSi dice che **tende a** $\\ell$.\n:::');
    expect(html).toMatch(/<strong class="px-box-name">Definizione 2\.1<\/strong> <span class="px-box-title">Limite finito di <span class="katex">/);
    // A numbered box comes from the book, so its line is the title even when it ends like a sentence.
    expect(book(':::example{id="1.1" title="Attenzione."}\nTesto.\n:::')).toContain(head("Esempio 1.1", "Attenzione."));
    expect(html).toMatch(/<\/header>\s*<div class="px-box-body"><p>Si dice che <strong>tende a<\/strong> /);
  });

  it("hold lists and long formulas, and one that is never closed runs to the end", () => {
    const html = book(':::example{id="1.1" title="Molla"}\nCalcola:\n\n1. primo\n2. secondo\n\n$$\n\\sum_{k=1}^{n} a_k + b_k + c_k + d_k = 0\n$$\n\nFine.');
    expect(html.match(/<blockquote/g)).toHaveLength(1);
    const inside = html.slice(html.indexOf("px-box-body"), html.indexOf("</blockquote>"));
    for (const part of ["<ol>", "katex-display", "<p>Fine.</p>"]) expect(inside).toContain(part);
  });

  it("are one box each side by side, and a box inside another stays in it", () => {
    const html = book(':::theorem{id="1.1"}\nVale.\n:::\n:::proof\nOvvio.\n:::');
    expect(html.match(/<blockquote class="px-box/g)).toHaveLength(2);
    const nested = book(':::theorem{id="1.1"}\nFuori.\n\n:::proof\nDentro.\n:::\n:::\n\nDopo.');
    expect(nested.match(/<blockquote/g)).toHaveLength(1);
    expect(nested).toContain("<p><strong>Dimostrazione</strong></p>");
    expect(nested.indexOf("Dentro.")).toBeLessThan(nested.indexOf("</blockquote>"));
    expect(nested.indexOf("Dopo.")).toBeGreaterThan(nested.indexOf("</blockquote>"));
  });

  it("leave a kind the app does not know as plain text", () => {
    expect(book(':::nota{id="1.1" title="x"}\nTesto.\n:::')).toBe("<p>Testo.</p>");
  });

  it("are drawn in a lesson that quotes one, with its citation mark", () => {
    const html = draw("> **Teorema:** del confronto [P1](cite:p1)\n>\n> Vale. [P1](cite:p1)");
    expect(html).toContain(frame("statement", "Teorema"));
    expect(html).toMatch(/<span class="px-box-title">del confronto <a href="">P1<\/a><\/span>/);
    // A sentence that starts on the name's line is the text, not a title.
    for (const quote of ["> **Esempio:** la molla si allunga", "> **Esempio:** La molla si allunga.\n>\n> Poi torna."])
      expect(draw(quote)).toMatch(/Esempio<\/strong><\/header><div class="px-box-body"><p>[Ll]a molla si allunga/);
  });

  it("are drawn when the bold words are the box's own title, as a chat quotes it", () => {
    for (const quote of ["> **Teorema dell'impulso.** La variazione è uguale all'impulso.", "> **Teorema dell'impulso**: La variazione è uguale all'impulso.", "> **Teorema dell'impulso**\n>\n> La variazione è uguale all'impulso."]) {
      const html = draw(quote);
      expect(html).toContain('<blockquote class="px-box is-statement" role="group"');
      expect(html).toMatch(/px-box-name">Teorema dell(?:'|&#x27;|’)impulso<\/strong><\/header>\s*<div class="px-box-body"><p>La variazione/);
    }
    expect(draw("> **Definizione 2.1.** Un insieme è aperto se…")).toContain(`${frame("panel", "Definizione 2.1")}`);
  });

  it("are never made from any other quote, nor from HTML in the text", () => {
    for (const text of [
      "> Una citazione.",
      "> **Teorema** è una parola greca.",
      "> **Teorema di Rolle** e teorema di Lagrange sono parenti.",
      "> **Nota:** attenzione.",
      "> Il **Teorema:** del confronto",
      "**Teorema:** del confronto",
      '<blockquote class="px-box is-warning">x</blockquote>',
    ])
      expect(draw(text)).not.toContain("px-box");
    const html = book(':::theorem{id="1.1" title="<img src=x onerror=alert(1)> <b class=px-box>x</b>"}\n<script>alert(1)</script>\n\nTesto.\n:::');
    expect(html).toContain("px-box is-statement");
    expect(html).not.toMatch(/<img|<script|<b |onerror/);
  });

  it("keep the formula of a title in bold drawn, and name the box without its source", () => {
    const html = draw("> **Teorema su $x^2$.** Vale sempre.");
    expect(html).toMatch(/<strong class="px-box-name">Teorema su <span class="px-formula-run"><span class="katex">/);
    const label = /role="group" aria-label="([^"]*)"/.exec(html)?.[1];
    expect(label).toBe("Teorema su x2");
    expect(html).toContain("<p>Vale sempre.</p>");
    expect(draw("> **Teorema dell'impulso**. Vale.")).toContain('<strong class="px-box-name">Teorema dell');
  });
});
