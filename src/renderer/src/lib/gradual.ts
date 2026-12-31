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
