import { describe, expect, it, vi } from "vitest";
import { strToU8, zipSync } from "fflate";
import { openDatabase } from "../db/connection";
import type { EngineResult } from "../engine/funnel";
import { saveProfile } from "../profile/profile";
import { importSmartbook } from "../sources/smartbook";
import { benchEngine, clearBench } from "../engine/bench";
import { rememberReady } from "../engine/selection";
import { askTurn, clearChatContext, readChat, regenerateTurn, settleChecks } from "./turn";
import { currentSession, sessionsOpened } from "./sessions";

const reply: EngineResult = {
  text: "Il vettore descrive il punto [P1].",
  model: "claude-sonnet-5",
  provider: "claude",
  inputTokens: 12,
};

type Seen = {
  prompt: string;
  system?: string;
  conversation?: {
    key: string;
    followUp: string;
    session?: { provider: string; id: string; cwd: string } | null;
    onSession?: (sessionId: string, provider: string, cwd: string, tools?: boolean) => void;
  };
  cache?: boolean;
  /** Pyxis's tools, which every chat turn offers. */
  tools?: unknown;
};

/**
 * An answer of a CLI tool: the session it ran in, whether it continued the one the chat stored, and whether the run had
 * Pyxis's tools, as a CLI run that takes them reports.
 */
function toolReply(sessionId: string, input: Seen, provider = "claude"): EngineResult {
  const continued = input.conversation?.session?.id === sessionId && input.conversation.session.provider === provider;
  return { ...reply, provider, sessionId, cwd: "/scratch", continued, ...(input.tools ? { tools: true } : {}) };
}

function setup() {
  const db = openDatabase(":memory:");
  db.prepare(
    "INSERT INTO feature_engines (feature, selection_json, updated_at) VALUES ('default', ?, 1)",
  ).run(JSON.stringify({ provider: "claude", model: "claude-sonnet-5" }));
  const book = zipSync({
    "smartbook.json": strToU8(
      JSON.stringify({
        id: "vectors",
        title: "Vectors",
        access: "public",
        chapters: [{ id: "c1", number: 1, title: "Vettori", file: "01.md" }],
      }),
    ),
    "chapters/01.md": strToU8(
      "## p1 | Posizione\nIl vettore posizione descrive il punto.\n",
    ),
  });
  const { sourceId } = importSmartbook(db, book);
  return { db, sourceId };
}

describe("a chat turn's prompt", () => {
  it("puts the earlier turns before this question's passages and the question last", async () => {
    const { db, sourceId } = setup();
    const first = await askTurn(db, {
      text: "Che cos'è il vettore posizione?",
      sourceIds: [sourceId],
      run: async () => reply,
    });
    let seen: Seen | undefined;
    await askTurn(db, {
      chatId: first.chatId,
      text: "E il vettore spostamento?",
      run: async (input) => {
        seen = input;
        return reply;
      },
    });
    const prompt = seen!.prompt;
    const history = prompt.indexOf("Earlier turns:");
    const passages = prompt.indexOf("[P1]");
    const question = prompt.lastIndexOf("Question:\nE il vettore spostamento?");
    expect(history).toBeGreaterThanOrEqual(0);
    expect(passages).toBeGreaterThan(history);
    expect(question).toBeGreaterThan(passages);
    db.close();
  });

  it("takes «questo testo» as the text the student pasted before, and sends no Library passage that is not about it", async () => {
    const { db } = setup();
    importSmartbook(
      db,
      zipSync({
        "smartbook.json": strToU8(
          JSON.stringify({ id: "law", title: "Diritto", access: "public", chapters: [{ id: "c1", number: 1, title: "Fonti", file: "01.md" }] }),
        ),
        "chapters/01.md": strToU8("## p1 | Testo\nIl testo della Costituzione è il brano da cui parte lo Stato.\n"),
      }),
    );
    const pasted =
      "Harrowgate's salt marsh survey divides the shore into three belts. The low belt floods twice a day and is held by glasswort, which stores salt in swollen stems. The middle belt floods only on spring tides and carries sea lavender, whose leaves push salt out through glands.";
    const first = await askTurn(db, { text: pasted, run: async () => ({ ...reply, text: "Il testo descrive tre fasce." }) });
    for (const text of ["Fammi delle flashcard da questo testo.", "Riassumi il brano", "Make flashcards from this text"]) {
      let seen: Seen | undefined;
      await askTurn(db, {
        chatId: first.chatId,
        text,
        run: async (input) => {
          seen = input;
          return { ...reply, text: "Fatto." };
        },
      });
      expect(seen!.prompt, text).not.toContain("Costituzione");
      expect(seen!.prompt, text).not.toContain("No passage matches");
      expect(seen!.prompt, text).toContain("The question goes back to a text the student gave earlier in this chat");
    }
    // With a topic of its own the message is searched as any other.
    let seen: Seen | undefined;
    await askTurn(db, {
      chatId: first.chatId,
      text: "Che cosa dice la Costituzione?",
      run: async (input) => {
        seen = input;
        return reply;
      },
    });
    expect(seen!.prompt).toContain("Il testo della Costituzione");
    expect(seen!.prompt).not.toContain("The question goes back to a text");
    db.close();
  });

  it("keeps the passages a long question's answer cited for the message that goes back to it", async () => {
    const { db } = setup();
    const first = await askTurn(db, {
      text: `Che cos'è il vettore posizione? ${"Lo chiedo perché all'orale il professore vuole sentire ogni passaggio con parole semplici. ".repeat(3)}`,
      run: async () => reply,
    });
    let seen: Seen | undefined;
    await askTurn(db, {
      chatId: first.chatId,
      text: "Riassumi in una sola riga",
      run: async (input) => {
        seen = input;
        return reply;
      },
    });
    expect(seen!.prompt).toContain("Il vettore posizione descrive il punto.");
    expect(seen!.prompt).not.toContain("The question goes back to a text");
    db.close();
  });

  it("offers the engine a follow-up with only the new question and its passages, cached", async () => {
    const { db, sourceId } = setup();
    const first = await askTurn(db, {
      text: "Che cos'è il vettore posizione?",
      sourceIds: [sourceId],
      run: async () => reply,
    });
    let seen: Seen | undefined;
    await askTurn(db, {
      chatId: first.chatId,
      text: "E il vettore spostamento?",
      run: async (input) => {
        seen = input;
        return reply;
      },
    });
    expect(seen!.cache).toBe(true);
    expect(seen!.conversation?.key).toBe(first.chatId);
    const followUp = seen!.conversation!.followUp;
    expect(followUp).not.toContain("Earlier turns:");
    expect(followUp).not.toContain("Che cos'è il vettore posizione?");
    expect(followUp).toContain("[P1]");
    expect(followUp).toContain("numbered from P1 again");
    expect(followUp.endsWith("Question:\nE il vettore spostamento?")).toBe(
      true,
    );
    db.close();
  });

});

