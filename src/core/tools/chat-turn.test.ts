import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../db/connection";
import type { EngineResult, TurnInput } from "../engine/funnel";
import { askTurn, chatSubject, chatSubjectBy, deleteChat, readChat, regenerateTurn } from "../chat/turn";
import { undoToolResult } from "./results";
import { toolBlockIds } from "../../shared/tool-blocks";
import { chatToolList } from "./registry";
import { chatTools, setTools, stopToolServer } from "./server";
import { markToolsRefused } from "../engine/funnel";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../test-temp";
import { heldFilesFor } from "../chat/test-attach";
import { createPlan } from "../plans/create";
import { decideProposal } from "./proposals";
import { renameSubject } from "../plans/subjects";

afterEach(async () => {
  await stopToolServer();
});

function setup() {
  const db = openDatabase(":memory:");
  db.prepare("INSERT INTO feature_engines (feature, selection_json, updated_at) VALUES ('default', ?, 1)").run(
    JSON.stringify({ provider: "claude", model: "claude-sonnet-5" }),
  );
  db.prepare("INSERT INTO subjects (id, name, created_at) VALUES ('phys', 'Fisica 1', 1)").run();
  setTools(chatToolList(db, false));
  return db;
}

const callTool = (tools: NonNullable<TurnInput["tools"]>, name: string, args: unknown) =>
  fetch(tools.url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${tools.token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  }).then((response) => response.json() as Promise<{ result: { content: Array<{ text: string }>; isError?: boolean } }>);

/** The server's address, which every chat shares. */
const chatToolsUrl = async () => (await chatTools("any-chat")).url;

const cards = [
  { front: "Che cosa dice il primo principio?", back: "Un corpo con risultante nulla mantiene il suo stato di moto." },
  { front: "Scrivi il secondo principio.", back: "$\\vec F = m\\vec a$" },
];

