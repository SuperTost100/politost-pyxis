import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../db/connection";
import { flushAppLog, setAppLogRoot } from "../debug/events";
import { tempDir } from "../test-temp";
import { createRunner } from "../jobs/runner";
import { createPlan } from "../plans/create";
import { browseCards } from "../study/cardBrowser";
import type { CardEditProposalView, DeleteProposalView } from "../../shared/ipc";
import { setToolRunner } from "./jobs";
import { decideProposal } from "./proposals";
import { CARDS_PER_EDIT, cardEditInput, proposeCardEditTool } from "./proposeCardEdit";
import { describesChoiceAsOpen } from "./test-proposal-text";
import { CARDS_PER_DELETION, deleteInput, proposeDeleteTool } from "./proposeDelete";
import { readCardsInput, readFlashcardsTool } from "./readFlashcards";
import { chatToolList } from "./registry";
import { linkToolResults, toolNote, toolView } from "./results";
import { armChatTools, chatTools, setTools, stopToolServer, type FilePlace, type ToolTurn } from "./server";

/*
 * The chat reads every flashcard, the ones the student wrote included, and proposes to rewrite or delete any of them;
 * nothing changes until the student applies the card, and «Annulla» takes it back.
 */

type Db = ReturnType<typeof openDatabase>;

