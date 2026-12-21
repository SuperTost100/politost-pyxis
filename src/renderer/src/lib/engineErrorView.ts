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
 * What a screen says for an engine error. A refused sign-in names the engine and offers its sign-in, and a model the
 * subscription leaves out names the engine and offers a choice of another model, when the error says which engine it
 * was. Every other error keeps its own message. `connectedNow` says whether a tool is connected at this moment, which
 * decides what an error for want of one offers.
 */
export function engineErrorView(
  key: string,
  provider: string | undefined,
  name?: string,
  connectedNow = false,
): EngineErrorView {
  // Every screen says the same thing when no tool is connected, and offers the same way to connect one. A failure
  // stored from before a tool was connected says it can run now, and the screen offers its own Riprova.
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

/** The `provider` an engine error carries in its params, if any. */
export function errorProvider(err: unknown): string | undefined {
  const params =
    err && typeof err === "object" && "params" in err
      ? (err as { params: unknown }).params
      : undefined;
  const provider =
    params && typeof params === "object" && "provider" in params
      ? (params as { provider: unknown }).provider
      : undefined;
  return typeof provider === "string" ? provider : undefined;
}
