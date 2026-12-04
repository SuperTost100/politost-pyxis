import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { IpcError } from "../../shared/ipc";
import { openDatabase } from "../db/connection";
import { createRunner } from "../jobs/runner";
import { withUsageScope } from "../engine/usage";
import { tempDir } from "../test-temp";
import {
  APP_LOG_MAX,
  APP_LOG_NAMES,
  appEvent,
  argsShape,
  errorCode,
  flushAppLog,
  logChatTurn,
  logRequestError,
  logToolEnd,
  setAppLogRoot,
} from "./events";
import { flushDebugLog, setDebugLogRoot, setDebugOn, startCall } from "./log";
import { setRedact } from "./mask";
import { askTurn } from "../chat/turn";
import type { EngineResult } from "../engine/funnel";
import { rememberReady } from "../engine/selection";
import { chatToolList } from "../tools/registry";
import { setTools, stopToolServer } from "../tools/server";
import { isSolverCall, SOLVER_TOOL } from "../tools/solver";

beforeAll(async () => {
  const { redact } = await import("../engine/funnel");
  setRedact(redact);
});

afterEach(() => {
  setAppLogRoot("");
  setDebugLogRoot("");
  setDebugOn(false);
});

function lines(dir: string, name = "app.log"): Array<Record<string, unknown>> {
  const file = join(dir, name);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("app log", () => {
  it("rotates at its size cap and keeps only three files", async () => {
    const dir = tempDir("pyxis-applog-");
    setAppLogRoot(dir);
    // Long lines keep the test quick: ten strings at the 300 characters a string keeps make a line of over 3 KB.
    const filler = Object.fromEntries(Array.from({ length: 10 }, (_, n) => [`f${n}`, "x".repeat(300)]));
    // Enough lines for 4.5 MB, more than four full files.
    const count = Math.ceil((APP_LOG_MAX * 4.5) / 3000);
    for (let i = 0; i < count; i++) appEvent("test.line", { i, ...filler });
    await flushAppLog();
    const names = readdirSync(dir).sort();
    expect(names).toEqual([...APP_LOG_NAMES].sort());
    for (const name of names) expect(readFileSync(join(dir, name)).length).toBeLessThanOrEqual(APP_LOG_MAX);
    // The newest line is in app.log, older ones moved down, and the oldest file was deleted with the first lines.
    const newest = lines(dir).at(-1)!;
    expect(newest.i).toBe(count - 1);
    expect(Number(lines(dir, "app.2.log")[0]!.i)).toBeLessThan(Number(lines(dir, "app.1.log")[0]!.i));
    expect(Number(lines(dir, "app.2.log")[0]!.i)).toBeGreaterThan(0);
  });

  it("makes its folder again when it is deleted under the app", async () => {
    const dir = join(tempDir("pyxis-applog-"), "logs");
    setAppLogRoot(dir);
    appEvent("first");
    await flushAppLog();
    rmSync(dir, { recursive: true });
    appEvent("again");
    await flushAppLog();
    expect(lines(dir)).toMatchObject([{ event: "again" }]);
    expect(lines(dir)[0]).not.toHaveProperty("dropped");
  });

  it("counts a line it could not write in the next one it can", async () => {
    const dir = tempDir("pyxis-applog-");
    // A file where the folder should be: the first write fails.
    const blocked = join(dir, "logs");
    writeFileSync(blocked, "");
    setAppLogRoot(blocked);
    appEvent("lost");
    await flushAppLog();
    setAppLogRoot(join(dir, "other"));
    appEvent("kept");
    await flushAppLog();
    expect(lines(join(dir, "other"))).toMatchObject([{ event: "kept", dropped: 1 }]);
  });

  it("masks and cuts error messages and keeps them on one line", async () => {
    const dir = tempDir("pyxis-applog-");
    setAppLogRoot(dir);
    appEvent("ui.error", { message: `failed for anna@example.com with key sk-ant-abcdefghijklmnopqrst\n${"y".repeat(1000)}` });
    await flushAppLog();
    const [line] = lines(dir);
    expect(String(line!.message)).not.toContain("anna@example.com");
    expect(String(line!.message)).not.toContain("abcdefghijklmnopqrst");
    expect(String(line!.message).length).toBeLessThanOrEqual(301);
  });

  it("logs a chat turn with its engine and outcome but not its question or reply", async () => {
    const dir = tempDir("pyxis-applog-");
    setAppLogRoot(dir);
    await logChatTurn("ask", "c-1", async () =>
      withUsageScope({ chatId: "c-1", kind: "chat" }, async () => {
        startCall(undefined, { provider: "claude", model: "sonnet", effort: "high", access: "subscription", prompt: "Che cos'è un integrale?" });
        return { chatId: "c-1", message: { provider: "claude", modelId: "sonnet", body: "Un integrale è..." } };
      }),
    );
    await expect(
      logChatTurn("regenerate", "c-1", async () => {
        throw Object.assign(new Error("401 Unauthorized"), { name: "FunnelError" });
      }),
    ).rejects.toThrow("401");
    await flushAppLog();
    const text = readFileSync(join(dir, "app.log"), "utf8");
    expect(text).not.toContain("integrale");
    expect(lines(dir)).toMatchObject([
      { event: "chat.turn", kind: "ask", chat: "c-1", provider: "claude", model: "sonnet", effort: "high", outcome: "answered" },
      { event: "chat.turn", kind: "regenerate", chat: "c-1", outcome: "failed", code: "FunnelError", messageLength: 16 },
    ]);
    // An error message can quote the model's reply or a file name, so only its length is kept.
    expect(text).not.toContain("401 Unauthorized");
  });

  it("keeps an error's code and the length of its detail, never the detail, which can hold the model's reply", async () => {
    const dir = tempDir("pyxis-applog-");
    setAppLogRoot(dir);
    const reply = "Il teorema di Rolle afferma che una funzione continua";
    logRequestError("maps.edit", new IpcError("invalid-output", "errors.invalidOutput", {}, reply));
    logRequestError("chats.ask", new Error(`ENOENT: no such file, open '/x/Appunti di Rolle.pdf'`));
    await expect(
      logChatTurn("ask", "c-9", async () => {
        throw new IpcError("invalid-output", "errors.invalidOutput", {}, reply);
      }),
    ).rejects.toThrow();
    await flushAppLog();
    const text = readFileSync(join(dir, "app.log"), "utf8");
    expect(text).not.toContain("Rolle");
    expect(lines(dir)).toMatchObject([
      { event: "ui.error", request: "maps.edit", code: "invalid-output", key: "errors.invalidOutput", detailLength: reply.length },
      { event: "ui.error", request: "chats.ask", code: "internal", key: "errors.internal" },
      { event: "chat.turn", chat: "c-9", outcome: "failed", code: "invalid-output", key: "errors.invalidOutput", messageLength: reply.length },
    ]);
  });

  it("logs a stopped reply and one cut short by an engine failure as such, not as answered", async () => {
    const dir = tempDir("pyxis-applog-");
    setAppLogRoot(dir);
    const message = (fields: { stopped: boolean; error: string | null }) => ({ provider: "claude", modelId: "sonnet", ...fields });
    await logChatTurn("ask", "c-5", async () => ({ chatId: "c-5", message: message({ stopped: true, error: null }) }));
    await logChatTurn("ask", "c-5", async () => ({ chatId: "c-5", message: message({ stopped: false, error: "engines.errors.cli-failed" }) }));
    await logChatTurn("ask", "c-5", async () => ({ chatId: "c-5", message: message({ stopped: false, error: null }) }));
    await flushAppLog();
    expect(lines(dir).map((line) => [line.outcome, line.key])).toEqual([
      ["stopped", undefined],
      ["failed", "engines.errors.cli-failed"],
      ["answered", undefined],
    ]);
  });

  it("logs a tool call by name and the shape of its arguments, never their values", async () => {
    const dir = tempDir("pyxis-applog-");
    setAppLogRoot(dir);
    const keys = new Set(["topic", "cards", "strict", "n", "at"]);
    expect(argsShape({ topic: "Derivate parziali", cards: [1, 2, 3], strict: true, n: 4, at: null }, keys)).toBe("topic:s17,cards:a3,strict:b,n:n,at:null");
    logToolEnd("c-1", { tool: "make_cards", args: { topic: "Derivate parziali" }, keys, started: Date.now(), outcome: "declined", reason: "call-cap", text: "Nothing was done" });
    await flushAppLog();
    expect(readFileSync(join(dir, "app.log"), "utf8")).not.toContain("Derivate");
    expect(lines(dir)).toMatchObject([{ event: "chat.tool", chat: "c-1", tool: "make_cards", args: "topic:s17", outcome: "declined", reason: "call-cap" }]);
  });

  it("names only the argument keys the tool declares, and counts the others, so a word of the student's text never shows", async () => {
    const dir = tempDir("pyxis-applog-");
    setAppLogRoot(dir);
    const declared = new Set(["topic", "cards"]);
    expect(argsShape({ topic: "x", Rolle: 1, teorema_di_Lagrange: "y" }, declared)).toBe("topic:s1,?:2");
    // A refused call of a tool Pyxis does not know names no key at all.
    logToolEnd("c-1", { tool: "make_cards", args: { Rolle: "Teorema di Rolle", cards: [1] }, keys: declared, started: Date.now(), outcome: "declined", reason: "invalid-arguments", text: "x" });
    logToolEnd("c-1", { tool: "nonexistent", args: { Rolle: 1 }, started: Date.now(), outcome: "declined", reason: "not-offered", text: "x" });
    await flushAppLog();
    expect(readFileSync(join(dir, "app.log"), "utf8")).not.toContain("Rolle");
    expect(lines(dir)).toMatchObject([{ args: "cards:a1,?:1" }, { args: "?:1" }]);
  });

  it("keeps a job error's first word only when it is one of the app's codes, and the length otherwise", () => {
    expect(errorCode("not-logged-in [codex]: 401 Unauthorized")).toBe("not-logged-in");
    expect(errorCode("reextract-no-text")).toBe("reextract-no-text");
    expect(errorCode("ocr-data-offline")).toBe("ocr-data-offline");
    expect(errorCode("lesson-part-invalid")).toBe("lesson-part-invalid");
    // The first word of a message that is not a code can be the student's text.
    for (const message of ["Rolle: document unavailable", "teorema-di-rolle: non trovato", "quota of Rolle"]) expect(errorCode(message), message).toBe("error");
    expect(errorCode(null)).toBeUndefined();
  });

  it("names the provider and model a tool's own call ran on, as ids only", async () => {
    const dir = tempDir("pyxis-applog-");
    setAppLogRoot(dir);
    logToolEnd("c-1", { tool: "ask_stronger_model", args: {}, started: Date.now(), outcome: "made", text: "x", engine: { provider: "antigravity", model: "gemini-4-neon" } });
    // Anything that is not an id stays out of the line.
    logToolEnd("c-1", { tool: "ask_stronger_model", args: {}, started: Date.now(), outcome: "made", text: "x", engine: { provider: "codex", model: "a model\nwith Giulia's notes" } });
    await flushAppLog();
    expect(lines(dir)).toMatchObject([
      { tool: "ask_stronger_model", provider: "antigravity", model: "gemini-4-neon" },
      { tool: "ask_stronger_model", provider: "codex" },
    ]);
    expect(lines(dir)[1]).not.toHaveProperty("model");
    expect(readFileSync(join(dir, "app.log"), "utf8")).not.toContain("Giulia");
  });

  it("records which stronger model answered a hard exercise in a chat turn", async () => {
    const dir = tempDir("pyxis-applog-");
    setAppLogRoot(dir);
    const db = openDatabase(":memory:");
    db.prepare("INSERT INTO feature_engines (feature, selection_json, updated_at) VALUES ('default', ?, 1)").run(
      JSON.stringify({ provider: "claude", model: "claude-sonnet-5-5" }),
    );
    db.prepare("INSERT INTO subjects (id, name, created_at) VALUES ('an', 'Analisi 2', 1)").run();
    const efforts = ["low", "medium", "high"].map((id) => ({ id }));
    rememberReady([{ id: "claude", kind: "cli", effort: true, models: ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"].map((id) => ({ id, efforts })) }]);
    setTools(chatToolList(db, false));
    try {
      await askTurn(db, {
        text: "Calcola l'integrale doppio di x^2+y^2 sulla corona 1 <= r <= 2.",
        subject: "Analisi 2",
        run: async (input): Promise<EngineResult> => {
          if (isSolverCall(input.system))
            return { text: "Risultato: 15π/2.", model: "claude-opus-5-5", provider: "claude", inputTokens: 1 };
          await fetch(input.tools!.url, {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${input.tools!.token}` },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: SOLVER_TOOL, arguments: { exercise: "Integrale doppio di x^2+y^2 sulla corona.", request: "La soluzione." } },
            }),
          });
          return { text: "Il risultato è 15π/2.", model: "claude-sonnet-5-5", provider: "claude", inputTokens: 1 };
        },
      });
      await flushAppLog();
      expect(lines(dir).filter((line) => line.event === "chat.tool")).toMatchObject([
        { tool: SOLVER_TOOL, outcome: "made", provider: "claude", model: "claude-opus-5-5" },
      ]);
      expect(readFileSync(join(dir, "app.log"), "utf8")).not.toContain("Integrale");
    } finally {
      await stopToolServer();
      rememberReady([]);
      db.close();
    }
  });
});

describe("detailed logs", () => {
  it("writes nothing detailed while debug mode is off", async () => {
    const dir = tempDir("pyxis-detail-");
    setDebugLogRoot(dir);
    setAppLogRoot(dir);
    setDebugOn(false);
    withUsageScope({ chatId: "c-2", kind: "chat" }, () => {
      const call = startCall(undefined, { provider: "claude", model: "sonnet", access: "subscription", prompt: "La mia domanda" });
      expect(call).toBeNull();
    });
    withUsageScope({ jobId: "j-2", kind: "lesson" }, () => startCall(undefined, { provider: "claude", model: "sonnet", access: "subscription", prompt: "x" }));
    logToolEnd("c-2", { tool: "make_cards", args: { topic: "Limiti" }, started: Date.now(), outcome: "made", text: "Saved" });
    await flushDebugLog();
    await flushAppLog();
    expect(readdirSync(dir)).toEqual(["app.log"]);
    expect(readFileSync(join(dir, "app.log"), "utf8")).not.toContain("Limiti");
  });

  it("writes a chat's calls and tool calls to the chat's file while debug mode is on", async () => {
    const dir = tempDir("pyxis-detail-");
    setDebugLogRoot(dir);
    setDebugOn(true);
    withUsageScope({ chatId: "c-3", kind: "chat" }, () => {
      startCall(undefined, { provider: "claude", model: "sonnet", access: "subscription", prompt: "Spiegami i limiti" })?.end({ text: "Un limite..." });
    });
    logToolEnd("c-3", { tool: "make_cards", args: { topic: "Limiti" }, started: Date.now(), outcome: "made", text: "Saved 3 cards" });
    await flushDebugLog();
    const kinds = lines(join(dir, "chats"), "c-3.jsonl").map((line) => line.type);
    expect(kinds).toEqual(["call", "end", "tool"]);
    expect(lines(join(dir, "chats"), "c-3.jsonl")[2]).toMatchObject({ tool: "make_cards", args: { topic: "Limiti" } });
  });
});

describe("job attempts", () => {
  it("keeps a failed first attempt in both logs after a retry under the same id succeeds", async () => {
    const root = tempDir("pyxis-attempt-");
    const logs = join(root, "logs");
    mkdirSync(logs);
    setAppLogRoot(logs);
    setDebugLogRoot(logs);
    setDebugOn(true);
    const db = openDatabase(join(root, "pyxis.db"));
    try {
      const runner = createRunner(db, () => {});
      let calls = 0;
      runner.register("flaky", {
        jobClass: "local",
        steps: [
          {
            name: "run",
            label: "run",
            run: async () => {
              calls += 1;
              startCall(undefined, { provider: "codex", model: "gpt-5", access: "subscription", prompt: "p" })?.end({ text: "" });
              if (calls === 1) throw new Error("not-logged-in [codex]: 401 Unauthorized");
              return { ok: true };
            },
          },
        ],
      });
      const jobId = runner.start("flaky", {});
      const until = async (state: string) => {
        for (let i = 0; i < 200; i++) {
          const row = db.prepare("SELECT state FROM jobs WHERE id = ?").get(jobId) as { state: string };
          if (row.state === state) return;
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error(`job never reached ${state}`);
      };
      await until("failed");
      runner.retry(jobId);
      await until("succeeded");
      // The runner logs the attempt as its `finally` ends, after the state is written.
      await new Promise((resolve) => setTimeout(resolve, 20));
      await flushAppLog();
      await flushDebugLog();
      const attempts = lines(logs).filter((line) => line.event === "job.attempt");
      expect(attempts).toMatchObject([
        { job: jobId, kind: "flaky", attempt: 1, retry: 0, outcome: "failed", provider: "codex", model: "gpt-5", error: "not-logged-in", errorLength: "not-logged-in [codex]: 401 Unauthorized".length },
        { job: jobId, kind: "flaky", attempt: 2, retry: 1, outcome: "succeeded" },
      ]);
      expect(readFileSync(join(logs, "app.log"), "utf8")).not.toContain("Unauthorized");
      const detail = lines(join(logs, "jobs"), `${jobId}.jsonl`).filter((line) => line.type === "attempt");
      expect(detail).toMatchObject([
        // The detailed log, kept only in debug mode, has the whole error.
        { attempt: 1, outcome: "failed", error: "not-logged-in [codex]: 401 Unauthorized" },
        { attempt: 2, outcome: "succeeded" },
      ]);
    } finally {
      db.close();
    }
  });
});
