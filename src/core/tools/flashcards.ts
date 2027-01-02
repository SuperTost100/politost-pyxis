import type Database from "better-sqlite3";
import { z } from "zod";
import { saveProposedCardIds } from "../study/cardsFromText";
import { plainName } from "./proposals";
import { LISTED_MAX, READ_CARDS_TOOL } from "./readFlashcards";
import { addFlashcards, storeFlashcards } from "./results";
import type { FilePlace, Tool, ToolTurn } from "./server";

/** Cards one call may create. A longer list is refused whole, before anything is saved. */
export const CARDS_PER_CALL = 30;
/** Cards one reply may create over all its calls. */
export const CARDS_PER_TURN = 30;
/** Characters of a card's front and back, as the Flashcard editor's own limits allow with room to spare. */
const FRONT_MAX = 1000;
const BACK_MAX = 4000;
const TITLE_MAX = 80;

const oneLine = (max: number) =>
  z
    .string()
    .max(max * 2)
    .transform((text) => text.replace(/\s+/g, " ").trim().slice(0, max));

export const flashcardsInput = z
  .object({
    cards: z
      .array(
        z
          .object({
            front: z.string().trim().min(1).max(FRONT_MAX).describe("The question or prompt, in Markdown with LaTeX math."),
            back: z.string().trim().min(1).max(BACK_MAX).describe("The answer, in Markdown with LaTeX math."),
          })
          .strict(),
      )
      .min(1)
      .max(CARDS_PER_CALL),
    title: oneLine(TITLE_MAX)
      .optional()
      .describe('A few words in the student\'s language that complete "8 flashcards ...", such as "on Newton\'s laws".'),
  })
  .strict();

export const FLASHCARDS_DESCRIPTION = [
  "Adds flashcards to the student's deck in Pyxis, under the subject or exam of this chat.",
  "Call it only when the student asks for flashcards or accepts your offer to make them. Never call it on your own initiative or to answer a question.",
  "Write every card in the language of the conversation, or of the text it is made from when the context block says so. Each card tests one thing: a definition, a law, a formula, a step or a typical mistake. `front` is a short question or prompt; `back` is the answer, short enough to recall (a formula or one to three sentences).",
  "Both are Markdown. Write math in LaTeX between $...$ (inline) or $$...$$ (display), as in your answers; no code blocks.",
  "Take the content from what the student asked about, the passages and the conversation, and do not repeat cards made earlier in this chat.",
  `The deck may already hold cards on this: first read them with ${READ_CARDS_TOOL} (limit ${LISTED_MAX}; in a larger deck, search for what the student asked about). Write a card only on what none of them asks or answers, worded the same or differently, and take the next facts instead. When every fact worth a card has one, do not call this tool: tell the student so in one sentence.`,
  `Put all the cards of one request in a single call. At most ${CARDS_PER_CALL} cards per call and per answer: when the student asks for more, make ${CARDS_PER_TURN} and tell them they can ask for more in their next message.`,
  "Give `title` as a few words that complete \"N flashcards ...\" in the student's language, such as \"sui tre principi della dinamica\" or \"on Newton's laws\".",
  "The student sees the created cards in the chat: after the result, write one short sentence and do not list the cards again.",
].join(" ");

/** The chat's exam, or else its subject, as a place to file cards in, with the name the chat shows. Null for neither. */
function cardPlace(
  db: Database.Database,
  place: ReturnType<ToolTurn["place"]>,
): { planId: string; deck: string } | { subjectId: string; deck: string } | null {
  if (place.planId) {
    const plan = db.prepare(`SELECT title FROM plans WHERE id = ? AND archived_at IS NULL`).get(place.planId) as
      | { title: string }
      | undefined;
    if (plan) return { planId: place.planId, deck: plan.title };
  }
  if (place.subject) {
    const subject = db.prepare(`SELECT id, name FROM subjects WHERE name = ? COLLATE NOCASE`).get(place.subject.trim()) as
      | { id: string; name: string }
      | undefined;
    if (subject) return { subjectId: subject.id, deck: subject.name };
  }
  return null;
}

const TOOL_NAME = "create_flashcards";

/** Subjects named when the model asks which one: enough for a student's courses, few enough for one sentence. */
const SUBJECTS_NAMED = 8;

/** Files as the model names them: «"Fisica 1" and "Appunti"». */
export function fileNames(files: ReadonlyArray<{ title: string }>): string {
  const shown = files.slice(0, 3).map((file) => `"${plainName(file.title).replace(/\s+/g, " ").trim().slice(0, 120)}"`);
  if (files.length > shown.length) shown.push("others");
  return shown.join(" and ");
}

