import { canSaveKeys, readStoredKeys } from "./decrypt-keys";
import { writeKeyStore } from "./key-store";
import { randomUUID } from "node:crypto";
import {
  droppedFileGrant,
  droppedFolderGrant,
  keepGrant,
  pickedFileGrant,
  type FileGrant,
} from "../core/ipc/file-grants";
import { MAX_DROPPED_FILES, SOURCE_EXTENSIONS } from "../shared/source-types";
import { MAX_LINK_PATHS } from "../shared/linked-folders";
import { fetchPlanText } from "./plan-fetch";
import {
  endsWithMainWindow,
  firstWindowHold,
  leastHeight,
  needsMainWindow,
  placeWindow,
  windowAction,
  windowToKeep,
} from "./main-window";
import { isPlanFileName, planFileFromArgv, readOpenedPlan } from "./plan-open";
import { openTerminal } from "./terminal";
import { stageWorkspaceMove, switchWorkspace } from "./workspace-move";
import {
  AutoBackups,
  checkBackupDestination,
  checkBackupFolder,
  startLiveBackupWorker,
} from "./auto-backup";
import { commitRestore, RestoreRecoveryRequired } from "./restore-commit";
import { ImportGuard, leaveImportDialog } from "./leave-import";
import { pageGoneDialog, PageRecovery } from "./page-recovery";
import { StudyReminders } from "./reminders";
import {
  isReminderTime,
  reminderText,
  type ReminderSummary,
} from "../shared/reminder";
import { createCoreRetry } from "./core-retry";
import { coreExited, stopCoreProcess, watchCoreExit } from "./core-stop";
import { toolProcesses } from "./tool-processes";
import type { ToolProcess } from "../shared/tool-process";
import type { RestoreOutcome } from "../core/share/backup";
import packageMetadata from "../../package.json";
import { githubRepository, releaseChecker } from "./updates";
import { applySpellCheckerLanguages } from "./spellcheck";
import { buildMenuTemplate, contextMenuAnchor, contextMenuItems, textMenuPopupOptions, textMenuTemplate } from "./menu";
import {
  isMenuLanguage,
  isNavState,
  type MenuCommand,
  type MenuLanguage,
  type NavState,
} from "../shared/menu";
import { updateInstaller } from "./update-install";
import { updateSeam } from "./update-fixture";
import { execFile, spawn } from "node:child_process";
import { registerArtifactHandlers } from "./artifacts";
import { invalidateRuntime } from "./runtime-pack";
import {
  configurePythonRuntime,
  disposePythonRuntime,
  handleRuntimeRequest,
  pythonTestHandle,
} from "./python-runtime";
import { configureDrawRuntime, disposeDrawRuntime, drawTestHandle } from "./draw-runtime";
import { registerRuntimeProtocol } from "./runtime-protocol";
import {
  app,
  crashReporter,
  BrowserWindow,
  dialog,
  Menu,
  ipcMain,
  MessageChannelMain,
  nativeTheme,
  Notification,
  protocol,
  safeStorage,
  screen,
  session,
  shell,
  utilityProcess,
  type IpcMainInvokeEvent,
  type UtilityProcess,
} from "electron";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { openCopies } from "./open-copies";
import { inside } from "../core/path-inside";
import { Worker } from "node:worker_threads";
import { registerBlobProtocol } from "./blob-protocol";
import { rendererCsp } from "./csp";
import { APP_PAGE, APP_SCHEME, appPrivileges, registerAppProtocol } from "./app-protocol";
import { carryStorage } from "./carried-storage";
import {
  CoreConsent,
  CRASH_ENDPOINT,
  CrashReports,
  discardUnconsentedDumps,
  type ReportMeta,
} from "./crash-reports";
import { watchProcessErrors } from "../core/process-errors";
import { errorFields } from "../shared/error-fields";
import {
  recoverInterruptedWipe,
  wipePending,
  wipeWorkspace,
} from "../core/share/wipe";
import {
  ensureWorkspace,
  ensureWorkspaceDirs,
  configuredWorkspacePath,
  saveWorkspacePath,
} from "./workspace";
import {
  mainChannels,
  type Appearance,
  type AutoBackupStatus,
  type CorePause,
  type OpenDialogOptions,
  type ThemeSource,
} from "../shared/bridge";

// The dev server's address comes from electron-vite. An installed app never takes it, so a variable set on launch can't
// load another page with the bridge.
const devRendererUrl = app.isPackaged ? undefined : process.env["ELECTRON_RENDERER_URL"];
const isDev = !!devRendererUrl;

function e2eSeam(): boolean {
  // ponytail: a normal install ignores these paths. The dist test sets PYXIS_E2E=1.
  return !app.isPackaged || process.env["PYXIS_E2E"] === "1";
}
/**
 * The interface language a new profile starts in: the first of Italian or English in the computer's preferred
 * languages, and English when neither is listed. Tests pin Italian, the language their copy is written in, unless
 * they list system languages themselves.
 */
function systemLanguage(): "it" | "en" {
  const testing = e2eSeam() && process.env["PYXIS_E2E"] === "1";
  const forced = testing ? process.env["PYXIS_E2E_SYSTEM_LANGUAGES"] : undefined;
  const preferred = forced?.split(",") ?? (testing ? ["it"] : app.getPreferredSystemLanguages());
  for (const tag of preferred) {
    const primary = tag.trim().toLowerCase().split(/[-_]/)[0];
    if (primary === "it" || primary === "en") return primary;
  }
  return "en";
}
const userDataOverride = process.env["PYXIS_USER_DATA"];
if (userDataOverride) app.setPath("userData", userDataOverride);
// One Pyxis per profile folder. A second copy would open the same database, mark the first one's running jobs as
// interrupted and run them twice, and a move or restore in one would pull the folder from under the other.
const primaryInstance = app.requestSingleInstanceLock();
if (!primaryInstance) app.quit();
// CI keeps the dumps of every test in one folder to name the faulting module (scripts/minidump-fault.mjs).
const crashDirSeam = e2eSeam() && process.env.PYXIS_E2E === "1" && !!process.env.PYXIS_CRASH_DIR;
if (crashDirSeam) {
  mkdirSync(process.env.PYXIS_CRASH_DIR!, { recursive: true });
  app.setPath("crashDumps", resolve(process.env.PYXIS_CRASH_DIR!));
}

/**
 * Where crash reports go: the Worker in `crash-worker/` for an installed app. Tests may name a server on 127.0.0.1 and
 * otherwise send nothing, and a development build sends nothing.
 */
function crashEndpoint(): string | null {
  if (e2eSeam() && process.env["PYXIS_E2E"] === "1") {
    const forced = process.env["PYXIS_E2E_CRASH_ENDPOINT"];
    return forced && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(forced) ? forced : null;
  }
  return app.isPackaged ? CRASH_ENDPOINT : null;
}
const crashEndpointUrl = crashEndpoint();
// The switch lives in the workspace database, which core owns. Main keeps the last value core reported in
// userData/crash-reports.json, but that copy can be stale (a restore, a workspace from another computer), so nothing
// leaves until core has read the profile and sent `crash-consent`: JavaScript errors wait in memory, and Crashpad
// starts with uploads off. A restore or a wipe suspends sending the same way until the new workspace's core answers.
const crashReports = new CrashReports({
  file: join(app.getPath("userData"), "crash-reports.json"),
  endpoint: crashEndpointUrl,
  meta: {
    appVersion: app.getVersion(),
    electronVersion: process.versions.electron,
    os: process.platform as ReportMeta["os"],
    arch: process.arch as ReportMeta["arch"],
  },
  roots: () => ({
    app: [app.getAppPath(), process.resourcesPath, dirname(process.execPath)],
    workspace: workspacePath,
    userData: app.getPath("userData"),
    home: app.getPath("home"),
  }),
  setUploads: (on) => {
    if (crashReporterOn) crashReporter.setUploadToServer(crashEndpointUrl !== null && on);
  },
});
watchProcessErrors("pyxis", (fields) => crashReports.capture("main", fields));
const crashReporterOn = primaryInstance && (crashEndpointUrl !== null || crashDirSeam);
if (crashReporterOn) {
  // Dumps written while the switch was off must never go, so they are deleted before Crashpad can see them. Crashpad
  // marks the dumps it finds while uploads are off as done without sending them; a dump left from an earlier session
  // can be lost that way, which is the price of sending nothing before core has answered.
  if (!crashDirSeam)
    discardUnconsentedDumps(app.getPath("crashDumps"), crashReports.enabled ? crashReports.since : null);
  crashReporter.start({
    ...(crashEndpointUrl ? { submitURL: `${crashEndpointUrl}/minidump` } : {}),
    // electron-builder's productName, which the Worker requires. Named here because an unpackaged run says "Electron".
    productName: "PoliTost Pyxis",
    // Turned on through crashReports.setConsent once core says the switch is on.
    uploadToServer: false,
    // At most one upload an hour on macOS and Windows; Linux ignores it.
    rateLimit: true,
  });
}

/** Which core's `crash-consent` counts. See CoreConsent and CrashReports.suspend. */
const coreConsent = new CoreConsent<UtilityProcess>(crashReports);

/**
 * Tests only (PYXIS_E2E_CONSENT_HOLD=1): `crash-consent` from core waits while the test holds it, so the test can raise
 * errors at a known point of a restore, after the old core has gone and before the new one's switch applies. The test
 * calls these through app.evaluate (tests/e2e/crash-reports.spec.ts).
 */
const consentHold =
  e2eSeam() && process.env["PYXIS_E2E"] === "1" && process.env["PYXIS_E2E_CONSENT_HOLD"] === "1"
    ? { held: false, waiting: [] as Array<() => void> }
    : null;
if (consentHold)
  Object.assign(globalThis, {
    pyxisE2eHoldConsent: () => {
      consentHold.held = true;
    },
    pyxisE2eConsentWaiting: () => consentHold.waiting.length,
    pyxisE2eReleaseConsent: () => {
      consentHold.held = false;
      for (const apply of consentHold.waiting.splice(0)) apply();
    },
  });

