/**
 * Keeps the inline formulas of a sheet inside its width while the sheet is shown; returns the clean-up. A formula in a line
 * breaks at its signs, but a piece with no sign to break at, such as a sentence written in the formula, can be wider than
 * the sheet and ran past its edge. Such a piece scrolls sideways in its own box, as a display formula does.
 */
export function fitWideFormulas(sheet: HTMLElement) {
  const fit = () => {
    const pieces = [...sheet.querySelectorAll<HTMLElement>(".katex-html > .katex-base")].filter((piece) => !piece.closest(".katex-display"));
    for (const piece of pieces) piece.style.cssText = "";
    const wide = pieces.filter((piece) => piece.getBoundingClientRect().width > (piece.closest("p, li, td, th, h1, h2, h3, h4")?.clientWidth ?? Infinity) + 1);
    for (const piece of wide)
      piece.style.cssText = "display: inline-block; max-width: 100%; overflow: auto hidden; vertical-align: bottom";
    // A formula on its own line that is wider than the page scrolls by itself, so the arrow keys have to reach it too.
    for (const display of sheet.querySelectorAll<HTMLElement>(".katex-display"))
      if (display.scrollWidth > display.clientWidth + 1) display.tabIndex = 0;
      else display.removeAttribute("tabindex");
  };
  const watch = new ResizeObserver(fit);
  watch.observe(sheet);
  document.fonts.addEventListener("loadingdone", fit);
  return () => {
    watch.disconnect();
    document.fonts.removeEventListener("loadingdone", fit);
  };
}
