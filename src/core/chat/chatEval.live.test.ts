import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../db/connection";
import {
  acknowledgeProviders,
  closeFunnel,
  configureDisclosure,
  runTurn,
  setScratch,
  type EngineResult,
  type TurnInput,
} from "../engine/funnel";
import { translateEngineError } from "../engine/errors";
import { systemPrompt } from "../engine/prompts";
import { setFeatureOff } from "../engine/selection";
import { isFigureFixCall } from "../engine/recorded-plan";
import type { FigureRunner } from "../math/figures";
import { sourceImports } from "../sources/test-import";
import { tempDir } from "../test-temp";
import { chatToolList } from "../tools/registry";
import { setTools, stopToolServer } from "../tools/server";
import { isSolverCall } from "../tools/solver";
import { askTurn, readChat, settleChecks } from "./turn";

/**
 * Runs scripted student conversations through the real chat turn (`askTurn`), for measuring the tutor's answers outside the
 * app. It spends subscription usage, so it runs only with PYXIS_LIVE_CHAT_EVAL=1:
 *
 *   PYXIS_LIVE_CHAT_EVAL=1 PYXIS_EVAL_CASES=<cases.json> PYXIS_EVAL_MATERIALS=<folder of materials> \
 *   PYXIS_EVAL_ENGINE=claude/claude-sonnet-5-5/medium PYXIS_EVAL_OUT=<folder> \
 *   npm test -- src/core/chat/chatEval.live.test.ts
 *
 * cases.json is a list of `{ id, material, turns: [question, ...] }`; each material folder holds source.md and meta.json.
 * Every case gets a new database with its chapter imported as a Markdown source, and one chat limited to that source, so
 * later turns continue the chat's session as in the app. The student's content language is the chapter's. A case with
 * `material: null` and a `language` asks its questions with an empty Library. The app's
 * chat tools are offered, the stronger model included (PYXIS_EVAL_SOLVER, provider/model/effort, or "off"). Figures are
 * offered for every kind and drawn by a stub, as in the lesson evaluation.
 *
 * Each case writes <out>/<id>.json with every turn's reply and its calls (kind, time, time to the first streamed text,
 * tokens). A case whose file exists is skipped, so a stopped run goes on where it was. PYXIS_EVAL_ONLY limits the run to
 * a comma-separated list of case ids. A usage or quota limit stops the run, prints `stopped`
 * and writes no file for the case it hit, so the next run asks that case again.
 */
const live = process.env["PYXIS_LIVE_CHAT_EVAL"] === "1";

type Case = { id: string; turns: string[] } & ({ material: string } | { material: null; language: Meta["language"] });
type Meta = { id: string; title: string; subject: string; language: "it" | "en" };

type CallRecord = {
  kind: "tutor" | "checks" | "solve" | "figure";
  ms: number;
  firstDeltaMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  model: string | null;
  continued: boolean | null;
  error: string | null;
};

const isLimit = (text: string, limit: unknown) =>
  Boolean(limit) || translateEngineError(new Error(text)).code === "quota";

function callKind(input: TurnInput): CallRecord["kind"] {
  if (isSolverCall(input.system)) return "solve";
  if (input.system === systemPrompt("chat.checks")) return "checks";
  return isFigureFixCall(input.system) ? "figure" : "tutor";
}

/** Wraps the engine call so each call's time, first streamed text and tokens are kept. */
function recorder() {
  const state = { calls: [] as CallRecord[], limit: null as unknown };
  const run = (async (input: TurnInput) => {
    const started = Date.now();
    let firstDeltaMs: number | null = null;
    const record = (result: EngineResult | null, error: string | null): CallRecord => ({
      kind: callKind(input),
      ms: Date.now() - started,
      firstDeltaMs,
      inputTokens: result?.inputTokens ?? null,
      outputTokens: result?.outputTokens ?? null,
      cacheReadTokens: result?.cacheReadTokens ?? null,
      cacheWriteTokens: result?.cacheWriteTokens ?? null,
      model: result?.model ?? null,
      continued: result?.continued ?? null,
      error,
    });
    try {
      const result = await runTurn({
        ...input,
        onDelta: (text: string) => {
          firstDeltaMs ??= Date.now() - started;
          input.onDelta?.(text);
        },
      });
      state.calls.push(record(result, null));
      return result;
    } catch (err) {
      const text = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      state.calls.push(record(null, text.slice(0, 1000)));
      if (err && typeof err === "object" && "limit" in err && err.limit) state.limit = err.limit;
      throw err;
    }
  }) as typeof runTurn;
  return { state, run };
}

const PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const stubFigures: FigureRunner = async () => ({ stdout: "", stderr: "", images: [PNG], timedOut: false, truncated: false });

