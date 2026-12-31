import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { pngSize } from "./pngSize";

it("reads a drawing's size from its data URL, and nothing from another image", () => {
  const png = readFileSync("tests/fixtures/figure-circuit.png");
  expect(pngSize(`data:image/png;base64,${png.toString("base64")}`)).toEqual({
    width: png.readUInt32BE(16),
    height: png.readUInt32BE(20),
  });
  expect(pngSize("data:image/png;base64,AAAA")).toEqual({});
  expect(pngSize("data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgM")).toEqual({});
});
