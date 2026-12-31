import type Database from "better-sqlite3";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { maxSourceBytes } from "../../shared/source-types";
import { FileGrants, pickedFileGrant, type FileGrant } from "./file-grants";
import { configureDisclosure } from "../engine/funnel";
import { configureSignOuts, setModelRefusalListener } from "../engine/bench";
import { setModelNamesListener } from "../engine/efforts";
import { signOutStore } from "../engine/choice";
import { setFallbackListener } from "../engine/generate";
import { jobEngine, setWithdrawnListener } from "../engine/selection";
import { currentUsageScope, setUsageRecorder, storeUsage } from "../engine/usage";
import type { z } from "zod";
import {
  IpcError,
  requests,
  toIpcError,
  type PortMessage,
  type RequestName,
} from "../../shared/ipc";
import { engineHandlers } from "../engine/handlers";
import { chatHandlers } from "../chat/handlers";
import { setChecksListener } from "../chat/turn";
import { registerRuntimeJob, toolHandlers } from "../math/handlers";
import { mapHandlers } from "../maps/handlers";
import { planHandlers } from "../plans/handlers";
import { studyHandlers } from "../study/handlers";
import { profileHandlers } from "../profile/handlers";
import { sourceHandlers } from "../sources/handlers";
import { recordedFileGrant } from "../sources/lost-imports";
import type { BooksTransport } from "../sources/books";
import type { ProviderId } from "../engine/funnel";
import { jobHandlers } from "../jobs/handlers";
import { logBench, logFallback, logRequestError } from "../debug/events";
import { logHandlers } from "../debug/handlers";
import type { Runner } from "../jobs/runner";

type CorePort = {
  on(event: "message", listener: (event: { data: unknown }) => void): void;
  postMessage(message: unknown): void;
  start(): void;
  close(): void;
};

type HandlerMap = ReturnType<typeof jobHandlers>;

let handlers: HandlerMap | null = null;
let jobRunner: Runner | null = null;
let engines: ReturnType<typeof engineHandlers> | null = null;
let sources: ReturnType<typeof sourceHandlers> | null = null;
let chats: ReturnType<typeof chatHandlers> | null = null;
let profile: ReturnType<typeof profileHandlers> | null = null;
let plans: ReturnType<typeof planHandlers> | null = null;
let study: ReturnType<typeof studyHandlers> | null = null;
let maps: ReturnType<typeof mapHandlers> | null = null;
let tools: ReturnType<typeof toolHandlers> | null = null;
let logs: ReturnType<typeof logHandlers> | null = null;
let port: CorePort | null = null;
const inflight = new Map<string, AbortController>();
const fileGrants = new FileGrants();
let fileScratch = "";
export function addFileGrants(grants: FileGrant[]): void {
  for (const grant of grants) fileGrants.add(grant);
}

export function setJobHandlers(next: HandlerMap): void {
  handlers = next;
}

/** How a request is held before it is answered, by request name: for some milliseconds, or until a file exists. Set only by the end-to-end seam. */
const readDelays = new Map<string, number | { until: string; each: boolean }>();

/**
 * End-to-end seam (PYXIS_E2E_READ_DELAY, `study.attemptOutcome=1500,study.quizGrading=600`): holds those requests back
 * so a spec can look at a screen while the data it waits for is still on its way. Each wait is capped at 15 seconds.
 * `tools.runtime=until:/tmp/go` holds the request until that file exists, so a spec decides when it is answered; a minute at most.
 * `sources.preview=each:/tmp/go` also removes the file as it lets one request through, so the next one waits for it again.
 */
export function holdReads(spec: string): void {
  readDelays.clear();
  for (const entry of spec.split(",")) {
    const at = entry.indexOf("=");
    if (at <= 0) continue;
    const name = entry.slice(0, at).trim();
    const value = entry.slice(at + 1).trim();
    const gate = /^(until|each):(.+)$/.exec(value);
    if (gate) readDelays.set(name, { until: gate[2]!, each: gate[1] === "each" });
    else {
      const delay = Math.min(Number(value) || 0, 15_000);
      if (delay > 0) readDelays.set(name, delay);
    }
  }
}

/** Request names that fail once while their file exists, by name. Set only by the end-to-end seam. */
const readFailures = new Map<string, string>();

/**
 * End-to-end seam (PYXIS_E2E_READ_FAIL, `maps.build=/tmp/lose-it`): the next request of that name fails once, with the
 * file removed as it does, so a spec decides when by creating the file. `study.reviewSession?finished=/tmp/lose-it`
 * fails only the read that asks for the finished review, not the one that asks for the unfinished.
 */
export function failReadsOnce(spec: string): void {
  readFailures.clear();
  for (const entry of spec.split(",")) {
    const at = entry.indexOf("=");
    if (at > 0) readFailures.set(entry.slice(0, at).trim(), entry.slice(at + 1).trim());
  }
}

export function broadcast(name: string, value: unknown): void {
  port?.postMessage({ kind: "bcast", name, value } satisfies PortMessage);
  const state = name === "job.updated" ? (value as { state?: unknown } | null)?.state : undefined;
  if (name === "sources.changed" || state === "succeeded" || state === "failed") libraryChanged?.();
}

/** Requests that can take a file out of the Library. A replacement, a link read again or a book update ends a job. */
const LIBRARY_WRITES = new Set(["sources.remove", "sources.unlinkFolder", "chats.delete"]);
let libraryChanged: (() => void) | null = null;

