import { interestsLine } from "../profile/context";
import type Database from "better-sqlite3";
import { z } from "zod";
import { foldText } from "../../shared/fold-text";
import { uuidv7 } from "../../shared/ids";
import { generate, type GenerateInput } from "../engine/generate";
import { cardsLanguage, systemPrompt, templateVersion } from "../engine/prompts";
import { selectionFor } from "../engine/selection";
import { cardIssues, cardOf, faces, norm } from "./cardsFromBook";
import { requireTopic } from "./openLesson";
import { snappingPassageIds } from "./passageIds";
import { deckOf } from "./sameCard";

const TEMPLATE = "cards.text";
const MAX_CARDS = 8;
/** Characters of a selection for each card it may get: a selected paragraph gets a few cards, not eight. */
const CHARS_PER_CARD = 120;
/** shortcut: a longer text is cut here, not split into several requests; upgrade when replies or selections regularly pass it. */
const TEXT_MAX = 6000;
/** Source passages sent along so a card can name where its fact comes from. */
const PASSAGES_MAX = 4;
const PASSAGE_CHARS = 600;

export type CardPlaces = {
  /** Every subject, in the student's order. */
  subjects: Array<{ id: string; name: string }>;
  plans: Array<{
    id: string;
    title: string;
    subjectId: string | null;
    subject: string | null;
    topics: Array<{ id: string; title: string }>;
  }>;
  /** The preselected subject, and the exam and topic, each null when nothing in the request points to one. */
  subjectId: string | null;
  planId: string | null;
  topicId: string | null;
};

/**
 * Where cards can be filed, with a first guess. Cards belong to a subject; an exam and one of its topics are optional.
 * A request that names a plan or a topic keeps it. Otherwise the passages the text cites pick the exam and topic they
 * belong to most, and nothing picks an exam without them. The subject is the one named (a map's `subjectId`, or a
 * chat's subject by name), else the chosen exam's, else the one most of the cited passages' sources belong to. A
 * `subjectId` also limits the exams to that subject's, so passages it shares with another subject never file the cards
 * there.
 */
export function cardPlaces(
  db: Database.Database,
  input: {
    planId?: string;
    topicId?: string;
    subject?: string;
    subjectId?: string;
    passageIds?: string[];
  },
): CardPlaces {
  const subjects = db
    .prepare(`SELECT id, name FROM subjects ORDER BY position, name COLLATE NOCASE, id`)
    .all() as CardPlaces["subjects"];
  const rows = db
    .prepare(
      `SELECT p.id AS plan_id, p.title AS plan_title, s.id AS subject_id, s.name AS subject,
         t.id AS topic_id, t.title AS topic_title
       FROM plans p
       JOIN topics t ON t.plan_id = p.id AND t.archived_at IS NULL
       LEFT JOIN subjects s ON s.id = p.subject_id
       WHERE @subjectId IS NULL OR p.subject_id = @subjectId
       ORDER BY p.updated_at DESC, p.id, t.position, t.created_at`,
    )
    .all({ subjectId: input.subjectId ?? null }) as Array<{
    plan_id: string;
    plan_title: string;
    subject_id: string | null;
    subject: string | null;
    topic_id: string;
    topic_title: string;
  }>;
  const plans: CardPlaces["plans"] = [];
  for (const row of rows) {
    let plan = plans.at(-1);
    if (plan?.id !== row.plan_id) {
      plan = {
        id: row.plan_id,
        title: row.plan_title,
        subjectId: row.subject_id,
        subject: row.subject,
        topics: [],
      };
      plans.push(plan);
    }
    plan.topics.push({ id: row.topic_id, title: row.topic_title });
  }

  const cited = JSON.stringify(input.passageIds ?? []);
  const votes = new Map<string, number>();
  if (input.passageIds?.length)
    for (const row of db
      .prepare(
        `SELECT topic_id, COUNT(*) AS n FROM topic_passages
         WHERE passage_id IN (SELECT value FROM json_each(?)) GROUP BY topic_id`,
      )
      .all(cited) as Array<{
      topic_id: string;
      n: number;
    }>)
      votes.set(row.topic_id, row.n);
  const planVotes = (plan: CardPlaces["plans"][number]) =>
    plan.topics.reduce((sum, topic) => sum + (votes.get(topic.id) ?? 0), 0);
  /** First of the candidates with the most votes; the list order breaks a tie. */
  const best = <T>(list: T[], score: (item: T) => number): T | undefined => {
    let found: T | undefined;
    let top = 0;
    for (const item of list) {
      const value = score(item);
      if (value > top) {
        found = item;
        top = value;
      }
    }
    return found;
  };

  const named = plans.find((plan) => plan.id === input.planId);
  const nameSubject = input.subject
    ? subjects.find((item) => item.name.toLowerCase() === input.subject!.toLowerCase())?.id
    : undefined;
  const fixedSubject = input.subjectId ?? named?.subjectId ?? nameSubject;
  // With a subject, only its exams can be guessed from the passages.
  const candidates = fixedSubject ? plans.filter((plan) => plan.subjectId === fixedSubject) : plans;
  const plan = named ?? best(candidates, planVotes);
  const topic =
    plan?.topics.find((item) => item.id === input.topicId) ??
    (plan ? best(plan.topics, (item) => votes.get(item.id) ?? 0) : undefined);
  const sourceSubject = () =>
    (
      db
        .prepare(
          `SELECT s.subject_id FROM passages p JOIN sources s ON s.id = p.source_id
           WHERE p.id IN (SELECT value FROM json_each(?)) AND s.subject_id IS NOT NULL
           GROUP BY s.subject_id ORDER BY COUNT(*) DESC, s.subject_id LIMIT 1`,
        )
        .pluck()
        .get(cited) as string | undefined
    ) ?? null;
  // A card of an exam takes the exam's own subject (`cards_take_plan_subject`), so an exam that has none has none to
  // report: a subject read from its files or its cited passages would name a place the cards do not go to.
  const subjectId = fixedSubject ?? plan?.subjectId ?? (plan || !input.passageIds?.length ? null : sourceSubject());
  return {
    subjects,
    plans,
    subjectId: subjectId ?? null,
    planId: plan?.id ?? null,
    topicId: topic?.id ?? null,
  };
}

