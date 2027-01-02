import { activeSimulation } from "../study/simulation";
import { keepsFirstSystemPrompt, mayReceiveResults, toolsAttach } from "../engine/funnel";
import { checkSelection, needsSolverChecks, splitChecks, solverChecks } from "./checks";
import { carryAnswers, chatAnswers } from "./questions";
import { stripCheckFences, type AnchoredCheck } from "../../shared/math-check";
import type Database from "better-sqlite3";
import { uuidv7 } from "../../shared/ids";
import {
  darkFigureKey,
  figureImages,
  figureKey,
  mapFigureBlocks,
  splitCitationGroups,
} from "../../shared/smart-text";
import {
  drawFigures,
  figureCaptions,
  figureFixer,
  type FigureEvent,
  figureRunner,
  noSandbox,
  type FigureRunner,
} from "../math/figures";
import { isAbort, IpcError, toIpcError, type AttachmentError, type MessageFile, type ToolResultView } from "../../shared/ipc";
import { armChatTools, chatTools, revokeChatTools, type FilePlace } from "../tools/server";
import { buildingContext } from "../tools/buildingExams";
import { endedSince } from "../tools/jobs";
import { dayWithWeekday, examContext } from "../tools/proposePath";
import { SOLVER_TOOL } from "../tools/solver";
import {
  describeToolBlocks,
  dropStrayToolResults,
  guessedSubjects,
  linkToolResults,
  madeResultIds,
  restoreToolResults,
  startingTally,
  spliceToolBlocks,
  takeBackToolResults,
  toolNote,
  toolViews,
} from "../tools/results";
import { toolBlockIds } from "../../shared/tool-blocks";
import { decidedProposal, decidedSince, expireOlderProposals, isProposal } from "../tools/proposals";
import { generate, type GenerateInput } from "../engine/generate";
import { engineSeesImages } from "../engine/capabilities";
import { LOCAL_PROVIDER } from "../engine/local";
import { selectionFor, selectionOn, strongestSelection, type StoredSelection } from "../engine/selection";
import { withUsageScope } from "../engine/usage";
import { removeChatLog } from "../debug/log";
import type { Embedder, PassageHit } from "../sources/retrieve";
import { fuseRanks, hitOf, inOtherLanguage, queryEmbedder, retrieveWithModel, topicWords, type PassageRow } from "../sources/retrieve";
import { lastPageReader, readingOrder } from "../sources/smartbook";
import { commitStaged, recognisePhoto, savedImages, stagePhoto, type PreparedFiles, type SkippedImage, type StagedBlob } from "./attach";
import type { HeldFiles, TakenFiles } from "./held-files";
import { forgetUnfinished, keepAnsweringAgain, keepReply, unfinishedChats, type ReplyKeeper } from "./unfinished";
import { chatListedSources, deleteHiddenSources, removeUnreferencedBlobs } from "./delete";
import { latestDocument } from "../sources/documents";
import { cardsLanguage, contentLanguage, planLanguage, promptProvenance } from "../engine/prompts";
import { plainTitle } from "../../shared/spoken-math";
import { oneLine, profileContext } from "../profile/context";
import { readProfile } from "../profile/profile";
import {
  CHAT_TEMPLATE,
  chatSystemPrompt,
  contextBlock,
  dataBlock,
} from "./prompts";
import { POINTING, refersBack } from "./follow-up";
import { askedSubject, guessSubject, lastCitedSubjects, liveSubject, liveSubjectName, looseMaterial, pickSubject, settledSubject, sourceSubjects, subjectSourceIds, type SubjectBy, type SubjectGuess } from "./subject";
import { FILE_CHARS, filesOfTurn, filesRead, namedFiles, passagesOfFiles, staysOnFiles, type TurnFiles } from "./named-files";
import {
  contextHash,
  currentSession,
  markOutOfStep,
  withdrawQuestion,
  withdrawnNote,
  forgetWithdrawn,
  recordSession,
  keepSession,
  rewindSession,
} from "./sessions";

export type ChatContext = {
  kind: "answer" | "passage";
  title: string;
  body: string;
};

export type ChatCitation = {
  label: string;
  index: number;
  passageId: string;
  sourceId: string;
  sectionPath: string | null;
  locator: PassageHit["locator"];
  /** The file's title, for the list under "I used N sources". */
  sourceTitle?: string;
  /** The subject the file belongs to (see `sourceSubjects`), null for one without. */
  subject?: string | null;
  /** The file was attached to the chat rather than taken from the Library. */
  attached?: boolean;
  /** An attached file's type, length and date: they tell it from a file with the same title. */
  file?: { kind: string; pages: number | null; addedAt: number };
  /** The version of the file the passage was read from: a linked file read again has a new one. */
  version?: number;
};

/**
 * What a reply rests on. `sources`: it cites the student's material. `wider`: it cites material from outside the chat's
 * subject, which had nothing on the question (stored as `mixed`). `general`: Pyxis searched and the reply cites nothing,
 * so it comes from general knowledge. Null: nothing was searched (an older reply, or a turn with only an attached file).
 */
export type Grounding = "sources" | "wider" | "general";

export type ChatMessageView = {
  id: string;
  role: "user" | "assistant";
  body: string;
  /** The files the question carried, in the order they were attached. */
  files?: MessageFile[];
  modelId: string | null;
  provider: string | null;
  grounding: Grounding | null;
  followups: string[];
  citations: ChatCitation[];
  reaction: "up" | "down" | null;
  stopped: boolean;
  /** Message key of the engine failure that cut the reply short. Such a reply offers Continue. */
  error: string | null;
  checks: AnchoredCheck[];
  /** Images of the answer's figure blocks, by `figureKey`. */
  figures?: Record<string, string>;
  /** What the reply's tool calls did, by the result id its ```pyxis-tool blocks name. */
  tools?: Record<string, ToolResultView>;
  /** The student's answers to the reply's practice questions, by question id: the option's place in the block. */
  answers?: Record<string, number>;
  /** The math check for this reply is still running; its badges arrive with a `chats.checks` broadcast. */
  checking: boolean;
  /**
   * For a reply from general knowledge: whether the search found relevant passages the answer then did not cite, and
   * where it looked (the whole Library, or the files the chat is limited to). Absent when the reply cites sources, and
   * for a reply stopped or saved before this was kept.
   */
  searched?: SearchNote;
  /** The reply read the student's own results (`read_progress`), so what it says comes from Pyxis, not from a search. */
  results?: true;
};

export type SearchNote = { found: boolean; where: "library" | "files" };

export type AskResult = {
  chatId: string;
  covered: boolean;
  message: ChatMessageView | null;
  /** Saved images this turn could not send, with why. The student is told, since the reply did not see them. */
  skippedImages?: SkippedImage[];
  /** Attached files that could not be read and went without, each with its reason. */
  leftOut?: Array<{ name: string; kind: "document" | "photo"; error: AttachmentError }>;
};

type AskInput = {
  chatId?: string;
  text: string;
  sourceIds?: string[];
  /** ASK-07: a plan scopes the chat to the plan's sources; null clears it, undefined keeps it. */
  planId?: string | null;
  allowGeneral?: boolean;
  /** A subject the student chose for the chat, null for the whole Library. Undefined keeps the chat's own. */
  subject?: string | null;
  /** The files attached in the composer, by id. The turn waits until each is read (`held`). */
  attachments?: string[];
  /** The files the composer holds, which `attachments` names. */
  held?: HeldFiles | null;
  workspace?: string;
  recognize?: (bytes: Uint8Array, cachePath: string) => Promise<string>;
  embed?: Embedder | null;
  signal?: AbortSignal;
  onDelta?: (text: string) => void;
  /** Hears each figure of the answer as it is drawn (its picture), or as it is left out (`null`), while the others go on. */
  onFigure?: (event: FigureEvent) => void;
  /** The passages this turn's reply may cite, by number, before it streams. A stored reply labels them the same way. */
  onPassages?: (passages: Array<{ index: number; label: string }>) => void;
  /** The stored message that is this turn's question, new or reused, and its chat (new for a first question), before the reply streams. */
  onQuestion?: (messageId: string, chatId: string) => void;
  /** Hears each result of a Pyxis tool the model called, as it is stored, before the reply's text names it. */
  onTool?: (view: ToolResultView) => void;
  run?: Parameters<typeof generate>[0]["run"];
  /** Runs figure code; null turns figures off. Defaults to the Pyodide sandbox when its runtime is downloaded. */
  python?: FigureRunner | null;
  /** `strong` answers with the plan task's engine at high effort ("Answer again with the strongest model"). */
  engine?: "chat" | "strong";
  /**
   * Continue: the reply that was cut short. The model writes only the rest, appended to its text, from the passages it
   * was written with (null for a reply saved before they were recorded, which retrieves them again).
   */
  resumeFrom?: {
    text: string;
    passages: KeptPassage[] | null;
    widened?: boolean;
    /** The pictures the stopped reply had saved, by the key of the figure block each is for, which the continuation keeps. */
    figures?: Record<string, string>;
    /** The cut reply's turn read the student's results, so the continued reply holds them too. */
    results?: boolean;
  };
};

/** A passage a stopped reply was written with, and the P-number it had. */
type KeptPassage = { passageId: string; index: number };

/** The passages a cut reply was written with, in its numbering. One deleted since then is left out; the rest keep their numbers. */
function keptPassages(
  db: Database.Database,
  kept: KeptPassage[],
): { hits: PassageHit[]; numbers: number[] } {
  const read = db.prepare(
    `SELECT id, source_id, text, section_path, locator_json FROM passages WHERE id = ?`,
  );
  const hits: PassageHit[] = [];
  const numbers: number[] = [];
  for (const passage of kept) {
    const row = read.get(passage.passageId) as PassageRow | undefined;
    if (!row) continue;
    hits.push(hitOf(row));
    numbers.push(passage.index);
  }
  return { hits, numbers };
}

/** Passages a chat turn sends to the model. Questions that ask for a full explanation need more than the default eight. */
const CHAT_PASSAGES = 12;
/** Of those, the most that go first to the chat's file when a message may have moved on from it. */
const FILE_FIRST = 8;
/** Passages of the documents attached to this turn, shared evenly among them: at most 8 files leave each 1 or more. */
const ATTACHED_TOTAL = 12;
/** How much of the files' text joins the question in the Library search of a message with files. */
const FILES_QUERY_CHARS = 1_000;
/**
 * The vector distance at which a Library passage counts as on the topic of a message with files, stricter than the usual
 * 0.6. Measured with the pinned multilingual-e5-small on short Italian study notes (2026-11-25): organic chemistry notes
 * and questions sat at 0.59-0.65 from every passage of maths notes, and notes on power series at 0.50 from the passage on
 * power series. Passages that share the files' terms still count through the lexical bar.
 * shortcut: measured on one pair of subjects; check again if a larger Library brings related material in or out.
 */
const FILES_NEAR_DISTANCE = 0.5;
/**
 * Characters of the earlier conversation handed to a new tool session, whole messages newest first. The smallest window
 * among the tools' models today is 200,000 tokens (Claude Haiku), and 200,000 characters are about 55,000 tokens: a
 * quarter of it, which leaves room for the system prompt, twelve passages, the question and a long answer, and for the
 * session to grow before the tool compacts it. A local model runs with a 16,384-token window (about 50,000 characters),
 * of which the system prompt, the passages and the answer take most, so it gets 12,000.
 */
const HANDOVER_CHARS = 200_000;
const HANDOVER_CHARS_LOCAL = 12_000;
const handoverChars = (provider: string) => (provider === "ollama" ? HANDOVER_CHARS_LOCAL : HANDOVER_CHARS);

/**
 * How long a reply's math check may run before Pyxis gives up on it and the reply stops saying it is checking. The check
 * asks its engine to stop after 20 seconds (`solverChecks`); this also ends a check whose engine does not stop.
 */
export const CHECK_LIMIT_MS = 25_000;

/** Math checks still running after their reply was saved, by the message they are for. */
const runningChecks = new Map<
  string,
  { chatId: string; controller: AbortController; done: Promise<void> }
>();
let onChecked: ((event: { chatId: string; messageId: string }) => void) | undefined;

/** Core tells the window when a reply's math check ended, so its badges, or the end of "checking", show. */
export function setChecksListener(
  listener: ((event: { chatId: string; messageId: string }) => void) | undefined,
): void {
  onChecked = listener;
}

/**
 * Checks a saved reply's math after the turn has returned, so the student can read and ask on while it runs. The
 * claims are appended to the stored body. A check that is stopped, fails or times out attaches nothing.
 */
function startChecks(
  db: Database.Database,
  target: { chatId: string; messageId: string; body: string },
  engine: Pick<GenerateInput, "selection" | "run">,
): void {
  const { chatId, messageId, body } = target;
  const controller = new AbortController();
  let limit: ReturnType<typeof setTimeout> | undefined;
  const overdue = new Promise<[]>((resolve) => {
    limit = setTimeout(() => {
      controller.abort();
      resolve([]);
    }, CHECK_LIMIT_MS);
  });
  const done = Promise.race([
    withUsageScope({ chatId, messageId, kind: "chat" }, () => solverChecks(body, { ...engine, signal: controller.signal })),
    overdue,
  ])
    .then((checks) => {
      if (controller.signal.aborted || checks.length === 0 || activeSimulation(db)) return;
      // A reply regenerated or deleted meanwhile is gone, and nothing is attached.
      const row = db
        .prepare(`SELECT body FROM messages WHERE id = ? AND chat_id = ?`)
        .get(messageId, chatId) as { body: string } | undefined;
      if (!row) return;
      db.prepare(`UPDATE messages SET body = ? WHERE id = ?`).run(
        `${row.body}\n<checks>${JSON.stringify(checks)}</checks>`,
        messageId,
      );
    })
    .catch((err: unknown) => {
      console.error("pyxis: math check not saved", err);
    })
    .finally(() => {
      clearTimeout(limit);
      runningChecks.delete(messageId);
      onChecked?.({ chatId, messageId });
    });
  runningChecks.set(messageId, { chatId, controller, done });
}

/** Stops the chat's running math checks, or only the one for `messageId`. */
function cancelChecks(chatId: string, messageId?: string): void {
  for (const [id, check] of runningChecks) {
    if (check.chatId === chatId && (!messageId || id === messageId))
      check.controller.abort();
  }
}

/** Resolves once every running math check has ended. */
export async function settleChecks(): Promise<void> {
  await Promise.all([...runningChecks.values()].map((check) => check.done));
}

/**
 * What the reply message records, and so whether the "general knowledge" badge shows. The badge is only for a turn where
 * the student had sources or a subject selected and the answer cites none of them: that is "general". A cited answer is
 * "sources", and a turn with nothing selected carries no claim (null) and no badge. A turn's own attachment counts as
 * its source. What counts is whether the reply cites, not what kind of reply it is.
 */
export function replyGrounding(turn: {
  selected: boolean;
  cited: number;
  attached: boolean;
  /** The passages came from outside the chat's subject, which had nothing on the question. */
  widened?: boolean;
  /**
   * The turn was not a question to the Library: it called a tool, brought a file, or its reply only asks something back.
   * Citing nothing, such a reply makes no claim about where an answer came from.
   */
  aside?: boolean;
}): Grounding | null {
  if (turn.cited > 0) return turn.widened ? "wider" : "sources";
  if (turn.attached) return "sources";
  if (!turn.selected || turn.aside) return null;
  return "general";
}

/** Characters a reply that only asks something back stays within: two or three short sentences. */
const ASKS_BACK_MAX = 300;

/**
 * Whether a reply only asks the student something back, such as which topic a quiz should be on: a few short sentences
 * that end on a question mark, with no formula or block. To a request that is not a question it answers nothing, so it
 * says nothing about the Library. A question answered by a question (a tutor's guiding one) keeps its note.
 * shortcut: judged by the shape of both messages; the model would have to mark its own replies to be sure.
 */
export function asksBack(body: string): boolean {
  const text = splitFollowups(splitChecks(body).body).body.trim();
  return text.length > 0 && text.length <= ASKS_BACK_MAX && /\?["»”)]*$/.test(text) && !/\$|\\\[|```|~~~/.test(text);
}

/** `wider` is stored as `mixed`, a value the column has allowed from the start. */
function storedGrounding(grounding: Grounding | null): string | null {
  return grounding === "wider" ? "mixed" : grounding;
}

function readGrounding(stored: string | null): Grounding | null {
  return stored === "mixed" ? "wider" : stored === "sources" || stored === "general" ? stored : null;
}

export function splitFollowups(text: string): { body: string; followups: string[] } {
  // A reply cut short, or a model that forgets the closing tag, still has its suggestions read and kept out of the text.
  const match = text.match(/<followups>([\s\S]*?)(?:<\/followups>|$)/i);
  if (!match?.[1]) return { body: text.trim(), followups: [] };
  // A tool the model called while writing its suggestions keeps its result in the reply, where the card and «Annulla» are.
  const blocks: string[] = [];
  const followups = match[1]
    .replace(/^```pyxis-tool\n[^\n]*\n```$/gm, (block) => {
      blocks.push(block);
      return "";
    })
    .split("\n")
    .map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "").trim())
    .filter(Boolean)
    .slice(0, 3);
  const before = text.slice(0, match.index).trimEnd();
  const after = text.slice(match.index! + match[0].length).trimStart();
  return { body: [before, ...blocks, after].filter(Boolean).join("\n\n"), followups };
}

