/** Hides the pieces of a formula, as KaTeX breaks it at its signs, that the row has no room for beside its ellipsis. */
function hideCutFormulas(row: HTMLElement) {
  const pieces = [...row.querySelectorAll<HTMLElement>(".katex-html > .katex-base")];
  if (!pieces.length) return;
  // In one box each, the way the ellipsis counts them. The row never breaks, so the last one needs no exception for the
  // punctuation after it (formula.css).
  for (const piece of pieces) piece.style.display = "inline-block";
  const cut = row.scrollWidth > row.clientWidth;
  const dots = row.appendChild(document.createElement("span"));
  dots.textContent = "…";
  const style = getComputedStyle(row);
  const box = row.getBoundingClientRect();
  const start = box.left + parseFloat(style.paddingLeft);
  const end = box.right - parseFloat(style.paddingRight) - dots.getBoundingClientRect().width;
  dots.remove();
  const places = pieces.map((piece) => piece.getBoundingClientRect());
  // The first thing in a row is never replaced by the ellipsis, only clipped.
  pieces.forEach((piece, index) => {
    const { left, right } = places[index]!;
    piece.style.visibility = cut && right > end && left > start + 1 ? "hidden" : "";
  });
}

/**
 * Ref for a row kept on one line by `text-overflow: ellipsis` that can hold formulas. Chromium leaves out the text an
 * ellipsis replaces, but not what is positioned inside a formula (a limit, an index, a fraction), so "n→∞" was still
 * drawn on its own after the "…". Hidden here, those pieces go with the rest, at every width, when the row's text is drawn
 * again and once the fonts are in.
 */
export function cutLine(row: HTMLElement | null) {
  if (!row) return;
  const cut = () => {
    hideCutFormulas(row);
    // Measuring adds and removes the ellipsis' own element, which is no change of the text.
    text.takeRecords();
  };
  const size = new ResizeObserver(cut);
  const text = new MutationObserver(cut);
  size.observe(row);
  text.observe(row, { childList: true, characterData: true, subtree: true });
  document.fonts.addEventListener("loadingdone", cut);
  return () => {
    size.disconnect();
    text.disconnect();
    document.fonts.removeEventListener("loadingdone", cut);
  };
}
