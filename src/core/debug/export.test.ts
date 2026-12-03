import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { strFromU8, unzipSync } from "fflate";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { openDatabase } from "../db/connection";
import { putSetting } from "../settings";
import { tempDir } from "../test-temp";
import { appEvent, setAppLogRoot } from "./events";
import { buildLogExport, safeSetting } from "./export";
import { setDebugLogRoot, setDebugOn } from "./log";
import { setMaskHome, setMaskName, setRedact } from "./mask";

beforeAll(async () => {
  const { redact } = await import("../engine/funnel");
  setRedact(redact);
});

afterEach(() => {
  setAppLogRoot("");
  setDebugLogRoot("");
  setDebugOn(false);
  setMaskName(null);
  setMaskHome(homedir());
});

/** A workspace with study material, a named profile and a detailed log written before the masks existed. */
function workspace() {
  const root = tempDir("pyxis-export-");
  const logs = join(root, "logs");
  mkdirSync(join(logs, "chats"), { recursive: true });
  const db = openDatabase(join(root, "pyxis.db"));
  db.exec(`
    INSERT INTO profile (id, display_name, created_at, updated_at) VALUES ('p', 'Giulia Verdi', 1, 1);
    INSERT INTO chats (id, title, created_at, updated_at) VALUES ('c-1', 'Teorema di Rolle', 1, 1);
    INSERT INTO messages (id, chat_id, role, body, created_at) VALUES ('m', 'c-1', 'user', 'Dimostra il teorema di Rolle', 1);
    INSERT INTO jobs (id, kind, params_json, state, error, created_at, updated_at)
      VALUES ('j-1', 'lesson', '{"topic":"Teorema di Rolle"}', 'failed', 'not-logged-in [codex]: giulia@example.com refused', 1, 2);
  `);
  putSetting(db, "interests", { on: true, items: ["pallavolo"] });
  putSetting(db, "tutor", { followups: true, year: "terzo anno di ingegneria" });
  putSetting(db, "debug", { on: true });
  // A syllabus check caches the plan's title and the source's headings.
  putSetting(db, "syllabus.src-1", { title: "rolle", headings: ["limiti", "Derivate parziali"], at: 5 });
  writeFileSync(
    join(logs, "chats", "c-1.jsonl"),
    `${JSON.stringify({ type: "call", prompt: "Giulia Verdi chiede: Dimostra il teorema di Rolle. Scrivi a giulia@example.com, file in /home/giulia/Documenti" })}\n`,
  );
  setMaskHome("/home/giulia");
  setMaskName("Giulia Verdi");
  setAppLogRoot(logs);
  setDebugLogRoot(logs);
  setDebugOn(true);
  return { db, logs };
}

const tools = async () => [{ id: "codex", kind: "cli", installed: true, loggedIn: false, version: "codex-cli 0.80.0" }];

describe("log export", () => {
  it("zips the app log and a summary without study material, names, emails or the home folder", async () => {
    const { db, logs } = workspace();
    try {
      appEvent("app.start", { version: "0.5.0-dev.15" });
      const out = await buildLogExport({ db, logsDir: logs, version: "0.5.0-dev.15", detailed: false, tools, now: new Date(2026, 11, 3, 15, 30) });
      expect(out.filename).toBe("pyxis-logs-0.5.0-dev.15-20261203-1530.zip");
      const files = unzipSync(out.zip);
      expect(Object.keys(files).sort()).toEqual(["app.log", "summary.json"]);
      const text = strFromU8(files["summary.json"]!);
      for (const leak of ["Rolle", "rolle", "limiti", "Derivate", "Dimostra", "Giulia", "Verdi", "giulia@", "example.com", "/home/giulia", "pallavolo", "terzo anno"])
        expect(text, leak).not.toContain(leak);
      const summary = JSON.parse(text) as Record<string, any>;
      expect(summary.app).toEqual({ version: "0.5.0-dev.15" });
      expect(summary.tables.messages).toBe(1);
      expect(summary.tables.chats).toBe(1);
      expect(summary.jobs).toEqual([expect.objectContaining({ id: "j-1", kind: "lesson", state: "failed", error: "not-logged-in" })]);
      expect(summary.tools).toEqual([{ id: "codex", kind: "cli", installed: true, signedIn: false, version: "codex-cli 0.80.0" }]);
      expect(summary.settings.debug).toEqual({ on: true });
      // Only settings known to be diagnostic, and only their diagnostic fields; the rest are counted.
      expect(summary.settings.interests).toEqual({ on: true });
      expect(summary.settings.tutor).toEqual({ followups: true });
      expect(summary.settings["syllabus.src-1"]).toBeUndefined();
      expect(summary.otherSettings).toBe(1);
      expect(out.detailedFiles).toBe(0);
    } finally {
      db.close();
    }
  });

  it("adds the detailed logs only when asked, masked again as they are read", async () => {
    const { db, logs } = workspace();
    try {
      const out = await buildLogExport({ db, logsDir: logs, version: "0.5.0", detailed: true, tools });
      const files = unzipSync(out.zip);
      expect(out.detailedFiles).toBe(1);
      const detail = strFromU8(files["detailed/chats/c-1.jsonl"]!);
      // The study text is what the detailed log is for; the name, the address and the home folder are not.
      expect(detail).toContain("teorema di Rolle");
      expect(detail).not.toContain("Giulia");
      expect(detail).not.toContain("giulia@example.com");
      expect(detail).toContain("~/Documenti");
    } finally {
      db.close();
    }
  });

  it("keeps every exported log record valid JSON when a value already holds a mask", async () => {
    const { db, logs } = workspace();
    try {
      writeFileSync(
        join(logs, "chats", "c-1.jsonl"),
        `${JSON.stringify({ type: "call", prompt: "run it with DEMO_TOKEN=[redacted]" })}\n${JSON.stringify({ type: "end", text: "ok" })}\n`,
      );
      writeFileSync(join(logs, "app.log"), `${JSON.stringify({ event: "x", note: "SECRET_KEY=[redacted]" })}\n`);
      const files = unzipSync((await buildLogExport({ db, logsDir: logs, version: "0.5.0", detailed: true, tools })).zip);
      for (const name of ["detailed/chats/c-1.jsonl", "app.log"])
        for (const line of strFromU8(files[name]!).split("\n").filter(Boolean)) expect(() => JSON.parse(line), `${name}: ${line}`).not.toThrow();
    } finally {
      db.close();
    }
  });

  it("reduces typed text in a setting to its length and masks secret-named fields", () => {
    expect(safeSetting({ mode: "auto", note: "Ripasso il lunedì", apiKey: "sk-123", list: ["ok", "Two Words"] })).toEqual({
      mode: "auto",
      note: "[text 17]",
      apiKey: "[redacted]",
      list: ["ok", "[text 9]"],
    });
  });
});
