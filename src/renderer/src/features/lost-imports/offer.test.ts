import { describe, expect, it } from "vitest";
import { canTryAgain, offerFor } from "./offer";

type Batch = Parameters<typeof offerFor>[0][number];
const batch = (id: string, over: Partial<Batch> = {}): Batch => ({
  id,
  later: false,
  sort: false,
  total: 3,
  waiting: [{ id: `${id}-w`, file: `${id}-w`, name: `${id}.pdf`, bytes: 10 }],
  added: [{ file: `${id}-in`, name: `${id}-in.pdf`, sourceId: `${id}-s`, reused: false }],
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

  it("has a file once when several imports lost it, and adds the newest record of it again", () => {
    const lost = (id: string, file: string) => ({ id, file, name: `${file}.pdf`, bytes: 10 });
    const first = batch("a", { total: 3, waiting: [lost("a1", "x"), lost("a2", "y")], added: [{ file: "z", name: "z.pdf", sourceId: "s", reused: false }] });
    const again = batch("b", { total: 3, waiting: [lost("b1", "x"), lost("b2", "y")], added: [{ file: "z", name: "z.pdf", sourceId: "s", reused: true }] });
    const offer = offerFor([first, again], "start", new Set());
    expect(offer).toMatchObject({ ids: ["a", "b"], total: 3, added: ["z.pdf"] });
    expect(offer?.waiting.map((file) => file.id)).toEqual(["b1", "b2"]);
    // Not said to have failed once and to be missing too.
    const failed = batch("c", { total: 2, waiting: [lost("c1", "w")], added: [], failed: [{ file: "x", name: "x.pdf", key: "k" }] });
    expect(offerFor([first, failed], "start", new Set())).toMatchObject({ total: 4, failed: [] });
  });

  it("is in one place when an import set aside lacks a file that a later one lost again", () => {
    const file = { id: "1", file: "x", name: "x.pdf", bytes: 10 };
    const batches = [batch("a", { later: true, waiting: [file] }), batch("b", { waiting: [{ ...file, id: "2" }] })];
    expect(offerFor(batches, "start", new Set())?.ids).toEqual(["a", "b"]);
    expect(offerFor(batches, "jobs", new Set())).toBeNull();
    // While the later one runs, the one set aside waits where it was.
    expect(offerFor(batches, "jobs", new Set(["b"]))?.ids).toEqual(["a"]);
  });

  it("goes on with the imports it had when one of them is done, wherever the others would be offered", () => {
    const left = [batch("a", { later: true }), batch("c", { later: true })];
    expect(offerFor(left, "start", new Set())).toBeNull();
    expect(offerFor(left, "start", new Set(), ["a", "b"])?.ids).toEqual(["a"]);
    expect(offerFor([batch("a", { waiting: [] })], "start", new Set(), ["a"])).toBeNull();
  });

  it("adds the record of a file that is still where it was picked, and the newest when none is", () => {
    const record = (id: string, bytes: number | null) => batch(id, { total: 1, waiting: [{ id, file: "x", name: "x.pdf", bytes }], added: [] });
    const chosen = (...batches: Batch[]) => offerFor(batches, "start", new Set());
    expect(chosen(record("a", 10), record("b", null))).toMatchObject({ waiting: [{ id: "a" }], gone: false });
    expect(chosen(record("a", null), record("b", 10), record("c", null))).toMatchObject({ waiting: [{ id: "b" }], gone: false });
    expect(chosen(record("a", 10), record("b", 10))?.waiting).toMatchObject([{ id: "b" }]);
    expect(chosen(record("a", null), record("b", null))).toMatchObject({ waiting: [{ id: "b" }], gone: true });
  });

  it("says the files are gone only when none is where it was picked", () => {
    const missing = { id: "m", file: "m", name: "m.pdf", bytes: null };
    expect(offerFor([batch("a", { waiting: [missing] })], "start", new Set())?.gone).toBe(true);
    expect(offerFor([batch("a", { waiting: [missing] }), batch("b")], "start", new Set())?.gone).toBe(false);
  });
});

it("keeps a file on record when it can go in later, and not when the file itself is the problem", () => {
  for (const key of ["sources.lost.missing", "errors.coreRestarted", "errors.corePaused", "sources.ocrDataOffline"]) expect(canTryAgain(key)).toBe(true);
  for (const key of ["sources.fileEmpty", "sources.importFailed", "errors.fileAccessDenied"]) expect(canTryAgain(key)).toBe(false);
});