/**
 * The chat so far, as the model reads it: the question being answered and the reply being replaced are left out, and an
 * answer loses its check blocks and suggestions. A reply the student stopped is marked as what the student saw. Messages
 * are kept whole, newest first, while they fit in `budget` characters, and no older body is read once it is met; only a
 * newest message longer than the whole budget is cut, at its end. Older messages that do not fit are named in one line,
 * so the model knows the conversation began earlier. With `after`, only the messages after that one (null: all).
 */
/** The text OCR read from the photos of one question, kept beside the files and never shown as the question's own text. */
function storedNotes(db: Database.Database, messageId: string): string[] {
  return db
    .prepare(`SELECT recognised FROM attachments WHERE message_id = ? AND recognised IS NOT NULL AND recognised <> '' ORDER BY created_at, rowid`)
    .pluck()
    .all(messageId) as string[];
}

/** Whether the chat holds a photo that a model reading images could be sent. */
function chatHoldsPhotos(db: Database.Database, chatId: string): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM attachments a JOIN messages m ON m.id = a.message_id
         WHERE m.chat_id = ? AND a.mime IN ('image/png', 'image/jpeg', 'image/webp') LIMIT 1`,
      )
      .get(chatId) !== undefined
  );
}

/**
 * The engine for a turn that has a photo. The chat's own when it reads images. A model the student pinned for the chat is
 * a pin: it never moves to another model or tool for a photo, and a photo it cannot read is read by local OCR and sent as
 * text. An automatic choice may move to an image model, of the same tool first, then of another available tool, but never
 * from a local model to a cloud tool: the order of tools only names subscription tools, and a local chat is automatic only
 * when none is signed in, so nothing the student set lets a local chat's photo, question and conversation leave this
 * computer. With no image model to move to, the chat keeps its engine and reads the photo with local OCR.
 */
function selectionForPhotos(db: Database.Database, chat: StoredSelection): StoredSelection {
  if (engineSeesImages(chat)) return chat;
  if (!chat.chosenFor) return chat;
  const sameTool = selectionOn(chat.provider, "vision");
  // Pyxis chose this model for the picture work, so it stays an automatic choice: at a limit, a sign-out or a refused model
  // the call moves on to the next tool's image model (`chosenFor` is what `generate` reads for that).
  if (sameTool && engineSeesImages(sameTool)) return { ...sameTool, chosenFor: "vision" };
  if (chat.provider === LOCAL_PROVIDER) return chat;
  try {
    const vision = selectionFor(db, "vision");
    if (engineSeesImages(vision)) return vision;
  } catch {
    // No engine is chosen for photos: the chat's own engine answers with the text OCR read.
  }
  return chat;
}

/** What stands in the history for a reply that holds the student's results, for a tool not cleared to receive them. */
export const RESULTS_LEFT_OUT =
  "(This reply used the student's own results, such as quiz grades, which are not shared with you, so it is left out. If the student asks about their results, say you cannot see them from here.)";

/**
 * The conversation as text for a tool, newest messages first within `budget`. A reply whose turn read the student's
 * results (`messages.results`) is one neutral line unless `results` says the tool may receive them: the model on this
 * computer, or a tool whose notice naming results the student confirmed (`mayReceiveResults`).
 */
function historyText(
  db: Database.Database,
  chatId: string,
  exclude: string[],
  budget: number,
  results: boolean,
  after?: string | null,
): string {
  const ids = exclude.filter(Boolean);
  const floor = after ? ((db.prepare(`SELECT rowid FROM messages WHERE id = ?`).pluck().get(after) as number | undefined) ?? 0) : 0;
  const filter = `chat_id = ? AND rowid > ?${ids.length ? ` AND id NOT IN (${ids.map(() => "?").join(", ")})` : ""}`;
  const rows = db
    .prepare(`SELECT id, role, body, stopped, results FROM messages WHERE ${filter} ORDER BY created_at DESC, rowid DESC`)
    .iterate(chatId, floor, ...ids) as Iterable<{ id: string; role: string; body: string; stopped: number; results: number }>;
  const lines: string[] = [];
  let used = 0;
  let cut = false;
  for (const row of rows) {
    // What a tool did reads as the line its result would have given the model.
    const body =
      row.role === "assistant" && row.results && !results
        ? RESULTS_LEFT_OUT
        : row.role === "assistant"
        ? figureCaptions(
            stripCheckFences(splitFollowups(splitChecks(describeToolBlocks(db, chatId, row.body, toolNote)).body).body),
            "Figure",
          ).trim()
        : [row.body, ...storedNotes(db, row.id)].join("\n\n");
    const line = `${row.role === "assistant" && row.stopped ? "assistant (stopped, the student saw only this)" : row.role}: ${body}`;
    if (used + line.length > budget) {
      if (lines.length === 0) lines.push(`${line.slice(0, budget - 1)}…`);
      cut = true;
      break;
    }
    lines.push(line);
    used += line.length + 1;
  }
  const kept = lines.reverse();
  if (cut) {
    const total = db.prepare(`SELECT COUNT(*) FROM messages WHERE ${filter}`).pluck().get(chatId, floor, ...ids) as number;
    const left = total - kept.length;
    if (left > 0) kept.unshift(`(${left} earlier ${left === 1 ? "message" : "messages"} left out)`);
  }
  return kept.join("\n");
}

/**
 * Passages of the documents attached to this turn, so a question like "summarise this" sees the file even when its
 * words match nothing in it: the best matches retrieval found, then the best matches within each document, then its
 * opening passages, an even share of ATTACHED_TOTAL each.
 */
async function attachedPassages(
  db: Database.Database,
  text: string,
  sourceIds: string[],
  embed: AskInput["embed"],
): Promise<PassageHit[]> {
  const opening = db.prepare(
    `SELECT p.id, p.source_id, p.text, p.section_path, p.locator_json FROM passages p
     WHERE p.source_id = ? AND p.document_id = ${latestDocument("p.source_id")}
     ORDER BY ${readingOrder("p")} LIMIT ?`,
  );
  const taken = new Set<string>();
  const added: PassageHit[] = [];
  const each = Math.max(1, Math.floor(ATTACHED_TOTAL / Math.max(1, sourceIds.length)));
  for (const sourceId of sourceIds) {
    const within = await retrieveWithModel(db, text, { sourceIds: [sourceId], embed, limit: each });
    const first = (opening.all(sourceId, each) as PassageRow[]).map(hitOf);
    let have = 0;
    for (const hit of [...within.hits, ...first]) {
      if (have >= each) break;
      if (taken.has(hit.id)) continue;
      taken.add(hit.id);
      added.push(hit);
      have += 1;
    }
  }
  // Each document's passages go in the order they have in it, file by file, so the model reads the file as it is written.
  const ids = added.map((hit) => hit.id);
  const order = ids.length
    ? (db
        .prepare(`SELECT p.id FROM passages p WHERE p.id IN (${ids.map(() => "?").join(", ")}) ORDER BY ${readingOrder("p")}`)
        .pluck()
        .all(...ids) as string[])
    : [];
  return sourceIds.flatMap((sourceId) =>
    order.flatMap((id) => added.filter((hit) => hit.id === id && hit.sourceId === sourceId)),
  );
}

/**
 * The opening of what was read from a message's files, for the Library search: the first passages of each document in
 * reading order, then the text read from its photos, FILES_QUERY_CHARS in all, shared among them.
 */
function filesOpening(db: Database.Database, sourceIds: string[], notes: string[]): string {
  const parts = [
    ...sourceIds.map((sourceId) =>
      (
        db
          .prepare(
            `SELECT p.text FROM passages p
             WHERE p.source_id = ? AND p.document_id = ${latestDocument("p.source_id")}
             ORDER BY ${readingOrder("p")} LIMIT 4`,
          )
          .pluck()
          .all(sourceId) as string[]
      ).join(" "),
    ),
    ...notes,
  ].filter((part) => part.trim());
  const each = Math.floor(FILES_QUERY_CHARS / Math.max(1, parts.length));
  return parts.map((part) => part.replace(/\s+/g, " ").slice(0, each)).join("\n");
}

/**
 * The Library's passages for a message with files, which is about them first. Two searches: the question's topic words
 * with the opening of the files' text, and the topic words alone when the question has any (see POINTING). Only hits that
 * pass the relevance bar of their search come along, so a Library on another subject than the files adds nothing, and
 * the two rankings are merged before the cap, so neither crowds out the other. The files themselves are searched apart,
 * by `attachedPassages`, and are left out of this scope.
 */
async function gatherWithFiles(
  db: Database.Database,
  text: string,
  filesText: string,
  scope: SearchScope,
  embed: AskInput["embed"],
  question: AskInput["embed"],
  own: string[],
): Promise<{ hits: PassageHit[]; covered: boolean; usedVectors: boolean; relevant: string[] }> {
  const sourceIds = scope.sourceIds.filter((id) => !own.includes(id));
  if (!scope.withLibrary && sourceIds.length === 0) return { hits: [], covered: false, usedVectors: false, relevant: [] };
  const topic = topicWords(text, POINTING).join(" ");
  // Every ranked hit: the merge keeps only the relevant ones, so a relevant one ranked below passages that are not still
  // has its place.
  const options = { ...scope, sourceIds, limit: Number.POSITIVE_INFINITY, nearDistance: FILES_NEAR_DISTANCE };
  const files = filesText ? await retrieveWithModel(db, `${topic}\n${filesText}`, { ...options, embed }) : undefined;
  // The question's own vector, already computed, with only its topic words for the lexical side.
  const asked = topic ? await retrieveWithModel(db, topic, { ...options, embed: question }) : undefined;
  const hits = mergeFileSearches(files, asked, CHAT_PASSAGES);
  const searches = [files, asked].filter((found) => found !== undefined);
  return {
    hits,
    covered: searches.some((found) => found.covered),
    usedVectors: searches.some((found) => found.usedVectors),
    relevant: hits.map((hit) => hit.id),
  };
}

/** The relevant hits of the two Library searches of a message with files, merged by rank, at most `limit` of them. */
export function mergeFileSearches(
  files: { hits: PassageHit[]; relevant: string[] } | undefined,
  asked: { hits: PassageHit[]; relevant: string[] } | undefined,
  limit: number,
): PassageHit[] {
  const searches = [files, asked].filter((found) => found !== undefined);
  const byId = new Map(searches.flatMap((found) => found.hits.map((hit) => [hit.id, hit] as const)));
  const ids = fuseRanks(searches.map((found) => found.hits.filter((hit) => found.relevant.includes(hit.id)).map((hit) => hit.id)));
  // The question's own best passage always has a place: an even rank with the files' best would leave it to the id.
  const best = asked?.hits.find((hit) => asked.relevant.includes(hit.id))?.id;
  return [...new Set([...(best ? [best] : []), ...ids])].slice(0, limit).map((id) => byId.get(id)!);
}

/**
 * The files a question carried, in the order they were attached: each one's name, kind, document and text read by OCR. A
 * photo row with text and no name, which no build writes today, still brings its text, as "photo".
 */
function messageFiles(db: Database.Database, messageId: string) {
  return db
    .prepare(
      `SELECT COALESCE(name, 'photo') AS name, kind, source_id AS sourceId, NULLIF(recognised, '') AS recognised FROM attachments
       WHERE message_id = ? AND (name IS NOT NULL OR (recognised IS NOT NULL AND recognised <> '')) ORDER BY created_at, rowid`,
    )
    .all(messageId) as Array<{ name: string; kind: string | null; sourceId: string | null; recognised: string | null }>;
}

/** `subjectBy` says who set the chat's subject (or chose the whole Library); undefined while Pyxis may still pick one. */
type Scope = { planId: string | null; ids: string[]; subjectBy?: SubjectBy };

/**
 * scope_json holds a source ID array, or { planId, sourceIds, subjectBy } once the chat has a plan or someone set its
 * subject. A chat saved with a subject before `subjectBy` existed had it picked by the student.
 */
function readScope(db: Database.Database, chatId: string): Scope {
  const row = db
    .prepare(`SELECT scope_json, subject FROM chats WHERE id = ?`)
    .get(chatId) as { scope_json: string; subject: string | null } | undefined;
  if (!row) return { planId: null, ids: [] };
  const parsed = JSON.parse(row.scope_json) as unknown;
  const strings = (value: unknown) =>
    Array.isArray(value)
      ? value.filter((id): id is string => typeof id === "string")
      : [];
  const legacy: SubjectBy | undefined = row.subject ? "student" : undefined;
  // A subject that was deleted leaves the chat on the whole Library, as a choice of the student's: Pyxis picked the
  // subject, and a chat with none of its own must not look as if Pyxis were still choosing.
  const gone = (by: SubjectBy | undefined): SubjectBy | undefined =>
    by === "pyxis" && !liveSubject(db, row.subject) ? "student" : by;
  if (Array.isArray(parsed)) return { planId: null, ids: strings(parsed), subjectBy: legacy };
  const object = (parsed ?? {}) as { planId?: unknown; sourceIds?: unknown; subjectBy?: unknown };
  const planId =
    typeof object.planId === "string" &&
    db.prepare(`SELECT 1 FROM plans WHERE id = ?`).get(object.planId)
      ? object.planId
      : null;
  const subjectBy =
    object.subjectBy === "pyxis" || object.subjectBy === "student" ? object.subjectBy : legacy;
  return { planId, ids: strings(object.sourceIds), subjectBy: gone(subjectBy) };
}

/** The stored form of a scope: the plain ID array while there is nothing else to keep, as older chats have it. */
function scopeJson(scope: Scope): string {
  if (!scope.planId && !scope.subjectBy) return JSON.stringify(scope.ids);
  return JSON.stringify({
    ...(scope.planId ? { planId: scope.planId } : {}),
    sourceIds: scope.ids,
    ...(scope.subjectBy ? { subjectBy: scope.subjectBy } : {}),
  });
}

/** Chat attachments among `ids`: files outside the Library that stay in the chat's scope whatever else changes. */
function hiddenSources(db: Database.Database, ids: readonly string[]): string[] {
  if (ids.length === 0) return [];
  return (
    db
      .prepare(`SELECT id FROM sources WHERE library = 0 AND id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(ids)) as Array<{ id: string }>
  ).map((row) => row.id);
}

function planSourceIds(db: Database.Database, planId: string): string[] {
  return (
    db
      .prepare(`SELECT source_id FROM plan_sources WHERE plan_id = ? AND role = 'material'`)
      .all(planId) as Array<{ source_id: string }>
  ).map((row) => row.source_id);
}

function effectiveSources(db: Database.Database, scope: Scope): string[] {
  return [
    ...new Set([
      ...(scope.planId ? planSourceIds(db, scope.planId) : []),
      ...scope.ids,
    ]),
  ];
}

/** Every source the chat retrieves from: the plan's sources plus chosen and attached ones. */
export function chatScope(db: Database.Database, chatId: string): string[] {
  return effectiveSources(db, readScope(db, chatId));
}

export function chatPlan(db: Database.Database, chatId: string): string | null {
  return readScope(db, chatId).planId;
}

/** Sources picked by hand or attached, without the plan's own. */
export function chatPickedSources(db: Database.Database, chatId: string): string[] {
  return readScope(db, chatId).ids;
}

/** Who set the chat's subject, or chose the whole Library; null while Pyxis may still pick one. */
export function chatSubjectBy(db: Database.Database, chatId: string): SubjectBy | null {
  return readScope(db, chatId).subjectBy ?? null;
}

/**
 * The student sets the chat's subject from its chip, or the whole Library with null. It replaces any sources and exam
 * picked by hand for the chat (an older chat's "Fonti scelte"); the chat's attachments stay. Pyxis never changes it.
 */
export function setChatSubject(db: Database.Database, chatId: string, subject: string | null): void {
  db.transaction(() => {
    const scope = readScope(db, chatId);
    // The Library's spelling of the name, and only a subject that exists: the chip lists them, but one may have been
    // renamed or deleted since.
    const name = subject?.trim() ? liveSubject(db, subject) : null;
    if (subject?.trim() && !name) throw new IpcError("invalid", "errors.invalidSubject");
    const info = db
      .prepare(`UPDATE chats SET subject = ?, scope_json = ? WHERE id = ?`)
      .run(name, scopeJson({ planId: null, ids: hiddenSources(db, scope.ids), subjectBy: "student" }), chatId);
    if (info.changes === 0) throw new Error("chat-missing");
  })();
}

/** Characters of a message that make it a text the student gives, not a question. */
const GIVEN_TEXT_MIN = 200;

