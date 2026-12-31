/** Lines shorter than this were ended by whoever wrote them. Programs that wrap prose do it at 60 to 80 characters. */
const NARROWEST_WRAP = 50;
/** A line that starts a list item, a heading, a quote or a table row, so the break before it is meant. */
const BLOCK_START = /^\s*(?:[-*+•|>#]|\d+[.)]\s)/;

/**
 * The texts of a plain-text file with its line breaks written so that Markdown keeps them. A file whose prose was wrapped
 * at a fixed width keeps only the breaks that aren't from the wrapping, so its paragraphs still fill the page. The texts
 * are parts of one file, and are judged together.
 */
export function keepLines(texts: readonly string[]): string[] {
  const all = texts.map((text) => text.replace(/\r\n?/g, "\n").split("\n"));
  const width = wrapWidth(all);
  return all.map((lines) =>
    lines
      .map((line, i) => {
        const next = lines[i + 1];
        if (!line.trim() || !next?.trim()) return line;
        return width && wrapped(line, next, width) && !BLOCK_START.test(next) ? line : `${line.trimEnd()}  `;
      })
      .join("\n"),
  );
}

/** The break after `line` is one that wrapping makes: the next word would have passed the width. */
function wrapped(line: string, next: string, width: number): boolean {
  return line.trimEnd().length + 1 + /^\S+/.exec(next.trimStart())![0].length > width;
}

/** The width a file's prose was wrapped at, or 0 when its lines are as they were written. */
function wrapWidth(all: string[][]): number {
  // A long address or a line of signs passes any width.
  const lengths = all.flat().map((line) => line.trimEnd()).filter((line) => /\S\s+\S/.test(line)).map((line) => line.length).sort((a, b) => a - b);
  const width = lengths[Math.floor((lengths.length - 1) * 0.95)] ?? 0;
  if (width < NARROWEST_WRAP) return 0;
  let breaks = 0;
  let full = 0;
  let midSentence = 0;
  for (const lines of all)
    for (let i = 0; i + 1 < lines.length; i += 1) {
      const next = lines[i + 1]!;
      if (!lines[i]!.trim() || !next.trim() || BLOCK_START.test(next)) continue;
      breaks += 1;
      if (wrapped(lines[i]!, next, width)) full += 1;
      if (/^\s*\p{Ll}/u.test(next)) midSentence += 1;
    }
  return full >= breaks * 0.6 && midSentence >= breaks * 0.4 ? width : 0;
}
