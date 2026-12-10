import { z } from "zod";
import { IpcError, isAbort } from "../../shared/ipc";
import { repairModelStrings } from "../../shared/latex-repair";
import { parseLooseJson } from "../../shared/smart-text";
import { engineSeesImages } from "./capabilities";
import {
  benchEngine,
  benchModel,
  clearLimitBefore,
  engineClock,
  clearSignOutBefore,
  isBenched,
  isModelBenched,
  markMissing,
  markSignedOut,
} from "./bench";
import { atLowEffort, modelName } from "./efforts";
import { isRetiredProvider } from "../../shared/limits";
import { engineIpcError, fallbackReason } from "./errors";
import {
  providerName,
  reachedTools,
  runTurn,
  type EngineResult,
  type Selection,
  type TurnInput,
} from "./funnel";
import { afterFirstPlan, currentSelection, fallbackSelection, jobEngine, selectionOn, type FallbackReason } from "./selection";
import { currentUsageScope, reportUsage, withUsageScope, type UsageScope } from "./usage";

export type GenerateInput = {
  prompt: string;
  /**
   * The prompt for the engine that answers, when it depends on the engine (the earlier conversation a chat hands over is
   * sized to the engine's window). An automatic choice can move to another engine, and `prompt` was built for the first.
   */
  promptFor?: (provider: string) => string;
  /** The follow-up for the engine that resumes a chat's session, for the same reason as `promptFor`. */
  followUpFor?: (provider: string) => string;
  system?: string;
  /** `chosenFor` marks a selection Pyxis chose itself (see `selectionFor`); the engine never receives it. */
  selection: Omit<Selection, "cwd" | "access"> & { chosenFor?: string };
  schema?: z.ZodType;
  /**
   * Keys of the structured reply whose strings are kept exactly as the model wrote them. Every other string has the
   * LaTeX it lost restored (see `repairModelStrings`), which turns the `\n` of a Python string into a line break, so
   * the field that holds code is named here.
   */
  verbatim?: readonly string[];
  signal?: AbortSignal;
  onDelta?: (text: string) => void;
  attachments?: Array<{
    type: "image";
    mediaType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
    data: string;
  }>;
  /**
   * The pictures for the engine that answers, when the caller can do without them and decides by the engine: a photo that
   * was also read as text goes to an engine that reads images, and to none that cannot, however the call got there (a
   * fallback after a limit included). It does not limit where the call may go; `attachments` does.
   */
  attachmentsFor?: (selection: Omit<Selection, "cwd" | "access">) => GenerateInput["attachments"];
  /** A chat turn: see `TurnInput.conversation`. */
  conversation?: TurnInput["conversation"];
  /** Pyxis's tools for a chat turn: see `TurnInput.tools`. Not sent with a schema repair. */
  tools?: TurnInput["tools"];
  /** Use the provider's prompt cache for the system prompt and the conversation so far. */
  cache?: boolean;
  /** What the call's tokens are counted for, on top of the scope it runs in (a job step sets its job). */
  usage?: UsageScope;
  /**
   * The name of a call that runs at low effort where the model file says so (`outline`, `first-part`, `review`, `quiz`).
   * Each attempt, on the engine that answers instead included, runs it at the lowest effort the model file gives that
   * tool for it (`atLowEffort()`).
   */
  lowEffort?: string;
  /** Called with the engine that answers instead, before it starts: one the selected engine moved to, or the one a saved selection now names. */
  onEngine?: (selection: Omit<Selection, "cwd" | "access">) => void;
  run?: typeof runTurn;
};

export type EngineFallback = {
  from: string;
  to: string;
  reason: FallbackReason;
};

export type GenerateOutput = EngineResult & {
  data?: unknown;
  /** Set when the automatic engine failed and another one answered. */
  fallback?: EngineFallback;
};

let onFallback: ((event: EngineFallback) => void) | undefined;

/**
 * How many more models a call tries after the subscription refused the one it was on. A plan that refuses one model
 * often refuses its neighbours too (some plans count usage by whole model families), so one step is not enough, and an
 * unbounded walk would keep the student waiting through every model the engine lists.
 */