protocol.registerSchemesAsPrivileged([
  { scheme: APP_SCHEME, privileges: appPrivileges },
  {
    scheme: "pyxis-blob",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
  {
    scheme: "pyxis-runtime",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

type AppearanceFile = { source: ThemeSource };

function userFile(name: string): string {
  return join(app.getPath("userData"), name);
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

function readAppearanceSource(): ThemeSource {
  const saved = readJson<AppearanceFile>(userFile("appearance.json"));
  if (
    saved?.source === "dark" ||
    saved?.source === "light" ||
    saved?.source === "system"
  )
    return saved.source;
  return "system";
}

function resolvedTheme(): "dark" | "light" {
  return nativeTheme.shouldUseDarkColors ? "dark" : "light";
}

function appearance(): Appearance {
  return { source: readAppearanceSource(), resolved: resolvedTheme() };
}

function applyAppearance(source: ThemeSource): Appearance {
  nativeTheme.themeSource = source;
  writeFileSync(userFile("appearance.json"), JSON.stringify({ source }));
  return appearance();
}

function allowedExternal(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === "http:" ||
      parsed.protocol === "https:" ||
      parsed.protocol === "mailto:"
    );
  } catch {
    return false;
  }
}

function installCsp(): void {
  const csp = rendererCsp(
    devRendererUrl,
  );

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        "Content-Security-Policy": [csp],
      },
    });
  });
}

function installNavigationGuards(): void {
  app.on("web-contents-created", (_event, contents) => {
    contents.setWindowOpenHandler(({ url }) => {
      if (allowedExternal(url)) void shell.openExternal(url);
      return { action: "deny" };
    });
    // Only the app's own page may load. A dropped or linked file would otherwise replace it and get the bridge.
    contents.on("will-navigate", (event, url) => {
      const devOrigin = devRendererUrl;
      if (devOrigin && url.startsWith(devOrigin)) return;
      if (url.split("#")[0] === APP_PAGE) return;
      event.preventDefault();
    });
  });
}

const rendererRoot = join(import.meta.dirname, "../renderer");

// A study app needs no camera, microphone, location, notifications or devices, so pages never get them.
// Everything else (clipboard, fullscreen…) keeps Electron's default.
const deniedPermissions = new Set([
  "media",
  "display-capture",
  "geolocation",
  "notifications",
  "midi",
  "midiSysex",
  "hid",
  "serial",
  "usb",
  "idle-detection",
  "mediaKeySystem",
  "speaker-selection",
  "window-management",
]);
function installPermissionHandlers(): void {
  session.defaultSession.setPermissionRequestHandler(
    (_contents, permission, callback) =>
      callback(!deniedPermissions.has(permission)),
  );
  session.defaultSession.setPermissionCheckHandler(
    (_contents, permission) => !deniedPermissions.has(permission),
  );
}

let mainWindow: BrowserWindow | null = null;
let coreChild: UtilityProcess | null = null;
let coreRestartFailures = 0;
let holdCore = false;
let workspaceBusy = false;
let archiveSettled = Promise.resolve();
let releaseArchive = () => {};

/**
 * A restore could be neither committed nor rolled back, so the live folder may be a copy the next launch deletes. Core
 * stays stopped and nothing takes the workspace until Pyxis restarts and its startup recovery decides.
 */
let restoreRecoveryRequired = false;

function occupyWorkspace(): () => void {
  if (restoreRecoveryRequired) throw new Error("restore-recovery-required");
  if (workspaceBusy) throw new Error("workspace-busy");
  workspaceBusy = true;
  archiveSettled = new Promise((resolve) => {
    releaseArchive = resolve;
  });
  return () => {
    workspaceBusy = false;
    releaseArchive();
  };
}
let quitting = false;
let workspacePath = "";
let autoBackups: AutoBackups | null = null;

/** Takes the workspace for a manual backup, restore, move or wipe. A running automatic backup gives way to it. */
async function takeWorkspace(): Promise<() => void> {
  const release = occupyWorkspace();
  try {
    await autoBackups?.stop();
  } catch (error) {
    release();
    throw error;
  }
  return release;
}

/** Documents, or the test folder in unpackaged and e2e builds. Falls back to ~/Documents if the OS has none. */
function documentsFolder(): string | null {
  if (e2eSeam() && process.env["PYXIS_E2E"] === "1")
    return process.env["PYXIS_E2E_DOCUMENTS"] || null;
  try {
    return app.getPath("documents");
  } catch {
    return join(app.getPath("home"), "Documents");
  }
}

function setUpAutoBackups(): void {
  const documents = documentsFolder();
  autoBackups = new AutoBackups({
    stateFile: userFile("backups.json"),
    defaultFolder: () =>
      join(documents ?? app.getPath("documents"), "Pyxis backups"),
    workspace: () => workspacePath,
    userData: app.getPath("userData"),
    // Until core reports ready, pyxis.db can exist without its tables; a copy then would fail and wait an hour.
    busy: () =>
      workspaceBusy ||
      !coreChild ||
      keysReadyFor !== coreChild ||
      coreExited(coreChild),
    start: (zip, waitForJobs, requireData) =>
      startLiveBackupWorker(
        join(import.meta.dirname, "archive-worker.js"),
        workspacePath,
        zip,
        waitForJobs,
        requireData,
      ),
    verify: verifyArchives,
    changed: (status: AutoBackupStatus) =>
      mainWindow?.webContents.send(mainChannels.autoBackupChanged, status),
    log: (message) => console.warn(message),
  });
  // Tests that do not name a Documents folder never back up on their own, so they cannot write into the real one.
  if (!documents) return;
  const testing = e2eSeam() && process.env["PYXIS_E2E"] === "1";
  // The first check waits a minute so it does not compete with startup, then checks every 10 minutes. Tests check
  // every 2 s: a first check that finds core still starting or a job running is postponed, and a slow runner must not
  // wait 10 minutes for the next one.
  autoBackups.start(testing ? 1000 : 60_000, testing ? 2000 : 10 * 60_000);
}

let reminders: StudyReminders | null = null;
/** Notifications stay referenced until the student acts on them or the system drops them, or they could be collected first. */
const shownReminders = new Set<Notification>();

/** The page a reminder asked for before startup had made its first window, which opens on that page. */
let waitingAppPath: string | null = null;

/** Brings the window forward and opens a page in it. After the last window closed on macOS, a new one starts there. */
function openAppPath(path: string): void {
  const action = windowAction(mainWindow, startupWindowCreated);
  if (action === "wait") {
    waitingAppPath = path;
    return;
  }
  if (action === "create") {
    createWindow(path);
    return;
  }
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
  mainWindow.webContents.send(mainChannels.openPath, path);
}

function showReminder(summary: ReminderSummary): void {
  if (!Notification.isSupported()) return;
  const { title, body } = reminderText(menuLanguage ?? systemLanguage(), summary);
  const note = new Notification({ title, body });
  shownReminders.add(note);
  note.once("click", () => {
    shownReminders.delete(note);
    openAppPath(summary.planId ? `/plans/${summary.planId}` : "/cards/due");
  });
  note.once("close", () => shownReminders.delete(note));
  note.show();
}

/**
 * Asks core which file a Library source's original is, by the source's id. Null when core is not up or the source has
 * no file it can open, so the window can never have a path of its own choosing opened.
 */
function askCoreForSourceFile(sourceId: string): Promise<SourceFile | null> {
  const child = coreChild;
  if (!child || coreExited(child) || keysReadyFor !== child || holdCore) return Promise.resolve(null);
  return new Promise((resolve) => {
    const id = randomUUID();
    const done = (file: SourceFile | null) => {
      clearTimeout(timer);
      child.off("message", listener);
      resolve(file);
    };
    const listener = (data: {
      type?: string;
      id?: string;
      file?: { path?: unknown; name?: unknown; stored?: unknown; sha?: unknown } | null;
    }) => {
      if (data?.type !== "source-file-path" || data.id !== id) return;
      const file = data.file;
      done(
        file && typeof file.path === "string" && typeof file.name === "string"
          ? { path: file.path, name: file.name, stored: file.stored === true, sha: typeof file.sha === "string" ? file.sha : null }
          : null,
      );
    };
    const timer = setTimeout(() => done(null), 10_000);
    child.on("message", listener);
    try {
      child.postMessage({ type: "source-file-query", id, sourceId });
    } catch {
      done(null);
    }
  });
}

type SourceFile = { path: string; name: string; stored: boolean; sha: string | null };

/** The copies of stored files "Apri il file" handed to the system's apps (`open-copies.ts`). Set once userData is known. */
let sourceCopies: ReturnType<typeof openCopies> | null = null;
let checkingCopies: Promise<void> | null = null;
let copiesChangedAgain = false;

/**
 * Removes the copies of files core no longer has in the Library: removed, replaced, or gone with an unlinked folder.
 * Core says when that may have happened (`library-changed`); a check asked for while one runs runs again after it.
 */
function checkSourceCopies(): void {
  const copies = sourceCopies;
  if (!copies || copies.list().length === 0) return;
  if (checkingCopies) {
    copiesChangedAgain = true;
    return;
  }
  checkingCopies = copies
    .prune(async (copy) => {
      const file = await askCoreForSourceFile(copy.sourceId);
      return file !== null && file.stored && file.sha === copy.sha;
    })
    .then(
      (left) => {
        if (left) console.warn(`pyxis: ${left} opened copies are still held, removed at quit or the next start`);
      },
      (error: unknown) => console.warn("pyxis: opened copies not checked", error instanceof Error ? error.message : "unknown"),
    )
    .finally(() => {
      checkingCopies = null;
      if (copiesChangedAgain) {
        copiesChangedAgain = false;
        checkSourceCopies();
      }
    });
}

/** Removes every opened copy: the workspace is wiped or replaced, or the app quits or starts. Held ones stay for later. */
function removeSourceCopies(): void {
  try {
    const left = sourceCopies?.removeAll() ?? 0;
    if (left) console.warn(`pyxis: ${left} opened copies are still held, removed at the next start`);
  } catch (error) {
    console.warn("pyxis: opened copies not removed", error instanceof Error ? error.message : "unknown");
  }
}

