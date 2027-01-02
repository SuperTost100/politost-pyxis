import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { Database } from "better-sqlite3";
import { openDatabase } from "../db/connection";
import { addFileGrants, attachRendererPort, bindRunner, bindSources } from "../ipc/server";
import { pickedFileGrant } from "../ipc/file-grants";
import { createRunner } from "../jobs/runner";
import { tempDir } from "../test-temp";

// The worker's part of a preview: the hash of the file, and no blur.
vi.mock("./worker-client", () => ({
  runSourceWorker: async (_name: string, input: { mode?: string; path: string }) =>
    input.mode === "quality"
      ? { sha: createHash("sha256").update(readFileSync(input.path)).digest("hex"), variance: null }
      : new Promise(() => {}),
}));

type Reply = { ok: boolean; value: any; error: { code: string; messageKey: string } };
type Lost = {
  id: string;
  later: boolean;
  sort: boolean;
  total: number;
  waiting: Array<{ id: string; file: string; name: string; bytes: number | null }>;
  added: Array<{ name: string; sourceId: string; reused: boolean }>;
  failed: Array<{ name: string; key: string }>;
};

/**
 * Core on a workspace, answering the window's requests as the app's does. `restart` is the next start on the same
 * database: a new core with no grants. The grants live in the server module, so files are picked in a folder of their own.
 */
function core() {
  const workspace = tempDir("pyxis-lost-ws-");
  const folder = realpathSync(tempDir("pyxis-lost-files-"));
  mkdirSync(join(workspace, "scratch"));
  const file = join(workspace, "pyxis.db");
  let db: Database;
  let settle: (reply: Reply) => void = () => {};
  let receive: (event: { data: unknown }) => void = () => {};
  const start = () => {
    db = openDatabase(file);
    const runner = createRunner(db, () => {});
    bindSources(db, workspace, runner);
    bindRunner(runner, false, db);
    attachRendererPort({
      on: (_event, listener) => {
        receive = listener;
      },
      postMessage: (message) => {
        if ((message as { kind: string }).kind === "res") settle(message as Reply);
      },
      start() {},
      close() {},
    });
  };
  start();
  // Before the folder goes: Windows cannot remove a database that is still open.
  onTestFinished(() => void db.close());
  const request = (name: string, input: unknown) =>
    new Promise<Reply>((resolve) => {
      settle = resolve;
      receive({ data: { kind: "req", name, input, id: name } });
    });
  return {
    request,
    folder,
    db: () => db,
    restart() {
      db.close();
      start();
    },
    write(name: string, text = `Appunti di ${name}. `.repeat(40)) {
      const path = join(folder, name);
      writeFileSync(path, text);
      return path;
    },
    /** Picks files as main's dialog does, and records their import. */
    async begin(paths: string[], batch: { id: string; folder?: string; sort?: boolean }): Promise<string[]> {
      addFileGrants(paths.map(pickedFileGrant));
      return (await request("sources.importBegin", { ...batch, paths })).value.files;
    },
    lost: async () => (await request("sources.lostImports", {})).value as Lost[],
    again: (id: string) => request("sources.importLost", { file: id }),
    titles: () =>
      db.prepare(`SELECT title FROM sources WHERE status != 'removed' AND library = 1 ORDER BY rowid`).pluck().all(),
  };
}

