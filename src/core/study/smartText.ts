import type Database from "better-sqlite3";
import { appendEvent } from "../events";
import { recordStep } from "../plans/steps";
import { finishPart, partQuestions } from "./partProgress";
import { partOfText } from "./partText";
import {
  finalRecap,
  stripPassageRefs,
  parseSmartText,
  smartQuestions,
  type SmartSegment,
} from "../../shared/smart-text";

type SmartItem = {
  id: string;
  plan_id: string;
  topic_id: string | null;
  kind: "lesson" | "intro";
};

/**
 * The student's saved pick for each answered question of one lesson or introduction, by question id, as an index into
 * the options as shown. An answer saved before options were rearranged holds the model's own index; it is moved to
 * where that option sits now, so an earlier answer stays on the option the student chose.
 */
export function smartAnswers(
  db: Database.Database,
  itemId: string,
): Record<string, number> {
  const rows = db
    .prepare(
      `SELECT payload_json FROM learning_events
       WHERE item_id = ? AND kind = 'answer_given' AND json_extract(payload_json, '$.evidenceKind') = 'check'
       ORDER BY created_at, id`,
    )
    .all(itemId) as Array<{ payload_json: string }>;
  if (!rows.length) return {};
  const item = db
    .prepare(`SELECT kind, body_json FROM items WHERE id = ?`)
    .get(itemId) as { kind: string; body_json: string } | undefined;
  const questions: ReturnType<typeof smartQuestions> = item
    ? smartQuestions(parseSmartText(markdownOf(item.body_json, item.kind)))
    : new Map();
  const answers: Record<string, number> = {};
  for (const row of rows) {
    const payload = JSON.parse(row.payload_json) as {
      blockId?: string;
      pick?: number;
      shown?: boolean;
    };
    if (!payload.blockId || typeof payload.pick !== "number" || payload.blockId in answers)
      continue;
    const moved = payload.shown ? -1 : questions.get(payload.blockId)?.order.indexOf(payload.pick);
    answers[payload.blockId] = moved != null && moved >= 0 ? moved : payload.pick;
  }
  return answers;
}

/**
 * Where each question of a plan's lessons and introductions sits in its current text, by item and question id: its
 * index among the item's questions. A question that a rewrite removed has no place.
 */
export function questionPlaces(
  db: Database.Database,
  planId: string,
): Map<string, Map<string, number>> {
  const items = db
    .prepare(`SELECT id, kind, body_json FROM items WHERE plan_id = ? AND kind IN ('lesson', 'intro')`)
    .all(planId) as Array<{ id: string; kind: string; body_json: string }>;
  return new Map(
    items.map((item) => [
      item.id,
      new Map(
        [...smartQuestions(parseSmartText(markdownOf(item.body_json, item.kind))).keys()].map(
          (id, index) => [id, index],
        ),
      ),
    ]),
  );
}

/**
 * The text the reader is shown, which the question ids are made from. The page shows an introduction without the
 * passage references an older one carried (see `plans.intro`), so they are removed here too: core and page then
 * always hash the same text.
 */
export const markdownOf = (bodyJson: string, kind: string) => {
  const markdown = (JSON.parse(bodyJson) as { markdown?: string }).markdown ?? "";
  return kind === "intro" ? stripPassageRefs(markdown) : markdown;
};

/**
 * The questions whose answers finish the reading: the closing recap of a lesson. An introduction has only quick
 * checks, so answering all of them finishes it. Without these the student finishes with "Mark as done".
 */
function finishingQuestions(
  segments: SmartSegment[],
  kind: "lesson" | "intro",
): string[] {
  const recap = finalRecap(segments);
  if (recap) return recap.questions.map((question) => question.id);
  return kind === "intro" ? [...smartQuestions(segments).keys()] : [];
}

/** Records the lesson or the introduction as read on the path, whichever topic it is on. */
function completeReading(
  db: Database.Database,
  planId: string,
  kind: "lesson" | "intro",
  topicId: string | null,
  itemId?: string,
) {
  try {
    recordStep(db, planId, { activity: kind, topicId, itemId });
  } catch (err) {
    // A lesson on a topic archived since keeps its answers; there is no path step to add.
    if (!(err instanceof Error) || err.message !== "topic-missing") throw err;
  }
}

/**
 * Records one answer to a quick check or recap question. It counts as light mastery evidence for the lesson's topic,
 * and the first answer stays: answering again returns the saved result. Answering the last finishing question
 * completes the reading.
 *
 * A part of a lesson in parts is finished by its own questions instead (see `partQuestions`), right or wrong, and the
 * answer then says `partDone`; `finished` is true when that part finishes the topic's lesson. Only a part's answer
 * carries `partDone`, so any other lesson answers exactly as before.
 */
