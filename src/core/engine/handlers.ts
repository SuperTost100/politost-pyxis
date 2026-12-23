import type Database from "better-sqlite3";
import { nearestEffort, studentEffort } from "../../shared/effort";
import { engineProviders, IpcError } from "../../shared/ipc";
import {
  autoFeatures,
  pickModel,
  planAuto,
  rolesOf,
  taskRolesOf,
  type AutoProvider,
} from "./auto";
import {
  capabilityWarning,
  providerSeesImages,
  type Need,
} from "./capabilities";
import { translateEngineError } from "./errors";
import { liveModels, offeredModels } from "./effort-variants";
import { automaticEffortOn } from "./model-roles";
import {
  acknowledgeProviders,
  isProviderCurrent,
  endConversations,
  getFunnel,
  isProviderAcknowledged,
  providerName,
  runTurn,
  shellPathReady,
  type ProviderId,
} from "./funnel";
import {
  benchEngine,
  benchModel,
  clearLimitBefore,
  clearMissingBefore,
  clearSignOut,
  clearSignOutBefore,
  engineClock,
  guessedLimitMark,
  isMissing,
  isSignedOut,
  limitedUntil,
  limitIsGuess,
  markSignedOut,
  setOutdated,
  refineLimit,
  refusedModelsOf,
  signedOutSince,
} from "./bench";
import {
  isAllowed,
  readAllowed,
  readOrder,
  writeAllowed,
  writeOrder,
} from "./choice";
import { displayModelName } from "../../shared/model-names";
import { TOOL_NAMES } from "../../shared/tool-names";
import {
  effortsOf,
  listsModel,
  modelNames,
  rememberModels,
  resolveEffort,
  runsAs,
} from "./efforts";
import { tooOld } from "./agy-version";
import { isInstallable, runInstaller } from "./install";
import {
  isFeatureOff,
  keepAllowed,
  offLimits,
  rememberOrder,
  rememberReady,
  setFeatureOff,
  withoutRefusedModels,
  type StoredSelection,
  plannedModels,
} from "./selection";
import { hardware as probeHardware, type Hardware } from "./hardware";
import {
  adviseLocal,
  checkLocalModel,
  LOCAL_PROVIDER,
  localData,
  localUsable,
  pullLocalModel,
  readLocal,
  tierOf,
  writeLocal,
  type LocalCheck,
  type LocalSettings,
} from "./local";
import { usageSince } from "./usage";

const features = [
  "default",
  "chat",
  "plan",
  "lesson",
  "grading",
  "map",
  "vision",
  "cards",
  "solve",
] as const;
const providers = new Set<string>(engineProviders);

export type LoginNotice = {
  provider: string;
  type: string;
  url?: string;
  /** The CLI opened `url` itself, so the app shows it as a link instead of opening it again. */
  opened?: boolean;
  message?: string;
  command?: string[];
};

function notice(
  provider: string,
  event: {
    type: string;
    url?: string;
    opened?: boolean;
    message?: string;
    command?: string[];
  },
): LoginNotice {
  return {
    provider,
    type: event.type,
    url: "url" in event ? event.url : undefined,
    opened: "opened" in event ? event.opened === true : undefined,
    message: "message" in event ? event.message : undefined,
    command: "command" in event ? event.command : undefined,
  };
}

const installs = new Map<
  string,
  { promise: Promise<{ ok: true }>; abort: AbortController }
>();

const loginSessions = new Map<
  string,
  { sendCode: (code: string) => void; cancel: () => void }
>();

function kindOf(id: string): "cli" | "api" {
  return id.endsWith("-api") ? "api" : "cli";
}

/** A CLI runs only when its adapter enforces text-only access. API providers and Ollama have no machine access. */
function textOnly(id: string, access: readonly string[] = []): boolean {
  return (
    kindOf(id) === "api" || id === LOCAL_PROVIDER || access.includes("none")
  );
}

/** How long Test waits for the one-word answer. A CLI that starts cold can take half a minute. */
const TEST_DEADLINE_MS = 90_000;
const TEST_SYSTEM = "Answer with one word.";
const TEST_PROMPT = "Reply with the word ok";

const invalidSelection = () => new IpcError("invalid-selection", "engines.errors.invalid-selection");

/**
 * Whether a model and effort sent by the screen may reach a tool's command line, where they follow `--model` and
 * `--effort`: a plain id, never one that starts with a dash, which the tool could read as a flag of its own (a model
 * named `--dangerously-skip-permissions`). Once the tool's models were listed, the model must be one of them.
 */
function acceptedIds(provider: string, model: string, effort: string | undefined): boolean {
  const plain = (id: string) => /^[^\s-]\S{0,199}$/u.test(id);
  return plain(model) && (effort === undefined || plain(effort)) && listsModel(provider, model) !== false;
}

/** CLIs with no sign-out command: CLI Funnel throws "unsupported" for them, so the student signs out in the program itself. */
const NO_SIGN_OUT = new Set(["antigravity"]);

function disabled(id: string): boolean {
  const provider = getFunnel().providers[id as ProviderId];
  return !provider || !textOnly(id, provider.capabilities.access);
}

type OverviewRow = {
  id: string;
  name: string;
  kind: "cli" | "api";
  installed: boolean;
  /** Signed in and not refused: the CLI says so and no call since was turned away. */
  loggedIn: boolean;
  /** The CLI says it is signed in, but the provider refused a call (an expired sign-in). */
  refused: boolean;
  disabled: boolean;
  version: string;
  path: string;
  withinTestedRange: boolean;
  /** The installed program is older than cli-funnel can run: the tool is not usable until it is updated. */
  outdated: boolean;
  acknowledged: boolean;
  /** The notice the student confirmed is the current one, which names their results too (`DISCLOSURE_VERSION`). */
  current: boolean;
  capabilities: { effort: boolean; fast: boolean; signOut: boolean };
};

let scanning: Promise<OverviewRow[]> | null = null;

