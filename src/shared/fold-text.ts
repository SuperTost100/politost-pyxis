/** Lower case, no accents, one kind of apostrophe: "perche" finds "Perché" and "dell'energia" finds "dell’energia". */
export function foldText(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[‘’ʼ]/g, "'")
    .toLocaleLowerCase();
}

/** The text with `fold` applied to its prose, its $formulas$ kept as they are. */
export const outsideMath = (text: string, fold: (prose: string) => string): string =>
  text
    .split(/(\$[^$]*\$)/)
    .map((piece) => (piece.startsWith("$") ? piece : fold(piece)))
    .join("");
