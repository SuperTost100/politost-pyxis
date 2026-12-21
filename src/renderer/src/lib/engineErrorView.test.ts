import { describe, expect, it } from "vitest";
import { engineErrorView, errorProvider, isEngineMissing } from "./engineErrorView";

describe("engineErrorView", () => {
  it("says that no AI tool is connected and offers to connect one, whatever engine the error names", () => {
    const view = { key: "engines.errors.engine-missing", params: {}, connect: true };
    expect(engineErrorView("engines.errors.engine-missing", undefined)).toEqual(view);
    expect(engineErrorView("engines.errors.engine-missing", "codex")).toEqual(view);
    expect(engineErrorView("engines.errors.engine-missing", undefined, undefined, false)).toEqual(view);
  });

  it("says a stored failure for want of a tool can run again once a tool is connected, with no way to Settings", () => {
    // The screen then offers its own Riprova, as for any other failure.
    expect(engineErrorView("engines.errors.engine-missing", undefined, undefined, true)).toEqual({
      key: "engines.errors.engine-missing-since",
      params: {},
    });
  });

  it("finds the missing tool in a request error, a job's error text and a message key", () => {
    expect(isEngineMissing({ code: "engine-missing", messageKey: "engines.errors.engine-missing" })).toBe(true);
    expect(isEngineMissing({ messageKey: "engines.errors.engine-missing" })).toBe(true);
    expect(isEngineMissing("engine-missing")).toBe(true);
    expect(isEngineMissing("engines.errors.engine-missing")).toBe(true);
    expect(isEngineMissing({ code: "timeout", messageKey: "engines.errors.timeout" })).toBe(false);
    expect(isEngineMissing("invalid-output [codex]: bad json")).toBe(false);
    expect(isEngineMissing(undefined)).toBe(false);
  });

  it("names a signed-out engine and offers its sign-in", () => {
    expect(
      engineErrorView("engines.errors.not-logged-in", "codex", "Codex"),
    ).toEqual({
      key: "engines.errors.signedOutNamed",
      params: { name: "Codex" },
      signIn: "codex",
    });
  });

  it("names the engine before the engine list has loaded", () => {
    expect(
      engineErrorView("engines.errors.not-logged-in", "antigravity").params,
    ).toEqual({ name: "Gemini" });
  });

  it("offers no sign-in for an API key, and keeps every other message", () => {
    expect(
      engineErrorView("engines.errors.not-logged-in", "openai-api").signIn,
    ).toBeUndefined();
    // Without the engine it keeps the general message that points to Settings.
    expect(engineErrorView("engines.errors.not-logged-in", undefined).key).toBe(
      "engines.errors.not-logged-in",
    );
  });

  it("names the tool that ran out of requests, says when they are back, and offers another tool", () => {
    expect(engineErrorView("engines.errors.quota", "antigravity", "Gemini")).toEqual({
      key: "engines.errors.quotaNamed",
      params: { name: "Gemini" },
      chooseTool: true,
    });
    // Named before the engine list has loaded too.
    expect(engineErrorView("engines.errors.quota", "codex").params).toEqual({ name: "ChatGPT" });
    // While the tool is still out, the view carries when its requests are back.
    const now = Date.UTC(2026, 11, 21, 12);
    expect(engineErrorView("engines.errors.quota", "antigravity", "Gemini", true, now + 3_600_000, now)).toEqual({
      key: "engines.errors.quotaNamedUntil",
      params: { name: "Gemini" },
      chooseTool: true,
      until: now + 3_600_000,
    });
    // A limit that has already passed says nothing about when.
    expect(engineErrorView("engines.errors.quota", "antigravity", "Gemini", true, now - 1, now)).toEqual({
      key: "engines.errors.quotaNamed",
      params: { name: "Gemini" },
      chooseTool: true,
    });
    // Without the tool it keeps the general message, and still offers the tools in Settings.
    expect(engineErrorView("engines.errors.quota", undefined)).toEqual({
      key: "engines.errors.quota",
      params: {},
      chooseTool: true,
    });
  });

  it("names the engine that could not be reached", () => {
    expect(engineErrorView("engines.errors.network", "claude", "Claude")).toEqual({
      key: "engines.errors.networkNamed",
      params: { name: "Claude" },
    });
    expect(engineErrorView("engines.errors.network", undefined)).toEqual({ key: "engines.errors.network", params: {} });
  });

  it("names the engine whose subscription refused the model and offers another model", () => {
    expect(
      engineErrorView("engines.errors.model-not-included", "antigravity", "Antigravity"),
    ).toEqual({
      key: "engines.errors.modelNotIncludedNamed",
      params: { name: "Antigravity" },
      chooseModel: true,
    });
    // Without the engine it keeps the general message.
    expect(engineErrorView("engines.errors.model-not-included", undefined)).toEqual({
      key: "engines.errors.model-not-included",
      params: {},
    });
  });

  it("reads an error of a tool Pyxis no longer offers as history: named, with no sign-in and no choice of model to offer", () => {
    for (const key of ["engines.errors.not-logged-in", "engines.errors.model-not-included", "engines.errors.quota"])
      expect(engineErrorView(key, "agent")).toEqual({ key: "engines.errors.retiredTool", params: { name: "Cursor" } });
    // A tool Pyxis does offer keeps its own messages.
    expect(engineErrorView("engines.errors.quota", "codex").key).toBe("engines.errors.quotaNamed");
  });

  it("reads the engine an error body carries", () => {
    expect(errorProvider({ params: { provider: "codex" } })).toBe("codex");
    expect(errorProvider({ params: {} })).toBeUndefined();
    expect(errorProvider(null)).toBeUndefined();
  });
});
