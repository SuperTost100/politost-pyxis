import { heldFiles } from "./chat/held-files";
import { keepUnfinishedReplies } from "./chat/turn";
import type { FileGrant } from "./ipc/file-grants";
import { receiveRuntimeReply, setRuntimeSender } from "./math/runtime-client";
import { recordedPlanRun } from "./engine/recorded-plan";
import { join } from "node:path";
import { release } from "node:os";
import type Database from "better-sqlite3";
import { closeDatabase, openDatabase } from "./db/connection";
import { closeLinkedWatches } from "./sources/linked";
import {
  closeFunnel,
  loadShellPath,
  setApiKeys,
  setScratch,
} from "./engine/funnel";
import { addInstallDirsToPath } from "./engine/install";
import { syncModelFile } from "./engine/model-roles-sync";
import {
  attachRendererPort,
  addFileGrants,
  bindEngines,
  refreshAutoEngines,
  removeEngineSelections,
  bindRunner,
  bindChat,
  bindTools,
  bindMaps,
  bindPlans,
  bindStudy,
  bindProfile,
  bindSources,
  broadcast,
  failReadsOnce,
  holdReads,
  onLibraryChange,
} from "./ipc/server";
import { demoJob } from "./jobs/demo";
import { createRunner, defaultLimits } from "./jobs/runner";
import { readDebugSetting } from "./jobs/handlers";
import { capDetailLogs, clearJobLogs, pruneChatLogs, pruneJobLogs, setDebugLogRoot, setDebugOn } from "./debug/log";
import { logAppStart, setAppLogRoot } from "./debug/events";
import { setMaskName } from "./debug/mask";

import { setSourceWorkerDirectory } from "./sources/worker-client";
import { markStoppedImport } from "./sources/jobs";
import { folderTransport } from "./sources/books";
import { retireExerciseCards } from "./study/exerciseCards";
import { onEvidenceChanged } from "./plans/evidenceCache";
import { reminderSummary } from "./plans/reminder";
import { fileToOpen } from "./sources/panel";
import { readProfile } from "./profile/profile";
import { watchProcessErrors } from "./process-errors";
import { reportToolProcesses } from "./tool-processes";

setSourceWorkerDirectory(import.meta.dirname);
addInstallDirsToPath();
// The login shell can take seconds to start, so its PATH is read in the background. Only provider detection waits.
void loadShellPath();

type CorePort = {
  on(event: "message", listener: (event: { data: unknown }) => void): void;
  postMessage(message: unknown): void;
  start(): void;
  close(): void;
};

type ParentEvent = {
  data?: {
    type?: string;
    workspacePath?: string;
    userDataPath?: string;
    /** The app's version and its GitHub repository, to find the model file's branch. */
    version?: string;
    repository?: string;
    grants?: FileGrant[];
    dev?: boolean;
    unpackaged?: boolean;
    removedProvider?: string;
    folderId?: string;
    anthropic?: string;
    openai?: string;
    id?: string;
    result?: unknown;
    error?: string;
  };
  ports: CorePort[];
};

type ParentPort = {
  postMessage(message: unknown): void;
  on(event: "message", listener: (event: ParentEvent) => void): void;
};

const parent = (process as NodeJS.Process & { parentPort?: ParentPort })
  .parentPort;