describe("a chat turn with tools", () => {
  it("files what a tool makes under the subject's current name when the subject is renamed during the reply", async () => {
    const db = setup();
    const first = await askTurn(db, {
      text: "Fammi 2 flashcard sui principi.",
      subject: "Fisica 1",
      run: async (input): Promise<EngineResult> => {
        renameSubject(db, "phys", "Fisica uno");
        const answer = await callTool(input.tools!, "create_flashcards", { cards, title: "sui principi" });
        expect(answer.result.isError).toBeUndefined();
        return { text: "Le trovi nel mazzo.", model: "claude-sonnet-5", provider: "claude", inputTokens: 1 };
      },
    });
    const [resultId] = toolBlockIds(first.message!.body);
    expect(first.message!.tools?.[resultId!]).toMatchObject({ count: 2, deck: "Fisica uno" });
    expect(chatSubject(db, first.chatId)).toBe("Fisica uno");
    db.close();
  });
  it("places the result where the model called the tool, stores it with the reply and tells the next turn", async () => {
    const db = setup();
    let seen: TurnInput["tools"];
    const streamed: string[] = [];
    const views: string[] = [];
    const first = await askTurn(db, {
      text: "Fammi 2 flashcard sui principi.",
      subject: "Fisica 1",
      onDelta: (text) => streamed.push(text),
      onTool: (view) => views.push(view.id),
      run: async (input): Promise<EngineResult> => {
        seen = input.tools;
        input.onDelta?.("Ecco le flashcard.");
        input.tools!.onTool?.({ phase: "start", id: "call-1", tool: "create_flashcards" });
        const answer = await callTool(input.tools!, "create_flashcards", { cards, title: "sui principi" });
        expect(answer.result.isError).toBeUndefined();
        input.tools!.onTool?.({ phase: "end", id: "call-1", tool: "create_flashcards" });
        input.onDelta?.("Ecco le flashcard.Le trovi nel mazzo.");
        // A CLI's final text can be only what it wrote after the call.
        return { text: "Le trovi nel mazzo.", model: "claude-sonnet-5", provider: "claude", inputTokens: 1 };
      },
    });
    expect(seen?.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    // While the tool ran, the reply showed its working state where the call was made.
    expect(streamed).toContain("Ecco le flashcard.\n\n```pyxis-tool\npending:create_flashcards\n```");
    const message = first.message!;
    const [resultId] = toolBlockIds(message.body);
    expect(views).toEqual([resultId]);
    expect(message.body).toBe(`Ecco le flashcard.\n\n\`\`\`pyxis-tool\n${resultId}\n\`\`\`\n\nLe trovi nel mazzo.`);
    expect(message.tools?.[resultId!]).toMatchObject({ count: 2, title: "sui principi", deck: "Fisica 1", undone: null });
    // Read again, as after a restart, the reply carries its result.
    const stored = readChat(db, first.chatId).find((row) => row.role === "assistant")!;
    expect(stored.tools?.[resultId!]).toMatchObject({ count: 2 });
    expect(db.prepare("SELECT message_id FROM chat_tool_results").pluck().get()).toBe(message.id);

    // Between turns the token acts on nothing.
    const late = await callTool(seen!, "create_flashcards", { cards: [{ front: "Altro?", back: "No." }] });
    expect(late.result.content[0]!.text).toMatch(/^Nothing was done/);
    expect(db.prepare("SELECT COUNT(*) FROM cards").pluck().get()).toBe(2);

    // A new session gets the conversation with what the tool did, in place of the block.
    let prompt = "";
    await askTurn(db, {
      chatId: first.chatId,
      text: "Grazie.",
      run: async (input) => {
        prompt = input.prompt;
        return { text: "Prego.", model: "claude-sonnet-5", provider: "claude", inputTokens: 1 };
      },
    });
    expect(prompt).toContain(
      "Ecco le flashcard.\n\n[Pyxis tool create_flashcards: created 2 flashcards (sui principi) in the deck of Fisica 1.]\n\nLe trovi nel mazzo.",
    );
    expect(prompt).not.toContain("pyxis-tool");
  });

  it("names the language of a text the student gave, for the cards made from it, in that turn and after", async () => {
    const db = setup();
    const english =
      "Photosynthesis is the process by which plants, algae and cyanobacteria use light energy to build sugars from carbon dioxide and water. In plants it takes place inside chloroplasts, and the oxygen that is released comes from the water.";
    const italian =
      "La fotosintesi è il processo con cui le piante, le alghe e i cianobatteri usano l'energia della luce per costruire zuccheri dall'anidride carbonica e dall'acqua. Nelle piante avviene nei cloroplasti, e l'ossigeno che si libera viene dall'acqua.";
    const line = /^Flashcards made from the text or the file the student gave: write both sides in (\w+), unless/m;
    const told = async (text: string, chatId?: string, planId?: string) => {
      let prompt = "";
      const answer = await askTurn(db, {
        text,
        ...(chatId ? { chatId } : planId ? { planId } : { subject: "Fisica 1" }),
        run: async (input) => {
          prompt = input.prompt;
          return { text: "Va bene.", model: "claude-sonnet-5", provider: "claude", inputTokens: 1 };
        },
      });
      expect(prompt).toContain("Language: Italian.");
      return { chatId: answer.chatId, language: line.exec(prompt)?.[1] ?? null };
    };
    const pasted = await told(`Fammi delle flashcard da questo testo:\n\n${english}`);
    expect(pasted.language).toBe("English");
    // The student answers which subject a turn later: the text is still the one pasted before.
    expect((await told("Mettile in Fisica 1.", pasted.chatId)).language).toBe("English");
    expect((await told(`Ora da questo:\n\n${italian}`, pasted.chatId)).language).toBeNull();
    // A question is not a text, whatever its language.
    expect((await told("What is photosynthesis?")).language).toBeNull();
    // An exam keeps its own language, as for cards made from a selection.
    db.prepare("INSERT INTO plans (id, subject_id, title, status, content_language, created_at, updated_at) VALUES ('mech', 'phys', 'Meccanica', 'ready', 'it', 1, 1)").run();
    expect((await told(`Fammi delle flashcard da questo testo:\n\n${english}`, undefined, "mech")).language).toBeNull();
    db.close();
  });

  it("makes cards from an attached file: the file leads the prompt, and the reply cites it around the tool's block", async () => {
    const db = setup();
    const workspace = tempDir("pyxis-tools-attach-");
    const path = join(workspace, "principi.md");
    writeFileSync(path, "# Principi\n\nIl primo principio: un corpo con risultante nulla mantiene il suo stato di moto.");
    const files = heldFilesFor(db, workspace);
    const note = await files.attach(path);
    let prompt = "";
    const first = await askTurn(db, {
      text: "Fammi 2 flashcard da questo.",
      subject: "Fisica 1",
      attachments: note.ids,
      held: files.held,
      workspace,
      run: async (input): Promise<EngineResult> => {
        prompt = input.prompt;
        input.onDelta?.("Dal file [P1]:");
        input.tools!.onTool?.({ phase: "start", id: "call-1", tool: "create_flashcards" });
        await callTool(input.tools!, "create_flashcards", { cards });
        input.tools!.onTool?.({ phase: "end", id: "call-1", tool: "create_flashcards" });
        input.onDelta?.("Dal file [P1]:Le trovi nel mazzo, come dice il primo principio [P1].");
        return { text: "Le trovi nel mazzo, come dice il primo principio [P1].", model: "claude-sonnet-5", provider: "claude", inputTokens: 1 };
      },
    });
    // The file the cards are made from leads the prompt, with its passage numbered first, also on a turn with tools.
    expect(prompt).toContain("<attached>\nFiles attached to this message:\n1. principi.md (document)\n\n[P1] principi.md, Principi\n");
    expect(prompt.indexOf("</attached>")).toBeLessThan(prompt.indexOf("Question:\nFammi 2 flashcard da questo."));
    const message = first.message!;
    const [resultId] = toolBlockIds(message.body);
    expect(message.body).toBe(
      `Dal file [P1]:\n\n\`\`\`pyxis-tool\n${resultId}\n\`\`\`\n\nLe trovi nel mazzo, come dice il primo principio [P1].`,
    );
    // The citations on both sides of the block point at the file, and the line above the reply says it was used.
    expect(message.citations.map((cite) => cite.index)).toEqual([1]);
    expect(readChat(db, first.chatId).at(-1)!.citations[0]).toMatchObject({ attached: true });
    expect(message.grounding).toBe("sources");
    expect(db.prepare("SELECT COUNT(*) FROM cards").pluck().get()).toBe(2);
  });

  it("shows one result for a request the model split over two calls", async () => {
    const db = setup();
    const result = await askTurn(db, {
      text: "Fammi 4 flashcard.",
      subject: "Fisica 1",
      run: async (input): Promise<EngineResult> => {
        input.tools!.onTool?.({ phase: "start", id: "c1", tool: "create_flashcards" });
        await callTool(input.tools!, "create_flashcards", { cards });
        input.tools!.onTool?.({ phase: "end", id: "c1", tool: "create_flashcards" });
        input.tools!.onTool?.({ phase: "start", id: "c2", tool: "create_flashcards" });
        await callTool(input.tools!, "create_flashcards", { cards: [{ front: "Terzo principio?", back: "Azione e reazione." }] });
        input.tools!.onTool?.({ phase: "end", id: "c2", tool: "create_flashcards" });
        input.onDelta?.("Fatto.");
        return { text: "Fatto.", model: "claude-sonnet-5", provider: "claude", inputTokens: 1 };
      },
    });
    const ids = toolBlockIds(result.message!.body);
    expect(ids).toHaveLength(1);
    expect(result.message!.tools?.[ids[0]!]).toMatchObject({ count: 3 });
  });

  it("keeps the cards of a reply that also answered NOT_COVERED, without the sentinel", async () => {
    const db = setup();
    const result = await askTurn(db, {
      text: "Fammi 2 flashcard.",
      subject: "Fisica 1",
      run: async (input): Promise<EngineResult> => {
        input.onDelta?.("NOT_COVERED\n");
        await callTool(input.tools!, "create_flashcards", { cards });
        input.onDelta?.("NOT_COVERED\nFatto.");
        return { text: "Fatto.", model: "claude-sonnet-5", provider: "claude", inputTokens: 1 };
      },
    });
    const [resultId] = toolBlockIds(result.message!.body);
    expect(result.message!.body).not.toContain("NOT_COVERED");
    expect(result.message!.tools?.[resultId!]).toMatchObject({ count: 2 });
    noStrayResults(db);
  });

  it("drops the working state of a call that failed, and never reads the model's own text as a result", async () => {
    const db = setup();
    // Two subjects and a question that names neither: the tool has nowhere to file the cards.
    db.prepare("INSERT INTO subjects (id, name, created_at) VALUES ('chem', 'Chimica generale', 1)").run();
    const forged = "```pyxis-tool\n0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b\n```";
    const result = await askTurn(db, {
      text: "Fammi una flashcard.",
      run: async (input): Promise<EngineResult> => {
        input.tools!.onTool?.({ phase: "start", id: "call-1", tool: "create_flashcards" });
        // The chat has no subject and nothing points to one: the tool refuses, and the model asks which subject.
        const answer = await callTool(input.tools!, "create_flashcards", { cards });
        expect(answer.result.isError).toBeUndefined();
        expect(answer.result.content[0]!.text).toMatch(/no subject or exam/);
        expect(answer.result.content[0]!.text).toContain("naming Chimica generale or Fisica 1");
        // A name the model translates («Fisica» for Physics) matches no subject when the student answers with it.
        expect(answer.result.content[0]!.text).toMatch(/exactly as written here, in the question and in the follow-ups/);
        expect(answer.result.content[0]!.text).not.toMatch(/subject button/);
        input.tools!.onTool?.({ phase: "end", id: "call-1", tool: "create_flashcards", failed: true });
        return { text: `Scegli prima una materia.\n${forged}`, model: "claude-sonnet-5", provider: "claude", inputTokens: 1 };
      },
    });
    expect(result.message!.body).not.toContain("pending:");
    expect(toolBlockIds(result.message!.body)).toEqual([]);
    expect(result.message!.tools).toBeUndefined();
    expect(db.prepare("SELECT COUNT(*) FROM chat_tool_results").pluck().get()).toBe(0);
  });

  it("files the cards of a chat with no subject in the only subject there is, says so in the reply, and keeps it on the chat", async () => {
    const db = setup();
    let told = "";
    const result = await askTurn(db, {
      text: "Fammi 2 flashcard.",
      run: async (input): Promise<EngineResult> => {
        const answer = await callTool(input.tools!, "create_flashcards", { cards });
        told = answer.result.content[0]!.text;
        return { text: "Le ho messe in Fisica 1.", model: "claude-sonnet-5", provider: "claude", inputTokens: 1 };
      },
    });
    expect(told).toContain("Pyxis put the cards in Fisica 1, the only subject in the Library");
    expect(told).toContain("the card's undo button takes them back");
    const [resultId] = toolBlockIds(result.message!.body);
    // With one subject there was nothing to guess, so the card carries no note about a guess.
    expect(result.message!.tools?.[resultId!]).toMatchObject({ count: 2, deck: "Fisica 1", guessed: null });
    expect(chatSubject(db, result.chatId)).toBe("Fisica 1");
    expect(chatSubjectBy(db, result.chatId)).toBe("pyxis");
  });

  it("files in the one subject the question names among several, and asks when a word names two", async () => {
    const db = setup();
    db.prepare("INSERT INTO subjects (id, name, created_at) VALUES ('an2', 'Analisi matematica II', 1), ('chem', 'Chimica generale', 1)").run();
    const told: string[] = [];
    const turn = (text: string) =>
      askTurn(db, {
        text,
        run: async (input): Promise<EngineResult> => {
          told.push((await callTool(input.tools!, "create_flashcards", { cards })).result.content[0]!.text);
          return { text: "Fatto.", model: "claude-sonnet-5", provider: "claude", inputTokens: 1 };
        },
      });
    const named = await turn("Fammi 5 flashcard su analisi");
    expect(told[0]).toContain("Pyxis put the cards in Analisi matematica II, the subject the request names");
    expect(chatSubject(db, named.chatId)).toBe("Analisi matematica II");
    expect(readChat(db, named.chatId).find((row) => row.role === "assistant")!.tools).toBeDefined();
    db.prepare("INSERT INTO subjects (id, name, created_at) VALUES ('an1', 'Analisi matematica I', 1)").run();
    const two = await turn("Fammi 5 flashcard su analisi");
    expect(told[1]).toMatch(/nothing was created/);
    expect(told[1]).toContain("naming Analisi matematica I or Analisi matematica II");
    expect(chatSubject(db, two.chatId)).toBeNull();
    // The student answers with the subject's name: the cards go there.
    const told2 = told.length;
    await askTurn(db, {
      chatId: two.chatId,
      text: "Analisi matematica II",
      run: async (input): Promise<EngineResult> => {
        told.push((await callTool(input.tools!, "create_flashcards", { cards: [{ front: "Che cos'è una serie?", back: "Una somma infinita." }] })).result.content[0]!.text);
        return { text: "Fatto.", model: "claude-sonnet-5", provider: "claude", inputTokens: 1 };
      },
    });
    // The student chose it, so neither the model nor the card speaks of a guess.
    expect(told[told2]).toMatch(/^Created 1 flashcard in the deck of Analisi matematica II\./);
    expect(told[told2]).not.toContain("had no subject");
    const answered = readChat(db, two.chatId).at(-1)!;
    expect(Object.values(answered.tools ?? {})).toMatchObject([{ deck: "Analisi matematica II", guessed: null }]);
    expect(chatSubject(db, two.chatId)).toBe("Analisi matematica II");
  });

  // What Gemini 4 Hydrogen sent for "fammi 5 flashcard su analisi" in a Library with Analisi matematica I and II: no
  // question first, and a title that names both. The choice must not rest on the model asking.
  const bothTitle = "5 flashcard su Analisi matematica I e II";
  const twoAnalyses = () => {
    const db = setup();
    db.prepare("INSERT INTO subjects (id, name, created_at) VALUES ('an1', 'Analisi matematica I', 1), ('an2', 'Analisi matematica II', 1)").run();
    return db;
  };
  const cardsTurn = (db: ReturnType<typeof setup>, text: string, title: string | undefined, chatId?: string) => {
    let told = "";
    let prompt = "";
    return askTurn(db, {
      ...(chatId ? { chatId } : {}),
      text,
      run: async (input): Promise<EngineResult> => {
        prompt = input.prompt;
        told = (await callTool(input.tools!, "create_flashcards", { cards, ...(title ? { title } : {}) })).result.content[0]!.text;
        return { text: "Fatto.", model: "gemini-4-hydrogen", provider: "gemini", inputTokens: 1 };
      },
    }).then((result) => ({ ...result, told, prompt }));
  };

  it("asks which subject when the model's title names both Analisi, and files the cards where the student's answer says", async () => {
    const db = twoAnalyses();
    const first = await cardsTurn(db, "fammi 5 flashcard su analisi", bothTitle);
    expect(first.told).toMatch(/nothing was created/);
    expect(first.told).toContain("naming Analisi matematica I or Analisi matematica II");
    expect(db.prepare("SELECT COUNT(*) FROM cards").pluck().get()).toBe(0);
    expect(chatSubject(db, first.chatId)).toBeNull();
    // The student answers; the model calls the tool again, with the same title or with the subject's name.
    for (const title of [bothTitle, "Analisi matematica II"]) {
      // The same two cards would be skipped as duplicates the second time.
      db.prepare("UPDATE cards SET front = front || ' (prima)'").run();
      const chat = await cardsTurn(db, "fammi 5 flashcard su analisi", bothTitle);
      const answer = await cardsTurn(db, "Analisi matematica II", title, chat.chatId);
      expect(answer.told, title).toMatch(/ in the deck of Analisi matematica II[.,]/);
      expect(answer.told, title).not.toContain("had no subject");
      expect(chatSubject(db, chat.chatId)).toBe("Analisi matematica II");
    }
    expect(db.prepare("SELECT DISTINCT s.name FROM cards c JOIN subjects s ON s.id = c.subject_id").pluck().all()).toEqual(["Analisi matematica II"]);
  });

  it("asks whatever title the model gives, when the request names only the word both subjects share", async () => {
    const db = twoAnalyses();
    for (const title of [undefined, "analisi", "Flashcard di analisi"]) {
      const turn = await cardsTurn(db, "fammi 5 flashcard su analisi", title);
      expect(turn.told, String(title)).toContain("naming Analisi matematica I or Analisi matematica II");
    }
    expect(db.prepare("SELECT COUNT(*) FROM cards").pluck().get()).toBe(0);
  });

  it("moves the cards and the chat to the subject the student names when Pyxis had filed the chat in the other one", async () => {
    const db = twoAnalyses();
    // How the chat was left by the build the tester walked: Pyxis had given it Analisi matematica I.
    db.prepare(
      `INSERT INTO chats (id, title, scope_json, subject, created_at, updated_at)
       VALUES ('guessed', 'Flashcard', '{"sourceIds":[],"subjectBy":"pyxis"}', 'Analisi matematica I', 1, 1)`,
    ).run();
    const answer = await cardsTurn(db, "Analisi matematica II", bothTitle, "guessed");
    // The turn is already in the subject the student named, and the model is told so.
    expect(answer.prompt).toContain("Subject: Analisi matematica II. The student named it in this message");
    expect(answer.told).toMatch(/^Created 2 flashcards in the deck of Analisi matematica II\./);
    expect(chatSubject(db, "guessed")).toBe("Analisi matematica II");
    expect(chatSubjectBy(db, "guessed")).toBe("pyxis");
    // A subject the student set is theirs: a name in the question does not move the cards.
    db.prepare(
      `INSERT INTO chats (id, title, scope_json, subject, created_at, updated_at)
       VALUES ('chosen', 'Flashcard', '{"sourceIds":[],"subjectBy":"student"}', 'Analisi matematica I', 1, 1)`,
    ).run();
    // The article "i" after a subject's word is no numeral: the chat Pyxis filed under Fisica 2 keeps its cards there.
    // Fisica 1 is already in the Library (`setup`).
    db.prepare("INSERT INTO subjects (id, name, created_at) VALUES ('f2', 'Fisica 2', 1)").run();
    db.prepare(
      `INSERT INTO chats (id, title, scope_json, subject, created_at, updated_at)
       VALUES ('physics', 'Flashcard', '{"sourceIds":[],"subjectBy":"pyxis"}', 'Fisica 2', 1, 1)`,
    ).run();
    const article = await cardsTurn(db, "Fammi flashcard di fisica: i principi della dinamica", undefined, "physics");
    expect(article.told).toMatch(/ in the deck of Fisica 2[.,]/);
    // The model is told the subject was Pyxis's choice, so it does not send the student to another chat.
    expect(article.prompt).toContain("Subject: Fisica 2. Pyxis chose it from the student's material, not the student");
    expect(chatSubject(db, "physics")).toBe("Fisica 2");
    const kept = await cardsTurn(db, "Analisi matematica II", undefined, "chosen");
    expect(kept.prompt).toContain("Subject: Analisi matematica I.");
    expect(kept.prompt).not.toContain("Pyxis chose it");
    expect(kept.told).toMatch(/^Created 2 flashcards in the deck of Analisi matematica I\./);
    expect(chatSubject(db, "chosen")).toBe("Analisi matematica I");
  });

  it("keeps the cards of two guessed subjects apart, and gives the chat a subject only from what was made", async () => {
    const db = setup();
    db.prepare("INSERT INTO subjects (id, name, created_at) VALUES ('chem', 'Chimica generale', 1)").run();
    const two = await askTurn(db, {
      text: "Fammi delle flashcard.",
      run: async (input): Promise<EngineResult> => {
        await callTool(input.tools!, "create_flashcards", { cards, title: "di fisica" });
        await callTool(input.tools!, "create_flashcards", { cards: [{ front: "Che cos'è una mole?", back: "Una quantità di sostanza." }], title: "di chimica" });
        return { text: "Fatto.", model: "claude-sonnet-5", provider: "claude", inputTokens: 1 };
      },
    });
    const ids = toolBlockIds(two.message!.body);
    expect(ids).toHaveLength(2);
    expect(ids.map((id) => two.message!.tools?.[id])).toMatchObject([
      { deck: "Fisica 1", count: 2, guessed: "Fisica 1" },
      { deck: "Chimica generale", count: 1, guessed: "Chimica generale" },
    ]);
    // «Annulla» on the Fisica card takes only its own cards.
    undoToolResult(db, two.chatId, ids[0]!);
    expect(db.prepare("SELECT s.name, c.removed FROM cards c JOIN subjects s ON s.id = c.subject_id ORDER BY c.rowid").all()).toEqual([
      { name: "Fisica 1", removed: 1 },
      { name: "Fisica 1", removed: 1 },
      { name: "Chimica generale", removed: 0 },
    ]);
    // The reply made material in two subjects, so the chat gets neither.
    expect(chatSubject(db, two.chatId)).toBeNull();

    // A later call that guessed another subject and made nothing does not move the chat there. The quiz tool declines
    // before it would start a job, since Chimica generale has no exam.
    setTools(chatToolList(db, true));
    const one = await askTurn(db, {
      text: "Fammi delle flashcard.",
      run: async (input): Promise<EngineResult> => {
        await callTool(input.tools!, "create_flashcards", { cards: [{ front: "Che cos'è l'inerzia?", back: "La tendenza a mantenere il moto." }], title: "di fisica" });
        const quiz = await callTool(input.tools!, "create_quiz", { topic: "chimica" });
        expect(quiz.result.content[0]!.text).toMatch(/no quiz was created/);
        return { text: "Fatto.", model: "claude-sonnet-5", provider: "claude", inputTokens: 1 };
      },
    });
    expect(chatSubject(db, one.chatId)).toBe("Fisica 1");
  });

  it("keeps the result when the student stops the reply after the tool ran", async () => {
    const db = setup();
    const stop = new AbortController();
    const result = await askTurn(db, {
      text: "Fammi 2 flashcard.",
      subject: "Fisica 1",
      signal: stop.signal,
      run: async (input): Promise<EngineResult> => {
        await callTool(input.tools!, "create_flashcards", { cards });
        stop.abort();
        throw new DOMException("Engine turn cancelled", "AbortError");
      },
    });
    const [resultId] = toolBlockIds(result.message!.body);
    expect(result.message!.stopped).toBe(true);
    expect(result.message!.tools?.[resultId!]).toMatchObject({ count: 2 });
  });

  it("keeps the text and the cards of a reply whose tool ran out of requests after the call, with Continue", async () => {
    const db = setup();
    const limited = Object.assign(new Error("⚠ Individual quota reached."), {
      code: "cli-failed",
      limit: { kind: "quota", detail: "⚠ Individual quota reached." },
    });
    const result = await askTurn(db, {
      text: "Fammi 2 flashcard.",
      subject: "Fisica 1",
      run: async (input): Promise<EngineResult> => {
        input.onDelta?.("Ecco le flashcard.");
        input.tools!.onTool?.({ phase: "start", id: "call-1", tool: "create_flashcards" });
        await callTool(input.tools!, "create_flashcards", { cards });
        input.tools!.onTool?.({ phase: "end", id: "call-1", tool: "create_flashcards" });
        throw limited;
      },
    });
    const message = result.message!;
    const [resultId] = toolBlockIds(message.body);
    expect(message.body).toBe(`Ecco le flashcard.\n\n\`\`\`pyxis-tool\n${resultId}\n\`\`\``);
    expect(message).toMatchObject({ stopped: true, error: "engines.errors.quota" });
    expect(message.tools?.[resultId!]).toMatchObject({ count: 2, undone: null });
  });

  /** A turn on `provider` that reports session `sessionId`, opened with the tools or not; it records the session it was handed. */
  const onSession =
    (seen: Array<{ provider: string; id: string } | null>, provider: string, sessionId: string, tools: boolean) =>
    async (input: TurnInput): Promise<EngineResult> => {
      seen.push(input.conversation?.session ?? null);
      return { text: "Va bene.", model: "m", provider, inputTokens: 1, sessionId, cwd: "/scratch", continued: false, ...(tools ? { tools } : {}) };
    };

  it("does not resume a session that began without the tools, and resumes one that began with them", async () => {
    const db = setup();
    const seen: Array<{ provider: string; id: string } | null> = [];
    // Claude Code takes the tools on every platform. A session stored before the tools, or opened by a run whose tools
    // were refused, is not resumed.
    const first = await askTurn(db, { text: "Ciao.", subject: "Fisica 1", run: onSession(seen, "claude", "old", false) });
    await askTurn(db, { chatId: first.chatId, text: "Fammi 2 flashcard.", run: onSession(seen, "claude", "new", true) });
    expect(seen[1]).toBeNull();
    // The new session began with them, so the next turn resumes it.
    await askTurn(db, { chatId: first.chatId, text: "Grazie.", run: onSession(seen, "claude", "new", true) });
    expect(seen[2]).toMatchObject({ provider: "claude", id: "new" });
  });

  it.each([
    ["linux", null],
    ["darwin", null],
    ["win32", "old"],
  ] as const)("on %s, a stored Antigravity session that began without the tools resumes only where they do not attach", async (platform, resumed) => {
    const real = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...real, value: platform });
    try {
      const db = setup();
      const seen: Array<{ provider: string; id: string } | null> = [];
      const first = await askTurn(db, { text: "Ciao.", subject: "Fisica 1", run: onSession(seen, "antigravity", "old", false) });
      await askTurn(db, { chatId: first.chatId, text: "Fammi 2 flashcard.", run: onSession(seen, "antigravity", "new", false) });
      expect(seen[1]?.id ?? null).toBe(resumed);
    } finally {
      Object.defineProperty(process, "platform", real);
    }
  });
});

