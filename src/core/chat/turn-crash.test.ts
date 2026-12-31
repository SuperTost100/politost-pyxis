import type Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../db/connection";
import type { EngineResult, TurnInput } from "../engine/funnel";
import { chatToolList } from "../tools/registry";
import { startToolResults } from "../tools/results";
import { setTools, stopToolServer } from "../tools/server";
import { askTurn, keepUnfinishedReplies, readChat, recoverUnfinishedReplies, regenerateTurn } from "./turn";
import { KEEP_EVERY_MS, keepReply, unfinishedChats } from "./unfinished";

const open: Database.Database[] = [];
const dirs: string[] = [];
afterEach(async () => {
  vi.useRealTimers();
  await stopToolServer();
  for (const db of open.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const reply = (text: string): EngineResult => ({ text, model: "claude-sonnet-5", provider: "claude", inputTokens: 12 });

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "pyxis-turn-crash-"));
  dirs.push(dir);
  const path = join(dir, "pyxis.db");
  const connect = () => {
    const db = openDatabase(path);
    open.push(db);
    return db;
  };
  const db = connect();
  db.prepare("INSERT INTO feature_engines (feature, selection_json, updated_at) VALUES ('default', ?, 1)").run(
    JSON.stringify({ provider: "claude", model: "claude-sonnet-5" }),
  );
  db.prepare("INSERT INTO subjects (id, name, created_at) VALUES ('phys', 'Fisica 1', 1)").run();
  setTools(chatToolList(db, false));
  /** Core dies without a word, and the next one opens the same file and starts as `chatHandlers` does. */
  const crash = () => {
    const next = connect();
    recoverUnfinishedReplies(next);
    startToolResults(next);
    return next;
  };
  return { db, crash };
}

/** An engine that streams `texts`, each the whole reply so far, and never finishes. */
function unfinished(texts: string[], first: (input: TurnInput) => Promise<void> = async () => undefined) {
  let written: () => void = () => undefined;
  const arrived = new Promise<void>((resolve) => (written = resolve));
  const run = async (input: TurnInput): Promise<EngineResult> => {
    await first(input);
    for (const text of texts) input.onDelta?.(text);
    written();
    return new Promise<EngineResult>(() => undefined);
  };
  return { run, arrived };
}

const kept = () => new Promise((resolve) => setTimeout(resolve, KEEP_EVERY_MS + 100));

async function createCards(input: TurnInput, cards: Array<{ front: string; back: string }>) {
  const response = await fetch(input.tools!.url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${input.tools!.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_flashcards", arguments: { cards } } }),
  });
  await response.text();
}

const cardsInDeck = (db: Database.Database) => db.prepare("SELECT count(*) FROM cards WHERE removed = 0").pluck().get();