export function answerSmartCheck(
  db: Database.Database,
  input: { planId: string; itemId: string; blockId: string; pick: number },
  now = Date.now(),
): { correct: boolean; pick: number; finished: boolean; partDone?: boolean } {
  const item = db
    .prepare(
      `SELECT id, plan_id, topic_id, kind, body_json FROM items WHERE id = ? AND plan_id = ? AND kind IN ('lesson', 'intro')`,
    )
    .get(input.itemId, input.planId) as
    | (SmartItem & { body_json: string })
    | undefined;
  if (!item) throw new Error("item-missing");
  const segments = parseSmartText(markdownOf(item.body_json, item.kind));
  const question = smartQuestions(segments).get(input.blockId);
  if (!question || input.pick < 0 || input.pick >= question.options.length)
    throw new Error("question-missing");
  return db.transaction(() => {
    const saved = smartAnswers(db, item.id);
    const pick = saved[input.blockId] ?? input.pick;
    const correct = pick === question.answer;
    if (saved[input.blockId] === undefined) {
      appendEvent(db, {
        kind: "answer_given",
        planId: item.plan_id,
        topicId: item.topic_id,
        itemId: item.id,
        payload: {
          blockId: input.blockId,
          pick,
          // The pick is an index into the options as shown; an event without this holds the model's own index.
          shown: true,
          score: correct ? 1 : 0,
          evidenceKind: "check",
        },
        at: now,
      });
      saved[input.blockId] = pick;
    }
    // A part's earlier wording finishes the part too: it is still a text of that part.
    const part = item.kind === "lesson" ? partOfText(db, item.id) : null;
    if (part) {
      const closing = partQuestions(segments, part.kind);
      const partDone = closing.includes(input.blockId) && closing.every((id) => saved[id] !== undefined);
      const finished = partDone && finishPart(db, part, now);
      return { correct, pick, finished, partDone };
    }
    const finishing = finishingQuestions(segments, item.kind);
    const finished =
      finishing.includes(input.blockId) &&
      finishing.every((id) => saved[id] !== undefined);
    if (finished) completeReading(db, item.plan_id, item.kind, item.topic_id, item.id);
    return { correct, pick, finished };
  })();
}

/**
 * The label of each [Pn] chip in a lesson, by passage order: the section path, else the paragraph, else "Pn", as Ask
 * labels its citations.
 */
export function smartCitations(db: Database.Database, passageIds: string[]): string[] {
  if (!passageIds.length) return [];
  const rows = db
    .prepare(
      `SELECT id, locator_json, section_path FROM passages
       WHERE id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(passageIds)) as Array<{
    id: string;
    locator_json: string | null;
    section_path: string | null;
  }>;
  const byId = new Map(rows.map((row) => [row.id, row]));
  return passageIds.map((id, index) => {
    const row = byId.get(id);
    const paragraph = row?.locator_json
      ? (JSON.parse(row.locator_json) as { paragraph?: string }).paragraph
      : undefined;
    return row?.section_path || paragraph || `P${index + 1}`;
  });
}

/** The sources and places of the passages a lesson was given, one place per passage, for the sources row under it. */
export function smartSources(db: Database.Database, passageIds: string[]) {
  if (!passageIds.length) return [];
  const rows = db
    .prepare(
      `SELECT p.id, p.source_id, p.locator_json, p.section_path, s.title, d.version
       FROM passages p JOIN sources s ON s.id = p.source_id LEFT JOIN source_documents d ON d.id = p.document_id
       WHERE p.id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(passageIds)) as Array<{
    id: string;
    source_id: string;
    locator_json: string | null;
    section_path: string | null;
    title: string;
    version: number | null;
  }>;
  const byId = new Map(rows.map((row) => [row.id, row]));
  const sources = new Map<
    string,
    {
      sourceId: string;
      title: string;
      places: Array<{
        passageId: string;
        page?: number;
        slide?: number;
        chapter?: number;
        picture?: number;
        section?: string;
        heading?: string;
        version?: number;
      }>;
    }
  >();
  for (const id of passageIds) {
    const row = byId.get(id);
    if (!row) continue;
    const locator = row.locator_json
      ? (JSON.parse(row.locator_json) as {
          page?: number;
          slide?: number;
          chapter?: number;
          picture?: number;
          heading?: string;
        })
      : {};
    // The coarsest place the reader can open: a page, a slide, a chapter, a picture, else the section heading.
    const place =
      locator.page != null
        ? { page: locator.page }
        : locator.slide != null
          ? { slide: locator.slide }
          : locator.chapter != null
            ? { chapter: locator.chapter }
            : locator.picture != null
              ? { picture: locator.picture }
              : row.section_path
                ? { section: row.section_path.slice(0, 120), ...(typeof locator.heading === "string" ? { heading: locator.heading.slice(0, 120) } : {}) }
                : {};
    const source = sources.get(row.source_id) ?? {
      sourceId: row.source_id,
      title: row.title,
      places: [],
    };
    sources.set(row.source_id, source);
    // Every passage keeps its place, two on one page included: the text cites each by its own number, and the sources
    // row lists their page once.
    source.places.push({ passageId: row.id, ...place, ...(row.version != null ? { version: row.version } : {}) });
  }
  return [...sources.values()].map((source) => ({
    ...source,
    places: source.places.sort(
      (a, b) =>
        (a.page ?? a.slide ?? a.chapter ?? a.picture ?? 0) -
        (b.page ?? b.slide ?? b.chapter ?? b.picture ?? 0),
    ),
  }));
}
