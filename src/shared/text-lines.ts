/** Lines shorter than this were ended by whoever wrote them. Programs that wrap prose do it at 60 to 80 characters. */
const NARROWEST_WRAP = 50;
/** A line that starts a list item, a heading, a quote or a table row, so the break before it is meant. */
const BLOCK_START = /^\s*(?:[-*+•|>#]|\d+[.)]\s)/;
/** The marks that open a block of code, also as the text of a list item, and close it. */
const FENCE = /^\s*(?:(?:[-*+]|\d+[.)])\s+)*(`{3,}(?=[^`]*$)|~{3,})/;
const INDENTED = /^(?: {4}|\t)/;

/**
 * The texts of a plain-text file with its line breaks written so that Markdown keeps them. A file whose prose was wrapped
 * at a fixed width keeps only the breaks that aren't from the wrapping, so its paragraphs still fill the page. The texts
 * are parts of one file, and are judged together. Code is left as it is: Markdown keeps its lines, and the two spaces that
 * keep another line would be part of it.
 */
export function keepLines(texts: readonly string[]): string[] {
  const all = texts.map((text) => text.replace(/\r\n?/g, "\n").split("\n"));
  const code = all.map(codeLines);
  const width = wrapWidth(all, code);
  return all.map((lines, part) =>
    lines
      .map((line, i) => {
        const next = lines[i + 1];
        if (code[part]![i] || !line.trim() || !next?.trim()) return line;
        return width && wrapped(line, next, width) && !BLOCK_START.test(next) ? line : `${line.trimEnd()}  `;
      })
      .join("\n"),
  );
}

/** Which lines of a text Markdown shows as code: between two fences, or indented after an empty line. */
function codeLines(lines: string[]): boolean[] {
  let fence = "";
  /** How far in the text of the list item starts that the open fence is in, or 0 outside a list. */
  let item = 0;
  let indented = false;
  return lines.map((line, i) => {
    const mark = FENCE.exec(line)?.[1];
    // A line further out ends the item, and its code with it.
    if (fence && line.trim() && indentOf(line) < item) fence = "";
    if (fence) {
      if (mark?.startsWith(fence) && line.trim() === mark) fence = "";
      return true;
    }
    // After a line of text an indented one only goes on with its paragraph.
    indented = INDENTED.test(line) && line.trim() !== "" && (indented || !lines[i - 1]?.trim());
    if (indented || !mark) return indented;
    fence = mark;
    const before = line.slice(0, line.indexOf(mark));
    item = before.trim() ? columns(before) : 0;
    return true;
  });
}

/** The width of a text as Markdown counts it, with tab stops every four columns. */
const columns = (text: string) => [...text].reduce((at, char) => (char === "\t" ? at + 4 - (at % 4) : at + 1), 0);
const indentOf = (line: string) => columns(/^\s*/.exec(line)![0]);

/** The break after `line` is one that wrapping makes: the next word would have passed the width. */
function wrapped(line: string, next: string, width: number): boolean {
  return line.trimEnd().length + 1 + /^\S+/.exec(next.trimStart())![0].length > width;
}

/** The width a file's prose was wrapped at, or 0 when its lines are as they were written. */
function wrapWidth(all: string[][], code: boolean[][]): number {
  // A long address or a line of signs passes any width.
  const lengths = all.flatMap((lines, part) => lines.filter((_, i) => !code[part]![i])).map((line) => line.trimEnd()).filter((line) => /\S\s+\S/.test(line)).map((line) => line.length).sort((a, b) => a - b);
  const width = lengths[Math.floor((lengths.length - 1) * 0.95)] ?? 0;
  if (width < NARROWEST_WRAP) return 0;
  let breaks = 0;
  let full = 0;
  let midSentence = 0;
  for (const [part, lines] of all.entries())
    for (let i = 0; i + 1 < lines.length; i += 1) {
      const next = lines[i + 1]!;
      if (code[part]![i] || code[part]![i + 1] || !lines[i]!.trim() || !next.trim() || BLOCK_START.test(next)) continue;
      breaks += 1;
      if (wrapped(lines[i]!, next, width)) full += 1;
      if (/^\s*\p{Ll}/u.test(next)) midSentence += 1;
    }
  return full >= breaks * 0.6 && midSentence >= breaks * 0.4 ? width : 0;
}
