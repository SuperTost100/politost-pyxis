import type Database from "better-sqlite3";
import { z } from "zod";
import type { DeleteProposalView } from "../../shared/ipc";
import { SCHEMA_VERSION } from "../db/migrate";
import { GIVEN_UP } from "../jobs/runner";
import { deleteMap, listMaps, readStoredMap, storeMap, type StoredMap } from "../maps/store";
import { unfinishedActivities } from "../plans/unfinished";
import { jobRow } from "./jobs";
import { TOPIC_TITLE_MAX } from "../plans/topicsEdit";
import { chatExam } from "./proposePath";
import { digest, plainName, propose, ProposalStale, registerProposalKind, type ProposalContext, type ProposalKind } from "./proposals";
import { handedIn, matchTitle, quizTopic, restorableQuiz, restoreQuiz, undoQuiz, type QuizData, type QuizUndone } from "./quiz";
import { CHAT_MADE, VISIBLE } from "./readFlashcards";
import type { Tool, ToolTurn } from "./server";

/**
 * `propose_delete`: the model proposes to delete something, and the student deletes it or not (`proposals.ts`). Only
 * flashcards, a concept map of the chat's subject, or a quiz of the chat's exam that was not handed in may be proposed. Never
 * an exam, a source, a chat, a grade, or anything of the review history. What goes is found and counted by the app.
 * Flashcards are found by a topic of the chat's exam, by the subject outside its exams, as the ones this chat's tools
 * created, or (`set`) by the ids the model read with `read_flashcards`, as the ones any chat's tools created in the
 * subject, or as every card of the subject. Only those last three reach cards the student wrote, and the card counts them.
 *
 * Every deletion can be undone from the chat, and the card says so instead of "it cannot be undone":
 * - flashcards leave the deck by their own soft delete, which keeps their reviews, marked with this proposal
 *   (`cards.removed_by`): «Annulla» brings back only cards this deletion removed and nobody restored or removed again
 *   since, and says how many. A card the student wrote leaves the same way, so «Annulla» or Flashcard's deleted
 *   cards bring it back, while deleting it by hand in Flashcard deletes it for good;
 * - a map leaves Mappe whole, edits included, into the result's record, as «Annulla» on a map the chat made does, and
 *   comes back only while no map holds its id;
 * - a quiz leaves the exam with the answers given so far, into the result's record (`undoQuiz`), and comes back while
 *   its exam and its build can (`restorableQuiz`); a quiz with a grade is refused by `undoQuiz` itself.
 * A map's or a quiz's record lives with the chat's result row, so the outcome line says the undo is there while the chat is.
 */

export const DELETE_TOOL = "propose_delete";

/** The most cards one deletion may take; more are deleted in Flashcard, where the student sees them. */
export const CARDS_PER_DELETION = 200;

export const deleteInput = z
  .object({
    kind: z.enum(["flashcards", "map", "quiz"]).describe("What to delete."),
    topic: z
      .string()
      .max(320)
      .transform((text) => text.replace(/\s+/g, " ").trim())
      // Matched whole: a name cut short could match a shorter topic it begins with.
      .pipe(z.string().max(TOPIC_TITLE_MAX))
      .optional()
      .describe("For flashcards, the exam topic they are on, or this chat's subject for its flashcards that belong to no exam; for a quiz, the exam topic; for a map, its title."),
    made_in_chat: z
      .boolean()
      .optional()
      .describe("For flashcards: true for the cards your tools created in this chat, instead of a topic's."),
    card_ids: z
      .array(z.string().min(1).max(64))
      .min(1)
      .max(CARDS_PER_DELETION)
      .optional()
      .describe("For flashcards: the exact cards, by the ids read_flashcards gave, in any subject."),
    made_by_chats: z
      .boolean()
      .optional()
      .describe('For flashcards: true for every card your tools created in this chat\'s subject, in any chat ("the cards you made").'),
    whole_subject: z.boolean().optional().describe("For flashcards: true for every flashcard of this chat's subject, its exams' included."),
    include_hand_written: z
      .boolean()
      .optional()
      .describe("With whole_subject: true to take the cards the student wrote by hand too, only when their request clearly covers them."),
    subject: z
      .string()
      .max(400)
      // Trimmed only: a subject's name keeps the spaces inside it as the student typed them.
      .transform((text) => text.trim())
      .pipe(z.string().min(1).max(200))
      .optional()
      .describe("With made_by_chats or whole_subject: the subject by name. Leave it out for this chat's subject."),
  })
  .strict();

