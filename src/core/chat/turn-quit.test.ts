import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../db/connection";
import type { EngineResult, TurnInput } from "../engine/funnel";
import { chatToolList } from "../tools/registry";
import { setTools, stopToolServer } from "../tools/server";
import { askTurn, keepUnfinishedReplies, readChat, regenerateTurn } from "./turn";

afterEach(async () => {
  await stopToolServer();
});

const reply = (text: string): EngineResult => ({ text, model: "claude-sonnet-5", provider: "claude", inputTokens: 12 });

function setup() {
  const db = openDatabase(":memory:");
  db.prepare("INSERT INTO feature_engines (feature, selection_json, updated_at) VALUES ('default', ?, 1)").run(
    JSON.stringify({ provider: "claude", model: "claude-sonnet-5" }),
  );
  db.prepare("INSERT INTO subjects (id, name, created_at) VALUES ('phys', 'Fisica 1', 1)").run();
  setTools(chatToolList(db, false));
  return db;
}

/** A tool that writes `text`, after `first`, and never finishes: Pyxis quits meanwhile. */
function unfinished(text: string, first: (input: TurnInput) => Promise<void> = async () => undefined) {
  let written: () => void = () => undefined;
  const arrived = new Promise<void>((resolve) => {
    written = resolve;
  });
  const run = async (input: TurnInput): Promise<EngineResult> => {
    await first(input);
    if (text) input.onDelta?.(text);
    written();
    return new Promise<EngineResult>(() => undefined);
  };
  return { run, arrived };
}

async function createCards(input: TurnInput, cards: Array<{ front: string; back: string }>) {
  const response = await fetch(input.tools!.url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${input.tools!.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "create_flashcards", arguments: { cards } } }),
  });
  await response.text();
}

describe("quitting while an answer is written", () => {
  it("keeps what arrived as a stopped reply, which can be continued", async () => {
    const db = setup();
    const { chatId } = await askTurn(db, { text: "Ciao", run: async () => reply("Ciao!") });
    const half = unfinished("Il vettore posizione descrive");
    void askTurn(db, { chatId, text: "Che cos'è il vettore posizione?", run: half.run });
    await half.arrived;
    keepUnfinishedReplies();
    expect(readChat(db, chatId).at(-1)).toMatchObject({ role: "assistant", body: "Il vettore posizione descrive", stopped: true, error: null });
  });

  it("keeps the first question of a new chat with what arrived", async () => {
    const db = setup();
    const half = unfinished("Il lavoro è");
    void askTurn(db, { text: "Che cos'è il lavoro?", run: half.run });
    await half.arrived;
    keepUnfinishedReplies();
    const chatId = db.prepare("SELECT id FROM chats").pluck().get() as string;
    expect(readChat(db, chatId).map((message) => message.body)).toEqual(["Che cos'è il lavoro?", "Il lavoro è"]);
  });

  it("saves no empty reply when nothing had arrived, and nothing once the answer is whole", async () => {
    const db = setup();
    const { chatId } = await askTurn(db, { text: "Ciao", run: async () => reply("Ciao!") });
    keepUnfinishedReplies();
    expect(readChat(db, chatId).map((message) => message.body)).toEqual(["Ciao", "Ciao!"]);
    const silent = unfinished("");
    void askTurn(db, { chatId, text: "E poi?", run: silent.run });
    await silent.arrived;
    keepUnfinishedReplies();
    expect(readChat(db, chatId).map((message) => message.body)).toEqual(["Ciao", "Ciao!", "E poi?"]);
  });

  it("puts a continued reply in the place of the one it continues", async () => {
    const db = setup();
    const stop = new AbortController();
    const { chatId: before } = await askTurn(db, {
      text: "Che cos'è il lavoro?",
      signal: stop.signal,
      run: async (input) => {
        input.onDelta?.("Il lavoro è ");
        stop.abort();
        throw new DOMException("Engine turn cancelled", "AbortError");
      },
    });
    const more = unfinished(" il prodotto scalare");
    void regenerateTurn(db, { chatId: before, resume: true, run: more.run });
    await more.arrived;
    keepUnfinishedReplies();
    const replies = readChat(db, before).filter((message) => message.role === "assistant");
    expect(replies.map((message) => message.stopped)).toEqual([true]);
    expect(replies[0]!.body).toBe("Il lavoro è il prodotto scalare");
  });

  it("keeps the earlier answer and its cards when the answer was being written again", async () => {
    for (const text of ["Una nuova risposta a metà", ""]) {
      const db = setup();
      const cards = [{ front: "Secondo principio?", back: "F = ma" }];
      const { chatId, message } = await askTurn(db, {
        text: "Fammi una flashcard di Fisica 1",
        run: async (input) => {
          await createCards(input, cards);
          return reply("Ecco.");
        },
      });
      expect(db.prepare("SELECT count(*) FROM cards WHERE removed = 0").pluck().get()).toBe(1);
      const again = unfinished(text);
      void regenerateTurn(db, { chatId, run: again.run });
      await again.arrived;
      expect(db.prepare("SELECT count(*) FROM cards WHERE removed = 0").pluck().get()).toBe(0);
      keepUnfinishedReplies();
      expect(readChat(db, chatId).filter((row) => row.role === "assistant").map((row) => row.id)).toEqual([message!.id]);
      expect(db.prepare("SELECT count(*) FROM cards WHERE removed = 0").pluck().get()).toBe(1);
    }
  });
});
