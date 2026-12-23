import { describe, expect, it, vi } from "vitest";
import { openDatabase } from "../db/connection";
import { engineHandlers } from "./handlers";
import { rememberReady, selectionFor } from "./selection";
import { getFunnel } from "./funnel";
import { benchModel, clearBench } from "./bench";
vi.mock("./funnel", async (original) => {
  const actual = await original<typeof import("./funnel")>();
  return { ...actual, getFunnel: vi.fn(actual.getFunnel), runTurn: vi.fn() };
});

const efforts = ["low", "medium", "high"].map((id) => ({ id, label: id }));
type State = { claude: boolean; codex: boolean };

function fakeFunnel(state: State, listing: "ok" | "offline" = "ok") {
  // Pyxis only offers an engine whose adapter enforces text-only access.
  const row = (
    id: string,
    displayName: string,
    loggedIn: boolean,
    access = ["none"],
  ) => ({
    id,
    displayName,
    installation: { installed: true },
    auth: { loggedIn },
    capabilities: { effort: true, fast: false, access },
  });
  const models = {
    claude: ["claude-opus-5-5", "claude-sonnet-5", "claude-haiku-5-5"],
    codex: ["gpt-6-sol", "gpt-5.6-terra", "gpt-6-luna"],
  };
  return {
    overview: async () => [
      row("claude", "Claude Code", state.claude),
      row("codex", "Codex", state.codex),
      // Signed in but without text-only access, so it never gets a feature.
      row("antigravity", "Antigravity", true, ["full"]),
    ],
    models: async (id: "claude" | "codex") => {
      if (listing === "offline") throw new Error("offline");
      return models[id].map((model) => ({ id: model, name: model, efforts }));
    },
  } as unknown as ReturnType<typeof getFunnel>;
}

async function withFunnel<T>(
  state: State,
  run: () => Promise<T>,
  listing: "ok" | "offline" = "ok",
): Promise<T> {
  const original = vi.mocked(getFunnel).getMockImplementation();
  vi.mocked(getFunnel).mockImplementation(() => fakeFunnel(state, listing));
  try {
    return await run();
  } finally {
    if (original) vi.mocked(getFunnel).mockImplementation(original);
  }
}