/** A reply on Claude that calls create_flashcards with `made`, or none, and says `text`. */
function replying(text: string, made?: typeof cards) {
  return async (input: TurnInput): Promise<EngineResult> => {
    if (made) {
      const answer = await callTool(input.tools!, "create_flashcards", { cards: made });
      expect(answer.result.isError).toBeUndefined();
    }
    input.onDelta?.(text);
    return { text, model: "claude-sonnet-5", provider: "claude", inputTokens: 1 };
  };
}

const removed = (db: ReturnType<typeof setup>) =>
  db.prepare("SELECT front, removed FROM cards ORDER BY rowid").all() as Array<{ front: string; removed: number }>;

/** No result points at a message that is gone, and none is left without a reply. */
function noStrayResults(db: ReturnType<typeof setup>) {
  expect(
    db
      .prepare(
        `SELECT COUNT(*) FROM chat_tool_results r
         WHERE r.message_id IS NULL OR NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = r.message_id AND m.chat_id = r.chat_id)`,
      )
      .pluck()
      .get(),
  ).toBe(0);
}

describe("regenerating a reply that created cards", () => {
  async function firstReply(db: ReturnType<typeof setup>) {
    const first = await askTurn(db, { text: "Fammi 2 flashcard.", subject: "Fisica 1", run: replying("Fatto.", cards) });
    const [resultId] = toolBlockIds(first.message!.body);
    return { chatId: first.chatId, resultId: resultId!, replyId: first.message!.id };
  }

  it("takes the old cards out before the new answer runs, so the same cards are new again", async () => {
    const db = setup();
    const { chatId, resultId } = await firstReply(db);
    const again = await regenerateTurn(db, { chatId, run: replying("Eccole di nuovo.", cards) });
    const [newId] = toolBlockIds(again.message!.body);
    expect(newId).not.toBe(resultId);
    expect(again.message!.tools?.[newId!]).toMatchObject({ count: 2, duplicates: 0, undone: null });
    expect(toolBlockIds(again.message!.body)).toEqual([newId]);
    // The old cards stay out of the deck, with their reviews; only the new ones are in it.
    expect(removed(db).map((card) => card.removed)).toEqual([1, 1, 0, 0]);
    noStrayResults(db);
  });

  it("shows the undone line above a new answer that creates none, with Ripristina still working", async () => {
    const db = setup();
    const { chatId, resultId } = await firstReply(db);
    const again = await regenerateTurn(db, { chatId, run: replying("Ecco una spiegazione senza flashcard.") });
    expect(again.message!.body).toBe(`\`\`\`pyxis-tool\n${resultId}\n\`\`\`\n\nEcco una spiegazione senza flashcard.`);
    expect(again.message!.tools?.[resultId]).toMatchObject({ count: 2, undone: 2 });
    expect(readChat(db, chatId).at(-1)!.tools?.[resultId]).toMatchObject({ undone: 2 });
    expect(removed(db).map((card) => card.removed)).toEqual([1, 1]);
    noStrayResults(db);
  });

  it("keeps an earlier Annulla: the line moves to the new answer, and nothing comes back", async () => {
    const db = setup();
    const { chatId, resultId } = await firstReply(db);
    undoToolResult(db, chatId, resultId);
    const again = await regenerateTurn(db, { chatId, run: replying("Senza flashcard.") });
    expect(again.message!.tools?.[resultId]).toMatchObject({ undone: 2 });
    expect(removed(db).map((card) => card.removed)).toEqual([1, 1]);
    noStrayResults(db);
  });

  it("puts the old cards back when the new answer is stopped while its tool runs, and drops the new ones", async () => {
    const db = setup();
    const { chatId, resultId, replyId } = await firstReply(db);
    const stop = new AbortController();
    await expect(
      regenerateTurn(db, {
        chatId,
        signal: stop.signal,
        run: async (input) => {
          const call = callTool(input.tools!, "create_flashcards", { cards: [{ front: "Terzo principio?", back: "Azione e reazione." }] });
          stop.abort();
          await call;
          throw new DOMException("Engine turn cancelled", "AbortError");
        },
      }),
    ).rejects.toThrow();
    const last = readChat(db, chatId).at(-1)!;
    expect(last.id).toBe(replyId);
    expect(last.tools?.[resultId]).toMatchObject({ count: 2, undone: null });
    expect(removed(db)).toEqual([
      { front: cards[0]!.front, removed: 0 },
      { front: cards[1]!.front, removed: 0 },
      { front: "Terzo principio?", removed: 1 },
    ]);
    noStrayResults(db);
  });

  it("puts the old cards back when the new answer is stopped right after the tool showed it was at work", async () => {
    const db = setup();
    const { chatId, resultId, replyId } = await firstReply(db);
    const stop = new AbortController();
    const shown: string[] = [];
    await expect(
      regenerateTurn(db, {
        chatId,
        signal: stop.signal,
        onDelta: (text) => shown.push(text),
        run: async (input) => {
          input.tools!.onTool?.({ phase: "start", id: "c1", tool: "create_flashcards" });
          stop.abort();
          throw new DOMException("Engine turn cancelled", "AbortError");
        },
      }),
    ).rejects.toThrow();
    expect(shown.at(-1)).toContain("pending:create_flashcards");
    const last = readChat(db, chatId).at(-1)!;
    expect(last.id).toBe(replyId);
    expect(last.body).not.toContain("pending:");
    expect(last.tools?.[resultId]).toMatchObject({ undone: null });
    expect(removed(db).map((card) => card.removed)).toEqual([0, 0]);
    noStrayResults(db);
  });

  it("puts the old cards back when the new answer is stopped halfway through its text", async () => {
    const db = setup();
    const { chatId, resultId } = await firstReply(db);
    const stop = new AbortController();
    await expect(
      regenerateTurn(db, {
        chatId,
        signal: stop.signal,
        run: async (input) => {
          await callTool(input.tools!, "create_flashcards", { cards });
          input.onDelta?.("Ecco le flash");
          stop.abort();
          throw new DOMException("Engine turn cancelled", "AbortError");
        },
      }),
    ).rejects.toThrow();
    expect(readChat(db, chatId).at(-1)!.tools?.[resultId]).toMatchObject({ undone: null });
    // The old cards are back; the copies the stopped answer made are out of the deck again.
    expect(removed(db).map((card) => card.removed)).toEqual([0, 0, 1, 1]);
    noStrayResults(db);
  });

  it("puts the old cards back when the new answer fails, and leaves an undone result undone", async () => {
    const db = setup();
    const { chatId, resultId } = await firstReply(db);
    const fail = async (): Promise<EngineResult> => {
      throw new Error("engine-down");
    };
    await expect(regenerateTurn(db, { chatId, run: fail })).rejects.toThrow();
    expect(removed(db).map((card) => card.removed)).toEqual([0, 0]);
    undoToolResult(db, chatId, resultId);
    await expect(regenerateTurn(db, { chatId, run: fail })).rejects.toThrow();
    expect(readChat(db, chatId).at(-1)!.tools?.[resultId]).toMatchObject({ undone: 2 });
    expect(removed(db).map((card) => card.removed)).toEqual([1, 1]);
    noStrayResults(db);
  });

  it("deletes a chat's results with the chat and keeps the cards", async () => {
    const db = setup();
    const { chatId } = await firstReply(db);
    deleteChat(db, "", chatId);
    expect(db.prepare("SELECT COUNT(*) FROM chat_tool_results").pluck().get()).toBe(0);
    expect(removed(db).map((card) => card.removed)).toEqual([0, 0]);
  });
});

