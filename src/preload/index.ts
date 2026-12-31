import { contextBridge, ipcRenderer, webUtils } from "electron";
import { isMenuCommand, type MenuLanguage, type NavState } from "../shared/menu";
import { isOpenablePath } from "../shared/reminder";
import {
  mainChannels,
  type Appearance,
  type AutoBackupStatus,
  type CorePause,
  type OpenDialogOptions,
  type PyxisBridge,
  type ThemeSource,
} from "../shared/bridge";
import type { UpdateInstallView } from "../shared/updates";
import { coreRequests } from "./core-requests";

// ponytail: a replacement port replays reads only. A write that died with the core is rejected so it cannot run twice. Upgrade path is a request id stored in the core.
const replayable = new Set([
  "study.quizRead",
  "plans.unfinished",
  "study.reviewSession",
  "plans.build",
  "plans.intro",
  "jobs.list",
  "jobs.finished",
  "engines.overview",
  "engines.models",
  "engines.features",
  "engines.names",
  "engines.roles",
  "engines.capability",
  "study.lesson",
  "study.markdown",
  "study.csv",
  "study.exercises",
  "plans.calendar",
  "plans.list",
  "subjects.list",
  "study.queue",
  "study.subjectCards",
  "study.cardSections",
  "study.cardSettings",
  "study.cardsBuild",
  "study.cardsPlaces",
  "study.gapDrillRead",
  "study.suspended",
  "study.browse",
  "study.mistakes",
  "plans.usage",
  "plans.read",
  "plans.export",
  "plans.mastery",
  "plans.masteryBreakdown",
  "plans.series",
  "plans.openGaps",
  "plans.gapState",
  "plans.simulations",
  "plans.recommend",
  "plans.today",
  "plans.planner",
  "plans.rings",
  "plans.examlessDue",
  "study.dueEverywhere",
  "study.dueLater",
  "profile.get",
  "sources.list",
  "sources.search",
  "sources.chapters",
  "sources.meta",
  "sources.details",
  "sources.passage",
  "sources.places",
  "sources.chapter",
  "sources.viewerDocument",
  "sources.books",
  "sources.linkedFolders",
  "sources.lostImports",
  "chats.list",
  "chats.read",
]);

// Two reads can also write: a lesson asked to regenerate calls the model again, and exercises asked to generate queue a
// job. Those are not replayed, or a restart would run them twice.
function writes(message: { name?: string; input?: unknown }): boolean {
  const input = message.input as { regenerate?: unknown; generate?: unknown } | undefined;
  return (
    (message.name === "study.lesson" && input?.regenerate === true) ||
    (message.name === "study.exercises" && input?.generate === true)
  );
}

const requests = coreRequests((message) => Boolean(message.name && replayable.has(message.name)) && !writes(message));
let port: MessagePort | null = null;
const broadcasts = new Map<string, Set<(value: unknown) => void>>();
const portListeners = new Set<() => void>();
let restarted: (() => void) | null = null;
let unavailable = false;
const unavailableListeners = new Set<(value: boolean) => void>();
ipcRenderer.on(mainChannels.coreUnavailable, (_event, value: boolean) => {
  unavailable = value;
  if (value) requests.unavailable();
  for (const listener of unavailableListeners) listener(value);
});
// Main waits for the answer before it stops core, so no request is on its way to a core that is about to go.
ipcRenderer.on(mainChannels.corePause, (_event, why: CorePause | null) => {
  if (why === null) return requests.resume();
  requests.pause(why);
  ipcRenderer.send(mainChannels.corePause);
});

function handle(data: unknown): void {
  if (!data || typeof data !== "object" || !("kind" in data)) return;
  const message = data as {
    kind: string;
    id?: string;
    ok?: boolean;
    value?: unknown;
    error?: unknown;
    event?: unknown;
    name?: string;
  };
  if (message.kind === "bcast" && message.name) {
    for (const cb of broadcasts.get(message.name) ?? []) cb(message.value);
    return;
  }
  if (!message.id) return;
  if (message.kind === "stream") requests.stream(message.id, message.event);
  else if (message.kind === "end") requests.end(message.id);
  else if (message.kind === "res") requests.answer(message.id, message.ok, message.value, message.error);
}

ipcRenderer.on("pyxis:port", (event) => {
  const next = event.ports[0];
  if (!next) return;
  port?.close();
  port = next;
  port.onmessage = (ev: MessageEvent) => handle(ev.data);
  port.start();
  if (requests.connect(port)) restarted?.();
  for (const cb of portListeners) cb();
});

