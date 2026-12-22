import { strToU8, zipSync } from "fflate";

export type BookChapter = {
  /** Defaults to "c1", "c2"… by position. A book update matches chapters by this id. */
  id?: string;
  title: string;
  /** The chapter's Markdown, with its "## p1 | Title" passages. */
  text: string;
};

/**
 * A public smartbook (.ptsb): smartbook.json, chapters/01.md and on in order, and any other files such as
 * esercizi.md or esami.md.
 */
export function makeBook({
  id,
  title = "Fisica",
  version,
  chapters,
  files = {},
}: {
  id: string;
  title?: string;
  version?: string;
  chapters: BookChapter[];
  files?: Record<string, string>;
}): Uint8Array {
  const entries = chapters.map((chapter, index) => ({
    id: chapter.id ?? `c${index + 1}`,
    number: index + 1,
    title: chapter.title,
    file: `${String(index + 1).padStart(2, "0")}.md`,
    text: chapter.text,
  }));
  return zipSync({
    "smartbook.json": strToU8(
      JSON.stringify({
        id,
        title,
        version,
        access: "public",
        chapters: entries.map(({ text: _text, ...entry }) => entry),
      }),
    ),
    ...Object.fromEntries(
      entries.map((entry) => [`chapters/${entry.file}`, strToU8(entry.text)]),
    ),
    ...Object.fromEntries(
      Object.entries(files).map(([name, text]) => [name, strToU8(text)]),
    ),
  });
}

/**
 * A chapter with every kind of box a PoliTost book has: a long theorem, formulas (one wider than the page), an example
 * with a list, a box with no title and one with no number. The text is made up for the tests.
 */
export const BOXES_CHAPTER = `## p1 | Il limite
Il limite descrive come si comporta una funzione vicino a un punto, senza guardare il valore nel punto.

:::definition{id="1.1" title="Limite finito"}
Sia $f$ definita in un intorno di $x_0$, escluso al più $x_0$. Si dice che $f$ **tende a** $\\ell$ per $x \\to x_0$ se

$$
\\forall \\varepsilon > 0 \\ \\exists \\delta > 0 : \\ 0 < |x - x_0| < \\delta \\implies |f(x) - \\ell| < \\varepsilon
$$

In tal caso si scrive $\\lim_{x \\to x_0} f(x) = \\ell$.
:::

Spesso non serve la definizione: basta chiudere la funzione tra altre due di cui il limite è già noto.

:::theorem{id="1.2" title="Teorema del confronto, o dei due carabinieri"}
Siano $f$, $g$ e $h$ tre funzioni definite in un intorno $I$ di $x_0$, escluso al più $x_0$, con $f(x) \\le g(x) \\le h(x)$ per ogni $x$ di $I$ diverso da $x_0$. Se $f$ e $h$ hanno lo stesso limite finito $\\ell$, allora *anche* $g$ ha limite e

$$
\\lim_{x \\to x_0} g(x) = \\ell
$$

Lo stesso vale per i limiti destro e sinistro e per $x \\to \\pm\\infty$, con una semiretta al posto dell'intorno.
:::

:::proof
Fissato $\\varepsilon > 0$, esistono $\\delta_1$ e $\\delta_2$ tali che $\\ell - \\varepsilon < f(x)$ per $0 < |x - x_0| < \\delta_1$ e $h(x) < \\ell + \\varepsilon$ per $0 < |x - x_0| < \\delta_2$. Con $\\delta = \\min(\\delta_1, \\delta_2)$ si ha

$$
\\ell - \\varepsilon < f(x) \\le g(x) \\le h(x) < \\ell + \\varepsilon \\quad \\text{per ogni } x \\text{ con } 0 < |x - x_0| < \\delta \\text{, cioè } |g(x) - \\ell| < \\varepsilon
$$
:::

:::example{id="1.3" title="Un limite con il confronto"}
Calcoliamo il limite di $x^2 \\sin(1/x)$ per $x \\to 0$.

1. Per ogni $x \\ne 0$ vale $-1 \\le \\sin(1/x) \\le 1$.
2. Moltiplicando per $x^2$ si ottiene $-x^2 \\le x^2 \\sin(1/x) \\le x^2$.
3. I due estremi tendono a $0$, quindi il limite vale $0$.
:::

:::mistake{id="1.4" title="Il limite non è $f(x_0)$"}
Scrivere $\\lim_{x \\to x_0} f(x) = f(x_0)$ senza controllare che $f$ sia continua in $x_0$.
:::

:::remark{id="1.5"}
Il limite, se esiste, è unico.
:::

:::theorem{kind="corollary" title="Permanenza del segno"}
Se $\\ell > 0$, allora $f$ è positiva vicino a $x_0$.
:::

Dopo i riquadri il testo continua.
`;

/** A reply that quotes boxes of a book, in the form the AI reads them: their names in bold and no numbers. */
export const BOXES_REPLY = [
  "Il libro lo dice così:",
  "> **Teorema:** Teorema del confronto\n>\n> Se $f \\le g \\le h$ e gli estremi hanno lo stesso limite $\\ell$, allora anche $g$ tende a $\\ell$.",
  "> **Dimostrazione**\n>\n> Basta scegliere il più piccolo dei due intorni.",
  "> **Errore tipico:** Il limite non è il valore nel punto\n>\n> La funzione può non essere definita in $x_0$.",
  "> Una citazione qualunque resta una citazione.",
].join("\n\n");
