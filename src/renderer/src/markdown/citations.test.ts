import { describe, expect, it } from "vitest";
import { citedPassage, linkCitations } from "./citations";

describe("linkCitations", () => {
  it("turns each mark into an empty link and takes the space before it away", () => {
    expect(linkCitations("Il volume è l'integrale [P1]. Poi [P2] altro.", () => true)).toBe(
      "Il volume è l'integrale[](cite:p1). Poi[](cite:p2) altro.",
    );
  });

  it("splits a group into one link per passage", () => {
    expect(linkCitations("Vale [P1, P3; 2].", () => true)).toBe("Vale[](cite:p1)[](cite:p3)[](cite:p2).");
  });

  it("drops a mark for a passage the page does not know", () => {
    expect(linkCitations("Uno [P1], due [P2].", (id) => id === 1)).toBe("Uno[](cite:p1), due.");
  });

  it("keeps the indentation of a mark on its own line, so a list item stays whole", () => {
    expect(linkCitations("1. Primo passo.\n\n   [P1]\n\n   Ancora il primo.\n2. Secondo.", () => true)).toBe(
      "1. Primo passo.\n\n   [](cite:p1)\n\n   Ancora il primo.\n2. Secondo.",
    );
  });

  it("drops the commas and semicolons that only separate neighbouring marks, and keeps the sentence's own", () => {
    expect(linkCitations("Vale [P1], [P2]. Poi [P3]; [P4], e basta.", () => true)).toBe(
      "Vale[](cite:p1)[](cite:p2). Poi[](cite:p3)[](cite:p4), e basta.",
    );
    expect(linkCitations("Uno [P1], due.", () => true)).toBe("Uno[](cite:p1), due.");
  });

  it("leaves marks in code alone", () => {
    expect(linkCitations("Usa `a[P1]` qui [P1].", () => true)).toBe("Usa `a[P1]` qui[](cite:p1).");
  });

  it("separates citation marks written on the same line after a display formula's closing $$", () => {
    expect(linkCitations("Soluzione\n$$y(x)=Ce^{-A(x)}.$$ [P2]", () => true)).toBe(
      "Soluzione\n$$y(x)=Ce^{-A(x)}.$$\n\n[](cite:p2)",
    );
    expect(linkCitations("$$\ny(x)=Ce^{-A(x)}\n$$ [P2].", () => true)).toBe(
      "$$\ny(x)=Ce^{-A(x)}\n$$\n\n[](cite:p2).",
    );
    expect(linkCitations("Nel testo $$a$$ e $$b$$ [P2].", () => true)).toBe(
      "Nel testo $$a$$ e $$b$$[](cite:p2).",
    );
    expect(linkCitations("> $$x$$ [P1]", () => true)).toBe("> $$x$$\n\n> [](cite:p1)");
  });

  it("leaves no paragraph of punctuation after a formula whose marks name no passage the page knows", () => {
    const known = (id: number) => id === 1;
    expect(linkCitations("$$x$$ [P9].", known)).toBe("$$x$$");
    expect(linkCitations("$$\nx\n$$ [P8], [P9].", known)).toBe("$$\nx\n$$");
    // A run with one known mark still goes to its own paragraph, where the punctuation is hidden with the anchor.
    expect(linkCitations("$$x$$ [P1], [P9].", known)).toBe("$$x$$\n\n[](cite:p1).");
  });

  it("leaves indented code and blockquoted fenced code untouched when separating display math", () => {
    expect(linkCitations("    $$x$$ [P1]", () => true)).toBe("    $$x$$ [P1]");
    expect(linkCitations("> ```\n> $$x$$ [P1]\n> ```", () => true)).toBe("> ```\n> $$x$$ [P1]\n> ```");
    expect(linkCitations("$$x$$ [P1] `c`", () => true)).toBe("$$x$$[](cite:p1) `c`");
  });
});

describe("a long run of marks after a display formula", () => {
  const marks = (count: number, separator = " ") => Array.from({ length: count }, (_, i) => `[P${i + 1}]`).join(separator);
  /**
   * The time one reading takes: the best of several samples, each repeating it for long enough that the timer's grain
   * does not count. The best one is the one the rest of the computer disturbed least.
   */
  const cost = (markdown: string) => {
    let best = Infinity;
    for (let sample = 0; sample < 7; sample += 1) {
      const start = performance.now();
      let calls = 0;
      do {
        linkCitations(markdown, () => true);
        calls += 1;
      } while (performance.now() - start < 10);
      best = Math.min(best, (performance.now() - start) / calls);
    }
    return best;
  };
  /** How many times longer a line with `long` marks takes than one with `short`, on the same computer in the same run. */
  const growth = (line: (count: number) => string, short: number, long: number) => cost(line(long)) / cost(line(short));

  it("is read in time that grows with its length, when the line goes on with words after the marks", () => {
    // Each space between two marks could go to either side of the optional comma, so a line whose end did not match
    // made the search try every split: 24 marks took seconds. Four times the marks, at most 16 times the time; trying
    // every split is thousands of times. Short lines go first: with that fault a long one would never finish.
    const lines = [
      (count: number) => `$$x$$ ${marks(count)} spiegazione`,
      (count: number) => `$$\nx\n$$ ${marks(count)} spiegazione`,
      (count: number) => `$$x$$ ${marks(count, " , ")} e poi`,
    ];
    for (const line of lines) expect(growth(line, 5, 20)).toBeLessThan(16);
    // Eight times the marks: about 8 times the time when it grows with the length, 64 with the square of it.
    expect(growth((count) => `Prima.\n$$\nx^2\n$$ ${marks(count)} spiegazione`, 150, 1_200)).toBeLessThan(24);
    expect(growth((count) => `$$x$$ ${marks(count, "; ")}.`, 150, 1_200)).toBeLessThan(24);
    // A run that ends the line still leaves the formula for its own paragraph.
    const out = linkCitations(`$$x$$ ${marks(600, "; ")}.`, () => true);
    expect(out).toMatch(/^\$\$x\$\$\n\n\[\]\(cite:p1\)\[\]\(cite:p2\)/);
    expect(out.endsWith("[](cite:p600).")).toBe(true);
  });
});

describe("citedPassage", () => {
  const stored = (id: number) => id === 1;

  it("accepts a cite link only for a passage stored with the reply", () => {
    expect(citedPassage("cite:p1", stored)).toBe(1);
    expect(citedPassage("cite:p9", stored)).toBeNull();
  });

  it("takes every number when the page knows no passages, and ignores other links", () => {
    expect(citedPassage("cite:p9")).toBe(9);
    expect(citedPassage("https://example.com", stored)).toBeNull();
    expect(citedPassage(undefined, stored)).toBeNull();
    expect(citedPassage("cite:p1x", stored)).toBeNull();
  });
});