export const DELETE_DESCRIPTION = [
  "Proposes to delete flashcards, a concept map of this chat's subject, or a quiz of this chat's exam that the student has not handed in. It deletes nothing by itself: the student sees what would go, counted by Pyxis, as a card in your answer, and deletes it or not.",
  "Flashcards are named in one of these ways: `topic` (a topic of this chat's exam, or this chat's subject for its cards outside any exam; Pyxis's cards only), `made_in_chat` (the ones you created in this chat), `made_by_chats` (the ones your tools created in this chat's subject in any chat: what the student means by \"the cards you made\"), `whole_subject` (every card of this chat's subject, exams included), or `card_ids` (exact cards you read with read_flashcards, in any subject). Read the cards first when you have not seen them in this conversation.",
  "The cards the student wrote by hand are taken only by `card_ids`, or by `whole_subject` with `include_hand_written`, and only when the student's request clearly covers them. The result tells you how many of them are in the set: say that number in your sentence, and the card shows it too.",
  `At most ${CARDS_PER_DELETION} flashcards per deletion.`,
  "Call it only when the student asks to delete such a thing. Never call it on your own initiative, and never to make room for something new unless they asked.",
  "Nothing else can be deleted from the chat: not an exam, a source, a chat, a grade, a quiz already handed in, or the review history. Say so plainly when asked.",
  "One proposal of this kind per answer. After the call, say in one short sentence that you prepared it and that nothing is deleted until the student confirms on the card. Never say it is deleted: you will be told what the student chose in their next message.",
].join(" ");

type Cards = {
  kind: "flashcards";
  /** The exam and topic, or null for the cards this chat made. */
  planId: string | null;
  topicId: string | null;
  /** For the cards this chat made: the chat's exam or subject they are limited to. */
  scope: { planId: string } | { subjectId: string } | null;
  name: string | null;
  place: string;
  cardIds: string[];
  /** The cards' text, so an edit since makes the card stale. */
  contents: string;
  reviewed: number;
  /** The cards the student wrote that stay. */
  handMade: number;
  others: number;
  /**
   * Set only for the ways of naming cards added with `read_flashcards`, so a proposal stored before them resolves to the
   * same action, and stays pending, after an update.
   */
  set?: "ids" | "chats" | "all";
  /** The cards the student wrote that this deletion takes. */
  handMadeIn?: number;
};
type MapTarget = { kind: "map"; subjectId: string; mapId: string; name: string; place: string; concepts: number; contents: string };
type QuizTarget = {
  kind: "quiz";
  planId: string;
  itemId: string;
  attemptId: string;
  name: string | null;
  place: string;
  count: number;
  answered: number;
  /** The quiz's questions, attempts and every answer given, with their contents. */
  contents: string;
};

export type DeleteProposal = Cards | MapTarget | QuizTarget;
export type DeleteRequest = z.infer<typeof deleteInput>;

type DeleteOutcome = { cards: string[] } | { map: StoredMap; schema: number } | { quiz: QuizUndone };

const TOOL = DELETE_TOOL;

const reviewedOf = (db: Database.Database, ids: readonly string[]) =>
  db
    .prepare("SELECT count(DISTINCT card_id) FROM card_reviews WHERE card_id IN (SELECT value FROM json_each(?))")
    .pluck()
    .get(JSON.stringify(ids)) as number;

const textOf = (db: Database.Database, ids: readonly string[]) =>
  digest(db.prepare("SELECT id, front, back FROM cards WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id").all(JSON.stringify(ids)));

/** The map as Mappe holds it now, or undefined once it is gone, with its subject or alone. */
function mapNow(db: Database.Database, subjectId: string, mapId: string): StoredMap | undefined {
  if (!db.prepare("SELECT 1 FROM subjects WHERE id = ?").get(subjectId)) return undefined;
  return listMaps(db, { subjectId }).some((map) => map.id === mapId) ? readStoredMap(db, { subjectId }, mapId) : undefined;
}

/** The cards of an exam topic that a deletion leaves: the ones the student wrote, and the exam's others. */
function stays(db: Database.Database, planId: string, topicId: string): { handMade: number; others: number } {
  return {
    handMade: db.prepare("SELECT count(*) FROM cards WHERE topic_id = ? AND removed = 0 AND seed_key IS NULL").pluck().get(topicId) as number,
    others: db
      .prepare("SELECT count(*) FROM cards WHERE plan_id = ? AND removed = 0 AND (topic_id IS NULL OR topic_id != ?)")
      .pluck()
      .get(planId, topicId) as number,
  };
}

/** The quiz's record as `undoQuiz` and `restoreQuiz` read it. */
const quizData = (target: QuizTarget): QuizData => ({
  planId: target.planId,
  exam: target.place,
  topic: target.name ?? "",
  topicId: null,
  attemptId: target.attemptId,
  itemId: target.itemId,
  count: target.count,
});

