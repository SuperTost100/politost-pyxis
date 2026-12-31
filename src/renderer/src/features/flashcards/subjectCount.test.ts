import { describe, expect, it } from "vitest";
import { subjectCount } from "./subjectCount";

describe("subjectCount", () => {
  it("counts each subject once, and cards without a subject in none", () => {
    expect(subjectCount([{ subjectId: "a" }, { subjectId: null }, { subjectId: "b" }, { subjectId: "a" }])).toBe(2);
    expect(subjectCount([{ subjectId: null }])).toBe(0);
    expect(subjectCount([])).toBe(0);
  });
});
