/** What a formula may sit in that takes the focus itself, such as a quiz option: a Tab stop inside it would be a second one. */
const FOCUSED_WHOLE = 'a, button, label, [role="button"], [role="radio"], [role="option"]';

/**
 * Makes a display formula wider than its text a Tab stop while the text is shown, so the arrow keys scroll it, as they do
 * a wide table; returns the clean-up. One that fits is not a stop, and that changes with the window's width.
 */
export function reachScrollingFormulas(text: HTMLElement) {
  const formulas = [...text.querySelectorAll<HTMLElement>(".katex-display")].filter((formula) => !formula.closest(FOCUSED_WHOLE));
  if (formulas.length === 0) return undefined;
  const mark = () => {
    for (const formula of formulas) {
      if (formula.scrollWidth > formula.clientWidth + 1) formula.tabIndex = 0;
      else formula.removeAttribute("tabindex");
    }
  };
  const watch = new ResizeObserver(mark);
  for (const formula of formulas) watch.observe(formula);
  // A formula gets wider inside the same box when its fonts arrive.
  document.fonts.addEventListener("loadingdone", mark);
  return () => {
    watch.disconnect();
    document.fonts.removeEventListener("loadingdone", mark);
  };
}