function quizContents(db: Database.Database, itemId: string): string {
  return digest({
    item: db.prepare("SELECT body_json FROM items WHERE id = ?").pluck().get(itemId),
    attempts: db.prepare("SELECT id, submitted_at FROM attempts WHERE item_id = ? ORDER BY id").all(itemId),
    answers: db
      .prepare("SELECT id, attempt_id, payload_json, created_at FROM attempt_answers WHERE attempt_id IN (SELECT id FROM attempts WHERE item_id = ?) ORDER BY id")
      .all(itemId),
    grading: db
      .prepare("SELECT count(*) FROM jobs WHERE kind = 'quiz-grade' AND json_extract(params_json, '$.attemptId') IN (SELECT id FROM attempts WHERE item_id = ?)")
      .pluck()
      .get(itemId),
  });
}

/** The chat's subject: its exam's, else its own by name. */
function subjectOf(db: Database.Database, where: ReturnType<ToolTurn["place"]>): { id: string; name: string } | null {
  if (where.planId) {
    const row = db
      .prepare(`SELECT s.id, s.name FROM plans p JOIN subjects s ON s.id = p.subject_id WHERE p.id = ?`)
      .get(where.planId) as { id: string; name: string } | undefined;
    if (row) return row;
  }
  if (!where.subject) return null;
  return (db.prepare(`SELECT id, name FROM subjects WHERE name = ? COLLATE NOCASE`).get(where.subject.trim()) as
    | { id: string; name: string }
    | undefined) ?? null;
}

/** The flashcards Pyxis made in a subject and in none of its exams; the ones the student wrote and the exams' cards stay. */
function subjectCards(db: Database.Database, subject: { id: string; name: string }): Cards | { refused: string } {
  const cardIds = db
    .prepare("SELECT id FROM cards WHERE plan_id IS NULL AND subject_id = ? AND removed = 0 AND seed_key IS NOT NULL ORDER BY id")
    .pluck()
    .all(subject.id) as string[];
  const handMade = db
    .prepare("SELECT count(*) FROM cards WHERE plan_id IS NULL AND subject_id = ? AND removed = 0 AND seed_key IS NULL")
    .pluck()
    .get(subject.id) as number;
  if (cardIds.length === 0)
    return {
      refused: handMade
        ? `The flashcards of ${subject.name} outside its exams were all written by the student, and Pyxis deletes only cards it made, so nothing was proposed. They can delete their own cards in Flashcard.`
        : `${subject.name} has no flashcards Pyxis made outside its exams, so nothing was proposed. Tell the student in one sentence; the cards of an exam's topic are deleted by naming the topic.`,
    };
  if (cardIds.length > CARDS_PER_DELETION) return tooMany(cardIds.length);
  return {
    kind: "flashcards",
    planId: null,
    topicId: null,
    scope: { subjectId: subject.id },
    name: plainName(subject.name),
    place: plainName(subject.name),
    cardIds,
    contents: textOf(db, cardIds),
    reviewed: reviewedOf(db, cardIds),
    handMade,
    others: db.prepare("SELECT count(*) FROM cards WHERE plan_id IS NOT NULL AND subject_id = ? AND removed = 0").pluck().get(subject.id) as number,
  };
}

/** The first fronts of cards named by id, for the card: they are still in the table after the deletion. */
const frontsOf = (db: Database.Database, ids: readonly string[]) =>
  db.prepare("SELECT front FROM cards WHERE id IN (SELECT value FROM json_each(?)) ORDER BY rowid LIMIT 3").pluck().all(JSON.stringify(ids)) as string[];

const listOf = (titles: string[]) => titles.map((title) => `"${title}"`).join(", ");

const tooMany = (count: number) => ({
  refused: `That is ${count} flashcards, more than the ${CARDS_PER_DELETION} one deletion from the chat may take, so nothing was proposed. Tell the student to delete them in Flashcard, where they can see them.`,
});

const handWritten = (db: Database.Database, ids: readonly string[]) =>
  db.prepare("SELECT count(*) FROM cards WHERE seed_key IS NULL AND id IN (SELECT value FROM json_each(?))").pluck().get(JSON.stringify(ids)) as number;

