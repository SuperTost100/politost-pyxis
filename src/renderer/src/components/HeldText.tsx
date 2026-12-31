import { Component, type ReactNode, type RefObject } from "react";

const BLOCKS = "p, li, h1, h2, h3, h4, pre, td, .katex-display";
const words = (block: Element) => (block.textContent ?? "").replace(/\s+/g, " ").trim();
const blocksOf = (box: Element) => [...box.querySelectorAll(BLOCKS)].filter((block) => words(block) !== "");

type Props = {
  box: RefObject<HTMLElement | null>;
  /** What is written in the box. Another value is another text of the same place. */
  rows: unknown;
  /** The page or chapter the rows are of. A text of another place is not held. */
  place: string;
  /** The rows are only the passages an exam cites, so what comes with the whole text is new to the reader. */
  excerpts: boolean;
  children: ReactNode;
};
type Held = { scroller: Element; words: string; top: number; cited: boolean; had: string[] | null };

/**
 * Keeps the paragraph being read where it is on the screen while the text around it is replaced, as when the whole of a
 * shared exam's file takes the place of its cited passages: the cited paragraph when it is in view, else the first one
 * that is. It is a class because only `getSnapshotBeforeUpdate` can measure the page as it was before React changes it.
 */
export class HeldText extends Component<Props> {
  override getSnapshotBeforeUpdate(before: Props): Held | null {
    const box = this.props.box.current;
    const scroller = box?.closest(".source-view-page");
    if (!box || !scroller || !before.rows || before.rows === this.props.rows || before.place !== this.props.place) return null;
    const { top, bottom } = scroller.getBoundingClientRect();
    const inView = (block: Element) => {
      const at = block.getBoundingClientRect();
      return at.bottom > top + 4 && at.top < bottom;
    };
    const blocks = blocksOf(box);
    const cited = box.querySelector(".is-current");
    const first = blocks.find((block) => cited?.contains(block) && inView(block)) ?? blocks.find(inView);
    if (!first) return null;
    return {
      scroller,
      words: words(first).slice(0, 80),
      top: first.getBoundingClientRect().top,
      cited: cited?.contains(first) ?? false,
      had: before.excerpts ? blocks.map(words) : null,
    };
  }

  override componentDidUpdate(_before: Props, _state: unknown, held: Held | null): void {
    const box = this.props.box.current;
    if (!held || !box) return;
    const blocks = blocksOf(box);
    const cited = held.cited ? box.querySelector(".is-current") : null;
    const same = blocks.find((block) => cited?.contains(block) && words(block).includes(held.words)) ?? blocks.find((block) => words(block).includes(held.words));
    if (same) held.scroller.scrollTop += same.getBoundingClientRect().top - held.top;
    if (!held.had || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const { top, bottom } = held.scroller.getBoundingClientRect();
    for (const block of blocks) {
      const at = block.getBoundingClientRect();
      if (at.bottom < top || at.top > bottom) continue;
      const now = words(block);
      if (!held.had.some((old) => now.includes(old) || old.includes(now))) block.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 240, easing: "ease-out" });
    }
  }

  override render(): ReactNode {
    return this.props.children;
  }
}