export const MODEL_STEPS = 3;

/**
 * How many more tools a call tries after the first one it moved to was out as well (out of requests, signed out, not
 * installed). Each tool that fails this way is marked and left out of the next step, so the walk ends by itself with
 * the last tool; the bound only keeps a call from walking a list longer than the tools Pyxis offers.
 */
export const ENGINE_STEPS = 6;

/** Core tells the window which engine answered instead, so the student knows why the reply looks different. */
export function setFallbackListener(
  listener: ((event: EngineFallback) => void) | undefined,
): void {
  onFallback = listener;
}

/**
 * The JSON Schema sent with a structured request, in the strict form Codex and the OpenAI API require: unknown object
 * properties are not allowed, every key is required, and an optional key may be null instead (`parsed` drops it).
 */
export function jsonSchema(schema: z.ZodType): Record<string, unknown> {
  const json = plainSchema(schema);
  lock(json);
  return json;
}

function plainSchema(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { target: "draft-7" }) as Record<string, unknown>;
}

function lock(node: unknown): void {
  if (!node || typeof node !== "object") return;
  const record = node as Record<string, unknown>;
  if (record.type === "object") {
    record.additionalProperties = false;
    const properties = record.properties as Record<string, unknown> | undefined;
    if (properties) {
      const required = new Set(Array.isArray(record.required) ? record.required : []);
      for (const [key, value] of Object.entries(properties))
        if (!required.has(key)) properties[key] = { anyOf: [value, { type: "null" }] };
      record.required = Object.keys(properties);
    }
  }
  // zod writes a discriminated union as oneOf, which Codex and the OpenAI API refuse in strict mode. The shapes differ in
  // their `kind` constant, so at most one can match and anyOf accepts the same answers.
  if (Array.isArray(record.oneOf)) {
    record.anyOf = record.oneOf;
    delete record.oneOf;
  }
  for (const value of Object.values(record)) {
    if (Array.isArray(value)) value.forEach(lock);
    else lock(value);
  }
}

function parsed(schema: z.ZodType, result: EngineResult, verbatim?: readonly string[]): unknown {
  const value =
    result.structured == null ? tryJson(result.text, verbatim) : repaired(result.structured, verbatim);
  const check = schema.safeParse(withoutOptionalNulls(value, plainSchema(schema)));
  return check.success ? check.data : null;
}

/**
 * The value without the nulls a strict schema let the model write for keys it left out. `node` is the schema before
 * `lock`, where those keys are not required; a null under a required key is a nullable value and stays.
 */
function withoutOptionalNulls(value: unknown, node: unknown): unknown {
  const shapes = branches(node);
  if (Array.isArray(value))
    return value.map((item) => withoutOptionalNulls(item, { anyOf: shapes.map((shape) => shape.items) }));
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  // A union's shapes differ in their `kind` constant; only the shapes whose constants the value carries apply to it.
  const matching = shapes.filter((shape) => {
    const properties = shape.properties as Record<string, { const?: unknown }> | undefined;
    return (
      properties !== undefined &&
      Object.entries(properties).every(
        ([key, property]) => property?.const === undefined || record[key] === property.const,
      )
    );
  });
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(record)) {
    const known = matching.filter((shape) => key in (shape.properties as Record<string, unknown>));
    const optional =
      known.length > 0 &&
      known.every((shape) => !(Array.isArray(shape.required) && shape.required.includes(key)));
    if (item === null && optional) continue;
    out[key] = withoutOptionalNulls(item, {
      anyOf: known.map((shape) => (shape.properties as Record<string, unknown>)[key]),
    });
  }
  return out;
}

/** The schemas a value may match: the node itself and every shape of its unions. */
function branches(node: unknown): Array<Record<string, unknown>> {
  if (!node || typeof node !== "object") return [];
  const record = node as Record<string, unknown>;
  const nested = ["anyOf", "oneOf", "allOf"].flatMap((key) =>
    Array.isArray(record[key]) ? (record[key] as unknown[]).flatMap(branches) : [],
  );
  return [record, ...nested];
}

