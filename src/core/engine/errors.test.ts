import { describe, expect, it } from "vitest";
import { benchEngine, clearBench } from "./bench";
import { FunnelError } from "./funnel";
import { IpcError } from "../../shared/ipc";
import { engineIpcError, fallbackReason, translateEngineError } from "./errors";

describe("translateEngineError", () => {
  it("reads a tool that could not be reached as a network failure, on every tool, and keeps the raw text as detail", () => {
    // Claude Code reports it as a failed result: CLI Funnel throws it with no code at all.
    const claude = Object.assign(new Error("API Error: Connection refused — a firewall or proxy may be blocking it (ECONNREFUSED)"), {
      code: undefined,
    });
    const codex = Object.assign(
      new Error("stream error: error sending request for url (https://chatgpt.com/backend-api/codex/responses): dns error: failed to lookup address information"),
      { code: "cli-failed" },
    );
    const gemini = new FunnelError("dial tcp: lookup generativelanguage.googleapis.com: no such host", "cli-failed");
    const node = Object.assign(new Error("connect ETIMEDOUT 10.0.0.1:443"), { code: "ETIMEDOUT" });
    for (const [err, provider] of [
      [claude, "claude"],
      [codex, "codex"],
      [gemini, "antigravity"],
      [node, "anthropic-api"],
    ] as const) {
      expect(translateEngineError(err, provider)).toEqual({ code: "network", messageKey: "engines.errors.network" });
      expect(engineIpcError(err, provider)).toMatchObject({
        code: "network",
        messageKey: "engines.errors.network",
        params: { provider },
        detail: err.message,
      });
    }
    // A reply Pyxis cannot use, or a bug of its own, keeps its message.
    expect(translateEngineError(new FunnelError("The model returned an empty answer.", "cli-failed")).code).toBe("cli-failed");
    expect(engineIpcError(new Error("Cannot read properties of undefined"))).toBeInstanceOf(Error);
  });

  it("says when the requests of a tool out of them are back, as Settings reads it", () => {
    const resetAt = new Date(Date.now() + 3 * 3_600_000);
    const err = Object.assign(new Error("Individual quota reached."), {
      code: "cli-failed",
      limit: { kind: "quota", detail: "Individual quota reached.", resetAt: resetAt.toISOString() },
    });
    // Before the limit is marked nothing says when; once it is, the error carries the same reset Settings shows.
    expect(engineIpcError(err, "antigravity")).toMatchObject({ code: "quota", params: { provider: "antigravity" } });
    expect((engineIpcError(err, "antigravity") as IpcError).params.until).toBeUndefined();
    benchEngine("antigravity", "limit", { resetAt: resetAt.toISOString() });
    try {
      const before = Date.now();
      const error = engineIpcError(err, "antigravity") as IpcError;
      expect(error).toMatchObject({
        code: "quota",
        messageKey: "engines.errors.quota",
        params: { provider: "antigravity", until: resetAt.getTime() },
        detail: "Individual quota reached.",
      });
      // When the error was made, so a tools list read later can replace its reset.
      expect(error.params.at).toBeGreaterThanOrEqual(before);
    } finally {
      clearBench();
    }
  });

  it("gives no reset for a limit that came without one: Pyxis's own wait is a guess, not a time to tell", () => {
    const err = Object.assign(new Error("You've hit your usage limit."), {
      code: "cli-failed",
      limit: { kind: "quota", detail: "You've hit your usage limit." },
    });
    benchEngine("codex", "limit", undefined);
    try {
      const error = engineIpcError(err, "codex") as IpcError;
      expect(error).toMatchObject({ code: "quota", params: { provider: "codex" } });
      expect(error.params.until).toBeUndefined();
      expect(typeof error.params.at).toBe("number");
    } finally {
      clearBench();
    }
  });

  it("keeps funnel codes as message keys", () => {
    const err = new FunnelError("missing", "not-logged-in");
    expect(translateEngineError(err)).toEqual({
      code: "not-logged-in",
      messageKey: "engines.errors.not-logged-in",
    });
  });

  it("reads the code CLI Funnel puts on plain stream errors", () => {
    const err = Object.assign(new Error("Please run agent login"), {
      code: "not-logged-in",
    });
    expect(translateEngineError(err, "antigravity").code).toBe("not-logged-in");
  });

  it("names a stream that closed before the answer finished", () => {
    const err = Object.assign(
      new Error("Anthropic API closed the stream before the answer finished."),
      { code: "stream-truncated" },
    );
    const surfaced = engineIpcError(err, "anthropic-api");
    expect(surfaced).toBeInstanceOf(IpcError);
    expect(surfaced).toMatchObject({
      code: "stream-truncated",
      messageKey: "engines.errors.stream-truncated",
    });
  });

  it("names a conversation that no longer fits the model's window", () => {
    // CLI Funnel 1.2 gave the stream error a code of its own. Before, it was `cli-failed` or an HTTP status.
    const err = Object.assign(new Error("Prompt is too long"), { code: "context-full" });
    expect(engineIpcError(err, "claude")).toMatchObject({ code: "context-full", messageKey: "engines.errors.context-full" });
    expect(fallbackReason(err, "claude")).toBeUndefined();
  });

  it("reads a model the plan leaves out as that, even when the provider sends it with a 401", () => {
    const err = Object.assign(
      new Error(
        "HTTP 401: Claude Sonnet 5.5 is not included in your weekly usage. Buy credits or switch to another model.",
      ),
      { code: "cli-failed" },
    );
    expect(translateEngineError(err, "antigravity").code).toBe("model-not-included");
    // A plain 401 is still a refused sign-in.
    expect(
      translateEngineError(
        Object.assign(new Error("HTTP 401 Unauthorized"), { code: "cli-failed" }),
        "antigravity",
      ).code,
    ).toBe("not-logged-in");
  });

  it("surfaces a usage limit that carries no code as the usage-limit message", () => {
    // Codex 0.166 over cli-funnel 1.0.0: an `error` event with no code after its `limit` event.
    const detail =
      "You’ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 1:41 PM.";
    const err = Object.assign(new Error(detail), { limit: { kind: "quota", detail } });
    expect(engineIpcError(err, "codex")).toMatchObject({
      code: "quota",
      messageKey: "engines.errors.quota",
      params: { provider: "codex" },
      detail,
    });
  });

  it("says which engine failed, so the screen can name it and offer its sign-in", () => {
    const err = Object.assign(new Error("status 401 Unauthorized"), {
      code: "cli-failed",
    });
    expect(engineIpcError(err, "codex")).toMatchObject({
      code: "not-logged-in",
      params: { provider: "codex" },
    });
  });

  it("treats a refused login on a CLI engine as a lapsed sign-in, not a bad key", () => {
    const err = new Error("Invalid API key · Please run /login");
    expect(translateEngineError(err, "claude").messageKey).toBe(
      "engines.errors.not-logged-in",
    );
    expect(translateEngineError(err, "anthropic-api").messageKey).toBe(
      "engines.errors.refused",
    );
  });

  it("turns a refused key and a quota error into their own keys", () => {
    expect(translateEngineError(new Error("HTTP 401")).messageKey).toBe(
      "engines.errors.refused",
    );
    expect(
      translateEngineError(new Error("usage limit reached")).messageKey,
    ).toBe("engines.errors.quota");
    expect(
      translateEngineError(
        Object.assign(new Error("spend limit"), { code: "429" }),
      ).messageKey,
    ).toBe("engines.errors.quota");
  });

  it("does not read digits in a stack trace, a port or a line number as an HTTP status", () => {
    const stderr =
      "Error: listen EADDRINUSE 127.0.0.1:4010\n    at Server.setupListenHandle (node:net:1817:16)\n    at /app/main.js:401:12\n    at worker 429 of 8429";
    expect(translateEngineError(new Error(stderr), "claude").code).toBe(
      "cli-failed",
    );
    expect(
      translateEngineError(new Error("Failed on line 429"), "codex").code,
    ).toBe("cli-failed");
  });

  it("still reads an HTTP status written the way the providers write it", () => {
    for (const text of [
      "Anthropic API returned 401.",
      "OpenAI 401: Incorrect API key",
      "request failed with status code 401",
      "401 Unauthorized",
    ])
      expect(translateEngineError(new Error(text)).code).toBe("refused");
    for (const text of [
      "OpenAI 429: Too many requests",
      "Gemini API returned 429.",
      "HTTP 429",
      "rate_limit_exceeded",
      "insufficient_quota",
    ])
      expect(translateEngineError(new Error(text)).code).toBe("quota");
  });

  it("reads a 429 that names a model the plan leaves out as that model's refusal, while a reported limit still wins", () => {
    const named = Object.assign(
      new Error("HTTP 429: Claude Opus 5.5 is not included in your weekly usage. Buy credits or switch to another model."),
      { code: "cli-failed" },
    );
    // The wording is about one model: the engine's other models still answer, so it must not leave the whole engine.
    expect(translateEngineError(named, "antigravity").code).toBe("model-not-included");
    expect(fallbackReason(named, "antigravity")).toBe("model");
    // A rate limit CLI Funnel attached to the error is firmer than any wording.
    const limited = Object.assign(named, { limit: { kind: "rate" } });
    expect(translateEngineError(limited, "antigravity").code).toBe("quota");
    expect(fallbackReason(limited, "antigravity")).toBe("limit");
  });

  it("names a model the subscription does not include", () => {
    for (const message of [
      "Claude Sonnet 5.5 is not included in your weekly usage Buy credits or switch to another model to continue.",
      "This model is not included in your plan. Upgrade your plan to use it.",
      "Upgrade your subscription to use this model.",
    ])
      expect(translateEngineError(new Error(message), "antigravity")).toEqual({
        code: "model-not-included",
        messageKey: "engines.errors.model-not-included",
      });
    // Credits that ran out stop every model on the account, so they are a usage limit, not one refused model.
    for (const message of [
      "You are out of credits.",
      "Insufficient credits. Buy more credits to continue.",
      "You are out of credits. Upgrade your plan to use more credits.",
    ])
      expect(translateEngineError(new Error(message), "antigravity").code).toBe("quota");
    // Ordinary words around a plan or credits are not a refusal.
    expect(
      translateEngineError(new Error("Credits: the plan was included in the lesson"), "antigravity").code,
    ).toBe("cli-failed");
  });

  it("reads Antigravity's refusal of a model the account no longer offers as that model's refusal, not a bad choice", () => {
    // CLI Funnel 1.0.0 gives this refusal only the `invalid-selection` code; its wording tells it apart.
    const message =
      'Antigravity does not offer "gemini-3.8-flash" to this Google account. It offers: gemini-4-neon, gemini-4-carbon, gemini-4-hydrogen, gemini-pro-orchestrator-neon, gemini-pro-orchestrator, gemini-pro-orchestrator-argon, claude-opus-5-5, claude-sonnet-5-5.';
    for (const err of [
      new FunnelError(message, "invalid-selection"),
      // The same failure as a stream error, which carries the code on a plain error.
      Object.assign(new Error(message), { code: "invalid-selection" }),
    ]) {
      expect(translateEngineError(err, "antigravity")).toEqual({
        code: "model-not-included",
        messageKey: "engines.errors.model-not-included",
      });
      expect(fallbackReason(err, "antigravity")).toBe("model");
      expect(engineIpcError(err, "antigravity")).toMatchObject({
        code: "model-not-included",
        messageKey: "engines.errors.model-not-included",
        params: { provider: "antigravity" },
      });
    }
    // Other choices CLI Funnel refuses stay what they are: another model would not get round them.
    for (const other of [
      'gemini-4-neon has no thinking level "max". It has: low, medium, high.',
      'MCP server name "clifunnel1_0" is reserved on Antigravity over ACP.',
    ]) {
      const err = new FunnelError(other, "invalid-selection");
      expect(translateEngineError(err, "antigravity").code).toBe("invalid-selection");
      expect(fallbackReason(err, "antigravity")).toBeUndefined();
    }
  });

  it("trusts the limit CLI Funnel attached before any text", () => {
    const limit = { kind: "quota", detail: "Weekly limit reached" };
    expect(
      translateEngineError(
        Object.assign(new Error("exited with code 1"), {
          code: "cli-failed",
          limit,
        }),
        "claude",
      ),
    ).toEqual({ code: "quota", messageKey: "engines.errors.quota" });
    // A limit wins over the words around it, such as an authentication mention.
    expect(
      translateEngineError(
        Object.assign(new Error("authentication ok, but out of credits"), {
          limit,
        }),
        "codex",
      ).code,
    ).toBe("quota");
  });
});
