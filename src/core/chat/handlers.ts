import type Database from "better-sqlite3";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { endConversation, type TurnInput } from "../engine/funnel";
import type { Runner } from "../jobs/runner";
import { ocrConsent, ocrDataStatus } from "../sources/ocr-data";
import { startScan } from "../sources/ocr-job";
import { IpcError, type AttachmentView } from "../../shared/ipc";
import { createHeldFiles, setHeldFiles } from "./held-files";
import { isFigureFixCall, recordedPlanRun } from "../engine/recorded-plan";
import { exportChat, type ChatExportLanguage } from "./export";
import { searchChats } from "./search";
import { chatUsage } from "../engine/usage";
import { removeBlobLeftovers } from "../share/usage";
import { sessionsOpened } from "./sessions";
import { answerQuestion } from "./questions";
import { chatToolList } from "../tools/registry";
import { restoreToolResult, retryToolResult, startToolResults, toolView, undoToolResult } from "../tools/results";
import { setToolRunner } from "../tools/jobs";
import { decideProposal, type ProposalAction } from "../tools/proposals";
import { isSolverCall, setSolverDeadline } from "../tools/solver";
import { revokeChatTools, setTools } from "../tools/server";
import type { ToolResultView } from "../../shared/ipc";
import type { FigureEvent } from "../math/figures";
import { logChatTurn } from "../debug/events";
import { askTurn, chatContext, chatPickedSources, chatPlan, chatSubject, chatSubjectBy, chatTitle, clearChatContext, deleteChat, heldSources, listChats, rateMessage, removeEmptyChat, removeEmptyChats, readChat, recoverUnfinishedReplies, regenerateTurn, renameChat, seedChat, setChatSubject } from "./turn";

/**
 * Recorded reply for tests. With a delay it waits, then streams the words, so the thinking and streaming states can be
 * seen. A line `@@tool <name> <json arguments>` calls that Pyxis tool through the turn's own server, as a CLI would, with
 * the text before it streamed first and the text after it streamed once the tool answered. An `_hold` path in the
 * arguments keeps the call at work until the test creates that file, and a `_when` path makes the call only while that
 * file exists, so one recorded reply serves tests with the call and without it.
 */
function recordedReply(text: string, delayMs: number) {
  return async (input: { signal?: AbortSignal; onDelta?: (text: string) => void; tools?: TurnInput["tools"] }) => {
    const pause = (ms: number) =>
      new Promise<void>((resolve, reject) => {
        // A Stop that came before the pause, while the turn was set up, ends it too.
        if (input.signal?.aborted) return reject(new DOMException("aborted", "AbortError"));
        const stop = () => {
          clearTimeout(timer);
          reject(new DOMException("aborted", "AbortError"));
        };
        const timer = setTimeout(() => {
          input.signal?.removeEventListener("abort", stop);
          resolve();
        }, ms);
        input.signal?.addEventListener("abort", stop, { once: true });
      });
    const parts = text.split(/^@@tool (\S+) (.*)$\n?/m);
    let shown = "";
    let calls = 0;
    for (let at = 0; at < parts.length; at += 3) {
      const piece = parts[at] ?? "";
      if (delayMs > 0) {
        await pause(delayMs / 2);
        const words = piece.split(/(?<=\s)/);
        const step = Math.max(1, Math.ceil(words.length / 20));
        for (let end = step; end < words.length + step; end += step) {
          input.onDelta?.(shown + words.slice(0, end).join(""));
          await pause(delayMs / 2 / Math.ceil(words.length / step));
        }
      }
      shown += piece;
      const tool = parts[at + 1];
      if (!tool || !input.tools) continue;
      const { _hold: hold, _when: when, ...args } = JSON.parse(parts[at + 2] ?? "{}") as {
        _hold?: string;
        _when?: string;
      } & Record<string, unknown>;
      if (when && !existsSync(when)) continue;
      const id = `recorded-${(calls += 1)}`;
      // The text before the call has streamed when the call starts, as it has on a CLI.
      input.onDelta?.(shown);
      input.tools.onTool?.({ phase: "start", id, tool });
      while (hold && !existsSync(hold)) await pause(50);
      const response = await fetch(input.tools.url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${input.tools.token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: calls, method: "tools/call", params: { name: tool, arguments: args } }),
        signal: input.signal,
      });
      const reply = (await response.json()) as { result?: { isError?: boolean } };
      input.tools.onTool?.({ phase: "end", id, tool, ...(reply.result?.isError ? { failed: true } : {}) });
    }
    if (calls > 0) input.onDelta?.(shown);
    // Rough counts, so the token figures have something to show in end-to-end runs.
    return {
      text: shown,
      model: "fixture",
      provider: "fixture",
      inputTokens: 1200,
      outputTokens: Math.ceil(shown.length / 4),
      cacheReadTokens: 800,
    };
  };
}

