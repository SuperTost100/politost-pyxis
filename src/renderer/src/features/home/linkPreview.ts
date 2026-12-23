/**
 * What a link preview says under its title: the hint for a PDF, whose pages are read once it is saved, and the opening
 * text of a web page. A web page with no text, such as one made only of pictures, says nothing there.
 */
export function linkPreviewText(preview: { kind: "pdf" | "web"; excerpt: string }, pdfHint: string): string | null {
  if (preview.kind === "pdf") return pdfHint;
  return preview.excerpt || null;
}
