import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ConceptGraph } from "../../shared/concept-map";
import { openDatabase } from "../db/connection";
import { acknowledgeProviders, closeFunnel, configureDisclosure, runTurn, setScratch, type TurnInput } from "../engine/funnel";
import { createRunner } from "../jobs/runner";
import { editMap, enqueueMaps, mapBuild, registerMapJobs } from "../maps/generate";
import { listMaps, readStoredMap, storeMap } from "../maps/store";
import { sourceImports } from "../sources/test-import";
import { tempDir } from "../test-temp";
import { createPlan } from "./create";
import { proposeModules, proposeTree } from "./guided";
import { enqueuePlan, planBuildState, registerPlanJobs } from "./jobs";

/**
 * Builds real maps and study plans the way the app does, for measuring their quality, tokens and time outside the app.
 * It spends subscription usage, so it runs only with PYXIS_LIVE_MAPS_PLANS=1:
 *
 *   PYXIS_LIVE_MAPS_PLANS=1 PYXIS_EVAL_CASES=<cases.json> PYXIS_EVAL_ENGINE=claude/claude-sonnet-5-5/medium \
 *   PYXIS_EVAL_OUT=<folder> npm test -- src/core/plans/mapsPlans.live.test.ts
 *
 * The cases are an array of `Case`. Each one is written to `<out>/<id>.json` with every call's time and tokens and the
 * raw request and reply, and a case whose file is there is skipped, so a stopped run goes on where it was. The cases
 * run one after the other, and the first one that fails stops the run.
 */
const live = process.env["PYXIS_LIVE_MAPS_PLANS"] === "1";

type Source = { title: string; path: string };
type Base = { id: string; title: string; subject: string; language: "it" | "en" };
type Case = Base &
  (
    | { kind: "map"; sources: Source[]; instruction?: string }
    /** `graph` is a file with the map to edit: `{ "graph": ConceptGraph }`, as a map case writes it. */
    | { kind: "edit"; graph: string; instruction: string }
    | { kind: "plan"; sources: Source[] }
    /** A plan without material: every second module proposed is marked as focus. */
    | { kind: "guided"; semesters: string[]; style: "read" | "practice" | "decide" }
  );

type Call = {
  start: string;
  effort: string | null;
  ms: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  error: string | null;
  system: string;
  prompt: string;
  reply: string | null;
};

function recorder() {
  const calls: Call[] = [];
  const run = (async (input: TurnInput) => {
    const started = Date.now();
    const call: Call = {
      start: (input.system ?? "").slice(0, 40),
      effort: input.selection.effort ?? null,
      ms: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      error: null,
      system: input.system ?? "",
      prompt: input.prompt,
      reply: null,
    };
    calls.push(call);
    try {
      const result = await runTurn(input);
      call.inputTokens = result.inputTokens ?? 0;
      call.outputTokens = result.outputTokens ?? 0;
      call.cacheReadTokens = result.cacheReadTokens ?? 0;
      call.cacheWriteTokens = result.cacheWriteTokens ?? 0;
      call.reply = result.text || JSON.stringify(result.structured ?? null);
      return result;
    } catch (err) {
      call.error = String(err).slice(0, 1000);
      throw err;
    } finally {
      call.ms = Date.now() - started;
    }
  }) as typeof runTurn;
  return { calls, run };
}

