import { describe, expect, it } from "vitest";
import { withArticle } from "./italian-article";

describe("withArticle", () => {
  it("writes «gli» before a number that is read with a vowel", () => {
    expect([1, 2, 8, 10, 11, 18, 80, 88].map((n) => withArticle("i", n))).toEqual([
      "i 1", "i 2", "gli 8", "i 10", "gli 11", "i 18", "gli 80", "gli 88",
    ]);
    expect(withArticle("i_start", 8)).toBe("Gli 8");
    expect(withArticle("i_start", 4)).toBe("I 4");
  });

  it("elides «il» and «del», and takes «lo» before zero", () => {
    expect([0, 1, 2, 8, 10, 11, 18, 80, 88].map((n) => withArticle("il", n))).toEqual([
      "lo 0", "l'1", "il 2", "l'8", "il 10", "l'11", "il 18", "l'80", "l'88",
    ]);
    expect(withArticle("del", 8)).toBe("dell'8");
  });

  it("reads hundreds and thousands by their first word", () => {
    const vowel = (n: number) => withArticle("i", n).startsWith("gli");
    expect([800, 880, 8_000, 11_000, 80_000, 88_500, 1_000_000].filter((n) => !vowel(n))).toEqual([1_000_000]);
    expect([100, 108, 180, 1_000, 1_800, 2_008, 18_000, 100_000].filter(vowel)).toEqual([]);
  });

  it("reads the number a date starts with, and the first of a month as «primo»", () => {
    expect(withArticle("il", "8 giugno 2027")).toBe("l'8 giugno 2027");
    expect(withArticle("il", "11 giu 2027, 09:30")).toBe("l'11 giu 2027, 09:30");
    expect(withArticle("del", "8 gen 2027, 09:30")).toBe("dell'8 gen 2027, 09:30");
    expect(withArticle("il", "1 marzo 2027")).toBe("il 1 marzo 2027");
    expect(withArticle("del", "19 novembre 2026")).toBe("del 19 novembre 2026");
    expect(withArticle("il", "—")).toBe("il —");
  });
});