/** Tests only: the files "Apri il file" would have handed to the system, read through app.evaluate. */
const openedSourceFiles: Array<{ sourceId: string; name: string; stored: boolean; path: string }> = [];
if (e2eSeam() && process.env["PYXIS_E2E"] === "1") Object.assign(globalThis, { pyxisE2eOpenedFiles: () => openedSourceFiles });
// The drawing window's handle, for the specs that check what it does with hostile text (tests/e2e/drawing.spec.ts).
if (e2eSeam() && process.env["PYXIS_E2E"] === "1") Object.assign(globalThis, { pyxisE2eDraw: drawTestHandle(), pyxisE2ePython: pythonTestHandle() });

/** Asks core for the cards due now. null: core is not up, so the check runs again in a minute. */
function askCoreForReminder(): Promise<{ summary: ReminderSummary | null } | null> {
  const child = coreChild;
  if (!child || coreExited(child) || keysReadyFor !== child || holdCore)
    return Promise.resolve(null);
  return new Promise((resolve) => {
    const id = randomUUID();
    const done = (answer: { summary: ReminderSummary | null } | null) => {
      clearTimeout(timer);
      child.off("message", listener);
      resolve(answer);
    };
    const listener = (data: { type?: string; id?: string; ok?: boolean; summary?: ReminderSummary | null }) => {
      if (data?.type === "reminder-result" && data.id === id)
        done(data.ok ? { summary: data.summary ?? null } : null);
    };
    const timer = setTimeout(() => done(null), 10_000);
    child.on("message", listener);
    try {
      child.postMessage({ type: "reminder-query", id });
    } catch {
      done(null);
    }
  });
}

/**
 * Asks core where a linked folder is, by its id. Null when core is not up or no linked folder has that id, so the
 * window can never have a path of its own choosing opened.
 */
function askCoreForLinkedFolder(folderId: string): Promise<string | null> {
  const child = coreChild;
  if (!child || coreExited(child) || keysReadyFor !== child || holdCore) return Promise.resolve(null);
  return new Promise((resolve) => {
    const id = randomUUID();
    const done = (path: string | null) => {
      clearTimeout(timer);
      child.off("message", listener);
      resolve(path);
    };
    const listener = (data: { type?: string; id?: string; path?: unknown }) => {
      if (data?.type === "linked-folder-path" && data.id === id) done(typeof data.path === "string" ? data.path : null);
    };
    const timer = setTimeout(() => done(null), 10_000);
    child.on("message", listener);
    try {
      child.postMessage({ type: "linked-folder-query", id, folderId });
    } catch {
      done(null);
    }
  });
}

function setUpReminders(): void {
  reminders = new StudyReminders({
    stateFile: userFile("reminders.json"),
    query: askCoreForReminder,
    show: showReminder,
    busy: () => workspaceBusy,
    log: (message) => console.warn(message),
  });
  // Tests that ask for no Documents folder also keep out of the notification center.
  if (documentsFolder() === null && e2eSeam() && process.env["PYXIS_E2E"] === "1") return;
  reminders.start();
}

function broadcastAppearance(): void {
  const value = appearance();
  for (const win of BrowserWindow.getAllWindows()) {
    win.webContents.send(mainChannels.appearanceChanged, value);
  }
}

function savedWindowBounds(): {
  width: number;
  height: number;
  x?: number;
  y?: number;
  maximized: boolean;
} {
  const saved = readJson<{
    width?: number;
    height?: number;
    x?: number;
    y?: number;
    maximized?: boolean;
  }>(userFile("window.json"));
  const place = placeWindow(
    { width: saved?.width ?? 1280, height: saved?.height ?? 832, x: saved?.x, y: saved?.y },
    screen.getAllDisplays().map((display) => display.workArea),
    screen.getPrimaryDisplay().workArea,
  );
  return { ...place, maximized: saved?.maximized === true };
}

function createWindow(route?: string): void {
  const hiddenTest = e2eSeam() && process.env["PYXIS_E2E_HIDDEN"] === "1";
  const { maximized, ...bounds } = savedWindowBounds();
  const theme = resolvedTheme();
  mainWindow = new BrowserWindow({
    ...bounds,
    // Half of a 1280 px screen, so Pyxis fits beside another window.
    minWidth: 640,
    minHeight: leastHeight(screen.getAllDisplays()),
    show: false,
    backgroundColor: theme === "dark" ? "#0d1015" : "#f5f4ef",
    title: "Pyxis",
    // Windows and Linux show the menu bar only while Alt is held.
    autoHideMenuBar: true,
    ...(process.platform === "darwin"
      ? {
          titleBarStyle: "hiddenInset" as const,
          trafficLightPosition: { x: 16, y: 22 },
        }
      : {}),
    webPreferences: {
      preload: join(import.meta.dirname, "../preload/index.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      ...(hiddenTest ? { backgroundThrottling: false, offscreen: true } : {}),
    },
  });

  if (!hiddenTest)
    mainWindow.once("ready-to-show", () => {
      if (maximized) mainWindow?.maximize();
      // `maximize` shows the window too, but on macOS without giving it the focus.
      mainWindow?.show();
    });
  // Electron gives a page no right-click menu: this is the one for text (edit items, spelling, Copia on a selection), in
  // the app's language. The window's own menus prevent the page's `contextmenu`, and Chromium then sends no event here.
  const contents = mainWindow.webContents;
  contents.on("context-menu", (_event, params) => {
    const template = textMenuTemplate(params, menuLanguage ?? systemLanguage(), {
      replace: (word) => contents.replaceMisspelling(word),
      learn: (word) => void contents.session.addWordToSpellCheckerDictionary(word),
    });
    if (!template || !mainWindow || mainWindow.isDestroyed()) return;
    Menu.buildFromTemplate(template).popup(textMenuPopupOptions(mainWindow, params));
  });
  mainWindow.webContents.on("did-finish-load", () => {
    pageReady = true;
    rendererPortFor = null;
    // A page loaded while core is stopped on purpose says so too.
    if (corePause) contents.send(mainChannels.corePause, corePause);
    connectRenderer();
  });

  // shortcut: on Linux a size changed less than half a second before maximising is not kept, since it is not yet saved;
  // keep it on every resize if that shows up.
  let kept = { ...mainWindow.getBounds(), ...(maximized ? { maximized: true as const } : {}) };
  const saveBounds = (): void => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    kept = windowToKeep(mainWindow, kept);
    writeFileSync(userFile("window.json"), JSON.stringify(kept));
  };
  // Moving or resizing fires many events a second; write once the window settles, and once more on close.
  let boundsTimer: NodeJS.Timeout | undefined;
  const saveBoundsSoon = (): void => {
    clearTimeout(boundsTimer);
    boundsTimer = setTimeout(saveBounds, 500);
  };
  // Electron's `swipe` is the old three-finger swipe event, which its documentation says macOS sends only when the
  // trackpad's "Swipe between pages" is set to "Swipe with two or three fingers", and which most trackpads no longer are.
  // Electron documents no event for the two-finger gesture. It does what Indietro and Avanti do; the renderer decides
  // whether it may.
  mainWindow.on("swipe", (_event, direction) => {
    if (direction === "left") sendMenuCommand("back");
    else if (direction === "right") sendMenuCommand("forward");
  });
  mainWindow.on("resize", saveBoundsSoon);
  mainWindow.on("move", saveBoundsSoon);
  mainWindow.on("close", (event) => {
    if (importGuard.holds(() => mainWindow?.close())) {
      event.preventDefault();
      return;
    }
    clearTimeout(boundsTimer);
    saveBounds();
  });
  // On macOS the app outlives its window; core restart messages must not reach a destroyed one. Elsewhere the app is
  // its main window: the hidden windows that run work for it stay open after they answer, so `window-all-closed` cannot
  // be what ends it (see `main-window.ts`).
  // A reload or a crash ends what the page was adding.
  mainWindow.webContents.on("did-start-navigation", (details) => {
    if (details.isMainFrame && !details.isSameDocument) importGuard.reset();
  });
  const recovery = recoverPage(mainWindow, hiddenTest);
  mainWindow.webContents.on("render-process-gone", (_event, details) => {
    importGuard.reset();
    if (!quitting) recovery.gone(details.reason);
  });
  mainWindow.on("closed", () => {
    mainWindow = null;
    importGuard.reset();
    if (endsWithMainWindow(process.platform)) app.quit();
  });

  const hash = route ?? process.env["PYXIS_ROUTE"];
  if (devRendererUrl) {
    const url = new URL(devRendererUrl);
    if (hash) url.hash = hash;
    void mainWindow.loadURL(url.toString());
  } else {
    const url = new URL(APP_PAGE);
    if (hash) url.hash = hash;
    void mainWindow.loadURL(url.toString());
  }
}

/** Loads the window's page again when its process dies, and asks when that does not hold (see `page-recovery.ts`). */
function recoverPage(win: BrowserWindow, hiddenTest: boolean): PageRecovery {
  return new PageRecovery({
    // Not from inside the event that says the old process is gone.
    reload: () =>
      setImmediate(() => {
        if (!win.isDestroyed()) win.webContents.reload();
      }),
    ask: async () => {
      // A page that died before it was ever shown: on macOS a hidden window's sheet would not be seen.
      if (!hiddenTest && !win.isDestroyed()) win.show();
      const { response } = await dialog.showMessageBox(win, pageGoneDialog(menuLanguage ?? systemLanguage()));
      return response === 0;
    },
    quit: () => app.quit(),
  });
}

function storedKeys(): { anthropic?: string; openai?: string } {
  const stored = readJson<Record<string, string>>(userFile("keys.json")) ?? {};
  return readStoredKeys(stored, safeStorage);
}

let keysChain: Promise<void> = Promise.resolve();
let pageReady = false;
let keysReadyFor: UtilityProcess | null = null;
let rendererPortFor: UtilityProcess | null = null;

function pushKeys(removedProvider?: string): Promise<void> {
  const run = keysChain.then(() => deliverKeys(removedProvider));
  keysChain = run.catch(() => undefined);
  return run;
}

function deliverKeys(removedProvider?: string): Promise<void> {
  const child = coreChild;
  // The next core gets the stored keys as it starts.
  if (!child || (holdCore && coreExited(child))) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.off("message", onMessage);
      reject(new Error("core-busy"));
    }, 3000);
    const onMessage = (data: { type?: string }) => {
      if (data?.type !== "keys-applied") return;
      clearTimeout(timer);
      child.off("message", onMessage);
      resolve();
    };
    child.on("message", onMessage);
    child.postMessage({ type: "keys", ...storedKeys(), removedProvider });
  });
}

