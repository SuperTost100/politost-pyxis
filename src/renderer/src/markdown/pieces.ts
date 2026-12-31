import { parseMarkdown, start, type MdNode } from "../../../shared/markdown-tree";

/**
 * About how much Markdown one piece holds, in characters. One shorter than this takes the next block too, since each
 * piece is parsed on its own.
 */
const PIECE = 700;

/** Whether a link's or a footnote's definition is in the tree: it counts for the whole text, wherever it is. */
const defines = (node: MdNode): boolean =>
  node.type === "definition" || node.type === "footnoteDefinition" || (node.children?.some(defines) ?? false);

/**
 * Cuts Markdown between its top-level blocks, so a long text can be drawn a piece at a time. Every piece drawn in order
 * gives what the whole text gives. A block is never cut, so a long list, box or code block is one piece however long.
 */
export function splitPieces(source: string): string[] {
  if (source.length <= PIECE) return [source];
  const tree = parseMarkdown(source);
  if (defines(tree)) return [source];
  const pieces: string[] = [];
  let from = 0;
  for (const block of tree.children ?? []) {
    // From the start of its line: the parser leaves a block's indentation out.
    const at = source.lastIndexOf("\n", start(block) - 1) + 1;
    if (at - from < PIECE) continue;
    pieces.push(source.slice(from, at));
    from = at;
  }
  pieces.push(source.slice(from));
  return pieces;
}