/** Waits for a build that a job runner carries on by itself. */
async function settled<T extends { state: string; error?: string | null }>(read: () => T | null): Promise<T> {
  for (;;) {
    const row = read();
    if (row && ["succeeded", "failed", "cancelled", "interrupted"].includes(row.state)) return row;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

async function runCase(entry: Case, engine: string, run: typeof runTurn): Promise<Record<string, unknown>> {
  const [provider, model, effort] = engine.split("/") as [string, string, string | undefined];
  const db = openDatabase(":memory:");
  try {
    db.prepare("INSERT INTO feature_engines (feature, selection_json, updated_at) VALUES ('default', ?, 1), ('plan', ?, 1), ('map', ?, 1)").run(
      ...Array<string>(3).fill(JSON.stringify({ provider, model, ...(effort ? { effort } : {}) })),
    );
    configureDisclosure(db);
    acknowledgeProviders([provider]);
    const runner = createRunner(db, () => {});
    if (entry.kind === "guided") {
      const about = { subject: entry.subject, semesters: entry.semesters, language: entry.language };
      const { modules } = await proposeModules(db, about, undefined, run);
      const chosen = modules.map((module, index) => ({ ...module, focus: index % 2 === 0 }));
      const { topics } = await proposeTree(db, { ...about, style: entry.style, modules: chosen }, undefined, run);
      return { modules: chosen, topics };
    }
    const imports = sourceImports(db, tempDir("pyxis-eval-workspace-"));
    const sourceIds: string[] = [];
    for (const source of entry.kind === "edit" ? [] : entry.sources)
      sourceIds.push((await imports.data(readFileSync(source.path), extname(source.path), source.title)).sourceId);
    const passages = db
      .prepare(
        `SELECT p.id, s.title AS source, p.section_path AS section, p.text FROM passages p
         JOIN sources s ON s.id = p.source_id ORDER BY p.created_at, p.id`,
      )
      .all() as Array<{ id: string; source: string; section: string | null; text: string }>;
    if (entry.kind === "plan") {
      registerPlanJobs(db, runner, run);
      const { planId } = enqueuePlan(db, runner, { title: entry.title, subject: entry.subject, language: entry.language, sourceIds });
      const build = await settled(() => planBuildState(db, planId));
      if (build.state !== "succeeded") throw new Error(`plan ${build.state}: ${build.error}`);
      const topics = db.prepare("SELECT id, title, tree_json FROM topics WHERE plan_id = ? ORDER BY position").all(planId) as Array<{
        id: string;
        title: string;
        tree_json: string;
      }>;
      const of = db.prepare("SELECT passage_id FROM topic_passages WHERE topic_id = ?").pluck();
      const item = db.prepare("SELECT body_json FROM items WHERE plan_id = ? AND kind = ?").pluck();
      return {
        topics: topics.map((topic) => ({ ...topic, tree: JSON.parse(topic.tree_json) as unknown, tree_json: undefined, passageIds: of.all(topic.id) })),
        intro: JSON.parse(item.get(planId, "intro") as string) as unknown,
        diagnostic: JSON.parse(item.get(planId, "diagnostic") as string) as unknown,
        passages,
      };
    }
    const { planId } = createPlan(db, {
      title: entry.subject,
      subject: entry.subject,
      sourceIds,
      language: entry.language,
      tree: [{ title: entry.title, summary: "", subtopics: [], passageIds: passages.map((row) => row.id) }],
    });
    const topicId = db.prepare("SELECT id FROM topics WHERE plan_id = ?").pluck().get(planId) as string;
    const scope = { planId, topicId };
    if (entry.kind === "edit") {
      const { graph } = JSON.parse(readFileSync(entry.graph, "utf8")) as { graph: ConceptGraph };
      storeMap(db, scope, { id: "eval-map", title: entry.title, passageIds: [], graph });
      const edited = await editMap(db, { ...scope, mapId: "eval-map", instruction: entry.instruction }, run);
      return { before: graph, graph: { ...edited, undo: null } };
    }
    registerMapJobs(db, runner, run);
    enqueueMaps(db, runner, scope, entry.instruction);
    const build = await settled(() => mapBuild(db, scope));
    if (build.state !== "succeeded") throw new Error(`map ${build.state}: ${build.error}`);
    const mapId = build.mapId ?? listMaps(db, scope).at(-1)!.id;
    return { graph: readStoredMap(db, scope, mapId)!.graph, passages };
  } finally {
    db.close();
  }
}

describe.skipIf(!live)("maps and plans evaluation, live", () => {
  it("builds every case and records its calls", { timeout: 4 * 60 * 60_000 }, async () => {
    const out = process.env["PYXIS_EVAL_OUT"]!;
    const engine = process.env["PYXIS_EVAL_ENGINE"]!;
    const cases = JSON.parse(readFileSync(process.env["PYXIS_EVAL_CASES"]!, "utf8")) as Case[];
    mkdirSync(out, { recursive: true });
    setScratch(tempDir("pyxis-eval-scratch-"));
    try {
      for (const entry of cases) {
        const file = join(out, `${entry.id}.json`);
        if (existsSync(file)) continue;
        const { calls, run } = recorder();
        const started = Date.now();
        try {
          const result = await runCase(entry, engine, run);
          writeFileSync(file, JSON.stringify({ case: entry, engine, ms: Date.now() - started, calls, ...result }, null, 1));
        } catch (err) {
          writeFileSync(join(out, `${entry.id}.failed.json`), JSON.stringify({ case: entry, error: String(err), calls }, null, 1));
          throw err;
        }
      }
    } finally {
      closeFunnel();
    }
    for (const entry of cases) expect(existsSync(join(out, `${entry.id}.json`)), entry.id).toBe(true);
  });
});
