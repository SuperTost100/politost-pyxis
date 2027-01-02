import { mkdirSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../db/connection";
import { acknowledgeProviders, configureDisclosure, setScratch } from "../engine/funnel";
import { createRunner } from "../jobs/runner";
import { sourceImports } from "../sources/test-import";
import { tempDir } from "../test-temp";
import { prepareMaps, registerMapJobs, startChatMap } from "./generate";
import { readStoredMap } from "./store";

/**
 * Builds the map a chat starts (`startChatMap`) from one file several times on a signed-in CLI, to count what a map leaves
 * out. It spends subscription usage, so it runs only with PYXIS_LIVE_MAP_COVERAGE=1:
 *
 *   PYXIS_LIVE_MAP_COVERAGE=1 PYXIS_MAP_FILE=<chapter.pdf> PYXIS_MAP_TOPIC="Termodinamica dei gas" PYXIS_MAP_RUNS=5 \
 *   PYXIS_LIVE_ENGINE=claude/claude-sonnet-5-5 PYXIS_LIVE_OUT=<folder> npm test -- src/core/maps/mapCoverage.live.test.ts
 *
 * The folder gets `sent.json`, the passages as the model reads them, and `map-<n>.json`, each map's concepts with the
 * numbers of the passages they cite. Which sections have a concept is read from those: a PDF's passages name only a page.
 * PYXIS_MAP_LANGUAGE is the profile's content language, Italian when left out.
 */
const live = process.env["PYXIS_LIVE_MAP_COVERAGE"] === "1";

describe.skipIf(!live)("what a map of a chapter leaves out, live", () => {
  it("builds the same map several times", { timeout: 60 * 60_000 }, async () => {
    const file = process.env["PYXIS_MAP_FILE"]!;
    const topic = process.env["PYXIS_MAP_TOPIC"]!;
    const runs = Number(process.env["PYXIS_MAP_RUNS"] ?? 5);
    const out = process.env["PYXIS_LIVE_OUT"] ?? ".tmp/map-coverage";
    const [provider, model, effort] = (process.env["PYXIS_LIVE_ENGINE"] ?? "claude/claude-sonnet-5-5").split("/") as [string, string, string?];
    mkdirSync(out, { recursive: true });
    setScratch(tempDir("pyxis-live-scratch-"));
    const db = openDatabase(":memory:");
    const imports = sourceImports(db, tempDir("pyxis-live-map-"));
    await imports.file(file);
    db.prepare("INSERT INTO subjects (id, name, created_at) VALUES ('course', ?, 1)").run(basename(file, extname(file)));
    db.prepare("UPDATE sources SET subject_id = 'course'").run();
    db.prepare("INSERT INTO feature_engines (feature, selection_json, updated_at) VALUES ('default', ?, 1)").run(
      JSON.stringify({ provider, model, ...(effort ? { effort } : {}) }),
    );
    db.prepare("INSERT INTO profile (id, content_language, created_at, updated_at) VALUES ('me', ?, 1, 1)").run(process.env["PYXIS_MAP_LANGUAGE"] ?? "it");
    const sent = prepareMaps(db, { subjectId: "course" }, topic).parts[0]!.passages;
    writeFileSync(join(out, "sent.json"), JSON.stringify(sent.map(({ section, text }, index) => ({ passage: index + 1, section, text })), null, 2));
    if (runs === 0) return;
    configureDisclosure(db);
    acknowledgeProviders([provider]);
    const runner = createRunner(db, () => undefined);
    registerMapJobs(db, runner);
    const numbers = new Map(sent.map((passage, index) => [passage.id, index + 1]));
    const builds = Array.from({ length: runs }, () => startChatMap(db, runner, "course", topic));
    const states = () => db.prepare("SELECT state FROM jobs WHERE kind = 'map-build'").pluck().all() as string[];
    while (states().some((state) => state === "queued" || state === "running")) await new Promise((done) => setTimeout(done, 500));
    for (const [n, build] of builds.entries()) {
      const nodes = readStoredMap(db, { subjectId: "course" }, build.mapId)?.graph.nodes ?? [];
      writeFileSync(
        join(out, `map-${n + 1}.json`),
        JSON.stringify(nodes.map((node) => ({ label: node.label, passages: (node.sources ?? []).map((id) => numbers.get(id)) })), null, 2),
      );
    }
    // What the maps hold is read in the files. A build that failed measured nothing.
    expect(states()).toEqual(builds.map(() => "succeeded"));
    db.close();
  });
});