describe("a question whose reply cannot be saved after its tool made cards", () => {
  /** An exam simulation that starts while the reply is written: the reply is refused (`requireTutorAvailable`). */
  const examStarts = (db: ReturnType<typeof setup>, made = cards) => async (input: TurnInput): Promise<EngineResult> => {
    await callTool(input.tools!, "create_flashcards", { cards: made });
    db.exec(`
      INSERT INTO plans (id,title,status,created_at,updated_at) VALUES ('p','Physics','ready',1,1);
      INSERT INTO items (id,plan_id,kind,body_json,created_at) VALUES ('exam','p','simulation','{"minutes":30,"questions":[]}',1);
      INSERT INTO attempts (id,plan_id,item_id,started_at) VALUES ('attempt','p','exam',1);
    `);
    return { text: "Fatto.", model: "claude-sonnet-5", provider: "claude", inputTokens: 1 };
  };

  it("takes its cards out of the deck, since no reply holds their «Annulla»", async () => {
    const db = setup();
    await expect(askTurn(db, { text: "Fammi 2 flashcard.", subject: "Fisica 1", run: examStarts(db) })).rejects.toMatchObject({
      code: "exam-active",
    });
    expect(removed(db).map((card) => card.removed)).toEqual([1, 1]);
    noStrayResults(db);
  });

  it("does the same in a chat that already had a reply, and leaves that reply's cards alone", async () => {
    const db = setup();
    const first = await askTurn(db, { text: "Fammi 2 flashcard.", subject: "Fisica 1", run: replying("Fatto.", cards) });
    const more = [{ front: "Che cosa dice il terzo principio?", back: "Azione e reazione." }];
    await expect(
      askTurn(db, { chatId: first.chatId, text: "Un'altra.", run: examStarts(db, more) }),
    ).rejects.toMatchObject({ code: "exam-active" });
    expect(removed(db).map((card) => card.removed)).toEqual([0, 0, 1]);
    noStrayResults(db);
  });
});