/**
 * The texts the student gave this chat to work on, the likeliest first: the files of this message, the Library files the
 * turn is about, the messages long enough to hold a pasted text from the newest, the chat's other attachments, and the
 * passage the chat was opened from.
 */
function givenTexts(db: Database.Database, chatId: string, files: { message: string; about: string[]; attached: string[] }, pinned: string): string[] {
  const messages = db
    .prepare(`SELECT body FROM messages WHERE chat_id = ? AND role = 'user' AND length(body) >= ? ORDER BY created_at DESC, rowid DESC LIMIT 5`)
    .pluck()
    .all(chatId, GIVEN_TEXT_MIN) as string[];
  return [files.message, filesOpening(db, files.about, []), ...messages, filesOpening(db, files.attached, []), pinned].filter((text) => text.trim());
}

/**
 * ASK-09: the plan's language and name, falling back to the profile for an unscoped chat; today's date; and the exam's
 * next session, topics and hours for a chat of an exam, or of a subject with one exam.
 */
function chatPrompt(db: Database.Database, planId: string | null, subject: string | null, now: number) {
  const plan = planId
    ? (db
        .prepare(
          `SELECT p.title, s.name AS subject FROM plans p
           LEFT JOIN subjects s ON s.id = p.subject_id WHERE p.id = ?`,
        )
        .get(planId) as { title: string; subject: string | null } | undefined)
    : undefined;
  return {
    language: planId ? planLanguage(db, planId) : contentLanguage(db),
    planLine: plan
      ? `Plan: ${oneLine(plan.title)}.${plan.subject ? ` Subject: ${oneLine(plan.subject)}.` : ""}`
      : "",
    today: `Today: ${dayWithWeekday(now)}.`,
    exam: [planId || subject ? examContext(db, { planId, subject }, now) : "", buildingContext(db, planId)].filter(Boolean).join(" "),
  };
}

function priorPassages(
  db: Database.Database,
  chatId: string,
  sourceIds: string[],
): PassageHit[] {
  const rows = db
    .prepare(
      `SELECT p.id, p.source_id, p.text, p.section_path, p.locator_json
       FROM message_passages mp
       JOIN messages m ON m.id = mp.message_id
       JOIN passages p ON p.id = mp.passage_id
       WHERE m.chat_id = ?
       ORDER BY m.created_at DESC
       LIMIT 8`,
    )
    .all(chatId) as PassageRow[];
  const seen = new Set<string>();
  const hits: PassageHit[] = [];
  for (const row of rows) {
    if (seen.has(row.id)) continue;
    if (sourceIds.length > 0 && !sourceIds.includes(row.source_id ?? ""))
      continue;
    seen.add(row.id);
    hits.push(hitOf(row));
  }
  return hits;
}

/** A chat is named after its first question: one line, cut at a word near 60 characters. */
export function chatTitleFrom(text: string, limit = 60): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= limit) return line;
  const cut = line.slice(0, limit);
  const space = cut.lastIndexOf(" ");
  return `${(space > limit / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

function ensureChat(
  db: Database.Database,
  chatId: string | undefined,
  title: string,
  now: number,
): { id: string; created: boolean } {
  if (chatId) {
    const existing = db
      .prepare(`SELECT id FROM chats WHERE id = ?`)
      .get(chatId) as { id: string } | undefined;
    if (existing) return { id: existing.id, created: false };
  }
  const id = uuidv7(now);
  db.prepare(
    `INSERT INTO chats (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)`,
  ).run(id, chatTitleFrom(title), now, now);
  return { id, created: true };
}

/** A reply stored for a chat deleted while it was written would fail on the missing chat. The turn ends as cancelled instead. */
function requireChat(db: Database.Database, chatId: string) {
  if (!db.prepare(`SELECT 1 FROM chats WHERE id = ?`).get(chatId))
    throw new DOMException("chat-deleted", "AbortError");
}

/** Where a turn searches: `sourceIds` alone, or the whole Library plus them (`withLibrary`). */
type SearchScope = { sourceIds: string[]; withLibrary: boolean };

/**
 * The latest earlier question of the chat that names a topic, for a message that names none: "riassumi in una sola riga"
 * after "fammi un esempio" after "l'enunciato del teorema dell'energia cinetica" is about the last of these. None past a
 * message that brought files without naming a topic ("riassumi questo"): from there on the chat is about those files.
 * `given`: the question is long enough to be a text the student pasted. `uncited`: no reply since it cited a passage.
 */
function topicBefore(db: Database.Database, chatId: string, text: string): { question?: string; given?: boolean; uncited?: boolean; files?: boolean } {
  const earlier = db
    .prepare(
      `SELECT body, EXISTS (SELECT 1 FROM attachments a WHERE a.message_id = m.id) AS files,
         EXISTS (SELECT 1 FROM message_passages mp JOIN messages r ON r.id = mp.message_id
                 WHERE r.chat_id = m.chat_id AND r.created_at >= m.created_at) AS cited
       FROM messages m
       WHERE chat_id = ? AND role = 'user' AND body != ? ORDER BY created_at DESC, rowid DESC`,
    )
    .iterate(chatId, text) as IterableIterator<{ body: string; files: number; cited: number }>;
  for (const { body, files, cited } of earlier) {
    if (!refersBack(body)) return { question: body, given: body.length >= GIVEN_TEXT_MIN, uncited: !cited };
    if (files) return { files: true };
  }
  return {};
}

/**
 * The passages for a question. One that names no topic of its own is searched by the earlier question it goes back to:
 * its own words ("esempio", "teorema", "riga") are in every book, and would find another one. `question` embeds `text`
 * alone; `embed` is the turn's own embedder, for the earlier question. `given`: the message goes back to a text the
 * student pasted. While the chat is about that text alone, only passages relevant to it come along: with others beside it
 * the model took "questo testo" for them.
 */
async function gather(
  db: Database.Database,
  chatId: string,
  text: string,
  scope: SearchScope,
  embed: AskInput["embed"],
  question: AskInput["embed"],
): Promise<{ hits: PassageHit[]; covered: boolean; usedVectors: boolean; relevant: string[]; given?: boolean }> {
  // A subject with no files yet has nothing to search; an empty list would otherwise mean the whole Library.
  if (!scope.withLibrary && scope.sourceIds.length === 0)
    return { hits: [], covered: false, usedVectors: false, relevant: [] };
  const options = { ...scope, limit: CHAT_PASSAGES };
  const earlier = refersBack(text) ? topicBefore(db, chatId, text) : {};
  const own = () => retrieveWithModel(db, text, { ...options, embed: question });
  if (!earlier.question && !earlier.files) return own();
  const found = earlier.question ? await retrieveWithModel(db, earlier.question, { ...options, embed }) : null;
  const given = earlier.given === true;
  if (found && given && earlier.uncited)
    return { ...found, hits: found.hits.filter((hit) => found.relevant.includes(hit.id)), covered: true, given };
  if (found?.covered) return { ...found, given };
  const prior = priorPassages(db, chatId, scope.withLibrary ? [] : scope.sourceIds);
  if (prior.length > 0) return { hits: prior, covered: true, usedVectors: false, relevant: [], given };
  return found ? { ...found, given } : own();
}

/**
 * The passages of the files a turn is about (`passagesOfFiles`). A message that asks nothing of its own about them goes
 * back to the earlier question that did, and one nothing in the files matches gets the passages the chat cited last.
 */
async function gatherFiles(
  db: Database.Database,
  chatId: string,
  files: string[],
  about: TurnFiles,
  embed: AskInput["embed"],
  provider: string,
): Promise<{ hits: PassageHit[]; covered: boolean; usedVectors: boolean; relevant: string[] }> {
  const earlier = !about.named && refersBack(about.rest) ? topicBefore(db, chatId, about.request).question : undefined;
  const hits = await passagesOfFiles(db, files, {
    text: about.request,
    query: earlier ? namedFiles(db, earlier).rest : about.rest,
    named: about.named,
    limit: CHAT_PASSAGES,
    most: provider === LOCAL_PROVIDER ? CHAT_PASSAGES : undefined,
    embed,
  });
  const sent = hits.length > 0 ? hits : priorPassages(db, chatId, files);
  return { hits: sent, covered: sent.length > 0, usedVectors: false, relevant: sent.map((hit) => hit.id) };
}

function requireTutorAvailable(db: Database.Database) {
  if (activeSimulation(db))
    throw new IpcError("exam-active", "simulation.tutorLocked");
}

export function seedChat(
  db: Database.Database,
  input: ChatContext & { sourceIds?: string[]; subject?: string; planId?: string },
): { chatId: string } {
  requireTutorAvailable(db);
  if (input.planId && !db.prepare("SELECT 1 FROM plans WHERE id = ?").get(input.planId))
    throw new IpcError("plan-missing", "errors.internal");
  const now = Date.now();
  const chatId = uuidv7(now);
  // The name is read in a list and a header, where a formula's TeX would show as source.
  const title = plainTitle(input.title);
  // A chat opened from an exam, a lesson or a source knows its subject: the one given, the exam's, or the subject all
  // the given files share.
  const fromPlan = input.planId
    ? (
        db
          .prepare(`SELECT s.name FROM plans p JOIN subjects s ON s.id = p.subject_id WHERE p.id = ?`)
          .get(input.planId) as { name: string } | undefined
      )?.name
    : undefined;
  const fromFiles = [...new Set(sourceSubjects(db, input.sourceIds ?? []).values())];
  const subject =
    liveSubject(db, input.subject) || fromPlan || (fromFiles.length === 1 && fromFiles[0] ? fromFiles[0] : "");
  const context: ChatContext = {
    kind: input.kind,
    title,
    body: input.body,
  };
  // The row is stored now, so a file, a subject or a title works as for any chat. The lists leave it out until it holds a
  // message (`listChats`, `searchChats`), and `removeEmptyChat` removes it when the student leaves it unsent.
  db.prepare(
    `INSERT INTO chats (id, title, scope_json, subject, context_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    chatId,
    title,
    // A chat opened from an exam or a lesson already knows its subject, which Pyxis then keeps.
    scopeJson({
      planId: input.planId ?? null,
      ids: input.sourceIds ?? [],
      subjectBy: subject ? "student" : undefined,
    }),
    subject || null,
    JSON.stringify(context),
    now,
    now,
  );
  return { chatId };
}

export function clearChatContext(db: Database.Database, chatId: string): void {
  const info = db
    .prepare(`UPDATE chats SET context_json = NULL WHERE id = ?`)
    .run(chatId);
  if (info.changes === 0) throw new Error("chat-missing");
}

export function chatContext(
  db: Database.Database,
  chatId: string,
): ChatContext | null {
  const row = db
    .prepare(`SELECT context_json FROM chats WHERE id = ?`)
    .get(chatId) as { context_json: string | null } | undefined;
  if (!row?.context_json) return null;
  return JSON.parse(row.context_json) as ChatContext;
}

/** Chats with a reply being written. A second turn into one would interleave with it, so it is refused. */
const generating = new Set<string>();
/** For each chat being answered, what saves the text that has arrived as a stopped reply. It returns null when none has. */
const unfinished = new Map<string, () => AskResult | null>();
/** For each chat whose question is answered again or continued, what puts the result in the earlier reply's place. */
const settling = new Map<string, (result: AskResult | null) => void>();
/** For each chat being answered, what ends the copy kept for a crash (`unfinished.ts`): the reply is saved, or given up. */
const forgetting = new Map<string, () => void>();

/**
 * Core is about to exit: every reply being written is saved with what has arrived, as Stop does, so the student finds it
 * at the next start with Continue. Nothing here waits, because the process ends right after.
 */
export function keepUnfinishedReplies(): void {
  const attempt = <T>(act: () => T): T | undefined => {
    try {
      return act();
    } catch (err) {
      console.error("pyxis-core: unfinished reply not kept", err instanceof Error ? err.message : "unknown");
      return undefined;
    }
  };
  for (const chatId of generating) {
    const result = attempt(() => unfinished.get(chatId)?.()) ?? null;
    attempt(() => settling.get(chatId)?.(result));
    attempt(() => forgetting.get(chatId)?.());
    unfinished.delete(chatId);
    settling.delete(chatId);
    forgetting.delete(chatId);
  }
}

/** A reply being written, as `unfinished.ts` keeps it: its text and all that saving it as a stopped reply takes. */
type KeptReply = { text: string; meta: Omit<StoppedReply, "within"> & { within: string[] | null }; carried?: Record<string, string> };

/**
 * Core starts after a crash: every reply it was writing is saved with the text kept for it, as a quit would have done, so
 * the chat has it with Continue. A question that was being answered again keeps its earlier answer. Runs before the
 * tools' results are looked at, since what no reply names is removed there.
 */
export function recoverUnfinishedReplies(db: Database.Database): void {
  const notRecovered = (err: unknown) =>
    console.error("pyxis-core: unfinished reply not recovered", err instanceof Error ? err.message : "unknown");
  for (const { chatId, reply, again } of unfinishedChats<KeptReply, AnsweredAgain>(db)) {
    try {
      db.transaction(() => {
        if (!db.prepare(`SELECT 1 FROM chats WHERE id = ?`).get(chatId)) return;
        let result: AskResult | null = null;
        try {
          // A transaction of its own: a reply that is refused (an exam is under way) must not take the earlier one along.
          result = reply ? db.transaction(() => recoverReply(db, chatId, reply))() : null;
        } catch (err) {
          notRecovered(err);
        }
        // The new answer had already taken the earlier one's place.
        if (!again || (again.earlier && !db.prepare(`SELECT 1 FROM messages WHERE id = ?`).get(again.earlier))) return;
        if (result) settleAgain(db, chatId, again, result);
        else keepEarlier(db, chatId, again);
      })();
    } catch (err) {
      notRecovered(err);
    }
    forgetUnfinished(db, chatId);
  }
}

function recoverReply(db: Database.Database, chatId: string, { text, meta, carried }: KeptReply): AskResult {
  // The crash came after the reply was saved and before its copy went.
  const saved = readChat(db, chatId).find((message) => message.id === meta.messageId);
  if (saved) return { chatId, covered: true, message: saved };
  requireTutorAvailable(db);
  return finishReply(db, chatId, text, { ...meta, within: meta.within && new Set(meta.within) }, undefined, carried);
}

function requireIdle(chatId: string | undefined) {
  if (chatId && generating.has(chatId))
    throw new IpcError("chat-busy", "errors.chatBusy");
}

/** How the streaming preview names the passages a reply may cite: the same labels a stored reply has (see readChat). */
function passageLabels(citations: ChatCitation[]) {
  return citations.map((cite) => ({
    index: cite.index,
    label: cite.sectionPath || `P${cite.index}`,
  }));
}

/** Whether any file of the Library or of an exam has passages to search. */
function libraryHasPassages(db: Database.Database): boolean {
  return Boolean(
    db
      .prepare(
        `SELECT 1 FROM passages p JOIN sources s ON s.id = p.source_id
          WHERE (s.library = 1 OR s.id IN (SELECT source_id FROM plan_sources WHERE role = 'material'))
            AND s.status NOT IN ('removed', 'failed', 'cancelled', 'interrupted') LIMIT 1`,
      )
      .get(),
  );
}

/** Adds each citation's file title, its subject and whether it was attached to the chat, for the "I used" line. */
function describeCitations(db: Database.Database, citations: ChatCitation[]): ChatCitation[] {
  if (citations.length === 0) return citations;
  const ids = [...new Set(citations.map((cite) => cite.sourceId))];
  const files = new Map(
    (
      db
        .prepare(
          `SELECT id, title, library, kind, created_at AS addedAt, ${latestDocument("sources.id")} AS documentId
             FROM sources WHERE id IN (SELECT value FROM json_each(?))`,
        )
        .all(JSON.stringify(ids)) as Array<{
        id: string;
        title: string;
        library: number;
        kind: string;
        addedAt: number;
        documentId: string | null;
      }>
    ).map((row) => [row.id, row]),
  );
  const lastPage = lastPageReader(db);
  // Read once per file: several passages of one file are cited together.
  const facts = new Map(
    [...files.values()]
      .filter((file) => file.library === 0)
      .map((file) => [file.id, { kind: file.kind, pages: file.documentId ? lastPage(file.documentId) : null, addedAt: file.addedAt }]),
  );
  const subjects = sourceSubjects(db, ids);
  return citations.map((cite) => {
    const file = files.get(cite.sourceId);
    return {
      ...cite,
      sourceTitle: file?.title ?? "",
      subject: subjects.get(cite.sourceId) ?? null,
      attached: file ? file.library === 0 : false,
      file: facts.get(cite.sourceId),
    };
  });
}

/** A regenerated reply: the session holds the old answer, which the student no longer sees once the new one is kept. */
const ASKED_AGAIN =
  "The student asked for this question to be answered again. Your earlier answer to it is discarded and the student sees only the new one.\n\n";