const bridge: PyxisBridge = {
  platform: process.platform,
  dev: ipcRenderer.sendSync("app:dev") === true,
  systemLanguage: ipcRenderer.sendSync("app:system-language") === "en" ? "en" : "it",
  getAppearance: () => ipcRenderer.invoke(mainChannels.appearanceGet),
  setAppearance: (source: ThemeSource) =>
    ipcRenderer.invoke(mainChannels.appearanceSet, source),
  onAppearance: (cb) => {
    const listener = (_event: unknown, appearance: Appearance) =>
      cb(appearance);
    ipcRenderer.on(mainChannels.appearanceChanged, listener);
    return () =>
      ipcRenderer.removeListener(mainChannels.appearanceChanged, listener);
  },
  openExternal: (url: string) =>
    ipcRenderer.invoke(mainChannels.openExternal, url),
  contextMenu: (items: Array<{ id: string; label: string; enabled?: boolean } | null>, at?: { x: number; y: number }) =>
    ipcRenderer.invoke(mainChannels.contextMenu, items, at),
  openSourceFile: (sourceId: string) =>
    ipcRenderer.invoke(mainChannels.openSourceFile, sourceId),
  revealJobLog: (jobId: string) =>
    ipcRenderer.invoke(mainChannels.revealJobLog, jobId),
  revealLinkedFolder: (folderId: string) =>
    ipcRenderer.invoke(mainChannels.revealLinkedFolder, folderId),
  showOpenDialog: (options: OpenDialogOptions) =>
    ipcRenderer.invoke(mainChannels.openDialog, options),
  grantDroppedFiles: async (files: File[]) => {
    // A file built in script has no path on disk and comes back empty.
    const list = Array.from(files);
    const paths = list.map((file) => webUtils.getPathForFile(file));
    const granted = (await ipcRenderer.invoke(mainChannels.dropGrant, paths)) as {
      paths: string[];
      skipped: number;
      refused: number[];
    };
    // Main says which positions it refused; the names are the dropped files' own, as the student saw them.
    return {
      paths: granted.paths,
      skipped: granted.skipped,
      skippedNames: granted.refused.map((index) => list[index]?.name ?? "").filter(Boolean),
    };
  },
  grantDroppedFolders: (files: File[]) => {
    const paths = Array.from(files, (file) => webUtils.getPathForFile(file));
    return ipcRenderer.invoke(mainChannels.dropFolderGrant, paths);
  },
  openTerminal: (program?: "antigravity") =>
    ipcRenderer.invoke(mainChannels.terminalOpen, program),
  keys: {
    set: (provider: string, key: string) =>
      ipcRenderer.invoke(mainChannels.keysSet, provider, key),
    status: () => ipcRenderer.invoke(mainChannels.keysStatus),
    remove: (provider: string) =>
      ipcRenderer.invoke(mainChannels.keysRemove, provider),
  },
  invoke: (name, input) => requests.send(name, input).result,
  stream(name, input, onEvent) {
    const { id, result } = requests.send(name, input, onEvent);
    return { result, cancel: () => requests.cancel(id) };
  },
  on(name, cb) {
    const set = broadcasts.get(name) ?? new Set();
    set.add(cb);
    broadcasts.set(name, set);
    return () => set.delete(cb);
  },
  onPort(cb) {
    portListeners.add(cb);
    return () => portListeners.delete(cb);
  },
  onCoreRestarted(cb) {
    restarted = cb;
    return () => {
      if (restarted === cb) restarted = null;
    };
  },
  onCoreUnavailable(cb) {
    unavailableListeners.add(cb);
    cb(unavailable);
    return () => {
      unavailableListeners.delete(cb);
    };
  },
  onCorePaused: (cb) => requests.onWaiting(cb),
  retryCore: () => ipcRenderer.invoke(mainChannels.coreRetry),
  killCore: () => ipcRenderer.invoke("dev:killCore"),
  backupWorkspace: () => ipcRenderer.invoke(mainChannels.workspaceBackup),
  restoreWorkspace: (backup) =>
    ipcRenderer.invoke(mainChannels.workspaceRestore, backup),
  workspacePath: () => ipcRenderer.invoke(mainChannels.workspacePath),
  openWorkspace: () => ipcRenderer.invoke(mainChannels.workspaceOpen),
  moveWorkspace: () => ipcRenderer.invoke(mainChannels.workspaceMove),
  wipeWorkspace: (options) => ipcRenderer.invoke(mainChannels.workspaceWipe, options),
  autoBackups: {
    status: () => ipcRenderer.invoke(mainChannels.autoBackupStatus),
    setEnabled: (enabled: boolean) =>
      ipcRenderer.invoke(mainChannels.autoBackupSetEnabled, enabled),
    chooseFolder: () => ipcRenderer.invoke(mainChannels.autoBackupChooseFolder),
    openFolder: () => ipcRenderer.invoke(mainChannels.autoBackupOpenFolder),
    runNow: () => ipcRenderer.invoke(mainChannels.autoBackupRunNow),
    dismissNotice: () => ipcRenderer.invoke(mainChannels.autoBackupDismiss),
    list: () => ipcRenderer.invoke(mainChannels.autoBackupList),
    onStatus: (cb: (status: AutoBackupStatus) => void) => {
      const listener = (_event: unknown, status: AutoBackupStatus) =>
        cb(status);
      ipcRenderer.on(mainChannels.autoBackupChanged, listener);
      return () =>
        ipcRenderer.removeListener(mainChannels.autoBackupChanged, listener);
    },
  },
  reminders: {
    get: () => ipcRenderer.invoke(mainChannels.remindersGet),
    set: (settings) => ipcRenderer.invoke(mainChannels.remindersSet, settings),
  },
  onOpenPath: (cb) => {
    const listener = (_event: unknown, path: unknown) => {
      if (isOpenablePath(path)) cb(path);
    };
    ipcRenderer.on(mainChannels.openPath, listener);
    return () => ipcRenderer.removeListener(mainChannels.openPath, listener);
  },
  fetchPlan: (url: string) => ipcRenderer.invoke(mainChannels.planFetch, url),
  openedPlan: {
    take: () => ipcRenderer.invoke(mainChannels.planFileTake),
    onWaiting: (cb) => {
      const listener = () => cb();
      ipcRenderer.on(mainChannels.planFileWaiting, listener);
      return () => ipcRenderer.removeListener(mainChannels.planFileWaiting, listener);
    },
  },
  saveArtifact: (input) => ipcRenderer.invoke(mainChannels.artifactSave, input),
  saveArtifactWhere: (input) => ipcRenderer.invoke(mainChannels.artifactSaveWhere, input),
  captureView: (rect) => ipcRenderer.invoke(mainChannels.viewCapture, rect),
  exportPdf: (input) => ipcRenderer.invoke(mainChannels.pdfExport, input),
  printData: () => ipcRenderer.invoke(mainChannels.printData),
  printReady: () => ipcRenderer.invoke(mainChannels.printReady),
  checkUpdates: (force) =>
    ipcRenderer.invoke(mainChannels.updatesCheck, force === true),
  setMenuLanguage: (language: MenuLanguage) =>
    ipcRenderer.invoke(mainChannels.menuLanguage, language),
  setImporting: (left) => ipcRenderer.send(mainChannels.importing, left),
  setNavState: (state: NavState) => ipcRenderer.invoke(mainChannels.navState, state),
  onMenuCommand: (cb) => {
    const listener = (_event: unknown, command: unknown) => {
      if (isMenuCommand(command)) cb(command);
    };
    ipcRenderer.on(mainChannels.menuCommand, listener);
    return () => ipcRenderer.removeListener(mainChannels.menuCommand, listener);
  },
  installUpdate: () => ipcRenderer.invoke(mainChannels.updatesInstall),
  cancelUpdate: () => ipcRenderer.invoke(mainChannels.updatesCancel),
  updateState: () => ipcRenderer.invoke(mainChannels.updatesState),
  onUpdateState: (cb) => {
    const listener = (_event: unknown, view: UpdateInstallView) => cb(view);
    ipcRenderer.on(mainChannels.updatesChanged, listener);
    return () =>
      ipcRenderer.removeListener(mainChannels.updatesChanged, listener);
  },
  revealUpdate: () => ipcRenderer.invoke(mainChannels.updatesReveal),
  finishUpdate: (input) => ipcRenderer.invoke(mainChannels.updatesFinish, input),
  reportError: (fields) => ipcRenderer.send(mainChannels.crashReport, fields),
};

contextBridge.exposeInMainWorld("pyxis", bridge);