/** One provider scan at a time: the launch check, the automatic choice and the engine screen share a scan in progress. */
function overviewRows(): Promise<OverviewRow[]> {
  if (scanning) return scanning;
  const scan = scanProviders().finally(() => {
    if (scanning === scan) scanning = null;
  });
  scanning = scan;
  return scan;
}

/** What each CLI's own sign-in check said at the last scan. */
const reportedSignedIn = new Map<string, boolean>();
/** When, on `engineClock`, a scan last began that found the CLI signed out. */
const seenSignedOut = new Map<string, number>();

async function scanProviders(): Promise<OverviewRow[]> {
  // Stamped before the CLIs are asked, so a refusal that lands while they answer counts as newer than this scan.
  const started = engineClock();
  const rows = await readProviders();
  return rows.map((row) => {
    // A CLI whose saved sign-in stopped working can go on reporting "signed in", so that alone does not undo a refused
    // call. Seeing it signed out and then signed in does (the student signed in again, here or in a terminal), but only
    // when it was seen signed out after the refusal: an older report says nothing about the sign-in that was refused.
    const refusedAt = signedOutSince(row.id);
    if (
      row.loggedIn &&
      reportedSignedIn.get(row.id) === false &&
      refusedAt !== undefined &&
      (seenSignedOut.get(row.id) ?? -1) > refusedAt
    )
      clearSignOut(row.id);
    reportedSignedIn.set(row.id, row.loggedIn);
    if (!row.loggedIn) seenSignedOut.set(row.id, started);
    const refused = row.loggedIn && isSignedOut(row.id);
    // A call that found the program gone is newer news than a detection read before it.
    if (row.installed) clearMissingBefore(row.id, started);
    // A program too old to run is left out of every plan and every job's next step, like a tool that is not there.
    setOutdated(row.id, row.installed && row.outdated);
    return {
      ...row,
      installed: row.installed && !isMissing(row.id),
      loggedIn: row.loggedIn && !refused,
      refused,
    };
  });
}

async function readProviders(): Promise<Omit<OverviewRow, "refused">[]> {
  // Detection looks for the CLIs on the login shell's PATH, which core reads in the background at launch.
  await shellPathReady();
  // CLI Funnel also lists providers Pyxis does not offer yet, such as Ollama.
  const rows = (await getFunnel().overview()).filter((row) =>
    providers.has(row.id),
  );
  return Promise.all(
    rows.map(async (row) => {
      let loggedIn = row.auth?.loggedIn ?? false;
      if (row.id.endsWith("-api") && loggedIn) {
        try {
          await getFunnel().models(row.id);
        } catch {
          loggedIn = false;
        }
      }
      return {
        id: row.id,
        name: TOOL_NAMES[row.id] ?? row.displayName,
        kind: kindOf(row.id),
        installed: row.installation.installed,
        loggedIn,
        disabled: !textOnly(row.id, row.capabilities.access),
        version: row.installation.version ?? "",
        path: row.installation.path ?? "",
        withinTestedRange: row.installation.withinTestedRange ?? true,
        outdated: tooOld(row.id, row.installation.version),
        acknowledged: isProviderAcknowledged(row.id),
        current: isProviderCurrent(row.id),
        capabilities: {
          effort: row.capabilities.effort,
          fast: row.capabilities.fast,
          signOut: !NO_SIGN_OUT.has(row.id),
        },
      };
    }),
  );
}

/** Installed, new enough, signed in (or keyed) and not switched off. */
function isReady(row: OverviewRow): boolean {
  return row.installed && row.loggedIn && !row.disabled && !row.outdated;
}

type StoredRow = { feature: string; selection_json: string };

/**
 * Whether the last scan of a database found an engine to choose from. A sign-in probe that times out reads as
 * "signed out", so one scan that finds nothing after a good one is not trusted: the choices stay until a second
 * scan agrees. Signing out in Pyxis clears the flag, since that is certain.
 */
const hadEngines = new WeakMap<Database.Database, boolean>();

/**
 * Recomputes the automatic feature choices from the engines that are ready
 * now and acknowledged. An engine whose notice has not been read is never
 * chosen, so a task never reaches it. Features pinned by the student are left
 * alone, and no model is called.
 * `reset` un-pins the listed features (or all) before the plan is applied.
 */