/**
 * Called when a Library file may have been removed or replaced: a request that removes one succeeded, a job ended, or a
 * look at the linked folders changed something. Main then checks the copies "Apri il file" made (`main/open-copies.ts`).
 */
export function onLibraryChange(listener: () => void): void {
  libraryChanged = listener;
}

export function attachRendererPort(next: CorePort): void {
  try {
    port?.close();
  } catch {
    // The previous renderer port is already gone after a reload.
  }
  port = next;
  next.start();
  next.on("message", (event) => {
    void onRendererMessage(next, event.data);
  });
}

async function onRendererMessage(from: CorePort, data: unknown): Promise<void> {
  if (!data || typeof data !== "object" || !("kind" in data)) return;
  const message = data as PortMessage;
  if (message.kind === "cancel") {
    inflight.get(message.id)?.abort();
    return;
  }
  if (message.kind !== "req") return;
  const controller = new AbortController();
  inflight.set(message.id, controller);
  try {
    const hold = readDelays.get(message.name);
    if (typeof hold === "number") await new Promise((resolve) => setTimeout(resolve, hold));
    else if (hold) {
      for (let waited = 0; !existsSync(hold.until) && waited < 60_000; waited += 20)
        await new Promise((resolve) => setTimeout(resolve, 20));
      if (hold.each) rmSync(hold.until, { force: true });
    }
    const finished = (message.input as { finished?: unknown } | null)?.finished === true;
    const lose = (finished ? readFailures.get(`${message.name}?finished`) : undefined) ?? readFailures.get(message.name);
    if (lose && existsSync(lose)) {
      rmSync(lose, { force: true });
      throw new Error("The end-to-end seam lost this read.");
    }
    const value = await dispatch(
      message.name,
      message.input,
      controller.signal,
      (event) => {
        from.postMessage({
          kind: "stream",
          id: message.id,
          event,
        } satisfies PortMessage);
      },
    );
    from.postMessage({
      kind: "res",
      id: message.id,
      ok: true,
      value,
    } satisfies PortMessage);
    if (LIBRARY_WRITES.has(message.name)) libraryChanged?.();
  } catch (err) {
    logRequestError(message.name, err);
    from.postMessage({
      kind: "res",
      id: message.id,
      ok: false,
      error: toIpcError(err),
    } satisfies PortMessage);
  } finally {
    inflight.delete(message.id);
  }
}

async function dispatch(
  name: string,
  input: unknown,
  signal?: AbortSignal,
  emit?: (event: unknown) => void,
): Promise<unknown> {
  if (name === "sources.scanFolder") {
    const parsed = requests["sources.scanFolder"].input.parse(input);
    try {
      parsed.path = fileGrants.directory(parsed.path);
    } catch {
      throw new IpcError("file-access-denied", "errors.fileAccessDenied");
    }
    return dispatchValidated(name, parsed, signal, emit);
  }
  // A folder to link must be one main's picker or a drop granted, as for a folder import. The handler then refuses one
  // inside the workspace or the app's data.
  if (name === "sources.linkFolders") {
    const parsed = requests["sources.linkFolders"].input.parse(input);
    try {
      parsed.paths = parsed.paths.map((path) => fileGrants.directory(path));
    } catch {
      throw new IpcError("file-access-denied", "errors.fileAccessDenied");
    }
    return dispatchValidated(name, parsed, signal, emit);
  }
  // A folder found again after it moved is checked as a folder to link is.
  if (name === "sources.relocateFolder") {
    const parsed = requests["sources.relocateFolder"].input.parse(input);
    try {
      parsed.path = fileGrants.directory(parsed.path);
    } catch {
      throw new IpcError("file-access-denied", "errors.fileAccessDenied");
    }
    return dispatchValidated(name, parsed, signal, emit);
  }
  let parsed: { path?: string; files?: string[] } | undefined;
  if (
    name === "chats.attach" ||
    name === "sources.import" ||
    name === "sources.replace" ||
    name === "sources.addShared" ||
    name === "sources.preview" ||
    name === "study.ankiPreview" ||
    name === "study.ankiImport"
  )
    parsed = requests[name].input.parse(input);
  const paths = parsed?.path ? [parsed.path] : (parsed?.files ?? []);
  if (!paths.length) return dispatchValidated(name, input, signal, emit);
  return withSnapshots(name, paths, fileGrants, (snapshots) => {
    if (parsed?.path) parsed.path = snapshots[0]!;
    else if (parsed) parsed.files = snapshots;
    return dispatchValidated(name, parsed, signal, emit);
  });
}

/** Reads the granted files into copies of their own and runs `use` on those, so nothing swapped in later is read. */
async function withSnapshots<T>(
  name: string,
  paths: string[],
  grants: FileGrants,
  use: (snapshots: string[]) => T | Promise<T>,
): Promise<T> {
  let temporary: string | undefined;
  try {
    if (process.env.PYXIS_E2E === "1") console.error("pyxis-e2e: file boundary read start", name);
    const bytes = paths.map((path) => grants.read(path, maxSourceBytes(extname(path))));
    if (process.env.PYXIS_E2E === "1") console.error("pyxis-e2e: file boundary snapshot start", name);
    temporary = mkdtempSync(join(fileScratch, "picked-"));
    const snapshots = paths.map((path, index) => {
      const directory = join(temporary!, String(index));
      mkdirSync(directory, { mode: 0o700 });
      const snapshot = join(directory, basename(path));
      writeFileSync(snapshot, bytes[index]!, { mode: 0o600, flag: "wx" });
      return snapshot;
    });
    if (process.env.PYXIS_E2E === "1") console.error("pyxis-e2e: file boundary dispatch", name);
    return await use(snapshots);
  } catch (error) {
    if (error instanceof Error && error.message === "file-access-denied")
      throw new IpcError("file-access-denied", "errors.fileAccessDenied");
    if (error instanceof Error && error.message === "attach-too-big")
      throw new IpcError("source-too-big", "sources.tooBig");
    throw error;
  } finally {
    if (temporary) rmSync(temporary, { recursive: true, force: true });
  }
}

