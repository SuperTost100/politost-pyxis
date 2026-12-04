import { appendFile, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { currentUsageScope } from "../engine/usage";
import { noteCall } from "./last-call";
import { maskValue, redactLoaded } from "./mask";

/**
 * Debug mode's log: one JSON-lines file per job, `<workspace>/logs/jobs/<job id>.jsonl`, and one per chat,
 * `<workspace>/logs/chats/<chat id>.jsonl`, written only while the switch "Show technical details and debug" is on.
 * Each AI call adds a `call` line (which AI, model and access, the prompt), the engine's events, then an `end` line with
 * how long it took. A chat's file also gets a `tool` line per tool call, and a job's an `attempt` line per attempt.
 * Everything is masked (`mask.ts`) before a line is written. The files stay on this computer; the job details in
 * Attività read them, and the log export copies them only when the student says so.
 */

export { redactText, redactValue, setRedact } from "./mask";

/** A job or chat log past this size gets one `log.capped` line and nothing more, so a runaway job cannot fill the disk. */
export const JOB_LOG_MAX = 20 * 1024 * 1024;
/** All detailed logs together: past this the oldest files are deleted first. */
export const DETAIL_TOTAL_MAX = 100 * 1024 * 1024;
/** How often, in bytes written, the total is checked again. */
const TOTAL_CHECK_EVERY = 4 * 1024 * 1024;
/** How much of one log the job details read back. The file keeps the rest. */
export const JOB_LOG_READ_MAX = 2 * 1024 * 1024;
/** One text field in a line: a prompt or a reply longer than this is cut, with its full length noted. */
export const FIELD_MAX = 20_000;

export type CallLine = {
  type: "call";
  at: string;
  id: string;
  provider: string;
  model: string;
  effort?: string;
  access: "subscription" | "api-key" | "local";
  kind?: string;
  prompt: string;
  system?: string;
};
export type EndLine = {
  type: "end";
  at: string;
  id: string;
  ms: number;
  text: string;
  textLength: number;
  finishReason?: string;
  error?: string;
  inputTokens?: number;
  outputTokens?: number;
};
export type EventLine = { type: "event"; at: string; id: string; event: unknown };
export type CappedLine = { type: "log.capped"; at: string; bytes: number };
/** A chat tool call: its arguments and the text the model read back. */
export type ToolLine = {
  type: "tool";
  at: string;
  tool: string;
  outcome: "made" | "declined" | "failed";
  reason?: string;
  ms: number;
  args: unknown;
  text: string;
};
/** One attempt of a job ended, so a failed first attempt stays readable after a retry under the same id. */
export type AttemptLine = { type: "attempt"; at: string; attempt: number; outcome: string; ms: number; error?: string };
export type LogLine = CallLine | EndLine | EventLine | CappedLine | ToolLine | AttemptLine;

/** Detailed logs live in two folders: one file per job, one per chat. */
export type DetailKind = "jobs" | "chats";
const KINDS: DetailKind[] = ["jobs", "chats"];

let root = "";
let on = false;
const sizes = new Map<string, number>();
let sinceTotalCheck = 0;
// Writes go one after another, so the lines of one file never interleave, and a failed write never reaches the job.
let queue: Promise<void> = Promise.resolve();

/** Core sets the log folder once a workspace is open. Without it nothing is written. */
export function setDebugLogRoot(path: string): void {
  root = path;
  sizes.clear();
}

/** The workspace's log folder, or "" before a workspace is open. */
export function debugLogRoot(): string {
  return root;
}

export function setDebugOn(next: boolean): void {
  on = next;
}

export function debugOn(): boolean {
  return on && root !== "" && redactLoaded();
}

/** Job and chat ids are uuids; anything else could name a path outside the folder. */
function fileFor(jobId: string, kind: DetailKind = "jobs"): string | null {
  if (!root || !/^[A-Za-z0-9-]{1,64}$/.test(jobId)) return null;
  return join(root, kind, `${jobId}.jsonl`);
}

export function jobLogPath(jobId: string): string | null {
  return fileFor(jobId);
}

function cut(text: string): string {
  return text.length > FIELD_MAX ? `${text.slice(0, FIELD_MAX)}… [${text.length} characters]` : text;
}

/**
 * The logs deleted with their chat or job. A turn or a call still running when its chat was deleted can end later, and
 * its line must not make the file again. Ids are never reused, so the list only grows while core runs.
 */
const removed = new Set<string>();

function write(id: string, line: LogLine, kind: DetailKind = "jobs"): void {
  const file = fileFor(id, kind);
  if (!file || !on || removed.has(file)) return;
  queue = queue.then(async () => {
    // A call that was already running when debug mode went off writes nothing more, so the cleared folder stays empty.
    // Nor does one whose log was deleted after the line was queued.
    if (!on || removed.has(file)) return;
    try {
      // Masked here, off the stream that called `write`.
      const body = `${JSON.stringify(maskValue(line))}\n`;
      let size = sizes.get(file);
      if (size === undefined) size = await stat(file).then((info) => info.size, () => 0);
      if (size >= JOB_LOG_MAX) return;
      const capped = size + Buffer.byteLength(body) > JOB_LOG_MAX;
      const text = capped
        ? `${JSON.stringify({ type: "log.capped", at: new Date().toISOString(), bytes: size } satisfies CappedLine)}\n`
        : body;
      await mkdir(join(root, kind), { recursive: true, mode: 0o700 });
      await appendFile(file, text, { mode: 0o600 });
      sizes.set(file, capped ? JOB_LOG_MAX : size + Buffer.byteLength(text));
      sinceTotalCheck += Buffer.byteLength(text);
      if (sinceTotalCheck >= TOTAL_CHECK_EVERY) {
        sinceTotalCheck = 0;
        await capTotal();
      }
    } catch (err) {
      console.warn("debug log: a line could not be written", err instanceof Error ? err.message : err);
    }
  });
}

/** Waits for the lines written so far. Tests and the log reader use it. */
export function flushDebugLog(): Promise<void> {
  return queue;
}

let next = 0;

/**
 * Starts one AI call's record in its job's log, or its chat's when it runs for a chat turn. The returned handle takes the
 * engine's events and the end. A call made while debug mode is off, or outside a job or a chat, gets null and costs
 * nothing in the log. The app log hears of every call (`noteCall`), so a job's attempt and a chat turn name the model.
 */
export function startCall(
  jobId: string | undefined,
  call: Omit<CallLine, "type" | "at" | "id">,
  now = Date.now(),
): { event(event: { type: string }): void; end(end: Omit<EndLine, "type" | "at" | "id" | "ms" | "textLength">): void } | null {
  const scope = currentUsageScope();
  const target = jobId ?? scope?.jobId ?? scope?.chatId;
  const kind: DetailKind = jobId ?? scope?.jobId ? "jobs" : "chats";
  noteCall(target, call);
  if (!target || !debugOn()) return null;
  const id = `${now.toString(36)}-${(next++).toString(36)}`;
  const started = now;
  write(
    target,
    {
      type: "call",
      at: new Date(now).toISOString(),
      id,
      ...call,
      prompt: cut(call.prompt),
      ...(call.system ? { system: cut(call.system) } : {}),
    },
    kind,
  );
  return {
    event(event) {
      // The streamed text comes once, whole, in the end line.
      if (event.type === "text.delta") return;
      write(target, { type: "event", at: new Date().toISOString(), id, event }, kind);
    },
    end(end) {
      write(
        target,
        {
          type: "end",
          at: new Date().toISOString(),
          id,
          ms: Date.now() - started,
          ...end,
          text: cut(end.text),
          textLength: end.text.length,
        },
        kind,
      );
    },
  };
}

/** A chat tool call, in the chat's detailed log while debug mode is on. */
export function logToolCall(chatId: string, line: Omit<ToolLine, "type" | "at">): void {
  if (!debugOn()) return;
  write(chatId, { type: "tool", at: new Date().toISOString(), ...line, text: cut(line.text) }, "chats");
}

/** The end of one attempt of a job, in its detailed log while debug mode is on. */
export function logAttempt(jobId: string, line: Omit<AttemptLine, "type" | "at">): void {
  if (!debugOn()) return;
  write(jobId, { type: "attempt", at: new Date().toISOString(), ...line }, "jobs");
}

/** The job's log as lines, newest kept when the file is longer than the read limit. Null when there is none. */
export async function readJobLog(jobId: string): Promise<{ lines: LogLine[]; text: string; truncated: boolean } | null> {
  const file = fileFor(jobId);
  if (!file) return null;
  await flushDebugLog();
  const raw = await readFile(file, "utf8").catch(() => null);
  if (raw === null) return null;
  const truncated = raw.length > JOB_LOG_READ_MAX;
  const text = truncated ? raw.slice(raw.indexOf("\n", raw.length - JOB_LOG_READ_MAX) + 1) : raw;
  const lines = text
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        return [JSON.parse(line) as LogLine];
      } catch {
        // A line cut by a crash mid-write is left out.
        return [];
      }
    });
  return { lines, text, truncated };
}

