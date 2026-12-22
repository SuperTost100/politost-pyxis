import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { openDatabase } from "../db/connection";
import { tempDir } from "../test-temp";
import { flushAppLog, setAppLogRoot } from "./events";
import { logHandlers } from "./handlers";
import { setDebugLogRoot } from "./log";
import { setRedact } from "./mask";

beforeAll(async () => {
  const { redact } = await import("../engine/funnel");
  setRedact(redact);
});

afterEach(() => {
  setAppLogRoot("");
  setDebugLogRoot("");
});

/** The `logs.export` lines of the app log. */
async function exportLines(dir: string): Promise<Array<Record<string, unknown>>> {
  await flushAppLog();
  const file = join(dir, "app.log");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line.event === "logs.export");
}

describe("log export", () => {
  it("logs an export only once the file is saved, and only that export", async () => {
    const root = tempDir("pyxis-logs-handlers-");
    const logs = join(root, "logs");
    setAppLogRoot(logs);
    setDebugLogRoot(logs);
    const db = openDatabase(join(root, "pyxis.db"));
    try {
      const handlers = logHandlers(db, async () => []);
      // Built, then the save failed or was cancelled: the app log says nothing was exported.
      await handlers.export({ detailed: false });
      expect(await exportLines(logs)).toEqual([]);
      // Saved: one line, with what the export held. An id that is no export's logs nothing.
      const second = await handlers.export({ detailed: false });
      await handlers.saved({ id: "not-an-export" });
      expect(await exportLines(logs)).toEqual([]);
      await handlers.saved({ id: second.id });
      const lines = await exportLines(logs);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ detailed: false, leftOut: 0, bytes: Buffer.from(second.base64, "base64").byteLength });
      // The same save reported twice is one export.
      await handlers.saved({ id: second.id });
      expect(await exportLines(logs)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("keeps two exports started before either is saved apart, each with its own line", async () => {
    const root = tempDir("pyxis-logs-handlers-");
    const logs = join(root, "logs");
    setAppLogRoot(logs);
    setDebugLogRoot(logs);
    const db = openDatabase(join(root, "pyxis.db"));
    try {
      const handlers = logHandlers(db, async () => []);
      // Settings and the Help menu start one each within the same minute, so the two files can share a name.
      const fromSettings = await handlers.export({ detailed: false });
      const fromHelp = await handlers.export({ detailed: true });
      expect(fromSettings.id).not.toBe(fromHelp.id);
      await handlers.saved({ id: fromSettings.id });
      await handlers.saved({ id: fromHelp.id });
      const lines = await exportLines(logs);
      expect(lines.map((line) => line.detailed)).toEqual([false, true]);
    } finally {
      db.close();
    }
  });
});