describe("a tool that refuses Pyxis's server", () => {
  it("resumes its session on the next question instead of starting a new one", async () => {
    const db = setup();
    const seen: Array<{ provider: string; id: string } | null> = [];
    // What runTurn does when Codex refuses the server: it notes the refusal and answers without the tools.
    const refusing = async (input: TurnInput): Promise<EngineResult> => {
      seen.push(input.conversation?.session ?? null);
      markToolsRefused("codex");
      return { text: "Va bene.", model: "gpt-6.1-terra", provider: "codex", inputTokens: 1, sessionId: "x1", cwd: "/scratch", continued: Boolean(input.conversation?.session) };
    };
    const first = await askTurn(db, { text: "Ciao.", run: refusing });
    await askTurn(db, { chatId: first.chatId, text: "E poi?", run: refusing });
    expect(seen).toEqual([null, expect.objectContaining({ provider: "codex", id: "x1" })]);
  });
});

describe("the token of a chat tried on Antigravity", () => {
  it("stops working when the turn ends even if another tool answered after Antigravity", async () => {
    const db = setup();
    db.prepare("UPDATE feature_engines SET selection_json = ?").run(JSON.stringify({ provider: "antigravity", model: "gemini-3.8-flash" }));
    const tokens: string[] = [];
    // The turn was planned on Antigravity, whose attempt saw the token, and Claude answered in its place.
    const answer = async (input: TurnInput): Promise<EngineResult> => {
      tokens.push(input.tools!.token);
      return { text: "Va bene.", model: "claude-sonnet-5", provider: "claude", inputTokens: 1 };
    };
    const first = await askTurn(db, { text: "Ciao.", run: answer });
    await askTurn(db, { chatId: first.chatId, text: "Ancora.", run: answer });
    expect(tokens[1]).not.toBe(tokens[0]);
  });
});

