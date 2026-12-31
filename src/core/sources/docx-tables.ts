/** Word's own limit on the columns of a table. A wider one was made to fill memory, and is read as paragraphs. */
const MAX_COLUMNS = 63;
/** A cell with more text than this holds a part of the page, not a value: its table only places the text. */
const MAX_CELL = 1_000;

type Cell = { from: number; to: number; columns: number; rows: number };
type Table = { from: number; rows: Cell[][]; holdsTable: boolean };

/**
 * mammoth's HTML with each table replaced by what `hold` returns for it as a Markdown table, whose first row is the header.
 * `cellText` gives the text of a cell's HTML on one line, with nothing in it that ends the cell.
 *
 * A table that only places text on the page stays as it is, to be read as paragraphs: one row (a box, or an equation with
 * its number), another table or a heading in a cell, or a cell as long as a page's paragraphs. One with no text at all,
 * such as a grid of pictures, stays too, and leaves nothing.
 */
export function replaceTables(html: string, cellText: (html: string) => string, hold: (table: string) => string): string {
  const tags = /<(\/?)(table|tr|t[dh])\b([^<>]*)>/g;
  const open: Table[] = [];
  let out = "";
  let done = 0;
  for (let tag = tags.exec(html); tag; tag = tags.exec(html)) {
    const [whole, closes, name, attributes] = tag as unknown as [string, string, string, string];
    const table = open.at(-1);
    if (name === "table" && !closes) {
      if (table) table.holdsTable = true;
      open.push({ from: tag.index, rows: [], holdsTable: false });
    } else if (!table) continue;
    else if (name === "table") {
      open.pop();
      const markdown = table.holdsTable ? null : markdownTable(html, table.rows, cellText);
      if (markdown === null) continue;
      out += html.slice(done, table.from) + hold(markdown);
      done = tags.lastIndex;
    } else if (name === "tr") {
      if (!closes) table.rows.push([]);
    } else if (closes) {
      const cell = table.rows.at(-1)?.at(-1);
      if (cell) cell.to = tag.index;
    } else {
      const span = (of: string) => Math.max(1, Number(new RegExp(`\\b${of}="(\\d+)"`).exec(attributes)?.[1]) || 1);
      const from = tag.index + whole.length;
      table.rows.at(-1)?.push({ from, to: from, columns: span("colspan"), rows: span("rowspan") });
    }
  }
  return out + html.slice(done);
}

/**
 * The Markdown of a table's rows, or null when it isn't one to keep. The text of a merged cell is in the first column and
 * row it covers, and the others stay empty, so every value stays under its own heading. Rows with no text are left out.
 */
function markdownTable(html: string, rows: Cell[][], cellText: (html: string) => string): string | null {
  const lines: string[][] = [];
  /** How many more rows the merged cell above covers, for each column. */
  const covered: number[] = [];
  let width = 0;
  for (const row of rows) {
    const line: string[] = [];
    const skipCovered = () => {
      while (covered[line.length]! > 0) {
        covered[line.length]! -= 1;
        line.push("");
      }
    };
    for (const cell of row) {
      const inner = html.slice(cell.from, cell.to);
      if (/<h[1-3]\b/.test(inner)) return null;
      const text = cellText(inner);
      if (text.length > MAX_CELL) return null;
      skipCovered();
      if (line.length + cell.columns > MAX_COLUMNS) return null;
      for (let n = 0; n < cell.columns; n += 1) {
        covered[line.length] = cell.rows - 1;
        line.push(n ? "" : text);
      }
    }
    skipCovered();
    width = Math.max(width, line.length);
    if (line.some(Boolean)) lines.push(line);
  }
  if (lines.length < 2) return null;
  const drawn = lines.map((line) => `| ${Array.from({ length: width }, (_, n) => line[n] ?? "").join(" | ")} |`);
  drawn.splice(1, 0, `|${" --- |".repeat(width)}`);
  return drawn.join("\n");
}