/**
 * The value a text holds as JSON, or undefined when it holds none. LaTeX a model wrote with single backslashes is
 * restored here and in every structured answer, so no feature shows "m", a tab and "heta" for `m\theta`.
 */
export function tryJson(text: string, verbatim?: readonly string[]): unknown {
  const value = parseLooseJson(text, verbatim);
  return value === undefined ? undefined : repaired(value, verbatim);
}

/** `repairModelStrings`, except for the strings under the top-level keys named in `verbatim`. */
function repaired(value: unknown, verbatim?: readonly string[]): unknown {
  if (!verbatim?.length || !value || typeof value !== "object" || Array.isArray(value))
    return repairModelStrings(value);
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, verbatim.includes(key) ? item : repairModelStrings(item)]),
  );
}

/**
 * Where the first attempt of a call goes instead of `input.selection`, or undefined when it runs there. A job the student
 * told to go on with another tool, since the one it ran on was out of requests, runs there from now on. An automatic
 * engine still out after a usage limit, a sign-out or a missing program, or a model the subscription refused, is skipped
 * until it is back. A caller that decides something by the tool that will run the call asks here, as `generate()` does.
 */
export function startingMove(
  input: Pick<GenerateInput, "selection" | "attachments">,
): { to: GenerateInput["selection"]; reason?: FallbackReason } | undefined {
  const chosen = jobEngine(currentUsageScope()?.jobId);
  const chosenSelection =
    chosen && chosen !== input.selection.provider
      ? seenBy(input, selectionOn(chosen, input.selection.chosenFor))
      : undefined;
  if (chosenSelection) return { to: chosenSelection, reason: "limit" };
  const instead = isBenched(input.selection.provider)
    ? usableFallback(input)
    : isModelBenched(input.selection.provider, input.selection.model)
      ? usableFallback(input, "model")
      : undefined;
  return instead ? { to: instead } : undefined;
}

/**
 * Every model call goes through here, so a failed engine reaches the screen as its own message (signed out, usage limit,
 * not available) instead of "Something went wrong".
 */
export async function generate(input: GenerateInput): Promise<GenerateOutput> {
  if (input.usage) {
    const { usage, ...rest } = input;
    return withUsageScope(usage, () => generate(rest));
  }
  // A selection saved by an earlier build may name a model its tool may no longer run, or a tool Pyxis no longer offers;
  // the latter is moved to the automatic choice, which needs the first plan.
  if (isRetiredProvider(input.selection.provider)) await afterFirstPlan(input.signal);
  const current = currentSelection(input.selection);
  if (current !== input.selection) {
    // The replacement must read the pictures the call carries, as every other move does (`seenBy`).
    if (!seenBy(input, current)) throw new IpcError("engine-missing", "engines.errors.engine-missing");
    input = { ...input, selection: current };
    // The caller still holds the saved selection: a chat must know its token went to Antigravity (`chat/turn.ts`).
    input.onEngine?.(current);
  }
  const start = startingMove(input);
  if (start) return moveOn(input, start.to, start.reason);
  // Where this call began among refusals: one that lands while it runs is newer, and its answer must not undo it.
  const startedAt = engineClock();
  try {
    const output = await generateOnce(input);
    answered(input.selection.provider, startedAt);
    return output;
  } catch (err) {
    // An engine Pyxis chose that hit its usage limit, was signed out, was not installed or refused the model: the next
    // ready engine, or the same engine's next model after a refusal, answers instead. Later automatic calls skip it
    // until its limit resets, it is signed in again, its program is back or the refused model's day is over. The
    // failure is marked even when no engine can answer instead and for a model the student pinned, so Settings says
    // what is wrong with the engine and the next automatic call does not start with it.
    const reason = markFailure(input, input.selection, err);
    // A turn that reached Pyxis's tools stays where it is: another tool would not know what the call saved.
    const next = reason && !reachedTools(err) ? usableFallback(input, reason) : undefined;
    if (!reason || !next) throw engineIpcError(err, input.selection.provider);
    return moveOn(input, next, reason);
  }
}

