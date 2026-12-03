import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { deleteChat } from "../chat/turn";
import { openDatabase } from "../db/connection";
import { jobHandlers } from "../jobs/handlers";
import { createRunner } from "../jobs/runner";
import { putSetting } from "../settings";
import { tempDir } from "../test-temp";
import { flushDebugLog, setDebugLogRoot, setDebugOn } from "./log";

afterEach(() => {
  setDebugLogRoot("");
  setDebugOn(false);
});

describe("detailed logs leave with what they belong to", () => {
  it("goes with its chat on every path that deletes the chat, such as a failed first question", async () => {
    const root = tempDir("pyxis-chatlog-");
    const logs = join(root, "logs");
    mkdirSync(join(logs, "chats"), { recursive: true });
    setDebugLogRoot(logs);
    const db = openDatabase(join(root, "pyxis.db"));
    try {
      const chatId = "0190c8a2-0000-7000-8000-0000000000d1";
      db.prepare("INSERT INTO chats (id, title, created_at, updated_at) VALUES (?, 'x', 1, 1)").run(chatId);
      const file = join(logs, "chats", `${chatId}.jsonl`);
      writeFileSync(file, "{}\n");
      // The turn deletes a chat it created and could not answer through `deleteChat`, not through the chats handler.
      deleteChat(db, root, chatId);
      await flushDebugLog();
      await expect.poll(() => existsSync(file)).toBe(false);
    } finally {
      db.close();
    }
  });

  it("are all gone once turning debug mode off has returned", async () => {
    const root = tempDir("pyxis-chatlog-");
    const logs = join(root, "logs");
    mkdirSync(join(logs, "chats"), { recursive: true });
    mkdirSync(join(logs, "jobs"), { recursive: true });
    writeFileSync(join(logs, "chats", "c.jsonl"), "{}\n");
    writeFileSync(join(logs, "jobs", "j.jsonl"), "{}\n");
    setDebugLogRoot(logs);
    setDebugOn(true);
    const db = openDatabase(join(root, "pyxis.db"));
    try {
      putSetting(db, "debug", { on: true });
      const handlers = jobHandlers(createRunner(db, () => {}), false, db);
      await handlers.debugSet({ on: false });
      // A quit right after the switch is saved off finds nothing left to export.
      expect(existsSync(join(logs, "chats"))).toBe(false);
      expect(existsSync(join(logs, "jobs"))).toBe(false);
    } finally {
      db.close();
    }
  });
});