const pickedGrants = new Map<string, FileGrant>();
async function grantPickedPaths(paths: string[]): Promise<void> {
  return grantFiles(paths.map(pickedFileGrant));
}
async function grantFiles(grants: FileGrant[]): Promise<void> {
  for (const grant of grants) keepGrant(pickedGrants, grant);
  const child = coreChild;
  // While core is stopped on purpose the next one takes the grants as it starts, before the request that needs them.
  if (holdCore && (!child || coreExited(child))) return;
  if (!child || coreExited(child)) throw new Error("core-busy");
  const id = randomUUID();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.off("message", applied);
      reject(new Error("core-busy"));
    }, 3000);
    const applied = (data: { type?: string; id?: string }) => {
      if (data.type !== "file-grants-applied" || data.id !== id) return;
      clearTimeout(timer);
      child.off("message", applied);
      resolve();
    };
    child.on("message", applied);
    child.postMessage({ type: "file-grants", id, grants });
  });
}

function connectRenderer(): void {
  if (
    !pageReady ||
    !coreChild ||
    coreExited(coreChild) ||
    keysReadyFor !== coreChild ||
    rendererPortFor === coreChild ||
    !mainWindow ||
    mainWindow.isDestroyed()
  ) {
    return;
  }
  rendererPortFor = coreChild;
  // The new port ends the pause in the window too.
  corePause = null;
  if (e2eSeam()) console.error("pyxis-e2e: renderer connected", coreChild.pid);
  const { port1, port2 } = new MessageChannelMain();
  coreChild.postMessage({ type: "renderer-port" }, [port1]);
  mainWindow.webContents.postMessage("pyxis:port", null, [port2]);
}

/** Why core is stopped on purpose, from the moment the window is told until it has the next core's port. */
let corePause: CorePause | null = null;
/** A window that doesn't answer, because its page is stuck or loading, must not hold the pause up. */
const PAUSE_ANSWER_MS = 1_000;

/** Tells the window that core is about to stop on purpose, and waits until it holds its requests for the next one. */
function holdRequests(why: CorePause): Promise<void> {
  corePause = why;
  const contents = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents : null;
  if (!contents || !pageReady || contents.isCrashed()) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      ipcMain.off(mainChannels.corePause, answered);
      resolve();
    };
    const answered = (event: Electron.IpcMainEvent) => {
      if (event.sender === contents) done();
    };
    const timer = setTimeout(done, PAUSE_ANSWER_MS);
    ipcMain.on(mainChannels.corePause, answered);
    contents.send(mainChannels.corePause, why);
  });
}

/** Core stays stopped until the student presses Riprova, or for good: the window says so and nothing waits any longer. */
function tellCoreUnavailable(): void {
  corePause = null;
  mainWindow?.webContents.send(mainChannels.coreUnavailable, true);
}

/** Core was not stopped after all: the window goes on with it. */
function releaseRequests(): void {
  corePause = null;
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(mainChannels.corePause, null);
}

const CORE_READY_TIMEOUT_MS = 30_000;

function waitForCoreReady(
  child: UtilityProcess,
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const done = (err?: Error) => {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("exit", onExit);
      if (err) reject(err);
      else resolve();
    };
    const onMessage = (data: { type?: string; reason?: string }) => {
      if (data?.type === "core-ready") done();
      else if (data?.type === "core-failed")
        done(
          new Error(
            data.reason === "workspace-newer"
              ? "workspace-newer"
              : "core-bootstrap-failed",
          ),
        );
    };
    const onExit = () => done(new Error("core-exited"));
    const timer = setTimeout(
      () => done(new Error("core-ready-timeout")),
      timeoutMs,
    );
    child.on("message", onMessage);
    child.once("exit", onExit);
  });
}

/** The programs each running core started. */
const coreTools = new Map<UtilityProcess, ReturnType<typeof toolProcesses>>();

function startCore(strict = false): Promise<void> {
  let startupFailed = false;
  const captureLogs =
    e2eSeam() &&
    process.env.PYXIS_E2E === "1" &&
    process.env.PYXIS_E2E_CORE_STDIO !== "inherit";
  const child = utilityProcess.fork(join(import.meta.dirname, "core.js"), [], {
    serviceName: "pyxis-core",
    stdio: captureLogs ? "pipe" : "inherit",
  });
  if (captureLogs) {
    child.stdout?.on("data", (chunk) => process.stdout.write(chunk));
    child.stderr?.on("data", (chunk) => process.stderr.write(chunk));
  }
  coreChild = child;
  coreConsent.started(child);
  configurePythonRuntime(workspacePath);
  configureDrawRuntime(workspacePath);
  watchCoreExit(child);
  // What core started ends with it, however core ended.
  const tools = toolProcesses();
  coreTools.set(child, tools);
  child.on("message", (data: { type?: string; tool?: ToolProcess; pid?: number }) => {
    if (data?.type === "tool-started" && data.tool) tools.started(data.tool);
    else if (data?.type === "tool-ended" && data.pid !== undefined) tools.ended(data.pid);
  });
  child.once("exit", () => {
    tools.coreEnded();
    coreTools.delete(child);
  });
  let childExited = false;
  child.once("exit", () => {
    childExited = true;
  });
  function runtimeReply(message: unknown): void {
    if (childExited || coreChild !== child || quitting || holdCore) return;
    try {
      child.postMessage(message);
    } catch {
      /* The utility process may already have exited. */
    }
  }
  child.on(
    "message",
    (data: {
      type?: string;
      id?: string;
      operation?: string;
      payload?: unknown;
      deadline?: unknown;
    }) => {
      if (
        childExited ||
        coreChild !== child ||
        quitting ||
        holdCore ||
        data.type !== "runtime-request" ||
        !data.id ||
        !data.operation
      )
        return;
      void handleRuntimeRequest(
        data.operation,
        data.payload,
        typeof data.deadline === "number" ? data.deadline : undefined,
      ).then(
        (result) =>
          runtimeReply({ type: "runtime-result", id: data.id, result }),
        (error: unknown) =>
          runtimeReply({
            type: "runtime-result",
            id: data.id,
            error:
              error instanceof Error ? error.message : "runtime-unavailable",
          }),
      );
    },
  );
  // Crash reports: the switch as core read it, and core's own uncaught errors. An error from a core that is already
  // being replaced is still an error, so only the switch is tied to the current core. The switch takes effect at once.
  child.on("message", (data: { type?: string; enabled?: unknown }) => {
    if (data?.type === "crash-consent" && typeof data.enabled === "boolean") {
      const enabled = data.enabled;
      if (consentHold?.held) consentHold.waiting.push(() => coreConsent.report(child, enabled));
      else coreConsent.report(child, enabled);
    } else if (data?.type === "js-error") crashReports.capture("core", errorFields(data));
    else if (data?.type === "library-changed" && child === coreChild) checkSourceCopies();
  });
  keysReadyFor = null;
  rendererPortFor = null;
  let timedOut = false;
  // Generous: slow disks or antivirus can delay the synchronous DB open.
  const healthy = waitForCoreReady(child, CORE_READY_TIMEOUT_MS);
  child.postMessage({
    type: "bootstrap",
    workspacePath,
    // A linked study folder may not lie inside the app's own data.
    userDataPath: app.getPath("userData"),
    // The model file is fetched from the branch of this build: `next` for a pre-release, `main` for a release.
    version: app.isPackaged ? app.getVersion() : packageMetadata.version,
    repository: githubRepository(packageMetadata.repository),
    grants: [...pickedGrants.values()],
    dev: e2eSeam(),
    // Seams that run code, such as the installer stand-in, stay off in a packaged app even with PYXIS_E2E=1.
    unpackaged: !app.isPackaged,
  });
  child.on("exit", (code) => {
    if (timedOut) return;
    if (quitting || holdCore || coreChild !== child) return;
    console.error(`pyxis-core exited (${code ?? "null"})`);
    coreRestartFailures += 1;
    if (coreRestartFailures >= 5) {
      tellCoreUnavailable();
      return;
    }
    setTimeout(
      () => {
        if (!quitting && !holdCore && coreChild === child) void startCore();
      },
      200 * 2 ** (coreRestartFailures - 1),
    );
  });
  let deliveringKeys = false;
  return healthy
    .catch((err: unknown) => {
      // Restarting cannot help: this workspace needs a newer Pyxis. Stop the restarts and say so once.
      if (err instanceof Error && err.message === "workspace-newer") {
        coreRestartFailures = 5;
        if (!newerWorkspaceShown) {
          newerWorkspaceShown = true;
          void showNewerWorkspace();
        }
      }
      if (err instanceof Error && err.message === "core-ready-timeout") {
        // Terminate the unhealthy core; it must not restart on its own. It counts as exited only once it has, so a
        // backup, restore, move or wipe that comes next waits for this stop instead of touching files it holds.
        timedOut = true;
        killCore(child);
        if (coreChild === child && !quitting)
          tellCoreUnavailable();
      }
      // A reported bootstrap failure exits on its own; kill covers a hang. The
      // exit handler then applies the bounded restart policy.
      else killCore(child);
      throw err;
    })
    .then(() => {
      deliveringKeys = true;
      return pushKeys();
    })
    .catch((err: unknown) => {
      startupFailed = true;
      if (deliveringKeys) {
        timedOut = true;
        killCore(child);
        if (coreChild === child && !quitting)
          tellCoreUnavailable();
      }
      if (strict) throw err;
      console.error(
        "pyxis-core: startup failed",
        err instanceof Error ? err.message : "unknown",
      );
    })
    .finally(() => {
      if (coreChild !== child || startupFailed || coreExited(child))
        return;
      if (!startupFailed) {
        // Only a core that stays up counts as recovered. A crash that comes back right after each restart (a replayed
        // request that crashes it again) must still reach the 5-failure stop instead of looping forever.
        const stable = setTimeout(() => {
          if (coreChild === child && !coreExited(child))
            coreRestartFailures = 0;
        }, 30_000);
        child.once("exit", () => clearTimeout(stable));
        mainWindow?.webContents.send(mainChannels.coreUnavailable, false);
      }
      keysReadyFor = child;
      connectRenderer();
    });
}