/**
 * Records an import's files. Only a path the picker or a drop granted goes on record, because the record is what lets a
 * later session read the file again.
 */
function beginImport({ paths, ...batch }: z.output<(typeof requests)["sources.importBegin"]["input"]>) {
  return sources?.importBegin({
    ...batch,
    files: paths.map((path) => {
      try {
        return { path, realPath: fileGrants.file(path) };
      } catch {
        return null;
      }
    }),
  });
}

/**
 * Adds again a file an interrupted import lost. The window names it by its id: the path comes from the record, is checked
 * again (`recordedFileGrant`) and is granted for this one read only.
 */
async function importLost(fileId: string, signal?: AbortSignal) {
  const lost = sources?.lostFile(fileId);
  if (!lost) return null;
  const grants = new FileGrants();
  try {
    grants.add(recordedFileGrant(lost));
  } catch (error) {
    if (error instanceof Error && error.message === "import-file-missing")
      throw new IpcError("source-missing", "sources.lost.missing");
    throw new IpcError("file-access-denied", "errors.fileAccessDenied");
  }
  return withSnapshots("sources.importLost", [lost.path], grants, ([path]) =>
    sources?.importLost({ file: fileId, path: path! }, signal),
  );
}

/** The handler groups a request can be routed to, by name. */
type Handlers = {
  jobs: HandlerMap;
  engines: ReturnType<typeof engineHandlers>;
  sources: ReturnType<typeof sourceHandlers>;
  chats: ReturnType<typeof chatHandlers>;
  profile: ReturnType<typeof profileHandlers>;
  plans: ReturnType<typeof planHandlers>;
  study: ReturnType<typeof studyHandlers>;
  maps: ReturnType<typeof mapHandlers>;
  tools: ReturnType<typeof toolHandlers>;
  logs: ReturnType<typeof logHandlers>;
};

function boundHandlers(): { [K in keyof Handlers]: Handlers[K] | null } {
  return { jobs: handlers, engines, sources, chats, profile, plans, study, maps, tools, logs };
}

/**
 * Requests that only parse their input and pass it to one handler method: as is, with the request's abort signal
 * after it (`signal`), or with no argument after checking it (`bare`).
 */