/** The message just before `messageId` in its chat, or null: what the first prompt of a session started at it held. */
function messageBefore(db: Database.Database, chatId: string, messageId: string): string | null {
  return (
    (db
      .prepare(
        `SELECT id FROM messages WHERE chat_id = ? AND rowid < (SELECT rowid FROM messages WHERE id = ?)
         ORDER BY rowid DESC LIMIT 1`,
      )
      .pluck()
      .get(chatId, messageId) as string | undefined) ?? null
  );
}

export async function askTurn(
  db: Database.Database,
  input: AskInput,
  replacing?: { assistantId: string; userId: string },
): Promise<AskResult> {
  requireTutorAvailable(db);
  if (input.signal?.aborted) throw new DOMException("aborted", "AbortError");
  requireIdle(input.chatId);
  // A message is stored at the turn's start and its reply one millisecond later. A turn that starts in the same
  // millisecond as the reply before it, or after the clock stepped back, would sort before it, so a turn never starts
  // earlier than the last message of its chat.
  const last = input.chatId
    ? (db.prepare(`SELECT MAX(created_at) FROM messages WHERE chat_id = ?`).pluck().get(input.chatId) as number | null)
    : null;
  const now = Math.max(Date.now(), (last ?? 0) + 1);
  const chat = ensureChat(db, input.chatId, input.text, now);
  // Stop also stops a math check still running for an earlier reply in this chat.
  const stopChecks = () => cancelChecks(chat.id);
  input.signal?.addEventListener("abort", stopChecks, { once: true });
  generating.add(chat.id);
  const report: { leftOut?: TakenFiles["leftOut"]; question?: string; inserted?: boolean; scopeBefore?: string[] } = {};
  // A new chat takes the composer the draft was in when its question is stored, the moment the window moves to it on the
  // "question" event: the files left in that draft belong to the chat from then on, and the next new chat's draft starts
  // empty here as it does in the window.
  const from = input.chatId ?? "";
  const turnInput: AskInput = chat.created
    ? {
        ...input,
        onQuestion: (messageId, chatId) => {
          input.held?.rehome(from, chat.id);
          input.onQuestion?.(messageId, chatId);
        },
      }
    : input;
  try {
    const result = await answer(db, turnInput, replacing, chat.id, now, report);
    // The question is answered, so the files tied to it let go: the chat holds the ones its rows name, and a copy it already
    // had or a file that could not be read goes. Until now a send that failed kept every chip as it was.
    if (report.question) input.held?.finishSend(report.question);
    return report.leftOut?.length
      ? { ...result, leftOut: report.leftOut.map(({ name, kind, error }) => ({ name, kind, error })) }
      : result;
  } catch (err) {
    // What this turn's tools made, when no reply was saved to hold it (an exam began while it was written, say), goes as
    // «Annulla» takes it: nothing on screen could undo it. A stopped or failed reply that was saved keeps its results. A
    // reply answered again settles them in `regenerateTurn`, which may put the earlier answer's back.
    if (!replacing) dropStrayToolResults(db, chat.id);
    // A chat this turn created and could not answer is removed with its question and attachments. The student's
    // message goes back to the composer, so a retry starts one new chat instead of leaving an empty one behind.
    if (
      chat.created &&
      db.prepare(`SELECT 1 FROM chats WHERE id = ?`).get(chat.id) &&
      !db.prepare(`SELECT 1 FROM messages WHERE chat_id = ? AND role = 'assistant'`).get(chat.id)
    ) {
      // The files still held in the composer stay, with the copies they made, for the retry: their rows name them. They go
      // back to the draft the question came from, with the ones picked for the chat while it ran, as the window puts them.
      input.held?.rehome(chat.id, from);
      deleteChat(db, input.workspace ?? "", chat.id);
    }
    // A question this turn stored that the student stopped before any answer text came is taken back: the window puts its
    // text and files back in the composer, so the chat must not keep it too, or sending again would store it twice.
    if (
      !chat.created &&
      report.inserted &&
      report.question &&
      (isAbort(err) || (err instanceof Error && err.name === "AbortError"))
    )
      takeBackQuestion(db, input.workspace ?? "", chat.id, report.question, input.held, report.scopeBefore ?? []);
    throw err;
  } finally {
    input.signal?.removeEventListener("abort", stopChecks);
    generating.delete(chat.id);
    unfinished.delete(chat.id);
    // A question answered again still has to put its answer in the earlier one's place: `regenerateTurn` lets its copy go.
    if (!settling.has(chat.id)) {
      forgetting.get(chat.id)?.();
      forgetting.delete(chat.id);
    }
  }
}

/**
 * Takes a stored question back out of a chat: its row and its file rows go, the documents it brought leave the chat's
 * scope (only the ones this turn added: a source the chat already held stays, and so does one an earlier question names),
 * a photo copy nothing else names is removed, and the files it was sent with go back to the composer's, tied to no
 * question. The turn stopped before any answer text, so nothing on screen refers to it. A tool's session may still hold
 * the question, so the next turn that resumes it is told to disregard it (`withdrawQuestion`).
 */
function takeBackQuestion(
  db: Database.Database,
  workspace: string,
  chatId: string,
  messageId: string,
  held: AskInput["held"],
  scopeBefore: string[],
): void {
  const shas = db.transaction(() => {
    const text = db.prepare(`SELECT body FROM messages WHERE id = ? AND chat_id = ? AND role = 'user'`).pluck().get(messageId, chatId) as
      | string
      | undefined;
    if (text === undefined) return [];
    const rows = db
      .prepare(`SELECT blob_sha AS sha, source_id AS source, name FROM attachments WHERE message_id = ?`)
      .all(messageId) as Array<{ sha: string; source: string | null; name: string | null }>;
    db.prepare(`DELETE FROM attachments WHERE message_id = ?`).run(messageId);
    db.prepare(`DELETE FROM messages WHERE id = ?`).run(messageId);
    const named = db.prepare(
      `SELECT 1 FROM attachments a JOIN messages m ON m.id = a.message_id WHERE m.chat_id = ? AND a.source_id = ?`,
    );
    const leaving = new Set(
      rows.flatMap((row) => (row.source && !scopeBefore.includes(row.source) && !named.get(chatId, row.source) ? [row.source] : [])),
    );
    if (leaving.size > 0) {
      const scope = readScope(db, chatId);
      db.prepare(`UPDATE chats SET scope_json = ? WHERE id = ?`).run(
        scopeJson({ ...scope, ids: scope.ids.filter((id) => !leaving.has(id)) }),
        chatId,
      );
    }
    withdrawQuestion(db, chatId, text, rows.flatMap((row) => (row.name ? [row.name] : [])));
    return rows.map((row) => row.sha);
  })();
  held?.untie(messageId);
  // A file the system will not remove stays for the sweep: the stop must still reach the window.
  if (workspace) removeUnreferencedBlobs(db, workspace, shas);
}