export async function autoConfigureEngines(
  db: Database.Database,
  options: { reset?: boolean; features?: string[]; rows?: OverviewRow[] } = {},
): Promise<{ ready: string[]; features: Record<string, StoredSelection> }> {
  // Hard exercises handed back to Pyxis are on again, whether or not any tool can be planned now.
  if (options.reset && (!options.features?.length || options.features.includes("solve")) && isFeatureOff(db, "solve")) {
    setFeatureOff(db, "solve", false);
    // A live session listed its tools when it started, so it starts over with the stronger model offered again.
    endConversations();
  }
  const rows = options.rows ?? (await overviewRows());
  // Only the engines the student lets Pyxis use, and only while they are ready.
  const allowed = readAllowed(db);
  const ready = rows.filter(
    (row) => isReady(row) && isAllowed(allowed, row.id),
  );
  const listed: AutoProvider[] = [];
  let failed = 0;
  for (const row of ready.filter((candidate) => candidate.acknowledged)) {
    try {
      const all = liveModels(await getFunnel().models(row.id as ProviderId));
      // A tool offers only its maker's models, whatever else the account reports.
      const models = offeredModels(row.id, all);
      rememberModels(row.id, models, all);
      listed.push({
        id: row.id,
        kind: row.kind,
        effort: row.capabilities.effort,
        images: providerSeesImages(row.id),
        models: models.map((model) => ({
          id: model.id,
          efforts: model.efforts,
        })),
      });
    } catch {
      failed += 1;
    }
  }
  const local = await localCandidate(db);
  if (local) listed.push(local);
  // The student may have narrowed the choice, or a call may have been refused, while the model lists were read. A plan
  // begun before must not bring such an engine back. The local model has its own switch and stays.
  const allowedNow = readAllowed(db);
  for (let index = listed.length - 1; index >= 0; index -= 1) {
    const provider = listed[index]!;
    if (
      provider.kind !== "local" &&
      (!isAllowed(allowedNow, provider.id) ||
        isSignedOut(provider.id) ||
        isMissing(provider.id))
    )
      listed.splice(index, 1);
  }
  // The student's order, read after the model lists so a change made meanwhile counts. A task whose tool fails moves
  // down the same list.
  const order = readOrder(db);
  rememberOrder(order);
  // A failed model listing is not proof that the engine went away. Keep the
  // current choices rather than blanking them.
  const unreadable = failed > 0 && listed.length === 0;
  // A task whose engine hits a usage limit switches to the next one from this list.
  if (!unreadable) rememberReady(listed);
  // A model the student's subscription refused today is left out, so the task moves to one that answers.
  const plan = planAuto(withoutRefusedModels(listed), undefined, order);
  // Hard exercises go to the strong model of the tool that answers the chat: with the chat pinned, that is the pinned
  // model's tool, whatever the plan would have given the chat.
  const chatRow = db.prepare("SELECT selection_json FROM feature_engines WHERE feature = 'chat'").pluck().get() as string | undefined;
  const chatPin = chatRow ? (JSON.parse(chatRow) as StoredSelection) : undefined;
  // A pin the reset below removes, or one on a model its tool no longer offers, no longer decides the chat's tool.
  const pinGoes =
    (options.reset && (!options.features?.length || options.features.includes("chat"))) ||
    (chatPin !== undefined && offLimits(chatPin.provider, chatPin.model));
  if (chatPin && chatPin.auto !== true && !pinGoes) {
    const chatTool = withoutRefusedModels(listed).find((provider) => provider.id === chatPin.provider);
    const solve = chatTool ? planAuto([chatTool], ["solve"])["solve"] : undefined;
    if (solve) plan.solve = solve;
    else delete plan.solve;
  }
  const doubtful =
    !unreadable && listed.length === 0 && hadEngines.get(db) === true;
  if (!unreadable) hadEngines.set(db, listed.length > 0);
  const now = Date.now();
  const apply = db.transaction(() => {
    // A reset that cannot read any model list would leave every feature without an engine.
    if (unreadable || doubtful) return;
    const before = new Map(
      (
        db
          .prepare("SELECT feature, selection_json FROM feature_engines")
          .all() as StoredRow[]
      ).map((row) => [row.feature, JSON.parse(row.selection_json)]),
    ) as Map<string, StoredSelection>;
    // A model pinned on a tool that is not its maker's, such as a Claude model on Antigravity, or any model of a tool Pyxis no longer offers, goes back to automatic. The
    // student's effort pick stays, as with any task handed back.
    for (const [feature, selection] of before)
      if (selection.auto !== true && offLimits(selection.provider, selection.model))
        db.prepare("DELETE FROM feature_engines WHERE feature = ?").run(feature);
    // Handing one task back to Pyxis keeps the effort the student picked for it. Resetting everything does not.
    const keepsEffort = !options.reset || !!options.features?.length;
    if (options.reset) {
      const scope = options.features;
      if (scope?.length)
        for (const feature of scope)
          db.prepare("DELETE FROM feature_engines WHERE feature = ?").run(
            feature,
          );
      else db.prepare("DELETE FROM feature_engines").run();
    }
    const existing = new Map(
      (
        db
          .prepare("SELECT feature, selection_json FROM feature_engines")
          .all() as StoredRow[]
      ).map((row) => [row.feature, row.selection_json]),
    );
    for (const feature of autoFeatures) {
      const current = existing.get(feature);
      const pinned =
        current !== undefined &&
        (JSON.parse(current) as StoredSelection).auto !== true;
      if (pinned) continue;
      const choice = plan[feature];
      if (!choice) {
        if (current !== undefined)
          db.prepare("DELETE FROM feature_engines WHERE feature = ?").run(
            feature,
          );
        continue;
      }
      const picked = keepsEffort
        ? studentEffort(before.get(feature))
        : undefined;
      const efforts = listed
        .find((provider) => provider.id === choice.provider)
        ?.models.find((model) => model.id === choice.model)
        ?.efforts.map((option) => option.id);
      const next = JSON.stringify({
        ...choice,
        // The pick applies while the new model still lists it, and waits otherwise.
        ...(picked && efforts?.includes(picked) ? { effort: picked } : {}),
        auto: true,
        ...(picked ? { effortChoice: picked } : {}),
      });
      if (current !== undefined && current === next) continue;
      db.prepare(
        `INSERT INTO feature_engines (feature, selection_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(feature) DO UPDATE SET selection_json = excluded.selection_json, updated_at = excluded.updated_at`,
      ).run(feature, next, now);
    }
  });
  apply();
  return {
    ready: [...ready.map((row) => row.id), ...(local ? [local.id] : [])],
    features: readFeatures(db),
  };
}

/**
 * The local model as a candidate for the automatic choice: only the model Pyxis checked, only while the student has it
 * on, the check passed and Ollama still lists it. Other models in the student's Ollama are never chosen.
 */
async function localCandidate(
  db: Database.Database,
): Promise<AutoProvider | undefined> {
  const saved = readLocal(db);
  if (!localUsable(saved) || !isProviderAcknowledged(LOCAL_PROVIDER)) return;
  try {
    const models = await getFunnel().models(LOCAL_PROVIDER);
    const model = models.find((candidate) => candidate.id === saved!.model);
    if (!model) return;
    rememberModels(LOCAL_PROVIDER, models);
    return {
      id: LOCAL_PROVIDER,
      kind: "local",
      structured: saved!.check!.structured,
      effort: true,
      images: providerSeesImages(LOCAL_PROVIDER),
      models: [{ id: model.id, efforts: model.efforts }],
    };
  } catch {
    // Ollama is not running: the local model sits out until it is.
    return undefined;
  }
}

type LocalProgress = {
  phase: "pull" | "check";
  completed: number;
  total: number;
};
type LocalRun = {
  promise: Promise<LocalCheck>;
  abort: AbortController;
  progress: LocalProgress;
};

