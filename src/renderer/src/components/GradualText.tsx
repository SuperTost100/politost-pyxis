import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import { numberedBoxes } from "@shared/book-boxes";
import { topicTitle } from "@shared/book-text";
import { spokenText } from "@shared/spoken-math";
import { after, before, type Stretch } from "../lib/gradual";
import { fitWideFormulas } from "../lib/wideFormulas";
import { Logo } from "./Logo";
import { MarkdownPieces, readMarkdown, type ReadMarkdown } from "./MarkdownView";

export type TextRow = { id: string; text: string; boxes?: Parameters<typeof numberedBoxes>[1]; current: boolean };

/** How much is drawn at a time, in characters: a few hundredths of a second on a slow computer. */
const STEP = 1500;
/** Characters that surely fill a pixel of the sheet's height, so the first drawing covers what is in view. */
const PER_PIXEL = 2.5;

/**
 * A long text on a sheet. What is in view is drawn at once and the rest a little at a time, so the window answers
 * meanwhile: a book's chapter drawn in one go held it for a second or two. It starts at the cited row, or at the top,
 * and grows from there both ways. What is drawn above leaves what the student reads where it is. In the end the whole
 * text is on the page, as if drawn at once.
 */
export function GradualText({ rows, book }: { rows: readonly TextRow[]; book: boolean }) {
  const sheet = useRef<HTMLDivElement>(null);
  const reads = useRef(new Map<string, ReadMarkdown>());
  // Two rows can hold the same words under boxes with other numbers.
  const keyOf = (row: number) => JSON.stringify([rows[row]!.boxes, rows[row]!.text]);
  const read = (row: number) => {
    const { text, boxes } = rows[row]!;
    const key = keyOf(row);
    const known = reads.current.get(key);
    if (known) return known;
    const made = readMarkdown(book ? numberedBoxes(text, boxes) : text);
    reads.current.set(key, made);
    return made;
  };
  const lengths = (row: number) => read(row).pieces.map((piece) => piece.length);
  const isRead = (row: number) => reads.current.has(keyOf(row));
  const lengthsIfRead = (row: number) => (isRead(row) ? lengths(row) : null);

  const [drawn, setDrawn] = useState<Stretch>(() => {
    const start = { row: Math.max(0, rows.findIndex((row) => row.current)), piece: 0 };
    const inView = window.innerHeight * PER_PIXEL;
    return { from: before(start, inView / 2, lengths), to: after(start, inView, rows.length, lengths) };
  });
  const [, setReads] = useState(0);
  const above = drawn.from.row > 0 || drawn.from.piece > 0;
  const below = drawn.to.row < rows.length;
  // With text missing on both sides they take turns.
  const upNext = useRef(false);
  // The scroll stops at whole pixels, and what each step leaves over would add up.
  const owed = useRef(0);

  useLayoutEffect(() => {
    const scroller = sheet.current?.closest(".source-view-page");
    const cited = sheet.current?.querySelector(".is-current");
    // Centred, a long citation would open past its first words.
    if (cited) cited.scrollIntoView({ block: cited.getBoundingClientRect().height > window.innerHeight * 0.6 ? "start" : "center" });
    // The chapter before may have been read to its end.
    else if (scroller) scroller.scrollTop = 0;
  }, [rows]);

  useEffect(() => {
    if (!above && !below) return;
    const timer = setTimeout(() => {
      const up = above && (!below || upNext.current);
      // Reading a row takes about as long as drawing a piece, so it is a step of its own.
      const next = up ? (drawn.from.piece > 0 ? drawn.from.row : drawn.from.row - 1) : drawn.to.row;
      if (!isRead(next)) {
        read(next);
        setReads((count) => count + 1);
        return;
      }
      upNext.current = !up;
      if (!up) {
        setDrawn({ from: drawn.from, to: after(drawn.to, STEP, rows.length, lengthsIfRead) });
        return;
      }
      const grow = () => flushSync(() => setDrawn({ from: before(drawn.from, STEP, lengthsIfRead), to: drawn.to }));
      const node = sheet.current;
      const scroller = node?.closest<HTMLElement>(".source-view-page");
      if (!node || !scroller) return grow();
      // The scroll moves by what the sheet grew. The browser's own scroll anchoring does nothing at the top of the
      // scroller, or when the first row's margin changes because a row now comes before it, so it is off meanwhile, or
      // the two would add up. It is on otherwise, for a font that arrives late.
      const height = node.getBoundingClientRect().height;
      scroller.style.overflowAnchor = "none";
      grow();
      const top = scroller.scrollTop;
      owed.current += node.getBoundingClientRect().height - height;
      scroller.scrollTop = top + owed.current;
      owed.current -= scroller.scrollTop - top;
      scroller.style.overflowAnchor = "";
    }, 0);
    return () => clearTimeout(timer);
  });

  const last = Math.min(rows.length, drawn.to.piece > 0 ? drawn.to.row + 1 : drawn.to.row);
  return (
    <div ref={sheet} className={`source-paper source-viewer-chapter${book ? " is-book" : ""}`} aria-busy={above || below || undefined}>
      {/* Before the rows and always there: a row put in front of a mark, or a mark taken away, would have Chromium work
          out the style of every row again. */}
      <More className="is-above" on={above} />
      <More on={below} />
      {rows.slice(drawn.from.row, last).map((row, index) => {
        const at = drawn.from.row + index;
        const text = read(at);
        return (
          <GradualRow
            key={row.id}
            row={row}
            read={text}
            from={at === drawn.from.row ? drawn.from.piece : 0}
            to={at === drawn.to.row ? drawn.to.piece : text.pieces.length}
          />
        );
      })}
    </div>
  );
}

/** While `on`, the text goes on here and is being drawn. It sits in the sheet's margin, so it moves nothing. */
function More({ className = "", on }: { className?: string; on: boolean }) {
  return (
    <div className={`source-more ${className}`} aria-hidden>
      {on ? <Logo working decorative size={18} /> : null}
    </div>
  );
}

const GradualRow = memo(function GradualRow({ row, read, from, to }: { row: TextRow; read: ReadMarkdown; from: number; to: number }) {
  const { t } = useTranslation();
  const section = useRef<HTMLElement>(null);
  const label = useMemo(() => spokenText(topicTitle(row.text, 70)) || undefined, [row.text]);
  useLayoutEffect(() => fitWideFormulas(section.current!), [read]);
  return (
    <section
      ref={section}
      className={row.current ? "source-viewer-paragraph is-current" : "source-viewer-paragraph"}
      aria-label={row.current ? t("sources.viewer.cited") : label}
    >
      <MarkdownPieces read={read} from={from} to={to} />
    </section>
  );
});