async function answer(
  db: Database.Database,
  input: AskInput,
  replacing: { assistantId: string; userId: string } | undefined,
  chatId: string,
  now: number,
  report: { leftOut?: TakenFiles["leftOut"]; question?: string; inserted?: boolean; scopeBefore?: string[] },
): Promise<AskResult> {
  const prior = readScope(db, chatId);
  const planId = input.planId === undefined ? prior.planId : input.planId;
  if (
    planId &&
    !db.prepare(`SELECT 1 FROM plans WHERE id = ?`).get(planId)
  )
    throw new IpcError("plan-missing", "errors.internal");
  const picked0 =
    input.sourceIds ?? (planId === prior.planId ? prior.ids : []);
  // The files were read when they were attached. The turn waits for any still being read and goes on without the ones that
  // failed, which the reply names.
  let taken: TakenFiles | undefined;
  if (input.attachments && input.attachments.length > 0 && input.held) {
    await input.held.settle(input.attachments, input.signal);
    taken = input.held.take(input.attachments);
    report.leftOut = taken.leftOut;
  }
  // A question left unanswered (a failed turn, then Try again) is the chat's last row and is answered, not replaced: its
  // own text is read from the same stored place.
  const lastRow = db
    .prepare(`SELECT id, role, body FROM messages WHERE chat_id = ? ORDER BY created_at DESC LIMIT 1`)
    .get(chatId) as { id: string; role: string; body: string } | undefined;
  const reusedQuestion =
    replacing?.userId || (lastRow?.role === "user" && lastRow.body === input.text ? lastRow.id : "");
  // A turn with a photo runs on a model that reads it when the choice is automatic: the chat's tool has one, or another
  // available tool. So does every later turn of a chat that holds a photo: its session holds the image, and a model without
  // image input may not resume it, and could not answer about the photo anyway.
  const chatSelection: StoredSelection =
    input.engine === "strong" ? strongestSelection(db) : selectionFor(db, "chat");
  const photosHere = (taken?.photos.length ?? 0) > 0 || chatHoldsPhotos(db, chatId);
  const selection = photosHere ? selectionForPhotos(db, chatSelection) : chatSelection;
  const reads = Boolean(input.workspace) && engineSeesImages(selection);
  // The text local OCR read from photos is sent with the question and stored apart from it. A regenerated turn reads the
  // text stored with its question.
  const notes: string[] = reusedQuestion ? storedNotes(db, reusedQuestion) : [];
  const images: PreparedFiles["images"] = [];
  const blobs: StagedBlob[] = [];
  const photoRows: Array<{ id: string; name: string; size: number; image: PreparedFiles["images"][number]; text: string }> = [];
  for (const photo of taken?.photos ?? []) {
    const one = await stagePhoto(photo, reads, input.signal);
    // Local OCR is the last resort: no model of the chat reads images, or the photo has no copy a model can take (a valid
    // photo past the provider's size limit), so the model would get neither pixels nor text.
    let text = "";
    if (!((reads && one.image.data) || !input.workspace)) {
      try {
        text = await recognisePhoto(photo, input.workspace, input.recognize, input.signal);
      } catch (error) {
        // A stop, and the refusals about the OCR data (which the student answers), end the turn as they did. Any other
        // failure of local OCR leaves this photo out, named, so the question goes out and a retry does not fail again.
        if (input.signal?.aborted || isAbort(error) || error instanceof IpcError) throw error;
        report.leftOut = [...(report.leftOut ?? []), { id: photo.id, name: photo.name, kind: "photo", error: "unreadable" }];
        continue;
      }
    }
    input.signal?.throwIfAborted();
    if (text && !notes.includes(text)) notes.push(text);
    blobs.push(...one.blobs);
    images.push(one.image);
    photoRows.push({ id: photo.id, name: photo.name, size: photo.size, image: one.image, text });
  }
  // A document this chat already holds (the same file attached again, or a retry) is used from there, and the copy made
  // for this message is dropped after the commit. Nothing awaits between this lookup and the commit.
  const sameDocument = db.prepare(
    `SELECT id FROM sources WHERE blob_sha = (SELECT blob_sha FROM sources WHERE id = ?) AND id <> ? AND library = 0
     AND status = 'ready' AND id IN (SELECT value FROM json_each(?))`,
  );
  const scopeNow = JSON.stringify(readScope(db, chatId).ids);
  const documents = (taken?.documents ?? []).map((doc) => {
    const held = sameDocument.get(doc.sourceId, doc.sourceId, scopeNow) as { id: string } | undefined;
    return { ...doc, use: held?.id ?? doc.sourceId, duplicate: held != null };
  });
  // A question answered again (Try again) brings the documents it was stored with, as it did when it was sent.
  const questionDocs = reusedQuestion
    ? (db.prepare(`SELECT source_id FROM attachments WHERE message_id = ? AND source_id IS NOT NULL`).pluck().all(reusedQuestion) as string[])
    : [];
  const reused = [...new Set([...documents.map((doc) => doc.use), ...questionDocs])];

  // The files were read while the chat could be deleted, so it is checked again here, in the one transaction that stores
  // the attached sources with the turn's scope, message and photos. A failure anywhere in it leaves none of them.
  const persist = (attachedIds: string[]) => {
    if (!db.prepare(`SELECT 1 FROM chats WHERE id = ?`).get(chatId)) throw new Error("chat-missing");
    // The chat's own hidden documents stay in its scope whatever the client sends: a picker that lists only library
    // sources, or a `picked` list loaded before an earlier turn attached one, cannot remove them. The scope is read
    // again here, in the transaction, so a turn stored since `prior` was read is not overwritten either.
    const before = readScope(db, chatId).ids;
    const hidden = before.filter((id) => db.prepare(`SELECT 1 FROM sources WHERE id = ? AND library = 0`).get(id));
    const picked = [...new Set([...picked0, ...hidden, ...attachedIds])];
    const sourceIds = effectiveSources(db, { planId, ids: picked });
    const current = readScope(db, chatId);
    const storedSubject = liveSubject(
      db,
      (db.prepare(`SELECT subject FROM chats WHERE id = ?`).get(chatId) as
        { subject: string | null } | undefined)?.subject,
    );
    // A subject the student chose with this question (the new chat's chip) is theirs, in the Library's spelling; the
    // whole Library is null. A name no subject has any more (renamed or deleted since the chip showed it) counts as no
    // choice, so the chat keeps its own and Pyxis may still pick.
    const chosen =
      input.subject == null ? input.subject : (liveSubject(db, input.subject) ?? undefined);
    const subject = chosen === undefined ? (storedSubject ?? "") : (chosen ?? "");
    const subjectBy: SubjectBy | undefined = chosen === undefined ? current.subjectBy : "student";
    db.prepare(`UPDATE chats SET scope_json = ?, subject = ? WHERE id = ?`).run(
      scopeJson({ planId, ids: picked, subjectBy }),
      subject || null,
      chatId,
    );
    // A question that names one subject in full (an answer to "which subject?" included) is about that subject, in a chat
    // without an exam whose subject the student has not set: the turn searches it, its tools use it, and the chat takes it
    // with the reply. The chip's choice and an exam's chat stay as they are.
    const allSubjects = () => db.prepare("SELECT name FROM subjects ORDER BY name COLLATE NOCASE").pluck().all() as string[];
    // So is one that names a file, about the file's subject; a subject's name inside the file's name does not count.
    const chatFiles = [...(planId ? planSourceIds(db, planId) : []), ...(subject ? subjectSourceIds(db, subject) : [])];
    const about = filesOfTurn(db, chatId, input.text, {
      here: chatFiles,
      loose: !subject && !planId && picked.length === hidden.length,
      except: [replacing?.userId ?? "", replacing?.assistantId ?? "", reusedQuestion],
    });
    const fileSubjects = about.named ? [...new Set(sourceSubjects(db, about.ids).values())] : [];
    const asks = fileSubjects.some(Boolean) ? about.rest : input.text;
    const free = chosen === undefined && !planId && subjectBy !== "student";
    const inQuestion = free ? (askedSubject(allSubjects(), asks) ?? (fileSubjects.length === 1 ? fileSubjects[0]! : null)) : null;
    const namedSubject = inQuestion && inQuestion.toLocaleLowerCase() !== subject.toLocaleLowerCase() ? inQuestion : null;
    // The text of the question is what the student typed. What OCR read from a photo is kept beside the file.
    const userBody = input.text;
    const pending = db
      .prepare(
        `SELECT id, role, body FROM messages WHERE chat_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      )
      .get(chatId) as { id: string; role: string; body: string } | undefined;
    let userMessageId =
      replacing?.userId ||
      (pending?.role === "user" && pending.body === userBody ? pending.id : "");
    let inserted = false;
    if (!userMessageId) {
      userMessageId = uuidv7(now + 1);
      inserted = true;
      db.prepare(
        `INSERT INTO messages (id, chat_id, role, body, created_at) VALUES (?, ?, 'user', ?, ?)`,
      ).run(userMessageId, chatId, userBody, now);
    }
    // A retried turn reuses its user message, so a photo already recorded on it is not recorded twice.
    const hasAttachment = db.prepare(
      `SELECT 1 FROM attachments WHERE message_id = ? AND blob_sha = ? AND mime = ?`,
    );
    const insertAttachment = db.prepare(
      `INSERT INTO attachments (id, message_id, blob_sha, mime, created_at) VALUES (?, ?, ?, ?, ?)`,
    );
    const attach = {
      run: (id: string, messageId: string, sha: string, mime: string, at: number) => {
        if (!hasAttachment.get(messageId, sha, mime))
          insertAttachment.run(id, messageId, sha, mime, at);
      },
    };
    // Each file is recorded with its name, so the question shows it. A photo's fitted copy carries the name and the text OCR
    // read, and its original (a HEIC, or a photo cut down to fit) is a plain row that a resend skips.
    const named = db.prepare(
      `UPDATE attachments SET name = ?, kind = ?, size = ?, source_id = ?, recognised = ? WHERE message_id = ? AND blob_sha = ? AND mime = ?`,
    );
    const sourceRow = db.prepare(`SELECT blob_sha AS sha, mime FROM sources WHERE id = ?`);
    const hasDocument = db.prepare(`SELECT 1 FROM attachments WHERE message_id = ? AND source_id = ?`);
    const order = taken?.order ?? [];
    const listed = [
      ...photoRows.map((row) => ({ id: row.id, photo: row })),
      ...documents.map((doc) => ({ id: doc.id, doc })),
    ].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    for (const item of listed) {
      if ("photo" in item) {
        const { image } = item.photo;
        attach.run(uuidv7(now + 3), userMessageId, image.sha, image.mediaType, now);
        named.run(item.photo.name, "photo", item.photo.size, null, item.photo.text || null, userMessageId, image.sha, image.mediaType);
        if (image.original)
          attach.run(uuidv7(now + 4), userMessageId, image.original.sha, image.original.mime, now);
        continue;
      }
      const doc = item.doc;
      const source = sourceRow.get(doc.use) as { sha: string | null; mime: string | null } | undefined;
      if (!source?.sha || !source.mime || hasDocument.get(userMessageId, doc.use)) continue;
      db.prepare(
        `INSERT INTO attachments (id, message_id, blob_sha, mime, created_at, name, kind, size, source_id)
         VALUES (?, ?, ?, ?, ?, ?, 'document', ?, ?)`,
      ).run(uuidv7(now + 5), userMessageId, source.sha, source.mime, now, doc.name, doc.size, doc.use);
    }
    db.prepare(`UPDATE chats SET updated_at = ? WHERE id = ?`).run(now, chatId);
    return {
      sourceIds,
      subject: namedSubject ?? subject,
      subjectBy: namedSubject ? ("pyxis" as const) : subjectBy,
      named: namedSubject,
      asks,
      about,
      namedNow: liveSubjectName(db, namedSubject),
      userMessageId,
      attachedIds,
      inserted,
      before,
    };
  };
  const { sourceIds, subject, subjectBy, named, asks, about, namedNow, userMessageId, attachedIds, inserted, before } = commitStaged(db, input.workspace ?? "", blobs, () =>
    persist(reused),
  );
  // The files are tied to the question they went with, whatever the send does next.
  report.question = userMessageId;
  report.inserted = inserted;
  report.scopeBefore = before;
  input.held?.tie([...(taken?.order ?? []), ...(taken?.leftOut.map((file) => file.id) ?? [])], userMessageId);
  input.onQuestion?.(userMessageId, chatId);

  const seesImage = reads && images.some((image) => image.data);
  const thisTurnFile = notes.length > 0 || seesImage;
  // The passages are the main reference, not a gate: a question they do not cover is still answered from the model's own
  // knowledge, and the reply shows it by citing nothing (see replyGrounding).
  // Continue answers from the passages the cut reply was written with, in the same numbering, so the citations in its
  // saved text still point where they did.
  const kept = input.resumeFrom?.passages
    ? keptPassages(db, input.resumeFrom.passages)
    : undefined;
  // Where the turn searches (see docs/engines.md, "What a chat searches"): the files chosen for the chat (an exam's, or
  // ones picked by hand in an older chat) and its subject's files when it has either, otherwise the whole Library. The
  // chat's attachments always come along.
  const attachments = hiddenSources(db, sourceIds);
  const chosen = sourceIds.filter((id) => !attachments.includes(id));
  const subjectFiles = subject ? subjectSourceIds(db, subject) : [];
  // The files that belong to the chat's subject, and its attachments: a reply that cites any other file is "wider".
  const within = subject ? new Set([...subjectFiles, ...attachments]) : null;
  // An exam's chat stays on the exam's files even when it has none (ASK-07); its subject, if any, is searched next.
  const narrowed = chosen.length > 0 || Boolean(planId) || Boolean(subject);
  const scope: SearchScope = narrowed
    ? { sourceIds: [...new Set([...chosen, ...subjectFiles, ...attachments])], withLibrary: false }
    : { sourceIds: attachments, withLibrary: true };
  // A turn that only brings a file, in a chat with nothing chosen, is about that file: the Library is left out of it.
  // An empty Library has nothing to search, so its replies make no claim about the student's material. A name that fits
  // several files searches none of them: the reply asks which one.
  const searches =
    !kept &&
    about.unclear.length === 0 &&
    !(input.allowGeneral || (thisTurnFile && !narrowed && !about.named)) &&
    (narrowed || attachments.length > 0 || libraryHasPassages(db));
  // The question is embedded once, for its own search and for the search within each attached document.
  const questionEmbed =
    searches || (!kept && attachedIds.length > 0)
      ? await queryEmbedder(input.text, input.embed)
      : input.embed;
  // A message with files is about them first (see docs/engines.md, "A question with files"): the Library is searched for
  // what the files say as well as for the question, and only what is relevant comes along.
  const withFiles = !kept && (attachedIds.length > 0 || thisTurnFile);
  const filesText = withFiles ? filesOpening(db, attachedIds, notes) : "";
  // The files of the student's this turn is about (see docs/engines.md, "A question about a file"): the ones the message
  // names, or the ones the chat is about while the message still asks about them.
  const unnamed = named ? topicWords(asks, new Set(topicWords(named, new Set()).map((word) => word.toLocaleLowerCase("it")))).join(" ") : asks;
  const inReach = scope.withLibrary || about.ids.every((id) => scope.sourceIds.includes(id));
  const chatFiles = about.named || (!withFiles && (inReach || refersBack(unnamed))) ? about.ids : [];
  const onFiles =
    chatFiles.length > 0 && (about.named || staysOnFiles(db, chatFiles, unnamed, scope.withLibrary ? null : scope.sourceIds, about.cited)) ? chatFiles : [];
  const search = (where: SearchScope) =>
    withFiles
      ? gatherWithFiles(db, input.text, filesText, where, input.embed, questionEmbed, attachedIds)
      : gather(db, chatId, input.text, where, input.embed, questionEmbed);
  let gathered: Awaited<ReturnType<typeof gather>> = kept
    ? { hits: kept.hits, covered: true, usedVectors: false, relevant: [] as string[] }
    : !searches
      ? { hits: [] as PassageHit[], covered: true, usedVectors: false, relevant: [] as string[] }
      : onFiles.length > 0
        ? await (withFiles ? search({ sourceIds: onFiles, withLibrary: false }) : gatherFiles(db, chatId, onFiles, about, input.embed, selection.provider))
        : await search(scope);
  // Without the search model only words are compared, and a question in one language shares none with material in another.
  // Short material then goes to the model whole. Of longer material Pyxis can't tell whether it holds an answer, and the
  // reply does not say that it found nothing. An exam with no files has nothing to search (ASK-07), here as in gather().
  const unseen = (where: SearchScope) =>
    searches && !withFiles && !gathered.covered && !gathered.usedVectors && (where.withLibrary || where.sourceIds.length > 0) ? inOtherLanguage(db, input.text, { ...where, most: FILE_CHARS }) : null;
  let missed = unseen(onFiles.length > 0 ? { sourceIds: onFiles, withLibrary: false } : scope);
  const inFull = () => missed !== null && missed.whole.length > 0;
  // A subject with nothing relevant on this question: the whole Library is searched, and the reply says it looked wider.
  let widened = false;
  if (searches && subject && onFiles.length === 0 && gathered.relevant.length === 0 && !inFull()) {
    const everywhere: SearchScope = { sourceIds: attachments, withLibrary: true };
    const wider = await search(everywhere);
    if (wider.relevant.length > 0) {
      gathered = wider;
      widened = true;
    } else missed ??= unseen(everywhere);
  }
  const readWhole = inFull();
  if (missed && readWhole) gathered = { ...gathered, hits: missed.whole };
  // The message may have moved on from the chat's file, or have its title only as a topic: what that file has on it comes
  // first, and the rest of the search after it.
  const first = onFiles.length > 0 || withFiles ? [] : chatFiles.length > 0 ? chatFiles : about.said.filter((id) => scope.withLibrary || scope.sourceIds.includes(id));
  if (searches && first.length > 0) {
    const near = await retrieveWithModel(db, input.text, { sourceIds: first, limit: CHAT_PASSAGES, embed: questionEmbed });
    const ahead = near.hits.filter((hit) => near.relevant.includes(hit.id)).slice(0, FILE_FIRST);
    const ids = new Set(ahead.map((hit) => hit.id));
    gathered = {
      ...gathered,
      hits: [...ahead, ...gathered.hits.filter((hit) => !ids.has(hit.id))].slice(0, readWhole ? undefined : CHAT_PASSAGES),
      relevant: [...new Set([...ids, ...gathered.relevant])],
    };
  }
  // What the search did, kept with a reply that cites nothing: a chat with a subject widens to the whole Library before
  // it gives up, and one limited to files looks only in them. A Continue searches nothing, and a search that could not see
  // the material's language says nothing about it.
  const searched: SearchNote | undefined =
    searches && !kept && (gathered.relevant.length > 0 || !missed || readWhole)
      ? { found: gathered.relevant.length > 0, where: onFiles.length === 0 && (subject || !narrowed) ? "library" : "files" }
      : undefined;
  // Pyxis picks the chat's subject from a search of the whole Library, unless the student already chose (see subject.ts).
  const subjects = sourceSubjects(db, gathered.hits.map((hit) => hit.sourceId));
  const passageVotes = gathered.hits.map((hit) => ({
    subject: subjects.get(hit.sourceId) ?? null,
    relevant: gathered.relevant.includes(hit.id),
    source: hit.sourceId,
  }));
  // A file whose title is in the message says more about its subject than how many passages elsewhere share its words.
  const titled = [...sourceSubjects(db, about.said)].map(([source, of]) => ({ subject: of, relevant: true, source }));
  const votes = onFiles.length === 0 && titled.length > 0 ? titled : passageVotes;
  // A subject Pyxis chose that has nothing on this message, when all that was found is another subject's.
  const movedNow = liveSubjectName(db, widened ? settledSubject(votes) : null);
  // A chat already answered from files of another subject, or of none, does not move on one search: the new subject has
  // to be the one its latest answer cites too, so a real change of topic is followed from its second question on.
  const cited = lastCitedSubjects(db, chatId, replacing?.assistantId ?? "");
  const steady = (name: string | null) => (cited.every((other) => other === name) ? name : null);
  const picked = searches && !narrowed && !subjectBy ? steady(pickSubject(votes)) : null;
  // Where the chat's tools put what they make when the chat has no subject yet: the one Pyxis picks, or else the one subject
  // every relevant passage of this search belongs to. A tool that makes something there gives the chat that subject.
  const settled = picked ?? (searches && !narrowed && !subjectBy ? steady(settledSubject(votes)) : null);
  // The reply may run for minutes, and the student may rename these subjects meanwhile: the final write reads them again.
  const pickedNow = liveSubjectName(db, picked);
  const settledNow = liveSubjectName(db, settled);
  const found = {
    ...gathered,
    hits: [
      ...gathered.hits,
      ...(kept ? [] : await attachedPassages(db, input.text, attachedIds, questionEmbed)),
    ],
  };
  const selected = searches || sourceIds.length > 0 || Boolean(planId) || Boolean(subject);
  // A file attached to this question is its own source: a photo that went with it, or a document whose passages did. A reply
  // that cites none of them is still not "general knowledge", so the line above it does not say nothing was found.
  const ownSource = thisTurnFile || found.hits.some((hit) => attachedIds.includes(hit.sourceId));

  // The passages of the message's own files are numbered first and the Library's after them. Continue keeps the numbers
  // the cut reply was written with.
  const ofFiles = (hit: PassageHit) => attachedIds.includes(hit.sourceId);
  const numbered = found.hits.map((hit, index) => ({ hit, number: kept?.numbers[index] ?? 0 }));
  const ordered = kept
    ? numbered
    : [...numbered.filter((item) => ofFiles(item.hit)), ...numbered.filter((item) => !ofFiles(item.hit))].map((item, index) => ({
        ...item,
        number: index + 1,
      }));
  const citations: ChatCitation[] = ordered.map(({ hit, number }) => ({
    label: hit.sectionPath || hit.locator.paragraph || `P${number}`,
    index: number,
    passageId: hit.id,
    sourceId: hit.sourceId,
    sectionPath: hit.sectionPath,
    locator: hit.locator,
  }));
  input.onPassages?.(passageLabels(citations));
  const passage = (cite: ChatCitation, index: number, name: string) => `[P${cite.index}] ${oneLine(name)}\n${ordered[index]?.hit.text ?? ""}`;
  // Each Library passage carries its file's name, and the block opens with how much of each file is in it: without them
  // the model takes two passages for the whole file, and one file's words for another's.
  const libraryHits = ordered.map((item) => item.hit).filter((hit) => !ofFiles(hit));
  const libraryTitle = db.prepare("SELECT title FROM sources WHERE id = ?").pluck();
  const libraryPassages = citations.flatMap((cite, index) =>
    ofFiles(ordered[index]!.hit) ? [] : [passage(cite, index, `${cite.label} (from "${String(libraryTitle.get(cite.sourceId) ?? "")}")`)],
  );
  const passageBlock =
    libraryPassages.length > 0
      ? dataBlock("passages", [filesRead(db, libraryHits, chatFiles), ...libraryPassages].join("\n\n"))
      : about.unclear.length > 0
        ? dataBlock("passages", `No passage is here: the name of the file in the question fits more than one file.\n${about.unclear.map((file) => `- "${oneLine(file.title)}"${file.subject ? `, in ${oneLine(file.subject)}` : ", in no subject"}`).join("\n")}`)
        : "";
  // The files the question carried, named, before it: what was read from each sits in <attached>, so "this" has a referent.
  const files = messageFiles(db, userMessageId);
  const fileName = new Map(files.flatMap((file) => (file.sourceId ? [[file.sourceId, file.name] as const] : [])));
  const fromFiles = [
    ...citations.flatMap((cite, index) =>
      ofFiles(ordered[index]!.hit) ? [passage(cite, index, fileName.has(cite.sourceId) ? `${fileName.get(cite.sourceId)}, ${cite.label}` : cite.label)] : [],
    ),
    ...files.flatMap((file) => (file.recognised ? [`Text read from ${oneLine(file.name)}:\n${file.recognised}`] : [])),
  ];
  const fileLines = files.map((file, index) => {
    const unread = file.kind === "document" && !citations.some((cite) => cite.sourceId === file.sourceId);
    return `${index + 1}. ${oneLine(file.name)} (${file.kind === "photo" ? "photo" : "document"})${unread ? ": no text could be read from it" : ""}`;
  });
  // The names are the files' own, from wherever they came, so they sit inside the data block with what was read from them.
  const attachedBlock = files.length
    ? dataBlock("attached", [`Files attached to this message:\n${fileLines.join("\n")}`, ...fromFiles].join("\n\n"))
    : "";
  // A subject Pyxis gave the chat is not the student's choice: the model must not hold the student to it.
  const subjectLine = subject
    ? `Subject: ${oneLine(subject)}.${
        named
          ? ` The student named ${askedSubject([named], asks) ? "it" : "a file of it"} in this message: when they name another subject, your tools put what they make there.`
          : subjectBy === "pyxis"
            ? " Pyxis chose it from the student's material, not the student: when the student names another subject, your tools put what they make there."
            : ""
      }`
    : "";
  const pinned = chatContext(db, chatId);
  const pinnedBlock = pinned
    ? `Pinned context: ${oneLine(pinned.title)}\n${dataBlock("pinned", pinned.body)}`
    : "Pinned context: none.";
  const profile = readProfile(db);
  const template = CHAT_TEMPLATE;
  const where = chatPrompt(db, planId, subject || null, Date.now());
  const drawer = await figureRunner(input.python);
  // The system prompt is the same for the whole chat. What changes from turn to turn is in the context block that opens
  // the message, which a tool's session gets only when it differs from the one it last received.
  const system = chatSystemPrompt();
  const cardsIn = cardsLanguage(db, planId ?? undefined, givenTexts(db, chatId, { message: filesText, about: onFiles, attached: attachments }, pinned?.body ?? ""));
  const header = `${contextBlock({
    language: where.language,
    cardsLanguage: cardsIn === where.language ? undefined : cardsIn,
    today: where.today,
    planLine: where.planLine,
    exam: where.exam,
    subject: subjectLine,
    profile: profileContext(db, planId, profile),
    followups: profile?.followups !== false,
    figures: drawer?.kinds ?? [],
  })}\n${pinnedBlock}`;
  const told = contextHash(header);
  const givenLine = gathered.given
    ? "The question goes back to a text the student gave earlier in this chat. That is the text it means, not a passage or a file of the Library."
    : "";
  const noPassages =
    !givenLine && selected && !input.allowGeneral && !thisTurnFile && files.length === 0 && citations.length === 0 && about.unclear.length === 0
      ? "No passage matches this question."
      : "";
  // What is new for this question goes last, after the parts that stay the same from turn to turn. Continue sends the
  // reply that was cut short with the question, so the model writes only what is missing.
  // A cut reply that holds the student's results goes back only to a tool cleared for them, as in `historyText`.
  const resume = input.resumeFrom?.text ?? "";
  const resumeBlockFor = (provider: string) =>
    !resume
      ? ""
      : input.resumeFrom?.results && !mayReceiveResults(provider)
        ? `\n\nYour earlier answer to this question was cut off. It used the student's own results, which are not shared with you, so it is not shown. Answer the question without them, and say you cannot see the results from here.`
        : `\n\nYour earlier answer to this question was cut off. It ends here:\n${resume}\n\nContinue from exactly where it stops. Do not repeat any of it.`;
  // What the student chose on the model's proposals since its last reply (`tools/proposals.ts`), as the lines a
  // conversation handed over gives them. The system prompt stays the same; this goes with the question.
  const lastReplyAt = db
    .prepare(`SELECT max(created_at) FROM messages WHERE chat_id = ? AND role = 'assistant' AND id != ?`)
    .pluck()
    .get(chatId, replacing?.assistantId ?? "") as number | null;
  const decided = Object.values(toolViews(db, chatId, decidedSince(db, chatId, lastReplyAt ?? 0)));
  const decisionsBlock = decided.length
    ? `Since your last answer, the student decided on proposals you made:\n${decided.map(toolNote).join("\n")}`
    : "";
  // A map or a quiz is still at work when its call returns, and the session keeps that text: how it ended is said here.
  const ended = Object.values(toolViews(db, chatId, endedSince(db, chatId, lastReplyAt ?? 0)));
  const endedBlock = ended.length
    ? `Since your last answer, work you started in the background ended. Mention it only when the question is about it:\n${ended.map(toolNote).join("\n")}`
    : "";
  const questionFor = (provider: string) =>
    `${[attachedBlock, passageBlock, noPassages, givenLine, decisionsBlock, endedBlock].filter(Boolean).join("\n\n")}\n\nQuestion:\n${input.text}${resumeBlockFor(provider)}`;
  const exclude = [userMessageId, replacing?.assistantId ?? ""];
  // The tool session the chat stored, when this turn can continue it. A session in step already holds the conversation,
  // so the message is the new question, with the context block when it changed. A session out of step (a turn on it
  // stopped, failed, was not kept, or another engine answered it) gets the full context block and what the student sees
  // since the last turn that was in step, and is in step again once this turn completes. A new session gets the context
  // block and the whole conversation instead.
  const session = currentSession(db, chatId);
  // A session goes on answering by the system prompt it was opened under, whatever system a resumed call gives (checked on
  // Claude Code, Codex and Antigravity). When the chat's system prompt is not the one the session has (an edit of the
  // template since), the session is out of step and this turn delivers the current instructions in the message, with a line
  // that they replace the earlier ones. A session opened before the hash was kept (null) is taken to hold the current one.
  const instructions = contextHash(system);
  const instructionsChanged = Boolean(session && session.instructions !== null && session.instructions !== instructions);
  const outOfStep = Boolean(session && (!session.inStep || instructionsChanged));
  const newQuestionFor = (provider: string) =>
    citations.length
      ? `New question. Its passages are numbered from P1 again; cite only these.\n\n${questionFor(provider).trimStart()}`
      : questionFor(provider).trimStart();
  // The follow-up depends on the tool that resumes the session, which an automatic choice can change inside
  // `generate()`: the size of the replay follows the tool's window. So it is built for the provider of each attempt, and
  // only when that attempt resumes. Whether the instructions travel in the message does not depend on whether the call
  // also sends the `system` field: a resumed session of a subscription tool keeps its first system prompt either way.
  const followUpFor = (provider: string) => {
    const newInstructions =
      instructionsChanged && keepsFirstSystemPrompt(provider)
        ? `<instructions>\n${system}\n</instructions>\nThese instructions replace any you were given before.\n\n`
        : "";
    // Only the stored session's own tool resumes it. An API or local provider that resumes is going on with the
    // conversation it holds in this process, which already has every turn it answered, so the stored session's replay
    // would repeat them.
    const replaying = outOfStep && session!.provider === provider;
    const replay = replaying
      ? historyText(db, chatId, exclude, handoverChars(provider), mayReceiveResults(provider), session!.syncedTo)
      : "";
    const withdrawn = replaying ? withdrawnNote(db, session!.id) : "";
    const replayBlock =
      replay || withdrawn
        ? `The conversation as the student sees it, since the last turn you completed. This, not anything you remember differently, is the conversation. A reply marked stopped was cut off, and the student saw only the text shown.\n${[replay, withdrawn].filter(Boolean).join("\n")}\n\n`
        : "";
    return `${newInstructions}${outOfStep || session?.told !== told ? `${header}\n\n` : ""}${replayBlock}${replacing && !resume ? ASKED_AGAIN : ""}${newQuestionFor(provider)}`;
  };
  // The conversation handed to a new session is sized to the window of the engine that answers, which an automatic choice
  // can change inside `generate()`. It is built only when a prompt is sent: a fresh start or a retry after a lost session.
  const promptFor = (provider: string) => {
    const earlier = historyText(db, chatId, exclude, handoverChars(provider), mayReceiveResults(provider));
    return `${header}\n\n${earlier ? `Earlier turns:\n${earlier}\n\n` : ""}${questionFor(provider)}`;
  };
  const beforeQuestion = messageBefore(db, chatId, userMessageId);
  const messageId = uuidv7(now + 2);
  // The engine answering, which differs from the selection when an automatic one was out and another took over.
  let answering: { provider: string; model: string; effort?: string } = selection;
  let streamed = resume;
  let keeper: ReplyKeeper | undefined;
  let result;
  // Pyxis's tools (src/core/tools). A call takes its place in the reply where the model made it: `raw` is the text this
  // attempt streamed, and each mark is an offset into it. A mark appears when the engine reports the call starting, or
  // when the call reaches Pyxis's server if the engine did not say so first; it shows the tool's working state until the
  // server stores the result, and goes if the call fails, since the model reads why and answers on.
  type Mark = { offset: number; tool: string; callId?: string; server?: boolean; resultId?: string };
  const marks: Mark[] = [];
  let raw = "";
  /** The reply with its tool blocks: the finished ones only (what is saved), or with the running ones (what is shown). */
  const withTools = (text: string, running: boolean) =>
    spliceToolBlocks(
      text,
      marks.flatMap((mark) =>
        mark.resultId
          ? [{ offset: mark.offset, body: mark.resultId }]
          : running
            ? [{ offset: mark.offset, body: `pending:${mark.tool}` }]
            : [],
      ),
    );
  const tell = () => {
    streamed = resume + withTools(raw, false);
    keeper?.changed();
    input.onDelta?.((resume + withTools(raw, true)).replace(/<followups>[\s\S]*$/, "").trim());
  };
  // A server that cannot start leaves the turn without tools, as on an engine that takes none.
  const access = await chatTools(chatId).catch(() => null);
  const tally: Record<string, number> = startingTally(db, chatId, resume);
  /** This turn's reply holds the student's results: read_progress ran, or the reply it continues had them. */
  const readResults = () => (tally.results ?? 0) > 0 || Boolean(input.resumeFrom?.results);
  /** A tool other than the stronger model was called, made something or not: the turn asked for an action. */
  let acted = false;
  /** The turn was about something other than the Library: an action, or a file it brought, read or not. */
  const aside = () => acted || about.unclear.length > 0 || attachedIds.length > 0 || thisTurnFile || (taken?.leftOut.length ?? 0) > 0;
  const asked = /\?["»”)]*\s*$/.test(input.text);
  // The subject is read again at each call, so a rename during the reply files under the current name.
  const subjectNow = liveSubjectName(db, subject || null);
  const place = () => ({ planId: planId ?? null, subject: (subject ? subjectNow() : settledNow()) ?? null });
  const toolTurn: Parameters<typeof armChatTools>[0] = {
    chatId,
    tally,
    kept: {},
    place,
    // A chat with nowhere to file goes to the likeliest subject, which the card and the reply name; the card's «Annulla»
    // is the way back. When the question or the tool's words name several subjects, or nothing points to one, the model
    // asks, naming the subjects in question. A subject Pyxis gave the chat gives way to one the student names in full,
    // as when they answer that question after Pyxis had already filed elsewhere. When the words are about a book that has
    // no subject (`looseMaterial`), any subject Pyxis could guess is another one's, the only one there is included: the
    // model asks, and in a subject the student chose the tool is told which files hold the material.
    fileIn: (words) => {
      if (about.unclear.length > 0) return { planId: null, subject: null, unclear: about.unclear };
      const subjects = db.prepare("SELECT name FROM subjects ORDER BY name COLLATE NOCASE").pluck().all() as string[];
      // The files this turn is about, as they are now: what is made reads them, and goes to their subject.
      const theirSubjects = sourceSubjects(db, onFiles);
      const title = db.prepare("SELECT title FROM sources WHERE id = ?").pluck();
      const turnFiles = onFiles.map((id) => ({ id, title: String(title.get(id) ?? "") }));
      const fromFiles = new Set(theirSubjects.values());
      const moved = movedNow();
      const guess = (): FilePlace => {
        const here = place();
        if (here.planId || (subject && subjectBy !== "pyxis")) return here;
        if (subject) {
          const asked = askedSubject(subjects, asks);
          return asked && asked.toLocaleLowerCase() !== (here.subject ?? subject).toLocaleLowerCase()
            ? { planId: null, subject: asked, guessed: "asked" }
            : moved && moved.toLocaleLowerCase() !== (here.subject ?? subject).toLocaleLowerCase()
              ? { planId: null, subject: moved, guessed: "passages", moved: true }
              : here;
        }
        const ofFiles = fromFiles.size === 1 ? [...fromFiles][0]! : null;
        const guess: SubjectGuess = ofFiles && !askedSubject(subjects, asks) ? { subject: ofFiles, by: "passages" } : guessSubject(subjects, votes, [asks, ...words]);
        if (guess.subject === null) return { planId: null, subject: null, candidates: guess.candidates };
        // The subject this turn's search settled on, reached by the passages alone, is where the chat already files.
        if (settled && guess.subject === settled && (guess.by === "passages" || guess.by === "only")) return here;
        return { planId: null, subject: guess.subject, guessed: guess.by };
      };
      const filed = guess();
      const theirs =
        Boolean(filed.planId) ||
        filed.guessed === "asked" ||
        (Boolean(subject) && (subjectBy !== "pyxis" || Boolean(askedSubject(subjects, asks))));
      const loose =
        turnFiles.length > 0
          ? turnFiles.filter((file) => !theirSubjects.get(file.id))
          : looseMaterial(db, filed, input.text, words, theirs ? [] : votes);
      if (turnFiles.length > 0) filed.files = turnFiles;
      if (loose.length === 0) return filed;
      return theirs ? { ...filed, loose } : { planId: null, subject: null, candidates: subjects, loose };
    },
    engine: () => ({ provider: answering.provider, model: answering.model }),
    // The student's results go only to a tool on this computer, or one whose notice naming them the student confirmed.
    results: () => mayReceiveResults(answering.provider),
    // A tool's own model call (the stronger model) stops with the turn, runs on the turn's runner and counts with its reply.
    call: () => ({
      signal: input.signal,
      run: input.run,
      usage: { chatId, messageId, kind: "chat" },
      language: where.language,
    }),
    started: (tool) => {
      if (tool !== SOLVER_TOOL) acted = true;
      let mark = marks.find((entry) => entry.tool === tool && !entry.server && entry.callId !== undefined);
      if (mark) mark.server = true;
      else {
        mark = { offset: raw.length, tool, server: true };
        marks.push(mark);
      }
      tell();
      return mark;
    },
    finished: (call, shown) => {
      const mark = call as Mark;
      const view = shown ? toolViews(db, chatId, [shown.resultId])[shown.resultId] : undefined;
      // A call that added to a result an earlier call of this reply shows gives its place up to that one.
      const shownAlready = view && marks.some((entry) => entry !== mark && entry.resultId === view.id);
      if (view) input.onTool?.(view);
      if (view && !shownAlready) mark.resultId = view.id;
      else if (marks.includes(mark)) marks.splice(marks.indexOf(mark), 1);
      tell();
    },
  };
  let disarm = () => undefined as void;
  /** Every engine this turn ran on or planned to: the selection, and each one a fallback moved to. */
  const tried = new Set<string>([selection.provider]);
  // A stored session that began without Pyxis's tools is not resumed when the tools would attach now: a new session starts
  // with the whole conversation. Checked on agy 1.5.17 with gemini-3.8-flash: such a session never used the tools (the
  // server was listed, and the model said it had no such tool and wrote the cards as text). Codex took them in four runs of
  // five and wrote text in the fifth; Claude Code took them in four of four. This happens once for each chat opened before
  // the tools. A tool that refused them is not offered them again while core runs (`toolsAttach`), so its sessions resume. A session that began with them takes a new address and token after a restart
  // on all three.
  const withoutTools = (stored: NonNullable<typeof session>) =>
    !stored.tools && access !== null && toolsAttach(stored.provider);
  // Fitting a saved photo can take seconds, so it runs in the extract worker. A photo left out is reported, not dropped silently.
  const saved =
    input.workspace && engineSeesImages(selection)
      ? await savedImages(db, input.workspace, chatId, input.signal)
      : null;
  const skippedImages = saved?.skipped.length ? { skippedImages: saved.skipped } : {};
  /** All that saving the reply as it is now takes, besides its text. */
  const stoppedAs = (error: string | null): StoppedReply => ({
    messageId,
    provider: answering.provider,
    model: answering.model,
    selected,
    attached: ownSource,
    widened: widened || Boolean(input.resumeFrom?.widened),
    within,
    searched,
    template,
    citations,
    stopped: true,
    error,
    results: readResults(),
    aside: aside(),
    asked,
    replacing: Boolean(replacing && !input.resumeFrom),
    now,
  });
  /** What arrived, saved as a reply that stopped early: marked stopped, or with the failure, and offering Continue. */
  const stopReply = (
    text: string,
    error: string | null,
    drawn?: { markdown: string; figures: Record<string, string> },
    /** The model finished the reply before it was stopped (while its figures were drawn). */
    completed = false,
  ) => {
    const reply = { ...finishReply(db, chatId, text, stoppedAs(error), drawn, input.resumeFrom?.figures), ...skippedImages };
    // A stopped reply that the model completed and that stays on screen (not a regenerated replacement, which is
    // dropped) is what the student sees, and its session holds it whole.
    if (completed && !(replacing && !input.resumeFrom)) keepSession(db, chatId, answering.provider, messageId);
    return reply;
  };
  const arrived = () => streamed.trim() !== "" && streamed !== resume;
  unfinished.set(chatId, () => {
    requireTutorAvailable(db);
    return arrived() ? stopReply(streamed, null) : null;
  });
  const writing = keepReply(db, chatId, (): KeptReply | null =>
    arrived()
      ? { text: streamed, meta: { ...stoppedAs(null), within: within && [...within] }, carried: input.resumeFrom?.figures }
      : null,
  );
  keeper = writing;
  forgetting.set(chatId, () => {
    writing.stop();
    forgetUnfinished(db, chatId);
  });
  // From here no open session of the chat can be trusted to hold the conversation until one completes this turn.
  markOutOfStep(db, chatId);
  // A photo read as text for a planned text-only tool still goes as a picture to the tool that answers, if that one reads
  // images (an automatic choice that fell back to it). It is decided for each attempt, as the prompt is. A pinned chat, and a
  // photo turn on a local model, have no fallback.
  const fallbackCopies =
    !reads
      ? images.flatMap((image) => (image.copy ? [{ type: "image" as const, mediaType: image.mediaType, data: image.copy }] : []))
      : [];
  try {
    // From here until the engine is done, the chat's token may act, and only on this chat (tools/server.ts).
    if (access) disarm = armChatTools(toolTurn);
    result = await generate({
      prompt: "",
      promptFor,
      followUpFor,
      system,
      // A turn that holds a photo on a local model stays on this computer: the photo, the text read from it and the
      // conversation would all reach a cloud tool in a fallback. Without `chosenFor` the choice has no fallback, as a
      // pinned one has none, and a failure of the local model ends the turn with its own error.
      selection: photosHere && selection.provider === LOCAL_PROVIDER ? { ...selection, chosenFor: undefined } : selection,
      ...(fallbackCopies.length
        ? { attachmentsFor: (answering) => (engineSeesImages(answering) ? fallbackCopies : undefined) }
        : {}),
      attachments: saved
        ? saved.images
        : images
              .filter((image) => image.data)
              .map((image) => ({
                type: "image" as const,
                mediaType: image.mediaType,
                data: image.data,
              })),
      signal: input.signal,
      run: input.run,
      conversation: {
        key: chatId,
        followUp: "",
        session: session && !withoutTools(session) ? { provider: session.provider, id: session.sessionId, cwd: session.cwd } : null,
        // A tool keeps what it was sent, a turn the student stops too, so the session is stored when the turn begins.
        onSession: (sessionId, provider, cwd, tools) => {
          const open = currentSession(db, chatId);
          if (open?.provider === provider && open.sessionId === sessionId) return;
          recordSession(db, chatId, open, { provider, sessionId, cwd, model: answering.model, effort: answering.effort ?? null, told: "", instructions, chars: 0, now: Date.now(), finished: false, syncedTo: beforeQuestion, tools }, "gone");
        },
      },
      cache: true,
      usage: { chatId, messageId, kind: "chat" },
      onEngine: (engine) => {
        answering = engine;
        tried.add(engine.provider);
      },
      onDelta: (text) => {
        requireTutorAvailable(db);
        raw = text;
        tell();
      },
      tools: access ? {
        ...access,
        onTool: (event) => {
          if (event.phase === "start") {
            // The server may have heard the call first; otherwise this is where it shows its working state.
            const early = marks.find((mark) => mark.tool === event.tool && mark.server && mark.callId === undefined);
            if (early) early.callId = event.id;
            else marks.push({ offset: raw.length, tool: event.tool, callId: event.id });
          } else {
            // A call that ended without reaching Pyxis's server failed on the way: its place goes.
            const mark = marks.find((entry) => entry.callId === event.id);
            if (mark && !mark.server) marks.splice(marks.indexOf(mark), 1);
          }
          tell();
        },
      } : undefined,
    });
    // The turn's session is stored for the next one. A turn that did not continue it (another tool answered, or the
    // tool started a new session) ends it and opens the new one.
    if (result.sessionId && result.cwd) {
      const open = currentSession(db, chatId);
      recordSession(
        db,
        chatId,
        open,
        {
          provider: result.provider,
          sessionId: result.sessionId,
          cwd: result.cwd,
          model: result.model,
          effort: answering.effort ?? null,
          told,
          instructions,
          chars: (result.continued ? followUpFor(result.provider) : promptFor(result.provider)).length + result.text.length,
          now: Date.now(),
          finished: true,
          tools: result.tools,
          syncedTo: beforeQuestion,
        },
        "gone",
      );
    }
    // The engine ended the stream without finishing the answer: out of room, or no final event. That is a failure
    // mid-answer like a dropped connection, so the catch below keeps what arrived marked cut off with Continue, saves
    // nothing when nothing arrived, and leaves the earlier reply in place when an answer is regenerated.
    if (result.finishReason === "length" || result.finishReason === "error") {
      if (streamed === resume && result.text.trim() !== "") streamed = resume + result.text;
      throw new IpcError("stream-truncated", "engines.errors.stream-truncated");
    }
  } catch (err) {
    requireTutorAvailable(db);
    const aborted =
      isAbort(err) || (err instanceof Error && err.name === "AbortError");
    // What arrived is kept when the student stops, and when the engine fails mid-answer (a dropped connection, a usage
    // limit), as a reply marked with the failure that offers Continue. A regenerated reply that fails keeps the earlier
    // one instead, and a Continue that added nothing leaves the reply as it was.
    if (arrived() && (aborted || !replacing || resume))
      return stopReply(streamed, aborted ? null : toIpcError(err).messageKey);
    throw err;
  } finally {
    disarm();
    // Antigravity keeps the server's headers, the token included, in its conversation store on disk. A turn that tried it
    // (planned on it, moved to it, or answered by it, even when another tool answered after it failed) ends that token,
    // and the chat's next turn gets a new one. agy keeps no process between questions, so nothing is restarted for it.
    // Claude Code and Codex write no token to disk (checked in their session files).
    if (tried.has("antigravity") || result?.provider === "antigravity") revokeChatTools(chatId);
  }
  // The reply with each finished tool call in its place. With tools the streamed text is the whole reply, since a CLI's
  // final text can be only what it wrote after the last call; text the model wrote as a tool block never counts as one.
  // A reply that made something keeps it even when the model also answered NOT_COVERED: the student asked, the cards are in
  // the deck, and the reply is where they can be undone. Only the sentinel's own lines go.
  const replyText = marks.some((mark) => mark.resultId)
    ? withTools(raw.trim() ? raw : result.text, false).replace(/^[ \t]*NOT_COVERED[ \t]*(?:\n|$)/gm, "")
    : spliceToolBlocks(result.text, []);
  // The prompts no longer ask for it, but a model or an older prompt can still answer NOT_COVERED: nothing is stored.
  if (!resume && replyText.trim().startsWith("NOT_COVERED")) {
    return { chatId, covered: false, message: null };
  }
  // Core may end while the figures are drawn, so what is kept for that is now the whole answer. An engine can also give it
  // at the end without having streamed any of it.
  streamed = resume + replyText;
  writing.changed();
  const parsed = splitFollowups(resume + replyText);
  if (profile?.followups === false) parsed.followups = [];
  // A figure that fails is left out. The math check runs after the reply is saved (startChecks), on the final text.
  // The figures are drawn together and each is told as it is drawn (`onFigure`), so the page shows it in its place without
  // waiting for the others. Stop pressed meanwhile: the whole answer is already read, so it is kept as a stopped reply
  // with the figures that were drawn before the stop, and the ones still in progress are left out. The chat stays.
  let drawn;
  try {
    drawn = await drawFigures(parsed.body, {
      python: drawer?.run ?? noSandbox,
      kinds: drawer?.kinds ?? [],
      // The fix call is counted with this chat's tokens and stops with the turn.
      fix: figureFixer({ selection, run: input.run, signal: input.signal, usage: { chatId, messageId, kind: "chat" } }),
      signal: input.signal,
      // A continued reply keeps the pictures its figures already had, drawn again by nobody.
      known: input.resumeFrom?.figures,
      onFigure: input.onFigure,
      // An answer's figures also come in the dark theme's picture.
      dark: true,
    });
  } catch (err) {
    requireTutorAvailable(db);
    if (isAbort(err) || (err instanceof Error && err.name === "AbortError"))
      return stopReply(resume + replyText, null, undefined, true);
    throw err;
  }
  if (drawn.stopped) {
    requireTutorAvailable(db);
    return stopReply(resume + replyText, null, drawn, true);
  }
  parsed.body = drawn.markdown;
  const figures = Object.keys(drawn.figures).length ? drawn.figures : undefined;

  // The reply is saved once its figures are drawn. Its math check runs afterwards (startChecks), so it does not hold the turn.
  requireTutorAvailable(db);
  const reply = saveReply(db, chatId, parsed, {
    messageId,
    provider: result.provider,
    model: result.model,
    selected,
    attached: ownSource,
    widened: widened || Boolean(input.resumeFrom?.widened),
    within,
    searched,
    template,
    citations,
    stopped: false,
    error: null,
    figures,
    results: readResults(),
    aside: aside(),
    asked,
    replacing: Boolean(replacing && !input.resumeFrom),
    now,
  });
  keepSession(db, chatId, result.provider, messageId);
  // The subject Pyxis picked is kept only with a whole reply, and only if nobody set one while it was written: a failed
  // or stopped turn leaves the chat as it was. A subject the search only settled on is kept when a tool made something
  // there, so the chat is where its cards, map or quiz are. So is a subject a tool guessed, when what the reply made went
  // to that one subject: material it made in two subjects names neither.
  const made = marks.flatMap((mark) => (mark.resultId ? [mark.resultId] : []));
  const guessedIn = guessedSubjects(db, chatId, made);
  // What the tools filed outside the search's subject (the subject the student named, say) counts before the search.
  const filedIn = guessedIn.length > 0 ? (guessedIn.length === 1 ? guessedIn[0]! : null) : settledNow();
  // The search's pick is dropped when the reply cites only other subjects' files: a word the question shares with this
  // subject's files brought them, and the answer did not use them.
  const citedNow = lastCitedSubjects(db, chatId, "");
  const pick = pickedNow();
  const pickedAndUsed = pick && (citedNow.length === 0 || citedNow.includes(pick)) ? pick : null;
  // The subject the question named in full comes before the search's pick: it is the student's word.
  const pyxisSubject = guessedIn.length > 0 ? filedIn : (namedNow() ?? pickedAndUsed ?? (filedIn && made.length > 0 ? filedIn : null));
  if (pyxisSubject) {
    const scopeNow = readScope(db, chatId);
    // A subject Pyxis chose moves with what the student asked to make in another one.
    if ((!scopeNow.subjectBy && !chatSubject(db, chatId)) || scopeNow.subjectBy === "pyxis")
      db.prepare(`UPDATE chats SET subject = ?, scope_json = ? WHERE id = ?`).run(
        pyxisSubject,
        scopeJson({ ...scopeNow, subjectBy: "pyxis" }),
        chatId,
      );
  }
  // The check is a short extraction, not part of a stronger answer, so it runs on the cheapest ready tool (`checkSelection`).
  // It is a model call of its own that the tool does not save where it can skip that, so it runs only for an answer that
  // states maths and has no check blocks of its own (the template asks for them inline). The engine is looked up only when
  // a check is needed: with none assigned at this moment the saved reply is returned as it is.
  let checking = false;
  if (needsSolverChecks(parsed.body)) {
    try {
      startChecks(db, { chatId, messageId, body: parsed.body }, { selection: checkSelection(db), run: input.run });
      checking = true;
    } catch (err) {
      if (!(err instanceof IpcError && err.code === "engine-missing")) throw err;
    }
  }
  return { ...reply, message: { ...reply.message!, checking }, ...skippedImages };
}

/** A reply that stopped early: what arrived is kept, marked stopped or with the failure, and offers Continue. */
function finishReply(
  db: Database.Database,
  chatId: string,
  text: string,
  meta: StoppedReply,
  /** The text with the figures that were drawn before the stop and their pictures, when the stop came while they were. */
  drawn?: { markdown: string; figures: Record<string, string> },
  /** The pictures a continued reply had saved: its figure blocks that have one stay, with their pictures. */
  carried?: Record<string, string>,
): AskResult {
  if (drawn)
    return saveReply(
      db,
      chatId,
      { body: drawn.markdown, followups: [] },
      { ...meta, ...(Object.keys(drawn.figures).length ? { figures: drawn.figures } : {}) },
    );
  const parsed = splitFollowups(text);
  // A reply stopped while it was written has nothing drawn of its own, so its figure blocks go. A continued one keeps the
  // blocks that already had a picture, with it, as the reply it continues did.
  const figures: Record<string, string> = {};
  parsed.body = mapFigureBlocks(parsed.body, (figure) => {
    const key = figure ? figureKey(figure.code, figure.figureKind) : "";
    const image = carried?.[key];
    if (!image) return "";
    figures[key] = image;
    // The picture for the dark theme goes with it, when it had one.
    const dark = carried?.[darkFigureKey(key)];
    if (dark) figures[darkFigureKey(key)] = dark;
    return null;
  });
  return saveReply(db, chatId, { body: parsed.body, followups: [] }, { ...meta, ...(Object.keys(figures).length ? { figures } : {}) });
}

type SavedReply = {
  messageId: string;
  provider: string;
  model: string;
  selected: boolean;
  attached: boolean;
  /** The passages came from outside the chat's subject (see replyGrounding). */
  widened: boolean;
  /**
   * The files of the chat's subject and its attachments, null for a chat without a subject. A reply that cites a file
   * outside them is wider even when the search itself did not have to widen (a file picked by hand in an older chat).
   */
  within?: ReadonlySet<string> | null;
  /** What the search did, kept with a reply that ends up citing nothing (see `ChatMessageView.searched`). */
  searched?: SearchNote;
  template: string;
  citations: ChatCitation[];
  stopped: boolean;
  error: string | null;
  figures?: Record<string, string>;
  /** The reply's turn read the student's results (`read_progress`): see `messages.results`. */
  results?: boolean;
  /** The turn called a tool other than the stronger model, or brought a file (see replyGrounding). */
  aside?: boolean;
  /** The student's message is a question: it ends with a question mark (see `asksBack`). */
  asked?: boolean;
  /**
   * It answers a question again (`regenerateTurn`), which keeps it only if it is not stopped: the older proposals it
   * would close stay open until then.
   */
  replacing?: boolean;
  now: number;
};

type StoppedReply = Omit<SavedReply, "figures">;

/**
 * Stores an assistant reply with the passages it cites, and returns its view. A stopped reply also records every passage
 * it was given, cited or not, so Continue can answer from the same ones in the same numbering.
 */
function saveReply(
  db: Database.Database,
  chatId: string,
  parsed: { body: string; followups: string[] },
  meta: SavedReply,
): AskResult {
  requireChat(db, chatId);
  const { messageId } = meta;
  const stored = `${parsed.body}${
    parsed.followups.length > 0
      ? `\n<followups>\n${parsed.followups.join("\n")}\n</followups>`
      : ""
  }`;
  const used = new Set(
    [...splitCitationGroups(parsed.body).matchAll(/\[P(\d+)\]/g)].map((match) =>
      Number(match[1]),
    ),
  );
  const linked = meta.citations.filter((cite) => used.has(cite.index));
  const { within } = meta;
  const grounding = replyGrounding({
    selected: meta.selected,
    cited: linked.length,
    attached: meta.attached,
    widened: meta.widened || (within != null && linked.some((cite) => !within.has(cite.sourceId))),
    aside: meta.aside || (!meta.asked && asksBack(parsed.body)),
  });
  // A finished reply from general knowledge records what the search did, in the column a stopped reply keeps its passages in.
  const note = !meta.stopped && grounding === "general" ? meta.searched : undefined;
  db.prepare(
    `INSERT INTO messages
      (id, chat_id, role, body, engine_provider, model_id, model_source, prompt_template, prompt_version, grounding,
       stopped, error, passages_json, figures_json, results, created_at)
     VALUES (?, ?, 'assistant', ?, ?, ?, 'reported', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    messageId,
    chatId,
    stored,
    meta.provider,
    meta.model,
    meta.template,
    // Stored with each assistant message: the template ID and its own version.
    promptProvenance(CHAT_TEMPLATE).version,
    storedGrounding(grounding),
    meta.stopped ? 1 : 0,
    meta.error,
    meta.stopped
      ? JSON.stringify(
          meta.citations.map((cite): KeptPassage => ({ passageId: cite.passageId, index: cite.index })),
        )
      : note
        ? JSON.stringify(note)
        : null,
    meta.figures ? JSON.stringify(meta.figures) : null,
    meta.results ? 1 : 0,
    meta.now + 1,
  );
  const link = db.prepare(
    `INSERT INTO message_passages (message_id, passage_id, label) VALUES (?, ?, ?)`,
  );
  for (const cite of linked)
    link.run(messageId, cite.passageId, `P${cite.index}`);
  // What the reply's tool calls did is now the reply's, so the chat shows it when read again.
  linkToolResults(db, chatId, messageId, toolBlockIds(parsed.body), { expire: !meta.replacing });
  return {
    chatId,
    covered: true,
    message: {
      id: messageId,
      role: "assistant",
      body: parsed.body,
      modelId: meta.model || null,
      provider: meta.provider || null,
      grounding,
      followups: parsed.followups,
      citations: describeCitations(db, linked),
      reaction: null,
      stopped: meta.stopped,
      error: meta.error,
      checks: splitChecks(parsed.body).checks,
      checking: false,
      ...(note ? { searched: note } : {}),
      ...(meta.results ? { results: true as const } : {}),
      ...(meta.figures ? { figures: meta.figures } : {}),
      ...toolsOf(db, chatId, parsed.body),
    },
  };
}

/**
 * Answers the chat's last question again, replacing the reply that ends the chat once the new one is saved. With
 * `resume` it continues a reply that was cut short instead: the new reply is that text plus what the model adds.
 */
export async function regenerateTurn(
  db: Database.Database,
  input: Omit<AskInput, "text" | "resumeFrom"> & { chatId: string; resume?: boolean },
): Promise<AskResult> {
  const { resume, ...rest } = input;
  requireIdle(input.chatId);
  const last = db
    .prepare(
      `SELECT id, role, body, stopped, passages_json, figures_json, grounding, prompt_template, results FROM messages
       WHERE chat_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(input.chatId) as
    | {
        id: string;
        role: string;
        body: string;
        stopped: number;
        passages_json: string | null;
        figures_json: string | null;
        grounding: string | null;
        prompt_template: string | null;
        results: number;
      }
    | undefined;
  const user = db
    .prepare(
      `SELECT id, body FROM messages WHERE chat_id = ? AND role = 'user' ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    )
    .get(input.chatId) as { id: string; body: string } | undefined;
  if (!user) throw new Error("chat-missing");
  if (resume && !(last?.role === "assistant" && last.stopped === 1))
    throw new IpcError("nothing-to-continue", "errors.internal");
  // The reply being replaced drops its math check.
  if (last?.role === "assistant") cancelChecks(input.chatId, last.id);
  const resumeFrom =
    resume && last
      ? {
          text: splitFollowups(splitChecks(last.body).body).body,
          passages: last.passages_json ? (JSON.parse(last.passages_json) as KeptPassage[]) : null,
          widened: last.grounding === "mixed",
          ...(last.figures_json ? { figures: figureImages(JSON.parse(last.figures_json)) } : {}),
          ...(last.results ? { results: true } : {}),
        }
      : undefined;
  // An answer given again replaces the earlier one with what its tools did: the cards it created leave the deck before the
  // new answer runs, so the new answer's cards are not taken for duplicates of them. A Continue keeps the reply.
  // A sub-call to the stronger model made nothing: it goes with the earlier answer, and never names the new one's model.
  const replaced = last?.role === "assistant" && !resumeFrom ? madeResultIds(db, input.chatId, toolBlockIds(last.body)) : [];
  // A crash while the new answer is written must still give the earlier one its cards back, so they leave together with the
  // record of it.
  const again = db.transaction((): AnsweredAgain => {
    const value = {
      questionId: user.id,
      earlier: last?.role === "assistant" ? last.id : null,
      continued: Boolean(resumeFrom),
      replaced,
      taken: takeBackToolResults(db, input.chatId, replaced),
    };
    keepAnsweringAgain(db, input.chatId, value);
    return value;
  })();
  forgetting.set(input.chatId, () => forgetUnfinished(db, input.chatId));
  settling.set(input.chatId, (result) => {
    if (result) settleAgain(db, input.chatId, again, result);
    else keepEarlier(db, input.chatId, again);
  });
  try {
    const result = await askTurn(
      db,
      { ...rest, text: user.body, resumeFrom },
      last?.role === "assistant"
        ? { assistantId: last.id, userId: user.id }
        : undefined,
    ).catch((err: unknown) => {
      keepEarlier(db, input.chatId, again);
      throw err;
    });
    if (!settleAgain(db, input.chatId, again, result)) throw new DOMException("Aborted", "AbortError");
    return result;
  } finally {
    settling.delete(input.chatId);
    forgetting.get(input.chatId)?.();
    forgetting.delete(input.chatId);
  }
}

/** A question being answered again, or a cut reply being continued: what its end needs to know of the earlier reply. */
type AnsweredAgain = {
  questionId: string;
  /** The reply that ends the chat, which the new one replaces. Null when the question had none. */
  earlier: string | null;
  /** The new reply goes on from the earlier one, which was cut short. */
  continued: boolean;
  /** What the earlier answer's tools made, and which of it was taken back before the new answer ran. */
  replaced: string[];
  taken: string[];
};

/**
 * The earlier answer stays on screen, because the new one failed or was stopped. The tool's session was told this
 * question is answered again and the earlier answer discarded, so it holds the conversation only up to the message before
 * that question's earlier replies, and the next message replays the question and the answer the student sees. Its cards
 * come back, and whatever the discarded answer's tools made goes.
 */
function keepEarlier(db: Database.Database, chatId: string, again: AnsweredAgain): void {
  if (again.earlier && !again.continued) rewindSession(db, chatId, again.questionId);
  restoreToolResults(db, chatId, again.taken);
  dropStrayToolResults(db, chatId);
}

/** Puts the new reply in the earlier one's place. False when the earlier one stays, because the new one was stopped. */
function settleAgain(db: Database.Database, chatId: string, again: AnsweredAgain, result: AskResult): boolean {
  const { earlier, continued, replaced } = again;
  // A continued reply stopped again is still longer than before, so it replaces the earlier one like a finished reply.
  if (result.message?.stopped && earlier && !continued) {
    db.prepare("DELETE FROM messages WHERE id = ? AND chat_id = ?").run(result.message.id, chatId);
    keepEarlier(db, chatId, again);
    return false;
  }
  // A regenerate that ends with no reply (NOT_COVERED) keeps the earlier answer on screen too.
  if (!result.message) keepEarlier(db, chatId, again);
  if (result.message && earlier) {
    // The new answer stays: a proposal in it now closes the older ones still waiting, as a new reply's does.
    expireOlderProposals(db, chatId, toolBlockIds(result.message.body));
    // A Continue keeps the reply, so the answers the student gave to its practice questions stay with it.
    if (continued) carryAnswers(db, earlier, result.message.id, result.message.body);
    db.prepare(`DELETE FROM messages WHERE id = ? AND chat_id = ?`).run(earlier, chatId);
    // The earlier answer's cards stay out of the deck. When the new answer made none, the line that says so, with
    // «Ripristina», heads the new answer, so the student can still bring them back. Otherwise the new answer's own result
    // stands in its place, and the earlier record goes with the earlier answer.
    // A proposal the student decided on was their own act, so its line heads the new answer in any case; one still
    // pending was withdrawn with the earlier answer and goes with it.
    const noBlocks = madeResultIds(db, chatId, toolBlockIds(result.message.body)).length === 0;
    const carried = replaced.filter((id) => decidedProposal(db, chatId, id) || (noBlocks && !proposalRow(db, chatId, id)));
    if (carried.length > 0) {
      const lead = carried.map((id) => `\`\`\`pyxis-tool\n${id}\n\`\`\`\n\n`).join("");
      db.prepare(`UPDATE messages SET body = ? || body WHERE id = ? AND chat_id = ?`).run(lead, result.message.id, chatId);
      // Only moved to the new answer: a decision the student made never closes another card.
      linkToolResults(db, chatId, result.message.id, carried, { expire: false });
      const body = `${lead}${result.message.body}`;
      result.message = { ...result.message, body, ...toolsOf(db, chatId, body) };
    }
    dropStrayToolResults(db, chatId);
  }
  return true;
}

export function rateMessage(
  db: Database.Database,
  messageId: string,
  reaction: "up" | "down",
): "up" | "down" | null {
  const row = db
    .prepare(`SELECT reaction FROM messages WHERE id = ?`)
    .get(messageId) as { reaction: string | null } | undefined;
  if (!row) throw new Error("message-missing");
  const next = row.reaction === reaction ? null : reaction;
  db.prepare(`UPDATE messages SET reaction = ? WHERE id = ?`).run(
    next,
    messageId,
  );
  return next;
}

export function renameChat(
  db: Database.Database,
  chatId: string,
  title: string,
) {
  const trimmed = title.trim();
  if (!trimmed) throw new Error("chat-title");
  // A rename is not activity: the chat keeps its place in the list, which is ordered by the last message.
  const info = db
    .prepare(`UPDATE chats SET title = ? WHERE id = ?`)
    .run(trimmed, chatId);
  if (info.changes === 0) throw new Error("chat-missing");
}

/** A chat's title, undefined for a chat that does not exist. The lists leave out a chat with no message, so the open chat reads it here. */
export function chatTitle(db: Database.Database, chatId: string): string | null | undefined {
  const row = db.prepare(`SELECT title FROM chats WHERE id = ?`).get(chatId) as { title: string | null } | undefined;
  return row ? row.title : undefined;
}

/**
 * Deletes a chat for good: its messages and citations, the hidden documents it attached (unless another chat, a plan or
 * anything built from them still uses one, or the student promoted it to the library), and the photo and document
 * files nothing else names. The rows go in one transaction; the files are removed after it commits.
 */
export function deleteChat(db: Database.Database, workspace: string, chatId: string) {
  cancelChecks(chatId);
  forgetWithdrawn(db, chatId);
  const hashes = db.transaction(() => {
    const mine = readScope(db, chatId).ids;
    const shared = chatListedSources(db, chatId);
    const photos = db
      .prepare(`SELECT a.blob_sha AS sha FROM attachments a JOIN messages m ON m.id = a.message_id WHERE m.chat_id = ?`)
      .all(chatId) as Array<{ sha: string }>;
    // A hidden document this chat cited but no longer lists (a scope an older turn overwrote), read before the delete
    // removes the citations. `deleteHiddenSources` still keeps it if any other chat, plan or study row uses it.
    const cited = (
      db
        .prepare(
          `SELECT DISTINCT p.source_id AS id FROM message_passages mp
           JOIN messages m ON m.id = mp.message_id
           JOIN passages p ON p.id = mp.passage_id
           JOIN sources s ON s.id = p.source_id
           WHERE m.chat_id = ? AND s.library = 0`,
        )
        .all(chatId) as Array<{ id: string }>
    ).map((row) => row.id);
    const info = db.prepare(`DELETE FROM chats WHERE id = ?`).run(chatId);
    if (info.changes === 0) throw new Error("chat-missing");
    return [
      ...photos.map((row) => row.sha),
      ...deleteHiddenSources(
        db,
        [...new Set([...mine, ...cited])].filter((id) => !shared.has(id)),
      ),
    ];
  })();
  removeUnreferencedBlobs(db, workspace, hashes);
  // Debug mode's log of the chat goes with it, on every path that deletes it (a failed first question too).
  void removeChatLog(chatId).catch(() => undefined);
}

/** A chat with a message. One that was only opened (seeded by "Chiedi") is not part of any list until its first message. */
const CHAT_HAS_MESSAGE = `EXISTS (SELECT 1 FROM messages WHERE messages.chat_id = chats.id)`;

export function listChats(db: Database.Database) {
  const rows = db
    .prepare(`SELECT id, title, subject, updated_at FROM chats WHERE ${CHAT_HAS_MESSAGE} ORDER BY updated_at DESC`)
    .all() as Array<{ id: string; title: string | null; subject: string | null; updated_at: number }>;
  // Chats named before titles were written as plain text still hold the TeX of a selection.
  return rows.map((row) => ({ ...row, title: row.title?.includes("$") ? plainTitle(row.title, 200) : row.title }));
}

/**
 * Removes a chat that was opened and never sent (one seeded by "Chiedi") when the student leaves it. It stays when it has a
 * message, when a turn is running on it, when a file is attached in its composer (read or not) and when the window says
 * its composer holds text.
 */
export function removeEmptyChat(db: Database.Database, workspace: string, chatId: string, kept: { draft?: boolean } = {}): boolean {
  if (kept.draft || generating.has(chatId)) return false;
  if (!db.prepare(`SELECT 1 FROM chats WHERE id = ?`).get(chatId)) return false;
  if (db.prepare(`SELECT 1 FROM messages WHERE chat_id = ?`).get(chatId)) return false;
  if (db.prepare(`SELECT 1 FROM held_files WHERE draft = ?`).get(chatId)) return false;
  deleteChat(db, workspace, chatId);
  return true;
}

/** At start no composer is open, so every chat with no message and no held file goes. Run after the held files are swept. */
export function removeEmptyChats(db: Database.Database, workspace: string): number {
  const ids = db.prepare(`SELECT id FROM chats WHERE NOT ${CHAT_HAS_MESSAGE}`).pluck().all() as string[];
  return ids.filter((id) => removeEmptyChat(db, workspace, id)).length;
}

export function heldSources(
  db: Database.Database,
  chatId: string,
): Array<{ id: string; title: string }> {
  const ids = chatScope(db, chatId);
  if (ids.length === 0) return [];
  return db
    .prepare(
      `SELECT id, title FROM sources WHERE library = 0 AND id IN (${ids.map(() => "?").join(", ")})`,
    )
    .all(...ids) as Array<{ id: string; title: string }>;
}

export function chatSubject(
  db: Database.Database,
  chatId: string,
): string | null {
  const row = db
    .prepare(`SELECT subject FROM chats WHERE id = ?`)
    .get(chatId) as { subject: string | null } | undefined;
  return liveSubject(db, row?.subject);
}

/** The note of a finished reply from general knowledge, which a stopped reply's list of passages is not. */
function searchNote(stored: string | null): { searched?: SearchNote } {
  if (!stored) return {};
  try {
    const value = JSON.parse(stored) as Partial<SearchNote> | unknown[];
    if (!Array.isArray(value) && typeof value.found === "boolean" && (value.where === "library" || value.where === "files"))
      return { searched: { found: value.found, where: value.where } };
  } catch {
    return {};
  }
  return {};
}

export function readChat(
  db: Database.Database,
  chatId: string,
): ChatMessageView[] {
  const rows = db
    .prepare(
      `SELECT id, role, body, model_id, engine_provider, grounding, prompt_template, reaction, stopped, figures_json, error,
              passages_json, results
       FROM messages WHERE chat_id = ? ORDER BY created_at, rowid`,
    )
    .all(chatId) as Array<{
    id: string;
    role: "user" | "assistant";
    body: string;
    model_id: string | null;
    engine_provider: string | null;
    grounding: string | null;
    prompt_template: string | null;
    reaction: string | null;
    stopped: number;
    figures_json: string | null;
    error: string | null;
    passages_json: string | null;
    results: number | null;
  }>;
  const chips = readProfile(db)?.followups !== false;
  const answers = chatAnswers(db, chatId);
  // Every message's citations in one read, in the primary key's order, which one read per message also had.
  const links = new Map<string, ChatCitation[]>();
  for (const link of db
    .prepare(
      `SELECT mp.message_id, mp.label, mp.passage_id, p.source_id, p.section_path, p.locator_json, d.version
       FROM message_passages mp
       JOIN passages p ON p.id = mp.passage_id
       LEFT JOIN source_documents d ON d.id = p.document_id
       WHERE mp.message_id IN (SELECT id FROM messages WHERE chat_id = ?)
       ORDER BY mp.message_id, mp.passage_id`,
    )
    .all(chatId) as Array<{
    message_id: string;
    label: string;
    passage_id: string;
    source_id: string | null;
    section_path: string | null;
    locator_json: string | null;
    version: number | null;
  }>) {
    const list = links.get(link.message_id) ?? [];
    list.push({
      label: link.section_path || link.label,
      index: Number(link.label.replace("P", "")) || 0,
      passageId: link.passage_id,
      sourceId: link.source_id ?? "",
      sectionPath: link.section_path,
      locator: link.locator_json
        ? (JSON.parse(link.locator_json) as PassageHit["locator"])
        : {},
      ...(link.version != null ? { version: link.version } : {}),
    });
    links.set(link.message_id, list);
  }
  // The files each question carried, in one read. A photo sent before names were kept has a row with the image type and
  // nothing else; the plain image rows and the originals kept beside a fitted copy are not files of their own.
  const files = new Map<string, MessageFile[]>();
  for (const row of db
    .prepare(
      `SELECT a.message_id, a.id, a.name, a.kind, a.size, a.source_id, a.blob_sha, a.mime,
              EXISTS (SELECT 1 FROM sources s WHERE s.id = a.source_id AND s.status <> 'removed') AS open
       FROM attachments a WHERE a.message_id IN (SELECT id FROM messages WHERE chat_id = ?)
       AND (a.kind IS NOT NULL OR a.mime IN ('image/png', 'image/jpeg', 'image/webp'))
       ORDER BY a.created_at, a.rowid`,
    )
    .all(chatId) as Array<{
    message_id: string;
    id: string;
    name: string | null;
    kind: "photo" | "document" | null;
    size: number | null;
    source_id: string | null;
    blob_sha: string;
    mime: string;
    open: number;
  }>) {
    const list = files.get(row.message_id) ?? [];
    list.push({
      id: row.id,
      name: row.name,
      kind: row.kind ?? "photo",
      size: row.size,
      sourceId: row.open ? row.source_id : null,
      sha: row.kind === "document" ? null : row.blob_sha,
      mime: row.mime,
    });
    files.set(row.message_id, list);
  }
  // The files behind every citation, read once for the whole chat.
  const all = describeCitations(db, [...links.values()].flat());
  const described = new Map<string, ChatCitation[]>();
  let at = 0;
  for (const [messageId, list] of links) {
    described.set(messageId, all.slice(at, at + list.length));
    at += list.length;
  }
  return rows.map((row) => {
    const metadata =
      row.role === "assistant"
        ? splitChecks(row.body)
        : { body: row.body, checks: [] };
    const parsed =
      row.role === "assistant"
        ? splitFollowups(metadata.body)
        : { body: metadata.body, followups: [] };
    const citations = described.get(row.id) ?? [];
    return {
      id: row.id,
      role: row.role,
      body: parsed.body,
      ...(files.has(row.id) ? { files: files.get(row.id) } : {}),
      modelId: row.model_id,
      provider: row.engine_provider,
      grounding: row.role === "assistant" ? readGrounding(row.grounding) : null,
      followups: chips ? parsed.followups : [],
      citations,
      reaction:
        row.reaction === "up" || row.reaction === "down" ? row.reaction : null,
      stopped: row.stopped === 1,
      error: row.error,
      checks: metadata.checks,
      ...searchNote(row.passages_json),
      ...(row.role === "assistant" && row.results ? { results: true as const } : {}),
      ...(row.figures_json
        ? { figures: figureImages(JSON.parse(row.figures_json)) }
        : {}),
      ...toolsOf(db, chatId, row.role === "assistant" ? parsed.body : ""),
      ...(answers.has(row.id) ? { answers: answers.get(row.id) } : {}),
      checking: runningChecks.has(row.id),
    };
  });
}

/** Whether a stored result of the chat is a proposal of an "ask first" tool. */
function proposalRow(db: Database.Database, chatId: string, id: string): boolean {
  const tool = db.prepare(`SELECT tool FROM chat_tool_results WHERE id = ? AND chat_id = ?`).pluck().get(id, chatId) as string | undefined;
  return tool !== undefined && isProposal(tool);
}

/** The results a reply's tool blocks name, as the message carries them; nothing for a reply without tool blocks. */
function toolsOf(db: Database.Database, chatId: string, body: string): { tools?: Record<string, ToolResultView> } {
  const ids = toolBlockIds(body);
  if (ids.length === 0) return {};
  const tools = toolViews(db, chatId, ids);
  return Object.keys(tools).length ? { tools } : {};
}
