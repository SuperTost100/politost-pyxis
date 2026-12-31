import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { lettersOf, type Reading } from "../lib/gradual";

const BLOCKS = "p, li, h1, h2, h3, h4, pre, td, .katex-display";
const words = (block: Element) => (block.textContent ?? "").replace(/\s+/g, " ").trim();
const blocksOf = (box: Element) => [...box.querySelectorAll(BLOCKS)].filter((block) => words(block) !== "");
/** Fewer letters than this could be anywhere in a text. */
const ENOUGH = 12;

type Held = { scroller: HTMLElement; words: string; top: number; cited: boolean; had: string[] | null };

/** The pieces of a block's text as its Markdown has them too: a formula is written there in another way. */
function partsOf(block: Element): string[] {
  const parts: string[] = [];
  const walk = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  for (let node = walk.nextNode(); node; node = walk.nextNode())
    if (!node.parentElement?.closest(".katex")) parts.push(lettersOf(node.nodeValue ?? "").slice(0, 80));
  return parts.filter(Boolean);
}

/**
 * Keeps the words being read where they are on the screen while the text around them is replaced, as when the whole of a
 * shared exam's file takes the place of its cited passages: the start of the cited paragraph when it is in view, else of
 * the first one that is. The old text stays on the page until those words are measured. Then `children` draws the new one,
 * told what was being read so that it draws that part first, and the scroll is set before anything is painted.
 */
export function HeldText<Rows>({
  box,
  rows,
  place,
  excerpts,
  children,
}: {
  /** The sheet `children` draws. */
  box: RefObject<HTMLElement | null>;
  /** What is written on the sheet. Another value is another text of the same place. */
  rows: Rows;
  /** The page or chapter the rows are of. A text of another place is not held. */
  place: string;
  /** The rows are only the passages an exam cites, so what comes with the whole text is new to the reader. */
  excerpts: boolean;
  children: (rows: Rows, reading: Reading | null) => ReactNode;
}) {
  const [shown, setShown] = useState<{ rows: Rows; place: string; excerpts: boolean; reading: Reading | null }>({ rows, place, excerpts, reading: null });
  let now = shown;
  if (shown.place !== place) {
    now = { rows, place, excerpts, reading: null };
    setShown(now);
  }
  const held = useRef<Held | null>(null);

  useLayoutEffect(() => {
    if (rows === shown.rows || place !== shown.place) return;
    const found = box.current && measure(box.current, shown.excerpts);
    held.current = found?.held ?? null;
    // The browser's own scroll anchoring would add to what `putBack` does.
    if (held.current) held.current.scroller.style.overflowAnchor = "none";
    setShown({ rows, place, excerpts, reading: found?.reading ?? null });
  }, [rows, place, excerpts, shown, box]);

  useLayoutEffect(() => {
    if (held.current && box.current) putBack(box.current, held.current);
    held.current = null;
  }, [shown, box]);

  return children(now.rows, now.reading);
}

/**
 * Where on the screen `find`, a block's words, starts: the new paragraph can have more text before them, as when what was
 * cited starts partway through it. The block's top when they can't be marked out.
 */
function topOf(block: Element, find: string): number {
  const at = new RegExp(find.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/ /g, "\\s+")).exec(block.textContent ?? "");
  const range = document.createRange();
  const walk = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  for (let node = walk.nextNode(), before = 0, open = false; at && node; node = walk.nextNode()) {
    const length = node.nodeValue!.length;
    if (!open && at.index < before + length) {
      range.setStart(node, at.index - before);
      open = true;
    }
    if (open && at.index + at[0].length <= before + length) {
      range.setEnd(node, at.index + at[0].length - before);
      return range.getBoundingClientRect().top;
    }
    before += length;
  }
  return block.getBoundingClientRect().top;
}

/** What is being read on the sheet and where it is on the screen. */
function measure(box: Element, excerpts: boolean): { held: Held; reading: Reading | null } | null {
  const scroller = box.closest<HTMLElement>(".source-view-page");
  if (!scroller) return null;
  const { top, bottom } = scroller.getBoundingClientRect();
  const inView = (block: Element) => {
    const at = block.getBoundingClientRect();
    return at.bottom > top + 4 && at.top < bottom;
  };
  const blocks = blocksOf(box);
  const cited = box.querySelector(".is-current");
  const first = blocks.find((block) => cited?.contains(block) && inView(block)) ?? blocks.find(inView);
  if (!first) return null;
  const at = blocks.indexOf(first);
  // A formula or a line of a word or two can't be looked up, so the nearest text that can is.
  const near = [...blocks.slice(at), ...blocks.slice(0, at).reverse()].find((block) => partsOf(block).join("").length >= ENOUGH);
  return {
    held: {
      scroller,
      words: words(first).slice(0, 80),
      top: topOf(first, words(first).slice(0, 80)),
      cited: cited?.contains(first) ?? false,
      had: excerpts ? blocks.map(words) : null,
    },
    reading: near ? { parts: partsOf(near), cited: cited?.contains(near) ?? false } : null,
  };
}

function putBack(box: Element, held: Held): void {
  const { scroller } = held;
  const blocks = blocksOf(box);
  const cited = held.cited ? box.querySelector(".is-current") : null;
  const same = blocks.find((block) => cited?.contains(block) && words(block).includes(held.words)) ?? blocks.find((block) => words(block).includes(held.words));
  if (same) scroller.scrollTop += topOf(same, held.words) - held.top;
  scroller.style.overflowAnchor = "";
  if (!held.had || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const { top, bottom } = scroller.getBoundingClientRect();
  for (const block of blocks) {
    const at = block.getBoundingClientRect();
    if (at.bottom < top || at.top > bottom) continue;
    const now = words(block);
    if (!held.had.some((old) => now.includes(old) || old.includes(now))) block.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 240, easing: "ease-out" });
  }
}
