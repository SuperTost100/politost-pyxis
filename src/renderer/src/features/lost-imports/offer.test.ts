import { describe, expect, it } from "vitest";
import { canTryAgain, offerFor } from "./offer";

type Batch = Parameters<typeof offerFor>[0][number];
const batch = (id: string, over: Partial<Batch> = {}): Batch => ({
  id,
  later: false,
  sort: false,
  total: 3,
  waiting: [{ id: `${id}-w`, name: `${id}.pdf`, bytes: 10 }],
  added: [{ name: `${id}-in.pdf`, sourceId: `${id}-s`, reused: false }],
  failed: [],
  ...over,
});

describe("the offer of an import's lost files", () => {
  it("is one for two interrupted imports, with the files of both", () => {
    const offer = offerFor([batch("a"), batch("b", { total: 2 })], "start", new Set());
    expect(offer).toMatchObject({ ids: ["a", "b"], total: 5, added: ["a-in.pdf", "b-in.pdf"], gone: false });
    expect(offer?.waiting.map((file) => file.name)).toEqual(["a.pdf", "b.pdf"]);
  });

  it("is on the first screen until it is set aside, then in Attività", () => {
    const batches = [batch("a", { later: true }), batch("b")];
    expect(offerFor(batches, "start", new Set())?.ids).toEqual(["b"]);
    expect(offerFor(batches, "jobs", new Set())?.ids).toEqual(["a"]);
  });

  it("leaves out an import this page is running, and one with nothing left to add", () => {
    expect(offerFor([batch("a"), batch("b", { waiting: [] })], "start", new Set(["a"]))).toBeNull();
  });

  it("says the files are gone only when none is where it was picked", () => {
    const missing = { id: "m", name: "m.pdf", bytes: null };
    expect(offerFor([batch("a", { waiting: [missing] })], "start", new Set())?.gone).toBe(true);
    expect(offerFor([batch("a", { waiting: [missing] }), batch("b")], "start", new Set())?.gone).toBe(false);
  });
});

it("keeps a file on record when it can go in later, and not when the file itself is the problem", () => {
  for (const key of ["sources.lost.missing", "errors.coreRestarted", "errors.corePaused", "sources.ocrDataOffline"]) expect(canTryAgain(key)).toBe(true);
  for (const key of ["sources.fileEmpty", "sources.importFailed", "errors.fileAccessDenied"]) expect(canTryAgain(key)).toBe(false);
});
