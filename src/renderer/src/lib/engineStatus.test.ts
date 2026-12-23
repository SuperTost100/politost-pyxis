import { describe, expect, it } from "vitest";
import {
  choiceRows,
  chosenStart,
  engineStatus,
  hasModelsToChoose,
  keyStatus,
  manualChoice,
  type EngineState,
} from "./engineStatus";

const cli = (patch: Partial<EngineState>): EngineState => ({
  kind: "cli",
  installed: true,
  loggedIn: true,
  refused: false,
  disabled: false,
  ...patch,
});

describe("an engine whose program is too old to run", () => {
  it("reads as needing an update, with nothing to sign in to, before any sign-in state", () => {
    expect(engineStatus(cli({ outdated: true }))).toEqual({ tone: "warn", label: "engines.state.outdated", fix: null });
    // Signed out too: the update comes first, since signing in would not make it usable.
    expect(engineStatus(cli({ outdated: true, loggedIn: false })).label).toBe("engines.state.outdated");
    // Not installed stays "not installed".
    expect(engineStatus(cli({ outdated: true, installed: false })).label).toBe("engines.notInstalled");
  });

  it("is not where \"I choose\" starts", () => {
    const rows = [
      { id: "claude", ...cli({}) },
      { id: "antigravity", ...cli({ outdated: true }) },
    ];
    expect(chosenStart(rows)).toEqual(["claude"]);
    expect(chosenStart([{ id: "antigravity", ...cli({ outdated: true }) }])).toEqual([]);
  });
});

describe("whether there are models to choose for each kind of work", () => {
  const none = cli({ installed: false, loggedIn: false });

  it("needs a connected tool or a working API key", () => {
    expect(hasModelsToChoose([])).toBe(false);
    expect(hasModelsToChoose([none, cli({ loggedIn: false })])).toBe(false);
    expect(hasModelsToChoose([none, cli({})])).toBe(true);
    expect(hasModelsToChoose([none, cli({ kind: "api" })])).toBe(true);
  });

  it("keeps the choices of a tool whose sign-in expired", () => {
    expect(hasModelsToChoose([none, cli({ loggedIn: false, refused: true })])).toBe(true);
  });

  it("does not count a tool too old to run or one this build does not offer", () => {
    expect(hasModelsToChoose([cli({ outdated: true }), cli({ disabled: true })])).toBe(false);
  });
});

describe("the engines the student can pick", () => {
  const row = (id: string, kind: "cli" | "api", patch: Partial<EngineState> = {}) => ({
    id,
    ...cli({ kind, ...patch }),
  });

  it("lists the CLIs and every API provider with a key, never one this build does not offer", () => {
    const rows = [
      row("claude", "cli"),
      row("codex", "cli", { installed: false, loggedIn: false }),
      row("openai-api", "api"),
      row("anthropic-api", "api", { loggedIn: false }),
      row("antigravity", "cli", { disabled: true }),
    ];
    expect(choiceRows(rows, ["openai"]).map((item) => item.id)).toEqual([
      "claude",
      "codex",
      "openai-api",
    ]);
  });

  it("starts the student's pick from every ready engine, API providers included", () => {
    expect(
      chosenStart([
        row("claude", "cli", { loggedIn: false }),
        row("openai-api", "api"),
      ]),
    ).toEqual(["openai-api"]);
    expect(
      chosenStart([row("claude", "cli"), row("openai-api", "api")]),
    ).toEqual(["claude", "openai-api"]);
    // With nothing ready, the installed engines, so ticking starts from what is there.
    expect(chosenStart([row("claude", "cli", { loggedIn: false })])).toEqual([
      "claude",
    ]);
  });
});

describe("whether the student can pick engines by hand", () => {
  const row = (id: string, kind: "cli" | "api") => ({ id, ...cli({ kind }) });
  const rows = [row("claude", "cli"), row("openai-api", "api")];

  it("waits for the saved keys, so a keyed API engine is never left out of the pick", () => {
    const loading = manualChoice(rows, { status: "loading" });
    expect(loading.state).toBe("loading");
    expect(loading.rows.map((item) => item.id)).toEqual(["claude"]);
  });

  it("offers a retry when the saved keys cannot be read", () => {
    expect(manualChoice(rows, { status: "failed" }).state).toBe("failed");
  });

  it("reads the key query as loading, failed or loaded", () => {
    expect(keyStatus({ isPending: true, isError: false })).toEqual({
      status: "loading",
    });
    expect(keyStatus({ isPending: false, isError: true })).toEqual({
      status: "failed",
    });
    expect(
      keyStatus({ isPending: false, isError: false, data: { configured: [] } }),
    ).toEqual({ status: "loaded", configured: [] });
  });

  it("reads a failed refetch as failed, even with keys from an earlier read", () => {
    expect(
      keyStatus({
        isPending: false,
        isError: true,
        data: { configured: ["openai"] },
      }),
    ).toEqual({ status: "failed" });
  });

  it("offers the pick once the keys are read, with the keyed API engines in it", () => {
    const loaded = manualChoice(rows, {
      status: "loaded",
      configured: ["openai"],
    });
    expect(loaded.state).toBe("ready");
    expect(loaded.rows.map((item) => item.id)).toEqual(["claude", "openai-api"]);
  });
});

describe("engineStatus", () => {
  it("reads a signed-in engine as ready", () => {
    expect(engineStatus(cli({}))).toEqual({
      tone: "ok",
      label: "engines.state.ready",
      fix: null,
    });
  });

  it("reads an engine whose subscription refused a model as ready with limits, not plain ready", () => {
    expect(engineStatus(cli({ refusedModels: ["claude-opus-5-5"] }))).toEqual({
      tone: "warn",
      label: "engines.state.limited",
      fix: null,
    });
    expect(engineStatus(cli({ refusedModels: [] })).label).toBe("engines.state.ready");
  });

  it("never reads an engine whose sign-in was refused as ready, and offers sign-in", () => {
    expect(engineStatus(cli({ loggedIn: false, refused: true }))).toEqual({
      tone: "error",
      label: "engines.state.refused",
      fix: "signIn",
    });
  });

  it("offers a test, not a sign-in, for an API key the provider refused", () => {
    expect(
      engineStatus({ ...cli({ loggedIn: false, refused: true }), kind: "api" }),
    ).toEqual({ tone: "error", label: "engines.state.refused", fix: null });
  });

  it("offers sign-in for a signed-out CLI and install for a missing one", () => {
    expect(engineStatus(cli({ loggedIn: false })).fix).toBe("signIn");
    expect(engineStatus(cli({ installed: false, loggedIn: false }))).toEqual({
      tone: "idle",
      label: "engines.notInstalled",
      fix: "install",
    });
  });

  it("offers nothing to an API key without a sign-in, or an engine this build does not offer", () => {
    expect(engineStatus({ ...cli({ loggedIn: false }), kind: "api" }).fix).toBeNull();
    expect(engineStatus(cli({ disabled: true }))).toMatchObject({
      label: "engines.unavailable",
      fix: null,
    });
  });
});