type Route = readonly [keyof Handlers, string, ("signal" | "bare")?];
const routes = {
  "jobs.list": ["jobs", "list", "bare"],
  "jobs.finished": ["jobs", "finished", "bare"],
  "jobs.startDemo": ["jobs", "startDemo"],
  "jobs.cancel": ["jobs", "cancel"],
  "jobs.stopAll": ["jobs", "stopAll", "bare"],
  "jobs.resumeAll": ["jobs", "resumeAll"],
  "jobs.retry": ["jobs", "retry"],
  "jobs.resume": ["jobs", "resume"],
  "jobs.dismiss": ["jobs", "dismiss"],
  "jobs.retryWith": ["jobs", "retryWith"],
  "jobs.wait": ["jobs", "wait"],
  "jobs.log": ["jobs", "log"],
  "debug.get": ["jobs", "debugGet", "bare"],
  "debug.set": ["jobs", "debugSet"],
  "logs.status": ["logs", "status", "bare"],
  "logs.export": ["logs", "export"],
  "logs.saved": ["logs", "saved"],
  "engines.overview": ["engines", "overview", "bare"],
  "engines.acknowledge": ["engines", "acknowledge"],
  "engines.choice": ["engines", "choice", "bare"],
  "engines.choose": ["engines", "choose"],
  "engines.reorder": ["engines", "reorder"],
  "engines.setEffort": ["engines", "setEffort"],
  "engines.setFeatureOff": ["engines", "setFeatureOff"],
  "engines.switchedOff": ["engines", "switchedOff", "bare"],
  "engines.features": ["engines", "features", "bare"],
  "engines.names": ["engines", "names", "bare"],
  "engines.roles": ["engines", "roles"],
  "engines.usage": ["engines", "usage"],
  "engines.autoConfigure": ["engines", "autoConfigure"],
  "engines.capability": ["engines", "capability"],
  "engines.local": ["engines", "local", "bare"],
  "engines.localPull": ["engines", "localPull", "bare"],
  "engines.localCancel": ["engines", "localCancel", "bare"],
  "engines.localCheck": ["engines", "localCheck", "bare"],
  "engines.localEnable": ["engines", "localEnable"],
  "study.parts": ["study", "parts"],
  "study.part": ["study", "part"],
  "study.lessonSection": ["study", "lessonSection", "signal"],
  "study.lessonAnswer": ["study", "lessonAnswer"],
  "study.partDone": ["study", "partDone"],
  "study.rewriteInParts": ["study", "rewriteInParts"],
  "study.markdown": ["study", "markdown"],
  "study.anki": ["study", "anki"],
  "study.ankiPreview": ["study", "ankiPreview"],
  "study.ankiImport": ["study", "ankiImport"],
  "study.csv": ["study", "csv"],
  "study.diagnosticStart": ["study", "diagnosticStart"],
  "study.quizStart": ["study", "quizStart"],
  "study.quizDraft": ["study", "quizDraft"],
  "study.quizRead": ["study", "quizRead"],
  "study.quizCheck": ["study", "quizCheck"],
  "study.quizCheckCancel": ["study", "quizCheckCancel"],
  "study.quizWrong": ["study", "quizWrong"],
  "study.diagnosticPreview": ["study", "diagnosticPreview"],
  "study.quizSubmit": ["study", "quizSubmit"],
  "study.quizGrading": ["study", "quizGrading"],
  "study.rateExercise": ["study", "rateExercise"],
  "study.flag": ["study", "flag"],
  "study.review": ["study", "review"],
  "study.reviewDiscard": ["study", "reviewDiscard"],
  "study.reviewSkipDrill": ["study", "reviewSkipDrill"],
  "study.activeSimulation": ["study", "activeSimulation", "bare"],
  "study.simulationStart": ["study", "simulationStart"],
  "study.simulationPrepare": ["study", "simulationPrepare"],
  "study.pastPapers": ["study", "pastPapers"],
  "study.pastPaperAdd": ["study", "pastPaperAdd"],
  "study.pastPaperRemove": ["study", "pastPaperRemove"],
  "study.pastPracticeStart": ["study", "pastPracticeStart"],
  "study.simulationBuild": ["study", "simulationBuild"],
  "study.simulationSubmit": ["study", "simulationSubmit"],
  "study.simulationRead": ["study", "simulationRead"],
  "study.attemptOutcome": ["study", "attemptOutcome"],
  "study.simulationDraft": ["study", "simulationDraft"],
  "study.cardsGenerate": ["study", "cardsGenerate"],
  "study.cardsBuild": ["study", "cardsBuild"],
  "study.cardsPlaces": ["study", "cardsPlaces"],
  "study.cardsPropose": ["study", "cardsPropose", "signal"],
  "study.cardsSaveProposed": ["study", "cardsSaveProposed"],
  "study.newCardPlaces": ["study", "newCardPlaces", "bare"],
  "study.cardCreate": ["study", "cardCreate"],
  "study.cardsForSubject": ["study", "cardsForSubject", "signal"],
  "study.gapDrillStart": ["study", "gapDrillStart"],
  "study.gapDrillRead": ["study", "gapDrillRead"],
  "study.queue": ["study", "queue"],
  "study.subjectCards": ["study", "subjectCards"],
  "study.cardSections": ["study", "cardSections", "bare"],
  "study.cardSettings": ["study", "cardSettings", "bare"],
  "study.saveCardSettings": ["study", "saveCardSettings"],
  "study.save": ["study", "save"],
  "study.remove": ["study", "remove"],
  "study.suspend": ["study", "suspend"],
  "study.browse": ["study", "browse"],
  "study.mistakes": ["study", "mistakes"],
  "study.mistakesRedo": ["study", "mistakesRedo"],
  "study.restore": ["study", "restore"],
  "study.rate": ["study", "rate"],
  "study.undoRate": ["study", "undoRate"],
  "study.active": ["study", "active"],
  "tools.check": ["tools", "check"],
  "tools.runtime": ["tools", "runtime", "bare"],
  "tools.runtimeDownload": ["tools", "runtimeDownload"],
  "tools.runtimeCancel": ["tools", "runtimeCancel"],
  "tools.runtimeRemove": ["tools", "runtimeRemove"],
  "tools.python": ["tools", "python"],
  "tools.board": ["tools", "board", "bare"],
  "tools.saveBoard": ["tools", "saveBoard"],
  "maps.list": ["maps", "list"],
  "maps.scope": ["maps", "scope"],
  "maps.export": ["maps", "export"],
  "maps.build": ["maps", "build"],
  "maps.generate": ["maps", "generate"],
  "maps.edit": ["maps", "edit", "signal"],
  "maps.open": ["maps", "open"],
  "maps.layout": ["maps", "layout"],
  "maps.move": ["maps", "move"],
  "maps.patch": ["maps", "patch"],
  "maps.redo": ["maps", "redo"],
  "maps.rename": ["maps", "rename"],
  "maps.delete": ["maps", "delete"],
  "maps.undo": ["maps", "undo"],
  "plans.build": ["plans", "build"],
  "plans.intro": ["plans", "intro"],
  "plans.calendar": ["plans", "calendar"],
  "subjects.add": ["plans", "addSubject"],
  "subjects.reorder": ["plans", "reorderSubjects"],
  "subjects.rename": ["plans", "renameSubject"],
  "subjects.remove": ["plans", "removeSubject"],
  "plans.archive": ["plans", "archive"],
  "plans.delete": ["plans", "delete"],
  "plans.footprint": ["plans", "footprint"],
  "plans.export": ["plans", "export"],
  "plans.import": ["plans", "import"],
  "plans.series": ["plans", "series"],
  "plans.openGaps": ["plans", "openGaps"],
  "plans.gapState": ["plans", "gapState"],
  "plans.planner": ["plans", "planner", "bare"],
  "plans.rings": ["plans", "rings", "bare"],
  "plans.examlessDue": ["plans", "examlessDue", "bare"],
  "plans.schedule": ["plans", "schedule"],
  "plans.plannerHours": ["plans", "plannerHours"],
  "plans.complete": ["plans", "complete"],
  "plans.attachSources": ["plans", "attachSources"],
  "plans.removeSource": ["plans", "removeSource"],
  "plans.toLibrary": ["plans", "toLibrary"],
  "plans.fromLibrary": ["plans", "fromLibrary"],
  "plans.item": ["plans", "item"],
  "plans.openQuiz": ["plans", "openQuiz"],
  "plans.unfinished": ["plans", "unfinished"],
  "plans.deleteUnfinished": ["plans", "deleteUnfinished"],
  "plans.settings": ["plans", "settings"],
  "plans.create": ["plans", "create", "signal"],
  "plans.proposeModules": ["plans", "proposeModules", "signal"],
  "plans.proposeTree": ["plans", "proposeTree", "signal"],
  "plans.rebuildStart": ["plans", "rebuildStart"],
  "plans.rebuildApply": ["plans", "rebuildApply"],
  "plans.rebuildDiscard": ["plans", "rebuildDiscard"],
  "plans.education": ["plans", "education"],
  "plans.setEducation": ["plans", "setEducation"],
  "profile.save": ["profile", "save"],
  "chats.list": ["chats", "list", "bare"],
  "chats.read": ["chats", "read"],
  "chats.seed": ["chats", "seed"],
  "chats.leave": ["chats", "leave"],
  "chats.clearContext": ["chats", "clearContext"],
  "chats.setSubject": ["chats", "setSubject"],
  "chats.attach": ["chats", "attach"],
  "chats.detach": ["chats", "detach"],
  "chats.attachments": ["chats", "attachments"],
  "chats.attachScan": ["chats", "attachScan"],
  "chats.rate": ["chats", "rate"],
  "chats.undoTool": ["chats", "undoTool"],
  "chats.restoreTool": ["chats", "restoreTool"],
  "chats.toolView": ["chats", "toolView"],
  "chats.retryTool": ["chats", "retryTool"],
  "chats.decideTool": ["chats", "decideTool"],
  "chats.answerQuestion": ["chats", "answerQuestion"],
  "chats.rename": ["chats", "rename"],
  "chats.delete": ["chats", "remove"],
  "chats.search": ["chats", "search"],
  "chats.export": ["chats", "exportChat"],
  "sources.list": ["sources", "list", "bare"],
  "sources.import": ["sources", "importFile"],
  "sources.importSettle": ["sources", "importSettle"],
  "sources.importForget": ["sources", "importForget"],
  "sources.importsAside": ["sources", "importsAside"],
  "sources.lostImports": ["sources", "lostImports", "bare"],
  "sources.search": ["sources", "search", "signal"],
  "sources.chapters": ["sources", "chapters"],
  "sources.meta": ["sources", "meta"],
  "sources.details": ["sources", "details"],
  "sources.ocr": ["sources", "ocr"],
  "sources.paste": ["sources", "paste"],
  "sources.linkPreview": ["sources", "linkPreview", "signal"],
  "sources.link": ["sources", "link"],
  "sources.sortSubjects": ["sources", "sortSubjects"],
  "sources.move": ["sources", "move"],
  "sources.importBook": ["sources", "importBook", "signal"],
  "sources.bookPreview": ["sources", "bookPreview", "signal"],
  "sources.bookChapter": ["sources", "bookChapter", "signal"],
  "sources.updateBook": ["sources", "updateBook", "signal"],
  "sources.scanFolder": ["sources", "scanFolder", "signal"],
  "sources.linkFolders": ["sources", "linkFolders", "signal"],
  "sources.confirmFolders": ["sources", "confirmFolders"],
  "sources.linkedFolders": ["sources", "linkedFolders", "bare"],
  "sources.rereadFolder": ["sources", "rereadFolder"],
  "sources.unlinkFolder": ["sources", "unlinkFolder"],
  "sources.relocateFolder": ["sources", "relocateFolder"],
  "sources.preview": ["sources", "preview", "signal"],
  "sources.rename": ["sources", "rename"],
  "sources.setKind": ["sources", "setKind"],
  "sources.replace": ["sources", "replace"],
  "sources.addShared": ["sources", "addShared"],
  "sources.syllabus": ["sources", "syllabus", "signal"],
  "sources.reextract": ["sources", "reextract"],
  "sources.refresh": ["sources", "refresh", "signal"],
  "sources.unlockPdf": ["sources", "unlockPdf"],
  "sources.remove": ["sources", "remove"],
  "sources.promote": ["sources", "promote"],
  "sources.ocrDataState": ["sources", "ocrDataState", "bare"],
  "sources.ocrDataAuto": ["sources", "ocrDataAuto", "bare"],
  "sources.ocrData": ["sources", "ocrData"],
  "sources.embedState": ["sources", "embedState", "bare"],
  "sources.embed": ["sources", "embed"],
  "sources.passage": ["sources", "passage"],
  "sources.places": ["sources", "places"],
  "sources.viewerDocument": ["sources", "viewerDocument"],
  "sources.chapter": ["sources", "chapter"],
  "sources.panel": ["sources", "panel"],
  "sources.panelPage": ["sources", "panelPage"],
  "sources.readOriginal": ["sources", "readOriginal"],
} as const;
type RoutedRequest = keyof typeof routes;