describe("files an import lost to a shutdown", () => {
  it("offers what was not read, adds it to the same request, and forgets the import with its last file", async () => {
    const app = core();
    const paths = ["slide.txt", "temi.txt", "appunti.txt"].map((name) => app.write(name));
    const ids = await app.begin(paths, { id: "b1", folder: "Fisica", sort: true });
    await app.request("sources.import", { path: paths[0], file: ids[0], sort: true, batch: { id: "b1", folder: "Fisica" } });
    app.restart();

    const [batch] = await app.lost();
    expect(batch).toMatchObject({ id: "b1", later: false, sort: true, total: 3, failed: [] });
    expect(batch!.added.map((file) => file.name)).toEqual(["slide.txt"]);
    expect(batch!.waiting).toEqual([
      { id: ids[1], file: ids[1], name: "temi.txt", bytes: statSync(paths[1]!).size },
      { id: ids[2], file: ids[2], name: "appunti.txt", bytes: statSync(paths[2]!).size },
    ]);

    const added = await app.again(ids[1]!);
    expect(added).toMatchObject({ ok: true, value: { existing: false } });
    // Same request in Attività, same folder name, and Pyxis still picks the subject.
    const row = app
      .db()
      .prepare(
        `SELECT json_extract(j.params_json, '$.batch') AS batch, s.subject_sort AS sort FROM sources s
         JOIN jobs j ON json_extract(j.params_json, '$.sourceId') = s.id WHERE s.id = ?`,
      )
      .get(added.value.sourceId) as { batch: string; sort: string };
    expect(JSON.parse(row.batch)).toEqual({ id: "b1", folder: "Fisica" });
    expect(row.sort).toBe("waiting");

    expect((await app.again(ids[2]!)).ok).toBe(true);
    expect(app.titles()).toEqual(["slide", "temi", "appunti"]);
    expect(await app.lost()).toEqual([]);
    // Asked again, a file that is settled adds nothing.
    expect(await app.again(ids[2]!)).toMatchObject({ ok: true, value: null });
    expect(app.titles()).toHaveLength(3);
  });

  it("does not offer a file the student has added again by hand", async () => {
    const app = core();
    const paths = ["slide.txt", "temi.txt"].map((name) => app.write(name));
    await app.begin(paths, { id: "b1" });
    app.restart();
    expect((await app.lost())[0]!.waiting).toHaveLength(2);

    const [again] = await app.begin([paths[0]!], { id: "b2" });
    await app.request("sources.import", { path: paths[0], file: again });
    expect((await app.lost()).map((batch) => [batch.id, batch.waiting.map((file) => file.name)])).toEqual([["b1", ["temi.txt"]]]);
    // The last one goes in the same way, and nothing is left to offer.
    const [last] = await app.begin([paths[1]!], { id: "b3" });
    await app.request("sources.import", { path: paths[1], file: last });
    expect(await app.lost()).toEqual([]);
  });

  it("names a file lost twice as one file, and ticks it off in both imports", async () => {
    const app = core();
    const paths = ["slide.txt", "temi.txt"].map((name) => app.write(name));
    await app.begin(paths, { id: "b1" });
    app.restart();
    const ids = await app.begin(paths, { id: "b2" });
    app.restart();
    const [first, second] = await app.lost();
    expect(first!.waiting.map((file) => file.file)).toEqual(second!.waiting.map((file) => file.file));
    expect(new Set(first!.waiting.map((file) => file.file)).size).toBe(2);
    await app.again(ids[0]!);
    expect((await app.lost()).map((batch) => batch.waiting.map((file) => file.name))).toEqual([["temi.txt"], ["temi.txt"]]);
    // One that can't be read isn't missing any more in either of them.
    await app.request("sources.importSettle", { file: ids[1], error: "sources.fileEmpty" });
    expect(await app.lost()).toEqual([]);
  });

  it("does not offer a file an earlier import on record brought in, unless it was saved again since", async () => {
    const app = core();
    const paths = ["slide.txt", "temi.txt", "appunti.txt"].map((name) => app.write(name));
    const ids = await app.begin(paths, { id: "b1" });
    const past = new Date(Date.now() - 60_000);
    utimesSync(paths[0]!, past, past);
    for (const index of [0, 1]) await app.request("sources.import", { path: paths[index], file: ids[index] });
    app.restart();
    const later = new Date(Date.now() + 60_000);
    utimesSync(paths[1]!, later, later);
    await app.begin(paths, { id: "b2" });
    app.restart();
    expect((await app.lost())[1]!.waiting.map((file) => file.name)).toEqual(["temi.txt", "appunti.txt"]);
  });

  it("still waits for a file whose source was given another file since, or is being given one", async () => {
    const app = core();
    const paths = ["slide.txt", "temi.txt", "appunti.txt", "limiti.txt"].map((name) => app.write(name));
    const ids = await app.begin(paths, { id: "b1" });
    const sources: string[] = [];
    for (const index of [0, 1, 2])
      sources.push((await app.request("sources.import", { path: paths[index], file: ids[index] })).value.sourceId);
    const version = app.db().prepare(`INSERT INTO source_documents (id, source_id, version, tree_json, created_at) VALUES (?, ?, ?, '{}', 1)`);
    const status = app.db().prepare(`UPDATE sources SET status = ? WHERE id = ?`);
    // The first was replaced, the second has its replacement read now, the third is as it was added.
    for (const [index, source] of sources.entries()) version.run(`v1-${index}`, source, 1);
    version.run("v2", sources[0], 2);
    status.run("ready", sources[0]);
    status.run("extracting", sources[1]);
    status.run("ready", sources[2]);
    await app.begin(paths, { id: "b2" });
    app.restart();
    expect((await app.lost())[1]!.waiting.map((file) => file.name)).toEqual(["slide.txt", "temi.txt", "limiti.txt"]);
  });

  it("tells a file the import brought in from one that was in the Library before it", async () => {
    const app = core();
    const [old, fresh, last] = ["vecchio.txt", "nuovo.txt", "ultimo.txt"].map((name) => app.write(name));
    addFileGrants([pickedFileGrant(old!)]);
    const before = (await app.request("sources.import", { path: old })).value.sourceId;
    app.db().prepare("UPDATE sources SET created_at = created_at - 1000 WHERE id = ?").run(before);
    const ids = await app.begin([old!, fresh!, last!], { id: "b1", sort: true });
    await app.request("sources.importSettle", { file: ids[0], sourceId: before });
    await app.request("sources.import", { path: fresh, file: ids[1], sort: true });
    app.restart();

    expect((await app.lost())[0]!.added.map((file) => [file.name, file.reused])).toEqual([
      ["vecchio.txt", true],
      ["nuovo.txt", false],
    ]);
  });

  it("reads a file only by its record: a path the student did not pick is never written there", async () => {
    const app = core();
    const picked = app.write("scelto.txt");
    const secret = app.write("segreto.txt");
    addFileGrants([pickedFileGrant(picked)]);
    const begun = await app.request("sources.importBegin", { id: "b1", paths: [secret, picked] });
    expect(begun.value.files[0]).toBeNull();
    expect((await app.lost())[0]!.waiting.map((file) => file.name)).toEqual(["scelto.txt"]);
    // The request has no way to name a path, and an id that is not on record is nothing.
    expect(await app.again(secret)).toMatchObject({ ok: true, value: null });
    expect((await app.request("sources.importLost", { path: secret })).ok).toBe(false);
    expect(app.titles()).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("refuses a recorded path that now leads to another file", async () => {
    const app = core();
    const path = app.write("appunti.txt");
    const secret = app.write("segreto.txt");
    const [id] = await app.begin([path], { id: "b1" });
    app.restart();
    rmSync(path);
    symlinkSync(secret, path);
    expect(await app.again(id!)).toMatchObject({ ok: false, error: { code: "file-access-denied" } });
    expect(app.titles()).toEqual([]);
  });

  it("says a file moved since is not there, keeps it on record, and adds it once it is back", async () => {
    const app = core();
    const path = app.write("appunti.txt");
    const [id] = await app.begin([path], { id: "b1" });
    app.restart();
    renameSync(path, `${path}.moved`);
    expect((await app.lost())[0]!.waiting).toEqual([{ id, file: id, name: "appunti.txt", bytes: null }]);
    expect(await app.again(id!)).toMatchObject({ ok: false, error: { messageKey: "sources.lost.missing" } });
    renameSync(`${path}.moved`, path);
    expect((await app.again(id!)).ok).toBe(true);
    expect(app.titles()).toEqual(["appunti"]);
  });

  it("ticks a file off in the transaction that stores it", async () => {
    const app = core();
    const path = app.write("appunti.txt");
    const other = app.write("temi.txt");
    const [id] = await app.begin([path, other], { id: "b1" });
    // The transaction fails after the tick: neither the source nor the tick is there.
    app.db().exec(`CREATE TRIGGER no_jobs BEFORE INSERT ON jobs BEGIN SELECT RAISE(ABORT, 'power cut'); END;`);
    expect((await app.request("sources.import", { path, file: id })).ok).toBe(false);
    expect(app.titles()).toEqual([]);
    expect((await app.lost())[0]!.waiting).toHaveLength(2);
    app.db().exec("DROP TRIGGER no_jobs");
    expect((await app.request("sources.import", { path, file: id })).ok).toBe(true);
    expect((await app.lost())[0]!.waiting.map((file) => file.name)).toEqual(["temi.txt"]);
  });

  it("uses the source of a file that was read but not ticked off, with no second copy", async () => {
    const app = core();
    const path = app.write("appunti.txt");
    const [id] = await app.begin([path], { id: "b1" });
    const first = await app.request("sources.import", { path });
    app.restart();
    expect(await app.again(id!)).toMatchObject({ value: { sourceId: first.value.sourceId, existing: true } });
    expect(app.titles()).toEqual(["appunti"]);
    expect(await app.lost()).toEqual([]);
  });

  it("brings a copy that a chat kept to itself into the Library", async () => {
    const app = core();
    const path = app.write("appunti.txt");
    const [id] = await app.begin([path], { id: "b1" });
    const first = await app.request("sources.import", { path });
    app.db().prepare(`UPDATE sources SET library = 0 WHERE id = ?`).run(first.value.sourceId);
    app.restart();
    expect(app.titles()).toEqual([]);
    expect((await app.again(id!)).value.sourceId).toBe(first.value.sourceId);
    expect(app.titles()).toEqual(["appunti"]);
  });

  it("does not offer a file that failed for its own reasons, and says why it is not there", async () => {
    const app = core();
    const paths = [app.write("vuoto.txt", ""), app.write("temi.txt")];
    const ids = await app.begin(paths, { id: "b1" });
    await app.request("sources.importSettle", { file: ids[0], error: "sources.fileEmpty" });
    app.restart();
    expect((await app.lost())[0]).toMatchObject({
      total: 2,
      waiting: [{ name: "temi.txt" }],
      failed: [{ name: "vuoto.txt", key: "sources.fileEmpty" }],
    });
    // An import where every file failed by itself was not interrupted.
    await app.request("sources.importSettle", { file: ids[1], error: "sources.tooBig" });
    expect(await app.lost()).toEqual([]);
  });

  it("forgets an import that ended with the app open", async () => {
    const app = core();
    await app.begin([app.write("a.txt"), app.write("b.txt")], { id: "ended" });
    await app.request("sources.importForget", { ids: ["ended"] });
    app.restart();
    expect(await app.lost()).toEqual([]);
  });

  it("keeps the files not reached yet when the student stops the reading of the ones that are in", async () => {
    const app = core();
    const paths = ["a.txt", "b.txt", "c.txt"].map((name) => app.write(name));
    for (const [id, stop] of [
      ["one", (jobId: string) => app.request("jobs.cancel", { jobId })],
      ["all", () => app.request("jobs.stopAll", {})],
    ] as const) {
      const ids = await app.begin(paths, { id });
      const path = id === "one" ? paths[0] : paths[1];
      const { value } = await app.request("sources.import", { path, file: ids[0], batch: { id } });
      expect((await stop(value.jobId)).ok).toBe(true);
    }
    app.restart();
    expect((await app.lost()).map(({ id, waiting }) => [id, waiting.length])).toEqual([
      ["one", 2],
      ["all", 2],
    ]);
  });

  it("keeps two imports apart, and sets one aside across starts without the other", async () => {
    const app = core();
    await app.begin([app.write("a.txt")], { id: "b1" });
    await app.request("sources.importsAside", { ids: ["b1"] });
    app.restart();
    await app.begin([app.write("b.txt"), app.write("c.txt")], { id: "b2" });
    app.restart();
    expect((await app.lost()).map(({ id, later, waiting }) => [id, later, waiting.length])).toEqual([
      ["b1", true, 1],
      ["b2", false, 2],
    ]);
  });

  it("does not say a file is in the Library after the student deleted it", async () => {
    const app = core();
    const paths = [app.write("a.txt"), app.write("b.txt")];
    const ids = await app.begin(paths, { id: "b1" });
    const { value } = await app.request("sources.import", { path: paths[0], file: ids[0] });
    app.db().prepare(`UPDATE sources SET status = 'removed' WHERE id = ?`).run(value.sourceId);
    expect((await app.lost())[0]!.added).toEqual([]);
  });
});