/**
 * The application menu, in the interface language the renderer last reported (the computer's language until then).
 * Every build installs it; development builds add reload and developer tools. A menu pick only tells the renderer which
 * command was chosen, and the renderer decides whether it may run now (see `src/renderer/src/app/menu-guard.ts`).
 */
let menuLanguage: MenuLanguage | null = null;
/** Which of Vai > Indietro and Avanti can do something now, as the renderer said; kept across a rebuild of the menu. */
let navState: NavState = { back: false, forward: false };

function sendMenuCommand(command: MenuCommand): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send(mainChannels.menuCommand, command);
}

function installMenu(): void {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate(
      buildMenuTemplate({
        platform: process.platform,
        language: menuLanguage ?? systemLanguage(),
        packaged: app.isPackaged,
        send: sendMenuCommand,
        nav: navState,
      }),
    ),
  );
}

/** The spell checker follows the interface language, set on the session where Electron lets the app choose (not macOS). */
function installSpellChecker(): void {
  applySpellCheckerLanguages(session.defaultSession, menuLanguage ?? systemLanguage());
}

/** Asks before a close or a quit that would lose files still being added. */
const importGuard = new ImportGuard(async (left, signal) => {
  const options = { ...leaveImportDialog(menuLanguage ?? systemLanguage(), left), signal };
  const { response } = mainWindow
    ? await dialog.showMessageBox(mainWindow, options)
    : await dialog.showMessageBox(options);
  return response === 1;
});

let newerWorkspaceShown = false;

async function showNewerWorkspace(): Promise<void> {
  const options = {
    type: "warning" as const,
    title: "PoliTost Pyxis",
    message:
      "This workspace was saved by a newer version of Pyxis.\n\nQuesti dati sono stati salvati da una versione più recente di Pyxis.",
    detail:
      "Install the latest Pyxis to open it. Your data has not been changed.\n\nInstalla l'ultima versione di Pyxis per aprirli. I tuoi dati non sono stati modificati.",
    buttons: ["Download / Scarica", "OK"],
    defaultId: 0,
    cancelId: 1,
  };
  const { response } = mainWindow
    ? await dialog.showMessageBox(mainWindow, options)
    : await dialog.showMessageBox(options);
  if (response === 0)
    await shell.openExternal(
      "https://github.com/SuperTost100/politost-pyxis/releases/latest",
    );
}

/** Ends a core whose start failed at once, through the same stop a later pauseCore joins. */
function killCore(child: UtilityProcess): void {
  stopCoreProcess(child, 0).catch((error: unknown) =>
    console.error("pyxis-core: could not be ended", (error as Error).message),
  );
}

async function pauseCore(why: CorePause): Promise<void> {
  holdCore = true;
  disposePythonRuntime();
  disposeDrawRuntime();
  await holdRequests(why);
  const child = coreChild;
  const stopped =
    !child || coreExited(child)
      ? Promise.resolve()
      : stopCoreProcess(child).catch((error: unknown) => {
          holdCore = false;
          releaseRequests();
          throw error;
        });
  const results = await Promise.allSettled([stopped, invalidateRuntime(workspacePath)]);
  for (const result of results) if (result.status === "rejected") throw result.reason;
}

/**
 * Stops core before its workspace is replaced: a restore, the recovery or rollback of one, a wipe. Crash reports stop
 * first, because the workspace that comes back may have the switch off; the next core's report decides.
 */
function pauseCoreToReplace(why: "restore" | "wipe"): Promise<void> {
  const child = coreChild;
  coreConsent.suspend();
  // The files opened from the Library leave with the workspace they came from, before a wipe or a restore touches it.
  return pauseCore(why).then(removeSourceCopies, (error: unknown) => {
    // Core did not stop, so nothing was replaced and it is still the core of the open workspace.
    if (child && coreChild === child && !coreExited(child)) coreConsent.reinstate(child);
    throw error;
  });
}

/** cleanupComplete: a commit deleted the old copy. outcome: what a recovery left live. */
type ArchiveResult = { cleanupComplete: boolean; outcome?: RestoreOutcome };

type ArchiveMessage = {
  ok?: boolean;
  message?: string;
  cleanupComplete?: boolean;
  outcome?: RestoreOutcome;
  verified?: Array<boolean | null>;
};

/**
 * Runs one operation in the archive worker and settles on its one message: `result` turns a successful one into the
 * value, or returns null when it lacks what was asked. A failed message, a worker error, or an exit before any message
 * rejects (`exitError` names that last case).
 */
function archiveWorker<T>(
  workerData: Record<string, unknown>,
  result: (message: ArchiveMessage) => T | null,
  exitError: (code: number) => string,
): Promise<T> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err: Error | null, value?: T) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(value as T);
    };
    const worker = new Worker(join(import.meta.dirname, "archive-worker.js"), { workerData });
    worker.once("message", (message: ArchiveMessage) => {
      const value = message.ok ? result(message) : null;
      if (value !== null) finish(null, value);
      else finish(new Error(message.message || "backup-failed"));
    });
    worker.once("error", (err) => finish(err instanceof Error ? err : new Error("backup-failed")));
    worker.once("exit", (code) => finish(new Error(exitError(code))));
  });
}

async function runArchive(
  op: "backup" | "restore" | "commit" | "recover",
  zip?: string,
): Promise<ArchiveResult> {
  // Tests only: a manual backup waits, with core stopped, while the file PYXIS_E2E_BACKUP_HOLD names is there.
  const hold = op === "backup" && e2eSeam() && process.env["PYXIS_E2E"] === "1" ? process.env["PYXIS_E2E_BACKUP_HOLD"] : undefined;
  while (hold && existsSync(hold)) await new Promise((resolve) => setTimeout(resolve, 25));
  return archiveWorker(
    { op, workspace: workspacePath, zip },
    (message) => ({ cleanupComplete: message.cleanupComplete ?? true, outcome: message.outcome }),
    (code) => (code === 0 ? "backup-worker-no-result" : "backup-failed"),
  );
}

/**
 * Unpacks the database of each archive in a worker and checks it (see `verifyBackupArchive`). Reads the archives only,
 * so it runs beside a backup or a restore.
 */
function verifyArchives(zips: string[]): Promise<Array<boolean | null>> {
  return archiveWorker(
    { op: "verify", zips },
    (message) => message.verified ?? null,
    () => "backup-worker-no-result",
  );
}

/**
 * Enters the restore-recovery state. holdCore stops restarts and Retry; a core that ignored pauseCore is ended outright,
 * which also closes the renderer's port to it, so no more edits reach the uncommitted copy.
 */
function holdForRestoreRecovery(): void {
  restoreRecoveryRequired = true;
  coreConsent.suspend();
  holdCore = true;
  const child = coreChild;
  if (child?.pid && !coreExited(child)) {
    try {
      process.kill(child.pid, "SIGKILL");
    } catch (error) {
      console.error("pyxis: core could not be ended", (error as Error).message);
    }
  }
  tellCoreUnavailable();
}

function resumeCore(): Promise<void> {
  const ready = startCore();
  holdCore = false;
  return ready;
}

const zipFilter = [{ name: "Zip", extensions: ["zip"] }];

// Print windows keep their own channels (artifacts.ts); these handlers are for
// the main window only.
function requireMainSender(event: IpcMainInvokeEvent, code: string): void {
  if (event.sender.id !== mainWindow?.webContents.id) throw new Error(code);
}

// A backup, restore, move or wipe stopped core on purpose and starts it again itself. A core started now could open the
// workspace mid-swap, and the operation's own start would then leave two cores on one database. A wipe that could not
// put the data back keeps core stopped too, and so does a quit, which nothing would stop a new core in.
const retryCore = createCoreRetry({
  blocked: () => workspaceBusy || holdCore || quitting,
  current: () => coreChild,
  start: () => {
    coreRestartFailures = 0;
    return startCore();
  },
});