describe("automatic engine choice", () => {
  it("puts hard exercises on the strong model of the chat's tool, the pinned chat's too", async () => {
    const db = openDatabase(":memory:");
    const handlers = engineHandlers(db, () => undefined);
    const planned = await withFunnel({ claude: true, codex: true }, () => handlers.autoConfigure({}));
    expect(planned.features.solve).toMatchObject({ provider: planned.features.chat!.provider, auto: true });
    // The chat pinned to the other tool takes hard exercises with it.
    const other = planned.features.chat!.provider === "claude" ? "codex" : "claude";
    const model = other === "claude" ? "claude-sonnet-5" : "gpt-5.6-terra";
    db.prepare("UPDATE feature_engines SET selection_json = ? WHERE feature = 'chat'").run(JSON.stringify({ provider: other, model }));
    const pinned = await withFunnel({ claude: true, codex: true }, () => handlers.autoConfigure({}));
    expect(pinned.features.solve).toMatchObject({ provider: other, model: other === "claude" ? "claude-opus-5-5" : "gpt-6-sol", auto: true });
    // Resetting every task removes that pin, so hard exercises go back with the chat to the tool the plan gives it.
    const reset = await withFunnel({ claude: true, codex: true }, () => handlers.autoConfigure({ reset: true }));
    expect(reset.features.solve).toMatchObject({ provider: reset.features.chat!.provider, auto: true });
    db.close();
  });

  it("chooses engines for every feature, marks them automatic and hides the flag from callers", async () => {
    const db = openDatabase(":memory:");
    const handlers = engineHandlers(db, () => undefined);
    const result = await withFunnel({ claude: true, codex: true }, () =>
      handlers.autoConfigure({}),
    );
    // Antigravity is disabled, so it is never counted as ready.
    expect(result.ready).toEqual(["claude", "codex"]);
    expect(Object.keys(result.features).sort()).toEqual(
      ["cards", "chat", "default", "grading", "lesson", "map", "plan", "solve", "vision"].sort(),
    );
    // The model file runs the chat on the mid role of Claude and ChatGPT.
    expect(result.features.chat).toEqual({
      provider: "codex",
      model: "gpt-5.6-terra",
      effort: "medium",
      auto: true,
    });
    expect(result.features.plan).toMatchObject({
      provider: "claude",
      model: "claude-opus-5-5",
      effort: "high",
    });
    expect(selectionFor(db, "chat")).toEqual({
      provider: "codex",
      model: "gpt-5.6-terra",
      effort: "medium",
      // Pyxis chose it, so a refusal may move it, even after a job saved it.
      chosenFor: "chat",
    });
    // Flashcards are a short job: the fast model at low effort, not the lesson's.
    expect(result.features.cards).toEqual({
      provider: "codex",
      model: "gpt-6-luna",
      effort: "low",
      auto: true,
    });
    expect(selectionFor(db, "cards")).toEqual({
      provider: "codex",
      model: "gpt-6-luna",
      effort: "low",
      // Pyxis chose it, so a refusal may move it, even after a job saved it.
      chosenFor: "cards",
    });
    db.close();
  });

  it("moves the tasks off a model the subscription refused", async () => {
    const db = openDatabase(":memory:");
    const handlers = engineHandlers(db, () => undefined);
    await withFunnel({ claude: true, codex: true }, () => handlers.autoConfigure({}));
    const features = ["cards", "chat", "default", "grading", "lesson", "map", "plan", "vision"];
    // The lesson engine's model gets refused, whichever the split gave it.
    const refused = selectionFor(db, "lesson");
    benchModel(refused.provider, refused.model);
    try {
      await withFunnel({ claude: true, codex: true }, () => handlers.autoConfigure({}));
      const after = features.map((feature) => selectionFor(db, feature));
      expect(after.some((choice) => choice.model === refused.model)).toBe(false);
      // The engine's other models stay in use.
      expect(after.some((choice) => choice.provider === refused.provider)).toBe(true);
    } finally {
      clearBench();
    }
    db.close();
  });

  it("keeps pinned features, rewrites automatic ones and returns to automatic on reset", async () => {
    const db = openDatabase(":memory:");
    const handlers = engineHandlers(db, () => undefined);
    await withFunnel({ claude: true, codex: true }, () =>
      handlers.autoConfigure({}),
    );
    handlers.setFeature({
      feature: "chat",
      provider: "claude",
      model: "claude-sonnet-5",
    });
    expect(handlers.features().chat?.auto).toBeUndefined();
    // Codex signs out: automatic features move to Claude Code, the pinned chat stays.
    const moved = await withFunnel({ claude: true, codex: false }, () =>
      handlers.autoConfigure({}),
    );
    expect(moved.ready).toEqual(["claude"]);
    expect(moved.features.chat).toEqual({
      provider: "claude",
      model: "claude-sonnet-5",
    });
    expect(moved.features.map).toMatchObject({
      provider: "claude",
      model: "claude-haiku-5-5",
      auto: true,
    });
    const reset = await withFunnel({ claude: true, codex: true }, () =>
      handlers.autoConfigure({ reset: true, features: ["chat"] }),
    );
    expect(reset.features.chat).toMatchObject({
      provider: "codex",
      auto: true,
    });
    db.close();
  });

  it("drops automatic choices when nothing is ready but keeps pinned ones", async () => {
    const db = openDatabase(":memory:");
    const handlers = engineHandlers(db, () => undefined);
    await withFunnel({ claude: true, codex: false }, () =>
      handlers.autoConfigure({}),
    );
    handlers.setFeature({ feature: "plan", provider: "codex", model: "gpt-6-luna" });
    // The first scan that finds nothing after a ready one may be a sign-in probe that timed out.
    await withFunnel({ claude: false, codex: false }, () =>
      handlers.autoConfigure({}),
    );
    expect(selectionFor(db, "chat").provider).toBe("claude");
    const none = await withFunnel({ claude: false, codex: false }, () =>
      handlers.autoConfigure({}),
    );
    expect(none.ready).toEqual([]);
    expect(Object.keys(none.features)).toEqual(["plan"]);
    expect(() => selectionFor(db, "chat")).toThrow();
    db.close();
  });

  it("keeps the automatic choices through one sign-in probe that fails, and drops them when it fails twice", async () => {
    const db = openDatabase(":memory:");
    const handlers = engineHandlers(db, () => undefined);
    await withFunnel({ claude: true, codex: false }, () =>
      handlers.autoConfigure({}),
    );
    const before = handlers.features();
    await withFunnel({ claude: false, codex: false }, () =>
      handlers.autoConfigure({}),
    );
    expect(handlers.features()).toEqual(before);
    // The next probe succeeds: the failure was a blip, and a later one starts the count again.
    await withFunnel({ claude: true, codex: false }, () =>
      handlers.autoConfigure({}),
    );
    await withFunnel({ claude: false, codex: false }, () =>
      handlers.autoConfigure({}),
    );
    expect(handlers.features()).toEqual(before);
    await withFunnel({ claude: false, codex: false }, () =>
      handlers.autoConfigure({}),
    );
    expect(Object.keys(handlers.features())).toEqual([]);
    db.close();
  });

  it("drops the automatic choices at once when the student signs out in Pyxis", async () => {
    const db = openDatabase(":memory:");
    const handlers = engineHandlers(db, () => undefined, { auto: true });
    const state = { claude: true, codex: false };
    await withFunnel(state, () => handlers.autoConfigure({}));
    expect(selectionFor(db, "chat").provider).toBe("claude");
    const funnel = fakeFunnel(state);
    const original = vi.mocked(getFunnel).getMockImplementation();
    vi.mocked(getFunnel).mockImplementation(
      () =>
        ({
          ...funnel,
          providers: { claude: { capabilities: { access: ["none"] } } },
          logout: async () => {
            state.claude = false;
          },
        }) as unknown as ReturnType<typeof getFunnel>,
    );
    try {
      await handlers.logout({ provider: "claude" });
    } finally {
      if (original) vi.mocked(getFunnel).mockImplementation(original);
    }
    expect(Object.keys(handlers.features())).toEqual([]);
    db.close();
  });

  it("clears every pin when asked to reset without a feature list", async () => {
    const db = openDatabase(":memory:");
    const handlers = engineHandlers(db, () => undefined);
    handlers.setFeature({ feature: "plan", provider: "codex", model: "gpt-6-luna" });
    const result = await withFunnel({ claude: true, codex: false }, () =>
      handlers.autoConfigure({ reset: true }),
    );
    expect(result.features.plan).toMatchObject({
      provider: "claude",
      auto: true,
    });
    db.close();
  });

  it("plans Antigravity from the models the account lists, not the ones CLI Funnel's file adds, and rewrites a stored automatic row", async () => {
    const db = openDatabase(":memory:");
    const handlers = engineHandlers(db, () => undefined);
    // The row a tester's database held after the account stopped offering Gemini 3.8 Flash.
    db.prepare("INSERT INTO feature_engines (feature, selection_json, updated_at) VALUES ('cards', ?, 1)").run(
      JSON.stringify({ provider: "antigravity", model: "gemini-3.8-flash", effort: "low", auto: true }),
    );
    // What `agy models` lists for that account today, then what CLI Funnel adds from its bundled file.
    const live = ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-pro-orchestrator", "claude-opus-5-5"];
    const fromFile = ["gemini-4-argon", "gemini-3.8-flash", "claude-sonnet-4-6"];
    const listing = (sources: "live" | "file only") => [
      ...(sources === "live" ? live : []).map((id) => ({ id, name: id, efforts, source: "cli" })),
      ...fromFile.map((id) => ({ id, name: id, efforts, source: "manifest" })),
    ];
    const agyOnly = (sources: "live" | "file only") =>
      ({
        overview: async () => [
          {
            id: "antigravity",
            displayName: "Antigravity",
            installation: { installed: true },
            auth: { loggedIn: true },
            capabilities: { effort: true, fast: false, access: ["none"] },
          },
        ],
        models: async () => listing(sources),
      }) as unknown as ReturnType<typeof getFunnel>;
    const original = vi.mocked(getFunnel).getMockImplementation();
    try {
      vi.mocked(getFunnel).mockImplementation(() => agyOnly("live"));
      const { features } = await handlers.autoConfigure({});
      expect(features.cards).toMatchObject({ provider: "antigravity", model: "gemini-4-hydrogen", auto: true });
      expect(selectionFor(db, "cards").model).toBe("gemini-4-hydrogen");
      const models = Object.values(features).map((row) => row.model);
      expect(models).not.toContain("gemini-3.8-flash");
      expect(models).not.toContain("gemini-4-argon");
      // When `agy models` gives nothing, the file's list is all there is, and it stays in use.
      vi.mocked(getFunnel).mockImplementation(() => agyOnly("file only"));
      const fallback = await handlers.autoConfigure({});
      expect(fallback.features.cards).toMatchObject({ model: "gemini-3.8-flash" });
    } finally {
      if (original) vi.mocked(getFunnel).mockImplementation(original);
      rememberReady([]);
    }
    db.close();
  });

  it("keeps the current choices when a ready engine cannot list its models", async () => {
    const db = openDatabase(":memory:");
    const handlers = engineHandlers(db, () => undefined);
    await withFunnel({ claude: true, codex: false }, () =>
      handlers.autoConfigure({}),
    );
    const before = handlers.features();
    await withFunnel(
      { claude: true, codex: false },
      () => handlers.autoConfigure({}),
      "offline",
    );
    expect(handlers.features()).toEqual(before);
    // A reset in the same state keeps them too, rather than leaving every feature without an engine.
    await withFunnel(
      { claude: true, codex: false },
      () => handlers.autoConfigure({ reset: true }),
      "offline",
    );
    expect(handlers.features()).toEqual(before);
    db.close();
  });

  it("recomputes in the background when the engine set changes", async () => {
    const db = openDatabase(":memory:");
    let notified = 0;
    const handlers = engineHandlers(db, () => undefined, {
      auto: true,
      onAuto: () => {
        notified += 1;
      },
    });
    await withFunnel({ claude: true, codex: false }, async () => {
      await handlers.overview();
      await vi.waitFor(() =>
        expect(handlers.features().chat).toMatchObject({
          provider: "claude",
          auto: true,
        }),
      );
      // An open engines screen hears about it, so it never shows the old choices.
      await vi.waitFor(() => expect(notified).toBe(1));
      await handlers.autoConfigure({});
      await vi.waitFor(() => expect(notified).toBe(2));
    });
    db.close();
  });
});