/** An engine that answers is signed in and has requests left, whatever a call that failed before this one began said. */
function answered(provider: string, startedAt: number): void {
  clearSignOutBefore(provider, startedAt);
  clearLimitBefore(provider, startedAt);
}

/**
 * Why a failed call may move to another tool, after marking what the failure says about the engine it ran on: out of
 * requests until its limit resets, signed out, not installed, or without this model. A stopped call marks nothing.
 */
function markFailure(
  input: GenerateInput,
  selection: GenerateInput["selection"],
  err: unknown,
): FallbackReason | undefined {
  if (input.signal?.aborted || isAbort(err)) return undefined;
  const reason = fallbackReason(err, selection.provider);
  if (reason === "model")
    benchModel(selection.provider, selection.model);
  if (reason === "signed-out") markSignedOut(selection.provider);
  if (reason === "not-installed") markMissing(selection.provider);
  if (reason === "limit")
    benchEngine(
      selection.provider,
      reason,
      err && typeof err === "object" && "limit" in err
        ? (err.limit as { resetAt?: string; retryAfterMs?: number })
        : undefined,
    );
  return reason;
}

/** How many times a call has moved to another tool and to another model of the same tool, each with its own bound. */
type Moves = { tools: number; models: number };

/** `moves` after a move from the engine `from` to `to`: a move that keeps the tool is a model's, any other a tool's. */
function counted(moves: Moves, from: string, to: string): Moves {
  return from === to ? { ...moves, models: moves.models + 1 } : { ...moves, tools: moves.tools + 1 };
}

/**
 * Answers on `next` instead of the selected engine, and says so when `reason` is given (an engine skipped because it is
 * already out says nothing). When the subscription refuses that model too, the task moves to the engine's next model,
 * up to `MODEL_STEPS` times in all. When `next` turns out to be out as well (out of requests, signed out, not
 * installed), the task goes on down the list, up to `ENGINE_STEPS` tools in all. The two are counted apart, so tools
 * that were out of requests never use up the models a later tool may need, and the walk still ends.
 */
async function moveOn(
  input: GenerateInput,
  next: GenerateInput["selection"],
  reason?: EngineFallback["reason"],
  moves: Moves = counted({ tools: 0, models: 0 }, input.selection.provider, next.provider),
): Promise<GenerateOutput> {
  try {
    const output = await answerOn(input, next);
    if (!reason) return output;
    const fallback = {
      from: providerName(input.selection.provider),
      // The same engine answering on another model is named with that model.
      to:
        next.provider === input.selection.provider
          ? `${providerName(next.provider)} (${modelName(next.provider, next.model)})`
          : providerName(next.provider),
      reason,
    };
    onFallback?.(fallback);
    return { ...output, fallback };
  } catch (err) {
    const why = err instanceof Failed ? err.reason : undefined;
    const cause = err instanceof Failed ? err.error : err;
    if (!why) throw cause;
    // `answerOn` marked the engine that failed, so the next step leaves it out.
    const further = usableFallback(input, why);
    if (!further) throw cause;
    const after = counted(moves, next.provider, further.provider);
    if (after.tools > ENGINE_STEPS || after.models > MODEL_STEPS) throw cause;
    return moveOn(input, further, reason ?? why, after);
  }
}

/** A failure of the engine a task moved to, with the reason the task may move again. */
class Failed {
  constructor(
    readonly error: unknown,
    readonly reason: FallbackReason,
  ) {}
}

/**
 * `selection` when this call may go there: a call that carries a picture only goes to an engine that can see it, however
 * the engine was chosen (by the automatic plan, or by the student for a job), and otherwise stays where it is.
 */
function seenBy<T extends { provider: string; model: string }>(input: Pick<GenerateInput, "attachments">, selection: T | undefined): T | undefined {
  if (!selection) return undefined;
  return !input.attachments?.length || engineSeesImages(selection) ? selection : undefined;
}

/** The engine an automatic selection moves to. */
function usableFallback(input: Pick<GenerateInput, "selection" | "attachments">, reason?: FallbackReason) {
  return seenBy(input, fallbackSelection(input.selection, reason));
}

