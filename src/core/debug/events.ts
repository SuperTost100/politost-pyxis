import { appendFile, mkdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { isAbort, toIpcError } from "../../shared/ipc";
import { knownErrorCode } from "../../shared/job-errors";
import { takeCall } from "./last-call";
import { logAttempt, logToolCall } from "./log";
import { maskText } from "./mask";

/**
 * The app log: `<workspace>/logs/app.log`, always on, one JSON line per event. It names what happened with ids, tool
 * names, models, sizes, codes and durations, and never holds the text of the student's material, questions or answers.
 * An error goes in as its code, its message key and the length of its message: a message or a detail can quote the
 * model's reply or a file's name, so its text belongs only in debug mode's detailed logs. Strings are still masked
 * (`mask.ts`) and cut short. At `APP_LOG_MAX` the file moves to app.1.log, the one before to app.2.log, and the oldest is
 * deleted, so the three files never pass 3 MB.
 *
 * Writing is best effort: lines are queued and written one after another off the caller's path, and a line that cannot
 * be written is dropped and counted in the next line that can (`dropped`).
 */

export const APP_LOG_MAX = 1024 * 1024;
export const APP_LOG_FILES = 3;
/** The app log's files, newest first. */
export const APP_LOG_NAMES = Array.from({ length: APP_LOG_FILES }, (_, i) => (i === 0 ? "app.log" : `app.${i}.log`));
/** A string in a line is cut to this many characters, after masking. */
const TEXT_MAX = 300;
/** A longer string is cut to this before it is masked, so a huge one costs little. */
const MASK_INPUT_MAX = 4000;

type Field = string | number | boolean | null | undefined;

let root = "";
let size: number | undefined;
/** The folder the queue has made, so a line costs no mkdir. A line that fails makes it again. */
let made = "";
let dropped = 0;
let queue: Promise<void> = Promise.resolve();

/** Core sets the folder once a workspace is open. Without it nothing is written. */
export function setAppLogRoot(path: string): void {
  root = path;
  size = undefined;
  made = "";
}

/** Waits for the lines queued so far. Tests and the export use it. */
export function flushAppLog(): Promise<void> {
  return queue;
}

/** Text a line may hold: masked, on one line, cut short. */
function short(text: string): string {
  const masked = maskText(text.slice(0, MASK_INPUT_MAX)).replace(/\s+/g, " ").trim();
  return masked.length > TEXT_MAX ? `${masked.slice(0, TEXT_MAX)}…` : masked;
}

async function rotate(dir: string): Promise<void> {
  await rm(join(dir, APP_LOG_NAMES.at(-1)!), { force: true });
  for (let i = APP_LOG_NAMES.length - 1; i > 0; i--)
    await rename(join(dir, APP_LOG_NAMES[i - 1]!), join(dir, APP_LOG_NAMES[i]!)).catch(() => undefined);
}

/** One event. Fields that are undefined or empty are left out; strings are masked and cut. */
export function appEvent(event: string, fields: Record<string, Field> = {}): void {
  if (!root) return;
  const dir = root;
  const at = new Date().toISOString();
  queue = queue.then(async () => {
    try {
      const line: Record<string, Field> = { at, event };
      for (const [key, value] of Object.entries(fields))
        if (value !== undefined && value !== "") line[key] = typeof value === "string" ? short(value) : value;
      if (dropped > 0) line.dropped = dropped;
      const text = `${JSON.stringify(line)}\n`;
      const bytes = Buffer.byteLength(text);
      const file = join(dir, APP_LOG_NAMES[0]!);
      if (made !== dir) {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        made = dir;
      }
      if (size === undefined) size = await stat(file).then((info) => info.size, () => 0);
      if (size > 0 && size + bytes > APP_LOG_MAX) {
        await rotate(dir);
        size = 0;
      }
      try {
        await appendFile(file, text, { mode: 0o600 });
      } catch (err) {
        // The folder was deleted under the app: it is made again, and the line starts a new file.
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await appendFile(file, text, { mode: 0o600 });
        size = 0;
      }
      size += bytes;
      dropped = 0;
    } catch {
      // The folder is made and the size on disk read again before the next line.
      size = undefined;
      made = "";
      dropped += 1;
    }
  });
}

let version = "unknown";
/** The app's version, as core was told at start. */
export function appVersion(): string {
  return version;
}

/** The app started on this workspace. */
export function logAppStart(info: { version?: string; platform: string; arch: string; release: string }): void {
  if (info.version) version = info.version;
  appEvent("app.start", { version: info.version ?? "unknown", platform: info.platform, arch: info.arch, os: info.release });
}

/** A code as the app log keeps it: short, without spaces or punctuation beyond `.`, `_`, `:` and `-`. */
const CODE = /^[\w.:-]{1,64}$/;
const codeOr = (value: unknown, fallback: string) => (typeof value === "string" && CODE.test(value) ? value : fallback);

/**
 * A stored job error's code: "not-logged-in [codex]: 401 Unauthorized" is "not-logged-in". A message that opens with no
 * code the app knows is "error", whatever its first word: that word can be the student's text.
 */
export function errorCode(error: string | null | undefined): string | undefined {
  if (!error) return undefined;
  return knownErrorCode(error) ?? "error";
}

/** An error as the app log keeps it: a Pyxis error's code and message key, else the error's name, and the message's length. */
function errorOf(err: unknown): { code: string; key?: string; messageLength: number } {
  const body = toIpcError(err);
  if (body.code !== "internal") return { code: codeOr(body.code, "error"), key: codeOr(body.messageKey, "unknown"), messageLength: body.detail.length };
  if (err instanceof Error) return { code: codeOr(err.name, "Error"), messageLength: err.message.length };
  return { code: "internal", messageLength: 0 };
}

/**
 * Runs one chat turn and logs it: the chat, the engine that answered, how long it took and how it ended. The question
 * and the reply stay out.
 */
export async function logChatTurn<
  T extends { chatId: string; message: { provider: string | null; modelId: string | null; stopped?: boolean; error?: string | null } | null },
>(
  kind: "ask" | "regenerate",
  chatId: string | undefined,
  run: () => Promise<T>,
): Promise<T> {
  const started = Date.now();
  try {
    const result = await run();
    const call = takeCall(result.chatId);
    appEvent("chat.turn", {
      kind,
      chat: result.chatId,
      provider: result.message?.provider ?? call?.provider,
      model: result.message?.modelId ?? call?.model,
      effort: call?.effort,
      ms: Date.now() - started,
      // A reply the student stopped, or one an engine failure cut short, comes back saved with what streamed.
      outcome: !result.message ? "no-reply" : result.message.stopped ? "stopped" : result.message.error ? "failed" : "answered",
      key: result.message?.error ? codeOr(result.message.error, "unknown") : undefined,
    });
    return result;
  } catch (err) {
    const call = chatId ? takeCall(chatId) : undefined;
    appEvent("chat.turn", {
      kind,
      chat: chatId ?? "new",
      provider: call?.provider,
      model: call?.model,
      effort: call?.effort,
      ms: Date.now() - started,
      outcome: isAbort(err) ? "stopped" : "failed",
      ...errorOf(err),
    });
    throw err;
  }
}

/**
 * A tool call's arguments as keys and sizes: `title:s24,cards:a3`. Values never appear, and neither does a key the tool
 * does not declare (`declared`): a model can put a word of the student's text there, so those are only counted, `?:2`.
 */
export function argsShape(args: unknown, declared: ReadonlySet<string> = new Set()): string {
  const sizeOf = (value: unknown): string => {
    if (typeof value === "string") return `s${value.length}`;
    if (Array.isArray(value)) return `a${value.length}`;
    if (value && typeof value === "object") return `o${Object.keys(value).length}`;
    if (value === null) return "null";
    return typeof value === "number" ? "n" : typeof value === "boolean" ? "b" : "?";
  };
  if (!args || typeof args !== "object" || Array.isArray(args)) return sizeOf(args);
  const entries = Object.entries(args);
  const named = entries.filter(([key]) => declared.has(key)).slice(0, 20);
  const others = entries.length - entries.filter(([key]) => declared.has(key)).length;
  return [...named.map(([key, value]) => `${key}:${sizeOf(value)}`), ...(others ? [`?:${others}`] : [])].join(",");
}

/** Why a tool call did nothing, as a code. */
export type ToolReason = "no-turn" | "not-offered" | "call-cap" | "invalid-arguments" | "declined" | "threw";

/** An engine's id as the log may hold it: a provider or a model id, never free text. */
const engineId = (value: string | undefined) => (value && /^[\w.:/-]{1,80}$/.test(value) ? value : undefined);

/**
 * A chat tool call: in the app log its name, the shape of its arguments, how it ended and why, and for a tool that made a
 * model call of its own (the stronger model) the provider and model it ran on; in the chat's detailed log, while debug
 * mode is on, also the arguments and the text the model read back.
 */
export function logToolEnd(
  chatId: string,
  call: {
    tool: unknown;
    args: unknown;
    /** The argument names the tool's schema declares, the only ones the app log names. */
    keys?: ReadonlySet<string>;
    started: number;
    outcome: "made" | "declined" | "failed";
    reason?: ToolReason;
    text: string;
    engine?: { provider: string; model: string };
  },
): void {
  const tool = typeof call.tool === "string" && /^[\w-]{1,64}$/.test(call.tool) ? call.tool : "unknown";
  const ms = Date.now() - call.started;
  appEvent("chat.tool", {
    chat: chatId,
    tool,
    args: argsShape(call.args, call.keys),
    outcome: call.outcome,
    reason: call.reason,
    provider: engineId(call.engine?.provider),
    model: engineId(call.engine?.model),
    ms,
  });
  logToolCall(chatId, { tool, outcome: call.outcome, ...(call.reason ? { reason: call.reason } : {}), ms, args: call.args ?? null, text: call.text });
}

/** Attempts per job since core started: the first is 1, a retry under the same id 2, and so on. */
const attempts = new Map<string, number>();

/**
 * One attempt of a job started. The returned function logs how it ended, read from the job's row then: its kind,
 * engine, attempt and retry number, duration, state and error. Each attempt is its own line, so a failed first attempt
 * stays in the log after a retry succeeds.
 * shortcut: the attempt count lives in memory and starts again at 1 after a restart; store it with the job if a report
 * needs the count across restarts.
 */
export function logJobAttempt(jobId: string, kind: string): (row: { state: string; error: string | null } | undefined) => void {
  const attempt = (attempts.get(jobId) ?? 0) + 1;
  attempts.set(jobId, attempt);
  const started = Date.now();
  return (row) => {
    const call = takeCall(jobId);
    const outcome = row?.state ?? "gone";
    const ms = Date.now() - started;
    if (outcome === "succeeded") attempts.delete(jobId);
    appEvent("job.attempt", {
      job: jobId,
      kind,
      attempt,
      retry: attempt - 1,
      provider: call?.provider,
      model: call?.model,
      effort: call?.effort,
      ms,
      outcome,
      error: errorCode(row?.error),
      errorLength: row?.error ? row.error.length : undefined,
    });
    logAttempt(jobId, { attempt, outcome, ms, ...(row?.error ? { error: row.error } : {}) });
  };
}

/** An automatic engine failed and another answered instead. */
export function logFallback(event: { from: string; to: string; reason: string }, jobId?: string): void {
  appEvent("engine.fallback", { from: event.from, to: event.to, reason: event.reason, job: jobId });
}

/** An engine was set aside: a refused sign-in, a usage limit, a missing program, or a model its subscription refused. */
export function logBench(provider: string, change: string, model?: string): void {
  appEvent("engine.bench", { provider, change, model });
}

/** A request failed and its error went back to the window, which shows it. A request the student stopped is not one. */
export function logRequestError(request: string, err: unknown): void {
  if (isAbort(err)) return;
  const body = toIpcError(err);
  if (body.code === "aborted") return;
  appEvent("ui.error", {
    request: codeOr(request, "unknown"),
    code: codeOr(body.code, "error"),
    key: codeOr(body.messageKey, "unknown"),
    detailLength: body.detail.length || undefined,
  });
}
