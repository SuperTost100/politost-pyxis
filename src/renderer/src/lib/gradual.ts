import { parseMarkdown, walk } from "../../../shared/markdown-tree";

/** A place between two pieces of a text in rows: before `piece` of `row`. The end is before the first piece of the row after the last. */
export type Place = { row: number; piece: number };
/** What is drawn of the text: always one stretch, which grows at both ends. */
export type Stretch = { from: Place; to: Place };
/** The length of each piece of a row, in characters, or null for a row that is not read yet. */
export type Lengths = (row: number) => readonly number[] | null;

/** The place at least `chars` characters after `at`, a whole piece at a time. It stops at a row that is not read. */
export function after(at: Place, chars: number, rows: number, lengths: Lengths): Place {
  let { row, piece } = at;
  for (let left = chars; row < rows; ) {
    const pieces = lengths(row);
    if (!pieces) break;
    if (piece >= pieces.length) {
      row += 1;
      piece = 0;
    } else if (left > 0) left -= pieces[piece++]!;
    else break;
  }
  return { row, piece };
}

/** The place at least `chars` characters before `at`, a whole piece at a time. It stops at a row that is not read. */
export function before(at: Place, chars: number, lengths: Lengths): Place {
  let { row, piece } = at;
  for (let left = chars; left > 0; ) {
    if (piece > 0) left -= lengths(row)?.[--piece] ?? 0;
    else {
      const pieces = row > 0 ? lengths(row - 1) : null;
      if (!pieces) break;
      row -= 1;
      piece = pieces.length;
    }
  }
  return { row, piece };
}

/** What the student is reading: the letters of each piece of its text, and whether it is the cited passage. */
export type Reading = { parts: readonly string[]; cited: boolean };

/** Only the letters and digits, which a text has the same on the page and in its Markdown. */
export const lettersOf = (text: string) => text.replace(/[^\p{L}\p{N}]+/gu, "");

/** A row's words as the page draws them, where it writes some as character references (`&amp;`, `&#232;`). */
function drawnText(text: string): string {
  if (!/&#?\w+;/.test(text)) return text;
  let drawn = "";
  walk(parseMarkdown(text), (node) => void (drawn += node.value ?? ""));
  return drawn;
}

/** The place of what is being read in another text in rows, or null when it isn't there. `pieces` reads one row. */
export function placeOf(reading: Reading, rows: ReadonlyArray<{ text: string; current: boolean }>, pieces: (row: number) => readonly string[]): Place | null {
  const holds = (text: string) => {
    const letters = lettersOf(drawnText(text));
    return reading.parts.every((part) => letters.includes(part));
  };
  const having = rows.flatMap((one, row) => (holds(one.text) ? [row] : []));
  if (reading.cited) having.sort((a, b) => Number(rows[b]!.current) - Number(rows[a]!.current));
  // Words of one paragraph can also be apart in another row, so a piece that has them all comes first.
  for (const row of having) {
    const piece = pieces(row).findIndex(holds);
    if (piece >= 0) return { row, piece };
  }
  return having.length ? { row: having[0]!, piece: 0 } : null;
}
