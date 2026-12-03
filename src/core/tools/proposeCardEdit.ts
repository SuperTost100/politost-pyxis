import type Database from "better-sqlite3";
import { z } from "zod";
import type { CardEditProposalView } from "../../shared/ipc";
import { plainName, propose, ProposalStale, registerProposalKind, type ProposalKind } from "./proposals";
import type { Tool } from "./server";

/**
 * `propose_card_edit`: the model proposes new text for flashcards it read (`read_flashcards`), and the student applies it
 * or not (`proposals.ts`). Any card in the deck can be proposed, the ones the student wrote included. The card shows each
 * card's text now and after; it goes stale as soon as one of those cards changes, or leaves the deck, before the student
 * decides. Applying writes the new text in place, as the Flashcard editor does, so the card keeps its id, its reviews and
 * its schedule, and the trigger `cards_search_stale` has its search text folded again. «Annulla» puts back the old text of every card still
 * reading as the edit left it; a card edited again since keeps the newer text.
 */

export const CARD_EDIT_TOOL = "propose_card_edit";

/** Cards one proposal may edit: enough for a topic's worth of fixes, few enough for the student to read before applying. */
export const CARDS_PER_EDIT = 20;
/** The limits `create_flashcards` writes cards within. */
const FRONT_MAX = 1000;
const BACK_MAX = 4000;

export const cardEditInput = z
  .object({
    cards: z
      .array(
        z
          .object({
            id: z.string().min(1).max(64).describe("The card's id, as read_flashcards gives it."),
            front: z.string().trim().min(1).max(FRONT_MAX).optional().describe("The new front, whole, in Markdown with LaTeX math. Leave it out to keep the front."),
            back: z.string().trim().min(1).max(BACK_MAX).optional().describe("The new back, whole, in Markdown with LaTeX math. Leave it out to keep the back."),
          })
          .strict(),
      )
      .min(1)
      .max(CARDS_PER_EDIT),
  })
  .strict();

export type CardEditRequest = z.infer<typeof cardEditInput>;

export const CARD_EDIT_DESCRIPTION = [
  "Proposes new text for flashcards already in the student's deck, any of them, the ones the student wrote by hand included. It changes nothing by itself: the student sees each card's text now and after as a card in your answer, and applies it or not.",
  "Call it only when the student asks to fix, rewrite or change cards. Read the cards with read_flashcards first, by `ids` when a listed text was cut, and give each card's id with the whole new `front`, `back` or both: what you give replaces that side as it is.",
  `At most ${CARDS_PER_EDIT} cards per proposal, and one proposal of this kind per answer: for more, propose the first ${CARDS_PER_EDIT} and tell the student they can ask for the rest next.`,
  "After the call, say in one short sentence that you prepared the changes and that nothing changes until the student applies them on the card. Never say the cards are changed: you will be told what the student chose in their next message.",
].join(" ");

type Text = { front: string; back: string };
type Edited = { id: string; place: string; handMade: boolean; before: Text; after: Text };

export type CardEditProposal = { kind: "card-edit"; cards: Edited[] };

const TOOL = CARD_EDIT_TOOL;

type Row = { id: string; front: string; back: string; seed_key: string | null; subject: string | null; exam: string | null; topic: string | null };

const cardRow = (db: Database.Database, id: string) =>
  db
    .prepare(
      `SELECT c.id, c.front, c.back, c.seed_key, s.name AS subject, p.title AS exam, t.title AS topic
       FROM cards c LEFT JOIN subjects s ON s.id = c.subject_id LEFT JOIN plans p ON p.id = c.plan_id LEFT JOIN topics t ON t.id = c.topic_id
       WHERE c.id = ? AND c.removed = 0`,
    )
    .get(id) as Row | undefined;

/** Writes a card's text exactly as given: the untouched side and «Annulla»'s old text must stay as they were. */
const write = (db: Database.Database, id: string, text: Text) =>
  db.prepare("UPDATE cards SET front = ?, back = ? WHERE id = ? AND removed = 0").run(text.front, text.back, id);

const placeOf = (row: Row) => plainName([row.exam ?? row.subject, row.topic].filter(Boolean).join(" · "));

/** What an edit request means now: each card's text now and after, or why nothing can be proposed. */
function resolve(db: Database.Database, args: CardEditRequest): CardEditProposal | { refused: string } {
  const ids = args.cards.map((card) => card.id);
  if (new Set(ids).size !== ids.length) return { refused: "The same card is named twice, so nothing was proposed. Give each card once, with all its new text." };
  const blank = args.cards.filter((card) => card.front === undefined && card.back === undefined);
  if (blank.length) return { refused: `Give a new \`front\`, \`back\` or both for every card (${blank.map((card) => card.id).join(", ")} has neither), so nothing was proposed.` };
  const rows = args.cards.map((card) => ({ card, row: cardRow(db, card.id) }));
  const missing = rows.filter((entry) => !entry.row).map((entry) => entry.card.id);
  if (missing.length)
    return {
      refused: `${missing.length === 1 ? "One id is" : `${missing.length} ids are`} not a flashcard in the deck (${missing.join(", ")}): it was deleted, or the id is wrong. Nothing was proposed. Read the cards again with read_flashcards.`,
    };
  const cards = rows.flatMap(({ card, row }) => {
    const before = { front: row!.front, back: row!.back };
    const after = { front: card.front ?? row!.front, back: card.back ?? row!.back };
    if (after.front === before.front && after.back === before.back) return [];
    return [{ id: row!.id, place: placeOf(row!), handMade: row!.seed_key === null, before, after }];
  });
  if (cards.length === 0) return { refused: "Every card already reads as you proposed, so nothing was proposed. Tell the student in one sentence." };
  return { kind: "card-edit", cards };
}