describe("a crash of core while an answer is written (#666)", () => {
  it("keeps the question and the text so far of a new chat, as a stopped reply that Continue completes", async () => {
    const { db, crash } = setup();
    const half = unfinished(["Il lavoro", "Il lavoro è il prodotto"]);
    void askTurn(db, { text: "Che cos'è il lavoro?", run: half.run });
    await half.arrived;
    await kept();
    const next = crash();
    const chatId = next.prepare("SELECT id FROM chats").pluck().get() as string;
    expect(readChat(next, chatId).map(({ role, body, stopped, error }) => ({ role, body, stopped, error }))).toEqual([
      { role: "user", body: "Che cos'è il lavoro?", stopped: false, error: null },
      { role: "assistant", body: "Il lavoro è il prodotto", stopped: true, error: null },
    ]);
    expect(unfinishedChats(next)).toEqual([]);
    // A third start finds nothing left to do.
    recoverUnfinishedReplies(next);
    expect(readChat(next, chatId)).toHaveLength(2);
  });

  it("keeps the question alone when nothing had arrived", async () => {
    const { db, crash } = setup();
    const silent = unfinished([]);
    void askTurn(db, { text: "Che cos'è il lavoro?", run: silent.run });
    await silent.arrived;
    await kept();
    const next = crash();
    const chatId = next.prepare("SELECT id FROM chats").pluck().get() as string;
    expect(readChat(next, chatId).map((message) => message.role)).toEqual(["user"]);
  });

  it("puts a continued reply in the place of the one it continues", async () => {
    const { db, crash } = setup();
    const stop = new AbortController();
    const { chatId } = await askTurn(db, {
      text: "Che cos'è il lavoro?",
      signal: stop.signal,
      run: async (input) => {
        input.onDelta?.("Il lavoro è ");
        stop.abort();
        throw new DOMException("Engine turn cancelled", "AbortError");
      },
    });
    const more = unfinished([" il prodotto scalare"]);
    void regenerateTurn(db, { chatId, resume: true, run: more.run });
    await more.arrived;
    await kept();
    const replies = readChat(crash(), chatId).filter((message) => message.role === "assistant");
    expect(replies.map(({ body, stopped }) => ({ body, stopped }))).toEqual([{ body: "Il lavoro è il prodotto scalare", stopped: true }]);
  });

  it("keeps the cards the cut reply made, and gives the earlier answer its cards back when it was being answered again", async () => {
    const cards = [{ front: "Secondo principio?", back: "F = ma" }];
    const made = setup();
    const half = unfinished(["Ecco la carta."], (input) => createCards(input, cards));
    void askTurn(made.db, { text: "Fammi una flashcard di Fisica 1", run: half.run });
    await half.arrived;
    await kept();
    expect(cardsInDeck(made.crash())).toBe(1);

    for (const texts of [["Una nuova risposta a metà"], []]) {
      const { db, crash } = setup();
      const { chatId, message } = await askTurn(db, {
        text: "Fammi una flashcard di Fisica 1",
        run: async (input) => {
          await createCards(input, cards);
          return reply("Ecco.");
        },
      });
      const again = unfinished(texts);
      void regenerateTurn(db, { chatId, run: again.run });
      await again.arrived;
      await kept();
      expect(cardsInDeck(db)).toBe(0);
      const next = crash();
      expect(readChat(next, chatId).filter((row) => row.role === "assistant").map((row) => row.id)).toEqual([message!.id]);
      expect(cardsInDeck(next)).toBe(1);
      expect(unfinishedChats(next)).toEqual([]);
    }
  });

  it("gives the earlier answer its cards back when an exam under way refuses the cut one", async () => {
    const { db, crash } = setup();
    const { chatId, message } = await askTurn(db, {
      text: "Fammi una flashcard di Fisica 1",
      run: async (input) => {
        await createCards(input, [{ front: "Secondo principio?", back: "F = ma" }]);
        return reply("Ecco.");
      },
    });
    const again = unfinished(["Una nuova risposta a metà"]);
    void regenerateTurn(db, { chatId, run: again.run });
    await again.arrived;
    await kept();
    db.exec(`
      INSERT INTO plans (id,title,status,created_at,updated_at) VALUES ('p','Physics','ready',1,1);
      INSERT INTO items (id,plan_id,kind,body_json,created_at) VALUES ('exam','p','simulation','{"minutes":30,"questions":[]}',1);
      INSERT INTO attempts (id,plan_id,item_id,started_at) VALUES ('attempt','p','exam',1);
    `);
    const next = crash();
    expect(readChat(next, chatId).filter((row) => row.role === "assistant").map((row) => row.id)).toEqual([message!.id]);
    expect(cardsInDeck(next)).toBe(1);
  });

  it("leaves nothing behind once a turn ended: answered, answered again, failed, or kept by a quit", async () => {
    const { db } = setup();
    const { chatId } = await askTurn(db, {
      text: "Ciao",
      run: async (input) => {
        input.onDelta?.("Ciao!");
        expect(unfinishedChats(db)).toHaveLength(1);
        return reply("Ciao!");
      },
    });
    expect(unfinishedChats(db)).toEqual([]);
    await regenerateTurn(db, { chatId, run: async () => reply("Ciao di nuovo!") });
    await expect(
      regenerateTurn(db, {
        chatId,
        run: async (input) => {
          input.onDelta?.("Ci");
          throw new Error("engine-down");
        },
      }),
    ).rejects.toThrow("engine-down");
    expect(unfinishedChats(db)).toEqual([]);
    const half = unfinished(["Allora", "Allora, la forza"]);
    void askTurn(db, { chatId, text: "E la forza?", run: half.run });
    await half.arrived;
    keepUnfinishedReplies();
    await kept();
    expect(unfinishedChats(db)).toEqual([]);
    recoverUnfinishedReplies(db);
    expect(readChat(db, chatId).map((message) => message.body)).toEqual(["Ciao", "Ciao di nuovo!", "E la forza?", "Allora, la forza"]);
  });

  it("keeps a finished answer that came all at once, when core ends while its figure is drawn", async () => {
    const { db, crash } = setup();
    let drawing: () => void = () => undefined;
    const started = new Promise<void>((resolve) => (drawing = resolve));
    const figure = "```pyxis-figure\n" + JSON.stringify({ kind: "plot", caption: "Parabola", code: "plt.plot([1, 4, 9])" }) + "\n```";
    void askTurn(db, {
      text: "Disegna la parabola",
      python: () => {
        drawing();
        return new Promise(() => undefined);
      },
      run: async () => reply(`Ecco la parabola.\n\n${figure}\n\nHa il vertice in zero.`),
    });
    await started;
    await kept();
    const next = crash();
    const chatId = next.prepare("SELECT id FROM chats").pluck().get() as string;
    const answer = readChat(next, chatId).find((message) => message.role === "assistant");
    expect(answer).toMatchObject({ stopped: true });
    expect(answer!.body).toContain("Ecco la parabola.");
    expect(answer!.body).toContain("Ha il vertice in zero.");
  });

  it("leaves the earlier answer's cards in the deck when what a crash needs cannot be written", async () => {
    const { db } = setup();
    const { chatId } = await askTurn(db, {
      text: "Fammi una flashcard di Fisica 1",
      run: async (input) => {
        await createCards(input, [{ front: "Secondo principio?", back: "F = ma" }]);
        return reply("Ecco.");
      },
    });
    db.exec("CREATE TRIGGER full BEFORE INSERT ON settings WHEN new.key LIKE 'chat-answering-again:%' BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    await expect(regenerateTurn(db, { chatId, run: async () => reply("Nuova.") })).rejects.toThrow("disk full");
    expect(cardsInDeck(db)).toBe(1);
  });

  it("does not bring back a reply whose chat was deleted", async () => {
    const { db, crash } = setup();
    const half = unfinished(["Il lavoro"]);
    void askTurn(db, { text: "Che cos'è il lavoro?", run: half.run });
    await half.arrived;
    db.prepare("DELETE FROM chats").run();
    const next = crash();
    expect(next.prepare("SELECT count(*) FROM messages").pluck().get()).toBe(0);
    expect(unfinishedChats(next)).toEqual([]);
  });
});

describe("how often the text is kept", () => {
  it("writes the first piece at once, then at most once per interval, and always the last piece", () => {
    vi.useFakeTimers();
    const { db } = setup();
    let text = "";
    let writes = 0;
    const keeper = keepReply(db, "c", () => {
      writes += 1;
      return { text };
    });
    for (let piece = 1; piece <= 100; piece += 1) {
      text = `parola ${piece}`;
      keeper.changed();
      vi.advanceTimersByTime(20);
    }
    expect(writes).toBeGreaterThanOrEqual(5);
    expect(writes).toBeLessThanOrEqual(6);
    vi.advanceTimersByTime(KEEP_EVERY_MS);
    expect(unfinishedChats(db)).toEqual([{ chatId: "c", reply: { text: "parola 100" }, again: null }]);
    // A write still waiting when the turn ends must not come after the copy was let go.
    text = "subito";
    keeper.changed();
    text = "dopo la fine";
    keeper.changed();
    keeper.stop();
    vi.advanceTimersByTime(KEEP_EVERY_MS * 2);
    expect(unfinishedChats(db)).toEqual([{ chatId: "c", reply: { text: "subito" }, again: null }]);
  });
});
