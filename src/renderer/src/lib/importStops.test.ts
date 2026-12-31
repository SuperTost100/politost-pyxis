import { describe, expect, it, vi } from "vitest";
import { onImportStop, stopImports } from "./importStops";

describe("stopping an import in Attività", () => {
  it("reaches the run whose files the stopped jobs read, and no other", () => {
    const first = vi.fn();
    const second = vi.fn();
    const over = [onImportStop(["a"], first), onImportStop(["b", "c"], second)];
    stopImports([{ group: { id: "batch:c" } }, { group: { id: "folder:a" } }, {}]);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
    for (const done of over) done();
  });

  it("reaches every run when everything is stopped, and none that is over", () => {
    const run = vi.fn();
    const done = onImportStop(["a"], run);
    stopImports();
    done();
    stopImports();
    expect(run).toHaveBeenCalledTimes(1);
  });
});