function fixture() {
  const db = openDatabase(":memory:");
  const run = (sql: string, ...args: unknown[]) => db.prepare(sql).run(...args);
  const { planId } = createPlan(db, {
    title: "Fisica 1",
    subject: "Fisica",
    sourceIds: [],
    sessions: [],
    draftTopics: ["Cinematica", "Dinamica"].map((title) => ({ title })),
  });
  const topic = (title: string) => db.prepare("SELECT id FROM topics WHERE plan_id = ? AND title = ?").pluck().get(planId, title) as string;
  const subjectId = db.prepare("SELECT subject_id FROM plans WHERE id = ?").pluck().get(planId) as string;
  run("INSERT INTO subjects (id, name, created_at) VALUES ('chem', 'Chimica generale', 1)");
  const card = db.prepare(
    "INSERT INTO cards (id, plan_id, topic_id, subject_id, front, back, seed_key, suspended, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  // Fisica: in the exam, a card this chat made, one another chat made, one Pyxis generated and one the student wrote;
  // outside the exam, one more the student wrote. Chimica: one card another chat made.
  card.run("here", planId, topic("Cinematica"), subjectId, "Che cos'è la velocità?", "$v = \\frac{ds}{dt}$", "s1", 0, 1);
  card.run("there", planId, topic("Dinamica"), subjectId, "Seconda legge di Newton?", "$F = ma$", "s2", 0, 2);
  card.run("gen", planId, topic("Dinamica"), subjectId, "Che cos'è la quantità di moto?", "$p = mv$", "s3", 1, 3);
  card.run("mine", planId, topic("Cinematica"), subjectId, "La mia domanda sulla velocità", "La mia risposta", null, 0, 4);
  card.run("loose", null, null, subjectId, "Unità di misura della forza?", "Il newton", null, 0, 5);
  card.run("chem1", null, null, "chem", "Che cos'è un atomo?", "La più piccola parte di un elemento", "s4", 0, 6);
  run("INSERT INTO card_reviews (id, card_id, rating, state_json, reviewed_at) VALUES ('rev', 'here', 'good', '{}', 9)");
  run("INSERT INTO chats (id, title, created_at, updated_at) VALUES ('chat', 'Fisica', 1, 1), ('other', 'Altro', 1, 1)");
  const made = db.prepare(
    "INSERT INTO chat_tool_results (id, chat_id, message_id, tool, data_json, created_at) VALUES (?, ?, NULL, 'create_flashcards', ?, 1)",
  );
  made.run("made-here", "chat", JSON.stringify({ cardIds: ["here"], duplicates: 0, title: null, deck: "Fisica 1", fronts: [] }));
  made.run("made-there", "other", JSON.stringify({ cardIds: ["there", "chem1"], duplicates: 0, title: null, deck: "Fisica 1", fronts: [] }));
  current = db;
  return { db, planId, subjectId, topic };
}

let current: Db | undefined;

function turn(place: { planId: string | null; subject: string | null }, chatId = "chat", guess?: FilePlace): ToolTurn {
  current
    ?.prepare("UPDATE chats SET scope_json = ?, subject = ? WHERE id = ?")
    .run(JSON.stringify({ planId: place.planId, ids: [], subjectBy: "student" }), place.subject, chatId);
  return {
    chatId,
    tally: {},
    kept: {},
    place: () => place,
    // The subject `chat/turn.ts` guesses for a chat with none, when the test gives one.
    ...(guess ? { fileIn: () => guess } : {}),
    engine: () => ({ provider: "claude", model: "s" }),
    started: () => undefined,
    finished: () => undefined,
  };
}

let messages = 0;
function save(db: Db, chatId: string, resultId: string): void {
  messages += 1;
  const id = `m${messages}`;
  db.prepare(`INSERT INTO messages (id, chat_id, role, body, created_at) VALUES (?, ?, 'assistant', ?, ?)`).run(id, chatId, `\`\`\`pyxis-tool\n${resultId}\n\`\`\``, messages);
  linkToolResults(db, chatId, id, [resultId]);
}

function jobs(db: Db) {
  setToolRunner(createRunner(db, () => undefined));
}
afterEach(async () => {
  setToolRunner(undefined);
  setAppLogRoot("");
  await stopToolServer();
});

type Listed = { total: number; listed: string; more?: string; looked_in?: string; missing?: string; cards: Array<Record<string, unknown>> };

async function read(db: Db, place: { planId: string | null; subject: string | null }, args: Record<string, unknown> = {}): Promise<Listed> {
  const out = await readFlashcardsTool(db).run(turn(place), readCardsInput.parse(args));
  expect(out.declined).toBeUndefined();
  expect(out.shown).toBeUndefined();
  return JSON.parse(out.text) as Listed;
}

const ids = (listed: Listed) => listed.cards.map((card) => card.id);
const text = (db: Db, id: string) => db.prepare("SELECT front, back FROM cards WHERE id = ?").get(id) as { front: string; back: string };
const reviews = (db: Db) => db.prepare("SELECT * FROM card_reviews ORDER BY id").all();

describe("read_flashcards", () => {
  it("lists every card of the chat's subject with where it came from, and reads every subject when the chat has none", async () => {
    const { db, planId } = fixture();
    const listed = await read(db, { planId, subject: "Fisica" });
    expect(listed.looked_in).toBe("the subject Fisica");
    expect(listed.total).toBe(5);
    expect(listed.more).toBeUndefined();
    const byId = Object.fromEntries(listed.cards.map((card) => [card.id, card]));
    expect(byId.here).toMatchObject({ origin: "this_chat", subject: "Fisica", exam: "Fisica 1", topic: "Cinematica", suspended: false, back: "$v = \\frac{ds}{dt}$" });
    expect(byId.there).toMatchObject({ origin: "any_chat", topic: "Dinamica" });
    expect(byId.gen).toMatchObject({ origin: "app", suspended: true });
    expect(byId.mine).toMatchObject({ origin: "hand_written" });
    expect(byId.loose).toMatchObject({ origin: "hand_written", exam: null, topic: null });
    expect(ids(await read(db, { planId: null, subject: null }))).toContain("chem1");
    expect((await read(db, { planId, subject: "Fisica" }, { all_subjects: true })).total).toBe(6);
    expect(ids(await read(db, { planId, subject: "Fisica" }, { subject: "chimica generale" }))).toEqual(["chem1"]);
  });

  it("filters by origin, topic, exam, words and cards outside any exam, and never lists a deleted or archived card", async () => {
    const { db, planId } = fixture();
    const place = { planId, subject: "Fisica" };
    expect(ids(await read(db, place, { origin: "hand_written" })).sort()).toEqual(["loose", "mine"]);
    expect(ids(await read(db, place, { origin: "any_chat" })).sort()).toEqual(["here", "there"]);
    expect(ids(await read(db, place, { origin: "this_chat" }))).toEqual(["here"]);
    expect(ids(await read(db, place, { origin: "app" }))).toEqual(["gen"]);
    expect(ids(await read(db, place, { topic: "cinematica" })).sort()).toEqual(["here", "mine"]);
    expect(ids(await read(db, place, { exam: "Fisica 1", topic: "Dinamica" })).sort()).toEqual(["gen", "there"]);
    // The search folds case and accents, as Flashcard's does.
    expect(ids(await read(db, place, { search: "VELOCITA" })).sort()).toEqual(["here", "mine"]);
    expect(ids(await read(db, place, { outside_exams: true }))).toEqual(["loose"]);
    db.prepare("UPDATE cards SET removed = 1 WHERE id = 'gen'").run();
    db.prepare("UPDATE topics SET archived_at = 1 WHERE title = 'Cinematica'").run();
    expect(ids(await read(db, place)).sort()).toEqual(["loose", "there"]);
    // Nor by id, read before the topic was archived.
    const byId = await read(db, place, { ids: ["here", "there"] });
    expect(ids(byId)).toEqual(["there"]);
    expect(byId.missing).toMatch(/1 of the ids are not in the deck.*archived.*"here"/);
  });

  it("caps the list, counts what it left out, cuts a long text and gives it whole by id", async () => {
    const { db, planId, subjectId } = fixture();
    const long = `${"a".repeat(500)} fine`;
    db.prepare("INSERT INTO cards (id, subject_id, front, back, seed_key, created_at) VALUES ('long', ?, 'Lunga', ?, NULL, 99)").run(subjectId, long);
    const place = { planId, subject: "Fisica" };
    const first = await read(db, place, { limit: 2 });
    expect(first).toMatchObject({ total: 6, listed: "cards 1 to 2 of 6" });
    expect(first.more).toMatch(/^4 more match: read them with offset 2/);
    const rest = await read(db, place, { limit: 60, offset: 2 });
    expect(rest.cards).toHaveLength(4);
    expect([...ids(first), ...ids(rest)].sort()).toEqual(["gen", "here", "long", "loose", "mine", "there"]);
    const cut = rest.cards.find((card) => card.id === "long")!;
    expect(cut.cut).toBe(true);
    expect((cut.back as string).length).toBeLessThan(long.length);
    const whole = await read(db, place, { ids: ["long", "gone"] });
    expect(whole.cards[0]).toMatchObject({ id: "long", back: long });
    expect(whole.cards[0]!.cut).toBeUndefined();
    expect(whole.missing).toMatch(/1 of the ids are not in the deck.*"gone"/);
    expect(readCardsInput.safeParse({ limit: 61 }).success).toBe(false);
    expect(readCardsInput.safeParse({ ids: Array.from({ length: 21 }, (_, i) => `c${i}`) }).success).toBe(false);
  });

  it("refuses an exam title two exams share instead of reading the first, and says to name the subject", async () => {
    const { db } = fixture();
    createPlan(db, { title: "Fisica 1", subject: "Chimica generale", sourceIds: [], sessions: [], draftTopics: [{ title: "Atomi" }] });
    const out = await readFlashcardsTool(db).run(turn({ planId: null, subject: null }), readCardsInput.parse({ exam: "Fisica 1" }));
    expect(out.declined).toBe(true);
    expect(out.text).toMatch(/2 exams are called "Fisica 1".*name the subject/);
    // Named with its subject, the exam is the one of that subject.
    expect(ids(await read(db, { planId: null, subject: null }, { exam: "Fisica 1", subject: "Fisica" })).sort()).toEqual(["gen", "here", "mine", "there"]);
  });

  it("reads the subject Pyxis guesses for a chat with none, says so, and reads every subject when there is no guess", async () => {
    const { db } = fixture();
    const none = { planId: null, subject: null };
    const out = await readFlashcardsTool(db).run(turn(none, "chat", { ...none, subject: "Chimica generale", guessed: "named" }), readCardsInput.parse({}));
    const guessed = JSON.parse(out.text) as Listed & { guessed: string };
    expect(guessed.guessed).toMatch(/^This chat has no subject, so Pyxis read Chimica generale, the subject the question names\./);
    expect(ids(guessed)).toEqual(["chem1"]);
    // all_subjects reads past the guess, and a turn with no guess reads every subject.
    expect((await read(db, none, { all_subjects: true })).total).toBe(6);
    const noGuess = await readFlashcardsTool(db).run(turn(none, "chat", { ...none, candidates: ["Fisica", "Chimica generale"] }), readCardsInput.parse({}));
    expect((JSON.parse(noGuess.text) as Listed).total).toBe(6);
  });

  it("says which subjects there are when the one asked for does not exist", async () => {
    const { db, planId } = fixture();
    const out = await readFlashcardsTool(db).run(turn({ planId, subject: "Fisica" }), readCardsInput.parse({ subject: "Storia" }));
    expect(out.declined).toBe(true);
    expect(out.text).toMatch(/No subject matches "Storia".*"Chimica generale", "Fisica"/);
  });

  it("is offered with the edit proposal to every chat turn, with or without jobs", () => {
    const { db } = fixture();
    for (const jobs of [false, true]) expect(chatToolList(db, jobs).map((tool) => tool.name)).toEqual(expect.arrayContaining(["read_flashcards", "propose_card_edit"]));
  });
});

describe("propose_card_edit", () => {
  it("changes nothing until «Applica», then keeps the cards' reviews, folds the search text again, and «Annulla» puts the old text back", async () => {
    const { db, planId } = fixture();
    const before = reviews(db);
    const out = await proposeCardEditTool(db).run(
      turn({ planId, subject: "Fisica" }),
      cardEditInput.parse({ cards: [{ id: "here", back: "$v = \\dot s$, la derivata della posizione" }, { id: "mine", front: "Che cos'è la velocità istantanea?" }] }),
    );
    expect(out.declined).toBeUndefined();
    expect(out.text).toMatch(/new text for 2 flashcards, 1 of them written by the student.*nothing has changed/);
    expect(describesChoiceAsOpen(out.text)).toBe(false);
    const id = out.shown!.resultId;
    expect(text(db, "here").back).toBe("$v = \\frac{ds}{dt}$");
    save(db, "chat", id);
    const view = toolView(db, "chat", id) as CardEditProposalView;
    expect(view).toMatchObject({ state: "pending", ready: true, restorable: false, back: null });
    expect(view.cards).toEqual([
      {
        id: "here",
        place: "Fisica 1 · Cinematica",
        handMade: false,
        before: { front: "Che cos'è la velocità?", back: "$v = \\frac{ds}{dt}$" },
        after: { front: "Che cos'è la velocità?", back: "$v = \\dot s$, la derivata della posizione" },
      },
      {
        id: "mine",
        place: "Fisica 1 · Cinematica",
        handMade: true,
        before: { front: "La mia domanda sulla velocità", back: "La mia risposta" },
        after: { front: "Che cos'è la velocità istantanea?", back: "La mia risposta" },
      },
    ]);
    expect(toolNote(view)).toMatch(/has not decided yet, and nothing has changed/);

    const applied = decideProposal(db, "chat", id, "apply", view.seen) as CardEditProposalView;
    expect(applied).toMatchObject({ state: "applied", restorable: true });
    expect(text(db, "here").back).toBe("$v = \\dot s$, la derivata della posizione");
    expect(text(db, "mine").front).toBe("Che cos'è la velocità istantanea?");
    expect(reviews(db)).toEqual(before);
    expect(browseCards(db, { query: "istantanea" }, Date.now()).cards.map((card) => card.id)).toEqual(["mine"]);
    expect(toolNote(applied)).toMatch(/the student applied it/);

    const restored = decideProposal(db, "chat", id, "undo", undefined) as CardEditProposalView;
    expect(restored).toMatchObject({ state: "restored", back: 2 });
    expect(text(db, "here").back).toBe("$v = \\frac{ds}{dt}$");
    expect(text(db, "mine").front).toBe("La mia domanda sulla velocità");
    expect(browseCards(db, { query: "istantanea" }, Date.now()).cards).toEqual([]);
    expect(reviews(db)).toEqual(before);
  });

  it("goes stale when a card it names is edited or deleted before the student decides, and writes nothing", async () => {
    const { db, planId } = fixture();
    const tool = proposeCardEditTool(db);
    const first = (await tool.run(turn({ planId, subject: "Fisica" }), cardEditInput.parse({ cards: [{ id: "gen", back: "$p = m v$ (vettore)" }] }))).shown!.resultId;
    save(db, "chat", first);
    const seen = (toolView(db, "chat", first) as CardEditProposalView).seen;
    db.prepare("UPDATE cards SET back = '$\\vec p = m \\vec v$' WHERE id = 'gen'").run();
    expect(toolView(db, "chat", first)).toMatchObject({ state: "stale" });
    expect(decideProposal(db, "chat", first, "apply", seen).state).toBe("stale");
    expect(text(db, "gen").back).toBe("$\\vec p = m \\vec v$");
    expect(toolNote(toolView(db, "chat", first)!)).toMatch(/the cards changed before the student decided/);
    // A stale card can still be declined, so it leaves the chat's way.
    expect(decideProposal(db, "chat", first, "decline", undefined).state).toBe("declined");

    const second = (await tool.run(turn({ planId, subject: "Fisica" }), cardEditInput.parse({ cards: [{ id: "there", front: "Enuncia la seconda legge" }] }))).shown!.resultId;
    save(db, "chat", second);
    db.prepare("UPDATE cards SET removed = 1 WHERE id = 'there'").run();
    expect(toolView(db, "chat", second)).toMatchObject({ state: "stale" });
  });

  it("puts back on «Annulla» only the cards nobody edited again, and says when it no longer can", async () => {
    const { db, planId } = fixture();
    const tool = proposeCardEditTool(db);
    const id = (
      await tool.run(turn({ planId, subject: "Fisica" }), cardEditInput.parse({ cards: [{ id: "here", front: "Velocità?" }, { id: "there", front: "Newton II?" }] }))
    ).shown!.resultId;
    save(db, "chat", id);
    decideProposal(db, "chat", id, "apply", (toolView(db, "chat", id) as CardEditProposalView).seen);
    // The student edits one of them again in Flashcard: «Annulla» leaves it as they wrote it.
    db.prepare("UPDATE cards SET front = 'La mia versione' WHERE id = 'there'").run();
    expect(decideProposal(db, "chat", id, "undo", undefined)).toMatchObject({ state: "restored", back: 1 });
    expect(text(db, "here").front).toBe("Che cos'è la velocità?");
    expect(text(db, "there").front).toBe("La mia versione");
    // The next turn hears that only one card went back, and that the other keeps the student's newer text.
    expect(toolNote(toolView(db, "chat", id)!)).toMatch(/undid it for 1 of the 2 flashcards.*the other 1 kept the newer text/);

    const again = (await tool.run(turn({ planId, subject: "Fisica" }), cardEditInput.parse({ cards: [{ id: "gen", front: "p?" }] }))).shown!.resultId;
    save(db, "chat", again);
    decideProposal(db, "chat", again, "apply", (toolView(db, "chat", again) as CardEditProposalView).seen);
    db.prepare("UPDATE cards SET front = 'altro' WHERE id = 'gen'").run();
    expect(toolView(db, "chat", again)).toMatchObject({ state: "applied", restorable: false });
    expect(decideProposal(db, "chat", again, "undo", undefined)).toMatchObject({ state: "applied" });
    expect(text(db, "gen").front).toBe("altro");
  });

  it("refuses ids that are not cards, a card named twice, a card with no new text, and text that is already so", async () => {
    const { db, planId } = fixture();
    const tool = proposeCardEditTool(db);
    const place = { planId, subject: "Fisica" };
    expect((await tool.run(turn(place), cardEditInput.parse({ cards: [{ id: "nope", front: "x" }] }))).text).toMatch(/not a flashcard in the deck \(nope\)/);
    expect((await tool.run(turn(place), cardEditInput.parse({ cards: [{ id: "here", front: "x" }, { id: "here", back: "y" }] }))).text).toMatch(/named twice/);
    expect((await tool.run(turn(place), cardEditInput.parse({ cards: [{ id: "here" }] }))).text).toMatch(/has neither/);
    expect((await tool.run(turn(place), cardEditInput.parse({ cards: [{ id: "here", front: "Che cos'è la velocità?" }] }))).text).toMatch(/already reads as you proposed/);
    expect(db.prepare("SELECT count(*) FROM chat_tool_results WHERE tool = 'propose_card_edit'").pluck().get()).toBe(0);
    const tooMany = { cards: Array.from({ length: CARDS_PER_EDIT + 1 }, (_, i) => ({ id: `c${i}`, front: "x" })) };
    expect(cardEditInput.safeParse(tooMany).success).toBe(false);
    // One proposal of this kind per answer.
    const one = turn(place);
    expect((await tool.run(one, cardEditInput.parse({ cards: [{ id: "here", front: "a" }] }))).declined).toBeUndefined();
    expect((await tool.run(one, cardEditInput.parse({ cards: [{ id: "there", front: "b" }] }))).text).toMatch(/already proposed an edit/);
  });
});

describe("propose_delete, the ways of naming cards that read_flashcards brings", () => {
  it("finds the cards any chat made in the subject, not only this chat's, and leaves the other subject's alone", async () => {
    const { db } = fixture();
    jobs(db);
    // The tester's case: "delete the flashcards you made", asked in a chat other than the one that made them.
    const out = await proposeDeleteTool(db).run(turn({ planId: null, subject: "Fisica" }, "chat"), deleteInput.parse({ kind: "flashcards", made_by_chats: true }));
    expect(out.declined).toBeUndefined();
    expect(out.text).toMatch(/2 flashcards your tools created in Fisica, in any chat/);
    const id = out.shown!.resultId;
    save(db, "chat", id);
    const view = toolView(db, "chat", id) as DeleteProposalView;
    expect(view).toMatchObject({ state: "pending", set: "chats", place: "Fisica", count: 2, handMadeIn: 0, reviewed: 1, fronts: [] });
    expect(decideProposal(db, "chat", id, "apply", view.seen).state).toBe("applied");
    expect(db.prepare("SELECT id FROM cards WHERE removed = 1 ORDER BY id").pluck().all()).toEqual(["here", "there"]);
    expect(decideProposal(db, "chat", id, "undo", undefined)).toMatchObject({ state: "restored", back: 2 });
    expect(db.prepare("SELECT count(*) FROM cards WHERE removed = 1").pluck().get()).toBe(0);
  });

  it("takes the whole subject, the student's own cards only when asked, and «Annulla» brings those back too", async () => {
    const { db, planId } = fixture();
    jobs(db);
    const tool = proposeDeleteTool(db);
    const place = { planId, subject: "Fisica" };
    const without = (await tool.run(turn(place), deleteInput.parse({ kind: "flashcards", whole_subject: true }))).shown!.resultId;
    expect(toolView(db, "chat", without)).toMatchObject({ set: "all", count: 3, handMadeIn: 0, handMade: 2 });
    const out = await tool.run(turn(place), deleteInput.parse({ kind: "flashcards", whole_subject: true, include_hand_written: true }));
    expect(out.text).toMatch(/5 flashcards of Fisica, all of them; 2 of them the student wrote by hand: say so in your sentence/);
    const id = out.shown!.resultId;
    save(db, "chat", id);
    const view = toolView(db, "chat", id) as DeleteProposalView;
    expect(view).toMatchObject({ set: "all", count: 5, handMadeIn: 2, handMade: 0 });
    expect(toolNote(view)).toMatch(/deleting 5 flashcards of Fisica, all of them, 2 of them written by the student/);
    decideProposal(db, "chat", id, "apply", view.seen);
    // The student's cards leave the deck as Pyxis's do, marked with this deletion, so nothing is lost for good.
    expect(db.prepare("SELECT id, removed_by FROM cards WHERE removed = 1 ORDER BY id").all()).toEqual(
      ["gen", "here", "loose", "mine", "there"].map((card) => ({ id: card, removed_by: id })),
    );
    expect(db.prepare("SELECT removed FROM cards WHERE id = 'chem1'").pluck().get()).toBe(0);
    decideProposal(db, "chat", id, "undo", undefined);
    expect(db.prepare("SELECT count(*) FROM cards WHERE removed = 1").pluck().get()).toBe(0);
  });

  it("finds a subject named with two spaces inside, as the Library lets a student write it, by its name with one or two", async () => {
    const { db, planId } = fixture();
    jobs(db);
    db.prepare("UPDATE subjects SET name = 'Chimica  generale' WHERE id = 'chem'").run();
    const tool = proposeDeleteTool(db);
    for (const subject of ["Chimica  generale", "chimica generale"]) {
      const out = await tool.run(turn({ planId, subject: "Fisica" }), deleteInput.parse({ kind: "flashcards", whole_subject: true, subject }));
      expect(out.declined, subject).toBeUndefined();
      expect(toolView(db, "chat", out.shown!.resultId), subject).toMatchObject({ set: "all", count: 1, place: "Chimica  generale" });
    }
  });

  it("deletes exact cards by id in any subject, counts the student's among them, and refuses ids that are not cards", async () => {
    const { db, planId } = fixture();
    jobs(db);
    const tool = proposeDeleteTool(db);
    const place = { planId, subject: "Fisica" };
    const id = (await tool.run(turn(place), deleteInput.parse({ kind: "flashcards", card_ids: ["mine", "chem1", "mine"] }))).shown!.resultId;
    save(db, "chat", id);
    const view = toolView(db, "chat", id) as DeleteProposalView;
    expect(view).toMatchObject({ set: "ids", count: 2, handMadeIn: 1, place: "Chimica generale, Fisica", name: null });
    expect(view.fronts.sort()).toEqual(["Che cos'è un atomo?", "La mia domanda sulla velocità"]);
    decideProposal(db, "chat", id, "apply", view.seen);
    expect(db.prepare("SELECT id FROM cards WHERE removed = 1 ORDER BY id").pluck().all()).toEqual(["chem1", "mine"]);
    expect((toolView(db, "chat", id) as DeleteProposalView).fronts).toHaveLength(2);
    expect((await tool.run(turn(place), deleteInput.parse({ kind: "flashcards", card_ids: ["here", "nope"] }))).text).toMatch(/One id is not a flashcard in the deck \(nope\)/);
    expect((await tool.run(turn(place), deleteInput.parse({ kind: "flashcards", card_ids: ["here"], whole_subject: true }))).text).toMatch(/one way only/);
    expect((await tool.run(turn(place), deleteInput.parse({ kind: "flashcards", topic: "Cinematica", include_hand_written: true }))).text).toMatch(/goes with `whole_subject` only/);
    expect(deleteInput.safeParse({ kind: "flashcards", card_ids: Array.from({ length: CARDS_PER_DELETION + 1 }, (_, i) => `c${i}`) }).success).toBe(false);
  });

  it("refuses more cards than one deletion may take, and a subject-wide set from a chat with no subject", async () => {
    const { db, subjectId } = fixture();
    jobs(db);
    const insert = db.prepare("INSERT INTO cards (id, subject_id, front, back, seed_key, created_at) VALUES (?, ?, ?, 'b', ?, 1)");
    for (let i = 0; i < CARDS_PER_DELETION; i++) insert.run(`many${i}`, subjectId, `m${i}`, `m${i}`);
    const tool = proposeDeleteTool(db);
    expect((await tool.run(turn({ planId: null, subject: "Fisica" }), deleteInput.parse({ kind: "flashcards", whole_subject: true }))).text).toMatch(/more than the 200/);
    expect((await tool.run(turn({ planId: null, subject: null }), deleteInput.parse({ kind: "flashcards", made_by_chats: true }))).text).toMatch(/no subject.*card_ids/);
  });

  it("takes the subject Pyxis guesses for a chat with none into the request, so the card stays pending, and asks when there is no guess", async () => {
    const { db } = fixture();
    jobs(db);
    const none = { planId: null, subject: null };
    const tool = proposeDeleteTool(db);
    const out = await tool.run(turn(none, "chat", { ...none, subject: "Fisica", guessed: "passages" }), deleteInput.parse({ kind: "flashcards", made_by_chats: true }));
    expect(out.text).toMatch(/This chat had no subject, so Pyxis took Fisica/);
    const id = out.shown!.resultId;
    save(db, "chat", id);
    // Read again with no turn, from the chat's place, which still has no subject: the request names it.
    const view = toolView(db, "chat", id) as DeleteProposalView;
    expect(view).toMatchObject({ state: "pending", set: "chats", place: "Fisica", count: 2 });
    expect(decideProposal(db, "chat", id, "apply", view.seen).state).toBe("applied");
    expect(db.prepare("SELECT id FROM cards WHERE removed = 1 ORDER BY id").pluck().all()).toEqual(["here", "there"]);

    const asked = await tool.run(turn(none, "chat", { ...none, candidates: ["Fisica", "Chimica generale"] }), deleteInput.parse({ kind: "flashcards", whole_subject: true }));
    expect(asked.declined).toBe(true);
    expect(asked.text).toMatch(/which subject, naming Fisica, Chimica generale/);
    expect(asked.text).toMatch(/exactly as written here/);
    // A subject the model names itself works from any chat, and only with a subject-wide set.
    expect((await tool.run(turn(none), deleteInput.parse({ kind: "flashcards", whole_subject: true, subject: "chimica generale" }))).shown).toBeDefined();
    expect((await tool.run(turn(none), deleteInput.parse({ kind: "flashcards", card_ids: ["gen"], subject: "Fisica" }))).text).toMatch(/goes with `made_by_chats` or `whole_subject` only/);
  });

  it("keeps a proposal named the older ways resolving to the same action, so it stays pending across this update", async () => {
    const { db, planId } = fixture();
    jobs(db);
    const id = (await proposeDeleteTool(db).run(turn({ planId, subject: "Fisica" }), deleteInput.parse({ kind: "flashcards", made_in_chat: true }))).shown!.resultId;
    save(db, "chat", id);
    const stored = JSON.parse(db.prepare("SELECT data_json FROM chat_tool_results WHERE id = ?").pluck().get(id) as string) as { proposal: Record<string, unknown> };
    expect(Object.keys(stored.proposal)).not.toContain("set");
    expect(Object.keys(stored.proposal)).not.toContain("handMadeIn");
    expect(toolView(db, "chat", id)).toMatchObject({ state: "pending", set: "chat", count: 1, handMadeIn: 0 });
  });
});

describe("the edit card and the rest of the chat", () => {
  it("closes for good when a later reply is kept with a proposal of another kind", async () => {
    const { db, planId } = fixture();
    jobs(db);
    const place = { planId, subject: "Fisica" };
    const edit = (await proposeCardEditTool(db).run(turn(place), cardEditInput.parse({ cards: [{ id: "here", front: "Velocità?" }] }))).shown!.resultId;
    save(db, "chat", edit);
    const seen = (toolView(db, "chat", edit) as CardEditProposalView).seen;
    const deletion = (await proposeDeleteTool(db).run(turn(place), deleteInput.parse({ kind: "flashcards", card_ids: ["gen"] }))).shown!.resultId;
    save(db, "chat", deletion);
    expect(toolView(db, "chat", edit)).toMatchObject({ state: "expired" });
    expect(decideProposal(db, "chat", edit, "apply", seen).state).toBe("expired");
    expect(text(db, "here").front).toBe("Che cos'è la velocità?");
  });

  it("goes to the app log by name and the shape of its arguments, never the cards' text or the words searched", async () => {
    const { db, planId } = fixture();
    const dir = tempDir("pyxis-applog-");
    setAppLogRoot(dir);
    setTools(chatToolList(db, false));
    const { url, token } = await chatTools("chat");
    const disarm = armChatTools(turn({ planId, subject: "Fisica" }));
    const call = (name: string, args: unknown) =>
      fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      }).then((response) => response.json() as Promise<{ result: { content: Array<{ text: string }> } }>);
    const read = await call("read_flashcards", { search: "velocità" });
    expect(read.result.content[0]!.text).toContain("Che cos'è la velocità?");
    await call("propose_card_edit", { cards: [{ id: "here", back: "Spazio diviso tempo" }] });
    disarm();
    await flushAppLog();
    const log = readFileSync(join(dir, "app.log"), "utf8");
    const lines = log.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line.event === "chat.tool");
    expect(lines).toMatchObject([
      { tool: "read_flashcards", args: "search:s8", outcome: "made" },
      { tool: "propose_card_edit", args: "cards:a1", outcome: "made" },
    ]);
    for (const study of ["velocità", "Che cos'è", "Spazio diviso tempo", "frac"]) expect(log).not.toContain(study);
  });
});