function registerIpc(): void {
  ipcMain.handle(mainChannels.coreRetry, async (event) => {
    requireMainSender(event, "core-untrusted-sender");
    await retryCore();
  });
  ipcMain.on(mainChannels.crashReport, (event, raw: unknown) => {
    if (event.sender.id !== mainWindow?.webContents.id || !raw || typeof raw !== "object") return;
    crashReports.capture("renderer", errorFields(raw));
  });
  ipcMain.handle(mainChannels.appearanceGet, () => appearance());
  ipcMain.handle(mainChannels.appearanceSet, (event, source: ThemeSource) => {
    requireMainSender(event, "main-untrusted-sender");
    if (source !== "system" && source !== "dark" && source !== "light") {
      throw new Error("invalid-theme");
    }
    const next = applyAppearance(source);
    broadcastAppearance();
    return next;
  });
  // The window's context menus are the system's own: the page sends the labels, main shows them and says which was
  // picked. Labels are plain text; ids are echoed back and mean nothing to main.
  ipcMain.handle(mainChannels.contextMenu, (event, raw: unknown, place?: unknown) => {
    requireMainSender(event, "menu-untrusted-sender");
    const items = contextMenuItems(raw);
    if (!items || !mainWindow) return null;
    // Opened from the keyboard, the menu hangs from the focused item; opened by a click, it opens at the pointer.
    const at = contextMenuAnchor(place);
    return new Promise<string | null>((resolve) => {
      let picked: string | null = null;
      Menu.buildFromTemplate(
        items.map((item) =>
          item
            ? { label: item.label, enabled: item.enabled !== false, click: () => (picked = item.id) }
            : { type: "separator" as const },
        ),
      ).popup({ window: mainWindow!, ...(at ?? {}), callback: () => setImmediate(() => resolve(picked)) });
    });
  });
  // Only a source's id names a file: core says which one, and main never opens a path the window chose.
  ipcMain.handle(mainChannels.openSourceFile, async (event, sourceId: unknown) => {
    requireMainSender(event, "open-untrusted-sender");
    if (typeof sourceId !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(sourceId) || !workspacePath) return false;
    const file = await askCoreForSourceFile(sourceId);
    if (!file) return false;
    let path: string | null = file.path;
    if (file.stored) {
      // The stored copy is named by its hash, with no extension. The system app gets a copy under the file's own name,
      // so it knows the type and the student sees the name they know. The copy lives in userData and is removed with
      // the file (`open-copies.ts`). A linked file opens in place.
      if (!inside(join(workspacePath, "blobs"), path) || !file.sha || !sourceCopies) return false;
      path = await sourceCopies.make(sourceId, file.sha, file.path, file.name);
      if (!path) return false;
    }
    if (e2eSeam() && process.env["PYXIS_E2E"] === "1") {
      openedSourceFiles.push({ sourceId, name: file.name, stored: file.stored, path });
      return true;
    }
    return (await shell.openPath(path)) === "";
  });
  // Only a job id names a file, and only inside the workspace's debug log folder (core/debug/log.ts).
  ipcMain.handle(mainChannels.revealJobLog, (event, jobId: unknown) => {
    requireMainSender(event, "reveal-untrusted-sender");
    if (typeof jobId !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(jobId) || !workspacePath) return false;
    const file = join(workspacePath, "logs", "jobs", `${jobId}.jsonl`);
    if (!existsSync(file)) return false;
    shell.showItemInFolder(file);
    return true;
  });
  // Only a linked folder's id names a folder: main asks core for its path, so the window never picks what opens.
  ipcMain.handle(mainChannels.revealLinkedFolder, async (event, folderId: unknown) => {
    requireMainSender(event, "reveal-untrusted-sender");
    if (typeof folderId !== "string" || !/^[A-Za-z0-9-]{1,64}$/.test(folderId)) return false;
    const path = await askCoreForLinkedFolder(folderId);
    if (!path) return false;
    return (await shell.openPath(path)) === "";
  });
  ipcMain.handle(mainChannels.openExternal, async (event, url: string) => {
    requireMainSender(event, "external-untrusted-sender");
    if (!allowedExternal(url)) throw new Error("blocked-url");
    await shell.openExternal(url);
  });
  ipcMain.handle(
    mainChannels.openDialog,
    async (event, options: OpenDialogOptions) => {
      requireMainSender(event, "picker-untrusted-sender");
      const forced = process.env["PYXIS_E2E_FILE"];
      if (forced && e2eSeam()) {
        await grantPickedPaths([forced]);
        return [forced];
      }
      const dialogOptions = {
        title: options.title,
        properties: options.properties,
        filters: options.filters,
      };
      const result = mainWindow
        ? await dialog.showOpenDialog(mainWindow, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions);
      if (result.canceled) return null;
      await grantPickedPaths(result.filePaths);
      return result.filePaths;
    },
  );
  ipcMain.handle(mainChannels.dropGrant, async (event, paths: unknown) => {
    requireMainSender(event, "picker-untrusted-sender");
    if (
      !Array.isArray(paths) ||
      paths.length > MAX_DROPPED_FILES ||
      paths.some((path) => typeof path !== "string")
    )
      throw new Error("drop-invalid");
    const extensions = new Set(SOURCE_EXTENSIONS.map((ext) => `.${ext}`));
    const grants: FileGrant[] = [];
    // The positions of the paths left out, so the page can name each one.
    const refused: number[] = [];
    for (const [index, path] of (paths as string[]).entries()) {
      try {
        grants.push(droppedFileGrant(path, extensions));
      } catch {
        // Folders, unsupported types and unreadable paths are reported, not imported.
        refused.push(index);
      }
    }
    if (grants.length) await grantFiles(grants);
    return {
      paths: grants.map((grant) => grant.selectedPath),
      skipped: refused.length,
      refused,
    };
  });
  ipcMain.handle(mainChannels.dropFolderGrant, async (event, paths: unknown) => {
    requireMainSender(event, "picker-untrusted-sender");
    if (
      !Array.isArray(paths) ||
      paths.length > MAX_LINK_PATHS ||
      paths.some((path) => typeof path !== "string")
    )
      throw new Error("drop-invalid");
    const grants: FileGrant[] = [];
    for (const path of paths as string[]) {
      try {
        grants.push(droppedFolderGrant(path));
      } catch {
        // Counted below: a file or an unreadable path is not a folder to link.
      }
    }
    if (grants.length) await grantFiles(grants);
    return {
      paths: grants.map((grant) => grant.selectedPath),
      skipped: paths.length - grants.length,
    };
  });
  const metadata = packageMetadata as { repository?: unknown; version: string };
  // The e2e seam stands in for GitHub, serves installers from a folder and installs into a stand-in AppImage.
  // Unpackaged builds only, like the installer stand-in.
  const seam = e2eSeam() ? updateSeam(process.env, app.isPackaged) : null;
  const fixture = seam?.fetch;
  const testAppImage = seam?.appImage;
  const repository = seam
    ? "PoliTost/pyxis-test"
    : githubRepository(metadata.repository);
  const current = app.isPackaged ? app.getVersion() : metadata.version;
  const checkUpdates = releaseChecker({
    repository,
    current,
    cachePath: userFile("updates.json"),
    ...(fixture ? { fetch: fixture } : {}),
  });
  ipcMain.handle(mainChannels.updatesCheck, (event, force: unknown) => {
    requireMainSender(event, "updates-untrusted-sender");
    return checkUpdates(force === true);
  });
  ipcMain.handle(mainChannels.menuLanguage, (event, language: unknown) => {
    requireMainSender(event, "menu-untrusted-sender");
    if (!isMenuLanguage(language)) throw new Error("invalid-language");
    if (language === (menuLanguage ?? systemLanguage())) return;
    menuLanguage = language;
    installMenu();
    installSpellChecker();
  });
  ipcMain.on(mainChannels.importing, (event, left: unknown) => {
    if (event.sender.id !== mainWindow?.webContents.id) return;
    if (Number.isSafeInteger(left) && (left as number) >= 0) importGuard.set(left as number);
  });
  ipcMain.handle(mainChannels.navState, (event, state: unknown) => {
    requireMainSender(event, "menu-untrusted-sender");
    if (!isNavState(state)) throw new Error("invalid-nav-state");
    navState = { back: state.back, forward: state.forward };
    // The menu is changed where it stands: a rebuild would close it if it were open.
    const menu = Menu.getApplicationMenu();
    const back = menu?.getMenuItemById("back");
    const forward = menu?.getMenuItemById("forward");
    if (back) back.enabled = navState.back;
    if (forward) forward.enabled = navState.forward;
  });
  const installer = updateInstaller({
    repository,
    current,
    dir: userFile("updates"),
    target: testAppImage
      ? { platform: "linux", arch: "x64", appImage: testAppImage }
      : {
          platform: process.platform,
          arch: process.arch,
          appImage:
            process.platform === "linux" ? process.env["APPIMAGE"] : undefined,
        },
    ...(fixture ? { fetch: fixture } : {}),
    // A Mac keeps the zip it installed, outside the downloads folder, so the next update fetches only changed blocks.
    // ditto unpacks it the way Finder does, keeping the bundle's symlinks and signature.
    ...(process.platform === "darwin" && !testAppImage
      ? {
          mac: {
            keepDir: userFile("update-base"),
            extractZip: (zip: string, folder: string) =>
              new Promise<void>((resolve, reject) =>
                execFile("/usr/bin/ditto", ["-x", "-k", zip, folder], (error) =>
                  error ? reject(error) : resolve(),
                ),
              ),
          },
        }
      : {}),
    emit: (view) =>
      mainWindow?.webContents.send(mainChannels.updatesChanged, view),
    openPath: (path) => shell.openPath(path),
    showItemInFolder: (path) => shell.showItemInFolder(path),
    // The verified installer starts from the `quit` event, after Pyxis has closed its windows and stopped its work, so
    // it never finds Pyxis running. It runs on its own, by its full path and without a shell.
    launchAfterQuit: (path) => {
      installerAfterQuit = path;
    },
    log: (message) => console.warn(message),
    relaunch: (path) =>
      app.relaunch({ execPath: path, args: process.argv.slice(1) }),
    quit: () => app.quit(),
  });
  ipcMain.handle(mainChannels.updatesInstall, (event) => {
    requireMainSender(event, "updates-untrusted-sender");
    void installer.start();
  });
  ipcMain.handle(mainChannels.updatesCancel, (event) => {
    requireMainSender(event, "updates-untrusted-sender");
    installer.cancel();
  });
  ipcMain.handle(mainChannels.updatesState, (event) => {
    requireMainSender(event, "updates-untrusted-sender");
    return installer.state();
  });
  ipcMain.handle(mainChannels.updatesReveal, (event) => {
    requireMainSender(event, "updates-untrusted-sender");
    return installer.reveal();
  });
  ipcMain.handle(mainChannels.updatesFinish, (event, raw: unknown) => {
    requireMainSender(event, "updates-untrusted-sender");
    const input = raw as { activeJobs?: unknown; confirmed?: unknown } | null;
    if (
      !input ||
      !Number.isSafeInteger(input.activeJobs) ||
      (input.activeJobs as number) < 0 ||
      typeof input.confirmed !== "boolean"
    )
      throw new Error("updates-invalid");
    return installer.finish({
      workspaceBusy,
      activeJobs: input.activeJobs as number,
      confirmed: input.confirmed,
    });
  });
  registerArtifactHandlers(() => mainWindow, e2eSeam, () => workspacePath);
  function keyProvider(provider: unknown): "anthropic" | "openai" {
    if (provider !== "anthropic" && provider !== "openai")
      throw new Error("unknown-provider");
    return provider;
  }
  ipcMain.handle(mainChannels.terminalOpen, async (event, program: unknown) => {
    requireMainSender(event, "keys-untrusted-sender");
    if (program !== undefined && program !== "antigravity")
      throw new Error("unknown-program");
    await openTerminal(program, (path) => shell.openPath(path));
  });
  ipcMain.handle(mainChannels.keysStatus, (event) => {
    requireMainSender(event, "keys-untrusted-sender");
    const backend =
      process.platform === "linux"
        ? safeStorage.getSelectedStorageBackend()
        : process.platform === "darwin"
          ? "keychain"
          : "dpapi";
    const canSave = canSaveKeys(
      process.platform,
      () => safeStorage.isEncryptionAvailable(),
      backend,
    );
    const keys = storedKeys();
    return {
      backend,
      canSave,
      configured: (["anthropic", "openai"] as const).filter(
        (provider) => !!keys[provider],
      ),
    };
  });
  ipcMain.handle(mainChannels.keysRemove, async (event, raw: unknown) => {
    requireMainSender(event, "keys-untrusted-sender");
    if (workspaceBusy) throw new Error("workspace-busy");
    const provider = keyProvider(raw);
    const stored =
      readJson<Record<string, string>>(userFile("keys.json")) ?? {};
    delete stored[provider];
    writeKeyStore(userFile("keys.json"), stored);
    await pushKeys(`${provider === "anthropic" ? "anthropic" : "openai"}-api`);
  });
  ipcMain.on("app:dev", (event) => {
    event.returnValue = !app.isPackaged;
  });
  ipcMain.on("app:system-language", (event) => {
    event.returnValue = systemLanguage();
  });
  ipcMain.handle("dev:killCore", (event) => {
    if (app.isPackaged) return;
    requireMainSender(event, "dev-untrusted-sender");
    coreChild?.kill();
  });
  ipcMain.handle(
    mainChannels.keysSet,
    async (event, raw: unknown, key: unknown) => {
      requireMainSender(event, "keys-untrusted-sender");
      if (workspaceBusy) throw new Error("workspace-busy");
      const provider = keyProvider(raw);
      if (typeof key !== "string" || !key.trim() || key.length > 4096)
        throw new Error("invalid-key");
      const backend =
        process.platform === "linux"
          ? safeStorage.getSelectedStorageBackend()
          : process.platform === "darwin"
            ? "keychain"
            : "dpapi";
      if (process.platform === "linux" && backend === "basic_text") {
        throw new Error("keyring-unavailable");
      }
      if (!safeStorage.isEncryptionAvailable()) {
        throw new Error("encryption-unavailable");
      }
      const stored =
        readJson<Record<string, string>>(userFile("keys.json")) ?? {};
      stored[provider] = safeStorage.encryptString(key).toString("base64");
      writeKeyStore(userFile("keys.json"), stored);
      await pushKeys();
    },
  );
  ipcMain.handle(mainChannels.planFetch, async (event, raw: string) => {
    requireMainSender(event, "plan-untrusted-sender");
    return fetchPlanText(raw);
  });
  ipcMain.handle(mainChannels.planFileTake, async (event) => {
    requireMainSender(event, "plan-untrusted-sender");
    const path = waitingPlanPath;
    waitingPlanPath = null;
    return path ? readOpenedPlan(path) : null;
  });
  ipcMain.handle(mainChannels.workspaceBackup, async (event) => {
    requireMainSender(event, "workspace-untrusted-sender");
    const release = await takeWorkspace();
    try {
      const forced = e2eSeam() ? process.env["PYXIS_E2E_SAVE"] : undefined;
      let filePath = forced;
      if (!filePath) {
        const result = mainWindow
          ? await dialog.showSaveDialog(mainWindow, {
              defaultPath: "pyxis-backup.zip",
              filters: zipFilter,
            })
          : await dialog.showSaveDialog({
              defaultPath: "pyxis-backup.zip",
              filters: zipFilter,
            });
        if (result.canceled || !result.filePath) return "cancelled";
        filePath = result.filePath;
      }
      checkBackupDestination(filePath, {
        workspace: workspacePath,
        userData: app.getPath("userData"),
      });
      await pauseCore("backup");
      try {
        await runArchive("backup", filePath);
        return "saved";
      } finally {
        await resumeCore();
      }
    } finally {
      release();
    }
  });
  ipcMain.handle(mainChannels.workspaceRestore, async (event, backup: unknown) => {
    requireMainSender(event, "workspace-untrusted-sender");
    if (backup !== undefined && typeof backup !== "string")
      throw new Error("invalid-backup");
    const release = await takeWorkspace();
    try {
      // A backup picked from the list in Settings; its name is resolved against the backup folder, never used as a path.
      if (typeof backup === "string" && !autoBackups) throw new Error("backup-failed");
      const listed = typeof backup === "string" ? autoBackups!.resolve(backup) : undefined;
      const forced = e2eSeam() ? process.env["PYXIS_E2E_ZIP"] : undefined;
      let filePath = listed ?? forced;
      if (!filePath) {
        const result = mainWindow
          ? await dialog.showOpenDialog(mainWindow, {
              properties: ["openFile"],
              filters: zipFilter,
            })
          : await dialog.showOpenDialog({
              properties: ["openFile"],
              filters: zipFilter,
            });
        filePath = result.filePaths[0];
        if (result.canceled || !filePath) return "cancelled";
      }
      await pauseCoreToReplace("restore");
      try {
        await runArchive("restore", filePath);
        ensureWorkspaceDirs(workspacePath);
        await startCore(true);
        holdCore = false;
      } catch (error) {
        // Core comes back only on a workspace recovery has made safe. Otherwise it stays stopped and says so: a core
        // on an uncommitted copy would collect edits the next launch deletes.
        try {
          await pauseCoreToReplace("restore");
          await runArchive("recover");
        } catch (recoveryError) {
          holdForRestoreRecovery();
          throw new RestoreRecoveryRequired(recoveryError);
        }
        await resumeCore().catch(() =>
          tellCoreUnavailable(),
        );
        throw error;
      }
      // The old copy is held until core has validated and opened the restored
      // workspace. Cleanup must not roll back a working new copy.
      const { cleanupComplete } = await commitRestore({
        commit: async () => (await runArchive("commit")).cleanupComplete,
        stopCore: () => pauseCoreToReplace("restore"),
        recover: async () => (await runArchive("recover")).outcome ?? "none",
        startCore: () =>
          resumeCore().catch(() => {
            tellCoreUnavailable();
          }),
      }).catch((error: unknown) => {
        if (error instanceof RestoreRecoveryRequired) holdForRestoreRecovery();
        throw error;
      });
      if (!cleanupComplete) {
        console.warn(
          "pyxis: restore succeeded; old workspace cleanup remains pending",
        );
      }
      return "restored";
    } finally {
      release();
    }
  });
  ipcMain.handle(mainChannels.workspaceMove, async (event) => {
    requireMainSender(event, "workspace-untrusted-sender");
    const release = await takeWorkspace();
    try {
      const forced = e2eSeam() ? process.env["PYXIS_E2E_MOVE"] : undefined;
      const selected = forced
        ? [forced]
        : (
            await dialog.showOpenDialog(mainWindow!, {
              properties: ["openDirectory", "createDirectory"],
            })
          ).filePaths;
      if (!selected[0]) return { status: "cancelled" };
      const target = join(selected[0], "Pyxis workspace");
      const original = workspacePath;
      try {
        await pauseCore("move");
      } catch (error) {
        holdCore = false;
        if (!coreChild || coreExited(coreChild)) await resumeCore();
        throw error;
      }
      const move = await switchWorkspace(original, {
        stage: () => stageWorkspaceMove(original, target),
        save: saveWorkspacePath,
        configured: configuredWorkspacePath,
        use: (path) => {
          workspacePath = path;
        },
        start: async () => {
          await startCore(true);
          holdCore = false;
        },
        pause: () => pauseCore("move"),
        // A core that cannot start says so, as after a restore, instead of leaving the window waiting.
        resume: () =>
          resumeCore().catch(() => {
            tellCoreUnavailable();
          }),
        halt: () => tellCoreUnavailable(),
      });
      const cleaned = await move.commit().catch(() => false);
      return { status: "moved", path: workspacePath, cleanupPending: !cleaned };
    } finally {
      release();
    }
  });
  ipcMain.handle(mainChannels.workspacePath, (event) => {
    requireMainSender(event, "main-untrusted-sender");
    return workspacePath;
  });
  ipcMain.handle(mainChannels.workspaceOpen, async (event) => {
    requireMainSender(event, "workspace-untrusted-sender");
    const failure = await shell.openPath(workspacePath);
    if (failure) throw new Error("workspace-open-failed");
  });
  ipcMain.handle(mainChannels.workspaceWipe, async (event, options: unknown) => {
    requireMainSender(event, "workspace-untrusted-sender");
    // Deleting backups needs an explicit true; anything else keeps them.
    const deleteBackups =
      typeof options === "object" && options !== null && (options as { backups?: unknown }).backups === true;
    const release = await takeWorkspace();
    try {
      await pauseCoreToReplace("wipe");
      let keysCleared = false;
      try {
        // A .wipe an earlier wipe left (a file in it was held) blocks a new one. Say so before the keys go.
        recoverInterruptedWipe(workspacePath);
        if (existsSync(join(workspacePath, ".wipe")))
          throw new Error("wipe-folder-held");
        // SET-05: clear credentials before deleting study data, so an interrupted wipe cannot leave usable keys.
        // A later workspace deletion failure still leaves keys cleared, in keeping with the user's delete-all request.
        await keysChain;
        writeKeyStore(userFile("keys.json"), {});
        keysCleared = true;
        if (!wipeWorkspace(workspacePath))
          console.warn("pyxis: .wipe stays until the next start");
        if (!deleteBackups) return "wiped" as const;
        try {
          if (!autoBackups) throw new Error("backup-failed");
          // An e2e run without a test Documents folder must never reach the real one.
          if (documentsFolder() === null && autoBackups.status().isDefaultFolder) return "wiped" as const;
          autoBackups.deleteBackups();
          return "wiped" as const;
        } catch (error) {
          // The study data is already gone. The backups failing is reported, not thrown, so the wipe still counts.
          console.error("pyxis: automatic backups were not deleted", error);
          return "wiped-backups-left" as const;
        }
      } catch (err) {
        try {
          recoverInterruptedWipe(workspacePath);
        } catch {
          // The copy is still in .wipe. Core stays stopped until a later launch can finish.
        }
        throw keysCleared ? new Error("wipe-after-keys", { cause: err }) : err;
      } finally {
        // Without INCOMPLETE nothing in .wipe has to come back: the wipe finished or was undone, whatever folder stayed.
        if (!wipePending(workspacePath)) {
          ensureWorkspaceDirs(workspacePath);
          await resumeCore();
        } else {
          // Say so instead of leaving every screen waiting for a core that stays stopped.
          tellCoreUnavailable();
        }
      }
    } finally {
      release();
    }
  });
}