describe("a conversation about a file the student named", () => {
  /** Two files that share their words, the second one longer than what a question sends whole. */
  function files() {
    const { db } = setup();
    const add = (id: string, title: string, texts: string[]) => {
      db.prepare("INSERT INTO sources (id, kind, title, status, library, created_at, updated_at) VALUES (?, 'docx', ?, 'ready', 1, 1, 1)").run(id, title);
      db.prepare("INSERT INTO source_documents (id, source_id, version, tree_json, created_at) VALUES (?, ?, 1, '{}', 1)").run(`d-${id}`, id);
      for (const [n, text] of texts.entries())
        db.prepare("INSERT INTO passages (id, source_id, document_id, version, text, section_path, created_at) VALUES (?, ?, ?, 1, ?, ?, 1)").run(`${id}-${String(n).padStart(2, "0")}`, id, `d-${id}`, text, `Sezione ${n + 1}`);
    };
    add("ele", "Conduzione elettrica", ["La resistenza elettrica è tensione su corrente.", "La potenza dissipata cresce con la corrente."]);
    add("cal", "Conduzione del calore", Array.from({ length: 40 }, (_, n) => `Parete ${n + 1}: ${"la resistenza termica raddoppia e la potenza si dimezza. ".repeat(12)}`));
    return db;
  }

  /** The message a session that goes on receives, or the first turn's whole prompt. */
  async function sent(db: ReturnType<typeof files>, text: string, chatId?: string) {
    let message = "";
    const result = await askTurn(db, {
      chatId, text, embed: null,
      run: async (input) => {
        const seen = input as unknown as Seen;
        message = seen.conversation?.session ? seen.conversation.followUp : seen.prompt;
        return toolReply("s1", seen);
      },
    });
    return { chatId: result.chatId, message };
  }

  it("sends only that file's passages with each follow-up, and says it is all of the file", async () => {
    const db = files();
    let chatId: string | undefined;
    for (const text of ["Nel file Conduzione elettrica, cos'è la resistenza?", "Fammi un esempio numerico breve", "E se raddoppio la resistenza, cosa succede alla potenza?", "Riassumi in una sola riga"]) {
      const turn = await sent(db, text, chatId);
      chatId = turn.chatId;
      expect(turn.message, text).toContain('(from "Conduzione elettrica")');
      expect(turn.message, text).not.toContain("Parete");
    }
    expect((await sent(db, "Riassumi in una sola riga", chatId)).message).toContain('- "Conduzione elettrica" (the file this is about): whole');
    db.close();
  });

  it("tells the model when it reads only some of a named file's passages", async () => {
    const db = files();
    const { message } = await sent(db, "Nel file Conduzione del calore c'è la parete 7?");
    expect(message).toMatch(/- "Conduzione del calore" \(the file this is about\): extract, \d+ of its 40 passages/);
    expect(message).not.toContain("tensione su corrente");
    db.close();
  });
});

