import { contextBridge, ipcRenderer, webUtils } from "electron";
import { isMenuCommand, type MenuLanguage, type NavState } from "../shared/menu";
import { isOpenablePath } from "../shared/reminder";
import {
  mainChannels,
  type Appearance,
  type AutoBackupStatus,
  type OpenDialogOptions,
  type PyxisBridge,
  type ThemeSource,
} from "../shared/bridge";
import type { UpdateInstallView } from "../shared/updates";

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  message: unknown;
};

const coreRestarted = {
  code: "core-restarted",
  messageKey: "errors.coreRestarted",
  params: {},
  detail: "",
};

const aborted = {
  code: "aborted",
  messageKey: "errors.aborted",
  params: {},
  detail: "",
};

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
  "chats.list",
  "chats.read",
]);

let port: MessagePort | null = null;
const pending = new Map<string, Pending>();
const queued: unknown[] = [];
const canceled = new Set<string>();
const broadcasts = new Map<string, Set<(value: unknown) => void>>();
const streams = new Map<string, (event: unknown) => void>();
const portListeners = new Set<() => void>();
let restarted: (() => void) | null = null;
let unavailable = false;
const unavailableListeners = new Set<(value: boolean) => void>();
ipcRenderer.on(mainChannels.coreUnavailable, (_event, value: boolean) => {
  unavailable = value;
  if (value) {
    for (const item of pending.values()) item.reject(coreRestarted);
    pending.clear();
  }
  for (const listener of unavailableListeners) listener(value);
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
  if (message.kind === "stream") {
    streams.get(message.id)?.(message.event);
    return;
  }
  if (message.kind === "end") {
    pending.get(message.id)?.resolve(undefined);
    pending.delete(message.id);
    canceled.delete(message.id);
    streams.delete(message.id);
    return;
  }
  if (message.kind !== "res") return;
  const item = pending.get(message.id);
  if (!item) return;
  pending.delete(message.id);
  canceled.delete(message.id);
  streams.delete(message.id);
  if (message.ok) item.resolve(message.value);
  else item.reject(message.error);
}

function post(message: unknown): void {
  if (port) port.postMessage(message);
  else queued.push(message);
}

// Two reads can also write: a lesson asked to regenerate calls the model again, and exercises asked to generate queue a
// job. Those are not replayed, or a restart would run them twice.
function writes(message: unknown): boolean {
  const { name, input } = message as {
    name?: string;
    input?: { regenerate?: unknown; generate?: unknown };
  };
  return (
    (name === "study.lesson" && input?.regenerate === true) ||
    (name === "study.exercises" && input?.generate === true)
  );
}

ipcRenderer.on("pyxis:port", (event) => {
  const next = event.ports[0];
  if (!next) return;
  const replay: unknown[] = [];
  let droppedWrite = false;
  if (port) {
    for (const [id, item] of pending) {
      const message = item.message as { id?: string; name?: string };
      if (message.id && canceled.has(message.id)) {
        item.reject(aborted);
        pending.delete(id);
        canceled.delete(id);
        streams.delete(id);
        continue;
      }
      if (
        message.name &&
        replayable.has(message.name) &&
        !writes(item.message)
      ) {
        replay.push(item.message);
        continue;
      }
      item.reject(coreRestarted);
      pending.delete(id);
      canceled.delete(id);
      streams.delete(id);
      droppedWrite = true;
    }
  }
  port?.close();
  port = next;
  port.onmessage = (ev: MessageEvent) => handle(ev.data);
  port.start();
  for (const message of queued) port.postMessage(message);
  queued.length = 0;
  for (const message of replay) port.postMessage(message);
  if (droppedWrite) restarted?.();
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
  invoke(name, input) {
    const id = crypto.randomUUID();
    const message = { kind: "req", id, name, input };
    const result = new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject, message });
    });
    post(message);
    return result;
  },
  stream(name, input, onEvent) {
    const id = crypto.randomUUID();
    streams.set(id, onEvent);
    const message = { kind: "req", id, name, input };
    const result = new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject, message });
    });
    post(message);
    return {
      result,
      cancel() {
        canceled.add(id);
        post({ kind: "cancel", id });
      },
    };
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