function registerAutoBackupIpc(): void {
  const backups = (): AutoBackups => {
    if (!autoBackups) throw new Error("backup-failed");
    return autoBackups;
  };
  ipcMain.handle(mainChannels.autoBackupStatus, (event) => {
    requireMainSender(event, "workspace-untrusted-sender");
    return backups().status();
  });
  ipcMain.handle(
    mainChannels.autoBackupSetEnabled,
    (event, enabled: unknown) => {
      requireMainSender(event, "workspace-untrusted-sender");
      if (typeof enabled !== "boolean") throw new Error("invalid-setting");
      return backups().setEnabled(enabled);
    },
  );
  ipcMain.handle(mainChannels.autoBackupChooseFolder, async (event) => {
    requireMainSender(event, "workspace-untrusted-sender");
    const forced = e2eSeam() ? process.env["PYXIS_E2E_BACKUP_FOLDER"] : undefined;
    const selected = forced
      ? [forced]
      : (
          await dialog.showOpenDialog(mainWindow!, {
            defaultPath: backups().folder(),
            properties: ["openDirectory", "createDirectory"],
          })
        ).filePaths;
    if (!selected[0]) return null;
    const folder = checkBackupFolder(selected[0], {
      workspace: workspacePath,
      userData: app.getPath("userData"),
    });
    return backups().setFolder(folder);
  });
  ipcMain.handle(mainChannels.autoBackupOpenFolder, async (event) => {
    requireMainSender(event, "workspace-untrusted-sender");
    const status = backups().status();
    if (status.isDefaultFolder) mkdirSync(status.folder, { recursive: true });
    const failure = await shell.openPath(status.folder);
    if (failure) throw new Error("backup-folder-missing");
  });
  ipcMain.handle(mainChannels.autoBackupRunNow, (event) => {
    requireMainSender(event, "workspace-untrusted-sender");
    if (workspaceBusy) throw new Error("workspace-busy");
    return backups().runNow();
  });
  ipcMain.handle(mainChannels.autoBackupList, (event) => {
    requireMainSender(event, "workspace-untrusted-sender");
    return backups().list();
  });
  ipcMain.handle(mainChannels.autoBackupDismiss, (event) => {
    requireMainSender(event, "workspace-untrusted-sender");
    return backups().dismissNotice();
  });
}