async function removeLog(id: string, kind: DetailKind): Promise<void> {
  const file = fileFor(id, kind);
  if (!file) return;
  removed.add(file);
  await flushDebugLog();
  sizes.delete(file);
  await rm(file, { force: true });
}

/** Deletes a job's log, with the job: dismissing it deletes the row and this file. */
export async function removeJobLog(jobId: string): Promise<void> {
  await removeLog(jobId, "jobs");
}

/** Deletes a chat's log, with the chat. */
export async function removeChatLog(chatId: string): Promise<void> {
  await removeLog(chatId, "chats");
}

/** Every detailed log file on disk, oldest first. */
export async function detailFiles(): Promise<Array<{ kind: DetailKind; name: string; path: string; size: number; at: number }>> {
  if (!root) return [];
  const found: Array<{ kind: DetailKind; name: string; path: string; size: number; at: number }> = [];
  for (const kind of KINDS) {
    const names = await readdir(join(root, kind)).catch(() => [] as string[]);
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      const path = join(root, kind, name);
      const info = await stat(path).catch(() => null);
      if (info?.isFile()) found.push({ kind, name, path, size: info.size, at: info.mtimeMs });
    }
  }
  return found.sort((a, b) => a.at - b.at);
}

/** Deletes the oldest detailed logs until all of them together fit in `max`. Runs inside the write queue. */
async function capTotal(max = DETAIL_TOTAL_MAX): Promise<void> {
  const files = await detailFiles();
  let total = files.reduce((sum, file) => sum + file.size, 0);
  for (const file of files) {
    if (total <= max) break;
    // A file that could not be deleted still takes its room: the next ones go instead.
    const gone = await rm(file.path, { force: true }).then(() => true, () => false);
    if (!gone) continue;
    sizes.delete(file.path);
    total -= file.size;
  }
}