/** The files without a subject that hold the material: «"Fisica 1", a Library file with no subject». */
export function looseNames(loose: NonNullable<FilePlace["loose"]>): string {
  return `${fileNames(loose)}, ${loose.length === 1 ? "a Library file" : "Library files"} with no subject`;
}

/**
 * Goes with names the model asks the student to choose between. An answer is matched against the names themselves, so a
 * name translated into the language of the chat («Fisica» for Physics), as the follow-ups had it, chose nothing.
 */
export const EXACT_NAMES =
  "Write each name exactly as written here, in the question and in the follow-ups, even when you answer in another language: Pyxis recognises the student's choice by that name, and a translated one matches nothing.";

/** What a tool answers when the question names a file by words that fit several: which one is the student's to say. */
export function askForFile(what: string, unclear: NonNullable<FilePlace["unclear"]>): string {
  const names = unclear.slice(0, SUBJECTS_NAMED).map((file) => `${fileNames([file])} (${file.subject ? plainName(file.subject) : "no subject"})`);
  return `The file the student named could be any of these: ${names.join(", ")}. So ${what} was not made and nothing was created. Ask the student in one short question which file they mean, naming each with its subject. ${EXACT_NAMES}`;
}

/**
 * What a tool that makes something in the chat's subject answers when the chat has none and nothing in the turn says
 * which one it is (`fileIn` in `chat/turn.ts`): the model asks which subject, naming the ones the clue pointed to, or
 * else the ones there are. With `loose` files the reason is that the book itself has no subject.
 */
export function askForSubject(db: Database.Database, what: string, candidates?: readonly string[], loose?: FilePlace["loose"]): string {
  const names = candidates?.length
    ? candidates.slice(0, SUBJECTS_NAMED + 1)
    : (db.prepare("SELECT name FROM subjects ORDER BY name COLLATE NOCASE LIMIT ?").pluck().all(SUBJECTS_NAMED + 1) as string[]);
  const list =
    names.length > SUBJECTS_NAMED
      ? `${names.slice(0, SUBJECTS_NAMED).join(", ")} and others`
      : names.length > 2
        ? `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`
        : names.join(" or ");
  if (loose?.length)
    return names.length === 0
      ? `The material is in ${looseNames(loose)}, and the Library has no subject, so ${what} has nowhere to go and nothing was created. Tell the student in one sentence that they can put the file in a subject in Libreria and then ask again.`
      : `The material is in ${looseNames(loose)}, so nothing says which subject ${what} is for and nothing was created. Ask the student in one short question which subject it goes in, naming ${list}, and make it when they answer with one of these. Say too that when none fits, they can put the file in a subject of its own in Libreria and ask again: you cannot create a subject from here. ${EXACT_NAMES}`;
  return names.length === 0
    ? `This chat has no subject and the Library has none, so ${what} has nowhere to go and nothing was created. Tell the student in one sentence that they can create a subject in Libreria and then ask again.`
    : `This chat has no subject or exam yet, and nothing in this request says which subject ${what} is for, so nothing was created. Ask the student in one short question which subject it is for, naming ${list}, and make it when they answer: they choose by answering you, not anywhere else in the app. ${EXACT_NAMES}`;
}

/** Why Pyxis filed in a subject the chat did not have, as the model tells the student. */
const GUESSED: Record<Exclude<FilePlace["guessed"], "asked" | undefined>, string> = {
  only: "the only subject in the Library",
  passages: "the subject most of the passages found for this question belong to",
  named: "the subject the request names",
};

/**
 * What a result keeps of the subject Pyxis filed in for a chat that had none. `guessed` is a guess, and the card says so
 * with a note; `chosen` is no guess (the only subject there is, or the one the student named) and shows none. Either one
 * gives the chat that subject once the reply is kept (`guessedSubjects`).
 */
export function filedSubject(where: FilePlace, name: string): { guessed?: string; chosen?: string } {
  if (!where.guessed) return {};
  return where.guessed === "only" || where.guessed === "asked" ? { chosen: name } : { guessed: name };
}

/**
 * What the model is told to say when Pyxis guessed the subject: where it went, and that the card's undo takes it back. A
 * map or a quiz that has only started (`started`) went nowhere yet, and the build can fail, so nothing here says it did.
 */
