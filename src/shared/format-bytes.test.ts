import { describe, expect, it } from "vitest";
import { formatBytes } from "./format-bytes";

describe("formatBytes", () => {
  it("writes decimal units with one decimal at most, in the interface language", () => {
    expect(formatBytes(999, "en")).toBe("999 bytes");
    expect(formatBytes(2048, "en")).toMatch(/^2\skB$/);
    expect(formatBytes(1_500_000, "it")).toMatch(/^1,5\sMB$/);
    expect(formatBytes(350_400_000, "en")).toMatch(/^350\.4\sMB$/);
    expect(formatBytes(8.1e9, "en")).toMatch(/^8\.1\sGB$/);
  });

  it("counts bytes in words: plural in English except for one, invariable in Italian", () => {
    expect([0, 1, 2].map((n) => formatBytes(n, "en"))).toEqual(["0 bytes", "1 byte", "2 bytes"]);
    expect([0, 1, 2].map((n) => formatBytes(n, "it"))).toEqual(["0 byte", "1 byte", "2 byte"]);
  });

  it("stops at gigabytes", () => {
    expect(formatBytes(2.5e12, "en")).toMatch(/^2,500\sGB$/);
  });
});
