import { codeRanges } from "./outside-code";

/** Lines shorter than this were ended by whoever wrote them. Programs that wrap prose do it at 60 to 80 characters. */
const NARROWEST_WRAP = 50;
/** A line that starts a list item, a heading, a quote or a table row, so the break before it is meant. */
const BLOCK_START = /^\s*(?:[-*+•|>#]|\d+[.)]\s)/;
/** What code starts with, a mark or an indent, also in a list or a quote. A text without any is not parsed. */
const MAYBE_CODE = /`|~~~|^[-*+>\d.) \t]*(?: {4}|\t)/m;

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

/** Which lines of a text end inside code, as the Markdown parser reads it, so that a space added there would show. */
function codeLines(lines: string[]): boolean[] {
  const text = `${lines.join("\n")}\n`;
  const ranges = MAYBE_CODE.test(text) ? codeRanges(text) : [];
  let at = -1;
  let next = 0;
  return lines.map((line) => {
    at += line.length + 1;
    while (next < ranges.length && ranges[next]![1] <= at) next += 1;
    return next < ranges.length && ranges[next]![0] <= at;
  });
}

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
