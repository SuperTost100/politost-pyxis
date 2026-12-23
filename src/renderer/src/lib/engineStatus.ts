/** The fields of an `engines.overview` row that decide what the student sees. */
export type EngineState = {
  kind: "cli" | "api";
  installed: boolean;
  loggedIn: boolean;
  refused: boolean;
  disabled: boolean;
  /** The installed program is older than Pyxis can run (Antigravity before 1.5): it is left out until it is updated. */
  outdated?: boolean;
  /** Models the engine's subscription refused today. It still works on its other models. */
  refusedModels?: readonly string[];
  /** When its usage limit resets, in milliseconds since the epoch, while it is out of requests. */
  limitedUntil?: number | null;
};

export type EngineStatus = {
  /** The row's tone, shown with an icon and a word. */
  tone: "ok" | "warn" | "error" | "idle";
  /** The word, as a translation key. */
  label: string;
  /** What the row's button does: sign in, install, or nothing to fix. */
  fix: "signIn" | "install" | null;
};

/**
 * One reading of an engine's state for setup and Settings: ready, out of requests for now, ready without some models
 * (its subscription refused one), too old to run (Antigravity before 1.5), signed out, sign-in refused (the CLI says signed in but the provider turned a call away), not installed, or not
 * offered by this build.
 */
export function engineStatus(row: EngineState, now = Date.now()): EngineStatus {
  if (row.disabled)
    return { tone: "idle", label: "engines.unavailable", fix: null };
  if (!row.installed)
    return {
      tone: "idle",
      label: "engines.notInstalled",
      fix: row.kind === "cli" ? "install" : null,
    };
  // Installed and signed in, but too old to run: nothing to sign in to, the program has to be updated outside Pyxis.
  if (row.outdated)
    return { tone: "warn", label: "engines.state.outdated", fix: null };
  // An API key has no sign-in: its row keeps the test, which checks the key again.
  if (row.refused)
    return {
      tone: "error",
      label: "engines.state.refused",
      fix: row.kind === "cli" ? "signIn" : null,
    };
  if (!row.loggedIn)
    return {
      tone: "warn",
      label: "engines.state.signedOut",
      fix: row.kind === "cli" ? "signIn" : null,
    };
  // Signed in, but out of requests until its limit resets: Pyxis goes on with the next tool meanwhile.
  if (row.limitedUntil && row.limitedUntil > now)
    return { tone: "warn", label: "engines.state.outOfRequests", fix: null };
  // Signed in and working, but a call or a test was refused for its model: "Ready" alone would hide that.
  if (row.refusedModels?.length)
    return { tone: "warn", label: "engines.state.limited", fix: null };
  return { tone: "ok", label: "engines.state.ready", fix: null };
}

/**
 * Whether there are models to choose for the student's work: some engine is connected, or its sign-in expired, which
 * keeps the choices on screen because they are saved and come back with it. The local model is not one of these rows.
 */
export function hasModelsToChoose(rows: readonly EngineState[]): boolean {
  return rows.some(
    (row) =>
      row.installed &&
      !row.disabled &&
      !row.outdated &&
      (row.loggedIn || row.refused),
  );
}

type ChoiceRow = EngineState & { id: string };

/**
 * The engines the student can tick: every CLI this build offers, installed or not, and each API provider whose key is
 * saved. `keys` are the saved vendors, such as "openai".
 */
export function choiceRows<T extends ChoiceRow>(
  rows: readonly T[],
  keys: readonly string[],
): T[] {
  return rows.filter(
    (row) =>
      !row.disabled &&
      (row.kind === "cli" ||
        keys.includes(row.id === "anthropic-api" ? "anthropic" : "openai")),
  );
}

/** The saved API keys as the screen has them: still being read, unreadable, or read. */
export type KeyStatus =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "loaded"; configured: readonly string[] };

/** The key status of a `keys.status()` query, read the way `manualChoice` needs it. */
export function keyStatus(query: {
  isPending: boolean;
  isError: boolean;
  data?: { configured: readonly string[] };
}): KeyStatus {
  // A failed refetch keeps the earlier keys as data, which may no longer be true, so the failure wins.
  if (query.isError) return { status: "failed" };
  if (query.data) return { status: "loaded", configured: query.data.configured };
  return { status: "loading" };
}

/**
 * Whether the student can pick engines by hand, and the rows to show. Until the saved keys are read the list cannot
 * know the keyed API engines, so "I choose" would save a pick without them and drop their pinned tasks: it waits
 * (`loading`) or offers a retry (`failed`), and the rows show the CLIs alone meanwhile.
 */
export function manualChoice<T extends ChoiceRow>(
  rows: readonly T[],
  keys: KeyStatus,
): { state: "loading" | "failed" | "ready"; rows: T[] } {
  if (keys.status === "loaded")
    return { state: "ready", rows: choiceRows(rows, keys.configured) };
  return { state: keys.status, rows: choiceRows(rows, []) };
}

/**
 * Where "I choose" starts: every engine that is ready, API providers included, so nothing changes until a box is
 * unticked. With none ready, the installed ones.
 */
export function chosenStart(rows: readonly ChoiceRow[]): string[] {
  const ready = rows.filter((row) => row.installed && row.loggedIn && !row.outdated);
  return (ready.length ? ready : rows.filter((row) => row.installed && !row.outdated)).map(
    (row) => row.id,
  );
}