/** The flashcards named by ids, by any chat's tools in the subject, or as the whole subject (`Cards.set`). */
function cardSet(db: Database.Database, args: DeleteRequest, ctx: Omit<ProposalContext, "resultId">): Cards | { refused: string } {
  const cards = (set: NonNullable<Cards["set"]>, cardIds: string[], place: string, handMade: number): Cards | { refused: string } => {
    if (cardIds.length > CARDS_PER_DELETION) return tooMany(cardIds.length);
    return {
      kind: "flashcards",
      planId: null,
      topicId: null,
      scope: null,
      name: null,
      place: plainName(place),
      cardIds,
      contents: textOf(db, cardIds),
      reviewed: reviewedOf(db, cardIds),
      handMade,
      others: 0,
      set,
      handMadeIn: handWritten(db, cardIds),
    };
  };
  if (args.card_ids) {
    const asked = [...new Set(args.card_ids)].sort();
    const found = db
      .prepare("SELECT c.id, s.name FROM cards c LEFT JOIN subjects s ON s.id = c.subject_id WHERE c.removed = 0 AND c.id IN (SELECT value FROM json_each(?)) ORDER BY c.id")
      .all(JSON.stringify(asked)) as Array<{ id: string; name: string | null }>;
    if (found.length < asked.length) {
      const missing = asked.filter((id) => !found.some((row) => row.id === id));
      return {
        refused: `${missing.length === 1 ? "One id is" : `${missing.length} ids are`} not a flashcard in the deck (${missing.join(", ")}): deleted already, or the id is wrong. Nothing was proposed. Read the cards again with read_flashcards.`,
      };
    }
    const subjects = [...new Set(found.map((row) => row.name ?? ""))].filter(Boolean);
    return cards("ids", asked, subjects.join(", "), 0);
  }
  // A subject named in the request (by the model, or the one Pyxis guessed for a chat without one, kept in the request
  // so the card resolves the same way later), else the chat's.
  const subject = args.subject ? subjectNamed(db, args.subject) : subjectOf(db, ctx.place);
  if (!subject)
    return {
      refused: args.subject
        ? `No subject is called "${args.subject}", so nothing was proposed. Read the cards with read_flashcards to see the subjects.`
        : "This chat has no subject, so nothing was proposed. Read the cards with read_flashcards and propose them by `card_ids`, or ask the student which subject.",
    };
  if (args.made_by_chats) {
    const cardIds = db
      .prepare(`SELECT c.id FROM cards c JOIN (${CHAT_MADE}) m ON m.id = c.id WHERE c.subject_id = ? AND c.removed = 0 AND ${VISIBLE} ORDER BY c.id`)
      .pluck()
      .all(ctx.chatId, subject.id) as string[];
    if (cardIds.length === 0)
      return { refused: `No flashcard your tools created in ${subject.name} is still in the deck, so nothing was proposed. Tell the student in one sentence.` };
    return cards("chats", cardIds, subject.name, 0);
  }
  const all = db
    .prepare(`SELECT c.id, c.seed_key IS NULL AS mine FROM cards c WHERE c.subject_id = ? AND c.removed = 0 AND ${VISIBLE} ORDER BY c.id`)
    .all(subject.id) as Array<{ id: string; mine: number }>;
  const taken = all.filter((row) => args.include_hand_written || !row.mine).map((row) => row.id);
  const kept = all.length - taken.length;
  if (taken.length === 0)
    return {
      refused: kept
        ? `Every flashcard of ${subject.name} was written by the student, and without \`include_hand_written\` none of them is taken, so nothing was proposed.`
        : `${subject.name} has no flashcards, so nothing was proposed. Tell the student in one sentence.`,
    };
  return cards("all", taken, subject.name, kept);
}

/**
 * The subject a request names: the one with that exact name, ignoring case, else the only one whose name reads the same
 * with its spaces folded, since the Library keeps a name as the student typed it ("Fisica  1") and a model may write one
 * space there.
 */
function subjectNamed(db: Database.Database, name: string): { id: string; name: string } | null {
  const rows = db.prepare("SELECT id, name FROM subjects").all() as Array<{ id: string; name: string }>;
  const fold = (text: string) => text.replace(/\s+/g, " ").trim().toLocaleLowerCase();
  const exact = rows.find((row) => row.name.toLocaleLowerCase() === name.toLocaleLowerCase());
  if (exact) return exact;
  const spaced = rows.filter((row) => fold(row.name) === fold(name));
  return spaced.length === 1 ? spaced[0]! : null;
}

