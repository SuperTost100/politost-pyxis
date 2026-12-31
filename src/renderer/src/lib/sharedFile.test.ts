import { describe, expect, it } from "vitest";
import type { SharedFile } from "../../../shared/shared-file";
import { isArriving, readingNow, removeHelp, shownStatus, sourceWords } from "./sharedFile";

const shared = (fields: Partial<SharedFile>): SharedFile => ({ state: "partial", passages: 1, reading: "queued", ...fields });
const missing = (passages: number) => shared({ state: "missing", passages, reading: null });
const t = (key: string, options?: Record<string, unknown>) =>
  options && "count" in options ? `${key}(${String(options.count)})` : key;
const word = { kind: "docx", status: "ready", sections: 3 };

describe("what a list says of a shared exam's file", () => {
  it.each([
    ["a file like any other", { status: "ready", shared: null }, "ready"],
    ["a file of the Library being read", { status: "extracting" }, "extracting"],
    ["a file that didn't come, though its cited text is in use", { status: "ready", shared: missing(4) }, "missing"],
    ["a file waiting for its reading", { status: "ready", shared: shared({}) }, "queued"],
    ["a file being read", { status: "ready", shared: shared({ reading: "extracting" }) }, "extracting"],
    ["a file whose reading failed", { status: "ready", shared: shared({ reading: "failed" }) }, "failed"],
    ["a file nothing is reading", { status: "ready", shared: shared({ reading: null }) }, "ready"],
  ] as const)("shows the state of %s", (_name, source, expected) => {
    expect(shownStatus(source)).toBe(expected);
  });

  it("says how much of the file there is, and its type only when the file is here", () => {
    expect(sourceWords({ ...word, shared: null }, t)).toEqual({ kind: "sources.kind.docx", text: "sources.sectionCount(3)" });
    expect(sourceWords({ kind: "docx", status: "ready" }, t).text).toBeNull();
    expect(sourceWords({ ...word, kind: "excerpt", shared: missing(12), sections: 12 }, t)).toEqual({
      kind: null,
      text: "sources.sharedFile.passagesOnly · sources.sectionCount(12)",
    });
    expect(sourceWords({ ...word, kind: "excerpt", shared: missing(0), sections: 0 }, t).text).toBe("sources.sharedFile.noPassage");
    expect(sourceWords({ ...word, shared: shared({ passages: 2 }) }, t).text).toBe("sources.sharedFile.passagesSoFar(2)");
    // Nothing to read yet, or the student has just picked the file: only the reading counts.
    expect(sourceWords({ ...word, shared: shared({ passages: 0 }) }, t).text).toBe("sources.sharedFile.reading");
    expect(sourceWords({ ...word, shared: shared({ passages: 2 }) }, t, true).text).toBe("sources.sharedFile.reading");
    expect(sourceWords({ ...word, shared: shared({ reading: "failed" }) }, t).text).toBe(
      "sources.sharedFile.passagesOnlyInline · sources.sectionCount(3)",
    );
  });

  it("counts a file as arriving only while a reading is waiting or running", () => {
    expect([shared({}), shared({ reading: "extracting" })].map(isArriving)).toEqual([true, true]);
    expect([null, missing(1), shared({ reading: null }), shared({ reading: "failed" })].map(isArriving)).toEqual([false, false, false, false]);
  });

  it.each([
    ["a file of the Library", { library: true, twinId: null }, "removeSourceHelp"],
    ["the exam's copy of a file the Library has", { library: false, twinId: "a" }, "removeSourceHelp"],
    ["a file only the exam has", { library: false, twinId: null }, "removeSourceHelpHere"],
    ["a file that didn't come", { library: false, twinId: null, shared: missing(1) }, "removeSourceHelpMissing"],
  ] as const)("says what is left after taking out %s", (_name, source, key) => {
    expect(removeHelp(source)).toBe(`planOverview.${key}`);
  });

  it("follows the import of that source and no other job", () => {
    const job = (fields: object) => ({ id: "j", kind: "source-import", ref: "a", state: "queued" as const, ...fields });
    expect(readingNow([job({})], "a")).toEqual({ reading: "queued", job: "j" });
    expect(readingNow([job({}), job({ id: "k", state: "running", kind: "source-import-vision" })], "a")).toEqual({ reading: "extracting", job: "k" });
    expect(readingNow([job({ ref: "b" }), job({ kind: "source-ocr" }), job({ state: "failed" })], "a")).toBeNull();
  });
});
