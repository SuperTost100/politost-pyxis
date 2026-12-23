import { afterAll, beforeEach, expect, it, vi } from "vitest";

const saved = process.env.CLAUDE_CODE_MAX_RETRIES;

// The funnel is made once per module, and the limit is set as it is made.
beforeEach(() => vi.resetModules());

afterAll(() => {
  if (saved === undefined) delete process.env.CLAUDE_CODE_MAX_RETRIES;
  else process.env.CLAUDE_CODE_MAX_RETRIES = saved;
});

it("limits how often Claude Code tries again when it can't be reached", async () => {
  delete process.env.CLAUDE_CODE_MAX_RETRIES;
  (await import("./funnel")).getFunnel();
  expect(process.env.CLAUDE_CODE_MAX_RETRIES).toBe("5");
});

it("keeps a limit the student set", async () => {
  process.env.CLAUDE_CODE_MAX_RETRIES = "2";
  (await import("./funnel")).getFunnel();
  expect(process.env.CLAUDE_CODE_MAX_RETRIES).toBe("2");
});