/** What a deletion request means now, in the chat's place: what would go, counted, or why nothing can. */
function resolve(db: Database.Database, args: DeleteRequest, ctx: Omit<ProposalContext, "resultId">): DeleteProposal | { refused: string } {
  const where = ctx.place;
  if (args.kind === "flashcards") {
    const named = [args.card_ids, args.made_by_chats, args.whole_subject, args.made_in_chat || args.topic].filter(Boolean).length;
    if (named > 1)
      return { refused: "Name the flashcards one way only: `card_ids`, `made_by_chats`, `whole_subject`, `made_in_chat` or `topic`. Nothing was proposed." };
    if (args.include_hand_written && !args.whole_subject)
      return { refused: "`include_hand_written` goes with `whole_subject` only; cards named by `card_ids` are taken as named. Nothing was proposed." };
    if (args.subject && !args.made_by_chats && !args.whole_subject)
      return { refused: "`subject` goes with `made_by_chats` or `whole_subject` only. Nothing was proposed." };
    if (args.card_ids || args.made_by_chats || args.whole_subject) return cardSet(db, args, ctx);
    if (args.made_in_chat) {
      // Only the cards in the chat's exam or subject now: a chat moved to another subject does not reach its old deck.
      const exam = where.planId ? chatExam(db, where) : null;
      if (exam && "refused" in exam) return exam;
      const subject = exam ? null : subjectOf(db, where);
      if (!exam && !subject) return { refused: "This chat has no exam or subject, so its cards cannot be found and nothing was proposed." };
      const made = (
        db
          .prepare(`SELECT data_json FROM chat_tool_results WHERE chat_id = ? AND tool = 'create_flashcards' AND undone_json IS NULL`)
          .pluck()
          .all(ctx.chatId) as string[]
      ).flatMap((json) => (JSON.parse(json) as { cardIds: string[] }).cardIds);
      const cardIds = db
        .prepare(
          `SELECT id FROM cards WHERE id IN (SELECT value FROM json_each(?)) AND removed = 0 AND seed_key IS NOT NULL
             AND ${exam ? "plan_id = ?" : "subject_id = ?"} ORDER BY id`,
        )
        .pluck()
        .all(JSON.stringify(made), exam ? exam.id : subject!.id) as string[];
      if (cardIds.length === 0) return { refused: "No flashcard your tools created in this chat is still in its deck, so nothing was proposed. Tell the student in one sentence." };
      if (cardIds.length > CARDS_PER_DELETION) return tooMany(cardIds.length);
      return {
        kind: "flashcards",
        planId: null,
        topicId: null,
        scope: exam ? { planId: exam.id } : { subjectId: subject!.id },
        name: null,
        place: plainName(exam ? exam.title : subject!.name),
        cardIds,
        contents: textOf(db, cardIds),
        reviewed: reviewedOf(db, cardIds),
        handMade: 0,
        others: 0,
      };
    }
    if (!args.topic) return { refused: "Name the topic whose flashcards to delete (`topic`), or set `made_in_chat`. Nothing was proposed." };
    // The chat's own subject by name: its cards that belong to no exam, as a chat of the subject or the Flashcard dialog
    // files them. A topic of the chat's exam with that very title still means the topic.
    const subject = subjectOf(db, where);
    if (subject && matchTitle([{ title: subject.name }], args.topic)?.exact) {
      const own = where.planId ? chatExam(db, where) : null;
      const topicNamed =
        own &&
        !("refused" in own) &&
        (db.prepare("SELECT title FROM topics WHERE plan_id = ? AND archived_at IS NULL").pluck().all(own.id) as string[]).some(
          (title) => matchTitle([{ title }], args.topic!)?.exact,
        );
      if (!topicNamed) return subjectCards(db, subject);
    }
    const exam = chatExam(db, where);
    if ("refused" in exam) return exam;
    // Two topics of one exam can share a title (an "Introduzione" from each source): the words then name neither.
    const twins = (
      db.prepare("SELECT title FROM topics WHERE plan_id = ? AND archived_at IS NULL").pluck().all(exam.id) as string[]
    ).filter((title) => matchTitle([{ title }], args.topic!)?.exact);
    if (twins.length > 1)
      return {
        refused: `${twins.length} topics of ${exam.title} are called "${twins[0]}", so nothing was proposed: the name does not say which one. Tell the student to delete those flashcards in Flashcard, where they can see each topic's.`,
      };
    const topic = quizTopic(db, exam.id, args.topic);
    if (!topic) {
      const titles = db.prepare("SELECT title FROM topics WHERE plan_id = ? AND archived_at IS NULL ORDER BY position").pluck().all(exam.id) as string[];
      return { refused: `No topic of ${exam.title} matches "${args.topic}", so nothing was proposed. Its topics are: ${listOf(titles)}.` };
    }
    const cardIds = db
      .prepare("SELECT id FROM cards WHERE topic_id = ? AND removed = 0 AND seed_key IS NOT NULL ORDER BY id")
      .pluck()
      .all(topic.id) as string[];
    const { handMade, others } = stays(db, exam.id, topic.id);
    if (cardIds.length === 0)
      return {
        refused: handMade
          ? `The flashcards of ${topic.title} were all written by the student, and Pyxis deletes only cards it made, so nothing was proposed. They can delete their own cards in Flashcard.`
          : `${topic.title} has no flashcards, so nothing was proposed. Tell the student in one sentence.`,
      };
    if (cardIds.length > CARDS_PER_DELETION) return tooMany(cardIds.length);
    return {
      kind: "flashcards",
      planId: exam.id,
      topicId: topic.id,
      scope: null,
      name: plainName(topic.title),
      place: plainName(exam.title),
      cardIds,
      contents: textOf(db, cardIds),
      reviewed: reviewedOf(db, cardIds),
      handMade,
      others,
    };
  }
  if (args.kind === "map") {
    if (where.planId) {
      const exam = chatExam(db, where);
      if ("refused" in exam) return exam;
    }
    const subject = subjectOf(db, where);
    if (!subject) return { refused: "This chat has no subject, so there is no map to delete and nothing was proposed." };
    const maps = listMaps(db, { subjectId: subject.id });
    if (maps.length === 0) return { refused: `${subject.name} has no concept maps, so nothing was proposed.` };
    const twins = args.topic ? maps.filter((entry) => matchTitle([entry], args.topic!)?.exact) : [];
    if (twins.length > 1)
      return {
        refused: `${twins.length} maps of ${subject.name} are called "${twins[0]!.title}", so nothing was proposed: the title does not say which one. Tell the student to delete the one they mean in Mappe, where they can see them.`,
      };
    const map = args.topic ? matchTitle(maps, args.topic) : maps.length === 1 ? { ...maps[0]!, exact: true } : null;
    if (!map)
      return { refused: `No single map of ${subject.name} matches${args.topic ? ` "${args.topic}"` : ""}, so nothing was proposed. Its maps are: ${listOf(maps.map((entry) => entry.title))}.` };
    const stored = mapNow(db, subject.id, map.id);
    if (!stored) return { refused: "That map is no longer in Mappe, so nothing was proposed." };
    return {
      kind: "map",
      subjectId: subject.id,
      mapId: map.id,
      name: plainName(map.title),
      place: plainName(subject.name),
      concepts: stored.graph.nodes.length,
      contents: digest(stored),
    };
  }
  const exam = chatExam(db, where);
  if ("refused" in exam) return exam;
  const open = unfinishedActivities(db, exam.id, ctx.now).flatMap((entry) => {
    if (entry.kind !== "quiz" || !entry.attemptId) return [];
    const itemId = db.prepare("SELECT item_id FROM attempts WHERE id = ?").pluck().get(entry.attemptId) as string | undefined;
    // A quiz with a grade is the student's, whichever attempt of it is open: it is never proposed.
    return itemId && !handedIn(db, itemId) ? [{ ...entry, itemId, title: entry.topicTitle ?? "" }] : [];
  });
  if (open.length === 0) return { refused: `${exam.title} has no quiz waiting to be handed in, so nothing was proposed. A quiz already handed in keeps its grade and cannot be deleted from the chat.` };
  // A quiz whose topic is the words exactly comes before ones whose topic only holds them (`matchTitle`).
  const titled = open.filter((entry) => entry.title);
  const exact = args.topic ? titled.filter((entry) => matchTitle([entry], args.topic!)?.exact) : [];
  const named = !args.topic ? open : exact.length ? exact : titled.filter((entry) => matchTitle([entry], args.topic!) !== null);
  if (named.length !== 1)
    return {
      refused: `${named.length === 0 ? "No" : "More than one"} unfinished quiz of ${exam.title} matches${args.topic ? ` "${args.topic}"` : ""}, so nothing was proposed. The unfinished quizzes are on: ${listOf(open.map((entry) => entry.title || "the whole exam"))}. The student can also delete them from the exam's unfinished list.`,
    };
  const quiz = named[0]!;
  return {
    kind: "quiz",
    planId: exam.id,
    itemId: quiz.itemId,
    attemptId: quiz.attemptId!,
    name: quiz.topicTitle === null ? null : plainName(quiz.topicTitle),
    place: plainName(exam.title),
    count: quiz.total,
    answered: quiz.answered,
    contents: quizContents(db, quiz.itemId),
  };
}