export type LocalEvent = {
  phase: "pull" | "check" | "done" | "failed" | "cancelled";
  status?: string;
  completed?: number;
  total?: number;
};

function readFeatures(db: Database.Database): Record<string, StoredSelection> {
  const rows = db
    .prepare(`SELECT feature, selection_json FROM feature_engines`)
    .all() as StoredRow[];
  return Object.fromEntries(
    rows.map((row) => [row.feature, JSON.parse(row.selection_json)]),
  );
}

export function engineHandlers(
  db: Database.Database,
  emit: (event: LoginNotice) => void,
  options: {
    auto?: boolean;
    onAuto?: () => void;
    /** Installer output, line by line, so setup can show progress. */
    onInstallLog?: (event: { provider: string; text: string }) => void;
    /** Tests run this script instead of the vendor installer. */
    installerFixture?: string;
    /** Download and check progress of the local model. */
    onLocal?: (event: LocalEvent) => void;
    /** Tests describe the computer instead of probing it. */
    hardware?: () => Promise<Hardware>;
  } = {},
) {
  const readHardware = options.hardware ?? probeHardware;
  // The download and check of the local model. One at a time; a second request waits for the same run.
  let localRun: LocalRun | null = null;
  let localStarting = false;
  let localLast: { outcome: "failed" | "cancelled"; detail: string } | null =
    null;
  function emitLocal(event: LocalEvent) {
    options.onLocal?.(event);
  }
  /** Records how a local download or check ended without a result and tells the screen. */
  function localStopped(err: unknown, abort: AbortController): { cancelled: boolean; detail: string } {
    const cancelled = abort.signal.aborted;
    const detail = cancelled ? "" : err instanceof Error ? err.message : String(err);
    localLast = { outcome: cancelled ? "cancelled" : "failed", detail };
    emitLocal({ phase: cancelled ? "cancelled" : "failed" });
    return { cancelled, detail };
  }
  /** Signing in, out and updating are for the subscription CLIs this build offers. */
  function requireCli(provider: ProviderId): void {
    if (!providers.has(provider) || disabled(provider) || provider.endsWith("-api"))
      throw new IpcError("unsupported", "engines.disabled");
  }
  async function localState() {
    const hw = await readHardware();
    const ollama = getFunnel().providers[LOCAL_PROVIDER];
    const installation = await ollama?.detect().catch(() => undefined);
    const running = installation?.installed === true;
    const downloaded = running
      ? (await ollama!.models().catch(() => [])).map((model) => model.id)
      : [];
    const advice = adviseLocal(hw, downloaded);
    const saved = readLocal(db);
    // A model the student downloaded or checked stays theirs. One saved by a pull that never finished follows the advice
    // for this computer as it is now, so more free space or a changed GPU is not hidden behind the old pick.
    const keepsSaved =
      !!saved &&
      (saved.check?.model === saved.model || downloaded.includes(saved.model));
    const id = keepsSaved ? saved.model : advice.tier?.model;
    const tier = id ? tierOf(id) : undefined;
    return {
      hardware: {
        ramBytes: hw.ramBytes,
        freeDiskBytes: hw.freeDiskBytes,
        gpu: advice.gpu,
      },
      reason: advice.reason,
      model: id
        ? {
            id,
            name: tier?.name ?? id,
            downloadBytes: tier?.downloadBytes ?? 0,
          }
        : null,
      ollama: { running, version: installation?.version ?? "" },
      downloaded: !!id && downloaded.includes(id),
      task: localRun ? { ...localRun.progress } : null,
      last: localLast,
      check: saved?.check ?? null,
      enabled: localUsable(saved),
      installUrl: localData.installUrl,
      minTokensPerSecond: localData.minTokensPerSecond,
      // What the smallest model needs, for the explanation on a computer that cannot run one.
      minimum: {
        ramGb: localData.minRamGb,
        vramGb: Math.min(...localData.tiers.map((t) => t.minVramGb)),
        unifiedGb: Math.min(...localData.tiers.map((t) => t.minUnifiedGb)),
        diskMarginGb: localData.diskMarginGb,
      },
    };
  }

  /** Turns the local model off and hands its tasks back to the other engines. */
  function dropLocal(saved: LocalSettings, check?: LocalCheck) {
    writeLocal(db, { ...saved, enabled: false, ...(check ? { check } : {}) });
    db.prepare(
      "DELETE FROM feature_engines WHERE json_extract(selection_json, '$.provider') = ?",
    ).run(LOCAL_PROVIDER);
    endConversations();
  }
  // Background recomputation is on in the app and off in unit tests, which
  // check the stored rows right after each call.
  let queue: Promise<unknown> = Promise.resolve();
  let lastAuto = 0;
  function reconfigure(rows?: OverviewRow[]): Promise<unknown> {
    const run = queue.then(() =>
      autoConfigureEngines(db, { rows })
        .then(() => options.onAuto?.())
        .catch(() => undefined),
    );
    queue = run;
    return run;
  }
  function reconfigureSoon(): void {
    if (options.auto) void reconfigure();
  }
  return {
    async overview() {
      const rows = await overviewRows();
      // Installs and sign-ins that happen outside Pyxis show up here, so a
      // changed engine set refreshes the automatic choices at most every 30 s.
      if (options.auto && Date.now() - lastAuto > 30_000) {
        lastAuto = Date.now();
        void reconfigure(rows);
      }
      const allowed = readAllowed(db);
      return rows.map((row) => ({
        ...row,
        allowed: isAllowed(allowed, row.id),
        // Models its subscription refused today: the engine still works, but not on these.
        refusedModels: refusedModelsOf(row.id),
        // Out of requests until then: automatic tasks go to the next tool meanwhile.
        limitedUntil: limitedUntil(row.id) ?? null,
        limitGuessed: limitIsGuess(row.id),
      }));
    },
    /**
     * The names a student reads for the engines and for every model listed so far. Read from memory only, so any screen
     * can ask without starting a CLI.
     */
    names() {
      return {
        engines: Object.fromEntries(
          [...providers].map((id) => [id, providerName(id)]),
        ),
        models: modelNames(),
      };
    },
    /**
     * The model of each role of a tool and the role of each task on it, from the catalog the automatic choice plans
     * from (`plannedModels`), so the row says what the planner runs. A tool the planner does not hold gets the file's preferred
     * models, and `known` is false.
     */
    roles(input: { provider: string }) {
      const models = plannedModels(input.provider);
      return { roles: rolesOf(input.provider, models ?? null), tasks: taskRolesOf(input.provider), known: models !== undefined };
    },
    /**
     * The engines the student lets Pyxis use (null means automatic, every engine that is ready) and the order they put
     * their tools in (null while they never set one).
     */
    choice() {
      return { allowed: readAllowed(db), order: readOrder(db) };
    },
    /**
     * Saves the order of the student's tools, first to last, or null to let Pyxis share the work among them again.
     * The automatic tasks move to the first tool of the list that can do them; tasks pinned to a model stay.
     */
    reorder(input: { order: string[] | null }) {
      if (
        input.order &&
        (input.order.length === 0 ||
          input.order.some((id) => !providers.has(id) || kindOf(id) !== "cli"))
      )
        throw invalidSelection();
      writeOrder(db, input.order);
      // A task that fails before the plan is worked out again already moves down the new list.
      rememberOrder(readOrder(db));
      // A chat that talked to the old first tool starts over with the new one.
      endConversations();
      lastAuto = Date.now();
      void reconfigure();
      return { ok: true as const };
    },
    /**
     * A call found an engine's program gone: its detection is read again, since CLI Funnel caches it for a minute, and
     * the automatic plan follows.
     */
    installChanged(provider: string) {
      try {
        getFunnel().refresh(provider as ProviderId);
      } catch {
        // The next scan reads it anyway.
      }
      hadEngines.delete(db);
      lastAuto = Date.now();
      return reconfigure();
    },
    /**
     * An engine hit a usage limit. When the failure named no reset time, the engine's own usage report is asked for
     * it (Claude, ChatGPT and Gemini have one), so the engine stays out until then instead of Pyxis's 30 minutes.
     */
    async limitChanged(provider: string) {
      const mark = guessedLimitMark(provider);
      if (mark === undefined) return;
      try {
        const usage = await getFunnel().rateLimits(provider as ProviderId, {
          signal: AbortSignal.timeout(30_000),
        });
        // The report answers for the limit asked about: one that was cleared or hit again meanwhile, or that got its
        // own time, keeps what it has, and the moment it was hit stays.
        const reset = usage.limit?.resetAt ? Date.parse(usage.limit.resetAt) : NaN;
        if (Number.isFinite(reset)) refineLimit(provider, mark, reset);
      } catch {
        // No usage report (an API key) or it failed: the guess stands.
      }
    },
    /**
     * Saves which engines Pyxis may use, or null for automatic. Tasks pinned to an engine left out lose the pin, since
     * Pyxis must not send them there, and the automatic plan is worked out again without it.
     */
    choose(input: { allowed: string[] | null }) {
      if (
        input.allowed &&
        (input.allowed.length === 0 ||
          input.allowed.some((id) => !providers.has(id)))
      )
        throw invalidSelection();
      writeAllowed(db, input.allowed);
      // A task that fails before the plan is worked out again must not fall back on an engine just left out.
      keepAllowed(input.allowed);
      if (input.allowed) {
        const left = new Set(input.allowed);
        const rows = db
          .prepare("SELECT feature, selection_json FROM feature_engines")
          .all() as StoredRow[];
        for (const row of rows) {
          const { provider } = JSON.parse(row.selection_json) as StoredSelection;
          if (provider !== LOCAL_PROVIDER && !left.has(provider))
            db.prepare("DELETE FROM feature_engines WHERE feature = ?").run(
              row.feature,
            );
        }
      }
      endConversations();
      hadEngines.delete(db);
      lastAuto = Date.now();
      void reconfigure();
      return { ok: true as const };
    },
    /** An engine was marked signed out or signed in again: the automatic plan follows at once. */
    signInChanged() {
      hadEngines.delete(db);
      lastAuto = Date.now();
      return reconfigure();
    },
    /**
     * Records that the student has read what these providers receive, then lets them take part in the automatic
     * choices. The recomputation lists models, which can take seconds, so the answer does not wait for it.
     */
    acknowledge(input: { providers: ProviderId[] }) {
      acknowledgeProviders(input.providers);
      lastAuto = Date.now();
      void reconfigure();
      return { ok: true as const };
    },
    async autoConfigure(input: { reset?: boolean; features?: string[] } = {}) {
      lastAuto = Date.now();
      const run = queue.then(() => autoConfigureEngines(db, input));
      queue = run.catch(() => undefined);
      // Screens that already read the old choices reload them.
      void run.then(() => options.onAuto?.()).catch(() => undefined);
      return run;
    },
    /**
     * What Pyxis knows about running a model on this computer: the hardware verdict, Ollama, the suggested model, a
     * download or check in progress, and the last check. The hardware query runs once per launch.
     */
    local: localState,
    /**
     * Downloads the suggested model through Ollama after the student agreed, then checks it. The local model turns on
     * when the check passes. Only offered when the hardware check suggests a model.
     */
    async localPull() {
      if (localRun) return localRun.promise;
      // A second press while this one still reads the state must not start a second download.
      if (localStarting) throw new IpcError("busy", "engines.local.busy");
      localStarting = true;
      const state = await localState().finally(() => {
        localStarting = false;
      });
      if (state.reason || !state.model)
        throw new IpcError("unsupported", "engines.local.cannotRun");
      if (!state.ollama.running)
        throw new IpcError("not-ready", "engines.local.ollamaMissing");
      // The student agreed to send study material to the model on this computer.
      acknowledgeProviders([LOCAL_PROVIDER]);
      const model = state.model.id;
      const abort = new AbortController();
      const run: LocalProgress = {
        phase: "pull",
        completed: 0,
        total: state.model.downloadBytes,
      };
      localLast = null;
      dropLocal({ model, enabled: false });
      const promise = (async () => {
        emitLocal({ phase: "pull", completed: 0, total: run.total });
        let shown = -1;
        await pullLocalModel(model, {
          signal: abort.signal,
          onProgress: (progress) => {
            run.completed = progress.completed;
            run.total = progress.total;
            // One update per whole percent is plenty for a progress bar.
            const percent = Math.floor(
              (progress.completed / Math.max(1, progress.total)) * 100,
            );
            if (percent === shown) return;
            shown = percent;
            emitLocal({ phase: "pull", ...progress });
          },
        });
        getFunnel().refresh(LOCAL_PROVIDER);
        run.phase = "check";
        emitLocal({ phase: "check" });
        const check = await checkLocalModel(model, { signal: abort.signal });
        writeLocal(db, { model, enabled: check.passed, check });
        emitLocal({ phase: "done" });
        reconfigureSoon();
        return check;
      })()
        .catch((err: unknown) => {
          const { cancelled, detail } = localStopped(err, abort);
          if (cancelled)
            throw new IpcError("aborted", "engines.local.cancelled");
          throw new IpcError("local-failed", "engines.local.pullFailed", {}, detail);
        })
        .finally(() => {
          if (localRun?.promise === promise) localRun = null;
        });
      localRun = { promise, abort, progress: run };
      return promise;
    },
    localCancel() {
      localRun?.abort.abort();
      return { ok: true as const };
    },
    /** Runs the check again on the downloaded model, for example after updating Ollama or closing other programs. */
    async localCheck() {
      const saved = readLocal(db);
      if (!saved) throw new IpcError("not-ready", "engines.local.cannotRun");
      if (localRun) throw new IpcError("busy", "engines.local.busy");
      const abort = new AbortController();
      const promise = checkLocalModel(saved.model, { signal: abort.signal });
      const run: LocalRun = {
        promise,
        abort,
        progress: { phase: "check", completed: 0, total: 0 },
      };
      localRun = run;
      localLast = null;
      emitLocal({ phase: "check" });
      try {
        const check = await promise;
        if (check.passed) writeLocal(db, { ...saved, enabled: true, check });
        else dropLocal(saved, check);
        emitLocal({ phase: "done" });
        reconfigureSoon();
        return check;
      } catch (err) {
        const { cancelled } = localStopped(err, abort);
        throw new IpcError(
          cancelled ? "aborted" : "local-failed",
          cancelled ? "engines.local.cancelled" : "engines.local.pullFailed",
        );
      } finally {
        if (localRun === run) localRun = null;
      }
    },
    /** Turns the local model on (only after a passed check) or off. Off hands its tasks back to the other engines. */
    localEnable(input: { enabled: boolean }) {
      const saved = readLocal(db);
      if (!saved) throw new IpcError("not-ready", "engines.local.cannotRun");
      if (input.enabled) {
        if (!localUsable({ ...saved, enabled: true }))
          throw new IpcError("unsupported", "engines.local.checkFirst");
        writeLocal(db, { ...saved, enabled: true });
      } else dropLocal(saved);
      reconfigureSoon();
      return { ok: true as const };
    },
    async models(input: { provider: ProviderId }) {
      await shellPathReady();
      const all = liveModels(await getFunnel().models(input.provider));
      const list = offeredModels(input.provider, all);
      rememberModels(input.provider, list, all);
      return list.map((model) => ({
        id: model.id,
        name: displayModelName(model.id, model.name),
        efforts: model.efforts,
        defaultEffort: model.defaultEffort,
        fast: model.fast,
      }));
    },
    async test(
      input: {
        provider: ProviderId;
        model?: string;
        effort?: string;
        fast?: boolean;
      },
      signal?: AbortSignal,
    ) {
      if (disabled(input.provider)) {
        throw new IpcError("unsupported", "engines.disabled");
      }
      if (input.model !== undefined && !acceptedIds(input.provider, input.model, input.effort)) throw invalidSelection();
      const started = Date.now();
      // Where this test began among refusals: one that lands while it runs is newer, and its answer must not undo it.
      const startedAt = engineClock();
      // The student's cancel and the deadline both stop the turn; only the deadline reads as a timeout.
      const deadline = new AbortController();
      const timer = setTimeout(() => deadline.abort(), TEST_DEADLINE_MS);
      let tested: string | undefined;
      try {
        // The cheapest model is looked up only when the student did not pick one.
        const { model, effort } = input.model
          ? testEffort(input.provider, input.model, input.effort)
          : await cheapestTest(input.provider);
        tested = model;
        // Closed while the model list was read: no CLI starts.
        signal?.throwIfAborted();
        const result = await runTurn({
          selection: {
            provider: input.provider,
            model,
            effort,
            fast: input.fast,
          },
          // Claude Code swaps its own long instructions for this line when tools are off, which takes a test from
          // about 5,000 input tokens to under 2,000. Antigravity and Codex keep theirs whatever Pyxis sends.
          system: TEST_SYSTEM,
          prompt: TEST_PROMPT,
          signal: signal
            ? AbortSignal.any([signal, deadline.signal])
            : deadline.signal,
        });
        // The engine answered, so a sign-in refused earlier works again and it has requests left.
        clearSignOutBefore(input.provider, startedAt);
        clearLimitBefore(input.provider, startedAt);
        // The first successful confirmation becomes the default, unless the student left this engine out. INSERT OR
        // IGNORE preserves a choice made while this asynchronous test ran.
        if (isAllowed(readAllowed(db), input.provider))
          db.prepare(
            "INSERT OR IGNORE INTO feature_engines (feature, selection_json, updated_at) VALUES ('default', ?, ?)",
          ).run(
            JSON.stringify({
              provider: input.provider,
              model: result.model,
              ...(effort ? { effort } : {}),
              ...(input.fast !== undefined ? { fast: input.fast } : {}),
              auto: true,
            }),
            Date.now(),
          );
        return {
          ok: true as const,
          latencyMs: Date.now() - started,
          model: result.model,
          inputTokens: result.inputTokens,
        };
      } catch (err) {
        if (signal?.aborted) throw err;
        if (deadline.signal.aborted)
          throw new IpcError("timeout", "engines.errors.timeout");
        const translated = translateEngineError(err, input.provider);
        // A refused sign-in or key: the engine reads signed out and leaves the automatic plan until it is back.
        if (translated.code === "not-logged-in" || translated.code === "refused")
          markSignedOut(input.provider);
        // Out of requests: the row says so, and automatic tasks go to the next tool until the limit resets.
        if (translated.code === "quota")
          benchEngine(
            input.provider,
            "limit",
            err && typeof err === "object" && "limit" in err
              ? (err.limit as { resetAt?: string; retryAfterMs?: number })
              : undefined,
          );
        // A model the subscription leaves out: the engine works, but the plan and the next test skip that model.
        if (translated.code === "model-not-included" && tested)
          benchModel(input.provider, tested);
        throw new IpcError(
          translated.code,
          translated.messageKey,
          { provider: input.provider },
          err instanceof Error ? err.message : "",
        );
      } finally {
        clearTimeout(timer);
      }
    },
    setFeature(input: {
      feature: (typeof features)[number];
      provider: ProviderId;
      model: string;
      effort?: string;
      fast?: boolean;
    }) {
      // Hard exercises always go to the strong model of the tool answering the chat, which no pin may change.
      if (input.feature === "solve") throw invalidSelection();
      const local = input.provider === LOCAL_PROVIDER;
      if (!providers.has(input.provider) && !local) {
        throw invalidSelection();
      }
      if (local) {
        // Only the checked model, and only while it is on.
        const saved = readLocal(db);
        if (!localUsable(saved) || saved!.model !== input.model)
          throw new IpcError("unsupported", "engines.local.checkFirst");
        if (
          localData.strictFeatures.includes(input.feature) &&
          !saved!.check!.structured
        )
          throw new IpcError("unsupported", "engines.local.noStructured");
      }
      if (disabled(input.provider))
        throw new IpcError("unsupported", "engines.disabled");
      // The student left this engine out of the ones Pyxis may use.
      if (!local && !isAllowed(readAllowed(db), input.provider))
        throw invalidSelection();
      // A tool runs its maker's models only.
      if (offLimits(input.provider, input.model)) throw invalidSelection();
      if (!local && !acceptedIds(input.provider, input.model, input.effort)) throw invalidSelection();
      if (!isProviderAcknowledged(input.provider))
        throw new IpcError(
          "disclosure-required",
          "engines.errors.disclosure-required",
        );
      const capability = getFunnel().providers[input.provider]!.capabilities;
      if (
        (input.effort && !capability.effort) ||
        (input.fast && !capability.fast)
      )
        throw invalidSelection();
      const warning =
        input.feature === "vision"
          ? capabilityWarning(input.model, "vision")
          : null;
      const now = Date.now();
      db.prepare(
        `INSERT INTO feature_engines (feature, selection_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(feature) DO UPDATE SET selection_json = excluded.selection_json, updated_at = excluded.updated_at`,
      ).run(
        input.feature,
        JSON.stringify({
          provider: input.provider,
          model: input.model,
          ...(input.effort ? { effort: input.effort } : {}),
          ...(input.fast !== undefined ? { fast: input.fast } : {}),
        }),
        now,
      );
      // A chat that talked to the old engine starts over with the new one.
      endConversations();
      return { warning };
    },
    /** Which tasks the student switched off, read apart from the model rows, which may not exist yet. */
    switchedOff() {
      return { solve: isFeatureOff(db, "solve") };
    },
    /** "Spento" for hard exercises: the chat's model is no longer offered the stronger model, or is again. */
    setFeatureOff(input: { feature: "solve"; off: boolean }) {
      setFeatureOff(db, input.feature, input.off);
      // A live session listed its tools when it started, so it starts over with the list this changes.
      endConversations();
      return { ok: true as const };
    },
    /** Sets, or with no `effort` clears, the student's reasoning effort for one task. */
    setEffort(input: { feature: (typeof features)[number]; effort?: string }) {
      const row = db
        .prepare(`SELECT selection_json FROM feature_engines WHERE feature = ?`)
        .get(input.feature) as { selection_json: string } | undefined;
      if (!row)
        throw invalidSelection();
      const {
        effort: _old,
        effortChoice: _choice,
        ...rest
      } = JSON.parse(row.selection_json) as StoredSelection;
      const listed = effortsOf(rest.provider, rest.model);
      if (input.effort && listed && !listed.includes(input.effort))
        throw invalidSelection();
      // Pyxis's own rows keep the pick beside the effort it works out; a pinned row stores the pick as its effort.
      const effort =
        input.effort ??
        (rest.auto && listed
          ? automaticEffortOn(rest.provider, input.feature, listed)
          : undefined);
      db.prepare(
        `UPDATE feature_engines SET selection_json = ?, updated_at = ? WHERE feature = ?`,
      ).run(
        JSON.stringify({
          ...rest,
          ...(effort ? { effort } : {}),
          ...(rest.auto && input.effort ? { effortChoice: input.effort } : {}),
        }),
        Date.now(),
        input.feature,
      );
      endConversations();
      return { ok: true as const };
    },
    capability(input: { model: string; need: Need }) {
      return { warning: capabilityWarning(input.model, input.need) };
    },
    usage(input: { since: number }) {
      return usageSince(db, input.since).map((row) => ({
        ...row,
        name: providerName(row.provider),
      }));
    },
    features() {
      return readFeatures(db);
    },
    remove(input: { provider: ProviderId }) {
      if (!providers.has(input.provider))
        throw invalidSelection();
      db.prepare(
        "DELETE FROM feature_engines WHERE json_extract(selection_json, '$.provider') = ?",
      ).run(input.provider);
      endConversations();
      reconfigureSoon();
      return { ok: true as const };
    },
    async logout(input: { provider: ProviderId }) {
      requireCli(input.provider);
      if (NO_SIGN_OUT.has(input.provider))
        throw new IpcError("unsupported", "engines.signOutUnsupported");
      loginSessions.get(input.provider)?.cancel();
      loginSessions.delete(input.provider);
      endConversations();
      await shellPathReady();
      await getFunnel().logout(input.provider);
      hadEngines.delete(db);
      if (options.auto) await reconfigure();
      return { ok: true as const };
    },
    async update(input: { provider: ProviderId }) {
      requireCli(input.provider);
      await shellPathReady();
      const result = await getFunnel().update(input.provider);
      if (result.changed && options.auto) await reconfigure();
      return {
        changed: result.changed,
        version: result.to ?? result.from ?? "",
      };
    },
    async login(input: { provider: ProviderId }) {
      requireCli(input.provider);
      loginSessions.get(input.provider)?.cancel();
      const session = getFunnel().login(input.provider);
      loginSessions.set(input.provider, session);
      const iterator = session[Symbol.asyncIterator]();
      try {
        let step = await iterator.next();
        while (!step.done && step.value.type === "log")
          step = await iterator.next();
        // A session that ended before its first event, after cancelLogin or a newer login replaced it, was cancelled.
        const cancelled = loginSessions.get(input.provider) !== session;
        void (async () => {
          try {
            let next = await iterator.next();
            while (!next.done) {
              // A sign-in Pyxis ran undoes one the provider refused before.
              if (next.value.type === "done") clearSignOut(input.provider);
              if (next.value.type !== "log")
                emit(notice(input.provider, next.value));
              // Signed in is shown at once; choosing models can take seconds and happens after.
              if (next.value.type === "done") reconfigureSoon();
              next = await iterator.next();
            }
          } catch {
            emit({ provider: input.provider, type: "error" });
          } finally {
            if (loginSessions.get(input.provider) === session)
              loginSessions.delete(input.provider);
          }
        })();
        if (step.value?.type === "done") {
          clearSignOut(input.provider);
          reconfigureSoon();
        }
        if (step.value) return notice(input.provider, step.value);
        return cancelled
          ? { provider: input.provider, type: "cancelled" }
          : { provider: input.provider, type: "error", message: "no-event" };
      } catch {
        // A sign-in the student cancelled, or a newer one replaced, is not a failure.
        if (loginSessions.get(input.provider) !== session)
          return { provider: input.provider, type: "cancelled" };
        loginSessions.delete(input.provider);
        throw new IpcError("cli-failed", "engines.errors.cli-failed");
      }
    },
    /**
     * Runs the vendor's official installer for a CLI that is not on this computer yet. A second call while one runs
     * waits for the same install.
     */
    install(input: { provider: ProviderId }) {
      if (!isInstallable(input.provider) || disabled(input.provider))
        throw new IpcError("unsupported", "engines.disabled");
      const running = installs.get(input.provider);
      if (running) return running.promise;
      const abort = new AbortController();
      const promise = runInstaller(input.provider, {
        signal: abort.signal,
        command: options.installerFixture
          ? ["/bin/sh", [options.installerFixture, input.provider]]
          : undefined,
        onLog: (text) =>
          options.onInstallLog?.({ provider: input.provider, text }),
      })
        .then(
          () => {
            // A scan that began before the install ended can still say the program is missing: the next one starts over.
            scanning = null;
            reconfigureSoon();
            return { ok: true as const };
          },
          (err: unknown) => {
            if (abort.signal.aborted)
              throw new IpcError("aborted", "setup.install.cancelled");
            throw new IpcError(
              "install-failed",
              "setup.install.failed",
              {},
              err instanceof Error ? err.message : String(err),
            );
          },
        )
        .finally(() => installs.delete(input.provider));
      installs.set(input.provider, { promise, abort });
      return promise;
    },
    cancelInstall(input: { provider: ProviderId }) {
      installs.get(input.provider)?.abort.abort();
      return { ok: true as const };
    },
    /** Stops a sign-in the student walked away from, so its events cannot reach another engine's screen. */
    cancelLogin(input: { provider: ProviderId }) {
      loginSessions.get(input.provider)?.cancel();
      loginSessions.delete(input.provider);
      return { ok: true as const };
    },
    sendCode(input: { provider: ProviderId; code: string }) {
      const session = loginSessions.get(input.provider);
      if (!session)
        throw new IpcError("not-ready", "engines.errors.not-logged-in");
      session.sendCode(input.code);
      return {};
    },
  };
}