describe("the roles a tool's row names", () => {
  type Features = Awaited<ReturnType<ReturnType<typeof engineHandlers>["autoConfigure"]>>["features"];
  /** Every task the plan gave to this tool runs on the model the row names for the task's role on that tool. */
  function agree(handlers: ReturnType<typeof engineHandlers>, features: Features) {
    for (const provider of ["claude", "codex"]) {
      const { roles, tasks, known } = handlers.roles({ provider });
      expect(known, provider).toBe(true);
      for (const [feature, row] of Object.entries(features))
        if (row.provider === provider) expect(row.model, `${provider} ${feature}`).toBe(roles[(tasks as Record<string, "fast" | "mid" | "strong">)[feature]!]);
    }
  }

  it("come from the catalog the plan was made with, so the row says what the planner runs", async () => {
    const db = openDatabase(":memory:");
    const handlers = engineHandlers(db, () => undefined);
    const { features } = await withFunnel({ claude: true, codex: true }, () => handlers.autoConfigure({}));
    agree(handlers, features);
    db.close();
  });

  it("leave out a refused model, as the planner does", async () => {
    const db = openDatabase(":memory:");
    const handlers = engineHandlers(db, () => undefined);
    await withFunnel({ claude: true, codex: true }, () => handlers.autoConfigure({}));
    // Opus is refused: the strong role steps to the next model the plan holds.
    benchModel("claude", "claude-opus-5-5");
    try {
      const { features } = await withFunnel({ claude: true, codex: true }, () => handlers.autoConfigure({}));
      const { roles } = handlers.roles({ provider: "claude" });
      expect(roles.strong).toBe("claude-sonnet-5");
      agree(handlers, features);
    } finally {
      clearBench();
    }
    db.close();
  });

  it("name the file's preferred models for a tool the planner does not hold, and flag that they are a guess", async () => {
    const db = openDatabase(":memory:");
    const handlers = engineHandlers(db, () => undefined);
    // Nothing is planned yet: the row has no catalog to name models from, whatever a listing read earlier held.
    rememberReady([]);
    const before = handlers.roles({ provider: "claude" });
    expect(before.known).toBe(false);
    expect(before.roles).toEqual({ fast: "claude-haiku-5-5", mid: "claude-sonnet-5-5", strong: "claude-opus-5-5" });
    const { features } = await withFunnel({ claude: true, codex: true }, () => handlers.autoConfigure({}));
    agree(handlers, features);
    db.close();
  });
});
