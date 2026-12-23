import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { z } from "zod";
import { uuidv7 } from "../../shared/ids";
import { IpcError } from "../../shared/ipc";
import { parseLooseJson, parseSmartText, partQuestions, replaceSection, smartSections, stripPassageRefs } from "../../shared/smart-text";
import { contextHash } from "../chat/sessions";
import { generate, type GenerateInput } from "../engine/generate";
import { withSession, type SessionHandle } from "../engine/session-call";
import { planLanguage, promptProvenance, systemPrompt, templateVersion } from "../engine/prompts";
import { selectionFor } from "../engine/selection";
import { figureFixer, figureRunner, type FigureRunner } from "../math/figures";
import { topicTree } from "../plans/views";
import { interestsLine } from "../profile/context";
import { cacheKey, itemBody, loadLessonById, saveLesson } from "./lesson";
import { isSelfTalk, textFlaws, type TextFlaw } from "./partChecks";
import {
  PART_REVIEW,
  REVIEW_MS,
  applyDefects,
  notReviewed,
  reviewReply,
  reviewRequest,
  reviewSystem,
  withTakeaway,
  type PartReview,
  type ReviewReply,
} from "./partReview";
import {
  CONTEXT_CHARS,
  lessonSystem,
  lessonText,
  materialText,
  modelContext,
  requireTopic,
  withFigures,
  wordings,
  type LessonResult,
  type Wording,
} from "./openLesson";

// A topic's lesson in short parts: how many parts, the plan of them (the outline) and its checks, then writing one part
// and checking its shape. The job that writes a part, and the rule that keeps it to one part ahead, are in partJobs.ts.

/** A topic weighing at most this many characters (`passageLoad`) is one part, made with no planning call. */
export const ONE_PART_CHARS = 7_000;
/** The material one teaching part aims at: the target number of parts is the topic's characters over this, rounded. */
export const PART_CHARS = 7_500;
/** Fewest and most teaching parts of a planned topic. The cap keeps a long topic from becoming 20 parts. */
export const MIN_PARTS = 2;
export const MAX_PARTS = 8;
/** How far the model's reply may move the target, in parts. */
export const PART_SLACK = 1;
/** From this many teaching parts on, a recap part follows them. */
export const RECAP_FROM = 3;
/** The planning request, as it is sent, stays within the bound every lesson call has. */
export const OUTLINE_PROMPT_CHARS = CONTEXT_CHARS;
/**
 * Longest topic title, file title or heading in the planning request. They are labels, and a long one must not crowd
 * the passages out of the request or make planning skip the model.
 */
export const OUTLINE_LABEL_CHARS = 200;
/** An unwritten part's minutes: its material read at this many characters a minute, plus a fixed share, kept in bounds. */
export const ESTIMATE_CHARS_PER_MINUTE = 1_500;
export const ESTIMATE_EXTRA_MINUTES = 3;
export const ESTIMATE_MIN_MINUTES = 4;
export const ESTIMATE_MAX_MINUTES = 8;
/** Longest thread case kept from the plan: one sentence. */
export const THREAD_CHARS = 300;
/** The recap's minutes until it is written. */
export const RECAP_MINUTES = 4;
/** The fallback prefers a cut where the section changes when the part is within this share of its target size. */
export const SECTION_SLACK = 0.25;
/** Longest part title, in the reply and in the fallback. */
const TITLE_CHARS = 80;

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

export type PartBounds = { target: number; min: number; max: number };

/**
 * How many teaching parts a topic gets, or null when it is one part and needs no planning call: at most
 * `ONE_PART_CHARS` of material, or fewer passages than `MIN_PARTS` (a passage is never split between parts). A part
 * needs a passage of its own, so the passage count caps the target too.
 */
export function partBounds(chars: number, passages: number): PartBounds | null {
  if (chars <= ONE_PART_CHARS || passages < MIN_PARTS) return null;
  const most = Math.min(MAX_PARTS, passages);
  const target = clamp(Math.round(chars / PART_CHARS), MIN_PARTS, most);
  return {
    target,
    min: Math.max(MIN_PARTS, target - PART_SLACK),
    max: target,
  };
}

/** Minutes of an unwritten teaching part with this much material. */
export function estimateMinutes(chars: number): number {
  return clamp(
    Math.round(chars / ESTIMATE_CHARS_PER_MINUTE) + ESTIMATE_EXTRA_MINUTES,
    ESTIMATE_MIN_MINUTES,
    ESTIMATE_MAX_MINUTES,
  );
}

// The weight of a passage for planning: its characters, plus some for formulas and proofs, which take longer to teach
// than prose of the same length. At most a quarter more than its characters.
const MATH_SPAN = /\$[^$\n]+\$/g;
const MATH_OP = /\\(?:int|sum|frac|tfrac|lim|prod|sqrt|partial|nabla|infty|le|ge|neq|to|rightarrow|longrightarrow)\b/g;
const PROOF_CUE = /\b(?:teorema|dimostrazione|lemma|corollario|proposizione|theorem|proof|corollary|proposition)\b/gi;

/** A passage's weight in characters: dense formulas and proofs count more than plain prose. */
export function passageLoad(text: string): number {
  const extra =
    (text.match(MATH_SPAN)?.length ?? 0) * 4 + (text.match(MATH_OP)?.length ?? 0) * 5 + (text.match(PROOF_CUE)?.length ?? 0) * 35;
  return text.length + Math.min(Math.round(text.length * 0.25), extra);
}

/**
 * The planning call's reply. The first property is `lessonParts`, so the recorded engine answers it by name. `thread` is
 * one concrete case the parts can return to; a reply without it is still a plan.
 */
export const outlineReply = z.object({
  lessonParts: z
    .array(
      z.object({
        title: z.string().trim().min(1).max(TITLE_CHARS),
        about: z.string().trim().max(200),
        passages: z.array(z.string().regex(/^P\d+$/)).max(400),
      }),
    )
    .min(1)
    .max(MAX_PARTS + PART_SLACK),
  thread: z.string().trim().optional(),
});
export type OutlineReply = z.infer<typeof outlineReply>;

/** One teaching part as planned, before it has a row. */
export type PlannedPart = { title: string; about: string; passageIds: string[] };

export type OutlineCheck = { ok: true; parts: PlannedPart[] } | { ok: false; problems: string[] };

/** A title as two titles are compared: case and spaces ignored. */
const foldTitle = (title: string) => title.normalize("NFC").toLocaleLowerCase().replace(/\s+/g, "");

/**
 * Repairs what it can in a reply and rejects the rest, with one line per broken rule for the second ask. `passageIds`
 * are the topic's passages in reading order, labelled P1, P2 and so on in the call.
 *
 * A part may gather passages that are apart. A topic often holds several files on the same subjects (a book chapter,
 * then the course slides on that chapter), and parts cut only from runs of neighbouring passages would teach the
 * slides' subjects again after the book's. So what an accepted outline holds is: every passage in exactly one part,
 * each part's passages in reading order, and the parts in the reply's order, which puts a part after the parts whose
 * results it uses.
 *
 * Repairs: an unknown label is dropped; a passage in two parts stays in the first part that lists it; a part's passages
 * are sorted into reading order; a part left with no passage is dropped; a passage in no part joins the part of the
 * nearest earlier passage, or the first part. Rejections: fewer than `min` or more than `max` parts after the repairs,
 * and an empty or repeated title.
 */
export function checkOutline(
  reply: OutlineReply,
  passageIds: readonly string[],
  bounds: Pick<PartBounds, "min" | "max">,
): OutlineCheck {
  const labels = new Map(passageIds.map((_, index) => [`P${index + 1}`, index]));
  const owner = new Map<number, { title: string; about: string; indexes: number[] }>();
  const listed = reply.lessonParts.map((part) => ({ title: part.title.trim(), about: part.about.trim(), indexes: [] as number[] }));
  reply.lessonParts.forEach((part, at) => {
    for (const label of part.passages) {
      const index = labels.get(label);
      if (index === undefined || owner.has(index)) continue;
      owner.set(index, listed[at]!);
      listed[at]!.indexes.push(index);
    }
  });
  const parts = listed.filter((part) => part.indexes.length > 0);
  let previous = parts[0];
  for (let index = 0; previous && index < passageIds.length; index++) {
    const part = owner.get(index);
    if (part) previous = part;
    else previous.indexes.push(index);
  }
  for (const part of parts) part.indexes.sort((a, b) => a - b);

  const problems: string[] = [];
  if (parts.length < bounds.min || parts.length > bounds.max)
    problems.push(
      `The reply had ${parts.length} parts with passages from the list. Use ${
        bounds.min === bounds.max ? bounds.min : `between ${bounds.min} and ${bounds.max}`
      }.`,
    );
  if (parts.some((part) => foldTitle(part.title) === "")) problems.push("A part has no title. Give every part a title.");
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const part of parts) {
    const key = foldTitle(part.title);
    if (!key) continue;
    if (seen.has(key) && !repeated.has(key)) {
      repeated.add(key);
      problems.push(`Two parts have the title "${part.title}". Give each part its own title.`);
    }
    seen.add(key);
  }
  if (problems.length > 0) return { ok: false, problems };
  return {
    ok: true,
    parts: parts.map((part) => ({
      title: part.title,
      about: part.about,
      passageIds: part.indexes.map((index) => passageIds[index]!),
    })),
  };
}

/**
 * A passage as planning reads it: `section` is its heading, or null when it has none worth naming, and `fileId` and
 * `file` are the source it comes from and that source's title.
 */
export type OutlinePassage = {
  id: string;
  text: string;
  section: string | null;
  fileId: string | null;
  file: string | null;
};

/** The plan's word for a part, as in "Parte 3": Italian for Italian material, English for any other language. */
function partName(language: string, position: number): string {
  return `${language === "Italian" ? "Parte" : "Part"} ${position}`;
}

function recapTitle(language: string): string {
  return language === "Italian" ? "Ripasso del capitolo" : "Chapter recap";
}

/** A heading as a part title: without its numbering ("2.1 Intorni" is "Intorni"), and at most `TITLE_CHARS` long. */
function headingTitle(section: string): string {
  const title = section.replace(/^\d+(?:\.\d+)*\.?\s+/, "").trim() || section.trim();
  return Array.from(title).slice(0, TITLE_CHARS).join("").trim();
}

