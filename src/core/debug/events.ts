import { appendFile, mkdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { isAbort, toIpcError } from "../../shared/ipc";
import { takeCall } from "./last-call";
import { logAttempt, logToolCall } from "./log";
import { maskText } from "./mask";

/**
 * The app log: `<workspace>/logs/app.log`, always on, one JSON line per event. It names what happened with ids, tool
 * names, models, sizes, codes and durations, and never holds the text of the student's material, questions or answers.
 * Error messages go in masked (`mask.ts`) and cut short. At `APP_LOG_MAX` the file moves to app.1.log, the one before to
 * app.2.log, and the oldest is deleted, so the three files never pass 3 MB.
 *
 * Writing is best effort: lines are queued and written one after another off the caller's path, and a line that cannot
 * be written is dropped and counted in the next line that can (`dropped`).
 */

export const APP_LOG_MAX = 1024 * 1024;
export const APP_LOG_FILES = 3;
/** The app log's files, newest first. */
export const APP_LOG_NAMES = Array.from({ length: APP_LOG_FILES }, (_, i) => (i === 0 ? "app.log" : `app.${i}.log`));
/** An error message in a line is cut to this many characters, after masking. */
const TEXT_MAX = 300;
/** A longer message is cut to this before it is masked, so a huge one costs little. */
const MASK_INPUT_MAX = 4000;

type Field = string | number | boolean | null | undefined;

let root = "";
let size: number | undefined;
let dropped = 0;
let queue: Promise<void> = Promise.resolve();

/** Core sets the folder once a workspace is open. Without it nothing is written. */
export function setAppLogRoot(path: string): void {
  root = path;
  size = undefined;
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
      await mkdir(dir, { recursive: true, mode: 0o700 });
      if (size === undefined) size = await stat(file).then((info) => info.size, () => 0);
      if (size > 0 && size + bytes > APP_LOG_MAX) {
        await rotate(dir);
        size = 0;
      }
      await appendFile(file, text, { mode: 0o600 });
      size += bytes;
      dropped = 0;
    } catch {
      // The size on disk is read again before the next line.
      size = undefined;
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

/** An error's code and message: a Pyxis error's code and detail, else the error's name and message. */
function errorOf(err: unknown): { code: string; message: string } {
  const body = toIpcError(err);
  if (body.code !== "internal") return { code: body.code, message: body.detail };
  if (err instanceof Error) return { code: err.name || "Error", message: err.message };
  return { code: "internal", message: typeof err };
}

/**
 * Runs one chat turn and logs it: the chat, the engine that answered, how long it took and how it ended. The question
 * and the reply stay out.
 */
export async function logChatTurn<T extends { chatId: string; message: { provider: string | null; modelId: string | null } | null }>(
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
      outcome: result.message ? "answered" : "no-reply",
    });
    return result;
  } catch (err) {
    const call = chatId ? takeCall(chatId) : undefined;
    const { code, message } = errorOf(err);
    appEvent("chat.turn", {
      kind,
      chat: chatId ?? "new",
      provider: call?.provider,
      model: call?.model,
      effort: call?.effort,
      ms: Date.now() - started,
      outcome: isAbort(err) ? "stopped" : "failed",
      code,
      message,
    });
    throw err;
  }
}

/** A tool call's arguments as keys and sizes: `title:s24,cards:a3`. Values never appear. */
export function argsShape(args: unknown): string {
  const sizeOf = (value: unknown): string => {
    if (typeof value === "string") return `s${value.length}`;
    if (Array.isArray(value)) return `a${value.length}`;
    if (value && typeof value === "object") return `o${Object.keys(value).length}`;
    if (value === null) return "null";
    return typeof value === "number" ? "n" : typeof value === "boolean" ? "b" : "?";
  };
  if (!args || typeof args !== "object" || Array.isArray(args)) return sizeOf(args);
  return Object.entries(args)
    .slice(0, 20)
    .map(([key, value]) => `${/^[\w-]{1,40}$/.test(key) ? key : "?"}:${sizeOf(value)}`)
    .join(",");
}

/** Why a tool call did nothing, as a code. */
export type ToolReason = "no-turn" | "not-offered" | "call-cap" | "invalid-arguments" | "declined" | "threw";

/**
 * A chat tool call: in the app log its name, the shape of its arguments, how it ended and why; in the chat's detailed log,
 * while debug mode is on, also the arguments and the text the model read back.
 */
export function logToolEnd(
  chatId: string,
  call: { tool: unknown; args: unknown; started: number; outcome: "made" | "declined" | "failed"; reason?: ToolReason; text: string },
): void {
  const tool = typeof call.tool === "string" && /^[\w-]{1,64}$/.test(call.tool) ? call.tool : "unknown";
  const ms = Date.now() - call.started;
  appEvent("chat.tool", { chat: chatId, tool, args: argsShape(call.args), outcome: call.outcome, reason: call.reason, ms });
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
      error: row?.error ?? undefined,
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
    request: /^[\w.-]{1,64}$/.test(request) ? request : "unknown",
    code: body.code,
    key: body.messageKey,
    message: body.detail || (err instanceof Error ? err.message : undefined),
  });
}