describe("a chat's stored tool session", () => {
  /** Asks, in a chat on `provider`, and gives back what the engine was sent. */
  async function ask(
    db: ReturnType<typeof setup>["db"],
    text: string,
    options: { chatId?: string; sourceIds?: string[]; sessionId?: string; provider?: string; subject?: string } = {},
  ) {
    let seen!: Seen;
    const result = await askTurn(db, {
      chatId: options.chatId,
      text,
      sourceIds: options.sourceIds,
      subject: options.subject,
      allowGeneral: options.sourceIds === undefined,
      run: async (input) => {
        // The follow-up is read while the engine runs, as the funnel does: it is built for the engine that asks.
        seen = { ...input, conversation: input.conversation && { ...input.conversation, followUp: input.conversation.followUp } } as Seen;
        return toolReply(options.sessionId ?? "s1", seen, options.provider);
      },
    });
    return { seen, chatId: result.chatId, result };
  }

  it("stores the session of the first turn and continues it, so one chat is one session", async () => {
    const { db } = setup();
    const first = await ask(db, "prima");
    expect(first.seen.conversation?.session).toBeNull();
    expect(currentSession(db, first.chatId)).toMatchObject({ provider: "claude", sessionId: "s1", cwd: "/scratch" });
    const second = await ask(db, "seconda", { chatId: first.chatId });
    expect(second.seen.conversation?.session).toEqual({ provider: "claude", id: "s1", cwd: "/scratch" });
    await ask(db, "terza", { chatId: first.chatId });
    expect(sessionsOpened(db, first.chatId)).toBe(1);
    db.close();
  });

  it("treats a session on Cursor, a tool Pyxis no longer offers, as lost: the chat goes on in a new session on the next tool with the conversation handed across", async () => {
    const { db } = setup();
    const first = await ask(db, "prima");
    // What a chat of an earlier build holds: its open session is Cursor's, and the answer it stored came from Cursor.
    db.prepare("UPDATE tool_sessions SET provider = 'agent', session_id = 'a1', in_step = 1 WHERE owner = ?").run(first.chatId);
    const next = await ask(db, "seconda", { chatId: first.chatId, sessionId: "s2" });
    // Nothing is resumed, and the earlier exchange travels in the prompt.
    expect(next.seen.conversation!.session).toBeNull();
    expect(next.seen.prompt).toContain("prima");
    expect(currentSession(db, first.chatId)).toMatchObject({ provider: "claude", sessionId: "s2" });
    // The Cursor session is kept, ended as gone, and the chat has the one new session open.
    expect(
      db.prepare("SELECT provider, ended_reason FROM tool_sessions WHERE owner = ? AND ended_at IS NOT NULL").all(first.chatId),
    ).toEqual([{ provider: "agent", ended_reason: "gone" }]);
    expect(db.prepare("SELECT COUNT(*) FROM tool_sessions WHERE owner = ? AND ended_at IS NULL").pluck().get(first.chatId)).toBe(1);
    db.close();
  });

  it("delivers the current instructions in the message to a session opened under another system prompt, on every subscription tool, and still sends the system field", async () => {
    // A session goes on answering by the system prompt it was opened under, so a template edited since reaches it only in the message.
    for (const [provider, model] of [
      ["antigravity", "gemini-3.8-flash"],
      ["claude", "claude-sonnet-5"],
      ["codex", "gpt-6-luna"],
    ] as const) {
      const { db } = setup();
      db.prepare("UPDATE feature_engines SET selection_json = ?").run(JSON.stringify({ provider, model }));
      const first = await ask(db, "prima", { provider, sessionId: "s1" });
      // The template was edited since the session was opened.
      db.prepare("UPDATE tool_sessions SET instructions = 'older' WHERE owner = ?").run(first.chatId);
      const next = await ask(db, "seconda", { chatId: first.chatId, provider, sessionId: "s1" });
      const sent = next.seen.conversation!.followUp;
      expect(sent.startsWith("<instructions>\nYou are Pyxis, a study tutor"), provider).toBe(true);
      expect(sent, provider).toContain("These instructions replace any you were given before.");
      // The session is continued, and told the full context block again since it is out of step.
      expect(next.seen.conversation!.session?.id, provider).toBe("s1");
      expect(sent, provider).toContain("<context>");
      // The call also sends the current system prompt: whether the instructions travel in the message is a separate decision.
      expect(next.seen.system, provider).toContain("You are Pyxis, a study tutor");
      // The session has the current instructions now, so the turn after it sends neither.
      const after = await ask(db, "terza", { chatId: first.chatId, provider, sessionId: "s1" });
      expect(after.seen.conversation!.followUp, provider).not.toContain("<instructions>");
      expect(after.seen.conversation!.followUp, provider).not.toContain("<context>");
      expect(sessionsOpened(db, first.chatId), provider).toBe(1);
      db.close();
    }
  });

  it("delivers nothing in the message to a session whose instructions hash was never kept", async () => {
    const { db } = setup();
    const first = await ask(db, "prima");
    db.prepare("UPDATE tool_sessions SET instructions = NULL WHERE owner = ?").run(first.chatId);
    const next = await ask(db, "seconda", { chatId: first.chatId });
    expect(next.seen.conversation!.followUp).not.toContain("<instructions>");
    db.close();
  });

  it("counts a turn once when the tool names its session before the turn ends", async () => {
    const { db } = setup();
    const first = await askTurn(db, {
      text: "prima",
      allowGeneral: true,
      run: async (input) => {
        (input as Seen).conversation?.onSession?.("s1", "claude", "/scratch");
        return toolReply("s1", input as Seen);
      },
    });
    await ask(db, "seconda", { chatId: first.chatId });
    expect(db.prepare("SELECT turns FROM tool_sessions WHERE owner = ?").pluck().get(first.chatId)).toBe(2);
    db.close();
  });

  it("keeps the system prompt the same for the whole chat, whatever the question or the context", async () => {
    const { db } = setup();
    db.prepare("INSERT INTO subjects (id, name, created_at) VALUES ('s-fis', 'Fisica', 1)").run();
    const first = await ask(db, "Che cos'è il vettore posizione?");
    const guided = await ask(db, "Non ho capito, guidami passo passo", { chatId: first.chatId });
    const solved = await ask(db, "Dammi la soluzione", { chatId: first.chatId });
    const subject = await ask(db, "Ora parliamo di altro", { chatId: first.chatId, subject: "Fisica" });
    saveProfile(db, { followups: false });
    const followups = await ask(db, "E dopo?", { chatId: first.chatId });
    for (const turn of [guided, solved, subject, followups]) expect(turn.seen.system).toBe(first.seen.system);
    expect(first.seen.system).not.toContain("Italian");
    expect(first.seen.system).not.toContain("Fisica");
    db.close();
  });

  it("sends the context block with a turn only when it differs from the one the session last received", async () => {
    const { db } = setup();
    db.prepare("INSERT INTO subjects (id, name, created_at) VALUES ('s-fis', 'Fisica', 1)").run();
    const first = await ask(db, "Che cos'è il vettore posizione?");
    expect(first.seen.prompt).toContain("<context>");
    const same = await ask(db, "E il vettore spostamento?", { chatId: first.chatId });
    expect(same.seen.conversation!.followUp).not.toContain("<context>");
    // Asking for a hint or for the solution changes nothing in the block: there is one way of answering.
    const hint = await ask(db, "Non ho capito, dammi un indizio", { chatId: first.chatId });
    expect(hint.seen.conversation!.followUp).not.toContain("<context>");
    const subject = await ask(db, "E in meccanica?", { chatId: first.chatId, subject: "Fisica" });
    expect(subject.seen.conversation!.followUp).toContain("Subject: Fisica.");
    const again = await ask(db, "E il resto?", { chatId: first.chatId });
    expect(again.seen.conversation!.followUp).not.toContain("<context>");
    saveProfile(db, { followups: false });
    const off = await ask(db, "E poi?", { chatId: first.chatId });
    expect(off.seen.conversation!.followUp).toContain("Follow-ups: leave the <followups> block out.");
    db.close();
  });

  it("starts a new session, handing the whole conversation across once, only when the turn goes to another tool", async () => {
    const { db } = setup();
    const first = await ask(db, "domanda uno", { provider: "claude" });
    // Past the old limit of eight messages and 6,000 characters.
    const long = "x".repeat(2000);
    let chatId = first.chatId;
    for (let n = 0; n < 12; n += 1) chatId = (await ask(db, `${n} ${long}`, { chatId, provider: "claude" })).chatId;
    const moved = await ask(db, "e adesso?", { chatId, provider: "codex", sessionId: "c1" });
    expect(moved.seen.conversation!.session).toEqual({ provider: "claude", id: "s1", cwd: "/scratch" });
    // The engine moved: the funnel answers with the whole prompt, which carries every earlier message.
    expect(moved.seen.prompt).toContain("Earlier turns:");
    expect(moved.seen.prompt).toContain("domanda uno");
    expect(moved.seen.prompt).toContain(`11 ${long}`);
    expect(moved.seen.prompt).not.toContain("left out");
    expect(currentSession(db, chatId)).toMatchObject({ provider: "codex", sessionId: "c1" });
    expect(
      db.prepare("SELECT provider, ended_reason FROM tool_sessions WHERE owner = ? ORDER BY opened_at").all(chatId),
    ).toEqual([
      { provider: "claude", ended_reason: "tool" },
      { provider: "codex", ended_reason: null },
    ]);
    expect(sessionsOpened(db, chatId)).toBe(2);
    const next = await ask(db, "ancora", { chatId, provider: "codex", sessionId: "c1" });
    expect(next.seen.conversation!.session?.id).toBe("c1");
    db.close();
  });

  it("opens a new session, with the conversation handed across, when the tool started one because it lost the stored one", async () => {
    const { db } = setup();
    const first = await ask(db, "prima", { provider: "claude" });
    const second = await ask(db, "seconda", { chatId: first.chatId, provider: "claude", sessionId: "s2" });
    expect(second.seen.conversation!.session?.id).toBe("s1");
    expect(currentSession(db, first.chatId)?.sessionId).toBe("s2");
    expect(
      db.prepare("SELECT ended_reason FROM tool_sessions WHERE owner = ? AND ended_at IS NOT NULL").pluck().all(first.chatId),
    ).toEqual(["gone"]);
    db.close();
  });

  it("lets the session go on after the student stopped a turn, and replays what the student sees", async () => {
    const { db } = setup();
    const first = await ask(db, "prima");
    const controller = new AbortController();
    const stopped = await askTurn(db, {
      chatId: first.chatId,
      text: "Spiegami i vettori",
      allowGeneral: true,
      signal: controller.signal,
      run: async (input) => {
        (input as Seen).conversation?.onSession?.("s1", "claude", "/scratch");
        input.onDelta?.("I vettori sono frecce che");
        controller.abort();
        throw new DOMException("stopped", "AbortError");
      },
    });
    expect(stopped.message?.stopped).toBe(true);
    // The tool still holds the session, with no new one opened.
    expect(sessionsOpened(db, first.chatId)).toBe(1);
    const next = await ask(db, "e le matrici?", { chatId: first.chatId });
    expect(next.seen.conversation!.session?.id).toBe("s1");
    // The session is out of step: it gets the full context block and what the student sees since the last complete turn.
    const replay = next.seen.conversation!.followUp;
    expect(replay).toContain("<context>");
    expect(replay).toContain("This, not anything you remember differently, is the conversation");
    expect(replay).toContain("user: Spiegami i vettori\nassistant (stopped, the student saw only this): I vettori sono frecce che");
    expect(replay.indexOf("stopped, the student saw only this")).toBeLessThan(replay.indexOf("Question:\ne le matrici?"));
    expect(replay).not.toContain("user: prima");
    // The turn completed, so the session is in step again: one turn later nothing is replayed.
    const after = await ask(db, "e i tensori?", { chatId: first.chatId });
    expect(after.seen.conversation!.followUp).not.toContain("not anything you remember differently");
    expect(after.seen.conversation!.followUp).not.toContain("<context>");
    db.close();
  });

  it("tells the session once that a question taken back after a stop was withdrawn, since the tool still holds it", async () => {
    const { db } = setup();
    const first = await ask(db, "prima");
    const controller = new AbortController();
    await expect(
      askTurn(db, {
        chatId: first.chatId,
        text: "Spiegami i vettori",
        allowGeneral: true,
        signal: controller.signal,
        run: async (input) => {
          (input as Seen).conversation?.onSession?.("s1", "claude", "/scratch");
          controller.abort();
          throw new DOMException("stopped", "AbortError");
        },
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    // The question is gone from the chat, so there is nothing to replay: the session is told to disregard it.
    expect(readChat(db, first.chatId).map((row) => row.role)).toEqual(["user", "assistant"]);
    const next = await ask(db, "e le matrici?", { chatId: first.chatId });
    const followUp = next.seen.conversation!.followUp;
    expect(followUp).toContain('The student withdrew a question before you answered it: "Spiegami i vettori"');
    expect(followUp).toContain("Disregard it");
    expect(followUp.indexOf("withdrew a question")).toBeLessThan(followUp.indexOf("Question:\ne le matrici?"));
    // Once a reply completed after it, the line is not sent again.
    const after = await ask(db, "e i tensori?", { chatId: first.chatId });
    expect(after.seen.conversation!.followUp).not.toContain("withdrew");
    db.close();
  });

  it("keeps the withdrawn line for the session that holds the question until that session completes a reply, whoever else answers", async () => {
    const { db } = setup();
    const first = await ask(db, "prima");
    const controller = new AbortController();
    await expect(
      askTurn(db, {
        chatId: first.chatId,
        text: "Spiegami i vettori",
        allowGeneral: true,
        signal: controller.signal,
        run: async () => {
          controller.abort();
          throw new DOMException("stopped", "AbortError");
        },
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    // An API provider answers the next turn: the Claude session, which still holds the question, is not touched.
    await askTurn(db, {
      chatId: first.chatId,
      text: "e le matrici?",
      allowGeneral: true,
      run: async () => ({ ...reply, provider: "openai-api", model: "gpt-5.6-terra", text: "Risposta dell'API." }),
    });
    const back = await ask(db, "e i tensori?", { chatId: first.chatId });
    expect(back.seen.conversation!.session?.id).toBe("s1");
    expect(back.seen.conversation!.followUp).toContain("The student withdrew a question before you answered it");
    // The session completed a reply after it, so the line is not sent again.
    const after = await ask(db, "e i vettori?", { chatId: first.chatId });
    expect(after.seen.conversation!.followUp).not.toContain("withdrew");
    db.close();
  });

  it("replays a question the engine failed on before any text arrived", async () => {
    const { db } = setup();
    const first = await ask(db, "prima");
    await askTurn(db, {
      chatId: first.chatId,
      text: "Spiegami i vettori",
      allowGeneral: true,
      run: async () => {
        throw new Error("boom");
      },
    }).catch(() => undefined);
    const next = await ask(db, "riprova con altre parole", { chatId: first.chatId });
    expect(next.seen.conversation!.followUp).toContain("user: Spiegami i vettori\n\nQuestion:");
    db.close();
  });

  it("keeps the order of a chat's messages when two turns share a millisecond or the clock steps back", async () => {
    vi.useFakeTimers();
    try {
      const { db } = setup();
      vi.setSystemTime(1_000_000);
      const first = await ask(db, "prima");
      // The failed turn starts in the same millisecond as the answer before it.
      await askTurn(db, {
        chatId: first.chatId,
        text: "Spiegami i vettori",
        allowGeneral: true,
        run: async () => {
          throw new Error("boom");
        },
      }).catch(() => undefined);
      const next = await ask(db, "riprova con altre parole", { chatId: first.chatId });
      expect(next.seen.conversation!.followUp).toContain("user: Spiegami i vettori");
      // The clock steps back one minute: the turn after it still comes last.
      vi.setSystemTime(940_000);
      await ask(db, "dopo lo scatto indietro", { chatId: first.chatId });
      const order = db.prepare("SELECT body FROM messages WHERE chat_id = ? AND role = 'user' ORDER BY created_at, rowid").pluck().all(first.chatId);
      expect(order).toEqual(["prima", "Spiegami i vettori", "riprova con altre parole", "dopo lo scatto indietro"]);
      db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("replays the question and the answer the student sees after a regenerate that failed or was stopped", async () => {
    const { db } = setup();
    const first = await ask(db, "domanda");
    await regenerateTurn(db, {
      chatId: first.chatId,
      allowGeneral: true,
      run: async () => {
        throw new Error("boom");
      },
    }).catch(() => undefined);
    const afterFailure = await ask(db, "e poi?", { chatId: first.chatId });
    expect(afterFailure.seen.conversation!.followUp).toContain("user: domanda\nassistant: Il vettore descrive il punto [P1].");
    // The session is in step again: nothing is replayed one turn later.
    const later = await ask(db, "e ancora?", { chatId: first.chatId });
    expect(later.seen.conversation!.followUp).not.toContain("user: domanda");
    const controller = new AbortController();
    await regenerateTurn(db, {
      chatId: first.chatId,
      allowGeneral: true,
      signal: controller.signal,
      run: async (input) => {
        input.onDelta?.("Una nuova risposta a metà");
        controller.abort();
        throw new DOMException("stopped", "AbortError");
      },
    }).catch(() => undefined);
    // The stopped replacement is not kept: the answer the student sees is the one before it.
    expect(db.prepare("SELECT stopped FROM messages WHERE chat_id = ? AND role = 'assistant'").pluck().all(first.chatId)).not.toContain(1);
    const afterStop = await ask(db, "e infine?", { chatId: first.chatId });
    expect(afterStop.seen.conversation!.followUp).toContain("user: e ancora?\nassistant: Il vettore descrive il punto [P1].");
    expect(afterStop.seen.conversation!.followUp).not.toContain("a metà");
    expect(sessionsOpened(db, first.chatId)).toBe(1);
    db.close();
  });

  it("sends the current context block after a stopped regenerate that was sent another", async () => {
    const { db } = setup();
    saveProfile(db, { followups: true });
    const first = await ask(db, "domanda");
    saveProfile(db, { followups: false });
    const controller = new AbortController();
    let regenerated = "";
    // The regenerate carries the block with follow-ups off, then is stopped.
    const stopped = await regenerateTurn(db, {
      chatId: first.chatId,
      allowGeneral: true,
      signal: controller.signal,
      run: async (input) => {
        regenerated = (input as Seen).conversation!.followUp;
        controller.abort();
        throw new DOMException("stopped", "AbortError");
      },
    }).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(stopped).toMatchObject({ name: "AbortError" });
    expect(regenerated).toContain("Follow-ups: leave the <followups> block out.");
    // The profile is back as it was when the session last completed a turn, so the stored hash matches the block.
    saveProfile(db, { followups: true });
    const next = await ask(db, "e poi?", { chatId: first.chatId });
    expect(next.seen.conversation!.followUp).toContain("Follow-ups: end with the <followups> block.");
    db.close();
  });

  it("keeps the replay boundary at the last reply that completed, not at a reply the student saw cut off", async () => {
    const { db } = setup();
    const first = await ask(db, "prima");
    // The second question is stopped: its reply is a cut-off one.
    const controller = new AbortController();
    await askTurn(db, {
      chatId: first.chatId,
      text: "seconda",
      allowGeneral: true,
      signal: controller.signal,
      run: async (input) => {
        input.onDelta?.("risposta a metà");
        controller.abort();
        throw new DOMException("stopped", "AbortError");
      },
    });
    await ask(db, "terza", { chatId: first.chatId });
    // The third is answered again and the new answer is stopped, so the old one stays.
    const again = new AbortController();
    await regenerateTurn(db, {
      chatId: first.chatId,
      allowGeneral: true,
      signal: again.signal,
      run: async () => {
        again.abort();
        throw new DOMException("stopped", "AbortError");
      },
    }).catch(() => undefined);
    const next = await ask(db, "quarta", { chatId: first.chatId });
    // The cut-off reply sits between the boundary and the regenerated question, so it is replayed too.
    expect(next.seen.conversation!.followUp).toContain(
      "user: seconda\nassistant (stopped, the student saw only this): risposta a metà\nuser: terza\nassistant: Il vettore descrive il punto [P1].",
    );
    db.close();
  });

  it("leaves the session out of step when a regenerated reply is stopped while its figures are drawn, and when nothing is stored", async () => {
    const { db } = setup();
    const first = await ask(db, "domanda", { provider: "claude", sessionId: "s1" });
    const controller = new AbortController();
    const withFigure = ["Ecco.", "", "```pyxis-figure", JSON.stringify({ caption: "Un seno.", code: "plt.plot([0, 1])" }), "```"].join("\n");
    const stopped = await regenerateTurn(db, {
      chatId: first.chatId,
      allowGeneral: true,
      signal: controller.signal,
      // The model finishes, and the student stops while the figure is drawn.
      python: async () => {
        controller.abort();
        throw new DOMException("stopped", "AbortError");
      },
      run: async (input) => ({ ...toolReply("s1", input as Seen), text: withFigure }),
    }).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(stopped).toMatchObject({ name: "AbortError" });
    // The replacement was dropped: the answer on screen is the one before it, which the session was told to discard.
    expect(db.prepare("SELECT body FROM messages WHERE chat_id = ? AND role = 'assistant'").pluck().all(first.chatId)).toEqual([
      expect.stringContaining("Il vettore descrive il punto"),
    ]);
    expect(currentSession(db, first.chatId)).toMatchObject({ inStep: false });
    const next = await ask(db, "e poi?", { chatId: first.chatId, provider: "claude", sessionId: "s1" });
    expect(next.seen.conversation!.followUp).toContain("user: domanda\nassistant: Il vettore descrive il punto [P1].");
    // An answer that is not stored (NOT_COVERED) is not certified either.
    const none = await askTurn(db, {
      chatId: first.chatId,
      text: "fuori tema",
      allowGeneral: true,
      run: async (input) => ({ ...toolReply("s1", input as Seen), text: "NOT_COVERED" }),
    });
    expect(none.covered).toBe(false);
    expect(currentSession(db, first.chatId)).toMatchObject({ inStep: false });
    const after = await ask(db, "ancora?", { chatId: first.chatId, provider: "claude", sessionId: "s1" });
    expect(after.seen.conversation!.followUp).toContain("user: fuori tema\n\nQuestion:");
    db.close();
  });

  it("keeps the session the tool opened during a stopped turn, to continue", async () => {
    const { db } = setup();
    db.prepare("UPDATE feature_engines SET selection_json = ?").run(JSON.stringify({ provider: "antigravity", model: "gemini-3.8-flash" }));
    const first = await ask(db, "prima", { provider: "antigravity", sessionId: "g1" });
    const controller = new AbortController();
    await askTurn(db, {
      chatId: first.chatId,
      text: "seconda",
      allowGeneral: true,
      signal: controller.signal,
      run: async (input) => {
        // The tool lost g1 and started g2, which received the whole prompt.
        (input as Seen).conversation?.onSession?.("g2", "antigravity", "/scratch");
        input.onDelta?.("parziale");
        controller.abort();
        throw new DOMException("stopped", "AbortError");
      },
    });
    expect(currentSession(db, first.chatId)).toMatchObject({ sessionId: "g2" });
    db.close();
  });

  it("replays the exchange a CLI never completed because an API provider answered in its place", async () => {
    const { db } = setup();
    // The CLI names its session, hits its limit, and an API provider answers the first turn.
    const first = await askTurn(db, {
      text: "prima domanda",
      allowGeneral: true,
      run: async (input) => {
        (input as Seen).conversation?.onSession?.("c1", "claude", "/scratch", true);
        return { ...reply, provider: "openai-api", model: "gpt-5.6-terra", text: "Risposta dell'API." };
      },
    });
    expect(currentSession(db, first.chatId)).toMatchObject({ provider: "claude", sessionId: "c1", inStep: false });
    const back = await ask(db, "seconda domanda", { chatId: first.chatId, provider: "claude", sessionId: "c1" });
    expect(back.seen.conversation!.session?.id).toBe("c1");
    expect(back.seen.conversation!.followUp).toContain("user: prima domanda\nassistant: Risposta dell'API.");
    expect(sessionsOpened(db, first.chatId)).toBe(1);
    expect(currentSession(db, first.chatId)).toMatchObject({ inStep: true });
    db.close();
  });

  it("does not replay the stored CLI session's exchanges into an API conversation that already holds them", async () => {
    const { db } = setup();
    const first = await ask(db, "prima domanda", { provider: "claude", sessionId: "s1" });
    // The student moves the chat to an API provider, which answers the next two questions in one conversation.
    db.prepare("UPDATE feature_engines SET selection_json = ?").run(JSON.stringify({ provider: "openai-api", model: "gpt-5.6-terra" }));
    const api = async (text: string) => {
      let followUp = "";
      await askTurn(db, {
        chatId: first.chatId,
        text,
        allowGeneral: true,
        run: async (input) => {
          followUp = input.conversation?.followUp ?? "";
          return { ...reply, provider: "openai-api", model: "gpt-5.6-terra", text: `Risposta a ${text}.` };
        },
      });
      return followUp;
    };
    await api("seconda domanda");
    // The stored Claude session is out of step, but the API conversation going on holds the second exchange already.
    expect(currentSession(db, first.chatId)).toMatchObject({ provider: "claude", inStep: false });
    const third = await api("terza domanda");
    expect(third).toContain("Question:\nterza domanda");
    expect(third).not.toContain("seconda domanda");
    // Back on Claude, its own session still gets what it missed.
    db.prepare("UPDATE feature_engines SET selection_json = ?").run(JSON.stringify({ provider: "claude", model: "claude-sonnet-5" }));
    const back = await ask(db, "quarta domanda", { chatId: first.chatId, provider: "claude", sessionId: "s1" });
    expect(back.seen.conversation!.followUp).toContain("user: seconda domanda\nassistant: Risposta a seconda domanda.");
    db.close();
  });

  it("replays the question and the answer the student sees after a regenerate that answered NOT_COVERED", async () => {
    const { db } = setup();
    const first = await ask(db, "domanda");
    const later = await ask(db, "e poi?", { chatId: first.chatId });
    const regenerated = await regenerateTurn(db, {
      chatId: first.chatId,
      allowGeneral: true,
      run: async (input) => ({ ...toolReply("s1", input as Seen), text: "NOT_COVERED" }),
    });
    // Nothing replaces the answer, so the one the session was told to discard stays on screen.
    expect(regenerated.message).toBeNull();
    expect(readChat(db, later.chatId).filter((message) => message.role === "assistant")).toHaveLength(2);
    const next = await ask(db, "e ancora?", { chatId: first.chatId });
    expect(next.seen.conversation!.followUp).toContain("user: e poi?\nassistant: Il vettore descrive il punto [P1].");
    db.close();
  });

  it("replays the reply being regenerated when the tool lost its session, the new one started and the student stopped it", async () => {
    const { db } = setup();
    const first = await ask(db, "domanda", { provider: "claude", sessionId: "s1" });
    const controller = new AbortController();
    await regenerateTurn(db, {
      chatId: first.chatId,
      allowGeneral: true,
      signal: controller.signal,
      run: async (input) => {
        // The tool no longer held s1: it started s2, whose first prompt left out the reply being replaced.
        (input as Seen).conversation?.onSession?.("s2", "claude", "/scratch");
        input.onDelta?.("Una nuova risposta a metà");
        controller.abort();
        throw new DOMException("stopped", "AbortError");
      },
    }).catch(() => undefined);
    expect(currentSession(db, first.chatId)).toMatchObject({ sessionId: "s2", inStep: false });
    const next = await ask(db, "e poi?", { chatId: first.chatId, provider: "claude", sessionId: "s2" });
    expect(next.seen.conversation!.followUp).toContain("user: domanda\nassistant: Il vettore descrive il punto [P1].");
    db.close();
  });

  it("bounds the earlier conversation by the window of the engine that answers", async () => {
    const { db } = setup();
    db.prepare("UPDATE feature_engines SET selection_json = ?").run(JSON.stringify({ provider: "ollama", model: "gemma3:12b" }));
    let chatId: string | undefined;
    for (let n = 0; n < 6; n += 1)
      chatId = (await askTurn(db, { chatId, text: `${n} ${"y".repeat(4000)}`, allowGeneral: true, run: async () => reply })).chatId;
    let prompt = "";
    await askTurn(db, { chatId, text: "ora", allowGeneral: true, run: async (input) => ((prompt = input.prompt), reply) });
    // A local model has a 16,384-token window, about 50,000 characters, and the system prompt and passages need room.
    expect(prompt.length).toBeLessThan(16_000);
    db.close();
  });

  it("goes on in the same session when a reply is regenerated or continued, and tells the model it was asked again", async () => {
    const { db } = setup();
    const first = await ask(db, "domanda");
    let seen!: Seen;
    await regenerateTurn(db, {
      chatId: first.chatId,
      allowGeneral: true,
      run: async (input) => {
        seen = input as Seen;
        return toolReply("s1", seen);
      },
    });
    expect(seen.conversation!.session?.id).toBe("s1");
    expect(seen.conversation!.followUp).toContain("asked for this question to be answered again");
    expect(sessionsOpened(db, first.chatId)).toBe(1);
    db.close();
  });

  it("never starts a session over for its size, since Claude Code, Codex and Antigravity compact a long one themselves", async () => {
    const { db } = setup();
    for (const provider of ["claude", "codex", "antigravity"]) {
      const chat = await ask(db, "prima", { provider, sessionId: "s1" });
      db.prepare("UPDATE tool_sessions SET chars = 50000000 WHERE owner = ?").run(chat.chatId);
      const more = await ask(db, "dopo", { chatId: chat.chatId, provider, sessionId: "s1" });
      expect(more.seen.conversation!.session?.id, provider).toBe("s1");
      expect(db.prepare("SELECT COUNT(*) FROM tool_sessions WHERE owner = ? AND ended_at IS NOT NULL").pluck().get(chat.chatId), provider).toBe(0);
    }
    db.close();
  });

  it("keeps the session of a chat whose pinned context was cleared, and says so in the next context block", async () => {
    const { db } = setup();
    const first = await ask(db, "prima");
    db.prepare("UPDATE chats SET context_json = ? WHERE id = ?").run(
      JSON.stringify({ kind: "passage", title: "Citazione", body: "Testo scelto" }),
      first.chatId,
    );
    const pinned = await ask(db, "con il contesto", { chatId: first.chatId });
    expect(pinned.seen.conversation!.followUp).toContain("Testo scelto");
    clearChatContext(db, first.chatId);
    const cleared = await ask(db, "senza", { chatId: first.chatId });
    expect(cleared.seen.conversation!.followUp).toContain("Pinned context: none.");
    expect(cleared.seen.conversation!.followUp).not.toContain("Testo scelto");
    expect(sessionsOpened(db, first.chatId)).toBe(1);
    db.close();
  });
});

describe("a decision taken from the tool that answers, not the one that was planned", () => {
  const ready = () =>
    rememberReady([
      { id: "claude", kind: "cli", effort: true, models: [{ id: "claude-haiku-5-5", efforts: [] }] },
      { id: "antigravity", kind: "cli", effort: true, models: [{ id: "gemini-3.8-flash", efforts: [] }] },
    ]);
  const automatic = (db: ReturnType<typeof setup>["db"], provider: string, model: string) =>
    db
      .prepare("UPDATE feature_engines SET selection_json = ?")
      .run(JSON.stringify({ provider, model, auto: true }));

  it("delivers the new instructions to an Antigravity session that a fallback resumes, and records the model that answered", async () => {
    const { db } = setup();
    db.prepare("UPDATE feature_engines SET feature = 'chat', selection_json = ?").run(JSON.stringify({ provider: "antigravity", model: "gemini-3.8-flash" }));
    const first = await askTurn(db, {
      text: "prima",
      allowGeneral: true,
      run: async (input) => toolReply("a1", input as Seen, "antigravity"),
    });
    db.prepare("UPDATE tool_sessions SET instructions = 'older' WHERE owner = ?").run(first.chatId);
    // The chat's tool is Claude now and is out of requests, so the turn falls back to the Antigravity session, which was
    // opened under other instructions and is told the current ones.
    automatic(db, "claude", "claude-haiku-5-5");
    ready();
    const providers: string[] = [];
    let followUp = "";
    let session: unknown = "unset";
    try {
      await askTurn(db, {
        chatId: first.chatId,
        text: "seconda",
        allowGeneral: true,
        run: async (input) => {
          providers.push(input.selection.provider);
          if (input.selection.provider === "claude")
            throw Object.assign(new Error("usage limit"), { code: "cli-failed", limit: { kind: "rate", detail: "usage limit" } });
          followUp = (input as Seen).conversation!.followUp;
          session = (input as Seen).conversation!.session;
          return { ...toolReply("a1", input as Seen, "antigravity"), model: "gemini-3.8-flash" };
        },
      });
    } finally {
      rememberReady([]);
      clearBench();
    }
    expect(providers).toEqual(["claude", "antigravity"]);
    expect(session).toMatchObject({ provider: "antigravity", id: "a1" });
    expect(followUp.startsWith("<instructions>\nYou are Pyxis, a study tutor")).toBe(true);
    expect(currentSession(db, first.chatId)).toMatchObject({ provider: "antigravity", sessionId: "a1", inStep: true });
    expect(db.prepare("SELECT model FROM tool_sessions WHERE owner = ? AND ended_at IS NULL").pluck().get(first.chatId)).toBe("gemini-3.8-flash");
    db.close();
  });

  it("runs the separate maths check on the tool that would answer it when Gemini, the chat's tool, is out of requests", async () => {
    const { db } = setup();
    automatic(db, "antigravity", "gemini-3.8-flash");
    db.prepare("UPDATE feature_engines SET feature = 'chat'").run();
    ready();
    benchEngine("antigravity", "limit", { retryAfterMs: 60_000 });
    const claim = { kind: "derivative", expr: "x**2", claimed: "2*x", vars: ["x"], step: "La derivata è $f'(x) = 2x$." };
    const providers: string[] = [];
    try {
      const result = await askTurn(db, {
        text: "Deriva x^2",
        allowGeneral: true,
        run: async (input) => {
          providers.push(`${input.selection.provider}${input.responseSchema ? " (check)" : ""}`);
          if (input.responseSchema)
            return { ...reply, provider: "claude", text: JSON.stringify({ checks: [claim] }), structured: { checks: [claim] } };
          return { ...reply, provider: "claude", model: "claude-haiku-5-5", text: claim.step };
        },
      });
      expect(result.message?.checking).toBe(true);
      await settleChecks();
    } finally {
      rememberReady([]);
      clearBench();
    }
    // Gemini was out of requests, so Claude answered the turn and runs the check.
    expect(providers).toEqual(["claude", "claude (check)"]);
    db.close();
  });
});

describe("a stopped reply after the engine switched", () => {
  it("records the engine that answered", async () => {
    const db = openDatabase(":memory:");
    db.prepare(
      "INSERT INTO feature_engines (feature, selection_json, updated_at) VALUES ('chat', ?, 1)",
    ).run(JSON.stringify({ provider: "claude", model: "claude-sonnet-5", auto: true }));
    rememberReady([
      { id: "claude", kind: "cli", effort: true, models: [{ id: "claude-sonnet-5", efforts: [] }] },
      { id: "codex", kind: "cli", effort: true, models: [{ id: "gpt-5.6-terra", efforts: [] }] },
    ]);
    const controller = new AbortController();
    try {
      const result = await askTurn(db, {
        text: "domanda",
        allowGeneral: true,
        signal: controller.signal,
        run: async (input) => {
          if (input.selection.provider === "claude")
            throw Object.assign(new Error("usage limit"), {
              code: "cli-failed",
              limit: { kind: "rate", detail: "usage limit" },
            });
          input.onDelta?.("Una risposta a metà");
          controller.abort();
          throw new DOMException("stopped", "AbortError");
        },
      });
      expect(result.message).toMatchObject({
        stopped: true,
        provider: "codex",
        modelId: "gpt-5.6-terra",
      });
      expect(readChat(db, result.chatId).at(-1)).toMatchObject({
        provider: "codex",
        modelId: "gpt-5.6-terra",
      });
    } finally {
      rememberReady([]);
      clearBench();
      db.close();
    }
  });
});