/** Requests that need more than a plain route: a stream, file grants, a fallback value or a narrowed type. */
const explicitRequests = [
  "engines.models",
  "engines.test",
  "engines.setFeature",
  "engines.remove",
  "engines.logout",
  "engines.update",
  "engines.login",
  "engines.install",
  "engines.cancelInstall",
  "engines.cancelLogin",
  "engines.sendCode",
  "study.lesson",
  "study.reviewSession",
  "study.simulationOpen",
  "study.cards",
  "study.suspended",
  "study.exercises",
  "tools.stagePng",
  "maps.all",
  "plans.list",
  "subjects.list",
  "plans.usage",
  "plans.freeSpace",
  "plans.importedFile",
  "plans.mastery",
  "plans.masteryBreakdown",
  "plans.simulations",
  "plans.recommend",
  "plans.today",
  "study.dueEverywhere",
  "study.dueLater",
  "plans.read",
  "plans.rebuildState",
  "profile.get",
  "chats.ask",
  "chats.regenerate",
  "sources.books",
  "sources.importBegin",
  "sources.importLost",
] as const;
type ExplicitRequest = (typeof explicitRequests)[number];

/** Every request the contract names, for the test that each one is dispatched. */
export const dispatchedRequests: ReadonlySet<string> = new Set<string>([...Object.keys(routes), ...explicitRequests]);

