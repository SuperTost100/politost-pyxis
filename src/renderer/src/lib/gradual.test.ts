import { describe, expect, it } from "vitest";
import { after, before, type Lengths, type Stretch } from "./gradual";

/** Three rows: 10 + 20 + 30 characters, 5, and 40 + 50. */
const rows = [[10, 20, 30], [5], [40, 50]];
const all: Lengths = (row) => rows[row] ?? null;

describe("a stretch of a text in rows", () => {
  it("takes whole pieces until there are enough characters, over the end of a row", () => {
    expect(after({ row: 0, piece: 0 }, 10, 3, all)).toEqual({ row: 0, piece: 1 });
    expect(after({ row: 0, piece: 0 }, 11, 3, all)).toEqual({ row: 0, piece: 2 });
    expect(after({ row: 0, piece: 2 }, 32, 3, all)).toEqual({ row: 2, piece: 0 });
    expect(before({ row: 2, piece: 1 }, 41, all)).toEqual({ row: 1, piece: 0 });
    expect(before({ row: 1, piece: 0 }, 1, all)).toEqual({ row: 0, piece: 2 });
  });

  it("ends before the first piece and after the last", () => {
    expect(before({ row: 2, piece: 0 }, 1_000, all)).toEqual({ row: 0, piece: 0 });
    expect(after({ row: 0, piece: 0 }, 1_000, 3, all)).toEqual({ row: 3, piece: 0 });
  });

  it("stops at a row that is not read yet", () => {
    const read: Lengths = (row) => (row === 1 ? rows[1]! : null);
    expect(after({ row: 1, piece: 0 }, 1_000, 3, read)).toEqual({ row: 2, piece: 0 });
    expect(before({ row: 1, piece: 1 }, 1_000, read)).toEqual({ row: 1, piece: 0 });
  });

  it("reaches every piece once from any row, in steps that always go on", () => {
    for (let start = 0; start < rows.length; start += 1) {
      let drawn: Stretch = { from: { row: start, piece: 0 }, to: { row: start, piece: 0 } };
      let steps = 0;
      while (drawn.from.row > 0 || drawn.from.piece > 0 || drawn.to.row < rows.length) {
        drawn = { from: before(drawn.from, 1, all), to: after(drawn.to, 1, rows.length, all) };
        expect((steps += 1)).toBeLessThan(10);
      }
      expect(drawn).toEqual({ from: { row: 0, piece: 0 }, to: { row: 3, piece: 0 } });
    }
  });
});
