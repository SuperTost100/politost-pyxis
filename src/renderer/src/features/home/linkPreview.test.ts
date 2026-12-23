import { describe, expect, it } from "vitest";
import { linkPreviewText } from "./linkPreview";

const hint = "This link points to a PDF. Save it to extract its pages.";

describe("link preview text", () => {
  it("gives a PDF the hint and a web page its opening text", () => {
    expect(linkPreviewText({ kind: "pdf", excerpt: "" }, hint)).toBe(hint);
    expect(linkPreviewText({ kind: "web", excerpt: "Il limite di una funzione…" }, hint)).toBe(
      "Il limite di una funzione…",
    );
  });

  it("says nothing under a web page that has no text, such as one made only of pictures", () => {
    expect(linkPreviewText({ kind: "web", excerpt: "" }, hint)).toBeNull();
  });
});