const same = (a: Text, b: { front: string; back: string } | undefined) => !!b && a.front === b.front && a.back === b.back;

/** The cards that still read as the edit left them: the ones «Annulla» can put back. */
const undoable = (db: Database.Database, action: CardEditProposal) => action.cards.filter((card) => same(card.after, cardRow(db, card.id)));

export function editNote(view: CardEditProposalView): string {
  const what = `editing ${view.cards.length} flashcard${view.cards.length === 1 ? "" : "s"}`;
  if (view.state === "applied") return `[Pyxis tool ${TOOL}: you proposed ${what}; the student applied it, and the cards have the new text.]`;
  if (view.state === "restored") {
    const count = view.cards.length;
    // The student edited some cards again after applying: «Annulla» left those with the student's newer text.
    if (view.back !== null && view.back < count)
      return `[Pyxis tool ${TOOL}: you proposed ${what}; the student applied it, then undid it for ${view.back} of the ${count} flashcards, which have their old text again; the other ${count - view.back} kept the newer text the student gave them.]`;
    return `[Pyxis tool ${TOOL}: you proposed ${what}; the student applied it, then undid it, so the cards have their old text again.]`;
  }
  if (view.state === "declined") return `[Pyxis tool ${TOOL}: you proposed ${what}; the student chose not to, so nothing changed.]`;
  if (view.state === "stale") return `[Pyxis tool ${TOOL}: you proposed ${what}; the cards changed before the student decided, so nothing was applied.]`;
  if (view.state === "expired") return `[Pyxis tool ${TOOL}: you proposed ${what}; a later proposal replaced it, so nothing changed through it.]`;
  return `[Pyxis tool ${TOOL}: you proposed ${what}; it is shown to the student, who has not decided yet, and nothing has changed.]`;
}

const kind: ProposalKind<CardEditRequest, CardEditProposal> = {
  tool: TOOL,
  resolve: (db, request) => resolve(db, request),
  apply(db, action) {
    // The cards resolved a moment ago, each still with the text the card showed.
    for (const card of action.cards) if (!same(card.before, cardRow(db, card.id))) throw new ProposalStale();
    for (const card of action.cards) write(db, card.id, card.after);
    return { edited: action.cards.map((card) => card.id) };
  },
  undo(db, action) {
    const back = undoable(db, action);
    if (back.length === 0) throw new ProposalStale();
    for (const card of back) write(db, card.id, card.before);
    return { back: back.length };
  },
  view(db, base, action, decision): CardEditProposalView {
    const restored = decision?.state === "applied" ? (decision.restored as { back: number } | undefined) : undefined;
    return {
      ...base,
      tool: TOOL,
      cards: action.cards,
      restorable: decision?.state === "applied" && !restored ? undoable(db, action).length > 0 : false,
      back: restored ? restored.back : null,
    };
  },
};
registerProposalKind(kind);

export function proposeCardEditTool(db: Database.Database): Tool {
  return {
    name: TOOL,
    description: CARD_EDIT_DESCRIPTION,
    input: cardEditInput,
    run(turn, raw) {
      if ((turn.tally[TOOL] ?? 0) >= 1)
        return {
          declined: true,
          text: "This answer already proposed an edit of flashcards, and one answer may propose one. Nothing more was proposed: the student can ask in their next message.",
        };
      const made = propose<CardEditRequest, CardEditProposal>(db, turn, TOOL, raw as CardEditRequest);
      if ("refused" in made) return { declined: true, text: made.refused };
      turn.tally[TOOL] = 1;
      const count = made.action.cards.length;
      const skipped = (raw as CardEditRequest).cards.length - count;
      const handMade = made.action.cards.filter((card) => card.handMade).length;
      return {
        text: [
          `Shown to the student as a card to apply: new text for ${count} flashcard${count === 1 ? "" : "s"}${handMade ? `, ${handMade} of them written by the student` : ""}.`,
          skipped ? `${skipped} already read as you proposed and were left out.` : "",
          "They have not decided yet, and nothing has changed. In one short sentence say what you prepared and that nothing changes until they apply it on the card; never say the cards are changed.",
        ]
          .filter(Boolean)
          .join(" "),
        shown: { resultId: made.resultId },
      };
    },
  };
}
