/** How many chunks long a table or a math or code block may be and still stay whole. */
const PROTECTED_CHUNKS = 4;

/** The code, math and tables of a text, which no cut goes through: each one's start and end. */
export function wholeSpans(text: string): Array<{ start: number; end: number }> {
  const tables = [...text.matchAll(/(?:^[ \t]*\|.*(?:\n|$))+/gm)].map((table) => ({ start: table.index, end: table.index + table[0].trimEnd().length }));
  const blocks = [...text.matchAll(/```[\s\S]*?```|~~~[\s\S]*?~~~|\$\$[\s\S]*?\$\$|\\\[[\s\S]*?\\\]|(?<!\\)\$(?!\$)(?:[^$\n]|\n(?!\n)){1,400}?(?<!\\)\$/g)]
    .map((match) => ({ start: match.index, end: match.index + match[0].length }));
  return [...blocks, ...tables];
}

/**
 * SRC-20: section-local chunks with one-sentence overlap and intact math, code and tables. Inline $…$ math stays within one
 * paragraph and 400 characters, so dollar amounts far apart ("costs $5" … "$7") do not join into one unsplittable span.
 * A block longer than PROTECTED_CHUNKS chunks (a long code listing or table) would become one passage that the embedder reads
 * only in part and that can fill a prompt, so it is split like text, but only at line breaks.
 */
export function chunkText(text: string, maxChars = 1400): Array<{ text: string; start: number; end: number }> {
  const protectedRanges = wholeSpans(text);
  const inside = (n: number) =>
    protectedRanges.some(
      (range) =>
        n > range.start &&
        n < range.end &&
        !(range.end - range.start > maxChars * PROTECTED_CHUNKS && text[n] === "\n"),
    );
  const ends = [...text.matchAll(/(?<=[.!?])\s+|\n{2,}/g)]
    .map((match) => match.index + match[0].length).filter((n) => !inside(n));
  ends.push(text.length);
  const pieces: Array<{ start: number; end: number }> = [];
  let start = 0;
  for (const end of ends) {
    while (end - start > maxChars) {
      let cut = start + maxChars;
      while (cut > start && (!/\s/.test(text[cut] ?? "") || inside(cut))) cut -= 1;
      if (cut <= start) {
        cut = start + maxChars;
        while (cut < end && (!/\s/.test(text[cut] ?? "") || inside(cut))) cut += 1;
      }
      pieces.push({ start, end: cut });
      start = cut;
    }
    if (end > start) pieces.push({ start, end });
    start = end;
  }
  const chunks: Array<{ text: string; start: number; end: number }> = [];
  let first = 0;
  while (first < pieces.length) {
    let last = first;
    while (last + 1 < pieces.length && pieces[last + 1]!.end - pieces[first]!.start <= maxChars) last += 1;
    const a = pieces[first]!.start;
    const b = pieces[last]!.end;
    const body = text.slice(a, b);
    if (body.trim()) {
      const value = body.trim();
      const start = a + body.indexOf(value);
      chunks.push({ text: value, start, end: start + value.length });
    }
    // Overlap the final sentence only when it still leaves room for the next one.
    first = last > first && last + 1 < pieces.length && pieces[last + 1]!.end - pieces[last]!.start <= maxChars ? last : last + 1;
  }
  return chunks;
}