// Each route names a method of its handler group that takes the request's parsed input (and the signal, if it asks).
type RouteFits<R extends RoutedRequest> = (typeof routes)[R] extends readonly [infer S extends keyof Handlers, infer M, ...infer Mode]
  ? M extends keyof Handlers[S]
    ? Handlers[S][M] extends (...args: infer A) => unknown
      ? Mode extends ["bare"]
        ? true
        : z.output<(typeof requests)[R]["input"]> extends A[0]
          ? Mode extends ["signal"]
            ? AbortSignal | undefined extends A[1] ? true : false
            : true
          : false
      : false
    : false
  : false;
type MisroutedRequest = { [R in RoutedRequest]: RouteFits<R> extends true ? never : R }[RoutedRequest];
type UndispatchedRequest = Exclude<RequestName, RoutedRequest | ExplicitRequest>;
type DoublyDispatched = RoutedRequest & ExplicitRequest;
const routesFit: [MisroutedRequest, UndispatchedRequest, DoublyDispatched] extends [never, never, never]
  ? true
  : [MisroutedRequest, UndispatchedRequest, DoublyDispatched] = true;
void routesFit;

async function dispatchValidated(
  name: string,
  input: unknown,
  signal?: AbortSignal,
  emit?: (event: unknown) => void,
): Promise<unknown> {
  if (!handlers) throw new IpcError("not-ready", "errors.notReady");
  // Own keys only: a name such as "toString" from the renderer is an unknown request, not a route.
  const route = Object.hasOwn(routes, name) ? (routes[name as RoutedRequest] as Route) : undefined;
  if (route) {
    const [space, method, mode] = route;
    const schema = requests[name as RoutedRequest].input;
    // A handler not bound yet answers undefined, as optional chaining on it did. A bare request still checks its input.
    const target = boundHandlers()[space] as unknown as Record<string, (...args: unknown[]) => unknown> | null;
    if (mode === "bare") {
      schema.parse(input);
      return target?.[method]!();
    }
    if (!target) return undefined;
    const parsed = schema.parse(input);
    return mode === "signal" ? target[method]!(parsed, signal) : target[method]!(parsed);
  }
  const request = name as ExplicitRequest;
  switch (request) {
    case "engines.models": {
      const parsed = requests["engines.models"].input.parse(input);
      return engines?.models({ provider: parsed.provider as ProviderId });
    }
    case "engines.test": {
      const parsed = requests["engines.test"].input.parse(input);
      return engines?.test(
        {
          provider: parsed.provider as ProviderId,
          model: parsed.model,
          effort: parsed.effort,
          fast: parsed.fast,
        },
        signal,
      );
    }
    case "engines.setFeature": {
      const parsed = requests["engines.setFeature"].input.parse(input);
      return engines?.setFeature({
        ...parsed,
        provider: parsed.provider as ProviderId,
      });
    }
    case "engines.remove": {
      const parsed = requests["engines.remove"].input.parse(input);
      return engines?.remove({ provider: parsed.provider as ProviderId });
    }
    case "engines.logout": {
      const parsed = requests["engines.logout"].input.parse(input);
      return engines?.logout({ provider: parsed.provider as ProviderId });
    }
    case "engines.update": {
      const parsed = requests["engines.update"].input.parse(input);
      return engines?.update({ provider: parsed.provider as ProviderId });
    }
    case "engines.login": {
      const parsed = requests["engines.login"].input.parse(input);
      return engines?.login({ provider: parsed.provider as ProviderId });
    }
    case "engines.install": {
      const parsed = requests["engines.install"].input.parse(input);
      return engines?.install({ provider: parsed.provider });
    }
    case "engines.cancelInstall": {
      const parsed = requests["engines.cancelInstall"].input.parse(input);
      return engines?.cancelInstall({ provider: parsed.provider });
    }
    case "engines.cancelLogin": {
      const parsed = requests["engines.cancelLogin"].input.parse(input);
      return engines?.cancelLogin({ provider: parsed.provider as ProviderId });
    }
    case "engines.sendCode": {
      const parsed = requests["engines.sendCode"].input.parse(input);
      return engines?.sendCode({
        provider: parsed.provider as ProviderId,
        code: parsed.code,
      });
    }
    case "study.lesson":
      return study?.lesson(requests["study.lesson"].input.parse(input), {
        signal,
        onDelta: (text) => emit?.({ type: "text", text }),
        onFigure: (figure) => emit?.({ type: "figure", ...figure }),
        onPassages: (passageIds, citations) => emit?.({ type: "sources", passageIds, citations }),
      });
    case "study.reviewSession":
      return (
        study?.reviewSession(
          requests["study.reviewSession"].input.parse(input),
        ) ?? null
      );
    case "study.simulationOpen":
      return (
        study?.simulationOpen(
          requests["study.simulationOpen"].input.parse(input),
        ) ?? null
      );
    case "study.cards":
      return study?.cards(requests["study.cards"].input.parse(input)) ?? [];
    case "study.suspended":
      return (
        study?.suspended(requests["study.suspended"].input.parse(input)) ?? []
      );
    case "study.exercises":
      return (
        study?.exercises(requests["study.exercises"].input.parse(input)) ?? {
          exercises: [],
          job: null,
        }
      );
    case "tools.stagePng": {
      const staged = tools?.stagePng(
        requests["tools.stagePng"].input.parse(input),
      );
      if (staged) fileGrants.add(pickedFileGrant(staged.path));
      return staged;
    }
    case "maps.all":
      return maps?.all(requests["maps.all"].input.parse(input)) ?? [];
    case "plans.list":
      requests["plans.list"].input.parse(input);
      return plans?.list() ?? [];
    case "subjects.list":
      requests["subjects.list"].input.parse(input);
      return plans?.subjects() ?? [];
    case "plans.usage":
      requests["plans.usage"].input.parse(input);
      return plans?.usage() ?? [];
    case "plans.freeSpace":
      requests["plans.freeSpace"].input.parse(input);
      return plans?.freeSpace() ?? { bytes: 0 };
    case "plans.importedFile":
      return plans?.importedFile(requests["plans.importedFile"].input.parse(input)) ?? null;
    case "plans.mastery":
      return plans?.mastery(requests["plans.mastery"].input.parse(input)) ?? [];
    case "plans.masteryBreakdown":
      return (
        plans?.masteryBreakdown(
          requests["plans.masteryBreakdown"].input.parse(input),
        ) ?? []
      );
    case "plans.simulations":
      return (
        plans?.simulations(requests["plans.simulations"].input.parse(input)) ??
        []
      );
    case "plans.recommend":
      return (
        plans?.recommend(requests["plans.recommend"].input.parse(input)) ?? null
      );
    case "plans.today":
      requests["plans.today"].input.parse(input);
      return plans?.today() ?? { planned: false, behind: [], cards: null, items: [] };
    case "study.dueEverywhere":
      return plans?.dueEverywhere(requests["study.dueEverywhere"].input.parse(input)) ?? [];
    case "study.dueLater":
      return plans?.dueLater(requests["study.dueLater"].input.parse(input)) ?? { later: [], next: null };
    case "plans.read":
      return plans?.read(requests["plans.read"].input.parse(input)) ?? null;
    case "plans.rebuildState":
      return (
        plans?.rebuildState(requests["plans.rebuildState"].input.parse(input)) ??
        null
      );
    case "profile.get":
      requests["profile.get"].input.parse(input);
      return profile?.get() ?? null;
    case "chats.ask":
      return chats?.ask({
        ...requests["chats.ask"].input.parse(input),
        signal,
        onDelta: (text) => emit?.({ type: "text", text }),
        onFigure: (figure) => emit?.({ type: "figure", ...figure }),
        onPassages: (passages) => emit?.({ type: "passages", passages }),
        onQuestion: (id, chatId) => emit?.({ type: "question", id, chatId }),
        onTool: (view) => emit?.({ type: "tool", view }),
      });
    case "chats.regenerate":
      return chats?.regenerate({
        ...requests["chats.regenerate"].input.parse(input),
        signal,
        onDelta: (text) => emit?.({ type: "text", text }),
        onFigure: (figure) => emit?.({ type: "figure", ...figure }),
        onPassages: (passages) => emit?.({ type: "passages", passages }),
        onTool: (view) => emit?.({ type: "tool", view }),
      });
    case "sources.books":
      requests["sources.books"].input.parse(input);
      return sources?.books(signal);
    case "sources.importBegin":
      return beginImport(requests["sources.importBegin"].input.parse(input));
    case "sources.importLost":
      return importLost(requests["sources.importLost"].input.parse(input).file, signal);
    default: {
      const unhandled: never = request;
      void unhandled;
      throw new IpcError("unknown-request", "errors.unknownRequest");
    }
  }
}

