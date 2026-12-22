import { isInstallable } from "../../../shared/installers";
import { isRetiredProvider } from "../../../shared/limits";
import { RETIRED_TOOL_NAMES, TOOL_NAMES } from "../../../shared/tool-names";

/** Engine names for an error read before the engine list has loaded. */
export const ENGINE_NAMES: Record<string, string> = {
  ...TOOL_NAMES,
  // Only for an old record that still names a tool Pyxis no longer offers.
  ...RETIRED_TOOL_NAMES,
  "anthropic-api": "Anthropic API",
  "openai-api": "OpenAI API",
  ollama: "Ollama",
};

export type EngineErrorView = {
  key: string;
  params: Record<string, string>;
  /** The CLI to sign in to again, when the error is its refused sign-in. */
  signIn?: string;
  /** The subscription refused the model: the student can pick another model or engine in Settings. */
  chooseModel?: boolean;
  /** No AI tool is connected: asking again cannot work until the student connects one in Settings. */
  connect?: boolean;
  /** The tool ran out of requests: the student can pick another tool in Settings. */
  chooseTool?: boolean;
  /** When the tool that ran out has its requests again, in ms since the epoch, while that is still to come. */
  until?: number;
};

const ENGINE_MISSING = "engines.errors.engine-missing";

/**
 * Whether an error says that no AI tool is connected: a request's error (its `code` or `messageKey`), a job's stored
 * error text, or a message key.
 */
export function isEngineMissing(err: unknown): boolean {
  if (typeof err === "string") return err.includes("engine-missing");
  if (!err || typeof err !== "object") return false;
  const { code, messageKey } = err as { code?: unknown; messageKey?: unknown };
  return code === "engine-missing" || messageKey === ENGINE_MISSING;
}

/**
 * What a screen says for an engine error. A refused sign-in names the engine and offers its sign-in, a model the
 * subscription leaves out names the engine and offers a choice of another model, and a usage limit names the engine,
 * says when its requests are back and offers another tool, when the error says which engine it was. Every other error
 * keeps its own message. `connectedNow` says whether a tool is connected at this moment, which decides what an error for
 * want of one offers. `limitedUntil` is when the engine's limit resets, as Settings reads it (`engines.overview`).
 */
export function engineErrorView(
  key: string,
  provider: string | undefined,
  name?: string,
  connectedNow = false,
  limitedUntil?: number | null,
  now = Date.now(),
): EngineErrorView {
  // Every screen says the same thing when no tool is connected, and offers the same way to connect one. A failure
  // stored from before a tool was connected says it can run now, and the screen offers its own Riprova.
  // The tool a job ran on is no longer on this computer: with no other one connected that is the same thing.
  if (key === "engines.errors.not-installed" && !connectedNow) return { key: ENGINE_MISSING, params: {}, connect: true };
  if (key === ENGINE_MISSING)
    return connectedNow ? { key: `${ENGINE_MISSING}-since`, params: {} } : { key, params: {}, connect: true };
  // A saved error that names a tool Pyxis no longer offers is history: it says what the work was set to run on, and
  // offers no sign-in and no choice of its models, which no longer exist.
  if (
    provider &&
    isRetiredProvider(provider) &&
    ["engines.errors.not-logged-in", "engines.errors.model-not-included", "engines.errors.quota"].includes(key)
  )
    return { key: "engines.errors.retiredTool", params: { name: ENGINE_NAMES[provider] ?? provider } };
  if (key === "engines.errors.model-not-included" && provider)
    return {
      key: "engines.errors.modelNotIncludedNamed",
      params: { name: name ?? ENGINE_NAMES[provider] ?? provider },
      chooseModel: true,
    };
  if (key === "engines.errors.quota")
    return provider
      ? {
          key: limitedUntil && limitedUntil > now ? "engines.errors.quotaNamedUntil" : "engines.errors.quotaNamed",
          params: { name: name ?? ENGINE_NAMES[provider] ?? provider },
          chooseTool: true,
          ...(limitedUntil && limitedUntil > now ? { until: limitedUntil } : {}),
        }
      : { key, params: {}, chooseTool: true };
  if (key === "engines.errors.not-installed" && provider)
    return { key: "engines.errors.notInstalledNamed", params: { name: name ?? ENGINE_NAMES[provider] ?? provider }, chooseTool: true };
  if (key === "engines.errors.network" && provider)
    return { key: "engines.errors.networkNamed", params: { name: name ?? ENGINE_NAMES[provider] ?? provider } };
  if (key !== "engines.errors.not-logged-in" || !provider)
    return { key, params: {} };
  return {
    key: "engines.errors.signedOutNamed",
    params: { name: name ?? ENGINE_NAMES[provider] ?? provider },
    ...(isInstallable(provider) ? { signIn: provider } : {}),
  };
}

/**
 * When the requests of a tool out of them are back, to tell the student: undefined when nobody knows. A request's
 * error carries the reset core had when it failed (`until`, only one the provider gave) and when that was (`at`). A
 * tools list read after that is newer and wins, even when it says the tool is back or that its wait is only Pyxis's
 * guess (`limitGuessed`); one read before it, or none, leaves the error's own reset. A stored error carries neither,
 * so the list is all there is.
 */
export function quotaReset(
  params: { at?: unknown; until?: unknown },
  row: { limitedUntil?: number | null; limitGuessed?: boolean } | undefined,
  rowReadAt: number | undefined,
): number | undefined {
  const fromRow = row && !row.limitGuessed ? (row.limitedUntil ?? undefined) : undefined;
  if (typeof params.at !== "number") return fromRow;
  if (row && rowReadAt !== undefined && rowReadAt > params.at) return fromRow;
  return typeof params.until === "number" ? params.until : undefined;
}

/** The params an engine error carries, such as its `provider` and the reset core read (`at`, `until`). */
export function errorParams(err: unknown): Record<string, unknown> {
  const params = err && typeof err === "object" && "params" in err ? (err as { params: unknown }).params : undefined;
  return params && typeof params === "object" ? (params as Record<string, unknown>) : {};
}

/** The `provider` an engine error carries in its params, if any. */
export function errorProvider(err: unknown): string | undefined {
  const provider = errorParams(err).provider;
  return typeof provider === "string" ? provider : undefined;
}
