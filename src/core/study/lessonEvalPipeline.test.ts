import { describe, expect, it } from "vitest";
import {
  bootstrap,
  consistentWinner,
  countWords,
  cutAtBudget,
  cutNotes,
  gainOnFailed,
  pairedDiff,
  quotesOverlap,
  rng,
  shuffleOptions,
  type Marks,
} from "../../../scripts/lesson-eval/lib";

/** The pure parts of the lesson evaluation in `scripts/lesson-eval` (no model calls). */

const words = (n: number, word = "w") =>
  Array.from({ length: n }, () => word).join(" ");

describe("cutting a text at the reading budget", () => {
  it("keeps whole paragraphs up to the limit", () => {
    const text = [words(1000), words(1000), words(1000)].join("\n\n");
    const cut = cutAtBudget(text, 2400);
    expect(cut.words).toBe(2000);
    expect(cut.cut).toBe(true);
    expect(cut.text.split("\n\n")).toHaveLength(2);
  });

  it("leaves a text within the budget whole", () => {
    const text = `${words(10)}\n\n${words(20)}`;
    expect(cutAtBudget(text, 2400)).toEqual({ text, words: 30, cut: false });
  });

  it("keeps a fenced block with blank lines in one piece", () => {
    const fenced = '```pyxis-check\n{"a": 1}\n\n{"b": 2}\n```';
    const text = `${words(5)}\n\n${fenced}\n\n${words(5)}`;
    const cut = cutAtBudget(text, 5 + countWords(fenced));
    expect(cut.text).toBe(`${words(5)}\n\n${fenced}`);
  });

  it("cuts a first paragraph longer than the budget at the limit", () => {
    const cut = cutAtBudget(words(3000), 2400);
    expect(cut.words).toBe(2400);
    expect(countWords(cut.text)).toBe(2400);
  });
});

describe("cutting a student's notes at 200 words", () => {
  const sentence = (n: number) => `${words(n)}.`;

  it("leaves notes within the limit as written", () => {
    expect(cutNotes(`  - ${sentence(200)}\n`, 200)).toEqual({
      text: `- ${sentence(200)}`,
      words: 200,
      writtenWords: 200,
      cut: false,
    });
  });

  it("cuts after the last sentence that ends within the limit", () => {
    const out = cutNotes([90, 90, 90].map(sentence).join(" "), 200);
    expect(out.text).toBe(`${sentence(90)} ${sentence(90)}`);
    expect(out).toMatchObject({ words: 180, writtenWords: 270, cut: true });
  });

  it("cuts bulleted notes without periods at a line end", () => {
    const line = `- ${words(30)}`;
    const out = cutNotes(
      Array.from({ length: 10 }, () => line).join("\n"),
      200,
    );
    expect(out.text).toBe(Array.from({ length: 6 }, () => line).join("\n"));
    expect(out.words).toBe(180);
  });

  it("does not take a list marker's period for a sentence end", () => {
    const out = cutNotes(`${sentence(150)}\n2. ${words(100)}`, 200);
    expect(out.text).toBe(sentence(150));
  });

  it("cuts at the limit when the only sentence end would lose half the notes", () => {
    const out = cutNotes(`${sentence(10)} ${words(400)}`, 200);
    expect(out).toMatchObject({ words: 200, writtenWords: 410, cut: true });
  });
});

describe("shuffling options", () => {
  it("moves the key with its option", () => {
    const options = ["right", "wrong a", "wrong b", "wrong c"];
    const positions = new Set<number>();
    for (let seed = 1; seed <= 40; seed += 1) {
      const out = shuffleOptions(options, 0, rng(seed, "q"));
      expect(out.options[out.answer]).toBe("right");
      expect([...out.options].sort()).toEqual([...options].sort());
      positions.add(out.answer);
    }
    expect(positions.size).toBe(4);
  });

  it("gives the same order for the same seed", () => {
    const options = ["a", "b", "c", "d"];
    expect(shuffleOptions(options, 2, rng(7, "x"))).toEqual(
      shuffleOptions(options, 2, rng(7, "x")),
    );
  });
});