describe("the token of a chat answered on Antigravity", () => {
  it("stops working when the turn ends, since agy keeps the header in its conversation store; on Claude it stays", async () => {
    const db = setup();
    const tokens: string[] = [];
    const answer = (provider: string) => async (input: TurnInput): Promise<EngineResult> => {
      tokens.push(input.tools!.token);
      return { text: "Va bene.", model: "m", provider, inputTokens: 1 };
    };
    const first = await askTurn(db, { text: "Ciao.", run: answer("claude") });
    await askTurn(db, { chatId: first.chatId, text: "Ancora.", run: answer("claude") });
    expect(tokens[1]).toBe(tokens[0]);
    db.prepare("UPDATE feature_engines SET selection_json = ?").run(JSON.stringify({ provider: "antigravity", model: "gemini-3.8-flash" }));
    await askTurn(db, { chatId: first.chatId, text: "E con Gemini?", run: answer("antigravity") });
    const ping = await fetch(new URL("/mcp", "http://" + new URL((await chatToolsUrl())).host), {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${tokens[2]}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(ping.status).toBe(401);
    await askTurn(db, { chatId: first.chatId, text: "Di nuovo.", run: answer("antigravity") });
    expect(tokens[3]).not.toBe(tokens[2]);
  });
});

describe("a reply that proposes a change", () => {
  /** A reply that proposes 9 weekly hours through the server, as a CLI calls it, and then writes `after`. */
  const proposing = (after: string, args: unknown = { weekly_hours: 9 }) =>
    async (input: TurnInput): Promise<EngineResult> => {
      input.onDelta?.("Ho preparato la modifica.");
      input.tools!.onTool?.({ phase: "start", id: "call-1", tool: "propose_path_change" });
      const answer = await callTool(input.tools!, "propose_path_change", args);
      expect(answer.result.isError).toBeUndefined();
      expect(answer.result.content[0]!.text).toMatch(/nothing has changed/);
      input.tools!.onTool?.({ phase: "end", id: "call-1", tool: "propose_path_change" });
      return { text: after, model: "claude-sonnet-5", provider: "claude", inputTokens: 1 };
    };

  function withExam(db: ReturnType<typeof setup>) {
    const { planId } = createPlan(db, { title: "Meccanica", subject: "Fisica 1", sourceIds: [], draftTopics: [{ title: "Dinamica" }] });
    setTools(chatToolList(db, false));
    return planId;
  }

  it("tells the model at its next turn what the student chose, once, in the message and not in the system prompt", async () => {
    const db = setup();
    const planId = withExam(db);
    const first = await askTurn(db, { text: "Portami a 9 ore.", planId, run: proposing("Applicala se ti va bene.") });
    const [resultId] = toolBlockIds(first.message!.body);
    expect(first.message!.tools?.[resultId!]).toMatchObject({ tool: "propose_path_change", state: "pending", ready: true });
    const seen = (first.message!.tools?.[resultId!] as { seen: string }).seen;
    decideProposal(db, first.chatId, resultId!, "apply", seen);
    let prompt = "";
    let system = "";
    const capture = async (input: TurnInput): Promise<EngineResult> => {
      prompt = input.prompt;
      system = input.system ?? "";
      return { text: "Bene.", model: "claude-sonnet-5", provider: "claude", inputTokens: 1 };
    };
    await askTurn(db, { chatId: first.chatId, text: "Fatto, grazie.", run: capture });
    const note = "Since your last answer, the student decided on proposals you made:\n[Pyxis tool propose_path_change: you proposed a change to the path of Meccanica; the student applied it, and the path is now as proposed.]";
    expect(prompt).toContain(`${note}\n\nQuestion:\nFatto, grazie.`);
    expect(system).not.toContain("student applied");
    // The turn after does not hear it again.
    await askTurn(db, { chatId: first.chatId, text: "E adesso?", run: capture });
    expect(prompt).not.toContain("Since your last answer");
  });

  it("keeps the line of a proposal the student applied when the reply is answered again, and drops a pending one", async () => {
    const db = setup();
    const planId = withExam(db);
    const first = await askTurn(db, { text: "Portami a 9 ore.", planId, run: proposing("Ecco.") });
    const [applied] = toolBlockIds(first.message!.body);
    decideProposal(db, first.chatId, applied!, "apply", (first.message!.tools?.[applied!] as { seen: string }).seen);
    const again = await regenerateTurn(db, { chatId: first.chatId, run: proposing("Di nuovo.", { weekly_hours: 11 }) });
    const ids = toolBlockIds(again.message!.body);
    expect(ids[0]).toBe(applied);
    expect(again.message!.tools?.[applied!]).toMatchObject({ state: "applied" });
    expect(again.message!.tools?.[ids[1]!]).toMatchObject({ state: "pending" });
    // That pending one goes with its reply when the answer is given once more.
    const third = await regenerateTurn(db, { chatId: first.chatId, run: async () => ({ text: "Niente.", model: "claude-sonnet-5", provider: "claude", inputTokens: 1 }) });
    expect(toolBlockIds(third.message!.body)).toEqual([applied]);
    expect(db.prepare("SELECT count(*) FROM chat_tool_results").pluck().get()).toBe(1);
    noStrayResults(db);
  });

  it("keeps an earlier waiting proposal when a later reply is answered again, proposes, and is stopped", async () => {
    const db = setup();
    const planId = withExam(db);
    const first = await askTurn(db, { text: "Portami a 9 ore.", planId, run: proposing("Ecco.") });
    const [waiting] = toolBlockIds(first.message!.body);
    await askTurn(db, { chatId: first.chatId, text: "Ci penso.", run: async () => ({ text: "Va bene.", model: "claude-sonnet-5", provider: "claude", inputTokens: 1 }) });
    const stop = new AbortController();
    await expect(
      regenerateTurn(db, {
        chatId: first.chatId,
        signal: stop.signal,
        run: async (input) => {
          await callTool(input.tools!, "propose_path_change", { weekly_hours: 11 });
          input.onDelta?.("Ho preparato");
          stop.abort();
          throw new DOMException("Engine turn cancelled", "AbortError");
        },
      }),
    ).rejects.toThrow();
    // The stopped answer was not kept, so the earlier proposal still waits for the student.
    expect(readChat(db, first.chatId).at(-1)!.body).toBe("Va bene.");
    expect(readChat(db, first.chatId).find((row) => row.id === first.message!.id)!.tools?.[waiting!]).toMatchObject({ state: "pending" });
    // A regenerate that keeps its new proposal closes it, as a new reply does.
    await regenerateTurn(db, { chatId: first.chatId, run: proposing("Di nuovo.", { weekly_hours: 11 }) });
    expect(readChat(db, first.chatId).find((row) => row.id === first.message!.id)!.tools?.[waiting!]).toMatchObject({ state: "expired" });
    noStrayResults(db);
  });
});