export function bindRunner(runner: Runner, dev: boolean, db?: Database.Database): void {
  jobRunner = runner;
  setJobHandlers(jobHandlers(runner, dev, db));
}

export function removeEngineSelections(provider: string): void {
  engines?.remove({ provider: provider as ProviderId });
}

/** Recomputes automatic engine choices in the background. Never calls a model. */
export function refreshAutoEngines(): void {
  void engines?.autoConfigure({}).catch(() => undefined);
}

export function bindEngines(
  db: Parameters<typeof engineHandlers>[0],
  installerFixture?: string,
): void {
  configureDisclosure(db);
  // A refused sign-in and a usage limit outlast a restart. When one starts or ends, Settings shows it, and for a
  // sign-in the automatic plan follows.
  configureSignOuts(signOutStore(db), (provider, change) => {
    logBench(provider, change);
    broadcast("engine.status", { provider });
    // A limit leaves the plan as it is: its tasks go to the next tool until it resets, and the tool's own usage report
    // may know when that is. A program that is gone has its detection read again.
    if (change === "limit") void engines?.limitChanged(provider).catch(() => undefined);
    else if (change === "missing") void engines?.installChanged(provider).catch(() => undefined);
    else void engines?.signInChanged().catch(() => undefined);
  });
  // A model the subscription refused leaves the automatic choice, so the tasks that used it move now, a job's retry
  // starts on the next model, and Settings shows the engine without it.
  // Names read by a test or a model listing reach the screens at once, not only after the next automatic choice.
  setModelNamesListener((provider) => broadcast("engine.names", { provider }));
  // A call can walk through several refused models in a row; one recomputation after the last is enough.
  let refusals: ReturnType<typeof setTimeout> | undefined;
  setModelRefusalListener((provider, model) => {
    logBench(provider, "model", model);
    broadcast("engine.status", { provider });
    clearTimeout(refusals);
    refusals = setTimeout(refreshAutoEngines, 500);
  });
  // A stored automatic choice named a model the account no longer lists: the call moved, and the plan rewrites the rows.
  setWithdrawnListener(() => {
    clearTimeout(refusals);
    refusals = setTimeout(refreshAutoEngines, 500);
  });
  setFallbackListener((event) => {
    // A call a job made: the finished job tells which engine answered.
    const jobId = currentUsageScope()?.jobId;
    logFallback(event, jobId);
    // The student just chose that tool for the job, so there is nothing to tell them again.
    if (!jobEngine(jobId)) broadcast("engine.fallback", event);
    if (jobId) jobRunner?.noteFallback(jobId, event);
  });
  setUsageRecorder((usage, where) => {
    // Counting is bookkeeping: a write that fails must not fail the answer it counts.
    try {
      storeUsage(db, usage, where);
    } catch (err) {
      console.error("pyxis: token usage not stored", err);
    }
  });
  logs = logHandlers(db, async () => (await engines?.overview()) ?? []);
  engines = engineHandlers(db, (event) => broadcast("engine.login", event), {
    auto: true,
    onAuto: () => broadcast("engine.auto", {}),
    onInstallLog: (event) => broadcast("engine.install", event),
    onLocal: (event) => broadcast("engine.local", event),
    installerFixture,
  });
}