/**
 * The recorded answer of the stronger model (`tools/solver.ts`), from the part of the recorded reply after a line
 * `@@solver`. Its first lines may be `@@hold <path>`, which keeps the sub-call at work until the test creates that file,
 * and `@@deadline <ms>`, which shortens the sub-call's deadline so a test sees it run out. It answers as the model it
 * was called on, so the tag under the reply names that model.
 */
function recordedSolver(text: string) {
  const hold = /^@@hold (.+)$/m.exec(text)?.[1];
  const deadline = /^@@deadline (\d+)$/m.exec(text)?.[1];
  setSolverDeadline(deadline ? Number(deadline) : undefined);
  const answer = text.replace(/^@@(?:hold|deadline) .*\n?/gm, "").trim();
  return async (input: { signal?: AbortSignal; selection: { provider: string; model: string } }) => {
    while (hold && !existsSync(hold)) {
      input.signal?.throwIfAborted();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    input.signal?.throwIfAborted();
    return {
      text: answer,
      model: input.selection.model,
      provider: input.selection.provider,
      inputTokens: 900,
      outputTokens: Math.ceil(answer.length / 4),
    };
  };
}

/**
 * The recorded run of a chat turn: the recorded reply for the tutor, the recorded `figureFix` replies of the plan
 * fixture, when there is one, for the call that corrects a figure, and the stronger model's answer after `@@solver`.
 */
function recordedChat(text: string, delayMs: number, figureFixes?: string) {
  const [recorded, solved] = text.split(/^@@solver\n/m) as [string, string?];
  // A line `@@engine <provider> <model>` names the model the reply says it came from, for the tag under it.
  const engine = /^@@engine (\S+) (\S+)\n?/m.exec(recorded);
  const tutor = engine ? recorded.replace(engine[0], "") : recorded;
  // A reply that is only `@@fail` fails after the delay, with no text, as an engine that gives up before answering.
  // `@@fail <path>` fails once the test creates that file instead.
  const failing = /^@@fail(?: (.+))?$/.exec(tutor.trim());
  // `@@limit <ms>` fails at once with a usage limit that resets that many milliseconds later, in Antigravity's words.
  // `@@limit` alone fails with a limit that names no reset, as Codex's bare "usage limit" does.
  const limit = /^@@limit(?: (\d+))?$/.exec(tutor.trim());
  const replied: ReturnType<typeof recordedReply> = limit
    ? async () => {
        const detail = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits.";
        const reset = limit[1] ? { resetAt: new Date(Date.now() + Number(limit[1])).toISOString() } : {};
        throw Object.assign(new Error(detail), { code: "cli-failed", limit: { kind: "quota", detail, ...reset } });
      }
    : failing
    ? async (input) => {
        const wait = (ms: number) =>
          new Promise<void>((resolve, reject) => {
            if (input.signal?.aborted) return reject(new DOMException("aborted", "AbortError"));
            const timer = setTimeout(resolve, ms);
            input.signal?.addEventListener("abort", () => {
              clearTimeout(timer);
              reject(new DOMException("aborted", "AbortError"));
            }, { once: true });
          });
        const hold = failing[1];
        if (hold) while (!existsSync(hold)) await wait(50);
        else await wait(delayMs);
        throw new Error("recorded-failure");
      }
    : recordedReply(tutor, delayMs);
  const reply = (engine
    ? async (input: Parameters<typeof replied>[0]) => ({ ...(await replied(input)), provider: engine[1]!, model: engine[2]! })
    : replied) as typeof replied;
  const solver = solved === undefined ? undefined : recordedSolver(solved);
  const fixes = figureFixes ? recordedPlanRun(figureFixes) : undefined;
  return ((input: Parameters<typeof reply>[0] & { system?: string; selection: { provider: string; model: string } }) =>
    solver && isSolverCall(input.system)
      ? solver(input)
      : fixes && isFigureFixCall(input.system)
        ? fixes(input as never)
        : reply(input)) as unknown as typeof reply;
}

export function chatHandlers(
  db: Database.Database,
  workspace = "",
  fixtureReply?: string,
  replyDelayMs = 0,
  figureFixes?: string,
  /** What attaching a file needs: the job runner and a way to tell the window. Without them no file can be attached. */
  files?: { runner: Runner; emit: (view: AttachmentView) => void },
) {
  const tess = join(workspace, "runtimes", "tesseract");
  const held = files
    ? createHeldFiles({
        db,
        workspace,
        runner: files.runner,
        emit: files.emit,
        // A scan starts by itself when the student agreed to local OCR and its data is here, as the Library's does.
        scan: async (sourceId) => {
          if (!ocrConsent(db) || (await ocrDataStatus(tess)).state !== "ready") return "needs-data";
          startScan(db, files.runner, sourceId);
          return "started";
        },
      })
    : null;
  setHeldFiles(held);
  // The tools the model answering a chat may call (src/core/tools). A map or a quiz a restart cut off goes on.
  setToolRunner(files?.runner);
  setTools(chatToolList(db, files !== undefined));
  // A reply a crash cut off is saved with the text kept for it, first of all: what no reply names is removed next.
  recoverUnfinishedReplies(db);
  startToolResults(db);
  // Files attached before the last quit and never sent have nothing left to send them.
  held?.sweep();
  // A chat opened and never sent has nothing to come back to either.
  removeEmptyChats(db, workspace);
  // And the files a removal could not delete (the system held them) stay under a temporary name until now.
  if (workspace) removeBlobLeftovers(workspace);
  const needHeld = () => {
    if (!held) throw new Error("attachments-unavailable");
    return held;
  };
  return {
    async attach(input: { path: string; draft?: string }) {
      // A draft is a chat's composer or a new chat's (empty). A pick still registering when its chat was deleted is refused,
      // so no hidden copy is made for a chat that is gone.
      const gone = () => Boolean(input.draft) && !db.prepare(`SELECT 1 FROM chats WHERE id = ?`).get(input.draft);
      if (gone()) throw new IpcError("chat-missing", "errors.internal");
      const view = await needHeld().attach(input.path, input.draft ?? "");
      // The chat was removed while the file was being registered (an empty chat the student left): the file belongs to
      // nobody, so what it made goes and the pick is refused.
      if (gone()) {
        needHeld().detach(view.id);
        throw new IpcError("chat-missing", "errors.internal");
      }
      return view;
    },
    detach(input: { id: string }) {
      needHeld().detach(input.id);
      return { ok: true as const };
    },
    attachments(input: { ids: string[] }) {
      return needHeld().list(input.ids);
    },
    /** The student agreed to download the OCR data and it is here: the scan starts. */
    async attachScan(input: { id: string }) {
      const { state } = await ocrDataStatus(tess);
      if (state !== "ready") throw new Error(`ocr-data-${state}`);
      return needHeld().scan(input.id);
    },
    list() {
      return listChats(db).map((row) => ({
        id: row.id,
        title: row.title,
        subject: row.subject,
        updatedAt: row.updated_at,
      }));
    },
    read(input: { chatId: string }) {
      return {
        title: chatTitle(db, input.chatId),
        sourceIds: chatPickedSources(db, input.chatId),
        planId: chatPlan(db, input.chatId),
        subject: chatSubject(db, input.chatId),
        subjectBy: chatSubjectBy(db, input.chatId),
        context: chatContext(db, input.chatId),
        held: heldSources(db, input.chatId),
        usage: chatUsage(db, input.chatId),
        sessions: sessionsOpened(db, input.chatId),
        messages: readChat(db, input.chatId),
      };
    },
    seed(input: {
      planId?: string;
      kind: "answer" | "passage";
      title: string;
      body: string;
      sourceIds?: string[];
      subject?: string;
    }) {
      return seedChat(db, input);
    },
    setSubject(input: { chatId: string; subject: string | null }) {
      setChatSubject(db, input.chatId, input.subject);
      return { ok: true as const };
    },
    clearContext(input: { chatId: string }) {
      // The next message's context block says there is none, so the tool's session goes on.
      clearChatContext(db, input.chatId);
      return { ok: true as const };
    },
    /** The student left the chat: its engine conversation, and a live CLI process with it, can stop. */
    leave(input: { chatId: string; draft?: boolean }) {
      endConversation(input.chatId);
      // A chat opened with "Chiedi" and left unsent is not kept, unless its composer holds text or a file.
      removeEmptyChat(db, workspace, input.chatId, { draft: input.draft });
      return { ok: true as const };
    },
    undoTool(input: { chatId: string; resultId: string }) {
      return undoToolResult(db, input.chatId, input.resultId);
    },
    restoreTool(input: { chatId: string; resultId: string }) {
      return restoreToolResult(db, input.chatId, input.resultId);
    },
    toolView(input: { chatId: string; resultId: string }) {
      return toolView(db, input.chatId, input.resultId);
    },
    retryTool(input: { chatId: string; resultId: string }) {
      return retryToolResult(db, input.chatId, input.resultId);
    },
    decideTool(input: { chatId: string; resultId: string; action: ProposalAction; seen?: string }) {
      return decideProposal(db, input.chatId, input.resultId, input.action, input.seen);
    },
    answerQuestion(input: { chatId: string; messageId: string; questionId: string; pick: number }) {
      return { pick: answerQuestion(db, input) };
    },
    rate(input: { messageId: string; reaction: "up" | "down" }) {
      return { reaction: rateMessage(db, input.messageId, input.reaction) };
    },
    rename(input: { chatId: string; title: string }) {
      renameChat(db, input.chatId, input.title);
      return { ok: true as const };
    },
    remove(input: { chatId: string }) {
      endConversation(input.chatId);
      revokeChatTools(input.chatId);
      // The files its composer still held go first: what a stored question names stays with the chat until it is deleted.
      held?.discardDraft(input.chatId);
      deleteChat(db, workspace, input.chatId);
      return { ok: true as const };
    },
    search(input: { query: string; subject?: string }) {
      return searchChats(db, input.query, input.subject);
    },
    exportChat(input: { chatId: string; language: ChatExportLanguage; charts?: "table" | "drawn" }) {
      return exportChat(db, input.chatId, input.language, input.charts);
    },
    regenerate(input: {
      chatId: string;
      engine?: "chat" | "strong";
      resume?: boolean;
      allowGeneral?: boolean;
      signal?: AbortSignal;
      onDelta?: (text: string) => void;
      onFigure?: (event: FigureEvent) => void;
      onPassages?: (passages: Array<{ index: number; label: string }>) => void;
      onTool?: (view: ToolResultView) => void;
    }) {
      return logChatTurn("regenerate", input.chatId, () =>
        regenerateTurn(db, {
          ...input,
          held,
          workspace,
          run: fixtureReply ? recordedChat(fixtureReply, replyDelayMs, figureFixes) : undefined,
        }),
      );
    },
    ask(input: {
      chatId?: string;
      text: string;
      sourceIds?: string[];
      planId?: string | null;
      allowGeneral?: boolean;
      signal?: AbortSignal;
      onDelta?: (text: string) => void;
      onFigure?: (event: FigureEvent) => void;
      onPassages?: (passages: Array<{ index: number; label: string }>) => void;
      onQuestion?: (messageId: string, chatId: string) => void;
      onTool?: (view: ToolResultView) => void;
      subject?: string | null;
      attachments?: string[];
    }) {
      return logChatTurn("ask", input.chatId, () =>
        askTurn(db, {
          ...input,
          held,
          workspace,
          run: fixtureReply ? recordedChat(fixtureReply, replyDelayMs, figureFixes) : undefined,
        }),
      );
    },
  };
}