/**
 * Cuts a topic into at most `count` parts without a model. Unlike a model's outline, each part is a run of neighbouring
 * passages, because code cannot tell which passages of two files treat the same subject. It walks the passages in
 * reading order and closes a part once it holds its share of what is left, by weight (`passageLoad`), never splitting a passage and never leaving
 * a part empty. Within
 * `SECTION_SLACK` of that share it cuts where the section changes instead. Each part is titled with the heading of its
 * first passage, or "Parte N" ("Part N") when it has none, and a repeated title gets its number, as in "Intorni (2)".
 * A topic with no passages is one part.
 */
export function fallbackOutline(passages: readonly OutlinePassage[], count: number, language: string): PlannedPart[] {
  const most = clamp(Number.isFinite(count) ? Math.round(count) : 1, 1, MAX_PARTS);
  if (passages.length === 0) return [{ title: partName(language, 1), about: "", passageIds: [] }];
  // Where a new section starts: the passage has a heading that differs from the last heading before it.
  const starts: boolean[] = [];
  let heading: string | null = null;
  for (const passage of passages) {
    starts.push(passage.section !== null && passage.section !== heading);
    heading = passage.section ?? heading;
  }
  const loads = passages.map((passage) => passageLoad(passage.text));
  const groups: OutlinePassage[][] = [];
  let left = loads.reduce((sum, load) => sum + load, 0);
  let current: OutlinePassage[] = [];
  let size = 0;
  let share = left / most;
  const sectionAhead = (from: number) => {
    let grown = size;
    for (let index = from; index < passages.length; index++) {
      if (index > from && starts[index]) return true;
      grown += loads[index]!;
      if (grown > share * (1 + SECTION_SLACK)) return false;
    }
    return false;
  };
  passages.forEach((passage, index) => {
    const cut =
      current.length > 0 &&
      groups.length < most - 1 &&
      ((starts[index] && size >= share * (1 - SECTION_SLACK)) || (size >= share && !sectionAhead(index)));
    if (cut) {
      groups.push(current);
      left -= size;
      current = [];
      size = 0;
      share = left / (most - groups.length);
    }
    current.push(passage);
    size += loads[index]!;
  });
  groups.push(current);
  const used = new Set<string>();
  return groups.map((group, index) => {
    const base = (group[0]!.section ? headingTitle(group[0]!.section) : "") || partName(language, index + 1);
    let title = base;
    for (let number = 2; used.has(foldTitle(title)); number++)
      title = `${Array.from(base).slice(0, TITLE_CHARS - 6).join("").trim()} (${number})`;
    used.add(foldTitle(title));
    return { title, about: "", passageIds: group.map((passage) => passage.id) };
  });
}

/** A page, a slide or an untitled chunk is where a passage sits, not what it is about, so it names no section. */
const LOCATOR_SECTION = /^(?:p\.|slide) \d+$|^text$/;

/** The heading of a passage: a smartbook paragraph's title, else its section path unless that is only a locator. */
function passageSection(sectionPath: string | null, locatorJson: string | null): string | null {
  // `locator_json` is checked with `json_valid` on every write, so it always parses.
  const title = locatorJson ? (JSON.parse(locatorJson) as { title?: unknown } | null)?.title : undefined;
  if (typeof title === "string" && title.trim()) return title.trim();
  const path = sectionPath?.trim();
  return path && !LOCATOR_SECTION.test(path) ? path : null;
}

/** A topic's passages in reading order, the order its lesson teaches them in. */
export function outlinePassages(db: Database.Database, topicId: string): OutlinePassage[] {
  const rows = db
    .prepare(
      `SELECT p.id, p.text, p.section_path, p.locator_json, p.source_id, s.title
       FROM topic_passages tp JOIN passages p ON p.id = tp.passage_id LEFT JOIN sources s ON s.id = p.source_id
       WHERE tp.topic_id = ?
       ORDER BY p.created_at, p.id`,
    )
    .all(topicId) as Array<{
    id: string;
    text: string;
    section_path: string | null;
    locator_json: string | null;
    source_id: string | null;
    title: string | null;
  }>;
  return rows.map((row) => ({
    id: row.id,
    text: row.text,
    section: passageSection(row.section_path, row.locator_json),
    fileId: row.source_id,
    file: row.title,
  }));
}

/** The first `count` characters of a passage, with its runs of white space as one space. */
function excerpt(text: string, count: number): string {
  if (count <= 0) return "";
  const flat = text.slice(0, count * 4).replace(/\s+/g, " ").trim();
  return Array.from(flat).slice(0, count).join("");
}

export type OutlineRequest = {
  topic: string;
  parts: PartBounds;
  passages: Array<{ label: string; file?: string; section?: string; chars: number; excerpt: string }>;
  problems?: string[];
};

/** A label cut to `OUTLINE_LABEL_CHARS` characters, the last of them an ellipsis when it was longer. */
function labelText(text: string): string {
  const chars = Array.from(text);
  return chars.length <= OUTLINE_LABEL_CHARS ? text : `${chars.slice(0, OUTLINE_LABEL_CHARS - 1).join("")}…`;
}

/**
 * The planning call's input, `problems` included on the second ask. Each passage is listed by its label, its file's
 * title when the file changes, its heading when it starts a new one (a new file starts its headings afresh), its length
 * and its first characters. The file and the heading are what let the model gather the passages of two files on the
 * same subject. Titles and headings are cut to `OUTLINE_LABEL_CHARS`, and the excerpts to an equal share, so the whole
 * request as it is sent stays within `OUTLINE_PROMPT_CHARS`. Null when it does not fit even with no excerpts: the
 * topic is then cut by the fallback without a call.
 */
export function outlineRequest(
  topic: string,
  passages: readonly OutlinePassage[],
  bounds: PartBounds,
  problems: readonly string[] = [],
): OutlineRequest | null {
  let heading: string | null = null;
  const bare = passages.map((passage, index) => {
    const newFile = index === 0 || passage.fileId !== passages[index - 1]!.fileId;
    if (newFile) heading = null;
    const section = passage.section !== null && passage.section !== heading ? passage.section : undefined;
    heading = passage.section ?? heading;
    return {
      label: `P${index + 1}`,
      ...(newFile && passage.file ? { file: labelText(passage.file) } : {}),
      ...(section ? { section: labelText(section) } : {}),
      chars: passage.text.length,
      excerpt: "",
    };
  });
  const request = (list: OutlineRequest["passages"]): OutlineRequest => ({
    topic: labelText(topic),
    parts: bounds,
    passages: list,
    ...(problems.length > 0 ? { problems: [...problems] } : {}),
  });
  const size = (list: OutlineRequest["passages"]) => JSON.stringify(request(list)).length;
  if (size(bare) > OUTLINE_PROMPT_CHARS) return null;
  let share = Math.floor((OUTLINE_PROMPT_CHARS - size(bare)) / Math.max(1, passages.length));
  for (;;) {
    const list = bare.map((entry, index) => ({ ...entry, excerpt: excerpt(passages[index]!.text, share) }));
    // JSON escapes can make an excerpt longer than its characters, so the share shrinks until the request fits.
    if (size(list) <= OUTLINE_PROMPT_CHARS || share === 0) return request(list);
    share = Math.floor(share * 0.9);
  }
}

export type OutlinePart = {
  id: string;
  position: number;
  kind: "part" | "recap";
  title: string;
  about: string;
  passageIds: string[];
  minutes: number;
  itemId: string | null;
  summary: string | null;
  doneAt: number | null;
  /** When the part's last write failed or was cancelled; null once a write succeeds. */
  writeFailedAt: number | null;
};

export type Outline = {
  id: string;
  planId: string;
  topicId: string;
  origin: "model" | "fallback" | "single";
  wording: string | null;
  replacesItemId: string | null;
  /** The concrete case the parts return to, or null for a plan without one. */
  thread: string | null;
  passageKey: string;
  createdAt: number;
  /** In reading order, the recap last. */
  parts: OutlinePart[];
};

/** The SHA-256 of a topic's sorted passage ids, so a later rebuild that changes the material can be noticed. */
export function passageKey(passageIds: readonly string[]): string {
  return createHash("sha256")
    .update(JSON.stringify([...passageIds].sort()))
    .digest("hex");
}

/** A topic's live outline, found through the partial unique index `lesson_outlines_live`. */
export const LIVE_OUTLINE_SQL = `SELECT id, plan_id AS planId, topic_id AS topicId, origin, wording,
  replaces_item_id AS replacesItemId, thread, passage_key AS passageKey, created_at AS createdAt
  FROM lesson_outlines WHERE topic_id = ? AND retired_at IS NULL`;

/**
 * The one rule for whether a topic's live outline is the lesson the student has: an outline made for a topic never read
 * is at once; one that replaces a lesson written before parts (`replaces_item_id`) is only once one of its parts is
 * written. Until then the old lesson stays the topic's lesson everywhere: the reader shows it, the suggestion, the
 * Percorso, the minutes and the rings count it as one lesson, and the stored outline only waits for Riprova to go on.
 * `alias` names `lesson_outlines` in the caller's query.
 */
export function shownOutlineSql(alias: string): string {
  return `(${alias}.replaces_item_id IS NULL OR EXISTS (SELECT 1 FROM lesson_parts shown
    WHERE shown.outline_id = ${alias}.id AND shown.item_id IS NOT NULL))`;
}

/** `shownOutlineSql` on an outline already read. */
export function outlineShown(outline: Outline | null): outline is Outline {
  return !!outline && (!outline.replacesItemId || outline.parts.some((part) => part.itemId !== null));
}

/** The topic's live outline when it is the lesson the student has (`outlineShown`), else null. */
export function shownOutline(db: Database.Database, topicId: string): Outline | null {
  const outline = liveOutline(db, topicId);
  return outlineShown(outline) ? outline : null;
}

