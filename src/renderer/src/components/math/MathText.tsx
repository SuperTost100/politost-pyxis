import { useMemo } from "react";
import { formulaHtml } from "../../markdown/formulaHtml";
import { parseDisplayMath } from "./displayMath";
import { parseMathText } from "./mathString";
import "katex/dist/katex.min.css";
import "./MathText.css";

/**
 * A message or written answer as the student wrote it: plain text with its formulas drawn, LaTeX typed without dollar
 * signs included. With `dollarsOnly`, for text the app prepared, only what stands between dollar signs is a formula, so
 * code such as `x^{2}` stays as written.
 */
export function MathText({ text, dollarsOnly = false }: { text: string; dollarsOnly?: boolean }) {
  const parts = useMemo(
    () =>
      (dollarsOnly ? parseMathText : parseDisplayMath)(text).map((segment) => {
        if (segment.kind === "text") return { text: segment.text };
        return {
          html: formulaHtml(segment.latex, { displayMode: segment.display === true, strict: "ignore" }),
        };
      }),
    [text, dollarsOnly],
  );
  return (
    <span className="px-mathtext-view">
      {parts.map((part, index) =>
        part.html === undefined ? (
          part.text
        ) : (
          <span key={index} dangerouslySetInnerHTML={{ __html: part.html }} />
        ),
      )}
    </span>
  );
}