/**
 * The effort a test of the student's model runs at: the level they picked, or the nearest the model lists. With no
 * pick, the lowest level, since a test only checks that the engine answers.
 */
function testEffort(
  provider: ProviderId,
  model: string,
  wanted: string | undefined,
): { model: string; effort?: string } {
  // The screen can hold a level the chosen model does not list; the model gets the nearest one it has.
  const effort = wanted
    ? resolveEffort(provider, model, wanted)
    : getFunnel().providers[provider]?.capabilities.effort
      ? nearestEffort("low", effortsOf(provider, model) ?? [])
      : undefined;
  // A level the tool lists as a model of its own runs as that id with no effort flag, as `selectionFor` does.
  const runs = runsAs(provider, model, effort);
  if (runs !== model) return { model: runs };
  return { model, ...(effort ? { effort } : {}) };
}

/** Without the student's pick, a test runs on the provider's cheapest tier at its lowest effort. */
async function cheapestTest(
  provider: ProviderId,
): Promise<{ model: string; effort?: string }> {
  const all = liveModels(await getFunnel().models(provider));
  const models = offeredModels(provider, all);
  rememberModels(provider, models, all);
  const listed: AutoProvider = {
    id: provider,
    kind: kindOf(provider),
    effort: true,
    models: models.map((row) => ({ id: row.id, efforts: row.efforts })),
  };
  // A model the subscription refused today would fail the test again, unless the engine has no other.
  const [open] = withoutRefusedModels([listed]);
  const model =
    pickModel(open!.models.length ? open! : listed, "fast")?.id ?? "";
  return testEffort(provider, model, undefined);
}
