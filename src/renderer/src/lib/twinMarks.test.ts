import { describe, expect, it } from "vitest";
import { twinMarks, type NamedSource } from "./twinMarks";

const marks = (...sources: Array<Partial<NamedSource> & { id: string }>) =>
  Object.fromEntries(
    twinMarks(
      sources.map((source) => ({ title: "limiti", kind: "PDF", ...source })),
      ({ kind }) => kind,
      [
        ({ pages }) => (pages ? `${pages} p` : null),
        ({ addedAt }) => (addedAt ? `day ${Math.floor(addedAt / 100)}` : null),
        ({ addedAt }) => (addedAt ? `time ${addedAt % 100}` : null),
      ],
      (number) => `n. ${number}`,
    ),
  );

describe("what tells apart sources with the same title", () => {
  it("leaves a source with a title of its own as it is", () => {
    expect(marks({ id: "a" }, { id: "b", title: "integrali" })).toEqual({});
  });

  it("is the file type when the types differ, and nothing more", () => {
    expect(marks({ id: "a", pages: 12 }, { id: "b", kind: "Word", pages: 3 })).toEqual({ a: ["PDF"], b: ["Word"] });
  });

  it("adds the page count only to the ones that share the type", () => {
    expect(marks({ id: "a", pages: 12 }, { id: "b", pages: 3 }, { id: "c", kind: "Word" })).toEqual({
      a: ["PDF", "12 p"],
      b: ["PDF", "3 p"],
      c: ["Word"],
    });
  });

  it("adds the day, then the time, when the page counts match or are not known", () => {
    expect(marks({ id: "a", pages: 12, addedAt: 100 }, { id: "b", pages: 12, addedAt: 200 })).toEqual({
      a: ["PDF", "day 1"],
      b: ["PDF", "day 2"],
    });
    expect(marks({ id: "a", addedAt: 109 }, { id: "b", addedAt: 130 })).toEqual({ a: ["PDF", "time 9"], b: ["PDF", "time 30"] });
  });

  it("numbers the ones that nothing tells apart, the first added first, whatever order they are listed in", () => {
    const same = { pages: 12, addedAt: 109 };
    const numbered = { a: ["PDF", "n. 1"], b: ["PDF", "n. 2"], c: ["Word"] };
    expect(marks({ id: "a", ...same }, { id: "b", ...same }, { id: "c", kind: "Word" })).toEqual(numbered);
    expect(marks({ id: "b", ...same }, { id: "c", kind: "Word" }, { id: "a", ...same })).toEqual(numbered);
  });

  it("takes titles that read the same for the same, and never pairs untitled ones", () => {
    expect(Object.keys(marks({ id: "a", title: "Perché " }, { id: "b", title: "perche\u0301", kind: "Word" }))).toEqual(["a", "b"]);
    expect(marks({ id: "a", title: "" }, { id: "b", title: " " })).toEqual({});
  });
});