async function answerOn(
  input: GenerateInput,
  selection: GenerateInput["selection"],
): Promise<GenerateOutput> {
  input.onEngine?.(selection);
  const startedAt = engineClock();
  try {
    const output = await generateOnce({ ...input, selection });
    answered(selection.provider, startedAt);
    return output;
  } catch (err) {
    // The engine answering instead can be out too: Settings must stop calling it ready, and the next step must not
    // pick it, or its refused model, again.
    const reason = markFailure(input, selection, err);
    const error = engineIpcError(err, selection.provider);
    throw reason && !reachedTools(err) ? new Failed(error, reason) : error;
  }
}

async function generateOnce(input: GenerateInput): Promise<GenerateOutput> {
  const turn = input.run ?? runTurn;
  // Every call that returns is counted, schema repairs included, for the token usage per chat, job and week.
  const run: typeof runTurn = async (call) => {
    const result = await turn(call);
    reportUsage(result);
    return result;
  };
  const responseSchema = input.schema
    ? { name: "response", schema: jsonSchema(input.schema) }
    : undefined;
  // `chosenFor` is Pyxis's own bookkeeping, not part of the engine's selection.
  const { chosenFor, ...chosen } = input.selection;
  void chosenFor;
  const selection = input.lowEffort ? atLowEffort(chosen, input.lowEffort) : chosen;
  // The prompt for a call that starts the conversation, or runs outside one, on the engine that answers.
  const whole = () => input.promptFor?.(selection.provider) ?? input.prompt;
  // The pictures of this selection, resolved once: the request and every repair of it carry the same ones, even when the
  // caller decides them by the engine (`attachmentsFor`).
  const attachments = input.attachmentsFor ? input.attachmentsFor(selection) : input.attachments;
  let result = await run({
    selection,
    // Read only when the engine sends a prompt: a chat turn that resumes a session sends its follow-up instead.
    get prompt() {
      return whole();
    },
    system: input.system,
    responseSchema,
    signal: input.signal,
    attachments,
    onDelta: input.onDelta,
    conversation:
      input.conversation && input.followUpFor
        ? {
            ...input.conversation,
            // Read only when the engine resumes the session, and for the engine that does.
            get followUp() {
              return input.followUpFor!(selection.provider);
            },
          }
        : input.conversation,
    cache: input.cache,
    ...(input.tools ? { tools: input.tools } : {}),
  });
  if (!input.schema) return result;
  let data = parsed(input.schema, result, input.verbatim);
  for (let repair = 0; data == null && repair < 2; repair += 1) {
    const issues =
      result.structuredError ??
      input.schema.safeParse(withoutOptionalNulls(tryJson(result.text, input.verbatim), plainSchema(input.schema))).error
        ?.message ??
      result.text;
    // A call outside a conversation is not saved by the tool, so it cannot be continued: the repair sends the whole
    // prompt again. A call that is part of a conversation continues the session that answered it, which holds the prompt
    // and the invalid reply. One answered by an engine that keeps no session (an API provider, a local model) left no such
    // session, and the one the conversation stored never saw this request: the repair starts over with the whole prompt.
    const session = input.conversation
      ? result.sessionId && result.cwd
        ? { provider: result.provider, id: result.sessionId, cwd: result.cwd }
        : null
      : undefined;
    result = await run({
      selection,
      prompt: `${whole()}\n\nThe previous answer failed validation.\n${result.text}\n${issues}\nReturn corrected JSON only.`,
      system: input.system,
      responseSchema,
      signal: input.signal,
      // A repair of a reply about a picture still needs the picture.
      attachments,
      conversation: input.conversation
        ? {
            ...input.conversation,
            followUp: `Your answer failed validation against the JSON schema.\n\nValidation error:\n${issues}\n\nYour answer:\n${result.text}\n\nReturn the corrected JSON only.`,
            session,
          }
        : undefined,
    });
    data = parsed(input.schema, result, input.verbatim);
  }
  if (data == null) {
    throw new IpcError(
      "invalid-output",
      "errors.invalidOutput",
      {},
      result.text.slice(0, 500),
    );
  }
  return { ...result, data };
}