/** The live outline of a topic with its parts, or null when the topic has none yet. */
export function liveOutline(db: Database.Database, topicId: string): Outline | null {
  const row = db.prepare(LIVE_OUTLINE_SQL).get(topicId) as Omit<Outline, "parts"> | undefined;
  if (!row) return null;
  const parts = db
    .prepare(
      `SELECT id, position, kind, title, about, passage_ids_json, minutes, item_id, summary, done_at, write_failed_at
       FROM lesson_parts WHERE outline_id = ? ORDER BY position`,
    )
    .all(row.id) as Array<{
    id: string;
    position: number;
    kind: "part" | "recap";
    title: string;
    about: string;
    passage_ids_json: string;
    minutes: number;
    item_id: string | null;
    summary: string | null;
    done_at: number | null;
    write_failed_at: number | null;
  }>;
  return {
    ...row,
    parts: parts.map((part) => ({
      id: part.id,
      position: part.position,
      kind: part.kind,
      title: part.title,
      about: part.about,
      passageIds: JSON.parse(part.passage_ids_json) as string[],
      minutes: part.minutes,
      itemId: part.item_id,
      summary: part.summary,
      doneAt: part.done_at,
      writeFailedAt: part.write_failed_at,
    })),
  };
}

type Plan = {
  origin: Outline["origin"];
  parts: PlannedPart[];
  thread?: string;
  engine?: { provider: string; model: string };
};

/**
 * Saves an outline unless the topic got a live one meanwhile, and returns the topic's live outline. A cancelled call
 * saves nothing and throws the abort, whichever way the outline was made. Teaching parts
 * get their estimated minutes; from `RECAP_FROM` teaching parts on, the recap follows them. Only a model's cut carries
 * engine and prompt provenance: the fallback and a one-part topic are cut by code.
 */
