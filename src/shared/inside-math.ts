/**
 * True when `index` is inside a `$...$`, `$$...$$`, `\(...\)` or `\[...\]` span that is not closed yet. An escaped dollar
 * sign is not a delimiter.
 */
export function insideMath(text: string, index: number): boolean {
  return mathStart(text, index) !== null;
}

/** Where the formula `index` is in begins, just after its opening delimiter, or null outside a formula (see `insideMath`). */
export function mathStart(text: string, index: number): number | null {
  let open: "$" | "$$" | "\\" | null = null;
  let start = 0;
  for (let i = 0; i < index; i += 1) {
    const char = text[i];
    if (char === "\\") {
      const next = text[i + 1];
      if (open === null && (next === "(" || next === "[")) {
        open = "\\";
        start = i + 2;
      } else if (open === "\\" && (next === ")" || next === "]")) open = null;
      i += 1;
    } else if (char === "$") {
      const mark = text[i + 1] === "$" ? "$$" : "$";
      if (mark === "$$") i += 1;
      if (open === null) {
        open = mark;
        start = i + 1;
      } else if (open === mark) open = null;
    }
  }
  return open === null ? null : start;
}