if (!parent) {
  console.error("pyxis-core: parentPort missing");
} else {
  const port = parent;
  // Main decides, by the crash-report switch, whether an error is reported; these only carry it there. A message posted
  // while the process is ending still arrives.
  watchProcessErrors("pyxis-core", (fields) => port.postMessage({ type: "js-error", ...fields }));
  reportToolProcesses((message) => port.postMessage(message));
  let booted = false;
  let jobRunner: ReturnType<typeof createRunner> | undefined;
  let developmentSeam = false;
  let database: Database.Database | undefined;
  let workspaceRoot: string | undefined;

  function failBootstrap(err: unknown): void {
    console.error(
      "pyxis-core: bootstrap failed",
      err instanceof Error ? err.message : "unknown",
    );
    // Main tells the student when the reason is something they can act on, such as a workspace from a newer Pyxis.
    port.postMessage({
      type: "core-failed",
      reason: err instanceof Error ? err.message : "unknown",
    });
    // Main also terminates this process; exiting here covers a lost message.
    setTimeout(() => process.exit(1), 100);
  }

  function bootstrap(
    workspacePath: string,
    dev: boolean,
    unpackaged: boolean,
    userDataPath?: string,
    app: { version?: string; repository?: string } = {},
  ): void {
    setRuntimeSender((message) => port.postMessage(message));
    const db = openDatabase(join(workspacePath, "pyxis.db"));
    database = db;
    workspaceRoot = workspacePath;
    retireExerciseCards(db);
    // Study writes change mastery. The broadcast goes out with the first write of a turn, before the reply to the
    // request that wrote, so the renderer marks its plan data out of date before it acts on the reply.
    let evidenceSent = false;
    onEvidenceChanged(db, () => {
      if (evidenceSent) return;
      evidenceSent = true;
      broadcast("plans.evidence", {});
      setImmediate(() => {
        evidenceSent = false;
      });
    });
    setScratch(join(workspacePath, "scratch"));
    setDebugLogRoot(join(workspacePath, "logs"));
    setDebugOn(readDebugSetting(db));
    setAppLogRoot(join(workspacePath, "logs"));
    setMaskName(readProfile(db)?.displayName);
    logAppStart({ version: app.version, platform: process.platform, arch: process.arch, release: release() });
    const jobExists = db.prepare("SELECT 1 FROM jobs WHERE id = ?");
    const chatExists = db.prepare("SELECT 1 FROM chats WHERE id = ?");
    // With the switch off no detailed log may stay, also one a quit cut off while the switch was turned off.
    void (readDebugSetting(db) ? Promise.resolve() : clearJobLogs())
      .then(() => pruneJobLogs((id) => jobExists.get(id) !== undefined))
      .then(() => pruneChatLogs((id) => chatExists.get(id) !== undefined))
      .then(() => capDetailLogs())
      .catch(() => undefined);
    // Explicit recorded fixtures may use a deterministic selection in their
    // private test workspace. Normal launches require a confirmed engine.
    const recordedFixture =
      dev &&
      [
        "PYXIS_E2E_PLAN_REPLIES",
        "PYXIS_E2E_MAP_REPLIES",
        "PYXIS_E2E_SIMULATION_REPLIES",
        "PYXIS_E2E_REPLY",
      ].some((key) => process.env[key]);
    if (recordedFixture) {
      db.prepare(
        "INSERT OR IGNORE INTO feature_engines (feature, selection_json, updated_at) VALUES ('default', ?, ?)",
      ).run(
        JSON.stringify({ provider: "claude", model: "recorded-fixture" }),
        Date.now(),
      );
    }
    // The installer stand-in runs a script, so unlike the recorded replies it needs an unpackaged build.
    bindEngines(
      db,
      dev && unpackaged ? process.env["PYXIS_E2E_INSTALLER"] : undefined,
    );
    // The model file: the copy kept from an earlier download is read now, and a newer one is asked for in the
    // background. A run with the test seams on never reaches GitHub: it reads the file from PYXIS_E2E_MODEL_FILE_URL
    // (a local server) or has no network at all.
    const seamsOn = dev && process.env["PYXIS_E2E"] === "1";
    const modelFileUrl = seamsOn ? process.env["PYXIS_E2E_MODEL_FILE_URL"] : undefined;
    if (app.version && app.repository)
      void syncModelFile({
        dir: userDataPath,
        repository: app.repository,
        version: app.version,
        fetch: seamsOn && !modelFileUrl ? null : fetch,
        ...(modelFileUrl ? { url: modelFileUrl } : {}),
        onAdopted: refreshAutoEngines,
      });
    // End-to-end seam (PYXIS_E2E_LOCAL_JOBS=0): how many local jobs may run at once, so a spec can keep one waiting in the queue.
    const localJobsEnv = dev && process.env["PYXIS_E2E"] === "1" ? process.env["PYXIS_E2E_LOCAL_JOBS"] : undefined;
    const localJobs = localJobsEnv ? Number(localJobsEnv) : Number.NaN;
    const runner = createRunner(
      db,
      (job) => {
        markStoppedImport(db, job);
        broadcast("job.updated", job);
        // A file attached in the composer shows how its reading goes.
        heldFiles()?.onJob(job);
      },
      Number.isInteger(localJobs) && localJobs >= 0 ? { ...defaultLimits(), local: localJobs } : undefined,
      true,
    );
    jobRunner = runner;
    // Recorded fixtures may serve the free books from a folder instead of books.politost.it.
    const booksFixture = dev ? process.env["PYXIS_E2E_BOOKS"] : undefined;
    bindSources(
      db,
      workspacePath,
      runner,
      booksFixture
        ? folderTransport(booksFixture, Number(process.env["PYXIS_E2E_BOOKS_DELAY"]) || 0)
        : // A run with the test seams on never reaches the real books site, so a spec's Library does not depend on its catalog.
          dev && process.env["PYXIS_E2E"] === "1"
          ? async () => {
              throw new Error("books-offline");
            }
          : undefined,
      userDataPath,
      // The subjects of a linked folder come from the same recorded replies as plans, in end-to-end runs.
      dev && process.env["PYXIS_E2E_PLAN_REPLIES"]
        ? recordedPlanRun(process.env["PYXIS_E2E_PLAN_REPLIES"], 0)
        : undefined,
    );
    // Recorded replies require the explicit dev/test seam; packaged launches only enable it with PYXIS_E2E=1.
    bindChat(
      db,
      workspacePath,
      dev ? process.env["PYXIS_E2E_REPLY"] : undefined,
      dev ? Math.min(Number(process.env["PYXIS_E2E_REPLY_DELAY"]) || 0, 15_000) : 0,
      // The recorded `figureFix` replies, which answer the call that corrects a failed figure in a chat turn too.
      dev ? process.env["PYXIS_E2E_PLAN_REPLIES"] : undefined,
      runner,
    );
    // Main keeps a copy of the crash-report switch so it can start the crash reporter before core is up. Core sends
    // the stored value now (a restore or a new workspace can change it) and again after every profile save.
    port.postMessage({ type: "crash-consent", enabled: readProfile(db)?.crashReports === true });
    bindProfile(db, (profile) => {
      setMaskName(profile.displayName);
      port.postMessage({ type: "crash-consent", enabled: profile.crashReports === true });
    });
    const planFixture = dev ? process.env["PYXIS_E2E_PLAN_REPLIES"] : undefined;
    bindPlans(
      db,
      workspacePath,
      runner,
      planFixture
        ? recordedPlanRun(
            planFixture,
            Number(process.env["PYXIS_E2E_PLAN_DELAY"] ?? 0),
          )
        : undefined,
    );
    const mapFixture = dev ? process.env["PYXIS_E2E_MAP_REPLIES"] : undefined;
    bindMaps(
      db,
      runner,
      mapFixture
        ? recordedPlanRun(
            mapFixture,
            Number(process.env["PYXIS_E2E_MAP_DELAY"] ?? 0),
            process.env["PYXIS_E2E_MAP_PROMPTS"],
          )
        : undefined,
    );
    bindTools(workspacePath, runner);
    bindStudy(
      db,
      runner,
      planFixture
        ? recordedPlanRun(
            planFixture,
            Number(process.env["PYXIS_E2E_PLAN_DELAY"] ?? 0),
            // Every prompt of a study call, so a test can read what a lesson part was sent.
            process.env["PYXIS_E2E_PLAN_PROMPTS"],
          )
        : undefined,
      dev && process.env["PYXIS_E2E_SIMULATION_REPLIES"]
        ? recordedPlanRun(
            process.env["PYXIS_E2E_SIMULATION_REPLIES"]!,
            Number(process.env["PYXIS_E2E_SIMULATION_DELAY"] ?? 0),
          )
        : undefined,
      // Prototype lessons written by the agent loop (docs/agent-lesson.md). An installed app ignores the switch.
      { agentLesson: unpackaged && process.env["PYXIS_AGENT_LESSON"] === "1" },
    );
    runner.register("demo", demoJob);
    bindRunner(runner, dev, db);
    onLibraryChange(() => port.postMessage({ type: "library-changed" }));
    // Nothing here looks for engines: main sends the keys right after this, and the one provider scan runs then.
    console.log("pyxis-core ready");
    // Healthy-ready handshake: main waits for this before sending keys/ports.
    port.postMessage({ type: "core-ready" });
  }

  port.on("message", (event) => {
    const data = event.data;
    if (data?.type === "runtime-result" && data.id)
      receiveRuntimeReply({
        id: data.id,
        result: data.result,
        error: data.error,
      });
    if (data?.type === "source-file-query" && data.id) {
      // "Apri il file": main opens only the file core has for a source in the Library, never a path the window names.
      let file: ReturnType<typeof fileToOpen> = null;
      try {
        if (database && workspaceRoot && typeof data.sourceId === "string")
          file = fileToOpen(database, workspaceRoot, data.sourceId);
      } catch (err) {
        console.error("pyxis-core: source file lookup failed", err instanceof Error ? err.message : "unknown");
      }
      port.postMessage({ type: "source-file-path", id: data.id, file });
    }
    if (data?.type === "reminder-query" && data.id) {
      // Main asks once a day, at the time the student picked. ok false: core could not tell, so main asks again.
      let reply: { ok: boolean; summary: unknown } = { ok: false, summary: null };
      try {
        if (database) reply = { ok: true, summary: reminderSummary(database) };
      } catch (err) {
        console.error(
          "pyxis-core: reminder failed",
          err instanceof Error ? err.message : "unknown",
        );
      }
      port.postMessage({ type: "reminder-result", id: data.id, ...reply });
    }
    if (data?.type === "linked-folder-query" && data.id) {
      // Main opens a linked folder only at the path core has for its id.
      let path: string | null = null;
      try {
        if (database && typeof data.folderId === "string")
          path = (database.prepare(`SELECT path FROM linked_folders WHERE id = ?`).pluck().get(data.folderId) as
            | string
            | undefined) ?? null;
      } catch (err) {
        console.error("pyxis-core: linked folder lookup failed", err instanceof Error ? err.message : "unknown");
      }
      port.postMessage({ type: "linked-folder-path", id: data.id, path });
    }
    if (data?.type === "file-grants" && data.grants) {
      addFileGrants(data.grants);
      port.postMessage({ type: "file-grants-applied", id: data.id });
    }
    if (data?.type === "bootstrap" && !booted) {
      addFileGrants(data.grants ?? []);
      const workspacePath = data.workspacePath;
      if (!workspacePath) {
        failBootstrap(new Error("workspace missing"));
        return;
      }
      booted = true;
      const dev = data.dev === true;
      developmentSeam = dev && process.env["PYXIS_E2E"] === "1";
      if (developmentSeam && process.env["PYXIS_E2E_READ_DELAY"]) holdReads(process.env["PYXIS_E2E_READ_DELAY"]);
      if (developmentSeam && process.env["PYXIS_E2E_READ_FAIL"]) failReadsOnce(process.env["PYXIS_E2E_READ_FAIL"]);
      // Deterministic slow-start seam for the recovery E2E; needs PYXIS_E2E=1.
      const delay =
        dev && process.env["PYXIS_E2E"] === "1"
          ? Math.min(Number(process.env["PYXIS_E2E_CORE_DELAY"]) || 0, 15_000)
          : 0;
      void (async () => {
        if (delay > 0) await new Promise((r) => setTimeout(r, delay));
        try {
          bootstrap(workspacePath, dev, data.unpackaged === true, data.userDataPath, {
            version: data.version,
            repository: data.repository,
          });
        } catch (err) {
          failBootstrap(err);
        }
      })();
    }
    if (data?.type === "keys") {
      void (async () => {
        const delay = developmentSeam
          ? Math.min(Number(process.env["PYXIS_E2E_KEYS_DELAY"]) || 0, 15000)
          : 0;
        if (delay > 0)
          await new Promise((resolve) => setTimeout(resolve, delay));
        setApiKeys({ anthropic: data.anthropic, openai: data.openai });
        if (
          data.removedProvider === "anthropic-api" ||
          data.removedProvider === "openai-api"
        )
          removeEngineSelections(data.removedProvider);
        refreshAutoEngines();
        port.postMessage({ type: "keys-applied" });
        jobRunner?.activate();
      })();
    }
    if (data?.type === "shutdown") {
      // Before anything stops: an answer half written is kept as Stop would keep it.
      keepUnfinishedReplies();
      // Chats' live CLI processes stop with the app, and so do the watches on linked folders.
      closeFunnel();
      closeLinkedWatches();
      // Fold the WAL into pyxis.db and close it first, so the workspace main copies or leaves behind is complete.
      try {
        if (database) closeDatabase(database);
      } catch (err) {
        console.error(
          "pyxis-core: close failed",
          err instanceof Error ? err.message : "unknown",
        );
      }
      process.exit(0);
    }
    const rendererPort = event.ports[0];
    if (rendererPort) attachRendererPort(rendererPort);
  });
}
