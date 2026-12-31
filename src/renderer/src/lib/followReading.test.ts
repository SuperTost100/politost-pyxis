import { describe, expect, it } from "vitest";
import type { SharedFile } from "../../../shared/shared-file";
import { followReading, type Followed } from "./followReading";

const file = (reading: SharedFile["reading"]): SharedFile => ({ state: "partial", passages: 1, reading });
const running = [{ kind: "source-import", ref: "a", state: "running" as const }];

/** Follows one row through the answers that reach it, each the source and the jobs with the time they were read. */
function follow(...answers: Array<[SharedFile, typeof running, number]>): Array<SharedFile["reading"]> {
  let seen: Followed | null = null;
  return answers.map(([shared, jobs, at]) => (seen = followReading(seen, shared, jobs, at, "a")).reading);
}

describe("the reading of a shared exam's file, followed while its source isn't read again", () => {
  it("starts with a job the source doesn't know of, and stays after it leaves", () => {
    const queued = file("queued");
    expect(follow([queued, [], 1], [queued, running, 2], [queued, [], 3])).toEqual(["queued", "extracting", "extracting"]);
  });

  it.each(["failed", "cancelled", "interrupted"] as const)("shows %s, though the jobs read before it still have the job running", (stop) => {
    const [before, after] = [file("extracting"), file(stop)];
    expect(follow([before, running, 1], [after, running, 1], [after, [], 2])).toEqual(["extracting", stop, stop]);
  });

  it("shows it for a row drawn after the source was read and before the jobs were", () => {
    const failed = file("failed");
    expect(follow([failed, running, 1], [failed, [], 2])).toEqual(["failed", "failed"]);
  });

  it("follows a reading started again after the stop", () => {
    const failed = file("failed");
    expect(follow([failed, [], 1], [failed, running, 2], [failed, [], 3])).toEqual(["failed", "extracting", "extracting"]);
  });
});
