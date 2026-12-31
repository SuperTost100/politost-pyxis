/**
 * About how much Markdown one piece holds, in characters. One shorter than this takes the next block too, since each
 * piece is parsed on its own.
 */
const PIECE = 700;

/** A link's or a footnote's definition counts for the whole text, wherever it is. */
const DEFINITION = /^ {0,3}\[[^\]\n]+\]:/m;

/** The HTML blocks that go on over blank lines, as CommonMark lists them: how each opens and what is on its last line. */
const HTML: ReadonlyArray<readonly [opens: RegExp, closes: RegExp]> = [
  [/^ {0,3}<!--/, /-->/],
  [/^ {0,3}<(?:script|pre|style|textarea)(?:[\s>]|$)/i, /<\/(?:script|pre|style|textarea)>/i],
  [/^ {0,3}<\?/, /\?>/],
  [/^ {0,3}<!\[CDATA\[/, /\]\]>/],
  [/^ {0,3}<![a-z]/i, />/],
];

/** What ends the block that `line` opens, for a block that can hold blank lines and is still open after it. */
function endOf(line: string): RegExp | null {
  const mark = /^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*|(\${2,})[^$]*)$/.exec(line);
  const fence = mark?.[1] ?? mark?.[2] ?? mark?.[3];
  if (fence) return new RegExp(`^ {0,3}\\${fence[0]}{${fence.length},}[ \\t]*$`);
  const closes = HTML.find(([opens]) => opens.test(line))?.[1];
  return closes && !closes.test(line) ? closes : null;
}

/** A line that can go on a block from before the blank line above it: indented, or one more item of a list. */
const GOES_ON = /^(?:[ \t]|[-*+](?:[ \t]|$)|\d+[.)](?:[ \t]|$))/;

/**
 * Cuts Markdown between its top-level blocks, so a long text can be drawn a piece at a time. Every piece drawn in order
 * gives what the whole text gives. A block is never cut, so a long list, box or code block is one piece however long.
 */
export function splitPieces(source: string): string[] {
  if (source.length <= PIECE || DEFINITION.test(source)) return [source];
  const pieces: string[] = [];
  let start = 0;
  let at = 0;
  let blank = false;
  // The end of the block the line is in, when a blank line does not end it.
  let closing: RegExp | null = null;
  for (const line of source.split("\n")) {
    if (closing) {
      if (closing.test(line)) closing = null;
    } else {
      if (blank && at - start >= PIECE && line.trim() && !GOES_ON.test(line)) {
        pieces.push(source.slice(start, at));
        start = at;
      }
      closing = endOf(line);
    }
    blank = !line.trim();
    at += line.length + 1;
  }
  pieces.push(source.slice(start));
  return pieces;
}