export function guessedNote(where: FilePlace, what: string, started = false): string {
  if (!where.guessed || where.guessed === "asked" || !where.subject) return "";
  if (started)
    return ` ${where.moved ? "This is not on the chat's own subject" : "This chat had no subject"}: ${what} will be in ${where.subject}, ${GUESSED[where.guessed]}, once it is ready. In your reply, say in a few words that ${where.subject} is the subject Pyxis chose for it, and that the card's undo button takes it back if that is the wrong one.`;
  return ` ${where.moved ? "This is not on the chat's own subject" : "This chat had no subject"}, so Pyxis put ${what} in ${where.subject}, ${GUESSED[where.guessed]}. In your reply, say in a few words that ${what} went to ${where.subject} and that the card's undo button takes ${what === "the cards" ? "them" : "it"} back if that is the wrong subject.`;
}

export function flashcardsTool(db: Database.Database): Tool {
  return {
    name: TOOL_NAME,
    description: FLASHCARDS_DESCRIPTION,
    input: flashcardsInput,
    run(turn, raw) {
      const args = raw as z.infer<typeof flashcardsInput>;
      const used = turn.tally.cards ?? 0;
      // The cap counts the cards a call would create, so fronts already in the deck take no room: the call is saved
      // and taken back whole when its new cards do not fit.
      const overCap = {
        declined: true as const,
        text:
          used === 0
            ? `Too many cards: at most ${CARDS_PER_TURN} in one answer. Nothing was created.`
            : `This answer already created ${used} cards, and one answer may create at most ${CARDS_PER_TURN}. Nothing more was created: tell the student they can ask for more in their next message.`,
      };
      const over = new Error("over-cap");
      const filed: FilePlace = turn.fileIn?.([args.title ?? ""]) ?? turn.place();
      if (filed.unclear) return { declined: true, text: askForFile("the set of cards", filed.unclear) };
      const where = cardPlace(db, filed);
      if (!where)
        return {
          declined: true,
          text: askForSubject(db, "the cards", filed.candidates, filed.loose),
        };
      const engine = turn.engine();
      let saved;
      try {
        saved = db.transaction(() => {
          const result = saveProposedCardIds(db, {
            ...("planId" in where ? { planId: where.planId, topicId: null } : { subjectId: where.subjectId }),
            cards: args.cards.map((card) => ({ ...card, passageId: null })),
            provider: engine.provider,
            model: engine.model,
            prompt: "chat.tutor",
          });
          if (used + result.ids.length > CARDS_PER_TURN) throw over;
          if (result.ids.length === 0) return { ...result, resultId: null };
          const fronts = (
            db
              .prepare(`SELECT front FROM cards WHERE id IN (SELECT value FROM json_each(?)) ORDER BY rowid LIMIT 3`)
              .all(JSON.stringify(result.ids)) as Array<{ front: string }>
          ).map((row) => row.front);
          // A model that splits one request over several calls still gets one card in the reply, one per deck: a card's
          // «Annulla» takes only the cards of the deck it names.
          const key = `${TOOL_NAME}:${"planId" in where ? where.planId : where.subjectId}`;
          const earlier = turn.kept[key];
          if (earlier) {
            addFlashcards(db, turn.chatId, earlier, { cardIds: result.ids, duplicates: result.skipped, fronts });
            return { ...result, resultId: earlier };
          }
          const resultId = storeFlashcards(db, turn.chatId, {
            cardIds: result.ids,
            duplicates: result.skipped,
            title: args.title || null,
            deck: where.deck,
            fronts,
            ...filedSubject(filed, where.deck),
          });
          turn.kept[key] = resultId;
          return { ...result, resultId };
        })();
      } catch (err) {
        if (err === over) return overCap;
        throw err;
      }
      // Only cards created count: a call whose fronts were all in the deck leaves the answer room for new ones.
      turn.tally.cards = used + saved.saved;
      if (!saved.resultId)
        return {
          text: `All ${saved.skipped} cards were already in the deck of ${where.deck}, so none was added. Tell the student in one sentence.`,
        };
      const skipped = saved.skipped
        ? ` ${saved.skipped} ${saved.skipped === 1 ? "was" : "were"} already in the deck and skipped.`
        : "";
      return {
        text: `Created ${saved.saved} flashcard${saved.saved === 1 ? "" : "s"} in the deck of ${where.deck}.${skipped} The student sees them in the chat: write one short sentence and do not list them.${guessedNote(filed, "the cards")}`,
        shown: { resultId: saved.resultId },
      };
    },
  };
}
