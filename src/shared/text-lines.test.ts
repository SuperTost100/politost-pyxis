import { expect, it } from "vitest";
import { parseMarkdown } from "./markdown-tree";
import { keepLines } from "./text-lines";

const wrap = (text: string, width: number) =>
  text.split(" ").reduce((out, word) => (out.length - out.lastIndexOf("\n") - 1 + 1 + word.length > width ? `${out}\n${word}` : out ? `${out} ${word}` : word), "");
const prose =
  "La conduzione è il trasporto di calore in un corpo fermo, dalle zone calde alle zone fredde, e la legge di Fourier dice che il flusso è proporzionale al gradiente di temperatura. La costante di proporzionalità è la conducibilità termica del materiale, che nei metalli è molto più alta che negli isolanti, perché gli elettroni liberi portano calore insieme agli ioni del reticolo.";

it("keeps the lines of notes written one per line", () => {
  expect(keepLines(["Fourier: q = -k dT/dx\nNewton: q = h (Ts - T)\nStefan-Boltzmann: q = e s T^4\n\nBiot"])).toEqual([
    "Fourier: q = -k dT/dx  \nNewton: q = h (Ts - T)  \nStefan-Boltzmann: q = e s T^4\n\nBiot",
  ]);
});

it("keeps every line when each is a whole paragraph", () => {
  const line = "Un paragrafo intero scritto su una riga sola, senza righe vuote tra questo e quello che viene dopo.";
  expect(keepLines([`${line}\n${prose}\n${line}`])).toEqual([`${line}  \n${prose}  \n${line}`]);
});

it("lets prose wrapped at a fixed width fill the page", () => {
  for (const width of [60, 72, 80]) {
    const file = `${wrap(prose, width)}\n\n${wrap(prose, width)}`;
    expect(keepLines([file])).toEqual([file]);
  }
});

it("keeps the meant breaks of a wrapped file: a list, a short line, a title over its text", () => {
  const file = `TRASMISSIONE DEL CALORE\n${wrap(prose, 72)}\n- conduzione\n- convezione\n\n${wrap(prose, 72)}`;
  const [kept] = keepLines([file]);
  expect(kept).toContain("CALORE  \n");
  expect(kept).toContain("  \n- conduzione  \n- convezione\n\n");
  expect(kept!.match(/ {2}\n/g)).toHaveLength(3);
});

it("reads Windows line breaks, and leaves empty texts alone", () => {
  expect(keepLines(["uno\r\ndue\r\n\r\ntre", "", "uno"])).toEqual(["uno  \ndue\n\ntre", "", "uno"]);
});

it("judges the parts of a file together", () => {
  const long = wrap(prose, 72);
  expect(keepLines([long, "Una riga corta\ne un'altra"])).toEqual([long, "Una riga corta  \ne un'altra"]);
});

it("leaves code as it is written", () => {
  const python = "```python\ntotal = a + \\\n    b\nprint(total)\n```";
  const indented = "    q = -k dT/dx\n    q = h dT\n\n    s = 1";
  const open = "~~~\nun blocco che non si chiude\nfino in fondo";
  expect(keepLines([`Codice:\n${python}\ndopo\ne ancora`, `Formule:\n\n${indented}`, open])).toEqual([
    `Codice:  \n${python}\ndopo  \ne ancora`,
    `Formule:\n\n${indented}`,
    open,
  ]);
});

it("leaves code inside a list as it is written", () => {
  for (const mark of ["-", "*", "3.", "- 1)"]) {
    const pad = " ".repeat(mark.length + 1);
    const file = `${mark} \`\`\`python\n${pad}total = a + \\\n${pad}    b\n${pad}\`\`\`\ndopo\ne ancora`;
    expect(keepLines([file]), mark).toEqual([file.replace("\ndopo\n", "\ndopo  \n")]);
  }
});

it("ends code left open in a list with its item", () => {
  expect(keepLines(["- ```python\n  print(1)\n\n  print(2)\n- altra voce\nsegue\n\nAlfa\nBeta"])).toEqual([
    "- ```python\n  print(1)\n\n  print(2)\n- altra voce  \nsegue\n\nAlfa  \nBeta",
  ]);
  // The next item may open code of its own.
  expect(keepLines(["- ```\n  a\n- ```\n  b\n  c\nfine\nqui"])).toEqual(["- ```\n  a\n- ```\n  b\n  c\nfine  \nqui"]);
});

it("does not take the width of prose from its code", () => {
  const code = `\`\`\`\n${Array.from({ length: 40 }, () => "const totale = primo + secondo + terzo + quarto + quinto + sesto + settimo + ottavo + nono;").join("\n")}\n\`\`\``;
  const file = wrap(prose, 72);
  expect(keepLines([file, code])).toEqual([file, code]);
});