type Passage = { id: string; text: string };

const tokens = (value: string) =>
  new Set(
    norm(value)
      .normalize("NFD")
      .replace(/\p{M}/gu, "")
      .match(/[\p{L}\p{N}]{4,}/gu) ?? [],
  );

/** The passages that share the most words with the text, so a long list of citations stays a short prompt. */
function closestPassages(text: string, passages: Passage[]): Passage[] {
  if (passages.length <= PASSAGES_MAX) return passages;
  const wanted = tokens(text);
  const scored = passages
    .map((passage, order) => {
      let score = 0;
      for (const word of tokens(passage.text)) if (wanted.has(word)) score += 1;
      return { passage, order, score };
    })
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, PASSAGES_MAX)
    .map((row) => row.passage);
  // A short or formula-only text shares no word with anything: keep the first cited passages rather than none.
  return scored.length ? scored : passages.slice(0, PASSAGES_MAX);
}

/** The words and numbers of a text, without the markup that a selection of the rendered text does not have. */
const plainWords = (value: string) => (foldText(value).match(/[\p{L}\p{N}]+/gu) ?? []).join(" ");
const sentencesOf = (value: string) => value.split(/(?<=[.!?…])\s+|\n+/).filter((sentence) => sentence.trim());
/** Letters of a sentence that, found in a passage too, show that the text was selected there. */
const SAME_SENTENCE = 20;
/** The share of a sentence's words the selection has when it states what the sentence does. */
const COVERED = 0.6;

/**
 * The passages cut to what a selection covers. The model is told to write only on the selection, and with the passages
 * whole it still writes about the paragraphs around it, so it does not get them. A selection read in a source keeps only
 * the passages it was made in, each with the sentence before it, which says what an opening "it" stands for. One made in
 * a lesson, which words its sources anew, keeps each passage's closest sentences. A passage in other words altogether,
 * as in another language, stays as it is.
 */