/** Which flashcards, in words: "of Cinematica", "created in this chat", "you picked", and so on. */
function whichCards(set: DeleteProposalView["set"], name: string | null, place: string): string {
  if (set === "ids") return `you picked${place ? ` (${place})` : ""}`;
  if (set === "chats") return `your tools created in ${place}, in any chat`;
  if (set === "all") return `of ${place}, all of them`;
  return name ? `of ${name}` : "created in this chat";
}

function describe(proposal: DeleteProposal): string {
  if (proposal.kind === "flashcards") {
    const count = `${proposal.cardIds.length} flashcard${proposal.cardIds.length === 1 ? "" : "s"}`;
    const mine = proposal.handMadeIn ? `; ${proposal.handMadeIn} of them the student wrote by hand: say so in your sentence` : "";
    if (proposal.set) return `${count} ${whichCards(proposal.set, null, proposal.place)}${mine}`;
    return `${count} ${proposal.name ? `of ${proposal.name}` : "created in this chat"}, in ${proposal.place}`;
  }
  if (proposal.kind === "map") return `the concept map "${proposal.name}" of ${proposal.place}`;
  return `the unfinished quiz ${proposal.name ? `on ${proposal.name}` : "on the whole exam"} of ${proposal.place}`;
}

export function deleteNote(view: DeleteProposalView): string {
  const what =
    view.kind === "flashcards"
      ? `deleting ${view.count} flashcard${view.count === 1 ? "" : "s"} ${whichCards(view.set, view.name, view.place)}${view.handMadeIn ? `, ${view.handMadeIn} of them written by the student` : ""}`
      : view.kind === "map"
        ? `deleting the concept map "${view.name}"`
        : `deleting the unfinished quiz${view.name ? ` on ${view.name}` : ""}`;
  if (view.state === "applied") return `[Pyxis tool ${TOOL}: you proposed ${what}; the student confirmed, and it is deleted.]`;
  if (view.state === "restored") {
    // «Annulla» brings back only the cards nobody restored or removed again since, which can be fewer than it took.
    const left = view.kind === "flashcards" && view.back !== null ? view.count - view.back : 0;
    return left > 0
      ? `[Pyxis tool ${TOOL}: you proposed ${what}; the student deleted it, then undid the deletion, which brought back ${view.back} of the ${view.count} flashcards: the other${left === 1 ? " one was" : "s were"} restored or deleted again since.]`
      : `[Pyxis tool ${TOOL}: you proposed ${what}; the student deleted it, then undid the deletion, so it is back.]`;
  }
  if (view.state === "declined") return `[Pyxis tool ${TOOL}: you proposed ${what}; the student chose not to, so nothing was deleted.]`;
  if (view.state === "stale") return `[Pyxis tool ${TOOL}: you proposed ${what}; it changed before the student decided, so nothing was deleted.]`;
  if (view.state === "expired") return `[Pyxis tool ${TOOL}: you proposed ${what}; a later proposal replaced it, so nothing was deleted through it.]`;
  return `[Pyxis tool ${TOOL}: you proposed ${what}; it is shown to the student, who has not decided yet, and nothing is deleted.]`;
}