export function bindStudy(
  db: Parameters<typeof studyHandlers>[0],
  runner?: Parameters<typeof studyHandlers>[1],
  run?: Parameters<typeof studyHandlers>[2],
  simulationRun?: Parameters<typeof studyHandlers>[3],
  options?: Parameters<typeof studyHandlers>[4],
): void {
  study = studyHandlers(db, runner, run, simulationRun, options);
}

export function bindTools(workspace = "", runner?: Runner): void {
  if (runner) registerRuntimeJob(runner);
  tools = toolHandlers(workspace, runner);
}

export function bindMaps(
  db: Parameters<typeof mapHandlers>[0],
  runner: Runner,
  run?: Parameters<typeof mapHandlers>[2],
): void {
  maps = mapHandlers(db, runner, run);
}

export function bindPlans(
  db: Parameters<typeof planHandlers>[0],
  workspace = "",
  runner?: Runner,
  run?: Parameters<typeof planHandlers>[3],
): void {
  plans = planHandlers(db, workspace, runner, run);
}

export function bindProfile(
  db: Parameters<typeof profileHandlers>[0],
  onSaved?: Parameters<typeof profileHandlers>[1],
): void {
  profile = profileHandlers(db, onSaved);
}

export function bindChat(
  db: Parameters<typeof chatHandlers>[0],
  workspace = "",
  fixtureReply?: string,
  replyDelayMs = 0,
  figureFixes?: string,
  runner?: Runner,
): void {
  chats = chatHandlers(
    db,
    workspace,
    fixtureReply,
    replyDelayMs,
    figureFixes,
    runner ? { runner, emit: (view) => broadcast("chats.attachment", view) } : undefined,
  );
  setChecksListener((event) => broadcast("chats.checks", event));
}

/** Removes the copies of picked files that a quit in the middle of a request left behind. Nothing reads them again. */
function removeLeftSnapshots(): void {
  if (!existsSync(fileScratch)) return;
  // Nothing here may keep core from starting, and a copy still open elsewhere must not keep the others. The next start
  // tries again.
  const attempt = <T,>(work: () => T): T | undefined => {
    try {
      return work();
    } catch (error) {
      console.warn("pyxis-core: a picked file's copy was not removed", (error as NodeJS.ErrnoException).code);
      return undefined;
    }
  };
  for (const name of attempt(() => readdirSync(fileScratch)) ?? [])
    if (name.startsWith("picked-")) attempt(() => rmSync(join(fileScratch, name), { recursive: true, force: true }));
}

export function bindSources(
  db: Parameters<typeof sourceHandlers>[0],
  workspace: string,
  runner: Runner,
  booksTransport?: BooksTransport,
  /** The app's own data folder, which a linked folder may not lie in. */
  userData?: string,
  /** Recorded replies for naming a linked folder's subjects, in end-to-end runs. */
  run?: NonNullable<Parameters<typeof sourceHandlers>[6]>["run"],
): void {
  fileScratch = join(workspace, "scratch");
  removeLeftSnapshots();
  sources = sourceHandlers(
    db,
    workspace,
    runner,
    (path) => fileGrants.file(path),
    undefined,
    booksTransport,
    { userData, run, onChange: () => broadcast("sources.changed", {}) },
  );
}