function selectedParts(text: string, passages: Passage[]): Passage[] {
  const whole = plainWords(text);
  const own = sentencesOf(text).map(plainWords).filter((sentence) => sentence.length >= SAME_SENTENCE);
  const madeIn = passages.filter((passage) => {
    const plain = plainWords(passage.text);
    return (own.length ? own : [whole]).some((sentence) => sentence && plain.includes(sentence));
  });
  const wanted = tokens(text);
  return (madeIn.length ? madeIn : passages).map((passage) => {
    const sentences = sentencesOf(passage.text);
    const shares = sentences.map((sentence) => {
      const words = [...tokens(sentence)];
      return words.length ? words.filter((word) => wanted.has(word)).length / words.length : 0;
    });
    const most = Math.max(0, ...shares);
    if (!most) return passage;
    const kept = shares.map((share) => share >= Math.min(COVERED, most));
    const before = madeIn.length ? kept.indexOf(true) - 1 : -1;
    return { ...passage, text: sentences.filter((_, i) => kept[i] || i === before).join(" ") };
  });
}

function proposalSchema(text: string) {
  return z
    .object({
      cards: z.array(cardOf(z.string().nullable())).min(1).max(MAX_CARDS),
    })
    .superRefine((value, ctx) => {
      const seen = new Set<string>();
      value.cards.forEach((row, i) => {
        const issue = (message: string) =>
          ctx.addIssue({ code: "custom", message, path: ["cards", i] });
        for (const message of cardIssues(row, seen, text, "text")) issue(message);
      });
    });
}

/** Where a card's fact is stated: the source's title and, for a source with pages, the page. */
export type PassageSource = { sourceId?: string; title: string; page: number | null };

export type ProposedCard = {
  front: string;
  back: string;
  passageId: string | null;
  /** Read from the passage when the card is proposed, for the chip that names it; saving does not need it. */
  source?: PassageSource | null;
};

