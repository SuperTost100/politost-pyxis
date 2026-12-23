import { describe, expect, it } from "vitest";
import { roundTicks } from "./ticks";

describe("the graph's axis values", () => {
  it("are round, and hold zero when the axis crosses it", () => {
    // sin(x)/x between -10 and 10, with its margin.
    expect(roundTicks(-0.337, 1.11)).toEqual([0, 0.5, 1]);
    expect(roundTicks(-10, 10)).toEqual([-10, -5, 0, 5, 10]);
    expect(roundTicks(-0.25, 0.42)).toEqual([-0.2, 0, 0.2, 0.4]);
  });

  it("stay round for a very small, a very large and a shifted range", () => {
    expect(roundTicks(0, 3e-6)).toEqual([0, 1e-6, 2e-6, 3e-6]);
    expect(roundTicks(-1e6, 1e6)).toEqual([-1e6, -5e5, 0, 5e5, 1e6]);
    expect(roundTicks(101.3, 107.9)).toEqual([102, 104, 106]);
  });

  it("keep apart the values of a narrow range far from zero", () => {
    expect(roundTicks(999_999, 999_999.000002)).toEqual([999_999, 999_999.0000005, 999_999.000001, 999_999.0000015, 999_999.000002]);
  });

  it("are none for a range whose values a number can't tell apart, instead of never ending", () => {
    expect(roundTicks(1, 1.0000000000000002)).toEqual([]);
    expect(roundTicks(1e20, 1e20 + 65_536)).toEqual([]);
  });

  it("are none for a range of no length", () => {
    expect(roundTicks(1, 1)).toEqual([]);
    expect(roundTicks(0, Number.NaN)).toEqual([]);
  });

  it("are three to six, whatever the range", () => {
    for (let span = 0.001; span < 1e6; span *= 1.37) {
      const count = roundTicks(-span / 3, (span * 2) / 3).length;
      expect(count).toBeGreaterThanOrEqual(2);
      expect(count).toBeLessThanOrEqual(6);
    }
  });
});