/** Checks the total now, after the lines written so far. Core runs it at start; tests pass a smaller `max`. */
export function capDetailLogs(max = DETAIL_TOTAL_MAX): Promise<void> {
  queue = queue.then(() => capTotal(max)).catch(() => undefined);
  return queue;
}

/** The most events one call carries to the job details. The copied log keeps them all. */
export const EVENTS_SHOWN = 200;

export type CallView = {
  id: string;
  at: string;
  provider: string;
  model: string;
  access: CallLine["access"];
  kind?: string;
  prompt: string;
  system?: string;
  ms: number | null;
  text: string | null;
  textLength: number | null;
  finishReason?: string;
  error?: string;
  inputTokens?: number;
  outputTokens?: number;
  events: Array<{ at: string; event: unknown }>;
  eventCount: number;
};

/** Folds a log's lines into its calls, in the order they started. A call still running has no end yet. */
export function callsOf(lines: LogLine[]): { calls: CallView[]; capped: boolean } {
  const calls = new Map<string, CallView>();
  let capped = false;
  for (const line of lines) {
    if (line.type === "log.capped") {
      capped = true;
      continue;
    }
    // Tool calls and attempts belong to no call; the job details show calls only.
    if (line.type === "tool" || line.type === "attempt") continue;
    if (line.type === "call") {
      calls.set(line.id, {
        id: line.id,
        at: line.at,
        provider: line.provider,
        model: line.model,
        access: line.access,
        ...(line.kind ? { kind: line.kind } : {}),
        prompt: line.prompt,
        ...(line.system ? { system: line.system } : {}),
        ms: null,
        text: null,
        textLength: null,
        events: [],
        eventCount: 0,
      });
      continue;
    }
    const call = calls.get(line.id);
    if (!call) continue;
    if (line.type === "event") {
      call.eventCount += 1;
      if (call.events.length < EVENTS_SHOWN) call.events.push({ at: line.at, event: line.event });
    } else {
      call.ms = line.ms;
      call.text = line.text;
      call.textLength = line.textLength;
      if (line.finishReason) call.finishReason = line.finishReason;
      if (line.error) call.error = line.error;
      if (line.inputTokens !== undefined) call.inputTokens = line.inputTokens;
      if (line.outputTokens !== undefined) call.outputTokens = line.outputTokens;
    }
  }
  return { calls: [...calls.values()], capped };
}

async function pruneLogs(kind: DetailKind, exists: (id: string) => boolean): Promise<void> {
  if (!root) return;
  const names = await readdir(join(root, kind)).catch(() => [] as string[]);
  for (const name of names) {
    const id = name.endsWith(".jsonl") ? name.slice(0, -".jsonl".length) : "";
    if (id && !exists(id)) await removeLog(id, kind);
  }
}

/** Deletes the logs of jobs that are gone, such as an exam's jobs deleted with it. Core runs it at start. */
export async function pruneJobLogs(exists: (jobId: string) => boolean): Promise<void> {
  await pruneLogs("jobs", exists);
}

/** Deletes the logs of chats that are gone, such as an empty chat removed when it was left. Core runs it at start. */
export async function pruneChatLogs(exists: (chatId: string) => boolean): Promise<void> {
  await pruneLogs("chats", exists);
}

/** Deletes every job and chat log. Turning debug mode off does this, so nothing it kept stays on disk. */
export async function clearJobLogs(): Promise<void> {
  if (!root) return;
  await flushDebugLog();
  sizes.clear();
  for (const kind of KINDS) await rm(join(root, kind), { recursive: true, force: true });
}