/** Whether «Annulla» can still bring back what the deletion took. */
function restorable(db: Database.Database, action: DeleteProposal, outcome: DeleteOutcome, resultId: string): boolean {
  if ("cards" in outcome)
    return !!db
      .prepare("SELECT 1 FROM cards WHERE removed_by = ? AND removed = 1 AND id IN (SELECT value FROM json_each(?)) LIMIT 1")
      .get(resultId, JSON.stringify(outcome.cards));
  if ("map" in outcome)
    return action.kind === "map" && outcome.schema <= SCHEMA_VERSION && !!db.prepare("SELECT 1 FROM subjects WHERE id = ?").get(action.subjectId) && !mapNow(db, action.subjectId, action.mapId);
  if (action.kind !== "quiz" || !restorableQuiz(db, quizData(action), outcome.quiz)) return false;
  // A build stopped by the deletion goes on when it comes back: a build given up for good since cannot.
  const stopped = outcome.quiz.stopped ? jobRow(db, outcome.quiz.stopped) : null;
  return !outcome.quiz.stopped || (!!stopped && stopped.dismissed !== GIVEN_UP);
}

const kind: ProposalKind<DeleteRequest, DeleteProposal> = {
  tool: TOOL,
  resolve,
  apply(db, action, ctx): DeleteOutcome {
    if (action.kind === "flashcards") {
      // The exact cards resolved a moment ago, marked as this proposal's removal, so its undo can tell them apart. Only the
      // newer ways of naming cards may take the ones the student wrote, and they counted them on the card.
      const remove = db.prepare(
        `UPDATE cards SET removed = 1, removed_by = ? WHERE id = ? AND removed = 0${action.set ? "" : " AND seed_key IS NOT NULL"}`,
      );
      const removed = action.cardIds.filter((id) => remove.run(ctx.resultId, id).changes > 0);
      if (removed.length !== action.cardIds.length) throw new ProposalStale();
      return { cards: removed };
    }
    if (action.kind === "map") {
      const map = mapNow(db, action.subjectId, action.mapId);
      if (!map) throw new ProposalStale();
      deleteMap(db, { subjectId: action.subjectId }, action.mapId);
      return { map, schema: SCHEMA_VERSION };
    }
    if (handedIn(db, action.itemId) || !db.prepare("SELECT 1 FROM items WHERE id = ? AND plan_id = ?").get(action.itemId, action.planId))
      throw new ProposalStale();
    return { quiz: undoQuiz(db, quizData(action)) };
  },
  undo(db, action, outcome, ctx) {
    const done = outcome as DeleteOutcome;
    if (!restorable(db, action, done, ctx.resultId)) throw new ProposalStale();
    if ("cards" in done) {
      // Only the cards this deletion removed and nobody restored or removed again since (`removed_by`).
      const back = db
        .prepare("UPDATE cards SET removed = 0, removed_by = NULL WHERE removed = 1 AND removed_by = ? AND id IN (SELECT value FROM json_each(?))")
        .run(ctx.resultId, JSON.stringify(done.cards)).changes;
      return { back };
    }
    if ("map" in done) {
      storeMap(db, { subjectId: (action as MapTarget).subjectId }, done.map);
      return { back: 1 };
    }
    try {
      restoreQuiz(db, quizData(action as QuizTarget), done.quiz);
    } catch (err) {
      if (err instanceof Error && ["tool-restore-gone", "tool-busy", "tool-result-missing"].includes(err.message)) throw new ProposalStale();
      throw err;
    }
    return { back: 1 };
  },
  view(db, base, action, decision): DeleteProposalView {
    const outcome = decision?.state === "applied" ? (decision.outcome as DeleteOutcome) : null;
    const count =
      action.kind === "flashcards" ? (outcome && "cards" in outcome ? outcome.cards.length : action.cardIds.length) : action.kind === "map" ? action.concepts : action.count;
    const restored = decision?.state === "applied" ? (decision.restored as { back: number } | undefined) : undefined;
    return {
      ...base,
      tool: TOOL,
      kind: action.kind,
      name: action.name,
      place: action.place,
      count,
      reviewed: action.kind === "flashcards" ? action.reviewed : 0,
      handMade: action.kind === "flashcards" ? action.handMade : 0,
      others: action.kind === "flashcards" ? action.others : 0,
      answered: action.kind === "quiz" ? action.answered : 0,
      restorable: outcome ? restorable(db, action, outcome, base.id) : true,
      back: restored ? restored.back : null,
      set: action.kind !== "flashcards" ? null : (action.set ?? (action.topicId ? "topic" : action.name ? "subject" : "chat")),
      handMadeIn: action.kind === "flashcards" ? (action.handMadeIn ?? 0) : 0,
      fronts: action.kind === "flashcards" && action.set === "ids" ? frontsOf(db, action.cardIds) : [],
    };
  },
};
registerProposalKind(kind);

