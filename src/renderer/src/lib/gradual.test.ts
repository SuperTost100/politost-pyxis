import { describe, expect, it } from "vitest";
import { after, before, lettersOf, placeOf, type Lengths, type Stretch } from "./gradual";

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

describe("the place of what is being read in another text", () => {
  const texts = ["Uno. Il lavoro.", "Due. Il **lavoro** di\nuna forza $F$ è uno scalare.\n\nTre. La potenza.", "Due. Il lavoro di una forza è uno scalare."];
  const rows = texts.map((text, index) => ({ text, current: index === 2 }));
  const pieces = (row: number) => texts[row]!.split("\n\n");
  const reading = (cited: boolean, ...parts: string[]) => ({ parts: parts.map(lettersOf), cited });

  it("finds the row and the piece whatever the marks and the line breaks between the words", () => {
    expect(placeOf(reading(false, "Due. Il ", "lavoro", " di una forza ", " è uno scalare."), rows, pieces)).toEqual({ row: 1, piece: 0 });
    expect(placeOf(reading(false, "La potenza"), rows, pieces)).toEqual({ row: 1, piece: 1 });
  });

  it("looks in the cited row first for the cited words, and elsewhere when they are not there", () => {
    expect(placeOf(reading(true, "Due. Il lavoro"), rows, pieces)).toEqual({ row: 2, piece: 0 });
    expect(placeOf(reading(true, "La potenza"), rows, pieces)).toEqual({ row: 1, piece: 1 });
  });

  it("prefers the row where one piece has all the words to an earlier one that has them apart", () => {
    const apart = ["La forza risultante è nulla.\n\nIl moto cambia direzione.", "Zero.\n\nLa forza risultante **cambia direzione**."];
    const inApart = (row: number) => apart[row]!.split("\n\n");
    const parts = ["La forza risultante ", "cambia direzione"];
    expect(placeOf(reading(false, ...parts), apart.map((text) => ({ text, current: false })), inApart)).toEqual({ row: 1, piece: 1 });
    expect(placeOf(reading(true, ...parts), apart.map((text, index) => ({ text, current: index === 0 })), inApart)).toEqual({ row: 1, piece: 1 });
    // Nowhere in one piece: the row that has them all.
    expect(placeOf(reading(false, ...parts), [{ text: apart[0]!, current: false }], inApart)).toEqual({ row: 0, piece: 0 });
  });

  it("says when the words are gone", () => {
    expect(placeOf(reading(false, "Il calore"), rows, pieces)).toBeNull();
  });
});

describe("the place of words a row writes as character references", () => {
  const found = (row: string, ...parts: string[]) =>
    placeOf({ parts: parts.map(lettersOf), cited: false }, [{ text: "Uno.", current: false }, { text: row, current: false }], () => [row]);

  it("is the row that draws them", () => {
    expect(found("Heat &amp; mass transfer measurements", "Heat & mass transfer measurements")).toEqual({ row: 1, piece: 0 });
    expect(found("Cos&igrave; &#232; &#x41;&nbsp;**volte**.", "Così è A\u00a0", "volte")).toEqual({ row: 1, piece: 0 });
  });

  it("keeps them as written where the page does, in code", () => {
    expect(found("In HTML si scrive `&amp;` per la e commerciale.", "In HTML si scrive ", "&amp;", " per la e commerciale.")).toEqual({ row: 1, piece: 0 });
  });
});