function registerReminderIpc(): void {
  const study = (): StudyReminders => {
    if (!reminders) throw new Error("invalid-setting");
    return reminders;
  };
  ipcMain.handle(mainChannels.remindersGet, (event) => {
    requireMainSender(event, "reminders-untrusted-sender");
    return { ...study().get(), supported: Notification.isSupported() };
  });
  ipcMain.handle(mainChannels.remindersSet, (event, raw: unknown) => {
    requireMainSender(event, "reminders-untrusted-sender");
    const input = raw as { enabled?: unknown; time?: unknown } | null;
    if (typeof input?.enabled !== "boolean" || !isReminderTime(input.time))
      throw new Error("invalid-setting");
    return {
      ...study().set({ enabled: input.enabled, time: input.time }),
      supported: Notification.isSupported(),
    };
  });
}

function registerProtocols(): void {
  registerBlobProtocol(() => workspacePath);
  registerRuntimeProtocol(session.defaultSession, () => workspacePath);
  if (!isDev) registerAppProtocol(rendererRoot);
}

/** The first window, on the page a reminder asked for meanwhile, once a test that holds startup has let it go. */
async function makeFirstWindow(): Promise<void> {
  const hold = firstWindowHold(process.env);
  while (hold && existsSync(hold)) await new Promise((resolve) => setTimeout(resolve, 25));
  const path = waitingAppPath;
  waitingAppPath = null;
  createWindow(path ?? undefined);
}

function openFirstWindow(): Promise<void> | void {
  if (isDev) return makeFirstWindow();
  return carryStorage(
    userFile("storage-carried.json"),
    app.getPath("userData"),
    rendererRoot,
    makeFirstWindow,
  );
}

/**
 * The plan file the system asked Pyxis to open, until the window has taken it. Only a path that main checked for a plan
 * file name is kept, and the renderer cannot set it: it asks for the file, and main reads it (see `plan-open.ts`).
 */
let waitingPlanPath: string | null = null;

/** True once startup has created the first window. A plan file that arrives earlier only waits (see `openPlanFile`). */
let startupWindowCreated = false;

function showWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function openPlanFile(path: string | null): void {
  if (!path) return;
  waitingPlanPath = path;
  // The window may not exist yet (a launch from the file), or have been closed on macOS. It takes the file when it loads.
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (needsMainWindow(mainWindow, startupWindowCreated)) createWindow();
    return;
  }
  showWindow();
  mainWindow.webContents.send(mainChannels.planFileWaiting);
}

// Windows and Linux hand the file to the first launch as an argument; a launch that finds Pyxis running hands it over
// as the second instance's arguments.
if (primaryInstance) waitingPlanPath = planFileFromArgv(process.argv.slice(1));
app.on("second-instance", (_event, argv, workingDirectory) => {
  const path = planFileFromArgv(argv.slice(1), workingDirectory);
  if (path) openPlanFile(path);
  else showWindow();
});
// macOS sends open-file for a double-click, a drop on the Dock icon and Open With, also before the app is ready.
app.on("open-file", (event, path) => {
  event.preventDefault();
  if (isPlanFileName(path)) openPlanFile(path);
});

app.whenReady().then(() => {
  if (!primaryInstance) return;
  if (
    process.platform === "darwin" &&
    e2eSeam() &&
    process.env["PYXIS_E2E_HIDDEN"] === "1"
  )
    app.setActivationPolicy("prohibited");
  mkdirSync(app.getPath("userData"), { recursive: true });
  // Copies opened in an earlier run that an app still held then, or that a crash left.
  sourceCopies = openCopies(userFile("open-copies"));
  removeSourceCopies();
  try {
    for (;;) {
      try {
        workspacePath = ensureWorkspace();
        break;
      } catch (err) {
        if (!(err instanceof Error && err.message === "workspace-missing"))
          throw err;
        const retry = dialog.showMessageBoxSync({
          type: "warning",
          title: "PoliTost Pyxis",
          message:
            "Pyxis can't find its data folder.\n\nPyxis non trova la cartella dei dati.",
          detail:
            "If you moved it to an external drive, connect the drive and try again. Nothing has been changed.\n\nSe l'hai spostata su un disco esterno, collegalo e riprova. Non è stato modificato nulla.",
          buttons: ["Try again / Riprova", "Quit / Esci"],
          defaultId: 0,
          cancelId: 1,
        });
        if (retry !== 0) {
          app.exit(0);
          return;
        }
      }
    }
    recoverInterruptedWipe(workspacePath);
  } catch (err) {
    console.error(
      "pyxis: workspace recovery could not finish",
      err instanceof Error ? err.message : "unknown",
    );
    dialog.showErrorBox(
      "PoliTost Pyxis",
      "Pyxis could not safely recover the workspace. Your saved copies have been kept. Restore a verified backup or keep the workspace, .old, .restore and journal files together for recovery.\n\nPyxis non ha potuto recuperare i dati in sicurezza. Le copie salvate sono conservate. Ripristina un backup verificato oppure conserva insieme la cartella dei dati, .old, .restore e i file di recupero.",
    );
    app.exit(1);
    return;
  }
  // A .wipe without INCOMPLETE is a finished wipe whose folder could not be deleted yet; only saved data stops here.
  if (wipePending(workspacePath)) {
    console.error("pyxis: saved data is still in .wipe");
    app.exit(1);
    return;
  }
  applyAppearance(readAppearanceSource());
  installCsp();
  installMenu();
  installSpellChecker();
  installNavigationGuards();
  installPermissionHandlers();
  registerProtocols();
  registerIpc();
  setUpAutoBackups();
  registerAutoBackupIpc();
  setUpReminders();
  registerReminderIpc();
  nativeTheme.on("updated", broadcastAppearance);
  startCore();
  // The first window can wait for the storage carry; a plan file opened until then waits for it instead of opening another.
  void Promise.resolve(openFirstWindow()).finally(() => {
    startupWindowCreated = true;
  });
  app.on("activate", () => {
    if (needsMainWindow(mainWindow, startupWindowCreated)) createWindow();
  });
});

let quitAfterArchive = false;

/** The verified Windows installer to start once Pyxis has exited (see `updateInstaller`). */
let installerAfterQuit: string | null = null;

let quitAfterAutoBackup = false;

app.on("before-quit", (event) => {
  // First, before anything below stops: the student may choose to stay.
  if (importGuard.holds(() => app.quit())) {
    event.preventDefault();
    return;
  }
  // No check may start a backup from here on. A running one is stopped below.
  autoBackups?.dispose();
  reminders?.dispose();
  // An automatic backup is stopped, not waited for: the next launch makes a new one.
  if (autoBackups?.running && !quitAfterAutoBackup) {
    event.preventDefault();
    quitAfterAutoBackup = true;
    void autoBackups
      .stop()
      .catch(() => undefined)
      .then(() => app.quit());
    return;
  }
  if (workspaceBusy) {
    event.preventDefault();
    if (!quitAfterArchive) {
      quitAfterArchive = true;
      void archiveSettled.then(() => app.quit());
    }
    return;
  }
  quitting = true;
  disposePythonRuntime();
  disposeDrawRuntime();
  coreChild?.postMessage({ type: "shutdown" });
});

// `quit` is the last event before the process ends: the quit was not cancelled and the windows are closed.
app.on("quit", () => {
  // A core that did not stop in time leaves its tools to nobody.
  for (const tools of coreTools.values()) tools.coreEnded();
  // Where an app still has a copy open (Windows refuses to delete it), the next start removes it.
  removeSourceCopies();
  if (!installerAfterQuit) return;
  const path = installerAfterQuit;
  installerAfterQuit = null;
  try {
    const child = spawn(path, [], { detached: true, stdio: "ignore" });
    // Pyxis is gone by now, so a start that fails can only be logged.
    child.once("error", (error) =>
      console.warn(`pyxis: installer not started (${error.message})`),
    );
    child.unref();
  } catch (error) {
    console.warn(`pyxis: installer not started (${(error as Error).message})`);
  }
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