describe("gain on questions failed at pretest", () => {
  const marks = (entries: Record<string, boolean>): Marks =>
    new Map(Object.entries(entries));

  it("counts a question per seed only where that seed failed it before reading", () => {
    const pre = new Map([
      [1, marks({ a: false, b: true, c: false })],
      [2, marks({ a: false, b: false, c: true })],
    ]);
    const post = new Map([
      [1, marks({ a: true, b: false, c: false })],
      [2, marks({ a: false, b: true, c: true })],
    ]);
    const gain = gainOnFailed(pre, post, ["a", "b", "c"]);
    expect(gain.get("a")).toBe(0.5);
    expect(gain.get("b")).toBe(1);
    expect(gain.get("c")).toBe(0);
  });

  it("leaves out a question no seed failed, and one with no posttest answer", () => {
    const pre = new Map([[1, marks({ a: true, b: false })]]);
    const post = new Map([[1, marks({ a: false })]]);
    expect([...gainOnFailed(pre, post, ["a", "b"]).keys()]).toEqual([]);
  });
});

describe("bootstrap interval", () => {
  it("brackets the mean and is narrow for constant data", () => {
    const flat = bootstrap([[0.5, 0.5, 0.5]], 500, rng(1));
    expect(flat).toEqual({ mean: 0.5, lo: 0.5, hi: 0.5, n: 3 });
    const mixed = bootstrap([[0, 1, 0, 1, 1, 0, 1, 1]], 2000, rng(1))!;
    expect(mixed.mean).toBeCloseTo(0.625);
    expect(mixed.lo).toBeLessThan(mixed.mean);
    expect(mixed.hi).toBeGreaterThan(mixed.mean);
    expect(mixed.lo).toBeGreaterThanOrEqual(0);
    expect(mixed.hi).toBeLessThanOrEqual(1);
  });

  it("resamples within each material, so a material's share of the pool stays fixed", () => {
    // Material one is all 1, material two all 0: every draw keeps 2 ones and 6 zeros.
    const out = bootstrap(
      [
        [1, 1],
        [0, 0, 0, 0, 0, 0],
      ],
      300,
      rng(3),
    )!;
    expect(out).toEqual({ mean: 0.25, lo: 0.25, hi: 0.25, n: 8 });
  });

  it("returns null with no data", () => {
    expect(bootstrap([[], []], 10, rng(1))).toBeNull();
  });

  it("pairs differences by question", () => {
    const a = new Map([
      ["q1", 1],
      ["q2", 0.5],
      ["q3", 0],
    ]);
    const b = new Map([
      ["q1", 0.5],
      ["q3", 0],
    ]);
    expect(pairedDiff(a, b)).toEqual([0.5, 0]);
  });
});

describe("order consistency of a judge", () => {
  it("credits an arm only when the judge chose it in both orders", () => {
    expect(
      consistentWinner(
        { order: ["new", "old"], winner: 1 },
        { order: ["old", "new"], winner: 2 },
      ),
    ).toBe("new");
    expect(
      consistentWinner(
        { order: ["new", "old"], winner: 1 },
        { order: ["old", "new"], winner: 1 },
      ),
    ).toBe("tie");
  });
});

describe("matching two auditors' quotes", () => {
  it("matches containment and large word overlap, not a few shared words", () => {
    expect(
      quotesOverlap(
        "the Fourier coefficients $a_n$ are",
        "where the Fourier coefficients $a_n$ are defined",
      ),
    ).toBe(true);
    expect(
      quotesOverlap(
        "Bessel's inequality bounds the sum of squares",
        "the sum of squares is bounded by Bessel inequality",
      ),
    ).toBe(true);
    expect(
      quotesOverlap(
        "the series converges",
        "the integral of the function diverges here",
      ),
    ).toBe(false);
    // Two different lines of a formula-heavy text share LaTeX tokens, not words.
    expect(
      quotesOverlap(
        "$S_N f(x) = \\frac{1}{\\pi}\\int_{-\\pi}^{\\pi} f(x+s)D_N(s)\\,ds$",
        "Se $f$ è **pari** ($f(-x)=f(x)$), il prodotto $f(x)\\sin nx$ è dispari e $\\int_{-\\pi}^{\\pi} f(x)\\sin nx\\,dx=0$",
      ),
    ).toBe(false);
  });
});