export function proposeDeleteTool(db: Database.Database): Tool {
  return {
    name: TOOL,
    description: DELETE_DESCRIPTION,
    input: deleteInput,
    run(turn, raw) {
      if ((turn.tally[TOOL] ?? 0) >= 1)
        return {
          declined: true,
          text: "This answer already proposed a deletion, and one answer may propose one. Nothing more was proposed: the student can ask in their next message.",
        };
      let request = raw as DeleteRequest;
      let guessed = "";
      const place = turn.place();
      // A subject-wide set in a chat with no exam or subject takes the subject Pyxis guesses for this question, as the
      // tools that make things file in it, and writes it into the request, so the card resolves the same way later.
      if (request.kind === "flashcards" && (request.made_by_chats || request.whole_subject) && !request.subject && !place.planId && !place.subject) {
        const filed = turn.fileIn?.([]);
        if (!filed?.subject)
          return {
            declined: true,
            text: `This chat has no subject, and nothing in this request says which subject's cards to delete, so nothing was proposed. Ask the student in one short question which subject${filed?.candidates?.length ? `, naming ${filed.candidates.slice(0, 8).join(", ")}` : ""}, or read the cards with read_flashcards and propose them by \`card_ids\`.`,
          };
        request = { ...request, subject: filed.subject };
        guessed = ` This chat had no subject, so Pyxis took ${filed.subject}: say in a few words that the cards are those of ${filed.subject}.`;
      }
      const made = propose<DeleteRequest, DeleteProposal>(db, turn, TOOL, request);
      if ("refused" in made) return { declined: true, text: made.refused };
      turn.tally[TOOL] = 1;
      return {
        text: `Shown to the student as a card to confirm: deleting ${describe(made.action)}.${guessed} They have not decided yet, and nothing is deleted. In one short sentence say what you prepared and that nothing is deleted until they confirm on the card; never say it is deleted.`,
        shown: { resultId: made.resultId },
      };
    },
  };
}