/** `cards` with the title and page of the passage each one names, so the student can see where a card comes from. */
export function withSources(db: Database.Database, cards: ProposedCard[]): ProposedCard[] {
  const ids = [...new Set(cards.flatMap((card) => (card.passageId ? [card.passageId] : [])))];
  if (!ids.length) return cards;
  const rows = db
    .prepare(
      `SELECT p.id, s.id AS sourceId, s.title, json_extract(p.locator_json, '$.page') AS page
       FROM passages p JOIN sources s ON s.id = p.source_id
       WHERE p.id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(ids)) as Array<{ id: string; sourceId: string; title: string; page: unknown }>;
  const found = new Map(
    rows.map((row) => [
      row.id,
      { sourceId: row.sourceId, title: row.title, page: typeof row.page === "number" && Number.isInteger(row.page) ? row.page : null },
    ]),
  );
  return cards.map((card) => ({ ...card, source: (card.passageId && found.get(card.passageId)) || null }));
}

/** Cards the model proposes for a piece of text. Nothing is stored: the student reviews them first. */
export async function proposeCards(
  db: Database.Database,
  input: {
    /** The exam the cards may go under, which sets the language they are written in; without one the text does. */
    planId?: string;
    topicId?: string;
    text: string;
    passageIds: string[];
    /** The student selected the text: the cards come from it alone, and a short one gets few. */
    selection?: boolean;
  },
  run?: GenerateInput["run"],
  signal?: AbortSignal,
): Promise<{ cards: ProposedCard[]; provider: string; model: string }> {
  if (input.planId) requireTopic(db, input.planId, input.topicId ?? "");
  const text = input.text.trim().slice(0, TEXT_MAX);
  if (!text) throw new Error("card-blank");
  const found = input.passageIds.length
    ? (db
        .prepare(
          `SELECT id, text FROM passages WHERE id IN (SELECT value FROM json_each(?))`,
        )
        .all(JSON.stringify(input.passageIds)) as Passage[])
    : [];
  const order = new Map(input.passageIds.map((id, i) => [id, i]));
  const inOrder = found.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
  const passages = closestPassages(text, input.selection ? selectedParts(text, inOrder) : inOrder).map((row) => ({ id: row.id, text: row.text.slice(0, PASSAGE_CHARS) }));
  const schema = proposalSchema(text);
  const result = await generate({
    selection: selectionFor(db, "cards"),
    lowEffort: "cards",
    run: snappingPassageIds(run, passages.map((row) => row.id)),
    signal,
    schema,
    system: [
      systemPrompt(TEMPLATE, { contentLanguage: cardsLanguage(db, input.planId, [text, passages.map((row) => row.text).join("\n\n")]) }),
      interestsLine(db),
    ]
      .filter(Boolean)
      .join("\n"),
    prompt: JSON.stringify({
      text,
      ...(input.selection ? { most: Math.min(MAX_CARDS, Math.ceil(text.length / CHARS_PER_CARD)) } : {}),
      passages,
    }),
  });
  if (signal?.aborted) throw new DOMException("Cancelled", "AbortError");
  const data = result.data as z.infer<typeof schema>;
  // For a fact no passage states, the model sometimes makes up an id instead of writing null: the card then has no source.
  const known = new Set(passages.map((row) => row.id));
  return {
    cards: withSources(
      db,
      data.cards.map((row) => ({
        ...faces(row),
        passageId: row.passageId && known.has(row.passageId) ? row.passageId : null,
      })),
    ),
    provider: result.provider,
    model: result.model,
  };
}

/**
 * Files the cards the student kept, under an exam's topic or, with no exam, under a subject. They start like any new
 * card: no review yet, so they are due at once. A card that asks what one in the same place (the topic, or the subject's
 * cards with no exam) or an earlier one of the list asks (`deckOf`) is skipped, so saving twice adds nothing.
 * `topicId: null` files them under the exam with no topic, as a chat that belongs to an exam does; a card anywhere in
 * that exam counts as already there.
 */
export function saveProposedCards(
  db: Database.Database,
  input: Parameters<typeof saveProposedCardIds>[1],
): { saved: number; skipped: number } {
  const { saved, skipped } = saveProposedCardIds(db, input);
  return { saved, skipped };
}

/** `saveProposedCards` that also returns the new cards' ids, in the order they were given. */
export function saveProposedCardIds(
  db: Database.Database,
  input: {
    planId?: string;
    topicId?: string | null;
    subjectId?: string;
    cards: ProposedCard[];
    provider: string;
    model: string;
    /** The prompt that wrote them: a text's (the default), a subject's from the Flashcard page, or a chat reply's. */
    prompt?: "cards.text" | "cards.subject" | "chat.tutor";
  },
): { saved: number; skipped: number; ids: string[] } {
  const template = input.prompt ?? TEMPLATE;
  const planId = input.planId ?? null;
  const wholeExam = Boolean(planId) && input.topicId === null;
  const topicId = planId && !wholeExam ? (input.topicId ?? "") : null;
  const subjectId = planId ? null : (input.subjectId ?? "");
  if (planId && !wholeExam) requireTopic(db, planId, topicId!);
  else if (planId) {
    if (!db.prepare("SELECT 1 FROM plans WHERE id = ?").get(planId)) throw new Error("plan-missing");
  } else if (!db.prepare("SELECT 1 FROM subjects WHERE id = ?").get(subjectId))
    throw new Error("subject-missing");
  return db.transaction(() => {
    const deck = deckOf(
      db
        .prepare(
          wholeExam
            ? `SELECT front, back FROM cards WHERE plan_id = ? AND removed = 0`
            : planId
              ? `SELECT front, back FROM cards WHERE plan_id = ? AND topic_id = ? AND removed = 0`
              : `SELECT front, back FROM cards WHERE plan_id IS NULL AND subject_id = ? AND removed = 0`,
        )
        .all(...(wholeExam ? [planId] : planId ? [planId, topicId] : [subjectId])) as Array<{ front: string; back: string }>,
    );
    const passage = db.prepare("SELECT 1 FROM passages WHERE id = ?");
    // An exam's card takes the exam's subject from the trigger `cards_take_plan_subject`.
    const insert = db.prepare(
      `INSERT INTO cards (id, plan_id, topic_id, subject_id, front, back, engine_provider, model_id, model_source,
         prompt_template, prompt_version, grounding, passage_id, seed_key, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'reported', ?, ?, ?, ?, ?, ?)`,
    );
    const ids: string[] = [];
    for (const row of input.cards) {
      const front = row.front.trim();
      const back = row.back.trim();
      if (!front || !back) throw new Error("card-blank");
      if (deck.has({ front, back })) continue;
      deck.add({ front, back });
      const linked =
        row.passageId && passage.get(row.passageId) ? row.passageId : null;
      const now = Date.now();
      const id = uuidv7(now);
      insert.run(
        id,
        planId,
        topicId,
        subjectId,
        front,
        back,
        input.provider,
        input.model,
        template,
        templateVersion(template),
        linked ? "sources" : "general",
        linked,
        `text:${norm(front).slice(0, 160)}`,
        now,
      );
      ids.push(id);
    }
    return { saved: ids.length, skipped: input.cards.length - ids.length, ids };
  })();
}