const sum = (calls: CallRecord[], key: "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "ms") =>
  calls.reduce((total, call) => total + (call[key] ?? 0), 0);

describe.skipIf(!live)("chat evaluation, live", () => {
  it("answers every scripted conversation and records every call", { timeout: 6 * 60 * 60_000 }, async () => {
    const casesPath = process.env["PYXIS_EVAL_CASES"]!;
    const materials = process.env["PYXIS_EVAL_MATERIALS"]!;
    const out = process.env["PYXIS_EVAL_OUT"]!;
    const engine = process.env["PYXIS_EVAL_ENGINE"]!;
    if (!casesPath || !materials || !out || !engine)
      throw new Error("PYXIS_EVAL_CASES, PYXIS_EVAL_MATERIALS, PYXIS_EVAL_ENGINE and PYXIS_EVAL_OUT are required");
    const [provider, model, effort] = engine.split("/");
    if (!provider || !model) throw new Error("PYXIS_EVAL_ENGINE is provider/model/effort");
    // The stronger model is always one of the tool that answers the chat, so only Claude has a default here.
    const solver = process.env["PYXIS_EVAL_SOLVER"] ?? (provider === "claude" ? "claude/claude-opus-5-5/high" : "off");
    const only = (process.env["PYXIS_EVAL_ONLY"] ?? "").split(",").filter(Boolean);
    const cases = (JSON.parse(readFileSync(casesPath, "utf8")) as Case[]).filter(
      (item) => only.length === 0 || only.includes(item.id),
    );
    mkdirSync(out, { recursive: true });
    setScratch(tempDir("pyxis-chat-eval-scratch-"));
    const failed: string[] = [];
    let stopped = false;

    try {
      for (const item of cases) {
        const file = join(out, `${item.id}.json`);
        // A case that failed in an earlier run is asked again.
        if (stopped || (existsSync(file) && !(JSON.parse(readFileSync(file, "utf8")) as { error: string | null }).error)) continue;
        const chapter =
          item.material === null
            ? null
            : {
                meta: JSON.parse(readFileSync(join(materials, item.material, "meta.json"), "utf8")) as Meta,
                source: readFileSync(join(materials, item.material, "source.md"), "utf8"),
              };
        const db = openDatabase(":memory:");
        try {
          const pin = (feature: string, selection: Record<string, unknown>) =>
            db
              .prepare("INSERT INTO feature_engines (feature, selection_json, updated_at) VALUES (?, ?, 1)")
              .run(feature, JSON.stringify(selection));
          const chat = { provider, model, ...(effort ? { effort } : {}) };
          for (const feature of ["default", "chat"]) pin(feature, chat);
          if (solver === "off") setFeatureOff(db, "solve", true);
          else {
            const [sp, sm, se] = solver.split("/");
            pin("solve", { provider: sp, model: sm, ...(se ? { effort: se } : {}), auto: true });
          }
          db.prepare(
            "INSERT INTO profile (id, education_level, content_language, created_at, updated_at) VALUES ('me', 'university', ?, 1, 1)",
          ).run(item.material === null ? item.language : chapter!.meta.language);
          configureDisclosure(db);
          acknowledgeProviders([provider]);
          setTools(chatToolList(db, false));
          const sourceIds: string[] = [];
          if (chapter) {
            const workspace = sourceImports(db, tempDir("pyxis-chat-eval-workspace-"));
            sourceIds.push((await workspace.data(new TextEncoder().encode(chapter.source), ".md", chapter.meta.title)).sourceId);
          }

          const rec = recorder();
          let chatId: string | undefined;
          const turns = [];
          let error: string | null = null;
          for (const question of item.turns) {
            const before = rec.state.calls.length;
            const started = Date.now();
            let firstVisibleMs: number | null = null;
            try {
              const result = await askTurn(db, {
                ...(chatId ? { chatId } : {}),
                text: question,
                ...(sourceIds.length ? { sourceIds } : {}),
                run: rec.run,
                python: stubFigures,
                onDelta: (text) => {
                  if (text.trim()) firstVisibleMs ??= Date.now() - started;
                },
              });
              chatId = result.chatId;
              if (!result.message || result.message.stopped) throw new Error("the turn ended without a whole reply");
              const replyMs = Date.now() - started;
              // The math check runs after the reply is saved; it is waited for here so its call counts with this turn.
              await settleChecks();
              const calls = rec.state.calls.slice(before);
              // The stronger model and the math check keep their failures to themselves, and a quota one ends the run.
              if (isLimit(calls.map((call) => call.error ?? "").join(" "), rec.state.limit)) throw new Error("usage limit in a helper call");
              const stored = readChat(db, chatId).at(-1);
              turns.push({
                question,
                reply: stored?.body ?? result.message?.body ?? "",
                followups: stored?.followups ?? [],
                checks: stored?.checks ?? [],
                cited: stored?.citations.length ?? 0,
                grounding: stored?.grounding ?? null,
                tools: Object.values(stored?.tools ?? {}).map((tool) => tool.tool),
                replyMs,
                firstVisibleMs,
                calls,
              });
            } catch (err) {
              error = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
              const calls = rec.state.calls.slice(before);
              turns.push({ question, reply: null, error, calls });
              if (isLimit(`${error} ${calls.map((call) => call.error).join(" ")}`, rec.state.limit)) stopped = true;
              break;
            }
          }
          const calls = rec.state.calls;
          const totals = {
            turns: turns.length,
            calls: calls.length,
            ms: sum(calls, "ms"),
            inputTokens: sum(calls, "inputTokens"),
            outputTokens: sum(calls, "outputTokens"),
            cacheReadTokens: sum(calls, "cacheReadTokens"),
            cacheWriteTokens: sum(calls, "cacheWriteTokens"),
            firstVisibleMs: turns.reduce((total, turn) => total + ("firstVisibleMs" in turn ? (turn.firstVisibleMs ?? 0) : 0), 0),
          };
          // A run stopped by a quota leaves no file, so the next run asks this case again.
          if (!stopped)
            writeFileSync(
              file,
              JSON.stringify({ id: item.id, material: item.material, engine, solver, error, totals, turns, at: new Date().toISOString() }, null, 2),
            );
          if (error && !stopped) failed.push(`${item.id}: ${error}`);
          console.log(JSON.stringify({ id: item.id, ...totals, error, stopped }));
        } finally {
          await settleChecks();
          db.close();
        }
      }
    } finally {
      await stopToolServer();
      closeFunnel();
    }
    // The case files are written first, so a failed run can still be read. A quota stop leaves the test green; any other
    // failure of a turn fails it.
    expect(failed).toEqual([]);
  });
});