/** The indent as the page keeps it, in no-break spaces. */
const indent = (text: string) => text.replace(/^ +/gm, (spaces) => "\u00a0".repeat(spaces.length));

it("still keeps an indented line that goes on a paragraph, with its indent", () => {
  expect(keepLines(["Titolo\n    rientrato\nfine"])).toEqual([indent("Titolo  \n    rientrato  \nfine")]);
});

it("keeps the indents of code written without a fence, also where a blank line cut it", () => {
  const body = "def cerca(lista, x):\n    basso = 0\n    while basso < 9:\n\tif lista[basso] == x:\n            return basso";
  const kept = indent(body.replace("\t", "    ").replaceAll("\n", "  \n"));
  expect(keepLines([body, "    # altrove\n    return -1", "        return 0"])).toEqual([
    kept,
    indent("    # altrove  \n    return -1"),
    indent("        return 0"),
  ]);
});

it("keeps the first indent of a paragraph, and none inside one that wrapping made", () => {
  const file = wrap(prose, 72).replaceAll("\n", "\n  ");
  expect(keepLines([`  ${file}`])).toEqual([`\u00a0\u00a0${file}`]);
});

it("leaves the indents that make a list", () => {
  const list = "- uno\n  segue\n    - sotto\n\n  ancora uno\n\nFine\n  rientrata";
  expect(keepLines([list])).toEqual(["- uno  \n  segue  \n    - sotto\n\n  ancora uno\n\nFine  \n\u00a0\u00a0rientrata"]);
  expect(keepLines(["    - uno\n    - due"])).toEqual(["- uno  \n- due"]);
  expect(keepLines(["Voci:\n  - uno\n  - due"])).toEqual(["Voci:  \n  - uno  \n  - due"]);
});

it("keeps the items of an indented list side by side, and what is under them under them", () => {
  /** The text of each item, with the items inside it in a list of their own. */
  type Item = string | Item[];
  const items = (node: { type: string; value?: string; children?: unknown[] }): Item[] =>
    (node.children ?? []).flatMap((child) => {
      const at = child as Parameters<typeof items>[0];
      return at.type === "text" ? [at.value!] : at.type === "list" ? [items(at)] : items(at);
    });
  const read = (text: string) => items(parseMarkdown(keepLines([text])[0]!) as Parameters<typeof items>[0]);
  for (const pad of ["", " ", "  ", "   ", "    ", "\t", "      "]) {
    expect(read(`${pad}- uno\n${pad}- due\n${pad}- tre`), JSON.stringify(pad)).toEqual([["uno", "due", "tre"]]);
    expect(read(`${pad}1. uno\n${pad}2. due`), JSON.stringify(pad)).toEqual([["uno", "due"]]);
    expect(read(`${pad}- uno\n${pad}    - sotto\n${pad}- due`), JSON.stringify(pad)).toEqual([["uno", ["sotto"], "due"]]);
  }
  // One that starts further in than the rest.
  expect(read("    - uno\n  - due\n- tre")).toEqual([["uno", "due", "tre"]]);
  // The margin is the list's: what follows it keeps its own.
  expect(keepLines(["    - uno\n\nFine\n    rientrata"])).toEqual(["- uno\n\nFine  \n\u00a0\u00a0\u00a0\u00a0rientrata"]);
});

it("takes the indent of a fence off its code, and no more", () => {
  const code = (text: string) => (parseMarkdown(keepLines([text])[0]!).children as Array<{ type: string; value?: string }>).map((node) => [node.type, node.value]);
  for (const pad of ["", "  ", "    ", "\t"])
    expect(code(`${pad}~~~\n${pad}if x:\n${pad}  y\n${pad}~~~`), JSON.stringify(pad)).toEqual([["code", "if x:\n  y"]]);
  expect(code("    ~~~\nx\n      y\n    ~~~\n")).toEqual([["code", "x\n  y"]]);
  // A no-break space is part of the code.
  expect(code("    ~~~\n\u00a0x\n    \u00a0y\n    ~~~")).toEqual([["code", "\u00a0x\n\u00a0y"]]);
});

it("measures a tab after a list marker to its tab stop", () => {
  const code = "-\t```\n    a\n    b\n    ```";
  expect(keepLines([code])).toEqual([code]);
});

it("leaves code in a quote as it is written", () => {
  const code = "> ```python\n> total = a + \\\n>     b\n> ```";
  expect(keepLines([`${code}\n\nAlfa\nBeta`])).toEqual([`${code}\n\nAlfa  \nBeta`]);
});

it("adds nothing inside a code span that crosses a line", () => {
  expect(keepLines(["Scrivi `a\nb` e poi\nbasta, con `c`\nfine"])).toEqual(["Scrivi `a\nb` e poi  \nbasta, con `c`  \nfine"]);
});
