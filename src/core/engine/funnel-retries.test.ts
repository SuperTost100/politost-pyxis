import { afterAll, beforeEach, expect, it, vi } from "vitest";

const saved = process.env.CLAUDE_CODE_MAX_RETRIES;
const savedAdvisor = process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL;

// The funnel is made once per module, and the limit is set as it is made.
beforeEach(() => vi.resetModules());

afterAll(() => {
  if (saved === undefined) delete process.env.CLAUDE_CODE_MAX_RETRIES;
  else process.env.CLAUDE_CODE_MAX_RETRIES = saved;
  if (savedAdvisor === undefined) delete process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL;
  else process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL = savedAdvisor;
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

// Claude Code offers its own advisor, today an Opus model, whatever model a call names.
it("keeps Claude Code from offering a model the student did not choose", async () => {
  delete process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL;
  (await import("./funnel")).getFunnel();
  expect(process.env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL).toBe("1");
});