function saveOutline(
  db: Database.Database,
  input: { planId: string; topicId: string; replaces?: string; signal?: AbortSignal },
  passages: readonly OutlinePassage[],
  plan: Plan,
  language: string,
): Outline {
  input.signal?.throwIfAborted();
  const chars = new Map(passages.map((passage) => [passage.id, passage.text.length]));
  const rows: Array<PlannedPart & Pick<OutlinePart, "kind" | "minutes">> = plan.parts.map((part) => ({
    ...part,
    kind: "part",
    minutes: estimateMinutes(part.passageIds.reduce((sum, id) => sum + (chars.get(id) ?? 0), 0)),
  }));
  if (rows.length >= RECAP_FROM)
    rows.push({ kind: "recap", title: recapTitle(language), about: "", passageIds: [], minutes: RECAP_MINUTES });
  const prompt = plan.engine ? promptProvenance("lesson.outline") : null;
  const now = Date.now();
  db.transaction(() => {
    if (db.prepare(LIVE_OUTLINE_SQL).get(input.topicId)) return;
    const id = uuidv7(now);
    // The old lesson this outline rewrites, while its row is still there: a lesson removed meanwhile is no longer there to read.
    const replaces = input.replaces
      ? ((db.prepare("SELECT id FROM items WHERE id = ? AND topic_id = ?").pluck().get(input.replaces, input.topicId) as
          | string
          | undefined) ?? null)
      : null;
    db.prepare(
      `INSERT INTO lesson_outlines (id, plan_id, topic_id, passage_key, origin, replaces_item_id, thread, engine_provider,
         model_id, model_source, prompt_template, prompt_version, grounding, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.planId,
      input.topicId,
      passageKey(passages.map((passage) => passage.id)),
      plan.origin,
      replaces,
      plan.thread ? cutText(plan.thread, THREAD_CHARS) : null,
      plan.engine?.provider ?? null,
      plan.engine?.model ?? null,
      plan.engine ? "reported" : null,
      prompt?.template ?? null,
      prompt?.version ?? null,
      passages.length > 0 ? "sources" : "general",
      now,
    );
    const insert = db.prepare(
      `INSERT INTO lesson_parts (id, outline_id, position, kind, title, about, passage_ids_json, minutes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    rows.forEach((row, index) =>
      insert.run(uuidv7(now), id, index + 1, row.kind, row.title, row.about, JSON.stringify(row.passageIds), row.minutes),
    );
  })();
  return liveOutline(db, input.topicId)!;
}

/**
 * The tool session of a topic's lesson: its parts, one after the other, in one conversation, so the model keeps the
 * outline, the material and what it already wrote, and the later parts read the earlier ones from the tool's prompt
 * cache. The outline is planned in a call of its own, because a session keeps the system prompt it was opened under and
 * the outline's differs from the parts'. See "Lessons and hand-ins in one session" in docs/engines.md.
 */
export const lessonOwner = (topicId: string) => `lesson:${topicId}`;

/** The text of every written part of an outline, as the session is told it: position, item and body. */
type LessonEntries = Array<[number, string | null, string]>;

function lessonEntries(db: Database.Database, outline: Outline | null): LessonEntries {
  return (outline?.parts ?? []).map((part) => [part.position, part.itemId ?? null, part.itemId ? (itemBody(db, part.itemId) ?? "") : ""]);
}

/**
 * What a session holds of a lesson: the outline, and for each written part its item and the hash of the text the session
 * received, or `summary` for a part it was told about only by its headings and summary.
 */
type HeldEntries = Array<[number, string | null, string]>;
const SUMMARY_ONLY = "summary";
const heldState = (outlineId: string | null, entries: HeldEntries) => JSON.stringify([outlineId, entries]);
const withText = (entries: LessonEntries): HeldEntries =>
  entries.map(([position, itemId, body]) => [position, itemId, itemId ? contextHash(body) : ""]);

/** The entries of a state kept for this outline, by position; none for another outline or a state of an earlier build. */
function heldEntries(state: string | undefined, outlineId: string): Map<number, string> {
  try {
    const [id, entries] = JSON.parse(state ?? "") as [string, HeldEntries];
    return id === outlineId ? new Map(entries.map(([position, itemId, text]) => [position, `${itemId}:${text}`])) : new Map();
  } catch {
    return new Map();
  }
}

/**
 * What the lesson holds now, as a session would have to hold it to be in step: the live outline and the text of every
 * written part. A session is in step when it was last kept at this state, so a part that another writer wrote, a section
 * rewritten on its own, a level chosen or a new outline each leave it out of step with no case of their own, and so does
 * a part it was told about only by its summary.
 */
export function lessonState(db: Database.Database, topicId: string): string {
  const outline = liveOutline(db, topicId);
  return heldState(outline?.id ?? null, withText(lessonEntries(db, outline)));
}

export type PlanPartsInput = {
  planId: string;
  topicId: string;
  /** The lesson written before parts that this outline rewrites; saved as the outline's `replaces_item_id`. */
  replaces?: string;
  selection?: GenerateInput["selection"];
  run?: GenerateInput["run"];
  signal?: AbortSignal;
};

/**
 * Makes a topic's outline when it has no live one, and returns the live outline. A topic of one part is saved with no
 * call (`origin = 'single'`, the topic's title). Otherwise the model plans the parts from the passage list; a reply
 * `checkOutline` rejects is asked again once with its problems, and a second rejection, a reply the schema repair could
 * not fix, or a request over `OUTLINE_PROMPT_CHARS` even with no excerpts, on either ask, is cut by `fallbackOutline`
 * (`origin = 'fallback'`). No call goes out above that bound. An engine error or a cancel saves nothing and is thrown,
 * so the next open tries again.
 */
export async function planParts(db: Database.Database, input: PlanPartsInput): Promise<Outline> {
  requireTopic(db, input.planId, input.topicId);
  const existing = liveOutline(db, input.topicId);
  if (existing) return existing;
  const topic = db.prepare("SELECT title FROM topics WHERE id = ?").get(input.topicId) as { title: string };
  const passages = outlinePassages(db, input.topicId);
  const language = planLanguage(db, input.planId);
  const passageIds = passages.map((passage) => passage.id);
  const bounds = partBounds(
    passages.reduce((sum, passage) => sum + passageLoad(passage.text), 0),
    passages.length,
  );
  if (!bounds)
    return saveOutline(db, input, passages, { origin: "single", parts: [{ title: topic.title, about: "", passageIds }] }, language);
  const fallback = () =>
    saveOutline(db, input, passages, { origin: "fallback", parts: fallbackOutline(passages, bounds.target, language) }, language);
  let selection = input.selection;
  const system = systemPrompt("lesson.outline", { contentLanguage: language });
  let problems: string[] = [];
  for (let ask = 0; ask < 2; ask++) {
    // Built for each ask, so the second, with its problems, is measured against the bound as it is sent too.
    const request = outlineRequest(topic.title, passages, bounds, problems);
    if (!request) return fallback();
    selection ??= selectionFor(db, "lesson");
    let result: Awaited<ReturnType<typeof generate>>;
    try {
      result = await generate({
        selection,
        // A split of numbered passages that `checkOutline` checks, and the fallback covers: thinking only costs time.
        lowEffort: "outline",
        run: input.run,
        signal: input.signal,
        schema: outlineReply,
        system,
        // The problems travel inside the JSON, which the recorded engine and the structured providers read as it is.
        prompt: JSON.stringify(request),
      });
    } catch (error) {
      if (error instanceof IpcError && error.code === "invalid-output") return fallback();
      throw error;
    }
    input.signal?.throwIfAborted();
    const checked = checkOutline(result.data as OutlineReply, passageIds, bounds);
    if (checked.ok)
      return saveOutline(
        db,
        input,
        passages,
        {
          origin: "model",
          parts: checked.parts,
          thread: (result.data as OutlineReply).thread,
          engine: { provider: result.provider, model: result.model },
        },
        language,
      );
    problems = checked.problems;
  }
  return fallback();
}

// Writing one part. Each call gets the whole outline, the headings and summary of every part already written and only
// this part's passages, so no two calls teach from the same material and each knows what the others cover. The reply's
// shape is checked by code (`partShape`) before anything is saved.

/** Teaching sections a part must have, and the recap's one. */
export const PART_SECTIONS = { min: 2, max: 3 } as const;
/**
 * Words of a teaching part, as `partWords` counts them, so a reveal's hidden answer is not counted. The prompt asks for
 * at most `PART_WORDS_ASKED`; the check leaves some room above that.
 */
export const PART_WORDS = { min: 150, max: 1000 } as const;
export const PART_WORDS_ASKED = 800;
/** What a second reply may still be: sections and words a page can show, though off the shape asked for. */
export const LENIENT_SECTIONS = { min: 1, max: 4 } as const;
export const LENIENT_WORDS = 2_000;
/**
 * The takeaway becomes the part's summary. The prompt asks for at most `TAKEAWAY_CHARS`; one up to `SUMMARY_CHARS` is
 * kept whole, since a model counts characters badly and math markup is long. A longer one is sent back on the first
 * reply, and on the second loses its last sentences, never part of one.
 */
export const TAKEAWAY_CHARS = 160;
export const SUMMARY_CHARS = 400;
/** Questions of the recap part's closing pyxis-recap. */
export const RECAP_QUESTIONS = 3;
/** Most pyxis-reveal blocks in a teaching part, where a long proof or an aside waits until the student opens it. */
export const PART_REVEALS = 2;
/** Most pyxis-try blocks in the recap: mixed exam-style problems before its pyxis-recap. */
export const RECAP_TRIES = 2;
/** A written part's minutes: its words at this pace, plus one for the question, kept in bounds. */
export const WORDS_PER_MINUTE = 200;
export const PART_MIN_MINUTES = 2;
export const PART_MAX_MINUTES = 12;
/** Room kept in the request for the problems of a second ask, so both asks stay within `CONTEXT_CHARS`. */
const PROBLEMS_CHARS = 1_000;
/** Longest source heading in a part's material: a label, cut like the labels of the planning request. */
export const MATERIAL_HEADING_CHARS = OUTLINE_LABEL_CHARS;
/** A heading as the request lists it for a written part. */
const HEADING_CHARS = 120;
/** The topic's title and a part's line on what it teaches, as the request lists them. */
const TOPIC_CHARS = 200;
/** Section headings of the material listed for each other part. */
const OWNED_HEADINGS = 6;
/** Material a section rewrite keeps room for before it shortens the part it sends. */
const SECTION_MATERIAL_CHARS = 4_000;
const ABOUT_CHARS = 200;
/** Longest list of a topic's ideas sent with a lesson of one part. */
const COVERS_CHARS = 600;

/** The plan's word for a part with its number, such as "Parte 3", for job titles. */
export function partLabel(language: string, position: number): string {
  return partName(language, position);
}

/** A heading as two headings are compared: case, accents, punctuation and spaces ignored. */
export function foldHeading(heading: string): string {
  return heading
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLocaleLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
}

/** Words of a text as the reader counts them: runs of characters between spaces that hold a letter or a digit. */
function wordsOf(text: string): number {
  return text.split(/\s+/).filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
}

/** The words a part shows before any answer: its prose, and the visible text of each block. */
export function partWords(markdown: string): number {
  return parseSmartText(markdown).reduce((sum, segment) => {
    if (segment.type === "markdown") return sum + wordsOf(segment.text);
    if (segment.type !== "block") return sum;
    const { block } = segment;
    const shown =
      block.kind === "check"
        ? [block.question, ...block.options]
        : block.kind === "recap"
          ? block.questions.flatMap((question) => [question.question, ...question.options])
          : block.kind === "try"
            ? [block.prompt]
            : block.kind === "reveal"
              ? [block.front]
              : block.kind === "example"
                ? [block.title ?? "", block.body]
                : [block.caption];
    return sum + shown.reduce((words, text) => words + wordsOf(text), 0);
  }, 0);
}

/** A written part's minutes from its words. */
export function partMinutes(words: number): number {
  return clamp(Math.ceil(words / WORDS_PER_MINUTE) + 1, PART_MIN_MINUTES, PART_MAX_MINUTES);
}

export type PartShapeContext = {
  kind: OutlinePart["kind"];
  /** The ## headings of the other written parts of the outline. */
  headings: readonly string[];
  /** The second reply: accept what a page can show instead of asking again. */
  last: boolean;
  /** The review follows and corrects the text's flaws in place, so they do not send the reply back. */
  reviewed?: boolean;
};

export type PartShape =
  | {
      ok: true;
      markdown: string;
      /** The takeaway, or null when the reply had none. */
      summary: string | null;
      words: number;
      /** Whether the part ends with its question: a pyxis-check, or the recap's pyxis-recap. */
      question: boolean;
      /** Flaws the text was accepted with: a second reply's, or those of a part the review corrects. */
      flaws: TextFlaw[];
    }
  | { ok: false; problems: string[] };

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)\s*$/;

/** The fenced blocks of a text by line range (`to` is the closing line), as `parseSmartText` finds them. */
function fencedBlocks(lines: readonly string[]): Array<{ info: string; from: number; to: number; body: string }> {
  const blocks: Array<{ info: string; from: number; to: number; body: string }> = [];
  for (let i = 0; i < lines.length; i++) {
    const open = FENCE.exec(lines[i]!);
    if (!open) continue;
    const fence = open[1]!;
    let close = i + 1;
    while (close < lines.length) {
      const line = lines[close]!.trim();
      if (/^[`~]+$/.test(line) && line[0] === fence[0] && line.length >= fence.length) break;
      close++;
    }
    const to = Math.min(close, lines.length - 1);
    blocks.push({ info: open[2]!.toLowerCase(), from: i, to, body: lines.slice(i + 1, close).join("\n") });
    i = to;
  }
  return blocks;
}

/** A takeaway block's text: `{"text": ...}`, or a body that is only a string. Citation marks are stripped because the footer renders outside passage context. */
function takeawayText(body: string): string | null {
  const raw = parseLooseJson(body);
  const text =
    typeof raw === "string" ? raw : raw && typeof raw === "object" ? (raw as { text?: unknown }).text : undefined;
  if (typeof text !== "string") return null;
  const clean = stripPassageRefs(text).replace(/\s+/g, " ").trim();
  return clean || null;
}

/** A summary within `SUMMARY_CHARS`: whole, or its whole sentences that fit, or none when not even the first fits. */
function fitSummary(text: string): string | null {
  if (text.length <= SUMMARY_CHARS) return text;
  const end = [...text.slice(0, SUMMARY_CHARS + 1).matchAll(/[.!?](?=\s)/g)].at(-1)?.index;
  return end === undefined ? null : text.slice(0, end + 1);
}

/**
 * Checks a part's reply before it is saved, and repairs what it can. Always repaired: the whole reply in one fence, a
 * leading # title (removed), recap blocks in a teaching part and checks in the recap part (removed), every question
 * block but the last one that parses (removed; a teaching part keeps its first check too, a prediction, when text
 * separates it from the last), and the pyxis-takeaway, which leaves the text and becomes the summary.
 * Rejected, with one line per broken rule for the second ask: the wrong number of ## sections (2 or 3, the recap 1), a
 * part that does not end with its question (a pyxis-check, or a pyxis-recap of 3 questions), a teaching part under 150
 * or any part over 800 words, more than 1 pyxis-reveal in a teaching part or 2 pyxis-try in the recap, a heading
 * another written part already has (case, accents and punctuation ignored), a missing takeaway or one over
 * `SUMMARY_CHARS`, and the flaws `textFlaws` finds: text about the material the part was written from, an option named
 * by its place, two options that read the same. A part the review follows (`reviewed`) is not sent back for those
 * flaws or for a fourth section. The second reply (`last`) is accepted
 * when it has 1 to 4 sections and at most 2,000 words, with no question or with its question as the last block (a recap
 * of any number of questions); its flaws are returned with it, and a takeaway over the limit keeps its whole sentences
 * that fit. A question followed by more text is refused on either reply, since the question is what finishes the part.
 */
export function partShape(reply: string, context: PartShapeContext): PartShape {
  const lines = lessonText(reply).replace(/\r\n?/g, "\n").split("\n");
  const blocks = fencedBlocks(lines);
  const asked = context.kind === "recap" ? "pyxis-recap" : "pyxis-check";
  const other = context.kind === "recap" ? "pyxis-check" : "pyxis-recap";
  const drop = new Set<number>();
  const remove = (from: number, to: number) => {
    for (let line = from; line <= to; line++) drop.add(line);
    // The blank lines after a removed block go with it, so no gap is left.
    for (let line = to + 1; line < lines.length && !lines[line]!.trim(); line++) drop.add(line);
  };
  let summary: string | null = null;
  for (const block of blocks) {
    if (block.info === "pyxis-takeaway") {
      summary = takeawayText(block.body) ?? summary;
      remove(block.from, block.to);
    } else if (block.info === other) remove(block.from, block.to);
  }
  const questions = blocks.filter(
    (block) =>
      block.info === asked &&
      parseSmartText(lines.slice(block.from, block.to + 1).join("\n")).some((segment) => segment.type === "block"),
  );
  const kept = new Set(questions.slice(-1));
  // A teaching part may ask a prediction before it explains: its first check stays when text separates it from the last.
  const [opening, closing] = [questions[0], questions.at(-1)];
  if (context.kind === "part" && opening && closing && opening !== closing)
    if (lines.slice(opening.to + 1, closing.from).some((line) => line.trim() !== "")) kept.add(opening);
  for (const block of blocks) if (block.info === asked && !kept.has(block)) remove(block.from, block.to);
  const first = lines.findIndex((line, index) => !drop.has(index) && line.trim() !== "");
  if (first >= 0 && /^ {0,3}#(?!#)\s/.test(lines[first]!)) remove(first, first);
  // A reply written again may open with a note on what changed, which the student must not read.
  const start = lines.findIndex((line, index) => !drop.has(index) && line.trim() !== "");
  if (context.last && start >= 0 && !/^ {0,3}(?:#|[`~]{3})/.test(lines[start]!)) {
    const blank = lines.findIndex((line, index) => index > start && line.trim() === "");
    if (blank > 0 && isSelfTalk(lines.slice(start, blank).join(" "))) remove(start, blank - 1);
  }
  const markdown = lines
    .filter((_, index) => !drop.has(index))
    .join("\n")
    .trim();

  const segments = parseSmartText(markdown);
  const last = segments.at(-1);
  const ends =
    last?.type === "block" &&
    (context.kind === "recap"
      ? last.block.kind === "recap" && last.block.questions.length === RECAP_QUESTIONS
      : last.block.kind === "check");
  const question = segments.some(
    (segment) => segment.type === "block" && segment.block.kind === (context.kind === "recap" ? "recap" : "check"),
  );
  // The question, when there is one, is the last block, whatever else the second reply may get away with.
  const closes = last?.type === "block" && last.block.kind === (context.kind === "recap" ? "recap" : "check");
  const sections = smartSections(markdown);
  const words = partWords(markdown);
  const flaws = textFlaws(markdown, summary);

  if (context.last) {
    if (!markdown || sections.length < LENIENT_SECTIONS.min || sections.length > LENIENT_SECTIONS.max || words > LENIENT_WORDS)
      return { ok: false, problems: [`The reply has ${sections.length} sections and ${words} words.`] };
    if (question && !closes) return { ok: false, problems: ["The reply has text after its question."] };
    return { ok: true, markdown, summary: summary === null ? null : fitSummary(summary), words, question, flaws };
  }

  const problems: string[] = [];
  // One section too many is not worth writing a part again that the student is not waiting for.
  const wanted =
    context.kind === "recap" ? { min: 1, max: 1 } : context.reviewed ? { ...PART_SECTIONS, max: LENIENT_SECTIONS.max } : PART_SECTIONS;
  if (sections.length < wanted.min || sections.length > wanted.max)
    problems.push(
      `The part has ${sections.length} ## sections. Write ${
        wanted.min === wanted.max ? `exactly ${wanted.min}` : `${wanted.min} or ${wanted.max}`
      }.`,
    );
  if (!ends)
    problems.push(
      context.kind === "recap"
        ? `The recap part does not end with one pyxis-recap of ${RECAP_QUESTIONS} questions. End it with that block, then the pyxis-takeaway.`
        : "The part does not end with one pyxis-check. End it with exactly one pyxis-check, then the pyxis-takeaway.",
    );
  if (words > PART_WORDS.max || (context.kind === "part" && words < PART_WORDS.min))
    problems.push(`The part has ${words} words. Write between ${PART_WORDS.min} and ${PART_WORDS_ASKED.toLocaleString("en-US")}.`);
  const [kind, most] = context.kind === "recap" ? (["try", RECAP_TRIES] as const) : (["reveal", PART_REVEALS] as const);
  const count = segments.filter((segment) => segment.type === "block" && segment.block.kind === kind).length;
  if (count > most) problems.push(`The part has ${count} pyxis-${kind} blocks. Use at most ${most}.`);
  const taken = new Set(context.headings.map(foldHeading));
  for (const section of sections)
    if (taken.has(foldHeading(section.title)))
      problems.push(
        `The section "${section.title}" has the heading of a section of another part. Teach this part's own step, under a heading of its own.`,
      );
  if (summary === null) problems.push('The pyxis-takeaway block is missing. End the part with {"text": "..."} in it.');
  else if (summary.length > SUMMARY_CHARS)
    problems.push(`The takeaway has ${summary.length} characters. Write it in one sentence of at most ${TAKEAWAY_CHARS} characters.`);
  // A few are enough for the second ask, which lists every problem within `PROBLEMS_CHARS`.
  if (!context.reviewed) for (const flaw of flaws.slice(0, 4)) problems.push(flaw.problem);
  return problems.length > 0 || summary === null
    ? { ok: false, problems }
    : { ok: true, markdown, summary, words, question, flaws };
}

/** The ## headings of a saved lesson item, in order. */
function itemHeadings(db: Database.Database, itemId: string): string[] {
  const markdown = db
    .prepare("SELECT json_extract(body_json, '$.markdown') FROM items WHERE id = ?")
    .pluck()
    .get(itemId) as string | null | undefined;
  return markdown ? smartSections(markdown).map((section) => section.title) : [];
}

/** Text cut to at most `chars` characters, with an ellipsis when it was longer. */
function cutText(text: string, chars: number): string {
  const all = Array.from(text);
  return all.length <= chars ? text : `${all.slice(0, Math.max(0, chars - 1)).join("").trimEnd()}…`;
}

/**
 * Material cut so that it fits in `budget` characters. Headings are labels: each is cut to `MATERIAL_HEADING_CHARS`.
 * When the material is still too long, every passage gets an equal share of the budget: its heading at most a quarter
 * of it (none when the share is too small to name it), and its own text the rest, so every passage keeps some text.
 */
function fittedMaterial(
  passages: readonly OutlinePassage[],
  budget: number,
  citations?: readonly number[],
): string {
  const rows = passages.map((passage, index) => ({
    text: passage.text,
    section_path: passage.section && cutText(passage.section, MATERIAL_HEADING_CHARS),
    citation: citations?.[index] ?? index + 1,
  }));
  const whole = materialText(rows);
  if (whole.length <= budget) return whole;
  const share = Math.floor(Math.max(0, budget) / Math.max(1, rows.length));
  const label = share >= 80 ? Math.min(MATERIAL_HEADING_CHARS, Math.floor(share / 4)) : 0;
  return materialText(
    rows.map((row) => {
      const section_path = row.section_path && label > 0 ? cutText(row.section_path, label) : null;
      // "### " and the blank line after a heading, "[Pn] " before the passage, and the blank line before the next one.
      const tag = `[P${row.citation}] `.length;
      const frame = (section_path ? section_path.length + 6 : 0) + tag + 2;
      return { section_path, citation: row.citation, text: row.text.slice(0, Math.max(0, share - frame)) };
    }),
  );
}

export type PartRequestInput = {
  topic: string;
  /** The ideas the topic's description lists. Only a lesson of one part is told them: a longer one has its outline. */
  covers?: readonly string[];
  outline: Outline;
  part: OutlinePart;
  /** The headings of each written part, by position. */
  headings: ReadonlyMap<number, readonly string[]>;
  /**
   * The material's own section headings each other teaching part teaches from, by position, so the writer neither
   * teaches early what another part owns nor misses a link to it.
   */
  owned?: ReadonlyMap<number, readonly string[]>;
  /** This part's passages, in reading order; the recap has none. */
  passages: readonly OutlinePassage[];
  /**
   * For a call in a session that holds the lesson: `held` when the session wrote the parts already written itself, so
   * the request names none of them, and `behind` when it wrote some of them but the lesson has changed since (a part
   * failed, was stopped, was written again or written in another conversation), so the request says what the lesson
   * holds and that this is right where the session remembers otherwise.
   */
  session?: "held" | "behind";
  /** The part has a text already, which this request replaces: a session that holds the old one is told to drop it. */
  again?: boolean;
};

/**
 * The request for one part, as Markdown: the topic and the part's place, the whole outline, what the other written
 * parts teach (their headings and summary) and only this part's material. The whole request stays within
 * `CONTEXT_CHARS`, with room for the problems of a second ask: the material gets what the rest leaves.
 */
export function partRequest(input: PartRequestInput): string {
  const { outline, part } = input;
  const teaching = outline.parts.filter((entry) => entry.kind === "part").length;
  const place =
    part.kind === "recap"
      ? `This is the recap part, after the ${teaching} parts: recap the whole topic from what the parts teach.`
      : teaching === 1
        ? `Part 1 of 1: the lesson has one part, and it teaches the whole topic.${input.covers?.length ? ` The ideas it must teach: ${cutText(input.covers.join("; "), COVERS_CHARS)}.` : ""}`
        : `Part ${part.position} of ${teaching}.`;
  const plan = outline.parts
    .map((entry) => {
      const marks = [
        entry.position === part.position ? "this part" : "",
        entry.itemId && entry.position !== part.position ? "written" : "",
        entry.kind === "recap" ? "recap" : "",
      ].filter(Boolean);
      const about = entry.about ? `: ${cutText(entry.about, ABOUT_CHARS)}` : "";
      return `${entry.position}. ${cutText(entry.title, TITLE_CHARS)}${about}${marks.length ? ` (${marks.join(", ")})` : ""}`;
    })
    .join("\n");
  const written = outline.parts
    .filter((entry) => entry.itemId && entry.position !== part.position)
    .map((entry) => {
      const headings = (input.headings.get(entry.position) ?? []).map(
        (heading) => `"${cutText(heading, HEADING_CHARS)}"`,
      );
      const when = entry.position < part.position ? "before this part" : "after this part";
      const lines = [
        `Part ${entry.position}, ${cutText(entry.title, TITLE_CHARS)} (${when}). Sections: ${headings.slice(0, LENIENT_SECTIONS.max).join(", ") || "none"}.`,
      ];
      if (entry.summary) lines.push(`What it taught: ${cutText(entry.summary, SUMMARY_CHARS)}`);
      return lines.join("\n");
    });
  const held =
    input.session === "held"
      ? written.length
        ? "The parts already written are in this conversation, as you wrote them."
        : "No part is written yet."
      : undefined;
  const behind =
    input.session === "behind"
      ? "Earlier in this conversation you wrote parts of this lesson. This is what the lesson holds now. Where it differs from what you remember, this is right."
      : undefined;
  const owned = outline.parts
    .filter((entry) => entry.kind === "part" && entry.position !== part.position)
    .flatMap((entry) => {
      const list = (input.owned?.get(entry.position) ?? []).slice(0, OWNED_HEADINGS).map((heading) => cutText(heading, 60));
      return list.length ? [`- Part ${entry.position}: ${cutText(list.join("; "), 200)}`] : [];
    });
  const head = [
    behind,
    `Topic: ${cutText(input.topic, TOPIC_CHARS)}`,
    place,
    input.again ? "This part is written again. Drop the text you wrote for it before: only the one you write now stays." : undefined,
    `The lesson's parts:\n${plan}`,
    outline.thread ? `The case the lesson returns to: ${cutText(outline.thread, THREAD_CHARS)}` : undefined,
    owned.length ? `What the other parts teach from (leave it to them, and link to it in a few words where it helps):\n${owned.join("\n")}` : undefined,
    held ?? (written.length ? `Parts already written:\n\n${written.join("\n\n")}` : "No part is written yet."),
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n\n");
  if (part.kind === "recap" || input.passages.length === 0) return head;
  const label = "\n\nMaterial of this part:\n\n";
  const bound = CONTEXT_CHARS - PROBLEMS_CHARS;
  let budget = bound - head.length - label.length;
  let request = `${head}${label}${fittedMaterial(input.passages, budget)}`;
  // The size is measured, not trusted: a request still over the bound is fitted again with less room for material.
  for (let round = 0; request.length > bound && round < 3; round++) {
    budget -= request.length - bound;
    request = `${head}${label}${fittedMaterial(input.passages, budget)}`;
  }
  return request;
}

/** The problems of a reply, as both asks list them. */
function problemList(problems: readonly string[]): string {
  const list = problems.map((problem) => `- ${problem}`).join("\n");
  return `Problems with your previous reply:\n${Array.from(list).slice(0, PROBLEMS_CHARS - 40).join("")}`;
}

/** The second ask: the same request with the problems of the first reply. */
export function partRetry(request: string, problems: readonly string[]): string {
  return `${request}\n\n${problemList(problems)}`;
}

/** The second ask in the session that holds the first reply and the request it answers: only the problems. */
export function partProblems(problems: readonly string[]): string {
  return `${problemList(problems)}\n\nWrite the part again, from its first sentence to its last block, with no word about what you changed.`;
}

export type WritePartInput = {
  planId: string;
  topicId: string;
  position: number;
  wording?: Wording;
  /**
   * Write the part again although it is written: `level` at the level the student chose, which the outline keeps for
   * the parts written after it, `again` at the level of its text ("Riscrivi questa parte").
   */
  rewrite?: PartRewrite;
  /**
   * The part ahead of the one the student reads, written at the outline's level of the moment: it never sets the
   * outline's level, which the student may change while it is written.
   */
  ahead?: boolean;
  selection?: GenerateInput["selection"];
  run?: GenerateInput["run"];
  signal?: AbortSignal;
  /** Runs figure code, as for `writeLesson`; null turns figures off. */
  python?: FigureRunner | null;
  /** Whether a part after the first gets the review; `PART_REVIEW` when left out. */
  review?: boolean;
  /** Told what the pass did, once the part's text is final and before it is saved. */
  onReview?: (report: PartReview) => void;
};

const PART_VERSION = templateVersion("lesson.part");

/**
 * Writes the part at `position` of the topic's live outline and returns the outline with it, or returns the outline as
 * it is when that part is already written. One call, and one more with the problems when `partShape` rejects the
 * reply; a second reply it cannot accept fails with `lesson-part-invalid`. A part after the first, unless it is a rewrite
 * the student waits for, then gets the review (`partReview.ts`): a reviewer call lists defects, each with the exact
 * text to replace and its corrected text, and code applies each correction that leaves a part `partShape` accepts. A
 * failure or a timeout keeps the part as written, and only the student's Stop ends the write. The part is saved as a
 * lesson item (template
 * `lesson.part`, the part's id in its cache key) together with the part's item, summary and measured minutes, in one
 * transaction once figures are drawn, so an engine error, a cancel or a quit before that leaves nothing of it.
 */
export async function writePart(db: Database.Database, input: WritePartInput): Promise<Outline> {
  requireTopic(db, input.planId, input.topicId);
  const outline = liveOutline(db, input.topicId);
  const part = outline?.parts.find((entry) => entry.position === input.position);
  if (!outline || !part) throw new Error("part-missing");
  if (part.itemId && !input.rewrite) return outline;
  // The part is written in the topic's lesson session. Two processes on one session would each continue it from the same
  // point, so a part asked while another is written in the session does not wait and does not share it: it runs on its own
  // as a call the tool does not keep (where it can), with the whole request, and the session is left behind the lesson.
  return withSession(db, lessonOwner(input.topicId), (session) => writePartIn(db, input, session));
}

async function writePartIn(db: Database.Database, input: WritePartInput, session: SessionHandle): Promise<Outline> {
  // The figure runner is awaited first: everything the request and the session's marker are made of is read after it, in
  // one synchronous stretch, so the two describe the same state of the lesson.
  const drawer = await figureRunner(input.python);
  // What another call did since the checks above, while this one was getting its session: the outline may have been
  // replaced, or the part written.
  const outline = liveOutline(db, input.topicId);
  const part = outline?.parts.find((entry) => entry.position === input.position);
  if (!outline || !part) throw new Error("part-missing");
  if (part.itemId && !input.rewrite) return outline;
  // The text this write replaces: none for a part not written yet.
  const before = part.itemId;
  const { context, passages, grounded, key } = partContext(db, input, outline, part, input.wording);
  // The item this write saves into, as it is now: "Riscrivi questa parte" saves into the item the part shows, which a
  // section rewrite may change while this call runs.
  const target = db
    .prepare("SELECT id, body_json AS body FROM items WHERE plan_id = ? AND kind = 'lesson' AND json_extract(body_json, '$.cacheKey') = ?")
    .get(input.planId, key) as { id: string; body: string } | undefined;
  const { title: topic, tree } = db.prepare("SELECT title, tree_json AS tree FROM topics WHERE id = ?").get(input.topicId) as {
    title: string;
    tree: string | null;
  };
  const headings = otherHeadings(db, outline, part);
  // A session keeps the system prompt it was opened under: one asked under another, such as a part at another level, starts a new one.
  const system = [lessonSystem(context, grounded, drawer?.kinds ?? [], "lesson.part"), interestsLine(db)]
    .filter(Boolean)
    .join("\n");
  const base = { topic, covers: topicTree(tree).subtopics, outline, part, headings, owned: ownedHeadings(db, input.topicId, outline, part), passages };
  // The lesson as the messages below describe it, which is what the session knows once this part is in it.
  const known = lessonEntries(db, outline);
  // A session that holds the lesson as it is now needs only the part's place and material; one that does not is told
  // what the lesson holds. A session of no use to this call (none, or lost) gets the whole request.
  const whole = partRequest(base);
  const holds = session.inStep(heldState(outline.id, withText(known)), system);
  const next = partRequest({
    ...base,
    session: holds ? "held" : "behind",
    ...(before ? { again: true } : {}),
  });
  /**
   * What the session that answers holds of the other written parts: all their texts (it was in step), the ones it held at
   * its last keep (it was told the lesson by summaries), or none (a new session, told by summaries).
   */
  let basis: "all" | "kept" | "none" = "none";
  const selection = input.selection ?? selectionFor(db, "lesson");
  // The review follows on a part the student is not waiting for.
  const reviewed = (input.review ?? PART_REVIEW) && part.position > 1 && !(input.rewrite && !input.ahead);
  let problems: string[] = [];
  let shaped: Extract<PartShape, { ok: true }> | null = null;
  let engine: { provider: string; model: string } | null = null;
  /** Whether the reply was accepted as a second reply. */
  let lenient = false;
  for (let ask = 0; ask < 2 && !shaped; ask++) {
    const retry = problems.length > 0;
    // Every bound above keeps a request within this; a request over it is a bug, and no call is made.
    if ((retry ? partRetry(whole, problems) : whole).length > CONTEXT_CHARS || next.length > CONTEXT_CHARS)
      throw new Error("lesson-part-too-long");
    const result = await session.generate({
      selection,
      // Writing at low effort is where the time goes down; the review after every later part is the careful second look,
      // at the chosen effort.
      ...(input.rewrite ? {} : { lowEffort: "part" }),
      run: input.run,
      signal: input.signal,
      system,
      fresh: retry ? partRetry(whole, problems) : whole,
      // The session holds the request and the reply the problems are about, if the session that got them is the one resumed.
      followUp: retry ? partProblems(problems) : next,
      continuesLast: retry,
    });
    input.signal?.throwIfAborted();
    // A retry that continues the session goes on from what the first ask left there; one in a new session got summaries.
    basis = !result.continued ? "none" : retry ? basis : holds ? "all" : "kept";
    const checked = partShape(result.text, {
      kind: part.kind,
      headings: [...headings.values()].flat(),
      last: ask === 1,
      reviewed,
    });
    if (checked.ok) {
      shaped = checked;
      engine = { provider: result.provider, model: result.model };
      lenient = ask === 1;
    } else problems = checked.problems;
  }
  if (!shaped || !engine) throw new Error("lesson-part-invalid");

  // The review's corrections are applied by code, so the session's last
  // reply stays the part as written.
  const review = notReviewed();
  /** The part saved differs from the session's last reply: a correction was applied. */
  let unsaved = false;
  if (reviewed) {
    review.ran = true;
    const started = Date.now();
    try {
      const result = await generate({
        selection,
        run: input.run,
        signal: input.signal ? AbortSignal.any([input.signal, AbortSignal.timeout(REVIEW_MS)]) : AbortSignal.timeout(REVIEW_MS),
        schema: reviewReply,
        // The parts are written at low effort with no planning, so this call, made while the student reads the part before,
        // is where the thinking goes: at the chosen effort it left two major errors in two runs of nine lessons, at low effort
        // four in one.
        system: reviewSystem(context.language),
        prompt: reviewPrompt(topic, outline, part, shaped, passages),
      });
      const asWritten = shaped;
      const blocks = (text: string) =>
        parseSmartText(text).flatMap((segment) => (segment.type === "block" ? [segment.block.kind] : []));
      // A correction must leave a part `partShape` takes as it took the part, with its question and its takeaway.
      const check = (text: string) => {
        const checked = partShape(text, { kind: part.kind, headings: [...headings.values()].flat(), last: lenient, reviewed });
        return checked.ok && checked.flaws.length <= asWritten.flaws.length && (checked.question || !asWritten.question) && (checked.summary !== null || asWritten.summary === null)
          ? checked
          : null;
      };
      // It must also keep every block, of its kind, that the corrections before it left: a block whose JSON no longer reads
      // is dropped from the page without a word.
      let kept = blocks(asWritten.markdown);
      const accept = (text: string) => {
        const checked = check(text);
        if (!checked) return false;
        const now = blocks(checked.markdown);
        const count = (kinds: string[], kind: string) => kinds.filter((other) => other === kind).length;
        if (kept.some((kind) => count(now, kind) < count(kept, kind))) return false;
        kept = now;
        return true;
      };
      const patched = applyDefects(
        withTakeaway(asWritten.markdown, asWritten.summary),
        result.data as ReviewReply,
        accept,
        asWritten.flaws.length,
      );
      review.listed = patched.listed;
      const corrected = patched.listed.some((defect) => defect.status === "applied") ? check(patched.text) : null;
      if (corrected) {
        shaped = corrected;
        unsaved = true;
      }
    } catch (error) {
      // Only the student's Stop ends the write; any other failure keeps the part as written.
      if (input.signal?.aborted) throw error;
      review.reviewError = error instanceof Error ? error.message : String(error);
    }
    review.reviewMs = Date.now() - started;
  }
  input.onReview?.(review);
  const { markdown, figures } = await withFigures(shaped.markdown, drawer, {
    signal: input.signal,
    fix: figureFixer({ selection, run: input.run, signal: input.signal }),
  });
  input.signal?.throwIfAborted();
  const passageIds = passages.map((passage) => passage.id);
  const summary = shaped.summary ?? (part.about || null);
  const minutes = partMinutes(shaped.words);
  let saved = false;
  db.transaction(() => {
    // The outline may have been retired, or the part written (or written again) by another job, while this one
    // waited for the engine.
    const current = db
      .prepare(
        `SELECT p.item_id FROM lesson_parts p JOIN lesson_outlines o ON o.id = p.outline_id
         WHERE p.id = ? AND o.retired_at IS NULL`,
      )
      .get(part.id) as { item_id: string | null } | undefined;
    if (!current || current.item_id !== before) return;
    if (target && itemBody(db, target.id) !== target.body) throw new Error("lesson-changed");
    const itemId = saveLesson(db, {
      planId: input.planId,
      topicId: input.topicId,
      kind: "lesson",
      key,
      markdown,
      passageIds,
      engine,
      prompt: promptProvenance("lesson.part"),
      grounding: grounded ? "sources" : "general",
      figures,
    });
    pointPart(db, part.id, itemId, summary, minutes);
    if (input.rewrite === "level" && !input.ahead) setOutlineWording(db, outline.id, context.wording);
    saved = true;
  })();
  // The session wrote this part, and the lesson holds it. What the session knows is this part's text and the texts of the
  // other parts it received, not a part another writer saved meanwhile, nor one it was told about only by its summary: a
  // session that holds every text gets only the next part's place and material, one that does not is told the lesson.
  if (saved) {
    const written = liveOutline(db, input.topicId)?.parts.find((entry) => entry.position === input.position)?.itemId;
    const earlier = heldEntries(session.kept, outline.id);
    if (written)
      session.keep(
        heldState(
          outline.id,
          withText(known).map(([position, itemId, text]): HeldEntries[number] =>
            position === input.position
              ? [position, written, unsaved ? SUMMARY_ONLY : contextHash(itemBody(db, written) ?? "")]
              : !itemId || basis === "all" || (basis === "kept" && earlier.get(position) === `${itemId}:${text}`)
                ? [position, itemId, text]
                : [position, itemId, SUMMARY_ONLY],
          ),
        ),
      );
  }
  return liveOutline(db, input.topicId) ?? outline;
}

// Level and rewrites on a part. A part's text at each level is its own lesson item, because the level is in the cache
// key; the part points at the one the student reads. The other texts stay, with their answers, and are still the
// part's: their template is `lesson.part` and their cache key's scope is the part's id, which is how a topic's finished
// items, the delete count, plan files and mastery tell them from a lesson of their own. A rewrite changes no part's
// `done_at`: a part done stays done. A part not done gets the minutes of its new text; a done one keeps the minutes it
// was counted with.

/** How a written part is written again: at a level the student chose, or at the level it has. */
export type PartRewrite = "level" | "again";

/** Everything a part's call and its cache key are made of, at `wording` or else at the outline's level. */
function partContext(
  db: Database.Database,
  input: { planId: string; topicId: string },
  outline: Outline,
  part: OutlinePart,
  wording: Wording | undefined,
) {
  const stored = wordings.find((entry) => entry === outline.wording);
  const context = modelContext(db, input.planId, input.topicId, wording ?? stored);
  // Passages that left the topic since it was planned are not taught.
  const own = new Set(part.passageIds);
  const passages = part.kind === "recap" ? [] : outlinePassages(db, input.topicId).filter((passage) => own.has(passage.id));
  const grounded =
    part.kind === "recap" ? outline.parts.some((entry) => entry.passageIds.length > 0) : passages.length > 0;
  const key = cacheKey({
    kind: "lesson",
    scopeId: part.id,
    passageIds: passages.map((passage) => passage.id),
    promptVersion: [PART_VERSION, context.wording, context.education, context.school, context.course, context.language].join("|"),
  });
  return { context, passages, grounded, key };
}

/** The ## headings of the other written parts of the outline, by position. */
function otherHeadings(db: Database.Database, outline: Outline, part: OutlinePart): Map<number, string[]> {
  return new Map(
    outline.parts.flatMap((entry) =>
      entry.itemId && entry.position !== part.position ? [[entry.position, itemHeadings(db, entry.itemId)] as const] : [],
    ),
  );
}

/** The material's section headings each other teaching part teaches from, by position, each heading once. */
function ownedHeadings(db: Database.Database, topicId: string, outline: Outline, part: OutlinePart): Map<number, string[]> {
  const sections = new Map(outlinePassages(db, topicId).map((passage) => [passage.id, passage.section]));
  return new Map(
    outline.parts.flatMap((entry) => {
      if (entry.kind !== "part" || entry.position === part.position) return [];
      const seen = new Set<string>();
      const list = entry.passageIds.flatMap((id) => {
        const section = sections.get(id)?.trim();
        const key = section ? foldHeading(section) : "";
        if (!section || !key || seen.has(key)) return [];
        seen.add(key);
        return [section];
      });
      return list.length ? [[entry.position, list] as const] : [];
    }),
  );
}

/**
 * The reviewer's request for a part: its place and plan, what the written parts before it taught, the part with its
 * takeaway, and its material in what the bound leaves (at least `SECTION_MATERIAL_CHARS`).
 */
function reviewPrompt(
  topic: string,
  outline: Outline,
  part: OutlinePart,
  shaped: Extract<PartShape, { ok: true }>,
  passages: readonly OutlinePassage[],
): string {
  const teaching = outline.parts.filter((entry) => entry.kind === "part").length;
  const place =
    part.kind === "recap"
      ? `This is the recap part, after the ${teaching} parts: it recaps the whole topic.`
      : `Part ${part.position} of ${teaching}: ${cutText(part.title, TITLE_CHARS)}.${part.about ? ` Its plan: ${cutText(part.about, ABOUT_CHARS)}` : ""}`;
  const earlier = outline.parts
    .filter((entry) => entry.itemId && entry.position < part.position)
    .map((entry) => `Part ${entry.position}, ${cutText(entry.title, TITLE_CHARS)}: ${entry.summary ? cutText(entry.summary, SUMMARY_CHARS) : "(no summary)"}`);
  const draft = {
    topic: cutText(topic, TOPIC_CHARS),
    place,
    earlier,
    part: shaped.markdown,
    takeaway: shaped.summary,
    flaws: shaped.flaws,
  };
  if (passages.length === 0) return reviewRequest({ ...draft, material: "" });
  const room = Math.max(SECTION_MATERIAL_CHARS, CONTEXT_CHARS - reviewRequest({ ...draft, material: "" }).length);
  return reviewRequest({ ...draft, material: fittedMaterial(passages, room) });
}

/**
 * Points a part at its text, with the text's summary, which also goes into the item so a level read again finds it.
 * Minutes change only on a part not done, so today's minutes do not move under a part already counted. A part with a
 * text loses the mark of a failed or cancelled write.
 */
function pointPart(db: Database.Database, partId: string, itemId: string, summary: string | null, minutes: number) {
  db.prepare("UPDATE items SET body_json = json_set(body_json, '$.summary', ?) WHERE id = ?").run(summary, itemId);
  db.prepare(
    `UPDATE lesson_parts SET item_id = ?, summary = ?, minutes = CASE WHEN done_at IS NULL THEN ? ELSE minutes END,
       write_failed_at = NULL
     WHERE id = ?`,
  ).run(itemId, summary, minutes, partId);
}

function setOutlineWording(db: Database.Database, outlineId: string, wording: Wording) {
  db.prepare("UPDATE lesson_outlines SET wording = ? WHERE id = ?").run(wording, outlineId);
}

/** The level a part's text was written at, from its cache key; undefined for a key that names none. */
export function keyWording(key: string | null | undefined): Wording | undefined {
  if (!key) return undefined;
  try {
    const version = (JSON.parse(key) as { promptVersion?: unknown }).promptVersion;
    const level = typeof version === "string" ? version.split("|")[1] : undefined;
    return wordings.find((entry) => entry === level);
  } catch {
    return undefined;
  }
}

/** The level of a saved item's text, read from its cache key. */
export function itemWording(db: Database.Database, itemId: string): Wording | undefined {
  return keyWording(
    db.prepare("SELECT json_extract(body_json, '$.cacheKey') FROM items WHERE id = ?").pluck().get(itemId) as
      | string
      | null
      | undefined,
  );
}

/**
 * The student chose `wording` on a written part of the live outline. The outline keeps the level, so the parts written
 * after it use it too. `kept`: the part's text is at that level already. `reused`: a text of the part at that level was
 * written before, and the part points at it again, with no call. `write`: the part must be written again at that level,
 * which the caller starts as a job; the outline takes the level once that text is saved.
 */
export function choosePartLevel(
  db: Database.Database,
  input: { planId: string; topicId: string; position: number; wording: Wording },
): "kept" | "reused" | "write" {
  requireTopic(db, input.planId, input.topicId);
  const outline = liveOutline(db, input.topicId);
  const part = outline?.parts.find((entry) => entry.position === input.position);
  if (!outline || !part?.itemId) throw new Error("part-missing");
  const { key } = partContext(db, input, outline, part, input.wording);
  return db.transaction(() => {
    if (itemWording(db, part.itemId!) === input.wording) {
      setOutlineWording(db, outline.id, input.wording);
      return "kept" as const;
    }
    const saved = db
      .prepare(
        `SELECT id, json_extract(body_json, '$.markdown') AS markdown, json_extract(body_json, '$.summary') AS summary
         FROM items WHERE plan_id = ? AND kind = 'lesson' AND prompt_template = 'lesson.part'
           AND engine_provider IS NOT NULL AND json_extract(body_json, '$.cacheKey') = ?`,
      )
      .get(input.planId, key) as { id: string; markdown: string; summary: string | null } | undefined;
    if (!saved) return "write" as const;
    pointPart(db, part.id, saved.id, saved.summary ?? (part.about || null), partMinutes(partWords(saved.markdown)));
    setOutlineWording(db, outline.id, input.wording);
    return "reused" as const;
  })();
}

/** Whether the part's text is at another level than the one the student chose on the outline. */
export function partOffLevel(db: Database.Database, outline: Outline, part: OutlinePart): boolean {
  const chosen = wordings.find((entry) => entry === outline.wording);
  return Boolean(chosen && part.itemId && itemWording(db, part.itemId) !== chosen);
}

export type PartSectionInput = {
  planId: string;
  topicId: string;
  position: number;
  section: number;
  note?: string;
  selection?: GenerateInput["selection"];
  run?: GenerateInput["run"];
  signal?: AbortSignal;
  python?: FigureRunner | null;
};

/**
 * Rewrites one ## section of a written part and keeps the part's shape: the whole text with the new section must pass
 * `partShape` as a written part does (sections, the question at the end, the length, headings of its own), with one
 * more ask when it does not. The new takeaway becomes the part's summary; a second reply without one keeps the summary
 * it had, and a second reply that lost the part's question fails, so a part never loses what finishes it. Saved in the
 * part's own item, with the rest of its text, its figures and its answers as they were; a failure changes nothing.
 */
export async function rewritePartSection(db: Database.Database, input: PartSectionInput): Promise<LessonResult> {
  requireTopic(db, input.planId, input.topicId);
  const outline = liveOutline(db, input.topicId);
  const part = outline?.parts.find((entry) => entry.position === input.position);
  if (!outline || !part) throw new Error("part-missing");
  const saved = part.itemId ? loadLessonById(db, { planId: input.planId, topicId: input.topicId, itemId: part.itemId }) : null;
  if (!saved?.provider || !saved.key) throw new Error("lesson-missing");
  // The text as stored when the rewrite starts: another rewrite of the part saving first changes it.
  const body = itemBody(db, saved.itemId);
  const sections = smartSections(saved.markdown);
  const section = sections[input.section];
  if (!section) throw new Error("section-missing");
  const { context, passages, grounded } = partContext(db, input, outline, part, keyWording(saved.key));
  const lines = saved.markdown.split("\n");
  const closes = input.section === sections.length - 1;
  const asked = partQuestions(parseSmartText(saved.markdown), part.kind).length > 0;
  const topic = db.prepare("SELECT title FROM topics WHERE id = ?").pluck().get(input.topicId) as string;
  const headings = otherHeadings(db, outline, part);
  const teaching = outline.parts.filter((entry) => entry.kind === "part").length;
  const note = input.note?.replace(/\s+/g, " ").trim().slice(0, 500);
  const question =
    part.kind === "recap"
      ? `End the section with the part's one pyxis-recap of ${RECAP_QUESTIONS} questions across the parts.`
      : closes && asked
        ? "This section ends the part: end it with exactly one pyxis-check on this part's idea."
        : "Write no pyxis-check and no pyxis-recap in it.";
  const asks = [
    `Topic: ${cutText(topic, TOPIC_CHARS)}`,
    part.kind === "recap"
      ? "This is the recap part of the lesson."
      : `Part ${part.position} of ${teaching}: ${cutText(part.title, TITLE_CHARS)}.`,
    `This part's sections: ${sections.map((entry) => cutText(entry.title, HEADING_CHARS)).join(" | ")}`,
    `Rewrite only the section "${cutText(section.title, HEADING_CHARS)}" so it teaches better. Return only the new section, starting with its ## heading, about as long as it is now. ${question} Then add one pyxis-takeaway block, {"text": "..."}, on what the student learns from the whole part with the new section, in at most two sentences.`,
    note ? `The student asked: ${JSON.stringify(note)}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  const label = "\n\nMaterial of this part:\n\n";
  // The request stays within the bound that every part call keeps, with room for the problems of a second ask. The part
  // is sent whole when it fits with some of its material; a longer one keeps the section to rewrite whole and only the
  // headings of the others, and is cut only when that section alone is too long. The material gets what is left.
  const bound = CONTEXT_CHARS - PROBLEMS_CHARS;
  const intro = "\n\nThe whole part as it is now:\n\n";
  const room = bound - asks.length - intro.length - (passages.length > 0 ? label.length + SECTION_MATERIAL_CHARS : 0);
  const shown =
    saved.markdown.length <= room
      ? saved.markdown
      : cutText(
          sections
            .map((entry, index) =>
              index === input.section ? lines.slice(entry.start, entry.end).join("\n") : `${lines[entry.start]}\n\n[…]`,
            )
            .join("\n\n"),
          Math.max(0, room),
        );
  // Number each passage to match `saved.passageIds` so any [Pn] in the rewritten section points at the stored passage.
  const savedIndex = new Map(saved.passageIds.map((id, index) => [id, index + 1]));
  const material = saved.passageIds.length > 0 ? passages.filter((passage) => savedIndex.has(passage.id)) : passages;
  const citations = material.map((passage, index) => savedIndex.get(passage.id) ?? index + 1);
  const head = `${asks}${intro}${shown}`;
  let request = head;
  if (material.length > 0) {
    let budget = bound - head.length - label.length;
    request = `${head}${label}${fittedMaterial(material, budget, citations)}`;
    // Measured as `partRequest` does: a request still over the bound is fitted again with less room for material.
    for (let round = 0; request.length > bound && round < 3; round++) {
      budget -= request.length - bound;
      request = `${head}${label}${fittedMaterial(material, budget, citations)}`;
    }
  }
  const drawer = await figureRunner(input.python);
  const system = [lessonSystem(context, grounded, drawer?.kinds ?? [], "lesson.part"), interestsLine(db)].filter(Boolean).join("\n");
  const selection = input.selection ?? selectionFor(db, "lesson");
  let problems: string[] = [];
  let shaped: Extract<PartShape, { ok: true }> | null = null;
  let engine: { provider: string; model: string } | null = null;
  for (let ask = 0; ask < 2 && !shaped; ask++) {
    const prompt = problems.length > 0 ? partRetry(request, problems) : request;
    // As in `writePart`: the bounds above keep a request within this, and none is sent over it.
    if (prompt.length > CONTEXT_CHARS) throw new Error("lesson-part-too-long");
    const result = await generate({
      selection,
      run: input.run,
      signal: input.signal,
      system,
      prompt,
    });
    input.signal?.throwIfAborted();
    let text = lessonText(result.text);
    if (text && !/^##\s/.test(text)) text = `${lines[section.start]}\n\n${text}`;
    const checked = text
      ? partShape(replaceSection(saved.markdown, input.section, text), {
          kind: part.kind,
          headings: [...headings.values()].flat(),
          last: ask === 1,
        })
      : { ok: false as const, problems: ["The reply was empty."] };
    if (checked.ok && (checked.question || !asked)) {
      shaped = checked;
      engine = { provider: result.provider, model: result.model };
    } else problems = checked.ok ? ["The part no longer ends with its question. Keep it."] : checked.problems;
  }
  if (!shaped || !engine) throw new Error("lesson-part-invalid");
  // Figures the rest of the part already has keep their images; a new one in the rewritten section is drawn.
  const { markdown, figures } = await withFigures(shaped.markdown, drawer, {
    known: saved.figures,
    signal: input.signal,
    fix: figureFixer({ selection, run: input.run, signal: input.signal }),
  });
  input.signal?.throwIfAborted();
  const summary = shaped.summary ?? part.summary;
  db.transaction(() => {
    // The part may have been written again meanwhile: the section was of the text it had then.
    const still = db.prepare("SELECT 1 FROM lesson_parts WHERE id = ? AND item_id = ?").get(part.id, saved.itemId);
    if (!still) throw new Error("lesson-missing");
    // Saved over a text another rewrite changed meanwhile, this one would undo that change: the student tries again.
    if (itemBody(db, saved.itemId) !== body) throw new Error("lesson-changed");
    saveLesson(db, {
      planId: input.planId,
      topicId: input.topicId,
      kind: "lesson",
      key: saved.key!,
      markdown,
      passageIds: saved.passageIds,
      engine,
      prompt: promptProvenance("lesson.part"),
      grounding: grounded ? "sources" : "general",
      figures,
    });
    pointPart(db, part.id, saved.itemId, summary, partMinutes(shaped.words));
  })();
  return {
    markdown,
    passageIds: saved.passageIds,
    itemId: saved.itemId,
    wording: context.wording,
    ...(Object.keys(figures).length ? { figures } : {}),
    ...(grounded ? {} : { general: true }),
  };
}

/**
 * The written parts of a topic's live outline joined in reading order, for export: each under its title as a ##
 * heading, its own headings one level down, or a one-part topic's text as it is. The passages are the ones the saved
 * parts were written from, which leave out material removed between planning and writing. Null when no part is written.
 */
export function partsMarkdown(db: Database.Database, topicId: string): { markdown: string; passageIds: string[] } | null {
  const outline = liveOutline(db, topicId);
  const written = outline?.parts.filter((part) => part.itemId) ?? [];
  if (!outline || written.length === 0) return null;
  const read = db.prepare("SELECT json_extract(body_json, '$.markdown') AS markdown FROM items WHERE id = ?").pluck();
  const cited = db
    .prepare(
      `SELECT ip.passage_id FROM item_passages ip JOIN passages p ON p.id = ip.passage_id
       WHERE ip.item_id = ? ORDER BY p.created_at, p.id`,
    )
    .pluck();
  const single = outline.parts.length === 1;
  const texts: string[] = [];
  const passageIds = new Set<string>();
  for (const part of written) {
    const markdown = read.get(part.itemId) as string | null | undefined;
    if (!markdown) continue;
    texts.push(partSection(part.title, markdown, single));
    for (const id of cited.all(part.itemId) as string[]) passageIds.add(id);
  }
  if (texts.length === 0) return null;
  return { markdown: texts.join("\n\n"), passageIds: [...passageIds] };
}

/** A part as the exported lesson shows it: under its title, or as it is when it is the whole lesson. */
export const partSection = (title: string, markdown: string, single: boolean): string =>
  single ? markdown : `## ${title}\n\n${demoteHeadings(markdown)}`;

/** Every Markdown heading outside code one level down, so a part's sections sit under the part's title. */
function demoteHeadings(markdown: string): string {
  let fence: string | null = null;
  return markdown
    .split("\n")
    .map((line) => {
      const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
      if (marker) {
        if (!fence) fence = marker;
        else if (line.trim()[0] === fence[0] && line.trim().length >= fence.length && /^[`~]+$/.test(line.trim()))
          fence = null;
        return line;
      }
      return !fence && /^#{1,5}\s/.test(line) ? `#${line}` : line;
    })
    .join("\n");
}
